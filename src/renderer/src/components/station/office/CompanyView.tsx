import { useEffect, useMemo, useState } from 'react'
import type { AgentInfo } from '../../../../../shared/contracts'
import type { Task } from '../../../../../shared/types'
import type { Meeting } from '../../../../../shared/meeting'
import { useRuntimeChildren } from '../../../hooks/useRuntimeStatus'
import { buildDirectory, RECENT_COMPLETION_MS } from './directory'
import type { AvatarLook, Resident } from './company'
import { OfficeView } from './OfficeView'

export interface EditSession {
  id: string
  name: string
  saved: AvatarLook
  look: AvatarLook
}

export function Company({ agents, tasks, meetings, edit, customize, onOpen }: {
  agents: AgentInfo[]
  tasks: Task[]
  meetings: Meeting[]
  edit?: EditSession
  customize(person: Resident): void
  onOpen(id: string): void
}) {
  const [floor, switchFloor] = useState(0)
  const [paused, pause] = useState(false)
  const [revision, refresh] = useState(0)
  const [hidden, hide] = useState(document.hidden)
  const relevant = useMemo(() => tasks.filter(t=>t.status==='running' || t.status==='queued' ||
    t.deliveryHandoff?.state==='pending_review' || t.deliveryIntegrationNeedsReview ||
    Math.max(t.endedAt ?? 0,t.delegateDeliveredAt ?? 0) > Date.now()-RECENT_COMPLETION_MS), [tasks])
  const live = useRuntimeChildren(relevant)
  const directory = useMemo(() => buildDirectory(agents, live, meetings), [agents, live, meetings, revision])
  const floors = [...new Set(directory.people.map(p => p.floor))]
  const current = directory.people.find(p => p.id === edit?.id)?.floor ?? (floors.includes(floor) ? floor : floors[0])
  const members = useMemo(() => directory.people.filter(p => p.floor === current), [directory,current])
  useEffect(() => {
    const change = () => hide(document.hidden)
    document.addEventListener('visibilitychange', change)
    return () => document.removeEventListener('visibilitychange', change)
  }, [])
  useEffect(() => {
    const now = Date.now()
    let next = Infinity
    for (const t of live) {
      const deadline = Math.max(t.endedAt ?? 0, t.delegateDeliveredAt ?? 0) + RECENT_COMPLETION_MS
      if (deadline > now) next = Math.min(next, deadline)
    }
    if (!Number.isFinite(next)) return
    const timer = window.setTimeout(() => refresh(v => v+1), Math.min(RECENT_COMPLETION_MS,next-now+10))
    return () => window.clearTimeout(timer)
  }, [directory,live])

  if (!members.length) return <p>暂无可用员工</p>
  return <section className={'stx company' + (paused ? ' is-paused' : '')} aria-label="公司全景">
    <header className="stx-head">
      <div><h3 className="stx-title">公司全景 · {directory.people.length} 人</h3>
        <span className="office-hint">{current+1}F　{members.length} 个工位 · {members.filter(m=>m.activity==='meeting').length} 人开会</span>
      </div>
      {floors.length>1 && <select aria-label="办公楼层" disabled={!!edit} value={current} onChange={e=>switchFloor(Number(e.target.value))}>
        {floors.map(f=><option key={f} value={f}>{f+1}F · {directory.people.filter(p=>p.floor===f).length} 人</option>)}
      </select>}
      <button type="button" className="stx-pause" aria-pressed={paused} onClick={()=>pause(!paused)}>{paused?'▶ 播放动画':'Ⅱ 暂停动画'}</button>
    </header>
    <OfficeView members={members} edit={edit} paused={paused} hidden={hidden} customize={customize} onOpen={onOpen} />
  </section>
}
