import { useEffect, useRef, useState } from 'react'
import { ArchiveRestore, LockKeyhole, RefreshCw, X } from 'lucide-react'
import type { GitWorkbenchStatus } from '../../../../shared/git-ui'
import type {
  DeliveryHistoryPreview, DeliveryHistoryResult, DeliveryRecoveryItem, HistoryEvidence, HistoryReason
} from '../../../../shared/git-ui/types-history'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import type { GitActions } from './controls'

const reasons: Record<HistoryReason, string> = {
  busy: '正在使用', ownership: '归属不明', protected: '受保护', dependency: '仍有依赖',
  uncommitted: '未提交', incomplete: '证据不足', unknown: '无法核实', stale: '版本变化',
  archive: '归档异常', cleanup: '清理失败'
}
const evidence: Record<HistoryEvidence, string> = {
  landed: '已提交', empty: '无增量', workspace: '未提交', partial: '部分合入',
  pending: '尚未合入', uncertain: '待核对', unknown: '未知'
}
const states = { pinned: '已固定', archived: '已归档', pooled: '已归池', removed: '已移除', retained: '已保留', failed: '处理失败' }
const outcomes = { pooled: '已归池', removed: '已移除', skipped: '已跳过', failed: '失败' }

function counts(rows: { reason?: HistoryReason }[]) {
  const tally = new Map<HistoryReason, number>()
  for (const { reason } of rows) if (reason) tally.set(reason, (tally.get(reason) ?? 0) + 1)
  return Array.from(tally, ([reason, n]) => reasons[reason] + ' ' + n).join(' · ')
}

type Batch = DeliveryHistoryResult['results'][number] & { name: string }
type Props = { status: GitWorkbenchStatus; actions: GitActions; onClose: () => void }

