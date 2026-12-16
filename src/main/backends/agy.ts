// Antigravity CLI (agy) 适配器（一次性进程模型）
// 无头：agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions
// prompt 走 stdin NDJSON（{"event":"user","message":{"content":"..."}}）：
//   实测 agy -p 只接命令行参数不读管道，走 --input-format stream-json 既免去 Windows
//   CreateProcess 32767 字符上限（ENAMETOOLONG），又能按 EOF 干净退出单回合进程。
// 事件：init(conversation_id) → step_update(agent_response|tool) → result(status+response+累计usage)
// 续聊：--resume <conversationId>（与 --conversation 等价）
// 用量：result.usage 是整段会话累计值，续聊时会重复算前轮；本轮真实用量由各 DONE step_update.usage 汇总。
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentBackend, BackendBackgroundObservation, BackendMcpEndpoint, BackendSession, BackendSessionEvents, BackendTurnEndReason, BackendTurnResult, BackendTurnStamp, BackgroundWaitController, BackgroundWaitMonitorRequest } from './types'
import { bindTurn, turnErrorWithReason } from './types'
import type { BackgroundTaskKind, MonitorEventLiveness, MonitorEventProgress, TaskEvent, ThinkingLevel, ToolEditMeta } from '../../shared/types'
import { explicitThinkingLadder, resolveThinkingLevel } from '../../shared/thinking'
import { isJsonObject, jsonNumber, jsonObject, jsonString, runCliJsonl, toolEvent, type CliJsonlRunner } from './cli-common'
import { parseEditMeta, stringifyToolArgs } from './edit-meta'
import { resolveCli, type ResolvedCli } from './cli-locator'
import { AGENTDECK_MCP_TOOLS } from '../mcp-delegation-server'
import { attachBackgroundWaitMonitor, bgStaleCapMs, bgWaitCapMs, buildBackgroundWaitSnapshot, formatBgDuration, type BackgroundTaskRecord } from './background-tasks'
import {
  agyHolPollMs,
  agyHolProbeDelayMs,
  parseAgyBackgroundTaskFromContent,
  parseAgySystemMessageBgSignal,
  readAgyTranscriptMaxStep,
  readAgyTranscriptRecordsAfter,
  statAgyBackgroundLog,
  type AgyTranscriptCache
} from './agy-transcript'

/** Antigravity 单条 rule 文件上限 24,000 字节；留出 frontmatter 余量确保不被静默截断 */
const AGY_RULE_BODY_MAX_BYTES = 20_000

function trimUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffix = '\n…（宿主指令已按 agy 单条规则字节上限截断，请调用 agentdeck_context 获取完整实时状态）'
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let end = Math.min(text.length, budget)
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > budget) {
    end -= Math.max(1, Math.ceil((Buffer.byteLength(text.slice(0, end), 'utf8') - budget) / 3))
  }
  return text.slice(0, end) + suffix
}

/**
 * 为 agy 会话构造稳定、独立的 overlay 目录（经 `--add-dir` 挂载，零污染用户工作区）：
 * - `.agents/mcp_config.json`：按会话注入 AgentDeck Streamable HTTP MCP 端点与 Bearer Token，
 *   只把本会话实际暴露给该角色的工具设 `eager: true`（免去额外按需加载，同时避免 solo/worker 过度暴露）；
 * - `.agents/rules/agentdeck-host.md`：`trigger: always_on` 规则，随系统规则层注入；
 * - 同一会话（及携带相同 taskId/resumeSessionId 的续聊/恢复）复用同一确定性目录路径，
 *   避免 `<RULE[...agentdeck-host.md]>` 路径每轮变化破坏 Prompt Cache；仅在 session.close()/启动失败时清理。
 */
function resolveAgyOverlayDir(stableKey?: string): string {
  const trimmed = stableKey?.trim()
  if (trimmed) {
    const hash = createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 16)
    return path.join(os.tmpdir(), `agentdeck-agy-ctx-${hash}`)
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-agy-ctx-'))
}

function syncAgyOverlayDir(dir: string, systemPrompt?: string, mcpEndpoint?: BackendMcpEndpoint): void {
  const hasPrompt = !!systemPrompt?.trim()
  const agentsDir = path.join(dir, '.agents')
  fs.mkdirSync(agentsDir, { recursive: true })
  if (mcpEndpoint) {
    const eagerTools: Record<string, { eager: true }> = {}
    const exposedTools = mcpEndpoint.toolNames?.length
      ? mcpEndpoint.toolNames
      : Object.values(AGENTDECK_MCP_TOOLS)
    for (const toolName of exposedTools) {
      eagerTools[toolName] = { eager: true }
    }
    fs.writeFileSync(
      path.join(agentsDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          [mcpEndpoint.serverName]: {
            serverUrl: mcpEndpoint.url,
            headers: { Authorization: `Bearer ${mcpEndpoint.token}` },
            tools: eagerTools
          }
        }
      }, null, 2),
      'utf8'
    )
  }
  if (hasPrompt) {
    const rulesDir = path.join(agentsDir, 'rules')
    fs.mkdirSync(rulesDir, { recursive: true })
    const body = trimUtf8Bytes(systemPrompt!.trim(), AGY_RULE_BODY_MAX_BYTES)
    const content = [
      '---',
      'trigger: always_on',
      'description: "AgentDeck host platform framing, role boundaries, and collaboration contract"',
      '---',
      '',
      body,
      ''
    ].join('\n')
    fs.writeFileSync(path.join(rulesDir, 'agentdeck-host.md'), content, 'utf8')
  }
}

/** agy --effort 只收这四档（实测默认旗舰系列无 max 档，最高为 xhigh） */
const AGY_EFFORT_VALUES: readonly string[] = ['low', 'medium', 'high', 'xhigh']
/** agy 的思考协议梯子（协议表 agy-effort，无关闭档）：关/低 → low、中 → medium、高 → high、超高/极致 → xhigh */
const AGY_EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh']

/**
 * 思考档位 → agy --effort 原生档。默认走协议表 agy-effort（off 落最低档 low，和旧行为一致）；
 * agent 显式设了思考协议/自定义梯子时用它换算，结果超出 agy 词表时回退默认梯子换算。
 */
export function agyEffortLevel(thinking: ThinkingLevel, thinkingProtocol?: string): string {
  const explicit = explicitThinkingLadder(thinkingProtocol)
  const ladder = explicit?.length ? explicit : AGY_EFFORT_LADDER
  const value = resolveThinkingLevel(ladder, thinking, { canDisable: false }).value
  return AGY_EFFORT_VALUES.includes(value) ? value : resolveThinkingLevel(AGY_EFFORT_LADDER, thinking, { canDisable: false }).value
}

/** 模型名是否已自带思考档位后缀（如 gemini-3.8-flash-low / Gemini 4 Neon (High)）：
 *  实测 agy 收到自带档位的 --model 与不同的 --effort 会直接报 conflicts with --effort 失败。 */
export function hasExplicitEffort(model: string): boolean {
  return /(?:-(?:low|medium|high|xhigh|max)|\s*\((?:low|medium|high|xhigh|max)\))$/i.test(model.trim())
}

/**
 * 解析 agy 可执行文件：优先 PATH（支持测试伪装与常规安装），
 * 找不到时兜底检查官方安装脚本默认落点（Windows: %LOCALAPPDATA%\agy\bin\agy.exe；
 * POSIX: ~/.local/bin/agy），避免 Electron 先于安装启动、未继承新 PATH 时误报未安装。
 */
