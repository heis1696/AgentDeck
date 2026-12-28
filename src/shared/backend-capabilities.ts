// 后端能力唯一来源：主进程与渲染层都从这里读，不再各自维护后端名单。
// 适配器自身的声明由 scripts/smoke-backend-capabilities.mjs 逐项核对，两边不一致即失败。

/** Backends shipped by the main process. Keep string compatibility at IPC boundaries. */
export type BackendId = 'zcode' | 'claude' | 'codex' | 'opencode' | 'dsh' | 'agy' | 'pi' | 'workbuddy'
export const BACKEND_IDS: readonly BackendId[] = ['zcode', 'claude', 'codex', 'opencode', 'dsh', 'agy', 'pi', 'workbuddy']

export interface BackendCapabilities {
  /** 按会话注入外部 MCP，不改用户全局配置 */
  sessionMcp: boolean
  /** 原会话无损分叉 */
  nativeFork: boolean
  /** 会话内原生上下文压缩 */
  nativeCompact: boolean
  /** 同一会话可逐回合切换思考强度 */
  perTurnThinking: boolean
  /** 可跨重启续聊，因此能当领队、进办公室、参加会议与脑内会议 */
  resumable: boolean
}

export const BACKEND_CAPABILITIES: Readonly<Record<BackendId, BackendCapabilities>> = {
  zcode: { sessionMcp: false, nativeFork: true, nativeCompact: true, perTurnThinking: true, resumable: true },
  claude: { sessionMcp: true, nativeFork: true, nativeCompact: true, perTurnThinking: true, resumable: true },
  codex: { sessionMcp: true, nativeFork: true, nativeCompact: false, perTurnThinking: true, resumable: true },
  opencode: { sessionMcp: false, nativeFork: true, nativeCompact: true, perTurnThinking: false, resumable: true },
  dsh: { sessionMcp: false, nativeFork: false, nativeCompact: false, perTurnThinking: false, resumable: false },
  agy: { sessionMcp: true, nativeFork: false, nativeCompact: false, perTurnThinking: true, resumable: true },
  pi: { sessionMcp: true, nativeFork: true, nativeCompact: true, perTurnThinking: true, resumable: true },
  workbuddy: { sessionMcp: true, nativeFork: true, nativeCompact: true, perTurnThinking: true, resumable: true }
}

/** 查询能力。未登记的后端：可选能力一律按不支持，resumable 按支持（与原先只排除 dsh 的判断一致）。 */
export function backendHas(backend: string | undefined, capability: keyof BackendCapabilities): boolean {
  const id = backend?.trim().toLowerCase() ?? ''
  if (!Object.prototype.hasOwnProperty.call(BACKEND_CAPABILITIES, id)) return capability === 'resumable'
  return BACKEND_CAPABILITIES[id as BackendId][capability]
}
