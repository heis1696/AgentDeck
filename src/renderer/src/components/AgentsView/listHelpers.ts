// AgentsView 列表持久化读取、写保护判定与副本凭据检测辅助函数。

import type { AgentViewMode } from '../agents/AgentGroupFilterBar'

export type ListLoadState = 'loading' | 'ready' | 'error'

export function canPersistList<T>(state: ListLoadState, list: T[] | null, refreshing = false): list is T[] {
  return state === 'ready' && !refreshing && list !== null
}

export const AGENTS_VIEW_MODE_STORAGE_KEY = 'agentdeck:agents-view-mode'
export const AGENTS_COLLAPSED_GROUPS_STORAGE_KEY = 'agentdeck:agents-collapsed-groups'

// Treat credential assignments and recognizable credential values as sensitive,
// but do not discard ordinary prose merely mentioning tokens or passwords.
export function containsCopyCredential(text: string | undefined): boolean {
  if (!text) return false
  return /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|passwd|secret|client[_-]?secret)\b["']?\s*[:=]\s*["']?[^\s"'`,;}{]{8,}/i.test(text)
    || /\bbearer\s+[a-z0-9._~+\/-]{8,}/i.test(text)
    || /\bsk-[a-z0-9_-]{12,}/i.test(text)
}

export function readStoredViewMode(): AgentViewMode {
  try {
    const raw = localStorage.getItem(AGENTS_VIEW_MODE_STORAGE_KEY)
    if (raw === 'flat' || raw === 'grouped') return raw
  } catch {}
  return 'grouped'
}

export function readStoredCollapsedGroups(): Set<string> {
  try {
    const raw = localStorage.getItem(AGENTS_COLLAPSED_GROUPS_STORAGE_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((item): item is string => typeof item === 'string'))
    }
  } catch {}
  return new Set()
}
