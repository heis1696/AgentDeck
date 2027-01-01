import type { TeamCollab, TeamCollabGroup, TeamCollabPlan, TeamCollabRequest } from './team-collab'
import {
  findWriteScopeOverlaps,
  isPathWithinWriteScope,
  normalizeWriteScopeEntry,
  WRITE_SCOPE_MAX_ITEMS,
  type WriteScopeRejectReason
} from './write-scope'

function readObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label}必须是对象`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${label}必须是普通对象`)
  }
  return value as Record<string, unknown>
}

function readArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label}必须是数组`)
  return value
}

function readText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}必须是非空字符串`)
  return value.trim()
}

function readTextList(value: unknown, label: string): string[] {
  return Array.from(readArray(value, label), (item, index) => readText(item, `${label}第 ${index + 1} 项`))
}

function readUniqueIds(value: unknown, label: string): string[] {
  const ids = readTextList(value, label)
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) throw new Error(`${label}含重复 ID「${id}」`)
    seen.add(id)
  }
  return ids
}

function readCaptainIds(value: unknown): string[] {
  const ids = readUniqueIds(value, '协作队长 ID 列表（captainIds）')
  if (!ids.length) throw new Error('必须至少邀请一位协作队长')
  return ids
}

const pathErrors: Record<WriteScopeRejectReason, string> = {
  not_string: '必须是字符串',
  empty: '路径不能为空或指向仓库根目录',
  invalid_chars: '路径含控制字符',
  absolute_path: '必须使用仓库相对路径',
  drive_letter: '路径不能带盘符',
  parent_traversal: '路径不能含父目录段（..）',
  wildcard: '路径不能含通配符'
}

