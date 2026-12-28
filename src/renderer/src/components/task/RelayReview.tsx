import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Files, MessagesSquare, X } from 'lucide-react'
import type { RelayReviewApi, RelayReviewOverview } from '../../../../shared/relay-review'
import { bridge } from '../../api'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { RelayDiscussionPanel } from './RelayDiscussionPanel'
import { RelayArtifactsPanel } from './RelayArtifactsPanel'
import './relay-review.css'

export type RelayReviewView = '阶段成果' | '旁路提问'

export function hasRelayReviewCapability(): boolean {
  return Boolean(bridge?.relayReview)
}

type Props = { taskId: string; onSent: () => void }
export function RelayReview({ taskId, onSent }: Props) {
  const [view, setView] = useState<RelayReviewView>()
  const api = bridge?.relayReview
  return <div className="relay-review-links">
    {api ? <>
      <button type="button" onClick={() => setView('阶段成果')}><Files size={14} aria-hidden="true" />阶段成果</button>
      <button type="button" onClick={() => setView('旁路提问')}><MessagesSquare size={14} aria-hidden="true" />旁路提问</button>
      {view && <RelayReviewModal taskId={taskId} view={view} onSent={onSent} onClose={() => setView(undefined)} />}
    </> : <small>请更新并重启客户端以查看阶段成果和旁路提问。</small>}
  </div>
}

export function RelayReviewModal({ taskId, view, onSent, onClose }: Props & { view: RelayReviewView; onClose: () => void }) {
  const api = bridge?.relayReview
  if (!api) return null
  return createPortal(
    <ReviewDialog key={`${taskId}:${view}`} api={api} taskId={taskId} view={view} onSent={onSent} onClose={onClose} />,
    document.body
  )
}

function ReviewDialog({ api, taskId, view, onClose, onSent }: Props & { api: RelayReviewApi; view: RelayReviewView; onClose: () => void }) {
  const ref = useInteractionLayer<HTMLDivElement>({ open: true, kind: 'modal', name: 'relay-review', trap: true, onClose })
  const [overview, setOverview] = useState<RelayReviewOverview>()
  const [selected, setSelected] = useState('')
  const [attempt, refresh] = useState(0)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    setError('')
    void api.overview(taskId).then(result => {
      if (!active) return
      if (result.ok && result.value.taskId === taskId) setOverview(result.value)
      else setError(result.ok ? '任务已变化' : result.error)
    }).catch(() => { if (active) setError('加载阶段失败，请重试') })
    return () => { active = false }
  }, [api, taskId, attempt])
  const stage = overview?.stages.find(s => s.stageTaskId === (selected || overview.currentStageTaskId))
  const Panel = view === '阶段成果' ? RelayArtifactsPanel : RelayDiscussionPanel
  return <div className="overlay" ref={ref} onClick={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="dialog relay-review-dialog" role="dialog" aria-modal="true" aria-label={view}>
      <header>
        <b>{view}</b>
        {stage && <select aria-label="选择施工阶段" value={stage.stageTaskId} onChange={e => setSelected(e.target.value)}>
          {overview?.stages.map(s => <option key={s.stageTaskId} value={s.stageTaskId}>第 {s.stage} 阶段 · {s.title}</option>)}
        </select>}
        <button type="button" aria-label="关闭" onClick={onClose}><X size={16} /></button>
      </header>
      <div className="relay-review-body">
        {error ? <div role="alert">{error} <button type="button" onClick={() => refresh(n => n + 1)}>重试</button></div>
          : overview && stage ? <Panel key={stage.stageTaskId} api={api} overview={overview} stage={stage}
              onOverview={setOverview} onSent={onSent} />
          : <p role="status">{overview ? '暂无可查看的施工阶段' : '正在读取施工档案…'}</p>}
      </div>
    </div>
  </div>
}
