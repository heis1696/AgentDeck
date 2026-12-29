// 阻塞审批适配点共用的连接身份与回包闸门（ZCode / DSH ACP / OpenCode server）。
// - connectionId：按真实连接/会话对象（WeakMap 键）本地生成、存活期内稳定不复用；
//   没有长寿命连接对象时传入一次性键对象即可得到全新身份。
// - requestSignal：每个在途权限请求的撤销信号。连接真实关闭（而非可重连的临时断开，
//   如 OpenCode 的 SSE 重连循环）或同号原生请求被替换时立即 abort。
// - 回包槽：同一原生请求 id 至多回包一次；同号替换作废旧槽、闭连后迟到回复静默丢弃，
//   绝不错误回复两次或把旧回合的迟到决定发往新连接。
import { randomUUID } from 'node:crypto'
import type { PermissionDecision, PermissionOption } from '../../shared/permission-protocol'
import { DENY_PERMISSION_OPTION, matchesPermissionDecision, permissionAction } from '../../shared/permission-protocol'

export interface PermissionReplySlot {
  /** 本请求的撤销信号：连接真实关闭或同号请求被替换时立即 abort */
  readonly requestSignal: AbortSignal
  /** 唯一一次回包窗口：槽位仍持有该原生 id 且未回包/未撤销时执行 send，返回是否发出 */
  reply(send: () => void): boolean
}

class PermissionConnectionGate {
  private readonly controller = new AbortController()
  private readonly current = new Map<string | number, AbortController>()
  readonly connectionId = randomUUID()
  readonly signal = this.controller.signal

  acquire(nativeId: string | number): PermissionReplySlot {
    const previous = this.current.get(nativeId)
    const request = new AbortController()
    // 只保留在途请求。连接关闭合并到单次撤销信号，避免每次审批给长连接累积监听器。
    const requestSignal = AbortSignal.any([this.signal, request.signal])
    if (!this.signal.aborted) this.current.set(nativeId, request)
    previous?.abort('permission request replaced')
    return {
      requestSignal,
      reply: send => {
        if (requestSignal.aborted || this.current.get(nativeId) !== request) return false
        this.current.delete(nativeId)
        send()
        return true
      }
    }
  }

  revoke(nativeId: string | number) {
    const pending = this.current.get(nativeId)
    this.current.delete(nativeId)
    pending?.abort('permission request withdrawn')
  }

  close(reason?: unknown) {
    this.controller.abort(reason)
    this.current.clear()
  }
}

const gates = new WeakMap<object, PermissionConnectionGate>()

/**
 * 取/建连接级许可闸门。同一连接对象重复调用返回同一闸门（connectionId 稳定）；
 * 按会话新建的远端连接传一次性键对象即可获得全新身份。
 */
export function bindPermissionConnection(connection: object): PermissionConnectionBinding {
  let gate = gates.get(connection)
  if (!gate) {
    gate = new PermissionConnectionGate()
    gates.set(connection, gate)
  }
  return gate
}

export interface PermissionConnectionBinding {
  /** 本真实连接/会话的稳定许可身份（randomUUID，不复用） */
  readonly connectionId: string
  /** 连接级撤销信号：真实关闭时 abort（不含可重连的临时断开） */
  readonly signal: AbortSignal
  /** 同号原生请求的回包槽：同号替换即作废旧槽，闭连后 reply 静默丢弃 */
  acquire(nativeId: string | number): PermissionReplySlot
  /** 连接真实关闭时调用：abort 全部在途请求信号并停发回包 */
  revoke(nativeId: string | number): void
  close(reason?: unknown): void
}

/**
 * 按已发布的可信选项解析平台决策 → 命中的发布选项；未命中返回 null（调用方走各自
 * 原生协议的安全失败路径）。能力二次核对以 matchesPermissionDecision 为准：
 * - 普通 allow 绝不命中 always 选项（原生 allow+scope=always 必须显式 always+精准作用域）；
 * - 无 optionId 的 allow 只落到一次性 allow 选项，绝不升级；
 * - answer/approve_plan/leave 在无原生证据的适配器一律 null，绝不臆造放行。
 */
export function selectPublishedOption(
  options: PermissionOption[],
  decision: PermissionDecision
): PermissionOption | null {
  switch (decision.decision) {
    case 'allow': {
      if (decision.optionId === undefined) return options.find((option) => permissionAction(option) === 'allow') ?? null
      return matchesPermissionDecision(options, decision) ? options.find((option) => option.optionId === decision.optionId) ?? null : null
    }
    case 'always':
      return matchesPermissionDecision(options, decision) ? options.find((option) => option.optionId === decision.optionId) ?? null : null
    case 'deny': {
      if (decision.optionId === undefined || decision.optionId === DENY_PERMISSION_OPTION) return null
      return matchesPermissionDecision(options, decision) ? options.find((option) => option.optionId === decision.optionId) ?? null : null
    }
    default:
      return null
  }
}