export function resolveAgy(options?: { disableFallback?: boolean }): ResolvedCli | null {
  const onPath = resolveCli('agy')
  if (onPath) return onPath
  if (options?.disableFallback || process.env.AGENTDECK_AGY_DISABLE_FALLBACK === '1') return null
  const candidate = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
    : path.join(os.homedir(), '.local', 'bin', 'agy')
  try {
    if (fs.existsSync(candidate)) return { command: candidate, prefixArgs: [], origin: candidate }
  } catch {}
  return null
}

/** 解析 `agy models` 的 stdout（每行 `<slug>\t<Display Name>`）为去重后的模型 slug 列表 */
export function parseAgyModelsOutput(stdout: string): string[] {
  const seen = new Set<string>()
  const models: string[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const slug = line.split('\t')[0]?.trim() ?? ''
    if (!slug || /\s/.test(slug) || slug.endsWith(':')) continue
    if (seen.has(slug)) continue
    seen.add(slug)
    models.push(slug)
  }
  return models
}

/** 在线拉取 agy 可用模型目录（失败静默返回空表，不阻断 Agent 表单编辑） */
export function listAgyModels(): Promise<{ models: string[] }> {
  return new Promise((resolve) => {
    const resolved = resolveAgy()
    if (!resolved) return resolve({ models: [] })
    execFile(resolved.command, [...resolved.prefixArgs, 'models'], { timeout: 15_000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve({ models: [] })
      resolve({ models: parseAgyModelsOutput(stdout) })
    })
  })
}

interface StepUsageTotals {
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cacheReadTokens: number
  totalTokens: number
}

function extractStepUsage(raw: Record<string, unknown>): StepUsageTotals | null {
  const inputTokens = jsonNumber(raw.input_tokens)
  const outputTokens = jsonNumber(raw.output_tokens)
  const thinkingTokens = jsonNumber(raw.thinking_tokens) ?? 0
  const cacheReadTokens = jsonNumber(raw.cache_read_tokens) ?? 0
  const totalTokens = jsonNumber(raw.total_tokens)
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return null
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    thinkingTokens,
    cacheReadTokens,
    totalTokens: totalTokens ?? ((inputTokens ?? 0) + (outputTokens ?? 0))
  }
}

