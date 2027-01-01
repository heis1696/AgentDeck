import { useEffect, useRef, useState } from 'react'
import { Minus, Plus, RotateCcw, ScanFace, Users } from 'lucide-react'
import type { Resident } from './company'
import type { Frame, Viewport } from './viewport'
import type { EditSession } from './CompanyView'
import './office.css'

interface Props {
  members: Resident[]
  edit?: EditSession
  customize(person: Resident): void
  onOpen(id: string): void
  paused: boolean
  hidden: boolean
}

function target(person: Resident) {
  return person.meetingId ? 'meeting:' + person.meetingId : person.tasks[0]?.id
}

export function OfficeView({ members, edit, customize, onOpen, paused, hidden }: Props) {
  const [over, hover] = useState(-1)
  const [follow, select] = useState('')
  const [failed, fail] = useState(() => !window.WebGL2RenderingContext)
  const [ready, loaded] = useState(false)
  const canvas = useRef<HTMLCanvasElement>(null)
  const view = useRef<Viewport>()
  const focus = members.findIndex(m=>m.id===(edit?.id ?? follow))
  const frame = useRef<Frame>({ members, focus, paused, hidden })
  function open(p: Resident) {
    if (edit) return
    const id=target(p)
    if (id) onOpen(id)
    else select(p.id)
  }
  const latest = useRef({ members, open })
  latest.current = { members, open }

  useEffect(() => {
    frame.current = { members, preview: edit, focus, paused, hidden }
    try { view.current?.update(frame.current) } catch { fail(true) }
  }, [members, edit, focus, paused, hidden])

  useEffect(() => {
    const el = canvas.current
    if (!el || failed) return
    let cancelled = false
    const fallback = () => { if (!cancelled) fail(true) }
    void Promise.all([import('./viewport'),import('./library')]).then(async ([{ mountOffice }, { openLibrary }]) => {
      if (cancelled) return
      const avatars = await openLibrary()
      if (cancelled) { avatars.dispose(); return }
      try {
        view.current = mountOffice(el, frame.current, avatars, i => {
          const person = latest.current.members[i]
          if (person) latest.current.open(person)
        }, hover, fallback)
        loaded(true)
      } catch (error) { avatars.dispose(); throw error }
    }).catch(fallback)
    return () => {
      cancelled = true
      view.current?.dispose()
      view.current = undefined
    }
  }, [failed])

  return <div className="office">
    {failed ? <span className="office-hint" role="status">3D 暂不可用，仍可从名册打开任务和编辑造型</span> : <>
      <div className="office-stage">
        <canvas ref={canvas} aria-label="三维办公室，拖动调整视角，点击员工打开任务" />
        {!ready && <span className="office-loading" role="status">正在布置办公室…</span>}
        {members.map((p,i)=><button key={p.id} type="button" disabled={!!edit}
          className={'office-label is-' + p.state}
          title={p.name+' · '+p.label+' · '+(p.tasks[0]?.title ?? p.department)}
          aria-label={target(p) ? '打开任务：'+(p.tasks[0]?.title ?? p.label) : '跟随'+p.name}
          onFocus={()=>view.current?.highlight(i)} onBlur={()=>view.current?.highlight(-1)}
          onPointerEnter={()=>view.current?.highlight(i)} onPointerLeave={()=>view.current?.highlight(-1)}
          onClick={()=>open(p)}>
          <i aria-hidden="true" /><span>{p.name}</span>
          {(over===i || focus===i) && <small>{p.label}</small>}
        </button>)}
      </div>
      <div className="office-actions">
        <button type="button" disabled={!!edit} onClick={()=>select(members[(focus+1)%members.length].id)} title="依次近看员工"><ScanFace />{focus<0?'近看':'下一位'}</button>
        <button type="button" disabled={!!edit} aria-label="恢复全景" onClick={()=>select('')}><Users />全景</button>
        <span className="office-hint">{focus<0?'拖动旋转 · 点击员工进入任务':'跟随 · '+members[focus].name}</span>
      <button type="button" title="左转" aria-label="左转" onClick={() => view.current?.command('left')}><RotateCcw /></button>
      <button type="button" title="右转" aria-label="右转" onClick={() => view.current?.command('right')}><RotateCcw className="office-flip" /></button>
      <button type="button" title="缩小" aria-label="缩小" onClick={() => view.current?.command('far')}><Minus /></button>
      <button type="button" title="放大" aria-label="放大" onClick={() => view.current?.command('near')}><Plus /></button>
      </div>
    </>}
    <div className="company-roster" aria-label="员工名册">
      {members.map((p,i)=><div className="company-person" key={p.id}>
        <button type="button" className="company-name" disabled={!!edit || !target(p)} onClick={()=>open(p)}>
          <strong>{p.name}</strong><span>{p.leader?'领队 · ':''}{p.department} · {p.label} · {p.floor+1}F-{String(p.slot+1).padStart(2,'0')}</span>
        </button>
        {!failed && <button type="button" disabled={!!edit} aria-pressed={focus===i} onClick={()=>select(focus===i?'':p.id)}>{focus===i?'全景':'跟随'}</button>}
        <button type="button" disabled={!!edit} aria-label={'编辑造型：'+p.name} onClick={()=>{select(p.id);customize(p)}}>造型</button>
      </div>)}
    </div>
  </div>
}
