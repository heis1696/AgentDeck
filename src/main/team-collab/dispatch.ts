// 联合攻坚（Team Collab）开发派单末端硬校验与子单身份校验（阶段 1/4）。
// 仅依赖 shared 契约与 collab-types，不引入 electron、runner 或未合入的其他队员模块。
import type {
  TeamCollab,
  TeamCollabGroup,
  TeamCollabRef
} from '../../shared/team-collab'
import type { Task } from '../../shared/types'
import { deriveWorkspaceKeySync, isLeaderLikeAgent, resolveActiveSubordinates } from '../../shared/team-evolution'
import { isSystemAgent } from '../../shared/triage'
import {
  defaultWriteScopePlatform,
  normalizeWriteScope,
  WRITE_SCOPE_MAX_ITEMS,
  type WriteScopeNormalizedEntry,
  type WriteScopePlatform
} from '../../shared/write-scope'
import type { AgentLike } from '../collab-types'

const MAX_ANCESTOR_HOPS = 64

export class TeamCollabDispatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TeamCollabDispatchError'
  }
}

export type TeamCollabInitiatorResult =
  | { kind: 'non_collab' }
  | { kind: 'reject'; reason: string }
  | {
      kind: 'ready'
      initiatorRole: 'coordinator' | 'captain'
      root: Task
      collab: TeamCollab
      rootAgentId: string
      initiatorAgent: AgentLike
      initiatorGroup?: TeamCollabGroup
      workspaceKey: string
    }

export interface ValidateTeamCollabInitiatorInput {
  task: Task
  team: readonly AgentLike[]
  getTask: (taskId: string) => Task | undefined
}

export interface ValidateTeamCollabDispatchInput {
  initiator: Extract<TeamCollabInitiatorResult, { kind: 'ready' }>
  task: Task
  team: readonly AgentLike[]
  target: AgentLike
  call: { writeScope?: readonly string[] }
  effectiveBorrow?: unknown
  borrowOpt?: unknown
  allTasks: readonly Task[]
  /** 恢复 holding 子单时排除当前子单本身，避免被自己的登记误判为重复组 */
  ignoreChildId?: string
  /** 是否在本次检查中同时校验重复组（重放/恢复查重前可先设 false，其后再开 true 复核） */
  checkDuplicateGroup?: boolean
  platform?: WriteScopePlatform
}

export type TeamCollabDispatchValidationResult =
  | {
      ok: true
      teamCollabRef: TeamCollabRef
      effectiveWriteScope: string[]
      targetRole: 'captain' | 'worker'
      groupId: string
    }
  | { ok: false; reason: string }

function cleanNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeTeamCollabRef(raw: unknown): TeamCollabRef | undefined {
  if (!isPlainObject(raw)) return undefined
  const rootTaskId = cleanNonEmpty(raw.rootTaskId)
  const groupId = cleanNonEmpty(raw.groupId)
  const planVersion = raw.planVersion
  const role = raw.role
  if (
    !rootTaskId
    || !groupId
    || typeof planVersion !== 'number'
    || !Number.isInteger(planVersion)
    || planVersion < 1
    || (role !== 'captain' && role !== 'worker')
  ) {
    return undefined
  }
  if (raw.writeScope === undefined) return { rootTaskId, groupId, planVersion, role }
  if (!Array.isArray(raw.writeScope)) return undefined
  const scope = normalizeWriteScope(raw.writeScope, { maxItems: Number.MAX_SAFE_INTEGER })
  if (!scope.entries.length || scope.rejected.length) return undefined
  return { rootTaskId, groupId, planVersion, role, writeScope: scope.entries }
}

export function sameTeamCollabRef(a: TeamCollabRef | undefined, b: TeamCollabRef | undefined): boolean {
  if (!a || !b) return false
  return a.rootTaskId === b.rootTaskId
    && a.groupId === b.groupId
    && a.planVersion === b.planVersion
    && a.role === b.role
    && a.writeScope?.length === b.writeScope?.length
    && (!a.writeScope || a.writeScope.every((entry, i) => entry === b.writeScope?.[i]))
}

