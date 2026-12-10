// OpenAI Codex 适配器（一次性进程模型）
// 无头：codex exec --json --dangerously-bypass-approvals-and-sandbox -
// 事件：thread.started(id) → item.started/completed(command_execution|mcp_tool_call|agent_message) → turn.completed
// 续聊：codex exec resume <id> --json ... -
// prompt 走 stdin（`-` 显式声明从 stdin 读）：argv 版在 Windows 撞 CreateProcess
// 32767 字符命令行上限，会议上下文随轮次膨胀后 spawn ENAMETOOLONG
// 注意：Windows 下 workspace-write 沙箱会废掉命令执行，必须 bypass（实测 exit -1）
import type { AgentBackend, BackendMcpEndpoint, BackendSession, BackendSessionEvents, BackendTurnResult, BackendTurnStamp } from './types'
import { bindTurn } from './types'
import type { TaskEvent, ThinkingLevel, ToolEditMeta } from '../../shared/types'
import { isJsonObject, jsonObject, jsonString, runCliJsonl, toolEvent, type CliJsonlRunner } from './cli-common'
import { parseEditMeta } from './edit-meta'
import { resolveCli, probeCli } from './cli-locator'

/** 思考档位 → Codex 的 model_reasoning_effort 原生档（off 关到最小档；max 用协议专属 xhigh） */
const MODEL_REASONING_EFFORT: Record<ThinkingLevel, string> = { off: 'minimal', low: 'low', medium: 'medium', high: 'high', max: 'xhigh' }

/** Windows CreateProcess 命令行总长 32767 字符上限：developer_instructions 做保守截断，完整人设仍可经 agentdeck_context 取回 */
const CODEX_DEV_INSTRUCTIONS_MAX = 14_000

