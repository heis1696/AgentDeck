// Pi extension_ui 子协议 ↔ 阶段5 阻塞提问通道（events.onPermission + permission-connection）。
// 协议基线：@earendil-works/pi-coding-agent 1.11.0 docs/rpc-extension-ui.md 与
// dist/modes/rpc/rpc-types.d.ts（本机静态只读核对）。
// - 仅 select/confirm/input 三类对话框接入提问卡；editor 维持自动取消防卡死；
//   notify/setStatus/setWidget/setTitle/set_editor_text 是已知免应答通知，按协议不回包。
// - 提问绝不转为工具授权：唯一可发布的 decision 是 answer（无 allow 选项、绝不默认同意），
//   决策须逐题命中题号与已发布 choices；误投 allow / 其他决策一律按取消处理。
// - 拒绝/超时（broker 过期 deny）/非法载荷/缺回调/回合外迟到请求统一回 cancelled:true；
//   回包槽保证同一原生请求 id 至多回包一次，撤卡（同号替换/回合结算/停止/退出/关闭）
//   后的迟到回复静默丢弃，绝不写给新回合。
import type { PermissionRequest } from '../../../shared/contracts'
import { matchesPermissionDecision, type PermissionDecision, type PermissionOption } from '../../../shared/permission-protocol'
import { jsonString } from '../cli-common'
import { emitTurn, touchTurn } from './settlement'
import type { PiSessionContext } from './types'

/** confirm 对话框的两个协议选项（渲染层按原文展示，答案即选项原文） */
export const PI_CONFIRM_YES = '确认'
export const PI_CONFIRM_NO = '取消'

const DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor'])
const NO_REPLY_METHODS = new Set(['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text'])

/** 一个可接入提问卡的对话框载荷（select 的 choices 已严格校验） */
export interface PiDialogPayload {
  method: 'select' | 'confirm' | 'input'
  title: string
  message: string
  placeholder: string
  options: string[]
}

/** 按协议形态解析对话框载荷；非法（标题为空 / select 选项不是非空字符串数组）返回 null → cancelled */
export function parsePiDialogPayload(j: Record<string, unknown>): PiDialogPayload | null {
  const method = jsonString(j.method)
  if (method !== 'select' && method !== 'confirm' && method !== 'input') return null
  const title = jsonString(j.title)
  if (!title.trim()) return null
  const message = jsonString(j.message)
  const placeholder = jsonString(j.placeholder)
  let options: string[] = []
  if (method === 'select') {
    if (!Array.isArray(j.options) || j.options.length === 0) return null
    for (const item of j.options) {
      if (typeof item !== 'string' || !item.trim()) return null
    }
    options = [...j.options]
  }
  return { method, title, message, placeholder, options }
}

/** 构建 answer 能力的可信发布选项：单问题单选项，choice 严格按原文，无任何 allow 形态 */
export function buildPiDialogOptions(payload: PiDialogPayload): PermissionOption[] {
  const prompt = payload.message ? `${payload.title}\n${payload.message}` : payload.title
  const question =
    payload.method === 'select'
      ? { id: 'value', prompt: payload.title, choices: [...payload.options] }
      : payload.method === 'confirm'
        ? { id: 'confirmed', prompt, choices: [PI_CONFIRM_YES, PI_CONFIRM_NO] }
        : { id: 'value', prompt }
  return [
    {
      optionId: `pi-${payload.method}`,
      name: '回答',
      response: { decision: 'answer' },
      capability: { decision: 'answer', questions: [question] }
    }
  ]
}

/**
 * 决策 → extension_ui_response 载荷（id 由调用方回填原始请求 id）：
 * 仅接受 answer 且逐题命中已发布选项（matchesPermissionDecision 复核题号与 choices）；
 * select/input 回 { value }，confirm 回 { confirmed } 布尔值；
 * 非 answer（含误投 allow）或未命中 → null（调用方回 cancelled:true）。
 */
export function resolvePiDialogResponse(
  payload: PiDialogPayload,
  options: PermissionOption[],
  decision: PermissionDecision
): Record<string, unknown> | null {
  if (decision.decision !== 'answer') return null
  if (!matchesPermissionDecision(options, decision)) return null
  if (payload.method === 'confirm') {
    return { confirmed: decision.answers.confirmed === PI_CONFIRM_YES }
  }
  return { value: decision.answers.value }
}

