import type { AgentInfo } from '../../api'

const KEY = 'agentdeck:agent-list-preferences:v1'
export interface AgentPreferences { order: string[]; favorites: string[]; sort: 'manual' | 'name' }
export function readAgentPreferences(): AgentPreferences {
  try {
    const data = JSON.parse(localStorage.getItem(KEY) || '{}')
    const ids = (value: unknown) => Array.isArray(value) ? [...new Set(value.filter((x): x is string => typeof x === 'string' && x.length > 0))] : []
    return { order: ids(data.order), favorites: ids(data.favorites), sort: data.sort === 'name' ? 'name' : 'manual' }
  } catch { return { order: [], favorites: [], sort: 'manual' } }
}
export function writeAgentPreferences(value: AgentPreferences) {
  try { localStorage.setItem(KEY, JSON.stringify(value)) } catch {}
}
export function orderAgents(agents: AgentInfo[], preferences: AgentPreferences): AgentInfo[] {
  const rank = new Map(preferences.order.map((id, index) => [id, index]))
  return [...agents].sort((a, b) => preferences.sort === 'name'
    ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
    : (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
}
export function moveAgentOrder(agents: AgentInfo[], order: string[], source: string, target: string, after: boolean): string[] {
  const existing = new Set(agents.map(a => a.id))
  const ids = [...new Set([...order.filter(id => existing.has(id)), ...agents.map(a => a.id)])]
  if (source === target || !existing.has(source) || !existing.has(target)) return ids
  ids.splice(ids.indexOf(source), 1)
  ids.splice(ids.indexOf(target) + (after ? 1 : 0), 0, source)
  return ids
}
