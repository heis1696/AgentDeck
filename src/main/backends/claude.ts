// Claude Code 适配器（一次性进程模型）
// 无头：claude -p --output-format stream-json --verbose --dangerously-skip-permissions
// 事件：system/init(session_id) → assistant(text|tool_use) → user(tool_result) → result(终态+费用)
// 续聊：--resume <sessionId>
// 后台任务（claude 2.1.286 实测）：启动后台 Bash/子代理时，首回合结束吐第 1 个 result（如 "STARTED"）
// 后进程**不退出**——它留在内存等后台任务完成、跑完回调回合，再吐第 2 个 result（真实最终交付）才
// exit；后台子代理场景两个 result 甚至同毫秒背靠背吐出。因此：
// - 台账以 system/background_tasks_changed 为权威全量同步源，task_started/task_updated/task_notification
//   补描述、刷新进展并打状态行；
// - 首 result 时若仍有活跃后台任务 → 进入等待态（心跳续命 runner 看门狗 + 静默/总上限兜底 +
//   completeBackgroundWait 逃生舱），等回调回合的最终 result；
// - 观测过后台任务且台账已清空的双 result → 不立刻收口，等 runner.exited（短宽限兜底）用最后一段 result。
// prompt 走 stdin（claude -p 无位置参数时从 stdin 读）：argv 版在 Windows 撞
// CreateProcess 32767 字符命令行上限，会议上下文随轮次膨胀后 spawn ENAMETOOLONG。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { AgentBackend, BackendBackgroundObservation, BackendExtraMcpServer, BackendMcpEndpoint, BackendSession, BackendSessionEvents, BackendTurnEndReason, BackendTurnResult, BackendTurnStamp, BackgroundWaitController, BackgroundWaitMonitorRequest } from './types'
import { bindTurn, turnErrorWithReason } from './types'
import { buildClaudeMcpConfig } from './mcp-injection'
import type { BackgroundTaskKind, ContextUsagePatch, MonitorEventLiveness, MonitorEventProgress, TaskEvent, ThinkingLevel, ToolEditMeta } from '../../shared/types'
import { ladderFor, resolveThinkingLevel } from '../../shared/thinking'
import { isJsonObject, jsonNumber, jsonObject, jsonString, resolveBackendCwd, runCliJsonl, toolEvent, type CliJsonlRunner, type JsonObject } from './cli-common'
import { parseEditMeta, stringifyToolArgs } from './edit-meta'
import { resolveCli, probeCli } from './cli-locator'
import { attachBackgroundWaitMonitor, bgDrainGraceMs, bgStaleCapMs, bgWaitCapMs, buildBackgroundWaitSnapshot, formatBgDuration, type BackgroundTaskRecord } from './background-tasks'

/** 思考档位 → Claude Code 的思考预算 env（off 显式 0 关闭思考；max=31999 是协议上限；xhigh 介于 high 与 max 之间） */
const MAX_THINKING_TOKENS: Record<ThinkingLevel, number> = { off: 0, low: 4000, medium: 10000, high: 20000, xhigh: 26000, max: 31999 }

/** CLAUDE_CODE_EFFORT_LEVEL 只认这五档（off 走预算 env 关闭，不发 effort） */
const CLAUDE_EFFORT_VALUES: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * 思考档位 → claude 的两个 env：新模型走 CLAUDE_CODE_EFFORT_LEVEL（2.1.286 实测，
 * 档位 low/medium/high/xhigh/max；环境变量优先级最高，模型不支持时 CLI 自动不发），
 * 老模型（非自适应思考）走 MAX_THINKING_TOKENS 固定预算。off 只发预算 =0（现状）。
 * 档位经通用换算器（agent 显式协议/自定义梯子优先，默认 claude-effort）。
 */
export function claudeThinkingEnv(thinking: ThinkingLevel, thinkingProtocol?: string, model?: string): Record<string, string> {
  const { ladder } = ladderFor({ backend: 'claude', model, thinkingProtocol }, null)
  const resolved = resolveThinkingLevel(ladder, thinking, { canDisable: true })
  if (resolved.value === 'off') return { MAX_THINKING_TOKENS: '0' }
  const budget: number = MAX_THINKING_TOKENS[resolved.value as ThinkingLevel] ?? MAX_THINKING_TOKENS[thinking]
  const effort: Record<string, string> = CLAUDE_EFFORT_VALUES.includes(resolved.value) ? { CLAUDE_CODE_EFFORT_LEVEL: resolved.value } : {}
  return { ...effort, MAX_THINKING_TOKENS: String(budget) }
}

/** Claude Code 原生压缩的硬超时：120s 无结果即干净 kill 进程并按失败回执 */
const CLAUDE_COMPACT_TIMEOUT_MS = 120_000

/**
 * Anthropic 协议的 usage 是**独占口径**：`input_tokens` 不含缓存读写，
 * 当步真实上下文占用 = input + cache_read + cache_creation + output。
 * 四项全缺或全 0 时返回 null（没有可上报的上下文占用）。
 */
function anthropicContextUsage(rawUsage: unknown): {
  usedTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
} | null {
  const u = jsonObject(rawUsage)
  if (!Object.keys(u).length) return null
  const input = jsonNumber(u.input_tokens)
  const output = jsonNumber(u.output_tokens)
  const cacheRead = jsonNumber(u.cache_read_input_tokens)
  const cacheWrite = jsonNumber(u.cache_creation_input_tokens)
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) return null
  const cacheReadTokens = cacheRead ?? 0
  const cacheWriteTokens = cacheWrite ?? 0
  const totalInput = (input ?? 0) + cacheReadTokens + cacheWriteTokens
  const outputTokens = output ?? 0
  const usedTokens = totalInput + outputTokens
  if (usedTokens <= 0) return null
  return { usedTokens, inputTokens: totalInput, cacheReadTokens, cacheWriteTokens, outputTokens }
}

/**
 * 解析 `result.modelUsage`（`modelId -> { contextWindow, ... }`）：
 * 优先精确命中当前活跃模型（大小写不敏感），否则取首条含正整数 contextWindow 的条目。
 * 返回真实 provider 上报的窗口上限；无命中返回 null（交给上层推断/目录兜底）。
 */
function modelContextWindow(rawModelUsage: unknown, activeModel: string): { maxTokens: number; model?: string } | null {
  const wanted = activeModel.trim().toLowerCase()
  let fallback: { maxTokens: number; model: string } | undefined
  for (const [modelId, rawEntry] of Object.entries(jsonObject(rawModelUsage))) {
    const window = jsonNumber(jsonObject(rawEntry).contextWindow)
    if (window === undefined || !Number.isFinite(window)) continue
    const maxTokens = Math.round(window)
    if (maxTokens <= 0) continue
    if (wanted && modelId.trim().toLowerCase() === wanted) return { maxTokens, model: modelId }
    if (!fallback) fallback = { maxTokens, model: modelId }
  }
  return fallback ?? null
}

