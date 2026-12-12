import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ArrowRightLeft, RotateCcw, Sparkles, Target, TriangleAlert, X } from 'lucide-react'
import {
  bridge,
  issueTransfer,
  issueTransferPreview,
  type AgentInfo,
  type IssueTransferPreview,
  type IssueTransferResult
} from '../api'
import { isSystemAgent } from '../../../shared/triage'
import { THINKING_LEVELS, type Issue, type Task, type ThinkingLevel } from '../../../shared/types'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import { isComposingKey, ui } from '../ui/interaction-center'
import { isCaptain } from './meeting/captains'

const THINKING_LABEL: Record<ThinkingLevel, string> = {
  off: '关（off）',
  low: '低（low）',
  medium: '中（medium）',
  high: '高（high）',
  xhigh: '超高（xhigh）',
  max: '极致（max）'
}

const REASON_PRESETS = ['订阅配额用完', '切换更强模型', '当前会话受阻'] as const

export interface TransferIssueModalProps {
  open: boolean
  sourceTask: Task | null
  sourceIssue?: Issue | null
  onClose: () => void
  onTransferred: (result: IssueTransferResult) => void
}

function isRecommendedLeader(agent: AgentInfo): boolean {
  return isCaptain(agent) || /架构师|architect/i.test(agent.role ?? '')
}

/**
 * 同 Issue 转接指定队长弹窗：
 * - 本地 0 Token 提取原目标、历史关键对话、子单进展、Git 状态与失败信息，旧订阅配额耗尽也可秒级转接；
 * - 留在同一 Issue 内接力（continuesFrom），保留完整谱系与 Runs 历史，并同步切换关联目标模式队长；
 * - 原任务或子单运行中时，要求显式勾选「先停止当前执行，再转接给新队长」。
 */
