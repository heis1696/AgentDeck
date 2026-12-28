import { isAgentDeckMcpToolName } from '../../mcp-delegation-server'
import { isJsonObject } from '../cli-common'
import { runtimePreferences, sessionEvent, zcodeRecord, zcodeString } from '../zcode-protocol'
import { handleZcodeSessionEvent } from './events-session'
import { parseZcodeContextUsage } from './usage'
import type { ZcodeTurnContext } from './types'

const asString = zcodeString

/** 注册 ZCode 连接级协议事件处理器（须在 sessionId 赋值前完成注册，经 sessionIdHolder 动态读取） */
export function attachZcodeMessageHandler(ctx: ZcodeTurnContext): () => void {
  const { bg, config, context, monitor, turn } = ctx
  const { conn } = config

  return conn.onMessage((m) => {
    // 连接层合成的进程退出通知：回合仍在途时以错误收尾（lastTurnEnd 已置则本就无人在等）
    if (m.method === 'zcode.exit') {
      const exitError = `zcode app-server 进程退出${zcodeRecord(m.params).code != null ? ` (code ${zcodeRecord(m.params).code})` : ''}${zcodeRecord(m.params).stderr ? `：${String(zcodeRecord(m.params).stderr).slice(0, 300)}` : ''}`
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
    // 服务端 → 客户端 请求（有归属的协议控制帧）
    if (m.method === 'session/requestRuntimePreferences' && m.id !== undefined) {
      monitor.noteTurnActivity('attributed-message', m.method)
      turn.channel()?.onTurnActivity?.(m.method)
      conn.respond(m.id, runtimePreferences())
      return
    }
    if (m.method && m.id !== undefined && String(m.id).startsWith('server-')) {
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
      const status = patch.status
      // 空 state.updated 补丁不算回合进展；仅含真实状态/上下文/压缩变化时才刷新空转证据
      if (compacted || patch.contextUsage !== undefined || Boolean(status)) {
        monitor.noteTurnActivity('attributed-message', 'state.updated')
        turn.channel()?.onTurnActivity?.('state.updated')
      }
      // state.updated 的 patch.contextUsage 是实时占用主通道
      if (patch.contextUsage !== undefined) {
        const parsed = parseZcodeContextUsage(patch.contextUsage, context.currentModelLabel())
        if (parsed) context.reportContextUsage(compacted ? { ...parsed, compactEvent: true } : parsed)
        else if (compacted) context.emitCompactEvent()
      } else if (compacted) {
        context.emitCompactEvent()
      }
      // 压缩成功终态：唤醒等待中的手动压缩（无论有没有上下文快照）
      if (compacted) context.wakeCompactWaiter({ ok: true })
      if (status) turn.emit({ kind: 'status', text: `session:${status}` })
      return
    }
    if (m.method === 'v4/telemetry/event') {
      const telemetry = zcodeRecord(m.params)
      const kind: string = String(telemetry.kind ?? '')
      if (kind === 'compaction.terminal') {
        // 手动压缩的终态事实：成功发压缩事件并唤醒 waiter，失败/中断把原因回给调用方
        if (telemetry.usage !== undefined) context.maybeEmitUsageFallback(telemetry.usage)
        const status = asString(telemetry.status)
        if (status === 'completed' || status === 'success') {
          context.emitCompactEvent()
          context.wakeCompactWaiter({ ok: true })
        } else {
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
          if (telemetry.usage !== undefined && !abandoning) context.maybeEmitUsageFallback(telemetry.usage)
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
        turn.emit({ kind: 'status', text: `permission:auto-allowed: ${req.toolName} (AgentDeck)` })
        return
      }
      if (turn.channel()?.onPermission) {
        turn.emit({
          kind: 'status',
          text: `权限请求: ${req.toolName} (${req.riskLevel})`
        })
        turn.channel()!
          .onPermission!(req)
          .then((choice) => {
            // An option id must never override a denial, including broker timeouts.
            const chosen = options.find((option) => option.response.decision === choice.decision
              && (choice.optionId === undefined || option.optionId === choice.optionId))
            const response = chosen?.response ?? { decision: 'deny' }
            conn.respond(reqId, response)
            turn.emit({ kind: 'status', text: `权限已${response.decision === 'deny' ? '拒绝' : '放行'}: ${req.toolName}` })
          })
          .catch(() => {
            conn.respond(reqId, { decision: 'deny' })
          })
      } else {
        // 无处理器（yolo 语义）自动放行
        conn.respond(m.id, options.find((o) => o.response.decision === 'allow')?.response ?? { decision: 'allow' })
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
