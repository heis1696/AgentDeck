/**
 * P-2 B1 只读协作协议开关解析模块。
 *
 * 约定（docs/plan/collab-visibility-and-safe-parallel.md §5.5.3）：
 * - 环境变量 `AGENTDECK_B1_READONLY_COLLAB`：缺省开启（返回 true），
 *   `'0'` / `'false'` / `'off'`（忽略前后空白且大小写不敏感）关闭（返回 false）；
 * - 严禁顶层 import electron，保证可被 esbuild smoke 脚本直接打包调用；
 * - 运行期由宿主在会话建立时采样一次并冻结快照，任何单点不得在回合中途重新读取环境变量。
 */
import type { CollabProtocol } from '../shared/dispatch-identity'

export type { CollabProtocol }

export const B1_READONLY_COLLAB_ENV = 'AGENTDECK_B1_READONLY_COLLAB' as const

export function resolveB1ReadonlyCollab(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  const raw = env[B1_READONLY_COLLAB_ENV]?.trim().toLowerCase()
  if (!raw) return true
  return raw !== '0' && raw !== 'false' && raw !== 'off'
}

export function resolveCollabProtocol(
  env: Readonly<Record<string, string | undefined>> = process.env
): CollabProtocol {
  return resolveB1ReadonlyCollab(env) ? 'b1' : 'legacy'
}
