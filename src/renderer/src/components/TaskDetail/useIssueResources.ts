// Issue 详情依赖的外部资源订阅：目标、团队会议、成员与技能清单。
import { useEffect, useMemo, useState } from 'react'
import type { Goal } from '../../../../shared/types'
import type { AgentInfo } from '../../../../shared/contracts'
import type { Meeting } from '../../../../shared/meeting'
import type { SkillMeta } from '../../../../shared/skills'
import { bridge } from '../../api'

export function useIssueGoal(issueId: string) {
  const [goals, setGoals] = useState<Goal[]>([])

  useEffect(() => {
    let alive = true
    void bridge.goals.list().then((list) => {
      if (alive) setGoals(list)
    }).catch(() => {})
    const offUp = bridge.goals.onUpdated((goal) => {
      if (!alive) return
      setGoals((prev) => (prev.some((g) => g.id === goal.id) ? prev.map((g) => (g.id === goal.id ? goal : g)) : [goal, ...prev]))
    })
    const offDel = bridge.goals.onDeleted((id) => {
      if (alive) setGoals((prev) => prev.filter((g) => g.id !== id))
    })
    return () => {
      alive = false
      offUp()
      offDel()
    }
  }, [])

  const activeGoal = useMemo(
    () => goals.find((g) => g.issueId === issueId && (g.status === 'active' || g.status === 'waiting_user' || g.status === 'draft'))
      ?? goals.find((g) => g.issueId === issueId)
      ?? null,
    [goals, issueId]
  )

  return activeGoal
}

export function useIssueMeetings(issueId: string) {
  const [meetings, setMeetings] = useState<Meeting[]>([])

  useEffect(() => {
    let alive = true
    void bridge.meetings.list().then((list) => {
      if (alive) setMeetings(list)
    }).catch(() => {})
    const offUp = bridge.meetings.onUpdated((meeting) => {
      if (!alive) return
      setMeetings((prev) => (prev.some((m) => m.id === meeting.id) ? prev.map((m) => (m.id === meeting.id ? meeting : m)) : [meeting, ...prev]))
    })
    const offDel = bridge.meetings.onDeleted((id) => {
      if (alive) setMeetings((prev) => prev.filter((m) => m.id !== id))
    })
    return () => {
      alive = false
      offUp()
      offDel()
    }
  }, [])

  const attachedMeetings = useMemo(
    () => meetings.filter((m) => m.issueId === issueId).sort((a, b) => b.createdAt - a.createdAt),
    [issueId, meetings]
  )

  return attachedMeetings
}

export function useAgentRoster() {
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [skills, setSkills] = useState<SkillMeta[]>([])

  useEffect(() => {
    let alive = true
    void bridge.agents.list().then((list) => { if (alive) setAgents(list) }).catch(() => {})
    void bridge.skills.list().then((res) => { if (alive) setSkills(res.skills) }).catch(() => {})
    return () => { alive = false }
  }, [])

  return { agents, skills }
}
