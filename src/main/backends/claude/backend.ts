import type { AgentBackend, BackendSession, BackendTurnStamp } from '../types'
import { bindTurn, turnErrorWithReason } from '../types'
import type { ThinkingLevel } from '../../../shared/types'
import { resolveBackendCwd, type CliJsonlRunner } from '../cli-common'
import { probeCli } from '../cli-locator'
import { runClaudeTurn } from './run-turn'
import { runClaudeCompact } from './compact'
import type { ClaudeBackendOptions } from './types'

export function createClaudeBackend(options?: ClaudeBackendOptions): AgentBackend {
  return {
    id: 'claude',
    label: 'Claude Code',
    promptPrediction: 'push',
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
      return runClaudeCompact({ sessionId, workdir, model, connection, instructions, onContextUsage })
    },
    async probe() {
      const p = await probeCli('claude')
      return p.ok ? { ok: true, detail: `claude ${p.version}` } : { ok: false, detail: p.error ?? '未安装' }
    },
    async start({ prompt, workdir, events: rawEvents, resumeSessionId, forkFromSessionId, model, connection, thinking, thinkingProtocol, systemPrompt, mcpEndpoint, extraMcpServers, taskId, turn, idleTimeoutMs, autoCompact }) {
      const dir = resolveBackendCwd(workdir)
      let own: Pick<CliJsonlRunner, 'kill' | 'isDetached'> | null = null
      // 当前回合的逃生舱：会话级 completeBackgroundWait 透传给最近一个回合的进程句柄
      let bgEscape: (() => Promise<{ ok: boolean; error?: string }>) | null = null
      // 当前回合的监测降级无损释放入口（续聊回合已安装会话时直连 runner.detach()，绝不树杀）
      let ownDetach: ((reason?: string) => void) | null = null
      // 每个回合都是独立进程：把它自己的回合身份绑到该进程的所有回调上，
      // 被杀掉的旧进程再吐终态也只会带着旧身份，被运行器丢弃。
      const runTurn = (turnPrompt: string, resumeId?: string, turnStamp?: BackendTurnStamp, turnThinking?: ThinkingLevel, forkSession = false, turnIdleTimeoutMs = idleTimeoutMs) =>
        runClaudeTurn(turnPrompt, dir, resumeId, bindTurn(rawEvents, turnStamp), model, connection, turnThinking ?? thinking, (r, escape, detach) => { own = r; bgEscape = escape; ownDetach = detach ?? null }, systemPrompt, mcpEndpoint, forkSession, turnIdleTimeoutMs, thinkingProtocol, extraMcpServers, options, taskId, autoCompact)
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
        compact: (instructions) => runClaudeCompact({
          sessionId: sid,
          workdir: dir,
          model,
          connection,
          instructions,
          taskId,
          autoCompact,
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
