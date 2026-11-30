import { useCallback, useEffect, useMemo, useState } from 'react'
import { BookMarked, FolderOpen, Pencil, Pin, PinOff, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import {
  workspaceMemoryDelete,
  workspaceMemoryList,
  workspaceMemoryOpenDir,
  workspaceMemorySetPinned,
  workspaceMemoryUpsert,
  type MemoryCategory,
  type WorkspaceMemoryEntryView
} from '../api'
import {
  MEMORY_CATEGORIES,
  WORKSPACE_MEMORY_MAX_CONTENT_CHARS,
  WORKSPACE_MEMORY_MAX_ENTRIES,
  WORKSPACE_MEMORY_MAX_REFS,
  WORKSPACE_MEMORY_MAX_TITLE_CHARS
} from '../../../shared/workspace-memory'
import { ui } from '../ui/interaction-center'

const CATEGORY_LABEL: Record<MemoryCategory, string> = {
  pitfall: '避坑',
  decision: '决策',
  preference: '偏好',
  context: '背景'
}

const FRESHNESS_LABEL: Record<'fresh' | 'drifted' | 'broken', string> = {
  fresh: '正常',
  drifted: '已漂移',
  broken: '文件失效'
}

interface EditorDraft {
  mode: 'create' | 'edit'
  id: string
  category: MemoryCategory
  title: string
  content: string
  refsText: string
  pinned: boolean
}

function emptyDraft(): EditorDraft {
  return {
    mode: 'create',
    id: '',
    category: 'pitfall',
    title: '',
    content: '',
    refsText: '',
    pinned: true
  }
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

export function WorkspaceMemoryDrawer({
  open,
  dir,
  onClose,
  onChanged
}: {
  open: boolean
  dir: string
  onClose: () => void
  onChanged?: () => void
}) {
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [workspaceRoot, setWorkspaceRoot] = useState<string>('')
  const [entries, setEntries] = useState<WorkspaceMemoryEntryView[]>([])
  const [filter, setFilter] = useState<'all' | MemoryCategory>('all')
  const [draft, setDraft] = useState<EditorDraft | null>(null)

  const load = useCallback(async () => {
    if (!dir) return
    setLoading(true)
    setError(null)
    try {
      const res = await workspaceMemoryList(dir)
      if (!res.ok) {
        setError(res.error ?? '读取工作区记忆失败')
        setEntries([])
      } else {
        setWorkspaceRoot(res.workspaceRoot ?? dir)
        setEntries(res.entries)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [dir])

  useEffect(() => {
    if (!open) {
      setDraft(null)
      return
    }
    void load()
  }, [open, load])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (draft) setDraft(null)
        else onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, draft, onClose])

  const filtered = useMemo(
    () => (filter === 'all' ? entries : entries.filter((e) => e.category === filter)),
    [entries, filter]
  )

  const staleCount = useMemo(
    () => entries.filter((e) => e.freshness.state !== 'fresh').length,
    [entries]
  )

  if (!open) return null

  const saveDraft = async () => {
    if (!draft || busy) return
    const title = draft.title.trim()
    const content = draft.content.trim()
    if (!title || !content) {
      ui.toast.error('标题与正文不能为空')
      return
    }
    const refs = draft.refsText
      .split(/[\n,]+/)
      .map((item) => item.trim())
      .filter(Boolean)
    if (refs.length > WORKSPACE_MEMORY_MAX_REFS) {
      ui.toast.error(`单条最多关联 ${WORKSPACE_MEMORY_MAX_REFS} 个文件`)
      return
    }
    setBusy(true)
    try {
      const res = await workspaceMemoryUpsert(dir, {
        ...(draft.id.trim() ? { id: draft.id.trim() } : {}),
        category: draft.category,
        title,
        content,
        refs,
        pinned: draft.pinned
      })
      if (!res.ok) {
        ui.toast.error(res.error ?? '保存记忆失败')
        return
      }
      if (res.warning) ui.toast.info(res.warning)
      else ui.toast.success(draft.mode === 'create' ? '已新增工作区记忆' : '已更新工作区记忆')
      setDraft(null)
      await load()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const togglePin = async (entry: WorkspaceMemoryEntryView) => {
    if (busy) return
    setBusy(true)
    try {
      const res = await workspaceMemorySetPinned(dir, entry.id, !entry.pinned)
      if (!res.ok) {
        ui.toast.error(res.error ?? '切换锁定状态失败')
        return
      }
      ui.toast.success(!entry.pinned ? '已锁定（Agent 不可自动改写）' : '已解除锁定')
      await load()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const removeEntry = async (entry: WorkspaceMemoryEntryView) => {
    if (busy) return
    const confirmed = await ui.confirm({
      title: `删除记忆「${entry.title}」？`,
      body: '删除后不可恢复，后续任务将不再读取该条避坑记忆。',
      danger: true,
      confirmText: '删除'
    })
    if (!confirmed) return
    setBusy(true)
    try {
      const res = await workspaceMemoryDelete(dir, entry.id)
      if (!res.ok) {
        ui.toast.error(res.error ?? '删除失败')
        return
      }
      ui.toast.success('已删除工作区记忆')
      await load()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const openStorageDir = async () => {
    const res = await workspaceMemoryOpenDir(dir)
    if (!res.ok) ui.toast.error(res.error ?? '无法打开存储目录')
  }

  const repoName = (workspaceRoot || dir).split(/[\\/]/).pop() || dir

  return (
    <div className="overlay wm-overlay" role="dialog" aria-modal="true" aria-label="项目避坑记忆" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="wm-drawer">
        <header className="wm-head">
          <div className="wm-title-group">
            <BookMarked size={16} aria-hidden="true" />
            <div>
              <h3>项目避坑记忆</h3>
              <p className="wm-subtitle" title={workspaceRoot || dir}>
                {repoName} · {entries.length}/{WORKSPACE_MEMORY_MAX_ENTRIES} 条
                {staleCount > 0 ? ` · ${staleCount} 条待核实` : ''}
              </p>
            </div>
          </div>
          <div className="wm-head-actions">
            <button
              type="button"
              className="btn primary"
              onClick={() => setDraft(emptyDraft())}
              disabled={busy || entries.length >= WORKSPACE_MEMORY_MAX_ENTRIES}
            >
              <Plus size={13} aria-hidden="true" /> 新建
            </button>
            <button type="button" className="icon-btn" onClick={() => void load()} title="刷新并重新校验文件鲜度" aria-label="刷新记忆">
              <RefreshCw size={14} className={loading ? 'spin' : undefined} aria-hidden="true" />
            </button>
            <button type="button" className="icon-btn" onClick={() => void openStorageDir()} title="在文件管理器打开托管目录" aria-label="打开记忆存储目录">
              <FolderOpen size={14} aria-hidden="true" />
            </button>
            <button type="button" className="icon-btn" onClick={onClose} title="关闭" aria-label="关闭项目记忆面板">
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="wm-filters" role="tablist" aria-label="记忆分类筛选">
          <button type="button" className={filter === 'all' ? 'wm-filter is-active' : 'wm-filter'} onClick={() => setFilter('all')}>
            全部 ({entries.length})
          </button>
          {MEMORY_CATEGORIES.map((cat) => {
            const count = entries.filter((e) => e.category === cat).length
            return (
              <button
                key={cat}
                type="button"
                className={filter === cat ? 'wm-filter is-active' : 'wm-filter'}
                onClick={() => setFilter(cat)}
              >
                {CATEGORY_LABEL[cat]} ({count})
              </button>
            )
          })}
        </div>

        {draft && (
          <section className="wm-editor" aria-label={draft.mode === 'create' ? '新建工作区记忆' : '编辑工作区记忆'}>
            <div className="wm-editor-row">
              <label className="field">
                <span>分类</span>
                <select
                  value={draft.category}
                  onChange={(e) => setDraft({ ...draft, category: e.target.value as MemoryCategory })}
                >
                  {MEMORY_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>{CATEGORY_LABEL[cat]}（{cat}）</option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>条目 ID（可选，小写字母/数字/._-）</span>
                <input
                  value={draft.id}
                  readOnly={draft.mode === 'edit'}
                  placeholder="留空由系统自动生成"
                  onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                />
              </label>
            </div>
            <label className="field">
              <span>一句话标题 *（{draft.title.length}/{WORKSPACE_MEMORY_MAX_TITLE_CHARS}）</span>
              <input
                value={draft.title}
                maxLength={WORKSPACE_MEMORY_MAX_TITLE_CHARS}
                placeholder="如：Windows 下 spawn .cmd 必须先经 cli-locator 解析"
                onChange={(e) => setDraft({ ...draft, title: e.target.value })}
              />
            </label>
            <label className="field">
              <span>关联文件相对路径（最多 {WORKSPACE_MEMORY_MAX_REFS} 个，逗号或换行分隔，用于自动检测过时）</span>
              <input
                value={draft.refsText}
                placeholder="如：src/main/backends/cli-locator.ts, src/main/runner.ts"
                onChange={(e) => setDraft({ ...draft, refsText: e.target.value })}
              />
            </label>
            <label className="field">
              <span>正文 *（触发条件、原因与正确做法 · {draft.content.length}/{WORKSPACE_MEMORY_MAX_CONTENT_CHARS}）</span>
              <textarea
                rows={4}
                value={draft.content}
                maxLength={WORKSPACE_MEMORY_MAX_CONTENT_CHARS}
                placeholder="写清为什么会踩坑、正确做法或绝对不能破坏的约束…"
                onChange={(e) => setDraft({ ...draft, content: e.target.value })}
              />
            </label>
            <div className="wm-editor-foot">
              <label className="wm-pin-check">
                <input
                  type="checkbox"
                  checked={draft.pinned}
                  onChange={(e) => setDraft({ ...draft, pinned: e.target.checked })}
                />
                <span>锁定条目（pinned，防止 Agent 自动修改或删除）</span>
              </label>
              <div className="wm-editor-actions">
                <button type="button" className="btn" onClick={() => setDraft(null)} disabled={busy}>取消</button>
                <button type="button" className="btn primary" onClick={() => void saveDraft()} disabled={busy}>
                  {busy ? '保存中…' : '保存'}
                </button>
              </div>
            </div>
          </section>
        )}

        <div className="wm-body">
          {error ? (
            <div className="wm-empty is-error">{error}</div>
          ) : loading && entries.length === 0 ? (
            <div className="wm-empty">正在加载并校验文件鲜度…</div>
          ) : filtered.length === 0 ? (
            <div className="wm-empty">
              {entries.length === 0
                ? '当前工作区还没有记忆。队长或单兵任务执行时会自动沉淀踩坑经验，也可以点右上角「新建」手动录入你的偏好或红线。'
                : '当前分类下没有条目。'}
            </div>
          ) : (
            <ul className="wm-list">
              {filtered.map((entry) => {
                const state = entry.freshness.state
                const freshnessDetail = state === 'drifted'
                  ? (entry.freshness.driftCommits
                      ? `关联文件已提交变更 +${entry.freshness.driftCommits} 次：${entry.freshness.changedRefs?.join(', ') ?? ''}`
                      : `关联文件内容已变动：${entry.freshness.changedRefs?.join(', ') ?? ''}`)
                  : state === 'broken'
                    ? `关联文件已缺失：${entry.freshness.missingRefs?.join(', ') ?? ''}`
                    : '关联文件未变动'
                return (
                  <li key={entry.id} className="wm-card">
                    <div className="wm-card-head">
                      <span className={`wm-badge is-${entry.category}`}>{CATEGORY_LABEL[entry.category]}</span>
                      <span className={`wm-fresh is-${state}`} title={freshnessDetail}>
                        {FRESHNESS_LABEL[state]}
                        {state === 'drifted' && entry.freshness.driftCommits ? ` (+${entry.freshness.driftCommits})` : ''}
                      </span>
                      <strong className="wm-card-title">{entry.title}</strong>
                      <code className="wm-card-id">{entry.id}</code>
                      <div className="wm-card-actions">
                        <button
                          type="button"
                          className={entry.pinned ? 'icon-btn is-pinned' : 'icon-btn'}
                          onClick={() => void togglePin(entry)}
                          title={entry.pinned ? '已锁定（点此解锁）' : '未锁定（点此锁定防 Agent 改写）'}
                          aria-label={entry.pinned ? '解除锁定' : '锁定记忆'}
                        >
                          {entry.pinned ? <Pin size={13} aria-hidden="true" /> : <PinOff size={13} aria-hidden="true" />}
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          onClick={() => setDraft({
                            mode: 'edit',
                            id: entry.id,
                            category: entry.category,
                            title: entry.title,
                            content: entry.content,
                            refsText: entry.refs.join(', '),
                            pinned: entry.pinned
                          })}
                          title="编辑条目"
                          aria-label="编辑记忆"
                        >
                          <Pencil size={13} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          onClick={() => void removeEntry(entry)}
                          title="删除条目"
                          aria-label="删除记忆"
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                    <p className="wm-card-content">{entry.content}</p>
                    {entry.refs.length > 0 && (
                      <div className="wm-refs">
                        {entry.refs.map((ref) => {
                          const broken = entry.freshness.missingRefs?.includes(ref)
                          const changed = entry.freshness.changedRefs?.includes(ref)
                          return (
                            <span
                              key={ref}
                              className={broken ? 'wm-ref is-broken' : changed ? 'wm-ref is-changed' : 'wm-ref'}
                            >
                              {ref}
                            </span>
                          )
                        })}
                      </div>
                    )}
                    <div className="wm-card-meta">
                      <span>
                        来源：{entry.updatedBy.kind === 'user' ? '用户手动' : `Agent · ${entry.updatedBy.label}`}
                      </span>
                      <span>更新：{formatTime(entry.updatedAt)}</span>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  )
}
