import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, ExternalLink } from 'lucide-react'
import type { GitConflictMarker, GitConflictVersionsData, GitUiDiffData, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { GitDiffViewer } from './GitDiffViewer'

const VERSION_FETCH_LIMIT = 20
const VERSION_TEXT_LIMIT = 200_000
/** 超过该长度的文本退回纯文本渲染，避免逐行 span 拖慢渲染。 */
const VERSION_MARK_LIMIT = 20_000

export interface ConflictSideSummary {
  oursLabel?: string
  theirsLabel?: string
}

/** 按多重集合差集标出「对方没有的行」，近似原型里高亮冲突行的展示。 */
function markOtherLines(text: string, other: string): Set<number> {
  const counts = new Map<string, number>()
  for (const line of other.split('\n')) counts.set(line, (counts.get(line) ?? 0) + 1)
  const marked = new Set<number>()
  text.split('\n').forEach((line, index) => {
    const left = counts.get(line) ?? 0
    if (left === 0) marked.add(index)
    else counts.set(line, left - 1)
  })
  return marked
}

/** 列表行的一句话结论；拿到真实双方标签后用标签替代「己方 / 对方」。 */
export function conflictSummary(code: string | undefined, labels?: ConflictSideSummary): string {
  const ours = labels?.oursLabel || '己方'
  const theirs = labels?.theirsLabel || '对方'
  if (code) {
    if (code === 'UU') return '双方都修改了'
    if (code === 'AA') return '双方都新增了'
    if (code === 'DD') return '双方都删除了'
    if (code[0] === 'D') return `${ours} 删除了，${theirs} 修改了`
    if (code[1] === 'D') return `${ours} 修改了，${theirs} 删除了`
  }
  return '双方都修改了'
}

function VersionText({ version, other }: { version: { text: string; truncated?: boolean }; other: string }) {
  const clipped = version.text.length > VERSION_TEXT_LIMIT ? version.text.slice(0, VERSION_TEXT_LIMIT) : version.text
  if (clipped.length > VERSION_MARK_LIMIT) return <pre className="gw-resolver-code">{clipped}</pre>
  const marked = markOtherLines(clipped, other)
  return <pre className="gw-resolver-code">{clipped.split('\n').map((line, index) => marked.has(index)
    ? <mark key={index}>{line}</mark>
    : <span key={index}>{line + '\n'}</span>)}</pre>
}

function VersionColumn({ title, hint, version, other, disabled, onAdopt }: {
  title: string
  hint: string
  version?: { exists: boolean; text?: string; binary?: boolean; truncated?: boolean }
  other: string
  disabled: boolean
  onAdopt: () => void
}) {
  const deleted = version ? !version.exists : false
  return <div className="gw-resolver-col">
    <div className="gw-resolver-cap">
      <b title={title}>{title}<span className="gw-resolver-cap-hint">{hint}</span></b>
      <button type="button" className="gw-btn gw-btn-sm" disabled={disabled || !version} title="用这一方的版本替换整个文件，并标记为已解决"
        onClick={onAdopt}>{deleted ? '接受删除' : '用这一版'}</button>
    </div>
    {!version ? <div className="gw-resolver-state">正在读取版本…</div>
      : !version.exists ? <div className="gw-resolver-state">这一方删除了此文件，接受后将从工作区删除该文件。</div>
      : version.binary ? <div className="gw-resolver-state">二进制文件，无法预览内容。</div>
      : version.text === undefined ? <div className="gw-resolver-state">无法预览内容，请打开文件查看。</div>
      : !version.text ? <div className="gw-resolver-state">这一版是空文件。</div>
      : <VersionText version={version as { text: string; truncated?: boolean }} other={other} />}
  </div>
}

export interface ConflictResolverProps {
  status: GitWorkbenchStatus
  files: string[]
  disabled: boolean
  /** 双方括注：合并时为「当前分支 / 要合入的」，变基时为「目标分支 / 正在重放」 */
  oursHint?: string
  theirsHint?: string
  onPreview: (file: string) => void
  onAdopt: (file: string, side: 'ours' | 'theirs') => void
  onMarkResolved: (file: string) => void
  onOpenFile: (file: string) => void
  fetchVersions: (file: string) => Promise<GitConflictVersionsData | undefined>
  fetchWorkingDiff: (file: string) => Promise<GitUiDiffData | undefined>
}

/**
 * 冲突解决区：左侧冲突文件列表，右侧「双方版本 / 当前文件」对照（视觉基准 docs/preview/git-conflict-v7.html）。
 * 版本数据由 fetchVersions 注入（ConflictBanner 侧确认 api.conflictVersions 存在），选边操作经确认后由 banner 执行。
 */
export function ConflictResolver({ status, files, disabled, oursHint = '（当前所在）', theirsHint = '（要合入的）', onPreview, onAdopt, onMarkResolved, onOpenFile, fetchVersions, fetchWorkingDiff }: ConflictResolverProps) {
  const signature = files.join('\u0000')
  const [selected, setSelected] = useState(files[0] ?? '')
  const [tab, setTab] = useState<'versions' | 'current'>('versions')
  const [versions, setVersions] = useState<Record<string, GitConflictVersionsData>>({})
  const [failures, setFailures] = useState<Record<string, string>>({})
  const [workingDiff, setWorkingDiff] = useState<{ key: string; data?: GitUiDiffData; error?: string }>()
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  useEffect(() => {
    if (!files.includes(selectedRef.current)) setSelected(files[0] ?? '')
  }, [signature, files])
  useEffect(() => {
    setVersions({})
    setFailures({})
  }, [status.dir, signature, status.headSha])
  // 批量预取前 20 个冲突文件的双方版本，供列表结论与详情对照使用
  useEffect(() => {
    let valid = true
    void (async () => {
      for (const file of files.slice(0, VERSION_FETCH_LIMIT)) {
        const data = await fetchVersions(file).catch(() => undefined)
        if (!valid) return
        if (data) setVersions(previous => ({ ...previous, [file]: data }))
        else setFailures(previous => ({ ...previous, [file]: '无法读取冲突版本' }))
      }
    })()
    return () => { valid = false }
  }, [files, fetchVersions, status.dir, signature, status.headSha])
  // 选中文件缺数据时补拉（超出预取上限或首次失败后重试）
  useEffect(() => {
    if (!selected || versions[selected] || failures[selected]) return
    let valid = true
    void fetchVersions(selected).then(data => {
      if (!valid) return
      if (data) setVersions(previous => ({ ...previous, [selected]: data }))
      else setFailures(previous => ({ ...previous, [selected]: '无法读取冲突版本' }))
    })
    return () => { valid = false }
  }, [selected, versions, failures, fetchVersions])
  // 「当前文件」页签：读取工作区当前内容的差异预览
  useEffect(() => {
    if (tab !== 'current' || !selected) return
    const key = `${status.dir}\u0000${status.headSha}\u0000${selected}`
    let valid = true
    void fetchWorkingDiff(selected).then(data => {
      if (valid) setWorkingDiff({ key, data })
    }).catch(error => {
      if (valid) setWorkingDiff({ key, error: String(error) })
    })
    return () => { valid = false }
  }, [tab, selected, fetchWorkingDiff, status.dir, status.headSha])

  const data = versions[selected]
  const codes = useMemo(() => {
    const map = new Map<string, string>()
    for (const entry of status.unstaged) if (entry.conflicted && entry.conflictCode) map.set(entry.path, entry.conflictCode)
    return map
  }, [status.unstaged])
  const summaryFor = (file: string) => {
    const item = versions[file]
    return conflictSummary(codes.get(file), item ? { oursLabel: item.oursLabel, theirsLabel: item.theirsLabel } : undefined)
  }
  const summary = summaryFor(selected)
  const expectedDiffKey = `${status.dir}\u0000${status.headSha}\u0000${selected}`
  const currentDiff = workingDiff && workingDiff.key === expectedDiffKey ? workingDiff : undefined
  return <div className="gw-resolver" data-testid="gw-conflict-resolver">
    <div className="gw-resolver-list" role="listbox" aria-label="冲突文件">
      {files.map(file => {
        const separator = file.lastIndexOf('/')
        const name = separator >= 0 ? file.slice(separator + 1) : file
        return <button key={file} type="button" role="option" aria-selected={file === selected} className="gw-resolver-file"
          title={file} onClick={() => { setSelected(file); onPreview(file) }}>
          <span className="gw-clip">{name}</span>
          <small>{summaryFor(file)}</small>
        </button>
      })}
    </div>
    <div className="gw-resolver-main">
      <div className="gw-resolver-tabs">
        <div className="gw-row gw-segmented" role="group" aria-label="冲突查看方式">
          <button type="button" className={`gw-btn gw-btn-sm${tab === 'versions' ? '' : ' gw-btn-ghost'}`} aria-pressed={tab === 'versions'}
            onClick={() => setTab('versions')}>双方版本</button>
          <button type="button" className={`gw-btn gw-btn-sm${tab === 'current' ? '' : ' gw-btn-ghost'}`} aria-pressed={tab === 'current'}
            onClick={() => setTab('current')}>当前文件</button>
        </div>
        <span className="gw-spacer" />
        <button type="button" className="gw-btn gw-btn-sm" disabled={disabled} title="用系统默认编辑器打开此文件" onClick={() => onOpenFile(selected)}><ExternalLink size={13} aria-hidden="true" />打开文件</button>
        <button type="button" className="gw-btn gw-btn-sm" disabled={disabled || !selected}
          title="如果已在此文件中改好冲突，点此加入暂存区并标记已解决" onClick={() => onMarkResolved(selected)}><Check size={13} aria-hidden="true" />标记已解决</button>
      </div>
      {tab === 'versions'
        ? data
          ? <div className="gw-resolver-cols">
            <VersionColumn title={data.oursLabel || '己方'} hint={oursHint} version={data.ours} other={data.theirs.text ?? ''} disabled={disabled}
              onAdopt={() => onAdopt(selected, 'ours')} />
            <VersionColumn title={data.theirsLabel || '对方'} hint={theirsHint} version={data.theirs} other={data.ours.text ?? ''} disabled={disabled}
              onAdopt={() => onAdopt(selected, 'theirs')} />
          </div>
          : <div className="gw-resolver-state" role="status">{failures[selected] || '正在读取双方版本…'}</div>
        : currentDiff?.error
          ? <div className="gw-resolver-state" role="alert">{currentDiff.error}</div>
          : <GitDiffViewer data={currentDiff?.data} hint={currentDiff?.data ? undefined : '正在读取当前文件内容…'} />
      }
      <div className="gw-resolver-note">「用这一版」会替换整个文件。你在这个文件里手动改过的内容会先备份。某一方删除了文件时，按钮显示「接受删除」。</div>
      {selected && tab === 'versions' && <div className="gw-dim">{selected}{summary && ` · ${summary}`}</div>}
    </div>
  </div>
}

/** 「内容仍有冲突标记」对话框：默认去处理，也可确认仍要继续（allowConflictMarkers）。 */
export function ConflictMarkerDialog({ request, onClose, onGo, onProceed }: {
  request: { files: GitConflictMarker[]; proceedLabel: string }
  onClose: () => void
  onGo: (file: string) => void
  onProceed: () => void
}) {
  const titleId = useId()
  const layerRef = useInteractionLayer<HTMLDivElement>({ open: true, onClose, kind: 'modal', name: 'git-conflict-markers', trap: true })
  return <div className="overlay" ref={layerRef} onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="dialog gw-marker-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <h2 id={titleId}>这些文件仍残留冲突标记</h2>
      <p className="hint">文件内容里仍能找到 &lt;&lt;&lt;&lt;&lt;&lt;&lt; 等冲突标记。建议先处理好再继续；确认无误也可以保留标记继续。</p>
      <ul className="gw-marker-list">
        {request.files.map(marker => <li key={marker.path}>
          <button type="button" className="gw-path" title={marker.path} onClick={() => onGo(marker.path)}>{marker.path}</button>
          {marker.line > 0 && <span className="gw-dim">第 {marker.line} 行</span>}
        </li>)}
      </ul>
      <div className="dialog-footer">
        <button className="btn gw-btn" type="button" onClick={onClose}>取消</button>
        <button className="btn gw-btn" type="button" onClick={onProceed}>{request.proceedLabel}</button>
        <button className="btn gw-btn primary gw-btn-primary" type="button" onClick={() => onGo(request.files[0].path)}>去处理</button>
      </div>
    </div>
  </div>
}
