// 主页分段导航、筛选条件、排序偏好、视图折叠及分组管理弹窗开关状态 hook。

import { useMemo, useState, type MutableRefObject } from 'react'
import type { AgentGroup, AgentInfo as Agent } from '../../api'
import { ui } from '../../ui/interaction-center'
import { isSystemAgent } from '../../../../shared/triage'
import type { AgentGroupFilterValue, AgentViewMode } from '../agents/AgentGroupFilterBar'
import { moveAgentOrder, readAgentPreferences, writeAgentPreferences } from '../agents/agentPreferences'
import type { AgentMainTab, AgentRoleFilter } from '../agents/constants'
import {
  AGENTS_COLLAPSED_GROUPS_STORAGE_KEY,
  AGENTS_VIEW_MODE_STORAGE_KEY,
  readStoredCollapsedGroups,
  readStoredViewMode
} from './listHelpers'

export interface UseAgentGroupsAndFiltersParams {
  agents: Agent[]
  groups: AgentGroup[]
  canWriteAgents: boolean
  agentsSnapshotRef: MutableRefObject<Agent[] | null>
  saveAgents_: (change: (current: Agent[]) => Agent[]) => Promise<Agent[] | null>
}

export function useAgentGroupsAndFilters({
  agents,
  groups,
  canWriteAgents,
  agentsSnapshotRef,
  saveAgents_
}: UseAgentGroupsAndFiltersParams) {
  // 主页分段 Tab 与筛选状态
  const [activeTab, setActiveTab] = useState<AgentMainTab>('team')
  const [roleFilter, setRoleFilter] = useState<AgentRoleFilter>('all')
  const [backendFilter, setBackendFilter] = useState('')
  const [agentQuery, setAgentQuery] = useState('')
  const [groupFilter, setGroupFilter] = useState<AgentGroupFilterValue>('all')
  const [viewMode, setViewMode] = useState<AgentViewMode>(() => readStoredViewMode())
  const [collapsedGroupIds, setCollapsedGroupIds] = useState<Set<string>>(() => readStoredCollapsedGroups())
  const [preferences, setPreferences] = useState(readAgentPreferences)
  const [favoriteOnly, setFavoriteOnly] = useState(false)
  const updatePreferences = (change: (prev: typeof preferences) => typeof preferences) =>
    setPreferences(prev => { const next = change(prev); writeAgentPreferences(next); return next })
  const reorderAgent = (source: string, target: string, after: boolean) =>
    updatePreferences(prev => ({ ...prev, order: moveAgentOrder(agents, prev.order, source, target, after), sort: 'manual' }))
  const [createGroupMode, setCreateGroupMode] = useState(false)
  const [groupManagerOpen, setGroupManagerOpen] = useState(false)
  const [groupManagerEditId, setGroupManagerEditId] = useState<string | null>(null)
  const [membersModalGroupId, setMembersModalGroupId] = useState<string | null>(null)

  const toggleFavorite = (id: string) =>
    updatePreferences(prev => ({
      ...prev,
      favorites: prev.favorites.includes(id) ? prev.favorites.filter(x => x !== id) : [...prev.favorites, id]
    }))

  const setSort = (sort: typeof preferences.sort) => updatePreferences(prev => ({ ...prev, sort }))

  const pruneGroupFilter = (validIds: Set<string>) => {
    setGroupFilter((prev) => (prev === 'all' || prev === 'ungrouped' || validIds.has(prev) ? prev : 'all'))
  }

  const handleViewModeChange = (mode: AgentViewMode) => {
    setViewMode(mode)
    try {
      localStorage.setItem(AGENTS_VIEW_MODE_STORAGE_KEY, mode)
    } catch {}
  }

  const persistCollapsedGroups = (next: Set<string>) => {
    try {
      localStorage.setItem(AGENTS_COLLAPSED_GROUPS_STORAGE_KEY, JSON.stringify([...next]))
    } catch {}
  }

  const handleToggleGroupCollapsed = (sectionKey: string) => {
    setCollapsedGroupIds((prev) => {
      const next = new Set(prev)
      if (next.has(sectionKey)) next.delete(sectionKey)
      else next.add(sectionKey)
      persistCollapsedGroups(next)
      return next
    })
  }

  const handleToggleCollapseAllGroups = (sectionKeys: string[]) => {
    setCollapsedGroupIds((prev) => {
      const allCollapsedNow = sectionKeys.length > 0 && sectionKeys.every((k) => prev.has(k))
      const next = new Set(prev)
      if (allCollapsedNow) {
        for (const k of sectionKeys) next.delete(k)
      } else {
        for (const k of sectionKeys) next.add(k)
      }
      persistCollapsedGroups(next)
      return next
    })
  }

  const openCreateGroup = () => {
    setCreateGroupMode(true)
    setGroupManagerEditId(null)
    setGroupManagerOpen(true)
  }

  const openGroupManager = (editGroupId?: string) => {
    setCreateGroupMode(false)
    setGroupManagerEditId(editGroupId ?? null)
    setGroupManagerOpen(true)
  }

  const closeGroupManager = () => {
    setGroupManagerOpen(false)
    setGroupManagerEditId(null)
  }

  const openGroupMembers = (groupId: string) => {
    setMembersModalGroupId(groupId)
  }

  const closeGroupMembers = () => {
    setMembersModalGroupId(null)
  }

  const openMembersFromManager = (gid: string) => {
    setGroupManagerOpen(false)
    setGroupManagerEditId(null)
    openGroupMembers(gid)
  }

  const handleSaveGroupMembers = async (
    groupId: string,
    selectedAgentIds: Set<string>
  ): Promise<boolean> => {
    const current = agentsSnapshotRef.current
    const targetGroup = groups.find((g) => g.id === groupId)
    if (!canWriteAgents || !current || !targetGroup) return false
    let added = 0
    let removed = 0
    const nextList = current.map((a) => {
      if (isSystemAgent(a)) return a
      const shouldBeIn = selectedAgentIds.has(a.id)
      const currentlyIn = a.groupId === groupId
      if (shouldBeIn && !currentlyIn) {
        added++
        return { ...a, groupId }
      }
      if (!shouldBeIn && currentlyIn) {
        removed++
        const { groupId: _drop, ...rest } = a
        return rest
      }
      return a
    })
    if (added === 0 && removed === 0) return true
    const saved = await saveAgents_(() => nextList)
    if (!saved) return false
    const parts: string[] = []
    if (added > 0) parts.push(`+${added}`)
    if (removed > 0) parts.push(`-${removed}`)
    ui.toast.success(`已更新「${targetGroup.name}」成员（${parts.join(' / ')}）`)
    return true
  }

  const handleMoveAgentToGroup = async (agentId: string, targetGroupId: string | undefined) => {
    const current = agentsSnapshotRef.current
    if (!canWriteAgents || !current) return
    const targetAgent = current.find((a) => a.id === agentId)
    if (!targetAgent || isSystemAgent(targetAgent)) return
    const currentGroupId = targetAgent.groupId || undefined
    if (currentGroupId === targetGroupId) return
    const saved = await saveAgents_((list) =>
      list.map((a) => {
        if (a.id !== agentId) return a
        if (targetGroupId) return { ...a, groupId: targetGroupId }
        const { groupId: _drop, ...rest } = a
        return rest
      })
    )
    if (!saved) return
    const targetGroup = targetGroupId ? groups.find((g) => g.id === targetGroupId) : undefined
    ui.toast.success(
      targetGroup
        ? `已将「${targetAgent.name}」移至「${targetGroup.name}」`
        : `已将「${targetAgent.name}」移出分组（未分组）`
    )
  }

  const membersModalGroup = useMemo(
    () => (membersModalGroupId ? groups.find((g) => g.id === membersModalGroupId) ?? null : null),
    [groups, membersModalGroupId]
  )

  const groupMemberCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const g of groups) counts[g.id] = 0
    for (const a of agents) {
      if (isSystemAgent(a) || !a.groupId) continue
      if (a.groupId in counts) counts[a.groupId]++
    }
    return counts
  }, [agents, groups])

  return {
    activeTab,
    setActiveTab,
    roleFilter,
    setRoleFilter,
    backendFilter,
    setBackendFilter,
    agentQuery,
    setAgentQuery,
    groupFilter,
    setGroupFilter,
    viewMode,
    collapsedGroupIds,
    preferences,
    favoriteOnly,
    setFavoriteOnly,
    reorderAgent,
    toggleFavorite,
    setSort,
    createGroupMode,
    groupManagerOpen,
    groupManagerEditId,
    membersModalGroup,
    groupMemberCounts,
    pruneGroupFilter,
    handleViewModeChange,
    handleToggleGroupCollapsed,
    handleToggleCollapseAllGroups,
    openCreateGroup,
    openGroupManager,
    closeGroupManager,
    openGroupMembers,
    closeGroupMembers,
    openMembersFromManager,
    handleSaveGroupMembers,
    handleMoveAgentToGroup
  }
}