/** events.ts 的 extension_ui_request 分派入口（回合归属、连接身份与回包闸门都在这里收敛） */
export function handlePiExtensionUi(ctx: PiSessionContext, j: Record<string, unknown>): void {
  // 原始 ID 原样保留（协议为 string；number 仅作防御性兼容），回包必须逐字回传同一 id
  const nativeId = typeof j.id === 'string' || typeof j.id === 'number' ? j.id : ''
  const method = jsonString(j.method)
  if (NO_REPLY_METHODS.has(method)) return
  if (ctx.scope.pendingDialogs.has(nativeId)) {
    ctx.scope.permission.revoke(nativeId)
    ctx.scope.pendingDialogs.delete(nativeId)
  }
  if (!DIALOG_METHODS.has(method)) {
    // 未知对话框：有 id 才能按协议回取消防卡死；无 id 无从回包，保持静默
    if (nativeId !== '') ctx.conn.write({ type: 'extension_ui_response', id: nativeId, cancelled: true })
    return
  }
  if (nativeId === '') return
  const cancel = () => {
    ctx.conn.write({ type: 'extension_ui_response', id: nativeId, cancelled: true })
  }
  const state = ctx.scope.activeTurn
  // 回合约束：仅当前活跃回合内的提问进审批流；无回合/结算中/已结算的迟到请求一律取消，绝不挂到新回合
  if (!state || state.settled || state.settling) return cancel()
  if (method === 'editor') return cancel() // 本单未接线：维持自动取消防卡死
  const payload = parsePiDialogPayload(j)
  const options = payload ? buildPiDialogOptions(payload) : null
  const handler = state.turnEvents.onPermission
  if (!payload || !options || !handler) return cancel() // 非法载荷或缺回调
  const slot = ctx.scope.permission.acquire(nativeId) // 同号重复请求：旧槽立即作废撤卡
  ctx.scope.pendingDialogs.set(nativeId, slot)
  let expiry: NodeJS.Timeout | undefined
  if (typeof j.timeout === 'number' && Number.isFinite(j.timeout) && j.timeout > 0 && j.timeout <= 2_147_483_647) {
    // 原生超时已经替用户结束问题。只撤卡，禁止再发一次迟到的答复。
    const timer = setTimeout(() => {
      if (ctx.scope.pendingDialogs.get(nativeId) !== slot) return
      ctx.scope.pendingDialogs.delete(nativeId)
      ctx.scope.permission.revoke(nativeId)
    }, j.timeout)
    timer.unref()
    slot.requestSignal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    expiry = timer
  }
  touchTurn(state)
  state.turnEvents.onTurnActivity?.(`extension_ui:${method}`)
  emitTurn(state, { kind: 'status', text: `Pi 提问: ${payload.title.slice(0, 80)}` })
  const request: PermissionRequest = {
    requestId: nativeId,
    connectionId: ctx.scope.permission.connectionId,
    connectionSignal: slot.requestSignal,
    toolName: `pi:extension_ui:${payload.method}`,
    reason: payload.message ? `${payload.title}\n${payload.message}` : payload.title,
    riskLevel: 'low',
    input: {
      method: payload.method,
      ...(payload.options.length ? { options: payload.options } : {}),
      ...(payload.message ? { message: payload.message } : {}),
      ...(payload.placeholder ? { placeholder: payload.placeholder } : {})
    },
    options
  }
  // Promise.resolve 兜住同步抛错/非 Promise 返回：任何失败路径都必须落到 cancelled:true，绝不悬空提问卡
  void Promise.resolve().then(() => handler(request))
    .then((choice) => {
      const response = resolvePiDialogResponse(payload, options, choice)
      const send = () => {
        if (ctx.scope.pendingDialogs.get(nativeId) === slot) ctx.scope.pendingDialogs.delete(nativeId)
        ctx.conn.write(response ? { type: 'extension_ui_response', id: nativeId, ...response } : { type: 'extension_ui_response', id: nativeId, cancelled: true })
      }
      // 唯一回包窗口：撤卡（同号替换/结算/停止/退出/关闭）后迟到回复静默丢弃
      slot.reply(send)
    })
    .catch(() => {
      slot.reply(() => {
        if (ctx.scope.pendingDialogs.get(nativeId) === slot) ctx.scope.pendingDialogs.delete(nativeId)
        ctx.conn.write({ type: 'extension_ui_response', id: nativeId, cancelled: true })
      })
    }).finally(() => clearTimeout(expiry))
}
