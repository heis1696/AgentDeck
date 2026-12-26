import { useEffect, useMemo, useRef, useState } from 'react'
import { Download, Plus, Sparkles, Users, Upload } from 'lucide-react'
import {
  agentGroupsSupported,
  bridge,
  fetchAgentGroups,
  fetchAgentReviews,
  newAgentGroupIdApi,
  rollbackAgentRevision,
  saveAgentGroupsApi,
  subscribeAgentGroupsUpdated,
  subscribeAgentsUpdated,
  toggleAgentLock,
  toggleAgentEnabled,
  toggleLeaderPrototype,
  workspaceMemoryUpsert,
  type AgentGroup,
  type AgentInfo as Agent,
  type AgentModelCatalog,
  type ApiPresetInfo as Preset,
  type AgentDraft,
  type EvaluateOutcome,
  type WorkerReviewSummary
} from '../api'
import { ui } from '../ui/interaction-center'
import { PageHeader } from '../ui/PageHeader'
import { DEFAULT_AGENT_COLOR } from '../../../shared/forge'
import { isSystemAgent } from '../../../shared/triage'
import type { McpMeta } from '../../../shared/extensions'
import { AgentListPanel, UNGROUPED_SECTION_KEY } from './agents/AgentListPanel'
import { AgentGroupManagerModal } from './agents/AgentGroupManagerModal'
import { AgentGroupMembersModal } from './agents/AgentGroupMembersModal'
import type { AgentGroupFilterValue, AgentViewMode } from './agents/AgentGroupFilterBar'
import { readAgentPreferences, writeAgentPreferences, moveAgentOrder } from './agents/agentPreferences'
import { AgentStudio } from './agents/AgentStudio'
import { DraftWizardModal } from './agents/DraftWizardModal'
import { PresetsPanel, PresetEditorModal } from './agents/PresetsPanel'
import { BuiltinPresetsPanel, countPendingPresets } from './agents/BuiltinPresetsPanel'
import {
  isAgentDirty,
  type AgentMainTab,
  type AgentRoleFilter,
  type PresetProbeStatus,
  type StudioRailTab
} from './agents/constants'

export type ListLoadState = 'loading' | 'ready' | 'error'

export function canPersistList<T>(state: ListLoadState, list: T[] | null, refreshing = false): list is T[] {
  return state === 'ready' && !refreshing && list !== null
}

const AGENTS_VIEW_MODE_STORAGE_KEY = 'agentdeck:agents-view-mode'
const AGENTS_COLLAPSED_GROUPS_STORAGE_KEY = 'agentdeck:agents-collapsed-groups'

