import type { Issue, Task } from '../shared/types'
import type { TaskStore } from './store'
import type { IssueStore } from './issue-store'
import type { TaskService } from './task-service'
import type { EventLog } from './event-log'
import { getResumableIntegrationBranch, isLegacyMislabeledIntegrationBranch } from './git'
import { unconsumedDeliveryBranches } from './git/worktree-metadata'
import { findHandoffSuccessor } from './handoff'
import { isUnresolvedTransferredDelivery } from './delivery-handoff'
import { hasPendingRelayInput } from './relay-safety'
import { cleanupReportCopies, cleanupTaskRecords, pruneDeletedFamilies, reclaimDeletedWorktrees, resolveReportRoots, resolveTaskFamilies, type TaskCleanupDeps } from './task-cleanup'

const DAY = 86_400_000
const TERMINAL = new Set(['done', 'failed', 'cancelled'])

const taskIssueKey = (task: Task): string => task.issueId ?? `iss_${task.id}`

const findValidRelaySuccessor = (task: Task, allTasks: readonly Task[]): Task | undefined =>
  findHandoffSuccessor(allTasks, { id: task.id, issueId: taskIssueKey(task) })

const hasPendingIntegrationBranch = (integration: Task['integration']): boolean =>
  Boolean(integration && integration.mode !== 'dismissed' && integration.pendingBranches?.some((branch) => Boolean(branch?.trim())))

const isSettledIntegrationForBranch = (integration: Task['integration'], branch: string): boolean => {
  if (!integration) return false
  if (integration.mode === 'dismissed') {
    return !integration.branch || integration.branch === branch || !integration.branch.startsWith('agentdeck/')
  }
  return integration.mode === 'merged_to_base'
    && !isLegacyMislabeledIntegrationBranch(integration)
    && !hasPendingIntegrationBranch(integration)
}

const hasSettledRelayIntegrationSuccessor = (task: Task, branch: string, allTasks: readonly Task[]): boolean => {
  const seen = new Set<string>([task.id])
  let next = findValidRelaySuccessor(task, allTasks)
  while (next && !seen.has(next.id)) {
    seen.add(next.id)
    if (isSettledIntegrationForBranch(next.integration, branch)) return true
    next = findValidRelaySuccessor(next, allTasks)
  }
  return false
}

const hasUnresolvedIntegration = (task: Task, allTasks: readonly Task[]): boolean => {
  const integration = task.integration
  if (!integration || integration.mode === 'dismissed') return false
  if (hasPendingIntegrationBranch(integration)) return true
  if (integration.mode === 'fallback_dirty' || integration.mode === 'fallback_conflict' || integration.mode === 'failed') return true
  const resumableBranch = getResumableIntegrationBranch(integration)
  if (resumableBranch) return !hasSettledRelayIntegrationSuccessor(task, resumableBranch, allTasks)
  return false
}

// 未决交付来源与唯一恢复索引：本单记录上仍有 heldBranches（待人工决定去留）、未收口的
// deliveryCleanup（pinned/retained/failed）或未消费的审核来源（deliveryReview.sources /
// workspaceApplied / retryHeads）时不清退；他单仍以本单分支为未消费来源时，本单登记就是
// 该来源的唯一恢复索引，同样保留（与清扫 shouldKeepTaskWorktree 共用 unconsumedDeliveryBranches 口径）。
const hasUnresolvedDeliverySourceDeps = (task: Task, allTasks: readonly Task[]): boolean => {
  if (unconsumedDeliveryBranches(task).length > 0) return true
  const branch = task.worktree?.branch
  return !!branch && allTasks.some((other) => other.id !== task.id && unconsumedDeliveryBranches(other).includes(branch))
}

const hasUnresolvedRelayConclusion = (task: Task, allTasks: readonly Task[]): boolean => {
  const status = task.relayConclusion?.status
  if (status !== 'paused' && status !== 'blocked') return false
  return !findValidRelaySuccessor(task, allTasks)
}

// 接力或转接本身不能证明旧队员的报告已经送达。
const hasUndeliveredChildReport = (task: Task): boolean =>
  !!task.parentTaskId && task.status === 'done' && !task.deliveryHandoff && !task.delegateDeliveredAt
  && !task.council && !task.consult && !task.meetingId && !task.officeAgentId
  && (!!task.delegateSourceRunId || !!task.delegateOwnerRunId || task.investigation === true)

const hasUnresolvedTaskState = (task: Task, allTasks: readonly Task[]): boolean =>
  hasPendingRelayInput(task)
  || task.relayActions?.some(a => a.state === 'unknown' || a.state === 'inflight')
  // 旧版队员上报不再投递，停在排队的回执不能一直挡住清理
  || task.relayMessages?.some(m => m.action !== 'blocker' && m.action !== 'finding' && (!task.deliveryTransferToTaskId || m.action !== 'guide')
    && m.receipts.some(r => ['queued', 'sending', 'stopping', 'failed', 'stale'].includes(r.state)))
  || task.gitOperation !== undefined
  || isUnresolvedTransferredDelivery(task)
  || !!task.deliveryIntegrationNeedsReview
  || (!!task.relayProgress && ['active', 'blocked', 'paused'].includes(task.relayProgress.state) && !findValidRelaySuccessor(task, allTasks))
  || allTasks.some(c => (c.deliveryHandoff?.ownerTaskId === task.id || c.parentTaskId === task.id) && isUnresolvedTransferredDelivery(c))
  || task.worktree?.manualKeep === true
  || hasUnresolvedRelayConclusion(task, allTasks)
  || hasUnresolvedIntegration(task, allTasks)
  || hasUnresolvedDeliverySourceDeps(task, allTasks)
  || hasUndeliveredChildReport(task)

