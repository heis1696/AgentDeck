/**
 * SideDock v5（交互中心化 + 键盘可达）：右侧分页容器仍是**常规布局列**——
 * 挂在 .detail 行布局末位，与左侧主内容共分界面宽度；分割线拖动只在此区域内重新分配。
 * 窗口最小宽度由主进程 minWidth 兜底。tab 导航为顶部横向标签条；宽度 320–720px，localStorage 记忆。
 *
 * 与 v4 的区别（纯呈现层，契约不变）：
 * - 页签条上方加一行极窄的标题檐（页签数 + 全部关闭），分割线支持键盘微调
 *   （←/→ 16px、Shift 64px、Home/End 到上下限、双击复位）；
 * - 页签显示内容摘要：file 项带 +/- 统计，task 项带实时状态点；
 * - 激活页签滚入视野（窄窗 + 多页签时页面切换不再「消失」）：按**整行**（含关闭按钮）滚页签条自身，
 *   焦点切换一律 preventScroll——堆叠布局下父级 .detail 的 scrollTop 必须原地不动；
 * - 分页面板内容与关闭语义完全沿用 v4。
 *
 * 与 v3 的区别：分页状态（items/activeId）不再由组件自持，也不再走 window CustomEvent——
 * 全部存在 ui/interaction-center 的 dock 桶里，**按根任务隔离**、跨挂载保留：
 * - openDockItem/closeDockItem 保留为兼容转发（转调 ui.dock.open/close）；
 * - 同 id 重复 open = 换新打开请求标识（token）并激活；TurnTimeline 的二段式 diff 回写
 *   必须凭 token 命中同一次打开，页签被关掉后旧异步结果直接作废（不会重开）。
 * file 项 payload：事件参数快照（DockEditMetadata）+ 可选 git 权威 diff（diff/additions/deletions/diffNote）。
 * items 清空 → 整体卸载，主内容自动占回全宽。
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { BrainCircuit, FileCode2, FolderTree, Globe2, ListTodo, Maximize2, MessageSquare, Minimize2, Sparkles, X, XCircle } from 'lucide-react'
import type { Task } from '../../../shared/types'
import { CodeViewer } from './CodeViewer'
import { WorkspacePreview } from './WorkspacePreview'
import { EmbeddedWebPane } from './preview/EmbeddedWebPane'
import { SnippetPreview } from './preview/SnippetPreview'
import { previewDirectory, worktreeReclaimed } from './openWorkspacePreview'
import { WorkerPane } from '../components/task/WorkerPane'
import { CouncilPane } from '../components/task/CouncilPane'
import { ConsultPane } from '../components/task/ConsultPane'
import { FilesPane } from '../components/task/FilesPane'
import { ui, isComposingKey, type DockHandle, type DockItem, type DockEntry } from './interaction-center'
import { useInteractionSelector } from '../hooks/useInteraction'

export type { DockEditMetadata, DockFileDiff, DockItem } from './interaction-center'

const DOCK_WIDTH_KEY = 'agentdeck:dock-width'
const DOCK_MIN = 320
const DOCK_DEFAULT = 520
const DOCK_STEP = 16
const DOCK_STEP_LARGE = 64

function dockMaxWidth(): number {
  if (typeof window === 'undefined') return 960
  return Math.max(720, Math.floor(window.innerWidth * 0.72))
}

/** 兼容转发：打开/更新分页项（返回打开请求标识，供异步回写校验） */
export function openDockItem(item: DockItem): DockHandle {
  return ui.dock.open(item)
}
/** 兼容转发：关闭分页项 */
export function closeDockItem(id: string): boolean {
  return ui.dock.close(id)
}

