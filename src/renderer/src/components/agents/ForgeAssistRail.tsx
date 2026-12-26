import { useEffect, useState } from 'react'
import { Check, RotateCcw, Sparkles } from 'lucide-react'
import {
  bridge,
  fetchAgentRevisions,
  type AgentInfo,
  type AgentRevisionRecord,
  type ImproveOutcome,
  type WorkerReviewSummary
} from '../../api'
import { ui } from '../../ui/interaction-center'
import { briefText, type StudioRailTab } from './constants'

export interface ForgeAssistRailProps {
  agent: AgentInfo
  isNew: boolean
  activeTab: StudioRailTab
  onTabChange: (tab: StudioRailTab) => void
  review?: WorkerReviewSummary
  activeWorkspaceDir: string
  canWriteAgents: boolean
  revisionsVersion: number
  onApplyPatchToDraft: (patch: Partial<AgentInfo>) => void
  onApplyPatchAndSave: (patch: Partial<AgentInfo>) => Promise<void>
  onConvertFailureToMemory: (workerName: string, note: string, childTitle: string) => Promise<void>
  onRollbackRevision: (agentId: string, revisionId: string) => Promise<boolean>
}

export function ForgeAssistRail({
  agent,
  isNew,
  activeTab,
  onTabChange,
  review,
  activeWorkspaceDir,
  canWriteAgents,
  revisionsVersion,
  onApplyPatchToDraft,
  onApplyPatchAndSave,
  onConvertFailureToMemory,
  onRollbackRevision
}: ForgeAssistRailProps) {
  // 锻造师打磨状态
  const [feedback, setFeedback] = useState('')
  const [improving, setImproving] = useState(false)
  const [outcome, setOutcome] = useState<ImproveOutcome | null>(null)
  const [picked, setPicked] = useState<Record<string, boolean>>({})

  // 修订历史状态
  const [revisions, setRevisions] = useState<AgentRevisionRecord[]>([])
  const [revisionsLoading, setRevisionsLoading] = useState(false)
  const [rollingBackId, setRollingBackId] = useState<string | null>(null)

  // 切换编辑对象时重置打磨与修订缓存
  useEffect(() => {
    setFeedback('')
    setOutcome(null)
    setPicked({})
    setRevisions([])
  }, [agent.id])

  // 加载修订历史（在历史标签或版本递增时刷新）
  useEffect(() => {
    if (isNew || activeTab !== 'revs') return
    let cancelled = false
    setRevisionsLoading(true)
    fetchAgentRevisions(agent.id)
      .then((res) => {
        if (cancelled) return
        if (res.ok) setRevisions(res.revisions)
        else ui.toast.error(res.error ?? '读取修订历史失败')
      })
      .finally(() => {
        if (!cancelled) setRevisionsLoading(false)
      })
    return () => { cancelled = true }
  }, [agent.id, isNew, activeTab, revisionsVersion])

  const diffRows: Array<[keyof AgentInfo, string, string, string]> = outcome
    ? ([
        ['name', '名称', agent.name, outcome.draft.name],
        ['role', '定位', agent.role ?? '', outcome.draft.role ?? ''],
        ['systemPrompt', '系统提示词', agent.systemPrompt ?? '', outcome.draft.systemPrompt],
        ['note', '备注', agent.note ?? '', outcome.draft.note ?? ''],
        ['color', '主题色', agent.color, outcome.draft.color],
        ['model', '模型', agent.model ?? '', outcome.draft.model ?? '']
      ] as Array<[keyof AgentInfo, string, string, string]>).filter(([, , oldV, newV]) => oldV !== newV)
    : []

  const runImprove = async () => {
    if (isNew || !feedback.trim() || improving) return
    setImproving(true)
    try {
      const result = await bridge.agents.improve(agent.id, feedback.trim())
      if (!result.ok) {
        ui.toast.error('打磨失败：' + result.error)
        return
      }
      const d = result.outcome.draft
      const changed: Record<string, boolean> = {}
      if (agent.name !== d.name) changed.name = true
      if ((agent.role ?? '') !== (d.role ?? '')) changed.role = true
      if ((agent.systemPrompt ?? '') !== d.systemPrompt) changed.systemPrompt = true
      if ((agent.note ?? '') !== (d.note ?? '')) changed.note = true
      if (agent.color !== d.color) changed.color = true
      if ((agent.model ?? '') !== (d.model ?? '')) changed.model = true
      setPicked(changed)
      setOutcome(result.outcome)
    } catch (err) {
      ui.toast.error('打磨失败：' + (err instanceof Error ? err.message : String(err)))
    } finally {
      setImproving(false)
    }
  }

  const buildPickedPatch = (): Partial<AgentInfo> => {
    if (!outcome) return {}
    const d = outcome.draft
    const patch: Partial<AgentInfo> = {}
    if (picked.name) patch.name = d.name
    if (picked.role) patch.role = d.role ?? ''
    if (picked.systemPrompt) patch.systemPrompt = d.systemPrompt
    if (picked.note) patch.note = d.note ?? ''
    if (picked.color) patch.color = d.color
    if (picked.model) patch.model = d.model ?? ''
    return patch
  }

  const pickedCount = diffRows.filter(([k]) => picked[k]).length

  const handleApplyDraft = () => {
    const patch = buildPickedPatch()
    if (!Object.keys(patch).length) return
    onApplyPatchToDraft(patch)
    setOutcome(null)
    ui.toast.success('已回填勾选改动到工作台表单')
  }

  const handleApplyAndSave = async () => {
    const patch = buildPickedPatch()
    if (!Object.keys(patch).length) return
    await onApplyPatchAndSave(patch)
    setOutcome(null)
  }

  const fillFailuresToForge = () => {
    const failures = review?.recentFailures ?? []
    if (!failures.length) return
    setFeedback(
      `请针对以下近期审核退回问题优化提示词：\n${failures
        .map((f, i) => `${i + 1}. [${f.childTitle}] ${f.note}`)
        .join('\n')}`
    )
    setOutcome(null)
    onTabChange('forge')
  }

  const handleRollback = async (revisionId: string) => {
    if (rollingBackId) return
    setRollingBackId(revisionId)
    try {
      await onRollbackRevision(agent.id, revisionId)
    } finally {
      setRollingBackId(null)
    }
  }

  const passPct = review && review.total > 0 ? Math.round((review.passRate ?? 0) * 100) : null

  return (
    <div className="as-rail-card">
      <div className="as-rail-tabs" role="tablist" aria-label="工作台辅助面板">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'forge'}
          className={`as-rail-tab ${activeTab === 'forge' ? 'is-active' : ''}`}
          onClick={() => onTabChange('forge')}
        >
          <Sparkles size={12} aria-hidden="true" />
          锻造师打磨
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'reviews'}
          className={`as-rail-tab ${activeTab === 'reviews' ? 'is-active' : ''}`}
          onClick={() => onTabChange('reviews')}
        >
          审核战绩
          {review && review.total > 0 ? ` (${review.total})` : ''}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'revs'}
          className={`as-rail-tab ${activeTab === 'revs' ? 'is-active' : ''}`}
          onClick={() => onTabChange('revs')}
        >
          修订历史
        </button>
      </div>

      {/* Tab 1：锻造师打磨 */}
      {activeTab === 'forge' && (
        <div className="as-rail-pane">
          {isNew ? (
            <p className="as-rail-empty">
              请先点击右上角「保存配置」创建该 Agent，保存后即可使用锻造师按反馈生成字段级 Diff。
            </p>
          ) : !outcome ? (
            <>
              {review?.recentFailures && review.recentFailures.length > 0 && (
                <div className="as-rail-callout">
                  <span>近期有 {review.recentFailures.length} 条审核退回</span>
                  <button type="button" className="as-link-btn" onClick={fillFailuresToForge}>
                    一键填入反馈
                  </button>
                </div>
              )}
              <textarea
                className="as-textarea as-rail-textarea"
                rows={4}
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                disabled={improving}
                placeholder="输入改进方向，例如：强化并发审查纪律、要求遇到架构分歧时优先咨询专员…"
              />
              <div className="as-rail-actions">
                <span className="as-field-hint">最小侵入修改 · 逐字段确认</span>
                <button
                  type="button"
                  className="btn primary sm"
                  disabled={!feedback.trim() || improving || !canWriteAgents}
                  onClick={() => void runImprove()}
                >
                  <Sparkles size={12} />
                  {improving ? '生成 Diff 中…' : '生成字段 Diff'}
                </button>
              </div>
            </>
          ) : (
            <div className="as-diff-wrap">
              {outcome.changes.length > 0 && (
                <p className="as-diff-summary">{outcome.changes.join('；')}</p>
              )}
              {diffRows.length === 0 ? (
                <p className="as-rail-empty">锻造师认为当前定义无需改动。</p>
              ) : (
                <div className="as-diff-list">
                  {diffRows.map(([key, label, oldV, newV]) => {
                    const checked = Boolean(picked[key])
                    return (
                      <div key={key} className={`as-diff-preview ${checked ? '' : 'is-skipped'}`}>
                        <div className="as-diff-head">
                          <span>{label}</span>
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => setPicked({ ...picked, [key]: !checked })}
                          >
                            {checked ? (
                              <>
                                <Check size={12} aria-hidden="true" />
                                采纳
                              </>
                            ) : '跳过'}
                          </button>
                        </div>
                        <span className="as-diff-del">- {briefText(oldV, 180) || '（空）'}</span>
                        <span className="as-diff-add">+ {briefText(newV, 180) || '（空）'}</span>
                      </div>
                    )
                  })}
                </div>
              )}
              <div className="as-diff-foot">
                <button type="button" className="btn sm" onClick={() => setOutcome(null)}>
                  再提反馈
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={pickedCount === 0}
                  onClick={handleApplyDraft}
                >
                  回填表单
                </button>
                <button
                  type="button"
                  className="btn primary sm"
                  disabled={!canWriteAgents || pickedCount === 0}
                  onClick={() => void handleApplyAndSave()}
                >
                  应用并保存
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tab 2：审核战绩 */}
      {activeTab === 'reviews' && (
        <div className="as-rail-pane">
          {!review || review.total === 0 ? (
            <p className="as-rail-empty">暂无委派审核记录（作为队员交付子单并被领队审核后会自动统计）。</p>
          ) : (
            <>
              <div className="as-review-stat-head">
                <span>近 {review.total} 单通过率</span>
                <strong className={review.highFailureAlert ? 'is-warn' : 'is-ok'}>
                  {passPct}% ({review.passed}/{review.total})
                </strong>
              </div>
              <div className="tm-health-track as-review-track">
                <div
                  className={`tm-health-fill ${review.highFailureAlert ? 'is-warn' : ''}`}
                  style={{ width: `${passPct ?? 0}%` }}
                />
              </div>

              {review.recentFailures.length > 0 ? (
                <div className="as-review-failures">
                  <div className="as-review-failures-head">
                    <span>近期退回评语（{review.recentFailures.length}）</span>
                    {!isNew && (
                      <button type="button" className="as-link-btn" onClick={fillFailuresToForge}>
                        一键填入打磨
                      </button>
                    )}
                  </div>
                  {review.recentFailures.slice(0, 3).map((f, idx) => (
                    <div key={`${f.ts}-${idx}`} className="as-review-item">
                      <div className="as-review-item-title">最近退回 · {f.childTitle}</div>
                      <div className="as-review-item-note">{f.note}</div>
                      {activeWorkspaceDir && (
                        <button
                          type="button"
                          className="btn sm"
                          title="若是特定仓库规矩而非队员通用问题，可转为当前工作区避坑记忆"
                          onClick={() => void onConvertFailureToMemory(agent.name, f.note, f.childTitle)}
                        >
                          转为当前工作区避坑记忆
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="as-rail-empty">近期无退回记录，表现稳定。</p>
              )}
            </>
          )}
        </div>
      )}

      {/* Tab 3：修订历史 */}
      {activeTab === 'revs' && (
        <div className="as-rail-pane">
          {isNew ? (
            <p className="as-rail-empty">新建 Agent 保存后，每次编辑或领队调优前都会自动留存最多 5 版快照。</p>
          ) : revisionsLoading ? (
            <p className="as-rail-empty">正在加载修订快照…</p>
          ) : revisions.length === 0 ? (
            <p className="as-rail-empty">暂无历史修订快照（每次保存或领队调优前会自动留存最多 5 版）。</p>
          ) : (
            <div className="as-rev-list">
              {revisions.map((rev) => (
                <div key={rev.id} className="as-rev-item">
                  <div className="as-rev-head">
                    <strong>{rev.actor.kind === 'user' ? '用户编辑' : `领队 ${rev.actor.label}`}</strong>
                    <span className="as-rev-time">{new Date(rev.ts).toLocaleString('zh-CN')}</span>
                  </div>
                  {rev.reason && <div className="as-rev-reason">原因：{rev.reason}</div>}
                  <div className="as-rev-snap">
                    名称：{rev.before.name} · 定位：{rev.before.role || '（空）'}
                    {'\n'}
                    提示词：{briefText(rev.before.systemPrompt ?? '（空）', 120)}
                  </div>
                  <div className="as-rev-actions">
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!canWriteAgents || rollingBackId !== null}
                      onClick={() => void handleRollback(rev.id)}
                    >
                      <RotateCcw size={12} />
                      {rollingBackId === rev.id ? '回滚中…' : '回滚至此版'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
