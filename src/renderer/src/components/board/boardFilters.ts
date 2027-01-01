import type { Issue, IssuePriority, Task } from '../../../../shared/types'
import { isParkedQueued } from '../../labels'

/**
 * 看板多维组合筛选与卡片配色的纯逻辑层（BoardView 之外唯一判定口径）。
 * 全部基于稳定标识：优先级取 Issue.priority、队员/后端/工作区取 Task 原始字符串、
 * 标签取 Issue.labels、置顶取 Issue.pinned——置顶条 / 列计数 / 母单子单列表共用同一判定。
 */

/**
 * 「待关注」唯一判定：失败 / 停放待手动放行 / 有待回答的提问。
 * 左侧导航看板 tab 的红色数字徽章与看板「仅待关注」筛选用同一函数，保证两边口径一致。
 */
export function needsAttention(task: Pick<Task, 'status' | 'parked' | 'pendingQuestion'>): boolean {
  return task.status === 'failed' || isParkedQueued(task) || task.pendingQuestion?.status === 'pending'
}

/** 卡片配色模式：按类型（默认）/ 按优先级 / 素色；长期偏好落 localStorage */
export type CardColorMode = 'type' | 'priority' | 'plain'
export const CARD_COLOR_MODES: readonly CardColorMode[] = ['type', 'priority', 'plain']
export const CARD_COLOR_LABELS: Record<CardColorMode, string> = {
  type: '多色卡 · 按类型',
  priority: '多色卡 · 按优先级',
  plain: '素色卡'
}
export function isCardColorMode(value: unknown): value is CardColorMode {
  return typeof value === 'string' && (CARD_COLOR_MODES as readonly string[]).includes(value)
}
/** 循环切换：type → priority → plain → type */
export function nextCardColorMode(mode: CardColorMode): CardColorMode {
  return CARD_COLOR_MODES[(CARD_COLOR_MODES.indexOf(mode) + 1) % CARD_COLOR_MODES.length]
}

export const PRIORITY_LABELS: Record<IssuePriority, string> = { urgent: '紧急', high: '高', medium: '中', low: '低', none: '无' }
export const PRIORITY_ORDER: readonly IssuePriority[] = ['urgent', 'high', 'medium', 'low', 'none']
/** 未绑定工作区的卡片在筛选下拉里的分组名（Task.workdir === ''） */
export const WORKDIR_NONE_LABEL = '（未绑定）'

export interface BoardAdvFilters {
  priority: IssuePriority | 'all'
  agentId: string | 'all'
  backend: string | 'all'
  workdir: string | 'all'
  label: string | 'all'
  pinnedOnly: boolean
  /** 仅看待关注任务（与导航看板 tab 红点徽章同口径） */
  attentionOnly: boolean
}

export const EMPTY_ADV_FILTERS: BoardAdvFilters = { priority: 'all', agentId: 'all', backend: 'all', workdir: 'all', label: 'all', pinnedOnly: false, attentionOnly: false }

export function activeAdvFilterCount(filters: BoardAdvFilters): number {
  return (
    (filters.priority !== 'all' ? 1 : 0) +
    (filters.agentId !== 'all' ? 1 : 0) +
    (filters.backend !== 'all' ? 1 : 0) +
    (filters.workdir !== 'all' ? 1 : 0) +
    (filters.label !== 'all' ? 1 : 0) +
    (filters.pinnedOnly ? 1 : 0) +
    (filters.attentionOnly ? 1 : 0)
  )
}

export function isAdvFilterActive(filters: BoardAdvFilters): boolean {
  return activeAdvFilterCount(filters) > 0
}

/** 生效条件的人话摘要：折叠态下「筛选 N」按钮的 title / 空态横幅说明 */
export function advFilterSummary(filters: BoardAdvFilters, agentLabel: (id: string) => string): string {
  const parts: string[] = []
  if (filters.priority !== 'all') parts.push(`优先级=${PRIORITY_LABELS[filters.priority]}`)
  if (filters.agentId !== 'all') parts.push(`队员=${agentLabel(filters.agentId)}`)
  if (filters.backend !== 'all') parts.push(`后端=${filters.backend}`)
  if (filters.workdir !== 'all') parts.push(`工作区=${filters.workdir === '' ? WORKDIR_NONE_LABEL : filters.workdir}`)
  if (filters.label !== 'all') parts.push(`标签=${filters.label}`)
  if (filters.pinnedOnly) parts.push('仅置顶')
  if (filters.attentionOnly) parts.push('仅待关注')
  return parts.join(' · ')
}

/**
 * 多维组合筛选唯一判定：各维度 AND 组合。
 * 无 Issue 的卡（会议导航虚拟卡等）优先级按 none、标签按空数组参与判定。
 */
export function matchesAdvFilters(task: Task, issue: Issue | undefined, filters: BoardAdvFilters): boolean {
  if (filters.priority !== 'all' && (issue?.priority ?? 'none') !== filters.priority) return false
  if (filters.agentId !== 'all' && (task.agentId ?? '') !== filters.agentId) return false
  if (filters.backend !== 'all' && task.backend !== filters.backend) return false
  if (filters.workdir !== 'all' && (task.workdir ?? '') !== filters.workdir) return false
  if (filters.label !== 'all' && !(issue?.labels ?? []).includes(filters.label)) return false
  if (filters.pinnedOnly && issue?.pinned !== true) return false
  if (filters.attentionOnly && !needsAttention(task)) return false
  return true
}

export interface AdvFilterOption {
  value: string
  label: string
}

/** 下拉里工作区的展示名：未绑定 → （未绑定），其余取路径末段 */
export function workdirOptionLabel(dir: string): string {
  if (!dir) return WORKDIR_NONE_LABEL
  return dir.split(/[\\/]/).filter(Boolean).pop() ?? dir
}

/** 卡面出现过的后端（Task.backend 去重保序） */
export function collectBackendOptions(cards: { task: Task }[]): AdvFilterOption[] {
  const seen = new Set<string>()
  for (const entry of cards) seen.add(entry.task.backend)
  return [...seen].map((backend) => ({ value: backend, label: backend }))
}

/** 卡面出现过的工作区（原始 workdir 为 value，路径末段为展示名） */
export function collectWorkdirOptions(cards: { task: Task }[]): AdvFilterOption[] {
  const seen = new Set<string>()
  for (const entry of cards) seen.add(entry.task.workdir ?? '')
  return [...seen].map((dir) => ({ value: dir, label: workdirOptionLabel(dir) }))
}

/** 卡面出现过的标签（去重保序；排除「委派」——它是结构性标记，与「委派」类型胶囊重复） */
export function collectLabelOptions(cards: { issue?: Issue }[]): AdvFilterOption[] {
  const seen = new Set<string>()
  for (const entry of cards) for (const label of entry.issue?.labels ?? []) if (label && label !== '委派') seen.add(label)
  return [...seen].map((label) => ({ value: label, label }))
}

/**
 * 队员下拉选项：已注册队员 ∪ 卡面出现过的 agentId（已删除队员的历史卡仍可筛）；
 * label 缺注册名时回退原始 id。''（未指定队员）选项由调用方固定插入，不在此产生。
 */
export function collectAgentOptions(cards: { task: Task }[], agents: { id: string; name: string }[]): AdvFilterOption[] {
  const names = new Map(agents.map((agent) => [agent.id, agent.name]))
  const seen = new Set<string>()
  for (const entry of cards) if (entry.task.agentId) seen.add(entry.task.agentId)
  for (const id of names.keys()) seen.add(id)
  return [...seen].map((id) => ({ value: id, label: names.get(id) ?? id }))
}
