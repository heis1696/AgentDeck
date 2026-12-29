import { useId, useLayoutEffect, useRef, useState } from 'react'
import { Bot, FolderGit2, FolderX, GitBranch, X } from 'lucide-react'
import type {
  GitIntegrationWorktreeItem, GitRefsData, GitWorkbenchStatus, GitWorktreeItem, GitWorktreeListData, GitWorktreeOpInput
} from '../../../../shared/git-ui'
import { sharedPathKey } from '../../../../shared/path-key'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { ui } from '../../ui/interaction-center'
import { expectedRevision, type GitActions } from './controls'

interface Props {
  status: GitWorkbenchStatus
  refs: GitRefsData
  actions: GitActions
  items: GitIntegrationWorktreeItem[]
  onRepo: (path: string) => void
  refreshRepos: () => void
  onCount?: (count: number | null) => void
  onClose: () => void
}

const branchLabel = (item: GitWorktreeItem) => item.branch || (item.detached ? '游离 HEAD' : '空分支')
const basename = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1)
const modes = ['新建分支', '检出已有', '游离检出'] as const
type AddInput = Extract<GitWorktreeOpInput, { op: 'add' }>

function AddForm({ mainPath, refs, status, busy, onSubmit, onCancel }: {
  mainPath: string
  refs: GitRefsData
  status: GitWorkbenchStatus
  busy: boolean
  onSubmit: (input: AddInput) => void
  onCancel: () => void
}) {
  const [mode, setMode] = useState<typeof modes[number]>('新建分支')
  const [name, setName] = useState('')
  const [existing, setExisting] = useState('')
  const [startPoint, setStartPoint] = useState('HEAD')
  const [customPath, setCustomPath] = useState<string>()
  const available = refs.localBranches.filter(b => !b.checkedOutWorktree && b.name !== status.branch)
  const branch = mode === '新建分支' ? name.trim() : mode === '检出已有' ? existing : ''
  const separator = mainPath.includes('\\') ? '\\' : '/'
  const suffix = (branch || (mode === '游离检出' ? startPoint : '')).replace(/[\\/]/g, separator)
  const path = (customPath ?? mainPath.replace(/[\\/]+$/, '') + '-' + suffix).trim()
  const absolute = /^(?:\/|[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(path)
  const reason = !absolute ? '请输入绝对路径' : mode === '新建分支' && !branch ? '请输入新分支名'
    : mode === '检出已有' && !available.some(b => b.name === branch) ? '请选择可检出的分支' : undefined

  return <form className="gw-wt-add" onSubmit={event => {
    event.preventDefault()
    if (busy || reason) return
    const selection = mode === '新建分支' ? { newBranch: branch } : mode === '检出已有' ? { branch } : {}
    onSubmit({ dir: status.repoDir, op: 'add', path, ...selection, startPoint })
  }}>
    <div className="gw-wt-fields">
      <label htmlFor="gw-wt-path">目录</label>
      <input className="gw-input gw-input-mono" id="gw-wt-path" aria-label="新工作树目录" required
        value={customPath ?? path} onChange={event => setCustomPath(event.target.value)} />
      <span>分支</span>
      <div className="gw-segmented" role="group" aria-label="分支方式">
        {modes.map(value => <button type="button" className="gw-btn" key={value}
          aria-pressed={mode === value} onClick={() => setMode(value)}>{value}</button>)}
      </div>
      {mode === '新建分支' && <>
        <label htmlFor="gw-wt-name">新分支名</label>
        <input className="gw-input" id="gw-wt-name" required value={name} onChange={event => setName(event.target.value)} />
      </>}
      {mode === '检出已有' && <>
        <label htmlFor="gw-wt-branch">已有分支</label>
        <select className="gw-select" id="gw-wt-branch" value={existing} onChange={event => setExisting(event.target.value)}>
          <option value="">{available.length ? '选择分支' : '暂无可检出的分支'}</option>
          {available.map(b => <option key={b.name}>{b.name}</option>)}
        </select>
      </>}
      <label htmlFor="gw-wt-start">起点</label>
      <select className="gw-select" id="gw-wt-start" value={startPoint} onChange={event => setStartPoint(event.target.value)}>
        <option>HEAD</option>
        {[...refs.localBranches, ...refs.remoteBranches].map(b => <option key={b.name}>{b.name}</option>)}
      </select>
    </div>
    <div className="gw-dialog-foot">
      <button type="button" className="gw-btn" disabled={busy} onClick={onCancel}>取消</button>
      <button className="gw-btn gw-btn-primary" disabled={busy || !!reason} title={reason}>添加工作树</button>
    </div>
  </form>
}

function WorktreeRow({ item, task, actions, onRepo, remove, reveal, readOnly }: {
  item: GitWorktreeItem
  task?: GitIntegrationWorktreeItem
  actions: GitActions
  onRepo: (path: string) => void
  remove: (item: GitWorktreeItem) => void
  reveal: (path: string) => void
  readOnly: boolean
}) {
  const { path, kind, current, prunable, locked, lockReason, dirty, headSha } = item
  const managed = kind === 'managed'
  const Icon = prunable ? FolderX : managed ? Bot : kind === 'main' ? FolderGit2 : GitBranch
  const taskId = item.taskId || task?.taskId
  const title = task?.taskTitle || item.taskTitle
  const missing = prunable ? '目录已丢失' : undefined
  const jumpReason = missing || (managed ? '托管工作树请从任务页打开' : current ? '当前所在工作树' : undefined)
  const removeReason = missing || (kind === 'main' ? '主工作树不可移除' : managed ? '托管工作树请在「待合入」或任务页清理'
    : current ? '当前所在工作树' : locked ? '工作树已锁定，请先执行 git worktree unlock' : readOnly ? '当前仓库只读' : undefined)
  return <div className="gw-wt-row" role="listitem" data-current={current} data-missing={prunable}>
    <Icon size={16} aria-hidden="true" />
    <div className="gw-wt-name">
      <span className="gw-clip" title={path}>{path}</span>
      <span className="gw-clip" title={branchLabel(item)}>{branchLabel(item)}</span>
    </div>
    <div className="gw-wt-actions">
      <button className="gw-btn gw-btn-sm gw-btn-primary" disabled={actions.busy || !!jumpReason}
        title={jumpReason || '在工作台中切换检视此工作树'} onClick={() => onRepo(path)}>跳转</button>
      <button className="gw-btn gw-btn-sm" disabled={actions.busy || !!missing}
        title={missing || '在资源管理器中定位'} onClick={() => reveal(path)}>资源管理器</button>
      {managed && taskId && <button className="gw-btn gw-btn-sm" onClick={() => actions.onOpenTask(taskId)}>打开原任务</button>}
      <button className="gw-btn gw-btn-sm gw-btn-danger" disabled={actions.busy || !!removeReason}
        title={removeReason || '移除工作树（保留分支与提交）'} onClick={() => remove(item)}>移除…</button>
    </div>
    <div className="gw-wt-badges">
      {kind === 'main' && <span className="gw-pill gw-pill-accent">主工作树</span>}
      {current && <span className="gw-pill gw-pill-accent">当前</span>}
      {kind === 'linked' && <span className="gw-pill gw-pill-muted">自建</span>}
      {managed && <span className="gw-pill gw-pill-violet gw-clip" title={title}>托管{title && ' · ' + title}</span>}
      {managed && task?.taskStatus === 'running' && <span className="gw-pill gw-pill-run">运行中</span>}
      {locked && <span className="gw-pill gw-pill-warn gw-clip" title={lockReason}>已锁定{lockReason && ' · ' + lockReason}</span>}
      {prunable && <span className="gw-pill gw-pill-warn" title={item.pruneReason}>目录已丢失 · 可清理登记</span>}
      {dirty === true && <span className="gw-pill gw-pill-warn">有改动</span>}
      {headSha && <code title={headSha}>{headSha.slice(0, 7)}</code>}
      {dirty === false && <span>已干净</span>}
    </div>
  </div>
}

export function GitWorktreeDialog({ status, refs, actions, items, onRepo, refreshRepos, onCount, onClose }: Props) {
  const { api, run, confirm, busy } = actions
  const dir = status.repoDir
  const [list, setList] = useState<GitWorktreeListData>()
  const [adding, setAdding] = useState(false)
  const [reload, setReload] = useState(0)
  const request = useRef(0)
  const titleId = useId()
  const layerRef = useInteractionLayer<HTMLDivElement>({ open: true, kind: 'modal', name: 'git-worktrees', trap: true, onClose })
  const readOnly = status.ownership !== 'writable-main'
  const count = list?.items.filter(item => item.prunable).length ?? 0
  const pruneText = '清理失效登记（prune）将移除 ' + count + ' 条目录已丢失的工作树记录，不影响任何分支与提交'
  const tasks = new Map(items.filter(item => item.worktreePath).map(item => [sharedPathKey(item.worktreePath!), item]))
  // 工作树 IPC 只接受 HEAD 守卫，额外的 expectedBranch 会被拒绝。
  const { expectedHeadSha } = expectedRevision(status)

  useLayoutEffect(() => {
    const id = ++request.current
    if (typeof api.worktrees === 'function') {
      setList(undefined)
      void api.worktrees(dir).then(result => {
        if (id !== request.current) return
        if (result.ok) {
          setList(result.data)
          onCount?.(result.data.items.length)
        } else {
          if (result.code === 'unsupported') onCount?.(null)
          onClose()
        }
      })
    }
    return () => { request.current++ }
  }, [api, dir, reload, onCount])

  async function change(input: AddInput | Extract<GitWorktreeOpInput, { op: 'remove' | 'prune' }>, label: string) {
    const id = request.current
    if (typeof api.worktreeOp !== 'function') return
    const call = () => api.worktreeOp!({ ...input, expectedHeadSha })
    let dirtyError: string | undefined
    const result = await run(call, {
      label, expectedStatus: status,
      onFailure: failure => { if (failure.code === 'dirty-worktree') dirtyError = failure.error }
    })
    if (input.op === 'remove' && !input.force && dirtyError !== undefined && id === request.current) {
      const warning = '该工作树有未提交改动（' + dirtyError + '），移除会一并丢弃且不可恢复。分支与提交会保留。'
      if (await confirm('仍然移除？', warning, '仍然移除') && id === request.current) {
        await change({ ...input, force: true }, label)
      }
      return
    }
    if (!result) return
    if (input.op !== 'prune') refreshRepos()
    if (id !== request.current) return
    ui.toast.success(input.op === 'prune' ? '已清理 ' + (result.pruned?.length ?? count) + ' 条失效登记' : result.summary)
    setAdding(false)
    setReload(value => value + 1)
  }

  async function remove(item: GitWorktreeItem) {
    const id = request.current
    const body = item.path + ' · 分支 ' + branchLabel(item) + '\n工作区干净，移除后分支与提交保留。'
    if (!await confirm('移除工作树', body, '移除') || id !== request.current) return
    await change({ dir, op: 'remove', path: item.path }, '正在移除工作树…')
  }

  async function prune() {
    const id = request.current
    if (await confirm('清理失效登记？', pruneText, '清理') && id === request.current) {
      await change({ dir, op: 'prune' }, '正在清理失效登记…')
    }
  }

  function reveal(path: string) {
    if (typeof api.worktreeOp === 'function') {
      void run(() => api.worktreeOp!({ dir, op: 'reveal', path }), { readOnly: true, label: '正在定位工作树…' })
    }
  }

  return <div className="overlay" ref={layerRef} onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="dialog gw-dialog gw-wt-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="gw-dialog-head">
        <h2 id={titleId} className="gw-dialog-title">工作树</h2>
        {list && <span className="gw-pill gw-pill-muted gw-clip">{basename(list.mainPath)} · {list.items.length}</span>}
        <span className="gw-dialog-sub">同一仓库的多个检出目录，各自占用不同分支</span>
        <button className="gw-btn gw-btn-ghost gw-icon-only gw-dialog-close" aria-label="关闭" onClick={onClose}><X size={16} /></button>
      </div>
      {list ? <>
        <div className="gw-wt-list" role="list" aria-label="工作树列表">
          {list.items.map(item => <WorktreeRow key={item.path} item={item} task={tasks.get(sharedPathKey(item.path))}
            actions={actions} readOnly={readOnly} remove={remove} reveal={reveal} onRepo={path => { onClose(); onRepo(path) }} />)}
        </div>
        {count > 0 && <div className="gw-wt-prune">
          <span>{pruneText}</span>
          <button className="gw-btn gw-btn-sm" disabled={busy || readOnly} onClick={prune}>清理失效登记 · {count}</button>
        </div>}
        <div className="gw-dialog-foot">
          <button className="gw-btn" disabled={busy || readOnly} aria-expanded={adding}
            onClick={() => setAdding(!adding)}>{adding ? '收起' : '添加工作树'}</button>
        </div>
        {adding && <AddForm status={status} mainPath={list.mainPath} refs={refs} busy={busy || readOnly}
          onCancel={() => setAdding(false)} onSubmit={input => change(input, '正在添加工作树…')} />}
      </> : <div className="gw-dialog-sub" role="status">正在读取工作树…</div>}
    </div>
  </div>
}
