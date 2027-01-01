// 联合攻坚 MCP 动作：计划提交/改版、本组阻塞、最终验证记录，以及只读视图。
// 根状态是并发共享数据：一律在事务内从最新记录条件更新，异步核验后复查再写。
import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import type { TeamCollab, TeamCollabProgress } from '../../shared/team-collab'
import { reviseTeamCollabPlan } from '../../shared/team-collab-plan'
import type { Task } from '../../shared/types'
import { runCondition, type RunClaim } from '../execution/identity'
import { teamCollabRoleOf, type TeamCollabRole } from '../prompts/team-collab'
import { sameExecutionOwner, type TaskExpectation, type TaskStore, type TaskTransaction } from '../store'
import { checkTeamCollabHead } from './evidence'

export const TEAM_COLLAB_BLOCKER_MAX_CHARS = 2000
export const TEAM_COLLAB_EVIDENCE_MAX_CHARS = 8000

export type TeamCollabActionResult =
  | { ok: true; planVersion: number; status: TeamCollab['status'] }
  | { ok: false; error: string }

export interface TeamCollabActions {
  readonly role: Exclude<TeamCollabRole, 'worker'>
  plan(input: { expectedVersion: number; plan: unknown }): Promise<TeamCollabActionResult>
  block(input: { planVersion: number; blocker: string }): Promise<TeamCollabActionResult>
  verify(input: { planVersion: number; sha: string; evidence: string }): Promise<TeamCollabActionResult>
}

export interface TeamCollabActionPorts {
  readonly store: Pick<TaskStore, 'get' | 'list' | 'transaction'>
  pushTask(taskId: string): void
  note(taskId: string, text: string, expected?: TaskExpectation): void
  isCurrentRun(claim: RunClaim): boolean
  hasPendingSpawns(taskId: string): boolean
}

function ownsRun(task: Task | undefined, claim: RunClaim): task is Task {
  return !!task && task.status === 'running' && task.runId === claim.runId
    && sameExecutionOwner(task.executionOwner, claim.owner)
}

const inFlight = (rootId: string, tasks: readonly Task[]) => tasks.filter(task =>
  task.teamCollabRef?.rootTaskId === rootId && (task.status === 'queued' || task.status === 'running'))

/** 协作树的执行指纹：异步核验期间任何派单、状态或运行变化都使本次结论作废。 */
const fingerprint = (root: Task, tasks: readonly Task[]) => JSON.stringify([
  root.runId, root.teamCollab,
  tasks.filter(task => task.teamCollabRef?.rootTaskId === root.id)
    .map(task => [task.id, task.status, task.runId, task.parentTaskId, task.teamCollabRef?.planVersion])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
])

