// OpenCode 适配器（一次性进程模型）
// 无头：opencode run --format json --dangerously-skip-permissions --dir <workdir>（prompt 走 stdin）
// 事件：step_start/tool_use/step_finish/text（sessionID 全程携带）；回合结束 = 进程退出
// 续聊：-s <sessionId>
// prompt 走 stdin（无位置参数时 opencode run 读管道）：argv 版在 Windows 撞
// CreateProcess 32767 字符命令行上限，会议上下文随轮次膨胀后 spawn ENAMETOOLONG
import type { AgentBackend, BackendSession, BackendSessionEvents, BackendTurnStamp } from './types'
import { bindTurn } from './types'
import type { TaskEvent, ToolEditMeta } from '../../shared/types'
import { isJsonObject, jsonNumber, jsonObject, jsonString, resolveBackendCwd, runCliJsonl, toolEvent, killProcessTree, type CliJsonlRunner } from './cli-common'
import { parseEditMeta, stringifyToolArgs } from './edit-meta'
import { resolveCli, probeCli, type ResolvedCli } from './cli-locator'
import { createOpencodeServerBackend, findUnconfirmedOpencodeAbort, OpencodeServerClient, OpencodeServerVersionError, OpencodeServerUnavailableError, type FetchLike } from './opencode-server'
import { OPENCODE_CONFIG_CONTENT_ENV, opencodeAutoCompactThresholdTokens, planOpencodeCompaction, type OpencodeCompactionInjection } from './opencode-compaction'
import { inferModelContextWindow } from '../../shared/context-usage'
import type { AutoCompactRule } from '../../shared/auto-compact'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { guardProcess } from '../platform/process-guard'

interface SidecarState {
  url: string
  child: ChildProcess
  users: number
  /** 自启时的自动压缩策略身份键（'' = 未注入默认策略）：不同键绝不复用同一 server */
  compactionKey: string
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()) })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (!port) throw new Error('could not allocate OpenCode server port')
  return port
}

export interface OpencodeBackendOptions {
  serverUrl?: string
  required?: boolean
  cliOnly?: boolean
  skipVersionProbe?: boolean
  fetch?: FetchLike
  /** Test seam for the production local-server wrapper. Receives the injected compaction env (if any). */
  startServer?: (opts?: { env?: Record<string, string> }) => Promise<{ url: string; child: ChildProcess }>
  stopServer?: (child: ChildProcess) => Promise<void>
}

