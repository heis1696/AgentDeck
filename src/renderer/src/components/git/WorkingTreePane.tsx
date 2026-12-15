import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Minus, Plus, RotateCcw, Settings2 } from 'lucide-react'
import type { GitStatusEntry, GitWorkbenchStatus } from '../../../../shared/git-ui'
import type { AgentInfo } from '../../api'
import { ui } from '../../ui/interaction-center'
import { AgentSelect, cancel, expectedRevision, showError, type GitActions } from './controls'
import { GitFileList, type GitFileListEntry } from './GitFileList'
import type { GitMenuItem } from './GitContextMenu'
import { absoluteGitFilePath, copyGitDiff, copyGitText, gitFileName, revealGitFile } from './gitFileActions'
import { useSplitSize } from './useSplitSizes'

export type WorkingFile = { file: string; scope: 'unstaged' | 'untracked' | 'staged' }

interface Props {
  status: GitWorkbenchStatus
  actions: GitActions
  selected?: WorkingFile
  onSelect: (file: WorkingFile) => void
  onFileHistory?: (path: string) => void
}

function ignorePattern(path: string): string {
  return `/${path.replace(/[\\*?\[\]]/g, '\\$&').replace(/ +$/, spaces => spaces.replace(/ /g, '\\ '))}`
}

