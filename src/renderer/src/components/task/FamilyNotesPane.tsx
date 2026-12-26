import { useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Lock, LockOpen, Pencil, StickyNote, Trash2 } from 'lucide-react'
import { FAMILY_NOTES_MAX, FAMILY_NOTE_MAX_CHARS, type FamilyNote } from '../../../../shared/family'
import { familyNotesAdd, familyNotesDelete, familyNotesToggleLock, familyNotesUpdate, fmtTime } from '../../api'
import { isComposingKey, ui } from '../../ui/interaction-center'

export interface FamilyNotesPaneProps {
  familyId: string
  notes: FamilyNote[]
  loading?: boolean
  onRefresh?: () => void
}

const ROLE_LABELS: Record<FamilyNote['authorType'], string> = { user: '用户', leader: '队长', worker: '队员' }

function shortFamilyId(familyId: string): string {
  return familyId.length > 18 ? `${familyId.slice(0, 17)}…` : familyId
}

/**
 * 家族临时备注面板（右侧抽屉「备注」页签，视觉基准 docs/plan/family-relay-notes-prototype.html §2）：
 * 家族坐标 + 容量计数、快速新增（Ctrl/Cmd+Enter）、最新在前列表（角色徽章 / 锁定 / 内联编辑 / 删除）。
 * 用户经 UI 拥有完整增改删与锁定权限，服务端强校验；失败统一 toast 呈现错误原文。
 */
