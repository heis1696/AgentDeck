/**
 * 聊天：按圈分组（可整圈收起、组标题吸顶）、单条收成一行、用户的话始终显示、
 * 左缘索引线。只有已贴底时才跟随新发言；用户手动设过的折叠一律保留。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BookOpenText, ChevronDown, ChevronsDownUp, ChevronsUpDown, CornerDownRight, FilePenLine, SquareTerminal, TriangleAlert } from 'lucide-react'
import { sectionTitle, type MeetingDoc, type MeetingSeat } from '../../../../shared/meeting-room'
import type { Meeting, MeetingTurnDetail } from '../../../../shared/meeting'
import { MinimapRail } from '../../ui/MinimapRail'
import { Markdown } from '../Markdown'
import {
  changeViews,
  clockText,
  groupDefaultOpen,
  groupNote,
  isUserTurn,
  plainText,
  reportCaption,
  speechView,
  type ChatBlock,
  type ChatGroup
} from './meetingRoomModel'
import { MrButton, RoomAvatar, Wave, type RoomMember } from './roomAtoms'

interface Folds { groups: Map<string, boolean>; turns: Map<string, boolean> }
/** 折叠选择按会议记在内存里：切走再回来仍是用户摆的样子 */
const foldStore = new Map<string, Folds>()
function foldsOf(meetingId: string): Folds {
  let folds = foldStore.get(meetingId)
  if (!folds) foldStore.set(meetingId, folds = { groups: new Map(), turns: new Map() })
  return folds
}

const BOTTOM_SLACK = 24

export interface JumpRequest { turnId: string; nonce: number }