export function WorkingTreePane({ status, actions, selected, onSelect, onFileHistory }: Props) {
  const { api, run, dispatch, choice } = actions
  const { size, splitter } = useSplitSize('commit')
  const stagedSplit = useSplitSize('staged')
  const [message, setMessage] = useState('')
  const [amend, setAmend] = useState(false)
  const [draft, setDraft] = useState('')
  const [configFailure, setConfigFailure] = useState(false)
  const [pendingSelection, setPendingSelection] = useState<string[]>(() => selected && selected.scope !== 'staged' ? [selected.file] : [])
  const [stagedSelection, setStagedSelection] = useState<string[]>(() => selected?.scope === 'staged' ? [selected.file] : [])
  const activeDraft = useRef('')
  const lastPreview = useRef('')
  const selectionDir = useRef(status.dir)
  const disabled = actions.busy || status.ownership !== 'writable-main'
  const pending = [...status.unstaged, ...status.untracked]
  const hasChanges = !!(pending.length || status.staged.length)
  const canCommit = !disabled && !draft && !!message.trim() && (!!status.staged.length || amend) && !status.conflictKind && !status.conflictFiles.length
  const head = { dir: status.dir, ...expectedRevision(status) }
  const gitAgent = choice.agents.find(agent => agent.id === 'ag_git') as AgentInfo | undefined
  const needsConfig = configFailure || !!(gitAgent?.backend && gitAgent.backend !== 'zcode' && !gitAgent.presetId?.trim())

  useEffect(() => () => {
    if (activeDraft.current) void api.cancelOp(activeDraft.current).catch(() => {})
    activeDraft.current = ''
  }, [api, status.dir])

  useEffect(() => { setConfigFailure(false) }, [gitAgent?.backend, gitAgent?.presetId])

  useEffect(() => {
    if (selectionDir.current === status.dir) return
    selectionDir.current = status.dir
    const currentPreview = selected ? `${selected.scope}\0${selected.file}` : ''
    if (lastPreview.current !== currentPreview) lastPreview.current = ''
    setPendingSelection([])
    setStagedSelection([])
    setMessage('')
    setAmend(false)
    setDraft('')
    setConfigFailure(false)
  }, [status.dir])

  useEffect(() => {
    if (!selected) return
    const key = `${selected.scope}\0${selected.file}`
    if (lastPreview.current === key) return
    lastPreview.current = key
    if (selected.scope === 'staged') setStagedSelection([selected.file])
    else setPendingSelection([selected.file])
  }, [selected?.file, selected?.scope, status.dir])

  useEffect(() => {
    const pendingPaths = new Set([...status.unstaged, ...status.untracked].map(entry => entry.path))
    const stagedPaths = new Set(status.staged.map(entry => entry.path))
    setPendingSelection(previous => {
      const next = previous.filter(path => pendingPaths.has(path))
      return next.length === previous.length ? previous : next
    })
    setStagedSelection(previous => {
      const next = previous.filter(path => stagedPaths.has(path))
      return next.length === previous.length ? previous : next
    })
  }, [status])

  async function generate() {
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

  async function submit() {
    if (!canCommit) return
    if (amend && !await actions.confirmIfActive('修改上次提交？', 'Amend 将改写上一次提交。', '继续提交')) return
    const result = await run(() => api.commit({ ...head, message, amend }))
    if (result) {
      setMessage(''); setAmend(false)
      ui.toast.success(`已提交 ${result.shortSha} · ${result.summary}`)
    }
  }

  async function discard(files: string[], entries: GitStatusEntry[], index: boolean) {
    if (disabled || !files.length || entries.some(entry => entry.conflicted)) return
    const untracked = !index && entries.some(entry => entry.untracked)
    const consequence = index ? '将同时丢弃所选文件的暂存区和工作区改动。新暂存但尚未提交的文件将移入回收站。'
      : untracked ? '已跟踪文件将恢复至暂存区版本，未跟踪文件将移入回收站；回收站不可用时将直接删除。'
        : '所选文件将恢复至暂存区版本。'
    const displayFiles = index
      ? entries.map(entry => entry.origPath ? `${entry.origPath} → ${entry.path}` : entry.path)
      : files
    if (!await actions.confirm(index ? '丢弃全部改动？' : '丢弃工作区改动？', `${consequence}\n${displayFiles.join('\n')}`, '丢弃')) return
    const result = await run(() => api.discard({ ...head, files, includeUntracked: untracked, ...(index ? { includeStaged: true } : {}) }))
    if (result) ui.toast.success('已丢弃选中文件的改动')
  }

  async function ignore(files: string[], patterns = files.map(ignorePattern)) {
    if (disabled || !files.length) return
    if (files.some(file => /[\0\r\n]/.test(file))) { ui.toast.error('包含换行的文件名无法加入 .gitignore'); return }
    const result = await run(() => api.ignoreFile({ dir: status.dir, patterns }))
    if (result) ui.toast.success(`已将 ${result.added.length} 项加入 .gitignore`)
  }

  const copy = (files: string[]) => copyGitText(files.join('\n'), '相对路径')

  function table(entries: GitStatusEntry[], index: boolean) {
    const label = index ? '取消暂存' : '暂存'
    const Icon = index ? Minus : Plus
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
      if (disabled || !files.length || selected.some(entry => entry.conflicted)) return
      await run(() => index ? api.unstage({ ...head, files }) : api.stage({ ...head, files }))
    }
    function discardSelected(paths: string[]) {
      const selected = selectedEntries(paths)
      return discard(operationPaths(selected), selected, index)
    }
    async function stashSelected(paths: string[]) {
      const selected = selectedEntries(paths)
      const files = operationPaths(selected)
      if (disabled || !files.length || selected.some(entry => entry.conflicted)) return
      const includeUntracked = selected.some(entry => entry.untracked)
      if (!await actions.confirmIfActive('贮藏选中文件？', `将所选文件的改动保存到贮藏并从工作区移除：\n${paths.join('\n')}`, '保存贮藏')) return
      const result = await run(() => api.stashOp({ ...head, op: 'save', files, includeUntracked }))
      if (result) ui.toast.success(result.summary)
    }
    async function resolveSelected(paths: string[], side: 'ours' | 'theirs', markResolved: boolean) {
      const files = paths.filter(path => entriesByPath.get(path)?.conflicted)
      if (disabled || !files.length) return
      const sideName = side === 'ours' ? '己方' : '对方'
      const rebaseHint = status.conflictKind === 'rebase' ? '\nRebase 中己方是变基目标，对方是正在重放的提交。' : ''
      if (!await actions.confirm(`采用${sideName}冲突版本？`, `将覆盖所选冲突文件的工作区内容${markResolved ? '并标记已解决' : ''}：\n${files.join('\n')}${rebaseHint}`, '采用版本')) return
      for (const file of files) {
        const result = await run(() => api.conflictResolveSide({ dir: status.dir, file, side, markResolved }))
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
      return [
        ...(hasConflict ? [
          { label: '采用己方版本 (Ours)', disabled, action: () => void resolveSelected(paths, 'ours', false) },
          { label: '采用对方版本 (Theirs)', disabled, action: () => void resolveSelected(paths, 'theirs', false) },
          { label: '采用己方并标记已解决', disabled, action: () => void resolveSelected(paths, 'ours', true) },
          { label: '采用对方并标记已解决', disabled, action: () => void resolveSelected(paths, 'theirs', true) },
          { label: '✨ 让 Agent 智能解决冲突', ai: true, disabled, action: () => void dispatch({ action: 'resolve-conflict', files: conflictFiles, conflictKind: status.conflictKind }) },
          { divider: true as const }
        ] : []),
        { label: index ? '取消暂存 (Unstage)' : '暂存选中项', kbd: index ? 'U' : 'S', disabled: disabled || hasConflict, action: () => void change(paths) },
        { label: '仅贮藏选中文件…', disabled: disabled || hasConflict || typeof api.stashOp !== 'function', action: () => void stashSelected(paths) },
        { label: index ? '丢弃全部改动' : '丢弃改动（恢复工作区）', danger: true, disabled: disabled || hasConflict, action: () => void discardSelected(paths) },
        { divider: true },
        { label: '打开文件（默认程序）', disabled: typeof api.revealFile !== 'function', action: () => void revealGitFile(api, status.dir, path, true) },
        { label: '在资源管理器中定位', disabled: typeof api.revealFile !== 'function', action: () => void revealGitFile(api, status.dir, path) },
        { label: '查看此文件提交历史 (Log)', disabled: !onFileHistory, action: () => onFileHistory?.(path) },
        { divider: true },
        { label: '复制相对路径', kbd: 'Ctrl+C', action: () => void copy(paths) },
        { label: '复制绝对路径', action: () => void copyGitText(paths.map(file => absoluteGitFilePath(status.dir, file)).join('\n'), '绝对路径') },
        { label: '复制文件名', action: () => void copyGitText(paths.map(gitFileName).join('\n'), '文件名') },
        { label: '复制文件 Diff 补丁', disabled: typeof api.diff !== 'function', action: () => void copyGitDiff(api, { dir: status.dir, file: path, scope }) },
        ...(!index ? [
          { divider: true as const },
          { label: '加入 .gitignore', disabled: disabled || typeof api.ignoreFile !== 'function', action: () => void ignore(paths) },
          ...(extension ? [{ label: `按扩展名忽略 (*${extension})`, disabled: disabled || typeof api.ignoreFile !== 'function', action: () => void ignore([path], [`*${ignorePattern(extension).slice(1)}`]) }] : []),
          ...(parent ? [{ label: `按目录忽略 (${parent})`, disabled: disabled || typeof api.ignoreFile !== 'function', action: () => void ignore([path], [`${ignorePattern(parent.slice(0, -1))}/`]) }] : [])
        ] : []),
        { divider: true },
        { label: '✨ 让 Agent 审查选中文件', ai: true, disabled: actions.busy, action: () => void dispatch({ action: 'review-changes', files: paths }) },
        { label: '✨ 让 Agent 按逻辑拆提交', ai: true, disabled, action: () => void dispatch({ action: 'split-commits', files: paths }) }
      ]
    }
    const shortcut = (event: KeyboardEvent<HTMLDivElement>, paths: string[]) => {
      if (!event.ctrlKey && !event.metaKey && paths.length && !paths.some(path => entriesByPath.get(path)?.conflicted) && event.key.toLowerCase() === (index ? 'u' : 's')) {
        event.preventDefault()
        void change(paths)
      }
    }
    return <div className="gw-file-section" style={index ? { flex: 1, minHeight: 0 } : { height: `${stagedSplit.size}%`, flex: 'none', minHeight: 0 }}>
      <div className="gw-sec-bar">
        <span className={`gw-sec-dot ${index ? 'staged' : 'unstaged'}`} />
        <span>{index ? '已暂存 Index' : '未暂存 / 未跟踪'}</span>
        <span className="gw-sec-cnt">{entries.length}</span>
        {!!currentSelection.length && <span className="gw-faint">已选 {currentSelection.length} 项</span>}
        <div className="gw-spacer" />
        <button className="gw-btn gw-btn-sm" disabled={disabled || !currentSelection.length || selectionHasConflict} onClick={() => void change(currentSelection)}>{label}选中 ({currentSelection.length})</button>
        {!index && <button className="gw-btn gw-btn-sm gw-btn-danger" disabled={disabled || !currentSelection.length || selectionHasConflict} onClick={() => void discardSelected(currentSelection)}>丢弃选中</button>}
        <button className="gw-btn gw-btn-sm" disabled={disabled || !all.length || status.truncated || entries.some(entry => entry.conflicted)} onClick={() => void change(all)}>全部{label}</button>
      </div>
      <GitFileList files={files} label={index ? '已暂存文件' : '未暂存和未跟踪文件'} emptyText={index ? '尚无已暂存文件' : '没有未暂存改动'}
        selectedPaths={currentSelection} onSelectionChange={index ? setStagedSelection : setPendingSelection}
        onPreview={preview} menuItems={menuItems} onCopy={paths => void copy(paths)} onShortcut={shortcut}
        rowActions={file => {
          const entry = entriesByPath.get(file.path)
          return <>
            <button className="gw-btn gw-btn-sm gw-btn-ghost" title={label} aria-label={`${label} ${file.path}`} disabled={disabled || entry?.conflicted} onClick={() => void change([file.path])}><Icon size={14} /></button>
            {!index && <button className="gw-btn gw-btn-sm gw-btn-ghost gw-btn-danger" title={entry?.untracked ? '移入回收站' : '丢弃'} aria-label={`丢弃 ${file.path}`} disabled={disabled || entry?.conflicted} onClick={() => void discardSelected([file.path])}><RotateCcw size={13} /></button>}
          </>
        }} />
    </div>
  }

  return <div className="gw-pane">
    {status.truncated && <div className="gw-notice">状态列表已截断（至少 {status.totalEntries} 项），请逐文件操作。</div>}
    <div className="gw-wt-wrap">
      <div className="gw-wt-files">
        {table(pending, false)}
        <div {...stagedSplit.splitter} />
        {table(status.staged, true)}
      </div>
      <div {...splitter} className={['gw-splitter-v', splitter.className].filter(Boolean).join(' ')} title={splitter.title || '拖动调整提交区宽度（双击复位）'} />
      <aside className="gw-wt-commit" style={{ width: size }}>
        <div className="gw-row"><strong>提交到 {status.branch || status.headSha.slice(0, 8)}</strong>
          <div className="gw-spacer" />
          {draft ? <button className="gw-btn gw-btn-sm" onClick={() => { activeDraft.current = ''; setDraft(''); void cancel(api, draft) }}>停止</button>
            : <button className="gw-btn gw-btn-sm gw-btn-ai" disabled={!hasChanges} onClick={() => void generate()}>✨ AI 起草</button>}
          <button className="gw-btn gw-btn-sm gw-btn-ghost" title="配置 Git 助手" aria-label="配置 Git 助手" onClick={() => ui.navigate('agents')}><Settings2 size={14} /></button>
        </div>
        {needsConfig && <div className="gw-notice" role="status">Git 助手尚未配置可用的 API 预设。
          <button className="gw-btn gw-btn-sm" onClick={() => ui.navigate('agents')}>前往 Agent 管理配置 Git 助手</button>
        </div>}
        <div className="gw-commit-card">
          <textarea aria-label="Commit Message" maxLength={16384} disabled={disabled || !!draft} placeholder={draft ? 'Git 助手正在起草…' : '输入提交说明…（Ctrl+Enter 提交）'} value={message}
            onChange={event => setMessage(event.target.value)} onKeyDown={event => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); void submit() }
            }} />
          <div className="gw-row"><label title="修改上一次本地提交"><input type="checkbox" disabled={disabled || status.unborn} checked={amend} onChange={event => setAmend(event.target.checked)} /> Amend</label>
            <div className="gw-spacer" />
            <button className="gw-btn gw-btn-primary" disabled={!canCommit} onClick={() => void submit()}>{amend ? '修改提交' : `提交 (${status.staged.length} 个已暂存)`}</button>
          </div>
        </div>
        <div className="gw-row gw-wrap gw-tools">
          <AgentSelect choice={choice} disabled={actions.busy} />
          <button className="gw-btn gw-btn-sm gw-btn-ai" disabled={actions.busy || !hasChanges} onClick={() => void dispatch({ action: 'review-changes' })}>✨ Agent 审查改动</button>
          <button className="gw-btn gw-btn-sm gw-btn-ai" disabled={disabled || !hasChanges} onClick={() => void dispatch({ action: 'split-commits' })}>✨ Agent 按逻辑拆提交</button>
        </div>
      </aside>
    </div>
  </div>
}
