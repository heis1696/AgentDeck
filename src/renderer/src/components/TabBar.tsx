import { useEffect, useRef } from 'react'
import { CornerDownRight, Pause, Pin, Plus, RotateCw, X } from 'lucide-react'
import './tab-bar.css'
import type { Task } from '../../../shared/types'
import { describeTaskRuntimeStage, evaluateRuntimeSilence } from '../../../shared/runtime-status'
import { PARKED_QUEUED_LABEL, SUSPENDED_RUNNING_LABEL, isParkedQueued, isSuspendedRunning, taskDisplayStatusLabel } from '../labels'
import { useRuntimeTask } from '../hooks/useRuntimeStatus'
import { isComposingKey } from '../ui/interaction-center'

/**
 * 任务标签条（P5）：点击切换、× 关闭、状态点、标题截断。
 *
 * 本轮升级（密度 / 运行反馈 / 窄窗 / 键盘可达）：
 * - WAI-ARIA tabs 键盘模型：←/→ 环绕、Home/End 首尾、Delete 关闭（焦点交给接棒页签），
 *   与 SideDock 页签条同一套手感；中键点击关闭；
 * - 运行反馈：执行中页签底部一条不定量进度檐 + 状态点脉冲，排队/停放/重试各有标识；
 * - 密度：页签内容为「状态点 + 标题 + 运行标识 + 关闭」，宽度上限收紧、窄窗横向滚动；
 * - 激活项自动滚入视野，同组内拖放排序。
 * 交互中心契约不变：本组件仍是无状态受控视图，选择/关闭全部回调给宿主。
 */