export function SideDock({ taskId, tasks, onOpen, renderTask, embedded = false }: { taskId: string; tasks: Task[]; onOpen: (id: string) => void; embedded?: boolean; renderTask?: (entry: Extract<DockEntry, { kind: 'task' }>) => ReactNode }) {
  // 分页桶按根任务隔离：子任务详情页与其领队共享同一桶，切走再回来不丢
  const rootId = ui.rootTaskId(taskId)
  const bucket = useInteractionSelector((state) => state.docks[rootId])
  const items = bucket?.items ?? []
  const activeId = items.some((item) => item.id === bucket?.activeId) ? bucket!.activeId : items[0]?.id ?? null

  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(DOCK_WIDTH_KEY))
    return Number.isFinite(saved) && saved >= DOCK_MIN && saved <= dockMaxWidth() ? saved : DOCK_DEFAULT
  })
  const [fullscreen, setFullscreen] = useState(false)
  const stripRef = useRef<HTMLDivElement>(null)
  // 页签按钮按 id 登记：键盘切换靠它把焦点带到新激活页签。
  // （原先拿 stripRef 这个**分割线**容器去 querySelectorAll('[role=tab]')，永远查不到元素：
  //   ←/→/Home/End 只换激活项、焦点原地不动，Delete 关页签还会把焦点掉到 body。）
  const tabRefs = useRef(new Map<string, HTMLButtonElement>())
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null)
  const widthRef = useRef(width)
  widthRef.current = width
  const pendingWidthRef = useRef<number | null>(null)
  const dragFrameRef = useRef(0)
  const [resizeCommit, setResizeCommit] = useState(0)
  const prefix = useId()

  useEffect(() => () => {
    if (dragFrameRef.current) {
      cancelAnimationFrame(dragFrameRef.current)
      dragFrameRef.current = 0
    }
  }, [])

  const applyWidth = useCallback((next: number) => {
    const clamped = Math.min(dockMaxWidth(), Math.max(DOCK_MIN, Math.round(next)))
    widthRef.current = clamped
    setWidth(clamped)
    localStorage.setItem(DOCK_WIDTH_KEY, String(clamped))
    setResizeCommit((c) => c + 1)
  }, [])

  // 分割线只重新分配本行内宽度：向左拖=分栏变宽（主内容让空白），向右拖=分栏收窄
  const onSplitterDown = useCallback((event: React.PointerEvent) => {
    event.preventDefault()
    dragRef.current = { startX: event.clientX, startWidth: widthRef.current }
    stripRef.current?.setPointerCapture(event.pointerId)
  }, [])
  const onSplitterMove = useCallback((event: React.PointerEvent) => {
    const drag = dragRef.current
    if (!drag) return
    const next = Math.min(dockMaxWidth(), Math.max(DOCK_MIN, drag.startWidth - (event.clientX - drag.startX)))
    pendingWidthRef.current = next
    if (dragFrameRef.current) return
    dragFrameRef.current = requestAnimationFrame(() => {
      dragFrameRef.current = 0
      const pending = pendingWidthRef.current
      if (pending !== null) {
        pendingWidthRef.current = null
        if (pending !== widthRef.current) {
          widthRef.current = pending
          setWidth(pending)
        }
      }
    })
  }, [])
  const onSplitterUp = useCallback((event: React.PointerEvent) => {
    if (!dragRef.current) return
    dragRef.current = null
    if (dragFrameRef.current) {
      cancelAnimationFrame(dragFrameRef.current)
      dragFrameRef.current = 0
    }
    if (pendingWidthRef.current !== null) {
      widthRef.current = pendingWidthRef.current
      pendingWidthRef.current = null
      setWidth(widthRef.current)
    }
    localStorage.setItem(DOCK_WIDTH_KEY, String(widthRef.current))
    setResizeCommit((c) => c + 1)
    if (stripRef.current?.hasPointerCapture?.(event.pointerId)) {
      stripRef.current.releasePointerCapture(event.pointerId)
    }
  }, [])

  const active = items.find((item) => item.id === activeId)
  const activeIndex = items.findIndex((item) => item.id === activeId)
  // preventScroll：焦点自己会把最近的滚动祖先（堆叠布局下就是 .detail）拉进视野，
  // 任务头部会跟着跳动——滚动的唯一出口是下面那段「只滚页签条」的 effect。
  const focusTab = (id: string) => tabRefs.current.get(id)?.focus({ preventScroll: true })
  const activate = (index: number) => {
    const item = items[index]
    if (!item) return
    ui.dock.activate(item.id, { rootId })
    // 焦点跟着激活项走（roving tabindex）：按 id 取自己的按钮，不再从容器 ref 里按序号找
    focusTab(item.id)
  }
  /** Delete 关页签：先把焦点交给接棒的页签，否则按钮一卸载焦点就掉到 body */
  const closeTab = (index: number) => {
    const item = items[index]
    if (!item) return
    const rest = items.filter((current) => current.id !== item.id)
    const next = rest[Math.min(index, rest.length - 1)]
    ui.dock.close(item.id, { rootId })
    if (next) focusTab(next.id)
  }

  // Only scroll the tab strip; scrolling ancestors hides the task header in stacked layouts.
  // 按**整行**（.dock-tab-row：页签 + 关闭按钮）判定，并按页签条的内容盒对齐——
  // 只把 .dock-tab 滚进视野会把关闭按钮留在条外（边界审查）。列宽变化后同样要重新对齐。
  useEffect(() => {
    if (!activeId) return
    const tab = tabRefs.current.get(activeId)
    const strip = tab?.closest<HTMLElement>('.dock-tabs')
    const row = tab?.closest<HTMLElement>('.dock-tab-row') ?? tab
    if (!row || !strip) return
    const style = getComputedStyle(strip)
    const bounds = strip.getBoundingClientRect()
    const item = row.getBoundingClientRect()
    const viewLeft = bounds.left + (parseFloat(style.paddingLeft) || 0)
    const viewRight = bounds.right - (parseFloat(style.paddingRight) || 0)
    if (item.left < viewLeft) strip.scrollLeft += item.left - viewLeft
    else if (item.right > viewRight) strip.scrollLeft += item.right - viewRight
  }, [activeId, items.length, resizeCommit])

  useEffect(() => {
    if (!fullscreen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setFullscreen(false)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [fullscreen])

  if (!active) return null
  const taskOf = (id: string) => tasks.find((item) => item.id === id)
  const owner = taskOf(active.payload.taskId)
  const staleDirectory = owner && (active.kind === 'preview' || active.kind === 'files') && active.payload.workdir !== previewDirectory(owner)
  const maxWidth = dockMaxWidth()
  const toggleFullscreen = () => setFullscreen((v) => !v)
  return <aside className={`side-dock${embedded ? ' is-embedded' : ''}${fullscreen ? ' is-fullscreen' : ''}`} aria-label="子任务与文件预览" style={embedded || fullscreen ? undefined : { width }}>
    {!embedded && !fullscreen && <div
      ref={stripRef}
      className="dock-splitter"
      role="separator"
      aria-orientation="vertical"
      aria-label="拖动调整分页宽度"
      aria-valuenow={width}
      aria-valuemin={DOCK_MIN}
      aria-valuemax={maxWidth}
      tabIndex={0}
      title="拖动调整分页宽度（←/→ 微调 · Shift 加速 · Home/End 到上下限 · 双击复位）"
      onPointerDown={onSplitterDown}
      onPointerMove={onSplitterMove}
      onPointerUp={onSplitterUp}
      onPointerCancel={onSplitterUp}
      onDoubleClick={() => applyWidth(DOCK_DEFAULT)}
      onKeyDown={(event) => {
        if (isComposingKey(event.nativeEvent)) return
        const step = event.shiftKey ? DOCK_STEP_LARGE : DOCK_STEP
        if (event.key === 'ArrowLeft') { event.preventDefault(); applyWidth(width + step) }
        else if (event.key === 'ArrowRight') { event.preventDefault(); applyWidth(width - step) }
        else if (event.key === 'Home') { event.preventDefault(); applyWidth(maxWidth) }
        else if (event.key === 'End') { event.preventDefault(); applyWidth(DOCK_MIN) }
        else if (event.key === 'Enter') { event.preventDefault(); applyWidth(DOCK_DEFAULT) }
      }}
    />}
    <div className="dock-body">
      <div className="dock-head">
        <span className="dock-head-title">右侧分页</span>
        <span className="dock-head-count" title={`${items.length} 个分页`}>{items.length}</span>
        <button type="button" className="dock-head-btn" aria-pressed={fullscreen} title={fullscreen ? '退出全屏（Esc）' : '全屏展开右侧分页'} aria-label={fullscreen ? '退出全屏' : '全屏展开'} onClick={toggleFullscreen}>
          {fullscreen ? <Minimize2 size={12} aria-hidden="true" /> : <Maximize2 size={12} aria-hidden="true" />}
          <span>{fullscreen ? '退出全屏' : '全屏'}</span>
        </button>
        <button type="button" className="dock-head-action" title="关闭全部分页" aria-label="关闭全部分页" onClick={() => { setFullscreen(false); items.forEach((item) => ui.dock.close(item.id, { rootId })) }}><XCircle size={12} aria-hidden="true" /><span>全部关闭</span></button>
      </div>
      <div className="dock-tabs" role="tablist" aria-label="右侧分页" aria-orientation="horizontal">
        {items.map((item, index) => {
          const filePayload = item.kind === 'file' ? item.payload : null
          const worker = item.kind === 'task' ? taskOf(item.payload.taskId) : undefined
          const additions = filePayload?.additions ?? 0
          const deletions = filePayload?.deletions ?? 0
          return <div className={`dock-tab-row${item.id === active.id ? ' is-active' : ''}`} key={item.id}>
          <button type="button" role="tab" id={`${prefix}-tab-${index}`} aria-controls={`${prefix}-panel`} aria-selected={item.id === active.id} tabIndex={item.id === active.id ? 0 : -1} title={item.kind === 'file' ? item.payload.file : item.kind === 'web' ? item.payload.url : item.title} className="dock-tab" ref={(node) => { if (node) tabRefs.current.set(item.id, node); else tabRefs.current.delete(item.id) }} onClick={() => activate(index)} onKeyDown={(event) => {
            if (isComposingKey(event.nativeEvent)) return
            if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { event.preventDefault(); activate((index + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length) }
            if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); activate(event.key === 'Home' ? 0 : items.length - 1) }
            if (event.key === 'Delete') { event.preventDefault(); closeTab(index) }
          }}>
            {item.kind === 'file' || item.kind === 'preview'
              ? <FileCode2 size={14} aria-hidden="true" />
              : item.kind === 'web'
                ? <Globe2 size={14} aria-hidden="true" />
                : item.kind === 'snippet'
                  ? <Sparkles size={14} aria-hidden="true" />
                  : item.kind === 'files'
                    ? <FolderTree size={14} aria-hidden="true" />
                    : item.kind === 'council'
                      ? <BrainCircuit size={14} aria-hidden="true" />
                      : item.kind === 'consult'
                        ? <MessageSquare size={14} aria-hidden="true" />
                        : <ListTodo size={14} aria-hidden="true" />}
            <span className="dock-tab-title">{item.title}</span>
            {!!filePayload && (additions > 0 || deletions > 0) && <span className="dock-tab-stats" aria-hidden="true">{additions > 0 && <span className="edit-added">+{additions}</span>}{deletions > 0 && <span className="edit-deleted">-{deletions}</span>}</span>}
            {worker && <span className={`dot dot-${worker.status}`} aria-hidden="true" />}
          </button>
          <button type="button" className="dock-tab-close" aria-label={`关闭 ${item.title}`} title="关闭分页" onClick={() => ui.dock.close(item.id, { rootId })}><X size={12} aria-hidden="true" /></button>
        </div>})}
      </div>
      <div className="dock-panel" role="tabpanel" id={`${prefix}-panel`} aria-labelledby={`${prefix}-tab-${activeIndex < 0 ? 0 : activeIndex}`}>
        {staleDirectory ? <div className="workspace-preview-message" role="status">任务工作区已更换，请从对话或文件树重新打开。</div> : active.kind === 'file'
          ? <CodeViewer key={active.id} {...active.payload} />
          : active.kind === 'preview'
            ? <WorkspacePreview key={`${active.id}:${active.token}`} {...active.payload} reclaimed={owner && worktreeReclaimed(owner)} fullscreen={fullscreen} onToggleFullscreen={toggleFullscreen} />
            : active.kind === 'web'
              ? <EmbeddedWebPane key={`${active.id}:${active.token}`} url={active.payload.url} title={active.title} fullscreen={fullscreen} onToggleFullscreen={toggleFullscreen} />
              : active.kind === 'snippet'
                ? <SnippetPreview key={`${active.id}:${active.token}`} file={active.payload.file} code={active.payload.code} lang={active.payload.lang} workdir={active.payload.workdir} fullscreen={fullscreen} onToggleFullscreen={toggleFullscreen} />
                : active.kind === 'files'
                  ? <FilesPane key={`${active.id}:${active.payload.workdir}`} taskId={active.payload.taskId} workdir={active.payload.workdir} dockRootId={rootId} />
                  : active.kind === 'council'
                    ? <CouncilPane key={active.id} councilId={active.payload.councilId} taskId={active.payload.taskId} tasks={tasks} onOpen={onOpen} dockRootId={rootId} />
                    : active.kind === 'consult'
                      ? <ConsultPane key={active.id} consultId={active.payload.consultId} taskId={active.payload.taskId} tasks={tasks} onOpen={onOpen} dockRootId={rootId} />
                      : renderTask ? renderTask(active) : <WorkerPane key={active.payload.taskId} taskId={active.payload.taskId} tasks={tasks} onOpen={onOpen} />}
      </div>
    </div>
  </aside>
}
