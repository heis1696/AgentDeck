import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { Archive, ArrowLeftToLine, ArrowRightToLine, CircleCheck, CircleCheckBig, Copy, ExternalLink, EyeOff, FileDiff, FileMinus, FilePlus, FolderSearch, History, Minus, Plus, RotateCcw, ScanSearch, Search, Settings2, Sparkles, Split, X, ListMinus, ListPlus } from 'lucide-react'
import type { GitConflictMarker, GitStatusEntry, GitWorkbenchStatus } from '../../../../shared/git-ui'
import type { AgentInfo } from '../../api'
import { ui } from '../../ui/interaction-center'
import { AgentSelect, cancel, expectedRevision, sameRevision, showError, type GitActions, type GitFailure } from './controls'
import { ConflictMarkerDialog } from './ConflictResolver'
import { GitFileList, type GitFileListEntry } from './GitFileList'
import type { GitMenuItem } from './GitContextMenu'
import { absoluteGitFilePath, copyGitDiff, copyGitText, formatFileConfirmBody, gitFileName, revealGitFile } from './gitFileActions'
import { GitTooltip } from './GitTooltip'
import { useSplitSize } from './useSplitSizes'

export type WorkingFile = { file: string; scope: 'unstaged' | 'untracked' | 'staged' }

interface Props {
  status: GitWorkbenchStatus
  actions: GitActions
  selected?: WorkingFile
  onSelect: (file: WorkingFile) => void
  onFileHistory?: (path: string) => void
  onOpenBlame?: (path: string) => void
}

function ignorePattern(path: string): string {
  return `/${path.replace(/[\\*?\[\]]/g, '\\$&').replace(/ +$/, spaces => spaces.replace(/ /g, '\\ '))}`
}

export function WorkingTreePane(props: Props) {
  const { dir, detached, headSha, branch } = props.status
  return <WorkingTreeEditor key={JSON.stringify([dir, detached, detached ? headSha : branch])} {...props} />
}

function matchesPath(entry: GitStatusEntry, query: string) {
  return !query || [entry.path, entry.origPath].some(path => path?.toLowerCase().includes(query))
}