export function DeliveryHistoryDialog({ status, actions, onClose }: Props) {
  const { api } = actions
  const [data, setData] = useState<DeliveryHistoryPreview>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [archives, setArchives] = useState(false)
  const [selection, select] = useState<string[]>([])
  const [batch, setBatch] = useState<Batch[]>([])
  const [path, setPath] = useState('')
  const [saving, setSaving] = useState(false)
  const generation = useRef(0)
  const layer = useInteractionLayer<HTMLDivElement>({
    open: true, kind: 'modal', trap: true, name: 'git-delivery-history', onClose: () => { if (!saving) onClose() }
  })
  async function refresh() {
    const current = ++generation.current
    setLoading(true)
    setError('')
    select([])
    setData(undefined)
    try {
      const result = await api.previewDeliveryHistory!(status.repoDir)
      if (generation.current !== current) return
      if (result.ok) setData(result.data)
      else setError(result.error)
    } catch (err) {
      if (generation.current === current) setError(String(err))
    } finally {
      if (generation.current === current) setLoading(false)
    }
  }
  useEffect(() => {
    void refresh()
    return () => { generation.current++ }
  }, [status.repoDir])

  const eligible = data?.items.filter(item => item.action === 'release') ?? []
  const kept = data?.items.filter(item => item.action === 'retain') ?? []
  const disabled = actions.busy || saving || loading || status.ownership !== 'writable-main'
  const stale = data && (data.branch !== status.branch || data.headSha !== status.headSha)
  const ready = data?.recoveries.filter(row => row.version).length ?? 0
  const released = batch.filter(row => row.status === 'removed' || row.status === 'pooled').length
  async function submit(row?: DeliveryRecoveryItem) {
    if (!data || disabled || (!row && (stale || !selection.length))) return
    const current = generation.current
    setSaving(true)
    try {
      const confirmed = row
        ? await actions.confirm('恢复到新目录？', row.title + ' · ' + row.branch + '\n在系统临时目录中创建独立工作树，当前文件和分支保持不变。', '恢复到新目录')
        : await actions.confirm('整理选中的 ' + selection.length + ' 棵工作树？',
          '重新核对后，为每棵符合条件的工作树保存并验证归档，再归池或移除目录。保留来源分支。\n'
            + eligible.filter(item => selection.includes(item.version)).map(item => item.branch).join('\n'), '确认整理')
      if (!confirmed || generation.current !== current) return
      setError('')
      const onFailure = (failure: { error: string }) => setError(failure.error)
      if (row?.version && api.restoreDeliveryArchive) {
        const result = await actions.run(() => api.restoreDeliveryArchive!({
          dir: data.repoDir, taskId: row.taskId, version: row.version!, confirmed: true
        }), { label: '正在验证并恢复归档…', expectedStatus: status, onFailure })
        if (result) setPath(result.path)
      } else if (!row && api.organizeDeliveryHistory) {
        const result = await actions.run(() => api.organizeDeliveryHistory!({
          dir: data.repoDir, expectedHeadSha: data.headSha, expectedBranch: data.branch, versions: selection, confirmed: true
        }), { label: '正在复验并整理工作树…', expectedStatus: status, onFailure })
        if (result && generation.current === current) {
          setBatch(result.results.map(item => ({ ...item, name: eligible.find(e => e.version === item.version)?.branch ?? '' })))
          await refresh()
        }
      }
    } catch (err) { setError(String(err)) } finally { setSaving(false) }
  }

  return <div className="overlay" ref={layer}>
    <div className="dialog gw-dialog gw-wt-dialog gw-delivery-history" role="dialog" aria-modal="true" aria-label="历史整理与恢复">
      <div className="gw-dialog-head">
        <h2 className="gw-dialog-title"><ArchiveRestore size={17} />历史整理与恢复</h2>
        <button className="gw-btn gw-btn-sm gw-btn-ghost gw-end" disabled={saving || loading} onClick={() => void refresh()}><RefreshCw size={13} />重新预览</button>
        <button className="gw-btn gw-btn-sm gw-btn-ghost" disabled={saving} aria-label="关闭" onClick={onClose}><X size={16} /></button>
      </div>
      <div className="gw-tabs">
        <button className={archives ? 'gw-tab' : 'gw-tab active'} aria-pressed={!archives} onClick={() => setArchives(false)}>工作树 {data?.items.length}</button>
        <button className={archives ? 'gw-tab active' : 'gw-tab'} aria-pressed={archives} onClick={() => setArchives(true)}>归档与记录 {data?.recoveries.length}</button>
      </div>
      {loading && <p role="status">正在只读核对来源、目标和归档…</p>}
      {error && <p role="alert">{error}</p>}
      {stale && <p role="alert">目标已变化，请重新预览后再整理。</p>}
      {status.ownership !== 'writable-main' && <p>当前仅可预览，请在主仓库可写时操作。</p>}
      <div className="gw-history-list gw-scroll">
        {!archives && !!batch.length && <details open={released !== batch.length}>
          <summary>上次整理 · 成功 {released} · 跳过 {batch.filter(item => item.status === 'skipped').length} · 失败 {batch.filter(item => item.status === 'failed').length}</summary>
          <p>{counts(batch)}</p>
          {batch.map(item => <p key={item.version}>{item.name} · {outcomes[item.status]} · {item.detail}</p>)}
        </details>}
        {archives && path && <p role="status">已恢复到 <code>{path}</code></p>}
        {data && (archives ? <>
          <p>可恢复 {ready} 份 · 独立归档会恢复到新目录。{counts(data.recoveries)}</p>
          {!data.recoveries.length && <p>当前仓库还没有归档或清理记录。</p>}
          {data.recoveries.map((row, i) => <div key={row.version ?? i} className="gw-history-row">
            <div><strong>{row.title}</strong> · {states[row.status]}{row.dirty && ' · 含未提交内容'}
              <small>{row.branch} · {row.snapshotSha?.slice(0, 10)} {row.updatedAt ? new Date(row.updatedAt).toLocaleString() : ''}</small>
              {row.detail && <small>{row.detail}</small>}</div>
            {row.version && <button className="gw-btn gw-btn-sm" disabled={disabled || !api.restoreDeliveryArchive} onClick={() => void submit(row)}>恢复到新目录</button>}
          </div>)}
        </> : <>
          <p><b>{data.branch || '分离 HEAD'}</b> · {data.headSha.slice(0, 10)}　可整理 {eligible.length} · 保留 {kept.length}</p>
          {!!kept.length && <p>{counts(kept)}</p>}
          {!!eligible.length && <button className="gw-btn gw-btn-sm" disabled={disabled}
            onClick={() => select(selection.length ? [] : eligible.slice(0, 100).map(item => item.version))}>
            {selection.length ? '取消选择' : eligible.length > 100 ? '选择前 100 项' : '全选可整理项'}</button>}
          {!data.items.length && <p>没有待整理的工作树。可在「归档与记录」中恢复历史交付。</p>}
          {[...eligible, ...kept].map(item => <div key={item.version} className="gw-history-row">
            {item.action === 'retain' ? <LockKeyhole size={14} aria-label="保留" /> :
              <input type="checkbox" aria-label={'选择 ' + item.branch} checked={selection.includes(item.version)}
                disabled={disabled || (!selection.includes(item.version) && selection.length >= 100)}
                onChange={event => select(event.target.checked ? [...selection, item.version] : selection.filter(v => v !== item.version))} />}
            <div><strong>{item.title || item.branch || '未识别的工作树'}</strong> · {item.reason ? reasons[item.reason] : evidence[item.evidence]}
              <small>{item.branch} {item.path}</small><small>{item.detail}</small></div>
          </div>)}
        </>)}
      </div>
      {!archives && <div className="gw-dialog-foot">
        <span className="gw-dialog-sub">先验证归档，再释放目录。保留来源分支。</span>
        <button className="gw-btn gw-btn-primary" disabled={disabled || stale || !selection.length || !api.organizeDeliveryHistory}
          onClick={() => void submit()}>整理所选 {selection.length} 项</button>
      </div>}
    </div>
  </div>
}
