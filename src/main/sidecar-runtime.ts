import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_SETTINGS, type AgentThinking, type AppSettings, type Issue, type RunTrigger, type Task } from '../shared/types'
import { parseAutoCompact } from '../shared/auto-compact'
import { isMemoryBudget, type MemoryBudget } from '../shared/memory-budget'
import { recoverTeamCollabIntents } from './team-collab/recovery'
import { TaskStore } from './store'
import { BackgroundTaskStore, reconcileBackgroundTasksOnStartup } from './background-task-store'
import { IssueStore } from './issue-store'
import { FamilyNoteStore } from './family-notes'
import { GoalStore } from './goal-store'
import { GoalController } from './goal-controller'
import { createHostMonitorManager, createStageRelayHandler, hostGoalPorts, hostRunnerOptions, registerHostBackends, type HostWiringPoint } from './host-assembly'
import { TaskService } from './task-service'
import type { TaskCreateInput } from './task-service'
import { TaskRunner } from './runner'
import type { MonitorManager } from './execution/monitor'
import type { AgentBackend } from './backends/types'
import type { IssueRelayChannels } from './issue-relay'
import { startProcessGuard } from './platform/process-guard'
import { appendDiagnostic } from './run-journal'

type SidecarAgent = { id: string; name: string; backend: string; role?: string; systemPrompt?: string; subordinates?: string[]; model?: string; presetId?: string; thinking?: AgentThinking; color?: string }

/** sidecar 已接的接线点；其余必须在下表声明原因，漏写或多写过不了 typecheck */
type SidecarWiring = 'attachTeam' | 'attachTaskService' | 'attachFamilyNotes' | 'attachContinue'

export const SIDECAR_UNSUPPORTED_WIRING: Record<Exclude<HostWiringPoint, SidecarWiring>, string> = {
  attachSharedDir: '不解析共享目录，避坑记忆、工作区开发规则与成员挂载的 MCP 不可用',
  attachFallbackReportsDir: '没有托管报告兜底目录，写不进仓库的报告副本不落盘',
  attachTeamEvolution: '名册只读，不支持团队自进化写回',
  attachInnerCouncil: '没有脑内会议服务',
  attachConsultService: '专项咨询需要界面倒计时确认，没有界面通道',
  attachBorrowService: '编外借调需要人工审批，没有界面通道',
  attachPresets: '不读取 API 预设，成员引用的连接覆盖不生效',
  attachTriage: '没有后台思考分诊器',
  attachConsult: '没有办公室会话注册表，无法解析咨询对象',
  attachInvestigate: '不开放只读调查',
  attachMeetingGuard: '没有会议控制器，无会议准入可查',
  attachMeetingsLookup: '没有会议控制器，会议成员家族经任务记录回溯',
  attachIssueOps: '审核裁决、评审记录与 Issue 评论口只在主进程装配',
  attachEmbeddedBrowser: '内置浏览器只在 Electron 主进程存在，sidecar 无窗口与 WebContentsView'
}

function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function loadSettings(userDataDir: string): AppSettings {
  const raw = readJson(path.join(userDataDir, 'settings.json'))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_SETTINGS }
  Reflect.deleteProperty(raw, 'maxHandoffChain')
  const settings = { ...DEFAULT_SETTINGS, ...(raw as Partial<AppSettings>) }
  if (settings.autoCompact !== undefined) settings.autoCompact = parseAutoCompact(settings.autoCompact, false)
  return settings
}

function loadAgents(userDataDir: string): SidecarAgent[] {
  const raw = readJson(path.join(userDataDir, 'agents.json'))
  if (!Array.isArray(raw)) return []
  return raw.flatMap((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return []
    const item = value as Partial<SidecarAgent>
    if (typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.backend !== 'string') return []
    return [{ ...item, id: item.id.trim(), name: item.name.trim(), backend: item.backend.trim() }]
  }).filter((agent) => agent.id && agent.name && agent.backend)
}

export interface GlobalBudgetSnapshot { version?: string; value: MemoryBudget | null }

/**
 * sidecar 按文件标识和修改时间缓存全局额度，识别同一时刻的原子替换。
 * 缺文件、无字段或坏数据都回退 null（自动），绝不抛错阻塞 CLI 启动。
 */
export function readGlobalMemoryBudget(userDataDir: string, previous?: GlobalBudgetSnapshot): GlobalBudgetSnapshot {
  const file = path.join(userDataDir, 'settings.json')
  let version: string
  try {
    const stat = fs.statSync(file, { bigint: true })
    version = `${stat.ino}:${stat.mtimeNs}:${stat.size}`
  } catch { return { value: null } }
  if (previous?.version === version) return previous
  const raw = readJson(file)
  const budget = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { memoryBudget?: unknown }).memoryBudget : undefined
  return { version, value: isMemoryBudget(budget) ? budget : null }
}

