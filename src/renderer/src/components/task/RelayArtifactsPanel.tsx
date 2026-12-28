/**
 * 阶段成果审阅面板（阶段 7，视觉基准 docs/plan/relay-review-preview.html）。
 *
 * 职责边界（仅实现指定 section 正文；外层壳、header、阶段选择、关闭与 overview 读取由领队承担）：
 * - 按选定阶段调用 api.artifacts 加载成果清单、旧版批注与信息缺口；
 * - 按计划版本、计划内容筛选与定位成果，支持「全部计划」、关键词定位与手动刷新；
 * - 区分 9 类成果（计划 / 决策 / 变更 / 交付 / 报告 / 差异 / 测试 / 截图 / 审核）及其原始定位
 *   （来源、需求版本、会话、序号、来源任务、需复核 / 未验证状态）；
 * - 按需调用 api.detail 展示原始纯文本或可信本地栅格 data URI 截图，绝不直接加载 imagePath、
 *   解析原始 HTML、打开外链或执行命令；
 * - 批注草稿与已保存反馈严格按 artifactId + version 隔离；用户点击保存（或非输入法组合下
 *   Ctrl/Cmd+Enter）才调用 api.annotate，并附随机 id 防重放；更新时保留旧版与已消失条目
 *   的反馈并提示重新定位，绝不自动套用、发送或批准主任务；
 * - 刷新、取消或切换阶段 / 任务后，迟到异步回执全部丢弃，不可写回当前视图。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { AlertTriangle, RefreshCw, Search, X } from 'lucide-react'
import type {
  RelayArtifact,
  RelayArtifactDetail,
  RelayArtifactKind,
  RelayArtifactList,
  RelayArtifactNote,
  RelayReviewApi,
  RelayReviewOverview,
  RelayReviewStage
} from '../../../../shared/relay-review'
import { isComposingKey } from '../../ui/interaction-center'
import './relay-artifacts.css'

export interface RelayArtifactsPanelProps {
  api: RelayReviewApi
  overview: RelayReviewOverview
  stage: RelayReviewStage
  onOverview: (next: RelayReviewOverview) => void
  onSent: () => void
}

const ARTIFACT_NOTE_MIN = 1
const ARTIFACT_NOTE_MAX = 2000

const KIND_LABEL: Record<RelayArtifactKind, string> = {
  plan: '计划',
  decision: '决策',
  change: '变更',
  delivery: '交付',
  report: '报告',
  diff: '差异',
  test: '测试',
  screenshot: '截图',
  review: '审核'
}

const TRUSTED_RASTER_DATA_URI_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|ico|avif);base64,[A-Za-z0-9+/]+={0,2}$/i

/** 仅放行本地栅格图片 base64 data URI；拒绝 svg+xml、html、http(s)、file、javascript 及本地路径 */
export function isTrustedRasterDataUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  const comma = trimmed.indexOf(',')
  if (comma <= 0) return false
  const header = trimmed.slice(0, comma + 1)
  const body = trimmed.slice(comma + 1).replace(/\s+/g, '')
  return Boolean(body) && TRUSTED_RASTER_DATA_URI_RE.test(`${header}${body}`)
}

function normalizeTrustedDataUrl(value: unknown): string | null {
  if (!isTrustedRasterDataUrl(value)) return null
  const trimmed = value.trim()
  const comma = trimmed.indexOf(',')
  return `${trimmed.slice(0, comma + 1)}${trimmed.slice(comma + 1).replace(/\s+/g, '')}`
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause && typeof cause === 'object' && 'message' in cause && typeof (cause as { message: unknown }).message === 'string') {
    const msg = (cause as { message: string }).message.trim()
    if (msg) return msg
  }
  return typeof cause === 'string' && cause.trim() ? cause.trim() : fallback
}

function artifactKey(artifactId: string, version: string): string {
  return JSON.stringify([artifactId, version])
}

