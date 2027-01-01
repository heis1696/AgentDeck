// 仓库状态与任务交付的读取：刷新代次、排队和焦点补读。旧结果不得覆盖新结果。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react'
import type { GitIntegrationsData, GitUiBridge, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import { sharedPathKey } from '../../../../../shared/path-key'
import { sameRevision } from '../controls'
import { changeCount } from './model'
import type { useViewState } from './useViewState'

export function useRepositoryState(active: boolean) {
  const [status, setStatus] = useState<GitWorkbenchStatus>()
  const [reviews, setReviews] = useState<GitIntegrationsData>()
  const [error, setError] = useState('')
  const [reviewError, setReviewError] = useState('')
  const [checking, setChecking] = useState(true)
  const [checkingReviews, setCheckingReviews] = useState(true)
  const summaryRequested = useRef(false)
  const [reload, setReload] = useState(0)
  const latestStatus = useRef(status)
  const activeRef = useRef(active)
  activeRef.current = active
  const mounted = useRef(false)
  const sequence = useRef(0)
  const refreshing = useRef(false)
  const refreshQueued = useRef<'index' | 'full' | undefined>(undefined)
  const lastRefresh = useRef(0)
  return {
    status, setStatus, reviews, setReviews, error, setError, reviewError, setReviewError,
    checking, setChecking, checkingReviews, setCheckingReviews, summaryRequested, reload, setReload,
    latestStatus, activeRef, mounted, sequence, refreshing, refreshQueued, lastRefresh
  }
}

type ViewState = ReturnType<typeof useViewState>

export function useRepositoryRefresh({ repository, api, dir, onProbe, active, busy, running, reviewingRef, reviewVisible, setMode, stashPreviewSeq, dismiss, refreshRepos }: {
  repository: ReturnType<typeof useRepositoryState>
  api: GitUiBridge
  dir: string
  onProbe: (dir: string, valid: boolean) => void
  active: boolean
  busy: boolean
  running: MutableRefObject<boolean>
  reviewingRef: ViewState['reviewingRef']
  reviewVisible: boolean
  setMode: ViewState['setMode']
  stashPreviewSeq: MutableRefObject<number>
  dismiss: () => void
  refreshRepos: () => void
}) {
  const {
    status, setStatus, setReviews, setError, setReviewError, checking, setChecking, setCheckingReviews, summaryRequested, setReload,
    latestStatus, activeRef, mounted, sequence, refreshing, refreshQueued, lastRefresh
  } = repository

  // 状态决定写入是否可用。集成审查可慢得多，独立返回且只接纳同代结果。
  // 后台预热读到的快照可能已过期，激活后补一次轻量复核
  const lastRefreshHidden = useRef(false)
  const refresh = useCallback(async function readRepository(scope: 'index' | 'full' = 'full', onSuccess?: () => void) {
    const id = ++sequence.current
    const full = scope === 'full' || refreshQueued.current === 'full'
    refreshing.current = true
    refreshQueued.current = undefined
    setChecking(true)
    setCheckingReviews(true)
    setReviewError('')
    lastRefresh.current = Date.now()
    lastRefreshHidden.current = !activeRef.current
    try {
      const statusRequest = api.status(dir)
      const readReviews = () => api.integrations(dir, reviewingRef.current ? undefined : 'summary')
        .catch(reason => ({ ok: false as const, error: String(reason) }))
      // 首次探测、写后复核先让 status 独占前台。已知仓库的普通刷新仍复用并发读探针。
      const reviewsRequest = full && latestStatus.current && !running.current && activeRef.current ? readReviews() : undefined
      summaryRequested.current = !reviewingRef.current
      const snapshot = await statusRequest
      if (id !== sequence.current) return
      setChecking(false)
      if (!snapshot.ok || snapshot.data.ownership === 'not-a-repo') {
        latestStatus.current = undefined
        setStatus(undefined); setReviews(undefined); setCheckingReviews(false)
        setError(snapshot.ok ? '此目录不是 Git 仓库' : snapshot.error)
        if (snapshot.ok || snapshot.code === 'not-a-repo' || snapshot.code === 'dir-not-allowed') onProbe(dir, false)
        return
      }
      const previous = latestStatus.current
      const next = snapshot.data
      if (!previous) onProbe(dir, true)
      latestStatus.current = next
      setError(''); setStatus(next)
      if (full || !previous || !sameRevision(previous, next) || previous.repoDir !== next.repoDir ||
        JSON.stringify(previous.branches) !== JSON.stringify(next.branches)) {
        setReload(value => value + 1)
      }
      setReviews(previous => previous && next.ownership !== 'readonly-managed' &&
        (previous.currentHeadSha !== next.headSha || previous.currentBranch !== next.branch) ? undefined : previous)
      setMode(previous => previous ?? (changeCount(next) ? 'working-tree' : 'log'))
      onSuccess?.()
      if (!reviewsRequest) summaryRequested.current = !reviewingRef.current
      void (reviewsRequest ?? readReviews()).then(list => {
        if (id !== sequence.current) return
        setCheckingReviews(false)
        if (list.ok && ((list.data.repoDir && sharedPathKey(list.data.repoDir) !== sharedPathKey(next.repoDir)) ||
          (next.ownership !== 'readonly-managed' &&
            ((list.data.currentHeadSha !== undefined && list.data.currentHeadSha !== next.headSha) ||
            (list.data.currentBranch !== undefined && list.data.currentBranch !== next.branch))))) {
          setReviews(undefined)
          setReviewError('读取期间目标分支或提交已变化，请刷新后重新审查。')
          return
        }
        setReviews(list.ok ? list.data : undefined)
        setReviewError(list.ok ? '' : list.error)
      })
    } catch (reason) {
      if (id === sequence.current) {
        latestStatus.current = undefined
        setError(String(reason)); setStatus(undefined); setReviews(undefined); setChecking(false); setCheckingReviews(false)
      }
    } finally {
      if (id === sequence.current) {
        refreshing.current = false
        if (refreshQueued.current && activeRef.current && !running.current) void readRepository(refreshQueued.current)
      }
    }
  }, [api, dir, onProbe])

  const scheduled = useRef(false)
  const queueRefresh = useCallback((scope: 'index' | 'full') => {
    if (!refreshQueued.current || scope === 'full') refreshQueued.current = scope
    if (scheduled.current || !activeRef.current || running.current || refreshing.current) return
    scheduled.current = true
    queueMicrotask(() => {
      scheduled.current = false
      if (mounted.current && activeRef.current && !running.current && !refreshing.current && refreshQueued.current) {
        void refresh(refreshQueued.current)
      }
    })
  }, [refresh])

  useLayoutEffect(() => {
    mounted.current = true
    // 后台挂载时没有激活信号，直接预热读一次；在途请求激活后继续复用
    if (!activeRef.current) void refresh('full')
    queueRefresh('full')
    const focus = () => {
      if (activeRef.current && Date.now() - lastRefresh.current >= 3000) queueRefresh('full')
    }
    window.addEventListener('focus', focus)
    return () => { mounted.current = false; sequence.current++; stashPreviewSeq.current++; window.removeEventListener('focus', focus) }
  }, [refresh, queueRefresh])

  useEffect(() => {
    if (!active || busy || refreshing.current) return
    if (refreshQueued.current) queueRefresh(refreshQueued.current)
    else if (lastRefreshHidden.current) { lastRefreshHidden.current = false; queueRefresh('index') }
    else if (reviewVisible && status && summaryRequested.current) queueRefresh('index')
  }, [active, busy, reviewVisible, status, checking, queueRefresh])

  function refreshAll() {
    if (refreshing.current || running.current) return
    void refresh('full', dismiss)
    refreshRepos()
  }

  return { refresh, queueRefresh, refreshAll }
}