function WorkingTreeEditor({ status, actions, selected, onSelect, onFileHistory, onOpenBlame }: Props) {
  const { api, run, dispatch, choice } = actions
  const { size, splitter } = useSplitSize('commit')
  const stagedSplit = useSplitSize('staged')
  const merging = status.pendingMerge
  const [ordinaryMessage, setOrdinaryMessage] = useState('')
  const [mergeMessage, setMergeMessage] = useState<string>()
  const message = merging ? mergeMessage ?? merging.message : ordinaryMessage
  const setMessage = merging ? setMergeMessage : setOrdinaryMessage
  const [amendHead, setAmendHead] = useState<string>()
  const [draft, setDraft] = useState('')
  const [configFailure, setConfigFailure] = useState(false)
  const [markerRequest, setMarkerRequest] = useState<GitConflictMarker[]>()
  const [filter, setFilter] = useState('')
  const pane = useRef<HTMLDivElement>(null)
  const filterInput = useRef<HTMLInputElement>(null)
  const query = filter.trim().toLowerCase()
  const [pendingSelection, setPendingSelection] = useState<string[]>(() => selected && selected.scope !== 'staged' ? [selected.file] : [])
  const [stagedSelection, setStagedSelection] = useState<string[]>(() => selected?.scope === 'staged' ? [selected.file] : [])
  const activeDraft = useRef('')
  const previewKey = selected ? `${selected.scope}\0${selected.file}` : ''
  const lastPreview = useRef(previewKey)
  const previousStatus = useRef(status)
  const live = useRef<{ status: GitWorkbenchStatus; query: string; disabled: boolean } | null>(null)
  const disabled = actions.busy || status.ownership !== 'writable-main'
  const amend = !status.conflictKind && !status.unborn && amendHead === status.headSha
  const pending = useMemo(() => [...status.unstaged, ...status.untracked], [status.unstaged, status.untracked])
  const visiblePending = useMemo(() => pending.filter(entry => matchesPath(entry, query)), [pending, query])
  const visibleStaged = useMemo(() => status.staged.filter(entry => matchesPath(entry, query)), [status.staged, query])
  const hasChanges = !!(pending.length || status.staged.length)
  const autoStageMode = !status.conflictKind && status.staged.length === 0 && pending.length > 0 && !amend && !status.truncated && !status.conflictFiles.length
  // 合并提交只取暂存区内容（Git 已完整写入），状态列表截断只影响展示、不作提交闸门；未解冲突由 conflictFiles 与主进程 ls-files --unmerged 校验
  const canCommit = !disabled && !draft && !!message.trim() && !status.conflictFiles.length && (merging
    || (!status.conflictKind && (!!status.staged.length || amend || autoStageMode)))
  const head = { dir: status.dir, ...expectedRevision(status) }
  const gitAgent = choice.agents.find(agent => agent.id === 'ag_git') as AgentInfo | undefined
  const needsConfig = configFailure || !!(gitAgent?.backend && gitAgent.backend !== 'zcode' && !gitAgent.presetId?.trim())

  useLayoutEffect(() => {
    live.current = { status, query, disabled }
    return () => { live.current = null }
  }, [status, query, disabled])

  useLayoutEffect(() => () => {
    if (activeDraft.current) void api.cancelOp(activeDraft.current).catch(() => {})
    activeDraft.current = ''
  }, [api, status.dir, status.headSha, merging?.headSha])

  useLayoutEffect(() => {
    setMergeMessage(undefined)
    setAmendHead(undefined)
    setDraft('')
  }, [merging?.headSha])

  useEffect(() => { setConfigFailure(false) }, [gitAgent?.backend, gitAgent?.presetId])

  useLayoutEffect(() => {
    const refreshed = previousStatus.current !== status
    if (!sameRevision(previousStatus.current, status)) {
      setPendingSelection([])
      setStagedSelection([])
      setAmendHead(undefined)
      setDraft('')
    }
    previousStatus.current = status
    if (lastPreview.current === previewKey) return
    lastPreview.current = previewKey
    // A status refresh can move the parent preview to another file or index scope.
    if (refreshed || !selected) return
    if (selected.scope === 'staged') setStagedSelection([selected.file])
    else setPendingSelection([selected.file])
  }, [previewKey, selected?.file, selected?.scope, status])

  useLayoutEffect(() => {
    const keepVisible = (previous: string[], entries: GitStatusEntry[]) => {
      const present = new Set(entries.map(entry => entry.path))
      const next = previous.filter(path => present.has(path))
      return next.length === previous.length ? previous : next
    }
    setPendingSelection(previous => keepVisible(previous, visiblePending))
    setStagedSelection(previous => keepVisible(previous, visibleStaged))
  }, [visiblePending, visibleStaged, previewKey])

  function writeAllowed() {
    const current = live.current
    if (current && !current.disabled && current.status === status && current.query === query && !pane.current?.closest('[hidden]')) return true
    if (current) ui.toast.error('工作区状态或筛选已变化，请重新选择后操作')
    return false
  }

  function clearFilter() {
    setFilter('')
    filterInput.current?.focus()
  }

  async function generate() {
    if (activeDraft.current) return
    const opId = crypto.randomUUID()
    activeDraft.current = opId
    setDraft(opId)
    try {
      const result = await api.aiCommitMsg({ dir: status.dir, opId })
      if (activeDraft.current !== opId) return
      if (result.ok) {
        setConfigFailure(false)
        setMessage(result.data.message)
        if (result.data.usedFallbackUnstaged) ui.toast.info('草稿基于未暂存变更，提交前请核对暂存区')
      } else if (result.code !== 'cancelled') {
        if (result.code === 'unsupported' || result.code === 'not-found') setConfigFailure(true)
        ui.toast.error(result.error)
      }
    } catch (error) { if (activeDraft.current === opId) showError(error) }
    finally {
      if (activeDraft.current === opId) { activeDraft.current = ''; setDraft('') }
    }
  }

  async function submit(allowConflictMarkers = false) {
    if (!canCommit || !writeAllowed()) return
    if (!allowConflictMarkers && amend && !await actions.confirmIfActive('修正上次提交？', '将本次已暂存改动合并进最近一次本地提交。', '继续提交')) return
    if (!writeAllowed()) return
    // 提交时回传 stagedToken 确认提交的就是用户看到的内容；自动暂存路径的暂存区会变化，无法核对
    const stagedToken = !autoStageMode && status.stagedToken ? status.stagedToken : undefined
    const askMarkers = (failed: GitFailure) => {
      if (failed.markerFiles?.length) setMarkerRequest(failed.markerFiles)
    }
    if (autoStageMode) {
      const files = pending.map(entry => entry.path)
      let failure: GitFailure | undefined
      const result = await run(async () => {
        const staged = await api.stage({ ...head, files, ...(allowConflictMarkers ? { allowConflictMarkers: true } : {}) })
        if (!staged.ok) return staged
        return api.commit({ ...head, message, amend: false, ...(allowConflictMarkers ? { allowConflictMarkers: true } : {}) })
      }, { expectedStatus: status, label: `正在暂存全部 (${files.length} 个文件) 并提交…`, onFailure: failed => { failure = failed } })
      if (!result && failure) { askMarkers(failure); return }
      if (result && live.current) {
        setMessage(''); setAmendHead(undefined)
        ui.toast.success(`已自动暂存 ${files.length} 个文件并提交 ${result.shortSha} · ${result.summary}`)
      }
      return
    }
    let failure: GitFailure | undefined
    const result = await run(() => api.commit({ ...head, message, amend,
      ...(merging ? { expectedMergeHeadSha: merging.headSha } : {}),
      ...(stagedToken ? { expectedStagedToken: stagedToken } : {}),
      ...(allowConflictMarkers ? { allowConflictMarkers: true } : {}) }),
      { expectedStatus: status, label: merging ? '正在提交合并…' : amend ? '正在修正上次提交…' : '正在提交改动…', onFailure: failed => { failure = failed } })
    if (!result && failure) { askMarkers(failure); return }
    if (result && live.current) {
      if (!merging) setOrdinaryMessage('')
      setAmendHead(undefined)
      ui.toast.success(`已提交 ${result.shortSha} · ${result.summary}`)
    }
  }

  async function discard(files: string[], entries: GitStatusEntry[], index: boolean) {
    if (!files.length || entries.some(entry => entry.conflicted) || !writeAllowed()) return
    const untracked = !index && entries.some(entry => entry.untracked)
    const consequence = index ? '将同时丢弃所选文件的暂存区和工作区改动，新暂存但尚未提交的文件将移入回收站。'
      : untracked ? '已跟踪文件将恢复至暂存区版本，未跟踪文件将移入回收站（回收站不可用时直接删除）。'
        : '所选文件将恢复至暂存区版本，此操作无法撤销。'
    const displayFiles = index
      ? entries.map(entry => entry.origPath ? `${entry.origPath} → ${entry.path}` : entry.path)
      : files
    const title = index
      ? (displayFiles.length > 1 ? `丢弃 ${displayFiles.length} 个文件的全部改动？` : '丢弃全部改动？')
      : (displayFiles.length > 1 ? `丢弃 ${displayFiles.length} 个工作区文件的改动？` : '丢弃工作区改动？')
    if (!await actions.confirm(title, formatFileConfirmBody(consequence, displayFiles), displayFiles.length > 1 ? `丢弃 (${displayFiles.length})` : '丢弃')) return
    if (!writeAllowed()) return
    const result = await run(() => api.discard({ ...head, files, includeUntracked: untracked, ...(index ? { includeStaged: true } : {}) }), {
      expectedStatus: status, label: `正在丢弃 ${files.length} 个文件的改动…`
    })
    if (result) ui.toast.success('已丢弃选中文件的改动')
  }

  async function ignore(files: string[], patterns = files.map(ignorePattern)) {
    if (!files.length || !writeAllowed()) return
    if (files.some(file => /[\0\r\n]/.test(file))) { ui.toast.error('包含换行的文件名无法加入 .gitignore'); return }
    const result = await run(() => api.ignoreFile({ dir: status.dir, patterns }), { expectedStatus: status, label: '正在写入 .gitignore…' })
    if (result) ui.toast.success(`已将 ${result.added.length} 项加入 .gitignore`)
  }

  const copy = (files: string[]) => copyGitText(files.join('\n'), '相对路径')

  function table(entries: GitStatusEntry[], total: number, index: boolean) {
    const label = index ? '取消暂存' : '暂存'
    const Icon = index ? Minus : Plus
    const AllIcon = index ? ListMinus : ListPlus
    const entriesByPath = new Map(entries.map(entry => [entry.path, entry]))
    const currentSelection = (index ? stagedSelection : pendingSelection).filter(path => entriesByPath.has(path))
    const selectionHasConflict = currentSelection.some(path => entriesByPath.get(path)?.conflicted)
    function selectedEntries(paths: string[]) {
      return paths.map(path => entriesByPath.get(path)).filter(entry => entry !== undefined)
    }
    function operationPaths(selected: GitStatusEntry[]) {
      return [...new Set(selected.flatMap(entry => index && entry.origPath ? [entry.path, entry.origPath] : [entry.path]))]
    }
    async function change(paths: string[]) {
      const selected = selectedEntries(paths)
      const files = operationPaths(selected)
      if (!files.length || selected.some(entry => entry.conflicted) || !writeAllowed()) return
      // 单文件暂存/取消暂存后，把焦点移到相邻文件，方便连续处理（run 返回前已完成刷新）
      const focusIndex = paths.length === 1 ? entries.findIndex(entry => entry.path === paths[0]) : -1
      await run(() => index ? api.unstage({ ...head, files }) : api.stage({ ...head, files }), {
        refreshScope: 'index', expectedStatus: status, label: index ? `正在取消暂存 ${files.length} 个文件…` : `正在暂存 ${files.length} 个文件…`
      })
      if (focusIndex >= 0 && pane.current) {
        const nextPath = entries[focusIndex + 1]?.path ?? entries[focusIndex - 1]?.path
        if (nextPath) for (const row of pane.current.querySelectorAll<HTMLElement>('[role="option"][data-path]')) {
          if (row.getAttribute('data-path') === nextPath) { row.focus(); break }
        }
      }
    }
    function discardSelected(paths: string[]) {
      const selected = selectedEntries(paths)
      return discard(operationPaths(selected), selected, index)
    }
    async function stashSelected(paths: string[]) {
      const selected = selectedEntries(paths)
      const files = operationPaths(selected)
      if (!files.length || selected.some(entry => entry.conflicted) || !writeAllowed()) return
      const includeUntracked = selected.some(entry => entry.untracked)
      if (!await actions.confirmIfActive('贮藏选中文件？', formatFileConfirmBody('将所选文件的改动保存到贮藏并从工作区移除：', paths), '保存贮藏')) return
      if (!writeAllowed()) return
      const result = await run(() => api.stashOp({ ...head, op: 'save', files, includeUntracked }), {
        expectedStatus: status, label: `正在贮藏 ${files.length} 个文件…`
      })
      if (result) ui.toast.success(result.summary)
    }
    async function resolveSelected(paths: string[], side: 'ours' | 'theirs', markResolved: boolean) {
      const files = paths.filter(path => entriesByPath.get(path)?.conflicted)
      if (!files.length || !writeAllowed()) return
      const sideName = side === 'ours' ? '己方' : '对方'
      const rebaseHint = status.conflictKind === 'rebase' ? '（变基中己方为目标分支，对方为重放提交）' : ''
      if (!await actions.confirm(`采用${sideName}冲突版本？`, formatFileConfirmBody(`将覆盖所选冲突文件的工作区内容${markResolved ? '并标记已解决' : ''}${rebaseHint}：`, files), '采用版本')) return
      if (!writeAllowed()) return
      for (const file of files) {
        const current = live.current
        if (!current || current.query !== query || !sameRevision(current.status, status) || !current.status.conflictFiles.includes(file)) return
        const result = await run(() => api.conflictResolveSide({ dir: status.dir, file, side, markResolved }), {
          expectedStatus: status, label: `正在采用${sideName}冲突版本…`
        })
        if (!result) return
      }
      ui.toast.success(`已采用${sideName}版本${markResolved ? '并标记已解决' : ''}`)
    }
    const all = entries.map(entry => entry.path)
    const files: GitFileListEntry[] = entries.map(entry => ({ ...entry, status: entry.conflicted ? 'U' : index ? entry.staged : entry.untracked ? '?' : entry.unstaged }))
    const preview = (path: string) => {
      const entry = entriesByPath.get(path)
      if (!entry) return
      const scope = index ? 'staged' : entry.untracked ? 'untracked' : 'unstaged'
      lastPreview.current = `${scope}\0${path}`
      onSelect({ file: path, scope })
    }
    const menuItems = (paths: string[], path: string): GitMenuItem[] => {
      const selected = selectedEntries(paths)
      const conflictFiles = selected.filter(entry => entry.conflicted).map(entry => entry.path)
      const hasConflict = !!conflictFiles.length
      const name = gitFileName(path)
      const dot = name.lastIndexOf('.')
      const extension = dot > 0 && dot < name.length - 1 ? name.slice(dot) : ''
      const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : ''
      const scope = index ? 'staged' : entriesByPath.get(path)?.untracked ? 'untracked' : 'unstaged'
      const isDirEntry = path.endsWith('/')
      return [
        ...(hasConflict ? [
          { icon: ArrowLeftToLine, label: '采用己方版本', title: '保留当前分支的版本内容 (Ours)', disabled, action: () => void resolveSelected(paths, 'ours', false) },
          { icon: ArrowRightToLine, label: '采用对方版本', title: '采用传入分支的版本内容 (Theirs)', disabled, action: () => void resolveSelected(paths, 'theirs', false) },
          { icon: CircleCheck, label: '采用己方并标记已解决', title: '保留己方内容并加入暂存区', disabled, action: () => void resolveSelected(paths, 'ours', true) },
          { icon: CircleCheckBig, label: '采用对方并标记已解决', title: '采用对方内容并加入暂存区', disabled, action: () => void resolveSelected(paths, 'theirs', true) },
          { label: '让 Agent 智能解决冲突', ai: true, disabled, action: () => void dispatch({ action: 'resolve-conflict', files: conflictFiles, conflictKind: status.conflictKind }) },
          { divider: true as const }
        ] : []),
        { icon: index ? FileMinus : FilePlus, label: index ? '取消暂存' : '暂存选中项', title: index ? '移出暂存区，保留工作区修改 (Unstage)' : '加入暂存区准备提交 (Stage)', kbd: index ? 'U' : 'S', disabled: disabled || hasConflict, action: () => void change(paths) },
        { icon: Archive, label: '仅贮藏选中文件…', title: '只把选中的文件临时存进贮藏，不影响其他改动', disabled: disabled || hasConflict || typeof api.stashOp !== 'function', action: () => void stashSelected(paths) },
        { icon: RotateCcw, label: index ? '丢弃全部改动' : '丢弃改动（恢复工作区）', title: '不可撤销地还原改动（未跟踪文件移入回收站）', danger: true, disabled: disabled || hasConflict, action: () => void discardSelected(paths) },
        { divider: true },
        { icon: ExternalLink, label: '打开文件（默认程序）', title: isDirEntry ? '目录请使用「在资源管理器中定位」' : '使用系统默认软件打开此文件', disabled: typeof api.revealFile !== 'function' || isDirEntry, action: () => void revealGitFile(api, status.dir, path, true) },
        { icon: FolderSearch, label: '在资源管理器中定位', title: '在系统文件管理器中选中此项', disabled: typeof api.revealFile !== 'function', action: () => void revealGitFile(api, status.dir, path) },
        { icon: History, label: '查看此文件提交历史', title: isDirEntry ? '未跟踪目录暂无提交历史' : '在提交历史中筛选仅包含此文件的历史记录（追踪重命名 --follow）', disabled: !onFileHistory || isDirEntry, action: () => onFileHistory?.(path) },
        { icon: ScanSearch, label: '查看逐行追溯 (Blame)', title: isDirEntry ? '未跟踪目录不支持逐行追溯' : '查看此文件每一行的最后修改提交、作者与时间', disabled: !onOpenBlame || scope === 'untracked' || isDirEntry, action: () => onOpenBlame?.(path) },
        { divider: true },
        { icon: Copy, label: '复制相对路径', kbd: 'Ctrl+C', action: () => void copy(paths) },
        { icon: Copy, label: '复制绝对路径', action: () => void copyGitText(paths.map(file => absoluteGitFilePath(status.dir, file)).join('\n'), '绝对路径') },
        { icon: Copy, label: '复制文件名', action: () => void copyGitText(paths.map(gitFileName).join('\n'), '文件名') },
        { icon: FileDiff, label: '复制文件差异补丁', title: isDirEntry ? '未跟踪目录暂不支持直接复制补丁，暂存后可逐文件复制' : '复制当前文件的统一差异补丁文本 (Diff)', disabled: typeof api.diff !== 'function' || isDirEntry, action: () => void copyGitDiff(api, { dir: status.dir, file: path, scope }) },
        ...(!index ? [
          { divider: true as const },
          { icon: EyeOff, label: '加入 .gitignore', title: '让 Git 忽略所选文件路径', disabled: disabled || typeof api.ignoreFile !== 'function', action: () => void ignore(paths) },
          ...(extension ? [{ icon: EyeOff, label: `按扩展名忽略 (*${extension})`, disabled: disabled || typeof api.ignoreFile !== 'function', action: () => void ignore([path], [`*${ignorePattern(extension).slice(1)}`]) }] : []),
          ...(parent ? [{ icon: EyeOff, label: `按目录忽略 (${parent})`, disabled: disabled || typeof api.ignoreFile !== 'function', action: () => void ignore([path], [`${ignorePattern(parent.slice(0, -1))}/`]) }] : [])
        ] : []),
        { divider: true },
        { icon: ScanSearch, label: '让 Agent 审查选中文件', ai: true, disabled: actions.busy, action: () => void dispatch({ action: 'review-changes', files: paths }) },
        { icon: Split, label: '让 Agent 按逻辑拆提交', ai: true, disabled, action: () => { if (writeAllowed()) void dispatch({ action: 'split-commits', files: paths }) } }
      ]
    }
    const shortcut = (event: KeyboardEvent<HTMLDivElement>, paths: string[]) => {
      if (!disabled && !event.ctrlKey && !event.metaKey && !event.shiftKey && paths.length && !paths.some(path => entriesByPath.get(path)?.conflicted) && event.key.toLowerCase() === (index ? 'u' : 's')) {
        event.preventDefault()
        void change(paths)
      }
    }
    const allLabel = query ? `${label}筛选结果 (${all.length})` : `全部${label}`
    const compactEmptyStaged = index && entries.length === 0 && !query && pending.length > 0
    const sectionStyle = index
      ? (compactEmptyStaged ? { flex: 'none', minHeight: 0 } : undefined)
      : (status.staged.length === 0 && !query && pending.length > 0 ? { flex: 1, minHeight: 0 } : { height: `${stagedSplit.size}%`, flex: '0 0 auto' })
    return <div className={`gw-file-section${index ? '' : ' gw-changes-pending'}${compactEmptyStaged ? ' gw-file-section-compact' : ''}`}
      style={sectionStyle}>
      <div className="gw-sec-bar">
        <div className="gw-changes-section-title">
          <span className={`gw-sec-dot ${index ? 'staged' : 'unstaged'}`} aria-hidden="true" />
          <strong>{index ? '已暂存（待提交）' : '待暂存改动'}</strong>
          <span className="gw-sec-cnt">{query ? `${entries.length}/${total}` : total}</span>
          {!!currentSelection.length && <span className="gw-changes-selected-count">已选 {currentSelection.length} 项</span>}
        </div>
        <div className="gw-changes-section-actions">
          <button className="gw-btn gw-btn-sm gw-btn-ghost" disabled={disabled || !currentSelection.length || selectionHasConflict} onClick={() => void change(currentSelection)}><Icon size={13} aria-hidden="true" />{label}选中 ({currentSelection.length})</button>
          {!index && <button className="gw-btn gw-btn-sm gw-btn-ghost gw-btn-danger" disabled={disabled || !currentSelection.length || selectionHasConflict} onClick={() => void discardSelected(currentSelection)}><RotateCcw size={13} aria-hidden="true" />丢弃选中</button>}
          <button className="gw-btn gw-btn-sm gw-btn-ghost" disabled={disabled || !all.length || status.truncated || entries.some(entry => entry.conflicted)} onClick={() => void change(all)}><AllIcon size={13} aria-hidden="true" />{allLabel}</button>
        </div>
      </div>
      <GitFileList files={files} label={index ? '已暂存文件' : '未暂存和未跟踪文件'}
        emptyText={query ? '没有匹配的文件' : index ? (pending.length ? '无需手动暂存也可直接右侧提交全部 · 点上方文件「+」可只提交部分' : '尚无已暂存文件') : '没有待暂存改动'} busy={actions.busy}
        menuRevision={status} previewedPath={selected && (selected.scope === 'staged') === index ? selected.file : undefined}
        selectedPaths={currentSelection} onSelectionChange={index ? setStagedSelection : setPendingSelection}
        onPreview={preview} menuItems={menuItems} onCopy={paths => void copy(paths)} onShortcut={shortcut}
        rowActions={file => {
          const entry = entriesByPath.get(file.path)
          return <>
            <button className="gw-btn gw-btn-sm gw-btn-ghost" title={label} aria-label={`${label} ${file.path}`} disabled={disabled || entry?.conflicted} onClick={() => void change([file.path])}><Icon size={14} /></button>
            {!index && <button className="gw-btn gw-btn-sm gw-btn-ghost gw-btn-danger" title={entry?.untracked ? '移入回收站' : '丢弃改动'} aria-label={`丢弃 ${file.path}`} disabled={disabled || entry?.conflicted} onClick={() => void discardSelected([file.path])}><RotateCcw size={13} /></button>}
          </>
        }} />
    </div>
  }

  const layout = { '--gw-commit-width': `${size}px` } as CSSProperties
  const hiddenStaged = status.staged.length - visibleStaged.length
  const target = status.branch || status.headSha.slice(0, 8)
  return <div className="gw-pane gw-changes-pane" ref={pane}>
    <div className="gw-wt-wrap" style={layout}>
      <div className="gw-wt-files">
        <div className="gw-changes-filter">
          <Search size={15} aria-hidden="true" />
          <input ref={filterInput} className="gw-input" aria-label="筛选文件路径" placeholder="筛选文件路径…" value={filter}
            onChange={event => setFilter(event.target.value)} onKeyDown={event => {
              if (event.key !== 'Escape' || event.nativeEvent.isComposing || !filter) return
              event.preventDefault()
              event.stopPropagation()
              clearFilter()
            }} />
          {!!filter && <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="清空文件筛选" title="清空文件筛选 (Esc)" onClick={clearFilter}><X size={14} /></button>}
          {query && <span className="gw-changes-filter-count" role="status">匹配 {visiblePending.length + visibleStaged.length}/{pending.length + status.staged.length} 项</span>}
        </div>
        {status.truncated && <div className="gw-notice">状态列表已截断（至少 {status.totalEntries} 项），请逐文件操作。</div>}
        <div className="gw-changes-lists">
          {table(visiblePending, pending.length, false)}
          <div {...stagedSplit.splitter} />
          {table(visibleStaged, status.staged.length, true)}
        </div>
      </div>
      <div {...splitter} />
      <aside className="gw-wt-commit" aria-label="提交区">
        <div className="gw-row gw-changes-commit-head"><strong title={target}>提交到 <code>{target}</code></strong>
          <div className="gw-row gw-changes-commit-tools">
            {draft ? <button className="gw-btn gw-btn-sm" onClick={() => { activeDraft.current = ''; setDraft(''); void cancel(api, draft) }}>停止</button>
              : <GitTooltip title="AI 起草提交说明" desc="让 Git 助手分析当前改动并自动生成中文提交说明">
                <button className="gw-btn gw-btn-sm gw-btn-ai gw-btn-ghost" disabled={actions.busy || !hasChanges} onClick={() => void generate()}><Sparkles size={14} aria-hidden="true" />AI 起草</button>
              </GitTooltip>}
            <GitTooltip title="配置 Git 助手" desc="前往 Agent 管理页配置 Git 助手使用的模型预设">
              <button className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="配置 Git 助手" onClick={() => ui.navigate('agents')}><Settings2 size={14} /></button>
            </GitTooltip>
          </div>
        </div>
        {needsConfig && <div className="gw-notice" role="status">Git 助手尚未配置可用的 API 预设。
          <button className="gw-btn gw-btn-sm" onClick={() => ui.navigate('agents')}>前往 Agent 管理配置 Git 助手</button>
        </div>}
        {status.detached && <div className="gw-notice" role="status">当前不在任何分支上（分离 HEAD）。在这里提交，切换分支后不容易找回，建议先新建分支。
          <button className="gw-btn gw-btn-sm" disabled={disabled} onClick={() => actions.createBranch()}>新建分支</button>
        </div>}
        <div className="gw-commit-card">
          <textarea aria-label="提交说明" maxLength={16384} disabled={disabled || !!draft} placeholder={draft ? 'Git 助手正在起草…' : '输入提交说明…'} value={message}
            onChange={event => setMessage(event.target.value)} onKeyDown={event => {
              if (!disabled && event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); void submit() }
            }} />
        </div>
        {hiddenStaged > 0 && <p className="gw-changes-commit-note" role="status">提交包含全部暂存改动，其中 {hiddenStaged} 项被筛选隐藏。</p>}
        <div className="gw-row gw-changes-commit-footer">
          <GitTooltip title="修正上次提交 (Amend)" desc="把已暂存改动合并进最近一次本地提交，而非新建提交">
            <label title="将已暂存改动合并进最近一次本地提交"><input type="checkbox" disabled={disabled || status.unborn || !!status.conflictKind} checked={amend} onChange={event => setAmendHead(event.target.checked ? status.headSha : undefined)} /> 修正上次提交</label>
          </GitTooltip>
          <div className="gw-row gw-changes-submit">
            <kbd aria-hidden="true">Ctrl + Enter</kbd>
            <GitTooltip title={amend ? '修正上次提交' : autoStageMode ? '暂存全部改动并提交' : '提交到本地仓库'} desc={autoStageMode ? `自动暂存全部 ${pending.length} 个改动文件并写入本地提交历史` : '将已暂存的文件变更写入本地提交历史'}>
              <button className="gw-btn gw-btn-primary" aria-keyshortcuts="Control+Enter Meta+Enter" disabled={!canCommit} onClick={() => void submit()}>
                {merging ? '提交合并' : amend ? '修正提交' : status.staged.length > 0 ? `提交 (${status.staged.length} 个已暂存)` : autoStageMode ? `提交全部改动 (${pending.length})` : '暂无改动可提交'}
              </button>
            </GitTooltip>
          </div>
        </div>
        {(merging || !!status.conflictKind || !!status.conflictFiles.length) && <div className="gw-commit-hint" role="note">
          {merging && !status.conflictFiles.length
            ? (status.truncated ? '合并改动较多，状态列表已截断（仅显示部分文件）；提交合并仍会包含全部暂存改动，不会自动推送。' : '可修改合并说明。提交时只使用暂存区内容，不会自动推送。')
            : '当前存在未解决冲突，请先按上方指引处理冲突后再提交。'}
        </div>}
        <div className="gw-row gw-wrap gw-tools">
          <AgentSelect choice={choice} disabled={actions.busy} />
          <GitTooltip title="Agent 审查改动" desc="派发 Agent 检查当前改动的逻辑漏洞、边界问题与风格风险">
            <button className="gw-btn gw-btn-sm gw-btn-ai gw-btn-ghost" disabled={actions.busy || !hasChanges} onClick={() => void dispatch({ action: 'review-changes' })}><ScanSearch size={14} aria-hidden="true" />Agent 审查改动</button>
          </GitTooltip>
          <GitTooltip title="Agent 按逻辑拆提交" desc={query ? '清空筛选后可按整个工作区的改动拆分提交' : '让 Agent 将混在一起的改动按功能拆分为多次提交'}>
            <button className="gw-btn gw-btn-sm gw-btn-ai gw-btn-ghost" disabled={disabled || !hasChanges || !!query} onClick={() => { if (writeAllowed()) void dispatch({ action: 'split-commits' }) }}><Split size={14} aria-hidden="true" />Agent 按逻辑拆提交</button>
          </GitTooltip>
        </div>
      </aside>
    </div>
    {markerRequest && <ConflictMarkerDialog request={{ files: markerRequest, proceedLabel: merging ? '仍要提交合并' : '仍要提交' }}
      onClose={() => setMarkerRequest(undefined)}
      onGo={file => { setMarkerRequest(undefined); onSelect({ file, scope: 'unstaged' }) }}
      onProceed={() => { setMarkerRequest(undefined); void submit(true) }} />}
  </div>
}
