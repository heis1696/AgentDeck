// 脑内会议、咨询、借调三个服务的建单与报告落盘装配（index.ts initMain 的对应段落搬迁）。
// taskService / runner 是 index.ts 会重新赋值的模块级变量：经取值函数在回调触发时读取；
// 只读家长判定由入口按最新 agents / store 计算后以函数注入。
import { buildFeedbackCopyMarkdown, formatReportTurnSuffix } from '../execution/feedback-store'
import type { BorrowServicePorts } from '../borrow-service'
import type { ConsultServicePorts } from '../consult-service'
import type { InnerCouncilServicePorts } from '../inner-council'
import type { TaskRunner } from '../runner'
import type { TaskService } from '../task-service'

type CouncilCreateTask = InnerCouncilServicePorts['createCouncilMemberTask']
type ConsultCreateTask = ConsultServicePorts['createConsultTask']
type BorrowCreateTask = BorrowServicePorts['createReadonlyTask']
type CouncilPersistCopy = NonNullable<InnerCouncilServicePorts['persistReportCopy']>
type ConsultPersistCopy = NonNullable<ConsultServicePorts['persistReportCopy']>
type BorrowPersistCopy = NonNullable<BorrowServicePorts['persistReportCopy']>

export interface CollabServicesDeps {
  /** 三个服务的建单统一走 TaskService.createTask（taskService 为 index.ts 模块级变量） */
  getTaskService: () => Pick<TaskService, 'createTask'>
  /** 报告落盘走 runner.persistFeedbackCopy（runner 为 index.ts 模块级变量） */
  getRunner: () => Pick<TaskRunner, 'persistFeedbackCopy'>
  /** 只读家长判定：源任务的父单领队是否 sharedWorkspace（按最新 agents / store 计算） */
  isReadOnlyParentOf: (childTaskId: string) => boolean
}

export function createCollabTaskWiring(deps: CollabServicesDeps): {
  createCouncilMemberTask: CouncilCreateTask
  createConsultTask: ConsultCreateTask
  createReadonlyTask: BorrowCreateTask
  persistCouncilReportCopy: CouncilPersistCopy
  persistConsultReportCopy: ConsultPersistCopy
  persistBorrowReportCopy: BorrowPersistCopy
} {
  const createCouncilMemberTask: CouncilCreateTask = (input) => deps.getTaskService().createTask({
    title: input.title,
    prompt: input.prompt,
    workdir: input.workdir,
    backend: input.backend,
    ...(input.thinking ? { thinking: input.thinking } : {}),
    ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
    ...(input.thinkingReason ? { thinkingReason: input.thinkingReason } : {}),
    parentTaskId: input.parentTaskId,
    ...(input.familyId ? { familyId: input.familyId } : {}),
    suppressIssue: input.suppressIssue,
    trigger: input.trigger,
    unavailableReason: input.unavailableReason,
    council: input.council
  }, 'meeting')
  const createConsultTask: ConsultCreateTask = (input) => deps.getTaskService().createTask({
    title: input.title,
    prompt: input.prompt,
    workdir: input.workdir,
    backend: input.backend,
    agentId: input.agentId,
    ...(input.thinking ? { thinking: input.thinking } : {}),
    ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
    ...(input.thinkingReason ? { thinkingReason: input.thinkingReason } : {}),
    parentTaskId: input.parentTaskId,
    ...(input.familyId ? { familyId: input.familyId } : {}),
    suppressIssue: input.suppressIssue,
    trigger: input.trigger,
    unavailableReason: input.unavailableReason,
    consult: input.consult
  }, 'meeting')
  const createReadonlyTask: BorrowCreateTask = (input) => deps.getTaskService().createTask({
    title: input.title,
    prompt: input.prompt,
    workdir: input.workdir,
    backend: input.backend,
    agentId: input.agentId,
    ...(input.thinking ? { thinking: input.thinking } : {}),
    ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
    ...(input.thinkingReason ? { thinkingReason: input.thinkingReason } : {}),
    parentTaskId: input.parentTaskId,
    ...(input.familyId ? { familyId: input.familyId } : {}),
    suppressIssue: input.suppressIssue,
    trigger: input.trigger,
    unavailableReason: input.unavailableReason,
    borrow: input.borrow
  }, 'assignment')
  const persistCouncilReportCopy: CouncilPersistCopy = (input) => deps.getRunner().persistFeedbackCopy({
    sourceTaskId: input.sourceTaskId,
    workdir: input.workdir,
    readOnlyWorkspace: deps.isReadOnlyParentOf(input.sourceTaskId),
    turnSuffix: formatReportTurnSuffix(input.round),
    markdown: buildFeedbackCopyMarkdown({
      kind: 'council',
      sourceTaskId: input.sourceTaskId,
      title: input.title,
      worker: input.worker,
      status: input.status,
      runId: input.runId,
      groupId: input.councilId,
      round: input.round,
      finishedAt: input.finishedAt,
      body: input.body
    })
  })
  const persistConsultReportCopy: ConsultPersistCopy = (input) => deps.getRunner().persistFeedbackCopy({
    sourceTaskId: input.sourceTaskId,
    workdir: input.workdir,
    readOnlyWorkspace: deps.isReadOnlyParentOf(input.sourceTaskId),
    turnSuffix: formatReportTurnSuffix(input.round),
    markdown: buildFeedbackCopyMarkdown({
      kind: 'consult',
      sourceTaskId: input.sourceTaskId,
      title: input.title,
      worker: input.worker,
      status: input.status,
      runId: input.runId,
      groupId: input.consultId,
      round: input.round,
      finishedAt: input.finishedAt,
      body: input.body
    })
  })
  const persistBorrowReportCopy: BorrowPersistCopy = (input) => deps.getRunner().persistFeedbackCopy({
    sourceTaskId: input.sourceTaskId,
    workdir: input.workdir,
    readOnlyWorkspace: deps.isReadOnlyParentOf(input.sourceTaskId),
    markdown: buildFeedbackCopyMarkdown({
      kind: 'borrow',
      sourceTaskId: input.sourceTaskId,
      title: input.title,
      worker: input.worker,
      status: input.status,
      runId: input.runId,
      groupId: input.borrowId,
      finishedAt: input.finishedAt,
      body: input.body
    })
  })
  return {
    createCouncilMemberTask,
    createConsultTask,
    createReadonlyTask,
    persistCouncilReportCopy,
    persistConsultReportCopy,
    persistBorrowReportCopy
  }
}
