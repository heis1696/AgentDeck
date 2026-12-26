import { useEffect, useMemo, useState } from 'react'
import { BrainCircuit, Clock, Eye, FileText, Square, Terminal } from 'lucide-react'
import { summarizeCouncilCompletion, type InnerCouncilMemberRecord, type InnerCouncilMemberStatus, type InnerCouncilRecord, type InnerCouncilStatus } from '../../../../shared/inner-council'
import type { Task } from '../../../../shared/types'
import { bridge } from '../../api'
import { ElapsedTime } from '../../ui/ElapsedTime'
import { ui } from '../../ui/interaction-center'
import { Markdown } from '../Markdown'
import { WorkerPane } from './WorkerPane'

export interface CouncilPaneProps {
  councilId: string
  taskId: string
  tasks: Task[]
  onOpen: (id: string) => void
  dockRootId?: string
  /** dock=窄分栏竖排，stage=主舞台宽屏多列专家矩阵对比 */
  variant?: 'dock' | 'stage'
  /** 主舞台下点「右侧看实况」时优先把成员钉进右侧分屏 */
  onPinMember?: (memberTaskId: string, memberName: string) => void
}

const MEMBER_STATUS_LABEL: Record<InnerCouncilMemberStatus, string> = {
  pending: '排队中',
  running: '研判中',
  done: '已发言',
  failed: '失败',
  cancelled: '已取消'
}

