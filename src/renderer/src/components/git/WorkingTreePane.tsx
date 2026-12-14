import { useEffect, useRef, useState } from 'react'
import { Minus, Plus, RotateCcw, Settings2 } from 'lucide-react'
import type { GitStatusEntry, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { AgentSelect, cancel, Protection, showError, type GitActions } from './controls'

export type WorkingFile = { file: string; scope: 'unstaged' | 'untracked' | 'staged' }

interface Props {
  status: GitWorkbenchStatus
  actions: GitActions
  selected?: WorkingFile
  onSelect: (file: WorkingFile) => void
}

export function WorkingTreePane({ status, actions, selected, onSelect }: Props) {
  const { api, run, dispatch, choice } = actions
  const [message, setMessage] = useState('')
  const [amend, setAmend] = useState(false)
  const [draft, setDraft] = useState('')
  const activeDraft = useRef('')
  const disabled = actions.busy || status.ownership !== 'writable-main'
  const pending = [...status.unstaged, ...status.untracked]
  const hasChanges = !!(pending.length || status.staged.length)
  const canCommit = !disabled && !draft && !!message.trim() && (!!status.staged.length || amend) && !status.conflictKind && !status.conflictFiles.length
  const head = { dir: status.dir, expectedHeadSha: status.headSha }

  useEffect(() => () => {
    if (activeDraft.current) void api.cancelOp(activeDraft.current).catch(() => {})
    activeDraft.current = ''
  }, [api])

  async function generate() {
    const opId = crypto.randomUUID()
    activeDraft.current = opId
    setDraft(opId)
    try {
      const result = await api.aiCommitMsg({ dir: status.dir, opId })
      if (activeDraft.current !== opId) return
      if (result.ok) {
        setMessage(result.data.message)
        if (result.data.usedFallbackUnstaged) ui.toast.info('草稿基于未暂存变更，提交前请核对暂存区')
      } else if (result.code !== 'cancelled') ui.toast.error(result.error)
    } catch (error) { if (activeDraft.current === opId) showError(error) }
    finally {
      if (activeDraft.current === opId) { activeDraft.current = ''; setDraft('') }
    }
  }

  async function submit() {
    if (!canCommit) return
    const result = await run(() => api.commit({ ...head, message, amend }))
    if (result) {
      setMessage(''); setAmend(false)
      ui.toast.success(`已提交 ${result.shortSha} · ${result.summary}`)
    }
  }

  async function discard(entry: GitStatusEntry) {
    const consequence = entry.path.endsWith('/') ? '将删除目录下所有未跟踪文件' : entry.untracked ? '将删除未跟踪文件' : '将恢复到暂存区版本'
    if (!await ui.confirm({ title: '丢弃工作区改动？', danger: true, confirmText: '丢弃',
      body: `${consequence}：${entry.path}。操作前会创建备份补丁。` })) return
    const result = await run(() => api.discard({ ...head, files: [entry.path], includeUntracked: !!entry.untracked }))
    if (result) ui.toast.success(`已丢弃 ${result.restoredCount} 个文件的改动${result.backupPath ? ` · 补丁备份：${result.backupPath}` : ''}`)
  }

  function table(entries: GitStatusEntry[], index: boolean) {
    const label = index ? '取消暂存' : '暂存'
    const Icon = index ? Minus : Plus
    const change = (files: string[]) => run(() => api[index ? 'unstage' : 'stage']({ ...head, files }))
    const all = entries.filter(entry => !entry.conflicted).map(entry => entry.path)
    return <section className="gw-table">
      <div className="gw-row gw-heading"><strong>{index ? '已暂存（Index）' : '未暂存 / 未跟踪'}</strong><span className="gw-count">{entries.length}</span>
        <button className="gw-end" disabled={disabled || !all.length || status.truncated || all.length !== entries.length}
          onClick={() => void change(all)}><Icon size={13} />全部{label}</button>
      </div>
      <div className="gw-scroll">
        {!entries.length && <div className="gw-empty">{index ? '尚无已暂存文件' : '没有未暂存改动'}</div>}
        {entries.map(entry => {
          const { path } = entry
          const scope = index ? 'staged' : entry.untracked ? 'untracked' : 'unstaged'
          const code = index ? entry.staged : entry.unstaged || '?'
          const isSelected = selected?.scope === scope && selected.file === path
          return <div key={path} className="gw-row gw-file" data-selected={isSelected}>
            <button className="gw-path" aria-pressed={isSelected} title={path} onClick={() => onSelect({ file: path, scope })}>
              <b data-code={code}>{code}</b><span className="gw-clip">{entry.origPath && `${entry.origPath} → `}{path}</span>
            </button>
            <button title={label} aria-label={`${label} ${path}`} disabled={disabled} onClick={() => void change([path])}><Icon size={14} /></button>
            {!index && <button className="gw-danger" title="丢弃" aria-label={`丢弃 ${path}`} disabled={disabled || entry.conflicted} onClick={() => void discard(entry)}><RotateCcw size={13} /></button>}
          </div>
        })}
      </div>
    </section>
  }

  return <div className="gw-pane">
    <Protection status={status} />
    {status.truncated && <div className="gw-notice">状态列表已截断（至少 {status.totalEntries} 项），请逐文件操作。</div>}
    <div className="gw-working">
      <div className="gw-tables">{table(pending, false)}{table(status.staged, true)}</div>
      <section className="gw-commit gw-scroll">
        <div className="gw-row"><strong>Commit</strong>
          {draft ? <button className="gw-end" onClick={() => { activeDraft.current = ''; setDraft(''); void cancel(api, draft) }}>停止</button>
            : <button className="gw-end" disabled={disabled || !hasChanges} onClick={() => void generate()}>✨ AI 起草 Commit Message</button>}
          <button title="配置 Git 助手" aria-label="配置 Git 助手" onClick={() => ui.navigate('agents')}><Settings2 size={14} /></button>
        </div>
        <textarea aria-label="Commit Message" maxLength={16384} disabled={disabled || !!draft} placeholder={draft ? 'Git 助手正在起草…' : '说明本次改动…'} value={message}
          onChange={event => setMessage(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && event.ctrlKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit() }
          }} />
        <div className="gw-row"><label title="修改上一次本地提交"><input type="checkbox" disabled={disabled || status.unborn} checked={amend} onChange={event => setAmend(event.target.checked)} /> Amend</label>
          <button className="gw-primary gw-end" disabled={!canCommit} onClick={() => void submit()}>{amend ? '修改提交' : '提交'} · Ctrl+Enter</button>
        </div>
        <div className="gw-row gw-wrap gw-tools">
          <AgentSelect choice={choice} disabled={disabled} />
          <button disabled={disabled || !hasChanges} onClick={() => void dispatch({ action: 'review-changes' })}>✨ 让 Agent 审查改动</button>
          <button disabled={disabled || !hasChanges} onClick={() => void dispatch({ action: 'split-commits' })}>✨ 让 Agent 按逻辑拆提交</button>
        </div>
      </section>
    </div>
  </div>
}