export function TabBar({
  tabs,
  tasks,
  activeId,
  onSelect,
  onClose,
  onCreate,
  pinnedTabs = [],
  onTogglePin,
  onMove
}: {
  tabs: readonly string[]
  tasks: Task[]
  activeId: string | null
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onCreate?: () => void
  pinnedTabs?: readonly string[]
  onTogglePin?: (id: string) => void
  onMove?: (id: string, target: string, position: 'before' | 'after') => void
}) {
  const tabRefs = useRef(new Map<string, HTMLDivElement>())
  const barRef = useRef<HTMLDivElement>(null)
  /** 关页签时焦点本来就在页签条里：新 tabs/activeId 渲染完成后按实际 activeId 归位（见下方 effect） */
  const pendingCloseFocusRef = useRef(false)
  /** 被关页签的下标：仅在宿主把激活项移到了本页签条不显示的任务时用于兜底 */
  const lastClosedIndexRef = useRef(0)
  const dragging = useRef<string | null>(null)
  const marker = useRef<HTMLElement | null>(null)
  const clearMarker = () => {
    if (marker.current) delete marker.current.dataset.drop
    marker.current = null
  }
  const endDrag = () => {
    clearMarker()
    dragging.current = null
  }
  const pinned = new Set(pinnedTabs)
  const byId = new Map(tasks.map(task => [task.id, task]))
  const visible = tabs
    .map((id) => byId.get(id))
    .filter((task): task is Task => !!task)

  // 激活页签滚入视野：窄窗 + 多页签时不让「当前任务」躲在横向滚动区之外
  // （jsdom 等无排版环境没有 scrollIntoView，按可选调用容错）
  useEffect(() => {
    if (!activeId) return
    tabRefs.current.get(activeId)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeId, tabs.length, pinnedTabs])

  const focusTab = (id: string) => tabRefs.current.get(id)?.focus()
  const activate = (index: number) => {
    const task = visible[index]
    if (!task) return
    onSelect(task.id)
    focusTab(task.id)
  }
  /**
   * 关页签（审查项 3）：焦点不能按「邻位」猜，必须跟随宿主结算后的**实际** activeId——
   * closeTab 把激活项落到最后一个剩余页签（不是被关项的右邻），被关的那项还可能不是激活项。
   * 这里只置一个待办标记，等 tabs/activeId 新值渲染完再按 id 定位焦点。
   * 焦点原本不在页签条里（如中键关闭）则不抢焦点。
   */
  const closeAt = (index: number) => {
    const task = visible[index]
    if (!task) return
    pendingCloseFocusRef.current = barRef.current?.contains(document.activeElement) ?? false
    lastClosedIndexRef.current = index
    onClose(task.id)
  }

  // 关闭后焦点归位：优先落在实际 activeId 上；若宿主把激活项移到了本页签条不显示的任务
  // （子任务挂在领队详情的右侧分页里），退回到被关项的邻位，保证焦点不掉给 body。
  useEffect(() => {
    if (!pendingCloseFocusRef.current) return
    pendingCloseFocusRef.current = false
    if (!visible.length) return
    const target = activeId && tabRefs.current.has(activeId)
      ? activeId
      : visible[Math.min(lastClosedIndexRef.current, visible.length - 1)]?.id
    if (target) focusTab(target)
  }, [tabs, activeId])

  return (
    <div
      className="tab-bar"
      ref={barRef}
      role="tablist"
      aria-label="已打开的任务"
      aria-orientation="horizontal"
      onDragStart={event => {
        const id = (event.target as Element).closest<HTMLElement>('[data-tab-id]')?.dataset.tabId
        if (!onMove || !id) return
        dragging.current = id
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('application/x-agentdeck-issue-tab', id)
      }}
      onDragEnd={endDrag}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) clearMarker()
      }}
      onDragOver={event => {
        const id = dragging.current
        if (!id) return
        const tab = (event.target as Element).closest<HTMLElement>('[data-tab-id]')
        const target = tab?.dataset.tabId
        clearMarker()
        const bar = event.currentTarget
        const bounds = bar.getBoundingClientRect()
        if (event.clientX < bounds.left + 28) bar.scrollLeft -= 24
        else if (event.clientX > bounds.right - 28) bar.scrollLeft += 24
        if (!tab || !target || target === id || pinned.has(target) !== pinned.has(id)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        const rect = tab.getBoundingClientRect()
        tab.dataset.drop = event.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
        marker.current = tab
      }}
      onDrop={event => {
        const id = dragging.current
        if (!id) return
        event.preventDefault()
        const tab = (event.target as Element).closest<HTMLElement>('[data-tab-id]')
        const target = tab?.dataset.tabId
        const position = tab?.dataset.drop
        if (target && (position === 'before' || position === 'after')) onMove?.(id, target, position)
        endDrag()
      }}
      onKeyDown={(event) => {
        // IME 组合中：Enter 上屏、←/→ 选候选，页签条不抢键
        if (isComposingKey(event.nativeEvent)) return
        const id = (event.target as HTMLElement | null)?.closest<HTMLElement>('[role="tab"]')?.dataset.tabId
        const index = visible.findIndex((task) => task.id === id)
        if (index < 0) return
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          event.preventDefault()
          activate((index + (event.key === 'ArrowRight' ? 1 : -1) + visible.length) % visible.length)
          return
        }
        if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault()
          activate(event.key === 'Home' ? 0 : visible.length - 1)
          return
        }
        if (event.key === 'Delete') {
          event.preventDefault()
          closeAt(index)
        }
      }}
    >
      {visible.map((task, index) => (
        <TaskTab
          key={task.id}
          item={task}
          movable={!!onMove}
          pinned={pinned.has(task.id)}
          onTogglePin={onTogglePin}
          index={index}
          count={visible.length}
          activeId={activeId}
          tabRefs={tabRefs}
          onSelect={onSelect}
          onClose={onClose}
          closeAt={closeAt}
        />
      ))}
      {onCreate && (
        <button
          type="button"
          className="tab-create-btn"
          onClick={onCreate}
          title="快捷新建任务（Ctrl+N）"
          aria-label="快捷新建任务"
        >
          <Plus size={13} aria-hidden="true" />
          <span>新建</span>
        </button>
      )}
    </div>
  )
}