export function createCodexBackend(): AgentBackend {
  const runOnce = (
    prompt: string,
    workdir: string,
    resumeSessionId: string | undefined,
    events: BackendSessionEvents,
    model?: string,
    thinking?: ThinkingLevel,
    /** 本会话当前进程句柄落点：stop/close 只杀自己会话的进程，多任务并发不再串杀/漏杀 */
    onSpawn?: (runner: Pick<CliJsonlRunner, 'kill'>) => void,
    systemPrompt?: string,
    mcpEndpoint?: BackendMcpEndpoint,
    forkFromSessionId?: string,
    idleTimeoutMs?: number
  ): Promise<{ sessionId: string } & BackendTurnResult> => {
    const emit = (e: Omit<TaskEvent, 'seq' | 'ts'>) => events.onEvent({ ...e, ts: Date.now() })
    const resolved = resolveCli('codex')
    if (!resolved) return Promise.reject(new Error('PATH 上找不到 codex'))
    const common = ['--json', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check']
    const modelArgs = model ? ['-m', model] : []
    const effortArgs = thinking ? ['-c', `model_reasoning_effort=${MODEL_REASONING_EFFORT[thinking]}`] : []
    const trimmedSystem = systemPrompt?.trim()
    const boundedSystem = trimmedSystem && trimmedSystem.length > CODEX_DEV_INSTRUCTIONS_MAX
      ? `${trimmedSystem.slice(0, CODEX_DEV_INSTRUCTIONS_MAX)}…`
      : trimmedSystem
    const systemArgs = boundedSystem ? ['-c', `developer_instructions=${JSON.stringify(boundedSystem)}`] : []
    const mcpArgs = mcpEndpoint
      ? [
          '-c', `mcp_servers.${mcpEndpoint.serverName}.url=${JSON.stringify(mcpEndpoint.url)}`,
          '-c', `mcp_servers.${mcpEndpoint.serverName}.bearer_token_env_var="AGENTDECK_MCP_TOKEN"`
        ]
      : []
    const configArgs = [...modelArgs, ...effortArgs, ...systemArgs, ...mcpArgs]
    const args = resumeSessionId
      ? ['exec', 'resume', resumeSessionId, ...configArgs, ...common, '-']
      : forkFromSessionId
        ? ['exec', 'fork', forkFromSessionId, ...configArgs, ...common, '-']
        : ['exec', ...configArgs, ...common, '-']
    let sessionId = resumeSessionId ?? ''
    let finalText = ''
    // Codex can emit multiple agent_message items in one turn. Keep all of
    // them for protocol parsing while retaining the last one as the display
    // response.
    const turnStartedAt = Date.now()
    const messageTexts: string[] = []
    let settled = false
    let settle!: (v: { sessionId: string } & BackendTurnResult) => void
    const done = new Promise<{ sessionId: string } & BackendTurnResult>((r) => (settle = r))
    const finish = (ok: boolean, response: string, error?: string) => {
      if (settled) return
      settled = true
      if (!resumeSessionId && forkFromSessionId && ok && (!sessionId || sessionId === forkFromSessionId)) {
        sessionId = ''
        const forkErr = 'codex exec fork 未返回新会话 ID'
        const delegationText = messageTexts.join('\n')
        events.onTurnEnd({ response, ok: false, error: forkErr, delegationText })
        settle({ sessionId: '', response, ok: false, error: forkErr, delegationText })
        return
      }
      // final 只在回合终态发一次：每条 agent_message 一个会把回合在 UI 里拆成多个假回合
      if (response) emit({ kind: 'final', text: response })
      const delegationText = messageTexts.join('\n')
      events.onTurnEnd({ response, ok, error, delegationText })
      settle({ sessionId, response, ok, error, delegationText })
    }
    const itemNames = new Map<string, string>()
    /** item.completed 不带入参：started 时按 item id 存好编辑元数据，result 时补挂上 */
    const itemEdits = new Map<string, ToolEditMeta>()

    const runner = runCliJsonl({
      idleTimeoutMs,
      onStderr: () => events.onHeartbeat?.(),
      command: resolved.command,
      prefixArgs: resolved.prefixArgs,
      args,
      cwd: workdir,
      stdin: prompt,
      ...(mcpEndpoint ? { env: { AGENTDECK_MCP_TOKEN: mcpEndpoint.token } } : {}),
      onLine: (obj) => {
        if (!isJsonObject(obj)) return
        const j = obj
        events.onHeartbeat?.() // 进程有任何输出即进展（含未映射成事件的行）：看门狗续命
        if (j.type === 'thread.started') {
          sessionId = jsonString(j.thread_id, sessionId)
          if (sessionId) events.onSessionId?.(sessionId)
          emit({ kind: 'status', text: `codex ${sessionId.slice(0, 8)}…` })
        } else if (j.type === 'item.started') {
          const it = jsonObject(j.item)
          const name = it.type === 'command_execution' ? 'Bash' : it.type === 'mcp_tool_call' ? jsonString(it.name, 'mcp') : ''
          if (name) {
            const itemId = jsonString(it.id)
            if (itemId) itemNames.set(itemId, name)
            // 原始入参（command_execution 是整条命令文本，apply_patch 走 heredoc）算编辑元数据
            const rawArgs = jsonString(it.type === 'command_execution' ? it.command : it.arguments)
            const edit = parseEditMeta(name, rawArgs)
            if (edit && itemId) itemEdits.set(itemId, edit)
            const args = rawArgs.slice(0, 200)
            emit(toolEvent('started', name, { args, toolId: itemId }, edit))
          }
        } else if (j.type === 'item.completed') {
          const it = jsonObject(j.item)
          if (it.type === 'agent_message') {
            finalText = jsonString(it.text)
            if (finalText) messageTexts.push(finalText)
            emit({ kind: 'text', text: finalText })
          } else if (it.type === 'command_execution' || it.type === 'mcp_tool_call') {
            const name = itemNames.get(jsonString(it.id)) ?? (it.type === 'command_execution' ? 'Bash' : 'mcp')
            const itemId = jsonString(it.id)
            const edit = itemId ? itemEdits.get(itemId) ?? null : null
            if (itemId) itemEdits.delete(itemId)
            emit(
              toolEvent('result', name, {
                toolId: itemId,
                ok: it.status !== 'failed' && it.exit_code !== -1,
                preview: jsonString(it.aggregated_output, jsonString(it.output)).slice(0, 300)
              }, edit)
            )
          }
        } else if (j.type === 'turn.completed') {
          if (isJsonObject(j.usage)) emit({ kind: 'usage', data: { ...j.usage, usageScope: 'session', usageSessionId: sessionId, durationMs: Math.max(0, Date.now() - turnStartedAt) } })
          finish(true, finalText)
        } else if (j.type === 'turn.failed') {
          finish(false, finalText, jsonString(jsonObject(j.error).message, 'codex 回合失败'))
        } else if (j.type === 'error') {
          emit({ kind: 'error', text: jsonString(j.message).slice(0, 200) })
        }
      }
    })
    onSpawn?.(runner)
    events.onLaunch?.({ stop: () => runner.kill() })
    void runner.exited.then((exitInfo) => {
      if (!settled) {
        finish(
          exitInfo.code === 0,
          finalText,
          `codex 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
        )
      }
    })
    return done
  }

  return {
    id: 'codex',
    label: 'Codex',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    // resumeSessionId 走 `codex exec resume <id>`：每回合独立进程恢复 provider 会话
    supportsResume: true,
    // forkFromSessionId 走 `codex exec fork <id>`：生成全新 thread_id，不改变源会话
    supportsFork: true,
    async probe() {
      const p = await probeCli('codex')
      return p.ok ? { ok: true, detail: `codex ${p.version}` } : { ok: false, detail: p.error ?? '未安装' }
    },
    async start({ prompt, workdir, events: rawEvents, resumeSessionId, forkFromSessionId, model, thinking, systemPrompt, mcpEndpoint, turn, idleTimeoutMs }) {
      const dir = workdir || process.cwd()
      let own: Pick<CliJsonlRunner, 'kill'> | null = null
      // 一次性 CLI：每个回合一个进程。回合身份随进程绑定，被杀旧进程的迟到回调带旧身份。
      const runTurn = (turnPrompt: string, resumeId?: string, turnStamp?: BackendTurnStamp, turnThinking?: ThinkingLevel, forkId?: string, turnIdleTimeoutMs = idleTimeoutMs) =>
        runOnce(turnPrompt, dir, resumeId, bindTurn(rawEvents, turnStamp), model, turnThinking ?? thinking, (r) => { own = r }, systemPrompt, mcpEndpoint, forkId, turnIdleTimeoutMs)
      const r = await runTurn(prompt, resumeSessionId, turn, undefined, !resumeSessionId ? forkFromSessionId : undefined)
      if (!r.ok && r.error) throw new Error(r.error)
      const sid = r.sessionId
      return {
        sessionId: sid,
        turnScoped: true,
        async send(content, turnStamp, opts) {
          const res = await runTurn(content, sid, turnStamp, opts?.thinking, undefined, opts?.idleTimeoutMs)
          if (!res.ok) throw new Error(res.error || '回合失败')
        },
        async stop() {
          await Promise.resolve(own?.kill())
        },
        async close() {
          const result = await own?.kill()
          if (result && !result.ok) throw new Error(result.error || 'Codex process cleanup failed')
        }
      }
    }
  }
}