// Treat credential assignments and recognizable credential values as sensitive,
// but do not discard ordinary prose merely mentioning tokens or passwords.
export function containsCopyCredential(text: string | undefined): boolean {
  if (!text) return false
  return /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|passwd|secret|client[_-]?secret)\b["']?\s*[:=]\s*["']?[^\s"'`,;}{]{8,}/i.test(text)
    || /\bbearer\s+[a-z0-9._~+\/-]{8,}/i.test(text)
    || /\bsk-[a-z0-9_-]{12,}/i.test(text)
}

function readStoredViewMode(): AgentViewMode {
  try {
    const raw = localStorage.getItem(AGENTS_VIEW_MODE_STORAGE_KEY)
    if (raw === 'flat' || raw === 'grouped') return raw
  } catch {}
  return 'grouped'
}

function readStoredCollapsedGroups(): Set<string> {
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

/** Agent 管理页（顶级 tab）：分段导航主页（团队编制 / 系统引擎 / API 预设）+ 全页双栏 AgentStudio 设计工作台。 */
export function AgentsView() {
  const [agents, setAgents] = useState<Agent[]>([])
  const [groups, setGroups] = useState<AgentGroup[]>([])
  const [presets, setPresets] = useState<Preset[]>([])
  const [mcpServers, setMcpServers] = useState<McpMeta[]>([])
  const [agentsLoadState, setAgentsLoadState] = useState<ListLoadState>('loading')
  const [groupsLoadState, setGroupsLoadState] = useState<ListLoadState>('loading')
  const [presetsLoadState, setPresetsLoadState] = useState<ListLoadState>('loading')
  const [agentsError, setAgentsError] = useState<string | null>(null)
  const [groupsError, setGroupsError] = useState<string | null>(null)
  const [presetsError, setPresetsError] = useState<string | null>(null)
  // 预置队员（内置默认队伍影子存档）：挂载时经 bridge.agents.defaults 加载一次，不随名单变化重复请求
  const [builtinDefaults, setBuiltinDefaults] = useState<Agent[]>([])
  const [builtinLoadState, setBuiltinLoadState] = useState<ListLoadState>('loading')
  const [builtinError, setBuiltinError] = useState<string | null>(null)
  const [agentsRefreshing, setAgentsRefreshing] = useState(true)
  const [groupsRefreshing, setGroupsRefreshing] = useState(true)
  const [presetsRefreshing, setPresetsRefreshing] = useState(true)
  const [agentsSaving, setAgentsSaving] = useState(false)
  const [groupsSaving, setGroupsSaving] = useState(false)
  const [presetsSaving, setPresetsSaving] = useState(false)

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
  const updatePreferences = (change: (prev: typeof preferences) => typeof preferences) => setPreferences(prev => { const next = change(prev); writeAgentPreferences(next); return next })
  const reorderAgent = (source: string, target: string, after: boolean) => updatePreferences(prev => ({ ...prev, order: moveAgentOrder(agents, prev.order, source, target, after), sort: 'manual' }))
  const [createGroupMode, setCreateGroupMode] = useState(false)
  const [groupManagerOpen, setGroupManagerOpen] = useState(false)
  const [groupManagerEditId, setGroupManagerEditId] = useState<string | null>(null)
  const [membersModalGroupId, setMembersModalGroupId] = useState<string | null>(null)

  // Pointer 拖拽改组态（替代原生 HTML5 draggable，彻底解决 Windows 拖拽期间滚轮无法滚动页面的问题）
  const [pointerDrag, setPointerDrag] = useState<{
    agent: Agent
    x: number
    y: number
    targetKey: string | null
  } | null>(null)
  const scrollBodyRef = useRef<HTMLDivElement | null>(null)
  const suppressCardClickUntilRef = useRef(0)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const moveAgentRef = useRef<(agentId: string, targetGroupId: string | undefined) => Promise<void>>(
    async () => {}
  )

  // 预设操作状态
  const [creatingPreset, setCreatingPreset] = useState(false)
  const [testingPresetId, setTestingPresetId] = useState<string | null>(null)
  const [presetProbeStats, setPresetProbeStats] = useState<Record<string, PresetProbeStatus>>({})
  const [editingPreset, setEditingPreset] = useState<Preset | null>(null)

  // 并发/重入保护 refs
  const agentsSavingRef = useRef(false)
  const groupsSavingRef = useRef(false)
  const presetsSavingRef = useRef(false)
  const deletingAgentRef = useRef(new Set<string>())
  const deletingPresetRef = useRef(new Set<string>())
  const [deletingAgentIds, setDeletingAgentIds] = useState<Set<string>>(() => new Set())
  const [deletingPresetIds, setDeletingPresetIds] = useState<Set<string>>(() => new Set())
  const agentsSnapshotRef = useRef<Agent[] | null>(null)
  const groupsSnapshotRef = useRef<AgentGroup[] | null>(null)
  const presetsSnapshotRef = useRef<Preset[] | null>(null)
  const agentsRequestRef = useRef(0)
  const groupsRequestRef = useRef(0)
  const presetsRequestRef = useRef(0)
  const builtinRequestRef = useRef(0)
  const mcpRequestRef = useRef(0)
  const modelRequestRef = useRef(0)
  const catalogBusyRef = useRef(false)
  const presetModelRequestRef = useRef(new Map<string, number>())
  const presetModelBusyRef = useRef(new Set<string>())

  // 全页 AgentStudio 工作台状态
  const [editing, setEditing] = useState<Agent | null>(null)
  const [editingOriginal, setEditingOriginal] = useState<Agent | null>(null)
  const [studioRailTab, setStudioRailTab] = useState<StudioRailTab>('forge')
  const [revisionsVersion, setRevisionsVersion] = useState(0)
  const [catalog, setCatalog] = useState<AgentModelCatalog | null>(null)
  const [fetching, setFetching] = useState(false)

  // 锻造师·从描述生成 / 导入 .md 向导状态
  const [draftOpen, setDraftOpen] = useState(false)
  const [draftStage, setDraftStage] = useState<'input' | 'clarify' | 'confirm'>('input')
  const [draftText, setDraftText] = useState('')
  const [draftQuestions, setDraftQuestions] = useState<string[]>([])
  const [draftAnswers, setDraftAnswers] = useState<string[]>([])
  const [draftResult, setDraftResult] = useState<AgentDraft | null>(null)
  const [draftPicked, setDraftPicked] = useState<Record<string, boolean>>({})
  const [drafting, setDrafting] = useState(false)
  const [draftFromImport, setDraftFromImport] = useState(false)
  const [evaluating, setEvaluating] = useState(false)
  const [evaluation, setEvaluation] = useState<EvaluateOutcome | null>(null)

  // 全量配置包导出 / 导入进行中（防重入）
  const [bundleBusy, setBundleBusy] = useState(false)

  // 团队自进化：审核战绩汇总
  const [reviewSummaries, setReviewSummaries] = useState<Record<string, WorkerReviewSummary>>({})

  const loadReviews = async () => {
    try {
      const res = await fetchAgentReviews()
      if (res.ok && res.summaries) setReviewSummaries(res.summaries)
    } catch {}
  }

  const loadAgents = async () => {
    const request = ++agentsRequestRef.current
    setAgentsRefreshing(true)
    setAgentsError(null)
    if (agentsSnapshotRef.current === null) setAgentsLoadState('loading')
    try {
      const next = await bridge.agents.list()
      if (request !== agentsRequestRef.current) return
      agentsSnapshotRef.current = next
      setAgents(next)
      setAgentsLoadState('ready')
      void loadReviews()
    } catch (cause) {
      if (request !== agentsRequestRef.current) return
      setAgentsLoadState(agentsSnapshotRef.current === null ? 'error' : 'ready')
      setAgentsError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (request === agentsRequestRef.current) setAgentsRefreshing(false)
    }
  }

  const loadGroups = async () => {
    const request = ++groupsRequestRef.current
    setGroupsRefreshing(true)
    setGroupsError(null)
    if (groupsSnapshotRef.current === null) setGroupsLoadState('loading')
    try {
      const next = await fetchAgentGroups()
      if (request !== groupsRequestRef.current) return
      groupsSnapshotRef.current = next
      setGroups(next)
      setGroupsLoadState('ready')
    } catch (cause) {
      if (request !== groupsRequestRef.current) return
      setGroupsLoadState(groupsSnapshotRef.current === null ? 'error' : 'ready')
      setGroupsError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (request === groupsRequestRef.current) setGroupsRefreshing(false)
    }
  }

  const loadPresets = async () => {
    const request = ++presetsRequestRef.current
    setPresetsRefreshing(true)
    setPresetsError(null)
    if (presetsSnapshotRef.current === null) setPresetsLoadState('loading')
    try {
      const next = await bridge.presets.list()
      if (request !== presetsRequestRef.current) return
      presetsSnapshotRef.current = next
      setPresets(next)
      setPresetsLoadState('ready')
    } catch (cause) {
      if (request !== presetsRequestRef.current) return
      setPresetsLoadState(presetsSnapshotRef.current === null ? 'error' : 'ready')
      setPresetsError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (request === presetsRequestRef.current) setPresetsRefreshing(false)
    }
  }

  const loadMcpServers = async () => {
    const fn = bridge?.mcp?.list
    if (typeof fn !== 'function') return
    const request = ++mcpRequestRef.current
    try {
      const next = await fn()
      if (request === mcpRequestRef.current && Array.isArray(next)) setMcpServers(next)
    } catch {}
  }

  const loadBuiltinDefaults = async () => {
    const fn = bridge.agents.defaults
    if (typeof fn !== 'function') return
    const request = ++builtinRequestRef.current
    setBuiltinLoadState('loading')
    setBuiltinError(null)
    try {
      const next = await fn()
      if (request !== builtinRequestRef.current) return
      setBuiltinDefaults(next)
      setBuiltinLoadState('ready')
    } catch (cause) {
      if (request !== builtinRequestRef.current) return
      setBuiltinError(cause instanceof Error ? cause.message : String(cause))
      setBuiltinLoadState('error')
    }
  }

  useEffect(() => {
    void loadAgents()
    void loadGroups()
    void loadPresets()
    void loadMcpServers()
    void loadBuiltinDefaults()
    const unsubAgents = subscribeAgentsUpdated((next) => {
      agentsSnapshotRef.current = next
      setAgents(next)
      setAgentsLoadState('ready')
      setAgentsError(null)
      void loadReviews()
    })
    const unsubGroups = subscribeAgentGroupsUpdated((next) => {
      groupsSnapshotRef.current = next
      setGroups(next)
      setGroupsLoadState('ready')
      setGroupsError(null)
      const validIds = new Set(next.map((g) => g.id))
      setGroupFilter((prev) => (prev === 'all' || prev === 'ungrouped' || validIds.has(prev) ? prev : 'all'))
    })
    return () => {
      agentsRequestRef.current++
      groupsRequestRef.current++
      presetsRequestRef.current++
      mcpRequestRef.current++
      builtinRequestRef.current++
      unsubAgents()
      unsubGroups()
    }
  }, [])

  const refreshCatalog = (backend: string, presetId?: string) => {
    const request = ++modelRequestRef.current
    catalogBusyRef.current = false
    setCatalog(null)
    if (!backend) return
    const source = presetId ? bridge.presets.models(presetId) : bridge.agents.models(backend)
    source
      .then((c) => { if (request === modelRequestRef.current) setCatalog(c) })
      .catch(() => { if (request === modelRequestRef.current) setCatalog(null) })
  }

  useEffect(() => {
    if (!editing) {
      ++modelRequestRef.current
      catalogBusyRef.current = false
      setCatalog(null)
      return
    }
    refreshCatalog(editing.backend, editing.presetId)
  }, [editing?.backend, editing?.presetId])

  const refetchCatalog = () => {
    if (!editing || catalogBusyRef.current) return
    const request = ++modelRequestRef.current
    catalogBusyRef.current = true
    setFetching(true)
    const target = { backend: editing.backend, presetId: editing.presetId }
    const source = target.presetId ? bridge.presets.models(target.presetId) : bridge.agents.models(target.backend)
    source
      .then((c) => {
        if (request !== modelRequestRef.current) return
        setCatalog(c)
        ui.toast.success(`获取到 ${c.models.length} 个模型`)
      })
      .catch((e) => {
        if (request === modelRequestRef.current) {
          ui.toast.error('获取模型失败: ' + (e instanceof Error ? e.message : String(e)))
        }
      })
      .finally(() => {
        if (request === modelRequestRef.current) {
          catalogBusyRef.current = false
          setFetching(false)
        }
      })
  }

  const canWriteAgents = canPersistList(agentsLoadState, agentsSnapshotRef.current, agentsRefreshing) && !agentsError && !agentsSaving
  // 预置队员页签与整队重置只在桥接可用时露出（兼容热更期的旧 preload）
  const builtinSupported =
    typeof bridge.agents.defaults === 'function' && typeof bridge.agents.resetDefaults === 'function'
  const canWriteGroups =
    canPersistList(groupsLoadState, groupsSnapshotRef.current, groupsRefreshing) &&
    !groupsError &&
    !groupsSaving &&
    agentGroupsSupported()
  const canManageGroups = canWriteAgents && canWriteGroups
  const canWritePresets = canPersistList(presetsLoadState, presetsSnapshotRef.current, presetsRefreshing) && !presetsError && !presetsSaving

  const saveAgents_ = async (change: (current: Agent[]) => Agent[]) => {
    const current = agentsSnapshotRef.current
    if (!canWriteAgents || !current || agentsSavingRef.current) {
      ui.toast.error('Agent 列表尚未成功加载，暂不能保存')
      return null
    }
    agentsSavingRef.current = true
    setAgentsSaving(true)
    try {
      const saved = await bridge.agents.save(change(current))
      agentsSnapshotRef.current = saved
      setAgents(saved)
      setAgentsLoadState('ready')
      setAgentsError(null)
      return saved
    } catch (cause) {
      ui.toast.error('Agent 保存失败：' + (cause instanceof Error ? cause.message : String(cause)))
      return null
    } finally {
      agentsSavingRef.current = false
      setAgentsSaving(false)
    }
  }

  const saveGroups_ = async (nextGroups: AgentGroup[]): Promise<boolean> => {
    if (!canWriteGroups || groupsSavingRef.current) {
      ui.toast.error('自定义分组尚未就绪，暂不能保存')
      return false
    }
    groupsSavingRef.current = true
    setGroupsSaving(true)
    try {
      const saved = await saveAgentGroupsApi(nextGroups)
      groupsSnapshotRef.current = saved
      setGroups(saved)
      setGroupsLoadState('ready')
      setGroupsError(null)
      const validIds = new Set(saved.map((g) => g.id))
      setGroupFilter((prev) => (prev === 'all' || prev === 'ungrouped' || validIds.has(prev) ? prev : 'all'))
      // 同步本地快照里指向已删分组的 Agent.groupId（主进程已级联清理并广播，本地提前对齐防止旧 mock/竞态闪烁）
      if (agentsSnapshotRef.current?.some((a) => a.groupId && !validIds.has(a.groupId))) {
        const cleaned = agentsSnapshotRef.current.map((a) => {
          if (!a.groupId || validIds.has(a.groupId)) return a
          const { groupId: _drop, ...rest } = a
          return rest
        })
        agentsSnapshotRef.current = cleaned
        setAgents(cleaned)
      }
      setEditing((prev) => {
        if (!prev?.groupId || validIds.has(prev.groupId)) return prev
        const { groupId: _drop, ...rest } = prev
        return rest
      })
      setEditingOriginal((prev) => {
        if (!prev?.groupId || validIds.has(prev.groupId)) return prev
        const { groupId: _drop, ...rest } = prev
        return rest
      })
      return true
    } catch (cause) {
      ui.toast.error('分组保存失败：' + (cause instanceof Error ? cause.message : String(cause)))
      return false
    } finally {
      groupsSavingRef.current = false
      setGroupsSaving(false)
    }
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

  const openGroupManager = (editGroupId?: string) => {
    setCreateGroupMode(false)
    setGroupManagerEditId(editGroupId ?? null)
    setGroupManagerOpen(true)
  }

  const openGroupMembers = (groupId: string) => {
    setMembersModalGroupId(groupId)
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

  moveAgentRef.current = handleMoveAgentToGroup

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  const resolveDropTargetAtPoint = (x: number, y: number): string | null => {
    const elements: Element[] =
      typeof document.elementsFromPoint === 'function'
        ? document.elementsFromPoint(x, y)
        : typeof document.elementFromPoint === 'function'
          ? [document.elementFromPoint(x, y)].filter((el): el is Element => el !== null)
          : []
    for (const el of elements) {
      const card = (el as HTMLElement).closest?.('[data-agent-sort-id]') as HTMLElement | null
      if (card && preferences.sort === 'manual') {
        const rect = card.getBoundingClientRect()
        return `__card__${y >= rect.top + rect.height / 2 ? 'after:' : 'before:'}${encodeURIComponent(card.dataset.agentSortId || '')}`
      }
      const target = (el as HTMLElement).closest?.('[data-drop-group-id]') as HTMLElement | null
      if (target) {
        const key = target.getAttribute('data-drop-group-id')
        if (key) return key
      }
    }
    return null
  }

  const startPointerDrag = (agent: Agent, startX: number, startY: number) => {
    dragCleanupRef.current?.()
    const DRAG_THRESHOLD_PX = 6
    const EDGE_SCROLL_ZONE_PX = 76
    const MAX_EDGE_SCROLL_STEP = 16
    let active = false
    let curX = startX
    let curY = startY
    let curTarget: string | null = null
    let autoScrollRaf = 0

    const syncTarget = () => {
      const nextTarget = resolveDropTargetAtPoint(curX, curY)
      if (nextTarget !== curTarget) {
        curTarget = nextTarget
        setPointerDrag((prev) => (prev ? { ...prev, targetKey: nextTarget } : prev))
      }
    }

    const stopAutoScroll = () => {
      if (autoScrollRaf) {
        cancelAnimationFrame(autoScrollRaf)
        autoScrollRaf = 0
      }
    }

    const runAutoScroll = () => {
      autoScrollRaf = 0
      if (!active) return
      const scroller = scrollBodyRef.current
      if (scroller) {
        const rect = scroller.getBoundingClientRect()
        let delta = 0
        if (curY < rect.top + EDGE_SCROLL_ZONE_PX) {
          const ratio = Math.min(1, Math.max(0, (rect.top + EDGE_SCROLL_ZONE_PX - curY) / EDGE_SCROLL_ZONE_PX))
          delta = -Math.max(4, Math.round(ratio * MAX_EDGE_SCROLL_STEP))
        } else if (curY > rect.bottom - EDGE_SCROLL_ZONE_PX) {
          const ratio = Math.min(1, Math.max(0, (curY - (rect.bottom - EDGE_SCROLL_ZONE_PX)) / EDGE_SCROLL_ZONE_PX))
          delta = Math.max(4, Math.round(ratio * MAX_EDGE_SCROLL_STEP))
        }
        if (delta !== 0) {
          const before = scroller.scrollTop
          scroller.scrollTop += delta
          if (scroller.scrollTop !== before) syncTarget()
        }
      }
      autoScrollRaf = requestAnimationFrame(runAutoScroll)
    }

    const cleanup = () => {
      stopAutoScroll()
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('wheel', onWheel)
      dragCleanupRef.current = null
      setPointerDrag(null)
    }

    const onPointerMove = (ev: PointerEvent) => {
      curX = ev.clientX
      curY = ev.clientY
      if (!active) {
        if (Math.hypot(curX - startX, curY - startY) < DRAG_THRESHOLD_PX) return
        active = true
        curTarget = resolveDropTargetAtPoint(curX, curY)
        setPointerDrag({ agent, x: curX, y: curY, targetKey: curTarget })
        autoScrollRaf = requestAnimationFrame(runAutoScroll)
        return
      }
      curTarget = resolveDropTargetAtPoint(curX, curY)
      setPointerDrag({ agent, x: curX, y: curY, targetKey: curTarget })
    }

    const onWheel = (ev: WheelEvent) => {
      if (!active) return
      const scroller = scrollBodyRef.current
      if (!scroller) return
      // 拖拽期间由滚轮事件显式驱动 .psh-body 滚动（同时兼容像素/行/页三种 deltaMode），
      // 避免按住左键拖拽或指针离开滚动容器时滚轮不生效，并用 preventDefault 防止双重滚动。
      const pixelDeltaY =
        ev.deltaMode === 1
          ? ev.deltaY * 32
          : ev.deltaMode === 2
            ? ev.deltaY * Math.max(scroller.clientHeight, 240)
            : ev.deltaY
      if (pixelDeltaY !== 0) {
        scroller.scrollTop += pixelDeltaY
        ev.preventDefault()
        requestAnimationFrame(syncTarget)
      }
    }

    const onPointerUp = () => {
      const wasActive = active
      const dropKey = curTarget
      cleanup()
      if (!wasActive) return
      // 刚完成拖拽松手时，抑制紧随其后的合成 click 事件，避免误触发打开 AgentStudio
      suppressCardClickUntilRef.current = Date.now() + 250
      if (dropKey?.startsWith('__card__')) {
        const [position, encoded] = dropKey.slice(8).split(':')
        const target = agents.find(a => a.id === decodeURIComponent(encoded || ''))
        if (target && target.id !== agent.id) {
          if (viewMode === 'grouped' && (agent.groupId || '') !== (target.groupId || '')) void moveAgentRef.current(agent.id, target.groupId || undefined)
          reorderAgent(agent.id, target.id, position === 'after')
        }
      } else if (dropKey) {
        const targetGroupId = dropKey === UNGROUPED_SECTION_KEY ? undefined : dropKey
        void moveAgentRef.current(agent.id, targetGroupId)
      }
    }

    const onPointerCancel = () => {
      if (active) suppressCardClickUntilRef.current = Date.now() + 250
      cleanup()
    }

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && active) {
        ev.preventDefault()
        suppressCardClickUntilRef.current = Date.now() + 250
        cleanup()
      }
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('wheel', onWheel, { passive: false })
    dragCleanupRef.current = cleanup
  }

  const shouldSuppressCardClick = () => Date.now() < suppressCardClickUntilRef.current

  const membersModalGroup = useMemo(
    () => (membersModalGroupId ? groups.find((g) => g.id === membersModalGroupId) ?? null : null),
    [groups, membersModalGroupId]
  )

  const pointerDragTargetLabel = useMemo(() => {
    if (!pointerDrag?.targetKey) return null
    if (pointerDrag.targetKey.startsWith('__card__')) return '卡片排序位置'
    if (pointerDrag.targetKey === UNGROUPED_SECTION_KEY) return '未分组'
    return groups.find((g) => g.id === pointerDrag.targetKey)?.name ?? null
  }, [pointerDrag, groups])

  const groupMemberCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const g of groups) counts[g.id] = 0
    for (const a of agents) {
      if (isSystemAgent(a) || !a.groupId) continue
      if (a.groupId in counts) counts[a.groupId]++
    }
    return counts
  }, [agents, groups])

  const builtinPendingCount = useMemo(
    () => countPendingPresets(builtinDefaults, agents),
    [builtinDefaults, agents]
  )

  const savePresets_ = async (change: (current: Preset[]) => Preset[]) => {
    const current = presetsSnapshotRef.current
    if (!canWritePresets || !current || presetsSavingRef.current) {
      ui.toast.error('预设列表尚未成功加载，暂不能保存')
      return false
    }
    presetsSavingRef.current = true
    setPresetsSaving(true)
    try {
      const saved = await bridge.presets.save(change(current))
      presetsSnapshotRef.current = saved
      setPresets(saved)
      setPresetsLoadState('ready')
      setPresetsError(null)
      return true
    } catch (cause) {
      ui.toast.error('预设保存失败：' + (cause instanceof Error ? cause.message : String(cause)))
      return false
    } finally {
      presetsSavingRef.current = false
      setPresetsSaving(false)
    }
  }

  const openStudio = (agent: Agent, initialTab: StudioRailTab = 'forge') => {
    if (!canWriteAgents) return
    setEditing({ ...agent })
    setEditingOriginal({ ...agent })
    setStudioRailTab(initialTab)
    void loadMcpServers()
  }

  const duplicateAgent = (source: Agent) => {
    if (!canWriteAgents || isSystemAgent(source)) return
    const names = new Set(agents.map(a => a.name.trim().toLocaleLowerCase()))
    const base = `${source.name} 副本`
    let name = base
    for (let n = 2; names.has(name.toLocaleLowerCase()); n++) name = `${base} ${n}`
    const next: Agent = {
      id: `ag_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`, name,
      backend: source.backend, model: source.model, presetId: source.presetId, thinking: source.thinking,
      thinkingProtocol: source.thinkingProtocol, maxConcurrentTasks: source.maxConcurrentTasks, color: source.color, role: source.role,
      note: containsCopyCredential(source.note) ? '' : source.note,
      systemPrompt: containsCopyCredential(source.systemPrompt) ? '' : source.systemPrompt,
      groupId: source.groupId, subordinates: [], consultants: [], sharedWorkspace: source.sharedWorkspace === true
    }
    if ((source.systemPrompt && !next.systemPrompt) || (source.note && !next.note)) ui.toast.info('检测到可能的凭据，副本未预填相关文本，请检查后手动填写')
    setEditing(next)
    setEditingOriginal(null)
    setStudioRailTab('forge')
  }

  const addAgent = (presetGroupId?: string) => {
    if (!canWriteAgents) return
    const next: Agent = {
      id: `ag_${Date.now().toString(36)}`,
      name: '',
      backend: 'zcode',
      color: DEFAULT_AGENT_COLOR,
      note: '',
      role: '',
      systemPrompt: '',
      subordinates: [],
      consultants: [],
      sharedWorkspace: false,
      model: '',
      presetId: '',
      ...(presetGroupId ? { groupId: presetGroupId } : {})
    }
    setEditing(next)
    setEditingOriginal(null)
    setStudioRailTab('forge')
  }

  const patchEditing = (patch: Partial<Agent>) => {
    setEditing((prev) => (prev ? { ...prev, ...patch } : prev))
  }

  const resetEditing = () => {
    if (editingOriginal) {
      setEditing({ ...editingOriginal })
    } else if (editing) {
      setEditing({
        id: editing.id,
        name: '',
        backend: 'zcode',
        color: DEFAULT_AGENT_COLOR,
        note: '',
        role: '',
        systemPrompt: '',
        subordinates: [],
        consultants: [],
        sharedWorkspace: false,
        model: '',
        presetId: ''
      })
    }
  }

  const handleBackFromStudio = async () => {
    if (!editing) return
    if (!agentsSaving && editingOriginal && isAgentDirty(editing, editingOriginal)) {
      const leave = await ui.confirm({
        title: '放弃未保存的修改？',
        body: '当前设计工作台有未保存的更改，返回列表将丢失这些修改。',
        confirmText: '放弃并返回',
        danger: true
      })
      if (!leave) return
    }
    setEditing(null)
    setEditingOriginal(null)
  }

  const commitEditing = async () => {
    if (!editing) return
    const saved = await saveAgents_((current) => {
      const exists = current.some((a) => a.id === editing.id)
      return exists ? current.map((a) => (a.id === editing.id ? editing : a)) : [...current, editing]
    })
    if (saved) {
      setRevisionsVersion((v) => v + 1)
      setEditing(null)
      setEditingOriginal(null)
    }
  }

  const handleApplyPatchAndSave = async (patch: Partial<Agent>) => {
    if (!editing) return
    const merged: Agent = { ...editing, ...patch }
    const saved = await saveAgents_((current) => {
      const exists = current.some((a) => a.id === merged.id)
      return exists ? current.map((a) => (a.id === merged.id ? merged : a)) : [...current, merged]
    })
    if (!saved) return
    const updated = saved.find((a) => a.id === merged.id) ?? merged
    setEditing({ ...updated })
    setEditingOriginal({ ...updated })
    setRevisionsVersion((v) => v + 1)
    ui.toast.success(`已打磨「${updated.name}」并保存`)
  }

  const removeAgent = async (id: string) => {
    if (deletingAgentRef.current.has(id)) return
    const target = agents.find((agent) => agent.id === id)
    if (!target) return
    const refCount = agents.filter(
      (a) =>
        a.id !== id &&
        ((a.subordinates ?? []).includes(id) || (a.consultants ?? []).includes(id))
    ).length
    deletingAgentRef.current.add(id)
    setDeletingAgentIds(new Set(deletingAgentRef.current))
    try {
      const body = refCount > 0
        ? `删除只移除本机队伍定义，不会删除已有任务或执行记录；同时将自动清理 ${refCount} 个 Agent 对它的队员/专员引用。`
        : '删除只移除本机队伍定义，不会删除已有任务或执行记录。'
      const confirmed = await ui.confirm({
        title: `删除 Agent「${target.name}」？`,
        body,
        danger: true,
        confirmText: '删除'
      })
      if (!confirmed) return
      const saved = await saveAgents_((current) =>
        current
          .filter((a) => a.id !== id)
          .map((a) => {
            const hasSub = a.subordinates?.includes(id)
            const hasCon = a.consultants?.includes(id)
            const hasMuted = a.mutedPrototypes?.includes(id)
            if (!hasSub && !hasCon && !hasMuted) return a
            const next: Agent = { ...a }
            if (hasSub) next.subordinates = a.subordinates!.filter((x) => x !== id)
            if (hasCon) next.consultants = a.consultants!.filter((x) => x !== id)
            if (hasMuted) next.mutedPrototypes = a.mutedPrototypes!.filter((x) => x !== id)
            return next
          })
      )
      if (saved && editing?.id === id) {
        setEditing(null)
        setEditingOriginal(null)
      }
    } finally {
      deletingAgentRef.current.delete(id)
      setDeletingAgentIds(new Set(deletingAgentRef.current))
    }
  }

  // —— 预置队员：按需添加 / 整队重置 ——
  const addBuiltinPreset = (preset: Agent) => {
    // 预置对象原样追加（不裁剪字段），重名由主进程消解
    void saveAgents_((current) => [...current, preset])
  }

  const resetToDefaultTeam = async () => {
    const resetFn = bridge.agents.resetDefaults
    // 与名单保存共用同一把锁：从打开确认框起到重置结束，重复点击与其它名单写操作都被挡住
    if (typeof resetFn !== 'function' || !canWriteAgents || builtinLoadState !== 'ready' || agentsSavingRef.current) return
    agentsSavingRef.current = true
    setAgentsSaving(true)
    try {
      const defaults = builtinDefaults
      // 确认框里的影响范围基于此刻的名单；expectedIds 随请求发给主进程，确认期间名单有变化则主进程拒绝执行
      const expectedIds = agents.map((a) => a.id)
      const removed = agents.filter((a) => !defaults.some((d) => d.id === a.id))
      const backupHint = '当前名单会先自动备份到 agent-backups 目录，需要时可用「导入」找回。'
      const confirmed = await ui.confirm({
        title: '重置为默认队伍？',
        danger: true,
        confirmText: '重置',
        body:
          removed.length > 0
            ? [
                `名单将整体换回内置默认队伍（${defaults.length} 个），以下 ${removed.length} 个队员会被移除：`,
                removed.slice(0, 8).map((a) => a.name).join('、') + (removed.length > 8 ? '…' : ''),
                backupHint
              ].join('\n')
            : `名单将整体换回内置默认队伍（${defaults.length} 个），所有队员恢复为默认配置。\n${backupHint}`
      })
      if (!confirmed) return
      try {
        const result = await resetFn(expectedIds)
        if (!result.ok) {
          ui.toast.error(result.error ?? '重置为默认队伍失败')
          return
        }
        if (result.agents) {
          agentsSnapshotRef.current = result.agents
          setAgents(result.agents)
          setAgentsLoadState('ready')
          setAgentsError(null)
        }
        ui.toast.success(`已重置为默认队伍。原名单已备份：${result.backupPath ?? ''}`)
      } catch (cause) {
        ui.toast.error('重置失败：' + (cause instanceof Error ? cause.message : String(cause)))
      }
    } finally {
      agentsSavingRef.current = false
      setAgentsSaving(false)
    }
  }

  // —— 锻造师·从描述生成 & 导入 .md ——
  const openDraft = () => {
    if (!canWriteAgents) return
    setDraftText('')
    setDraftQuestions([])
    setDraftAnswers([])
    setDraftResult(null)
    setDraftFromImport(false)
    setEvaluation(null)
    setDraftStage('input')
    setDraftOpen(true)
  }

  const runDraft = async (answers?: string[]) => {
    if (!draftText.trim() || drafting) return
    setDrafting(true)
    try {
      const result = await bridge.agents.draft(draftText.trim(), answers)
      if (!result.ok) {
        ui.toast.error('生成失败：' + result.error)
        return
      }
      if (result.kind === 'clarify') {
        setDraftQuestions(result.questions)
        setDraftAnswers(result.questions.map(() => ''))
        setDraftStage('clarify')
        return
      }
      setDraftResult(result.draft)
      setDraftPicked({ name: true, role: true, systemPrompt: true, note: true, color: true, model: true })
      setDraftFromImport(false)
      setEvaluation(null)
      setDraftStage('confirm')
    } catch (err) {
      ui.toast.error('生成失败：' + (err instanceof Error ? err.message : String(err)))
    } finally {
      setDrafting(false)
    }
  }

  const applyDraft = () => {
    if (!draftResult) return
    if (!canWriteAgents) {
      ui.toast.error('Agent 列表尚未成功加载，暂不能保存')
      return
    }
    const d = draftResult
    const next: Agent = {
      id: `ag_${Date.now().toString(36)}`,
      backend: 'zcode',
      presetId: '',
      name: d.name,
      role: draftPicked.role ? d.role ?? '' : '',
      systemPrompt: draftPicked.systemPrompt ? d.systemPrompt : '',
      note: draftPicked.note ? d.note ?? '' : '',
      color: draftPicked.color ? d.color : DEFAULT_AGENT_COLOR,
      model: draftPicked.model ? d.model ?? '' : '',
      subordinates: [],
      consultants: [],
      sharedWorkspace: false
    }
    setEditing(next)
    setEditingOriginal(null)
    setStudioRailTab('forge')
    setDraftOpen(false)
    ui.toast.success('草稿已填入设计工作台——请检查后保存')
  }

  const importMd = async () => {
    if (!canWriteAgents) return
    const result = await bridge.agents.importMd()
    if (!result.ok) {
      if (result.error !== '已取消导入') ui.toast.error('导入失败：' + result.error)
      return
    }
    setDraftResult(result.draft)
    setDraftPicked({ name: true, role: true, systemPrompt: true, note: true, color: true, model: true })
    setDraftFromImport(true)
    setEvaluation(null)
    setDraftStage('confirm')
    setDraftOpen(true)
  }

  const exportMd = async (a: Agent) => {
    const result = await bridge.agents.exportMd(a.id)
    if (!result.ok) {
      if (result.error !== '已取消导出') ui.toast.error('导出失败：' + result.error)
      return
    }
    ui.toast.success(`已导出：${result.path}`)
  }

  const exportAll = async () => {
    const fn = bridge.agents.exportAll
    if (!fn || bundleBusy) return
    setBundleBusy(true)
    try {
      const result = await fn()
      if (!result.ok) {
        if (!result.cancelled) ui.toast.error('导出失败：' + result.error)
        return
      }
      ui.toast.success(`已导出 ${result.agentCount} 个 Agent、${result.groupCount} 个分组（不含 API Key）：${result.path}`)
    } catch (err) {
      ui.toast.error('导出失败：' + (err instanceof Error ? err.message : String(err)))
    } finally {
      setBundleBusy(false)
    }
  }

  const importAll = async () => {
    const { importAllPreview, importAllApply } = bridge.agents
    if (!importAllPreview || !importAllApply || !canWriteAgents || bundleBusy) return
    setBundleBusy(true)
    try {
      const picked = await importAllPreview()
      if (!picked.ok) {
        if (!picked.cancelled) ui.toast.error('导入失败：' + picked.error)
        return
      }
      const p = picked.preview
      const skippedNote = p.skipped ? `，${p.skipped} 项无法识别已跳过` : ''
      if (!p.added.length && !p.updated.length && !p.groupsAdded && !p.groupsUpdated) {
        ui.toast.info(`配置包与当前配置一致，无需导入${skippedNote}`)
        return
      }
      const items = [
        ...(p.added.length ? [{ label: `新增 ${p.added.length} 个`, description: p.added.join('、') }] : []),
        ...(p.updated.length ? [{ label: `覆盖 ${p.updated.length} 个`, description: p.updated.join('、') }] : []),
        ...(p.groupsAdded || p.groupsUpdated ? [{ label: '分组', description: `新增 ${p.groupsAdded} 个，更新 ${p.groupsUpdated} 个` }] : []),
        ...(p.presetMissing.length ? [{ label: '需重选 API 预设', description: p.presetMissing.join('、') }] : []),
        ...(p.skipped ? [{ label: `跳过 ${p.skipped} 项`, description: '内容不完整或当前版本不支持' }] : [])
      ]
      const confirmed = await ui.confirm({
        title: '导入 Agent 配置？',
        body: `来自 ${p.fileName}。包内没有的 ${p.kept} 个本机 Agent 会保留。导入前会自动备份当前配置。`,
        confirmText: '导入',
        impactSections: [{ title: '导入后的变化', items }]
      })
      if (!confirmed) return
      const result = await importAllApply(picked.token)
      if (!result.ok) {
        ui.toast.error('导入失败：' + result.error)
        return
      }
      await Promise.all([loadAgents(), loadGroups()])
      ui.toast.success(`已导入：新增 ${result.preview.added.length} 个，覆盖 ${result.preview.updated.length} 个。原配置备份在 ${result.backupPath}`)
    } catch (err) {
      ui.toast.error('导入失败：' + (err instanceof Error ? err.message : String(err)))
    } finally {
      setBundleBusy(false)
    }
  }

  const runEvaluate = async () => {
    if (!draftResult || evaluating) return
    setEvaluating(true)
    try {
      const result = await bridge.agents.evaluate(draftResult)
      if (!result.ok) {
        ui.toast.error('评测失败：' + result.error)
        return
      }
      setEvaluation(result.outcome)
    } catch (err) {
      ui.toast.error('评测失败：' + (err instanceof Error ? err.message : String(err)))
    } finally {
      setEvaluating(false)
    }
  }

  // —— 团队自进化：锁定 / 恢复原型 / 修订回滚 / 转工作区记忆 ——
  const handleToggleLock = async (a: Agent) => {
    const res = await toggleAgentLock(a.id, !a.locked)
    if (!res.ok) {
      ui.toast.error(res.error ?? '切换锁定失败')
      return
    }
    if (res.agents) {
      agentsSnapshotRef.current = res.agents
      setAgents(res.agents)
      if (editing?.id === a.id) {
        const refreshed = res.agents.find((item) => item.id === a.id)
        if (refreshed) {
          setEditing((prev) => (prev ? { ...prev, locked: refreshed.locked } : prev))
          setEditingOriginal((prev) => (prev ? { ...prev, locked: refreshed.locked } : prev))
        }
      }
    }
    ui.toast.success(!a.locked ? `已锁定「${a.name}」` : `已解锁「${a.name}」`)
  }

  const handleToggleEnabled = async (a: Agent, disabled: boolean) => {
    const res = await toggleAgentEnabled(a.id, disabled)
    if (!res.ok) return ui.toast.error(res.error ?? '切换启用状态失败')
    if (res.agents) {
      agentsSnapshotRef.current = res.agents
      setAgents(res.agents)
    }
    const refreshed = editing?.id === a.id ? res.agents?.find((item) => item.id === a.id) : undefined
    if (refreshed) {
      setEditing((prev) => (prev ? { ...prev, disabled: refreshed.disabled } : prev))
      setEditingOriginal((prev) => (prev ? { ...prev, disabled: refreshed.disabled } : prev))
    }
    ui.toast.success(disabled ? `已停用「${a.name}」，领队将看不到它` : `已启用「${a.name}」`)
  }

  const handleRestorePrototype = async (leaderId: string, protoId: string) => {
    const res = await toggleLeaderPrototype(leaderId, protoId, true)
    if (!res.ok) {
      ui.toast.error(res.error ?? '恢复原型失败')
      return
    }
    if (res.agents) {
      agentsSnapshotRef.current = res.agents
      setAgents(res.agents)
      if (editing?.id === leaderId) {
        const refreshed = res.agents.find((item) => item.id === leaderId)
        if (refreshed) {
          setEditing((prev) => (prev ? { ...prev, mutedPrototypes: refreshed.mutedPrototypes } : prev))
          setEditingOriginal((prev) => (prev ? { ...prev, mutedPrototypes: refreshed.mutedPrototypes } : prev))
        }
      }
    }
    ui.toast.success('已恢复启用通用原型')
  }

  const handleRollbackRevision = async (agentId: string, revisionId: string): Promise<boolean> => {
    const res = await rollbackAgentRevision(agentId, revisionId)
    if (!res.ok) {
      ui.toast.error(res.error ?? '回滚失败')
      return false
    }
    if (res.agents) {
      agentsSnapshotRef.current = res.agents
      setAgents(res.agents)
      const refreshed = res.agents.find((item) => item.id === agentId)
      if (refreshed && editing?.id === agentId) {
        setEditing({ ...refreshed })
        setEditingOriginal({ ...refreshed })
      }
    }
    setRevisionsVersion((v) => v + 1)
    ui.toast.success('已回滚至所选历史版本')
    return true
  }

  const activeWorkspaceDir = (() => {
    try {
      return localStorage.getItem('agentdeck:workspace-dir')?.trim() ?? ''
    } catch {
      return ''
    }
  })()

  const convertFailureToMemory = async (workerName: string, note: string, childTitle: string) => {
    if (!activeWorkspaceDir) {
      ui.toast.error('当前未选定工作区，无法写入工作区记忆')
      return
    }
    const res = await workspaceMemoryUpsert(activeWorkspaceDir, {
      category: 'pitfall',
      title: `${workerName} 常见踩坑：${note.slice(0, 48)}`,
      content: `来自审核退回记录（任务：${childTitle}）：\n${note}`
    })
    if (!res.ok) {
      ui.toast.error(res.error ?? '写入工作区记忆失败')
      return
    }
    ui.toast.success('已转为当前工作区避坑记忆')
  }

  // —— API 预设 CRUD 与拉取测试 ——
  const addPreset = async () => {
    if (creatingPreset) return
    if (!canWritePresets) {
      ui.toast.error('预设列表尚未成功加载，暂不能保存')
      return
    }
    setCreatingPreset(true)
    try {
      const id = await bridge.presets.newId()
      setEditingPreset({ id, name: '', baseURL: '', apiKey: '', note: '', createdAt: Date.now() })
    } catch (cause) {
      ui.toast.error('新建预设失败：' + (cause instanceof Error ? cause.message : String(cause)))
    } finally {
      setCreatingPreset(false)
    }
  }

  const commitPreset = async () => {
    if (!editingPreset) return
    const saved = await savePresets_((current) => {
      const exists = current.some((p) => p.id === editingPreset.id)
      return exists ? current.map((p) => (p.id === editingPreset.id ? editingPreset : p)) : [...current, editingPreset]
    })
    if (saved) setEditingPreset(null)
  }

  const removePreset = async (id: string) => {
    if (deletingPresetRef.current.has(id)) return
    if (!canWriteAgents || !canWritePresets) {
      ui.toast.error('Agent 和预设列表尚未成功加载，暂不能保存')
      return
    }
    const preset = presets.find((item) => item.id === id)
    if (!preset) return
    const affected = agents.filter((agent) => agent.presetId === id).length
    deletingPresetRef.current.add(id)
    setDeletingPresetIds(new Set(deletingPresetRef.current))
    try {
      const confirmed = await ui.confirm({
        title: `删除 API 预设「${preset.name}」？`,
        body: affected ? `将同时解除 ${affected} 个 Agent 的预设绑定；Agent 本身不会删除。` : '没有 Agent 使用此预设。',
        danger: true,
        confirmText: '删除'
      })
      if (!confirmed) return
      // 先解绑使用该预设的 Agent，再删除预设本身；其他预设绑定不受影响
      const agentsSaved = await saveAgents_((current) =>
        current.map((a) => (a.presetId === id ? { ...a, presetId: undefined } : a))
      )
      if (agentsSaved) await savePresets_((current) => current.filter((p) => p.id !== id))
    } finally {
      deletingPresetRef.current.delete(id)
      setDeletingPresetIds(new Set(deletingPresetRef.current))
    }
  }

  const testPreset = (p: Preset) => {
    if (presetModelBusyRef.current.has(p.id)) return
    presetModelBusyRef.current.add(p.id)
    const request = (presetModelRequestRef.current.get(p.id) ?? 0) + 1
    presetModelRequestRef.current.set(p.id, request)
    setTestingPresetId(p.id)
    ui.toast.info(`正在从 ${p.name} 拉取模型…`)
    bridge.presets
      .models(p.id)
      .then((c) => {
        if (presetModelRequestRef.current.get(p.id) !== request) return
        setPresetProbeStats((prev) => ({ ...prev, [p.id]: { ok: true, modelCount: c.models.length } }))
        ui.toast.success(`${p.name}：${c.models.length} 个模型（${c.models.slice(0, 3).join('、')}${c.models.length > 3 ? '…' : ''}）`)
      })
      .catch((e) => {
        if (presetModelRequestRef.current.get(p.id) === request) {
          const msg = e instanceof Error ? e.message : String(e)
          setPresetProbeStats((prev) => ({ ...prev, [p.id]: { ok: false, error: msg } }))
          ui.toast.error('拉取失败: ' + msg)
        }
      })
      .finally(() => {
        presetModelBusyRef.current.delete(p.id)
        if (presetModelRequestRef.current.get(p.id) === request) setTestingPresetId(null)
      })
  }

  const headerActions = (
    <>
      {bridge.agents.exportAll && (
        <button className="btn" type="button" onClick={() => void exportAll()} disabled={bundleBusy || agentsLoadState !== 'ready'} title="导出全部 Agent 与分组为一个 JSON 文件，不含 API Key">
          <Download size={14} /> 导出全部
        </button>
      )}
      {bridge.agents.importAllPreview && (
        <button className="btn" type="button" onClick={() => void importAll()} disabled={bundleBusy || !canWriteAgents} title="从导出的 JSON 文件批量导入 Agent 与分组">
          <Upload size={14} /> 批量导入
        </button>
      )}
      <button className="btn" type="button" onClick={() => void importMd()} disabled={!canWriteAgents}>
        <Upload size={14} /> 导入 .md
      </button>
      <button className="btn" type="button" onClick={openDraft} disabled={!canWriteAgents}>
        <Sparkles size={14} aria-hidden="true" />
        从描述生成
      </button>
      <button className="btn primary" type="button" onClick={() => addAgent()} disabled={!canWriteAgents}>
        <Plus size={14} aria-hidden="true" />
        新建 Agent
      </button>
    </>
  )

  return (
    <div className={`psh-page ${pointerDrag ? 'is-agent-dragging' : ''}`}>
      {editing ? (
        <AgentStudio
          draft={editing}
          original={editingOriginal}
          isNew={!agents.some((a) => a.id === editing.id)}
          allAgents={agents}
          groups={groups}
          presets={presets}
          mcpServers={mcpServers}
          catalog={catalog}
          fetchingCatalog={fetching}
          review={reviewSummaries[editing.id]}
          activeWorkspaceDir={activeWorkspaceDir}
          canWriteAgents={canWriteAgents}
          canManageGroups={canManageGroups}
          saving={agentsSaving}
          railTab={studioRailTab}
          revisionsVersion={revisionsVersion}
          onRailTabChange={setStudioRailTab}
          onChange={patchEditing}
          onOpenGroupManager={() => openGroupManager()}
          onRefetchCatalog={refetchCatalog}
          onBack={() => void handleBackFromStudio()}
          onReset={resetEditing}
          onSave={() => void commitEditing()}
          onExportMd={(a) => void exportMd(a)}
          onToggleLock={(a) => void handleToggleLock(a)}
          onToggleEnabled={(a, disabled) => void handleToggleEnabled(a, disabled)}
          onRestorePrototype={(lid, pid) => void handleRestorePrototype(lid, pid)}
          onApplyPatchAndSave={handleApplyPatchAndSave}
          onConvertFailureToMemory={convertFailureToMemory}
          onRollbackRevision={handleRollbackRevision}
        />
      ) : (
        <>
          <PageHeader
            title="Agent"
            icon={<Users size={16} />}
            count={agentsLoadState === 'ready' ? agents.length : undefined}
            actions={headerActions}
            metadata={
              <span className="page-desc">
                执行 Agent {agents.filter((a) => !isSystemAgent(a)).length} · 系统内置 {agents.filter(isSystemAgent).length} · API 预设 {presets.length}
              </span>
            }
          />
          <div className="psh-body" ref={scrollBodyRef}>
            <AgentListPanel
              activeTab={activeTab}
              onTabChange={setActiveTab}
              roleFilter={roleFilter}
              onRoleFilterChange={setRoleFilter}
              backendFilter={backendFilter}
              onBackendFilterChange={setBackendFilter}
              agentQuery={agentQuery}
              onAgentQueryChange={setAgentQuery}
              groups={groups}
              preferences={preferences}
              favoriteOnly={favoriteOnly}
              onFavoriteOnlyChange={setFavoriteOnly}
              onToggleFavorite={(id) => updatePreferences(prev => ({ ...prev, favorites: prev.favorites.includes(id) ? prev.favorites.filter(x => x !== id) : [...prev.favorites, id] }))}
              onSortChange={(sort) => updatePreferences(prev => ({ ...prev, sort }))}
              onReorder={reorderAgent}
              onDuplicate={duplicateAgent}
              onCreateGroup={() => { setCreateGroupMode(true); setGroupManagerEditId(null); setGroupManagerOpen(true) }}
              groupFilter={groupFilter}
              onGroupFilterChange={setGroupFilter}
              viewMode={viewMode}
              onViewModeChange={handleViewModeChange}
              collapsedGroupIds={collapsedGroupIds}
              onToggleGroupCollapsed={handleToggleGroupCollapsed}
              onToggleCollapseAllGroups={handleToggleCollapseAllGroups}
              agents={agents}
              presets={presets}
              reviewSummaries={reviewSummaries}
              agentsLoadState={agentsLoadState}
              agentsError={agentsError}
              agentsRefreshing={agentsRefreshing}
              hasAgentsSnapshot={agentsSnapshotRef.current !== null}
              presetsLoadState={presetsLoadState}
              builtinSupported={builtinSupported}
              builtinPendingCount={builtinPendingCount}
              canWriteAgents={canWriteAgents}
              canManageGroups={canManageGroups}
              deletingAgentIds={deletingAgentIds}
              draggingAgentId={pointerDrag?.agent.id ?? null}
              activeDropGroupId={pointerDrag?.targetKey ?? null}
              onReloadAgents={() => void loadAgents()}
              onOpenStudio={openStudio}
              onToggleLock={(a) => void handleToggleLock(a)}
              onToggleEnabled={(a, disabled) => void handleToggleEnabled(a, disabled)}
              onRestorePrototype={(lid, pid) => void handleRestorePrototype(lid, pid)}
              onExportMd={(a) => void exportMd(a)}
              onDeleteAgent={(id) => void removeAgent(id)}
              onOpenGroupManager={openGroupManager}
              onOpenGroupMembers={openGroupMembers}
              onAddAgentInGroup={(gid) => addAgent(gid)}
              onMoveAgentToGroup={(aid, gid) => void handleMoveAgentToGroup(aid, gid)}
              onStartPointerDrag={startPointerDrag}
              shouldSuppressCardClick={shouldSuppressCardClick}
            />
            <PresetsPanel
              visible={activeTab === 'presets'}
              presets={presets}
              agents={agents}
              loadState={presetsLoadState}
              error={presetsError}
              refreshing={presetsRefreshing}
              hasSnapshot={presetsSnapshotRef.current !== null}
              canWritePresets={canWritePresets}
              canWriteAgents={canWriteAgents}
              creatingPreset={creatingPreset}
              testingPresetId={testingPresetId}
              probeStats={presetProbeStats}
              deletingPresetIds={deletingPresetIds}
              onReload={() => void loadPresets()}
              onAdd={() => void addPreset()}
              onEdit={setEditingPreset}
              onTest={testPreset}
              onDelete={(id) => void removePreset(id)}
            />
            {builtinSupported && (
              <BuiltinPresetsPanel
                visible={activeTab === 'builtin'}
                defaults={builtinDefaults}
                defaultsLoadState={builtinLoadState}
                defaultsError={builtinError}
                agents={agents}
                canWriteAgents={canWriteAgents}
                onReloadDefaults={() => void loadBuiltinDefaults()}
                onAddPreset={addBuiltinPreset}
                onReset={() => void resetToDefaultTeam()}
              />
            )}
          </div>
        </>
      )}

      {/* 拖拽改组跟随指针的悬浮预览卡（pointer-events: none 不阻挡滚轮与落点探测） */}
      {pointerDrag && (
        <div
          className="tm-drag-ghost"
          role="status"
          aria-live="polite"
          style={{ left: pointerDrag.x + 14, top: pointerDrag.y + 14 }}
        >
          <span className="agent-avatar sm" style={{ background: pointerDrag.agent.color }}>
            {pointerDrag.agent.name.slice(0, 1)}
          </span>
          <span className="tm-drag-ghost-text">
            <strong>{pointerDrag.agent.name}</strong>
            <span>
              {pointerDragTargetLabel
                ? `松手移至「${pointerDragTargetLabel}」`
                : '拖到目标分组松手 · 可滚轮滚动'}
            </span>
          </span>
        </div>
      )}

      {/* 弹窗层：挂在 .psh-body 之外、.psh-page 直下，防止 container containment 裁切 position:fixed 遮罩 */}
      <AgentGroupManagerModal
        open={groupManagerOpen}
        groups={groups}
        memberCounts={groupMemberCounts}
        saving={groupsSaving}
        canWrite={canWriteGroups}
        initialEditGroupId={groupManagerEditId}
        createMode={createGroupMode}
        onClose={() => {
          setGroupManagerOpen(false)
          setGroupManagerEditId(null)
        }}
        onSaveGroups={saveGroups_}
        onCreateGroupId={newAgentGroupIdApi}
        onManageMembers={(gid) => {
          setGroupManagerOpen(false)
          setGroupManagerEditId(null)
          openGroupMembers(gid)
        }}
      />

      <AgentGroupMembersModal
        group={membersModalGroup}
        allGroups={groups}
        agents={agents}
        saving={agentsSaving}
        canWrite={canWriteAgents}
        onClose={() => setMembersModalGroupId(null)}
        onSaveMembers={handleSaveGroupMembers}
      />

      <PresetEditorModal
        preset={editingPreset}
        isExisting={Boolean(editingPreset && presets.some((p) => p.id === editingPreset.id))}
        canWrite={canWritePresets}
        onChange={setEditingPreset}
        onClose={() => setEditingPreset(null)}
        onCommit={() => void commitPreset()}
      />

      <DraftWizardModal
        open={draftOpen}
        stage={draftStage}
        draftText={draftText}
        draftQuestions={draftQuestions}
        draftAnswers={draftAnswers}
        draftResult={draftResult}
        draftPicked={draftPicked}
        drafting={drafting}
        draftFromImport={draftFromImport}
        evaluating={evaluating}
        evaluation={evaluation}
        canWriteAgents={canWriteAgents}
        onClose={() => setDraftOpen(false)}
        onStageChange={setDraftStage}
        onDraftTextChange={setDraftText}
        onDraftAnswersChange={setDraftAnswers}
        onTogglePick={(key) => setDraftPicked((prev) => ({ ...prev, [key]: !prev[key] }))}
        onRunDraft={(answers) => void runDraft(answers)}
        onRunEvaluate={() => void runEvaluate()}
        onApplyDraft={applyDraft}
      />
    </div>
  )
}