function newRandomNoteId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return `ran_${crypto.randomUUID()}`
  return `ran_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function formatArtifactTime(ts?: number): string {
  if (!ts || ts <= 0 || !Number.isFinite(ts)) return ''
  const date = new Date(ts)
  if (!Number.isFinite(date.getTime())) return ''
  const hm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  return date.toDateString() === new Date().toDateString() ? hm : `${date.getMonth() + 1}/${date.getDate()} ${hm}`
}

function formatSessions(sessions: readonly number[]): string {
  const clean = [...new Set(sessions.filter((n) => Number.isFinite(n)))].sort((a, b) => a - b)
  if (clean.length === 0) return '会话待核实'
  if (clean.length === 1) return `会话 ${clean[0]}`
  return clean[clean.length - 1] - clean[0] === clean.length - 1
    ? `会话 ${clean[0]} – ${clean[clean.length - 1]}`
    : `会话 ${clean.join('、')}`
}

function formatRequirementSummary(items: readonly RelayArtifact[]): string {
  const versions = [...new Set(items.map((item) => item.requirementVersion).filter((v) => Number.isFinite(v)))].sort((a, b) => a - b)
  if (versions.length === 0) return ''
  return versions.length === 1 ? `需求 v${versions[0]}` : `需求 v${versions[0]} – v${versions[versions.length - 1]}`
}

function reviewStatusInfo(review?: RelayArtifact['review']): { label: string; tone: string } {
  if (review === 'recheck') return { label: '需复核', tone: 'is-warn' }
  if (review === 'scope_unknown') return { label: '未验证 · 范围待核实', tone: 'is-warn' }
  if (review === 'current') return { label: '对应当前要求', tone: 'is-dim' }
  return { label: '未验证', tone: 'is-dim' }
}

function detailButtonLabel(item: RelayArtifact, open: boolean): string {
  if (item.kind === 'diff') return open ? '收起差异' : '查看差异'
  if (item.kind === 'screenshot') return open ? '收起截图' : '查看截图'
  if (item.kind === 'test') return open ? '收起原始证据' : (item.seq != null ? `查看原始证据 · #${item.seq}` : '查看原始证据')
  return open ? '收起原文' : '查看原文'
}

type DetailEntry =
  | { status: 'loading' }
  | { status: 'loaded'; detail: RelayArtifactDetail }
  | { status: 'error'; error: string }

interface PlanTab {
  id: string
  planVersion: number | null
  label: string
  titleAttr: string
}

function ArtifactDetailRegion({
  item,
  entry,
  imgFailed,
  onImageError,
  onCancel,
  onRetry
}: {
  item: RelayArtifact
  entry?: DetailEntry
  imgFailed: boolean
  onImageError: () => void
  onCancel: () => void
  onRetry: () => void
}) {
  const trustedImgSrc = entry?.status === 'loaded' ? normalizeTrustedDataUrl(entry.detail.imageDataUrl) : null
  const blockedImage = entry?.status === 'loaded' && Boolean(entry.detail.imageDataUrl?.trim()) && trustedImgSrc === null

  return (
    <div className="relay-artifacts-detail" role="region" aria-label={`${item.title} 原始详情`}>
      <div className="relay-artifacts-detail-head">
        <span>
          原始定位 · {item.provenance || '来源未知'} · 会话 {item.sessionIndex}
          {item.seq != null ? ` · #${item.seq}` : ''} · 版本 {item.version}
        </span>
        {entry?.status === 'loading' && (
          <button type="button" className="relay-artifacts-btn is-small" onClick={onCancel}>取消</button>
        )}
      </div>

      {entry?.status === 'loading' && <div className="relay-artifacts-meta" role="status">正在加载原始证据…</div>}

      {entry?.status === 'error' && (
        <div className="relay-artifacts-banner is-error" role="alert">
          <div className="relay-artifacts-banner-row">
            <span>读取失败：{entry.error}</span>
            <button type="button" className="relay-artifacts-btn is-small" onClick={onRetry}>重试</button>
          </div>
        </div>
      )}

      {entry?.status === 'loaded' && (
        <>
          {entry.detail.gap && <div className="relay-artifacts-field-warn" role="status">详情缺口：{entry.detail.gap}</div>}
          {blockedImage && (
            <div className="relay-artifacts-field-warn" role="status">
              已拦截不可信图片内容（仅允许本地栅格 data URI），未直接加载。
            </div>
          )}
          {trustedImgSrc && !imgFailed && (
            <div className="relay-artifacts-img-wrap">
              <img className="relay-artifacts-img" src={trustedImgSrc} alt={item.title} onError={onImageError} />
            </div>
          )}
          {trustedImgSrc && imgFailed && (
            <div className="relay-artifacts-field-warn" role="status">图片数据解码失败，请刷新或重试。</div>
          )}
          {entry.detail.text ? (
            <pre className="relay-artifacts-pre">{entry.detail.text}</pre>
          ) : !trustedImgSrc && !blockedImage && !entry.detail.gap ? (
            <div className="relay-artifacts-meta">暂无可展示的原始文本。</div>
          ) : null}
        </>
      )}
    </div>
  )
}

export function RelayArtifactsPanel(props: RelayArtifactsPanelProps) {
  const scopeKey = JSON.stringify([props.overview.taskId, props.stage.stageTaskId])
  return <RelayArtifactsPanelInner key={scopeKey} {...props} />
}

