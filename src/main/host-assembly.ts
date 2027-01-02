// 两个宿主（Electron 主进程 index.ts、sidecar-runtime.ts）共用的装配。只放两边相同的接线；
// 宿主独有的字段与端口由各自追加，这里补默认值会改变 sidecar 行为。
import { DEFAULT_SETTINGS, type AgentThinking, type AppSettings, type Task } from '../shared/types'
import { WORKSPACE_RULES_INJECT_MAX_CHARS } from '../shared/workspace-rules'
import type { TaskStore } from './store'
import type { TaskService } from './task-service'
import type { ContinueHandler, TaskRunner } from './runner'
import type { GoalControllerOptions } from './goal-controller'
import { MonitorManager, createSystemMonitorClock } from './execution/monitor'
import { prepareManualTaskStart } from './handoff'
import { relayIssueCommentOrEvent, type IssueRelayChannels } from './issue-relay'
import type { AgentBackend } from './backends/types'
import { createAgyBackend } from './backends/agy'
import { createClaudeBackend } from './backends/claude'
import { createCodexBackend } from './backends/codex'
import { createDshBackend } from './backends/dsh'
import { resolveDshCredentialsBridge } from './backends/dsh-credentials'
import { createOpencodeBackend } from './backends/opencode'
import { createPiBackend } from './backends/pi'
import { createWorkbuddyBackend } from './backends/workbuddy'
import { createZcodeBackend } from './backends/zcode'

/** TaskRunner 的全部接线点；宿主未接的项须显式声明（见 sidecar-runtime.ts） */
export const HOST_WIRING_POINTS = [
  'attachTeam',
  'attachSharedDir',
  'attachFallbackReportsDir',
  'attachTeamEvolution',
  'attachInnerCouncil',
  'attachConsultService',
  'attachBorrowService',
  'attachPresets',
  'attachTriage',
  'attachContinue',
  'attachConsult',
  'attachInvestigate',
  'attachMeetingGuard',
  'attachFamilyNotes',
  'attachMeetingsLookup',
  'attachTaskService',
  'attachIssueOps',
  'attachEmbeddedBrowser'
] as const satisfies readonly (keyof TaskRunner)[]

export type HostWiringPoint = (typeof HOST_WIRING_POINTS)[number]

/** 同一接线点的别名方法，不单独计项 */
export const HOST_WIRING_ALIASES = { attachTaskCreator: 'attachTaskService' } as const satisfies Partial<Record<keyof TaskRunner, HostWiringPoint>>

/** 一宿主一监测器 */
export function createHostMonitorManager(hostInstanceId: string): MonitorManager {
  return new MonitorManager({
    clock: createSystemMonitorClock(),
    hostInstanceId,
    mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce', 'worktree-build': 'enforce' } }
  })
}

/** 写入调用方已有的 Map（其引用已被别处持有）；返回 zcode 后端供主进程 IPC 单独使用 */
export function registerHostBackends(backends: Map<string, AgentBackend>, sources: {
  zcodePaths: () => { nodePath: string; zcodePath: string }
  dshPaths: () => { dshPath: string }
  dshCredentialsDir: () => string
}): AgentBackend {
  const zcode = createZcodeBackend(sources.zcodePaths)
  backends.set(zcode.id, zcode)
  backends.set('claude', createClaudeBackend())
  backends.set('codex', createCodexBackend())
  backends.set('opencode', createOpencodeBackend())
  // 凭证桥接的老格式投影含密钥，落应用数据目录（不进可入库同步的共享目录）
  backends.set('dsh', createDshBackend(
    sources.dshPaths,
    () => resolveDshCredentialsBridge({ dir: sources.dshCredentialsDir() })
  ))
  backends.set('agy', createAgyBackend())
  backends.set('pi', createPiBackend())
  backends.set('workbuddy', createWorkbuddyBackend())
  return zcode
}

/** 两个宿主都传给 TaskRunner 的设置字段；须在选项取值函数内调用，才能读到最新设置 */
export function hostRunnerOptions(settings: AppSettings, readAutoCompact = () => settings.autoCompact) {
  return {
    concurrency: settings.concurrency,
    mode: settings.mode,
    codexControlled: settings.codexControlled === true,
    get autoCompact() { return readAutoCompact() },
    notify: settings.notifyOnDone,
    workerConcurrency: settings.workerConcurrency,
    turnIdleTimeoutMs: settings.turnIdleTimeoutMs,
    permissionTimeoutMs: settings.permissionTimeoutMs,
    maxRetryAttempts: settings.maxRetryAttempts,
    retryBackoffMs: settings.retryBackoffMs,
    delegateMaxRounds: settings.delegateMaxRounds,
    delegateMaxTotalRounds: settings.delegateMaxTotalRounds,
    delegateMaxDepth: settings.delegateMaxDepth,
    doomLoopThreshold: settings.doomLoopThreshold,
    autoMergeToBase: settings.autoMergeToBase ?? DEFAULT_SETTINGS.autoMergeToBase,
    rulesInjectMaxChars: settings.rulesInjectMaxChars ?? WORKSPACE_RULES_INJECT_MAX_CHARS
  }
}

