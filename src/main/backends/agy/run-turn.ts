import type { BackendExtraMcpServer, BackendMcpEndpoint, BackendSessionEvents, BackendTurnResult } from '../types'
import type { ThinkingLevel } from '../../../shared/types'
import { runCliJsonl, type CliJsonlRunner, type KillProcessResult } from '../cli-common'
import type { ResolvedCli } from '../cli-locator'
import type { AgyLease } from './coordination'
import { syncAgyOverlayDir } from './overlay'
import { agyEffortLevel, hasExplicitEffort } from './thinking'
import { acquireAgyTurn, resolveAgy } from './locator'
import { createAgyUsageState } from './usage'
import { createAgyStepState } from './steps'
import { createAgySettlementState } from './settlement'
import { createAgyBgState } from './background'
import { createAgyTranscriptState } from './transcript'
import { createAgyLineHandler } from './events'
import type { AgyTranscriptState, AgyTurnConfig, AgyTurnContext } from './types'

export interface AgyTurnHandle {
  runner?: CliJsonlRunner
  stop: () => Promise<KillProcessResult>
  detach: (reason?: string) => void
  completeBackgroundWait: () => Promise<{ ok: boolean; error?: string }>
}

export async function runAgyTurn(
  prompt: string,
  workdir: string,
  resumeSessionId: string | undefined,
  events: BackendSessionEvents,
  model?: string,
  thinking?: ThinkingLevel,
  onHandle?: (handle: AgyTurnHandle) => void,
  systemPrompt?: string,
  mcpEndpoint?: BackendMcpEndpoint,
  getOverlayDir?: () => string | undefined,
  idleTimeoutMs?: number,
  thinkingProtocol?: string,
  extraMcpServers?: readonly BackendExtraMcpServer[],
  taskId?: string,
  autoCompactOverride?: string
): Promise<{ sessionId: string } & BackendTurnResult> {
  const resolved = resolveAgy()
  if (!resolved) throw new Error('PATH 或默认安装路径上找不到 agy')
  const config: AgyTurnConfig = {
    prompt,
    workdir,
    resumeSessionId: resumeSessionId?.trim() || undefined,
    events,
    model,
    thinking,
    systemPrompt,
    mcpEndpoint,
    idleTimeoutMs,
    thinkingProtocol,
    extraMcpServers,
    taskId
  }
  // 首轮和 send 都要在首个 await 之前接好 stop，排队取消只撤销本轮的等待。
  const waiting = new AbortController()
  let ctx: AgyTurnContext | undefined
  const handle: AgyTurnHandle = {
    stop: () => {
      waiting.abort(new Error('agy 回合已取消'))
      const runner = ctx?.settlement.runner
      if (!runner || runner.isDetached()) return Promise.resolve({ ok: true })
      const killed = runner.kill()
      ctx?.settlement.finish(false, '', waiting.signal.reason.message)
      return killed
    },
    detach: (reason) => {
      if (ctx?.settlement.runner) ctx.settlement.detachDegraded(reason)
      else waiting.abort(new Error(reason || 'agy 启动等待已释放'))
    },
    completeBackgroundWait: () => ctx?.bg.completeBackgroundWait() ?? Promise.resolve({ ok: false, error: '当前不在后台任务等待中' })
  }
  onHandle?.(handle)
  events.onLaunch?.({ stop: handle.stop, detach: handle.detach, completeBackgroundWait: handle.completeBackgroundWait })

  let lease: AgyLease | undefined
  try {
    lease = await acquireAgyTurn(resolved, config.resumeSessionId, waiting.signal, idleTimeoutMs)
    waiting.signal.throwIfAborted()
    // 等待失败的请求没有写入 overlay，也不能清理仍在运行的同任务回合的目录。
    config.overlayDir = getOverlayDir?.()
    if (config.overlayDir) syncAgyOverlayDir(config.overlayDir, systemPrompt, mcpEndpoint, extraMcpServers)
    ctx = startAgyProcess(config, resolved, lease, waiting, autoCompactOverride)
    handle.runner = ctx.settlement.runner
  } catch (err) {
    lease?.release()
    const failure = { ok: false, response: '', error: err instanceof Error ? err.message : String(err) }
    events.onTurnEnd(failure)
    return { sessionId: config.resumeSessionId ?? '', ...failure }
  }
  // 宿主启动监测器可能同步取消，进程句柄到手后立即兑现该次取消。
  if (waiting.signal.aborted) void handle.stop()
  return ctx.settlement.done
}

