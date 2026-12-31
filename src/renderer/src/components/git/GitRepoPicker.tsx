// 顶栏仓库切换器：双行身份触发器 + 视口锚定下拉（搜索、状态徽章、添加仓库与多仓总览入口）。
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, Folder, FolderGit2, FolderPlus, LayoutGrid, LoaderCircle, Search } from 'lucide-react'
import type { GitRepoSummaryItem, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { sharedPathKey } from '../../../../shared/path-key'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { findMatchingRepo, repoDisplayName, repoParentHint } from './GitWorkbenchView/model'

interface Props {
  dir: string
  repos: GitRepoSummaryItem[]
  reposLoading?: boolean
  busy: boolean
  /** 当前仓的实时状态；仓库列表只在刷新时更新，当前项以它为准 */
  status?: GitWorkbenchStatus
  onRepo: (dir: string) => void
  onAddRepo: () => void
  onOpenOverview?: () => void
}

interface RepoOption {
  repoDir: string
  name: string
  branch?: string
  ahead: number
  behind: number
  pending: number
  /** 尚未读到状态时缺省，不显示徽章 */
  state?: { conflicted: number; changes: number }
}

const SEARCH_THRESHOLD = 4
const EDGE = 8
const GAP = 6
const WIDTH = 360
const FALLBACK_LAYOUT: CSSProperties = { left: EDGE, top: 48 }

function toOption(repo: GitRepoSummaryItem): RepoOption {
  return {
    repoDir: repo.repoDir,
    name: repo.name,
    branch: repo.branch,
    ahead: repo.ahead,
    behind: repo.behind,
    pending: repo.pendingIntegrationCount,
    state: { conflicted: repo.conflicted, changes: repo.staged + repo.unstaged + repo.untracked }
  }
}

function listOptions(repos: GitRepoSummaryItem[], dir: string, status?: GitWorkbenchStatus) {
  const currentKey = sharedPathKey(dir)
  const matched = findMatchingRepo(repos, dir)
  let current: RepoOption = matched ? toOption(matched) : { repoDir: dir, name: repoDisplayName(dir), ahead: 0, behind: 0, pending: 0 }
  if (status && sharedPathKey(status.dir) === currentKey) {
    current = {
      ...current,
      branch: status.branch || status.headSha.slice(0, 8),
      ahead: status.ahead,
      behind: status.behind,
      state: { conflicted: status.conflictFiles.length, changes: status.staged.length + status.unstaged.length + status.untracked.length }
    }
  }
  const options: RepoOption[] = matched ? [] : [current]
  const seen = new Set(matched ? [] : [currentKey])
  for (const repo of repos) {
    const key = sharedPathKey(repo.repoDir)
    if (seen.has(key)) continue
    seen.add(key)
    options.push(repo === matched ? current : toOption(repo))
  }
  return { matched, current, options }
}

function StateBadge({ state }: { state: NonNullable<RepoOption['state']> }) {
  if (state.conflicted > 0) return <span className="gw-mini-pill is-err">冲突 {state.conflicted}</span>
  if (state.changes > 0) return <span className="gw-mini-pill is-warn">{state.changes} 改动</span>
  return <span className="gw-mini-pill is-ok">干净</span>
}

export function GitRepoPicker({ dir, repos, reposLoading, busy, status, onRepo, onAddRepo, onOpenOverview }: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [layout, setLayout] = useState<CSSProperties>(FALLBACK_LAYOUT)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  // 浮层渲染在 body 下，外点判定看不到触发器；在 window 捕获阶段先记下「按在触发器上」，交给 click 去开合
  const pressedTrigger = useRef(false)

  useInteractionLayer<HTMLDivElement>({
    open,
    onClose: () => { if (!pressedTrigger.current) setOpen(false) },
    kind: 'popover',
    name: 'git-repo-picker',
    closeOnOutside: true,
    autoFocus: false,
    restoreFocusRef: triggerRef,
    layerRef: popoverRef
  })

  useEffect(() => {
    if (busy) setOpen(false)
  }, [busy])

  useEffect(() => {
    if (!open) return
    const press = (event: MouseEvent) => {
      pressedTrigger.current = event.target instanceof Node && !!triggerRef.current?.contains(event.target)
    }
    const release = () => { pressedTrigger.current = false }
    window.addEventListener('mousedown', press, true)
    window.addEventListener('keydown', release, true)
    return () => {
      release()
      window.removeEventListener('mousedown', press, true)
      window.removeEventListener('keydown', release, true)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const update = () => {
      const rect = triggerRef.current?.getBoundingClientRect()
      // jsdom 无布局时宽高为 0
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setLayout(FALLBACK_LAYOUT)
        return
      }
      const width = Math.min(WIDTH, window.innerWidth - EDGE * 2)
      const left = Math.max(EDGE, Math.min(rect.left, window.innerWidth - width - EDGE))
      const below = window.innerHeight - rect.bottom - GAP - EDGE
      const above = rect.top - GAP - EDGE
      const placeBelow = below >= Math.min(popoverRef.current?.scrollHeight || WIDTH, WIDTH) || below >= above
      setLayout({
        left,
        width,
        maxHeight: Math.max(120, placeBelow ? below : above),
        ...(placeBelow ? { top: rect.bottom + GAP } : { bottom: window.innerHeight - rect.top + GAP })
      })
    }
    update()
    window.addEventListener('resize', update)
    document.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      document.removeEventListener('scroll', update, true)
    }
  }, [open, repos.length])

  // 只在打开时搬一次焦点；扫描结果晚到不能抢走用户当前位置
  useLayoutEffect(() => {
    if (!open) return
    const popover = popoverRef.current
    const target = popover?.querySelector<HTMLElement>('input') ?? popover?.querySelector<HTMLElement>('[aria-checked="true"]')
    target?.focus({ preventScroll: true })
  }, [open])

  const { matched, current, options } = listOptions(repos, dir, status)
  const currentKey = sharedPathKey(dir)
  const searchable = options.length >= SEARCH_THRESHOLD
  const needle = searchable ? query.trim().toLowerCase() : ''
  const visible = needle
    ? options.filter(item => [item.name, item.repoDir, item.branch].some(text => text?.toLowerCase().includes(needle)))
    : options
  const conflicted = !!current.state?.conflicted
  const attention = conflicted || current.pending > 0 || !!current.state?.changes
  const hint = repoParentHint(dir)

  const close = () => setOpen(false)
  const toggle = () => {
    // 先让触发器持有焦点，浮层关闭时才能归还给它
    triggerRef.current?.focus()
    setQuery('')
    setOpen(value => !value)
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.key === 'Tab') {
      // 浮层挂在 body 末尾，Tab 越过首尾时收起并回到触发器
      const nodes = [...event.currentTarget.querySelectorAll<HTMLElement>('input, button')]
      if (document.activeElement !== nodes[event.shiftKey ? 0 : nodes.length - 1]) return
      event.preventDefault()
      close()
      triggerRef.current?.focus()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    if (event.target instanceof HTMLInputElement && (event.key === 'Home' || event.key === 'End')) return
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=menuitemradio]')]
    if (!items.length) return
    event.preventDefault()
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? (index + 1) % items.length
        : (index <= 0 ? items.length - 1 : index - 1)
    items[next].focus()
  }

  return <div className="gw-repo-picker">
    <button
      ref={triggerRef}
      type="button"
      className="gw-repo-select gw-repo-picker-btn"
      aria-label="选择仓库"
      aria-haspopup="menu"
      aria-expanded={open}
      data-repo-dir={dir}
      title={dir}
      disabled={busy}
      onClick={toggle}
    >
      <span className="gw-repo-glyph" aria-hidden="true">
        <FolderGit2 size={14} />
        {attention && <span className={`gw-repo-glyph-dot${conflicted ? ' is-conflict' : ''}`} />}
      </span>
      <span className="gw-repo-identity-text">
        <span className="gw-repo-name">{matched?.name || repoDisplayName(dir)}</span>
        {hint && <span className="gw-repo-path-hint">{hint}</span>}
      </span>
      <ChevronDown size={13} className="gw-repo-caret" aria-hidden="true" />
    </button>
    {open && createPortal(
      <div ref={popoverRef} className="gw-repo-popover" style={layout} onKeyDown={onKeyDown}>
        <div className="gw-repo-popover-head">
          {searchable
            ? <label className="gw-repo-popover-search">
              <Search size={13} aria-hidden="true" />
              <input type="search" aria-label="筛选仓库" placeholder="筛选仓库名、路径或分支…" autoComplete="off" value={query} onChange={event => setQuery(event.target.value)} />
            </label>
            : <>
              <span className="gw-repo-popover-title">本地仓库</span>
              <span className="gw-repo-popover-count">{options.length} 个</span>
            </>}
        </div>
        <div className="gw-repo-popover-list" role="menu" aria-label="仓库列表">
          {visible.map(item => {
            const key = sharedPathKey(item.repoDir)
            const isCurrent = key === currentKey
            return <button
              key={key}
              type="button"
              role="menuitemradio"
              aria-checked={isCurrent}
              className={`gw-repo-option${isCurrent ? ' is-current' : ''}`}
              data-repo-dir={item.repoDir}
              title={item.repoDir}
              onClick={() => { close(); if (!isCurrent) onRepo(item.repoDir) }}
            >
              <span className="gw-repo-option-icon" aria-hidden="true"><Folder size={13} /></span>
              <span className="gw-repo-option-body">
                <span className="gw-repo-option-top">
                  <span className="gw-repo-option-name">{item.name}</span>
                  {item.branch && <span className="gw-repo-option-branch">{item.branch}</span>}
                  <span className="gw-repo-option-meta">
                    {item.state && <StateBadge state={item.state} />}
                    {isCurrent && <Check size={13} className="gw-repo-option-check" aria-hidden="true" />}
                  </span>
                </span>
                <span className="gw-repo-option-sub">
                  <span className="gw-repo-option-path">{item.repoDir}</span>
                  {(item.ahead > 0 || item.behind > 0) && <span className="gw-repo-option-sync">↑{item.ahead} ↓{item.behind}</span>}
                </span>
              </span>
            </button>
          })}
          {!visible.length && <div className="gw-repo-popover-empty">没有匹配的仓库</div>}
          {reposLoading && <div className="gw-repo-popover-loading" role="status">
            <LoaderCircle size={12} className="gw-spin" aria-hidden="true" />
            <span>正在扫描其他本地仓库…</span>
          </div>}
        </div>
        <div className="gw-repo-popover-foot">
          <button type="button" className="gw-repo-popover-act" onClick={() => { close(); onAddRepo() }}>
            <FolderPlus size={13} aria-hidden="true" />添加本地仓库…
          </button>
          {onOpenOverview && <button type="button" className="gw-repo-popover-act" onClick={() => { close(); onOpenOverview() }}>
            <LayoutGrid size={13} aria-hidden="true" />多仓总览
          </button>}
        </div>
      </div>,
      document.body
    )}
  </div>
}
