// API 预设新建、编辑、删除（联动解绑 Agent）与模型拉取测试 hook。

import { useRef, useState } from 'react'
import { bridge, type AgentInfo as Agent, type ApiPresetInfo as Preset } from '../../api'
import { ui } from '../../ui/interaction-center'
import type { PresetProbeStatus } from '../agents/constants'

export interface UsePresetsManagerParams {
  agents: Agent[]
  presets: Preset[]
  canWriteAgents: boolean
  canWritePresets: boolean
  saveAgents_: (change: (current: Agent[]) => Agent[]) => Promise<Agent[] | null>
  savePresets_: (change: (current: Preset[]) => Preset[]) => Promise<boolean>
}

export function usePresetsManager({
  agents,
  presets,
  canWriteAgents,
  canWritePresets,
  saveAgents_,
  savePresets_
}: UsePresetsManagerParams) {
  // 预设操作状态
  const [creatingPreset, setCreatingPreset] = useState(false)
  const [testingPresetId, setTestingPresetId] = useState<string | null>(null)
  const [presetProbeStats, setPresetProbeStats] = useState<Record<string, PresetProbeStatus>>({})
  const [editingPreset, setEditingPreset] = useState<Preset | null>(null)

  const deletingPresetRef = useRef(new Set<string>())
  const [deletingPresetIds, setDeletingPresetIds] = useState<Set<string>>(() => new Set())
  const presetModelRequestRef = useRef(new Map<string, number>())
  const presetModelBusyRef = useRef(new Set<string>())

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

  return {
    creatingPreset,
    testingPresetId,
    presetProbeStats,
    editingPreset,
    setEditingPreset,
    deletingPresetIds,
    addPreset,
    commitPreset,
    removePreset,
    testPreset
  }
}