function startAgyProcess(config: AgyTurnConfig, resolved: ResolvedCli, lease: AgyLease, waiting: AbortController, autoCompactOverride?: string): AgyTurnContext {
  const { prompt, workdir, resumeSessionId, events, model, thinking, thinkingProtocol, overlayDir, idleTimeoutMs, taskId } = config
  const trimmedModel = model?.trim() || ''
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

  const steps = createAgyStepState()
  const usage = createAgyUsageState(trimmedModel, events, (e) => settlement.emit(e))
  const settlement = createAgySettlementState(events, resumeSessionId, usage, steps, lease)
  const transcriptRef: { current?: AgyTranscriptState } = {}
  const bg = createAgyBgState(events, usage, steps, settlement, transcriptRef)
  const transcript = createAgyTranscriptState(events, usage, steps, settlement, bg)
  transcriptRef.current = transcript
  settlement.onSettling = (ok) => {
    transcript.clearHolTimers()
    bg.clearOnFinish(ok)
  }
  const ctx: AgyTurnContext = { config, usage, steps, settlement, bg, transcript }

  const runner = runCliJsonl({
    idleTimeoutMs,
    onTurnMonitorStart: (request) => {
      try {
        return events.onTurnMonitorStart?.(request)
      } catch (err) {
        // 此时子进程已经启动，交给新建的 runner 做终止与真实退出清理。
        waiting.abort(err instanceof Error ? err : new Error(String(err)))
        return undefined
      }
    },
    onStderr: () => {
      if (!settlement.settled) events.onTurnActivity?.('stderr')
    },
    command: resolved.command,
    prefixArgs: resolved.prefixArgs,
    args,
    cwd: workdir,
    env: autoCompactOverride ? { AGY_CLI_AUTO_COMPACT_OVERRIDE: autoCompactOverride } : undefined,
    stdin: stdinPayload,
    taskId,
    onSideChannel: (_obj, stopped) => stopped || settlement.settled,
    onLine: createAgyLineHandler(ctx)
  })
  settlement.runner = runner

  // result、手动跳过和 detach 都能先结束逻辑回合。只有子进程退出才归还目录占用。
  void runner.exited.then((exitInfo) => {
    if (runner.child.pid && runner.child.exitCode === null && runner.child.signalCode === null) {
      // 进程仍存活时的 error（例如 kill 失败）还要等真正的 close。
      runner.child.once('close', lease.release)
    } else {
      lease.release()
    }
    if (settlement.settled) return
    if (exitInfo.timedOut) {
      settlement.finish(false, '', `agy 回合超时：${exitInfo.stderrTail}`)
      return
    }
    const streamed = steps.streamedSteps()
    const fallbackText = streamed.length ? streamed[streamed.length - 1] : ''
    if (bg.bgTasks.size > 0) {
      // I06/I07：仍有未决后台任务时进程提前退出，绝不按 exit 0 + 已有文本伪造 ok:true 或发 final（保留步骤用量）
      const labels = [...bg.bgTasks.values()].map((t) => t.label).join('、')
      const durationMs = Math.max(0, Date.now() - settlement.turnStartedAt)
      const totalTokens = usage.emitStepUsageSums(durationMs)
      const exitErr = `agy 进程提前退出 (code=${exitInfo.code})，仍有 ${bg.bgTasks.size} 个后台任务结果未确认（${labels}）${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
      settlement.finish(false, fallbackText, exitErr, streamed.length ? streamed.join('\n') : undefined, totalTokens)
      return
    }
    const ok = exitInfo.code === 0 && !!fallbackText
    if (ok) settlement.emit({ kind: 'final', text: fallbackText })
    settlement.finish(
      ok,
      fallbackText,
      ok
        ? undefined
        : exitInfo.code === 0
          ? 'agy 无文本输出'
          : `agy 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`,
      streamed.length ? streamed.join('\n') : undefined
    )
  })
  return ctx
}
