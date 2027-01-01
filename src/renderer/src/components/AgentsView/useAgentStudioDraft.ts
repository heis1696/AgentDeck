// AgentStudio 全页工作台编辑草稿、模型目录拉取与团队自进化（锁定/停用/原型恢复/修订回滚）hook。

import { useEffect, useRef, useState } from 'react'
import {
  bridge,
  rollbackAgentRevision,
  toggleAgentEnabled,
  toggleAgentLock,
  toggleLeaderPrototype,
  workspaceMemoryUpsert,
  type AgentInfo as Agent,
  type AgentModelCatalog
} from '../../api'
import { ui } from '../../ui/interaction-center'
import { DEFAULT_AGENT_COLOR } from '../../../../shared/forge'
import { isPredictionAgent } from '../../../../shared/composer-prediction'
import { isSystemAgent } from '../../../../shared/triage'
import { isAgentDirty, type StudioRailTab } from '../agents/constants'
import { containsCopyCredential } from './listHelpers'

export interface UseAgentStudioDraftParams {
  agents: Agent[]
  agentsSaving: boolean
  canWriteAgents: boolean
  saveAgents_: (change: (current: Agent[]) => Agent[]) => Promise<Agent[] | null>
  applyAgentsSnapshot: (nextAgents: Agent[]) => void
  loadMcpServers: () => Promise<void>
}

export function useAgentStudioDraft({
  agents,
  agentsSaving,
  canWriteAgents,
  saveAgents_,
  applyAgentsSnapshot,
  loadMcpServers
}: UseAgentStudioDraftParams) {
  const modelRequestRef = useRef(0)
  const catalogBusyRef = useRef(false)

  // 全页 AgentStudio 工作台状态
  const [editing, setEditing] = useState<Agent | null>(null)
  const [editingOriginal, setEditingOriginal] = useState<Agent | null>(null)
  const [studioRailTab, setStudioRailTab] = useState<StudioRailTab>('forge')
  const [revisionsVersion, setRevisionsVersion] = useState(0)
  const [catalog, setCatalog] = useState<AgentModelCatalog | null>(null)
  const [fetching, setFetching] = useState(false)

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
    if (!editing || isPredictionAgent(editing)) {
      ++modelRequestRef.current
      catalogBusyRef.current = false
      setCatalog(null)
      setFetching(false)
      return
    }
    refreshCatalog(editing.backend, editing.presetId)
  }, [editing?.id, editing?.backend, editing?.presetId])

  const refetchCatalog = () => {
    if (!editing || isPredictionAgent(editing) || catalogBusyRef.current) return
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

  const pruneEditingGroupId = (validIds: Set<string>) => {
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
  }

  const clearEditingIfDeleted = (id: string) => {
    if (editing?.id === id) {
      setEditing(null)
      setEditingOriginal(null)
    }
  }

  const openStudio = (agent: Agent, initialTab: StudioRailTab = 'forge') => {
    if (!canWriteAgents) return
    setEditing({ ...agent })
    setEditingOriginal({ ...agent })
    setStudioRailTab(initialTab)
    if (!isPredictionAgent(agent)) void loadMcpServers()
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

  const openDraftInStudio = (next: Agent) => {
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

  // —— 团队自进化：锁定 / 恢复原型 / 修订回滚 / 转工作区记忆 ——
  const handleToggleLock = async (a: Agent) => {
    const res = await toggleAgentLock(a.id, !a.locked)
    if (!res.ok) {
      ui.toast.error(res.error ?? '切换锁定失败')
      return
    }
    if (res.agents) {
      applyAgentsSnapshot(res.agents)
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
      applyAgentsSnapshot(res.agents)
    }
    const refreshed = editing?.id === a.id ? res.agents?.find((item) => item.id === a.id) : undefined
    if (refreshed) {
      setEditing((prev) => (prev ? { ...prev, disabled: refreshed.disabled } : prev))
      setEditingOriginal((prev) => (prev ? { ...prev, disabled: refreshed.disabled } : prev))
    }
    ui.toast.success(disabled ? `已停用「${a.name}」，领队将看不到它` : `已启用「${a.name}」`)
  }

  // 卡片快捷开关：直接落库 isLeader / sharedWorkspace，与设计工作台底部两个开关等效
  const handleToggleFlag = async (a: Agent, key: 'isLeader' | 'sharedWorkspace') => {
    const next = !(a[key] === true)
    const saved = await saveAgents_((current) =>
      current.map((item) => {
        if (item.id !== a.id) return item
        if (!next) {
          const { [key]: _drop, ...rest } = item
          return rest as Agent
        }
        return { ...item, [key]: true }
      })
    )
    if (!saved) return
    const refreshed = saved.find((item) => item.id === a.id)
    if (refreshed) {
      setEditing((prev) => (prev ? { ...prev, [key]: refreshed[key] } : prev))
      setEditingOriginal((prev) => (prev ? { ...prev, [key]: refreshed[key] } : prev))
    }
    if (key === 'isLeader') ui.toast.success(next ? `已将「${a.name}」标记为队长` : `已取消「${a.name}」的队长标记（恢复默认规则）`)
    else ui.toast.success(next ? `「${a.name}」已切换为只读共享工作区` : `「${a.name}」已切换为隔离 worktree 执行`)
  }

  const handleRestorePrototype = async (leaderId: string, protoId: string) => {
    const res = await toggleLeaderPrototype(leaderId, protoId, true)
    if (!res.ok) {
      ui.toast.error(res.error ?? '恢复原型失败')
      return
    }
    if (res.agents) {
      applyAgentsSnapshot(res.agents)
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
      applyAgentsSnapshot(res.agents)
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

  return {
    editing,
    editingOriginal,
    studioRailTab,
    setStudioRailTab,
    revisionsVersion,
    catalog,
    fetching,
    activeWorkspaceDir,
    refetchCatalog,
    pruneEditingGroupId,
    clearEditingIfDeleted,
    openStudio,
    duplicateAgent,
    addAgent,
    openDraftInStudio,
    patchEditing,
    resetEditing,
    handleBackFromStudio,
    commitEditing,
    handleApplyPatchAndSave,
    handleToggleLock,
    handleToggleEnabled,
    handleToggleFlag,
    handleRestorePrototype,
    handleRollbackRevision,
    convertFailureToMemory
  }
}
