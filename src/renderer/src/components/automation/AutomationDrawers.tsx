import { useMemo, useState } from 'react'
import { ExternalLink, Pencil, Play, Plus, RefreshCw, Save, Star, Trash2, X, Zap } from 'lucide-react'
import type { Automation, AutomationRunRecord } from '../../../../shared/types'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import {
  ACTIVE_WORKSPACE_TOKEN,
  BUILTIN_PLAYBOOKS,
  builtinToPlaybookItem,
  formatDurationCompact,
  formatShortClock,
  interpolatePromptPreview,
  runStatusMeta,
  type PlaybookItem
} from './automationModel'
import { RunStatusIcon } from './automationIcons'

export type AutomationDrawerKind = 'runs' | 'playbooks' | null

export function AutomationDrawers({
  drawer,
  onClose,
  allRuns,
  onRefreshRuns,
  runsLoading,
  userPlaybooks,
  itemsById,
  activeWorkspace,
  onSelectLaunchpadPlaybook,
  onSaveBuiltinPlaybook,
  onTogglePinPlaybook,
  onEditPlaybook,
  onDeleteAutomation,
  onCreatePlaybook,
  onPromotePlaybookToPatrol,
  onOpenTask,
  pendingIds
}: {
  drawer: AutomationDrawerKind
  onClose: () => void
  allRuns: AutomationRunRecord[]
  onRefreshRuns: () => void
  runsLoading: boolean
  userPlaybooks: PlaybookItem[]
  itemsById: Record<string, Automation>
  activeWorkspace: string
  onSelectLaunchpadPlaybook: (id: string) => void
  onSaveBuiltinPlaybook: (item: PlaybookItem) => void
  onTogglePinPlaybook: (item: PlaybookItem) => void
  onEditPlaybook: (item: PlaybookItem) => void
  onDeleteAutomation: (item: Automation) => void
  onCreatePlaybook: () => void
  onPromotePlaybookToPatrol: (draft: {
    name: string
    description: string
    prompt: string
    workdir: string
    agentId?: string
    outputMode: PlaybookItem['outputMode']
  }) => void
  onOpenTask?: (taskId: string) => void
  pendingIds: readonly string[]
}) {
  const [runFilter, setRunFilter] = useState<'all' | 'attention' | 'ok' | 'skip'>('all')
  const [pbQuery, setPbQuery] = useState('')

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open: drawer !== null,
    onClose,
    kind: 'modal',
    name: 'automation-drawer',
    trap: true
  })

  const filteredRuns = useMemo(() => {
    if (runFilter === 'all') return allRuns
    if (runFilter === 'attention') return allRuns.filter((r) => r.status === 'alert' || r.status === 'failed')
    if (runFilter === 'ok') return allRuns.filter((r) => r.status === 'ok' || r.status === 'running')
    return allRuns.filter((r) => r.status === 'skipped_no_change' || r.status === 'skipped_quota_low')
  }, [allRuns, runFilter])

  const builtinItems = useMemo(() => BUILTIN_PLAYBOOKS.map(builtinToPlaybookItem), [])
  const filteredUserPlaybooks = useMemo(() => {
    const q = pbQuery.trim().toLowerCase()
    if (!q) return userPlaybooks
    return userPlaybooks.filter((p) => `${p.name} ${p.description} ${p.prompt}`.toLowerCase().includes(q))
  }, [userPlaybooks, pbQuery])
  const filteredBuiltinPlaybooks = useMemo(() => {
    const q = pbQuery.trim().toLowerCase()
    if (!q) return builtinItems
    return builtinItems.filter((p) => `${p.name} ${p.description} ${p.prompt}`.toLowerCase().includes(q))
  }, [builtinItems, pbQuery])

  if (!drawer) return null

  const triggerLabel = (trigger: AutomationRunRecord['trigger']) => {
    if (trigger === 'playbook') return '剧本发射'
    if (trigger === 'manual') return '手动触发'
    return '定时调度'
  }

  return (
    <div
      className="ad-drawer-backdrop open"
      ref={layerRef}
      onClick={(event) => event.target === event.currentTarget && onClose()}
    >
      <aside
        className="ad-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={drawer === 'runs' ? '自动化运行记录' : '全部工程剧本库'}
      >
        <div className="ad-drawer-head">
          <div>
            <strong>{drawer === 'runs' ? '自动化运行记录' : `全部工程剧本库 (${userPlaybooks.length + builtinItems.length})`}</strong>
            <div className="ad-drawer-sub">
              {drawer === 'runs'
                ? '成功通过、异常告警、零消耗跳过与配额熔断记录均落盘可查'
                : '点选剧本可在启动台内嵌改参并立即发射，也可一键设为后台智能值班'}
            </div>
          </div>
          <button type="button" className="btn ghost xs" onClick={onClose} aria-label="关闭抽屉">
            <X size={14} />
          </button>
        </div>

        <div className="ad-drawer-body">
          {drawer === 'runs' ? (
            <>
              <div className="ad-drawer-toolbar">
                <div className="ad-filter-pills">
                  {[
                    ['all', '全部'],
                    ['attention', '告警 / 失败'],
                    ['ok', '通过'],
                    ['skip', '零消耗跳过']
                  ].map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={`ad-f-pill ${runFilter === id ? 'active' : ''}`}
                      onClick={() => setRunFilter(id as typeof runFilter)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button type="button" className="btn xs" onClick={onRefreshRuns} disabled={runsLoading}>
                  <RefreshCw size={12} className={runsLoading ? 'spin' : ''} /> 刷新
                </button>
              </div>

              {filteredRuns.length === 0 ? (
                <div className="ad-drawer-empty">当前筛选下暂无运行记录。</div>
              ) : (
                <div className="ad-drawer-list">
                  {filteredRuns.map((run) => {
                    const meta = runStatusMeta(run.status)
                    const name = run.automationName || itemsById[run.automationId]?.name || run.automationId
                    const dur = formatDurationCompact(run.startedAt, run.finishedAt)
                    return (
                      <div className="ad-drawer-card" key={run.id} data-run-record-id={run.id}>
                        <div className="ad-dc-head">
                          <span className={`ad-pill ${meta.pillClass}`}><RunStatusIcon kind={meta.icon} />{meta.label}</span>
                          <strong>{name}</strong>
                          <span className="ad-dc-time">{formatShortClock(run.startedAt)}</span>
                        </div>
                        <div className="ad-dc-meta">
                          <span>{triggerLabel(run.trigger)}</span>
                          {dur && <span>耗时 {dur}</span>}
                          {run.gitNote && <span>{run.gitNote}</span>}
                          {run.quotaNote && <span>{run.quotaNote}</span>}
                        </div>
                        <p className="ad-dc-summary">{run.summary}</p>
                        {run.error && <p className="ad-dc-err">{run.error}</p>}
                        {run.taskId && onOpenTask && (
                          <div className="ad-dc-foot">
                            <button
                              type="button"
                              className="btn xs"
                              onClick={() => {
                                onClose()
                                onOpenTask(run.taskId!)
                              }}
                            >
                              <ExternalLink size={12} /> 打开{run.issueIdentifier ? ` ${run.issueIdentifier}` : '任务'}
                            </button>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="ad-drawer-toolbar">
                <input
                  className="ad-drawer-search"
                  value={pbQuery}
                  onChange={(event) => setPbQuery(event.target.value)}
                  placeholder="搜索剧本名称、描述或提示词…"
                />
                <button
                  type="button"
                  className="btn primary xs"
                  onClick={() => {
                    onClose()
                    onCreatePlaybook()
                  }}
                >
                  <Plus size={12} /> 新建剧本
                </button>
              </div>

              {filteredUserPlaybooks.length > 0 && (
                <div className="ad-drawer-group">
                  <div className="ad-drawer-group-title">我的工程剧本 ({filteredUserPlaybooks.length})</div>
                  <div className="ad-drawer-list">
                    {filteredUserPlaybooks.map((pb) => {
                      const raw = pb.raw!
                      const busy = pendingIds.includes(pb.id)
                      const varValues: Record<string, string> = {}
                      for (const v of pb.variables) varValues[v.key] = v.defaultValue ?? v.options?.[0] ?? ''
                      return (
                        <div className="ad-drawer-card" key={pb.id}>
                          <div className="ad-dc-head">
                            <strong>{pb.name}</strong>
                            {pb.pinned && <span className="ad-pill accent">已固定</span>}
                          </div>
                          {pb.description && <p className="ad-dc-summary">{pb.description}</p>}
                          <div className="ad-dc-meta">
                            <span>{pb.variables.length} 个参数</span>
                            <span>{pb.workdir === ACTIVE_WORKSPACE_TOKEN ? '跟随当前工作区' : pb.workdir}</span>
                          </div>
                          <div className="ad-dc-foot">
                            <button
                              type="button"
                              className="btn xs primary"
                              onClick={() => {
                                onSelectLaunchpadPlaybook(pb.id)
                                onClose()
                              }}
                            >
                              <Play size={12} /> 在启动台打开
                            </button>
                            <button
                              type="button"
                              className="btn xs ghost"
                              disabled={busy}
                              onClick={() => onTogglePinPlaybook(pb)}
                            >
                              <Star size={12} /> {pb.pinned ? '取消固定' : '固定'}
                            </button>
                            <button
                              type="button"
                              className="btn xs ghost"
                              onClick={() => {
                                onClose()
                                onPromotePlaybookToPatrol({
                                  name: `${pb.name}（值班）`,
                                  description: pb.description,
                                  prompt: interpolatePromptPreview(pb.prompt, pb.variables, varValues),
                                  workdir: pb.workdir === ACTIVE_WORKSPACE_TOKEN ? activeWorkspace : pb.workdir,
                                  agentId: pb.agentId,
                                  outputMode: pb.outputMode
                                })
                              }}
                            >
                              <Zap size={12} /> 设为值班
                            </button>
                            <button
                              type="button"
                              className="btn xs ghost"
                              disabled={busy}
                              onClick={() => {
                                onClose()
                                onEditPlaybook(pb)
                              }}
                            >
                              <Pencil size={12} /> 编辑
                            </button>
                            <button
                              type="button"
                              className="icon-btn danger-icon"
                              disabled={busy}
                              onClick={() => onDeleteAutomation(raw)}
                              title="删除剧本"
                              aria-label="删除剧本"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              <div className="ad-drawer-group">
                <div className="ad-drawer-group-title">开箱工程剧本库 ({filteredBuiltinPlaybooks.length})</div>
                <div className="ad-drawer-list">
                  {filteredBuiltinPlaybooks.map((pb) => {
                    const varValues: Record<string, string> = {}
                    for (const v of pb.variables) varValues[v.key] = v.defaultValue ?? v.options?.[0] ?? ''
                    return (
                      <div className="ad-drawer-card" key={pb.id}>
                        <div className="ad-dc-head">
                          <strong>{pb.name}</strong>
                          <span className="ad-pill">{pb.meta}</span>
                        </div>
                        <p className="ad-dc-summary">{pb.description}</p>
                        <div className="ad-dc-foot">
                          {userPlaybooks.length === 0 && (
                            <button
                              type="button"
                              className="btn xs primary"
                              onClick={() => {
                                onSelectLaunchpadPlaybook(pb.id)
                                onClose()
                              }}
                            >
                              <Play size={12} /> 在启动台打开
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn xs"
                            onClick={() => {
                              onSaveBuiltinPlaybook(pb)
                            }}
                          >
                            <Save size={12} /> 保存为我的剧本
                          </button>
                          <button
                            type="button"
                            className="btn xs ghost"
                            onClick={() => {
                              onClose()
                              onPromotePlaybookToPatrol({
                                name: `${pb.name}（值班）`,
                                description: pb.description,
                                prompt: interpolatePromptPreview(pb.prompt, pb.variables, varValues),
                                workdir: activeWorkspace,
                                agentId: pb.agentId,
                                outputMode: pb.outputMode
                              })
                            }}
                          >
                            <Zap size={12} /> 设为智能值班
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            </>
          )}
        </div>
      </aside>
    </div>
  )
}
