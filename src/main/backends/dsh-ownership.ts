// DSH ACP 的回合与许可归属内核（dsh-acp.ts 消费，归属矩阵由门禁直连固化）。
// 归属三问：
// 1. 这条事件/这个终态属于哪个回合？—— 每回合一个不可变通道（bindTurn 固定身份），
//    换回合只换指针、绝不改写既有通道；detach 后（会话已关闭）迟到帧不再归属任何回合。
// 2. 这个回包属于哪个连接的哪个原生请求？—— 连接级闸门按原生 id 建回包槽：同号替换
//    作废旧槽、回包至多一次、闭连后迟到决策静默丢弃，绝不把旧回合的决定发给新连接。
// 3. 停机时哪些在途审批必须撤卡？—— stop（回合中止）撤在途卡、close（连接终结）全撤，
//    撤卡后迟到决策不再回包（无处理器也不放行是 dsh-acp 侧的另一道独立防线）。
import type { PermissionDecision } from '../../shared/permission-protocol'
import { bindPermissionConnection, type PermissionReplySlot } from './permission-connection'
import { bindTurn, type BackendSessionEvents, type BackendTurnStamp } from './types'

/** 回合通道指针：setTurn 换指针，detach 断开归属（之后 channel() 返回 undefined） */
export interface DshTurnChannels {
  channel(): BackendSessionEvents | undefined
  setTurn(stamp?: BackendTurnStamp): void
  detach(): void
}

/**
 * 在飞回合的发射通道：没有回合身份时退回会话级通道（老调用方零变化），归属由上层
 * 按"未标记回调"处理。每个通道在创建时用 bindTurn 固定住身份，迟到消息带不回新回合。
 */
export function createDshTurnChannels(events: BackendSessionEvents, firstTurn?: BackendTurnStamp): DshTurnChannels {
  let active: BackendSessionEvents | undefined = firstTurn ? bindTurn(events, firstTurn) : events
  return {
    channel: () => active,
    setTurn: (stamp?: BackendTurnStamp) => {
      active = stamp ? bindTurn(events, stamp) : events
    },
    detach: () => {
      active = undefined
    }
  }
}

/** 单个原生请求的回包槽（requestSignal 随 PermissionRequest 下发，reply 唯一一次回包窗口） */
export type DshPermissionSlot = PermissionReplySlot

/** ACP 权限的连接级归属：本连接稳定不复用的 connectionId + 在途撤卡 + 单回包闸门 */
export interface DshPermissionOwnership {
  readonly connectionId: string
  /** 到达登记：同号替换作废旧槽并返回本次槽位（requestSignal 供撤销/UI 卡片关闭） */
  acquire(nativeId: string | number): DshPermissionSlot
  /** 停机撤卡（回合中止）：撤销全部在途请求，迟到决策不再回包 */
  revokeAll(reason?: unknown): void
  /** 连接真实终结：abort 全部在途并永久停发回包（之后 acquire 得到的槽也无法回包） */
  close(reason?: unknown): void
}

/**
 * 每连接一个闸门（WeakMap 键 = 连接对象）。在途原生 id 在本地登记，供停机撤卡遍历；
 * 回包成功才销项——同号替换后旧槽的迟到 reply 返回 false，不动新槽的登记。
 */
export function createDshPermissionOwnership(connection: object): DshPermissionOwnership {
  const gate = bindPermissionConnection(connection)
  const open = new Set<string | number>()
  return {
    connectionId: gate.connectionId,
    acquire(nativeId) {
      const slot = gate.acquire(nativeId)
      open.add(nativeId)
      return {
        requestSignal: slot.requestSignal,
        reply: (send: () => void) => {
          const sent = slot.reply(send)
          if (sent) open.delete(nativeId)
          return sent
        }
      }
    },
    revokeAll(reason?: unknown) {
      for (const nativeId of [...open]) gate.revoke(nativeId)
      open.clear()
    },
    close(reason?: unknown) {
      open.clear()
      gate.close(reason)
    }
  }
}

/** 无处理器（缺 onPermission）时的安全决策：绝不放行。"没人能答"不等于"同意"。 */
export const DSH_UNHANDLED_PERMISSION_DECISION: PermissionDecision = { decision: 'deny' }
