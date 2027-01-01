// OpenAI Codex 适配器（一次性进程模型）
// 无头：codex exec --json --dangerously-bypass-approvals-and-sandbox -
// 事件：thread.started(id) → item.started/completed(command_execution|mcp_tool_call|agent_message) → turn.completed
// 续聊：codex exec resume <id> --json ... -
// prompt 走 stdin（`-` 显式声明从 stdin 读）：argv 版在 Windows 撞 CreateProcess
// 32767 字符命令行上限，会议上下文随轮次膨胀后 spawn ENAMETOOLONG
// 注意：Windows 下 workspace-write 沙箱会废掉命令执行，必须 bypass（实测 exit -1）
import type { AgentBackend, BackendExtraMcpServer, BackendMcpEndpoint, BackendSessionEvents, BackendTurnResult, BackendTurnStamp } from './types'
import { bindTurn } from './types'
import { buildCodexMcpOverrides } from './mcp-injection'
import type { ContextUsagePatch, TaskEvent, ThinkingLevel, ToolEditMeta } from '../../shared/types'
import { isJsonObject, jsonObject, jsonString, resolveBackendCwd, runCliJsonl, toolEvent, type CliJsonlRunner } from './cli-common'
import { parseEditMeta } from './edit-meta'
import { resolveCli, probeCli } from './cli-locator'
import { readCodexContextUsage } from './codex-session-reader'
import { resolveCodexEffort } from './codex/models'
import { codexCompactConfig, codexSystemArgs } from './codex/options'
import { startControlledCodex } from './codex/controlled'
import { compactCodexSession, runCodexCompact } from './codex/compact'

export { codexEffortFor, parseCodexModelEfforts, resolveCodexEffort, resolveCodexReasoningEfforts } from './codex/models'

