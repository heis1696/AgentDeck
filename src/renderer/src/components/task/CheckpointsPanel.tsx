/**
 * 检查点独立面板（阶段 8，视觉基准 docs/plan/relay-checkpoints-preview.html）。
 *
 * 职责边界：
 * - 按 src/shared/checkpoints.ts 调用可选 bridge.checkpoints；缺能力时完全隐藏（hasCheckpointCapability 供顶栏入口探测）。
 * - 默认收起，展开再加载；支持按回合 / 阶段 / 队员成果筛选与下拉精确选择。
 * - openAt 变化时自动展开并精确匹配 (sourceTaskId, throughSeq)；未命中提示失效且不默认恢复。
 * - 展示会话摘要、信息缺口、文件差异、冲突及原因、外部操作状态及回执（强调不撤销、不重放）。
 * - 三种独立动作（从检查点分叉 / 恢复会话 / 恢复选中文件）按 blocked 禁用，确认后才 apply；
 *   文件默认全不选，仅 restorable 文件可选；防重复提交，处理过期、任务/选项切换竞态、刷新与新 taskId 跳转。
 * - variant="dialog"：独立居中弹窗（视觉基准 docs/plan/issue-header-declutter-preview.html），打开即自动加载
 *   （有效 openAt 走精确定位），关闭走「applying 忽略 → 取消确认 → 关闭」分层，分叉跳转后随关；inline 默认形态不变。
 */
import {
  useCallback, useEffect, useId, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject
} from 'react'
import { AlertTriangle, ChevronDown, ChevronUp, GitFork, History, RefreshCw, RotateCcw, X } from 'lucide-react'
import type {
  Checkpoint, CheckpointApi, CheckpointApply, CheckpointFile, CheckpointPreview
} from '../../../../shared/checkpoints'
import type { AgentDeckApi } from '../../../../shared/contracts'
import type { RelayAction } from '../../../../shared/relay-live'
import { bridge } from '../../api'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { isComposingKey, ui } from '../../ui/interaction-center'
import './checkpoints.css'

export interface CheckpointsPanelOpenAt {
  sourceTaskId: string
  throughSeq: number
  nonce: number
}

export interface CheckpointsPanelProps {
  taskId: string
  onSelect: (id: string) => void
  onRefresh: () => void
  openAt?: CheckpointsPanelOpenAt
  /**
   * dialog 形态扩展（全部可选，inline 默认形态不受影响）：variant 未传为 inline；
   * open 未传视为 true、传 false 时不挂载 DOM、零桥调用；onClose 关闭回调；
   * restoreFocusRef 为关闭后焦点归还兜底 ref（触发按钮被替换/卸载时使用）。
   */
  variant?: 'inline' | 'dialog'
  open?: boolean
  onClose?: () => void
  restoreFocusRef?: RefObject<HTMLElement | null>
}

type CheckpointKind = Checkpoint['kind']
type ApplyMode = CheckpointApply['mode']

interface PendingConfirm {
  mode: ApplyMode
  taskId: string
  checkpointId: string
  revision: string
  checkpointLabel: string
  fileIds: string[]
  filePaths: string[]
}

const KIND_TABS: ReadonlyArray<{ kind: CheckpointKind; label: string }> = [
  { kind: 'turn', label: '回合' },
  { kind: 'stage', label: '阶段' },
  { kind: 'worker', label: '队员成果' }
]

const KIND_EXPLANATION: Record<CheckpointKind, string> = {
  turn: '将从这一轮开始前的对话继续。恢复会话只在当前 Issue 沿用检查点对话和最新约束，不改代码；分叉新建独立停放 Issue，不改源文件；均不自动执行。',
  stage: '将从该阶段检查点继续。恢复会话只在当前 Issue 沿用检查点对话和最新约束，不改代码；分叉新建独立停放 Issue，不改源文件；均不自动执行。',
  worker: '将从该队员成果检查点继续。恢复会话只在当前 Issue 沿用检查点对话和最新约束，不改代码；分叉新建独立停放 Issue，不改源文件；均不自动执行。'
}

const ACTION_STATE_LABEL: Record<RelayAction['state'], string> = {
  inflight: '执行中',
  unknown: '结果未知',
  confirmed: '已确认',
  not_executed: '已确认未执行'
}

const ACTION_STATE_TONE: Record<RelayAction['state'], string> = {
  inflight: 'is-warn',
  unknown: 'is-err',
  confirmed: 'is-ok',
  not_executed: 'is-dim'
}

function getCheckpointApi(): CheckpointApi | undefined {
  const hasWindowBridge = typeof window !== 'undefined' && 'agentdeck' in window
  const candidate = hasWindowBridge
    ? (window as unknown as { agentdeck?: AgentDeckApi }).agentdeck?.checkpoints
    : bridge?.checkpoints
  if (
    !candidate ||
    typeof candidate.list !== 'function' ||
    typeof candidate.preview !== 'function' ||
    typeof candidate.apply !== 'function'
  ) {
    return undefined
  }
  return candidate
}