export function createAgyBackend(): AgentBackend {
  const runOnce = (
    prompt: string,
    workdir: string,
    resumeSessionId: string | undefined,
    events: BackendSessionEvents,
    model?: string,
    thinking?: ThinkingLevel,
    /** 本会话当前进程句柄落点：stop/close 只杀自己会话的进程，多任务并发不再串杀/漏杀；escape 供会话透传 completeBackgroundWait 逃生舱；detachDegraded 供监测降级无损释放逻辑回合 */
    onSpawn?: (runner: Pick<CliJsonlRunner, 'kill' | 'isDetached' | 'exited'>, escape: () => Promise<{ ok: boolean; error?: string }>, detachDegraded?: (reason?: string) => void) => void,
    systemPrompt?: string,
    mcpEndpoint?: BackendMcpEndpoint,
    overlayDir?: string,
    idleTimeoutMs?: number,
    thinkingProtocol?: string
  ): Promise<{ sessionId: string } & BackendTurnResult> => {
    const emit = (e: Omit<TaskEvent, 'seq' | 'ts'>) => events.onEvent({ ...e, ts: Date.now() })
    const resolved = resolveAgy()
    if (!resolved) return Promise.reject(new Error('PATH 或默认安装路径上找不到 agy'))
    if (overlayDir) {
      try {
        syncAgyOverlayDir(overlayDir, systemPrompt, mcpEndpoint)
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)))
      }
    }
    const trimmedModel = model?.trim() || ''
    /** 当前活跃模型（初始取 model 入参；init / 旁路 transcript 直报时更新，供窗口上限与上报标注） */
    let activeModel = trimmedModel
    const effort = thinking && (!trimmedModel || !hasExplicitEffort(trimmedModel)) ? agyEffortLevel(thinking, thinkingProtocol) : undefined
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--dangerously-skip-permissions',
      ...(overlayDir ? ['--add-dir', overlayDir] : []),
      ...(trimmedModel ? ['--model', trimmedModel] : []),
      ...(effort ? ['--effort', effort] : []),
      ...(resumeSessionId ? ['--resume', resumeSessionId] : [])
    ]
    const stdinPayload = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n'

    const turnStartedAt = Date.now()
    // 续聊前先读取既有 transcript.jsonl 最大 step_index，严防旁路探测误回放历史回合步骤
    const baseMaxStepIndex = resumeSessionId ? readAgyTranscriptMaxStep(resumeSessionId) : -1
    let sessionId = resumeSessionId ?? ''
    let emittedSessionId = ''
    const noteSessionId = (candidate: string) => {
      const next = candidate.trim()
      if (!next) return
      sessionId = next
      if (emittedSessionId !== next) {
        emittedSessionId = next
        events.onSessionId?.(next)
      }
    }

    /** 工具步骤状态去重：同一 step_index 可能收到多条 ACTIVE 或重复 DONE */
    const startedTools = new Map<number, { name: string; edit: ToolEditMeta | null }>()
    const completedTools = new Set<number>()
    /** stdout 已启动但尚未归还的工具步骤（用于队头阻塞检测与最小 step_index 锚点） */
    const openToolSteps = new Map<number, { name: string; label: string; startedAt: number }>()
    /** 按 step_index 聚合本轮每个 agent_response 的文本，供 delegationText 扫描全轮中间发言 */
    const agentStepTexts = new Map<number, string>()
    const stdoutTextSteps = new Set<number>()
    const sideChannelTextSteps = new Set<number>()
    let anonymousStepSeq = -1
    /** 按 step_index 去重记录本轮 DONE 步骤的增量用量（避免 result.usage 跨轮累计导致重复计费） */
    const stepUsages = new Map<number, StepUsageTotals>()
    /** 已上报过上下文占用的步骤（stdout 与 transcript 旁路对同一步骤只报一次） */
    const contextUsageSteps = new Set<number>()
    /**
     * 实时上报单步上下文占用。实测 agy 的 `input_tokens` 是**未命中缓存的增量输入**
     * （不含 cache_read_tokens），因此当步真实上下文占用 = input + cache_read + output。
     */
    const reportStepContextUsage = (stepIndex: number | undefined, usage: StepUsageTotals) => {
      if (stepIndex !== undefined) {
        if (contextUsageSteps.has(stepIndex)) return
        contextUsageSteps.add(stepIndex)
      }
      const totalInput = usage.inputTokens + usage.cacheReadTokens
      const usedTokens = totalInput + usage.outputTokens
      if (usedTokens <= 0) return
      events.onContextUsage?.({
        usedTokens,
        inputTokens: totalInput,
        cacheReadTokens: usage.cacheReadTokens,
        outputTokens: usage.outputTokens,
        ...(usage.thinkingTokens > 0 ? { reasoningTokens: usage.thinkingTokens } : {}),
        ...(activeModel ? { model: activeModel } : {})
      })
    }

    // ---- 后台活动台账与等待态 ----
    // agy（1.5.30+ 实测）对后台 run_command / schedule / invoke_subagent 会在进程内等全部回调
    // 完成后才发唯一一个 event:"result"；且 run_command 后台运行期间在 stream-json 中不会发 DONE，
    // 而是停在 ACTIVE 并按 step_index 队头阻塞后续 stdout 输出（真实进展落盘在 transcript.jsonl）。
    const bgTasks = new Map<string, BackgroundTaskRecord>()
    /** step_index → bgTaskId 精确映射（stdout 终态归还或 transcript 清理时按确切 id 移除） */
    const bgTasksByStep = new Map<number, string>()
    /** bgTaskId → 本地后台日志路径（用于 stat 感知活跃输出与识别静默孤儿） */
    const bgLogPaths = new Map<string, string>()
    /** system_message 同一步骤可能先后发 ACTIVE/DONE，且可能由旁路先读到，按 stepIndex 去重 */
    const handledSystemSteps = new Set<number>()
    let bgWaiting = false
    let bgWaitSince = 0
    /** M4 唯一后台等待监测句柄（经宿主 MonitorManager 或独立单次实例裁决，绝不保留双定时器） */
    let bgWaitController: BackgroundWaitController | undefined
    let bgWaitProgress: MonitorEventProgress | undefined
    let bgWaitTaskLiveness: Readonly<Record<string, MonitorEventLiveness>> | undefined
    let holProbeTimer: NodeJS.Timeout | undefined
    let holPollTimer: NodeJS.Timeout | undefined
    let holActive = false
    let transcriptCache: AgyTranscriptCache | undefined
    let transcriptCursorStep = baseMaxStepIndex
    const pendingTranscriptToolCalls: Array<{ name: string; rawArgs: string; label: string; killTaskId?: string }> = []
    let anonymousBgSeq = 0
    // ---- M3 观测信号（只增发可选 onMonitorSignal；调用方未提供时零开销，不改任何静默/上限裁决）----
    const bgObservation = (
      rec: BackgroundTaskRecord,
      event: BackendBackgroundObservation['event'],
      extra?: { status?: string; outcome?: BackendBackgroundObservation['outcome'] }
    ): BackendBackgroundObservation => ({
      event,
      providerTaskId: rec.taskId,
      providerSessionId: sessionId || undefined,
      kind: rec.kind ?? 'other',
      label: rec.label,
      ...(rec.command ? { command: rec.command } : {}),
      ...(rec.outputPath ? { outputPath: rec.outputPath } : {}),
      ...(rec.outputBytes !== undefined ? { outputBytes: rec.outputBytes } : {}),
      ...(rec.outputSignature !== undefined ? { outputSignature: rec.outputSignature } : {}),
      startedAt: rec.startedAt,
      lastActivityAt: rec.lastActivityAt,
      ...(extra?.status ? { status: extra.status } : {}),
      ...(extra?.outcome ? { outcome: extra.outcome } : {}),
      inTurn: !bgWaiting
    })
    const emitBgSignal = (
      rec: BackgroundTaskRecord,
      event: BackendBackgroundObservation['event'],
      extra?: { status?: string; outcome?: BackendBackgroundObservation['outcome'] }
    ) => events.onMonitorSignal?.({ type: 'background-task', observation: bgObservation(rec, event, extra) })
    const registerBg = (
      stepIndex: number | undefined,
      kind: BackgroundTaskKind,
      label: string,
      opts?: { taskId?: string; startedAt?: number; logPath?: string }
    ) => {
      const id = opts?.taskId?.trim() || `agy_bg_${stepIndex ?? ++anonymousBgSeq}`
      const now = Date.now()
      const prev = bgTasks.get(id)
      const logStat = opts?.logPath ? statAgyBackgroundLog(opts.logPath) : null
      const startedAt = prev?.startedAt ?? opts?.startedAt ?? now
      const lastActivityAt = Math.max(prev?.lastActivityAt ?? 0, startedAt, logStat?.mtimeMs ?? 0)
      bgTasks.set(id, {
        taskId: id,
        label: label || prev?.label || kind,
        kind,
        startedAt,
        lastActivityAt: lastActivityAt || now,
        // M3：输出文件路径线索（本进程后台日志）；已有线索不丢
        outputPath: opts?.logPath ?? prev?.outputPath,
        ...(logStat ? { outputBytes: logStat.size, outputSignature: logStat.signature } : prev?.outputBytes !== undefined ? { outputBytes: prev.outputBytes, outputSignature: prev.outputSignature } : {})
      })
      if (stepIndex !== undefined) bgTasksByStep.set(stepIndex, id)
      if (opts?.logPath) bgLogPaths.set(id, opts.logPath)
      // M3 观测：首次登记发 registered；已知条目仅在输出路径新增/字节指纹变化时发 updated
      const merged = bgTasks.get(id)
      if (merged) {
        if (!prev) emitBgSignal(merged, 'registered', { status: 'running' })
        else {
          const outputPathAdded = !!merged.outputPath && merged.outputPath !== prev.outputPath
          const outputChanged = merged.outputBytes !== undefined && merged.outputBytes !== prev.outputBytes
          if (outputPathAdded || outputChanged) emitBgSignal(merged, 'updated')
        }
      }
      return id
    }
    /** 移除真实存在的后台任务并发 terminal 观测（终态信号：step_update DONE/ERROR、transcript
     *  DONE/ERROR/FAILED、SYSTEM_MESSAGE finished、kill 等才允许走到这里）；
     *  无确证结果（如启发式弹出或未带退出码的通知）绝不捏造 completed/succeeded，保留未知 outcome */
    const removeBgTask = (taskId: string, terminal?: { status?: string; outcome?: 'succeeded' | 'failed' | 'lost' }) => {
      const removed = bgTasks.get(taskId)
      bgTasks.delete(taskId)
      bgLogPaths.delete(taskId)
      for (const [step, mapped] of bgTasksByStep.entries()) {
        if (mapped === taskId) bgTasksByStep.delete(step)
      }
      if (removed) {
        emitBgSignal(removed, 'terminal', {
          ...(terminal?.status ? { status: terminal.status } : {}),
          ...(terminal?.outcome ? { outcome: terminal.outcome } : {})
        })
      }
    }
    /** 启发式出队最老任务（保留既有唤醒/收尾行为，M3 观测绝不把启发式弹出伪造成 succeeded） */
    const popOldestBgTask = () => {
      const oldest = bgTasks.keys().next().value
      if (oldest !== undefined) removeBgTask(oldest)
    }
    const clearBgTimers = (
      outcome: 'settled' | 'manual-complete' | 'released' = 'released',
      releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
    ) => {
      bgWaitProgress = undefined
      bgWaitTaskLiveness = undefined
      const ctrl = bgWaitController
      bgWaitController = undefined
      ctrl?.finish(outcome, releaseReason)
    }
    const clearHolTimers = () => {
      if (holProbeTimer) { clearTimeout(holProbeTimer); holProbeTimer = undefined }
      if (holPollTimer) { clearInterval(holPollTimer); holPollTimer = undefined }
    }
    /** 退出等待态：清定时器并回传 null 快照；message 为唤醒状态行文案 */
    const wakeBg = (
      message?: string,
      outcome: 'settled' | 'manual-complete' | 'released' = 'settled',
      releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
    ) => {
      if (!bgWaiting) return
      bgWaiting = false
      bgWaitGen++
      clearBgTimers(outcome, releaseReason)
      runner.resumeIdle()
      if (message) emit({ kind: 'status', text: message })
      events.onBackgroundWait?.(null)
    }
    const streamedSteps = () =>
      [...agentStepTexts.entries()]
        .sort(([a], [b]) => {
          if (a >= 0 && b >= 0) return a - b
          if (a < 0 && b < 0) return b - a
          return a >= 0 ? -1 : 1
        })
        .map(([, s]) => s.trim())
        .filter(Boolean)
    const emitStepUsageSums = (durationMs: number): number | undefined => {
      if (!stepUsages.size) return undefined
      let inputTokens = 0
      let outputTokens = 0
      let thinkingTokens = 0
      let cacheReadTokens = 0
      let sumTotal = 0
      for (const u of stepUsages.values()) {
        inputTokens += u.inputTokens
        outputTokens += u.outputTokens
        thinkingTokens += u.thinkingTokens
        cacheReadTokens += u.cacheReadTokens
        sumTotal += u.totalTokens
      }
      emit({ kind: 'usage', data: { inputTokens, outputTokens, totalTokens: sumTotal, thinkingTokens, cacheReadTokens, durationMs } })
      return sumTotal
    }
    const bgSnapshot = () =>
      buildBackgroundWaitSnapshot({
        since: bgWaitSince,
        tasks: [...bgTasks.values()].map((t) => {
          const liveness = bgWaitTaskLiveness?.[t.taskId]
          return liveness ? { ...t, liveness } : t
        }),
        canCompleteNow: streamedSteps().length > 0,
        ...(bgWaitProgress ? { progress: bgWaitProgress } : {})
      })
    /** 无 result 的后台等待期按最新已流出文本收尾（人工逃生舱用）：补发 usage + final 保持与正常收口一致 */
    const finishWithStreamed = () => {
      const streamed = streamedSteps()
      const response = streamed.length ? streamed[streamed.length - 1] : ''
      const durationMs = Math.max(0, Date.now() - turnStartedAt)
      const totalTokens = emitStepUsageSums(durationMs)
      if (response) emit({ kind: 'final', text: response })
      finish(true, response, undefined, streamed.length ? streamed.join('\n') : undefined, totalTokens)
    }

    let bgWaitGen = 0
    let settled = false
    let settle!: (v: { sessionId: string } & BackendTurnResult) => void
    const done = new Promise<{ sessionId: string } & BackendTurnResult>((r) => (settle = r))
    const finish = (
      ok: boolean,
      response: string,
      error?: string,
      delegationText?: string,
      tokenCount?: number,
      endReason?: BackendTurnEndReason
    ) => {
      if (settled) return
      settled = true
      clearHolTimers()
      bgTasks.clear()
      bgTasksByStep.clear()
      bgLogPaths.clear()
      wakeBg(undefined, ok ? 'settled' : 'released')
      const durationMs = Math.max(0, Date.now() - turnStartedAt)
      const payload: BackendTurnResult = {
        response,
        ok,
        ...(error ? { error } : {}),
        ...(endReason ? { endReason } : {}),
        ...(tokenCount !== undefined ? { tokenCount } : {}),
        durationMs,
        ...(delegationText ? { delegationText } : {})
      }
      events.onTurnEnd(payload)
      settle({ sessionId, ...payload })
    }
    const enterBgWait = () => {
      if (bgWaiting) {
        bgWaitController?.noteProgress(`agy:reenter:${[...bgTasks.keys()].sort().join(',')}:${Date.now()}`, 'target-status')
        events.onBackgroundWait?.(bgSnapshot())
        return
      }
      bgWaiting = true
      const myWaitGen = ++bgWaitGen
      bgWaitSince = Date.now()
      bgWaitProgress = undefined
      bgWaitTaskLiveness = undefined
      emit({ kind: 'status', text: `⏳ Antigravity 后台任务/子代理运行中（${bgTasks.size} 个：${[...bgTasks.values()].map((t) => t.label).join('、')}），跑完会自动继续` })
      events.onBackgroundWait?.(bgSnapshot())
      // M6（I05 / §2.2）：进入 post-turn 后台等待时冻结 CLI 进程空转监测（宿主同步冻结回合看门狗），
      // 撤除 bgHeartbeat 伪造心跳定时器，由 background-task 监测器唯一裁决。
      runner.pauseIdle()
      const monitorReq: BackgroundWaitMonitorRequest = {
        since: bgWaitSince,
        tasks: () => [...bgTasks.values()].map((t) => ({
          taskId: t.taskId,
          label: t.label,
          kind: t.kind,
          startedAt: t.startedAt,
          lastActivityAt: t.lastActivityAt,
          outputPath: t.outputPath,
          outputBytes: t.outputBytes,
          outputSignature: t.outputSignature
        })),
        onStateChange: (update) => {
          if (settled || !bgWaiting || bgWaitGen !== myWaitGen || bgTasks.size === 0) return
          const prevProgress = bgWaitProgress
          bgWaitProgress = update.progress
          bgWaitTaskLiveness = update.taskLiveness
          // 进入静默/停滞提醒时只读复查一次 transcript 与后台日志；按等待代次 myWaitGen 防重入覆盖新等待（I06）
          if (update.progress === 'quiet' || update.progress === 'stalled') {
            try { pollTranscript(true) } catch {}
            if (settled || !bgWaiting || bgWaitGen !== myWaitGen || bgTasks.size === 0) return
            if (bgWaitProgress !== update.progress) return
          }
          events.onBackgroundWait?.(bgSnapshot())
          if (update.progress === 'stalled' && prevProgress !== 'stalled') {
            const labels = [...bgTasks.values()].map((t) => t.label).join('、')
            emit({ kind: 'status', text: `⏳ Antigravity 后台任务持续 ${formatBgDuration(bgStaleCapMs())} 无新输出（存活状态未知，未自动取消：${labels}），继续等待或手动跳过` })
          }
        },
        onCapped: () => {
          if (settled || !bgWaiting || bgWaitGen !== myWaitGen) return
          // I06/I07：总上限到期绝不按 ok:true 伪造成功，绝不调用 runner.kill() 树杀后台子进程（改走 runner.detach() 释放逻辑回合与空闲看门狗），
          // 不把半截回复发成 final，保留已累加步骤用量，并经结构化 endReason 禁止自动重试
          const labels = [...bgTasks.values()].map((t) => t.label).join('、')
          const capError = `等待 Antigravity 后台任务达到总上限（${formatBgDuration(bgWaitCapMs())}），结果尚未确认（未取消后台任务：${labels}）`
          try {
            emit({ kind: 'status', text: `⚠ ${capError}` })
            const streamed = streamedSteps()
            const response = streamed.length ? streamed[streamed.length - 1] : ''
            const durationMs = Math.max(0, Date.now() - turnStartedAt)
            const totalTokens = emitStepUsageSums(durationMs)
            finish(false, response, capError, streamed.length ? streamed.join('\n') : undefined, totalTokens, 'background-wait-capped')
          } finally {
            runner.detach()
          }
        },
        onReleased: (reason) => {
          if (settled || !bgWaiting || bgWaitGen !== myWaitGen) return
          const labels = [...bgTasks.values()].map((t) => t.label).join('、')
          const degradedError = reason === 'caller-inactive'
            ? `Antigravity 后台任务等待已随运行失活释放，结果尚未确认（未取消后台任务：${labels}）`
            : `Antigravity 后台任务监测已降级或释放，结果尚未确认（未取消后台任务：${labels}）`
          try {
            emit({ kind: 'status', text: `⚠ ${degradedError}` })
            const streamed = streamedSteps()
            const response = streamed.length ? streamed[streamed.length - 1] : ''
            const durationMs = Math.max(0, Date.now() - turnStartedAt)
            const totalTokens = emitStepUsageSums(durationMs)
            finish(false, response, degradedError, streamed.length ? streamed.join('\n') : undefined, totalTokens, 'background-wait-degraded')
          } finally {
            runner.detach()
          }
        }
      }
      const nextCtrl = events.onBackgroundWaitStart
        ? events.onBackgroundWaitStart(monitorReq)
        : attachBackgroundWaitMonitor(monitorReq)
      if (bgWaiting && !settled && bgWaitGen === myWaitGen) bgWaitController = nextCtrl
      if (holActive || bgLogPaths.size > 0) startHolPolling()
    }
    const refreshBgLogActivity = (): boolean => {
      let anyProgress = false
      const progressedIds: string[] = []
      for (const [taskId, logPath] of bgLogPaths.entries()) {
        const rec = bgTasks.get(taskId)
        if (!rec) continue
        const st = statAgyBackgroundLog(logPath)
        if (!st) continue
        if (rec.outputSignature !== undefined && rec.outputSignature !== st.signature) {
          rec.outputBytes = st.size
          rec.outputSignature = st.signature
          rec.lastActivityAt = Math.max(Date.now(), st.mtimeMs)
          anyProgress = true
          progressedIds.push(taskId)
        } else if (rec.outputSignature === undefined) {
          rec.outputBytes = st.size
          rec.outputSignature = st.signature
          if (st.mtimeMs > rec.lastActivityAt) rec.lastActivityAt = st.mtimeMs
          progressedIds.push(taskId)
        }
      }
      // M3 观测：日志活性感知到真实输出的条目发 updated（首次补指纹也算可见变化）
      for (const taskId of progressedIds) {
        const rec = bgTasks.get(taskId)
        if (rec) emitBgSignal(rec, 'updated')
      }
      if (anyProgress && bgWaiting && !settled) {
        for (const taskId of progressedIds) {
          const rec = bgTasks.get(taskId)
          if (rec?.outputSignature) bgWaitController?.noteProgress(`agy:log:${taskId}:${rec.outputSignature}`, 'target-status', taskId)
        }
        events.onBackgroundWait?.(bgSnapshot())
      }
      return anyProgress
    }
    const startHolPolling = () => {
      if (holPollTimer || settled) return
      if (holProbeTimer) { clearTimeout(holProbeTimer); holProbeTimer = undefined }
      holPollTimer = setInterval(() => {
        if (settled) { clearHolTimers(); return }
        pollTranscript(false)
      }, agyHolPollMs())
    }
    const scheduleHolProbe = () => {
      if (settled || holActive || openToolSteps.size === 0) return
      if (holProbeTimer) clearTimeout(holProbeTimer)
      holProbeTimer = setTimeout(() => {
        holProbeTimer = undefined
        if (settled || holActive || openToolSteps.size === 0) return
        pollTranscript(false)
        if (!settled && !holActive && openToolSteps.size > 0) scheduleHolProbe()
      }, agyHolProbeDelayMs())
    }
    const pollTranscript = (recheckOnly: boolean) => {
      if (settled || !sessionId) return
      refreshBgLogActivity()
      const minOpenStep = openToolSteps.size > 0 ? Math.min(...openToolSteps.keys()) : undefined
      if (!holActive && minOpenStep === undefined) return
      // 仅首次由未归还工具触发探测时，把游标前进到该阻塞 step 之前，确保不重扫此前已走过 stdout 的步骤
      if (!holActive && minOpenStep !== undefined && transcriptCursorStep < minOpenStep - 1) {
        transcriptCursorStep = minOpenStep - 1
      }
      const { records, changed, nextCache } = readAgyTranscriptRecordsAfter(sessionId, baseMaxStepIndex, transcriptCache)
      transcriptCache = nextCache
      if (!records.length) return
      if (!changed && !recheckOnly && holActive) return

      const fresh = records.filter((r) => r.stepIndex > transcriptCursorStep)
      if (!fresh.length) return

      // 判定是否真正处于队头阻塞：
      // 1) 未归还工具本身在 transcript 中已是 RUNNING 后台任务；或
      // 2) transcript 中已出现 stepIndex > minOpenStep 的后续步骤（明证 stdout 被卡在 minOpenStep）。
      if (!holActive) {
        const hasBgBlocker = fresh.some((r) =>
          r.type === 'GENERIC' && r.status === 'RUNNING' && !!parseAgyBackgroundTaskFromContent(r.content, sessionId)
        )
        const hasStepsBeyondBlocker = minOpenStep !== undefined && fresh.some((r) => r.stepIndex > minOpenStep)
        if (!hasBgBlocker && !hasStepsBeyondBlocker) return
        holActive = true
        startHolPolling()
      }

      let sawNewProgress = false
      for (const r of fresh) {
        transcriptCursorStep = Math.max(transcriptCursorStep, r.stepIndex)

        if (r.type === 'GENERIC' && r.status === 'RUNNING') {
          const parsedBg = parseAgyBackgroundTaskFromContent(r.content, sessionId)
          if (!parsedBg) continue
          if (completedTools.has(r.stepIndex)) continue
          sawNewProgress = true
          const openMeta = openToolSteps.get(r.stepIndex)
          const queuedCall = !openMeta ? pendingTranscriptToolCalls.shift() : undefined
          const toolName = openMeta?.name || queuedCall?.name || 'run_command'
          const label = openMeta?.label || queuedCall?.label || parsedBg.labelHint || toolName
          if (!startedTools.has(r.stepIndex)) {
            const rawArgs = queuedCall?.rawArgs ?? ''
            const edit = parseEditMeta(toolName, rawArgs)
            startedTools.set(r.stepIndex, { name: toolName, edit })
            emit(toolEvent('started', toolName, { args: rawArgs.slice(0, 200), toolId: String(r.stepIndex) }, edit))
          }
          registerBg(r.stepIndex, 'bash', label, {
            taskId: parsedBg.taskId,
            startedAt: r.createdAtMs ?? openMeta?.startedAt,
            logPath: parsedBg.logPath
          })
          if (bgWaiting) {
            bgWaitController?.noteProgress(`agy:reg:${parsedBg.taskId}:${r.stepIndex}`, 'target-status', parsedBg.taskId)
            events.onBackgroundWait?.(bgSnapshot())
          }
          continue
        }

        if (r.type === 'GENERIC' && (r.status === 'DONE' || r.status === 'ERROR' || r.status === 'FAILED')) {
          const queuedCall = !startedTools.has(r.stepIndex) ? pendingTranscriptToolCalls.shift() : undefined
          if (!completedTools.has(r.stepIndex)) {
            sawNewProgress = true
            const prev = startedTools.get(r.stepIndex)
            const toolName = prev?.name || queuedCall?.name || 'tool'
            const rawArgs = queuedCall?.rawArgs ?? ''
            const edit = prev?.edit ?? parseEditMeta(toolName, rawArgs)
            if (!startedTools.has(r.stepIndex)) {
              startedTools.set(r.stepIndex, { name: toolName, edit })
              emit(toolEvent('started', toolName, { args: rawArgs.slice(0, 200), toolId: String(r.stepIndex) }, edit))
            }
            completedTools.add(r.stepIndex)
            openToolSteps.delete(r.stepIndex)
            const ok = r.status === 'DONE' && (r.exitCode === undefined || r.exitCode === 0)
            emit(toolEvent('result', toolName, { ok, preview: r.content.slice(0, 300), toolId: String(r.stepIndex) }, edit))
            const mappedBg = bgTasksByStep.get(r.stepIndex)
            if (mappedBg) {
              removeBgTask(mappedBg, { status: ok ? 'completed' : 'failed', outcome: ok ? 'succeeded' : 'failed' })
            }
            if (queuedCall?.killTaskId) removeBgTask(queuedCall.killTaskId, { status: 'cancelled', outcome: 'failed' })
          }
          continue
        }

        if (r.type === 'SYSTEM_MESSAGE') {
          if (handledSystemSteps.has(r.stepIndex)) continue
          handledSystemSteps.add(r.stepIndex)
          const sig = parseAgySystemMessageBgSignal(r.content)
          if (!sig || sig.kind === 'restart_notice') continue
          sawNewProgress = true
          if (sig.kind === 'still_running' && sig.taskId) {
            const rec = bgTasks.get(sig.taskId)
            if (rec) {
              rec.lastActivityAt = Date.now()
              if (bgWaiting) {
                bgWaitController?.noteProgress(`agy:still:${sig.taskId}:${r.stepIndex}`, 'target-status', sig.taskId)
                events.onBackgroundWait?.(bgSnapshot())
              }
            }
          } else if (sig.kind === 'finished') {
            if (sig.taskId && bgTasks.has(sig.taskId)) {
              const content = r.content ?? ''
              const explicitSucceeded = /\bexited with code 0\b/i.test(content)
              const explicitFailed = /\bexited with code [1-9]\d*\b|\b(?:failed|was cancelled|terminated)\b/i.test(content)
              removeBgTask(
                sig.taskId,
                explicitSucceeded
                  ? { status: 'completed', outcome: 'succeeded' }
                  : explicitFailed
                    ? { status: 'failed', outcome: 'failed' }
                    : undefined
              )
            } else if (!sig.taskId) popOldestBgTask()
            if (bgWaiting) wakeBg('▶ 后台回调已到达，继续执行')
          }
          continue
        }

        if (r.type === 'PLANNER_RESPONSE' && r.status === 'DONE') {
          sawNewProgress = true
          const recordModel = r.model?.trim()
          if (recordModel) activeModel = recordModel
          if (r.usage && !stepUsages.has(r.stepIndex)) {
            stepUsages.set(r.stepIndex, r.usage)
          }
          if (r.usage) reportStepContextUsage(r.stepIndex, r.usage)
          if (r.toolCalls.length > 0) {
            if (bgWaiting) wakeBg()
            for (const tc of r.toolCalls) {
              const rawArgs = stringifyToolArgs(tc.args)
              const params = isJsonObject(tc.args) ? tc.args : {}
              const label = jsonString(params.toolSummary) || jsonString(params.Description) || jsonString(params.Role) || jsonString(params.CommandLine).slice(0, 100) || tc.name
              const killTaskId = tc.name === 'manage_task' && jsonString(params.Action).toLowerCase() === 'kill'
                ? jsonString(params.TaskId).trim() || undefined
                : undefined
              pendingTranscriptToolCalls.push({ name: tc.name, rawArgs, label, ...(killTaskId ? { killTaskId } : {}) })
            }
          }
          if (r.content.trim() && !stdoutTextSteps.has(r.stepIndex) && !sideChannelTextSteps.has(r.stepIndex)) {
            if (bgWaiting) wakeBg()
            sideChannelTextSteps.add(r.stepIndex)
            agentStepTexts.set(r.stepIndex, r.content)
            emit({ kind: 'text', text: r.content })
          }
        }
      }

      if (sawNewProgress && !settled) {
        events.onTurnActivity?.('transcript')
        runner.touchIdle()
      }

      // 若最新一条有效记录是无新 toolCalls 的 PLANNER_RESPONSE DONE 且仍挂着未结束后台任务：
      // 模型本体已交付文本并等待后台（或已被旧孤儿后台拖死）→ 立即进入等待态拉起横幅与逃生舱
      const latestEffective = [...records].reverse().find((r) => r.type !== 'CHECKPOINT')
      if (
        !settled &&
        bgTasks.size > 0 &&
        latestEffective &&
        latestEffective.type === 'PLANNER_RESPONSE' &&
        latestEffective.status === 'DONE' &&
        latestEffective.toolCalls.length === 0
      ) {
        enterBgWait()
      }
    }
    /** 逃生舱：跳过后台任务等待（显式人工裁决 manual-complete），按当前已流出回复正常完成本逻辑回合 */
    const completeBackgroundWait = async (): Promise<{ ok: boolean; error?: string }> => {
      if (settled || !bgWaiting || streamedSteps().length === 0) return { ok: false, error: '当前不在后台任务等待中' }
      emit({ kind: 'status', text: `✓ 已跳过后台任务等待（已等 ${formatBgDuration(Date.now() - bgWaitSince)}，仍有 ${bgTasks.size} 个后台任务在跑），按当前回复完成本回合` })
      wakeBg(undefined, 'manual-complete')
      finishWithStreamed()
      void runner.kill().catch(() => {})
      return { ok: true }
    }

    const runner = runCliJsonl({
      idleTimeoutMs,
      onTurnMonitorStart: events.onTurnMonitorStart,
      onStderr: () => events.onTurnActivity?.('stderr'),
      command: resolved.command,
      prefixArgs: resolved.prefixArgs,
      args,
      cwd: workdir,
      stdin: stdinPayload,
      onLine: (obj) => {
        if (!isJsonObject(obj)) return
        const j = obj
        events.onTurnActivity?.() // 进程有真实协议行输出属有归属回合活动（attributed-message）
        if (openToolSteps.size > 0 && !holActive) scheduleHolProbe()
        const eventType = jsonString(j.event)

        if (eventType === 'init') {
          const init = jsonObject(j.init)
          noteSessionId(jsonString(j.conversation_id) || jsonString(init.conversation_id))
          const initModel = jsonString(init.model).trim()
          if (initModel) activeModel = initModel
          emit({ kind: 'status', text: initModel ? `agy ${initModel}` : `agy ${sessionId.slice(0, 8)}…` })
          return
        }

        if (eventType === 'step_update') {
          const su = jsonObject(j.step_update)
          if (!sessionId) noteSessionId(jsonString(su.conversation_id))
          const stepIndex = jsonNumber(su.step_index)
          const stepType = jsonString(su.step_type)
          const state = jsonString(su.state).toUpperCase()

          if (stepType === 'system_message') {
            // 后台回调通知到达：逐条出队保留其余仍在跑的后台任务（同 stepIndex 的 ACTIVE/DONE 及旁路已处理的步骤均去重），并唤醒继续执行
            if (stepIndex === undefined || !handledSystemSteps.has(stepIndex)) {
              if (stepIndex !== undefined) handledSystemSteps.add(stepIndex)
              popOldestBgTask()
            }
            if (bgWaiting) wakeBg('▶ 后台回调已到达，继续执行')
            return
          }

          if (stepType === 'agent_response') {
            const delta = jsonString(su.text_delta)
            const alreadyReplayedBySideChannel = stepIndex !== undefined && sideChannelTextSteps.has(stepIndex)
            if (delta && !alreadyReplayedBySideChannel) {
              // 等待期出现新发言 = 回调回合已开始：逐条出队并退出等待态
              if (bgWaiting) {
                popOldestBgTask()
                wakeBg()
              }
              const key = stepIndex ?? anonymousStepSeq--
              if (stepIndex !== undefined) stdoutTextSteps.add(stepIndex)
              agentStepTexts.set(key, (agentStepTexts.get(key) ?? '') + delta)
              emit({ kind: 'text', text: delta })
            }
            if (state === 'DONE' && isJsonObject(su.usage)) {
              const usage = extractStepUsage(su.usage)
              if (usage) {
                reportStepContextUsage(stepIndex, usage)
                if (stepIndex === undefined || !stepUsages.has(stepIndex)) stepUsages.set(stepIndex ?? stepUsages.size, usage)
              }
            }
            // 有已登记后台活动、agent_response 完成（回合文本已交付）而 result 还没来：
            // agy 留在进程内等后台回调，进入等待态续命
            if (state === 'DONE' && bgTasks.size > 0 && !settled) enterBgWait()
            return
          }

          if (stepType === 'tool' || stepType === 'tool_call' || stepType === 'subagent') {
            const info = jsonObject(su.tool_info)
            const name = jsonString(su.tool_name) || jsonString(info.name) || 'tool'
            const rawParams = info.parameters ?? info.arguments
            const isTerminal = state === 'DONE' || state === 'ERROR' || state === 'FAILED' || state === 'CANCELED' || state === 'CANCELLED'

            // 等待期出现新工具活动 = 回调回合已开始：逐条出队并唤醒（同一行若命中后台登记模式会在下方重新登记）
            if (bgWaiting && (stepIndex === undefined || !startedTools.has(stepIndex))) {
              popOldestBgTask()
              wakeBg()
            }

            if (stepIndex === undefined || !startedTools.has(stepIndex)) {
              const rawArgs = stringifyToolArgs(rawParams)
              const edit = parseEditMeta(name, rawArgs)
              if (stepIndex !== undefined) startedTools.set(stepIndex, { name, edit })
              emit(toolEvent('started', name, { args: rawArgs.slice(0, 200), toolId: stepIndex === undefined ? '' : String(stepIndex) }, edit))
            }

            if (!isTerminal && stepIndex !== undefined && !completedTools.has(stepIndex)) {
              const params = isJsonObject(rawParams) ? rawParams : {}
              const toolLabel = jsonString(params.toolSummary) || jsonString(params.Description) || jsonString(params.Role) || jsonString(params.CommandLine).slice(0, 100) || name
              if (!openToolSteps.has(stepIndex)) {
                openToolSteps.set(stepIndex, { name, label: toolLabel, startedAt: Date.now() })
              }
              scheduleHolProbe()
            }

            if (isTerminal && stepIndex !== undefined) {
              openToolSteps.delete(stepIndex)
              const mappedBg = bgTasksByStep.get(stepIndex)
              if (mappedBg) {
                removeBgTask(mappedBg, { status: state === 'DONE' ? 'completed' : 'failed', outcome: state === 'DONE' ? 'succeeded' : 'failed' })
                if (bgWaiting && bgTasks.size === 0) wakeBg('▶ 后台任务已完成，继续执行')
              }
            }

            if (isTerminal && (stepIndex === undefined || !completedTools.has(stepIndex))) {
              if (stepIndex !== undefined) completedTools.add(stepIndex)
              const prev = stepIndex !== undefined ? startedTools.get(stepIndex) : undefined
              const edit = prev?.edit ?? parseEditMeta(name, stringifyToolArgs(rawParams))
              const errText = jsonString(info.error) || jsonString(su.error)
              const outText = typeof info.output === 'string' ? info.output : stringifyToolArgs(info.output)
              const ok = state === 'DONE' && !errText && info.is_error !== true
              const preview = (errText || outText).slice(0, 300)
              const durationSec = jsonNumber(su.duration_seconds)
              emit(toolEvent(
                'result',
                prev?.name || name,
                { ok, preview, toolId: stepIndex === undefined ? '' : String(stepIndex), ...(durationSec !== undefined ? { durationMs: Math.round(durationSec * 1000) } : {}) },
                edit
              ))
              // 后台启动信号登记（agy 对这些工具会在进程内等回调完成才发 result）：
              // invoke_subagent 子代理 / schedule 定时器 / run_workflow 工作流 /
              // run_command 异步后台命令（若流式协议直接返回后台提示文案亦兼容登记）
              if (ok) {
                const params = isJsonObject(rawParams) ? rawParams : {}
                if (stepType === 'subagent') {
                  registerBg(stepIndex, 'subagent', jsonString(params.Role) || jsonString(params.TypeName) || name)
                } else if (name === 'schedule') {
                  registerBg(stepIndex, 'timer', jsonString(params.name) || jsonString(params.label) || jsonString(params.CronExpression) || jsonString(params.Prompt).slice(0, 60) || name)
                } else if (name === 'run_workflow') {
                  registerBg(stepIndex, 'workflow', jsonString(params.Description) || jsonString(params.name) || jsonString(params.workflow) || name)
                } else if (name === 'run_command' && /running (?:in|as a) background task|background task with task id/i.test(outText)) {
                  registerBg(stepIndex, 'bash', jsonString(params.toolSummary) || jsonString(params.CommandLine) || jsonString(params.command) || name)
                }
              }
              if (openToolSteps.size === 0 && bgTasks.size === 0) {
                holActive = false
                clearHolTimers()
              }
            }
          }
          return
        }

        if (eventType === 'result') {
          const res = isJsonObject(j.result) ? j.result : j
          noteSessionId(jsonString(res.conversation_id) || jsonString(j.conversation_id))
          const status = jsonString(res.status).toUpperCase()
          const ok = status === 'SUCCESS' || status === 'OK'
          const streamed = streamedSteps()
          const response = jsonString(res.response) || (streamed.length ? streamed[streamed.length - 1] : '')
          const delegationText = streamed.length ? streamed.join('\n') : (response || undefined)
          const durationMs = Math.max(0, Date.now() - turnStartedAt)

          let totalTokens = emitStepUsageSums(durationMs)
          if (totalTokens === undefined && !resumeSessionId && isJsonObject(res.usage)) {
            const fallback = extractStepUsage(res.usage)
            if (fallback && (fallback.totalTokens > 0 || fallback.inputTokens > 0 || fallback.outputTokens > 0)) {
              totalTokens = fallback.totalTokens
              emit({ kind: 'usage', data: { ...fallback, durationMs } })
            }
          }
          // 整轮没有任何 step 上报上下文占用（如老版本/窄输出）时用 result.usage 兜底补发一次
          if (stepUsages.size === 0 && isJsonObject(res.usage)) {
            const fallback = extractStepUsage(res.usage)
            if (fallback) {
              const totalInput = fallback.inputTokens + fallback.cacheReadTokens
              const usedTokens = totalInput + fallback.outputTokens
              if (usedTokens > 0) {
                events.onContextUsage?.({
                  usedTokens,
                  inputTokens: totalInput,
                  cacheReadTokens: fallback.cacheReadTokens,
                  outputTokens: fallback.outputTokens,
                  ...(fallback.thinkingTokens > 0 ? { reasoningTokens: fallback.thinkingTokens } : {}),
                  ...(activeModel ? { model: activeModel } : {})
                })
              }
            }
          }

          if (ok && response) emit({ kind: 'final', text: response })
          const error = ok ? undefined : (jsonString(res.error) || response || `agy 回合失败 (${status || 'ERROR'})`)
          finish(ok, response, error, delegationText, totalTokens)
        }
      }
    })

    const detachDegraded = (reason?: string) => {
      if (settled) return
      const msg = reason || '回合监测已降级释放，Antigravity 后台任务结果尚未确认（未取消后台进程）'
      try {
        emit({ kind: 'status', text: `⚠ ${msg}` })
        const streamed = streamedSteps()
        const response = streamed.length ? streamed[streamed.length - 1] : ''
        const durationMs = Math.max(0, Date.now() - turnStartedAt)
        const totalTokens = emitStepUsageSums(durationMs)
        finish(false, response, msg, streamed.length ? streamed.join('\n') : undefined, totalTokens, 'background-wait-degraded')
      } finally {
        runner.detach()
      }
    }
    onSpawn?.(runner, completeBackgroundWait, detachDegraded)
    events.onLaunch?.({ stop: () => (runner.isDetached() ? Promise.resolve({ ok: true }) : runner.kill()), detach: detachDegraded, completeBackgroundWait })

    void runner.exited.then((exitInfo) => {
      if (!settled) {
        const streamed = streamedSteps()
        const fallbackText = streamed.length ? streamed[streamed.length - 1] : ''
        if (bgTasks.size > 0) {
          // I06/I07：仍有未决后台任务时进程提前退出，绝不按 exit 0 + 已有文本伪造 ok:true 或发 final（保留步骤用量）
          const labels = [...bgTasks.values()].map((t) => t.label).join('、')
          const durationMs = Math.max(0, Date.now() - turnStartedAt)
          const totalTokens = emitStepUsageSums(durationMs)
          const exitErr = `agy 进程提前退出 (code=${exitInfo.code})，仍有 ${bgTasks.size} 个后台任务结果未确认（${labels}）${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
          finish(false, fallbackText, exitErr, streamed.length ? streamed.join('\n') : undefined, totalTokens)
          return
        }
        const ok = exitInfo.code === 0 && !!fallbackText
        if (ok) emit({ kind: 'final', text: fallbackText })
        finish(
          ok,
          fallbackText,
          ok
            ? undefined
            : exitInfo.code === 0
              ? 'agy 无文本输出'
              : `agy 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`,
          streamed.length ? streamed.join('\n') : undefined
        )
      }
    })
    return done
  }

  return {
    id: 'agy',
    label: 'Antigravity',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    // resumeSessionId 走 `agy --resume <conversationId>`：每回合独立进程按 provider 落盘会话恢复
    supportsResume: true,
    async probe() {
      const resolved = resolveAgy()
      if (!resolved) return { ok: false, detail: 'PATH 或默认安装路径上找不到 agy' }
      return new Promise((resolve) => {
        execFile(resolved.command, [...resolved.prefixArgs, '--version'], { timeout: 15_000, windowsHide: true }, (err, stdout) => {
          if (err) return resolve({ ok: false, detail: String(err.message).slice(0, 120) })
          const ver = stdout.trim().split('\n')[0]?.slice(0, 60) ?? ''
          resolve({ ok: true, detail: ver ? `agy ${ver}` : 'agy' })
        })
      })
    },
    async start({ prompt, workdir, events: rawEvents, resumeSessionId, model, thinking, thinkingProtocol, systemPrompt, mcpEndpoint, taskId, turn, idleTimeoutMs }) {
      const dir = workdir || process.cwd()
      const hasOverlay = !!systemPrompt?.trim() || !!mcpEndpoint
      let overlayDir = hasOverlay ? resolveAgyOverlayDir(taskId || resumeSessionId) : undefined
      const cleanupOverlay = () => {
        if (!overlayDir) return
        const target = overlayDir
        overlayDir = undefined
        try { fs.rmSync(target, { recursive: true, force: true }) } catch {}
      }
      let own: Pick<CliJsonlRunner, 'kill' | 'isDetached' | 'exited'> | null = null
      // 当前回合的逃生舱：会话级 completeBackgroundWait 透传给最近一个回合的进程句柄
      let bgEscape: (() => Promise<{ ok: boolean; error?: string }>) | null = null
      // 当前回合的监测降级无损释放入口（续聊回合已安装会话时直连 runner.detach()，绝不树杀）
      let ownDetach: ((reason?: string) => void) | null = null
      // 一次性 CLI：每个回合一个进程；回合身份随进程绑定，被杀旧进程的迟到回调带旧身份；
      // 但同一个会话（含 --resume 续聊）复用同一个 overlayDir，保证系统规则路径稳定、不打断 Prompt Cache。
      const runTurn = (turnPrompt: string, resumeId?: string, turnStamp?: BackendTurnStamp, turnThinking?: ThinkingLevel, turnIdleTimeoutMs = idleTimeoutMs) =>
        runOnce(turnPrompt, dir, resumeId, bindTurn(rawEvents, turnStamp), model, turnThinking ?? thinking, (r, escape, detach) => { own = r; bgEscape = escape; ownDetach = detach ?? null }, systemPrompt, mcpEndpoint, overlayDir, turnIdleTimeoutMs, thinkingProtocol)
      let r: { sessionId: string } & BackendTurnResult
      try {
        r = await runTurn(prompt, resumeSessionId, turn)
      } catch (err) {
        cleanupOverlay()
        throw err
      }
      if (!r.ok && r.error) {
        const preserveDetached = r.endReason === 'background-wait-capped' || r.endReason === 'background-wait-degraded'
        const activeOwn = own as Pick<CliJsonlRunner, 'kill' | 'isDetached' | 'exited'> | null
        if (preserveDetached && activeOwn) void activeOwn.exited.then(cleanupOverlay)
        else cleanupOverlay()
        throw turnErrorWithReason(r.error, r.endReason)
      }
      const sid = r.sessionId
      const session: BackendSession = {
        sessionId: sid,
        turnScoped: true,
        // 后台任务等待逃生舱（首回合等待期会话尚不存在，走 onLaunch 句柄；续聊回合走这里）
        completeBackgroundWait: () => (bgEscape ? bgEscape() : Promise.resolve({ ok: false, error: '当前不在后台任务等待中' })),
        async send(content, turnStamp, opts) {
          const res = await runTurn(content, sid, turnStamp, opts?.thinking, opts?.idleTimeoutMs)
          if (!res.ok) throw turnErrorWithReason(res.error || '回合失败', res.endReason)
        },
        async stop() {
          if (own?.isDetached()) return
          await Promise.resolve(own?.kill())
        },
        detachDegradedTurn(reason?: string) {
          ownDetach?.(reason)
        },
        async close() {
          if (own?.isDetached()) {
            void own.exited.then(cleanupOverlay)
            return
          }
          try {
            const result = await own?.kill()
            if (result && !result.ok) throw new Error(result.error || 'Antigravity process cleanup failed')
          } finally {
            cleanupOverlay()
          }
        }
      }
      return session
    }
  }
}
