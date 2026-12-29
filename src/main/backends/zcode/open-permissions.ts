// ZCode 在途权限请求的归属追踪（连接级闸门之上的回合维度薄层）。
// interaction/requestPermission 与具体回合段绑定：请求到达时登记原生 id，回合段收尾
// （handleTurnEnd / finalizeLogicalTurn）、切回合（send supersedes）、用户停止（stop）时
// 全部撤卡——撤销只是停发回包与 abort 撤销信号，绝不向 CLI 伪造任何协议帧；CLI 侧
// 请求若仍存活由它自己的回合取消语义收场。
import type { PermissionConnectionBinding } from '../permission-connection'

export interface ZcodeOpenPermissions {
  /** 请求到达即登记（同号替换由连接级闸门负责，这里只记在途 id 集合） */
  track(nativeId: string | number): void
  /** 回包成功即销项（被替换/被撤销的迟到 reply 返回 false，不动在途集合） */
  settle(nativeId: string | number): void
  /** 撤销全部在途卡：abort 撤销信号 + 停发回包，之后不再残留可误答的 pending */
  revokeAll(reason?: unknown): void
}

export function createZcodeOpenPermissions(permission: PermissionConnectionBinding): ZcodeOpenPermissions {
  const open = new Set<string | number>()
  return {
    track(nativeId) {
      open.add(nativeId)
    },
    settle(nativeId) {
      open.delete(nativeId)
    },
    revokeAll(reason?: unknown) {
      for (const nativeId of [...open]) permission.revoke(nativeId)
      open.clear()
    }
  }
}
