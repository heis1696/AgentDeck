import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ArrowLeftRight, Copy, ExternalLink, FolderSearch, ScanSearch, Sparkles, X } from 'lucide-react'
import type {
  GitCompareMode, GitCompareRefsData, GitRefsData, GitUiDiffRequest, GitWorkbenchStatus
} from '../../../../shared/git-ui'
import type { GitActions } from './controls'
import type { GitMenuItem } from './GitContextMenu'
import { GitFileList } from './GitFileList'
import { GitTooltip } from './GitTooltip'
import { absoluteGitFilePath, copyGitText, gitFileName, revealGitFile } from './gitFileActions'

interface Props {
  status: GitWorkbenchStatus
  refs: GitRefsData
  actions: GitActions
  initialBaseRef: string
  initialTargetRef: string
  initialMode?: GitCompareMode
  onClose: () => void
  onPreview: (request?: GitUiDiffRequest) => void
  onOpenBlame?: (file: string, ref?: string) => void
}

export function GitComparePane({
  status, refs, actions, initialBaseRef, initialTargetRef, initialMode = 'three-dot', onClose, onPreview, onOpenBlame
}: Props) {
  const { api } = actions
  const listId = useId()
  const [baseRef, setBaseRef] = useState(initialBaseRef)
  const [targetRef, setTargetRef] = useState(initialTargetRef)
  const [mode, setMode] = useState<GitCompareMode>(initialMode)
  const [fileQuery, setFileQuery] = useState('')
  const [selectedFile, setSelectedFile] = useState('')
  const [state, setState] = useState<{ loading: boolean; data?: GitCompareRefsData; error?: string; retryable?: boolean }>({ loading: false })
  const [retryNonce, setRetryNonce] = useState(0)
  const sequence = useRef(0)
  const previewRef = useRef(onPreview)
  const openedDirRef = useRef(status.dir)
  previewRef.current = onPreview

  useEffect(() => { setBaseRef(initialBaseRef) }, [initialBaseRef])
  useEffect(() => { setTargetRef(initialTargetRef) }, [initialTargetRef])
  useEffect(() => { setMode(initialMode) }, [initialMode])

  // 切换仓库后 initial 引用仍是旧仓库的分支/哈希，直接对比会拿旧引用请求新仓库，
  // 产生过期预览甚至错误差异；重置为新仓库的当前分支并清掉旧结果与预览，让用户重新选择。
  useEffect(() => {
    if (openedDirRef.current === status.dir) return
    openedDirRef.current = status.dir
    const fallbackBase = status.branch || (status.headSha ? status.headSha.slice(0, 8) : '')
    const fallbackTarget = refs.localBranches.find(branch => branch.name !== fallbackBase)?.name || ''
    setState({ loading: false })
    setSelectedFile('')
    setFileQuery('')
    previewRef.current(undefined)
    setBaseRef(fallbackBase)
    setTargetRef(fallbackTarget)
    setMode('three-dot')
  }, [status.dir, status.branch, status.headSha, refs.localBranches])

  const refOptions = useMemo(() => {
    const names = new Set<string>()
    if (status.branch) names.add(status.branch)
    if (status.headSha) names.add(status.headSha.slice(0, 8))
    for (const branch of refs.localBranches) names.add(branch.name)
    for (const remote of refs.remoteBranches) names.add(remote.name)
    for (const tag of refs.tags) names.add(tag.name)
    if (baseRef.trim()) names.add(baseRef.trim())
    if (targetRef.trim()) names.add(targetRef.trim())
    return [...names]
  }, [status.branch, status.headSha, refs, baseRef, targetRef])

  useEffect(() => {
    const left = baseRef.trim()
    const right = targetRef.trim()
    const id = ++sequence.current
    if (!left || !right) {
      setState({ loading: false, error: '请选择或输入两个有效的分支、标签或提交哈希' })
      previewRef.current(undefined)
      return
    }
    if (typeof api.compareRefs !== 'function') {
      setState({ loading: false, error: '当前版本不支持双引用对比' })
      previewRef.current(undefined)
      return
    }
    setState({ loading: true })
    const timer = window.setTimeout(() => {
      void api.compareRefs!({ dir: status.dir, baseRef: left, targetRef: right, mode }).then(result => {
        if (id !== sequence.current) return
        if (!result.ok) {
          setState({ loading: false, error: result.error, retryable: true })
          previewRef.current(undefined)
          return
        }
        setState({ loading: false, data: result.data })
        const first = result.data.files[0]?.path || ''
        setSelectedFile(first)
        previewRef.current(first ? {
          dir: status.dir,
          scope: 'range',
          file: first,
          baseRef: result.data.baseSha,
          targetRef: result.data.targetSha,
          compareMode: result.data.effectiveMode
        } : undefined)
      }).catch(error => {
        if (id === sequence.current) {
          setState({ loading: false, error: String(error), retryable: true })
          previewRef.current(undefined)
        }
      })
    }, 120)
    return () => { window.clearTimeout(timer); sequence.current++ }
  }, [api, status.dir, baseRef, targetRef, mode, retryNonce])

  const filteredFiles = useMemo(() => {
    const files = state.data?.files ?? []
    const needle = fileQuery.trim().toLowerCase()
    if (!needle) return files
    return files.filter(file =>
      file.path.toLowerCase().includes(needle) || (file.origPath && file.origPath.toLowerCase().includes(needle))
    )
  }, [state.data?.files, fileQuery])

  function swapRefs() {
    setBaseRef(targetRef)
    setTargetRef(baseRef)
  }

  function previewFile(file: string) {
    setSelectedFile(file)
    const data = state.data
    if (!data) return
    onPreview({
      dir: status.dir,
      scope: 'range',
      file,
      baseRef: data.baseSha,
      targetRef: data.targetSha,
      compareMode: data.effectiveMode
    })
  }

  function summarizeCompare(files?: string[]) {
    const data = state.data
    if (!data) return
    void actions.dispatch({
      action: 'summarize-compare',
      sourceBranch: data.baseRef,
      targetBranch: data.targetRef,
      compareMode: data.effectiveMode,
      ...(files?.length ? { files } : {})
    })
  }

  function fileMenu(paths: string[], path: string): GitMenuItem[] {
    const data = state.data
    const files = paths.length ? paths : [path]
    return [
      { icon: ScanSearch, label: '查看目标版本逐行追溯 (Blame)', title: `在目标引用 ${data?.targetRef || ''} 上追溯此文件每行修改来源`, disabled: !onOpenBlame || !data, action: () => { if (data) onOpenBlame?.(path, data.targetSha) } },
      { divider: true },
      { icon: ExternalLink, label: '打开文件（默认程序）', disabled: typeof api.revealFile !== 'function', action: () => void revealGitFile(api, status.dir, path, true) },
      { icon: FolderSearch, label: '在资源管理器中定位', disabled: typeof api.revealFile !== 'function', action: () => void revealGitFile(api, status.dir, path) },
      { divider: true },
      { icon: Copy, label: '复制相对路径', kbd: 'Ctrl+C', action: () => void copyGitText(files.join('\n'), '相对路径') },
      { icon: Copy, label: '复制绝对路径', action: () => void copyGitText(files.map(file => absoluteGitFilePath(status.dir, file)).join('\n'), '绝对路径') },
      { icon: Copy, label: '复制文件名', action: () => void copyGitText(files.map(gitFileName).join('\n'), '文件名') },
      { divider: true },
      { label: '让 Agent 总结选中文件对比', ai: true, disabled: actions.busy || !data, action: () => summarizeCompare(files) }
    ]
  }

  const data = state.data

  return <div className="gw-pane gw-compare-pane" aria-label="双引用对比">
    <div className="gw-compare-bar">
      <span className="gw-badge">对比</span>
      <div className="gw-compare-ref">
        <span className="gw-compare-tag">基准</span>
        <GitTooltip title="对比基准 (Base)" desc="选择或输入作为基准的分支名、标签或提交哈希">
          <input className="gw-input gw-mono gw-compare-input" list={listId} aria-label="对比基准引用"
            placeholder="基准分支 / Commit SHA…" value={baseRef} onChange={event => setBaseRef(event.target.value)} />
        </GitTooltip>
      </div>
      <GitTooltip title="互换对比方向" desc="对调基准与目标引用，切换查看反向差异">
        <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost gw-compare-swap" aria-label="互换对比方向" onClick={swapRefs}><ArrowLeftRight size={14} /></button>
      </GitTooltip>
      <div className="gw-compare-ref">
        <span className="gw-compare-tag">目标</span>
        <GitTooltip title="对比目标 (Target)" desc="选择或输入要检视改动的目标分支名、标签或提交哈希">
          <input className="gw-input gw-mono gw-compare-input" list={listId} aria-label="对比目标引用"
            placeholder="目标分支 / Commit SHA…" value={targetRef} onChange={event => setTargetRef(event.target.value)} />
        </GitTooltip>
      </div>
      <datalist id={listId}>
        {refOptions.map(option => <option key={option} value={option} />)}
      </datalist>
      <div className="gw-segmented" role="group" aria-label="对比语义模式">
        <GitTooltip title="三点共同祖先对比 (base...target)" desc="仅显示目标分支从共同分叉点以来的改动，不受基准后续推进干扰">
          <button type="button" className="gw-btn gw-btn-sm" aria-pressed={mode === 'three-dot'} onClick={() => setMode('three-dot')}>三点 (…)</button>
        </GitTooltip>
        <GitTooltip title="两点直接快照对比 (base..target)" desc="直接对比两个提交或分支最终文件快照之间的全部差异">
          <button type="button" className="gw-btn gw-btn-sm" aria-pressed={mode === 'two-dot'} onClick={() => setMode('two-dot')}>两点 (..)</button>
        </GitTooltip>
      </div>
      <div className="gw-spacer" />
      <GitTooltip title="让 Agent 总结本次对比改动" desc="派发只读 Agent 总结这两个分支或提交之间的核心变更、影响范围与潜在风险">
        <button type="button" className="gw-btn gw-btn-sm gw-btn-ai" disabled={actions.busy || !data || !data.files.length}
          onClick={() => summarizeCompare()}><Sparkles size={13} />让 Agent 总结本次对比改动</button>
      </GitTooltip>
      <GitTooltip title="关闭对比面板" desc="退出双引用对比并返回当前工作台视图">
        <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="关闭对比" onClick={onClose}><X size={14} />关闭对比</button>
      </GitTooltip>
    </div>
    {data?.note && <div className="gw-notice" role="status">{data.note}</div>}
    <div className="gw-sec-bar">
      <span>改动文件</span>
      <span className="gw-sec-cnt">{data ? data.files.length : 0}</span>
      {data && <>
        <span className="gw-stat-mini">
          <span className="add">+{data.totalAdditions}</span>
          <span className="del">−{data.totalDeletions}</span>
        </span>
        <span className="gw-faint">目标领先 {data.aheadCount} · 基准领先 {data.behindCount}</span>
        {data.mergeBaseSha && <span className="gw-faint">共同祖先 <code className="gw-mono">{data.mergeBaseSha.slice(0, 7)}</code></span>}
        {data.truncatedFiles && <span className="gw-faint">（仅展示前 1000 个文件）</span>}
      </>}
      <div className="gw-spacer" />
      <input className="gw-input gw-compare-filter" type="search" aria-label="筛选对比文件" placeholder="筛选文件路径…"
        value={fileQuery} onChange={event => setFileQuery(event.target.value)} />
    </div>
    {state.loading ? <div className="gw-empty gw-log-state" role="status"><span className="gw-log-spin" aria-hidden="true" />正在计算差异文件清单…</div>
      : state.error ? <div className="gw-empty gw-log-state is-error" role="alert">
        {state.error}
        {state.retryable && <button className="gw-btn gw-btn-sm" onClick={() => setRetryNonce(value => value + 1)}>重试</button>}
      </div>
        : <GitFileList files={filteredFiles} label="对比改动文件" emptyText={fileQuery.trim() ? '没有匹配的改动文件' : '两处引用之间没有文件差异'}
          busy={actions.busy} selectedPaths={selectedFile ? [selectedFile] : []}
          onPreview={previewFile} menuItems={fileMenu} onCopy={paths => void copyGitText(paths.join('\n'), '相对路径')} />}
  </div>
}