export function createClaudeBackend(): AgentBackend {
  /** 跑一次（新会话或 resume）；resolve 于回合终态（最终 result 或进程退出） */
  const runOnce = (
    prompt: string,
    workdir: string,
    resumeSessionId: string | undefined,
    events: BackendSessionEvents,
    model?: string,
    connection?: { name: string; baseURL: string; apiKey: string },
    thinking?: ThinkingLevel,
    /** 本会话当前进程句柄落点：stop/close 只杀自己会话的进程，多任务并发不再串杀/漏杀；escape 供会话透传 completeBackgroundWait 逃生舱；detachDegraded 供监测降级无损释放逻辑回合 */
    onSpawn?: (runner: Pick<CliJsonlRunner, 'kill' | 'isDetached'>, escape: () => Promise<{ ok: boolean; error?: string }>, detachDegraded?: (reason?: string) => void) => void,
    systemPrompt?: string,
    mcpEndpoint?: BackendMcpEndpoint,
    forkSession?: boolean,
    idleTimeoutMs?: number,
    thinkingProtocol?: string,
    extraMcpServers?: readonly BackendExtraMcpServer[]
  ): Promise<{ sessionId: string } & BackendTurnResult> => {
    const emit = (e: Omit<TaskEvent, 'seq' | 'ts'>) => events.onEvent({ ...e, ts: Date.now() })
    /** tool_result 里没有入参：started 时按 tool_use id 存好编辑元数据，result 时补挂上 */
    const pendingEdits = new Map<string, ToolEditMeta>()
    const resolved = resolveCli('claude')
    if (!resolved) return Promise.reject(new Error('PATH 上找不到 claude'))
    // 宿主系统提示与会话级 MCP 配置均经临时文件传入（规避 Windows CreateProcess 32767 字符上限与引号转义，
    // 且不加 --strict-mcp-config 以完整保留用户自身 MCP 服务器）；回合退出后立即清理临时文件。
    const tempFiles: string[] = []
    const cleanupTempFiles = () => {
      for (const file of tempFiles.splice(0)) {
        try { fs.rmSync(file, { force: true }) } catch {}
      }
    }
    let sysPromptFile: string | undefined
    let mcpConfigFile: string | undefined
    try {
      if (systemPrompt?.trim()) {
        sysPromptFile = path.join(os.tmpdir(), `agentdeck-claude-sys-${randomBytes(8).toString('hex')}.txt`)
        fs.writeFileSync(sysPromptFile, systemPrompt, 'utf8')
        tempFiles.push(sysPromptFile)
      }
      const mcpConfig = buildClaudeMcpConfig(mcpEndpoint, extraMcpServers)
      if (mcpConfig) {
        mcpConfigFile = path.join(os.tmpdir(), `agentdeck-claude-mcp-${randomBytes(8).toString('hex')}.json`)
        fs.writeFileSync(mcpConfigFile, JSON.stringify(mcpConfig), { encoding: 'utf8', mode: 0o600 })
        tempFiles.push(mcpConfigFile)
      }
    } catch (err) {
      cleanupTempFiles()
      return Promise.reject(err instanceof Error ? err : new Error(String(err)))
    }
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--dangerously-skip-permissions',
      '--max-turns', '80',
      ...(sysPromptFile ? ['--append-system-prompt-file', sysPromptFile] : []),
      ...(mcpConfigFile ? ['--mcp-config', mcpConfigFile] : []),
      ...(model ? ['--model', model] : []),
      ...(resumeSessionId ? ['--resume', resumeSessionId, ...(forkSession ? ['--fork-session'] : [])] : [])
    ]
    let sessionId = forkSession ? '' : (resumeSessionId ?? '')
    let cliVersion = ''
    const turnStartedAt = Date.now()
    let sessionIdResolve: (sid: string) => void = () => {}
    const sessionIdReady = new Promise<string>((r) => (sessionIdResolve = r))
    let settled = false
    let settle!: (v: { sessionId: string } & BackendTurnResult) => void
    const done = new Promise<{ sessionId: string } & BackendTurnResult>((r) => (settle = r))

    // ---- 后台任务台账与等待态（以 background_tasks_changed 为权威全量同步源） ----
    const bgTasks = new Map<string, BackgroundTaskRecord>()
    const bgFirstSeen = new Map<string, number>()
    /** 记录已见任务的人类可读标签：真实 Claude 先发 background_tasks_changed([]) 再发 task_notification，靠此缓存保留描述 */
    const bgLabelsById = new Map<string, string>()
    /** 一旦观测到非空 background_tasks_changed / task_started / task_notification 即置位 */
    let sawBackgroundTask = false
    let bgWaiting = false
    let bgWaitSince = 0
    let drainTimer: NodeJS.Timeout | undefined
    /** 排水窗代次令牌：每次撤销或重新武装递增，防旧回调在台账重新非空后误收口 */
    let drainGen = 0
    /** M4 唯一后台等待监测句柄（经宿主 MonitorManager 或独立单次实例裁决，绝不保留双定时器） */
    let bgWaitController: BackgroundWaitController | undefined
    let bgWaitProgress: MonitorEventProgress | undefined
    let bgWaitTaskLiveness: Readonly<Record<string, MonitorEventLiveness>> | undefined
    /** 本次逻辑等待周期的单调剩余总预算与排水窗起始锚点（严禁用墙钟 Date.now() 扣预算，§8 暂停冻结口径一致） */
    let bgWaitRemainingBudgetMs: number | undefined
    let bgWaitDrainStartedMono: number | undefined
    let bgWaitDrainClock: (() => number) | undefined
    /** 主会话（非子代理）发言与各段 result 回复：跨回调回合累加，保住 <delegate> 标记 */
    const delegationSegments: string[] = []
    const pushDelegation = (text: string) => {
      const trimmed = text.trim()
      if (trimmed && trimmed !== (delegationSegments[delegationSegments.length - 1] ?? '').trim()) delegationSegments.push(text)
    }
    // 用量：total_cost_usd/num_turns/duration 取最新（进程累计值），token 四项跨多段 result 累加
    let resultCount = 0
    let latestCostUsd: number | undefined
    let latestNumTurns: number | undefined
    let latestDurationMs: number | undefined
    let latestModelUsage: unknown
    let latestUsageRaw: Record<string, unknown> = {}
    const tokenSums = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }
    let latestResult: { response: string; ok: boolean; error?: string } | undefined
    /** 最新一段 result 已落账但 usage/final 事件尚未发射（等待/收口路径延迟到 finish 统一发射） */
    let usagePending = false
    /** 当前活跃模型（init / 主会话 assistant / model 入参兜底）：供窗口上限命中与压缩事件标注 */
    let activeModel = model?.trim() || ''
    /** 本回合是否已收到主会话 assistant 的 usage（无则用 result.usage 兜底补发上下文占用） */
    let sawAssistantUsage = false

    const clearDrainTimer = () => {
      drainGen++
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = undefined }
    }
    const clearBgTimers = (
      outcome: 'settled' | 'manual-complete' | 'released' = 'released',
      releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
    ) => {
      clearDrainTimer()
      bgWaitProgress = undefined
      bgWaitTaskLiveness = undefined
      bgWaitRemainingBudgetMs = undefined
      bgWaitDrainStartedMono = undefined
      bgWaitDrainClock = undefined
      const ctrl = bgWaitController
      bgWaitController = undefined
      ctrl?.finish(outcome, releaseReason)
    }
    const exitBgWait = (
      outcome: 'settled' | 'manual-complete' | 'released' = 'settled',
      releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
    ) => {
      if (!bgWaiting) return
      bgWaiting = false
      clearBgTimers(outcome, releaseReason)
      runner.resumeIdle()
      events.onBackgroundWait?.(null)
    }
    const bgSnapshot = () =>
      buildBackgroundWaitSnapshot({
        since: bgWaitSince,
        tasks: [...bgTasks.values()].map((t) => {
          const liveness = bgWaitTaskLiveness?.[t.taskId]
          return liveness ? { ...t, liveness } : t
        }),
        canCompleteNow: true,
        ...(bgWaitProgress ? { progress: bgWaitProgress } : {})
      })
    const bgLabels = () => [...bgTasks.values()].map((t) => t.label).join('、')

    // ---- M3 观测信号（只增发可选 onMonitorSignal；调用方未提供时零开销，不改任何静默/上限裁决）----
    /** 已发过 terminal 的任务（exactly-once）：background_tasks_changed 与 task_notification
     *  背靠背（同一 task_id）只发一次终态，先到者赢 */
    const bgTerminalEmitted = new Set<string>()
    /** 最后已知原始 status（changed/task_started/task_notification 均刷新）：静默对账移除时定性用 */
    const bgStatusById = new Map<string, string>()
    /** 显式终态通知的 outcome 映射：仅对明确终态状态定性，缺失或未识别状态返回 undefined（保持 unknown，绝不捏造成功/失败） */
    const CLAUDE_SUCCESS_STATUSES = new Set(['completed', 'succeeded', 'ok'])
    const CLAUDE_FAILED_STATUSES = new Set([
      'failed', 'error', 'killed', 'cancelled', 'canceled',
      'timed_out', 'timeout', 'expired', 'aborted'
    ])
    const bgNotificationOutcome = (status: string | undefined): 'succeeded' | 'failed' | 'lost' | undefined => {
      const normalized = status?.trim().toLowerCase()
      if (!normalized) return undefined
      if (CLAUDE_SUCCESS_STATUSES.has(normalized)) return 'succeeded'
      if (normalized === 'lost') return 'lost'
      if (CLAUDE_FAILED_STATUSES.has(normalized)) return 'failed'
      return undefined
    }
    /** 载荷输出文件路径线索（output_file / outputPath / log_path 任一非空字符串） */
    const bgOutputPathOf = (rec: JsonObject): string | undefined => {
      for (const key of ['output_file', 'outputPath', 'log_path']) {
        const value = jsonString(rec[key])
        if (value) return value
      }
      return undefined
    }
    /** 台账条目 → 观测信号正文（缺省键不带；inTurn=回合内与否、sessionId 随当前会话） */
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
      ...(rec.toolName ? { toolName: rec.toolName } : {}),
      ...(rec.command ? { command: rec.command } : {}),
      ...(rec.outputPath ? { outputPath: rec.outputPath } : {}),
      ...(rec.outputBytes !== undefined ? { outputBytes: rec.outputBytes } : {}),
      ...(rec.outputSignature !== undefined ? { outputSignature: rec.outputSignature } : {}),
      ...(rec.cancellable !== undefined ? { cancellable: rec.cancellable } : {}),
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
    /** task_notification / 静默移除共用的 terminal 发射入口（exactly-once） */
    const emitBgTerminal = (
      rec: BackgroundTaskRecord,
      extra: { status?: string; outcome?: BackendBackgroundObservation['outcome'] }
    ) => {
      if (bgTerminalEmitted.has(rec.taskId)) return
      bgTerminalEmitted.add(rec.taskId)
      emitBgSignal(rec, 'terminal', extra)
    }
    const finish = (
      ok: boolean,
      response: string,
      error?: string,
      opts?: { suppressFinal?: boolean; waitOutcome?: 'settled' | 'manual-complete' | 'released'; endReason?: BackendTurnEndReason }
    ) => {
      if (settled) return
      settled = true
      exitBgWait(opts?.waitOutcome ?? (ok ? 'settled' : 'released'))
      if (usagePending) emitUsageAndFinal(opts?.suppressFinal)
      const delegationText = delegationSegments.map((s) => s.trim()).filter(Boolean).join('\n')
      const durationMs = Math.max(0, Date.now() - turnStartedAt)
      if (forkSession && ok && (!sessionId || sessionId === resumeSessionId)) {
        sessionId = ''
        sessionIdResolve('')
        const forkErr = 'claude --fork-session 未返回新会话 ID'
        events.onTurnEnd({ response, ok: false, error: forkErr, durationMs, ...(delegationText ? { delegationText } : {}) })
        settle({ sessionId: '', response, ok: false, error: forkErr, durationMs, ...(delegationText ? { delegationText } : {}) })
        return
      }
      const payload: BackendTurnResult = {
        response,
        ok,
        ...(error ? { error } : {}),
        ...(opts?.endReason ? { endReason: opts.endReason } : {}),
        durationMs,
        ...(delegationText ? { delegationText } : {})
      }
      events.onTurnEnd(payload)
      settle({ sessionId, ...payload })
    }
    /** 按「当前最新一段 result」收口（收口宽限用） */
    const finishWithLatest = (ok: boolean, force = false, note?: string) => {
      const r = latestResult
      if (note) emit({ kind: 'status', text: note })
      if (r) finish(force || r.ok, r.response, force ? undefined : r.error)
      else finish(false, '', '后台任务已收尾但无可用回复')
    }
    const emitUsageAndFinal = (suppressFinal = false) => {
      if (!latestResult || !usagePending) return
      usagePending = false
      emit({
        kind: 'usage',
        data: {
          costUsd: latestCostUsd,
          numTurns: latestNumTurns,
          durationMs: latestDurationMs ?? Math.max(0, Date.now() - turnStartedAt),
          ...latestUsageRaw,
          // 多段 result：token 四项累加（camelCase，消费方优先取）；单段 result 与旧行为逐字段一致、不多发键
          ...(resultCount > 1
            ? { inputTokens: tokenSums.input, outputTokens: tokenSums.output, cacheReadInputTokens: tokenSums.cacheRead, cacheCreationInputTokens: tokenSums.cacheCreation }
            : {}),
          usageSessionId: sessionId, claudeVersion: cliVersion, modelUsage: latestModelUsage
        }
      })
      if (!suppressFinal) emit({ kind: 'final', text: latestResult.response })
    }
    /** 挂载唯一后台等待监测句柄（首次进入等待或排水窗重现后台任务时复用，重入严格按单调剩余总预算扣减，§8） */
    const attachBgWaitController = () => {
      if (bgWaitController) {
        const oldCtrl = bgWaitController
        bgWaitController = undefined
        if (oldCtrl.remainingTotalMs) bgWaitRemainingBudgetMs = oldCtrl.remainingTotalMs()
        oldCtrl.finish('released', 'superseded')
      }
      let remainingTotalMs = bgWaitRemainingBudgetMs ?? bgWaitCapMs()
      if (bgWaitDrainStartedMono !== undefined) {
        const nowMono = bgWaitDrainClock ? bgWaitDrainClock() : performance.now()
        const drainElapsed = Math.max(0, nowMono - bgWaitDrainStartedMono)
        remainingTotalMs = Math.max(0, remainingTotalMs - drainElapsed)
        bgWaitRemainingBudgetMs = remainingTotalMs
        bgWaitDrainStartedMono = undefined
        bgWaitDrainClock = undefined
      }
      const monitorReq: BackgroundWaitMonitorRequest = {
        since: bgWaitSince,
        totalMs: remainingTotalMs,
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
          if (settled || !bgWaiting || bgTasks.size === 0) return
          const prevProgress = bgWaitProgress
          bgWaitProgress = update.progress
          bgWaitTaskLiveness = update.taskLiveness
          events.onBackgroundWait?.(bgSnapshot())
          if (update.progress === 'stalled' && prevProgress !== 'stalled') {
            emit({ kind: 'status', text: `⏳ 后台任务持续 ${formatBgDuration(bgStaleCapMs())} 无新输出（存活状态未知，未自动取消：${bgLabels()}），继续等待或手动跳过` })
          }
        },
        onCapped: () => {
          if (settled || !bgWaiting) return
          if (bgTasks.size === 0) {
            // 兜底防线：台账已空时触顶绝不得静默吞掉导致 CLI/宿主看门狗永久冻结
            exitBgWait('released')
            finishWithLatest(false)
            return
          }
          // I06/I07：总上限到期绝不按 ok:true 成功收尾，绝不调用 runner.kill() 树杀后台子进程（改走 runner.detach() 释放逻辑回合与空闲看门狗），
          // 不把首回合半截回复发成 final，保留已累加用量，并经结构化 endReason 禁止自动重试
          const capError = `等待后台任务达到总上限（${formatBgDuration(bgWaitCapMs())}），结果尚未确认（未取消后台任务：${bgLabels()}）`
          try {
            emit({ kind: 'status', text: `⚠ ${capError}` })
            finish(false, latestResult?.response ?? '', capError, { suppressFinal: true, waitOutcome: 'released', endReason: 'background-wait-capped' })
          } finally {
            runner.detach()
          }
        },
        onReleased: (reason) => {
          if (settled || !bgWaiting) return
          const degradedError = reason === 'caller-inactive'
            ? `后台任务等待已随运行失活释放，结果尚未确认（未取消后台任务：${bgLabels()}）`
            : `后台任务监测已降级或释放，结果尚未确认（未取消后台任务：${bgLabels()}）`
          try {
            emit({ kind: 'status', text: `⚠ ${degradedError}` })
            finish(false, latestResult?.response ?? '', degradedError, { suppressFinal: true, waitOutcome: 'released', endReason: 'background-wait-degraded' })
          } finally {
            runner.detach()
          }
        }
      }
      const nextCtrl = events.onBackgroundWaitStart
        ? events.onBackgroundWaitStart(monitorReq)
        : attachBackgroundWaitMonitor(monitorReq)
      // 若 remainingTotalMs===0 在 open() 内同步触发 capped 并收尾，绝不反写已终结句柄
      if (bgWaiting && !settled) bgWaitController = nextCtrl
    }
    /** 进入后台等待态：状态行 + onBackgroundWait 快照 + 心跳续命 + MonitorManager 唯一裁决（M4） */
    const enterBgWait = () => {
      clearDrainTimer()
      if (bgWaiting) {
        // 已在等待（回调回合又启动了新后台任务）：若此前已交权给排水窗则重挂唯一监测器，否则通知集合进展
        if (!bgWaitController) attachBgWaitController()
        else bgWaitController.noteProgress(`claude:reenter:${[...bgTasks.keys()].sort().join(',')}:${Date.now()}`, 'target-status')
        if (bgWaiting && !settled) events.onBackgroundWait?.(bgSnapshot())
        return
      }
      bgWaiting = true
      bgWaitSince = Date.now()
      bgWaitRemainingBudgetMs = bgWaitCapMs()
      bgWaitDrainStartedMono = undefined
      bgWaitDrainClock = undefined
      bgWaitProgress = undefined
      bgWaitTaskLiveness = undefined
      emit({ kind: 'status', text: `⏳ 后台任务还在跑（${bgTasks.size} 个：${bgLabels()}），跑完会自动继续` })
      events.onBackgroundWait?.(bgSnapshot())
      // M6（I05 / §2.2）：进入 post-turn 后台等待时冻结一次性 CLI 进程空转监测（宿主同步冻结回合看门狗），
      // 彻底撤除靠 heartbeatTimer 伪造心跳续命看门狗的旧机制，由 background-task 监测器唯一裁决。
      runner.pauseIdle()
      attachBgWaitController()
    }
    /** 台账已清空但进程未退：等 runner.exited 收口；宽限兜底防异常挂死（收到回调新事件或台账重非空即取消） */
    const armDrainGrace = (customMs?: number) => {
      if (drainTimer || bgTasks.size > 0 || settled) return
      const ms = customMs ?? bgDrainGraceMs()
      const myGen = ++drainGen
      drainTimer = setTimeout(() => {
        drainTimer = undefined
        if (settled || bgTasks.size > 0 || myGen !== drainGen) return
        finishWithLatest(false)
        void runner.kill().catch(() => {})
      }, ms)
    }
    /** 逃生舱：跳过后台任务等待（显式人工裁决 manual-complete），按当前已有回复正常完成本逻辑回合 */
    const completeBackgroundWait = async (): Promise<{ ok: boolean; error?: string }> => {
      if (settled || !bgWaiting || !latestResult) return { ok: false, error: '当前不在后台任务等待中' }
      emit({ kind: 'status', text: `✓ 已跳过后台任务等待（已等 ${formatBgDuration(Date.now() - bgWaitSince)}，仍有 ${bgTasks.size} 个后台任务在跑），按当前回复完成本回合` })
      exitBgWait('manual-complete')
      finish(true, latestResult.response, undefined, { waitOutcome: 'manual-complete' })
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
      stdin: prompt,
      // API 预设连接覆盖：与 cc-switch 同机制（env 快照），但不写全局 settings.json；
      // 思考强度走同一 env 对象注入（effort 档 + 兼容老模型的预算），互不覆盖
      ...(connection || thinking
        ? {
            env: {
              ...(connection ? { ANTHROPIC_BASE_URL: connection.baseURL, ANTHROPIC_AUTH_TOKEN: connection.apiKey } : {}),
              ...(thinking ? claudeThinkingEnv(thinking, thinkingProtocol, model) : {})
            }
          }
        : {}),
      onLine: (obj) => {
        if (!isJsonObject(obj)) return
        const j = obj
        events.onTurnActivity?.() // 进程有真实协议行输出属有归属回合活动（attributed-message）
        if (j.type === 'system' && j.subtype === 'init') {
          clearDrainTimer()
          cliVersion = jsonString(j.claude_code_version)
          sessionId = jsonString(j.session_id, sessionId)
          if (sessionId) events.onSessionId?.(sessionId)
          sessionIdResolve(sessionId)
          const initModel = jsonString(j.model).trim()
          if (initModel) activeModel = initModel
          emit({ kind: 'status', text: `claude ${jsonString(j.model)}` })
          if (bgWaiting) {
            // 等待期收到新 init = 回调回合开始：唤醒继续执行
            emit({ kind: 'status', text: '▶ 后台任务跑完了，继续执行' })
            exitBgWait()
          }
        } else if (j.type === 'system' && j.subtype === 'compact_boundary') {
          // Claude Code 自动压缩边界：状态行 + 显式压缩事件（压缩计数/时间戳由上层合并）
          emit({ kind: 'status', text: '✦ Claude 已自动压缩会话上下文' })
          events.onContextUsage?.({ compactEvent: true, ...(activeModel ? { model: activeModel } : {}) })
        } else if (j.type === 'system' && j.subtype === 'background_tasks_changed') {
          // 权威全量同步：以本行 tasks 为准重建台账
          const now = Date.now()
          const prevRecords = new Map(bgTasks)
          const prevStatusById = new Map(bgStatusById)
          const prevKey = [...bgTasks.keys()].sort().join(',')
          const nextIds = new Set<string>()
          const list = Array.isArray(j.tasks) ? j.tasks : []
          bgTasks.clear()
          for (const item of list) {
            const rec = jsonObject(item)
            const taskId = jsonString(rec.task_id)
            if (!taskId) continue
            const prevRec = prevRecords.get(taskId)
            const taskType = jsonString(rec.task_type)
            const kind: BackgroundTaskKind = taskType === 'local_agent' ? 'subagent' : taskType === 'local_bash' ? 'bash' : 'other'
            const label = jsonString(rec.description) || taskType || taskId
            const outputPath = bgOutputPathOf(rec) ?? prevRec?.outputPath
            const outputBytes = jsonNumber(rec.output_bytes) ?? jsonNumber(rec.outputBytes) ?? prevRec?.outputBytes
            const status = jsonString(rec.status)
            if (status) bgStatusById.set(taskId, status)
            bgLabelsById.set(taskId, label)
            bgTasks.set(taskId, {
              taskId,
              label,
              kind,
              ...(taskType ? { toolName: taskType } : {}),
              startedAt: bgFirstSeen.get(taskId) ?? now,
              lastActivityAt: now,
              ...(outputPath ? { outputPath } : {}),
              ...(outputBytes !== undefined ? { outputBytes } : {})
            })
            if (!bgFirstSeen.has(taskId)) bgFirstSeen.set(taskId, now)
            nextIds.add(taskId)
          }
          if (list.length > 0) sawBackgroundTask = true
          // M3 观测：对新增发 registered；对已有 ID 在元数据/outputPath/outputBytes/status 真实变化时发 updated；
          // 静默移除不抢先锁死 bgTerminalEmitted，由紧随其后带真实 status 的 task_notification 触发 terminal
          for (const taskId of nextIds) {
            if (bgTerminalEmitted.has(taskId)) continue
            const rec = bgTasks.get(taskId)
            if (!rec) continue
            const prevRec = prevRecords.get(taskId)
            if (!prevRec) {
              emitBgSignal(rec, 'registered', { status: bgStatusById.get(taskId) ?? 'running' })
            } else {
              const curStatus = bgStatusById.get(taskId)
              const metaChanged = rec.label !== prevRec.label
                || rec.kind !== prevRec.kind
                || (!!rec.outputPath && rec.outputPath !== prevRec.outputPath)
                || (rec.outputBytes !== undefined && rec.outputBytes !== prevRec.outputBytes)
                || (!!curStatus && curStatus !== prevStatusById.get(taskId))
              if (metaChanged) emitBgSignal(rec, 'updated', { status: curStatus })
            }
          }
          // 权威列表重现活跃后台任务：立刻撤销任何排水窗定时器，绝不允许旧排水窗绕过唯一裁决者提前判成功
          if (bgTasks.size > 0) {
            clearDrainTimer()
          }
          if (bgWaiting) {
            if (bgTasks.size > 0) {
              if (!bgWaitController) {
                // 此前台账曾清空交权给排水窗，现在权威列表重新非空 → 按单调剩余总预算重挂唯一监测器
                attachBgWaitController()
              } else {
                const nextKey = [...bgTasks.keys()].sort().join(',')
                if (nextKey !== prevKey) {
                  bgWaitController.noteProgress(`claude:set:${nextKey}:${now}`, 'target-status')
                }
              }
              if (bgWaiting && !settled) events.onBackgroundWait?.(bgSnapshot())
            } else {
              // 台账已清空：先按单调时钟记录剩余总预算再原子释放 owner 并交权给排水宽限窗，彻底消除与 totalMs 的双裁决竞速；
              // 幂等守卫：重复收到空列表时绝不重置已有排水锚点与注入时钟，防止反复空列表延长原总预算截止点
              const ctrl = bgWaitController
              bgWaitController = undefined
              if (ctrl) {
                if (ctrl.remainingTotalMs) {
                  bgWaitRemainingBudgetMs = ctrl.remainingTotalMs()
                  bgWaitDrainClock = ctrl.monotonicNow
                  bgWaitDrainStartedMono = bgWaitDrainClock ? bgWaitDrainClock() : performance.now()
                } else if (bgWaitRemainingBudgetMs !== undefined && bgWaitDrainStartedMono === undefined) {
                  bgWaitDrainClock = ctrl.monotonicNow
                  bgWaitDrainStartedMono = bgWaitDrainClock ? bgWaitDrainClock() : performance.now()
                }
                ctrl.finish('settled')
              } else if (bgWaitRemainingBudgetMs !== undefined && bgWaitDrainStartedMono === undefined) {
                bgWaitDrainStartedMono = bgWaitDrainClock ? bgWaitDrainClock() : performance.now()
              }
              bgWaitProgress = undefined
              bgWaitTaskLiveness = undefined
              armDrainGrace(process.env.AGENTDECK_BG_DRAIN_GRACE_MS ? bgDrainGraceMs() : Math.max(bgDrainGraceMs(), 30_000))
            }
          }
        } else if (j.type === 'system' && j.subtype === 'task_started') {
          if (j.is_backgrounded === false) return // 前台任务走主时间线 tool 事件，不进后台台账
          const taskId = jsonString(j.task_id)
          // 缺失或空 task_id 的畸形帧不得撤排水窗或空挂载后台监测器（防后续空台账触顶/静默永久冻结）
          if (!taskId) return
          clearDrainTimer()
          sawBackgroundTask = true
          const now = Date.now()
          const taskType = jsonString(j.task_type)
          const label = jsonString(j.description) || taskType || taskId
          if (taskId) {
            const kind: BackgroundTaskKind = taskType === 'local_agent' ? 'subagent' : taskType === 'local_bash' ? 'bash' : 'other'
            const outputPath = bgOutputPathOf(j)
            const status = jsonString(j.status)
            if (status) bgStatusById.set(taskId, status)
            const prev = bgTasks.get(taskId)
            bgLabelsById.set(taskId, label)
            bgTasks.set(taskId, {
              taskId,
              label,
              kind,
              ...(taskType ? { toolName: taskType } : {}),
              startedAt: prev?.startedAt ?? bgFirstSeen.get(taskId) ?? now,
              lastActivityAt: now,
              ...(outputPath ? { outputPath } : {})
            })
            if (!bgFirstSeen.has(taskId)) bgFirstSeen.set(taskId, now)
            // M3 观测：首次登记发 registered；已存在（background_tasks_changed 背靠背先登记过）
            // 仅在元数据/label/outputPath 有变化时发 updated，绝不重复发两次 registered
            const merged = bgTasks.get(taskId)
            if (merged && !bgTerminalEmitted.has(taskId)) {
              if (!prev) {
                emitBgSignal(merged, 'registered', { status: status || 'running' })
              } else {
                const metaChanged = merged.label !== prev.label
                  || merged.kind !== prev.kind
                  || (!!merged.outputPath && merged.outputPath !== prev.outputPath)
                if (metaChanged) emitBgSignal(merged, 'updated', { status: status || bgStatusById.get(taskId) })
              }
            }
          }
          emit({ kind: 'status', text: `后台任务已启动: ${label}` })
          if (bgWaiting) {
            if (!bgWaitController) attachBgWaitController()
            else if (taskId) bgWaitController.noteProgress(`claude:start:${taskId}:${now}`, 'target-status', taskId)
            if (bgWaiting && !settled) events.onBackgroundWait?.(bgSnapshot())
          }
        } else if (j.type === 'system' && j.subtype === 'task_updated') {
          const taskId = jsonString(j.task_id)
          const rec = taskId ? bgTasks.get(taskId) : undefined
          if (!rec) return
          rec.lastActivityAt = Date.now()
          // M3 观测：仅在可见字段（输出路径/字节）真实变化时发 updated——重复无变化快照不发冗余信号
          const outputPath = bgOutputPathOf(j)
          const outputBytes = jsonNumber(j.output_bytes) ?? jsonNumber(j.outputBytes)
          const outputChanged = (!!outputPath && outputPath !== rec.outputPath)
            || (outputBytes !== undefined && outputBytes !== rec.outputBytes)
          if (outputPath && outputPath !== rec.outputPath) rec.outputPath = outputPath
          if (outputBytes !== undefined && outputBytes !== rec.outputBytes) rec.outputBytes = outputBytes
          if (outputChanged && !bgTerminalEmitted.has(taskId)) {
            const status = jsonString(j.status)
            if (status) bgStatusById.set(taskId, status)
            emitBgSignal(rec, 'updated', { status: status || bgStatusById.get(taskId) })
          }
          if (bgWaiting) {
            const patchStr = j.patch !== undefined ? JSON.stringify(j.patch).slice(0, 120) : ''
            const fp = `claude:upd:${taskId}:${outputBytes ?? ''}:${outputPath ?? ''}:${patchStr}`
            bgWaitController?.noteProgress(fp, 'target-status', taskId)
            events.onBackgroundWait?.(bgSnapshot())
          }
        } else if (j.type === 'system' && j.subtype === 'task_notification') {
          const taskId = jsonString(j.task_id)
          if (!taskId) return
          sawBackgroundTask = true
          const rec = bgTasks.get(taskId)
          const label = rec?.label ?? bgLabelsById.get(taskId) ?? taskId
          const rawStatus = jsonString(j.status)
          // 非终态通知（running/in_progress/pending 等）不得提前发射 terminal 或锁死 bgTerminalEmitted，
          // 否则后续真实 completed 通知会被去重吞掉
          if (rawStatus && /^(?:running|in_progress|pending|queued|starting|started)$/i.test(rawStatus)) {
            if (rec) {
              rec.lastActivityAt = Date.now()
              const prevStatus = bgStatusById.get(taskId)
              bgStatusById.set(taskId, rawStatus)
              if (!bgTerminalEmitted.has(taskId) && prevStatus !== rawStatus) {
                emitBgSignal(rec, 'updated', { status: rawStatus })
              }
            }
            if (bgWaiting) {
              bgWaitController?.noteProgress(`claude:notif:${taskId}:${rawStatus}:${Date.now()}`, 'target-status', taskId)
              events.onBackgroundWait?.(bgSnapshot())
            }
            return
          }
          clearDrainTimer()
          const status = rawStatus || 'completed'
          if (rec) rec.lastActivityAt = Date.now()
          if (rawStatus) bgStatusById.set(taskId, rawStatus)
          // M3 观测：仅对显式可识别 status 映射 outcome，缺失/未知 status 保留 unknown（绝不捏造成功或失败）；
          // 台账可能已被 background_tasks_changed 提前移除：回退 bgFirstSeen/bgLabelsById 组装条目
          const observedOutcome = bgNotificationOutcome(rawStatus)
          emitBgTerminal(rec ?? {
            taskId,
            label,
            startedAt: bgFirstSeen.get(taskId) ?? Date.now(),
            lastActivityAt: Date.now()
          }, {
            ...(rawStatus ? { status: rawStatus } : {}),
            ...(observedOutcome ? { outcome: observedOutcome } : {})
          })
          if (status === 'failed') emit({ kind: 'status', text: `后台任务失败: ${label}` })
          else emit({ kind: 'status', text: `后台任务已完成: ${label}` })
          bgTasks.delete(taskId)
          if (bgWaiting) {
            if (bgTasks.size === 0) {
              // 最后一个后台任务收尾：回调回合即将开始
              emit({ kind: 'status', text: '▶ 后台任务跑完了，继续执行' })
              exitBgWait()
            } else {
              events.onBackgroundWait?.(bgSnapshot())
            }
          }
        } else if (j.type === 'assistant') {
          // 子代理内部发言（parent_tool_use_id 指向主会话工具调用）不进主时间线/委派文本，
          // 其 usage 也属于子代理自身的请求，不能计入当前主会话上下文占用
          if (j.parent_tool_use_id != null && j.parent_tool_use_id !== '') return
          const message = jsonObject(j.message)
          const msgModel = jsonString(message.model).trim()
          if (msgModel) activeModel = msgModel
          const contextUsage = anthropicContextUsage(message.usage)
          if (contextUsage) {
            sawAssistantUsage = true
            events.onContextUsage?.({ ...contextUsage, ...(msgModel ? { model: msgModel } : {}) })
          }
          if (!Array.isArray(message.content)) return
          clearDrainTimer()
          // 排水窗交权后未收到 init/task_notification 而直接迎来主助手发言：
          // 必须对称退出后台等待态，恢复 CLI 进程与宿主回合看门狗预算，杜绝永久冻结
          if (bgWaiting && bgTasks.size === 0) {
            emit({ kind: 'status', text: '▶ 后台任务跑完了，继续执行' })
            exitBgWait('settled')
          }
          for (const value of message.content as unknown[]) {
            const part = jsonObject(value)
            if (part.type === 'text' && part.text) {
              emit({ kind: 'text', text: jsonString(part.text) })
              pushDelegation(jsonString(part.text))
            } else if (part.type === 'tool_use') {
              const name = jsonString(part.name)
              // 编辑元数据用**未截断**的原始入参算；args 字段仍只给 200 字预览
              const rawArgs = stringifyToolArgs(part.input)
              const edit = parseEditMeta(name, rawArgs)
              const toolUseId = jsonString(part.id)
              if (edit && toolUseId) pendingEdits.set(toolUseId, edit)
              let toolArgs = ''
              try {
                toolArgs = JSON.stringify(part.input).slice(0, 200)
              } catch {}
              emit(toolEvent('started', name, { args: toolArgs, toolId: toolUseId }, edit))
            }
          }
        } else if (j.type === 'user' && Array.isArray(jsonObject(j.message).content)) {
          if (j.parent_tool_use_id != null && j.parent_tool_use_id !== '') return
          clearDrainTimer()
          if (bgWaiting && bgTasks.size === 0) {
            emit({ kind: 'status', text: '▶ 后台任务跑完了，继续执行' })
            exitBgWait('settled')
          }
          for (const value of jsonObject(j.message).content as unknown[]) {
            const part = jsonObject(value)
            if (part.type === 'tool_result') {
              const preview = typeof part.content === 'string'
                ? part.content.slice(0, 300)
                : Array.isArray(part.content)
                  ? part.content.map(jsonObject).filter((content) => content.type === 'text').map((content) => jsonString(content.text)).join('\n').slice(0, 300)
                  : ''
              const toolUseId = jsonString(part.tool_use_id)
              const edit = toolUseId ? pendingEdits.get(toolUseId) ?? null : null
              if (toolUseId) pendingEdits.delete(toolUseId)
              emit(toolEvent('result', '', { ok: !part.is_error, preview, toolId: toolUseId }, edit))
            }
          }
        } else if (j.type === 'result') {
          // 注意：后台任务场景进程会吐出多段 result（首段如 "STARTED"，末段才是真实交付），
          // 这里只落账不收口；收口时机由下方三分支决定。
          const response = jsonString(j.result)
          resultCount++
          latestResult = { response, ok: !j.is_error, error: j.is_error ? response : undefined }
          latestCostUsd = jsonNumber(j.total_cost_usd) ?? latestCostUsd
          latestNumTurns = jsonNumber(j.num_turns) ?? latestNumTurns
          latestDurationMs = jsonNumber(j.duration_ms) ?? latestDurationMs
          latestModelUsage = j.modelUsage
          const rawUsage = jsonObject(j.usage)
          if (Object.keys(rawUsage).length) {
            latestUsageRaw = rawUsage
            tokenSums.input += jsonNumber(rawUsage.input_tokens) ?? 0
            tokenSums.output += jsonNumber(rawUsage.output_tokens) ?? 0
            tokenSums.cacheRead += jsonNumber(rawUsage.cache_read_input_tokens) ?? 0
            tokenSums.cacheCreation += jsonNumber(rawUsage.cache_creation_input_tokens) ?? 0
          }
          pushDelegation(response)
          usagePending = true
          // 上下文窗口：result.modelUsage 是 provider 直报的真实上限（优先命中活跃模型）；
          // 若本回合没收到主会话 assistant usage，用 result.usage 兜底补发一次占用快照。
          const providerWindow = modelContextWindow(j.modelUsage, activeModel)
          if (providerWindow) {
            events.onContextUsage?.({
              maxTokens: providerWindow.maxTokens,
              maxTokensSource: 'provider',
              ...(providerWindow.model ? { model: providerWindow.model } : {})
            })
          }
          if (!sawAssistantUsage) {
            const fallbackUsage = anthropicContextUsage(rawUsage)
            if (fallbackUsage) {
              events.onContextUsage?.({ ...fallbackUsage, ...(activeModel ? { model: activeModel } : {}) })
            }
          }
          if (!sawBackgroundTask && bgTasks.size === 0) {
            // 普通无后台任务回合：与旧行为逐字段一致，0ms 立即收尾
            emitUsageAndFinal()
            finish(!j.is_error, response, j.is_error ? response : undefined)
          } else if (bgTasks.size > 0) {
            // 仍有活跃后台任务：进入等待态（心跳续命 + 兜底定时器），等回调回合最终 result
            enterBgWait()
          } else {
            // 观测过后台任务且台账已清空：
            // - resultCount===1 可能是「快速后台任务在首 result 前已完成、Claude 即将发回调 LLM 请求」的竞态，
            //   默认给 45s 宽限（一旦 init/assistant 到达立即取消；若无回调，真实进程在 <100ms 内退出并经 runner.exited 收口）；
            // - resultCount>1 或测试显式覆写 AGENTDECK_BG_DRAIN_GRACE_MS 时走短宽限兜底。
            armDrainGrace(resultCount === 1 && !process.env.AGENTDECK_BG_DRAIN_GRACE_MS ? Math.max(bgDrainGraceMs(), 45_000) : bgDrainGraceMs())
          }
        }
      }
    })
    const detachDegraded = (reason?: string) => {
      if (settled) return
      const msg = reason || '回合监测已降级释放，后台任务结果尚未确认（未取消后台进程）'
      try {
        emit({ kind: 'status', text: `⚠ ${msg}` })
        finish(false, latestResult?.response ?? '', msg, { suppressFinal: true, waitOutcome: 'released', endReason: 'background-wait-degraded' })
      } finally {
        runner.detach()
      }
    }
    onSpawn?.(runner, completeBackgroundWait, detachDegraded)
    events.onLaunch?.({ stop: () => (runner.isDetached() ? Promise.resolve({ ok: true }) : runner.kill()), detach: detachDegraded, completeBackgroundWait })

    void runner.exited.then((exitInfo) => {
      cleanupTempFiles()
      if (!settled) {
        if (bgTasks.size > 0) {
          // I06/I07：仍有未决后台任务时进程提前退出，绝不复用首段 result 伪造 ok:true 或发 final（保留用量）
          const exitErr = `claude 进程提前退出 (code=${exitInfo.code})，仍有 ${bgTasks.size} 个后台任务结果未确认（${bgLabels()}）${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
          if (latestResult) usagePending = true
          finish(false, latestResult?.response ?? '', exitErr, { suppressFinal: true, waitOutcome: 'released' })
          return
        }
        if (latestResult) {
          // 等待/收口路径：后台台账已全部清空且进程退出，用最后一段 result 收口（delegationText 含跨回调回合的全部主回复）
          usagePending = true
          finish(latestResult.ok, latestResult.response, latestResult.error)
          return
        }
        if (forkSession && !sessionId) sessionIdResolve('')
        finish(
          exitInfo.code === 0,
          '',
          `claude 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
        )
      }
    })
    // init 30 秒没到也给个占位（后续 resume 用真实 id 或退化为新会话；fork 失败时留空不占位）
    setTimeout(() => sessionIdResolve(sessionId || (forkSession ? '' : `unknown_${Date.now()}`)), 30000).unref?.()
    return done.then(async (r) => ({ ...r, sessionId: r.ok ? ((await sessionIdReady) || r.sessionId) : '' }))
  }

  /**
   * 原生压缩（离线/跨连接可用）：用 `claude --resume <sessionId>` 起一次一次性进程，
   * stdin 投 `/compact [instructions]`，实时解析 compact_boundary / assistant usage / result，
   * 把上下文用量经 onContextUsage 回传。120s 硬超时干净 kill 进程。
   */
  const runCompact = async (opts: {
    sessionId: string
    workdir: string
    model?: string
    connection?: { name: string; baseURL: string; apiKey: string; protocol?: 'anthropic' | 'openai' }
    instructions?: string
    onContextUsage?: (usage: ContextUsagePatch) => void
  }): Promise<{ ok: boolean; error?: string; contextUsage?: ContextUsagePatch }> => {
    const resolved = resolveCli('claude')
    if (!resolved) return { ok: false, error: 'PATH 上找不到 claude' }
    const sessionId = opts.sessionId?.trim()
    if (!sessionId) return { ok: false, error: '缺少可恢复的会话 ID' }
    const compactModel = opts.model?.trim() || ''
    let activeModel = compactModel
    let sawAssistantUsage = false
    let compacted = false
    let turnError: string | undefined
    let latestUsage: ContextUsagePatch | undefined
    const report = (patch: ContextUsagePatch) => {
      latestUsage = { ...(latestUsage ?? {}), ...patch }
      opts.onContextUsage?.(patch)
    }
    const runner = runCliJsonl({
      idleTimeoutMs: CLAUDE_COMPACT_TIMEOUT_MS,
      command: resolved.command,
      prefixArgs: resolved.prefixArgs,
      args: [
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--dangerously-skip-permissions',
        '--resume', sessionId,
        ...(compactModel ? ['--model', compactModel] : [])
      ],
      cwd: resolveBackendCwd(opts.workdir),
      stdin: opts.instructions?.trim() ? `/compact ${opts.instructions.trim()}` : '/compact',
      ...(opts.connection
        ? { env: { ANTHROPIC_BASE_URL: opts.connection.baseURL, ANTHROPIC_AUTH_TOKEN: opts.connection.apiKey } }
        : {}),
      onLine: (obj) => {
        if (!isJsonObject(obj)) return
        const j = obj
        if (j.type === 'system' && j.subtype === 'compact_boundary') {
          compacted = true
          report({ compactEvent: true, ...(activeModel ? { model: activeModel } : {}) })
          return
        }
        if (j.type === 'assistant') {
          if (j.parent_tool_use_id != null && j.parent_tool_use_id !== '') return
          const message = jsonObject(j.message)
          const msgModel = jsonString(message.model).trim()
          if (msgModel) activeModel = msgModel
          const usage = anthropicContextUsage(message.usage)
          if (usage) {
            sawAssistantUsage = true
            report({ ...usage, ...(msgModel ? { model: msgModel } : {}) })
          }
          return
        }
        if (j.type === 'result') {
          const window = modelContextWindow(j.modelUsage, activeModel)
          if (window) {
            if (!activeModel && window.model) activeModel = window.model
            report({ maxTokens: window.maxTokens, maxTokensSource: 'provider', ...(window.model ? { model: window.model } : {}) })
          }
          if (!sawAssistantUsage) {
            const fallback = anthropicContextUsage(j.usage)
            if (fallback) report(fallback)
          }
          if (j.is_error) turnError = jsonString(j.result) || 'claude /compact 失败'
        }
      }
    })
    let timedOut = false
    const hardTimer = setTimeout(() => {
      timedOut = true
      void runner.kill().catch(() => {})
    }, CLAUDE_COMPACT_TIMEOUT_MS)
    try {
      const exitInfo = await runner.exited
      if (timedOut || exitInfo.timedOut) return { ok: false, error: '上下文压缩超时（120s 未完成）' }
      if (turnError) return { ok: false, error: turnError }
      if (!compacted && !latestUsage) {
        return {
          ok: false,
          error: exitInfo.code === 0
            ? 'claude 未返回压缩结果'
            : `claude 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
        }
      }
      return { ok: true, ...(latestUsage ? { contextUsage: latestUsage } : {}) }
    } finally {
      clearTimeout(hardTimer)
      void runner.kill().catch(() => {})
    }
  }

  return {
    id: 'claude',
    label: 'Claude Code',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    supportsSessionMcp: true,
    // resumeSessionId 走 `claude --resume <id>`：每回合独立进程按 provider 落盘的会话恢复
    supportsResume: true,
    // Claude Code 按编码后的 cwd 组织 ~/.claude/projects/<cwd>/<sessionId>.jsonl，换目录无法定位原会话
    resumeRequiresSameCwd: true,
    // forkFromSessionId 走 `claude --resume <id> --fork-session`：克隆会话并生成新 sessionId
    supportsFork: true,
    // 原生压缩：`claude --resume <id>` + stdin `/compact`
    supportsCompact: true,
    async compactSession({ sessionId, workdir, model, connection, instructions, onContextUsage }) {
      return runCompact({ sessionId, workdir, model, connection, instructions, onContextUsage })
    },
    async probe() {
      const p = await probeCli('claude')
      return p.ok ? { ok: true, detail: `claude ${p.version}` } : { ok: false, detail: p.error ?? '未安装' }
    },
    async start({ prompt, workdir, events: rawEvents, resumeSessionId, forkFromSessionId, model, connection, thinking, thinkingProtocol, systemPrompt, mcpEndpoint, extraMcpServers, turn, idleTimeoutMs }) {
      const dir = resolveBackendCwd(workdir)
      let own: Pick<CliJsonlRunner, 'kill' | 'isDetached'> | null = null
      // 当前回合的逃生舱：会话级 completeBackgroundWait 透传给最近一个回合的进程句柄
      let bgEscape: (() => Promise<{ ok: boolean; error?: string }>) | null = null
      // 当前回合的监测降级无损释放入口（续聊回合已安装会话时直连 runner.detach()，绝不树杀）
      let ownDetach: ((reason?: string) => void) | null = null
      // 每个回合都是独立进程：把它自己的回合身份绑到该进程的所有回调上，
      // 被杀掉的旧进程再吐终态也只会带着旧身份，被运行器丢弃。
      const runTurn = (turnPrompt: string, resumeId?: string, turnStamp?: BackendTurnStamp, turnThinking?: ThinkingLevel, forkSession = false, turnIdleTimeoutMs = idleTimeoutMs) =>
        runOnce(turnPrompt, dir, resumeId, bindTurn(rawEvents, turnStamp), model, connection, turnThinking ?? thinking, (r, escape, detach) => { own = r; bgEscape = escape; ownDetach = detach ?? null }, systemPrompt, mcpEndpoint, forkSession, turnIdleTimeoutMs, thinkingProtocol, extraMcpServers)
      const isForkStart = !resumeSessionId && !!forkFromSessionId
      const first = runTurn(prompt, isForkStart ? forkFromSessionId : resumeSessionId, turn, undefined, isForkStart)
      const sidPromise = first.then((r) => r.sessionId).catch(() => '')
      // start() 在回合结束后才 resolve 与 zcode 语义不同——但接口允许：
      // session.send 的续聊发生在 start resolve 之后，天然串行。
      const r = await first
      if (!r.ok && r.error) throw turnErrorWithReason(r.error, r.endReason)
      const sid = r.sessionId
      const session: BackendSession = {
        sessionId: sid,
        turnScoped: true,
        // 后台任务等待逃生舱（首回合等待期会话尚不存在，走 onLaunch 句柄；续聊回合走这里）
        completeBackgroundWait: () => (bgEscape ? bgEscape() : Promise.resolve({ ok: false, error: '当前不在后台任务等待中' })),
        // 空闲态原生压缩：复用同一 resume 通路跑 `/compact`（下一回合续聊仍用同一 sessionId）
        compact: (instructions) => runCompact({
          sessionId: sid,
          workdir: dir,
          model,
          connection,
          instructions,
          ...(rawEvents.onContextUsage ? { onContextUsage: rawEvents.onContextUsage } : {})
        }),
        async send(content, turnStamp, opts) {
          const res = await runTurn(content, sid, turnStamp, opts?.thinking, false, opts?.idleTimeoutMs)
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
          if (own?.isDetached()) return
          const result = await own?.kill()
          if (result && !result.ok) throw new Error(result.error || 'Claude process cleanup failed')
        }
      }
      void sidPromise
      return session
    }
  }
}
