import type { Issue, Task } from '../shared/types'
import type { TaskStore } from './store'
import type { IssueStore } from './issue-store'
import type { TaskService } from './task-service'
import type { EventLog } from './event-log'
import { deleteReportCopies, resolveRepositoryRoot } from './git'
import { deleteFallbackReportCopies } from './execution/feedback-store'

const DAY = 86_400_000
const TERMINAL = new Set(['done', 'failed', 'cancelled'])
export interface RetentionDeps {
  store: TaskStore
  issueStore: IssueStore
  taskService: TaskService
  activeGoalIssueIds(): Set<string>
  activeMeetingIssueIds(): Set<string>
  forget(id: string): unknown
  eventLog: Pick<EventLog, 'append'>
  onTaskDeleted?(id: string): void
  /** 每组过期 Issue/Task 删除落定后回调：候选 familyId 交给家族备注回收检查（全清空才物理删文件） */
  onFamilyNotesPrune?(candidateFamilyIds: readonly string[]): void
  reclaimWorktrees?(tasks: readonly Task[]): void | Promise<void>
  /** 非 Git / 只读 / 不可写工作区的托管报告副本兜底目录（userData/reports，随过期任务级联清理） */
  fallbackReportsDir?: string
  now?(): number
}
export interface RetentionReport { deletedIssues: number; deletedTasks: number; deletedComments: number; deletedRuns: number }

