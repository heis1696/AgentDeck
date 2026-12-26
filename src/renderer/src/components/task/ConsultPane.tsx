import { useEffect, useRef, useState } from 'react'
import { Check, Copy, FileText, MessageSquare, PanelRight, Square, Terminal } from 'lucide-react'
import type { ConsultRecord, ConsultStatus } from '../../../../shared/consult'
import type { Task } from '../../../../shared/types'
import { bridge, fmtDuration } from '../../api'
import { ElapsedTime } from '../../ui/ElapsedTime'
import { ui } from '../../ui/interaction-center'
import { Markdown } from '../Markdown'
import { WorkerPane } from './WorkerPane'

export interface ConsultPaneProps {
  consultId: string
  taskId: string
  tasks: Task[]
  onOpen: (id: string) => void
  dockRootId?: string
  /** dock=右侧分栏紧凑模式，stage=主舞台宽屏视图 */
  variant?: 'dock' | 'stage'
  /** 主舞台模式下把过程实况子单钉到右侧分屏对照 */
  onPinLive?: (childTaskId: string, title: string) => void
}

const CONSULT_STATUS_LABEL: Record<ConsultStatus, string> = {
  pending_confirm: '待确认',
  running: '讨论中',
  done: '已完成',
  rejected: '已跳过',
  cancelled: '已中止',
  failed: '失败'
}

function statusTone(status: ConsultStatus): string {
  if (status === 'pending_confirm') return 'pending'
  return status
}

function formatTranscriptMarkdown(record: ConsultRecord): string {
  const header = [
    `# 专项咨询 · ${record.targetAgentName}`,
    record.reason ? `议题：${record.reason}` : '',
    `模型：${record.targetModel || record.targetBackend}（只读）`
  ].filter(Boolean).join('\n')
  const body = record.rounds.map((r) => [
    `## 第 ${r.round} 轮`,
    `**提问**：\n${r.question.trim()}`,
    `**${record.targetAgentName} 答复**：\n${r.answer?.trim() || r.error || `（状态：${r.status}）`}`
  ].join('\n\n')).join('\n\n---\n\n')
  return `${header}\n\n${body}`
}

/**
 * 1v1 专项咨询详情/分屏面板（对标 CouncilPane + 视觉原型场景 4 右侧 SideDock）：
 * - 支持同任务多条咨询的顶部切换胶囊；
 * - 头部呈现专员色标、只读工作区契约、实时状态与单次「停止咨询」按钮（不杀主任务）；
 * - 内置双视图切换：「过程实况（直接挂载 WorkerPane 实时围观工具/推理流）」与「讨论纪要（完整 Q&A Markdown）」。
 */
