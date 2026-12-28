// 锻造师生成/评测向导、单 Agent .md 导入导出及全量配置包导入导出 hook。

import { useState } from 'react'
import {
  bridge,
  type AgentDraft,
  type AgentInfo as Agent,
  type EvaluateOutcome
} from '../../api'
import { ui } from '../../ui/interaction-center'
import { DEFAULT_AGENT_COLOR } from '../../../../shared/forge'

export interface UseDraftWizardAndBundleParams {
  canWriteAgents: boolean
  onApplyDraftToStudio: (next: Agent) => void
  onReloadAfterImport: () => Promise<void>
}

export function useDraftWizardAndBundle({
  canWriteAgents,
  onApplyDraftToStudio,
  onReloadAfterImport
}: UseDraftWizardAndBundleParams) {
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

  const closeDraft = () => setDraftOpen(false)

  const toggleDraftPick = (key: string) =>
    setDraftPicked((prev) => ({ ...prev, [key]: !prev[key] }))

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
    onApplyDraftToStudio(next)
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
      await onReloadAfterImport()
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

  return {
    draftOpen,
    draftStage,
    setDraftStage,
    draftText,
    setDraftText,
    draftQuestions,
    draftAnswers,
    setDraftAnswers,
    draftResult,
    draftPicked,
    drafting,
    draftFromImport,
    evaluating,
    evaluation,
    bundleBusy,
    openDraft,
    closeDraft,
    toggleDraftPick,
    runDraft,
    applyDraft,
    importMd,
    exportMd,
    exportAll,
    importAll,
    runEvaluate
  }
}
