/* ============================================================
   阶段 3 增量契约（操作日志与撤销）
   零 Node / Electron 依赖：主进程、preload、渲染层与 smoke 脚本共同消费。
   ============================================================ */

/** 单个引用在一次写操作前后的取值；before / after 为空串表示该引用当时不存在 */
export interface GitOpLogRefChange {
  /** 完整引用名：refs/heads/<分支>、refs/tags/<标签>、refs/stash 或 HEAD（游离时的提交） */
  ref: string
  /** 操作前的完整 SHA；'' 表示操作前不存在 */
  before: string
  /** 操作后的完整 SHA；'' 表示操作后已删除 */
  after: string
}

/**
 * 一条经 Git 工作台执行的写操作（提交、分支、标签、贮藏、变基、拉取…）。
 * 由主进程在写操作前后各取一次引用快照自动差分得到，summary 只由 reason 与引用名拼成，不含命令行与 URL。
 */
export interface GitOpLogEntry {
  id: string
  /** 记录时间（毫秒时间戳） */
  ts: number
  /** 仓库根目录（主进程规范化后） */
  repoDir: string
  /** 写操作种类：write() 漏斗的 reason（commit / branch-op / stash-op / commit-op / sync-pull / op-undo …） */
  reason: string
  /** 人类可读摘要，如「提交 · main」「删除分支 · feat/login」 */
  summary: string
  /** 本次写操作本身是否成功；失败的操作也留痕（便于看到「尝试过什么」），但不可撤销 */
  ok: boolean
  /** 操作时的分支名；游离 HEAD 为空串 */
  branch: string
  /** 操作前 HEAD 指向的完整 SHA；空仓库为空串 */
  headBefore: string
  /** 操作后 HEAD 指向的完整 SHA */
  headAfter: string
  /** 操作前 HEAD 的符号引用目标（refs/heads/<分支>）；游离 HEAD 为空串 */
  headRefBefore: string
  /** 操作后 HEAD 的符号引用目标；游离 HEAD 为空串 */
  headRefAfter: string
  /** 前后发生变化的引用（含被删除 / 新建的），按引用名排序 */
  refs: GitOpLogRefChange[]
  /** 破坏性操作（reset --hard、删分支、变基等）前为 HEAD 建的快照引用 refs/agentdeck/oplog/<id>，保证旧提交不被回收 */
  snapshotRef?: string
  /** 可以撤销：操作成功、至少一个引用或 HEAD 目标发生变化、且每个旧值仍可解析 */
  undoable: boolean
  /** undoable=false 的原因（如「没有引用变化」「旧提交已不可访问」） */
  undoBlocked?: string
  /** 已撤销的时间戳；存在即表示该条不能再撤销 */
  undone?: number
  /** 本条为撤销操作时，指向被撤销的那条日志 */
  undoes?: string
}

export interface GitOpLogData {
  /** 当前仓库的操作日志，最新在前 */
  entries: GitOpLogEntry[]
}

export interface GitOpUndoInput {
  dir: string
  /** 要撤销的日志条目 id */
  id: string
}

export interface GitOpUndoData {
  /** 被撤销条目的最新状态（undone 已填） */
  entry: GitOpLogEntry
  /** 撤销操作自身的日志条目（undoes 指向被撤销条目，撤销本身可再次撤销 = 重做） */
  undoEntry: GitOpLogEntry
  /** 已恢复的引用名（完整引用名，含 HEAD） */
  restored: string[]
  /** true=工作区与索引已同步到恢复后的内容；false=仅恢复引用（工作区相对操作后状态不干净，未触碰文件） */
  filesSynced: boolean
  /** filesSynced=false 或有引用跳过时的说明 */
  note?: string
}

/** 撤销失败时的补充信息：哪些引用的当前值与操作后的值不符（需要整体拒绝） */
export interface GitOpUndoConflict {
  ref: string
  /** 日志中记录的操作后值 */
  expected: string
  /** 当前实际值 */
  actual: string
}
