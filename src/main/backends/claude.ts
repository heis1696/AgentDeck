// Claude Code 适配器（一次性进程模型）
// 无头：claude -p --output-format stream-json --verbose --dangerously-skip-permissions
// 事件：system/init(session_id) → assistant(text|tool_use) → user(tool_result) → result(终态+费用)
// 续聊：--resume <sessionId>
// prompt 走 stdin（claude -p 无位置参数时从 stdin 读）：argv 版在 Windows 撞
// CreateProcess 32767 字符命令行上限，会议上下文随轮次膨胀后 spawn ENAMETOOLONG。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { AgentBackend, BackendMcpEndpoint, BackendSession, BackendSessionEvents, BackendTurnStamp } from './types'
import { bindTurn } from './types'
import type { TaskEvent, ThinkingLevel, ToolEditMeta } from '../../shared/types'
import { ladderFor, resolveThinkingLevel } from '../../shared/thinking'
import { isJsonObject, jsonNumber, jsonObject, jsonString, runCliJsonl, toolEvent, type CliJsonlRunner } from './cli-common'
import { parseEditMeta, stringifyToolArgs } from './edit-meta'
import { resolveCli, probeCli } from './cli-locator'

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

export function createClaudeBackend(): AgentBackend {
  /** 跑一次（新会话或 resume）；resolve 于回合终态（result 事件或进程退出） */
  const runOnce = (
    prompt: string,
    workdir: string,
    resumeSessionId: string | undefined,
    events: BackendSessionEvents,
    model?: string,
    connection?: { name: string; baseURL: string; apiKey: string },
    thinking?: ThinkingLevel,
    /** 本会话当前进程句柄落点：stop/close 只杀自己会话的进程，多任务并发不再串杀/漏杀 */
    onSpawn?: (runner: Pick<CliJsonlRunner, 'kill'>) => void,
    systemPrompt?: string,
    mcpEndpoint?: BackendMcpEndpoint,
    forkSession?: boolean,
    idleTimeoutMs?: number,
    thinkingProtocol?: string
  ): Promise<{ sessionId: string; response: string; ok: boolean; error?: string }> => {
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
      if (mcpEndpoint) {
        mcpConfigFile = path.join(os.tmpdir(), `agentdeck-claude-mcp-${randomBytes(8).toString('hex')}.json`)
        fs.writeFileSync(mcpConfigFile, JSON.stringify({
          mcpServers: {
            [mcpEndpoint.serverName]: {
              type: 'http',
              url: mcpEndpoint.url,
              headers: { Authorization: `Bearer ${mcpEndpoint.token}` }
            }
          }
        }), 'utf8')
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
    let settle!: (v: { sessionId: string; response: string; ok: boolean; error?: string }) => void
    const done = new Promise<{ sessionId: string; response: string; ok: boolean; error?: string }>((r) => (settle = r))
    const finish = (ok: boolean, response: string, error?: string) => {
      if (settled) return
      settled = true
      if (forkSession && ok && (!sessionId || sessionId === resumeSessionId)) {
        sessionId = ''
        sessionIdResolve('')
        const forkErr = 'claude --fork-session 未返回新会话 ID'
        events.onTurnEnd({ response, ok: false, error: forkErr })
        settle({ sessionId: '', response, ok: false, error: forkErr })
        return
      }
      events.onTurnEnd({ response, ok, error })
      settle({ sessionId, response, ok, error })
    }

    const runner = runCliJsonl({
      idleTimeoutMs,
      onStderr: () => events.onHeartbeat?.(),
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
        events.onHeartbeat?.() // 进程有任何输出即进展（含未映射成事件的行）：看门狗续命
        if (j.type === 'system' && j.subtype === 'init') {
          cliVersion = jsonString(j.claude_code_version)
          sessionId = jsonString(j.session_id, sessionId)
          if (sessionId) events.onSessionId?.(sessionId)
          sessionIdResolve(sessionId)
          emit({ kind: 'status', text: `claude ${jsonString(j.model)}` })
        } else if (j.type === 'assistant' && Array.isArray(jsonObject(j.message).content)) {
          for (const value of jsonObject(j.message).content as unknown[]) {
            const part = jsonObject(value)
            if (part.type === 'text' && part.text) {
              emit({ kind: 'text', text: jsonString(part.text) })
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
          const response = jsonString(j.result)
          emit({
            kind: 'usage',
            data: {
              costUsd: jsonNumber(j.total_cost_usd),
              numTurns: jsonNumber(j.num_turns),
              durationMs: jsonNumber(j.duration_ms) ?? Math.max(0, Date.now() - turnStartedAt),
              ...jsonObject(j.usage),
              usageSessionId: sessionId, claudeVersion: cliVersion, modelUsage: j.modelUsage
            }
          })
          emit({ kind: 'final', text: response })
          finish(!j.is_error, response, j.is_error ? response : undefined)
        }
      }
    })
    onSpawn?.(runner)
    events.onLaunch?.({ stop: () => runner.kill() })

    void runner.exited.then((exitInfo) => {
      cleanupTempFiles()
      if (!settled) {
        if (forkSession && !sessionId) sessionIdResolve('')
        finish(
          exitInfo.code === 0,
          '',
          `claude 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
        )
      }
    })
    // init 30 秒没到也给个占位（后续 resume 用真实 id 或退化为新会话；fork 失败时留空不占位）
    setTimeout(() => sessionIdResolve(sessionId || (forkSession ? '' : `unknown_${Date.now()}`)), 30000)
    return done.then(async (r) => ({ ...r, sessionId: r.ok ? ((await sessionIdReady) || r.sessionId) : '' }))
  }

  return {
    id: 'claude',
    label: 'Claude Code',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    // resumeSessionId 走 `claude --resume <id>`：每回合独立进程按 provider 落盘的会话恢复
    supportsResume: true,
    // Claude Code 按编码后的 cwd 组织 ~/.claude/projects/<cwd>/<sessionId>.jsonl，换目录无法定位原会话
    resumeRequiresSameCwd: true,
    // forkFromSessionId 走 `claude --resume <id> --fork-session`：克隆会话并生成新 sessionId
    supportsFork: true,
    async probe() {
      const p = await probeCli('claude')
      return p.ok ? { ok: true, detail: `claude ${p.version}` } : { ok: false, detail: p.error ?? '未安装' }
    },
    async start({ prompt, workdir, events: rawEvents, resumeSessionId, forkFromSessionId, model, connection, thinking, thinkingProtocol, systemPrompt, mcpEndpoint, turn, idleTimeoutMs }) {
      const dir = workdir || process.cwd()
      let own: Pick<CliJsonlRunner, 'kill'> | null = null
      // 每个回合都是独立进程：把它自己的回合身份绑到该进程的所有回调上，
      // 被杀掉的旧进程再吐终态也只会带着旧身份，被运行器丢弃。
      const runTurn = (turnPrompt: string, resumeId?: string, turnStamp?: BackendTurnStamp, turnThinking?: ThinkingLevel, forkSession = false, turnIdleTimeoutMs = idleTimeoutMs) =>
        runOnce(turnPrompt, dir, resumeId, bindTurn(rawEvents, turnStamp), model, connection, turnThinking ?? thinking, (r) => { own = r }, systemPrompt, mcpEndpoint, forkSession, turnIdleTimeoutMs, thinkingProtocol)
      const isForkStart = !resumeSessionId && !!forkFromSessionId
      const first = runTurn(prompt, isForkStart ? forkFromSessionId : resumeSessionId, turn, undefined, isForkStart)
      const sidPromise = first.then((r) => r.sessionId).catch(() => '')
      // start() 在回合结束后才 resolve 与 zcode 语义不同——但接口允许：
      // session.send 的续聊发生在 start resolve 之后，天然串行。
      const r = await first
      if (!r.ok && r.error) throw new Error(r.error)
      const sid = r.sessionId
      const session: BackendSession = {
        sessionId: sid,
        turnScoped: true,
        async send(content, turnStamp, opts) {
          const res = await runTurn(content, sid, turnStamp, opts?.thinking, false, opts?.idleTimeoutMs)
          if (!res.ok) throw new Error(res.error || '回合失败')
        },
        async stop() {
          await Promise.resolve(own?.kill())
        },
        async close() {
          const result = await own?.kill()
          if (result && !result.ok) throw new Error(result.error || 'Claude process cleanup failed')
        }
      }
      void sidPromise
      return session
    }
  }
}
