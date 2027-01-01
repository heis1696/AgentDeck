import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight, Orbit, X } from 'lucide-react'
import type { Task } from '../../../../shared/types'
import { bridge, subscribeAgentsUpdated, type AgentInfo } from '../../api'
import { useRuntimeTask } from '../../hooks/useRuntimeStatus'
import { describeBoardLiveAction, resolveBoardContextMeter } from '../BoardView/boardLiveModel'
import type { Meeting } from '../../../../shared/meeting'
import { Company, type EditSession } from '../station/office/CompanyView'
import { readLook, saveLook } from '../station/office/directory'
import { OutfitEditor } from '../station/office/outfit'
import { OrbitStation } from '../station/OrbitStation'
import { deriveCrewState } from '../station/stationModel'
import './mission.css'

const noMeetings: Meeting[] = []
interface Props { meetings?: Meeting[]; tasks: Task[]; onOpen(id: string): void }

function waiting(task: Task) {
  return task.pendingQuestion?.status === 'pending' || task.parked ||
    task.deliveryHandoff?.state === 'pending_review' || task.deliveryIntegrationNeedsReview
}
function active(t: Task) {
  return t.status === 'running' || t.status === 'queued' || waiting(t)
}

export function missionGroups(tasks: Task[]) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const groups = new Map<string, Task[]>()
  for (const task of tasks) {
    let root = task
    const seen = new Set<string>()
    while (root.parentTaskId) {
      seen.add(root.id)
      const parent = byId.get(root.parentTaskId)
      if (!parent || seen.has(parent.id)) break
      root = parent
    }
    let group = groups.get(root.id)
    if (!group) groups.set(root.id, group = [root])
    if (task !== root) group.push(task)
  }
  return Array.from(groups.values()).map(team => ({
    team, live: team.some(active), last: team.reduce((t, item) => Math.max(t, item.endedAt ?? item.startedAt ?? item.createdAt), 0)
  })).sort((a, b) => Number(b.live) - Number(a.live) || Number(b.team.length > 1) - Number(a.team.length > 1) || b.last - a.last)
}

function HudSwitch() {
  const api = bridge.attention
  const [visible, show] = useState<boolean>()
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState(false)
  const version = useRef(0)
  useEffect(() => {
    if (!api?.setVisible) return
    const initial = version.current
    const off = api.onVisibility?.(value => { version.current++; show(value); fail(false) })
    void api.snapshot().then(s => {
      if (version.current === initial) show(s.visible)
    }).catch(() => { if (version.current === initial) fail(true) })
    return () => { version.current++; off?.() }
  }, [api])
  if (!api?.setVisible) return <small>请从托盘打开桌面 HUD</small>
  async function toggle() {
    if (!api?.setVisible) return
    const id = ++version.current
    setBusy(true)
    try {
      if (visible !== undefined) await api.setVisible(!visible)
      const next = await api.snapshot()
      if (version.current === id) { show(next.visible); fail(false) }
    } catch { fail(true) } finally { setBusy(false) }
  }
  return <button className="btn" type="button" aria-pressed={!!visible} disabled={busy || (visible === undefined && !error)}
    onClick={() => void toggle()}>桌面 HUD · {error ? '重试' : visible ? '已开启' : '开启'}</button>
}

function MissionRow({ item, names, open, pending }: {
  item: Task; names: Record<string, string>; open(id: string): void; pending: boolean
}) {
  const t = useRuntimeTask(item)
  const action = describeBoardLiveAction(t)
  const meter = resolveBoardContextMeter(t.contextUsage)
  const label = t.pendingQuestion?.status === 'pending' ? '待回答' : pending ? '待处理' : action?.text ?? deriveCrewState(t).label
  return <button className="mission-row" type="button" onClick={() => open(t.id)}>
    <span><strong>{(t.agentId && names[t.agentId]) || t.backend}</strong> {t.title}</span>
    <span>{label}{meter && ' · ' + meter.label}</span><ChevronRight size={15} aria-hidden="true" />
  </button>
}

