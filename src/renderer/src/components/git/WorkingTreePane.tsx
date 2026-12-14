import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Minus, Plus, RotateCcw, Settings2 } from 'lucide-react'
import type { GitStatusEntry, GitWorkbenchStatus } from '../../../../shared/git-ui'
import type { AgentInfo } from '../../api'
import { ui } from '../../ui/interaction-center'
import { AgentSelect, cancel, showError, type GitActions } from './controls'
import { GitFileList, type GitFileListEntry } from './GitFileList'
import type { GitMenuItem } from './GitContextMenu'
import { useSplitSize } from './useSplitSizes'

export type WorkingFile = { file: string; scope: 'unstaged' | 'untracked' | 'staged' }

interface Props {
  status: GitWorkbenchStatus
  actions: GitActions
  selected?: WorkingFile
  onSelect: (file: WorkingFile) => void
}

function ignorePattern(path: string): string {
  return `/${path.replace(/[\\*?\[\]]/g, '\\$&').replace(/ +$/, spaces => spaces.replace(/ /g, '\\ '))}`
}

export function WorkingTreePane({ status, actions, selected, onSelect }: Props) {
  const { api, run, dispatch, choice } = actions
  const { size, splitter } = useSplitSize('commit')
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
  const head = { dir: status.dir, expectedHeadSha: status.headSha, expectedBranch: status.detached ? '' : status.branch }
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
    if (amend) {
      // confirmIfActive 由领队在集成时补入 GitActions（实时判断运行中任务并附带最新任务提示）；此处仅在其就绪前回退到快照判断。
      const confirmActive = (actions as GitActions & { confirmIfActive?: GitActions['confirm'] }).confirmIfActive
      const ok = confirmActive
        ? await confirmActive('修改上次提交？', 'Amend 将改写上一次提交。', '继续提交')
        : !status.activeTasks.length || await actions.confirm('修改上次提交？', 'Amend 将改写上一次提交。', '继续提交')
      if (!ok) return
    }
    const result = await run(() => api.commit({ ...head, message, amend }))
    if (result) {
      setMessage(''); setAmend(false)
      ui.toast.success(`已提交 ${result.shortSha} · ${result.summary}`)
    }
  }

  async function change(files: string[], index: boolean) {
    if (disabled || !files.length) return
    await run(() => index ? api.unstage({ ...head, files }) : api.stage({ ...head, files }))
  }

  async function discard(files: string[], entries: GitStatusEntry[], index: boolean) {
    if (disabled || !files.length || entries.some(entry => files.includes(entry.path) && entry.conflicted)) return
    const untracked = !index && entries.some(entry => files.includes(entry.path) && entry.untracked)
    const consequence = index ? '将同时丢弃所选文件的暂存区和工作区改动。新暂存但尚未提交的文件将移入回收站。'
      : untracked ? '已跟踪文件将恢复至暂存区版本，未跟踪文件将移入回收站；回收站不可用时将直接删除。'
        : '所选文件将恢复至暂存区版本。'
    const displayFiles = index
      ? entries.filter(entry => files.includes(entry.path) || (!!entry.origPath && files.includes(entry.origPath)))
        .map(entry => entry.origPath ? `${entry.origPath} → ${entry.path}` : entry.path)
      : files
    if (!await actions.confirm(index ? '丢弃全部改动？' : '丢弃工作区改动？', `${consequence}\n${displayFiles.join('\n')}`, '丢弃')) return
    const result = await run(() => api.discard({ ...head, files, includeUntracked: untracked, ...(index ? { includeStaged: true } : {}) }))
    if (result) ui.toast.success('已丢弃选中文件的改动')
  }

  async function ignore(files: string[]) {
    if (disabled || !files.length) return
    if (files.some(file => /[\0\r\n]/.test(file))) { ui.toast.error('包含换行的文件名无法加入 .gitignore'); return }
    const result = await run(() => api.ignoreFile({ dir: status.dir, patterns: files.map(ignorePattern) }))
    if (result) ui.toast.success(`已将 ${result.added.length} 项加入 .gitignore`)
  }

  async function copy(files: string[]) {
    try { await navigator.clipboard.writeText(files.join('\n')); ui.toast.success('相对路径已复制') }
    catch { ui.toast.error('复制失败') }
  }

  async function reveal(path: string) {
    try {
      const result = await api.revealFile({ dir: status.dir, file: path })
      if (!result.ok) ui.toast.error(result.error)
    } catch (error) { showError(error) }
  }

  function table(entries: GitStatusEntry[], index: boolean) {
    const label = index ? '取消暂存' : '暂存'
    const Icon = index ? Minus : Plus
    const entriesByPath = new Map(entries.map(entry => [entry.path, entry]))
    const currentSelection = (index ? stagedSelection : pendingSelection).filter(path => entriesByPath.has(path))
    const selectionHasConflict = currentSelection.some(path => entriesByPath.get(path)?.conflicted)
    // 已暂存表的重命名条目（path 为新名、origPath 为旧名）在 unstage/discard 时需同时带上两个路径；未暂存表保持原行为。
    const expand = (paths: string[]) => index
      ? [...new Set(paths.flatMap(path => {
          const entry = entriesByPath.get(path)
          return entry ? [entry.path, ...(entry.origPath ? [entry.origPath] : [])] : []
        }))]
      : paths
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
      const hasConflict = paths.some(item => entriesByPath.get(item)?.conflicted)
      return [
        { label: index ? '取消暂存 (Unstage)' : '暂存选中项', kbd: index ? 'U' : 'S', disabled: disabled || hasConflict, action: () => void change(expand(paths), index) },
        { label: index ? '丢弃全部改动' : '丢弃改动（恢复工作区）', danger: true, disabled: disabled || hasConflict, action: () => void discard(expand(paths), entries, index) },
        { divider: true },
        ...(!index ? [{ label: '加入 .gitignore', disabled: disabled || typeof api.ignoreFile !== 'function', action: () => void ignore(paths) }] : []),
        { label: '复制相对路径', kbd: 'Ctrl+C', action: () => void copy(paths) },
        { label: '在资源管理器中定位', disabled: typeof api.revealFile !== 'function', action: () => void reveal(path) },
        { divider: true },
        { label: '✨ 让 Agent 审查选中文件', ai: true, disabled: actions.busy, action: () => void dispatch({ action: 'review-changes', files: paths }) }
      ]
    }
    const shortcut = (event: KeyboardEvent<HTMLDivElement>, paths: string[]) => {
      if (!event.ctrlKey && !event.metaKey && paths.length && !paths.some(path => entriesByPath.get(path)?.conflicted) && event.key.toLowerCase() === (index ? 'u' : 's')) {
        event.preventDefault()
        void change(expand(paths), index)
      }
    }
    return <div className="gw-file-section">
      <div className="gw-sec-bar">
        <span>{index ? '已暂存 Index' : '未暂存 / 未跟踪'} ({entries.length})</span>
        {!!currentSelection.length && <span className="gw-faint">已选 {currentSelection.length} 项</span>}
        <div className="gw-spacer" />
        <button className="gw-btn gw-btn-sm" disabled={disabled || !currentSelection.length || selectionHasConflict} onClick={() => void change(expand(currentSelection), index)}>{label}选中 ({currentSelection.length})</button>
        {!index && <button className="gw-btn gw-btn-sm gw-btn-danger" disabled={disabled || !currentSelection.length || selectionHasConflict} onClick={() => void discard(expand(currentSelection), entries, index)}>丢弃选中</button>}
        <button className="gw-btn gw-btn-sm" disabled={disabled || !all.length || status.truncated || entries.some(entry => entry.conflicted)} onClick={() => void change(expand(all), index)}>全部{label}</button>
      </div>
      <GitFileList files={files} label={index ? '已暂存文件' : '未暂存和未跟踪文件'} emptyText={index ? '尚无已暂存文件' : '没有未暂存改动'}
        selectedPaths={currentSelection} onSelectionChange={index ? setStagedSelection : setPendingSelection}
        onPreview={preview} menuItems={menuItems} onCopy={paths => void copy(paths)} onShortcut={shortcut}
        rowActions={file => {
          const entry = entriesByPath.get(file.path)
          return <>
            <button className="gw-btn gw-btn-sm gw-btn-ghost" title={label} aria-label={`${label} ${file.path}`} disabled={disabled} onClick={() => void change(expand([file.path]), index)}><Icon size={14} /></button>
            {!index && <button className="gw-btn gw-btn-sm gw-btn-ghost gw-btn-danger" title={entry?.untracked ? '移入回收站' : '丢弃'} aria-label={`丢弃 ${file.path}`} disabled={disabled || entry?.conflicted} onClick={() => void discard([file.path], entries, false)}><RotateCcw size={13} /></button>}
          </>
        }} />
    </div>
  }

  return <div className="gw-pane">
    {status.truncated && <div className="gw-notice">状态列表已截断（至少 {status.totalEntries} 项），请逐文件操作。</div>}
    <div className="gw-wt-wrap">
      <div className="gw-wt-files">{table(pending, false)}{table(status.staged, true)}</div>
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
        <textarea aria-label="Commit Message" maxLength={16384} disabled={disabled || !!draft} placeholder={draft ? 'Git 助手正在起草…' : '输入提交说明…（Ctrl+Enter 提交）'} value={message}
          onChange={event => setMessage(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); void submit() }
          }} />
        <div className="gw-row"><label title="修改上一次本地提交"><input type="checkbox" disabled={disabled || status.unborn} checked={amend} onChange={event => setAmend(event.target.checked)} /> Amend</label>
          <div className="gw-spacer" />
          <button className="gw-btn gw-btn-primary" disabled={!canCommit} onClick={() => void submit()}>{amend ? '修改提交' : `提交 (${status.staged.length} 个已暂存)`}</button>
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
