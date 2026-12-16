import { useEffect, useRef, useState } from 'react'
import { Users, Upload } from 'lucide-react'
import {
  bridge,
  fetchAgentReviews,
  rollbackAgentRevision,
  subscribeAgentsUpdated,
  toggleAgentLock,
  toggleLeaderPrototype,
  workspaceMemoryUpsert,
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
import { AgentListPanel } from './agents/AgentListPanel'
import { AgentStudio } from './agents/AgentStudio'
import { DraftWizardModal } from './agents/DraftWizardModal'
import { PresetsPanel, PresetEditorModal } from './agents/PresetsPanel'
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

/** Agent 管理页（顶级 tab）：分段导航主页（团队编制 / 系统引擎 / API 预设）+ 全页双栏 AgentStudio 设计工作台。 */
export function AgentsView() {
  const [agents, setAgents] = useState<Agent[]>([])
  const [presets, setPresets] = useState<Preset[]>([])
  const [mcpServers, setMcpServers] = useState<McpMeta[]>([])
  const [agentsLoadState, setAgentsLoadState] = useState<ListLoadState>('loading')
  const [presetsLoadState, setPresetsLoadState] = useState<ListLoadState>('loading')
  const [agentsError, setAgentsError] = useState<string | null>(null)
  const [presetsError, setPresetsError] = useState<string | null>(null)
  const [agentsRefreshing, setAgentsRefreshing] = useState(true)
  const [presetsRefreshing, setPresetsRefreshing] = useState(true)
  const [agentsSaving, setAgentsSaving] = useState(false)
  const [presetsSaving, setPresetsSaving] = useState(false)

  // 主页分段 Tab 与筛选状态
  const [activeTab, setActiveTab] = useState<AgentMainTab>('team')
  const [roleFilter, setRoleFilter] = useState<AgentRoleFilter>('all')
  const [backendFilter, setBackendFilter] = useState('')
  const [agentQuery, setAgentQuery] = useState('')

  // 预设操作状态
  const [creatingPreset, setCreatingPreset] = useState(false)
  const [testingPresetId, setTestingPresetId] = useState<string | null>(null)
  const [presetProbeStats, setPresetProbeStats] = useState<Record<string, PresetProbeStatus>>({})
  const [editingPreset, setEditingPreset] = useState<Preset | null>(null)

  // 并发/重入保护 refs
  const agentsSavingRef = useRef(false)
  const presetsSavingRef = useRef(false)
  const deletingAgentRef = useRef(new Set<string>())
  const deletingPresetRef = useRef(new Set<string>())
  const [deletingAgentIds, setDeletingAgentIds] = useState<Set<string>>(() => new Set())
  const [deletingPresetIds, setDeletingPresetIds] = useState<Set<string>>(() => new Set())
  const agentsSnapshotRef = useRef<Agent[] | null>(null)
  const presetsSnapshotRef = useRef<Preset[] | null>(null)
  const agentsRequestRef = useRef(0)
  const presetsRequestRef = useRef(0)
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

  useEffect(() => {
    void loadAgents()
    void loadPresets()
    void loadMcpServers()
    const unsub = subscribeAgentsUpdated((next) => {
      agentsSnapshotRef.current = next
      setAgents(next)
      setAgentsLoadState('ready')
      setAgentsError(null)
      void loadReviews()
    })
    return () => {
      agentsRequestRef.current++
      presetsRequestRef.current++
      mcpRequestRef.current++
      unsub()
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

  const addAgent = () => {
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
      presetId: ''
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
      <button className="btn" type="button" onClick={() => void importMd()} disabled={!canWriteAgents}>
        <Upload size={14} /> 导入 .md
      </button>
      <button className="btn" type="button" onClick={openDraft} disabled={!canWriteAgents}>
        ✦ 从描述生成
      </button>
      <button className="btn primary" type="button" onClick={addAgent} disabled={!canWriteAgents}>
        ＋ 新建 Agent
      </button>
    </>
  )

  return (
    <div className="psh-page">
      {editing ? (
        <AgentStudio
          draft={editing}
          original={editingOriginal}
          isNew={!agents.some((a) => a.id === editing.id)}
          allAgents={agents}
          presets={presets}
          mcpServers={mcpServers}
          catalog={catalog}
          fetchingCatalog={fetching}
          review={reviewSummaries[editing.id]}
          activeWorkspaceDir={activeWorkspaceDir}
          canWriteAgents={canWriteAgents}
          saving={agentsSaving}
          railTab={studioRailTab}
          revisionsVersion={revisionsVersion}
          onRailTabChange={setStudioRailTab}
          onChange={patchEditing}
          onRefetchCatalog={refetchCatalog}
          onBack={() => void handleBackFromStudio()}
          onReset={resetEditing}
          onSave={() => void commitEditing()}
          onExportMd={(a) => void exportMd(a)}
          onToggleLock={(a) => void handleToggleLock(a)}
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
          <div className="psh-body">
            <AgentListPanel
              activeTab={activeTab}
              onTabChange={setActiveTab}
              roleFilter={roleFilter}
              onRoleFilterChange={setRoleFilter}
              backendFilter={backendFilter}
              onBackendFilterChange={setBackendFilter}
              agentQuery={agentQuery}
              onAgentQueryChange={setAgentQuery}
              agents={agents}
              presets={presets}
              reviewSummaries={reviewSummaries}
              agentsLoadState={agentsLoadState}
              agentsError={agentsError}
              agentsRefreshing={agentsRefreshing}
              hasAgentsSnapshot={agentsSnapshotRef.current !== null}
              presetsLoadState={presetsLoadState}
              canWriteAgents={canWriteAgents}
              deletingAgentIds={deletingAgentIds}
              onReloadAgents={() => void loadAgents()}
              onOpenStudio={openStudio}
              onToggleLock={(a) => void handleToggleLock(a)}
              onRestorePrototype={(lid, pid) => void handleRestorePrototype(lid, pid)}
              onExportMd={(a) => void exportMd(a)}
              onDeleteAgent={(id) => void removeAgent(id)}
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
          </div>
        </>
      )}

      {/* 弹窗层：挂在 .psh-body 之外、.psh-page 直下，防止 container containment 裁切 position:fixed 遮罩 */}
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
