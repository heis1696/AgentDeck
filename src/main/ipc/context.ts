import type { BrowserWindow } from 'electron'
import type { Agent } from '../agents'
import type { ApiPreset } from '../presets'
import type { AgentGroup, TaskCreateInput } from '../../shared/contracts'
import type { AutomationStore } from '../automation-store'
import type { GoalController } from '../goal-controller'
import type { MeetingController } from '../meeting-controller'
import type { IssueStore } from '../issue-store'
import type { TaskRunner } from '../runner'
import type { TaskStore } from '../store'
import type { CreateTaskInput } from '../task-service'
import type { AgentBackend } from '../backends/types'
import type { AgentThinking, AppSettings, AutomationDryRunResult, AutomationRunRecord, RunTrigger, Task } from '../../shared/types'
import type { SidecarManager } from '../sidecar'
import type { HotUpdater } from '../hot/updater'
import type { TriageBroker } from '../thinking-triage'
import type { SubscriptionManager } from '../subscriptions'
import type { AgyAccountManager } from '../backends/agy-account'
import type { QuotaWidgetController } from '../quota-widget'
import type { AgentRevisionStore, TeamEvolutionService, WorkerReviewStore } from '../team-evolution'
import type { InnerCouncilService } from '../inner-council'
import type { ConsultService } from '../consult-service'
import type { BorrowService } from '../borrow-service'
import type { FamilyNoteStore } from '../family-notes'
import type { GitWorkbenchService } from '../git-ui'
import type { PreviewStaticServer } from '../preview-server'
import type { DevServerManager } from '../dev-server-manager'

export type { CreateTaskInput } from '../task-service'

export interface IpcContext {
  getWindow: () => BrowserWindow | null
  get settings(): AppSettings
  setSettings: (settings: AppSettings) => void
  /** 共享目录实际路径：settings.sharedDir 非空用之，否则 home 下默认（skills IPC 全部经它取路径） */
  get sharedDir(): string
  readonly store: TaskStore
  readonly runner: TaskRunner
  readonly issueStore: IssueStore
  readonly goalController: GoalController
  readonly meetingController: MeetingController
  readonly automationStore: AutomationStore
  readonly backends: Map<string, AgentBackend>
  readonly zcode: AgentBackend
  /** Optional business-brain sidecar. Legacy/test contexts may omit it. */
  readonly sidecar?: SidecarManager
  /** Optional triage broker for dynamic thinking assessment cancellation on shutdown. */
  readonly triageBroker?: TriageBroker
  /** Optional subscription/OAuth credential manager (usage quota & API preset probe). */
  readonly subscriptions?: SubscriptionManager
  /** Optional agy CLI account switch manager (agy-account:* IPC; tests may inject a fake). */
  readonly agyAccounts?: AgyAccountManager
  /** Optional desktop quota widget controller (quota-widget:* IPC; tests may inject a fake). */
  readonly quotaWidget?: QuotaWidgetController
  readonly checkAttentionSender?: (event: Electron.IpcMainInvokeEvent) => void
  readonly onTaskDeleted?: (id: string) => void
  /** Optional team-evolution stores & service (worker reviews, agent revisions, clone/tune/rollback). */
  readonly workerReviewStore?: WorkerReviewStore
  readonly agentRevisionStore?: AgentRevisionStore
  readonly teamEvolution?: TeamEvolutionService
  readonly broadcastAgents?: (agents: Agent[]) => void
  /** Optional inner-council orchestrator (transparent read-only multi-voice sessions). */
  readonly innerCouncil?: InnerCouncilService
  /** Optional 1v1 specialist consult orchestrator (explicit Agent.consultants + confirm countdown + read-only child tasks). */
  readonly consultService?: ConsultService
  /** Optional borrow-worker manual approval orchestrator (cross-roster readonly/edit requests). */
  readonly borrowService?: BorrowService
  /** Optional family-notes store (family-notes:* IPC；轻量 IPC fixture 可省略) */
  readonly familyNoteStore?: FamilyNoteStore
  readonly gitWorkbench?: GitWorkbenchService
  readonly previewServer?: PreviewStaticServer
  readonly devServerManager?: DevServerManager
  /** 浏览器的独立内核窗口（private-browser:* IPC；轻量 fixture 可省略） */
  readonly privateBrowser?: import('../browser/external/service').ExternalBrowserService
  /** 浏览器（private-tabs:* IPC；轻量 fixture 可省略） */
  readonly privateTabs?: import('../browser/embedded/tabs').EmbeddedBrowserService
  /** 记录用户通过原生目录选择框（dialog:pick-dir）显式授权的工作区路径，供 Git 工作台免重复确认访问 */
  readonly rememberPickedWorkspace?: (dir: string) => void | Promise<void>
  /** 家族备注库物理回收后的删除广播（tasks:delete/retention 清空家族时触发） */
  readonly onFamilyNotesDeleted?: (familyId: string) => void
  /** 非 Git / 只读 / 不可写工作区的托管报告副本兜底目录（userData/reports，供删单回收） */
  readonly fallbackReportsDir?: string
  /** 可选 userData 目录覆盖（供 issues:last-open-* 等持久化单测注入；生产态回退 app.getPath('userData')） */
  readonly userDataDir?: string
  /** 免安装热更（updates:* IPC 背后的状态机） */
  readonly updates: HotUpdater
  get agents(): Agent[]
  set agents(value: Agent[])
  get presets(): ApiPreset[]
  set presets(value: ApiPreset[])
  /** Agent 自定义分组（agents:groups-* IPC；缺省 = 分组能力未启用，现有测试 fixture 可省略） */
  agentGroups?: AgentGroup[]
  /** 分组保存/级联清理后的渲染层广播（'agents:groups-updated'） */
  readonly broadcastAgentGroups?: (groups: AgentGroup[]) => void
  createTask: (input: CreateTaskInput, trigger?: RunTrigger) => Task
  createTeamCollabTask: (input: TaskCreateInput) => Promise<Task>
  runAutomation: (id: string) => Task | null
  listAutomationRuns?: (automationId?: string, limit?: number) => AutomationRunRecord[]
  dryRunAutomation?: (id: string) => Promise<AutomationDryRunResult>
  runPlaybook?: (id: string, input?: { workdir?: string; variables?: Record<string, string>; agentId?: string; thinking?: AgentThinking }) => Promise<{ ok: boolean; error?: string; task?: Task; run?: AutomationRunRecord }>
  publishIssueUpdate: (task: Task | null) => void
}