export function createTeamCollabActions(
  ports: TeamCollabActionPorts,
  run: { taskId: string; claim: RunClaim; role: TeamCollabActions['role'] }
): TeamCollabActions {
  const { taskId, claim, role } = run

  const attempt = async (action: () => TeamCollabActionResult | Promise<TeamCollabActionResult>): Promise<TeamCollabActionResult> => {
    if (!ports.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
    try {
      return await action()
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  const coordinatorRoot = (source: Pick<TaskTransaction, 'get'>) => {
    const root = source.get(taskId)
    if (role !== 'coordinator' || !ownsRun(root, claim) || root.parentTaskId || !root.teamCollab) {
      throw new Error('仅当前运行的总协调可执行此操作')
    }
    return { root, state: root.teamCollab }
  }

  const assertPlanVersion = (state: TeamCollab, planVersion: number) => {
    if (planVersion !== state.planVersion) throw new Error(`计划版本已过期，当前为 ${state.planVersion}，提交依据为 ${planVersion}`)
  }

  const assertSettled = (tasks: readonly Task[]) => {
    const busy = inFlight(taskId, tasks)
    if (busy.length || ports.hasPendingSpawns(taskId)) {
      throw new Error(`仍有在途或待处理的派单${busy.length ? `（${busy.slice(0, 5).map(task => task.id).join('、')}）` : ''}`)
    }
  }

  const publish = (rootId: string, text: string) => {
    ports.note(rootId, text)
    ports.pushTask(rootId)
  }

  return {
    role,
    plan: ({ expectedVersion, plan }) => attempt(() => {
      const next = ports.store.transaction(tx => {
        const { state } = coordinatorRoot(tx)
        assertSettled(tx.list())
        const revised = reviseTeamCollabPlan(state, plan, expectedVersion, process.platform)
        if (!tx.update(taskId, { teamCollab: revised }, runCondition(claim))) throw new Error('计划未保存，运行已失效')
        return revised
      })
      publish(taskId, `联合攻坚计划已更新至 v${next.planVersion}`)
      return { ok: true, planVersion: next.planVersion, status: next.status }
    }),

    block: ({ planVersion, blocker }) => attempt(() => {
      const text = blocker.trim()
      if (!text || text.length > TEAM_COLLAB_BLOCKER_MAX_CHARS) {
        throw new Error(`blocker 须为非空说明，最多 ${TEAM_COLLAB_BLOCKER_MAX_CHARS} 字`)
      }
      const saved = ports.store.transaction(tx => {
        const caller = tx.get(taskId)
        const ref = caller?.teamCollabRef
        const root = ref && tx.get(ref.rootTaskId)
        const state = root?.teamCollab
        if (role !== 'captain' || !ownsRun(caller, claim) || ref?.role !== 'captain' || !root || !state
          || root.parentTaskId || caller.parentTaskId !== root.id || ref.groupId !== caller.agentId
          || !state.captainIds.includes(ref.groupId) || !root.runId || effectiveDelegateOwner(caller) !== root.runId) {
          throw new Error('仅当前运行的协作队长可登记本组阻塞')
        }
        assertPlanVersion(state, planVersion)
        assertPlanVersion(state, ref.planVersion)
        if (state.status !== 'active' && state.status !== 'blocked') throw new Error(`当前计划状态 ${state.status} 不接受阻塞登记`)
        const progress = state.groups.find(group => group.groupId === ref.groupId)
        if (!progress || progress.status === 'integrated' || (progress.taskId && progress.taskId !== caller.id)) {
          throw new Error('本组进度已集成或归属其他子单，不能登记阻塞')
        }
        const blocked: TeamCollabProgress = { ...progress, status: 'blocked', blocker: text, taskId: caller.id, runId: claim.runId }
        const groups = state.groups.map(group => group.groupId === ref.groupId ? blocked : group)
        if (!tx.update(root.id, { teamCollab: { ...state, groups } })) throw new Error('阻塞未保存')
        return { rootId: root.id, groupId: ref.groupId, status: state.status }
      })
      publish(saved.rootId, `联合攻坚组 ${saved.groupId} 阻塞：${text}`)
      return { ok: true, planVersion, status: saved.status }
    }),

    verify: ({ planVersion, sha, evidence }) => attempt(async () => {
      const record = evidence.trim()
      if (!record || record.length > TEAM_COLLAB_EVIDENCE_MAX_CHARS) {
        throw new Error(`evidence 须为非空的实际验证记录，最多 ${TEAM_COLLAB_EVIDENCE_MAX_CHARS} 字`)
      }
      const { root, state } = coordinatorRoot(ports.store)
      assertPlanVersion(state, planVersion)
      const tasks = ports.store.list()
      assertSettled(tasks)
      const snapshot = fingerprint(root, tasks)
      await checkTeamCollabHead(root, tasks, sha)
      if (!ports.isCurrentRun(claim)) throw new Error('核验期间运行已失效')
      ports.store.transaction(tx => {
        const latest = coordinatorRoot(tx)
        const current = tx.list()
        assertSettled(current)
        if (fingerprint(latest.root, current) !== snapshot) throw new Error('核验期间计划、进度或子单已变化，请重新验证')
        const verification = { planVersion, runId: claim.runId, sha, evidence: record }
        if (!tx.update(taskId, { teamCollab: { ...latest.state, verification, status: 'ready' } }, runCondition(claim))) {
          throw new Error('验证结果未保存，运行已失效')
        }
      })
      publish(taskId, `联合攻坚最终验证已记录（v${planVersion}，${sha.slice(0, 12)}），等待宿主交付`)
      return { ok: true, planVersion, status: 'ready' }
    })
  }
}

/** agentdeck_context 的实时只读视图；普通任务返回 undefined。 */
export function buildTeamCollabView(task: Task, getTask: (id: string) => Task | undefined) {
  const role = teamCollabRoleOf(task)
  if (!role) return undefined
  const ref = task.teamCollabRef
  const rootTaskId = ref?.rootTaskId ?? task.id
  const state = (ref ? getTask(rootTaskId) : task)?.teamCollab
  const base = { role, rootTaskId, ...(ref ? { groupId: ref.groupId, taskPlanVersion: ref.planVersion, ...(ref.writeScope ? { writeScope: ref.writeScope } : {}) } : {}) }
  if (!state) return base
  const integrated = new Set(state.groups.filter(group => group.status === 'integrated').map(group => group.groupId))
  return {
    ...base,
    planVersion: state.planVersion,
    status: state.status,
    captainIds: state.captainIds,
    ...(state.plan ? {
      plan: state.plan,
      dependencies: state.plan.groups.map(group => ({
        groupId: group.captainId,
        dependsOn: group.dependsOn,
        waitingFor: group.dependsOn.filter(id => !integrated.has(id))
      }))
    } : {}),
    progress: state.groups,
    ...(state.verification ? { verification: state.verification } : {}),
    ...(state.detail ? { detail: state.detail } : {})
  }
}
