import { useEffect, useState } from 'react'
import { ArrowRightLeft, X } from 'lucide-react'
import { bridge, issueTransfer, issueTransferPreview, type AgentInfo, type IssueTransferPreview, type IssueTransferResult } from '../api'
import { isSystemAgent } from '../../../shared/triage'
import { THINKING_LEVELS, type Issue, type Task, type ThinkingLevel } from '../../../shared/types'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import { isComposingKey, ui } from '../ui/interaction-center'
import { isCaptain } from './meeting/captains'

export function TransferIssueModal({ open, sourceTask, sourceIssue, onClose, onTransferred }: {
  open: boolean; sourceTask: Task | null; sourceIssue?: Issue | null; onClose: () => void; onTransferred: (result: IssueTransferResult) => void
}) {
  const [preview, setPreview] = useState<IssueTransferPreview | null>(null)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agentId, setAgentId] = useState('')
  const [thinking, setThinking] = useState<ThinkingLevel | ''>('')
  const [reason, setReason] = useState('')
  const [instruction, setInstruction] = useState('')
  const [summary, setSummary] = useState('')
  const [stopRunning, setStopRunning] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const layerRef = useInteractionLayer<HTMLDivElement>({ open, onClose: () => { if (!submitting) onClose() }, kind: 'modal', name: 'transfer-issue-modal', trap: true })
  useEffect(() => {
    if (!open || !sourceTask) return
    let alive = true
    setPreview(null); setAgents([]); setAgentId(''); setThinking(''); setReason(''); setInstruction(''); setSummary(''); setStopRunning(false)
    void Promise.all([issueTransferPreview(sourceTask.id), bridge.agents.list()]).then(([result, list]) => {
      if (!alive) return
      const available = list.filter((agent) => !isSystemAgent(agent))
      const recommended = (agent: AgentInfo) => isCaptain(agent) || /架构师|architect/i.test(agent.role ?? '')
      setPreview(result); setSummary(result.summary ?? ''); setAgents(available)
      setAgentId((available.find((a) => a.id !== sourceTask.agentId && recommended(a)) ?? available.find((a) => a.id !== sourceTask.agentId))?.id ?? '')
    }).catch((error: unknown) => { if (alive) setPreview({ ok: false, error: error instanceof Error ? error.message : '加载转接预览失败' }) })
    return () => { alive = false }
  }, [open, sourceTask?.id, attempt])
  if (!open || !sourceTask) return null
  const recommend = (agent: AgentInfo) => isCaptain(agent) || /架构师|architect/i.test(agent.role ?? '')
  const selected = agents.find((agent) => agent.id === agentId && agent.id !== sourceTask.agentId)
  const needsStop = Boolean(preview?.running || preview?.hasRunningChildren)
  const canSubmit = Boolean(preview?.ok && selected && (!needsStop || stopRunning) && !submitting)
  const submit = async (startNow: boolean) => {
    if (!canSubmit || !selected) return
    setSubmitting(true)
    try {
      const res = await issueTransfer({ sourceTaskId: sourceTask.id, targetAgentId: selected.id, ...(instruction.trim() ? { instruction: instruction.trim() } : {}), summary, ...(reason.trim() ? { reason: reason.trim() } : {}), ...(thinking ? { thinking, thinkingSource: 'user' as const } : {}), startNow, stopRunning })
      if (!res.ok) { ui.toast.error(res.error ?? '转接失败'); return }
      ui.toast.success(`已转接给 ${selected.name}（${selected.backend}）${startNow ? '' : '，已暂存待启动'}`)
      onTransferred(res)
    } catch (error) { ui.toast.error(error instanceof Error ? error.message : '转接失败') } finally { setSubmitting(false) }
  }
  const stats = preview?.stats
  return <div className="overlay" ref={layerRef} onClick={(e) => { if (!submitting && e.target === e.currentTarget) onClose() }}>
    <div className="dialog fork-dialog transfer-dialog" role="dialog" aria-modal="true" aria-label="转接指定队长">
      <header className="fork-dialog-head"><div className="fork-dialog-title"><ArrowRightLeft size={16} aria-hidden="true" /><div><h2>转接指定队长</h2><p className="fork-dialog-sub">{preview?.issueIdentifier ?? sourceIssue?.identifier ?? sourceTask.id} · {preview?.issueTitle ?? sourceIssue?.title ?? sourceTask.title}</p><span className="transfer-pill">当前：{preview?.sourceAgentName ?? sourceTask.agentId ?? sourceTask.backend} · {preview?.sourceBackend ?? sourceTask.backend}</span></div></div><button type="button" className="btn mini" aria-label="关闭" onClick={onClose} disabled={submitting}><X size={15} /></button></header>
      {!preview && <p>正在加载转接预览…</p>}
      {preview && !preview.ok && <div className="transfer-warning" role="alert">{preview.error ?? '加载转接预览失败'} <button type="button" className="btn mini" onClick={() => setAttempt((n) => n + 1)}>重试</button></div>}
      {preview?.ok && <>
        {needsStop && <div className="transfer-warning" role="alert">{preview.running && '原队长正在运行。'}{preview.hasRunningChildren && `运行中子单 ${preview.runningChildrenCount ?? 0} 个。`}<label><input type="checkbox" checked={stopRunning} onChange={(e) => setStopRunning(e.target.checked)} />先停止当前执行，再转接给新队长</label></div>}
        {preview.goalId && <div className="transfer-notice">当前 Issue 绑定了目标模式，转接后目标的后续推进将自动切换至新队长</div>}
        <div className="fork-form-grid"><label>目标新队长<select value={agentId} onChange={(e) => setAgentId(e.target.value)}><option value="" disabled>请选择队长</option>{[true, false].map((group) => <optgroup key={String(group)} label={group ? '领队 / 队长（推荐）' : '其他可用 Agent'}>{agents.filter((a) => recommend(a) === group).map((a) => <option key={a.id} value={a.id} disabled={a.id === sourceTask.agentId}>{a.name} · {a.backend}{a.id === sourceTask.agentId ? '（当前）' : ''}</option>)}</optgroup>)}</select></label><label>思考强度<select value={thinking} onChange={(e) => setThinking(e.target.value as ThinkingLevel | '')}><option value="">跟随新队长 / 平台默认</option>{THINKING_LEVELS.map((level) => <option key={level} value={level}>{level}</option>)}</select></label></div>
        <label className="transfer-field">转接原因（可选）<input value={reason} onChange={(e) => setReason(e.target.value)} /></label><div className="transfer-chips">{['订阅配额用完', '切换更强模型', '当前会话受阻'].map((value) => <button type="button" key={value} className="btn mini" onClick={() => setReason(value)}>{value}</button>)}</div>
        <label className="transfer-field">给新队长的补充指令（可选）<textarea rows={2} value={instruction} placeholder="留空则默认：承接上一任队长进展，继续完成本 Issue 剩余工作" onChange={(e) => setInstruction(e.target.value)} onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !isComposingKey(e)) { e.preventDefault(); void submit(true) } }} /></label>
        <div className="transfer-packet"><div className="transfer-packet-head"><strong>自动提取的交接上下文包（可预览编辑）</strong>{summary !== (preview.summary ?? '') && <button type="button" className="btn mini" onClick={() => setSummary(preview.summary ?? '')}>重置自动提取</button>}</div><div className="transfer-chips">{stats && <><span className="transfer-pill">历史 {stats.turnsCount} 轮</span><span className="transfer-pill">子单 {stats.childrenCount} 个</span><span className="transfer-pill">改动 {stats.touchedFilesCount} 文件</span>{stats.gitBranch && <span className="transfer-pill">{stats.gitBranch} · 未提交 {stats.gitDirtyCount ?? 0}</span>}{stats.integrationBranch && <span className="transfer-pill">集成 {stats.integrationBranch}</span>}{stats.failureCode && <span className="transfer-pill">{stats.failureCode}</span>}</>}</div><label className="transfer-field">本地零模型提取，0 Token 不受旧订阅配额限制<textarea rows={6} value={summary} onChange={(e) => setSummary(e.target.value)} /></label></div>
      </>}
      <footer className="transfer-footer"><button type="button" className="btn" onClick={onClose} disabled={submitting}>取消</button><button type="button" className="btn" disabled={!canSubmit} onClick={() => void submit(false)}>转接并暂存</button><button type="button" className="btn primary" disabled={!canSubmit} onClick={() => void submit(true)}>确认转接并启动</button></footer>
    </div></div>
}
