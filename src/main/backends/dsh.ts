// DeepSeek Harness (dsh) 适配器
// 首选 ACP 常驻服务（dsh-acp.ts）：NDJSON JSON-RPC over stdio，committed
// assistant 消息流式推送（心跳+UI 可见）、同连接续聊、权限确认桥接。
// 优先官方 `dsh --profile acp`（resume/MCP/逐回合思考），旧版 0.1.x 走 acp-demo 兼容模式。
// ACP 组件缺失或握手失败时回退 headless 一次性纯文本模式：
// dsh --profile headless "<task>" → 打印最终回复并退出（无 JSON 流、无 resume）
// 源码安装常见于任意目录（本机 D:\Program files\deepseek-harness），自动扫描 + 设置页可指定
// ~/.dsh 与桌面版共用：凭证文档被 0.2.x 迁成新结构时，两条路都经 dsh-credentials.ts 桥接
import type { AgentBackend, BackendSession, BackendSessionEvents } from './types'
import type { AutoCompactRule } from '../../shared/auto-compact'
import { bindTurn, canReplayTurn } from './types'
import { resolveBackendCwd, runCliJsonl, type CliJsonlRunner } from './cli-common'
import { resolveDshInstallation, startDshAcpSession, AcpBootError } from './dsh-acp'
import { prepareDshProfileCompaction } from './dsh-compaction'
import { readDshCredentialsDocument, resolveDshCredentialsBridge, type DshCredentialsBridge } from './dsh-credentials'

/**
 * dsh headless 的回合预算：整个运行期 stdout 静默、退出前才打印最终回复，
 * 没有"无输出=卡死"的可观测信号，空闲超时语义不适用，改按固定总预算裁决。
 * AGENTDECK_DSH_TURN_MS 可覆盖（测试加速用）；runner 回合层看门狗取同一值。
 */
export const DSH_TURN_BUDGET_MS = Number(process.env.AGENTDECK_DSH_TURN_MS) > 0
  ? Number(process.env.AGENTDECK_DSH_TURN_MS)
  : 60 * 60 * 1000

export function findDshBin(custom?: string): { node: string; bin: string } | null {
  const inst = resolveDshInstallation(custom)
  return inst.cliBin ? { node: inst.node, bin: inst.cliBin } : null
}