function Panel({ tasks, meetings = noMeetings, onOpen, close }: Props & { close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [agents, setAgents] = useState<AgentInfo[]>()
  const [edit, setEdit] = useState<EditSession>()
  const [saveError, setSaveError] = useState(false)
  const names = useMemo(() => Object.fromEntries((agents ?? []).map(a => [a.id,a.name])), [agents])
  const [mode, setMode] = useState<'company'|'tree'>('company')
  const [selected, select] = useState('')
  const [pending, setPending] = useState(new Set<string>())
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    let current = true
    const apply = (list: AgentInfo[]) => setAgents(list)
    const off = subscribeAgentsUpdated(list => { current = false; apply(list) })
    void (bridge.agents?.list?.() ?? Promise.resolve([])).then(list => { if (current) apply(list) }).catch(() => { if (current) apply([]) })
    let version = 0
    function refresh() {
      const id = ++version
      void bridge.attention?.snapshot().then(s => {
        if (version === id) setPending(new Set(s.pending.map(p => p.taskId)))
      }).catch(() => { if (version === id) setPending(new Set()) })
    }
    const offPermissions = bridge.tasks?.onPermission?.(refresh)
    const offStatus = bridge.sidecar?.onStatus?.(s => { if (s.status === 'ready') refresh() })
    refresh()
    return () => { current = false; version++; off(); offPermissions?.(); offStatus?.(); el.close() }
  }, [])
  const groups = useMemo(() => missionGroups(tasks), [tasks])
  const recent = groups.filter(g => !g.live).slice(0, 8)
  const options = groups.filter(g => g.live || g.team[0].id === selected || recent.includes(g))
  const team = (options.find(g => g.team[0].id === selected) ?? options[0])?.team
  const needs = (t: Task) => pending.has(t.id) || waiting(t)
  const rows = tasks.filter(t => active(t) || pending.has(t.id)).sort((a,b) => Number(!!needs(b)) - Number(!!needs(a)))
  const open = (id: string) => { close(); onOpen(id) }
  return <dialog ref={dialog} className="mission" aria-label="全局动态" onCancel={e => { if (edit) { e.preventDefault(); setEdit(undefined) } else close() }}
    onClick={e => { if (e.target === e.currentTarget) close() }}>
    <div className="mission-inner">
      <header><Orbit size={20} /><strong>全局动态</strong><HudSwitch />
        <button type="button" className="btn" onClick={close} aria-label="关闭全局动态"><X size={16} /></button>
      </header>
      <div className="mission-stats">运行 {rows.filter(t => t.status === 'running').length}　排队 {rows.filter(t => t.status === 'queued').length}　待处理 {rows.filter(needs).length}</div>
      <div className="company-nav">
        <button disabled={!!edit} type="button" aria-pressed={mode==='company'} onClick={()=>setMode('company')}>公司全景</button>
        <button disabled={!team || !!edit} type="button" aria-pressed={mode==='tree'} onClick={()=>setMode('tree')}>协作关系</button>
        {mode==='tree' && team &&
        <select aria-label="选择办公室任务" value={team[0].id} onChange={e => select(e.target.value)}>
          {options.map(g => <option key={g.team[0].id} value={g.team[0].id}>{g.live ? '当前' : '最近'} · {g.team[0].title} · {g.team.length} 个任务</option>)}
        </select>
    }
      </div>
      {mode==='tree' && team ? <OrbitStation tasks={team} agentNames={names} onOpen={open} /> :
        agents ? <Company tasks={tasks} agents={agents} meetings={meetings} onOpen={open} edit={edit}
          customize={p => {
            const saved = readLook(p.id)
            setSaveError(false)
            setEdit({id:p.id,name:p.name,saved,look:saved})
          }} /> : <p>正在读取员工名册…</p>}
      <section className="mission-list">
      {edit ? <>
        {saveError && <p role="alert">无法保存造型，请检查本机存储后重试。</p>}
        <OutfitEditor key={edit.id} name={edit.name} look={edit.saved}
          onPreview={look=>setEdit({...edit,look})}
          onSave={look=>{
            if (!saveLook(edit.id,look)) { setSaveError(true); return }
            setEdit(undefined)
          }}
          onCancel={()=>setEdit(undefined)} />
      </> : <>
      <strong>全部工作区 · 实时任务</strong>
      {rows.length ? <div>{rows.map(t => <MissionRow key={t.id} item={t} names={names} open={open} pending={pending.has(t.id)} />)}</div>
        : <p>当前没有活动任务。开始任务后，办公室会显示每位成员的工作状态。</p>}
      </>}
      </section>
    </div>
  </dialog>
}

export function MissionControl(props: Props) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" aria-label="全局动态" title="全局动态 · 办公室与桌面 HUD" aria-haspopup="dialog"
      aria-expanded={open} onClick={() => setOpen(true)}><Orbit size={17} aria-hidden="true" /><span className="nav-label">全局动态</span></button>
    {open && createPortal(<Panel {...props} close={() => setOpen(false)} />, document.body)}
  </>
}