/**
 * Business-brain runtime owned by the sidecar process. Electron may retain its
 * compatibility runner while migration is in progress, but all sidecar RPC
 * task commands and projections use this instance and its durable stores.
 */
export class SidecarRuntime {
  readonly store: TaskStore
  readonly backgroundTaskStore: BackgroundTaskStore
  readonly issueStore: IssueStore
  readonly goalStore: GoalStore
  readonly taskService: TaskService
  /** Sidecar 宿主统一监测器（§2.3 一宿主一管理器；M2 仅对 child-task / dispatch-ack 交权，其余种类保持 off） */
  readonly monitorManager: MonitorManager
  readonly runner: TaskRunner
  readonly goalController: GoalController
  readonly agents: SidecarAgent[]
  readonly settings: AppSettings
  /** 家族临时备注库（与主进程 FamilyNoteStore 同构；userData/family-notes/*.json） */
  readonly familyNotes: FamilyNoteStore
  private budgetSnapshot?: GlobalBudgetSnapshot
  private started = false

  constructor(readonly userDataDir: string) {
    this.settings = loadSettings(userDataDir)
    this.agents = loadAgents(userDataDir)
    this.store = new TaskStore(userDataDir, { recoverRunning: false })
    this.store.recoverDeadGitOperations()
    this.backgroundTaskStore = new BackgroundTaskStore(userDataDir)
    this.issueStore = new IssueStore(userDataDir, {
      taskDocument: () => this.store.documentForProjection(),
      noteTaskIndexWritten: () => this.store.noteIndexWrittenExternally()
    })
    // A committed Task must keep the sidecar available while its Issue
    // projection retries. This also makes startup resilient to a transient
    // write/fsync/rename failure in the projection file.
    this.issueStore.syncEventually(this.store.list())
    const backends = new Map<string, AgentBackend>()
    registerHostBackends(backends, {
      zcodePaths: () => ({ nodePath: this.settings.nodePath, zcodePath: this.settings.zcodePath }),
      dshPaths: () => ({ dshPath: this.settings.dshPath }),
      dshCredentialsDir: () => this.userDataDir
    })
    this.taskService = new TaskService({ store: this.store, issueStore: this.issueStore, getAgent: (id) => this.agents.find((agent) => agent.id === id) })
    this.monitorManager = createHostMonitorManager('sidecar')
    // Sidecar does not receive desktop broadcasts. Read only when launching or preparing a follow-up.
    const readAutoCompact = () => loadSettings(userDataDir).autoCompact
    this.runner = new TaskRunner(this.store, backends, () => hostRunnerOptions(this.settings, readAutoCompact), (task) => this.onTaskChanged(task), {
      monitorManager: this.monitorManager,
      backgroundTaskStore: this.backgroundTaskStore,
      send: () => {},
      notify: () => {},
      onTaskEvent: (taskId, event) => this.goalController?.onTaskEvent(taskId, event)
    })
    // 追问、压缩等命令不经过 start()，因此在构造时登记；首个 CLI 启动时才拉起辅助进程
    startProcessGuard({
      onLimit: ({ label, taskId, pid, rootPid, scope, limits }) => appendDiagnostic(userDataDir, 'memory-limit', {
        host: 'sidecar', label, taskId, rootPid, pid, scope,
        processBytes: limits.processBytes, treeBytes: limits.treeBytes,
        hitGiB: (scope === 'process' ? limits.processBytes : limits.treeBytes) / 1024 ** 3,
        limits
      }),
      onPressure: (tight) => { if (!tight) this.runner.pumpScheduler() },
      onError: (message) => appendDiagnostic(userDataDir, 'guard-error', { host: 'sidecar', message })
    }, {
      lazy: true,
      // 新受管 CLI 启动时才取值：全局按 mtime 缓存读 settings.json（主进程保存后即可见），任务覆盖按 taskId 查本进程 store
      budgets: {
        global: () => (this.budgetSnapshot = readGlobalMemoryBudget(this.userDataDir, this.budgetSnapshot)).value,
        task: (taskId) => this.store.get(taskId)?.memoryBudget
      }
    })
    this.runner.attachTeam(() => this.agents)
    this.runner.attachTaskService(this.taskService)
    // 家族临时备注挂接（sidecar 没有会议控制器：脑内会议查表不挂，会议成员家族经任务记录回溯）
    this.familyNotes = new FamilyNoteStore(userDataDir)
    this.runner.attachFamilyNotes(this.familyNotes)
    this.goalController = new GoalController(this.goalStore = new GoalStore(userDataDir), {
      ...hostGoalPorts({ taskService: this.taskService, store: this.store, runner: this.runner, getAgents: () => this.agents, getSettings: () => this.settings })
    })
    this.runner.attachContinue(createStageRelayHandler({
      store: this.store,
      taskService: this.taskService,
      enqueueTask: (task) => this.runner.enqueue(task),
      // 调用时再取 onTaskChanged；sidecar 没有界面推送通道
      notifyTaskChanged: (task) => this.onTaskChanged(task),
      issueRelay: this.issueRelay
    }))
  }