export function isTeamCollabChildAligned(
  child: Pick<Task, 'teamCollabRef'> | undefined,
  rootId: string,
  planVersion: number
): boolean {
  return Boolean(
    child?.teamCollabRef
    && child.teamCollabRef.rootTaskId === rootId
    && child.teamCollabRef.planVersion === planVersion
  )
}

export function validateLiveTeamCollabDispatch(input: {
  task: Task | undefined
  team: readonly AgentLike[]
  target: AgentLike
  call: { writeScope?: readonly string[] }
  effectiveBorrow?: unknown
  borrowOpt?: unknown
  ignoreChildId?: string
  checkDuplicateGroup?: boolean
  getTask: (taskId: string) => Task | undefined
  listTasks: () => readonly Task[]
  platform?: WriteScopePlatform
}):
  | { kind: 'non_collab' }
  | { kind: 'reject'; reason: string }
  | { kind: 'ok'; teamCollabRef: TeamCollabRef; effectiveWriteScope: string[]; rootId: string; planVersion: number } {
  if (!input.task) return { kind: 'reject', reason: '发起任务已不存在，拒绝派单' }
  const initiator = validateTeamCollabInitiator({ task: input.task, team: input.team, getTask: input.getTask })
  if (initiator.kind === 'non_collab') return { kind: 'non_collab' }
  if (initiator.kind === 'reject') return { kind: 'reject', reason: initiator.reason }
  const validation = validateTeamCollabDispatch({
    initiator,
    task: input.task,
    team: input.team,
    target: input.target,
    call: input.call,
    effectiveBorrow: input.effectiveBorrow,
    borrowOpt: input.borrowOpt,
    allTasks: input.listTasks(),
    ignoreChildId: input.ignoreChildId,
    checkDuplicateGroup: input.checkDuplicateGroup,
    platform: input.platform
  })
  if (!validation.ok) return { kind: 'reject', reason: validation.reason }
  return {
    kind: 'ok',
    teamCollabRef: validation.teamCollabRef,
    effectiveWriteScope: validation.effectiveWriteScope,
    rootId: initiator.root.id,
    planVersion: initiator.collab.planVersion
  }
}

export function isEntryCoveredByWriteScope(
  entry: WriteScopeNormalizedEntry,
  allowedItems: readonly WriteScopeNormalizedEntry[]
): boolean {
  for (const allowed of allowedItems) {
    if (allowed.kind === 'file') {
      if (entry.kind === 'file' && entry.compareKey === allowed.compareKey) return true
    } else if (entry.compareKey.startsWith(allowed.compareKey)) {
      return true
    }
  }
  return false
}

function inspectTeamCollabHierarchy(
  task: Task,
  getTask: (taskId: string) => Task | undefined
): { inCollabTree: boolean; cycle: boolean } {
  let inCollabTree = task.teamCollab !== undefined || task.teamCollabRef !== undefined
  const visited = new Set<string>([task.id])
  let parentId = task.parentTaskId
  let hops = 0
  while (parentId) {
    if (visited.has(parentId)) {
      return { inCollabTree: true, cycle: true }
    }
    visited.add(parentId)
    if (++hops > MAX_ANCESTOR_HOPS) {
      return { inCollabTree: true, cycle: true }
    }
    const ancestor = getTask(parentId)
    if (!ancestor) break
    if (ancestor.teamCollab !== undefined || ancestor.teamCollabRef !== undefined) {
      inCollabTree = true
    }
    parentId = ancestor.parentTaskId
  }
  return { inCollabTree, cycle: false }
}

export function isTaskInTeamCollabHierarchy(task: Task, getTask: (taskId: string) => Task | undefined): boolean {
  return inspectTeamCollabHierarchy(task, getTask).inCollabTree
}

