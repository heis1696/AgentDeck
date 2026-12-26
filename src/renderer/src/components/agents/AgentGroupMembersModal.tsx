import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, Check, Search, UserPlus, X } from 'lucide-react'
import type { AgentGroup, AgentInfo } from '../../api'
import { isSystemAgent } from '../../../../shared/triage'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'

export interface AgentGroupMembersModalProps {
  group: AgentGroup | null
  allGroups: AgentGroup[]
  agents: AgentInfo[]
  saving: boolean
  canWrite: boolean
  onClose: () => void
  onSaveMembers: (groupId: string, selectedAgentIds: Set<string>) => Promise<boolean>
}

export function AgentGroupMembersModal({
  group,
  allGroups,
  agents,
  saving,
  canWrite,
  onClose,
  onSaveMembers
}: AgentGroupMembersModalProps) {
  const [query, setQuery] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [localBusy, setLocalBusy] = useState(false)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const prevGroupIdRef = useRef<string | null>(null)

  const open = group !== null
  const isBusy = saving || localBusy

  const groupById = useMemo(
    () => new Map(allGroups.map((g) => [g.id, g])),
    [allGroups]
  )

  const executionAgents = useMemo(
    () => agents.filter((a) => !isSystemAgent(a)),
    [agents]
  )

  const initialMemberIds = useMemo(() => {
    if (!group) return new Set<string>()
    return new Set(executionAgents.filter((a) => a.groupId === group.id).map((a) => a.id))
  }, [executionAgents, group])

  useEffect(() => {
    const nextGroupId = group?.id ?? null
    if (nextGroupId !== prevGroupIdRef.current) {
      prevGroupIdRef.current = nextGroupId
      if (nextGroupId) {
        setQuery('')
        setSelectedIds(
          new Set(executionAgents.filter((a) => a.groupId === nextGroupId).map((a) => a.id))
        )
      }
    }
  }, [group, executionAgents])

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open,
    onClose: () => {
      if (!isBusy) onClose()
    },
    kind: 'modal',
    name: 'agent-group-members',
    trap: true,
    initialFocusRef: searchRef
  })

  // 排序：已在本组 → 未分组 → 在其他分组（同类保持原序）
  const sortedCandidates = useMemo(() => {
    if (!group) return []
    const rank = (a: AgentInfo): number => {
      if (a.groupId === group.id) return 0
      if (!a.groupId || !groupById.has(a.groupId)) return 1
      return 2
    }
    return [...executionAgents].sort((a, b) => rank(a) - rank(b))
  }, [executionAgents, group, groupById])

  const normalizedQuery = query.trim().toLowerCase()
  const visibleCandidates = useMemo(() => {
    if (!normalizedQuery) return sortedCandidates
    return sortedCandidates.filter((a) => {
      const currentGroup = a.groupId ? groupById.get(a.groupId) : undefined
      return [a.name, a.role, a.backend, a.model, currentGroup?.name]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(normalizedQuery)
    })
  }, [sortedCandidates, normalizedQuery, groupById])

  const ungroupedIds = useMemo(
    () => executionAgents.filter((a) => !a.groupId || !groupById.has(a.groupId)).map((a) => a.id),
    [executionAgents, groupById]
  )

  const diffStats = useMemo(() => {
    let added = 0
    let movedFromOther = 0
    let removed = 0
    for (const a of executionAgents) {
      const wasIn = initialMemberIds.has(a.id)
      const nowIn = selectedIds.has(a.id)
      if (!wasIn && nowIn) {
        added++
        if (a.groupId && groupById.has(a.groupId)) movedFromOther++
      } else if (wasIn && !nowIn) {
        removed++
      }
    }
    return { added, movedFromOther, removed, hasChanges: added > 0 || removed > 0 }
  }, [executionAgents, initialMemberIds, selectedIds, groupById])

  if (!group) return null

  const toggleAgent = (agentId: string) => {
    if (!canWrite || isBusy) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(agentId)) next.delete(agentId)
      else next.add(agentId)
      return next
    })
  }

  const selectAllUngrouped = () => {
    if (!canWrite || isBusy || ungroupedIds.length === 0) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const id of ungroupedIds) next.add(id)
      return next
    })
  }

  const clearSelection = () => {
    if (!canWrite || isBusy || selectedIds.size === 0) return
    setSelectedIds(new Set())
  }

  const handleSave = async () => {
    if (!canWrite || isBusy || !diffStats.hasChanges) return
    setLocalBusy(true)
    try {
      const ok = await onSaveMembers(group.id, selectedIds)
      if (ok) onClose()
    } finally {
      setLocalBusy(false)
    }
  }

  const summaryParts: string[] = []
  if (diffStats.added > 0) {
    summaryParts.push(
      diffStats.movedFromOther > 0
        ? `添加 ${diffStats.added} 个（含 ${diffStats.movedFromOther} 个从其他分组移入）`
        : `添加 ${diffStats.added} 个`
    )
  }
  if (diffStats.removed > 0) {
    summaryParts.push(`移出 ${diffStats.removed} 个至未分组`)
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
        className="dialog agm-dialog agm-members-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="agm-members-title"
      >
        <div className="agm-head">
          <h2 id="agm-members-title" className="agm-members-title">
            <span className="tm-group-dot" style={{ background: group.color }} aria-hidden="true" />
            <span>添加成员到「{group.name}」</span>
          </h2>
          <span className="agm-sub">已选 {selectedIds.size} / {executionAgents.length} 个执行 Agent</span>
        </div>

        <div className="agm-members-toolbar">
          <label className="tm-filter agm-members-search">
            <Search size={13} aria-hidden="true" />
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索 Agent 名称、角色、后端或当前分组…"
              aria-label="筛选可选 Agent"
            />
            {query && (
              <button
                type="button"
                className="tm-filter-clear"
                aria-label="清空成员搜索"
                onClick={() => setQuery('')}
              >
                <X size={12} />
              </button>
            )}
          </label>
          <div className="agm-members-quick-acts">
            {ungroupedIds.length > 0 && (
              <button
                type="button"
                className="btn sm"
                disabled={!canWrite || isBusy}
                onClick={selectAllUngrouped}
              >
                全选未分组 ({ungroupedIds.length})
              </button>
            )}
            <button
              type="button"
              className="btn sm"
              disabled={!canWrite || isBusy || selectedIds.size === 0}
              onClick={clearSelection}
            >
              清空已选
            </button>
          </div>
        </div>

        <div className="agm-members-list" role="listbox" aria-multiselectable="true" aria-label="选择分组成员">
          {visibleCandidates.length === 0 ? (
            <div className="agm-empty">
              {executionAgents.length === 0
                ? '暂无可添加的执行 Agent。'
                : '没有匹配的 Agent，试试清空搜索词。'}
            </div>
          ) : (
            visibleCandidates.map((a) => {
              const checked = selectedIds.has(a.id)
              const currentGroup = a.groupId ? groupById.get(a.groupId) : undefined
              const inThisGroup = currentGroup?.id === group.id
              const inOtherGroup = Boolean(currentGroup && !inThisGroup)
              return (
                <button
                  key={a.id}
                  type="button"
                  role="option"
                  aria-selected={checked}
                  className={`agm-member-item ${checked ? 'is-checked' : ''}`}
                  disabled={!canWrite || isBusy}
                  onClick={() => toggleAgent(a.id)}
                >
                  <span className={`agm-check ${checked ? 'is-checked' : ''}`} aria-hidden="true">
                    {checked && <Check size={12} />}
                  </span>
                  <span className="agent-avatar sm" style={{ background: a.color }}>
                    {a.name.slice(0, 1)}
                  </span>
                  <span className="agm-member-main">
                    <span className="agm-member-top">
                      <span className="agm-member-name">{a.name}</span>
                      <span className="agm-member-backend">{a.backend}</span>
                    </span>
                    <span className="agm-member-role">{a.role || a.note || '未设定位'}</span>
                  </span>
                  <span className="agm-member-status">
                    {inThisGroup ? (
                      checked ? (
                        <span className="agm-member-tag is-current">已在本组</span>
                      ) : (
                        <span className="agm-member-tag is-leaving">将移出</span>
                      )
                    ) : inOtherGroup && currentGroup ? (
                      <span className="agm-member-tag is-other" title={`当前属于「${currentGroup.name}」`}>
                        <span className="tm-group-dot" style={{ background: currentGroup.color }} aria-hidden="true" />
                        <span>{currentGroup.name}</span>
                        {checked && <span className="agm-member-transfer"><ArrowRight size={11} aria-hidden="true" />移入</span>}
                      </span>
                    ) : (
                      <span className="agm-member-tag is-ungrouped">
                        {checked ? '将加入' : '未分组'}
                      </span>
                    )}
                  </span>
                </button>
              )
            })
          )}
        </div>

        <div className="dialog-footer">
          <span className="hint">
            {summaryParts.length > 0
              ? `保存后将：${summaryParts.join('；')}`
              : '勾选要归入此分组的 Agent，取消勾选则移回「未分组」'}
          </span>
          <div className="as-modal-acts">
            <button type="button" className="btn" disabled={isBusy} onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={!canWrite || isBusy || !diffStats.hasChanges}
              onClick={() => void handleSave()}
            >
              <UserPlus size={13} aria-hidden="true" />
              {isBusy ? '保存中…' : '保存成员'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
