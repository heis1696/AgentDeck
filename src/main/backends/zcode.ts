// ZCode 后端适配器：spawn `zcode app-server --stdio`，讲 "ZCode Protocol"。
// 协议要点（逆向自 zcode.cjs 0.16.3，2026-08 实测；3.12.3 复核，2026-09）：
//   - 换行分隔 JSON。请求 {id,method,params}，响应 {id,result|error}，通知 {method,params}
//   - 模型不随 create/resume 传（strict schema，create 带了执行期也带不住 options）：
//     统一在会话建立后走 session/setModel {sessionId, model:{providerId, modelId,
//     options?:{reasoningLevel}}}，reasoning 模型必须带 level（报 "Reasoning level is
//     required"）；旧 runtimeModel 内联块已整体移除，传了报 Unrecognized key。
//     resume 后无条件 setModel（钉选或目录默认）——旧协议会话的历史模型在新注册表
//     里不可解析，缺了这步回合报 "Select a model before continuing"
//   - session/create 会先收到服务端请求 session/requestRuntimePreferences（必须应答扁平对象）
//   - session/subscribe {sessionId, deliveryKind:"desktop-continuous"} 开启事件推送
//   - session/send {sessionId, content} 派发提示词
//   - 事件流：session/event（含 model.streaming 文本增量、回合终态）、
//             state.updated（会话状态机）、v4/telemetry/event（turn.terminal 等）
//   - 内置 provider 目录（3.19.1 复核，2026-11）：裸启动的 CLI 自行推导目录路径会卡在旧版本
//     （新模型不存在，setModel 报 "Provider Registry 中不存在 Model"），必须像桌面端一样经
//     环境变量显式传入（zcodeProviderRuntimeEnv）；模型档位词表无法查询，setModel 被注册表以
//     档位理由拒绝时按回退序列重试（setModelWithLevelFallback）
import fs from 'node:fs'
import os from 'node:os'
import type { TaskEvent, ThinkingLevel } from '../../shared/types'
import type { AgentBackend, BackendSession, BackendSessionEvents, BackendTurnStamp } from './types'
import { bindTurn } from './types'
import { isJsonObject, type JsonObject } from './cli-common'
import { ZcodeConnection } from './zcode-transport'
import { compactToolArgs, mergeTurnTexts as mergeTexts, runtimePreferences, sessionEvent, zcodeRecord, zcodeString } from './zcode-protocol'
import { parseEditMeta } from './edit-meta'
import { isAgentDeckMcpToolName } from '../mcp-delegation-server'
import {
  buildModelSelectionFromCliConfig as buildModelSelection,
  ensureZcodeCliConfig as ensureCliConfig,
  ensureZcodeCliProviderConfig as ensureProviderConfig,
  findZcodeBundle as findBundle,
  isReasoningLevelRejection,
  listZcodeModels as listModels,
  modelLevelAdjustment,
  modelLevelFallbacks,
  resolveNodeRuntime as resolveNode,
  zcodeDefaultPaths as defaultPaths,
  zcodeProviderRuntimeEnv,
  type ZcodeModelSelection
} from './zcode-config'

/** 模型档位回退与 provider 运行时 env 的纯函数面（smoke 直连固化）：尝试序列 / 拒绝识别 / 生效档位说明 / env */
export { isReasoningLevelRejection, modelLevelAdjustment, modelLevelFallbacks, zcodeProviderRuntimeEnv }


const asString = zcodeString

/** 回合裁决硬上限：send 之后服务端迟迟不给终态时的兜底（测试用 AGENTDECK_TURN_CAP_MS 缩短） */
function turnSettleCapMs(): number {
  const env = Number(process.env.AGENTDECK_TURN_CAP_MS)
  return Number.isFinite(env) && env > 0 ? env : 30 * 60 * 1000
}

export function zcodeDefaultPaths(): string[] {
  return defaultPaths()
}

/**
 * 解析运行 zcode.cjs 的 Node。
 * zcode.cjs 依赖 node:sqlite（Node ≥22.5），而 Electron 内置 Node 是 20.x，
 * 所以必须优先用系统 Node；找不到时退回 process.execPath（大概率会报
 * "No such built-in module: node:sqlite"，错误信息里会带这句提示）。
 */
export function resolveNodeRuntime(preferred?: string): { path: string; source: string } {
  return resolveNode(preferred)
}

