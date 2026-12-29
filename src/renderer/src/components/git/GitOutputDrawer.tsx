import { useState } from 'react'
import { ChevronDown, ChevronUp, CircleCheck, CircleX, Terminal } from 'lucide-react'
import { sanitizeGitOutput, type GitOpLogEntry, type GitOpLogRefChange, type GitOutputEntry } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { useSplitSize } from './useSplitSizes'

interface Props {
  entries: GitOutputEntry[]
  open: boolean
  onToggle: () => void
  onBackups: () => void
  ops?: GitOpLogEntry[]
  onUndo?: (entry: GitOpLogEntry) => void
  undoingId?: string
  undoDisabled?: boolean
}

function formatOpTime(ts: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '--:--:--'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function shortRefName(ref: string): string {
  return ref.startsWith('refs/') ? ref.slice(5) : ref
}

function shortSha(sha: string): string {
  return sha.slice(0, 7)
}

function snapshotShortSha(entry: GitOpLogEntry): string {
  if (!entry.snapshotRef) return ''
  const deletedBefore = entry.refs.find(change => !change.after && change.before)?.before
  const candidate = deletedBefore || entry.headBefore || entry.refs.find(change => change.before)?.before || entry.snapshotRef.split('/').pop() || ''
  return shortSha(candidate)
}

function RefSummary({ change, extraCount, snapshotRef, snapshotSha, isUndone }: {
  change: GitOpLogRefChange
  extraCount: number
  snapshotRef?: string
  snapshotSha: string
  isUndone: boolean
}) {
  return <>
    <span className="gw-mono">{shortRefName(change.ref)}</span>
    {change.before && <>
      <span className="gw-mono gw-oplog-sha">{shortSha(change.before)}</span>
      <span className="gw-oplog-arrow" aria-hidden="true">→</span>
    </>}
    {change.after
      ? <span className={`gw-mono gw-oplog-sha${isUndone ? '' : ' is-after'}`}>{shortSha(change.after)}</span>
      : <span className="gw-oplog-bad">已删除</span>}
    {extraCount > 0 && <span className="gw-oplog-pill">+{extraCount} 个引用</span>}
    {snapshotRef && <span className="gw-oplog-pill" title={`快照引用：${snapshotRef}`}>快照 {snapshotSha}</span>}
  </>
}

function Command({ entry, latest = false }: { entry: GitOutputEntry; latest?: boolean }) {
  const errorDot = latest && !entry.ok
  return <><span className={errorDot ? 'gw-dot-err' : entry.ok ? 'gw-good' : 'gw-danger'} role="img" aria-label={entry.ok ? '成功' : '失败'}>{!errorDot && (entry.ok ? <CircleCheck size={13} aria-hidden="true" /> : <CircleX size={13} aria-hidden="true" />)}</span>
    <code className="gw-clip">{sanitizeGitOutput(entry.cmd)}</code><span className="gw-end">{entry.durationMs} ms</span></>
}

function outputText(entry: GitOutputEntry) {
  return `${sanitizeGitOutput(entry.cmd)} · exit ${entry.code ?? '—'}\nstdout: ${sanitizeGitOutput(entry.stdout)}\nstderr: ${sanitizeGitOutput(entry.stderr)}${entry.backupPath ? `\n备份：${sanitizeGitOutput(entry.backupPath)}` : ''}`
}

async function copyOutput(entry: GitOutputEntry) {
  try { await navigator.clipboard.writeText(outputText(entry)); ui.toast.success('输出已复制') }
  catch { ui.toast.error('复制失败') }
}

export function GitOutputDrawer({ entries, open, onToggle, onBackups, ops, onUndo, undoingId, undoDisabled }: Props) {
  const Chevron = open ? ChevronDown : ChevronUp
  const output = useSplitSize('output')
  const [onlyUndoable, setOnlyUndoable] = useState(false)
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const latest = entries[0]
  const hasOps = Boolean(ops?.length)
  const undoableCount = ops ? ops.filter(entry => entry.undoable && !entry.undone).length : 0
  const visibleOps = ops ? (onlyUndoable ? ops.filter(entry => entry.undoable && !entry.undone) : ops) : []

  const toggleExpand = (id: string) => {
    setExpandedIds(previous => ({ ...previous, [id]: !previous[id] }))
  }
  // 默认静默：无显式操作记录且未手动展开抽屉时，不占底部空间，消除“后台指令一直在跑”的焦虑感
  if (!open && !latest) return null
  return <section className="gw-output" style={open ? { height: output.size } : undefined}>
    {open && <div {...output.splitter} />}
    <div className="gw-output-bar">
      <button className="gw-path" aria-expanded={open} onClick={onToggle}><Terminal size={14} /> 命令日志
        {latest ? <Command entry={latest} latest /> : <span>暂无操作记录（后台状态检查已静默）</span>}<Chevron size={14} />
      </button>
      <button type="button" className="gw-btn gw-btn-sm gw-output-copy" aria-label="复制最新输出" disabled={!latest} onClick={() => { if (latest) void copyOutput(latest) }}>复制日志</button>
      {open && <button type="button" className="gw-btn gw-btn-sm" onClick={onBackups}>打开备份补丁目录</button>}
    </div>
    {open && <div className="gw-scroll">
      {hasOps && <div className="gw-oplog-sec">
        <div className="gw-oplog-head">
          <b>操作记录</b>
          <span>可撤销 {undoableCount}</span>
          <span className="gw-faint">· 最多保留 200 条</span>
          <label className="gw-oplog-filter">
            <input type="checkbox" checked={onlyUndoable} onChange={event => setOnlyUndoable(event.target.checked)} />
            只看可撤销
          </label>
        </div>
        <div className="gw-oplog-list" role="list" aria-label="操作记录">
          {!visibleOps.length && <div className="gw-oplog-empty">当前没有可撤销的操作</div>}
          {visibleOps.map(entry => {
            const isUndone = Boolean(entry.undone)
            const isFailed = !entry.ok
            const isUndoing = undoingId === entry.id
            const canUndo = entry.undoable && !isUndone
            const hasDetails = entry.refs.length > 0
            const expanded = hasDetails && Boolean(expandedIds[entry.id])
            const firstRef = entry.refs[0]
            const extraCount = Math.max(0, entry.refs.length - 1)
            const snapSha = snapshotShortSha(entry)
            const blockedText = isFailed
              ? (entry.undoBlocked || '操作未成功，无需撤销')
              : (entry.undoBlocked || '不可撤销')

            const mainContent = <>
              <time>{formatOpTime(entry.ts)}</time>
              <span className="gw-oplog-sum" title={entry.summary}>{entry.summary}</span>
              <span className="gw-oplog-refs">
                {canUndo || isUndone ? (
                  firstRef ? <RefSummary change={firstRef} extraCount={extraCount} snapshotRef={entry.snapshotRef} snapshotSha={snapSha} isUndone={isUndone} />
                    : (entry.snapshotRef && <span className="gw-oplog-pill" title={`快照引用：${entry.snapshotRef}`}>快照 {snapSha}</span>)
                ) : (
                  <>
                    <span className="gw-faint">{blockedText}</span>
                    {firstRef
                      ? <RefSummary change={firstRef} extraCount={extraCount} snapshotRef={entry.snapshotRef} snapshotSha={snapSha} isUndone={false} />
                      : (entry.snapshotRef && <span className="gw-oplog-pill" title={`快照引用：${entry.snapshotRef}`}>快照 {snapSha}</span>)}
                  </>
                )}
              </span>
            </>

            return <div
              key={entry.id}
              className={`gw-oplog-row${isUndone ? ' is-undone' : ''}${isFailed ? ' is-failed' : ''}`}
              role="listitem"
              aria-disabled={!canUndo && !isUndone ? true : undefined}
            >
              {hasDetails
                ? <button type="button" className="gw-oplog-main" aria-expanded={expanded} onClick={() => toggleExpand(entry.id)}>{mainContent}</button>
                : <div className="gw-oplog-main">{mainContent}</div>}
              <span className="gw-oplog-act">
                {isUndone
                  ? <span className="gw-oplog-pill is-undo">已撤销 {formatOpTime(entry.undone!)}</span>
                  : canUndo
                    ? <button type="button" className="gw-btn gw-btn-sm gw-oplog-undo" disabled={Boolean(undoDisabled || undoingId)} onClick={() => onUndo?.(entry)}>{isUndoing ? '撤销中…' : '撤销'}</button>
                    : null}
              </span>
              {expanded && <div className="gw-oplog-details">
                <table aria-label="引用变化">
                  <tbody>
                    {entry.refs.map(change => <tr key={change.ref} className={!change.after ? 'is-bad' : undefined}>
                      <td className="gw-mono">{change.ref}</td>
                      <td className="gw-mono gw-oplog-sha">{change.before ? shortSha(change.before) : '—'}</td>
                      <td className="gw-faint">→</td>
                      {change.after
                        ? <td className={`gw-mono gw-oplog-sha${isUndone ? '' : ' is-after'}`}>{shortSha(change.after)}</td>
                        : <td className="gw-oplog-bad">已删除</td>}
                    </tr>)}
                  </tbody>
                </table>
              </div>}
            </div>
          })}
        </div>
        <div className="gw-oplog-cmdhead">命令日志</div>
      </div>}
      {!entries.length && <div className="gw-empty">{hasOps ? '暂无命令日志 · 提交、拉取、推送等显式命令会记录在这里。' : '暂无操作记录 · 提交、拉取、推送、切换分支等显式操作会记录在这里，后台状态刷新默认静默。'}</div>}
      {entries.map(entry => <details key={entry.id}>
        <summary className="gw-row"><time>{new Date(entry.ts).toLocaleTimeString()}</time><Command entry={entry} /></summary>
        <div className="gw-row gw-output-detail-actions"><button type="button" className="gw-btn gw-btn-sm gw-end" aria-label="复制此条输出" onClick={() => void copyOutput(entry)}>复制</button></div>
        <pre>{outputText(entry)}</pre>
      </details>)}
    </div>}
  </section>
}