function validateActiveRootPlan(root: Task): { ok: true; collab: TeamCollab; rootAgentId: string } | { ok: false; reason: string } {
  if (root.parentTaskId || root.teamCollabRef !== undefined) {
    return { ok: false, reason: '联合攻坚根任务结构异常（不能存在父任务或子单归属标记）' }
  }
  if (root.officeAgentId || root.meetingId || root.investigation || root.borrow || root.council || root.consult) {
    return { ok: false, reason: '内部会话、会议、调查、咨询或借调任务不能作为联合攻坚根任务' }
  }
  const collab = root.teamCollab
  if (!isPlainObject(collab) || collab.version !== 1) {
    return { ok: false, reason: '联合攻坚根计划版本标记无效或缺失' }
  }
  if (collab.status !== 'active') {
    return { ok: false, reason: `当前联合攻坚计划状态为 ${String(collab.status)}，仅 active 状态允许开发派单` }
  }
  if (
    typeof collab.planVersion !== 'number'
    || !Number.isInteger(collab.planVersion)
    || collab.planVersion < 1
    || !isPlainObject(collab.plan)
    || !Array.isArray(collab.plan.groups)
    || !Array.isArray(collab.plan.coordinatorScope)
    || !Array.isArray(collab.captainIds)
    || !Array.isArray(collab.groups)
  ) {
    return { ok: false, reason: '联合攻坚计划尚未就绪或结构不完整' }
  }
  const rootAgentId = cleanNonEmpty(root.agentId)
  if (!rootAgentId) {
    return { ok: false, reason: '联合攻坚根任务缺少总协调 agentId' }
  }
  if (collab.captainIds.includes(rootAgentId)) {
    return { ok: false, reason: '联合攻坚总协调 agentId 不能出现在 captainIds 名单中' }
  }
  return { ok: true, collab, rootAgentId }
}

function checkGroupDependenciesIntegrated(
  group: TeamCollabGroup,
  collab: TeamCollab
): string | undefined {
  if (!Array.isArray(group.dependsOn)) return `分组 ${group.captainId} 缺少依赖列表`
  for (const depId of group.dependsOn) {
    if (depId === group.captainId || !collab.plan?.groups.some((g) => g.captainId === depId)) {
      return `分组 ${group.captainId} 包含无效依赖组 ${String(depId)}`
    }
    const progress = collab.groups.find((g) => g.groupId === depId)
    if (progress?.status !== 'integrated') {
      return `分组 ${group.captainId} 的前置依赖组 ${depId} 尚未 integrated（当前：${progress?.status ?? '未开始'}）`
    }
  }
  return undefined
}

function hasDuplicateCaptainDispatch(
  root: Task,
  collab: TeamCollab,
  groupId: string,
  allTasks: readonly Task[],
  ignoreChildId?: string
): string | undefined {
  const progress = collab.groups.find((g) => g.groupId === groupId)
  if (progress && progress.status !== 'pending' && progress.status !== 'failed') {
    return `协作组 ${groupId} 已派单（当前进度：${progress.status}），拒绝已派重复组`
  }
  if (progress?.taskId && progress.taskId !== ignoreChildId) {
    const tracked = allTasks.find((t) => t.id === progress.taskId)
    if (tracked && tracked.status !== 'cancelled' && tracked.status !== 'failed') {
      return `协作组 ${groupId} 已有在途或完成任务 ${tracked.id}（${tracked.status}），拒绝已派重复组`
    }
  }
  const existingChild = allTasks.find((candidate) => (
    candidate.id !== ignoreChildId
    && candidate.parentTaskId === root.id
    && candidate.teamCollabRef?.rootTaskId === root.id
    && candidate.teamCollabRef.role === 'captain'
    && candidate.teamCollabRef.groupId === groupId
    && candidate.teamCollabRef.planVersion === collab.planVersion
    && candidate.status !== 'cancelled'
    && candidate.status !== 'failed'
  ))
  if (existingChild) {
    return `协作组 ${groupId} 在当前计划 v${collab.planVersion} 已派发队长子单 ${existingChild.id}（${existingChild.status}），拒绝已派重复组`
  }
  return undefined
}

