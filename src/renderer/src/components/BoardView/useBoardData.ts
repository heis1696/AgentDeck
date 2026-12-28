// 看板外部数据面：Issue 增量目录（含 loading/error/在途作废语义）、goals/agents 目录订阅与 30 秒时钟。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentInfo } from '../../../../shared/contracts'
import type { Goal, Issue } from '../../../../shared/types'
import { bridge, subscribeAgentsUpdated } from '../../api'
import { useDeltaCatalog, type DeltaCatalogLifecycle, type DeltaCatalogSources } from '../../hooks/useDeltaCatalog'

/** 看板数据装载：Issue 目录 + goals/agents 目录 + 心跳时钟，刷新入口与乐观落位一并返回。 */
export function useBoardData() {
  const [loading, setLoading] = useState(true)
  const [issuesLoaded, setIssuesLoaded] = useState(false)
  const [issuesError, setIssuesError] = useState<string | null>(null)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [goals, setGoals] = useState<Goal[]>([])
  const [now, setNow] = useState(Date.now)
  const issuesRequestRef = useRef(0)
  const issueSources = useMemo<DeltaCatalogSources<Issue>>(() => ({
    list: () => bridge.issues.list(),
    onChanged: (listener) => bridge.issues.onUpdated((payload) => {
      if (payload.issue) listener({ kind: 'upsert', item: payload.issue })
      else listener({ kind: 'remove', id: payload.issueId })
    })
  }), [])
  const issueLifecycle = useMemo<DeltaCatalogLifecycle>(() => ({
    onReadSuccess: () => { setIssuesLoaded(true); setIssuesError(null); setLoading(false) },
    onReadFailure: (cause) => { setIssuesError(cause instanceof Error ? cause.message : String(cause)); setLoading(false) }
  }), [])
  const { items: issues, refresh: reloadIssues, upsert: upsertIssue } = useDeltaCatalog<Issue>(
    (issue) => issue.id,
    (left, right) => right.updatedAt - left.updatedAt,
    issueSources,
    issueLifecycle
  )
  const refreshIssues = useCallback(async () => {
    const request = ++issuesRequestRef.current
    setLoading(true)
    await reloadIssues()
    if (request === issuesRequestRef.current) setLoading(false)
  }, [reloadIssues])
  useEffect(() => {
    const offTasks = bridge.tasks.onDeleted(() => { void refreshIssues() })
    const offGoals = bridge.goals.onUpdated((goal) => setGoals((cur) => cur.some((g) => g.id === goal.id) ? cur.map((g) => g.id === goal.id ? goal : g) : [...cur, goal]))
    const offGoalDeleted = bridge.goals.onDeleted((id) => setGoals((cur) => cur.filter((g) => g.id !== id)))
    void bridge.goals.list().then(setGoals).catch(() => {})
    // 队员花名册：筛选下拉与卡片署名用（拉一次 + 订阅增量，失败静默降级为按原始 id 展示）
    let acceptInitialRoster = true
    const offAgents = subscribeAgentsUpdated((list) => {
      acceptInitialRoster = false
      setAgents([...list])
    })
    void bridge.agents?.list?.().then((list) => {
      if (acceptInitialRoster) setAgents(list)
    }).catch(() => {})
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => {
      acceptInitialRoster = false
      offTasks(); offGoals(); offGoalDeleted(); offAgents(); window.clearInterval(timer)
      ++issuesRequestRef.current
    }
  }, [refreshIssues])
  return { issues, goals, agents, now, loading, issuesLoaded, issuesError, refreshIssues, upsertIssue }
}