  private get issueRelay(): IssueRelayChannels {
    return {
      addComment: (issueId, text, author) => this.issueStore.addComment(issueId, text, author ?? { type: 'agent', id: 'relay' }),
      appendEvent: (taskId, event) => this.store.appendEvent(taskId, event),
      pushEvent: (taskId, event) => this.runner.pushEvent(taskId, event)
    }
  }

  private onTaskChanged(task: Task) {
    this.issueStore.syncEventually(this.store.list())
    this.goalController.onTaskChanged(task)
  }

  /** Sidecar equivalent of issues:create: return an Issue-shaped view even if
   * its durable projection is temporarily unavailable. */
  createIssue(input: TaskCreateInput, trigger: RunTrigger = input.trigger ?? 'assignment'): Issue {
    const task = this.taskService.createTask(input, trigger)
    this.issueStore.syncTaskEventually(task)
    if (input.startNow !== false) this.runner.enqueue(task)
    return this.issueStore.issueForTask(task)
  }

  state() {
    // During the compatibility migration main may still create/update Tasks.
    // Before this runtime owns execution, refresh projections from the durable
    // files so state.sync never serves a stale in-memory snapshot.
    if (!this.started) this.refreshAfterTakeover()
    const issues = this.issueStore.list()
    const goals = this.goalController.list()
    return {
      tasks: this.store.list(),
      issues,
      runs: issues.flatMap((issue) => this.issueStore.runs(issue.id)),
      goals,
      checkpoints: goals.flatMap((goal) => this.goalController.checkpoints(goal.id)),
      specSnapshots: goals.flatMap((goal) => this.goalController.snapshots(goal.id)),
      specDecisions: goals.flatMap((goal) => this.goalController.decisions(goal.id)),
      specApprovals: goals.flatMap((goal) => this.goalStore.specApprovals(goal.id)),
      goalEvents: goals.flatMap((goal) => this.goalStore.events(goal.id))
    }
  }

  start() {
    if (this.started) return
    this.started = true
    for (const task of this.store.list()) if (task.status === 'queued' && !task.parked) this.runner.enqueue(task)
  }

  async reconcileTeamCollab() {
    await recoverTeamCollabIntents(this.store, task => this.onTaskChanged(task),
      (id, event) => this.runner.pushEvent(id, event))
  }

  /**
   * Adopt orphan runs. This is the single takeover entry point: the store
   * probes the recorded execution owner outside the lock and conditionally
   * commits the exact observed run, so only a provably dead owner is claimed
   * and a claim can happen exactly once. An alive or unreadable identity is
   * never taken over, and an expired lease is not death evidence.
   */
  takeoverRuns(ids?: readonly string[]): Task[] {
    this.store.recoverDeadGitOperations()
    const adopted = this.store.recoverDeadRuns('queued', ids)
    let reconciledOrphans = 0
    try {
      const deadRunIds = new Set(
        adopted.map((task) => task.runId).filter((runId): runId is string => typeof runId === 'string' && runId.length > 0)
      )
      const result = reconcileBackgroundTasksOnStartup({
        store: this.store,
        backgroundStore: this.backgroundTaskStore,
        ...(deadRunIds.size > 0 ? { deadRunIds } : {}),
        hostInstanceId: 'sidecar',
        pushEvent: (taskId, event) => this.runner.pushEvent(taskId, event),
        notifyTaskChanged: (task) => this.onTaskChanged(task)
      })
      reconciledOrphans = result.reconciledOrphaned.length
    } catch (error) {
      console.error('[SidecarRuntime] 后台任务启动对账失败（不阻断接管）', error)
    }
    if (adopted.length || reconciledOrphans > 0) this.refreshAfterTakeover()
    return adopted
  }

  refreshAfterTakeover() {
    this.store.reload()
    this.issueStore.syncEventually(this.store.list())
  }

  refreshIfIdle() {
    if (!this.started) this.refreshAfterTakeover()
  }

  async close() {
    await this.runner.shutdown()
    try { this.backgroundTaskStore.dispose() } catch {}
    try { this.store.flush() } finally { this.issueStore.close() }
  }
}