export function validateTeamCollabInitiator(input: ValidateTeamCollabInitiatorInput): TeamCollabInitiatorResult {
  const { task, team, getTask } = input
  const hierarchy = inspectTeamCollabHierarchy(task, getTask)
  if (!hierarchy.inCollabTree) {
    return { kind: 'non_collab' }
  }
  if (hierarchy.cycle) {
    return { kind: 'reject', reason: '任务父子链存在环路，拒绝联合攻坚派单' }
  }
  if (task.officeAgentId || task.meetingId || task.investigation || task.borrow || task.council || task.consult) {
    return { kind: 'reject', reason: '内部会话、会议、只读调查、咨询或借调任务不能发起联合攻坚开发派单' }
  }
  const initiatorAgentId = cleanNonEmpty(task.agentId)
  if (!initiatorAgentId) {
    return { kind: 'reject', reason: '发起任务缺少 agentId，无法确认联合攻坚身份' }
  }

  let initiatorRole: 'coordinator' | 'captain'
  let root: Task
  let captainRef: TeamCollabRef | undefined

  if (task.teamCollab !== undefined) {
    if (task.parentTaskId || task.teamCollabRef !== undefined) {
      return { kind: 'reject', reason: '联合攻坚根任务不能同时存在父任务或子单归属标记' }
    }
    initiatorRole = 'coordinator'
    root = task
  } else if (task.teamCollabRef !== undefined) {
    const ref = normalizeTeamCollabRef(task.teamCollabRef)
    if (!ref) {
      return { kind: 'reject', reason: '联合攻坚子单归属标记（teamCollabRef）格式无效' }
    }
    if (ref.role === 'worker') {
      return { kind: 'reject', reason: '普通队员（worker）为联合攻坚末级，禁止再次派单' }
    }
    if (task.parentTaskId !== ref.rootTaskId) {
      return { kind: 'reject', reason: '协作队长任务层级异常：parentTaskId 与根任务不一致' }
    }
    const rootCandidate = getTask(ref.rootTaskId)
    if (!rootCandidate || rootCandidate.teamCollab === undefined) {
      return { kind: 'reject', reason: '未找到有效的联合攻坚根任务' }
    }
    if (ref.groupId !== initiatorAgentId) {
      return { kind: 'reject', reason: '协作队长任务的 agentId 与归属 groupId 不一致' }
    }
    initiatorRole = 'captain'
    root = rootCandidate
    captainRef = ref
  } else {
    return { kind: 'reject', reason: '联合攻坚衍生普通子单无权继续发起协同开发派单' }
  }

  const rootCheck = validateActiveRootPlan(root)
  if (!rootCheck.ok) {
    return { kind: 'reject', reason: rootCheck.reason }
  }
  const { collab, rootAgentId } = rootCheck

  let initiatorGroup: TeamCollabGroup | undefined
  if (initiatorRole === 'captain') {
    if (captainRef!.planVersion !== collab.planVersion) {
      return {
        kind: 'reject',
        reason: `当前任务隶属旧版计划 v${captainRef!.planVersion}，根计划已更新至 v${collab.planVersion}，拒绝旧版本派单`
      }
    }
    if (!collab.captainIds.includes(initiatorAgentId) || initiatorAgentId === rootAgentId) {
      return { kind: 'reject', reason: `发起方 ${initiatorAgentId} 不是当前计划授权的协作队长` }
    }
    initiatorGroup = collab.plan!.groups.find((g) => g.captainId === initiatorAgentId)
    if (!initiatorGroup) {
      return { kind: 'reject', reason: `未在当前计划中找到协作队长 ${initiatorAgentId} 的分组定义` }
    }
  }

  const workspaceKey = deriveWorkspaceKeySync(task.workdir, task.worktree?.repoDir)
  const initiatorAgent = team.find((a) => a.id === initiatorAgentId)
  if (!initiatorAgent) {
    return { kind: 'reject', reason: `发起 Agent（${initiatorAgentId}）不在当前团队名册中` }
  }
  if (initiatorAgent.disabled === true) {
    return { kind: 'reject', reason: `发起 Agent（${initiatorAgent.name || initiatorAgentId}）已停用` }
  }
  if (isSystemAgent(initiatorAgent)) {
    return { kind: 'reject', reason: '系统内置 Agent 不能发起联合攻坚派单' }
  }
  if (initiatorAgent.sharedWorkspace === true) {
    return { kind: 'reject', reason: `共享工作区只读成员（${initiatorAgent.name || initiatorAgentId}）不能发起联合攻坚开发派单` }
  }
  if (initiatorAgent.temporaryForIssue === true) {
    return { kind: 'reject', reason: `借调成员（${initiatorAgent.name || initiatorAgentId}）不能发起联合攻坚开发派单` }
  }
  if (
    initiatorAgent.workspaceKeys
    && initiatorAgent.workspaceKeys.length > 0
    && (!workspaceKey || !initiatorAgent.workspaceKeys.includes(workspaceKey))
  ) {
    return { kind: 'reject', reason: `发起 Agent（${initiatorAgent.name || initiatorAgentId}）不在当前工作区作用域内` }
  }

  return {
    kind: 'ready',
    initiatorRole,
    root,
    collab,
    rootAgentId,
    initiatorAgent,
    ...(initiatorGroup ? { initiatorGroup } : {}),
    workspaceKey
  }
}