export function createDshBackend(
  getPaths: () => { dshPath: string },
  resolveCredentials: () => DshCredentialsBridge | null = resolveDshCredentialsBridge
): AgentBackend {
  const runOnce = async (
    prompt: string,
    workdir: string,
    events: BackendSessionEvents,
    /** 本会话当前进程句柄落点：stop/close 只杀自己会话的进程，多任务并发不再串杀/漏杀 */
    onSpawn?: (runner: Pick<CliJsonlRunner, 'kill'>) => void,
    /** 凭证桥接：headless 走用户自己的 profile，凭证行只能经 --patch 覆盖层改指 */
    credentials: DshCredentialsBridge | null = null,
    taskId?: string,
    autoCompact?: AutoCompactRule
  ): Promise<{ response: string; ok: boolean; error?: string }> => {
    // 每次调用现取设置，设置页改路径后无需重启即可生效
    const inst = resolveDshInstallation(getPaths().dshPath || undefined)
    if (inst.invalidCustomPath) {
      return Promise.reject(Object.assign(new Error(`指定的 dsh 路径无效或不可执行：${inst.invalidCustomPath}`), { delivery: 'not_sent' as const }))
    }
    const dsh = inst.cliBin ? { node: inst.node, bin: inst.cliBin } : null
    if (!dsh) return Promise.reject(Object.assign(new Error('找不到 dsh（DeepSeek Harness）。请执行 npm install -g @deepseek-ai/dsh 或在设置页指定路径'), { delivery: 'not_sent' as const }))
    // dsh headless 只收位置参数、不读 stdin（实测）：任务文本只能走 argv，撞上
    // Windows CreateProcess 32767 字符上限就是 spawn ENAMETOOLONG。超长在此具名拒绝，
    // 给出可行动的原因，而不是让 spawn 报一个看不出所以然的系统错误（DeepSeek 扫雷 P0）
    if (prompt.length > 30_000) {
      return Promise.reject(Object.assign(new Error(`任务文本 ${prompt.length} 字，超过 dsh headless 命令行上限（约 3 万字；dsh 不支持 stdin 投喂）。请缩短任务文本，或改用 claude/codex/opencode/zcode 后端（prompt 走 stdin，无此限制）`), { delivery: 'not_sent' as const }))
    }
    let out = ''
    let settled = false
    let settle!: (v: { response: string; ok: boolean; error?: string }) => void
    const done = new Promise<{ response: string; ok: boolean; error?: string }>((r) => (settle = r))
    const finish = (ok: boolean, response: string, error?: string) => {
      if (settled) return
      settled = true
      events.onTurnEnd({ response, ok, error })
      settle({ response, ok, error })
    }

    const cwd = resolveBackendCwd(workdir)
    const override = autoCompact
      ? await prepareDshProfileCompaction(dsh.node, dsh.bin, 'headless', cwd, autoCompact, credentials?.patchPath)
      : undefined
    const runner = runCliJsonl({
      command: dsh.node,
      prefixArgs: [dsh.bin],
      args: ['--profile', 'headless', ...(credentials ? ['--patch', credentials.patchPath] : []), ...(override ? ['--patch', override.patchPath] : []), prompt],
      cwd,
      taskId,
      // node 可能是 electron 充当（findSystemNode 找不到时的回退）：
      // 不加此标记会按 GUI 应用启动、不退出，子任务只能等看门狗超时
      env: { ELECTRON_RUN_AS_NODE: '1' },
      // 运行期零输出，默认 10 分钟空闲看门狗会把还在干活的 dsh 杀掉：改用固定回合预算
      idleTimeoutMs: DSH_TURN_BUDGET_MS,
      // 输出是纯文本：能解析成 JSON 的行（回复恰是 JSON 时）不能被 JSONL 解析吞掉，两条回调都累积
      onLine: (_obj, raw) => {
        out += raw + '\n'
      },
      onRaw: (line) => {
        out += line + '\n'
      }
    })
    onSpawn?.(runner)
    events.onLaunch?.({ stop: () => runner.kill() })
    if (override) events.onContextUsage?.({ clearAutoCompactThreshold: true })

    void runner.exited.then((exitInfo) => {
      override?.cleanup()
      const text = out.trim()
      if (exitInfo.code === 0 && text) {
        events.onEvent({ kind: 'final', text, ts: Date.now() })
        finish(true, text)
      } else {
        finish(
          false,
          text,
          `dsh 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
        )
      }
    })
    return done
  }

  return {
    id: 'dsh',
    label: 'DeepSeek Harness',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    supportsSessionMcp: true,
    // 恢复只走 ACP session/resume；不可恢复（旧版/headless）时 start 以 not_sent 失败，绝不静默开新会话
    supportsResume: true,
    resumeRequiresSameCwd: true,
    async probe() {
      const inst = resolveDshInstallation(getPaths().dshPath || undefined)
      if (inst.invalidCustomPath) {
        return { ok: false, detail: `指定的 dsh 路径无效或不可执行：${inst.invalidCustomPath}` }
      }
      const dsh = inst.cliBin ? { node: inst.node, bin: inst.cliBin } : null
      if (!dsh) return { ok: false, detail: '找不到 deepseek-harness 安装（请执行 npm install -g @deepseek-ai/dsh 或指定 bin.js 路径）' }
      const acp = inst.acp
      const acpNote = !acp
        ? ' · headless 模式（无 ACP 组件，仅最终回复）'
        : acp.mode === 'profile' ? ' · 官方 ACP v1（流式工具/思考/恢复/MCP）' : ' · ACP 兼容模式（旧版 acp-demo）'
      const { execFile } = await import('node:child_process')
      return new Promise((resolve) => {
        // dsh.node 可能是 electron.exe 充当 node（findDshBin 的回退），
        // 不加此标记会按 GUI 应用启动、不退出，探测只能靠超时收场
        execFile(
          dsh.node,
          [dsh.bin, '--version'],
          { timeout: 15000, windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
          (err, stdout) => {
            if (err) resolve({ ok: false, detail: 'dsh 执行失败: ' + String(err.message).slice(0, 80) })
            // 只读探测凭证文档结构：桥接生效与否、有没有可转交的 key，设置页一眼可见
            else {
              const credentials = acp?.mode === 'profile' ? null : readDshCredentialsDocument()
              const bridgeNote = !credentials?.versioned
                ? ''
                : credentials.refs.DEEPSEEK_API_KEY
                  ? ' · 凭证桥接（~/.dsh 凭证文档是本 dsh 读不了的结构，经老格式投影转交）'
                  : ' · 凭证桥接（~/.dsh 凭证文档是本 dsh 读不了的结构，且其中没有 DEEPSEEK_API_KEY）'
              resolve({ ok: true, detail: `dsh ${stdout.trim().slice(0, 40)}${acpNote}${bridgeNote}` })
            }
          }
        )
      })
    },
    async start(args) {
      const { prompt, workdir, events: rawEvents, mode, model, thinking, thinkingProtocol, taskId, turn, resumeSessionId, systemPrompt, mcpEndpoint, extraMcpServers, autoCompact } = args
      const inst = resolveDshInstallation(getPaths().dshPath || undefined)
      if (inst.invalidCustomPath) {
        throw Object.assign(new Error(`指定的 dsh 路径无效或不可执行：${inst.invalidCustomPath}`), { delivery: 'not_sent' as const })
      }
      const acp = inst.acp
      if (resumeSessionId) {
        if (resumeSessionId.startsWith('dsh_')) {
          throw Object.assign(new Error('无法恢复旧版 dsh headless 合成会话（请新建任务）'), { delivery: 'not_sent' as const })
        }
        if (!acp || acp.mode !== 'profile') {
          throw Object.assign(new Error('无法恢复 dsh 会话：需要新版官方 dsh（@deepseek-ai/dsh >= 0.2.2）ACP 模式'), { delivery: 'not_sent' as const })
        }
      }
      if (mcpEndpoint && (!acp || acp.mode !== 'profile')) {
        throw Object.assign(new Error('无法挂载 AgentDeck MCP 端点：需要新版官方 dsh（@deepseek-ai/dsh >= 0.2.2）ACP 模式'), { delivery: 'not_sent' as const })
      }
      // 0.1.x 凭证代差桥接（官方 ACP 版本原生读新旧格式）；每次启动现判现同步：桌面版何时迁移不可预知
      let credentials: DshCredentialsBridge | null = null
      if (acp?.mode !== 'profile') {
        try {
          credentials = resolveCredentials()
        } catch (e) {
          throw Object.assign(new Error(`dsh 凭证桥接失败：无法同步 ~/.dsh 凭证的老格式投影（${e instanceof Error ? e.message : String(e)}）`), { delivery: 'not_sent' as const })
        }
      }
      if (acp) {
        try {
          // ACP owns its per-turn binding. Passing an already-bound channel
          // would force every later turn back onto the first turn's stamp.
          return await startDshAcpSession({ prompt, workdir, mode, model, thinking, thinkingProtocol, events: rawEvents, acp, turn, credentials, resumeSessionId, systemPrompt, mcpEndpoint, extraMcpServers, taskId, autoCompact })
        } catch (e) {
          if (resumeSessionId || mcpEndpoint || !(e instanceof AcpBootError) || !canReplayTurn(e)) throw e
          const events = bindTurn(rawEvents, turn)
          events.onEvent({ kind: 'status', ts: Date.now(), text: `dsh ACP 首回合未受理，降级 headless：${e.message.slice(0, 160)}` })
        }
      }
      // Headless is one process per turn, so one fixed channel is sufficient.
      const events = bindTurn(rawEvents, turn)
      let own: Pick<CliJsonlRunner, 'kill'> | null = null
      // headless 没有系统提示层：宿主提示拼在任务前，不能丢
      const headlessPrompt = systemPrompt?.trim() ? `${systemPrompt}\n\n${prompt}` : prompt
      const r = await runOnce(headlessPrompt, workdir, events, (runner) => { own = runner }, credentials, taskId, autoCompact)
      if (!r.ok) throw new Error(r.error || 'dsh 回合失败')
      return {
        sessionId: `dsh_${Date.now().toString(36)}`,
        turnScoped: true,
        async send() {
          throw Object.assign(new Error('dsh 无头模式不支持续聊（请新建任务）'), { delivery: 'not_sent' as const })
        },
        async stop() {
          await Promise.resolve(own?.kill())
        },
        async close() {
          const result = await own?.kill()
          if (result && !result.ok) throw new Error(result.error || 'DSH process cleanup failed')
        }
      }
    }
  }
}
