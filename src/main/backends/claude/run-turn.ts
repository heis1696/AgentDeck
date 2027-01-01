import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { BackendExtraMcpServer, BackendMcpEndpoint, BackendSessionEvents, BackendTurnResult } from '../types'
import { buildClaudeMcpConfig } from '../mcp-injection'
import type { ThinkingLevel, ToolEditMeta } from '../../../shared/types'
import { isJsonObject, runCliJsonl, type CliJsonlRunner } from '../cli-common'
import { resolveCli } from '../cli-locator'
import { claudeThinkingEnv } from './thinking'
import { claudeAutoCompactEnv } from './compact'
import type { AutoCompactRule } from '../../../shared/auto-compact'
import { createClaudeUsageState } from './usage'
import { createClaudeSettlementState } from './settlement'
import { createClaudeBgState } from './background'
import { createClaudeLineHandler } from './events'
import { createClaudePrediction, emitClaudePrediction, probeClaudePrediction } from './prediction'
import type { ClaudeBackendOptions, ClaudeTurnConfig, ClaudeTurnContext } from './types'

/** 跑一次（新会话或 resume）；resolve 于回合终态（最终 result 或进程退出） */
export async function runClaudeTurn(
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
  extraMcpServers?: readonly BackendExtraMcpServer[],
  options?: ClaudeBackendOptions,
  taskId?: string,
  autoCompact?: AutoCompactRule
): Promise<{ sessionId: string } & BackendTurnResult> {
  const sink = events.openPromptPrediction?.()
  const config: ClaudeTurnConfig = {
    prompt,
    workdir,
    resumeSessionId,
    events,
    model,
    connection,
    thinking,
    systemPrompt,
    mcpEndpoint,
    forkSession,
    idleTimeoutMs,
    thinkingProtocol,
    extraMcpServers,
    ...(options?.pidRegistry ? { pidRegistry: options.pidRegistry } : {}),
    taskId
  }
  const resolved = resolveCli('claude')
  if (!resolved) throw new Error('PATH 上找不到 claude')

  let activeRunner: CliJsonlRunner | undefined
  let prediction: ReturnType<typeof createClaudePrediction> | undefined
  let cancelProbe: (() => void) | undefined
  let cancelled = false
  let detachDegraded: ((reason?: string) => void) | undefined
  let completeBackgroundWait: (() => Promise<{ ok: boolean; error?: string }>) | undefined
  const isDetached = () => activeRunner?.isDetached() ?? false
  const cancelTurnPrediction = () => {
    cancelled = true
    prediction?.cancel()
    cancelProbe?.()
  }
  const handle = {
    stop: () => {
      cancelTurnPrediction()
      return !isDetached() && activeRunner ? activeRunner.kill() : Promise.resolve({ ok: true })
    },
    detach: (reason?: string) => {
      cancelTurnPrediction()
      detachDegraded?.(reason)
    },
    completeBackgroundWait: () => completeBackgroundWait?.() ?? Promise.resolve({ ok: false, error: '当前不在后台任务等待中' })
  }
  const registerLaunch = () => {
    onSpawn?.({ kill: handle.stop, isDetached }, handle.completeBackgroundWait, handle.detach)
    events.onLaunch?.(handle)
  }

  let predictionArgs: string[] = []
  let probeFailed = false
  if (sink) {
    // Register the cancellable launch before waiting for a cold capability probe.
    const stopped = new Promise<'failed'>((resolve) => { cancelProbe = () => resolve('failed') })
    registerLaunch()
    if (cancelled) throw new Error('Claude 回合已取消')
    const capability = await Promise.race([probeClaudePrediction(resolved), stopped])
    cancelProbe = undefined
    if (cancelled) throw new Error('Claude 回合已取消')
    if (sink.isAllowed && !sink.isAllowed(model, connection)) probeFailed = true
    else if (capability === 'unavailable') emitClaudePrediction(sink, '', { status: 'unavailable' })
    else if (capability === 'failed') probeFailed = true
    else {
      predictionArgs = capability
      prediction = createClaudePrediction(sink, resumeSessionId, forkSession)
    }
    if (cancelled) throw new Error('Claude 回合已取消')
  }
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
    throw err instanceof Error ? err : new Error(String(err))
  }
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
    '--max-turns', '80',
    ...predictionArgs,
    ...(sysPromptFile ? ['--append-system-prompt-file', sysPromptFile] : []),
    ...(mcpConfigFile ? ['--mcp-config', mcpConfigFile] : []),
    ...(model ? ['--model', model] : []),
    ...(resumeSessionId ? ['--resume', resumeSessionId, ...(forkSession ? ['--fork-session'] : [])] : [])
  ]
  const usage = createClaudeUsageState(model)
  const settlement = createClaudeSettlementState(config, usage)
  const bg = createClaudeBgState(events, usage, settlement, config)
  settlement.onBeforeFinish = (waitOutcome) => {
    if (waitOutcome === 'manual-complete') prediction?.cancel()
    bg.exitBgWait(waitOutcome)
  }
  const ctx: ClaudeTurnContext = {
    config,
    usage,
    settlement,
    bg,
    pendingEdits: new Map<string, ToolEditMeta>()
  }

  const handleMainLine = createClaudeLineHandler(ctx)
  const runner = runCliJsonl({
    idleTimeoutMs,
    onTurnMonitorStart: events.onTurnMonitorStart,
    onStderr: () => events.onTurnActivity?.('stderr'),
    command: resolved.command,
    prefixArgs: resolved.prefixArgs,
    args,
    cwd: workdir,
    stdin: prompt,
    taskId,
    // API 预设连接覆盖：与 cc-switch 同机制（env 快照），但不写全局 settings.json；
    // 思考强度走同一 env 对象注入（effort 档 + 兼容老模型的预算），互不覆盖
    env: {
      ...(connection ? { ANTHROPIC_BASE_URL: connection.baseURL, ANTHROPIC_AUTH_TOKEN: connection.apiKey } : {}),
      ...(thinking ? claudeThinkingEnv(thinking, thinkingProtocol, model) : {}),
      ...claudeAutoCompactEnv(autoCompact),
      ...(prediction ? {} : { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false' })
    },
    onSideChannel: (obj, stopped) => {
      if (!isJsonObject(obj) || obj.type !== 'prompt_suggestion') return false
      if (!stopped) prediction?.read(obj)
      return true
    },
    onLine: (obj) => {
      const wasSettled = settlement.settled
      handleMainLine(obj)
      if (prediction && !wasSettled && isJsonObject(obj)) prediction.observeMain(obj, bg.bgTasks.size > 0)
    }
  })
  settlement.runner = runner
  if (typeof runner.child.pid === 'number' && Number.isSafeInteger(runner.child.pid) && runner.child.pid > 0) {
    settlement.processPid = runner.child.pid
  }
  activeRunner = runner
  detachDegraded = settlement.detachDegraded
  completeBackgroundWait = bg.completeBackgroundWait
  if (!sink) registerLaunch()

  void runner.exited.then((exitInfo) => {
    settlement.processPid = undefined
    cleanupTempFiles()
    // In background turns the exit itself can decide the true final result.
    // Let finishMain run first, even when the last suggestion arrived in the pipe drain.
    if (prediction) void settlement.done.then(() => prediction?.exit())
    if (!settlement.settled) {
      if (bg.bgTasks.size > 0) {
        // I06/I07：仍有未决后台任务时进程提前退出，绝不复用首段 result 伪造 ok:true 或发 final（保留用量）
        const exitErr = `claude 进程提前退出 (code=${exitInfo.code})，仍有 ${bg.bgTasks.size} 个后台任务结果未确认（${bg.bgLabels()}）${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
        if (usage.latestResult) usage.usagePending = true
        settlement.finish(false, usage.latestResult?.response ?? '', exitErr, { suppressFinal: true, waitOutcome: 'released' })
        return
      }
      if (usage.latestResult) {
        // 等待/收口路径：后台台账已全部清空且进程退出，用最后一段 result 收口（delegationText 含跨回调回合的全部主回复）
        usage.usagePending = true
        settlement.finish(usage.latestResult.ok, usage.latestResult.response, usage.latestResult.error)
        return
      }
      if (forkSession && !settlement.sessionId) settlement.sessionIdResolve('')
      settlement.finish(
        exitInfo.code === 0,
        '',
        `claude 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
      )
    }
  })
  // init 30 秒没到也给个占位（后续 resume 用真实 id 或退化为新会话；fork 失败时留空不占位）
  setTimeout(() => settlement.sessionIdResolve(settlement.sessionId || (forkSession ? '' : `unknown_${Date.now()}`)), 30000).unref?.()
  const r = await settlement.done
  if (runner.isDetached()) prediction?.cancel()
  prediction?.finishMain(r.ok, r.sessionId)
  if (probeFailed && !cancelled && sink && r.sessionId) emitClaudePrediction(sink, r.sessionId, { status: 'failed' })
  return { ...r, sessionId: r.ok ? ((await settlement.sessionIdReady) || r.sessionId) : '' }
}