export function CouncilPane({ councilId, taskId, tasks, onOpen, dockRootId, variant = 'dock', onPinMember }: CouncilPaneProps) {
  const [activeCouncilId, setActiveCouncilId] = useState(councilId)
  const [council, setCouncil] = useState<InnerCouncilRecord | null>(null)
  const [siblings, setSiblings] = useState<InnerCouncilRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [view, setView] = useState<'minutes' | 'live'>('minutes')
  const [stageRound, setStageRound] = useState<1 | 2 | 'summary'>(1)
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)

  useEffect(() => {
    setActiveCouncilId(councilId)
    setSelectedMemberId(null)
    setView('minutes')
    setStageRound(1)
  }, [councilId])

  useEffect(() => {
    let alive = true
    const api = bridge.councils
    if (!api) {
      setLoading(false)
      return () => {}
    }
    setLoading(true)
    void Promise.all([
      api.get(activeCouncilId).catch(() => null),
      api.list(taskId).catch(() => [] as InnerCouncilRecord[])
    ]).then(([current, list]) => {
      if (!alive) return
      setCouncil(current ?? list.find((c) => c.id === activeCouncilId) ?? null)
      setSiblings(list)
      setLoading(false)
    })
    const offUpdate = api.onUpdated((next) => {
      if (!alive) return
      if (next.id === activeCouncilId) setCouncil(next)
      if (next.parentTaskId === taskId) {
        setSiblings((prev) => {
          const exists = prev.some((c) => c.id === next.id)
          const merged = exists ? prev.map((c) => (c.id === next.id ? next : c)) : [next, ...prev]
          return [...merged].sort((a, b) => b.createdAt - a.createdAt)
        })
      }
    })
    const offDelete = api.onDeleted((deletedId) => {
      if (!alive) return
      setSiblings((prev) => prev.filter((c) => c.id !== deletedId))
      if (deletedId === activeCouncilId) setCouncil(null)
    })
    return () => {
      alive = false
      offUpdate()
      offDelete()
    }
  }, [activeCouncilId, taskId])

  const selectedMember: InnerCouncilMemberRecord | null = useMemo(() => {
    if (!council?.members.length) return null
    return council.members.find((m) => m.id === selectedMemberId) ?? council.members[0]
  }, [council, selectedMemberId])

  const openMemberLive = (memberId: string) => {
    const member = council?.members.find((m) => m.id === memberId)
    if (variant === 'stage' && onPinMember && member) {
      onPinMember(member.taskId, `${member.name} · 脑内会诊`)
      return
    }
    setSelectedMemberId(memberId)
    setView('live')
  }

  const doCancel = async () => {
    if (!council || council.status !== 'running' || cancelling || !bridge.councils) return
    setCancelling(true)
    try {
      const res = await bridge.councils.cancel(council.id)
      if (!res.ok) ui.toast.error(res.error ?? '停止脑内会议失败')
    } catch (err) {
      ui.toast.error(err instanceof Error ? err.message : '停止脑内会议失败')
    } finally {
      setCancelling(false)
    }
  }

  if (loading) {
    return <div className="council-pane council-pane-empty" role="status">正在加载脑内会议记录…</div>
  }
  if (!council) {
    return <div className="council-pane council-pane-empty" role="status">未找到该脑内会议记录，可能已随任务清理。</div>
  }

  const roundIndices: Array<1 | 2> = council.plannedRounds === 2 && (council.currentRound === 2 || council.members.some((m) => m.rounds.length > 1))
    ? [1, 2]
    : [1]

  const completionOf = (rec: InnerCouncilRecord) => summarizeCouncilCompletion({
    plannedRounds: rec.plannedRounds,
    status: rec.status,
    currentRound: rec.currentRound,
    members: rec.members.map((m) => {
      const r1 = m.rounds.find((r) => r.round === 1)
      const r2 = m.rounds.find((r) => r.round === 2)
      return {
        status: m.status,
        ...(r1 ? { round1Status: r1.status, round1HasContent: Boolean(r1.response?.trim()) } : {}),
        ...(r2 ? { round2Status: r2.status, round2HasContent: Boolean(r2.response?.trim()) } : {})
      }
    })
  })
  const completion = completionOf(council)
  const chipStatusOf = (rec: InnerCouncilRecord, summary = completionOf(rec)): InnerCouncilStatus => (
    rec.status === 'done'
      ? (summary.round2AllUnfinished ? 'failed' : (summary.round2Partial || summary.round1Partial) ? 'cancelled' : 'done')
      : rec.status
  )
  const chipStatus = chipStatusOf(council, completion)
  const round2TabSuffix = completion.round2AllUnfinished
    ? '（未完成）'
    : completion.round2Partial
      ? `（${completion.round2Done}/${completion.totalMembers}）`
      : ''
  const round2SectionSuffix = completion.round2AllUnfinished
    ? `（未完成：${completion.round2Failed > 0 ? `${completion.round2Failed} 人失败` : '无人完成'}）`
    : completion.round2Partial
      ? `（部分完成：${completion.round2Done}/${completion.totalMembers}）`
      : ''

  return (
    <section className={`council-pane status-${council.status}${variant === 'stage' ? ' is-stage' : ''}`} aria-label="脑内会议详情">
      {siblings.length > 1 && (
        <div className="council-switcher" role="tablist" aria-label="本任务脑内会议列表">
          {siblings.map((item, idx) => {
            const itemSummary = completionOf(item)
            const itemDot = chipStatusOf(item, itemSummary)
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={item.id === council.id}
                className={`council-switch-pill${item.id === council.id ? ' is-active' : ''}`}
                title={`${item.topic}（${itemSummary.uiStatusLabel}）`}
                onClick={() => setActiveCouncilId(item.id)}
              >
                <span className={`dot dot-${itemDot}`} aria-hidden="true" />
                <span>#{siblings.length - idx} {item.topic}</span>
              </button>
            )
          })}
        </div>
      )}

      <header className="council-head">
        <div className="council-title-row">
          <span className="council-title-icon" aria-hidden="true"><BrainCircuit size={15} /></span>
          <h2 title={council.topic}>{council.topic}</h2>
          {council.status === 'running' && (
            <button
              type="button"
              className="btn danger council-stop-btn"
              disabled={cancelling}
              onClick={() => void doCancel()}
              title="立即中止所有参会成员的只读会话"
            >
              <Square size={11} aria-hidden="true" />
              <span>停止会议</span>
            </button>
          )}
        </div>
        <div className="council-meta">
          <span className={`status-chip status-${chipStatus}`} title={completion.statusText}>
            <span className={`dot dot-${chipStatus}`} aria-hidden="true" />
            {completion.uiStatusLabel}
          </span>
          <span className="council-meta-item">{council.members.length} 位成员</span>
          <span className="council-meta-item"><Clock size={12} aria-hidden="true" /> <ElapsedTime startedAt={council.createdAt} endedAt={council.endedAt} running={council.status === 'running'} fallback="0s" /></span>
          <span className="council-meta-readonly">只读会诊 · 零文件改动</span>
        </div>
        <div className="council-subtabs" role="tablist" aria-label="脑内会议视图">
          {variant === 'stage' ? (
            <>
              <button type="button" role="tab" aria-selected={view === 'minutes' && stageRound === 1} className={`council-subtab${view === 'minutes' && stageRound === 1 ? ' is-active' : ''}`} onClick={() => { setView('minutes'); setStageRound(1) }}>
                <FileText size={13} aria-hidden="true" />
                <span>第 1 轮 · 独立研判</span>
              </button>
              {roundIndices.includes(2) && (
                <button type="button" role="tab" aria-selected={view === 'minutes' && stageRound === 2} className={`council-subtab${view === 'minutes' && stageRound === 2 ? ' is-active' : ''}`} onClick={() => { setView('minutes'); setStageRound(2) }}>
                  <FileText size={13} aria-hidden="true" />
                  <span>第 2 轮 · 交叉质询{round2TabSuffix}</span>
                </button>
              )}
              {council.summaryText && (
                <button type="button" role="tab" aria-selected={view === 'minutes' && stageRound === 'summary'} className={`council-subtab${view === 'minutes' && stageRound === 'summary' ? ' is-active' : ''}`} onClick={() => { setView('minutes'); setStageRound('summary') }}>
                  <BrainCircuit size={13} aria-hidden="true" />
                  <span>收束结论</span>
                </button>
              )}
              <button type="button" role="tab" aria-selected={view === 'live'} className={`council-subtab${view === 'live' ? ' is-active' : ''}`} onClick={() => setView('live')}>
                <Terminal size={13} aria-hidden="true" />
                <span>成员实况日志</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                role="tab"
                aria-selected={view === 'minutes'}
                className={`council-subtab${view === 'minutes' ? ' is-active' : ''}`}
                onClick={() => setView('minutes')}
              >
                <FileText size={13} aria-hidden="true" />
                <span>会议纪要与提示词</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === 'live'}
                className={`council-subtab${view === 'live' ? ' is-active' : ''}`}
                onClick={() => setView('live')}
              >
                <Terminal size={13} aria-hidden="true" />
                <span>成员实况日志</span>
              </button>
            </>
          )}
        </div>
      </header>

      {(council.error || completion.uiRound2Warning) && (
        <div className="council-error" role="status">{council.error ?? completion.uiRound2Warning}</div>
      )}

      {view === 'minutes' ? (
        <div className="council-body">
          {council.context && (
            <details className="council-context">
              <summary>议题背景材料（领队提供）</summary>
              <pre>{council.context}</pre>
            </details>
          )}

          {variant === 'stage' ? (
            stageRound === 'summary' && council.summaryText ? (
              <div className="council-speech">
                <div className="council-section-title">脑内会议收束结论</div>
                <div className="council-speech-md"><Markdown text={council.summaryText} parseProtocolTags={false} /></div>
              </div>
            ) : (
              <div className="council-matrix" data-cols={Math.min(3, Math.max(1, council.members.length))}>
                {council.members.map((member) => {
                  const activeRoundNo = stageRound === 2 && roundIndices.includes(2) ? 2 : 1
                  const entry = member.rounds.find((r) => r.round === activeRoundNo)
                  const dotKind = entry
                    ? (entry.status === 'skipped' ? 'cancelled' : entry.status)
                    : (member.status === 'pending' ? 'queued' : member.status)
                  return (
                    <article key={member.id} className={`council-matrix-col status-${dotKind}`}>
                      <header className="council-matrix-head">
                        <span className={`dot dot-${dotKind}`} aria-hidden="true" />
                        <strong>{member.name}</strong>
                        <span className="council-backend-badge">{member.backend}{member.model ? ` · ${member.model}` : ''}</span>
                        <button
                          type="button"
                          className="council-live-link"
                          onClick={() => openMemberLive(member.id)}
                          title={`在右侧分屏查看「${member.name}」的实时工具调用`}
                        >
                          <Eye size={12} aria-hidden="true" />
                          <span>右侧看实况</span>
                        </button>
                      </header>
                      <details className="council-prompt-box">
                        <summary>专属提示词（领队编排）</summary>
                        <pre>{member.rolePrompt}</pre>
                      </details>
                      <div className="council-matrix-body">
                        {entry?.status === 'done' ? (
                          <div className="council-speech-md">
                            {entry.response?.trim() ? <Markdown text={entry.response} parseProtocolTags={false} /> : <span className="council-muted">（未返回文字内容）</span>}
                          </div>
                        ) : entry?.status === 'running' ? (
                          <div className="council-speech-live">正在读取工作区代码与记忆并撰写意见…</div>
                        ) : entry ? (
                          <div className="council-speech-note">{entry.error || '本轮未产出内容'}</div>
                        ) : (
                          <div className="council-speech-note">等待进入第 {activeRoundNo} 轮</div>
                        )}
                      </div>
                    </article>
                  )
                })}
              </div>
            )
          ) : (
            <>
              <div className="council-section-title">参会角色与领队设计提示词</div>
              <div className="council-roster">
                {council.members.map((member) => {
                  const r2Entry = council.plannedRounds === 2 ? member.rounds.find((r) => r.round === 2) : undefined
                  const memberR2Failed = r2Entry?.status === 'failed'
                  const dotKind = member.status === 'pending'
                    ? 'queued'
                    : (member.status === 'done' && memberR2Failed ? 'failed' : member.status)
                  const memberStateLabel = member.status === 'done' && memberR2Failed
                    ? '第 1 轮已发言 · 第 2 轮失败'
                    : MEMBER_STATUS_LABEL[member.status]
                  return (
                    <article key={member.id} className={`council-member-card status-${dotKind}`}>
                      <div className="council-member-head">
                        <span className={`dot dot-${dotKind}`} aria-hidden="true" />
                        <strong>{member.name}</strong>
                        <span className="council-backend-badge">{member.backend}{member.model ? ` · ${member.model}` : ''}</span>
                        {member.sourceAgentName && member.sourceAgentName !== council.leaderName && <span className="council-source-tag">借用 {member.sourceAgentName}</span>}
                        <span className="council-member-state">{memberStateLabel}</span>
                        <button
                          type="button"
                          className="council-live-link"
                          onClick={() => openMemberLive(member.id)}
                          title={`查看「${member.name}」的实时工具调用与检索日志`}
                        >
                          <Eye size={12} aria-hidden="true" />
                          <span>实况</span>
                        </button>
                      </div>
                      <details className="council-prompt-box">
                        <summary>专属提示词（领队编排）</summary>
                        <pre>{member.rolePrompt}</pre>
                      </details>
                    </article>
                  )
                })}
              </div>

              {roundIndices.map((roundNo) => (
                <div key={roundNo} className="council-round-section">
                  <div className="council-section-title">
                    {roundNo === 1 ? '第 1 轮 · 独立研判' : `第 2 轮 · 交叉质询与收敛${round2SectionSuffix}`}
                  </div>
                  <div className="council-speeches">
                    {council.members.map((member) => {
                      const entry = member.rounds.find((r) => r.round === roundNo)
                      if (!entry) return null
                      const dotKind = entry.status === 'skipped' ? 'cancelled' : entry.status
                      return (
                        <article key={`${member.id}:${roundNo}`} className={`council-speech status-${dotKind}`}>
                          <header className="council-speech-head">
                            <span className={`dot dot-${dotKind}`} aria-hidden="true" />
                            <strong>{member.name}</strong>
                            <span className="council-backend-badge">{member.backend}</span>
                            <span className="council-speech-state">
                              {entry.status === 'running'
                                ? '思考与检索中…'
                                : entry.status === 'done'
                                  ? '已提交'
                                  : entry.status === 'skipped'
                                    ? '已跳过'
                                    : entry.status === 'cancelled'
                                      ? '已取消'
                                      : '失败'}
                            </span>
                            <button type="button" className="council-live-link" onClick={() => openMemberLive(member.id)}>
                              <Terminal size={11} aria-hidden="true" />
                              <span>过程</span>
                            </button>
                          </header>
                          {entry.status === 'done' ? (
                            <div className="council-speech-md">
                              {entry.response?.trim() ? <Markdown text={entry.response} parseProtocolTags={false} /> : <span className="council-muted">（未返回文字内容）</span>}
                            </div>
                          ) : entry.status === 'running' ? (
                            <div className="council-speech-live">正在读取工作区代码与记忆并撰写意见…可点右上「过程」看实时工具调用。</div>
                          ) : (
                            <div className="council-speech-note">{entry.error || '本轮未产出内容'}</div>
                          )}
                        </article>
                      )
                    })}
                  </div>
                </div>
              ))}
            </>
          )}
        </div>
      ) : (
        <div className="council-live-wrap">
          <div className="council-live-members" role="tablist" aria-label="选择参会成员查看执行过程">
            {council.members.map((member) => {
              const dotKind = member.status === 'pending' ? 'queued' : member.status
              return (
                <button
                  key={member.id}
                  type="button"
                  role="tab"
                  aria-selected={selectedMember?.id === member.id}
                  className={`council-live-tab${selectedMember?.id === member.id ? ' is-active' : ''}`}
                  onClick={() => setSelectedMemberId(member.id)}
                >
                  <span className={`dot dot-${dotKind}`} aria-hidden="true" />
                  <span>{member.name}</span>
                  <span className="council-live-tab-backend">{member.backend}</span>
                </button>
              )
            })}
          </div>
          <div className="council-live-pane">
            {selectedMember ? (
              <WorkerPane
                key={selectedMember.taskId}
                taskId={selectedMember.taskId}
                tasks={tasks}
                onOpen={onOpen}
                dockRootId={dockRootId}
              />
            ) : (
              <div className="council-pane-empty">暂无参会成员</div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