export function createCodexBackend(): AgentBackend {
  const runOnce = async (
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
    idleTimeoutMs?: number,
    thinkingProtocol?: string,
    extraMcpServers?: readonly BackendExtraMcpServer[],
    taskId?: string,
    autoCompact?: Parameters<AgentBackend['start']>[0]['autoCompact']
  ): Promise<{ sessionId: string } & BackendTurnResult> => {
    const emit = (e: Omit<TaskEvent, 'seq' | 'ts'>) => events.onEvent({ ...e, ts: Date.now() })
    const resolved = resolveCli('codex')
    if (!resolved) return Promise.reject(new Error('PATH 上找不到 codex'))
    const common = ['--json', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check']
    const modelArgs = model ? ['-m', model] : []
    // 设了 thinking 才查发现结果（model/list 不耗额度；失败/超时回落模型名推断梯子），缓存 10 分钟
    const effortArgs = thinking ? ['-c', `model_reasoning_effort=${await resolveCodexEffort(thinking, model, thinkingProtocol)}`] : []
    const systemArgs = codexSystemArgs(systemPrompt)
    const mcpOverrides = buildCodexMcpOverrides(mcpEndpoint, extraMcpServers)
    const compactArgs = Object.entries(codexCompactConfig(autoCompact)).flatMap(([key, value]) => ['-c', `${key}=${value}`])
    const configArgs = [...modelArgs, ...effortArgs, ...systemArgs, ...mcpOverrides.args, ...compactArgs]
    const args = resumeSessionId
      ? ['exec', 'resume', resumeSessionId, ...configArgs, ...common, '-']
      : forkFromSessionId
        ? ['exec', 'fork', forkFromSessionId, ...configArgs, ...common, '-']
        : ['exec', ...configArgs, ...common, '-']
    let sessionId = resumeSessionId ?? ''
    let finalText = ''
    // ── 上下文窗口监测：轮询 Codex 会话落盘的最新单步 token_count ──────────────
    // 落盘文件在回合进行中持续追加，轮询比解析 stdout 的聚合 usage 更接近"当前上下文占用"。
    let ctxTimer: NodeJS.Timeout | undefined
    // Establish the resume baseline before launching the CLI. Historical measurements and
    // compactions belong to the previous turn, even when the new process touches the rollout.
    let lastContextPatch: ContextUsagePatch | null = null
    const pollContextUsage = (publish = true) => {
      if (!sessionId) return
      try {
        const { patch } = readCodexContextUsage(sessionId)
        if (!patch || patch === lastContextPatch) return
        const compactEvent = (patch.compactions ?? 0) > (lastContextPatch?.compactions ?? 0)
        lastContextPatch = patch
        if (publish) events.onContextUsage?.(compactEvent ? { ...patch, compactEvent } : patch)
      } catch {
        // 落盘读取失败（目录权限/半行写入）不影响回合
      }
    }
    const startContextPolling = (publishInitial = true) => {
      if (ctxTimer || !sessionId) return
      const configured = Number(process.env.AGENTDECK_CODEX_CTX_POLL_MS)
      const intervalMs = Number.isFinite(configured) && configured > 0 ? configured : 2500
      pollContextUsage(publishInitial)
      ctxTimer = setInterval(pollContextUsage, intervalMs)
      ctxTimer.unref?.()
    }
    const stopContextPolling = () => {
      if (!ctxTimer) return
      clearInterval(ctxTimer)
      ctxTimer = undefined
    }
    // resume 路径一开始就已知 sessionId：先采一次，别等 thread.started
    if (sessionId) startContextPolling(false)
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
      // 回合终态再同步读一次：确保最后一步 token_count 已落盘并上报
      pollContextUsage()
      stopContextPolling()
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
      onTurnMonitorStart: events.onTurnMonitorStart,
      onStderr: () => events.onTurnActivity?.('stderr'),
      command: resolved.command,
      prefixArgs: resolved.prefixArgs,
      args,
      cwd: workdir,
      stdin: prompt,
      taskId,
      ...(Object.keys(mcpOverrides.env).length ? { env: mcpOverrides.env } : {}),
      onLine: (obj) => {
        if (!isJsonObject(obj)) return
        const j = obj
        events.onTurnActivity?.() // 进程有真实协议行输出属有归属回合活动（attributed-message）
        if (j.type === 'thread.started') {
          sessionId = jsonString(j.thread_id, sessionId)
          if (sessionId) {
            events.onSessionId?.(sessionId)
            if (autoCompact?.mode === 'off') events.onContextUsage?.({ clearAutoCompactThreshold: true })
          }
          startContextPolling()
          emit({ kind: 'status', text: `codex ${sessionId.slice(0, 8)}…` })
        } else if (j.type === 'item.started') {
          const it = jsonObject(j.item)
          const name =
            it.type === 'command_execution' ? 'Bash'
            : it.type === 'mcp_tool_call' ? jsonString(it.name, 'mcp')
            : it.type === 'collab_agent_tool_call' || it.type === 'collabAgentToolCall' ? (jsonString(it.tool) || 'Subagent')
            : it.type === 'sleep' ? 'Sleep'
            : ''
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
            emit({ kind: 'text', text: finalText && messageTexts.length > 1 ? '\n\n' + finalText : finalText }) // 连续第二条 agent_message 起前置一个空行作气泡边界（CommonMark 段落分隔；final/response/messageTexts 语义不变）
          } else if (it.type === 'command_execution' || it.type === 'mcp_tool_call' || it.type === 'collab_agent_tool_call' || it.type === 'collabAgentToolCall' || it.type === 'sleep') {
            const name = itemNames.get(jsonString(it.id)) ?? (
              it.type === 'command_execution' ? 'Bash'
              : it.type === 'mcp_tool_call' ? 'mcp'
              : it.type === 'collab_agent_tool_call' || it.type === 'collabAgentToolCall' ? (jsonString(it.tool) || 'Subagent')
              : 'Sleep'
            )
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
    promptPrediction: 'request',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    supportsSessionMcp: true,
    // resumeSessionId 走 `codex exec resume <id>`：每回合独立进程恢复 provider 会话
    supportsResume: true,
    // forkFromSessionId 走 `codex exec fork <id>`：生成全新 thread_id，不改变源会话
    supportsFork: true,
    supportsCompact: true,
    compactSession: compactCodexSession,
    async probe() {
      const p = await probeCli('codex')
      return p.ok ? { ok: true, detail: `codex ${p.version}` } : { ok: false, detail: p.error ?? '未安装' }
    },
    async start(opts) {
      if (opts.codexControlled === true) return startControlledCodex(opts)
      const { prompt, workdir, events: rawEvents, resumeSessionId, forkFromSessionId, model, thinking,
        thinkingProtocol, systemPrompt, mcpEndpoint, extraMcpServers, taskId, turn, idleTimeoutMs, autoCompact } = opts
      const dir = resolveBackendCwd(workdir)
      let own: Pick<CliJsonlRunner, 'kill'> | null = null
      // 一次性 CLI：每个回合一个进程。回合身份随进程绑定，被杀旧进程的迟到回调带旧身份。
      const runTurn = (turnPrompt: string, resumeId?: string, turnStamp?: BackendTurnStamp, turnThinking?: ThinkingLevel, forkId?: string, turnIdleTimeoutMs = idleTimeoutMs) =>
        runOnce(turnPrompt, dir, resumeId, bindTurn(rawEvents, turnStamp), model, turnThinking ?? thinking, (r) => { own = r }, systemPrompt, mcpEndpoint, forkId, turnIdleTimeoutMs, thinkingProtocol, extraMcpServers, taskId, autoCompact)
      const r = await runTurn(prompt, resumeSessionId, turn, undefined, !resumeSessionId ? forkFromSessionId : undefined)
      if (!r.ok && r.error) throw new Error(r.error)
      const sid = r.sessionId
      return {
        sessionId: sid,
        turnScoped: true,
        compact: (instructions) => runCodexCompact({ sessionId: sid, workdir: dir, model, instructions, taskId,
          onContextUsage: rawEvents.onContextUsage }),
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