export async function sweepExpiredIssues(deps: RetentionDeps, maxAgeDays = 30): Promise<RetentionReport> {
  if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) throw new Error('maxAgeDays must be positive')
  const { store, issueStore, taskService } = deps
  const cutoff = (deps.now ?? Date.now)() - maxAgeDays * DAY
  const report: RetentionReport = { deletedIssues: 0, deletedTasks: 0, deletedComments: 0, deletedRuns: 0 }
  issueStore.sync(store.list())
  const protectedIds = () => new Set([...deps.activeGoalIssueIds(), ...deps.activeMeetingIssueIds()])
  const runTasks = new Map(issueStore.list().map((issue) => [issue.id, new Set(issueStore.runs(issue.id).map((run) => run.taskId))]))
  const belongs = (task: Task, issue: Issue) => task.issueId === issue.id || task.id === issue.taskId || (!task.issueId && issue.id === `iss_${task.id}`) || !!runTasks.get(issue.id)?.has(task.id)
  // A run-only task owns no Issue, so the projection clock (issue.updatedAt,
  // seeded from endedAt ?? createdAt) has no counterpart to reuse: compare the
  // same two task stamps directly, and treat an unknown clock as "not expired"
  // so a malformed record can never be swept by accident.
  const taskExpired = (task: Task) => {
    const clock = task.endedAt ?? task.createdAt
    return Number.isFinite(clock) && clock < cutoff
  }

  // Expand both ownership and descendants: a child's fresh sibling run must
  // protect the whole deletion cascade, not just its latest visible card.
  const planFor = (seed: string) => {
    const issues = issueStore.list()
    const tasks = store.list()
    const selectedIssues = new Set([seed])
    const selectedTasks = new Set<string>()
    let changed = true
    while (changed) {
      const size = selectedIssues.size + selectedTasks.size
      for (const issue of issues) {
        if (selectedIssues.has(issue.id)) for (const task of tasks) if (belongs(task, issue)) selectedTasks.add(task.id)
      }
      for (const task of taskService.taskCascade([...selectedTasks])) selectedTasks.add(task.id)
      for (const issue of issues) {
        if (tasks.some((task) => selectedTasks.has(task.id) && belongs(task, issue))) selectedIssues.add(issue.id)
      }
      changed = size !== selectedIssues.size + selectedTasks.size
    }
    const group = issues.filter((issue) => selectedIssues.has(issue.id))
    const selected = tasks.filter((task) => selectedTasks.has(task.id))
    const protectedIssues = protectedIds()
    // Run-only descendants (automation output, investigation workers) are the
    // only tasks the sweep can reach without an Issue of their own: ownership
    // plus the parentTaskId cascade is their whole paper trail. They may ride
    // along with the ancestor that owns them once they are terminal *and*
    // themselves expired; leaving one behind would strand a reachable task as a
    // clockless orphan, so a fresh or still-running one keeps protecting the
    // whole cascade exactly like a fresh sibling run of an Issue-bearing card.
    // An unrelated orphan is never linked at all and stays untouched.
    const ownedIds = new Set(tasks.filter((task) => group.some((issue) => belongs(task, issue))).map((task) => task.id))
    const linkedIds = new Set(taskService.taskCascade([...ownedIds]).map((task) => task.id))
    const safe = group.length > 0
      && group.every((issue) => Number.isFinite(issue.updatedAt) && issue.updatedAt < cutoff && !issue.pinned && !protectedIssues.has(issue.id))
      && selected.every((task) => TERMINAL.has(task.status))
      // Explicitly linked: the group owns it, or it descends from an owned task
      // by parentTaskId. Also pins the plan to a cascade-closed set, so the
      // re-expansion inside deleteTerminalCascade cannot delete anything the
      // plan did not approve.
      && selected.every((task) => linkedIds.has(task.id))
      // Issue-less descendants carry no retention clock of their own, so they
      // only count as expired once their own stamps fall outside the window.
      && selected.every((task) => ownedIds.has(task.id) || taskExpired(task))
    return { issues: group, tasks: selected, safe }
  }

  try {
    for (const issue of issueStore.list()) {
      if (!issueStore.get(issue.id) || issue.pinned || !Number.isFinite(issue.updatedAt) || issue.updatedAt >= cutoff || protectedIds().has(issue.id)) continue
      const plan = planFor(issue.id)
      if (!plan.safe) continue
      const ids = new Set(plan.tasks.map((task) => task.id))
      const valid = () => {
        const current = planFor(issue.id)
        return current.safe && current.tasks.length === ids.size && current.tasks.every((task) => ids.has(task.id))
          && current.issues.length === plan.issues.length && current.issues.every((item) => plan.issues.some((prior) => prior.id === item.id))
      }
      // 报告副本 GC 挂线二（retention 级联）：删除前按计划内任务收齐主仓库根（worktree
      // 内外一致解析）；删除落定后副本随任务一并清掉，不留孤儿全文
      const copyRoots = new Set<string>()
      for (const task of plan.tasks) {
        if (task.worktree?.repoDir) copyRoots.add(task.worktree.repoDir)
        else if (task.workdir) {
          try {
            const root = await resolveRepositoryRoot(task.workdir)
            if (root) copyRoots.add(root)
          } catch { /* 非仓库目录无副本可清 */ }
        }
      }
      const deleted = await taskService.deleteTerminalCascade([...ids], deps.forget, valid)
      if (!deleted) continue
      // No await between task removal and projection removal: sync cannot
      // interleave and resurrect a partially purged Issue.
      for (const item of plan.issues) {
        report.deletedComments += issueStore.comments(item.id).length
        report.deletedRuns += issueStore.runs(item.id).length
        if (issueStore.deleteIssue(item.id)) report.deletedIssues++
      }
      deleteReportCopies([...copyRoots], deleted)
      if (deps.fallbackReportsDir) deleteFallbackReportCopies(deps.fallbackReportsDir, deleted)
      if (deps.reclaimWorktrees) {
        const deletedSet = new Set(deleted)
        const reclaimedTasks = plan.tasks.filter((task) => deletedSet.has(task.id))
        if (reclaimedTasks.length) {
          try { await deps.reclaimWorktrees(reclaimedTasks) }
          catch (error) { console.warn('[retention] Failed to reclaim expired worktrees', error) }
        }
      }
      report.deletedTasks += deleted.length
      for (const id of deleted) deps.onTaskDeleted?.(id)
      // 家族备注回收检查：收集被删组覆盖的 familyId（Issue 取 familyId ?? id，任务取落盘值），
      // 由消费方对剩余 Task/Issue 复核全清空后连带物理销毁该家族的备注库文件
      if (deps.onFamilyNotesPrune) {
        const candidateFamilies = new Set<string>()
        for (const item of plan.issues) {
          const familyId = typeof item.familyId === 'string' && item.familyId.trim() ? item.familyId.trim() : item.id
          if (familyId) candidateFamilies.add(familyId)
        }
        for (const task of plan.tasks) {
          const familyId = typeof task.familyId === 'string' ? task.familyId.trim() : ''
          if (familyId) candidateFamilies.add(familyId)
        }
        if (candidateFamilies.size) deps.onFamilyNotesPrune([...candidateFamilies])
      }
    }
    issueStore.sync(store.list())
    return report
  } finally {
    deps.eventLog.append({ ts: (deps.now ?? Date.now)(), kind: 'status', text: `保留清扫：清理 ${report.deletedIssues} 个 Issue、${report.deletedTasks} 个任务、${report.deletedComments} 条评论、${report.deletedRuns} 条运行记录`, data: { ...report, maxAgeDays } })
  }
}

export function startIssueRetention(deps: RetentionDeps, maxAgeDays = 30): () => void {
  let busy = false
  let stopped = false
  const tick = async () => {
    if (busy || stopped) return
    busy = true
    try { await sweepExpiredIssues(deps, maxAgeDays) }
    catch (error) {
      deps.eventLog.append({ ts: Date.now(), kind: 'status', text: `保留清扫失败：${String(error)}` })
    } finally { busy = false }
  }
  void tick()
  const timer = setInterval(() => void tick(), 24 * 60 * 60 * 1000)
  timer.unref()
  return () => { stopped = true; clearInterval(timer) }
}
