import type { BackendExtraMcpServer, BackendMcpEndpoint, BackendSessionEvents, BackendTurnResult } from '../types'
import type { ThinkingLevel } from '../../../shared/types'
import { runCliJsonl, type CliJsonlRunner } from '../cli-common'
import { syncAgyOverlayDir } from './overlay'
import { agyEffortLevel, hasExplicitEffort } from './thinking'
import { resolveAgy } from './locator'
import { createAgyUsageState } from './usage'
import { createAgyStepState } from './steps'
import { createAgySettlementState } from './settlement'
import { createAgyBgState } from './background'
import { createAgyTranscriptState } from './transcript'
import { createAgyLineHandler } from './events'
import type { AgyTranscriptState, AgyTurnConfig, AgyTurnContext } from './types'

export function runAgyTurn(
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
  thinkingProtocol?: string,
  extraMcpServers?: readonly BackendExtraMcpServer[]
): Promise<{ sessionId: string } & BackendTurnResult> {
  const config: AgyTurnConfig = {
    prompt,
    workdir,
    resumeSessionId,
    events,
    model,
    thinking,
    systemPrompt,
    mcpEndpoint,
    overlayDir,
    idleTimeoutMs,
    thinkingProtocol,
    extraMcpServers
  }
  const resolved = resolveAgy()
  if (!resolved) return Promise.reject(new Error('PATH 或默认安装路径上找不到 agy'))
  if (overlayDir) {
    try {
      syncAgyOverlayDir(overlayDir, systemPrompt, mcpEndpoint, extraMcpServers)
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)))
    }
  }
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
  const usage = createAgyUsageState(trimmedModel, events, (e) => events.onEvent({ ...e, ts: Date.now() }))
  const settlement = createAgySettlementState(events, resumeSessionId, usage, steps)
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
    onTurnMonitorStart: events.onTurnMonitorStart,
    onStderr: () => events.onTurnActivity?.('stderr'),
    command: resolved.command,
    prefixArgs: resolved.prefixArgs,
    args,
    cwd: workdir,
    stdin: stdinPayload,
    onLine: createAgyLineHandler(ctx)
  })
  settlement.runner = runner

  onSpawn?.(runner, bg.completeBackgroundWait, settlement.detachDegraded)
  events.onLaunch?.({
    stop: () => (runner.isDetached() ? Promise.resolve({ ok: true }) : runner.kill()),
    detach: settlement.detachDegraded,
    completeBackgroundWait: bg.completeBackgroundWait
  })

  void runner.exited.then((exitInfo) => {
    if (!settlement.settled) {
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
    }
  })
  return settlement.done
}
