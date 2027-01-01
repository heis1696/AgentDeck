import fs from 'node:fs'
import type { AgentBackend, BackendSession, BackendTurnResult, BackendTurnStamp } from '../types'
import { bindTurn, turnErrorWithReason } from '../types'
import type { ThinkingLevel } from '../../../shared/types'
import { resolveBackendCwd } from '../cli-common'
import { resolveAgyOverlayDir } from './overlay'
import { probeAgy } from './locator'
import { runAgyTurn, type AgyTurnHandle } from './run-turn'

export function createAgyBackend(): AgentBackend {
  return {
    id: 'agy',
    label: 'Antigravity',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    supportsSessionMcp: true,
    // resumeSessionId 走 `agy --resume <conversationId>`：每回合独立进程按 provider 落盘会话恢复
    supportsResume: true,
    probe: probeAgy,
    async start({ prompt, workdir, events: rawEvents, resumeSessionId, model, thinking, thinkingProtocol, systemPrompt, mcpEndpoint, extraMcpServers, taskId, turn, idleTimeoutMs, autoCompact }) {
      const dir = resolveBackendCwd(workdir)
      const hasOverlay = !!systemPrompt?.trim() || !!mcpEndpoint || (extraMcpServers?.length ?? 0) > 0
      let overlayDir: string | undefined
      const getOverlayDir = () => {
        if (hasOverlay) overlayDir ??= resolveAgyOverlayDir(taskId || resumeSessionId)
        return overlayDir
      }
      const cleanupOverlay = () => {
        if (!overlayDir) return
        const target = overlayDir
        overlayDir = undefined
        try { fs.rmSync(target, { recursive: true, force: true }) } catch {}
      }
      // 已结算的进程可能仍在退出，续聊等待期间也要保留本会话的清理句柄。
      const own = new Set<AgyTurnHandle>()
      const currentTurn = () => [...own].at(-1)
      const stopAll = () => Promise.all([...own].map((handle) => handle.stop()))
      const cleanupAfterExit = () => {
        const pending = [...own].flatMap(({ runner }) => runner ? [runner.exited] : [])
        if (pending.length) void Promise.all(pending).then(cleanupOverlay)
        else cleanupOverlay()
      }
      // 一次性 CLI：每个回合一个进程；回合身份随进程绑定，被杀旧进程的迟到回调带旧身份；
      // 但同一个会话（含 --resume 续聊）复用同一个 overlayDir，保证系统规则路径稳定、不打断 Prompt Cache。
      const runTurn = async (turnPrompt: string, resumeId?: string, turnStamp?: BackendTurnStamp, turnThinking?: ThinkingLevel, turnIdleTimeoutMs = idleTimeoutMs) => {
        let current: AgyTurnHandle | undefined
        try {
          return await runAgyTurn(
            turnPrompt, dir, resumeId, bindTurn(rawEvents, turnStamp), model, turnThinking ?? thinking,
            (handle) => { current = handle; own.add(handle) },
            systemPrompt, mcpEndpoint, getOverlayDir, turnIdleTimeoutMs, thinkingProtocol, extraMcpServers, taskId,
            autoCompact?.mode === 'on' ? `${autoCompact.threshold}%` : undefined
          )
        } finally {
          const handle = current
          if (handle?.runner) void handle.runner.exited.then(() => own.delete(handle))
          else if (handle) own.delete(handle)
        }
      }
      let r: { sessionId: string } & BackendTurnResult
      try {
        r = await runTurn(prompt, resumeSessionId, turn)
      } catch (err) {
        cleanupAfterExit()
        throw err
      }
      if (!r.ok) {
        cleanupAfterExit()
        throw turnErrorWithReason(r.error || '回合失败', r.endReason)
      }
      const sid = r.sessionId
      const session: BackendSession = {
        sessionId: sid,
        turnScoped: true,
        // 后台任务等待逃生舱（首回合等待期会话尚不存在，走 onLaunch 句柄；续聊回合走这里）
        completeBackgroundWait: () => currentTurn()?.completeBackgroundWait() ?? Promise.resolve({ ok: false, error: '当前不在后台任务等待中' }),
        async send(content, turnStamp, opts) {
          const res = await runTurn(content, sid, turnStamp, opts?.thinking, opts?.idleTimeoutMs)
          if (!res.ok) throw turnErrorWithReason(res.error || '回合失败', res.endReason)
        },
        async stop() {
          await stopAll()
        },
        detachDegradedTurn(reason?: string) {
          currentTurn()?.detach(reason)
        },
        async close() {
          try {
            const results = await stopAll()
            const failure = results.find((result) => !result.ok)
            if (failure) throw new Error(failure.error || 'Antigravity process cleanup failed')
          } finally {
            cleanupAfterExit()
          }
        }
      }
      return session
    }
  }
}