export function validateTeamCollabDispatch(input: ValidateTeamCollabDispatchInput): TeamCollabDispatchValidationResult {
  const {
    initiator,
    team,
    target,
    call,
    effectiveBorrow,
    borrowOpt,
    allTasks,
    ignoreChildId,
    checkDuplicateGroup = true
  } = input
  const platform = input.platform ?? defaultWriteScopePlatform()
  const { initiatorRole, root, collab, rootAgentId, initiatorAgent, initiatorGroup, workspaceKey } = initiator

  const targetId = cleanNonEmpty(target.id)
  if (!targetId) {
    return { ok: false, reason: '联合攻坚开发派单的目标必须具有有效的 agentId' }
  }
  if (target.disabled === true) {
    return { ok: false, reason: `目标 ${target.name || targetId} 已停用，禁止派单` }
  }
  if (isSystemAgent(target)) {
    return { ok: false, reason: `系统内置 Agent（${target.name || targetId}）禁止作为联合攻坚执行目标` }
  }
  if (targetId === initiatorAgent.id) {
    return { ok: false, reason: '禁止向自己派单' }
  }
  if (targetId === rootAgentId) {
    return { ok: false, reason: '禁止将总协调作为子单目标派发' }
  }
  if (borrowOpt !== undefined || effectiveBorrow !== undefined || target.temporaryForIssue === true) {
    return { ok: false, reason: `联合攻坚开发派单禁止使用借调队员（${target.name || targetId}）` }
  }
  if (target.sharedWorkspace === true) {
    return { ok: false, reason: `联合攻坚开发派单禁止派给共享工作区（只读）目标：${target.name || targetId}` }
  }

  const captainSet = new Set(collab.captainIds)
  let targetRole: 'captain' | 'worker'
  let groupId: string
  let allowedRawScope: readonly string[]

  if (initiatorRole === 'coordinator') {
    if (captainSet.has(targetId)) {
      if (
        target.workspaceKeys
        && target.workspaceKeys.length > 0
        && (!workspaceKey || !target.workspaceKeys.includes(workspaceKey))
      ) {
        return { ok: false, reason: `受邀队长 ${target.name || targetId} 不在当前工作区作用域内` }
      }
      const group = collab.plan!.groups.find((g) => g.captainId === targetId)
      if (!group) {
        return { ok: false, reason: `受邀队长 ${target.name || targetId} 未在当前计划中配置分组` }
      }
      const depErr = checkGroupDependenciesIntegrated(group, collab)
      if (depErr) {
        return { ok: false, reason: depErr }
      }
      if (checkDuplicateGroup) {
        const dupErr = hasDuplicateCaptainDispatch(root, collab, targetId, allTasks, ignoreChildId)
        if (dupErr) {
          return { ok: false, reason: dupErr }
        }
      }
      targetRole = 'captain'
      groupId = targetId
      allowedRawScope = group.writeScope
    } else {
      if (isLeaderLikeAgent(target)) {
        return { ok: false, reason: `目标 ${target.name || targetId} 为未受邀的队长角色，不能作为普通队员派发` }
      }
      const validSubs = resolveActiveSubordinates(initiatorAgent, team, workspaceKey, { excludeSystemAgents: true })
      if (!validSubs.some((s) => s.id === targetId)) {
        return { ok: false, reason: `目标 ${target.name || targetId} 不是总协调当前工作区有效的直属或公共普通队员` }
      }
      targetRole = 'worker'
      groupId = rootAgentId
      allowedRawScope = collab.plan!.coordinatorScope
    }
  } else {
    if (captainSet.has(targetId)) {
      return { ok: false, reason: `拒绝跨队长互派：协作队长不能将其他协作队长 ${target.name || targetId} 当作普通队员派发` }
    }
    if (isLeaderLikeAgent(target)) {
      return { ok: false, reason: `拒绝跨队长互派：协作队长只能派发普通队员，不能派发队长角色 ${target.name || targetId}` }
    }
    const validSubs = resolveActiveSubordinates(initiatorAgent, team, workspaceKey, { excludeSystemAgents: true })
    if (!validSubs.some((s) => s.id === targetId)) {
      return { ok: false, reason: `目标 ${target.name || targetId} 不是协作队长 ${initiatorAgent.name || initiatorAgent.id} 当前工作区有效的直属或公共普通队员` }
    }
    const depErr = checkGroupDependenciesIntegrated(initiatorGroup!, collab)
    if (depErr) {
      return { ok: false, reason: depErr }
    }
    targetRole = 'worker'
    groupId = initiatorAgent.id
    allowedRawScope = initiatorGroup!.writeScope
  }

  const allowedNorm = normalizeWriteScope(allowedRawScope, { platform, maxItems: Number.MAX_SAFE_INTEGER })
  if (allowedNorm.rejected.length > 0) {
    return { ok: false, reason: '当前分组或总协调计划写入范围包含非法路径，拒绝派单' }
  }
  if (allowedNorm.entries.length === 0) {
    return { ok: false, reason: '当前分组或总协调未配置可写范围（writeScope / coordinatorScope 为空），禁止无范围开发' }
  }

  let effectiveWriteScope: string[]
  if (call.writeScope === undefined) {
    effectiveWriteScope = [...allowedNorm.entries]
  } else {
    if (!Array.isArray(call.writeScope) || call.writeScope.length === 0) {
      return { ok: false, reason: '声明的写入范围不能为空（禁止无范围开发）；如需继承整组范围请省略 writeScope' }
    }
    const declaredNorm = normalizeWriteScope(call.writeScope, { platform, maxItems: Number.MAX_SAFE_INTEGER })
    if (declaredNorm.rejected.length > 0) {
      return { ok: false, reason: `声明的写入范围包含非法路径：${declaredNorm.rejected.map((r) => r.raw).join('、')}` }
    }
    if (declaredNorm.entries.length === 0) {
      return { ok: false, reason: '声明的写入范围为空，禁止无范围开发' }
    }
    if (declaredNorm.entries.length > WRITE_SCOPE_MAX_ITEMS) {
      return { ok: false, reason: `声明的写入范围超过上限 ${WRITE_SCOPE_MAX_ITEMS} 项` }
    }
    const outOfScope = declaredNorm.items
      .filter((entry) => !isEntryCoveredByWriteScope(entry, allowedNorm.items))
      .map((entry) => entry.path)
    if (outOfScope.length > 0) {
      return { ok: false, reason: `声明的写入范围越界（超出所属组或 coordinatorScope）：${outOfScope.join('、')}` }
    }
    effectiveWriteScope = [...declaredNorm.entries]
  }

  return {
    ok: true,
    teamCollabRef: {
      rootTaskId: root.id,
      groupId,
      planVersion: collab.planVersion,
      role: targetRole,
      writeScope: [...effectiveWriteScope]
    },
    effectiveWriteScope,
    targetRole,
    groupId
  }
}