/** 顶栏入口探测：当前 bridge 是否具备完整检查点能力（缺能力时不渲染「检查点」入口按钮）。 */
export function hasCheckpointCapability(): boolean {
  return getCheckpointApi() !== undefined
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause && typeof cause === 'object' && 'message' in cause) {
    const msg = (cause as { message: unknown }).message
    if (typeof msg === 'string' && msg.trim()) return msg.trim()
  }
  return typeof cause === 'string' && cause.trim() ? cause.trim() : fallback
}

function formatActionField(value: string, prefix: string): string {
  return value.startsWith('sha256:') ? `${prefix} ${value.slice(7, 19)}` : value
}

function openAtKeyOf(openAt?: CheckpointsPanelOpenAt): string {
  return openAt ? `${openAt.sourceTaskId}\0${openAt.throughSeq}\0${openAt.nonce}` : ''
}

function dedupeStrings(lists: ReadonlyArray<readonly string[]>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const list of lists) {
    for (const item of list) {
      const text = item.trim()
      if (!text || seen.has(text)) continue
      seen.add(text)
      out.push(text)
    }
  }
  return out
}

function pickDefaultKind(points: readonly Checkpoint[], preferred: CheckpointKind): CheckpointKind {
  if (points.some((p) => p.kind === preferred)) return preferred
  return KIND_TABS.find((tab) => points.some((p) => p.kind === tab.kind))?.kind ?? 'turn'
}