export function findZcodeBundle(custom?: string): string | null {
  return findBundle(custom)
}

/**
 * 确保 `~/.zcode/cli/config.json` 存在且带 model 配置（app-server 启动必需）。
 * 优先从 GUI 的 `~/.zcode/v2/config.json` 迁移登录态；已有有效配置则不动。
 */
export function ensureZcodeCliConfig(): { ok: boolean; detail: string } {
  return ensureCliConfig()
}

/** 工具参数 JSON 压缩成一行短预览 */
function compactArgs(args?: string): string {
  return compactToolArgs(args)
}

/**
 * 解析模型引用（{providerId, modelId, options?}，注册表引用）。
 * providerId 取自 v2 provider_config.json 的 providerRules；模型 id 按桌面端目录
 * 归一大小写；reasoning 模型自动带 reasoningLevel（defaultVariant 或 thinking 就近档）。
 * 连接（API 预设）替代旧 runtimeModel 内联凭据：upsert 成 v2 注册表的个人
 * provider 规则后按派生 id 引用（写入发生在 app-server 拉起前，回合内即生效）。
 * bundle 提供时模型目录并入最新内置目录的模型（新上模型否则不在目录里）。
 */
export function buildModelSelectionFromCliConfig(
  modelRef?: string,
  connection?: { name: string; baseURL: string; apiKey: string },
  thinking?: ThinkingLevel,
  bundle?: string | null
): ZcodeModelSelection | null {
  return buildModelSelection(modelRef, connection, thinking, bundle)
}

/**
 * 注册表是档位权威：本地目录给的首选被拒（缺档位 / 档位不支持）时按回退序列就近重试；
 * 全部被拒抛首个错误，非档位错误（ModelNotFound 等）原样上抛——那是真实的模型/配置问题。
 * 返回实际生效的 reasoningLevel（不带档位为 undefined）。
 */
async function setModelWithLevelFallback(conn: ZcodeConnection, sessionId: string, selection: ZcodeModelSelection, thinking?: ThinkingLevel): Promise<string | undefined> {
  let firstRejection: unknown
  for (const level of modelLevelFallbacks(selection, thinking)) {
    const model: ZcodeModelSelection = level === undefined
      ? { providerId: selection.providerId, modelId: selection.modelId }
      : { providerId: selection.providerId, modelId: selection.modelId, options: { reasoningLevel: level } }
    try {
      await conn.request('session/setModel', { sessionId, model })
      return level
    } catch (error) {
      if (!(error instanceof Error) || !isReasoningLevelRejection(error.message)) throw error
      firstRejection ??= error
    }
  }
  throw firstRejection
}

/**
 * 委派解析用的回合文本来源合并。
 * 终态全文（服务端完整回复，带消息分隔、可含未流式展示的思考内容）与流式累计
 * （全部中间消息的裸拼接）都可能独占含有 <delegate> 标记，长度不能当完整性代理。
 * 包含判断空白不敏感；互含时取终态全文（保真消息边界）；互不包含时拼接，重复
 * 解析由 parseDelegatesMerged 按 to+prompt 去重。
 */
export function mergeTurnTexts(full: string, streamed: string): string {
  return mergeTexts(full, streamed)
}

/** zcode 模型目录（Agent 管理的模型下拉用）：cli config 各 provider 的模型键并集 + 默认模型 */
export function listZcodeModels(): { models: string[]; defaultModel?: string } {
  return listModels()
}