export function validateTrustedChildTeamCollabRef(input: {
  parent?: Task
  childAgentId?: string
  teamCollabRef?: TeamCollabRef
  isExemptInternal?: boolean
  isInvestigation?: boolean
  isConsult?: boolean
  isCouncil?: boolean
  isBorrow?: boolean
  getTask: (taskId: string) => Task | undefined
}): { ok: true; ref?: TeamCollabRef } | { ok: false; reason: string } {
  const {
    parent,
    childAgentId,
    teamCollabRef,
    isExemptInternal,
    isInvestigation,
    isConsult,
    isCouncil,
    isBorrow,
    getTask
  } = input

  if (!parent) {
    if (teamCollabRef !== undefined) {
      return { ok: false, reason: '联合攻坚子单缺少有效父任务' }
    }
    return { ok: true, ref: undefined }
  }

  const inCollabTree = isTaskInTeamCollabHierarchy(parent, getTask)
  if (teamCollabRef === undefined) {
    if (!inCollabTree || isExemptInternal || isInvestigation || isConsult || isCouncil) {
      return { ok: true, ref: undefined }
    }
    return { ok: false, reason: '联合攻坚父任务下的开发子单必须绑定有效 teamCollabRef，且禁止借调' }
  }

  if (isExemptInternal || isInvestigation || isConsult || isCouncil || isBorrow) {
    return { ok: false, reason: '内部、调查、咨询、会议或借调子单不能绑定联合攻坚身份' }
  }
  const ref = normalizeTeamCollabRef(teamCollabRef)
  if (!ref) {
    return { ok: false, reason: '联合攻坚子单归属标记（teamCollabRef）格式无效' }
  }
  if (parent.officeAgentId || parent.meetingId || parent.investigation || parent.borrow || parent.council || parent.consult) {
    return { ok: false, reason: '非协作开发父任务不能创建联合攻坚子单' }
  }
  const cleanChildAgentId = cleanNonEmpty(childAgentId)
  if (!cleanChildAgentId) {
    return { ok: false, reason: '联合攻坚子单缺少目标 agentId' }
  }

  if (parent.teamCollab !== undefined) {
    const rootCheck = validateActiveRootPlan(parent)
    if (!rootCheck.ok) return { ok: false, reason: rootCheck.reason }
    const { collab, rootAgentId } = rootCheck
    if (ref.rootTaskId !== parent.id || ref.planVersion !== collab.planVersion) {
      return { ok: false, reason: `联合攻坚子单计划版本（v${ref.planVersion}）或根任务与当前根计划（v${collab.planVersion}）不一致` }
    }
    if (cleanChildAgentId === rootAgentId) {
      return { ok: false, reason: '禁止将总协调作为子单目标派发' }
    }
    if (ref.role === 'captain') {
      if (ref.groupId === rootAgentId || !collab.captainIds.includes(ref.groupId) || cleanChildAgentId !== ref.groupId) {
        return { ok: false, reason: '联合攻坚队长子单的 groupId 或 agentId 未被当前计划授权' }
      }
      if (!collab.plan!.groups.some((g) => g.captainId === ref.groupId)) {
        return { ok: false, reason: `当前计划中缺少队长 ${ref.groupId} 的分组定义` }
      }
      return { ok: true, ref }
    }
    if (ref.groupId !== rootAgentId || collab.captainIds.includes(cleanChildAgentId)) {
      return { ok: false, reason: '总协调直属普通队员子单的 groupId 或角色归属无效' }
    }
    return { ok: true, ref }
  }

  if (parent.teamCollabRef !== undefined) {
    const parentRef = normalizeTeamCollabRef(parent.teamCollabRef)
    if (!parentRef || parentRef.role !== 'captain') {
      return { ok: false, reason: '只有联合攻坚总协调或协作队长可以创建联合攻坚开发子单（禁止 worker 再派）' }
    }
    if (ref.role !== 'worker') {
      return { ok: false, reason: '协作队长只能创建普通队员（worker）子单' }
    }
    if (
      ref.rootTaskId !== parentRef.rootTaskId
      || ref.groupId !== parentRef.groupId
      || ref.planVersion !== parentRef.planVersion
    ) {
      return { ok: false, reason: '联合攻坚子单归属与队长上下文不一致' }
    }
    const root = getTask(ref.rootTaskId)
    if (!root || root.teamCollab === undefined) {
      return { ok: false, reason: '未找到有效的联合攻坚根任务' }
    }
    const rootCheck = validateActiveRootPlan(root)
    if (!rootCheck.ok) return { ok: false, reason: rootCheck.reason }
    const { collab, rootAgentId } = rootCheck
    if (collab.planVersion !== ref.planVersion) {
      return { ok: false, reason: `联合攻坚子单属于旧版计划 v${ref.planVersion}，当前计划为 v${collab.planVersion}` }
    }
    if (
      parent.parentTaskId !== root.id
      || cleanNonEmpty(parent.agentId) !== ref.groupId
      || !collab.captainIds.includes(ref.groupId)
      || ref.groupId === rootAgentId
    ) {
      return { ok: false, reason: '协作队长父任务身份或层级与根计划不一致' }
    }
    if (cleanChildAgentId === rootAgentId || collab.captainIds.includes(cleanChildAgentId)) {
      return { ok: false, reason: '协作队长只能派发普通队员，禁止向总协调或其他队长派单' }
    }
    return { ok: true, ref }
  }

  return { ok: false, reason: '普通父任务或未授权节点不能绑定联合攻坚子单身份' }
}