export function FamilyNotesPane({ familyId, notes, loading = false, onRefresh }: FamilyNotesPaneProps) {
  const [draft, setDraft] = useState('')
  const [draftLocked, setDraftLocked] = useState(true)
  const [adding, setAdding] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [pendingNoteId, setPendingNoteId] = useState<string | null>(null)

  const sorted = [...notes].sort((a, b) => b.createdAt - a.createdAt)

  const handleAdd = async () => {
    const content = draft.trim()
    if (!content || adding || !familyId) return
    setAdding(true)
    try {
      const res = await familyNotesAdd({ familyId, content, locked: draftLocked })
      if (res.ok) {
        setDraft('')
        ui.toast.success('已添加家族备注')
        onRefresh?.()
      } else {
        ui.toast.error(res.error ?? '添加失败：家族备注已达上限或无权限')
      }
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '添加失败')
    } finally {
      setAdding(false)
    }
  }

  const handleComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return
    if (isComposingKey(event.nativeEvent)) return
    event.preventDefault()
    void handleAdd()
  }

  const handleToggleLock = async (note: FamilyNote) => {
    if (pendingNoteId) return
    setPendingNoteId(note.id)
    try {
      const res = await familyNotesToggleLock({ familyId, noteId: note.id, locked: !note.locked })
      if (res.ok) onRefresh?.()
      else ui.toast.error(res.error ?? '锁定状态更新失败')
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '锁定状态更新失败')
    } finally {
      setPendingNoteId(null)
    }
  }

  const startEdit = (note: FamilyNote) => {
    setEditingId(note.id)
    setEditDraft(note.content)
  }

  const cancelEdit = () => {
    setEditingId(null)
    setEditDraft('')
  }

  const commitEdit = async (note: FamilyNote) => {
    const content = editDraft.trim()
    if (!content || pendingNoteId) return
    setPendingNoteId(note.id)
    try {
      const res = await familyNotesUpdate({ familyId, noteId: note.id, content })
      if (res.ok) {
        cancelEdit()
        ui.toast.success('备注已更新')
        onRefresh?.()
      } else {
        ui.toast.error(res.error ?? '更新失败：该条目可能被用户锁定')
      }
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '更新失败')
    } finally {
      setPendingNoteId(null)
    }
  }

  const handleEditKeyDown = (note: FamilyNote) => (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      cancelEdit()
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      void commitEdit(note)
    }
  }

  const handleDelete = async (note: FamilyNote) => {
    if (pendingNoteId) return
    setPendingNoteId(note.id)
    try {
      const res = await familyNotesDelete({ familyId, noteId: note.id })
      if (res.ok) {
        ui.toast.success('已删除备注')
        onRefresh?.()
      } else {
        ui.toast.error(res.error ?? '删除失败：该条目可能被用户锁定')
      }
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '删除失败')
    } finally {
      setPendingNoteId(null)
    }
  }

  return (
    <div className="fn-pane">
      <div className="fn-header">
        <div className="fn-header-row">
          <span className="fn-title">
            <StickyNote size={14} aria-hidden="true" /> 家族临时备注
            <span className="fn-family-chip" title={familyId}>{shortFamilyId(familyId)}</span>
          </span>
          <span className="fn-count">{notes.length} / {FAMILY_NOTES_MAX}</span>
        </div>
        <p className="fn-desc">
          同家族全部接力棒、派单子任务与脑内会议实时共享，随本家族物理回收自动销毁。队长可整理非锁定条目，队员仅可追加。
        </p>
      </div>

      <div className="fn-composer">
        <textarea
          className="fn-textarea"
          placeholder="写一条本 Issue 家族跨阶段/跨派单必须共同遵守的临时约定（Ctrl+Enter 快速添加）…"
          aria-label="新增家族临时备注"
          maxLength={FAMILY_NOTE_MAX_CHARS}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleComposerKeyDown}
        />
        <div className="fn-composer-bar">
          <label className="fn-lock-check" title="开启后仅用户本人可修改或删除，队长不可擅改">
            <input type="checkbox" checked={draftLocked} onChange={(event) => setDraftLocked(event.target.checked)} />
            <span><Lock size={12} aria-hidden="true" /> 锁定保护（仅用户可改删）</span>
          </label>
          <div className="fn-composer-right">
            <span className="fn-char-count">{draft.length}/{FAMILY_NOTE_MAX_CHARS}</span>
            <button type="button" className="btn primary" disabled={adding || !draft.trim()} onClick={() => { void handleAdd() }}>
              添加备注
            </button>
          </div>
        </div>
      </div>

      <div className="fn-list">
        {sorted.length === 0 ? (
          <div className="fn-empty">
            {loading ? '正在载入家族备注…' : (
              <>
                还没有家族备注。<br />
                写一条本家族跨阶段必须共同遵守的临时约定，全部接力棒、派单子任务与脑内会议都会实时看到。
              </>
            )}
          </div>
        ) : sorted.map((note) => {
          const modified = Boolean(note.updatedBy) || note.updatedAt - note.createdAt > 1000
          const editing = editingId === note.id
          return (
            <article key={note.id} className={`fn-card${note.locked ? ' is-locked' : ''}`}>
              <div className="fn-card-head">
                <div className="fn-meta">
                  <span className={`fn-role-badge is-${note.authorType}`}>{ROLE_LABELS[note.authorType]}</span>
                  <span className="fn-author">{note.authorName}</span>
                  {note.stageLabel && <span className="fn-tag">{note.stageLabel}</span>}
                  {note.locked && (
                    <span className="fn-lock-pill">
                      <Lock size={10} aria-hidden="true" /> 已锁定
                    </span>
                  )}
                </div>
                {!editing && (
                  <div className="fn-actions">
                    <button
                      type="button"
                      className="fn-icon-btn"
                      title={note.locked ? '解锁（允许队长修改/删除）' : '锁定保护'}
                      disabled={pendingNoteId === note.id}
                      onClick={() => { void handleToggleLock(note) }}
                    >
                      {note.locked ? <LockOpen size={13} aria-hidden="true" /> : <Lock size={13} aria-hidden="true" />}
                    </button>
                    <button
                      type="button"
                      className="fn-icon-btn"
                      title="编辑"
                      disabled={pendingNoteId === note.id}
                      onClick={() => startEdit(note)}
                    >
                      <Pencil size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="fn-icon-btn is-danger"
                      title="删除"
                      disabled={pendingNoteId === note.id}
                      onClick={() => { void handleDelete(note) }}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>

              {editing ? (
                <div className="fn-edit">
                  <textarea
                    className="fn-textarea"
                    aria-label="编辑家族备注"
                    autoFocus
                    maxLength={FAMILY_NOTE_MAX_CHARS}
                    value={editDraft}
                    onChange={(event) => setEditDraft(event.target.value)}
                    onKeyDown={handleEditKeyDown(note)}
                  />
                  <div className="fn-edit-bar">
                    <span className="fn-char-count">{editDraft.length}/{FAMILY_NOTE_MAX_CHARS}</span>
                    <button type="button" className="btn primary" disabled={!editDraft.trim() || pendingNoteId === note.id} onClick={() => { void commitEdit(note) }}>
                      保存
                    </button>
                    <button type="button" className="btn" onClick={cancelEdit}>取消</button>
                  </div>
                </div>
              ) : (
                <div className="fn-body">{note.content}</div>
              )}

              <div className="fn-foot">
                <span className="fn-foot-source">{note.id}{note.sourceIssueId ? ` · ${note.sourceIssueId}` : ''}</span>
                <span className="fn-foot-time">
                  {modified
                    ? `${fmtTime(note.updatedAt)} · 由 ${note.updatedBy ?? note.authorName} 修改`
                    : fmtTime(note.createdAt)}
                </span>
              </div>
            </article>
          )
        })}
      </div>
    </div>
  )
}
