// Agent 名单、自定义分组、API 预设、MCP 服务、预置队员与审核战绩的加载、订阅及并发安全保存 hook。

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  agentGroupsSupported,
  bridge,
  fetchAgentGroups,
  fetchAgentReviews,
  saveAgentGroupsApi,
  subscribeAgentGroupsUpdated,
  subscribeAgentsUpdated,
  type AgentGroup,
  type AgentInfo as Agent,
  type ApiPresetInfo as Preset,
  type WorkerReviewSummary
} from '../../api'
import { ui } from '../../ui/interaction-center'
import type { McpMeta } from '../../../../shared/extensions'
import { countPendingPresets } from '../agents/BuiltinPresetsPanel'
import { canPersistList, type ListLoadState } from './listHelpers'

export interface UseAgentsDataCallbacks {
  onGroupFilterPrune?: (validIds: Set<string>) => void
  onGroupsSaved?: (validIds: Set<string>) => void
  onAgentDeleted?: (id: string) => void
}

export function useAgentsData(callbacks: UseAgentsDataCallbacks = {}) {
  const callbacksRef = useRef(callbacks)
  callbacksRef.current = callbacks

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

  // 并发/重入保护 refs
  const agentsSavingRef = useRef(false)
  const groupsSavingRef = useRef(false)
  const presetsSavingRef = useRef(false)
  const deletingAgentRef = useRef(new Set<string>())
  const [deletingAgentIds, setDeletingAgentIds] = useState<Set<string>>(() => new Set())
  const agentsSnapshotRef = useRef<Agent[] | null>(null)
  const groupsSnapshotRef = useRef<AgentGroup[] | null>(null)
  const presetsSnapshotRef = useRef<Preset[] | null>(null)
  const agentsRequestRef = useRef(0)
  const groupsRequestRef = useRef(0)
  const presetsRequestRef = useRef(0)
  const builtinRequestRef = useRef(0)
  const mcpRequestRef = useRef(0)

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
      callbacksRef.current.onGroupFilterPrune?.(validIds)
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
      callbacksRef.current.onGroupFilterPrune?.(validIds)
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
      callbacksRef.current.onGroupsSaved?.(validIds)
      return true
    } catch (cause) {
      ui.toast.error('分组保存失败：' + (cause instanceof Error ? cause.message : String(cause)))
      return false
    } finally {
      groupsSavingRef.current = false
      setGroupsSaving(false)
    }
  }

  const applyAgentsSnapshot = (nextAgents: Agent[]) => {
    agentsSnapshotRef.current = nextAgents
    setAgents(nextAgents)
  }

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
      if (saved) callbacksRef.current.onAgentDeleted?.(id)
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

  return {
    agents,
    groups,
    presets,
    mcpServers,
    agentsLoadState,
    groupsLoadState,
    presetsLoadState,
    agentsError,
    presetsError,
    builtinDefaults,
    builtinLoadState,
    builtinError,
    agentsRefreshing,
    presetsRefreshing,
    agentsSaving,
    groupsSaving,
    deletingAgentIds,
    agentsSnapshotRef,
    hasAgentsSnapshot: agentsSnapshotRef.current !== null,
    hasPresetsSnapshot: presetsSnapshotRef.current !== null,
    reviewSummaries,
    loadAgents,
    loadGroups,
    loadPresets,
    loadMcpServers,
    loadBuiltinDefaults,
    canWriteAgents,
    builtinSupported,
    canWriteGroups,
    canManageGroups,
    canWritePresets,
    builtinPendingCount,
    saveAgents_,
    saveGroups_,
    savePresets_,
    applyAgentsSnapshot,
    removeAgent,
    addBuiltinPreset,
    resetToDefaultTeam
  }
}