/** 阶段接力（<continue>）：同一 Issue 上创建后继执行——新会话硬切，简报为唯一携带物 */
export function createStageRelayHandler(deps: {
  store: Pick<TaskStore, 'get'>
  taskService: Pick<TaskService, 'resolveHandoffTask'>
  enqueueTask: (task: Task) => void
  notifyTaskChanged: (task: Task) => void
  issueRelay: IssueRelayChannels
}): (input: Parameters<ContinueHandler>[0]) => Task | null {
  return (input) => {
    const { sourceTaskId } = input
    const source = deps.store.get(sourceTaskId)
    if (!source) return null
    const resolved = deps.taskService.resolveHandoffTask(input)
    if (!resolved) return null
    const { task, created } = resolved
    if (!created) {
      deps.notifyTaskChanged(task)
      return task
    }
    if (!task.parked && task.status === 'queued') deps.enqueueTask(task)
    else {
      deps.notifyTaskChanged(task)
      // 停放的后继对用户是隐形的（调度泵与重启对账都跳过 parked）——落一条 Issue 评论
      // 把"等你启动"喊到用户看得到的地方，只在新建时追加。
      if (task.parked && task.issueId) {
        const label = task.relayMode === 'context' ? '同阶段续做' : '阶段接力'
        const firstLine = task.prompt.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? task.title
        // 停放通知走统一中继：评论未送达（Issue 不存在）降级为后继任务事件留痕
        relayIssueCommentOrEvent(deps.issueRelay, {
          issueId: task.issueId,
          taskId: task.id,
          comment: `⏸ ${label}已备好：${firstLine.slice(0, 80)}——新会话在等你启动（打开该 Issue 的最新执行，点「▶ 启动」）`,
          fallbackEventText: `⚠ 停放通知未送达（Issue 不存在）：${label}已备好，等用户启动`,
          author: { type: 'agent', id: source.agentId ?? 'relay' }
        })
      }
    }
    return task
  }
}

/** GoalController 两个宿主相同的端口 */
export function hostGoalPorts(deps: {
  taskService: Pick<TaskService, 'createTask'>
  store: Pick<TaskStore, 'get' | 'updateIf' | 'list'>
  runner: Pick<TaskRunner, 'enqueue' | 'cancel' | 'followUp'>
  getAgents: () => readonly { id: string; thinking?: AgentThinking }[]
  getSettings: () => Pick<AppSettings, 'maxRetryAttempts'>
}): Pick<GoalControllerOptions, 'createTask' | 'enqueueTask' | 'startTask' | 'cancelTask' | 'listTasks' | 'continueTask' | 'isAutoThinking' | 'maxRetryAttempts'> {
  const { taskService, store, runner } = deps
  return {
    createTask: (input) => taskService.createTask({
      title: input.title,
      prompt: input.prompt,
      workdir: input.workdir,
      backend: input.backend,
      agentId: input.agentId,
      ...(input.thinking ? { thinking: input.thinking } : {}),
      ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
      ...(input.thinkingReason ? { thinkingReason: input.thinkingReason } : {}),
      issueId: input.issueId,
      goalId: input.goalId,
      phaseIndex: input.phaseIndex,
      dedupeKey: input.dedupeKey,
      startNow: input.startNow
    }, input.trigger),
    enqueueTask: (task) => runner.enqueue(task),
    startTask: (task) => prepareManualTaskStart(store, task.id) ?? store.get(task.id) ?? task,
    cancelTask: (taskId) => runner.cancel(taskId),
    listTasks: () => store.list(),
    continueTask: (taskId, content, opts) => runner.followUp(taskId, content, opts ? {
      ...(opts.thinking ? { thinking: opts.thinking } : {}),
      ...(opts.thinkingSource ? { thinkingSource: opts.thinkingSource } : {}),
      ...(opts.thinkingReason ? { thinkingReason: opts.thinkingReason } : {})
    } : undefined),
    isAutoThinking: (agentId) => !!agentId && deps.getAgents().find((agent) => agent.id === agentId)?.thinking === 'auto',
    maxRetryAttempts: () => deps.getSettings().maxRetryAttempts
  }
}