export function recheckTeamCollabDispatchContext(input: {
  taskId: string
  team: readonly AgentLike[]
  target: AgentLike
  call: { writeScope?: readonly string[] }
  expectedRef: TeamCollabRef
  effectiveBorrow: unknown
  borrowOpt: unknown
  ignoreChildId?: string
  getTask: (taskId: string) => Task | undefined
  listTasks: () => readonly Task[]
}): string | undefined {
  const latestTask = input.getTask(input.taskId)
  if (!latestTask) return '发起任务已不存在，拒绝派单'
  const initiator = validateTeamCollabInitiator({
    task: latestTask,
    team: input.team,
    getTask: input.getTask
  })
  if (initiator.kind === 'reject') return initiator.reason
  if (initiator.kind === 'non_collab') return '联合攻坚上下文已失效，拒绝派单'
  if (initiator.collab.planVersion !== input.expectedRef.planVersion) {
    return `建单复核失败：根计划已更新至 v${initiator.collab.planVersion}，拒绝旧版 v${input.expectedRef.planVersion} 派单`
  }
  const validation = validateTeamCollabDispatch({
    initiator,
    task: latestTask,
    team: input.team,
    target: input.target,
    call: input.call,
    effectiveBorrow: input.effectiveBorrow,
    borrowOpt: input.borrowOpt,
    allTasks: input.listTasks(),
    ignoreChildId: input.ignoreChildId,
    checkDuplicateGroup: true
  })
  if (!validation.ok) return validation.reason
  if (!sameTeamCollabRef(validation.teamCollabRef, input.expectedRef)) {
    return '建单复核失败：子单归属身份已发生变化'
  }
  return undefined
}
