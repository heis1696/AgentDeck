// 阶段 4 增量契约：基础分支探测、孤儿分支信号（见 GitBranchSummary.upstreamGone / mergedInto / behindBase）
// 与 Restack（把当前分支的本地提交接到新基底上，非交互 rebase）。

/** 基础分支（孤儿分支「已并入」判定与 Restack 的默认目标）的探测来源，按优先级排列 */
export type GitBaseBranchSource =
  /** 远端 HEAD 符号引用 refs/remotes/<remote>/HEAD → refs/remotes/<remote>/<branch>（多远端时优先 origin） */
  | 'remote-head'
  /** 远端 HEAD 不可用时：<remote>.<branch>.merge 等配置无法直接得知，退而取 refs/remotes 下提交数最多的候选 */
  | 'remote-default'
  /** init.defaultBranch 配置且本地存在同名分支 */
  | 'init-default'
  /** 按惯例名猜测（main / master / develop / development / trunk，取存在且提交数最多者） */
  | 'guess'
  /** 无法探测（空仓库或以上都不存在） */
  | 'none'
export interface GitBaseBranch {
  /** 本地分支名；source='none' 时为空串 */
  name: string
  /** 本地分支完整提交 SHA；name 为空时省略 */
  sha?: string
  /** 对应远端跟踪引用（如 refs/remotes/origin/main）；无远端或远端已删除时省略 */
  upstreamRef?: string
  /** 远端跟踪引用的完整 SHA（可领先本地，用于「Restack 到远端最新」）；upstreamRef 存在时必有 */
  upstreamSha?: string
  source: GitBaseBranchSource
}

export interface GitRestackPlanRequest {
  dir: string
  /** 新基底的完整提交 SHA（通常为基础分支或其远端跟踪分支的 tip） */
  onto: string
  /** 旧基底的完整提交 SHA；省略时取 merge-base(onto, HEAD) */
  from?: string
}
export interface GitRestackPlanCommit {
  sha: string
  shortHash: string
  subject: string
  author: string
  authorDate: string
  parents: string[]
}
/** Restack 只读计划：与交互式变基计划不同，onto 不要求是 HEAD 的祖先（正是要把分支挪到新基底上） */
export interface GitRestackPlanData {
  /** 当前分支名；游离 HEAD 时为空串且 blocked 说明 */
  branch: string
  headSha: string
  onto: string
  /** 实际采用的旧基底：入参 from 或 merge-base(onto, HEAD) */
  from: string
  /** 待重放提交，从旧到新（rev-list 逆序）；合并提交不在其中（会被展平） */
  commits: GitRestackPlanCommit[]
  /** 范围内会被展平的合并提交数 */
  mergeCount: number
  /** onto 已是 HEAD 祖先且没有待重放提交：无需 Restack（此时 commits 为空） */
  upToDate: boolean
  /** 冲突预检（复用 merge-tree 一次性对象库，按净变更近似） */
  preview: 'clean' | 'conflict' | 'unknown'
  conflictFiles: string[]
  /** preview='unknown' 时说明无法可靠模拟的原因 */
  previewReason?: string
  /** git >= 2.38 支持 --update-refs */
  updateRefsSupported: boolean
  /** 范围内指向这些提交、开启 updateRefs 后会一起移动的本地分支（不含其它 worktree 检出的） */
  movableBranches: string[]
  /** 无法规划的原因（游离 HEAD、工作区有未提交改动、已有冲突操作进行中、onto 不存在等），此时其余字段为空值 */
  blocked?: string
}
export interface GitRestackInput {
  dir: string
  /** 新基底的完整提交 SHA */
  onto: string
  /** 旧基底的完整提交 SHA（分支栈场景：B 原本基于 A，A 变基后把 B 接到新 A 上）；省略时由 git 取 merge-base */
  from?: string
  /** 同步移动范围内指向这些提交的本地分支（--update-refs，需 git >= 2.38） */
  updateRefs?: boolean
  /** 用户在确认框看到的 HEAD / 分支，主进程必须复核后才执行 */
  expectedHeadSha: string
  expectedBranch?: string
}
export interface GitRestackData {
  branch: string
  onto: string
  from: string
  oldHeadSha: string
  newHeadSha: string
  /** 实际重放的提交数（不含合并提交与被跳过的空提交） */
  replayed: number
  /** 重放后成为空提交而被跳过的数量 */
  skipped?: number
  summary: string
}