function RelayArtifactsPanelInner({
  api,
  overview,
  stage,
  onOverview: _onOverview,
  onSent: _onSent
}: RelayArtifactsPanelProps) {
  const [data, setData] = useState<RelayArtifactList | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)
  const [activePlan, setActivePlan] = useState<string | null>(null)
  const [filterQuery, setFilterQuery] = useState('')

  const [detailMap, setDetailMap] = useState<Record<string, DetailEntry>>({})
  const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({})
  const [imgErrors, setImgErrors] = useState<Record<string, boolean>>({})
  const [openAnnotators, setOpenAnnotators] = useState<Record<string, boolean>>({})
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [savingKeys, setSavingKeys] = useState<Record<string, boolean>>({})
  const [saveErrors, setSaveErrors] = useState<Record<string, string>>({})
  const [saveWarnings, setSaveWarnings] = useState<Record<string, string>>({})
  const [preservedNotes, setPreservedNotes] = useState<RelayArtifactNote[]>([])

  const apiRef = useRef(api)
  apiRef.current = api
  const mountedRef = useRef(true)
  const sessionGenRef = useRef(0)
  const artifactsReqSeqRef = useRef(0)
  const detailReqSeqRef = useRef(new Map<string, number>())
  const pendingNoteIdsRef = useRef(new Map<string, string>())
  const inFlightAnnotateRef = useRef(new Set<string>())
  const composingAnnotateRef = useRef(new Set<string>())
  const composingSearchRef = useRef(false)
  const currentItemKeysRef = useRef(new Set<string>())
  const expandedDetailsRef = useRef<Record<string, boolean>>({})
  expandedDetailsRef.current = expandedDetails
  const cardRefs = useRef(new Map<string, HTMLElement>())
  const tabRefs = useRef(new Map<string, HTMLButtonElement>())
  const pendingFocusKeyRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      sessionGenRef.current += 1
      artifactsReqSeqRef.current += 1
      detailReqSeqRef.current.clear()
      inFlightAnnotateRef.current.clear()
    }
  }, [])

  const loadArtifacts = useCallback(async (mode: 'initial' | 'refresh' | 'retry') => {
    const reqGen = sessionGenRef.current
    const reqSeq = ++artifactsReqSeqRef.current
    const isCurrent = () => mountedRef.current && sessionGenRef.current === reqGen && artifactsReqSeqRef.current === reqSeq

    if (mode === 'refresh') setRefreshing(true)
    else setLoading(true)
    setCancelled(false)
    setError(null)

    try {
      const res = await apiRef.current.artifacts({ taskId: overview.taskId, stageTaskId: stage.stageTaskId })
      if (!isCurrent()) return
      if (!res.ok) {
        setError(res.error || '加载阶段成果失败')
        return
      }
      const next = res.value
      const nextKeys = new Set(next.items.map((item) => artifactKey(item.artifactId, item.version)))
      currentItemKeysRef.current = nextKeys

      for (const [k, seq] of detailReqSeqRef.current.entries()) {
        if (!nextKeys.has(k)) detailReqSeqRef.current.set(k, seq + 1)
      }

      setData(next)
      setWarning(res.warning ?? null)
      setError(null)
      setCancelled(false)
      if (mode === 'refresh') {
        setDetailMap((prev) => {
          const retained: Record<string, DetailEntry> = {}
          for (const k of nextKeys) {
            if (prev[k] && expandedDetailsRef.current[k]) retained[k] = prev[k]
          }
          return retained
        })
      }
      setPreservedNotes((prev) => {
        const merged = new Map<string, RelayArtifactNote>()
        for (const oldNote of prev) merged.set(oldNote.id, oldNote)
        for (const serverNote of next.notes) merged.set(serverNote.id, serverNote)
        return [...merged.values()]
      })
    } catch (cause) {
      if (isCurrent()) setError(errorMessage(cause, '加载阶段成果失败'))
    } finally {
      if (isCurrent()) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [overview.taskId, stage.stageTaskId])

  useEffect(() => {
    void loadArtifacts('initial')
  }, [loadArtifacts])

  const handleCancelLoad = useCallback(() => {
    artifactsReqSeqRef.current += 1
    setLoading(false)
    setRefreshing(false)
    setCancelled(true)
  }, [])

  const items = data?.items ?? []
  const gaps = data?.gaps ?? []

  const planByVersion = useMemo(() => {
    const map = new Map<number, RelayArtifact>()
    for (const item of items) {
      if (item.kind === 'plan' && (!map.has(item.planVersion) || item.provenance === '任务登记的计划')) map.set(item.planVersion, item)
    }
    return map
  }, [items])

  const planTabs = useMemo<PlanTab[]>(() => {
    const versions = [...new Set(items.map((item) => item.planVersion).filter((v) => Number.isFinite(v)))].sort((a, b) => b - a)
    const tabs: PlanTab[] = versions.map((pv) => {
      const plan = planByVersion.get(pv)
      const label = plan ? `计划 v${pv} · ${plan.title}` : `计划 v${pv}`
      return { id: `plan:${pv}`, planVersion: pv, label, titleAttr: plan?.summary ? `${label} — ${plan.summary}` : label }
    })
    tabs.push({ id: 'all', planVersion: null, label: '全部计划', titleAttr: '显示本阶段全部计划与成果' })
    return tabs
  }, [items, planByVersion])

  const resolvedPlanTab = useMemo(() => {
    if (activePlan && planTabs.some((tab) => tab.id === activePlan)) return activePlan
    return planTabs[0]?.id ?? 'all'
  }, [activePlan, planTabs])

  const activePlanVersion = useMemo(
    () => planTabs.find((tab) => tab.id === resolvedPlanTab)?.planVersion ?? null,
    [planTabs, resolvedPlanTab]
  )

  const currentItemKeys = useMemo(
    () => new Set(items.map((item) => artifactKey(item.artifactId, item.version))),
    [items]
  )
  currentItemKeysRef.current = currentItemKeys

  const { currentNotesByKey, outdatedNotes, outdatedCountByArtifactId } = useMemo(() => {
    const byId = new Map<string, RelayArtifactNote>()
    for (const note of preservedNotes) byId.set(note.id, { ...note, stale: true })
    for (const note of data?.notes ?? []) byId.set(note.id, note)

    const currentMap = new Map<string, RelayArtifactNote[]>()
    const outdated: RelayArtifactNote[] = []
    const outdatedCount = new Map<string, number>()

    for (const note of [...byId.values()].sort((a, b) => b.at - a.at)) {
      const key = artifactKey(note.artifactId, note.version)
      if (!note.stale && currentItemKeys.has(key)) {
        const list = currentMap.get(key) ?? []
        list.push(note)
        currentMap.set(key, list)
      } else {
        outdated.push(note)
        outdatedCount.set(note.artifactId, (outdatedCount.get(note.artifactId) ?? 0) + 1)
      }
    }
    return { currentNotesByKey: currentMap, outdatedNotes: outdated, outdatedCountByArtifactId: outdatedCount }
  }, [currentItemKeys, data?.notes, preservedNotes])

  const latestByArtifactId = useMemo(() => {
    const map = new Map<string, RelayArtifact>()
    for (const item of items) {
      const prev = map.get(item.artifactId)
      if (!prev || item.planVersion > prev.planVersion) map.set(item.artifactId, item)
    }
    return map
  }, [items])

  const filteredItems = useMemo(() => {
    const query = filterQuery.trim().toLowerCase()
    const scoped = activePlanVersion === null ? items : items.filter((item) => item.planVersion === activePlanVersion)
    const matched = !query ? scoped : scoped.filter((item) => {
      const plan = planByVersion.get(item.planVersion)
      const haystack = [
        KIND_LABEL[item.kind] ?? item.kind, item.title, item.summary, item.provenance,
        item.sourceTaskId, item.runId ?? '', `v${item.planVersion}`, plan?.title ?? '', plan?.summary ?? ''
      ].join('\n').toLowerCase()
      return haystack.includes(query)
    })

    return [...matched].sort((a, b) => {
      if (activePlanVersion === null && a.planVersion !== b.planVersion) return b.planVersion - a.planVersion
      if (a.kind === 'plan' && b.kind !== 'plan') return -1
      if (a.kind !== 'plan' && b.kind === 'plan') return 1
      return 0
    })
  }, [activePlanVersion, filterQuery, items, planByVersion])

  useEffect(() => {
    const focusKey = pendingFocusKeyRef.current
    if (!focusKey) return
    const targetEl = cardRefs.current.get(focusKey)
    if (!targetEl) return
    pendingFocusKeyRef.current = null
    targetEl.scrollIntoView?.({ block: 'nearest' })
    targetEl.focus?.()
  }, [filteredItems, resolvedPlanTab])

  const handlePlanTabKeyDown = (index: number) => (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (isComposingKey(event.nativeEvent) || planTabs.length <= 1) return
    let nextIndex = -1
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % planTabs.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + planTabs.length) % planTabs.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = planTabs.length - 1
    if (nextIndex < 0) return
    event.preventDefault()
    const nextTab = planTabs[nextIndex]
    setActivePlan(nextTab.id)
    tabRefs.current.get(nextTab.id)?.focus()
  }

  const fetchDetail = useCallback(async (item: RelayArtifact) => {
    const key = artifactKey(item.artifactId, item.version)
    const reqGen = sessionGenRef.current
    const reqSeq = (detailReqSeqRef.current.get(key) ?? 0) + 1
    detailReqSeqRef.current.set(key, reqSeq)

    const isCurrentDetail = () =>
      mountedRef.current && sessionGenRef.current === reqGen
      && detailReqSeqRef.current.get(key) === reqSeq && currentItemKeysRef.current.has(key)

    setExpandedDetails((prev) => ({ ...prev, [key]: true }))
    setDetailMap((prev) => ({ ...prev, [key]: { status: 'loading' } }))
    setImgErrors((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })

    try {
      const res = await apiRef.current.detail({
        taskId: overview.taskId, stageTaskId: stage.stageTaskId, artifactId: item.artifactId, version: item.version
      })
      if (!isCurrentDetail()) return
      setDetailMap((prev) => ({
        ...prev,
        [key]: res.ok ? { status: 'loaded', detail: res.value } : { status: 'error', error: res.error || '读取原始详情失败' }
      }))
    } catch (cause) {
      if (isCurrentDetail()) {
        setDetailMap((prev) => ({ ...prev, [key]: { status: 'error', error: errorMessage(cause, '读取原始详情失败') } }))
      }
    }
  }, [overview.taskId, stage.stageTaskId])

  const handleCancelDetail = useCallback((key: string) => {
    detailReqSeqRef.current.set(key, (detailReqSeqRef.current.get(key) ?? 0) + 1)
    setExpandedDetails((prev) => ({ ...prev, [key]: false }))
    setDetailMap((prev) => {
      if (prev[key]?.status === 'loaded') return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }, [])

  const handleToggleDetail = useCallback((item: RelayArtifact) => {
    const key = artifactKey(item.artifactId, item.version)
    if (expandedDetails[key]) {
      handleCancelDetail(key)
      return
    }
    if (detailMap[key]?.status === 'loaded') {
      setExpandedDetails((prev) => ({ ...prev, [key]: true }))
      return
    }
    void fetchDetail(item)
  }, [detailMap, expandedDetails, fetchDetail, handleCancelDetail])

  const handleSaveAnnotation = useCallback(async (item: RelayArtifact) => {
    const key = artifactKey(item.artifactId, item.version)
    if (inFlightAnnotateRef.current.has(key)) return

    const trimmed = (drafts[key] ?? '').trim()
    if (trimmed.length < ARTIFACT_NOTE_MIN) {
      setSaveErrors((prev) => ({ ...prev, [key]: '请输入 1 至 2000 字的批注' }))
      return
    }
    if (trimmed.length > ARTIFACT_NOTE_MAX) {
      setSaveErrors((prev) => ({ ...prev, [key]: `批注需在 1 – ${ARTIFACT_NOTE_MAX} 字之间（当前 ${trimmed.length} 字）` }))
      return
    }

    let noteId = pendingNoteIdsRef.current.get(key)
    if (!noteId) {
      noteId = newRandomNoteId()
      pendingNoteIdsRef.current.set(key, noteId)
    }

    const reqGen = sessionGenRef.current
    const isCurrentSave = () => mountedRef.current && sessionGenRef.current === reqGen

    inFlightAnnotateRef.current.add(key)
    setSavingKeys((prev) => ({ ...prev, [key]: true }))
    setSaveErrors((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    setSaveWarnings((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })

    try {
      const res = await apiRef.current.annotate({
        taskId: overview.taskId, stageTaskId: stage.stageTaskId,
        artifactId: item.artifactId, version: item.version, id: noteId, text: trimmed
      })
      if (!isCurrentSave()) return
      if (!res.ok) {
        setSaveErrors((prev) => ({ ...prev, [key]: res.error || '保存批注失败，请重试' }))
        return
      }
      pendingNoteIdsRef.current.delete(key)
      const savedNote = res.value
      const effectiveNote: RelayArtifactNote = currentItemKeysRef.current.has(artifactKey(savedNote.artifactId, savedNote.version))
        ? savedNote
        : { ...savedNote, stale: true }

      setDrafts((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
      if (res.warning) setSaveWarnings((prev) => ({ ...prev, [key]: res.warning! }))
      setPreservedNotes((prev) => [effectiveNote, ...prev.filter((n) => n.id !== effectiveNote.id)])
      setData((prev) => (prev ? { ...prev, notes: [effectiveNote, ...prev.notes.filter((n) => n.id !== effectiveNote.id)] } : prev))
    } catch (cause) {
      if (isCurrentSave()) setSaveErrors((prev) => ({ ...prev, [key]: errorMessage(cause, '保存批注失败，请重试') }))
    } finally {
      if (sessionGenRef.current === reqGen) {
        inFlightAnnotateRef.current.delete(key)
        if (mountedRef.current) {
          setSavingKeys((prev) => {
            if (!prev[key]) return prev
            const next = { ...prev }
            delete next[key]
            return next
          })
        }
      }
    }
  }, [drafts, overview.taskId, stage.stageTaskId])

  const handleLocateTarget = useCallback((target: RelayArtifact) => {
    const targetKey = artifactKey(target.artifactId, target.version)
    pendingFocusKeyRef.current = targetKey
    if (filterQuery.trim()) setFilterQuery('')
    if (activePlanVersion !== null && activePlanVersion !== target.planVersion) {
      setActivePlan(`plan:${target.planVersion}`)
    } else {
      const el = cardRefs.current.get(targetKey)
      if (el) {
        pendingFocusKeyRef.current = null
        el.scrollIntoView?.({ block: 'nearest' })
        el.focus?.()
      }
    }
  }, [activePlanVersion, filterQuery])

  const stageMetaText = [formatSessions(stage.sessions), formatRequirementSummary(items)].filter(Boolean).join(' · ')
  const activePlanItem = activePlanVersion !== null ? planByVersion.get(activePlanVersion) : undefined
  const isInitialLoading = loading && data === null
  const isTrulyEmpty = data !== null && !loading && items.length === 0 && outdatedNotes.length === 0 && gaps.length === 0

  return (
    <div className="relay-artifacts" data-task-id={overview.taskId} data-stage-task-id={stage.stageTaskId}>
      <div className="relay-artifacts-toolbar">
        <p className="relay-artifacts-stage-meta">{stageMetaText}</p>
        <div className="relay-artifacts-toolbar-actions">
          {(loading || refreshing) && (
            <button type="button" className="relay-artifacts-btn is-small" onClick={handleCancelLoad}>取消</button>
          )}
          <button
            type="button"
            className="relay-artifacts-btn is-small"
            disabled={loading || refreshing}
            onClick={() => void loadArtifacts(data ? 'refresh' : 'retry')}
          >
            <RefreshCw size={12} aria-hidden="true" />
            {refreshing ? '刷新中…' : '刷新'}
          </button>
        </div>
      </div>

      {warning && (
        <div className="relay-artifacts-banner is-warn" role="status">
          <div className="relay-artifacts-banner-row"><span>{warning}</span></div>
        </div>
      )}

      {error && data !== null && (
        <div className="relay-artifacts-banner is-error" role="alert">
          <div className="relay-artifacts-banner-row">
            <span>刷新成果失败：{error}</span>
            <button type="button" className="relay-artifacts-btn is-small" onClick={() => void loadArtifacts('retry')}>重试</button>
          </div>
        </div>
      )}

      {cancelled && data !== null && !refreshing && (
        <div className="relay-artifacts-banner" role="status">
          <div className="relay-artifacts-banner-row"><span>已取消本次刷新，保留当前展示内容。</span></div>
        </div>
      )}

      {gaps.length > 0 && (
        <div className="relay-artifacts-gaps" role="status">
          <span className="relay-artifacts-gap-title"><AlertTriangle size={13} aria-hidden="true" />信息缺口提示（{gaps.length}）</span>
          <ul className="relay-artifacts-gap-list">
            {gaps.map((gap, index) => <li key={`${index}:${gap}`}>{gap}</li>)}
          </ul>
        </div>
      )}

      {isInitialLoading ? (
        <div className="relay-artifacts-state" role="status">
          <div className="relay-artifacts-state-row"><span>正在加载第 {stage.stage} 阶段成果…</span></div>
        </div>
      ) : error && data === null ? (
        <div className="relay-artifacts-banner is-error" role="alert">
          <div className="relay-artifacts-banner-row">
            <span>加载阶段成果失败：{error}</span>
            <button type="button" className="relay-artifacts-btn is-small" onClick={() => void loadArtifacts('retry')}>重试</button>
          </div>
        </div>
      ) : cancelled && data === null ? (
        <div className="relay-artifacts-state" role="status">
          <div className="relay-artifacts-state-row">
            <span>已取消加载阶段成果。</span>
            <button type="button" className="relay-artifacts-btn is-small" onClick={() => void loadArtifacts('retry')}>重试</button>
          </div>
        </div>
      ) : isTrulyEmpty ? (
        <div className="relay-artifacts-state" role="status">
          <div className="relay-artifacts-state-row">
            <span>当前阶段暂无成果记录。</span>
            <button type="button" className="relay-artifacts-btn is-small" onClick={() => void loadArtifacts('refresh')}>刷新</button>
          </div>
        </div>
      ) : (
        <>
          {items.length > 0 && (
            <>
              <nav className="relay-artifacts-plans" role="tablist" aria-label="按计划版本定位成果">
                {planTabs.map((tab, index) => {
                  const selected = tab.id === resolvedPlanTab
                  return (
                    <button
                      key={tab.id}
                      ref={(node) => {
                        if (node) tabRefs.current.set(tab.id, node)
                        else tabRefs.current.delete(tab.id)
                      }}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      tabIndex={selected ? 0 : -1}
                      className={selected ? 'relay-artifacts-btn is-active' : 'relay-artifacts-btn'}
                      title={tab.titleAttr}
                      onClick={() => setActivePlan(tab.id)}
                      onKeyDown={handlePlanTabKeyDown(index)}
                    >
                      {tab.label}
                    </button>
                  )
                })}
              </nav>

              <div className="relay-artifacts-filter-row">
                <Search size={13} aria-hidden="true" />
                <input
                  type="search"
                  className="relay-artifacts-search"
                  aria-label="按计划内容或成果关键词定位"
                  placeholder="按计划内容、标题或来源定位成果…"
                  value={filterQuery}
                  onChange={(event) => setFilterQuery(event.currentTarget.value)}
                  onCompositionStart={() => { composingSearchRef.current = true }}
                  onCompositionEnd={(event) => {
                    composingSearchRef.current = false
                    setFilterQuery(event.currentTarget.value)
                  }}
                  onKeyDown={(event) => {
                    if (composingSearchRef.current || isComposingKey(event.nativeEvent)) return
                    if (event.key === 'Escape' && filterQuery) {
                      event.preventDefault()
                      event.stopPropagation()
                      setFilterQuery('')
                    }
                  }}
                />
                {filterQuery && (
                  <button type="button" className="relay-artifacts-btn is-small" aria-label="清空筛选" onClick={() => setFilterQuery('')}>
                    <X size={12} aria-hidden="true" /> 清空
                  </button>
                )}
              </div>

              {activePlanItem && activePlanItem.summary && (
                <div className="relay-artifacts-banner" role="note">
                  <span>计划 v{activePlanItem.planVersion} · {activePlanItem.title}：{activePlanItem.summary}</span>
                </div>
              )}
            </>
          )}

          {items.length === 0 && outdatedNotes.length > 0 && (
            <div className="relay-artifacts-state" role="status">
              <span>当前阶段暂无最新成果，已保留历史批注供重新定位。</span>
            </div>
          )}

          {items.length > 0 && filteredItems.length === 0 && (
            <div className="relay-artifacts-state" role="status">
              <div className="relay-artifacts-state-row">
                <span>未找到匹配「{filterQuery.trim()}」的成果。</span>
                <button type="button" className="relay-artifacts-btn is-small" onClick={() => setFilterQuery('')}>清除筛选</button>
              </div>
            </div>
          )}

          {filteredItems.length > 0 && (
            <div className="relay-artifacts-list">
              {filteredItems.map((item) => {
                const key = artifactKey(item.artifactId, item.version)
                const review = reviewStatusInfo(item.review)
                const detailOpen = Boolean(expandedDetails[key])
                const currentNotes = currentNotesByKey.get(key) ?? []
                const outdatedCount = outdatedCountByArtifactId.get(item.artifactId) ?? 0
                const draft = drafts[key] ?? ''
                const trimmedDraft = draft.trim()
                const overLimit = trimmedDraft.length > ARTIFACT_NOTE_MAX
                const saving = Boolean(savingKeys[key])
                const annotatorOpen = Boolean(openAnnotators[key]) || draft.length > 0
                const metaParts = [
                  item.provenance || '来源未知', `会话 ${item.sessionIndex}`, item.seq != null ? `#${item.seq}` : '',
                  `需求 v${item.requirementVersion}`, activePlanVersion === null ? `计划 v${item.planVersion}` : '',
                  `来源 ${item.sourceTaskId}`, item.runId ? `运行 ${item.runId}` : ''
                ].filter(Boolean)

                return (
                  <article
                    key={key}
                    ref={(node) => {
                      if (node) cardRefs.current.set(key, node)
                      else cardRefs.current.delete(key)
                    }}
                    tabIndex={-1}
                    className={item.kind === 'plan' ? 'relay-artifacts-card is-plan' : 'relay-artifacts-card'}
                    data-artifact-id={item.artifactId}
                    data-artifact-version={item.version}
                  >
                    <div className="relay-artifacts-item-head">
                      <em className="relay-artifacts-kind">{KIND_LABEL[item.kind] ?? item.kind}</em>
                      <b className="relay-artifacts-title">{item.title}</b>
                      {item.outcome && (
                        <span className={'relay-artifacts-badge ' + (item.outcome === 'passed' ? 'is-ok' : 'is-warn')}>
                          {{ passed: '验证通过', failed: '验证失败', unknown: '结果未知' }[item.outcome]}
                        </span>
                      )}
                      <span className={`relay-artifacts-badge ${review.tone}`}>{review.label}</span>
                      <small className="relay-artifacts-meta">{metaParts.join(' · ')}</small>
                      <div className="relay-artifacts-item-actions">
                        <button
                          type="button"
                          className={detailOpen ? 'relay-artifacts-btn is-small is-active' : 'relay-artifacts-btn is-small'}
                          aria-expanded={detailOpen}
                          onClick={() => handleToggleDetail(item)}
                        >
                          {detailButtonLabel(item, detailOpen)}
                        </button>
                        <button
                          type="button"
                          className={annotatorOpen ? 'relay-artifacts-btn is-small is-active' : 'relay-artifacts-btn is-small'}
                          aria-expanded={annotatorOpen}
                          onClick={() => setOpenAnnotators((prev) => ({ ...prev, [key]: !annotatorOpen }))}
                        >
                          {annotatorOpen ? '收起批注' : currentNotes.length > 0 ? `批注 (${currentNotes.length})` : '批注'}
                        </button>
                      </div>
                    </div>

                    {item.summary && <p className="relay-artifacts-summary">{item.summary}</p>}
                    {item.imagePath && (
                      <small className="relay-artifacts-path">原始图片路径（只读标识，不直接打开）：{item.imagePath}</small>
                    )}
                    {outdatedCount > 0 && (
                      <small className="relay-artifacts-stale-hint">
                        此条目另有 {outdatedCount} 条旧版批注待重新定位（未自动套用到版本 {item.version}）
                      </small>
                    )}

                    {detailOpen && (
                      <ArtifactDetailRegion
                        item={item}
                        entry={detailMap[key]}
                        imgFailed={Boolean(imgErrors[key])}
                        onImageError={() => setImgErrors((prev) => ({ ...prev, [key]: true }))}
                        onCancel={() => handleCancelDetail(key)}
                        onRetry={() => void fetchDetail(item)}
                      />
                    )}

                    {currentNotes.length > 0 && (
                      <div className="relay-artifacts-notes-list">
                        {currentNotes.map((note) => (
                          <div className="relay-artifacts-note-item" key={note.id}>
                            <p className="relay-artifacts-note-text">{note.text}</p>
                            <small className="relay-artifacts-meta">
                              版本 {note.version} · 已本地保存{note.at ? ` · ${formatArtifactTime(note.at)}` : ''}
                            </small>
                          </div>
                        ))}
                      </div>
                    )}

                    {annotatorOpen && (
                      <div className="relay-artifacts-annotate">
                        <small className="relay-artifacts-meta">版本 {item.version} · 批注仅在本地保存（不直接发送或批准执行）</small>
                        <textarea
                          className="relay-artifacts-textarea"
                          rows={2}
                          aria-label={`对 ${item.title}（版本 ${item.version}）留下批注`}
                          placeholder="对这个版本留下批注"
                          disabled={saving}
                          value={draft}
                          onChange={(event) => {
                            const nextVal = event.currentTarget.value
                            pendingNoteIdsRef.current.delete(key)
                            setDrafts((prev) => ({ ...prev, [key]: nextVal }))
                            setSaveErrors((prev) => {
                              if (!prev[key]) return prev
                              const next = { ...prev }
                              delete next[key]
                              return next
                            })
                          }}
                          onCompositionStart={() => { composingAnnotateRef.current.add(key) }}
                          onCompositionEnd={(event) => {
                            const nextVal = event.currentTarget.value
                            composingAnnotateRef.current.delete(key)
                            pendingNoteIdsRef.current.delete(key)
                            setDrafts((prev) => ({ ...prev, [key]: nextVal }))
                          }}
                          onKeyDown={(event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
                            if (composingAnnotateRef.current.has(key) || isComposingKey(event.nativeEvent)) return
                            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                              event.preventDefault()
                              void handleSaveAnnotation(item)
                            }
                          }}
                        />
                        {overLimit && (
                          <div className="relay-artifacts-field-error" role="alert">
                            批注需在 {ARTIFACT_NOTE_MIN} 至 {ARTIFACT_NOTE_MAX} 字之间（当前 {trimmedDraft.length} 字）
                          </div>
                        )}
                        {!overLimit && saveErrors[key] && (
                          <div className="relay-artifacts-field-error" role="alert">{saveErrors[key]}</div>
                        )}
                        {saveWarnings[key] && (
                          <div className="relay-artifacts-field-warn" role="status">{saveWarnings[key]}</div>
                        )}
                        <div className="relay-artifacts-footer">
                          <span className={overLimit ? 'relay-artifacts-char-count is-over' : 'relay-artifacts-char-count'}>
                            {trimmedDraft.length} / {ARTIFACT_NOTE_MAX} 字
                          </span>
                          <button
                            type="button"
                            className="relay-artifacts-btn is-active"
                            disabled={saving || trimmedDraft.length < ARTIFACT_NOTE_MIN || overLimit}
                            onClick={() => void handleSaveAnnotation(item)}
                          >
                            {saving ? '保存中…' : '保存批注'}
                          </button>
                        </div>
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          )}

          {outdatedNotes.length > 0 && (
            <div className="relay-artifacts-stale-section" role="region" aria-label="旧版批注">
              {outdatedNotes.map((note) => {
                const updatedTarget = latestByArtifactId.get(note.artifactId)
                return (
                  <article className="relay-artifacts-card" key={`stale:${note.id}`} data-stale-note-id={note.id}>
                    <div className="relay-artifacts-stale-head">
                      <strong className="relay-artifacts-stale-title">
                        {updatedTarget ? '旧版批注 · 请重新定位' : '旧版批注 · 原成果已消失 · 请重新定位'}
                      </strong>
                      {note.title && <small className="relay-artifacts-meta">{note.title}</small>}
                      {updatedTarget && (
                        <button type="button" className="relay-artifacts-btn is-small" onClick={() => handleLocateTarget(updatedTarget)}>
                          定位当前成果（版本 {updatedTarget.version}）
                        </button>
                      )}
                    </div>
                    <p className="relay-artifacts-summary">{note.text}</p>
                    <small className="relay-artifacts-meta">
                      版本 {note.version} · 保留原反馈 · 未自动套用
                      {updatedTarget ? ` · 最新版本 ${updatedTarget.version}` : ` · 条目 ${note.artifactId} 已移除`}
                      {note.at ? ` · ${formatArtifactTime(note.at)}` : ''}
                    </small>
                  </article>
                )
              })}
            </div>
          )}
        </>
      )}
    </div>
  )
}
