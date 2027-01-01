import { execFile } from 'node:child_process'
import type { AgentBackend } from '../types'
import { resolvePi, piExecEnv } from './locator'
import { runPiOfflineCompact } from './compact'
import { startPiSession } from './start'

export function createPiBackend(): AgentBackend {
  return {
    id: 'pi',
    label: 'Pi',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    supportsSessionMcp: true,
    supportsResume: true,
    resumeRequiresSameCwd: true,
    supportsFork: true,
    supportsCompact: true,

    async probe() {
      const resolved = resolvePi()
      if (!resolved) return { ok: false, detail: 'PATH 或默认安装路径上找不到 pi' }
      return new Promise((resolve) => {
        execFile(
          resolved.command,
          [...resolved.prefixArgs, '--version'],
          { timeout: 15_000, windowsHide: true, env: piExecEnv(resolved.command) },
          (err, stdout) => {
            if (err) return resolve({ ok: false, detail: String(err.message).slice(0, 120) })
            const firstLine = stdout.trim().split(/\r?\n/)[0]?.slice(0, 60) ?? ''
            resolve({ ok: true, detail: firstLine ? `pi ${firstLine}` : 'pi' })
          }
        )
      })
    },

    async compactSession({ sessionId, workdir, model, connection, instructions, onContextUsage }) {
      return runPiOfflineCompact({ sessionId, workdir, model, connection, instructions, onContextUsage })
    },

    async start({ prompt, workdir, events: rawEvents, resumeSessionId, forkFromSessionId, model, connection, thinking, thinkingProtocol, systemPrompt, mcpEndpoint, extraMcpServers, taskId, turn, idleTimeoutMs }) {
      return startPiSession(rawEvents, workdir, {
        prompt,
        resumeSessionId,
        forkFromSessionId,
        model,
        connection,
        thinking,
        thinkingProtocol,
        systemPrompt,
        mcpEndpoint,
        extraMcpServers,
        taskId,
        turn,
        idleTimeoutMs
      })
    }
  }
}
