import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ArrowDown, ArrowUp, Pencil, Trash2, UserPlus } from 'lucide-react'
import { AGENT_SWATCH_COLORS } from '../../../../shared/forge'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { isComposingKey, ui } from '../../ui/interaction-center'
import type { AgentGroupItem } from './AgentGroupFilterBar'

export interface AgentGroupManagerModalProps {
  open: boolean
  groups: AgentGroupItem[]
  memberCounts: Record<string, number>
  saving: boolean
  canWrite: boolean
  createMode?: boolean
  initialEditGroupId?: string | null
  onClose: () => void
  onSaveGroups: (nextGroups: AgentGroupItem[]) => Promise<boolean>
  onCreateGroupId: () => Promise<string>
  onManageMembers?: (groupId: string) => void
}

function reindexGroups(list: AgentGroupItem[]): AgentGroupItem[] {
  return list.map((g, index) => ({ ...g, order: index }))
}

function buildUpdatedGroup(
  base: AgentGroupItem,
  name: string,
  color: string,
  rawDescription: string
): AgentGroupItem {
  const description = rawDescription.trim()
  const { description: _prev, ...rest } = base
  return description
    ? { ...rest, name, color, description }
    : { ...rest, name, color }
}

export function AgentGroupManagerModal({
  open,
  groups,
  memberCounts,
  saving,
  canWrite,
  initialEditGroupId,
  createMode = false,
  onClose,
  onSaveGroups,
  onCreateGroupId,
  onManageMembers
}: AgentGroupManagerModalProps) {
  const [localBusy, setLocalBusy] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [newColor, setNewColor] = useState<string>(AGENT_SWATCH_COLORS[0])
  const [createError, setCreateError] = useState<string | null>(null)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editDesc, setEditDesc] = useState('')
  const [editColor, setEditColor] = useState<string>(AGENT_SWATCH_COLORS[0])
  const [editError, setEditError] = useState<string | null>(null)

  const prevOpenRef = useRef(false)
  const prevInitialEditRef = useRef<string | null | undefined>(undefined)

  const isBusy = saving || localBusy

  const sortedGroups = useMemo(
    () => [...groups].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt),
    [groups]
  )

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open,
    onClose: () => {
      if (!isBusy) onClose()
    },
    kind: 'modal',
    name: 'agent-group-manager',
    trap: true
  })

  useEffect(() => {
    const wasOpen = prevOpenRef.current
    prevOpenRef.current = open

    if (!open) {
      prevInitialEditRef.current = undefined
      if (wasOpen) {
        setEditingId(null)
        setCreateError(null)
        setEditError(null)
      }
      return
    }

    const initialChanged = prevInitialEditRef.current !== initialEditGroupId
    prevInitialEditRef.current = initialEditGroupId

    if (!wasOpen) {
      setNewName('')
      setNewDesc('')
      setNewColor(AGENT_SWATCH_COLORS[groups.length % AGENT_SWATCH_COLORS.length] ?? AGENT_SWATCH_COLORS[0])
      setCreateError(null)
      setEditError(null)
      if (initialEditGroupId) {
        const target = groups.find((g) => g.id === initialEditGroupId)
        if (target) {
          setEditingId(target.id)
          setEditName(target.name)
          setEditDesc(target.description ?? '')
          setEditColor(target.color)
          return
        }
      }
      setEditingId(null)
      return
    }

    if (initialChanged && initialEditGroupId) {
      const target = groups.find((g) => g.id === initialEditGroupId)
      if (target) {
        setEditingId(target.id)
        setEditName(target.name)
        setEditDesc(target.description ?? '')
        setEditColor(target.color)
        setEditError(null)
      }
    }
  }, [open, initialEditGroupId, groups])

  if (!open) return null

  const validateGroupName = (rawName: string, excludeId?: string): string | null => {
    const trimmed = rawName.trim()
    if (!trimmed) return '请输入分组名称'
    const lower = trimmed.toLowerCase()
    const duplicate = groups.some(
      (g) => g.id !== excludeId && g.name.trim().toLowerCase() === lower
    )
    if (duplicate) return `已存在同名分组「${trimmed}」`
    return null
  }

  const handleCreate = async () => {
    if (!canWrite || isBusy) return
    const err = validateGroupName(newName)
    if (err) {
      setCreateError(err)
      return
    }
    setCreateError(null)
    setLocalBusy(true)
    try {
      const id = await onCreateGroupId()
      if (!id) {
        setCreateError('生成分组 ID 失败，请重试')
        return
      }
      const desc = newDesc.trim()
      const created: AgentGroupItem = {
        id,
        name: newName.trim(),
        color: newColor,
        ...(desc ? { description: desc } : {}),
        order: sortedGroups.length,
        createdAt: Date.now()
      }
      const next = reindexGroups([...sortedGroups, created])
      const ok = await onSaveGroups(next)
      if (ok) {
        setNewName('')
        setNewDesc('')
        setNewColor(AGENT_SWATCH_COLORS[next.length % AGENT_SWATCH_COLORS.length] ?? AGENT_SWATCH_COLORS[0])
        setCreateError(null)
      } else {
        setCreateError('保存分组失败，请重试')
      }
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : '创建分组失败，请重试')
    } finally {
      setLocalBusy(false)
    }
  }

  const startEdit = (group: AgentGroupItem) => {
    if (!canWrite || isBusy) return
    setEditingId(group.id)
    setEditName(group.name)
    setEditDesc(group.description ?? '')
    setEditColor(group.color)
    setEditError(null)
  }

  const cancelEdit = () => {
    setEditingId(null)
    setEditError(null)
  }

  const handleSaveEdit = async (groupId: string) => {
    if (!canWrite || isBusy) return
    const err = validateGroupName(editName, groupId)
    if (err) {
      setEditError(err)
      return
    }
    setEditError(null)
    setLocalBusy(true)
    try {
      const next = reindexGroups(
        sortedGroups.map((g) =>
          g.id === groupId ? buildUpdatedGroup(g, editName.trim(), editColor, editDesc) : g
        )
      )
      const ok = await onSaveGroups(next)
      if (ok) {
        setEditingId(null)
        setEditError(null)
      } else {
        setEditError('保存修改失败，请重试')
      }
    } catch (e) {
      setEditError(e instanceof Error ? e.message : '保存修改失败，请重试')
    } finally {
      setLocalBusy(false)
    }
  }

  const handleMove = async (index: number, delta: -1 | 1) => {
    if (!canWrite || isBusy) return
    const targetIndex = index + delta
    if (targetIndex < 0 || targetIndex >= sortedGroups.length) return
    const reordered = [...sortedGroups]
    const [moved] = reordered.splice(index, 1)
    reordered.splice(targetIndex, 0, moved)
    setLocalBusy(true)
    try {
      await onSaveGroups(reindexGroups(reordered))
    } finally {
      setLocalBusy(false)
    }
  }

  const handleDelete = async (group: AgentGroupItem) => {
    if (!canWrite || isBusy) return
    const memberCount = memberCounts[group.id] ?? 0
    const confirmed = await ui.confirm({
      title: `删除分组「${group.name}」？`,
      body:
        memberCount > 0
          ? `该分组内有 ${memberCount} 个 Agent，删除分组不会删除它们，成员将自动归入「未分组」。`
          : `删除空分组「${group.name}」？`,
      danger: true,
      confirmText: '删除'
    })
    if (!confirmed) return
    setLocalBusy(true)
    try {
      const next = reindexGroups(sortedGroups.filter((g) => g.id !== group.id))
      const ok = await onSaveGroups(next)
      if (ok && editingId === group.id) {
        setEditingId(null)
        setEditError(null)
      }
    } finally {
      setLocalBusy(false)
    }
  }

  const onCreateKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isComposingKey(e.nativeEvent)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      void handleCreate()
    }
  }

  const onEditKeyDown = (groupId: string) => (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isComposingKey(e.nativeEvent)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      void handleSaveEdit(groupId)
    }
  }

  return (
    <div
      className="overlay"
      ref={layerRef}
      onClick={(e) => {
        if (!isBusy && e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="dialog agm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="agm-dialog-title"
      >
        <div className="agm-head">
          <h2 id="agm-dialog-title">{createMode ? '创建分组' : '管理 Agent 分组'}</h2>
          <span className="agm-sub">拖拽卡片或通过快捷菜单归类 · 共 {sortedGroups.length} 个分组</span>
        </div>

        <div className="agm-create-box">
          <div className="agm-create-row">
            <input
              type="text"
              className="agm-input"
              value={newName}
              maxLength={32}
              placeholder="新分组名称（如：前端工程、架构评审）"
              aria-label="新分组名称"
              disabled={!canWrite || isBusy}
              autoFocus={createMode || !initialEditGroupId}
              onChange={(e) => {
                setNewName(e.target.value)
                if (createError) setCreateError(null)
              }}
              onKeyDown={onCreateKeyDown}
            />
            <button
              type="button"
              className="btn primary sm"
              disabled={!canWrite || isBusy}
              onClick={() => void handleCreate()}
            >
              {isBusy ? '保存中…' : '创建分组'}
            </button>
          </div>

          <div className="agm-create-row">
            <input
              type="text"
              className="agm-input"
              value={newDesc}
              maxLength={120}
              placeholder="可选说明（如：负责 UI 与组件交付的成员）"
              aria-label="新分组说明"
              disabled={!canWrite || isBusy}
              onChange={(e) => setNewDesc(e.target.value)}
              onKeyDown={onCreateKeyDown}
            />
          </div>

          <div className="agm-swatches" role="group" aria-label="选择新分组标识色">
            <span className="agm-swatches-label">标识色</span>
            {AGENT_SWATCH_COLORS.map((hex) => {
              const active = newColor.toLowerCase() === hex.toLowerCase()
              return (
                <button
                  key={hex}
                  type="button"
                  className={`agm-swatch ${active ? 'is-active' : ''}`}
                  style={{ background: hex }}
                  aria-label={`选择分组色 ${hex}`}
                  aria-pressed={active}
                  disabled={!canWrite || isBusy}
                  onClick={() => setNewColor(hex)}
                />
              )
            })}
          </div>

          {createError && (
            <div className="agm-error" role="alert">
              {createError}
            </div>
          )}
        </div>

        <div className="agm-list">
          {sortedGroups.length === 0 ? (
            <div className="agm-empty">
              还没有自定义分组——在上方创建一个，把常用 Agent 按职责归类。
            </div>
          ) : (
            sortedGroups.map((g, index) => {
              const isEditing = editingId === g.id
              const memberCount = memberCounts[g.id] ?? 0
              if (isEditing) {
                return (
                  <div className="agm-row is-editing" key={g.id}>
                    <div className="agm-edit-form">
                      <div className="agm-create-row">
                        <input
                          type="text"
                          className="agm-input"
                          value={editName}
                          maxLength={32}
                          placeholder="分组名称"
                          aria-label={`编辑分组 ${g.name} 名称`}
                          disabled={!canWrite || isBusy}
                          autoFocus
                          onChange={(e) => {
                            setEditName(e.target.value)
                            if (editError) setEditError(null)
                          }}
                          onKeyDown={onEditKeyDown(g.id)}
                        />
                      </div>

                      <div className="agm-create-row">
                        <input
                          type="text"
                          className="agm-input"
                          value={editDesc}
                          maxLength={120}
                          placeholder="可选说明"
                          aria-label={`编辑分组 ${g.name} 说明`}
                          disabled={!canWrite || isBusy}
                          onChange={(e) => setEditDesc(e.target.value)}
                          onKeyDown={onEditKeyDown(g.id)}
                        />
                      </div>

                      <div className="agm-swatches" role="group" aria-label={`选择分组 ${g.name} 标识色`}>
                        <span className="agm-swatches-label">标识色</span>
                        {AGENT_SWATCH_COLORS.map((hex) => {
                          const active = editColor.toLowerCase() === hex.toLowerCase()
                          return (
                            <button
                              key={hex}
                              type="button"
                              className={`agm-swatch ${active ? 'is-active' : ''}`}
                              style={{ background: hex }}
                              aria-label={`选择分组色 ${hex}`}
                              aria-pressed={active}
                              disabled={!canWrite || isBusy}
                              onClick={() => setEditColor(hex)}
                            />
                          )
                        })}
                      </div>

                      {editError && (
                        <div className="agm-error" role="alert">
                          {editError}
                        </div>
                      )}

                      <div className="agm-edit-acts">
                        <button
                          type="button"
                          className="btn sm"
                          disabled={isBusy}
                          onClick={cancelEdit}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn primary sm"
                          disabled={!canWrite || isBusy}
                          onClick={() => void handleSaveEdit(g.id)}
                        >
                          保存
                        </button>
                      </div>
                    </div>
                  </div>
                )
              }

              return (
                <div className="agm-row" key={g.id}>
                  <div className="agm-row-main">
                    <span className="tm-group-dot" style={{ background: g.color }} aria-hidden="true" />
                    <div className="agm-row-text">
                      <div className="agm-row-name">
                        <span>{g.name}</span>
                        <span className="tm-group-count">{memberCount} 成员</span>
                      </div>
                      {g.description && (
                        <div className="agm-row-desc" title={g.description}>
                          {g.description}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="agm-row-acts">
                    {onManageMembers && (
                      <button
                        type="button"
                        className="tm-act"
                        title={`添加或管理「${g.name}」成员`}
                        aria-label={`添加成员到分组 ${g.name}`}
                        disabled={!canWrite || isBusy}
                        onClick={() => onManageMembers(g.id)}
                      >
                        <UserPlus size={13} aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      className="tm-act"
                      title="上移"
                      aria-label={`上移分组 ${g.name}`}
                      disabled={!canWrite || isBusy || index === 0}
                      onClick={() => void handleMove(index, -1)}
                    >
                      <ArrowUp size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="tm-act"
                      title="下移"
                      aria-label={`下移分组 ${g.name}`}
                      disabled={!canWrite || isBusy || index === sortedGroups.length - 1}
                      onClick={() => void handleMove(index, 1)}
                    >
                      <ArrowDown size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="tm-act"
                      title="编辑分组"
                      aria-label={`编辑分组 ${g.name}`}
                      disabled={!canWrite || isBusy}
                      onClick={() => startEdit(g)}
                    >
                      <Pencil size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="tm-act tm-act-danger"
                      title="删除分组"
                      aria-label={`删除分组 ${g.name}`}
                      disabled={!canWrite || isBusy}
                      onClick={() => void handleDelete(g)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>

        <div className="dialog-footer">
          <span className="hint">仅作用于「团队编制」执行 Agent；保存于本机 agent-groups.json</span>
          <div className="as-modal-acts">
            <button
              type="button"
              className="btn primary"
              disabled={isBusy}
              onClick={onClose}
            >
              完成
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