export function TransferIssueModal({ open, sourceTask, sourceIssue, onClose, onTransferred }: TransferIssueModalProps) {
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
  const [refreshTick, setRefreshTick] = useState(0)
  const [summaryEdited, setSummaryEdited] = useState(false)

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open,
    onClose: () => { if (!submitting) onClose() },
    kind: 'modal',
    name: 'transfer-issue-modal',
    trap: true
  })

  // 打开弹窗或切换源任务时重置草稿并拉取预览
  useEffect(() => {
    if (!open || !sourceTask) return
    let alive = true
    setPreview(null)
    setAgents([])
    setAgentId('')
    setThinking('')
    setReason('')
    setInstruction('')
    setSummary('')
    setSummaryEdited(false)
    setStopRunning(false)
    setSubmitting(false)
    void Promise.all([issueTransferPreview(sourceTask.id), bridge.agents.list()])
      .then(([result, list]) => {
        if (!alive) return
        const available = list.filter((agent) => !isSystemAgent(agent))
        setPreview(result)
        setSummary(result.summary ?? '')
        setAgents(available)
        const firstPick =
          available.find((a) => a.id !== sourceTask.agentId && isRecommendedLeader(a))
          ?? available.find((a) => a.id !== sourceTask.agentId)
        setAgentId(firstPick?.id ?? '')
      })
      .catch((error: unknown) => {
        if (alive) setPreview({ ok: false, error: error instanceof Error ? error.message : '加载转接预览失败' })
      })
    return () => { alive = false }
  }, [open, sourceTask?.id, attempt])

  // 提交因状态变化（如源任务刚进入运行中）被拒绝时，静默刷新预览但保留用户已编辑的草稿
  useEffect(() => {
    if (!open || !sourceTask || refreshTick === 0) return
    let alive = true
    void issueTransferPreview(sourceTask.id)
      .then((result) => {
        if (!alive) return
        setPreview(result)
        if (!summaryEdited && result.summary) setSummary(result.summary)
      })
      .catch(() => {})
    return () => { alive = false }
  }, [open, sourceTask?.id, refreshTick])

  const leaderAgents = useMemo(() => agents.filter((a) => isRecommendedLeader(a)), [agents])
  const otherAgents = useMemo(() => agents.filter((a) => !isRecommendedLeader(a)), [agents])

  if (!open || !sourceTask) return null

  const selected = agents.find((agent) => agent.id === agentId && agent.id !== sourceTask.agentId)
  const hasCandidates = agents.some((agent) => agent.id !== sourceTask.agentId)
  const needsStop = Boolean(preview?.running || preview?.hasRunningChildren)
  const canSubmit = Boolean(preview?.ok && selected && (!needsStop || stopRunning) && !submitting)
  const summaryModified = Boolean(preview?.ok && summary !== (preview.summary ?? ''))
  const stats = preview?.stats

  const submit = async (startNow: boolean) => {
    if (!canSubmit || !selected) return
    setSubmitting(true)
    try {
      const res = await issueTransfer({
        sourceTaskId: sourceTask.id,
        targetAgentId: selected.id,
        ...(instruction.trim() ? { instruction: instruction.trim() } : {}),
        ...(summary.trim() ? { summary } : {}),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        ...(thinking ? { thinking, thinkingSource: 'user' as const } : {}),
        startNow,
        stopRunning
      })
      if (!res.ok) {
        ui.toast.error(res.error ?? '转接队长失败')
        if (res.error && /运行中|已变化|最新执行|已被更新/.test(res.error)) {
          setRefreshTick((n) => n + 1)
        }
        return
      }
      ui.toast.success(`已转接给 ${selected.name}（${selected.backend}）${startNow ? '' : '，已暂存待启动'}`)
      onTransferred(res)
    } catch (error) {
      ui.toast.error(error instanceof Error ? error.message : '转接队长失败')
    } finally {
      setSubmitting(false)
    }
  }

  const onShortcutSubmit = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingKey(event.nativeEvent)) return
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      void submit(true)
    }
  }

  const formatAgentOption = (agent: AgentInfo) => {
    const parts = [agent.name, agent.backend]
    if (agent.model) parts.push(agent.model)
    if (agent.subordinates?.length) parts.push(`${agent.subordinates.length} 队员`)
    const suffix = agent.id === sourceTask.agentId ? '（当前）' : ''
    return `${parts.join(' · ')}${suffix}`
  }

  return (
    <div
      className="overlay"
      ref={layerRef}
      onClick={(event) => { if (!submitting && event.target === event.currentTarget) onClose() }}
    >
      <div className="dialog fork-dialog transfer-dialog" role="dialog" aria-modal="true" aria-label="转接指定队长">
        <header className="fork-dialog-head">
          <div className="fork-dialog-title">
            <ArrowRightLeft size={16} aria-hidden="true" />
            <div>
              <h2>转接指定队长</h2>
              <p className="fork-dialog-sub">
                {preview?.issueIdentifier ?? sourceIssue?.identifier ?? sourceTask.id} · {preview?.issueTitle ?? sourceIssue?.title ?? sourceTask.title}
              </p>
              <span className="transfer-current-badge">
                当前：{preview?.sourceAgentName ?? sourceTask.agentId ?? sourceTask.backend} · {preview?.sourceBackend ?? sourceTask.backend}
              </span>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭转接弹窗"
            title="关闭"
            onClick={onClose}
            disabled={submitting}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </header>

        {!preview && <p className="transfer-loading">正在本地打包交接上下文…</p>}

        {preview && !preview.ok && (
          <div className="transfer-warning" role="alert">
            <div className="transfer-banner-row">
              <TriangleAlert size={14} aria-hidden="true" />
              <span>{preview.error ?? '加载转接预览失败'}</span>
              <button type="button" className="btn mini" onClick={() => setAttempt((n) => n + 1)}>重试</button>
            </div>
          </div>
        )}

        {preview?.ok && (
          <>
            {needsStop && (
              <div className="transfer-warning" role="alert">
                <div className="transfer-banner-row">
                  <TriangleAlert size={14} aria-hidden="true" />
                  <span>
                    {preview.running ? '原队长仍在运行中。' : ''}
                    {preview.hasRunningChildren ? `当前有 ${preview.runningChildrenCount ?? 0} 个运行中子单。` : ''}
                  </span>
                </div>
                <label className="transfer-stop-toggle">
                  <input
                    type="checkbox"
                    checked={stopRunning}
                    onChange={(event) => setStopRunning(event.target.checked)}
                  />
                  <span>先停止当前执行，再转接给新队长</span>
                </label>
              </div>
            )}

            {preview.goalId && (
              <div className="transfer-notice">
                <Target size={13} aria-hidden="true" />
                <span>当前 Issue 绑定了目标模式，转接后目标的后续推进将自动切换至新队长</span>
              </div>
            )}

            {!hasCandidates && (
              <div className="transfer-warning" role="status">
                <div className="transfer-banner-row">
                  <TriangleAlert size={14} aria-hidden="true" />
                  <span>暂无其他可转接的 Agent，请先在「Agent 管理」中添加其他队长或模型</span>
                </div>
              </div>
            )}

            <div className="fork-form-grid">
              <label className="field">
                <span>目标新队长 *</span>
                <select value={agentId} onChange={(event) => setAgentId(event.target.value)}>
                  <option value="" disabled>请选择目标队长</option>
                  {leaderAgents.length > 0 && (
                    <optgroup label="领队 / 队长（推荐）">
                      {leaderAgents.map((agent) => (
                        <option key={agent.id} value={agent.id} disabled={agent.id === sourceTask.agentId}>
                          {formatAgentOption(agent)}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {otherAgents.length > 0 && (
                    <optgroup label="其他可用 Agent">
                      {otherAgents.map((agent) => (
                        <option key={agent.id} value={agent.id} disabled={agent.id === sourceTask.agentId}>
                          {formatAgentOption(agent)}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </label>

              <label className="field">
                <span>思考强度</span>
                <select value={thinking} onChange={(event) => setThinking(event.target.value as ThinkingLevel | '')}>
                  <option value="">跟随新队长 / 平台默认</option>
                  {THINKING_LEVELS.map((level) => (
                    <option key={level} value={level}>{THINKING_LABEL[level]}</option>
                  ))}
                </select>
              </label>
            </div>

            <div className="field">
              <span>转接原因（可选）</span>
              <input
                value={reason}
                maxLength={200}
                placeholder="例如：zcode 订阅配额已用完，切换 agy 续跑"
                onChange={(event) => setReason(event.target.value)}
              />
              <div className="transfer-chips">
                {REASON_PRESETS.map((preset) => (
                  <button
                    type="button"
                    key={preset}
                    className={`transfer-chip-btn${reason === preset ? ' is-active' : ''}`}
                    onClick={() => setReason(preset)}
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </div>

            <label className="field">
              <span>给新队长的补充指令（可选）</span>
              <textarea
                rows={2}
                value={instruction}
                placeholder="留空则默认：承接上一任队长进展，继续完成本 Issue 剩余工作"
                onChange={(event) => setInstruction(event.target.value)}
                onKeyDown={onShortcutSubmit}
              />
            </label>

            <div className="transfer-packet">
              <div className="transfer-packet-head">
                <span className="transfer-packet-title">
                  <Sparkles size={13} aria-hidden="true" />
                  <strong>自动提取的交接上下文包（可预览编辑）</strong>
                </span>
                {summaryModified && (
                  <button
                    type="button"
                    className="btn mini"
                    onClick={() => { setSummary(preview.summary ?? ''); setSummaryEdited(false) }}
                  >
                    <RotateCcw size={11} aria-hidden="true" /> 重置自动提取
                  </button>
                )}
              </div>
              {stats && (
                <div className="transfer-chips">
                  <span className="transfer-pill">历史 {stats.turnsCount} 轮</span>
                  <span className="transfer-pill">子单 {stats.childrenCount} 个</span>
                  <span className="transfer-pill">改动 {stats.touchedFilesCount} 文件</span>
                  {stats.gitBranch && (
                    <span className="transfer-pill">
                      分支 {stats.gitBranch}{stats.gitDirtyCount ? ` · 未提交 ${stats.gitDirtyCount}` : ''}
                    </span>
                  )}
                  {stats.integrationBranch && <span className="transfer-pill">集成 {stats.integrationBranch}</span>}
                  {stats.failureCode && <span className="transfer-pill is-err">{stats.failureCode}</span>}
                </div>
              )}
              <label className="field">
                <span>本地零模型提取，0 Token 不受旧订阅配额限制</span>
                <textarea
                  rows={6}
                  value={summary}
                  onChange={(event) => { setSummary(event.target.value); setSummaryEdited(true) }}
                  onKeyDown={onShortcutSubmit}
                />
              </label>
            </div>
          </>
        )}

        <div className="dialog-footer">
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>取消</button>
          <button type="button" className="btn" disabled={!canSubmit} onClick={() => void submit(false)}>
            转接并暂存
          </button>
          <button type="button" className="btn primary" disabled={!canSubmit} onClick={() => void submit(true)}>
            {submitting ? '正在转接…' : '确认转接并启动'}
          </button>
        </div>
      </div>
    </div>
  )
}