function readPaths(value: unknown, label: string, platform: string, exactFiles = false): string[] {
  const rawPaths = readArray(value, label)
  if (rawPaths.length > WRITE_SCOPE_MAX_ITEMS) {
    throw new Error(`${label}最多允许 ${WRITE_SCOPE_MAX_ITEMS} 项，超出上限会被截断`)
  }
  const paths: string[] = []
  const seen = new Set<string>()
  for (const [index, raw] of rawPaths.entries()) {
    const itemLabel = `${label}第 ${index + 1} 项`
    if (typeof raw !== 'string') throw new Error(`${itemLabel}必须是字符串`)
    const parsed = normalizeWriteScopeEntry(raw, platform)
    if (!parsed.ok) throw new Error(`${itemLabel}（${JSON.stringify(raw)}）：${pathErrors[parsed.rejected.reason]}`)
    const { path, kind, compareKey } = parsed.entry
    // 后续范围检查会再次归一，避免接受两次归一结果不同的路径。
    const normalized = normalizeWriteScopeEntry(path, platform)
    if (!normalized.ok) throw new Error(`${itemLabel}（${JSON.stringify(raw)}）：${pathErrors[normalized.rejected.reason]}`)
    if (normalized.entry.path !== path) throw new Error(`${itemLabel}（${JSON.stringify(raw)}）归一后路径不明确`)
    const segments = path.split('/').filter(Boolean)
    if (segments.some((segment) => segment.toLowerCase() === '.git')) {
      throw new Error(`${itemLabel}「${path}」不能指向 Git 元数据`)
    }
    if (platform === 'win32' && segments.some((segment) => /[:<>|"]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))) {
      throw new Error(`${itemLabel}「${path}」含非法或保留的 Windows 路径段`)
    }
    if (exactFiles && kind !== 'file') throw new Error(`${itemLabel}「${path}」必须是精确文件路径`)
    if (seen.has(compareKey)) throw new Error(`${itemLabel}「${path}」与其他条目重复`)
    const [overlap] = findWriteScopeOverlaps(paths, [path], platform)
    if (overlap) throw new Error(`${label}中「${overlap.left}」与「${path}」重叠`)
    seen.add(compareKey)
    paths.push(path)
  }
  return paths
}

function checkDependencies(groups: readonly TeamCollabGroup[]): void {
  const remaining = new Map(groups.map(({ captainId, dependsOn }) => [captainId, dependsOn.length]))
  const dependents = new Map<string, string[]>()
  const ready: string[] = []
  for (const { captainId, dependsOn } of groups) {
    if (!dependsOn.length) ready.push(captainId)
    for (const id of dependsOn) {
      const downstream = dependents.get(id) ?? []
      downstream.push(captainId)
      dependents.set(id, downstream)
    }
  }

  for (let index = 0; index < ready.length; index++) {
    for (const downstream of dependents.get(ready[index]) ?? []) {
      const count = remaining.get(downstream)! - 1
      remaining.set(downstream, count)
      if (count === 0) ready.push(downstream)
    }
  }
  if (ready.length !== groups.length) throw new Error('协作组依赖存在循环，请调整前置组')
}

function checkOwnership(plan: TeamCollabPlan, platform: string): void {
  const owners = [
    { label: '总协调', scope: plan.coordinatorScope },
    ...plan.groups.map(({ captainId, writeScope }) => ({ label: `协作组「${captainId}」`, scope: writeScope }))
  ]
  for (const [index, left] of owners.entries()) {
    for (let rightIndex = index + 1; rightIndex < owners.length; rightIndex++) {
      const right = owners[rightIndex]
      const [overlap] = findWriteScopeOverlaps(left.scope, right.scope, platform)
      if (overlap) {
        throw new Error(`${left.label}的写入范围「${overlap.left}」与${right.label}的写入范围「${overlap.right}」重叠`)
      }
    }
  }
  for (const file of plan.sharedFiles) {
    // 上面已保证所有写入范围互斥，命中任意范围即唯一归属。
    if (!owners.some(({ scope }) => isPathWithinWriteScope(file, scope, platform))) {
      throw new Error(`共享文件「${file}」越界，不属于任何写入范围`)
    }
  }
}

export function parseTeamCollabPlan(value: unknown, captainIds: readonly string[], platform: string): TeamCollabPlan {
  const captains = new Set(readCaptainIds(captainIds))
  const input = readObject(value, '联合攻坚计划')
  const seen = new Set<string>()
  const groups = Array.from(readArray(input.groups, '协作组列表（groups）'), (item, index): TeamCollabGroup => {
    const group = readObject(item, `第 ${index + 1} 个协作组`)
    const captainId = readText(group.captainId, `第 ${index + 1} 个协作组的队长 ID（captainId）`)
    const label = `协作组「${captainId}」`
    if (!captains.has(captainId)) throw new Error(`${label}的队长未受邀`)
    if (seen.has(captainId)) throw new Error(`${label}重复编组，每位队长只能对应一组`)
    seen.add(captainId)

    const responsibility = readText(group.responsibility, `${label}的职责`)
    const acceptance = readTextList(group.acceptance, `${label}的验收条件`)
    if (!acceptance.length) throw new Error(`${label}必须提供至少一条验收条件`)
    const dependsOn = readUniqueIds(group.dependsOn, `${label}的依赖列表`)
    for (const id of dependsOn) {
      if (!captains.has(id)) throw new Error(`${label}依赖了未受邀的协作组「${id}」`)
      if (id === captainId) throw new Error(`${label}不能依赖自身`)
    }
    const writeScope = readPaths(group.writeScope, `${label}的写入范围`, platform)
    if (!writeScope.length) throw new Error(`${label}的写入范围不能为空`)
    return { captainId, responsibility, acceptance, dependsOn, writeScope }
  })
  for (const id of captains) {
    if (!seen.has(id)) throw new Error(`缺少受邀队长「${id}」的协作组`)
  }

  const plan = {
    groups,
    coordinatorScope: readPaths(input.coordinatorScope, '总协调的写入范围', platform),
    sharedFiles: readPaths(input.sharedFiles, '共享文件列表', platform, true)
  }
  checkDependencies(groups)
  checkOwnership(plan, platform)
  return plan
}

export function parseTeamCollabRequest(value: unknown, coordinatorId: string, platform: string): TeamCollabRequest {
  const input = readObject(value, '联合攻坚创建请求')
  const { mode } = input
  if (mode !== 'manual' && mode !== 'negotiated') throw new Error('联合攻坚模式必须为手动（manual）或协商（negotiated）')
  const captainIds = readCaptainIds(input.captainIds)
  if (captainIds.includes(coordinatorId.trim())) throw new Error('总协调不能同时担任协作队长')
  if (mode === 'manual') {
    if (!Object.hasOwn(input, 'plan')) throw new Error('手动模式必须提供计划')
    return { mode, captainIds, plan: parseTeamCollabPlan(input.plan, captainIds, platform) }
  }
  if (Object.hasOwn(input, 'plan')) throw new Error('协商模式创建时不能提供计划')
  return { mode, captainIds }
}

function pendingGroups(plan: TeamCollabPlan): TeamCollab['groups'] {
  return plan.groups.map(({ captainId }) => ({ groupId: captainId, status: 'pending' }))
}

/** 只接收已由 parseTeamCollabRequest 校验的创建请求。 */
export function createTeamCollab(request: TeamCollabRequest): TeamCollab {
  const state: TeamCollab = {
    version: 1,
    mode: request.mode,
    captainIds: [...request.captainIds],
    planVersion: 0,
    groups: [],
    reviews: [],
    status: 'planning',
    intents: []
  }
  if (request.mode === 'negotiated') return state

  const { groups, coordinatorScope, sharedFiles } = request.plan
  const plan = {
    groups: groups.map(({ captainId, responsibility, acceptance, dependsOn, writeScope }) => ({
      captainId, responsibility, acceptance: [...acceptance], dependsOn: [...dependsOn], writeScope: [...writeScope]
    })),
    coordinatorScope: [...coordinatorScope],
    sharedFiles: [...sharedFiles]
  }
  return { ...state, planVersion: 1, plan, groups: pendingGroups(plan), status: 'active' }
}

export function reviseTeamCollabPlan(state: TeamCollab, value: unknown, expectedVersion: number, platform: string): TeamCollab {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new Error('预期计划版本必须为非负安全整数')
  if (state.planVersion !== expectedVersion) {
    throw new Error(`计划版本已过期，当前为 ${state.planVersion}，提交依据为 ${expectedVersion}`)
  }
  if (state.intents.length || state.status === 'needs_check') throw new Error('联合攻坚存在未决意图或待核对结果，不能改版')
  if (state.status === 'delivered' || state.groups.some(({ status }) => status === 'integrated')
    || state.reviews.some(({ integratedSha }) => integratedSha !== undefined)) {
    throw new Error('联合攻坚已有已集成或已交付的成果，不能改版')
  }
  if (state.status === 'verifying' || state.groups.some(({ status }) => status === 'running' || status === 'review')) {
    throw new Error('联合攻坚仍有执行、审核或验证在途，不能改版')
  }
  if (expectedVersion === Number.MAX_SAFE_INTEGER) throw new Error('计划版本已达到上限，不能改版')

  const plan = parseTeamCollabPlan(value, state.captainIds, platform)
  return {
    version: state.version,
    mode: state.mode,
    captainIds: [...state.captainIds],
    planVersion: expectedVersion + 1,
    plan,
    groups: pendingGroups(plan),
    reviews: [],
    status: 'active',
    intents: [],
    ...(state.baseline ? { baseline: { ...state.baseline } } : {})
  }
}
