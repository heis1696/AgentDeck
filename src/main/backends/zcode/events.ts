import { isAgentDeckMcpToolName } from '../../mcp-delegation-server'
import type { PermissionRequest } from '../../../shared/contracts'
import { isJsonObject } from '../cli-common'
import { bindPermissionConnection } from '../permission-connection'
import { runtimePreferences, sessionEvent, zcodeRecord, zcodeString } from '../zcode-protocol'
import {
  ZCODE_COMPACT_RUNNING_TEXT,
  zcodeCompactReasonDetail,
  zcodeCompactTerminalError,
  zcodeCompactTriggerLabel,
  zcodePostCompactTokens
} from './compact'
import { handleZcodeSessionEvent } from './events-session'
import { createZcodeOpenPermissions } from './open-permissions'
import { mapZcodePermissionOptions, resolveZcodePermissionReply, zcodeAutoAllowResponse } from './turn'
import { isZcodeMainUsage, parseZcodeContextUsage } from './usage'
import type { ZcodeTurnContext } from './types'

const asString = zcodeString

/** 注册 ZCode 连接级协议事件处理器（须在 sessionId 赋值前完成注册，经 sessionIdHolder 动态读取） */
export function attachZcodeMessageHandler(ctx: ZcodeTurnContext): () => void {
  const { bg, config, context, monitor, turn } = ctx
  const { conn } = config
  // 连接级许可身份：本 app-server 连接稳定不复用的 connectionId + 真实关闭即 abort 的撤销信号，
  // 以及同号原生请求的单回包闸门（替换作废旧槽、闭连后迟到回复静默丢弃）
  const permission = bindPermissionConnection(conn)
  // 回合维度的在途卡追踪：回合段收尾/切回合/用户停止时撤卡（abort 信号 + 停发回包，不伪造协议帧）
  const openPermissions = createZcodeOpenPermissions(permission)
  ctx.revokeOpenPermissions = (reason?: unknown) => openPermissions.revokeAll(reason)
  // 压缩进行中状态行已发（同一次压缩的连续 state.updated 补丁去重防刷屏；任一压缩终态到达即复位）
  let compactRunningAnnounced = false

  return conn.onMessage((m) => {
    // 连接层合成的进程退出通知：回合仍在途时以错误收尾（lastTurnEnd 已置则本就无人在等）
    if (m.method === 'zcode.exit') {
      const exitError = `zcode app-server 进程退出${zcodeRecord(m.params).code != null ? ` (code ${zcodeRecord(m.params).code})` : ''}${zcodeRecord(m.params).stderr ? `：${String(zcodeRecord(m.params).stderr).slice(0, 300)}` : ''}`
      // 连接已真实终结：在途权限请求立即撤销（requestSignal abort），迟到回复停发
      permission.close(exitError)
      // 等待手动压缩终态的调用方不能永远挂着：进程退出即失败收场
      context.wakeCompactWaiter({ ok: false, error: exitError })
      if (turn.lastTurnEnd && turn.logicalOpen) {
        // 等待态（回合段已结束、还在等后台任务）收到退出：lastTurnEnd 已置、
        // 现有去重会挡住，必须在这里以错误收尾本逻辑回合，不能永远挂在等待里
        bg.clearBgWaitTimers()
        ctx.finalizeLogicalTurn({ ...turn.lastTurnEnd, ok: false, error: exitError })
      } else if (!turn.lastTurnEnd) {
        ctx.handleTurnEnd({ response: '', ok: false, error: exitError }, { force: true })
      }
      return
    }
    const envelope = zcodeRecord(m.params)
    const owner = turn.sessionIdHolder.value
    const foreign = envelope.sessionId !== undefined && envelope.sessionId !== owner
    // create / resume 在返回正式会话 ID 前会反向查询偏好，参数可带待创建的 ID。
    // 这里只返回连接级静态配置，不能提前认领会话、授权或刷新回合活动时间。
    if (m.id !== undefined && (!owner || !foreign)) {
      if (m.method === 'session/readReplyLanguage') {
        conn.respond(m.id, { language: null })
        return
      }
      if (!owner && m.method === 'session/requestRuntimePreferences') {
        conn.respond(m.id, runtimePreferences())
        return
      }
    }
    const asksPermission = m.method === 'interaction/requestPermission'
    const requestTurn = asString(envelope.turnId)
    // 旧版事件不带 sessionId。显式给出的会话或回合必须与当前连接一致。
    if (foreign || (asksPermission && (!owner || turn.permissionsStopped || !turn.logicalOpen ||
        turn.swallowingStaleTurnEnd || turn.isClosedTurn(requestTurn) ||
        (requestTurn && turn.liveTurnId && requestTurn !== turn.liveTurnId)))) {
      if (asksPermission && m.id !== undefined) conn.respond(m.id, { decision: 'deny' })
      return
    }
    // 服务端 → 客户端 请求（有归属的协议控制帧）
    if (m.method === 'session/requestRuntimePreferences' && m.id !== undefined) {
      monitor.noteTurnActivity('attributed-message', m.method)
      turn.channel()?.onTurnActivity?.(m.method)
      conn.respond(m.id, runtimePreferences())
      return
    }
    if (!asksPermission && m.method && m.id !== undefined && String(m.id).startsWith('server-')) {
      // 通用未知 server-* 控制请求仅作协议应答，不视为有归属回合进展证据（I03/I05）
      conn.respond(m.id, {})
      return
    }
    const event = sessionEvent(m)
    if (event) {
      handleZcodeSessionEvent(ctx, event)
      return
    }
    if (m.method === 'state.updated') {
      const params = zcodeRecord(m.params)
      const patch = zcodeRecord(params.patch)
      const reason = asString(params.reason)
      const compacted = reason === 'session_compacted'
      // 压缩进行中信号：reason=compact_started 或本轮 patch.activeTurnKind=compact
      const compactStarted = reason === 'compact_started' || asString(patch.activeTurnKind) === 'compact'
      const compactFailed = reason === 'session_compact_failed'
      const compactCancelled = reason === 'session_compact_cancelled'
      const status = patch.status
      // 空 state.updated 补丁不算回合进展；仅含真实状态/上下文/压缩变化时才刷新空转证据
      if (compacted || compactStarted || compactFailed || compactCancelled || patch.contextUsage !== undefined || Boolean(status)) {
        monitor.noteTurnActivity('attributed-message', 'state.updated')
        turn.channel()?.onTurnActivity?.('state.updated')
      }
      // 压缩进行中：发状态并刷新回合活动；同一次压缩的连续 patch 只报一次（任一终态复位）
      if (compactStarted && !compacted && !compactFailed && !compactCancelled && !compactRunningAnnounced) {
        compactRunningAnnounced = true
        turn.emit({ kind: 'status', text: ZCODE_COMPACT_RUNNING_TEXT })
      }
      // 压缩失败/取消：立即透出原因并唤醒等待中的手动压缩（telemetry 缺失时不再干等 120s 超时）
      if (compactFailed || compactCancelled) {
        compactRunningAnnounced = false
        const error = zcodeCompactTerminalError(compactFailed ? 'session_compact_failed' : 'session_compact_cancelled', zcodeCompactReasonDetail(params, patch))
        turn.emit({ kind: 'status', text: `⚠ ${error}` })
        context.wakeCompactWaiter({ ok: false, error })
      }
      // 压缩成功终态：唤醒等待中的手动压缩（无论有没有上下文快照），并复位进行中状态行去重
      if (compacted) {
        compactRunningAnnounced = false
        const parsed = parseZcodeContextUsage(patch.contextUsage, context.currentModelLabel())
        const postUsage = parsed ? { ...parsed, compactEvent: true } : undefined
        if (postUsage) context.reportContextUsage(postUsage)
        else context.emitCompactEvent()
        context.wakeCompactWaiter({ ok: true, ...(postUsage ? { contextUsage: postUsage } : {}) })
      } else if (!compactStarted && !compactFailed && !compactCancelled && !context.compactWaiter
        && isZcodeMainUsage(params) && isZcodeMainUsage(patch)) {
        const parsed = parseZcodeContextUsage(patch.contextUsage, context.currentModelLabel())
        if (parsed) context.reportContextUsage(parsed)
      }
      if (status) turn.emit({ kind: 'status', text: `session:${status}` })
      return
    }
    if (m.method === 'v4/telemetry/event') {
      const telemetry = zcodeRecord(m.params)
      const kind: string = String(telemetry.kind ?? '')
      if (kind === 'compaction.terminal') {
        // 手动压缩的终态事实：成功发压缩事件并唤醒 waiter，失败/中断把原因回给调用方
        const status = asString(telemetry.status)
        if (status === 'completed' || status === 'success') {
          compactRunningAnnounced = false
          // 压缩后真实 token 数优先于纯布尔压缩事件（telemetry 无该字段时保持原行为）
          const postTokens = zcodePostCompactTokens(telemetry)
          const postUsage = postTokens !== undefined ? { compactEvent: true, usedTokens: postTokens } : undefined
          if (postUsage) context.reportContextUsage(postUsage)
          else context.emitCompactEvent()
          // 按 trigger 发清晰状态行（manual/auto/reactive 等）
          const postNote = postTokens !== undefined ? `：压缩后 ${postTokens} tokens` : ''
          turn.emit({ kind: 'status', text: `✦ ZCode 上下文压缩完成（${zcodeCompactTriggerLabel(asString(telemetry.trigger))}）${postNote}` })
          context.wakeCompactWaiter({ ok: true, ...(postUsage ? { contextUsage: postUsage } : {}) })
        } else {
          compactRunningAnnounced = false
          context.wakeCompactWaiter({
            ok: false,
            error: asString(telemetry.errorMessage) || asString(telemetry.errorCode) || `上下文压缩失败: ${status || 'unknown'}`
          })
        }
        return
      }
      if (kind === 'turn.terminal') {
        const turnId = asString(telemetry.turnId)
        if (turn.isClosedTurn(turnId)) return
        const abandoning = turn.swallowingStaleTurnEnd && !!turnId
        turn.closeTurn(turnId, turn.channel())
        // 备用终态信号：若尚未触发 handleTurnEnd。新版 CLI 不少失败（如
        // CONFIGURATION_ERROR "Select a model before continuing"）只走 telemetry
        // 且 errorMessage 只在这里——必须透出，否则只剩 "turn ended: failed"
        if (!turn.lastTurnEnd) {
          // 只有在走备用路径时才补 usage（且须先于 handleTurnEnd 关闭 batcher）
          const u = telemetry
          if (u && !turn.swallowingStaleTurnEnd && (u.tokenCount || u.durationMs)) {
            turn.emit({ kind: 'usage', data: { tokenCount: u.tokenCount, durationMs: u.durationMs, toolCallCount: u.toolCallCount } })
          }
          if (telemetry.usage !== undefined && !abandoning && isZcodeMainUsage(telemetry)) context.maybeEmitUsageFallback(telemetry.usage)
          ctx.handleTurnEnd({
            response: turn.currentText,
            ok: telemetry.status === 'success',
            error: telemetry.status === 'success' ? undefined : (asString(telemetry.errorMessage) || asString(telemetry.errorCode) || turn.lastTurnError || `turn ended: ${telemetry.status}`)
          }, undefined, turnId)
        }
      }
      // telemetry 的 model.request.status 与 session/event 重复，静默
      return
    }
    if (m.method === 'interaction/requestPermission' && m.id !== undefined) {
      monitor.noteTurnActivity('attributed-message', 'interaction/requestPermission')
      turn.channel()?.onTurnActivity?.('interaction/requestPermission')
      const p = zcodeRecord(m.params)
      // 只按原生 response.decision/scope 的确定形态构建可信发布选项；同号请求登记回包槽，
      // 原始 id 值与类型原样保留（回包按 id 对应），连接身份与撤销信号随请求下发
      const reqId = m.id
      const mapped = mapZcodePermissionOptions(isJsonObject(p) && Array.isArray(p.options) ? p.options : [])
      const slot = permission.acquire(reqId)
      openPermissions.track(reqId)
      const settled = () => openPermissions.settle(reqId)
      const req: PermissionRequest = {
        requestId: reqId,
        connectionId: permission.connectionId,
        connectionSignal: slot.requestSignal,
        toolName: String(p.toolName ?? ''),
        reason: String(p.reason ?? ''),
        riskLevel: String(p.riskLevel ?? ''),
        input: p.input,
        options: mapped.published
      }
      if (isAgentDeckMcpToolName(req.toolName)) {
        // AgentDeck 内部协作 MCP 工具自动放行，避免非 yolo 模式下领队派单/审核触发人工权限确认
        // （只落到一次性 allow 选项，绝不升级 always）
        slot.reply(() => {
          settled()
          conn.respond(reqId, zcodeAutoAllowResponse(mapped))
        })
        turn.emit({ kind: 'status', text: `permission:auto-allowed: ${req.toolName} (AgentDeck)` })
        return
      }
      const handler = turn.channel()?.onPermission
      if (handler) {
        turn.emit({
          kind: 'status',
          text: `权限请求: ${req.toolName} (${req.riskLevel})`
        })
        Promise.resolve().then(() => handler(req))
          .then((choice) => {
            // 能力二次核对后回包：always 需显式决策且作用域精准命中，普通 allow 绝不选中
            // always 选项；命中则按协议原样回传原生 response 对象，未命中安全拒绝。
            const { response, matched } = resolveZcodePermissionReply(mapped, choice)
            if (!slot.reply(() => { settled(); conn.respond(reqId, response) })) return
            // 放行决策未命中任何可信选项（错 ID/作用域错配/普通 allow 指向 always）时按拒绝收场并说明原因
            const unmatchedAllow = response.decision === 'deny' && !matched && choice.decision !== 'deny'
            turn.emit({ kind: 'status', text: `权限已${response.decision === 'deny' || response.decision === 'reject' ? '拒绝' : '放行'}${unmatchedAllow ? '（决策未命中任何可放行选项）' : ''}: ${req.toolName}` })
          })
          .catch(() => {
            slot.reply(() => { settled(); conn.respond(reqId, { decision: 'deny' }) })
          })
      } else {
        if (config.mode !== 'yolo') {
          slot.reply(() => { settled(); conn.respond(reqId, { decision: 'deny' }) })
          return
        }
        // 仅显式 yolo 可使用一次性放行选项。
        slot.reply(() => {
          settled()
          conn.respond(reqId, zcodeAutoAllowResponse(mapped))
        })
        turn.emit({ kind: 'status', text: `permission:auto-allowed: ${req.toolName}` })
      }
      return
    }
    // 其余无关遥测通知（如每 60s 的 process/resourceSample，§19.2 实测仅属 app-server transport）：
    // 严格遵守 I03/I05——只记作 heartbeat，绝不刷新 ZCode 回合静默判停或上层看门狗！
    monitor.noteTurnHeartbeat(m.method)
    turn.channel()?.onHeartbeat?.()
  })
}
