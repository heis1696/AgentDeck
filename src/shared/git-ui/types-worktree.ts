// 阶段 4 增量契约：worktree 列表与管理（添加 / 移除 / 清理登记 / 定位 / 跳转）。

/** main=主工作树；linked=用户自建工作树；managed=AgentDeck 托管工作树（.agentdeck-worktrees 下，由任务系统管理） */
export type GitWorktreeKind = 'main' | 'linked' | 'managed'
export interface GitWorktreeItem {
  /** 工作树根目录（绝对路径） */
  path: string
  kind: GitWorktreeKind
  /** 当前工作台正在检视的工作树（= 入参 dir 所在的工作树） */
  current: boolean
  /** 检出的分支名；游离或 unborn 时省略 */
  branch?: string
  /** HEAD 完整提交 SHA；unborn 时为空串 */
  headSha: string
  detached: boolean
  /** git worktree lock 已锁定 */
  locked?: boolean
  lockReason?: string
  /** 目录或 gitdir 文件已丢失，可被 prune 清理登记 */
  prunable?: boolean
  pruneReason?: string
  /** 工作区是否有未提交改动（含未跟踪）；探测失败或托管工作树省略 */
  dirty?: boolean
  /** 托管工作树所属任务（kind='managed' 时可选） */
  taskId?: string
  taskTitle?: string
}
export interface GitWorktreeListData {
  repoDir: string
  /** 主工作树根目录 */
  mainPath: string
  /** 当前检视的工作树目录 */
  currentPath: string
  items: GitWorktreeItem[]
}
export type GitWorktreeOpInput =
  /** 新建工作树：path 为绝对路径且不存在或为空目录；newBranch（新建分支）与 branch（检出已有分支）互斥，都不传则为游离检出 startPoint/HEAD */
  | { dir: string; op: 'add'; path: string; newBranch?: string; branch?: string; startPoint?: string; expectedHeadSha?: string }
  /** 移除工作树：仅 linked；工作区有未提交改动时返回 dirty-worktree，带 force 才继续；不删除分支 */
  | { dir: string; op: 'remove'; path: string; force?: boolean; expectedHeadSha?: string }
  /** 清理失效的工作树登记（目录或 gitdir 文件已丢失）：git worktree prune */
  | { dir: string; op: 'prune'; expectedHeadSha?: string }
  /** 在资源管理器中定位工作树目录（path 必须是本仓库已登记的工作树） */
  | { dir: string; op: 'reveal'; path: string }
  /** 用系统默认程序打开工作树目录（path 必须是本仓库已登记的工作树） */
  | { dir: string; op: 'open'; path: string }
export interface GitWorktreeOpData {
  op: GitWorktreeOpInput['op']
  path?: string
  summary: string
  /** add：新建或检出的分支名（游离检出时省略） */
  branch?: string
  /** prune：被清理的工作树登记 id（git 输出的 worktrees/<id> 末段） */
  pruned?: string[]
}
