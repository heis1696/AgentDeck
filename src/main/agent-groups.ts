// Agent 自定义分组存储（文件夹式单选分组）：执行 Agent 可选归属 1 组，
// 未指定或指向已删分组时渲染层归入「未分组」；系统内置引擎不参与（normalizeAgents 强制剥离）。
// 零外部 npm 依赖：normalize 校验 + atomicWriteJson 原子落盘（结构对齐 presets.ts）。
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { atomicWriteJson } from './persistence'
import type { AgentGroup } from '../shared/contracts'

export type { AgentGroup }

export const MAX_AGENT_GROUPS = 50
export const DEFAULT_AGENT_GROUP_COLOR = '#5c72f5'

/** 单条分组规范化：id/name 非空 trim（name 截 32），color 非法回退 fallback/默认色，
 *  description trim 截 120（空串不落盘），order 非负整数否则 0，createdAt 有限数字否则 now。 */
export function normalizeAgentGroup(value: unknown, fallback?: AgentGroup): AgentGroup | null {
  if (!value || typeof value !== 'object') return fallback ?? null
  const raw = value as Partial<AgentGroup>
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : fallback?.id
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 32) : ''
  if (!id || !name) return fallback ?? null
  return {
    id,
    name,
    color: typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color) ? raw.color : (fallback?.color ?? DEFAULT_AGENT_GROUP_COLOR),
    ...(typeof raw.description === 'string' && raw.description.trim() ? { description: raw.description.trim().slice(0, 120) } : {}),
    order: typeof raw.order === 'number' && Number.isFinite(raw.order) && Number.isInteger(raw.order) && raw.order >= 0 ? raw.order : 0,
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()
  }
}

/** 列表规范化：去重 id → order 升序稳定排序 → 截断至上限 → 重名消解（不区分大小写追加 " 2"/"3"）
 *  → 重排连续 order（0,1,2,...）。手改文件产生的脏数据在这里全部洗白。 */
export function normalizeAgentGroups(values: unknown): AgentGroup[] {
  if (!Array.isArray(values)) return []
  const out: AgentGroup[] = []
  const ids = new Set<string>()
  for (const value of values) {
    const group = normalizeAgentGroup(value)
    if (!group || ids.has(group.id)) continue
    ids.add(group.id)
    out.push(group)
  }
  out.sort((a, b) => a.order - b.order) // Array#sort 稳定排序：同 order 保持输入顺序
  const trimmed = out.slice(0, MAX_AGENT_GROUPS)
  const deduped = dedupeAgentGroupNames(trimmed)
  return deduped.map((group, index) => group.order === index ? group : { ...group, order: index })
}

/** 组内重名消解：同名者（不区分大小写）自动追加 " 2"/"3" 后缀，防止手改文件产生同名分组（对齐 dedupeAgentNames）。 */
function dedupeAgentGroupNames(groups: AgentGroup[]): AgentGroup[] {
  const seen = new Map<string, number>()
  return groups.map((group) => {
    const key = group.name.toLowerCase()
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    return n === 1 ? group : { ...group, name: `${group.name} ${n}` }
  })
}

const file = () => path.join(app.getPath('userData'), 'agent-groups.json')

export function loadAgentGroups(): AgentGroup[] {
  try {
    const list = normalizeAgentGroups(JSON.parse(fs.readFileSync(file(), 'utf8')))
    if (list.length) return list
  } catch {}
  return []
}

export function saveAgentGroups(groups: AgentGroup[]): AgentGroup[] {
  groups = normalizeAgentGroups(groups)
  atomicWriteJson(file(), groups)
  return groups
}

export function newAgentGroupId(): string {
  return `grp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}