function CheckpointFilesSection({
  files, codeBlocked, applying, selectedFileIds, onToggleFile
}: {
  files: readonly CheckpointFile[]
  codeBlocked?: string
  applying: boolean
  selectedFileIds: ReadonlySet<string>
  onToggleFile: (fileId: string, checked: boolean) => void
}) {
  return (
    <>
      <div className="checkpoints-section-head">
        <b>代码恢复预览</b>
        <small>仅修改勾选的文件（默认全不选，冲突项保留不可选）</small>
      </div>
      {files.length === 0 ? (
        <p className="checkpoints-muted">此检查点范围暂无代码文件改动。</p>
      ) : (
        <div className="checkpoints-files" role="group" aria-label="代码恢复文件列表">
          {files.map((file) => {
            const selectable = file.restorable && !codeBlocked
            const checked = selectable && selectedFileIds.has(file.id)
            return (
              <div key={file.id} className="checkpoints-file-item" data-checkpoint-file-id={file.id}>
                <label className={selectable && !applying ? 'checkpoints-file-label' : 'checkpoints-file-label is-disabled'}>
                  <input
                    type="checkbox" checked={checked} disabled={!selectable || applying}
                    onChange={(event) => onToggleFile(file.id, event.currentTarget.checked)}
                  />
                  <span className="checkpoints-file-path">{file.path}</span>
                  {file.restorable
                    ? <small className="checkpoints-file-reason">可恢复{file.reason ? ` · ${file.reason}` : ''}</small>
                    : <strong className="checkpoints-file-conflict">保留 · {file.reason || '后续有其他修改或归属冲突'}</strong>}
                </label>
                {file.diff && (
                  <details className="checkpoints-diff">
                    <summary>查看差异</summary>
                    <pre className="checkpoints-diff-pre">{file.diff}</pre>
                  </details>
                )}
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}

function CheckpointActionsSection({ actions }: { actions: readonly RelayAction[] }) {
  return (
    <aside className="checkpoints-aside" aria-label="外部操作 · 不撤销、不重放">
      <strong className="checkpoints-actions-warn-title">外部操作 · 不撤销、不重放</strong>
      <small className="checkpoints-actions-note">
        恢复会话、恢复代码或分叉均不会撤销已执行的外部操作，也不会重新触发或重放。
      </small>
      {actions.length === 0 ? (
        <p className="checkpoints-muted">此检查点范围暂无外部操作记录。</p>
      ) : (
        <ul className="checkpoints-action-list">
          {actions.map((action) => (
            <li key={action.id} className="checkpoints-action-item" data-action-id={action.id}>
              <b>{action.kind}</b>
              <span title={action.target}>{formatActionField(action.target, '目标摘要')}</span>
              {action.scope && (
                <small className="checkpoints-action-receipt" title={action.scope}>
                  {formatActionField(action.scope, '范围摘要')}
                </small>
              )}
              <span className={`checkpoints-badge ${ACTION_STATE_TONE[action.state]}`}>
                {ACTION_STATE_LABEL[action.state]}
              </span>
              <span className="checkpoints-action-receipt">
                回执：{action.receipt?.trim() || (action.state === 'unknown' ? '未收到确认回执' : '无额外回执')}
              </span>
            </li>
          ))}
        </ul>
      )}
    </aside>
  )
}

export function CheckpointsPanel({
  taskId, onSelect, onRefresh, openAt, variant = 'inline', open, onClose, restoreFocusRef
}: CheckpointsPanelProps) {
  const api = getCheckpointApi()
  const openAtKey = openAtKeyOf(openAt)
  const [consumed, setConsumed] = useState<{ key: string; forTaskId: string } | null>(null)

  const activeOpenAt =
    openAt && openAtKey && (!consumed || consumed.key !== openAtKey || consumed.forTaskId === taskId)
      ? openAt
      : undefined

  useEffect(() => {
    if (!api) return
    if (!openAtKey) {
      if (consumed !== null) setConsumed(null)
      return
    }
    if (!consumed || consumed.key !== openAtKey) {
      setConsumed({ key: openAtKey, forTaskId: taskId })
    } else if (consumed.forTaskId && consumed.forTaskId !== taskId) {
      setConsumed({ key: consumed.key, forTaskId: '' })
    }
  }, [api, consumed, openAtKey, taskId])

  if (!api) return null
  // 弹窗关闭：不挂载 DOM、不发起 list/preview（openAt 消费记账只是本地状态，不触桥）
  if (variant === 'dialog' && open === false) return null

  return (
    <CheckpointsPanelInner
      key={taskId}
      taskId={taskId}
      onSelect={onSelect}
      onRefresh={onRefresh}
      openAt={activeOpenAt}
      asDialog={variant === 'dialog'}
      onClose={onClose}
      restoreFocusRef={restoreFocusRef}
    />
  )
}

function CheckpointsPanelInner({
  taskId, onSelect, onRefresh, openAt, asDialog = false, onClose, restoreFocusRef
}: Omit<CheckpointsPanelProps, 'variant' | 'open'> & { asDialog?: boolean }) {
  const bodyId = useId()
  const openAtKey = openAtKeyOf(openAt)
  // 弹窗打开即展开（无展开/收起交互）；内联保持「默认收起，openAt 预定位时展开」
  const [expanded, setExpanded] = useState<boolean>(() => Boolean(openAt) || asDialog)
  const [points, setPoints] = useState<Checkpoint[]>([])
  const [listGaps, setListGaps] = useState<string[]>([])
  const [listLoading, setListLoading] = useState(false)
  const [listLoaded, setListLoaded] = useState(false)
  const [listError, setListError] = useState('')
  const [activeKind, setActiveKind] = useState<CheckpointKind>('turn')
  const [selectedId, setSelectedId] = useState('')

  const [preview, setPreview] = useState<CheckpointPreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [selectedFileIds, setSelectedFileIds] = useState<ReadonlySet<string>>(() => new Set())

  const [openAtWarning, setOpenAtWarning] = useState('')
  const [staleNotice, setStaleNotice] = useState('')
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null)
  const [applying, setApplying] = useState(false)
  const [applyError, setApplyError] = useState('')
  const [applyNotice, setApplyNotice] = useState('')

  const mountedRef = useRef(true)
  const sessionGenRef = useRef(0)
  const listSeqRef = useRef(0)
  const previewSeqRef = useRef(0)
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const selectedIdRef = useRef(selectedId)
  selectedIdRef.current = selectedId
  const activeKindRef = useRef(activeKind)
  activeKindRef.current = activeKind
  const applyInFlightRef = useRef(false)
  const lastLoadTriggerRef = useRef<'expand' | 'refresh' | 'openAt'>('expand')
  const openAtRef = useRef<CheckpointsPanelOpenAt | undefined>(openAt)
  openAtRef.current = openAt
  const lastOpenAtTargetRef = useRef<CheckpointsPanelOpenAt | undefined>(openAt)
  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  const onRefreshRef = useRef(onRefresh)
  onRefreshRef.current = onRefresh
  const tabRefs = useRef(new Map<CheckpointKind, HTMLButtonElement>())
  const confirmBoxRef = useRef<HTMLDivElement | null>(null)
  const asDialogRef = useRef(asDialog)
  asDialogRef.current = asDialog
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  /** 弹窗安全分层关闭（Escape / 关闭钮共用）：applying 忽略 → 先取消二次确认 → 再关闭 */
  const handleDialogClose = () => {
    if (applying) return
    if (pendingConfirm) {
      setPendingConfirm(null)
      return
    }
    onClose?.()
  }
  // 弹窗模态层（内联 open 恒 false，hook 完全惰性）：Escape / 焦点陷阱 / 关闭后焦点归还
  const overlayRef = useInteractionLayer<HTMLDivElement>({
    open: asDialog,
    onClose: handleDialogClose,
    kind: 'modal',
    name: 'checkpoints-dialog',
    trap: true,
    restoreFocusRef
  })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      sessionGenRef.current += 1
      listSeqRef.current += 1
      previewSeqRef.current += 1
      applyInFlightRef.current = false
    }
  }, [])

  useEffect(() => {
    if (pendingConfirm) confirmBoxRef.current?.focus?.()
  }, [pendingConfirm])

  const loadPreview = useCallback(async (checkpointId: string, expectedGen?: number) => {
    const api = getCheckpointApi()
    if (!api) return
    const myGen = expectedGen ?? sessionGenRef.current
    const myPreviewSeq = ++previewSeqRef.current
    const isCurrent = () =>
      mountedRef.current && sessionGenRef.current === myGen && previewSeqRef.current === myPreviewSeq
      && expandedRef.current && selectedIdRef.current === checkpointId && Boolean(getCheckpointApi())

    setPreview(null)
    setPreviewLoading(true)
    setPreviewError('')
    setSelectedFileIds(new Set())
    setPendingConfirm(null)

    try {
      const next = await api.preview({ taskId, checkpointId })
      if (!isCurrent()) return
      if (!next || !next.point || next.point.id !== checkpointId) {
        setPreview(null)
        setPreviewLoading(false)
        setPreviewError('检查点预览与当前选项不匹配，请刷新后重试')
        return
      }
      setPreview(next)
      setPreviewLoading(false)
      setPreviewError('')
      setSelectedFileIds(new Set())
    } catch (cause) {
      if (!isCurrent()) return
      setPreview(null)
      setPreviewLoading(false)
      setPreviewError(errorMessage(cause, '加载检查点预览失败，请重试'))
    }
  }, [taskId])

  const loadListAndPreview = useCallback(
    async (
      options:
        | { trigger: 'expand' | 'refresh' }
        | { trigger: 'openAt'; target: CheckpointsPanelOpenAt }
        | { trigger: 'postApply'; preferredId: string }
    ) => {
      const api = getCheckpointApi()
      if (!api) return
      const myGen = sessionGenRef.current
      const myListSeq = ++listSeqRef.current
      previewSeqRef.current += 1
      const isCurrent = () =>
        mountedRef.current && sessionGenRef.current === myGen && listSeqRef.current === myListSeq
        && expandedRef.current && Boolean(getCheckpointApi())

      if (options.trigger !== 'postApply') {
        lastLoadTriggerRef.current = options.trigger
        setOpenAtWarning('')
        setStaleNotice('')
        setApplyError('')
        setApplyNotice('')
      }
      if (options.trigger === 'openAt') {
        lastOpenAtTargetRef.current = options.target
        selectedIdRef.current = ''
        setSelectedId('')
      }

      setPendingConfirm(null)
      setSelectedFileIds(new Set())
      setPreview(null)
      setPreviewLoading(false)
      setPreviewError('')
      setListLoading(true)
      setListError('')

      try {
        const res = await api.list({ taskId })
        if (!isCurrent()) return
        const nextPoints = Array.isArray(res?.points) ? res.points : []
        const nextGaps = Array.isArray(res?.gaps) ? res.gaps : []
        setPoints(nextPoints)
        setListGaps(nextGaps)
        setListLoaded(true)
        setListLoading(false)

        if (options.trigger === 'openAt') {
          const exact = nextPoints.filter(
            (p) => p.sourceTaskId === options.target.sourceTaskId && p.throughSeq === options.target.throughSeq
          )
          const matched = exact.find((p) => p.kind === 'turn') ?? exact[0] ?? null
          if (matched) {
            setActiveKind(matched.kind)
            activeKindRef.current = matched.kind
            selectedIdRef.current = matched.id
            setSelectedId(matched.id)
            setOpenAtWarning('')
            void loadPreview(matched.id, myGen)
          } else {
            const fallbackKind = pickDefaultKind(nextPoints, 'turn')
            setActiveKind(fallbackKind)
            activeKindRef.current = fallbackKind
            selectedIdRef.current = ''
            setSelectedId('')
            setPreview(null)
            setOpenAtWarning(
              `未找到精确匹配的检查点（来源 ${options.target.sourceTaskId} · #${options.target.throughSeq}），该检查点可能已失效或被清理。${
                nextPoints.length > 0 ? '请在下方重新选择可用检查点，不会自动恢复。' : ''
              }`
            )
          }
          return
        }

        if (options.trigger === 'refresh' || options.trigger === 'postApply') {
          const prevId = options.trigger === 'postApply' ? options.preferredId : selectedIdRef.current
          if (prevId) {
            const stillPresent = nextPoints.find((p) => p.id === prevId)
            if (stillPresent) {
              setActiveKind(stillPresent.kind)
              activeKindRef.current = stillPresent.kind
              selectedIdRef.current = stillPresent.id
              setSelectedId(stillPresent.id)
              void loadPreview(stillPresent.id, myGen)
              return
            }
            if (options.trigger === 'refresh') {
              const fallbackKind = pickDefaultKind(nextPoints, activeKindRef.current)
              setActiveKind(fallbackKind)
              activeKindRef.current = fallbackKind
              selectedIdRef.current = ''
              setSelectedId('')
              setPreview(null)
              setStaleNotice('此前查看的检查点已失效或被移除，请重新选择可用检查点。')
              return
            }
          }
        }

        const nextKind = pickDefaultKind(nextPoints, activeKindRef.current)
        setActiveKind(nextKind)
        activeKindRef.current = nextKind
        const firstInKind = nextPoints.find((p) => p.kind === nextKind)
        selectedIdRef.current = firstInKind?.id ?? ''
        setSelectedId(firstInKind?.id ?? '')
        if (firstInKind) void loadPreview(firstInKind.id, myGen)
        else setPreview(null)
      } catch (cause) {
        if (!isCurrent()) return
        setListLoading(false)
        setListError(errorMessage(cause, '加载检查点列表失败，请重试'))
      }
    },
    [loadPreview, taskId]
  )

  useEffect(() => {
    const target = openAtRef.current
    if (!target || !openAtKey) return
    expandedRef.current = true
    setExpanded(true)
    void loadListAndPreview({ trigger: 'openAt', target })
  }, [loadListAndPreview, openAtKey])

  // 弹窗打开即自动加载；带有效 openAt 时由上方 openAt 副作用精确定位，两者按 openAtKey 互斥防重复 list。
  useEffect(() => {
    if (!asDialog || openAtKey) return
    void loadListAndPreview({ trigger: 'expand' })
  }, [asDialog, loadListAndPreview, openAtKey])

  const handleToggleExpand = useCallback(() => {
    if (expanded) {
      expandedRef.current = false
      listSeqRef.current += 1
      previewSeqRef.current += 1
      setExpanded(false)
      setListLoading(false)
      setPreviewLoading(false)
      setPendingConfirm(null)
      return
    }
    expandedRef.current = true
    setExpanded(true)
    void loadListAndPreview({ trigger: 'expand' })
  }, [expanded, loadListAndPreview])

  const handleRefresh = useCallback(() => {
    if (applying) return
    if (!expandedRef.current) {
      expandedRef.current = true
      setExpanded(true)
    }
    void loadListAndPreview({ trigger: 'refresh' })
  }, [applying, loadListAndPreview])

  const handleRetryList = useCallback(() => {
    if (applying) return
    if (lastLoadTriggerRef.current === 'openAt' && lastOpenAtTargetRef.current) {
      void loadListAndPreview({ trigger: 'openAt', target: lastOpenAtTargetRef.current })
      return
    }
    void loadListAndPreview({ trigger: 'refresh' })
  }, [applying, loadListAndPreview])

  const clearSelectionNotices = useCallback(() => {
    setOpenAtWarning('')
    setStaleNotice('')
    setApplyError('')
    setApplyNotice('')
    setPendingConfirm(null)
    setSelectedFileIds(new Set())
  }, [])

  const selectKind = useCallback((nextKind: CheckpointKind) => {
    if (applying) return
    clearSelectionNotices()
    setActiveKind(nextKind)
    activeKindRef.current = nextKind
    const nextPoint = points.find((p) => p.kind === nextKind)
    selectedIdRef.current = nextPoint?.id ?? ''
    setSelectedId(nextPoint?.id ?? '')
    if (nextPoint) {
      void loadPreview(nextPoint.id)
    } else {
      previewSeqRef.current += 1
      setPreview(null)
      setPreviewLoading(false)
      setPreviewError('')
    }
  }, [applying, clearSelectionNotices, loadPreview, points])

  const handleKindKeyDown = (index: number) => (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (isComposingKey(event.nativeEvent) || applying) return
    const nextIndex =
      event.key === 'ArrowRight' ? (index + 1) % KIND_TABS.length
        : event.key === 'ArrowLeft' ? (index - 1 + KIND_TABS.length) % KIND_TABS.length
          : event.key === 'Home' ? 0
            : event.key === 'End' ? KIND_TABS.length - 1
              : -1
    if (nextIndex < 0) return
    event.preventDefault()
    const nextKind = KIND_TABS[nextIndex].kind
    selectKind(nextKind)
    tabRefs.current.get(nextKind)?.focus()
  }

  const handleSelectCheckpoint = useCallback((nextId: string) => {
    if (applying) return
    clearSelectionNotices()
    selectedIdRef.current = nextId
    setSelectedId(nextId)
    if (nextId) {
      void loadPreview(nextId)
    } else {
      previewSeqRef.current += 1
      setPreview(null)
      setPreviewLoading(false)
      setPreviewError('')
    }
  }, [applying, clearSelectionNotices, loadPreview])

  const toggleFile = useCallback((fileId: string, checked: boolean) => {
    if (applying || !preview || preview.codeBlocked) return
    const target = preview.files.find((f) => f.id === fileId)
    if (!target || !target.restorable) return
    setApplyError('')
    setApplyNotice('')
    setPendingConfirm((prev) => (prev?.mode === 'code' ? null : prev))
    setSelectedFileIds((prev) => {
      const next = new Set(prev)
      if (checked) next.add(fileId)
      else next.delete(fileId)
      return next
    })
  }, [applying, preview])

  const kindPoints = useMemo(() => points.filter((p) => p.kind === activeKind), [activeKind, points])
  const selectedPoint = useMemo(() => points.find((p) => p.id === selectedId) ?? null, [points, selectedId])
  const displayPoint = preview?.point ?? selectedPoint
  const selectedRestorableFiles = useMemo(() => {
    if (!preview || preview.codeBlocked) return []
    return preview.files.filter((file) => file.restorable && selectedFileIds.has(file.id))
  }, [preview, selectedFileIds])
  const allGaps = useMemo(() => dedupeStrings([listGaps, preview?.gaps ?? []]), [listGaps, preview?.gaps])

  const canAct = Boolean(preview && !previewLoading && !listLoading && !applying)
  const canFork = canAct && !preview?.forkBlocked
  const canRestoreSession = canAct && !preview?.sessionBlocked
  const canRestoreCode = canAct && !preview?.codeBlocked && selectedRestorableFiles.length > 0

  const requestConfirm = useCallback((mode: ApplyMode) => {
    if (!preview || previewLoading || listLoading || applying) return
    setApplyError('')
    setApplyNotice('')
    if (mode === 'fork' && preview.forkBlocked) return
    if (mode === 'session' && preview.sessionBlocked) return
    if (mode === 'code' && (preview.codeBlocked || selectedRestorableFiles.length === 0)) return
    setPendingConfirm({
      mode,
      taskId,
      checkpointId: preview.point.id,
      revision: preview.revision,
      checkpointLabel: preview.point.label,
      fileIds: mode === 'code' ? selectedRestorableFiles.map((f) => f.id) : [],
      filePaths: mode === 'code' ? selectedRestorableFiles.map((f) => f.path) : []
    })
  }, [applying, listLoading, preview, previewLoading, selectedRestorableFiles, taskId])

  const handleConfirmApply = useCallback(async () => {
    if (applyInFlightRef.current) return
    const confirm = pendingConfirm
    if (!confirm || !preview) return

    const validSnapshot =
      confirm.taskId === taskId &&
      confirm.checkpointId === preview.point.id &&
      confirm.revision === preview.revision &&
      (confirm.mode === 'fork'
        ? !preview.forkBlocked
        : confirm.mode === 'session'
          ? !preview.sessionBlocked
          : !preview.codeBlocked && confirm.fileIds.length > 0 &&
            confirm.fileIds.every((id) => preview.files.some((f) => f.id === id && f.restorable)))

    if (!validSnapshot) {
      setPendingConfirm(null)
      setApplyError('检查点预览已发生变化，请重新确认。')
      return
    }

    const api = getCheckpointApi()
    if (!api) return
    const myGen = sessionGenRef.current
    const myTaskId = taskId
    applyInFlightRef.current = true
    setApplying(true)
    setApplyError('')
    setApplyNotice('')

    const payload: CheckpointApply = confirm.mode === 'code'
      ? { taskId: confirm.taskId, checkpointId: confirm.checkpointId, revision: confirm.revision, mode: 'code', fileIds: confirm.fileIds }
      : { taskId: confirm.taskId, checkpointId: confirm.checkpointId, revision: confirm.revision, mode: confirm.mode }

    try {
      const res = await api.apply(payload)
      if (!mountedRef.current || sessionGenRef.current !== myGen) return
      if (!res || !res.ok) {
        const msg = res?.error?.trim() || '检查点操作失败，可能已过期，请刷新后重试'
        setPendingConfirm(null)
        setApplyError(msg)
        ui.toast.error(msg)
        return
      }
      setPendingConfirm(null)
      setSelectedFileIds(new Set())
      const restoredList = Array.isArray(res.restored) ? res.restored : confirm.filePaths
      const notice =
        confirm.mode === 'fork'
          ? '已从检查点分叉为独立停放 Issue（未修改源文件、未自动执行）'
          : confirm.mode === 'session'
            ? '已在当前 Issue 恢复检查点会话（沿用检查点对话与最新约束，未修改代码、未自动执行）'
            : `已恢复 ${restoredList.length} 个选中文件${restoredList.length > 0 ? `（${restoredList.join('、')}）` : ''}`
      setApplyNotice(notice)
      ui.toast.success(notice)
      onRefreshRef.current()

      if (res.taskId && res.taskId !== myTaskId) {
        onSelectRef.current(res.taskId)
        // 弹窗中分叉跳转到新 Issue 后任务上下文已切换，随跳转关闭弹窗
        if (asDialogRef.current) onCloseRef.current?.()
        return
      }
      void loadListAndPreview({ trigger: 'postApply', preferredId: confirm.checkpointId })
    } catch (cause) {
      if (!mountedRef.current || sessionGenRef.current !== myGen) return
      const msg = errorMessage(cause, '执行检查点操作失败，请刷新后重试')
      setPendingConfirm(null)
      setApplyError(msg)
      ui.toast.error(msg)
    } finally {
      if (sessionGenRef.current === myGen) {
        applyInFlightRef.current = false
        if (mountedRef.current) setApplying(false)
      }
    }
  }, [loadListAndPreview, pendingConfirm, preview, taskId])

  const headerMeta = displayPoint
    ? `阶段 ${displayPoint.stage} · 会话 ${displayPoint.sessionIndex}`
    : expanded
      ? listLoading ? '正在加载检查点…' : listLoaded ? `共 ${points.length} 个检查点` : ''
      : '按回合、阶段或队员预览与恢复'

  const blockedReasons = useMemo(() => {
    if (!preview) return []
    const items: string[] = []
    if (preview.forkBlocked) items.push(`分叉不可用：${preview.forkBlocked}`)
    if (preview.sessionBlocked) items.push(`恢复会话不可用：${preview.sessionBlocked}`)
    if (preview.codeBlocked) items.push(`恢复选中文件不可用：${preview.codeBlocked}`)
    return items
  }, [preview])

  const section = (
    <section
      className={asDialog ? 'checkpoints-panel checkpoints-dialog' : expanded ? 'checkpoints-panel' : 'checkpoints-panel is-collapsed'}
      role={asDialog ? 'dialog' : undefined}
      aria-modal={asDialog || undefined}
      aria-label="检查点"
      data-task-id={taskId}
      onKeyDown={(event) => {
        if (isComposingKey(event.nativeEvent)) return
        if (event.key === 'Escape' && pendingConfirm && !applying) {
          event.preventDefault()
          event.stopPropagation()
          setPendingConfirm(null)
        }
      }}
    >
      <header className="checkpoints-head">
        <b className="checkpoints-title"><History size={asDialog ? 15 : 14} aria-hidden="true" />检查点</b>
        {headerMeta && <small className="checkpoints-meta">{headerMeta}</small>}
        <div className="checkpoints-head-actions">
          {/* 内联展开态与弹窗恒展开态都显示刷新；弹窗不再有展开/收起按钮，换成关闭按钮 */}
          {expanded && (
            <button type="button" className="checkpoints-btn is-small" disabled={applying} aria-busy={listLoading} onClick={handleRefresh}>
              <RefreshCw size={12} aria-hidden="true" />
              刷新
            </button>
          )}
          {asDialog ? (
            <button type="button" className="checkpoints-close-btn" disabled={applying} aria-label="关闭检查点" onClick={handleDialogClose}>
              <X size={15} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className="checkpoints-btn is-small"
              aria-expanded={expanded}
              aria-controls={expanded ? bodyId : undefined}
              onClick={handleToggleExpand}
            >
              {expanded ? <><ChevronUp size={13} aria-hidden="true" />收起</> : <><ChevronDown size={13} aria-hidden="true" />展开</>}
            </button>
          )}
        </div>
      </header>

      {expanded && (
        <div className="checkpoints-body" id={bodyId}>
          <nav className="checkpoints-nav" aria-label="检查点范围与条目选择">
            <div className="checkpoints-tabs" role="tablist" aria-label="按检查点类型切换">
              {KIND_TABS.map((tab, index) => {
                const selected = activeKind === tab.kind
                return (
                  <button
                    key={tab.kind} type="button" role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1}
                    ref={(node) => { if (node) tabRefs.current.set(tab.kind, node); else tabRefs.current.delete(tab.kind) }}
                    className={selected ? 'checkpoints-btn is-active' : 'checkpoints-btn'} disabled={applying}
                    onClick={() => selectKind(tab.kind)} onKeyDown={handleKindKeyDown(index)}
                  >
                    {tab.label}
                  </button>
                )
              })}
            </div>

            <select
              className="checkpoints-select" aria-label="选择检查点" value={selectedId}
              disabled={listLoading || applying || kindPoints.length === 0}
              onChange={(event) => handleSelectCheckpoint(event.currentTarget.value)}
            >
              {kindPoints.length === 0 ? (
                <option value="">暂无当前分类检查点</option>
              ) : (
                <>
                  {!selectedId && <option value="">请选择可用检查点…</option>}
                  {kindPoints.map((point) => (
                    <option key={point.id} value={point.id}>{point.label}</option>
                  ))}
                </>
              )}
            </select>
          </nav>

          {openAtWarning && <div className="checkpoints-banner is-warn" role="alert"><div className="checkpoints-banner-row"><span>{openAtWarning}</span></div></div>}
          {staleNotice && <div className="checkpoints-banner is-warn" role="alert"><div className="checkpoints-banner-row"><span>{staleNotice}</span></div></div>}
          {applyNotice && <div className="checkpoints-banner is-ok" role="status"><div className="checkpoints-banner-row"><span>{applyNotice}</span></div></div>}
          {applyError && (
            <div className="checkpoints-banner is-error" role="alert">
              <div className="checkpoints-banner-row">
                <span>{applyError}</span>
                <button type="button" className="checkpoints-btn is-small" disabled={applying} onClick={handleRefresh}>
                  刷新检查点
                </button>
              </div>
            </div>
          )}

          {allGaps.length > 0 && (
            <div className="checkpoints-gaps" role="status">
              <span className="checkpoints-gap-title"><AlertTriangle size={13} aria-hidden="true" />信息缺口提示（{allGaps.length}）</span>
              <ul className="checkpoints-gap-list">
                {allGaps.map((gap, index) => <li key={`${index}:${gap}`}>{gap}</li>)}
              </ul>
            </div>
          )}

          {listLoading ? (
            <div className="checkpoints-state" role="status"><div className="checkpoints-state-row"><span>正在加载检查点列表…</span></div></div>
          ) : listError ? (
            <div className="checkpoints-banner is-error" role="alert">
              <div className="checkpoints-banner-row">
                <span>加载检查点列表失败：{listError}</span>
                <button type="button" className="checkpoints-btn is-small" onClick={handleRetryList}>重试</button>
              </div>
            </div>
          ) : points.length === 0 ? (
            <div className="checkpoints-state" role="status"><div className="checkpoints-state-row"><span>当前任务暂无可用检查点。</span></div></div>
          ) : kindPoints.length === 0 ? (
            <div className="checkpoints-state" role="status"><div className="checkpoints-state-row"><span>当前分类暂无检查点，请切换其他分类查看。</span></div></div>
          ) : !selectedId ? (
            <div className="checkpoints-state" role="status"><div className="checkpoints-state-row"><span>请选择要预览的检查点，不会默认恢复或修改文件。</span></div></div>
          ) : previewLoading ? (
            <div className="checkpoints-state" role="status"><div className="checkpoints-state-row"><span>正在加载检查点预览…</span></div></div>
          ) : previewError ? (
            <div className="checkpoints-banner is-error" role="alert">
              <div className="checkpoints-banner-row">
                <span>加载检查点预览失败：{previewError}</span>
                <button type="button" className="checkpoints-btn is-small" onClick={() => void loadPreview(selectedId)}>重试</button>
              </div>
            </div>
          ) : preview ? (
            <>
              <p className="checkpoints-explain">{KIND_EXPLANATION[preview.point.kind]}</p>
              <small className="checkpoints-point-meta">
                来源任务 {preview.point.sourceTaskId} · 阶段任务 {preview.point.stageTaskId} · 序号 #{preview.point.throughSeq}
                {preview.point.workerTaskId ? ` · 队员 ${preview.point.workerTaskId}` : ''}
                {preview.point.runId ? ` · 运行 ${preview.point.runId}` : ''}{` · 版本 ${preview.revision}`}
              </small>

              <aside className="checkpoints-aside" aria-label="会话摘要">
                <span className="checkpoints-aside-label">会话摘要</span>
                {preview.conversation.trim()
                  ? <p className="checkpoints-conversation-text">{preview.conversation}</p>
                  : <p className="checkpoints-muted">此检查点暂无可展示的会话摘要。</p>}
              </aside>

              <CheckpointFilesSection
                files={preview.files}
                codeBlocked={preview.codeBlocked}
                applying={applying}
                selectedFileIds={selectedFileIds}
                onToggleFile={toggleFile}
              />

              <CheckpointActionsSection actions={preview.actions} />

              {blockedReasons.length > 0 && (
                <ul className="checkpoints-blocked-list" role="note" aria-label="不可用原因">
                  {blockedReasons.map((reason) => <li key={reason}>{reason}</li>)}
                </ul>
              )}

              {pendingConfirm && (
                <div ref={confirmBoxRef} className="checkpoints-confirm" role="region" aria-label="确认检查点操作" tabIndex={-1}>
                  <div className="checkpoints-confirm-title">
                    {pendingConfirm.mode === 'fork' ? '确认从检查点分叉？' : pendingConfirm.mode === 'session' ? '确认恢复会话？' : `确认恢复选中的 ${pendingConfirm.fileIds.length} 个文件？`}
                  </div>
                  <p className="checkpoints-confirm-body">
                    {pendingConfirm.mode === 'fork'
                      ? `将基于「${pendingConfirm.checkpointLabel}」新建独立停放 Issue，不改源文件、不自动执行；已发生的外部操作不撤销、不重放。`
                      : pendingConfirm.mode === 'session'
                        ? `只在当前 Issue 基于「${pendingConfirm.checkpointLabel}」沿用检查点对话和最新约束，不改代码、不自动执行；已发生的外部操作不撤销、不重放。`
                        : `仅将以下 ${pendingConfirm.fileIds.length} 个勾选文件恢复到「${pendingConfirm.checkpointLabel}」快照，保留其余文件与后续冲突改动；不恢复会话、不自动执行；外部操作不撤销、不重放。`}
                  </p>
                  {pendingConfirm.mode === 'code' && pendingConfirm.filePaths.length > 0 && (
                    <ul className="checkpoints-confirm-files">
                      {pendingConfirm.filePaths.map((p) => <li key={p}>{p}</li>)}
                    </ul>
                  )}
                  <div className="checkpoints-confirm-actions">
                    <button type="button" className="checkpoints-btn" disabled={applying} onClick={() => setPendingConfirm(null)}>取消</button>
                    <button
                      type="button" aria-busy={applying} disabled={applying}
                      className={pendingConfirm.mode === 'code' ? 'checkpoints-btn is-danger' : 'checkpoints-btn is-primary'}
                      onClick={() => { void handleConfirmApply() }}
                    >
                      {applying ? '正在执行…' : pendingConfirm.mode === 'fork' ? '确认分叉' : pendingConfirm.mode === 'session' ? '确认恢复会话' : `确认恢复文件 (${pendingConfirm.fileIds.length})`}
                    </button>
                  </div>
                </div>
              )}

              <footer className="checkpoints-footer">
                <button
                  type="button" className="checkpoints-btn" disabled={!canFork}
                  title={preview.forkBlocked || '基于此检查点新建独立停放 Issue，不改源文件、不自动执行'}
                  onClick={() => requestConfirm('fork')}
                >
                  <GitFork size={13} aria-hidden="true" />
                  从检查点分叉
                </button>
                <button
                  type="button" className="checkpoints-btn" disabled={!canRestoreSession}
                  title={preview.sessionBlocked || '只在当前 Issue 沿用检查点对话与最新约束，不改代码、不自动执行'}
                  onClick={() => requestConfirm('session')}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  恢复会话
                </button>
                <button
                  type="button" className="checkpoints-btn is-primary" disabled={!canRestoreCode}
                  title={preview.codeBlocked
                    ? preview.codeBlocked
                    : selectedRestorableFiles.length === 0 ? '请先勾选至少一个可恢复文件' : `仅恢复选中的 ${selectedRestorableFiles.length} 个文件`}
                  onClick={() => requestConfirm('code')}
                >
                  恢复选中文件 ({selectedRestorableFiles.length})
                </button>
              </footer>
            </>
          ) : null}
        </div>
      )}
    </section>
  )

  if (!asDialog) return section
  // 弹窗渲染在宿主容器内（不用 createPortal，保持既有容器选择器可用）；
  // 只响应遮罩本身点击（event.target === event.currentTarget），走与 Esc / × 相同的分层关闭（先消确认再关窗）。
  return (
    <div className="checkpoints-overlay" ref={overlayRef} onClick={(event) => { if (event.target === event.currentTarget) handleDialogClose() }}>
      {section}
    </div>
  )
}
