import type { AgentInfo } from '../../../../../../shared/contracts'
import type { Meeting } from '../../../../../../shared/meeting'
import { isPublicTask } from '../../../../../../shared/task-visibility'
import { isLeaderLikeAgent } from '../../../../../../shared/team-evolution'
import { isSystemAgent } from '../../../../../../shared/triage'
import type { Task } from '../../../../../../shared/types'
import { deriveCrewState, isLiveTaskStatus, type CrewStateId } from '../../stationModel'
import type { Resident, RosterBuilder } from '../company'
import { assignSeats } from './seats'
import { localStorageForDirectory } from './storage'

export { defaultLook, readLook, saveLook } from './looks'

// The caller must rebuild the directory after this window to move a finished worker to idle.
export const RECENT_COMPLETION_MS = 15_000

const compareIds = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const agentName = (agent: AgentInfo) => agent.name.trim() || agent.id
const completionTime = (task: Task) => Math.max(task.endedAt ?? 0, task.delegateDeliveredAt ?? 0)
const taskPriority: Record<CrewStateId, number> = {
  reviewing: 0, waiting: 0, executing: 1, queued: 2, parked: 3,
  delivered: 4, rejected: 4, failed: 4, cancelled: 4
}

function rankTasks(tasks: Task[]) {
  return tasks.map(task => {
    const state = deriveCrewState(task)
    const priority = taskPriority[state.id]
    const at = isLiveTaskStatus(task.status) ? (task.startedAt ?? task.createdAt) : completionTime(task)
    return { task, state, priority, at }
  }).sort((a, b) => a.priority - b.priority || b.at - a.at || compareIds(a.task.id, b.task.id))
}

function findDepartmentLeads(staff: readonly AgentInfo[]) {
  const ownerIds = new Set(staff.map(agent => agent.ownerLeaderId).filter(id => id !== undefined))
  const leads = new Map<string, AgentInfo>()
  const leadBySubordinate = new Map<string, AgentInfo>()
  for (const agent of staff) {
    if (!isLeaderLikeAgent(agent) && !ownerIds.has(agent.id)) continue
    leads.set(agent.id, agent)
    for (const subordinate of agent.subordinates ?? []) {
      if (!leadBySubordinate.has(subordinate)) leadBySubordinate.set(subordinate, agent)
    }
  }
  return { leads, leadBySubordinate }
}

function findActiveMeetings(meetings: readonly Meeting[]) {
  const byAgent = new Map<string, Meeting>()
  const active = meetings.filter(meeting => !meeting.deleting && (meeting.status === 'active' || meeting.status === 'waiting_user'))
    .sort((a, b) => b.updatedAt - a.updatedAt || compareIds(a.id, b.id))
  for (const meeting of active) {
    for (const { agentId } of meeting.participants) {
      if (!byAgent.has(agentId)) byAgent.set(agentId, meeting)
    }
  }
  return byAgent
}

function collectTasks(agents: ReadonlyMap<string, AgentInfo>, tasks: readonly Task[]) {
  const publicTasks = tasks.filter(task => isPublicTask(task) && !task.officeAgentId && task.meetingTaskRole !== 'container' &&
    !('hidden' in task && task.hidden === true))
  const reservedIds = new Set(agents.keys())
  for (const task of publicTasks) {
    if (task.agentId && isLiveTaskStatus(task.status)) reservedIds.add(task.agentId)
  }

  const byResident = new Map<string, Task[]>()
  for (const task of publicTasks) {
    const live = isLiveTaskStatus(task.status)
    const agent = task.agentId ? agents.get(task.agentId) : undefined
    if (task.agentId && isSystemAgent({ id: task.agentId })) continue
    if (agent ? agent.disabled : !live && !(task.agentId && task.deliveryHandoff?.state === 'pending_review')) continue

    let id = task.agentId
    if (!id) {
      id = `office-task:${JSON.stringify(task.id)}`
      while (reservedIds.has(id)) id = `:${id}`
    }
    const bucket = byResident.get(id)
    if (bucket) bucket.push(task)
    else byResident.set(id, [task])
  }
  return byResident
}

function residentActivity(tasks: Task[], meeting: Meeting | undefined, now: number): Pick<Resident, 'tasks' | 'state' | 'label' | 'activity' | 'meetingId'> {
  const ranked = rankTasks(tasks)
  const primary = ranked[0]
  if (meeting) return {
    activity: 'meeting', meetingId: meeting.id,
    label: meeting.status === 'waiting_user' ? '会议待确认' : '会议中',
    state: 'waiting', tasks: ranked.map(item => item.task)
  }
  if (primary) {
    const age = now - completionTime(primary.task)
    const recent = completionTime(primary.task) > 0 && age >= 0 && age < RECENT_COMPLETION_MS
    if (isLiveTaskStatus(primary.task.status) || primary.state.id === 'reviewing' || recent) {
      return { activity: 'desk', label: primary.state.label, state: primary.state.id, tasks: ranked.map(item => item.task) }
    }
  }
  return { activity: 'idle', label: '休息中', state: 'cancelled', tasks: [] }
}

export const buildDirectory: RosterBuilder = (agents, tasks, meetings, storage = localStorageForDirectory()) => {
  const agentsById = new Map(agents.map(agent => [agent.id, agent]))
  const staff = [...agentsById.values()].filter(agent => agent.id && !agent.disabled && !isSystemAgent(agent))
    .sort((a, b) => compareIds(a.id, b.id))

  const { leads, leadBySubordinate } = findDepartmentLeads(staff)
  // Group newly assigned seats by department without moving existing staff.
  const departmentKey = (a: AgentInfo) => leads.get(a.id)?.id ?? a.ownerLeaderId ?? leadBySubordinate.get(a.id)?.id ?? ''
  staff.sort((a,b) => compareIds(departmentKey(a), departmentKey(b)) || Number(leads.has(b.id)) - Number(leads.has(a.id)))
  const staffIds = new Set(staff.map(agent => agent.id))
  const byResident = collectTasks(agentsById, tasks)
  const meetingByAgent = findActiveMeetings(meetings)
  const temporaryIds = [...byResident.keys()].filter(id => !staffIds.has(id)).sort(compareIds)
  const { people, floorCount } = assignSeats([...staffIds, ...temporaryIds], storage)
  const now = Date.now()

  return {
    floorCount,
    people: people.map(seat => {
      const { id } = seat
      const agent = agentsById.get(id)
      const tasks = byResident.get(id) ?? []
      const lead = leads.get(id) ?? leads.get(agent?.ownerLeaderId ?? '') ?? leadBySubordinate.get(id)
      return {
        ...seat,
        name: agent ? agentName(agent) : tasks[0]?.agentId || '临时执行者',
        leader: leads.has(id),
        department: lead ? `${agentName(lead)}组` : agent?.isPublic ? '公共队员' : agent ? '未分组' : '临时席位',
        ...residentActivity(tasks, meetingByAgent.get(id), now)
      }
    })
  }
}
