import { isDeepStrictEqual } from 'node:util'
import type { AttentionRequest, AttentionRunningAgent, AttentionState } from '../../shared/attention'
import { BACKEND_IDS } from '../../shared/backend-capabilities'
import { computeContextRatio } from '../../shared/context-usage'
import type { PublishedPermission } from '../../shared/permission-protocol'
import { RUNTIME_STAGE_META, type TaskRuntimeStatus, type TaskRuntimeUpdate } from '../../shared/runtime-status'
import type { Task } from '../../shared/types'
import { MarkDirector } from './mark-director'

type PendingPermission = { taskId: string; request: PublishedPermission }
type TaskView = {
  title: string
  runId?: string
  running?: AttentionRunningAgent
  runtimeRevision?: number
  failureOccurrence?: string
}

interface AttentionQueueOptions {
  pendingAll: () => PendingPermission[]
  onChange: (state: AttentionState) => void
  agentName?: (agentId: string) => string | undefined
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

function runningPhase(runtimeStatus: TaskRuntimeStatus): Pick<AttentionRunningAgent, 'phase' | 'action'> {
  const { phase } = runtimeStatus
  if (!Object.hasOwn(RUNTIME_STAGE_META, phase)) return { phase: undefined, action: undefined }
  // Runtime tool details use `name · arguments`. Only fixed action categories cross IPC.
  const name = phase === 'tool' ? runtimeStatus.detail?.split(' · ', 1)[0]?.toLowerCase() : undefined
  if (name) {
    if (/^(read|read_file)$/.test(name)) return { phase, action: 'read' }
    if (/^(glob|grep|search|search_files)$/.test(name)) return { phase, action: 'search' }
    if (/^(edit|write|edit_file|write_file|apply_patch)$/.test(name)) return { phase, action: 'edit' }
    if (/^(bash|shell|exec_command|run_command)$/.test(name)) return { phase, action: 'command' }
  }
  return { phase, action: undefined }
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
  private readonly running = new Map<string, AttentionRunningAgent>()
  private nextRunning = 0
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

  updateRuntime({ taskId, status, runtimeStatus }: TaskRuntimeUpdate): void {
    const task = this.tasks.get(taskId)
    if (this.disposed || !task?.running || status !== 'running' ||
        (runtimeStatus.runId !== undefined && runtimeStatus.runId !== task.runId) ||
        (runtimeStatus.revision ?? 0) < (task.runtimeRevision ?? 0)) return
    task.runtimeRevision = runtimeStatus.revision
    const next = runningPhase(runtimeStatus)
    if (task.running.phase === next.phase && task.running.action === next.action) return
    task.running = { ...task.running, ...next }
    this.running.set(taskId, task.running)
    this.rebuild()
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
    this.running.clear()
    this.permissions = []
    this.state = { running: 0, pending: [], failures: [] }
  }

  private deleteTask(taskId: string) {
    this.running.delete(taskId)
    this.tasks.delete(taskId)
    this.questions.delete(taskId)
    this.failures.delete(taskId)
  }

  private storeTask(task: Task): boolean {
    const { id, title, pendingQuestion } = task
    this.removedBeforeReset.delete(id)
    const previous = this.tasks.get(id)
    const sameRun = previous?.runId === task.runId ? previous : undefined
    let running: AttentionRunningAgent | undefined
    let runtimeRevision = sameRun?.runtimeRevision
    if (task.status === 'running' && task.meetingTaskRole !== 'container') {
      const configuredName = task.agentId && this.options.agentName?.(task.agentId)?.trim()
      const fallback = BACKEND_IDS.find(backend => backend === task.backend) ?? '助手'
      const name = configuredName && /^[\p{L}\p{N}_ ·-]{1,40}$/u.test(configuredName) ? configuredName : fallback
      running = {
        key: sameRun?.running?.key ?? ++this.nextRunning,
        name,
        phase: sameRun?.running?.phase,
        action: sameRun?.running?.action,
        contextRatio: computeContextRatio(task.contextUsage)
      }
      const runtime = task.runtimeStatus
      if (runtime && (runtime.runId === undefined || runtime.runId === task.runId) &&
          (runtime.revision ?? 0) >= (runtimeRevision ?? 0)) {
        Object.assign(running, runningPhase(runtime))
        runtimeRevision = runtime.revision
      }
      this.running.set(id, running)
    } else {
      this.running.delete(id)
    }

    let failureOccurrence = previous?.failureOccurrence
    let changed = previous?.title !== title || !isDeepStrictEqual(previous?.running, running)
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
    this.tasks.set(id, { title, runId: task.runId, running, runtimeRevision, failureOccurrence })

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
      running: this.running.size, pending,
      ...(this.running.size ? { runningAgents: [...this.running.values()] } : {}),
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
