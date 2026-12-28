import { execFile } from 'node:child_process'
import fs from 'node:fs'
import type { AgentBackend, BackendSession, BackendTurnResult, BackendTurnStamp } from '../types'
import { bindTurn, turnErrorWithReason } from '../types'
import type { ThinkingLevel } from '../../../shared/types'
import { resolveBackendCwd, type CliJsonlRunner } from '../cli-common'
import { resolveAgyOverlayDir } from './overlay'
import { resolveAgy } from './locator'
import { runAgyTurn } from './run-turn'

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
    async start({ prompt, workdir, events: rawEvents, resumeSessionId, model, thinking, thinkingProtocol, systemPrompt, mcpEndpoint, extraMcpServers, taskId, turn, idleTimeoutMs }) {
      const dir = resolveBackendCwd(workdir)
      const hasOverlay = !!systemPrompt?.trim() || !!mcpEndpoint || (extraMcpServers?.length ?? 0) > 0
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
        runAgyTurn(turnPrompt, dir, resumeId, bindTurn(rawEvents, turnStamp), model, turnThinking ?? thinking, (r, escape, detach) => { own = r; bgEscape = escape; ownDetach = detach ?? null }, systemPrompt, mcpEndpoint, overlayDir, turnIdleTimeoutMs, thinkingProtocol, extraMcpServers)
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