export interface RetentionDeps {
  store: TaskStore
  issueStore: IssueStore
  taskService: TaskService
  activeGoalIssueIds(): Set<string>
  activeMeetingIssueIds(): Set<string>
  forget(id: string): unknown
  eventLog: Pick<EventLog, 'append'>
  onTaskDeleted?(id: string): void
  /** 记录、报告副本、工作树、家族备注的清理依赖；省略时只删任务与 Issue */
  cleanup?: TaskCleanupDeps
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
    const byId = new Map(tasks.map((task) => [task.id, task]))
    const runTasks = new Map(issues.map((issue) => [issue.id, new Set(issueStore.runs(issue.id).map((run) => run.taskId))]))
    const belongs = (task: Task, issue: Issue) => task.issueId === issue.id || task.id === issue.taskId || (!task.issueId && issue.id === `iss_${task.id}`) || !!runTasks.get(issue.id)?.has(task.id)
    const selectedIssues = new Set([seed])
    const selectedTasks = new Set<string>()
    let changed = true
    while (changed) {
      const size = selectedIssues.size + selectedTasks.size
      for (const issue of issues) {
        if (selectedIssues.has(issue.id)) for (const task of tasks) if (belongs(task, issue)) selectedTasks.add(task.id)
      }
      for (const task of taskService.taskCascade([...selectedTasks])) selectedTasks.add(task.id)
      // Also expand upward along parentTaskId so an expired Issue-bearing child
      // can never be swept out from under a protected or unresolved ancestor.
      for (const id of [...selectedTasks]) {
        const parentId = byId.get(id)?.parentTaskId
        if (parentId && byId.has(parentId)) selectedTasks.add(parentId)
      }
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
      && selected.every((task) => !hasUnresolvedTaskState(task, tasks))
      // Explicitly linked: the group owns it, or it descends from an owned task
      // by parentTaskId. Also pins the plan to a cascade-closed set, so the
      // re-expansion inside deleteTerminalCascade cannot delete anything the
      // plan did not approve.
      && selected.every((task) => linkedIds.has(task.id))
      // Issue-less descendants carry no retention clock of their own, so they
      // only count as expired once their own stamps fall outside the window.
      && selected.every((task) => ownedIds.has(task.id) || taskExpired(task))
    return { issues: group, tasks: selected, allTasks: tasks, safe }
  }

  try {
    for (const issue of issueStore.list()) {
      if (!issueStore.get(issue.id) || issue.pinned || !Number.isFinite(issue.updatedAt) || issue.updatedAt >= cutoff || protectedIds().has(issue.id)) continue
      const plan = planFor(issue.id)
      if (!plan.safe) continue
      const ids = new Set(plan.tasks.map((task) => task.id))
      const valid = (currentTasks?: Task[]) => {
        const current = planFor(issue.id)
        if (
          !current.safe
          || current.tasks.length !== ids.size
          || !current.tasks.every((task) => ids.has(task.id))
          || current.issues.length !== plan.issues.length
          || !current.issues.every((item) => plan.issues.some((prior) => prior.id === item.id))
        ) {
          return false
        }
        if (!currentTasks) return true
        const byId = new Map(current.allTasks.map((task) => [task.id, task]))
        for (const task of currentTasks) byId.set(task.id, task)
        const mergedAll = [...byId.values()]
        return currentTasks.length === ids.size
          && currentTasks.every((task) => ids.has(task.id) && TERMINAL.has(task.status) && !hasUnresolvedTaskState(task, mergedAll))
      }
      // 仓库根与家族都要在删除前解析
      const reportRoots = deps.cleanup ? await resolveReportRoots(plan.tasks) : []
      const families = deps.cleanup
        ? [...plan.issues.map((item) => item.familyId?.trim() || item.id), ...resolveTaskFamilies(deps.cleanup, plan.tasks)]
        : []
      const deleted = await taskService.deleteTerminalCascade([...ids], deps.forget, valid)
      if (!deleted) continue
      // No await between task removal and projection removal: sync cannot
      // interleave and resurrect a partially purged Issue.
      for (const item of plan.issues) {
        report.deletedComments += issueStore.comments(item.id).length
        report.deletedRuns += issueStore.runs(item.id).length
        if (issueStore.deleteIssue(item.id)) report.deletedIssues++
      }
      if (deps.cleanup) {
        cleanupTaskRecords(deps.cleanup, deleted)
        cleanupReportCopies(deps.cleanup, deleted, reportRoots)
        const deletedSet = new Set(deleted)
        await reclaimDeletedWorktrees(deps.cleanup, plan.tasks.filter((task) => deletedSet.has(task.id)))
      }
      report.deletedTasks += deleted.length
      for (const id of deleted) deps.onTaskDeleted?.(id)
      if (deps.cleanup) pruneDeletedFamilies(deps.cleanup, families)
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