export function MeetingChat({ meeting, blocks, doc, members, jump, onLocate, onOpenMember }: {
  meeting: Meeting
  blocks: ChatBlock[]
  doc: MeetingDoc | null
  members: ReadonlyMap<string, RoomMember>
  jump: JumpRequest | null
  onLocate: (entryId: string) => void
  onOpenMember: (agentId: string, turnId: string | null) => void
}) {
  const room = meeting.room!
  const folds = foldsOf(meeting.id)
  const [foldTick, setFoldTick] = useState(0)
  const refold = () => setFoldTick((tick) => tick + 1)
  const nameOf = (id: string) => (id === 'user' ? '你' : members.get(id)?.name ?? id)

  const lastGroupKey = [...blocks].reverse().find((block) => block.kind === 'group')?.key
  const groupOpen = (key: string) => folds.groups.get(key) ?? groupDefaultOpen(blocks, key, meeting)
  const turnOpen = (turn: MeetingTurnDetail) => folds.turns.get(turn.id) ?? !speechView(turn).quiet

  /* ---- 索引线条目：收起的圈里的发言同样占一格 ---- */
  const navItems = useMemo(() => blocks.flatMap((block) => {
    if (block.kind === 'user') return [{ id: block.turn.id, group: '', turnId: block.turn.id, who: '你', at: '插话', text: plainText(speechView(block.turn).parts.text) }]
    const title = sectionTitle(block.section, room.kind)
    return [
      ...block.turns.map((turn) => ({
        id: turn.id,
        group: block.key,
        turnId: turn.id,
        who: isUserTurn(turn) ? '你' : turn.speaker?.name ?? nameOf(turn.agentId),
        at: title,
        text: turn.status === 'failed' ? `没说成：${turn.error ?? ''}` : plainText(speechView(turn).parts.text)
      })),
      ...block.live.map((seat) => ({ id: `live:${seat.agentId}`, group: block.key, turnId: '', who: nameOf(seat.agentId), at: title, text: liveText(seat) }))
    ]
  }), [blocks, members, room.kind])

  /* ---- 滚动 ---- */
  const scrollRef = useRef<HTMLElement>(null)
  const followRef = useRef(true)
  const [active, setActive] = useState(-1)
  const [flash, setFlash] = useState<string | null>(null)
  // 只有新增发言才跟随滚动：正在做什么的那句话怎么变都不算
  const signature = navItems.map((item) => item.id).join('|')

  const spy = () => {
    const box = scrollRef.current
    if (!box) return
    const top = box.getBoundingClientRect()
    const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 4
    const visible = navItems.map((item, index) => ({ index, rect: box.querySelector(`[data-nav-id="${CSS.escape(item.id)}"]`)?.getBoundingClientRect() }))
      .filter(({ rect }) => rect && rect.height > 0 && rect.bottom > top.top + 100 && rect.top < top.bottom)
    setActive(visible.length ? visible[atEnd ? visible.length - 1 : 0].index : -1)
  }
  const onScroll = () => {
    const box = scrollRef.current
    if (!box) return
    followRef.current = box.scrollHeight - box.scrollTop - box.clientHeight <= BOTTOM_SLACK
    spy()
  }
  useLayoutEffect(() => {
    const box = scrollRef.current
    if (box && followRef.current) box.scrollTop = box.scrollHeight
    spy()
  }, [signature])
  // 展开收起不触发滚动事件：重新看一眼还在不在底部
  useLayoutEffect(() => { onScroll() }, [foldTick])
  useEffect(() => {
    const box = scrollRef.current
    if (!box || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => { if (followRef.current) box.scrollTop = box.scrollHeight })
    observer.observe(box)
    return () => observer.disconnect()
  }, [])

  /* ---- 跳到某条：收起的圈和收起的单条先展开，再滚过去 ---- */
  const pendingJump = useRef<string | null>(null)
  const reveal = (turnId: string) => {
    for (const block of blocks) {
      if (block.kind === 'group' && block.turns.some((turn) => turn.id === turnId)) folds.groups.set(block.key, true)
    }
    folds.turns.set(turnId, true)
    pendingJump.current = turnId
    setFlash(turnId)
    refold()
  }
  useEffect(() => { if (jump) reveal(jump.turnId) }, [jump?.nonce])
  useLayoutEffect(() => {
    const id = pendingJump.current
    const box = scrollRef.current
    if (!id || !box) return
    const target = box.querySelector(`[data-nav-id="${CSS.escape(id)}"]`)
    if (!target || !box.getClientRects().length) return
    pendingJump.current = null
    followRef.current = false
    box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - 88
    onScroll()
  })

  const foldAll = (open: boolean) => {
    for (const block of blocks) {
      if (block.kind !== 'group') continue
      folds.groups.set(block.key, open)
      for (const turn of block.turns) if (!isUserTurn(turn)) folds.turns.set(turn.id, open)
    }
    refold()
  }

  const lookButton = (agentId: string, turnId: string | null) => (
    <button type="button" className="mr-look" onClick={() => onOpenMember(agentId, turnId)} aria-label={`看${nameOf(agentId)}这次的执行过程`}>
      <SquareTerminal aria-hidden="true" />执行过程
    </button>
  )

  const userMessage = (turn: MeetingTurnDetail) => (
    <article key={turn.id} className={`mr-msg mr-me${flash === turn.id ? ' is-flash' : ''}`} data-turn-id={turn.id} data-nav-id={turn.id}>
      <div className="mr-mh">
        <RoomAvatar you />
        <b>你</b>
        {turn.room?.addressedTo && <span className="mr-re">点名 {nameOf(turn.room.addressedTo)}</span>}
        <time>{clockText(turn.startedAt ?? turn.endedAt)}</time>
      </div>
      <div className="mr-mb"><p>{speechView(turn).parts.text}</p></div>
    </article>
  )

  const message = (turn: MeetingTurnDetail) => {
    if (isUserTurn(turn)) return userMessage(turn)
    const member = members.get(turn.agentId)
    const name = turn.speaker?.name ?? nameOf(turn.agentId)
    const view = speechView(turn)
    const failed = turn.status === 'failed'
    if (failed) {
      return (
        <article key={turn.id} className="mr-msg mr-live is-stuck" data-turn-id={turn.id} data-nav-id={turn.id}>
          <div className="mr-mh">
            <RoomAvatar member={member} />
            <b>{name}</b>
            <span className="mr-st"><TriangleAlert aria-hidden="true" />没说成：{turn.error || '原因未知'}</span>
            {lookButton(turn.agentId, turn.id)}
          </div>
        </article>
      )
    }
    const open = turnOpen(turn)
    const changes = changeViews(turn.room?.changes, doc)
    const replyTo = turn.room?.replyTo
    const toggle = () => { folds.turns.set(turn.id, !open); refold() }
    return (
      <article key={turn.id} className={`mr-msg${open ? ' is-open' : ''}${flash === turn.id ? ' is-flash' : ''}`} data-turn-id={turn.id} data-nav-id={turn.id}>
        <div className="mr-mh">
          <button type="button" className="mr-msg-toggle" aria-expanded={open} aria-label={`${open ? '收起' : '展开'}${name}的发言`} onClick={toggle}>
            <RoomAvatar member={member} />
            <b>{name}</b>
            {replyTo && <span className="mr-re"><CornerDownRight aria-hidden="true" />接{replyTo === 'user' ? '你' : ` ${nameOf(replyTo)}`}</span>}
            {turn.room?.late && <span className="mr-late">迟到</span>}
            {!open && <span className="mr-gist">{view.gist}</span>}
            {!open && changes[0] && <span className="mr-mini"><FilePenLine aria-hidden="true" />{changes[0].title}</span>}
          </button>
          {lookButton(turn.agentId, turn.id)}
          <time>{clockText(turn.startedAt ?? turn.endedAt)}</time>
          <button type="button" className="mr-chev-btn" tabIndex={-1} aria-hidden="true" onClick={toggle}><ChevronDown className="mr-chev" /></button>
        </div>
        {open && (
          <div className="mr-mb">
            {view.parts.text && <Markdown text={view.parts.text} parseProtocolTags={false} />}
            {view.parts.report && (
              <details className="mr-rep" onToggle={onScroll}>
                <summary>
                  <BookOpenText aria-hidden="true" /><b>{view.parts.report.title}</b>
                  <span className="mr-cap">{reportCaption(view.parts.report.body)}</span>
                  <ChevronDown className="mr-chev" aria-hidden="true" />
                </summary>
                <div className="mr-rep-body"><Markdown text={view.parts.report.body} parseProtocolTags={false} /></div>
              </details>
            )}
            {changes.length > 0 && (
              <div className="mr-chips">
                {changes.map((change, index) => {
                  const warn = !change.ok || change.label === '不同意'
                  const Icon = warn ? TriangleAlert : FilePenLine
                  return (
                    <button
                      key={index}
                      type="button"
                      className={`mr-chip${warn ? ' is-no' : ''}`}
                      data-hit={change.entryId}
                      disabled={!change.entryId}
                      onClick={() => change.entryId && onLocate(change.entryId)}
                    >
                      <Icon aria-hidden="true" />
                      {change.ok ? `${change.label}：${change.title}` : `${change.label}没做成：${change.title}${change.note ? `。${change.note}` : ''}`}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </article>
    )
  }

  const liveRow = (seat: MeetingSeat) => {
    const bad = seat.state !== 'speaking'
    return (
      <div key={`live:${seat.agentId}`} className={`mr-msg mr-live${bad ? ' is-stuck' : ''}`} data-nav-id={`live:${seat.agentId}`} data-live={seat.agentId}>
        <div className="mr-mh">
          <RoomAvatar member={members.get(seat.agentId)} />
          <b>{nameOf(seat.agentId)}</b>
          <span className="mr-st">{bad ? <TriangleAlert aria-hidden="true" /> : <Wave />}{liveText(seat)}</span>
          {lookButton(seat.agentId, seat.turnId ?? null)}
        </div>
      </div>
    )
  }

  const group = (block: ChatGroup) => {
    const open = groupOpen(block.key)
    const speakers = meeting.participants.map((item) => item.agentId)
    return (
      <div className={`mr-lap${open ? ' is-open' : ''}`} key={block.key} data-lap={block.key}>
        <button type="button" className="mr-lap-head" aria-expanded={open} onClick={() => { folds.groups.set(block.key, !open); refold() }}>
          <ChevronDown className="mr-chev" aria-hidden="true" />
          {sectionTitle(block.section, room.kind)}
          <span className="mr-cap mr-dim">{groupNote(block, meeting, doc, block.key === lastGroupKey)}</span>
          <span className="mr-stack">{speakers.map((id) => <RoomAvatar key={id} member={members.get(id)} />)}</span>
        </button>
        <div className="mr-flow">
          {open ? block.turns.map(message) : block.turns.filter(isUserTurn).map(userMessage)}
          {open && block.live.map(liveRow)}
        </div>
      </div>
    )
  }

  return (
    <div className="mr-pane mr-chatpane">
      <MinimapRail
        count={navItems.length > 1 ? navItems.length : 0}
        activeIndex={active}
        ariaLabel="发言索引"
        gapBefore={(index) => (navItems[index].group !== navItems[index - 1].group ? 6 : 0)}
        labelFor={(index) => `${navItems[index]?.who}，${navItems[index]?.text.slice(0, 40)}`}
        renderPreview={(index) => navItems[index] && (
          <>
            <div className="chat-minimap-pop-head">{navItems[index].who}<span className="mr-pop-at">{navItems[index].at}</span></div>
            <div className="mr-pop-text">{navItems[index].text}</div>
          </>
        )}
        onNavigate={(index) => {
          const item = navItems[index]
          if (!item) return
          if (item.turnId) { reveal(item.turnId); return }
          folds.groups.set(item.group, true)
          pendingJump.current = item.id
          refold()
        }}
      />
      <section className="mr-chat" ref={scrollRef} onScroll={onScroll} aria-label="聊天" tabIndex={0}>
        <div className="mr-bar">
          <h2>聊天</h2>
          <span className="mr-push" />
          <MrButton tone="ghost" size="sm" icon={<ChevronsUpDown aria-hidden="true" />} onClick={() => foldAll(true)}>全部展开</MrButton>
          <MrButton tone="ghost" size="sm" icon={<ChevronsDownUp aria-hidden="true" />} onClick={() => foldAll(false)}>全部收起</MrButton>
        </div>
        {blocks.map((block) => (block.kind === 'user' ? userMessage(block.turn) : group(block)))}
        {!blocks.length && <p className="mr-none">还没有人发言</p>}
      </section>
    </div>
  )
}

function liveText(seat: MeetingSeat): string {
  if (seat.state === 'stuck') return '很久没有动静，他晚到的内容会放进下一圈'
  if (seat.state === 'failed') return `没说成：${seat.error || '原因未知'}`
  return seat.doing || '正在写'
}