function TaskTab({ item, pinned, movable, onTogglePin, index, count, activeId, tabRefs, onSelect, onClose, closeAt }: {
  item: Task
  pinned: boolean
  movable: boolean
  onTogglePin?: (id: string) => void
  index: number
  count: number
  activeId: string | null
  tabRefs: { current: Map<string, HTMLDivElement> }
  onSelect: (id: string) => void
  onClose: (id: string) => void
  closeAt: (index: number) => void
}) {
  const task = useRuntimeTask(item)
  const isActive = task.id === activeId
  const suspended = isSuspendedRunning(task)
  const state = taskDisplayStatusLabel(task)
  const stageSummary = describeTaskRuntimeStage(task)
  const silence = task.runtimeStatus ? evaluateRuntimeSilence(task.runtimeStatus) : null
  const stageSubTone = suspended
    ? 'is-suspended'
    : silence?.state === 'stalled'
      ? 'is-stalled'
      : silence?.state === 'quiet'
        ? 'is-quiet'
        : stageSummary?.afterReply
          ? 'is-after-reply'
          : ''
  const stageHover = stageSummary
    ? `${task.title}${task.parentTaskId ? '（子任务）' : ''} — ${stageSummary.label}${stageSummary.detail ? `：${stageSummary.detail}` : ''}`
    : `${task.title}${task.parentTaskId ? '（子任务）' : ''}`
  return (
    <div
      ref={(node) => { if (node) tabRefs.current.set(task.id, node); else tabRefs.current.delete(task.id) }}
      className={`tab${isActive ? ' active' : ''} status-${task.status}${suspended ? ' is-suspended' : ''}${task.status === 'running' && !suspended ? ' is-busy' : ''}`}
      draggable={movable}
      data-tab-id={task.id}
      data-status={task.status}
      onClick={() => onSelect(task.id)}
      onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); onClose(task.id) } }}
      role="tab"
      aria-selected={isActive}
      aria-label={`${task.title}（${suspended ? `${SUSPENDED_RUNNING_LABEL}${stageSummary ? ` · ${stageSummary.shortLabel}` : ''}` : (stageSummary && task.runtimeStatus ? stageSummary.shortLabel : state)}）${index + 1}/${count}`}
      tabIndex={isActive ? 0 : -1}
      title={`${stageHover}\n${state}${task.workerIndex != null ? `\n队员 #${task.workerIndex + 1}` : ''}\n←/→ 切换 · Delete 关闭 · Ctrl+W 关闭当前`}
    >
      <span className={`dot dot-${suspended ? 'suspended' : task.status}`} aria-hidden="true" />
      <span className="tab-title">{task.parentTaskId ? <><CornerDownRight size={11} aria-hidden="true" /> </> : ''}{task.title}</span>
      {!suspended && task.runtimeStatus && stageSummary && (
        <span className={`tab-stage-sub${stageSubTone ? ` ${stageSubTone}` : ''}`} aria-hidden="true">
          {stageSummary.shortLabel}
        </span>
      )}
      {!!task.attempt && <span className="tab-flag" aria-hidden="true" title={`自动重试 ${task.attempt}/2`}><RotateCw size={11} aria-hidden="true" />{task.attempt}</span>}
      {task.status === 'queued' && <span className="tab-flag is-queued" aria-hidden="true">{isParkedQueued(task) ? <Pause size={11} aria-hidden="true" /> : '…'}</span>}
      {suspended && <span className="tab-flag is-suspended" aria-hidden="true">{SUSPENDED_RUNNING_LABEL}</span>}
      {task.status === 'running' && !suspended && <span className="tab-progress" aria-hidden="true" />}
      {onTogglePin && (
        <button
          type="button"
          className="tab-pin"
          aria-pressed={pinned}
          aria-label={(pinned ? '取消置顶 ' : '置顶 ') + task.title}
          title={pinned ? '取消置顶' : '置顶标签'}
          onClick={event => {
            event.stopPropagation()
            onTogglePin(task.id)
          }}
        >
          <Pin size={12} aria-hidden="true" />
        </button>
      )}
      <button
        className="tab-close"
        title="关闭（Ctrl+W）"
        aria-label={`关闭任务 ${task.title}`}
        tabIndex={-1}
        onClick={(event) => {
          event.stopPropagation()
          closeAt(index)
        }}
      >
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  )
}