export function createZcodeBackend(getPaths: () => { nodePath: string; zcodePath: string }): AgentBackend {
  return {
    id: 'zcode',
    label: 'ZCode (GLM)',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'fallback',
    delegationTransport: 'mcp',
    // resumeSessionId 走 session/resume（startDshAcpSession 同名参数表之外唯一的服务器端
    // 恢复入口）：对全新 app-server 连接请求恢复既有会话，跨进程生效
    supportsResume: true,
    // forkFromSessionId 走 session/resume → session/fork → session/close → session/resume(mcpServers)
    supportsFork: true,
    async probe() {
      const { zcodePath, nodePath } = getPaths()
      const bundle = findBundle(zcodePath || undefined)
      if (!bundle) return { ok: false, detail: '找不到 zcode.cjs（可在设置里手动指定路径）' }
      const provider = ensureProviderConfig(bundle)
      if (!provider.ok) return { ok: false, detail: `${provider.detail}（ZCode 桌面端刚更新过的话重启一次 agentdeck 再试）` }
      const node = resolveNode(nodePath || undefined)
      const nodeNote =
        node.source === 'fallback-electron'
          ? '⚠ 未找到系统 Node（zcode 需要 Node ≥ 22.5），将退回内置运行时，可能失败'
          : `node: ${node.path}`
      const cfg = ensureCliConfig()
      if (!cfg.ok) return { ok: false, detail: `${cfg.detail} · ${nodeNote}` }
      return { ok: node.source !== 'fallback-electron', detail: `${bundle} · ${provider.detail} · ${cfg.detail} · ${nodeNote}` }
    },
    async start({ prompt, workdir, mode, model, thinking, connection, mcpEndpoint, events: rawEvents, resumeSessionId, forkFromSessionId, turn }) {
      const { nodePath, zcodePath } = getPaths()
      const bundle = findBundle(zcodePath || undefined)
      if (!bundle) throw new Error('找不到 zcode.cjs')
      const provider = ensureProviderConfig(bundle)
      if (!provider.ok) throw new Error(provider.detail)
      const cfgCheck = ensureCliConfig()
      if (!cfgCheck.ok) throw new Error(cfgCheck.detail)

      const cwd = workdir && fs.existsSync(workdir) ? workdir : os.tmpdir()
      const node = resolveNode(nodePath || undefined)
      // 模型解析（预设连接此时 upsert 进 v2 注册表）必须先于 spawn：app-server 启动时
      // 加载注册表快照，拉起后再写文件它看不到（setModel 报 provider-not-found）
      const modelSelection = model?.trim() ? buildModelSelection(model, connection, thinking, bundle) : null
      // 内置 provider 目录显式指向本地最新一份：裸启动的 CLI 自行推导会卡在旧版本，新模型在注册表里不存在
      const conn = new ZcodeConnection(node.path, bundle, cwd, zcodeProviderRuntimeEnv(bundle))
      // 启动即注册硬停句柄：session/create 等握手请求挂死时（进程半死/连接无响应），
      // 调用方在 start 返回前也有手段杀掉进程，不会永久占住任务与并发槽
      rawEvents.onLaunch?.({ stop: () => conn.kill() })
      /**
       * 常驻连接上"在飞回合"的发射通道：每个回合一个不可变通道（bindTurn 固定住身份），
       * 换回合只换指针、绝不改写既有通道。没有回合身份时退回会话级通道（老调用方零变化），
       * 归属由上层按"未标记回调"处理。
       */
      let active: BackendSessionEvents = turn ? bindTurn(rawEvents, turn) : rawEvents
      const channel = () => active
      const setTurn = (stamp?: BackendTurnStamp) => {
        active = stamp ? bindTurn(rawEvents, stamp) : rawEvents
      }
      const emit = (e: Omit<TaskEvent, 'seq' | 'ts'>) => channel()?.onEvent({ ...e, ts: Date.now() })

      let turnResolver: ((v: { response: string; ok: boolean; error?: string }) => void) | null = null
      let currentText = ''
      /** 最后一条 assistant 消息：自上一次工具活动以来累计的文本增量 */
      let lastSegment = ''
      let lastTurnEnd: { response: string; ok: boolean; error?: string } | null = null
      /** 回合内最近一条错误事件（payload.error），终态缺 errorMessage 时兜底 */
      let lastTurnError = ''
      /** 本回合是否仍在进行（send 串行化判断用） */
      let turnActive = false
      /**
       * send 串行化期间：正在停掉被放弃的旧回合。它的收尾终态不再外发
       * （final/onTurnEnd 都不发），否则会立刻 resolve 新回合在 runner 侧的
       * 等待、并把旧回合的终段混进新回合的事件流。
       */
      let swallowingStaleTurnEnd = false
      /** 等待旧回合终态的回调（send 串行化时挂起，终态到达即放行） */
      const turnEndWaiters = new Set<() => void>()
      const flushTurnEndWaiters = () => {
        if (!turnEndWaiters.size) return
        const waiters = [...turnEndWaiters]
        turnEndWaiters.clear()
        for (const w of waiters) w()
      }
      /** 流式看门狗：模型偶发无限生成循环（实测 10 分钟吐 1.5MB），超限强制停止 */
      let textOverflowed = false
      const TEXT_LIMIT = 300_000
      /** 工具参数流聚合：toolCallId → {name, args} */
      const toolInputs = new Map<string, { name: string; args: string }>()
      /** 会话 id 容器（事件处理器在赋值前注册，经此读取） */
      const sessionIdHolder = { value: '' }

      /** 压平空白后比较，容忍服务端拼接消息时的换行差异 */
      const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
      const handleTurnEnd = (r: { response: string; ok: boolean; error?: string }) => {
        // 协议每回合会发两种终态（完整回合回复 + 最后一条消息），只取首个完整版
        if (lastTurnEnd) return
        // 首个终态的 response 是完整回合回复：包含本回合所有中间回复（已随 text 事件
        // 流式展示过）。只保留最后一条 assistant 消息，避免 UI 终段全量回显、
        // result 与委派回灌把中间回复再吃一遍上下文
        const full = r.response
        const lastMsg = squash(lastSegment)
        const response = lastMsg && (full === currentText || squash(full).endsWith(lastMsg)) ? lastSegment : full
        // 委派标记可能只出现在终态全文或流式累计的其中一个里：合并两源（mergeTurnTexts）
        const scan = mergeTurnTexts(full, currentText)
        const ended = { ...r, response, delegationText: scan || undefined }
        lastTurnEnd = ended
        turnActive = false
        if (turnResolver) {
          const res = turnResolver
          turnResolver = null
          res(ended)
        }
        flushTurnEndWaiters()
        if (swallowingStaleTurnEnd) return
        emit({ kind: 'final', text: response || r.error || '' })
        channel()?.onTurnEnd(ended)
      }

      conn.onMessage((m) => {
        // 任何线级消息都是进展信号（含被静默的思考增量/遥测/资源采样）：
        // 模型长时间思考、子代理在后台跑等静默阶段靠它给上层看门狗续命，避免误判超时
        channel()?.onHeartbeat?.()
        // 连接层合成的进程退出通知：回合仍在途时以错误收尾（lastTurnEnd 已置则本就无人在等）
        if (m.method === 'zcode.exit') {
          if (!lastTurnEnd) {
            handleTurnEnd({
              response: '',
              ok: false,
              error: `zcode app-server 进程退出${zcodeRecord(m.params).code != null ? ` (code ${zcodeRecord(m.params).code})` : ''}${zcodeRecord(m.params).stderr ? `：${String(zcodeRecord(m.params).stderr).slice(0, 300)}` : ''}`
            })
          }
          return
        }
        // 服务端 → 客户端 请求
        if (m.method === 'session/requestRuntimePreferences' && m.id !== undefined) {
          conn.respond(m.id, runtimePreferences())
          return
        }
        if (m.method && m.id !== undefined && String(m.id).startsWith('server-')) {
          conn.respond(m.id, {})
          return
        }
        const event = sessionEvent(m)
        if (event) {
          const { type, payload } = event
          // 回合级错误（invalid_model_request 等）以 payload.error 单独下发、不带在终态里，
          // 先记住最近一条，终态无 errorMessage 时用它还原真实原因
          const turnError = zcodeRecord(payload.error)
          if (turnError.message || turnError.code) {
            lastTurnError = asString(turnError.message) || asString(turnError.code)
            emit({ kind: 'status', text: `⚠ ${lastTurnError}` })
          }
          if (type === 'model.streaming') {
            const k = asString(payload.kind)
            if (k === 'text_delta') {
              const delta = asString(payload.delta)
              currentText += delta
              lastSegment += delta
              emit({ kind: 'text', text: delta })
              if (!textOverflowed && currentText.length > TEXT_LIMIT) {
                textOverflowed = true
                emit({ kind: 'status', text: `⚠ 输出超过 ${TEXT_LIMIT / 1000}KB，疑似模型生成循环，强制停止本回合` })
                conn.request("session/stop", { sessionId: sessionIdHolder.value }).catch(() => {})
                handleTurnEnd({
                  response: currentText.slice(0, TEXT_LIMIT),
                  ok: true,
                  error: undefined
                })
              }
            } else if (k === 'tool_input_start') {
              // 工具活动开始：此后的文本属于新的一条 assistant 消息
              lastSegment = ''
              const toolCallId = asString(payload.toolCallId)
              toolInputs.set(toolCallId, { name: asString(payload.toolName), args: '' })
            } else if (k === 'tool_input_delta') {
              const ti = toolInputs.get(asString(payload.toolCallId))
              if (ti) ti.args += asString(payload.delta)
            }
            // tool_input_end / 其余 streaming 子类静默
          } else if (type === 'tool.updated') {
            const k = asString(payload.kind)
            const toolCallId = asString(payload.toolCallId)
            const ti = toolInputs.get(toolCallId)
            const toolName = asString(payload.toolName, ti?.name ?? '')
            // 编辑元数据必须从 tool_input_delta 累积的**原始未截断**入参算（args 字段给的是
            // compactToolArgs 压过的预览，content/old/new 早就被切掉，渲染层没法查看全文）；
            // 原始串解析失败（增量还没收全/坏 JSON）时为 null，不影响事件本身
            const edit = k === 'started' || k === 'result' ? parseEditMeta(toolName, ti?.args) : null
            if (k === 'started') {
              lastSegment = ''
              emit({
                kind: 'tool',
                text: toolName,
                data: {
                  phase: 'started',
                  toolCallId,
                  args: compactArgs(ti?.args),
                  ...(edit ? { edit } : {})
                }
              })
            } else if (k === 'result') {
              lastSegment = ''
              const res = zcodeRecord(payload.result)
              const preview =
                typeof res.content === 'string'
                  ? res.content.slice(0, 400)
                  : typeof res.content === 'object' && res.content !== null
                    ? JSON.stringify(res.content).slice(0, 400)
                    : ''
              emit({
                kind: 'tool',
                text: toolName,
                data: {
                  phase: 'result',
                  toolCallId,
                  ok: res.success !== false,
                  durationMs: payload.duration ?? zcodeRecord(res.perf).totalMs,
                  preview,
                  ...(edit ? { edit } : {})
                }
              })
            }
            // scheduled 阶段静默
          } else if (payload.response !== undefined && payload.usage !== undefined) {
            // 回合终态：payload 带 response + usage。
            // usage 必须在 handleTurnEnd（同步触发 batcher.close 关门）之前发射，否则会被 batcher 静默丢弃；
            // telemetry 的 turn.terminal 可能先到并已发过 usage/final，此时跳过，避免每回合双份用量
            const alreadyEnded = lastTurnEnd !== null
            if (payload.usage && !alreadyEnded && !swallowingStaleTurnEnd) {
              emit({ kind: 'usage', data: payload.usage })
            }
            handleTurnEnd({
              response: String(payload.response ?? ''),
              ok: payload.resultType !== 'error',
              error: payload.resultType === 'error' ? String(payload.response ?? '') : undefined
            })
          } else if (type === 'turn.completed' || type === 'turn.failed' || asString(payload.kind) === 'turn.terminal') {
            // 0.16.x 服务端的回合终态事实：kind:"turn.terminal" + status/resultType +
            // tokenCount/durationMs/toolCallCount，payload 里没有 response/usage 字段
            // （旧分支在 0.16.5 实测永不命中，漏认会让回合在 send 侧挂到 30 分钟上限）
            const alreadyEnded = lastTurnEnd !== null
            const status = asString(payload.status)
            const failed = type === 'turn.failed' || status === 'failed'
            const interrupted = status === 'interrupted'
            if (!alreadyEnded && !swallowingStaleTurnEnd && (payload.tokenCount !== undefined || payload.durationMs !== undefined)) {
              emit({ kind: 'usage', data: { tokenCount: payload.tokenCount, durationMs: payload.durationMs, toolCallCount: payload.toolCallCount } })
            }
            handleTurnEnd({
              response: currentText,
              ok: !failed && !interrupted,
              error: failed
                ? (asString(payload.errorMessage) || asString(payload.errorCode) || lastTurnError || `turn ended: ${type}`)
                : interrupted
                  ? `turn interrupted: ${asString(payload.resultType) || 'user stopped'}`
                  : undefined
            })
          } else if (type === 'checkpoint.created') {
            emit({ kind: 'status', text: 'checkpoint' })
          } else if (type === 'model.request.status') {
            emit({ kind: 'status', text: asString(payload.status) })
          }
          // session.titleUpdated / session.updated / turn.started / streamRecovery.updated 等噪音静默
          return
        }
        if (m.method === 'state.updated') {
          const status = zcodeRecord(zcodeRecord(m.params).patch).status
          if (status) emit({ kind: 'status', text: `session:${status}` })
          return
        }
        if (m.method === 'v4/telemetry/event') {
          const telemetry = zcodeRecord(m.params)
          const kind: string = String(telemetry.kind ?? '')
          if (kind === 'turn.terminal') {
            // 备用终态信号：若尚未触发 handleTurnEnd。新版 CLI 不少失败（如
            // CONFIGURATION_ERROR "Select a model before continuing"）只走 telemetry
            // 且 errorMessage 只在这里——必须透出，否则只剩 "turn ended: failed"
            if (!lastTurnEnd) {
              // 只有在走备用路径时才补 usage（且须先于 handleTurnEnd 关闭 batcher）
              const u = telemetry
              if (u && !swallowingStaleTurnEnd && (u.tokenCount || u.durationMs)) {
                emit({ kind: 'usage', data: { tokenCount: u.tokenCount, durationMs: u.durationMs, toolCallCount: u.toolCallCount } })
              }
              handleTurnEnd({
                response: currentText,
                ok: telemetry.status === 'success',
                error: telemetry.status === 'success' ? undefined : (asString(telemetry.errorMessage) || asString(telemetry.errorCode) || lastTurnError || `turn ended: ${telemetry.status}`)
              })
            }
          }
          // telemetry 的 model.request.status 与 session/event 重复，静默
          return
        }
        if (m.method === 'interaction/requestPermission' && m.id !== undefined) {
          const p = zcodeRecord(m.params)
          const options: Array<{ optionId: string; name: string; description?: string; response: { decision: string } }> =
            (isJsonObject(p) && Array.isArray(p.options) ? p.options : []).filter(isJsonObject).map((o) => ({
              optionId: String(o.optionId ?? ''),
              name: String(o.name ?? o.kind ?? ''),
              description: typeof o.description === 'string' ? o.description : undefined,
              response: zcodeRecord(o.response) as { decision: string }
            }))
          const req = {
            requestId: m.id,
            toolName: String(p.toolName ?? ''),
            reason: String(p.reason ?? ''),
            riskLevel: String(p.riskLevel ?? ''),
            input: p.input,
            options
          }
          const reqId = m.id
          if (isAgentDeckMcpToolName(req.toolName)) {
            // AgentDeck 内部协作 MCP 工具自动放行，避免非 yolo 模式下领队派单/审核触发人工权限确认
            conn.respond(m.id, options.find((o) => o.response.decision === 'allow')?.response ?? { decision: 'allow' })
            emit({ kind: 'status', text: `permission:auto-allowed: ${req.toolName} (AgentDeck)` })
            return
          }
          if (channel()?.onPermission) {
            emit({
              kind: 'status',
              text: `权限请求: ${req.toolName} (${req.riskLevel})`
            })
            channel()!
              .onPermission!(req)
              .then((choice) => {
                // An option id must never override a denial, including broker timeouts.
                const chosen = options.find((option) => option.response.decision === choice.decision
                  && (choice.optionId === undefined || option.optionId === choice.optionId))
                const response = chosen?.response ?? { decision: 'deny' }
                conn.respond(reqId, response)
                emit({ kind: 'status', text: `权限已${response.decision === 'deny' ? '拒绝' : '放行'}: ${req.toolName}` })
              })
              .catch(() => {
                conn.respond(reqId, { decision: 'deny' })
              })
          } else {
            // 无处理器（yolo 语义）自动放行
            conn.respond(m.id, options.find((o) => o.response.decision === 'allow')?.response ?? { decision: 'allow' })
            emit({ kind: 'status', text: `permission:auto-allowed: ${req.toolName}` })
          }
          return
        }
        // 其余通知忽略（process/resourceSample 等）
      })

      emit({ kind: 'status', text: 'starting app-server' })
      // 会话级隔离 MCP（ZCode 协议原生支持 type:'http' + isolation:'session' + alwaysLoad:true，零污染全局配置）
      const mcpServers = mcpEndpoint
        ? [{
            name: mcpEndpoint.serverName,
            type: 'http' as const,
            url: mcpEndpoint.url,
            headers: [{ name: 'Authorization', value: `Bearer ${mcpEndpoint.token}` }],
            isolation: 'session' as const,
            alwaysLoad: true
          }]
        : undefined
      let sessionId = ''
      let selection: ZcodeModelSelection | null = null
      let appliedThinking: ThinkingLevel | undefined = thinking
      try {
        if (resumeSessionId) {
          const resumed = await conn.request<JsonObject>('session/resume', {
            sessionId: resumeSessionId,
            workspace: { workspaceKey: cwd, workspacePath: cwd },
            ...(mcpServers ? { mcpServers } : {})
          })
          sessionId = String(zcodeRecord(resumed.session).sessionId ?? resumeSessionId)
        } else if (forkFromSessionId) {
          await conn.request<JsonObject>('session/resume', {
            sessionId: forkFromSessionId,
            workspace: { workspaceKey: cwd, workspacePath: cwd }
          })
          const forked = await conn.request<JsonObject>('session/fork', {
            sessionId: forkFromSessionId
          })
          const forkedId = asString(forked.forkedSessionId)
          if (!forkedId || forkedId === forkFromSessionId) {
            throw new Error('zcode session/fork 未返回新会话 ID')
          }
          // zcode.cjs 内部 fork 运行时不继承调用方 mcpServers：先关闭内存句柄，再以本单独立 mcpServers 重新 resume 挂载
          try { await conn.request('session/close', { sessionId: forkFromSessionId }) } catch {}
          try { await conn.request('session/close', { sessionId: forkedId }) } catch {}
          const mounted = await conn.request<JsonObject>('session/resume', {
            sessionId: forkedId,
            workspace: { workspaceKey: cwd, workspacePath: cwd },
            ...(mcpServers ? { mcpServers } : {})
          })
          sessionId = String(zcodeRecord(mounted.session).sessionId ?? forkedId)
        } else {
          const created = await conn.request<JsonObject>('session/create', {
            workspace: { workspaceKey: cwd, workspacePath: cwd },
            mode: mode || 'yolo',
            ...(mcpServers ? { mcpServers } : {})
          })
          sessionId = String(zcodeRecord(created.session).sessionId ?? '')
        }
        // 新协议：模型一律经 session/setModel 设置（create 的 model 参数执行期带不住
        // options，reasoning 模型会报 "Reasoning level is required"；setModel 是
        // 官方 schema 里唯一带 options 的入口）。resume 无条件设置（钉选或目录默认）：
        // 旧协议会话的历史模型（内联注册表时代的 zai/*）在新注册表里不可解析，resume
        // 后会话无可用模型，回合在 model_creation 阶段报 CONFIGURATION_ERROR
        // "Select a model before continuing"——等价于旧 runtimeModel 每次 resume 重传。
        // create 不带模型时服务端自选默认（实测可用），仅钉选时设置
        selection = (resumeSessionId || forkFromSessionId) ? (modelSelection ?? buildModelSelection(undefined, undefined, undefined, bundle)) : modelSelection
        if (selection) {
          const level = await setModelWithLevelFallback(conn, sessionId, selection, thinking)
          emit({ kind: 'status', text: `模型已设置: ${selection.providerId}/${selection.modelId}` })
          const adjustment = modelLevelAdjustment(selection, thinking, level)
          if (adjustment) emit({ kind: 'status', text: adjustment })
        }
        if (!sessionId) throw new Error('会话创建/resume 未返回 sessionId')
        sessionIdHolder.value = sessionId
        channel()?.onSessionId?.(sessionId)
        await conn.request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' })
        currentText = ''
        lastSegment = ''
        lastTurnEnd = null
        lastTurnError = ''
        textOverflowed = false
        turnActive = true
        await conn.request('session/send', { sessionId, content: prompt })
      } catch (error) {
        await conn.kill().catch(() => {})
        throw error
      }

      const session: BackendSession = {
        sessionId,
        turnScoped: true,
        async send(content: string, turnStamp?: BackendTurnStamp, opts?: { thinking?: ThinkingLevel }) {
          // 新回合先立新通道：旧通道连同它的身份一起作废，旧回合的迟到消息带不回新回合
          setTurn(turnStamp)
          // 串行化：上一回合仍在跑（调用方已放弃等待/被中断）时，先停掉它并等终态，
          // 否则两个回合的流式事件与终态会互相错配——旧终态误 resolve 新等待、
          // 新终态又被 lastTurnEnd 去重守卫吞掉
          if (turnActive) {
            swallowingStaleTurnEnd = true
            try {
              try {
                await conn.request('session/stop', { sessionId })
              } catch {}
              await new Promise<void>((resolve) => {
                const giveUp = setTimeout(resolve, 15000)
                turnEndWaiters.add(() => {
                  clearTimeout(giveUp)
                  resolve()
                })
              })
              turnActive = false
            } finally {
              swallowingStaleTurnEnd = false
            }
          }
          // 同会话热切思考强度：仅档位真实变化时发 session/setModel；失败容错沿用原档，不炸回合
          if (opts?.thinking && opts.thinking !== appliedThinking) {
            try {
              const baseSel = selection ?? buildModelSelection(model, connection, opts.thinking, bundle) ?? buildModelSelection(undefined, undefined, opts.thinking, bundle)
              if (baseSel) {
                const nextSel = buildModelSelection(model?.trim() ? model : `${baseSel.providerId}/${baseSel.modelId}`, connection, opts.thinking, bundle) ?? baseSel
                const level = await setModelWithLevelFallback(conn, sessionId, nextSel, opts.thinking)
                appliedThinking = opts.thinking
                const adjustment = modelLevelAdjustment(nextSel, opts.thinking, level)
                if (adjustment) emit({ kind: 'status', text: adjustment })
              }
            } catch (error) {
              emit({ kind: 'status', text: `⚠ 思考档位热切失败（沿用原档）：${error instanceof Error ? error.message.slice(0, 120) : String(error)}` })
            }
          }
          currentText = ''
          lastSegment = ''
          lastTurnEnd = null
          lastTurnError = ''
          textOverflowed = false
          turnActive = true
          let timer: NodeJS.Timeout | undefined
          const capMs = turnSettleCapMs()
          const p = new Promise<void>((resolve, reject) => {
            timer = setTimeout(() => {
              turnResolver = null
              turnActive = false
              flushTurnEndWaiters()
              const budget = capMs >= 120_000 ? `${Math.round(capMs / 60000)} 分钟` : `${Math.round(capMs / 1000)} 秒`
              reject(new Error(`等待回合结束超时（${budget}）`))
            }, capMs)
            turnResolver = (r) => {
              clearTimeout(timer)
              turnActive = false
              flushTurnEndWaiters()
              r.ok ? resolve() : reject(new Error(r.error || '回合失败'))
            }
          })
          // 调用方可能已放弃等待（runner 超时/连接死亡时 send 提前失败或被中断），
          // 这时 p 的 rejection 无人接——不挂兜底会以 unhandled rejection 打崩主进程
          p.catch(() => {})
          // send 请求的 ack 与回合终态必须赛跑裁决：若 ack 永远不回（进程半死/响应帧
          // 丢失），旧实现卡在 await conn.request、p 的 30 分钟 rejection 被 catch 兜底
          // 吞掉——send 永久悬挂，任务永久卡在 running。现在 p 先裁决就以上抛收场。
          const reqP = conn.request('session/send', { sessionId, content })
          reqP.catch(() => {})
          let reqError: Error | null = null
          const reqSettled = reqP.then(
            () => 'ack' as const,
            (e) => { reqError = e instanceof Error ? e : new Error(String(e)); throw reqError }
          )
          try {
            const winner = await Promise.race([
              p.then(() => 'turn' as const, (e) => { throw e }),
              reqSettled
            ])
            if (winner === 'ack') await p
            // winner === 'turn'：回合已有裁决（正常结束或超时），ack 的迟到结果不再左右
            // 本回合结论——回合终态是权威，send 请求此后的失败留给下一回合暴露
          } catch (e) {
            // send 请求本身失败或回合超时：撤掉本回合的等待句柄——悬挂的定时器
            // 之后触发时会误杀新回合的 turnResolver
            if (timer) clearTimeout(timer)
            turnResolver = null
            turnActive = false
            flushTurnEndWaiters()
            throw e
          }
        },
        async stop() {
          try {
            await conn.request('session/stop', { sessionId })
          } catch {}
        },
        async detach() {
          const result = await conn.kill()
          if (!result.ok) throw new Error(result.error || 'zcode process cleanup failed')
        },
        async close() {
          try {
            await Promise.race([
              conn.request('session/close', { sessionId }),
              new Promise((r) => setTimeout(r, 1500))
            ])
          } catch {}
          const result = await conn.kill()
          if (!result.ok) throw new Error(result.error || 'zcode process cleanup failed')
        }
      }
      return session
    }
  }
}

// 首条消息的回合等待由 start 的调用方（runner）通过 onTurnEnd 接收
export type { BackendSessionEvents }
