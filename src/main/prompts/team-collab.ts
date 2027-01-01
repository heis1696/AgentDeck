// 联合攻坚角色提示。只对协作任务生效，普通任务不注入任何内容。
import type { Task } from '../../shared/types'

export type TeamCollabRole = 'coordinator' | 'captain' | 'worker'

export function teamCollabRoleOf(task: Pick<Task, 'teamCollab' | 'teamCollabRef' | 'parentTaskId'>): TeamCollabRole | undefined {
  if (task.teamCollab) return task.parentTaskId ? undefined : 'coordinator'
  return task.teamCollabRef?.role
}

const EXPLICIT_MERGE = '不论全局自动合入开关如何，每份交付都须先 `agentdeck_submit_review` 审核，再调用 `agentdeck_merge_reviewed` 显式合入。收尾不会代为合入。'

export function buildTeamCollabBlock(role: TeamCollabRole): string {
  if (role === 'coordinator') {
    return [
      '【联合攻坚·总协调】',
      '- 实时计划、进度、依赖与阻塞查 `agentdeck_context` 的 teamCollab。',
      '- 用 `agentdeck_team_plan` 提交或改版计划，expectedVersion 取当前 planVersion。有在途派单、已集成成果或待核对结果时不能改版。',
      '- 前置组集成后才派下游。派单省略 writeScope 即继承整组范围，含非法或超范围项会整单拒绝。',
      `- ${EXPLICIT_MERGE}未审、退回、失败的成果不进集成树。`,
      '- 组阻塞由你跨组处理：按 progress 的 blocker 用 `agentdeck_followup_worker` 追问，其他组可继续推进。',
      '- 全部组集成后，在托管集成树干净的 HEAD 上实际运行验证，再调用 `agentdeck_team_verify` 提交计划版本、完整提交号和实际验证记录。自己的改动限 coordinatorScope，派单和验证前调用 agentdeck_merge_reviewed 让宿主在托管树保存快照。不得自行提交、切分支或推送。主工作区由宿主交付，不要自行写入。'
    ].join('\n')
  }
  if (role === 'captain') {
    return [
      '【联合攻坚·协作队长】',
      '- 只做本组职责与 writeScope，只派本组普通队员。实时计划与依赖查 `agentdeck_context` 的 teamCollab。',
      `- ${EXPLICIT_MERGE}该工具同时保存你在授权范围内的本地改动，仅合入你本人的工作树，不写集成树或主工作区。组内还有未处置的交付时本组无法通过审核。`,
      '- 本组受阻调用 `agentdeck_team_block` 登记。它不会中途向总协调汇报，继续处理不受阻的工作，结束时在报告写明阻塞。'
    ].join('\n')
  }
  return [
    '【联合攻坚·队员】',
    '- 只在分配的写入范围内交付，不得继续派单。实时计划与依赖查 `agentdeck_context` 的 teamCollab。受阻时在报告写明。'
  ].join('\n')
}