export function createOpencodeBackend(config: OpencodeBackendOptions = {}): AgentBackend {

  const runOnce = (
    prompt: string,
    workdir: string,
    resumeSessionId: string | undefined,
    events: BackendSessionEvents,
    model?: string,
    /** 本会话当前进程句柄落点：stop/close 只杀自己会话的进程，多任务并发不再串杀/漏杀 */
    onSpawn?: (runner: Pick<CliJsonlRunner, 'kill'>) => void,
    forkSession?: boolean,
    idleTimeoutMs?: number,
    taskId?: string,
    /** 自动压缩策略：一次性 CLI 按进程级 env 注入，天然逐会话隔离 */
    autoCompact?: AutoCompactRule
  ): Promise<{ sessionId: string; response: string; ok: boolean; error?: string }> => {
    const emit = (e: Omit<TaskEvent, 'seq' | 'ts'>) => events.onEvent({ ...e, ts: Date.now() })
    // 自动压缩：经 OPENCODE_CONFIG_CONTENT 注入本进程；既有 env 为合法 JSON 对象则只在
    // compaction 子键层安全合并，无法合并时明确提示并保持原值（绝不写外部配置/服务）
    const compactionPlan = planOpencodeCompaction(autoCompact, process.env[OPENCODE_CONFIG_CONTENT_ENV])
    if (compactionPlan.conflict) emit({ kind: 'status', type: 'opencode.compaction.conflict', durability: 'durable', durable: true, text: compactionPlan.conflict })
    const resolved = resolveCli('opencode')
    if (!resolved) return Promise.reject(new Error('PATH 上找不到 opencode'))
    const args = [
      'run',
      '--format', 'json',
      '--dangerously-skip-permissions',
      ...(model ? ['--model', model] : []),
      ...(workdir ? ['--dir', workdir] : []),
      ...(resumeSessionId ? ['-s', resumeSessionId, ...(forkSession ? ['--fork'] : [])] : [])
    ]
    let sessionId = forkSession ? '' : (resumeSessionId ?? '')
    let finalText = ''
    /** 当前活跃模型（model 入参兜底；行内直报时更新，供上下文窗口上限与上报标注） */
    let activeModel = model?.trim() || ''
    /** text part 快照去重：同一 part 的更新只补发增长增量，跨 part 全量发 */
    let textPartId = ''
    let textShown = ''
    /** 工具 start→result 之间的编辑元数据（完成态可能不再带回参） */
    const editByCall = new Map<string, ToolEditMeta>()
    let settled = false
    let settle!: (v: { sessionId: string; response: string; ok: boolean; error?: string }) => void
    const done = new Promise<{ sessionId: string; response: string; ok: boolean; error?: string }>((r) => (settle = r))
    const finish = (ok: boolean, response: string, error?: string) => {
      if (settled) return
      settled = true
      if (forkSession && ok && (!sessionId || sessionId === resumeSessionId)) {
        sessionId = ''
        const forkErr = 'opencode --fork 未返回新会话 ID'
        events.onTurnEnd({ response, ok: false, error: forkErr })
        settle({ sessionId: '', response, ok: false, error: forkErr })
        return
      }
      // final 只在回合终态发一次；中间文本走 text 事件流式展示
      if (response) emit({ kind: 'final', text: response })
      events.onTurnEnd({ response, ok, error })
      settle({ sessionId, response, ok, error })
    }

    const runner = runCliJsonl({
      idleTimeoutMs,
      onTurnMonitorStart: events.onTurnMonitorStart,
      onStderr: () => events.onTurnActivity?.('stderr'),
      ...(compactionPlan.injection ? { env: { [OPENCODE_CONFIG_CONTENT_ENV]: compactionPlan.injection.content } } : {}),
      command: resolved.command,
      prefixArgs: resolved.prefixArgs,
      args,
      cwd: resolveBackendCwd(workdir),
      stdin: prompt,
      taskId,
      onLine: (obj) => {
        if (!isJsonObject(obj)) return
        const j = obj
        events.onTurnActivity?.() // 进程有真实协议行输出属有归属回合活动（attributed-message）
        if (!sessionId && j.sessionID) {
          sessionId = jsonString(j.sessionID)
          events.onSessionId?.(sessionId)
          emit({ kind: 'status', text: `opencode ${sessionId.slice(0, 10)}…` })
        }
        const part = jsonObject(j.part)
        const lineModel = (jsonString(j.model) || jsonString(part.model)).trim()
        if (lineModel) activeModel = lineModel
        // 压缩帧（非增量）：显式标记一次上下文压缩（compaction / compacted / session.compacted）
        const lineType = jsonString(j.type)
        if (/(?:compaction|compacted)/i.test(lineType) && !lineType.endsWith('delta')) {
          events.onContextUsage?.({ compactEvent: true })
        }
        if (j.type === 'tool_use') {
          const stateObject = jsonObject(part.state)
          const state = jsonString(stateObject.status)
          const name = jsonString(part.tool)
          const callId = jsonString(part.callID)
          // 编辑元数据用**未截断**的原始入参（state.input）算；args/preview 仍是压缩预览。
          // 完成态若不再带入参，用 started 时存下的同一 callID 元数据
          const edit = parseEditMeta(name, stringifyToolArgs(stateObject.input ?? part.input))
            ?? (callId ? editByCall.get(callId) ?? null : null)
          if (state === 'running' || state === 'pending') {
            if (edit && callId) editByCall.set(callId, edit)
            emit(toolEvent('started', name, { args: jsonString(part.title).slice(0, 200), toolId: callId }, edit))
          } else {
            if (callId) editByCall.delete(callId)
            emit(toolEvent('result', name, { toolId: callId, ok: state !== 'error', preview: jsonString(stateObject.output, jsonString(part.title)).slice(0, 300) }, edit))
          }
        } else if (j.type === 'text' && part.text) {
          // 最后一条 text 即最终回复；中间 text 走 text 事件流式展示
          const text = jsonString(part.text)
          finalText = text
          const pid = jsonString(part.id)
          if (pid && pid === textPartId) {
            // 同一 part 的增长快照：只补发增量，避免整段重复成泡
            if (text.length > textShown.length && text.startsWith(textShown)) {
              emit({ kind: 'text', text: text.slice(textShown.length) })
            }
          } else {
            emit({ kind: 'text', text })
            textPartId = pid
          }
          textShown = text
        } else if (j.type === 'step_finish' || j.type === 'step-finish') {
          const tokens = jsonObject(part.tokens)
          const cache = jsonObject(tokens.cache)
          const cacheRead = jsonNumber(cache.read) ?? 0
          const cacheWrite = jsonNumber(cache.write) ?? 0
          const input = jsonNumber(tokens.input) ?? jsonNumber(part.inputTokens)
          const output = jsonNumber(tokens.output) ?? jsonNumber(part.outputTokens)
          const reasoning = jsonNumber(tokens.reasoning) ?? jsonNumber(part.reasoningTokens)
          const total = jsonNumber(tokens.total) ?? jsonNumber(part.totalTokens)
            ?? (input !== undefined || output !== undefined || reasoning !== undefined
              ? (input ?? 0) + (output ?? 0) + (reasoning ?? 0) + cacheRead + cacheWrite
              : undefined)
          const cost = jsonNumber(part.cost) ?? jsonNumber(part.costUsd)
          const time = jsonObject(part.time)
          const tStart = jsonNumber(time.start)
          const tEnd = jsonNumber(time.end)
          const durationMs = jsonNumber(part.durationMs) ?? (tStart !== undefined && tEnd !== undefined ? Math.max(0, tEnd - tStart) : undefined)
          if (input !== undefined || output !== undefined || total !== undefined || cost !== undefined || durationMs !== undefined) {
            emit({
              kind: 'usage',
              data: {
                ...(input !== undefined ? { cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, inputTokens: input === undefined ? undefined : input + cacheRead + cacheWrite } : {}),
                ...(output !== undefined ? { outputTokens: output } : {}),
                ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
                ...(total !== undefined ? { totalTokens: total } : {}),
                ...(cost !== undefined ? { costUsd: cost } : {}),
                ...(durationMs !== undefined ? { durationMs } : {})
              }
            })
          }
          // 会话上下文窗口：step 完成即上报当步真实占用（totalInput = input + cacheRead + cacheWrite）
          const totalInput = (input ?? 0) + cacheRead + cacheWrite
          const usedTokens = total ?? (totalInput + (output ?? 0) + (reasoning ?? 0))
          if (usedTokens > 0) {
            // mode on：窗口未知时按共享模型表推断上限换算触发阈值（窗口 − 保留 token）；mode off 显式清除旧阈值
            const thresholdTokens = opencodeAutoCompactThresholdTokens(compactionPlan.injection ? autoCompact : undefined, inferModelContextWindow(activeModel, 'opencode')?.maxTokens)
            events.onContextUsage?.({
              usedTokens,
              inputTokens: totalInput,
              cacheReadTokens: cacheRead,
              cacheWriteTokens: cacheWrite,
              ...(output !== undefined ? { outputTokens: output } : {}),
              ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
              ...(activeModel ? { model: activeModel } : {}),
              ...(thresholdTokens === undefined ? { clearAutoCompactThreshold: true } : {}),
              ...(thresholdTokens !== undefined ? { autoCompactThresholdTokens: thresholdTokens } : {})
            })
          }
        }
      }
    })
    onSpawn?.(runner)
    events.onLaunch?.({ stop: () => runner.kill() })
    void runner.exited.then((exitInfo) => {
      if (!settled) {
        finish(
          exitInfo.code === 0 && !!finalText,
          finalText,
          exitInfo.code === 0 && !finalText
            ? 'opencode 无文本输出'
            : `opencode 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
        )
      }
    })
    return done
  }

  const cliBackend: AgentBackend = {
    id: 'opencode',
    label: 'OpenCode',
    thinkingSwitchMode: 'none',
    // resumeSessionId 走 `opencode run -s <id>`：每回合独立进程续接 provider 落盘的会话
    supportsResume: true,
    // forkFromSessionId 走 `opencode run -s <id> --fork`（或 server API /session/{id}/fork）
    supportsFork: true,
    async probe() {
      const p = await probeCli('opencode')
      return p.ok ? { ok: true, detail: `opencode ${p.version}` } : { ok: false, detail: p.error ?? '未安装' }
    },
    async start({ prompt, workdir, events: rawEvents, resumeSessionId, forkFromSessionId, model, taskId, turn, idleTimeoutMs, autoCompact }) {
      let own: Pick<CliJsonlRunner, 'kill'> | null = null
      // 一次性 CLI：每回合一个进程；回合身份随进程绑定；自动压缩策略随进程 env 注入
      const runTurn = (turnPrompt: string, resumeId?: string, turnStamp?: BackendTurnStamp, forkSession = false, turnIdleTimeoutMs = idleTimeoutMs) =>
        runOnce(turnPrompt, workdir, resumeId, bindTurn(rawEvents, turnStamp), model, (r) => { own = r }, forkSession, turnIdleTimeoutMs, taskId, autoCompact)
      const isForkStart = !resumeSessionId && !!forkFromSessionId
      const r = await runTurn(prompt, isForkStart ? forkFromSessionId : resumeSessionId, turn, isForkStart)
      if (!r.ok && r.error) throw new Error(r.error)
      const sid = r.sessionId
      return {
        sessionId: sid,
        turnScoped: true,
        async send(content, turnStamp, opts) {
          const res = await runTurn(content, sid, turnStamp, false, opts?.idleTimeoutMs)
          if (!res.ok) throw new Error(res.error || '回合失败')
        },
        async stop() {
          await Promise.resolve(own?.kill())
        },
        async close() {
          const result = await own?.kill()
          if (result && !result.ok) throw new Error(result.error || 'OpenCode process cleanup failed')
        }
      }
    }
  }

  // Server mode is the preferred transport. A user-provided URL avoids a
  // second process; otherwise a local `opencode serve` is started lazily.
  // The old JSONL adapter remains the explicit fallback for unavailable
  // servers, preserving historical Task/Run records and CLI behavior.
  const configuredUrl = (config.serverUrl ?? process.env.AGENTDECK_OPENCODE_SERVER_URL ?? process.env.OPENCODE_SERVER_URL ?? '').trim()
  const required = config.required ?? /^(1|true|required)$/i.test(process.env.AGENTDECK_OPENCODE_SERVER_REQUIRED || '')
  const disabled = config.cliOnly ?? /^(1|true|cli)$/i.test(process.env.AGENTDECK_OPENCODE_CLI_ONLY || '')
  const skipVersionProbe = config.skipVersionProbe ?? /^(1|true)$/i.test(process.env.AGENTDECK_OPENCODE_SERVER_SKIP_VERSION || '')
  /** 自启 sidecar 池：按自动压缩策略身份键隔离——不同策略绝不串用同一 server，
   *  也绝不因新策略到来而重启共享 server（会中断运行中会话）；各自空闲后独立停掉 */
  const sidecars = new Map<string, SidecarState>()
  const sidecarStarting = new Map<string, Promise<SidecarState>>()
  const sessionLeases = new Map<string, { state: SidecarState; holder: symbol }>()

  const stopSidecar = async (state: SidecarState) => {
    if (sidecars.get(state.compactionKey) !== state) return
    sidecars.delete(state.compactionKey)
    try { await (config.stopServer ? config.stopServer(state.child) : killProcessTree(state.child)) } catch {}
  }
  const startSidecar = async (injection?: OpencodeCompactionInjection): Promise<SidecarState> => {
    const compactionKey = injection?.policyKey ?? ''
    const compactionEnv = injection ? { [OPENCODE_CONFIG_CONTENT_ENV]: injection.content } : undefined
    if (config.startServer) {
      // 测试 seam：透传注入 env 供断言；健康检查由调用方的 fetch stub 承担
      const started = await config.startServer({ ...(compactionEnv ? { env: compactionEnv } : {}) })
      const state: SidecarState = { ...started, users: 0, compactionKey }
      sidecars.set(compactionKey, state)
      state.child.once?.('exit', () => { if (sidecars.get(compactionKey) === state) sidecars.delete(compactionKey) })
      return state
    }
    const resolved: ResolvedCli | null = resolveCli('opencode')
    if (!resolved) throw new OpencodeServerUnavailableError('PATH 上找不到 opencode')
    const port = await freePort()
    const child = spawn(resolved.command, [...resolved.prefixArgs, 'serve', '--port', String(port), '--hostname', '127.0.0.1', '--pure'], {
      cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      ...(compactionEnv ? { env: { ...process.env, ...compactionEnv } } : {})
    })
    guardProcess(child, 'opencode')
    child.stdout?.on('data', () => {})
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-1000) })
    const state: SidecarState = { url: `http://127.0.0.1:${port}`, child, users: 0, compactionKey }
    sidecars.set(compactionKey, state)
    child.once('exit', () => { if (sidecars.get(compactionKey) === state) sidecars.delete(compactionKey) })
    const client = new OpencodeServerClient({ baseUrl: state.url, skipVersionProbe, requestTimeoutMs: 1_000, ...(config.fetch ? { fetch: config.fetch } : {}) })
    let last = ''
    try {
      for (let attempt = 0; attempt < 50; attempt++) {
        if (child.exitCode !== null) break
        try {
          const result = await client.version()
          if (result.ok) {
            // `/global/health` becomes available just before all session
            // routes are ready on some Bun builds. Let the listener finish
            // registering those routes before the first create request.
            await new Promise((resolve) => setTimeout(resolve, 250))
            return state
          }
          last = result.error
        } catch (error) {
          if (error instanceof OpencodeServerVersionError) throw error
          last = error instanceof Error ? error.message : String(error)
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      throw new OpencodeServerUnavailableError(`OpenCode server failed to start: ${last || stderr || 'timeout'}`)
    } catch (error) {
      if (sidecars.get(compactionKey) === state) sidecars.delete(compactionKey)
      try { await killProcessTree(child) } catch {}
      throw error
    }
  }
  const ensureServer = async (injection?: OpencodeCompactionInjection): Promise<SidecarState | { url: string; child?: undefined; users: number }> => {
    if (configuredUrl) return { url: configuredUrl, users: 0 }
    const compactionKey = injection?.policyKey ?? ''
    let starting = sidecarStarting.get(compactionKey)
    if (starting) return starting
    const existing = sidecars.get(compactionKey)
    if (existing) return existing
    starting = startSidecar(injection).finally(() => { sidecarStarting.delete(compactionKey) })
    sidecarStarting.set(compactionKey, starting)
    return starting
  }
  const releaseSidecar = async (state: SidecarState | { url: string; child?: undefined; users: number }) => {
    if (!state.child || sidecars.get(state.compactionKey) !== state) return
    state.users = Math.max(0, state.users - 1)
    if (state.users === 0) await stopSidecar(state)
  }

  return {
    ...cliBackend,
    // 原生压缩：经 sidecar/既有 server 的 POST /session/{id}/summarize（CLI 回退模式无此通路）
    supportsCompact: true,
    async compactSession({ sessionId, workdir, model, onContextUsage }) {
      if (disabled) return { ok: false, error: 'OpenCode CLI 回退模式不支持原生上下文压缩' }
      if (!sessionId?.trim()) return { ok: false, error: '缺少可恢复的会话 ID' }
      const directory = resolveBackendCwd(workdir)
      let state: SidecarState | { url: string; child?: undefined; users: number } | undefined
      let ownsLease = false
      try {
        state = await ensureServer()
        if (state.child) {
          // 复用既有 sidecar（或刚拉起的）：临时持有一个 lease，结束后立即归还，空闲即停
          state.users++
          ownsLease = true
        }
        const client = new OpencodeServerClient({
          baseUrl: state.url,
          directory,
          skipVersionProbe,
          requestTimeoutMs: 120_000,
          ...(config.fetch ? { fetch: config.fetch } : {})
        })
        await client.summarize(sessionId.trim(), directory, model, 120_000)
        const contextUsage = { compactEvent: true as const, ...(model?.trim() ? { model: model.trim() } : {}) }
        onContextUsage?.(contextUsage)
        return { ok: true, contextUsage }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      } finally {
        if (state && ownsLease) await releaseSidecar(state)
      }
    },
    async probe() {
      if (disabled) return cliBackend.probe()
      let checked: SidecarState | { url: string; child?: undefined; users: number } | undefined
      try {
        checked = await ensureServer()
        const server = await createOpencodeServerBackend({ baseUrl: checked.url, skipVersionProbe, ...(config.fetch ? { fetch: config.fetch } : {}) }).probe()
        if (server.ok || required) return server
      } catch (error) {
        if (error instanceof OpencodeServerVersionError || required) return { ok: false, detail: error instanceof Error ? error.message : String(error) }
      } finally {
        if (checked?.child && checked.users === 0) await stopSidecar(checked)
      }
      const cli = await cliBackend.probe()
      return cli.ok ? { ...cli, detail: `${cli.detail}; OpenCode server unavailable (using CLI fallback)` } : cli
    },
    async start(options) {
      if (disabled) {
        const abortPoison = findUnconfirmedOpencodeAbort(options.resumeSessionId)
        if (abortPoison) throw new Error(abortPoison)
        return cliBackend.start(options)
      }
      // 自动压缩策略：自启 server 经 env 注入（按策略身份键池化隔离）；外部 server 不归本进程管
      // （绝不写外部服务）→ 明确提示未注入；既有 env 无法安全合并时同样明确提示
      const compactionPlan = planOpencodeCompaction(options.autoCompact, process.env[OPENCODE_CONFIG_CONTENT_ENV])
      if (configuredUrl && options.autoCompact) {
        bindTurn(options.events, options.turn).onEvent({ kind: 'status', type: 'opencode.compaction.unavailable', durability: 'durable', durable: true, ts: Date.now(), text: 'OpenCode 自动压缩策略仅支持注入自启 server 与一次性 CLI；当前使用外部 server，本次未注入', data: { rule: options.autoCompact } })
      } else if (compactionPlan.conflict) {
        bindTurn(options.events, options.turn).onEvent({ kind: 'status', type: 'opencode.compaction.conflict', durability: 'durable', durable: true, ts: Date.now(), text: compactionPlan.conflict, data: { rule: options.autoCompact } })
      }
      let acquired: SidecarState | { url: string; child?: undefined; users: number } | undefined
      try {
        const state = await ensureServer(compactionPlan.injection)
        acquired = state
        const resumeLease = state.child && options.resumeSessionId ? sessionLeases.get(options.resumeSessionId) : undefined
        const transferred = !!resumeLease && resumeLease.state === state
        if (state.child && !transferred) state.users++
        let session
        try {
          session = await createOpencodeServerBackend({ baseUrl: state.url, skipVersionProbe, ...(config.fetch ? { fetch: config.fetch } : {}) }).start(
            configuredUrl || !compactionPlan.injection ? { ...options, autoCompact: undefined } : options
          )
        } catch (error) {
          if (state.child) {
            if (transferred && options.resumeSessionId && sessionLeases.get(options.resumeSessionId) === resumeLease) sessionLeases.delete(options.resumeSessionId)
            await releaseSidecar(state)
          }
          throw error
        }
        // A detached session may resume under another policy. Its previous server loses one lease.
        if (resumeLease && !transferred && options.resumeSessionId && sessionLeases.get(options.resumeSessionId) === resumeLease) {
          sessionLeases.delete(options.resumeSessionId)
          await releaseSidecar(resumeLease.state)
        }
        const holder = Symbol(session.sessionId)
        const lease = state.child ? (resumeLease && transferred ? resumeLease : { state, holder }) : undefined
        if (lease) {
          if (options.resumeSessionId && options.resumeSessionId !== session.sessionId && sessionLeases.get(options.resumeSessionId) === lease) sessionLeases.delete(options.resumeSessionId)
          lease.holder = holder
          sessionLeases.set(session.sessionId, lease)
        }
        let disposition: 'attached' | 'detached' | 'closed' = 'attached'
        let closing: Promise<void> | undefined
        const close = session.close
        const detach = session.detach
        session.detach = async () => {
          if (disposition !== 'attached') return
          disposition = 'detached'
          await detach?.()
        }
        session.close = async () => {
          if (disposition === 'closed') return
          if (disposition === 'detached' && lease?.holder !== holder) return
          if (closing) return closing
          const completion = (async () => {
            await close()
            disposition = 'closed'
            if (lease && sessionLeases.get(session.sessionId) === lease && lease.holder === holder) {
              sessionLeases.delete(session.sessionId)
              await releaseSidecar(state)
            }
          })()
          closing = completion
          try { await completion }
          finally { if (closing === completion) closing = undefined }
        }
        return session
      } catch (error) {
        if (acquired?.child && acquired.users === 0) await stopSidecar(acquired)
        // Only transport/process unavailability is safe to retry through the
        // legacy CLI. Provider/auth/session failures may already have caused
        // side effects and must fail loudly instead of being re-executed with
        // permission bypass flags.
        if (required || error instanceof OpencodeServerVersionError || !(error instanceof OpencodeServerUnavailableError)) throw error
        const abortPoison = findUnconfirmedOpencodeAbort(options.resumeSessionId)
        if (abortPoison) throw new Error(abortPoison)
        // Keep the old adapter as a deliberate fallback for an unavailable
        // sidecar. The original error remains diagnostic in probe output.
        return cliBackend.start(options)
      }
    }
  }
}