export function ConsultPane({
  consultId,
  taskId,
  tasks,
  onOpen,
  dockRootId,
  variant = 'dock',
  onPinLive
}: ConsultPaneProps) {
  const [activeConsultId, setActiveConsultId] = useState(consultId)
  const [consult, setConsult] = useState<ConsultRecord | null>(null)
  const [siblings, setSiblings] = useState<ConsultRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [view, setView] = useState<'live' | 'qa'>('qa')
  const [userPickedView, setUserPickedView] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [copied, setCopied] = useState(false)
  // userPickedView 只经 ref 读取：作为依赖会把「切视图」变成重新拉取，整块闪回加载态
  const userPickedViewRef = useRef(userPickedView)
  userPickedViewRef.current = userPickedView

  useEffect(() => {
    setActiveConsultId(consultId)
    setUserPickedView(false)
  }, [consultId])

  useEffect(() => {
    let alive = true
    const api = bridge?.consults
    if (!api) {
      setLoading(false)
      return () => {}
    }
    setLoading(true)
    void Promise.all([
      api.get(activeConsultId).catch(() => null),
      api.list(taskId).catch(() => [] as ConsultRecord[])
    ]).then(([current, list]) => {
      if (!alive) return
      const resolved = current ?? list.find((c) => c.id === activeConsultId) ?? null
      setConsult(resolved)
      setSiblings(list)
      if (resolved && !userPickedViewRef.current) {
        setView(resolved.status === 'running' && resolved.childTaskId ? 'live' : 'qa')
      }
      setLoading(false)
    })
    const offUpdate = api.onUpdated((next) => {
      if (!alive) return
      if (next.id === activeConsultId) {
        setConsult(next)
      }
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
      if (deletedId === activeConsultId) setConsult(null)
    })
    return () => {
      alive = false
      offUpdate()
      offDelete()
    }
  }, [activeConsultId, taskId])

  const selectView = (nextView: 'live' | 'qa') => {
    setUserPickedView(true)
    setView(nextView)
  }

  const doCancel = async () => {
    if (!consult || (consult.status !== 'running' && consult.status !== 'pending_confirm') || cancelling || !bridge?.consults) return
    setCancelling(true)
    try {
      const res = await bridge.consults.cancel(consult.id)
      if (!res.ok) ui.toast.error(res.error ?? '停止咨询失败')
    } catch (err) {
      ui.toast.error(err instanceof Error ? err.message : '停止咨询失败')
    } finally {
      setCancelling(false)
    }
  }

  const copyTranscript = () => {
    if (!consult) return
    void navigator.clipboard.writeText(formatTranscriptMarkdown(consult)).then(() => {
      setCopied(true)
      ui.toast.success('咨询纪要已复制')
      window.setTimeout(() => setCopied(false), 1500)
    }).catch(() => ui.toast.error('复制失败'))
  }

  if (loading) {
    return <div className="consult-pane consult-pane-empty" role="status">正在加载专项咨询记录…</div>
  }
  if (!consult) {
    return <div className="consult-pane consult-pane-empty" role="status">未找到该专项咨询记录，可能已随任务清理。</div>
  }

  const canStop = consult.status === 'running' || consult.status === 'pending_confirm'
  const tone = statusTone(consult.status)
  const modelText = consult.targetModel || consult.targetBackend
  const initial = (consult.targetAgentName || '?').trim().slice(0, 1).toUpperCase()

  return (
    <section
      className={`consult-pane status-${consult.status}${variant === 'stage' ? ' is-stage' : ''}`}
      aria-label={`专项咨询 · ${consult.targetAgentName}`}
    >
      {siblings.length > 1 && (
        <div className="consult-switcher" role="tablist" aria-label="本任务专项咨询列表">
          {siblings.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={item.id === consult.id}
              className={`consult-switch-pill${item.id === consult.id ? ' is-active' : ''}`}
              title={item.reason ? `${item.targetAgentName} · ${item.reason}` : item.targetAgentName}
              onClick={() => { setActiveConsultId(item.id); setUserPickedView(false) }}
            >
              <span className={`dot dot-${item.status === 'pending_confirm' ? 'queued' : item.status === 'rejected' ? 'cancelled' : item.status}`} aria-hidden="true" />
              <span>{item.targetAgentName}</span>
            </button>
          ))}
        </div>
      )}

      <header className="consult-pane-head">
        <div className="consult-pane-head-top">
          <div className="consult-pane-identity">
            <span
              className="consult-avatar is-md"
              style={{ background: consult.targetColor || 'var(--chat-proto-consult-accent)' }}
              aria-hidden="true"
            >
              {initial}
            </span>
            <div className="consult-pane-titles">
              <div className="consult-pane-title-line">
                <h2>{consult.targetAgentName} · 专项咨询</h2>
                <span className="consult-model-meta">{modelText}</span>
              </div>
              <div className="consult-pane-sub">
                共享只读工作区 · 绑定当前仓库 · 严禁改文件
              </div>
            </div>
          </div>

          <div className="consult-pane-head-acts">
            {variant === 'stage' && consult.childTaskId && onPinLive && (
              <button
                type="button"
                className="consult-act-btn is-consult"
                onClick={() => onPinLive(consult.childTaskId!, `实况 · ${consult.targetAgentName}`)}
                title="把专员查码实况钉到右侧分屏对照"
              >
                <PanelRight size={11} aria-hidden="true" />
                <span>右侧看实况</span>
              </button>
            )}
            <button
              type="button"
              className="consult-act-btn"
              onClick={copyTranscript}
              title="复制完整 Q&A Markdown 纪要"
            >
              {copied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
              <span>{copied ? '已复制' : '复制纪要'}</span>
            </button>
            {canStop && (
              <button
                type="button"
                className="consult-act-btn is-danger"
                disabled={cancelling}
                onClick={() => void doCancel()}
                title="中止本次咨询（不影响主任务继续执行）"
              >
                <Square size={10} aria-hidden="true" />
                <span>{cancelling ? '停止中…' : '停止'}</span>
              </button>
            )}
          </div>
        </div>

        <div className="consult-pane-meta">
          <span className={`consult-status-pill is-${tone}`}>
            {consult.status === 'running' && <span className="consult-pulse-dot" aria-hidden="true" />}
            {CONSULT_STATUS_LABEL[consult.status]}
          </span>
          <span className="consult-pane-meta-item">
            <MessageSquare size={11} aria-hidden="true" /> {consult.rounds.length} 轮讨论
          </span>
          <span className="consult-pane-meta-item">
            <ElapsedTime startedAt={consult.createdAt} endedAt={consult.endedAt} running={consult.status === 'running'} fallback="0s" />
          </span>
          {consult.reason && (
            <span className="consult-pane-reason" title={consult.reason}>议题：{consult.reason}</span>
          )}
        </div>

        <div className="consult-pane-subtabs" role="tablist" aria-label="专项咨询视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'live'}
            className={`consult-pane-subtab${view === 'live' ? ' is-active' : ''}`}
            onClick={() => selectView('live')}
          >
            <Terminal size={12} aria-hidden="true" />
            <span>过程实况（工具/推理流）</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'qa'}
            className={`consult-pane-subtab${view === 'qa' ? ' is-active' : ''}`}
            onClick={() => selectView('qa')}
          >
            <FileText size={12} aria-hidden="true" />
            <span>讨论纪要（Q&A）</span>
          </button>
        </div>
      </header>

      {consult.error && consult.status === 'failed' && (
        <div className="consult-pane-error" role="status">{consult.error}</div>
      )}

      {view === 'live' ? (
        <div className="consult-pane-live">
          {consult.childTaskId ? (
            <WorkerPane
              key={consult.childTaskId}
              taskId={consult.childTaskId}
              tasks={tasks}
              onOpen={onOpen}
              dockRootId={dockRootId}
            />
          ) : (
            <div className="consult-pane-empty" role="status">
              {consult.status === 'pending_confirm'
                ? '正在等待确认条放行，尚未启动只读咨询子单（零 token 消耗）。'
                : consult.status === 'rejected'
                  ? '本次咨询已在发起前被跳过，未创建子单。'
                  : '该咨询暂无关联的只读子单实况日志，可切换到「讨论纪要（Q&A）」查看问答记录。'}
            </div>
          )}
        </div>
      ) : (
        <div className="consult-pane-qa">
          {consult.rounds.map((r) => {
            const dur = r.startedAt && r.endedAt ? Math.max(0, r.endedAt - r.startedAt) : 0
            return (
              <div key={r.round} className={`consult-round-block status-${r.status}`}>
                <div className="consult-round-q">
                  <span className="consult-qa-badge is-q">
                    {r.round > 1 ? `Q${r.round} · 追问` : `Q${r.round}`}
                  </span>
                  <div className="consult-round-q-body">
                    {r.reason && <div className="consult-round-q-reason">{r.reason}</div>}
                    <div className="consult-round-q-text">{r.question}</div>
                  </div>
                </div>
                <div className="consult-round-a">
                  <div className="consult-round-a-head">
                    <span className="consult-qa-badge is-a">A{r.round} · {consult.targetAgentName}</span>
                    <span className="consult-round-a-meta">
                      {r.round > 1 ? '复用原会话续聊' : '只读查码'}
                      {r.status === 'running' && <> · <ElapsedTime startedAt={r.startedAt} running fallback="0s" /></>}
                      {r.status === 'done' && dur > 0 && <> · 耗时 {fmtDuration(dur) || '<1s'}</>}
                    </span>
                  </div>
                  {r.status === 'done' ? (
                    <div className="consult-round-a-md">
                      {r.answer?.trim()
                        ? <Markdown text={r.answer} parseProtocolTags={false} />
                        : <div className="consult-round-note">（对方未返回文字意见）</div>}
                    </div>
                  ) : r.status === 'running' ? (
                    <div className="consult-round-live">
                      <span className="consult-pulse-dot" aria-hidden="true" />
                      <span>等待专员完成本轮查码与研判，回复产出后将实时渲染于此…</span>
                      {consult.childTaskId && (
                        <button type="button" className="consult-inline-link" onClick={() => selectView('live')}>
                          切到过程实况
                        </button>
                      )}
                    </div>
                  ) : r.status === 'pending_confirm' ? (
                    <div className="consult-round-note">等待用户确认放行…</div>
                  ) : r.status === 'rejected' ? (
                    <div className="consult-round-note">用户已跳过本轮咨询。</div>
                  ) : r.status === 'cancelled' ? (
                    <div className="consult-round-note">{r.error || '本轮咨询已中止。'}</div>
                  ) : (
                    <div className="consult-round-error">{r.error || '本轮咨询失败。'}</div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
