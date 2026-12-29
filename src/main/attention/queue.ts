import { isDeepStrictEqual } from 'node:util'
import type { AttentionRequest, AttentionState } from '../../shared/attention'
import type { PublishedPermission } from '../../shared/permission-protocol'
import type { Task } from '../../shared/types'
import { MarkDirector } from './mark-director'

type PendingPermission = { taskId: string; request: PublishedPermission }
type TaskView = { title: string; running: boolean; failureOccurrence?: string }

interface AttentionQueueOptions {
  pendingAll: () => PendingPermission[]
  onChange: (state: AttentionState) => void
  now?: () => number
  schedule?: (callback: () => void, delayMs: number) => () => void
}

const priority: Record<AttentionRequest['kind'], number> = { permission: 0, 'provider-question': 1, question: 1, plan: 2 }

function permissionKind(request: PublishedPermission): 'permission' | 'provider-question' | 'plan' {
  if (request.options.some(option => option.capability?.decision === 'answer')) return 'provider-question'
  if (request.options.some(option => option.capability?.decision === 'approve_plan')) return 'plan'
  return 'permission'
}

function scheduleTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs)
  timer.unref()
  return () => clearTimeout(timer)
}

export class AttentionQueue {
  private readonly tasks = new Map<string, TaskView>()
  private readonly removedBeforeReset = new Set<string>()
  private readonly questions = new Map<string, Extract<AttentionRequest, { kind: 'question' }>>()
  private readonly failures = new Map<string, AttentionState['failures'][number]>()
  private readonly director = new MarkDirector()
  private readonly now: () => number
  private readonly schedule: NonNullable<AttentionQueueOptions['schedule']>
  private permissions: PendingPermission[] = []
  private state: AttentionState = { running: 0, pending: [], failures: [] }
  private running = 0
  private nextFailure = 0
  private cancelTimer?: () => void
  private timerAt = Infinity
  private initialized = false
  private disposed = false

  constructor(private readonly options: AttentionQueueOptions) {
    this.now = options.now ?? Date.now
    this.schedule = options.schedule ?? scheduleTimer
  }

  reset(tasks: readonly Task[]): void {
    if (this.disposed) return
    this.initialized = true
    this.removedBeforeReset.clear()
    const ids = new Set(tasks.map(task => task.id))
    for (const id of this.tasks.keys()) {
      if (!ids.has(id)) this.deleteTask(id)
    }
    for (const task of tasks) this.storeTask(task)
    this.permissionsChanged()
  }

  update(task: Task): void {
    if (!this.disposed && this.storeTask(task)) this.rebuild()
  }

  remove(taskId: string): void {
    if (this.disposed) return
    if (!this.initialized) this.removedBeforeReset.add(taskId)
    this.deleteTask(taskId)
    this.permissions = this.permissions.filter(entry => entry.taskId !== taskId)
    this.rebuild()
  }

  permissionsChanged(): void {
    if (this.disposed) return
    this.permissions = this.options.pendingAll()
    this.rebuild()
  }

  snapshot(): AttentionState {
    this.permissionsChanged()
    return structuredClone(this.state)
  }

  markSeen(key: string): void {
    if (this.disposed) return
    const failure = this.state.failures.find(item => item.key === key)
    if (!failure) return
    this.failures.delete(failure.taskId)
    this.rebuild()
  }

  dispose(): void {
    this.disposed = true
    this.cancelTimer?.()
    this.cancelTimer = undefined
    this.tasks.clear()
    this.removedBeforeReset.clear()
    this.questions.clear()
    this.failures.clear()
    this.permissions = []
    this.state = { running: 0, pending: [], failures: [] }
  }

  private deleteTask(taskId: string) {
    if (this.tasks.get(taskId)?.running) this.running--
    this.tasks.delete(taskId)
    this.questions.delete(taskId)
    this.failures.delete(taskId)
  }

  private storeTask(task: Task): boolean {
    const { id, title, pendingQuestion } = task
    this.removedBeforeReset.delete(id)
    const previous = this.tasks.get(id)
    const running = task.status === 'running' && task.meetingTaskRole !== 'container'
    this.running += Number(running) - Number(previous?.running ?? false)

    let failureOccurrence = previous?.failureOccurrence
    let changed = previous?.title !== title || previous?.running !== running
    if (task.status === 'failed') {
      // Run identity and persisted timing survive unrelated task pushes and title edits.
      const occurrence = JSON.stringify([task.runId, task.attempt ?? 0, task.startedAt, task.endedAt])
      if (occurrence !== failureOccurrence) {
        failureOccurrence = occurrence
        this.failures.set(id, {
          key: `failure:${++this.nextFailure}`, taskId: id, title,
          createdAt: task.endedAt ?? task.startedAt ?? task.createdAt
        })
        changed = true
      }
    }
    const failure = this.failures.get(id)
    if (failure && failure.title !== title) this.failures.set(id, { ...failure, title })
    this.tasks.set(id, { title, running, failureOccurrence })

    const question = pendingQuestion?.status === 'pending' ? {
      key: `question:${JSON.stringify([id, pendingQuestion.questionId])}`,
      kind: 'question' as const, taskId: id, title, createdAt: pendingQuestion.createdAt,
      question: pendingQuestion, disabled: task.status === 'running'
    } : undefined
    if (isDeepStrictEqual(this.questions.get(id), question)) return changed
    if (question) this.questions.set(id, structuredClone(question))
    else this.questions.delete(id)
    return true
  }

  private rebuild() {
    const now = this.now()
    const pending: AttentionRequest[] = []
    let expiresAt = Infinity
    for (const { taskId, request } of this.permissions) {
      const task = this.tasks.get(taskId)
      if ((!task && (this.initialized || this.removedBeforeReset.has(taskId))) || request.resolution || request.expiresAt <= now) continue
      expiresAt = Math.min(expiresAt, request.expiresAt)
      pending.push({
        key: `permission:${request.brokerId}`, taskId, title: task?.title ?? taskId,
        kind: permissionKind(request), createdAt: request.requestedAt, request
      })
    }
    pending.push(...this.questions.values())
    pending.sort((a, b) => priority[a.kind] - priority[b.kind] || a.createdAt - b.createdAt)
    const { featuredKey, nextAt } = this.director.update(now, pending[0]?.key, new Set(pending.map(item => item.key)))
    this.wakeAt(Math.min(expiresAt, nextAt), now)
    const next: AttentionState = {
      running: this.running, pending,
      failures: [...this.failures.values()].sort((a, b) => a.createdAt - b.createdAt),
      ...(featuredKey !== undefined ? { featuredKey } : {})
    }
    if (isDeepStrictEqual(this.state, next)) return
    this.state = next
    this.options.onChange(structuredClone(next))
  }

  private wakeAt(at: number, now: number) {
    if (this.timerAt === at) return
    this.cancelTimer?.()
    this.cancelTimer = undefined
    this.timerAt = at
    if (!Number.isFinite(at)) return
    this.cancelTimer = this.schedule(() => {
      this.timerAt = Infinity
      this.cancelTimer = undefined
      this.permissionsChanged()
    }, Math.min(at - now, 2 ** 31 - 1))
  }
}
