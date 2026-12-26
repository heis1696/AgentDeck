/**
 * 共用文档：进展、封面统计、条目（状态 / 表态头像 / 历史 / 分歧选项 / 行内改写）。
 * 评审文档类另有「新版 / 问题 / 对照原稿」三个视图。状态与票数一律来自契约纯函数。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, Download, FilePenLine, History, MessagesSquare, Pencil, Plus, Undo2, X } from 'lucide-react'
import { isComposingKey } from '../../ui/interaction-center'
import {
  countEntries,
  type MeetingDoc,
  type MeetingEntry,
  type MeetingEntryCounts,
  type MeetingEntryVersion,
  type MeetingUserAction
} from '../../../../shared/meeting-room'
import type { Meeting } from '../../../../shared/meeting'
import {
  diffText,
  disputeView,
  docArea,
  entryFoot,
  historyLabel,
  isDone,
  isRemoved,
  issueNumbers,
  memberIdsOf,
  mentionText,
  orderEntries,
  removalProposal,
  severityLabel,
  stopBlocked,
  type DiffSegment,
  type DocTab
} from './meetingRoomModel'
import { MrButton, RoomAvatar, type RoomMember } from './roomAtoms'

export interface LocateRequest { entryId: string; nonce: number }
export type RoomAct = (action: MeetingUserAction, key?: string) => Promise<boolean>

/** version 与 base 是动手改之前看到的那一版 */
interface EditDraft { version: number; base: { title: string; text: string }; title: string; text: string }
interface AddDraft { title: string; text: string }

/** 打过的字按会议记着：切走再回来还在 */
const editDrafts = new Map<string, Record<string, EditDraft>>()
const addDrafts = new Map<string, AddDraft>()

/** 输入框会把换行规整掉，只差换行不算改过 */
const plainBreaks = (value: string) => value.replace(/\r\n?/g, '\n')
const touched = (draft: EditDraft) => plainBreaks(draft.title) !== plainBreaks(draft.base.title) || plainBreaks(draft.text) !== plainBreaks(draft.base.text)

const METER_KEYS = [
  ['me', 'user', '你定了'],
  ['ok', 'agreed', '大家同意'],
  ['no', 'objected', '有分歧'],
  ['wait', 'pending', '待表态']
] as const

function Meter({ counts, small }: { counts: MeetingEntryCounts; small?: boolean }) {
  return (
    <div className={`mr-meter${small ? ' is-small' : ''}`} title={small ? '整份文档的进展' : undefined} aria-hidden="true">
      {METER_KEYS.map(([key, field]) => (counts[field] ? <i key={key} className={`k-${key}`} style={{ flex: counts[field] }} /> : null))}
    </div>
  )
}

function Segments({ segments, showRemoved }: { segments: DiffSegment[]; showRemoved: boolean }) {
  return <>{segments.map((segment, index) => (
    segment.type === 'ins' ? <ins key={index}>{segment.text}</ins>
      : segment.type === 'del' ? (showRemoved ? <del key={index}>{segment.text}</del> : null)
        : <span key={index}>{segment.text}</span>
  ))}</>
}

export function MeetingDocPane({ meeting, doc, members, tab, onTab, locate, busy, act, onSource, onExport }: {
  meeting: Meeting
  doc: MeetingDoc | null
  members: ReadonlyMap<string, RoomMember>
  tab: DocTab
  onTab: (tab: DocTab) => void
  locate: LocateRequest | null
  busy: ReadonlySet<string>
  act: RoomAct
  onSource: (turnId: string) => void
  onExport: () => void
}) {
  const room = meeting.room!
  const ids = memberIdsOf(meeting)
  const nameOf = (id: string) => (id === 'user' ? '你' : id === 'original' ? '原稿' : members.get(id)?.name ?? id)
  const editable = !isDone(meeting) && (meeting.status === 'active' || meeting.status === 'waiting_user') && !stopBlocked(meeting)
  const lockReason = isDone(meeting) ? '会议已结束，不能再提交修改，你输入的文字还留着'
    : stopBlocked(meeting) || meeting.status === 'cancelled' ? '会议已经停止，不能再提交修改，你输入的文字还留着'
      : meeting.status === 'draft' ? '会议还没开始，还不能提交'
        : !editable ? '现在不能提交修改，你输入的文字还留着'
          : null
  // 后端只在停下等你时接受「再聊聊」
  const discussable = meeting.status === 'waiting_user' && (room.waiting === 'talk' || room.waiting === 'decide')
  const reviewDocument = room.kind === 'review' && room.target === 'document'
  const view: DocTab = reviewDocument ? tab : docArea(room) === 'issue' ? 'issues' : 'doc'
  const area = view === 'issues' ? 'issue' : 'doc'

  const [picks, setPicks] = useState<Record<string, string>>({})
  const [edits, setEdits] = useState<Record<string, EditDraft>>(() => editDrafts.get(meeting.id) ?? {})
  const [adding, setAdding] = useState<AddDraft | null>(() => addDrafts.get(meeting.id) ?? null)
  useEffect(() => { editDrafts.set(meeting.id, edits) }, [meeting.id, edits])
  useEffect(() => {
    if (adding) addDrafts.set(meeting.id, adding)
    else addDrafts.delete(meeting.id)
  }, [meeting.id, adding])
  const [histories, setHistories] = useState<Record<string, boolean>>({})
  const [removedOpen, setRemovedOpen] = useState(false)
  const [stale, setStale] = useState<string | null>(null)
  const [hit, setHit] = useState<string | null>(null)
  const scrollRef = useRef<HTMLElement>(null)
  const pending = useRef<string | null>(null)

  useEffect(() => {
    if (!locate) return
    pending.current = locate.entryId
    setHit(locate.entryId)
  }, [locate?.nonce])
  useLayoutEffect(() => {
    const id = pending.current
    const box = scrollRef.current
    if (!id || !box) return
    const target = box.querySelector<HTMLElement>(`[data-entry="${CSS.escape(id)}"]`)
    if (!target) {
      if (doc?.entries.some((entry) => entry.id === id && isRemoved(doc, entry, ids))) setRemovedOpen(true)
      return
    }
    if (!box.getClientRects().length) return
    pending.current = null
    const rect = target.getBoundingClientRect()
    const bounds = box.getBoundingClientRect()
    if (rect.top < bounds.top + 50 || rect.bottom > bounds.bottom) {
      box.scrollTop += rect.top - bounds.top - Math.max(60, Math.min(70, bounds.height - rect.height))
    }
  })

  const closeEdit = (entryId: string) => setEdits((current) => {
    const next = { ...current }
    delete next[entryId]
    return next
  })
  const patchEdit = (entryId: string, patch: Partial<EditDraft>) => setEdits((current) => (current[entryId] ? { ...current, [entryId]: { ...current[entryId], ...patch } } : current))

  // 打开了还没打字、条目就被别人动过：收起编辑框看新内容。打过字的一律留着
  useEffect(() => {
    for (const [entryId, draft] of Object.entries(edits)) {
      const current = doc?.entries.find((entry) => entry.id === entryId)
      if (current && current.version !== draft.version && !touched(draft)) {
        setStale(entryId)
        closeEdit(entryId)
      }
    }
  }, [doc?.revision, edits])

  // 外部更新移除了原本选中的裁定选项时清掉失效选择，免得同选项日后重现时误复用
  useEffect(() => {
    if (!doc) return
    setPicks((current) => {
      let changed = false
      const next: Record<string, string> = {}
      for (const [entryId, pickedId] of Object.entries(current)) {
        const entry = doc.entries.find((item) => item.id === entryId)
        const valid = !!entry && !!disputeView(doc, entry, ids)?.options.some((option) => option.id === pickedId)
        if (valid) next[entryId] = pickedId
        else changed = true
      }
      return changed ? next : current
    })
  }, [doc?.revision])

  const editLockRef = useRef<Set<string>>(new Set())

  if (!doc || !doc.entries.length) {
    return (
      <section className="mr-doc" ref={scrollRef} aria-label="共用文档">
        <div className="mr-sheet is-empty">
          <div className="mr-blank">
            <FilePenLine aria-hidden="true" />
            <b>还是空的</b>谁有结论，谁就往里写
          </div>
        </div>
        {((editable && room.step !== 'questions') || adding) && <AddEntry adding={adding} setAdding={setAdding} busy={busy} act={act} area={area} editable={editable} lockReason={lockReason} />}
      </section>
    )
  }

  const counts = countEntries(doc, ids, area)
  const gone = (entry: MeetingEntry) => isRemoved(doc, entry, ids)
  const issues = doc.entries.filter((entry) => entry.area === 'issue' && !gone(entry))
  const ordered = orderEntries(doc, area, ids)
  // 正在改的条目被删掉或并走了，编辑框仍留在外面
  const shown = [...ordered.shown, ...ordered.removed.filter((entry) => edits[entry.id])]
  const removed = ordered.removed.filter((entry) => !edits[entry.id])
  const changedCount = doc.entries.filter((entry) => entry.area === 'doc' && !gone(entry)
    && (entry.original ? entry.original.text !== entry.text : !!entry.text.trim())).length

  const title = view === 'issues' && reviewDocument ? `${issues.length} 个问题` : view === 'compare' ? '和原稿比' : doc.title || room.docTitle
  const subtitle = view === 'issues'
    ? (reviewDocument ? '谁提的、多少人提到、现在怎么样' : '只写问题和改法，不会改你的文件')
    : view === 'compare' ? `绿色是新加的，改了 ${changedCount} 处`
      : reviewDocument ? (isDone(meeting) ? '改好的新版，你的原稿没有动' : '从你的原稿复制出来的，原稿没有动')
        : `${ids.length} 个人一起写，轮到谁谁写，改过的都有记录`

  const versionBy = (version: MeetingEntryVersion) => (
    version.by === 'user' ? <RoomAvatar you title="你" />
      : version.by === 'original' ? <span className="mr-av is-origin" title="原稿" aria-hidden="true">原</span>
        : <RoomAvatar member={members.get(version.by)} />
  )

  const startEdit = (entry: MeetingEntry) => {
    setStale(null)
    setEdits((current) => ({ ...current, [entry.id]: { version: entry.version, base: { title: entry.title, text: entry.text }, title: entry.title, text: entry.text } }))
  }
  const changedUnder = (entry: MeetingEntry, draft: EditDraft) => entry.version !== draft.version || gone(entry)
  /** 原样提交；一个字没改就不提交，不产生新版本 */
  const submitEdit = async (entry: MeetingEntry, draft: EditDraft, version: number) => {
    if (editLockRef.current.has(entry.id)) return
    editLockRef.current.add(entry.id)
    try {
      const ok = await act({ type: 'edit_entry', entryId: entry.id, version, title: draft.title, text: draft.text }, `entry:${entry.id}`)
      if (ok) closeEdit(entry.id)
    } finally {
      editLockRef.current.delete(entry.id)
    }
  }
  const saveEdit = async (entry: MeetingEntry) => {
    const draft = edits[entry.id]
    if (!editable || busy.has(`entry:${entry.id}`) || !draft || !draft.title.trim() || !draft.text.trim() || changedUnder(entry, draft)) return
    if (!touched(draft)) closeEdit(entry.id)
    else await submitEdit(entry, draft, draft.version)
  }
  const overwrite = async (entry: MeetingEntry) => {
    const draft = edits[entry.id]
    if (!editable || busy.has(`entry:${entry.id}`) || !draft || !draft.title.trim() || !draft.text.trim()) return
    // 已经删掉的要先放回来（版本 +1），才改得进去
    const restore = gone(entry)
    if (restore && !await act({ type: 'restore_entry', entryId: entry.id }, `entry:${entry.id}`)) return
    await submitEdit(entry, draft, restore ? entry.version + 1 : entry.version)
  }

  const editor = (entry: MeetingEntry, draft: EditDraft, working: boolean) => {
    const conflict = changedUnder(entry, draft)
    const canSave = editable && !working && !!draft.title.trim() && !!draft.text.trim()
    const by = nameOf(entry.history.at(-1)?.by ?? 'original')
    const what = gone(entry) ? (entry.removal?.into ? '并走了' : '删掉了') : entry.removed ? '提议删掉了' : '改过了'
    return (
      <form className="mr-edit" onSubmit={(event) => { event.preventDefault(); void saveEdit(entry) }} onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); closeEdit(entry.id) } }}>
        <input
          aria-label="条目标题"
          value={draft.title}
          autoFocus
          onChange={(event) => patchEdit(entry.id, { title: event.target.value })}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            if (!isComposingKey(event.nativeEvent)) void saveEdit(entry)
          }}
        />
        <textarea aria-label="条目正文" rows={3} value={draft.text} onChange={(event) => patchEdit(entry.id, { text: event.target.value })} />
        {conflict && (
          <div className="mr-now" role="alert">
            <p className="mr-stale">你改的时候，这条被 {by} {what}。现在的内容：</p>
            <b>{entry.title}</b>
            <p className="mr-tx">{entry.text}</p>
          </div>
        )}
        <div className="mr-row">
          {conflict ? (
            <>
              <MrButton tone="primary" size="sm" disabled={!canSave} onClick={() => void overwrite(entry)} data-entry-act="overwrite">用我的覆盖</MrButton>
              <MrButton tone="ghost" size="sm" disabled={working} onClick={() => closeEdit(entry.id)} data-entry-act="discard">放弃我的</MrButton>
              {lockReason && <span className="mr-cap mr-faint" role="status">{lockReason}</span>}
            </>
          ) : (
            <>
              <MrButton tone="primary" size="sm" disabled={!canSave} onClick={() => void saveEdit(entry)} data-entry-act="save">改好了</MrButton>
              <MrButton tone="ghost" size="sm" onClick={() => closeEdit(entry.id)}>取消</MrButton>
              <span className="mr-cap mr-faint" role={lockReason ? 'status' : undefined}>{lockReason ?? '你改过的直接算你定了'}</span>
            </>
          )}
        </div>
      </form>
    )
  }

  const body = (entry: MeetingEntry) => {
    if (view === 'compare') {
      const before = entry.original?.text ?? ''
      const after = gone(entry) ? '' : entry.text
      return <p className="mr-tx"><Segments segments={diffText(before, after)} showRemoved /></p>
    }
    if (reviewDocument && view === 'doc') {
      if (!entry.original && !entry.text.trim()) {
        const numbers = issueNumbers(doc, entry.id)
        return <p className="mr-tx mr-dim">原稿没有这一节{numbers.length ? `，问题 ${numbers.join('、')} 谈定后补上` : ''}。</p>
      }
      if (entry.original && entry.original.text === entry.text) return <p className="mr-tx">{entry.text}</p>
      return <p className="mr-tx"><Segments segments={diffText(entry.original?.text ?? '', entry.text)} showRemoved={false} /></p>
    }
    return <p className="mr-tx">{entry.text}</p>
  }

  const article = (entry: MeetingEntry) => {
    const foot = entryFoot(doc, entry, ids, nameOf)
    const status = foot.view.status
    const proposal = removalProposal(doc, entry, ids, nameOf)
    // 评审文档的分歧只在「问题」视图里摆选项，「新版」保持可读；删不删的分歧只有这一处能选
    const dispute = editable && status === 'objected' && view !== 'compare' && (proposal || !(reviewDocument && view === 'doc')) ? disputeView(doc, entry, ids) : null
    const rawPick = picks[entry.id]
    const validPick = rawPick && dispute?.options.some((option) => option.id === rawPick) ? rawPick : undefined
    const picked = dispute ? validPick ?? dispute.preset ?? '' : ''
    const key = `entry:${entry.id}`
    const working = busy.has(key)
    const draft = edits[entry.id]
    const editing = !!draft
    const severity = severityLabel(entry.severity)
    const numbers = view !== 'issues' && reviewDocument ? issueNumbers(doc, entry.id) : []
    const mentioned = view === 'issues' ? mentionText(entry) : ''
    const original = status === 'original'
    const showVotes = status !== 'user' && !original && status !== 'removed'
    const open = !!histories[entry.id]
    // 待表态的条目把快捷操作常亮；已有结论的在悬停或聚焦时才露出
    const pinnedActs = !!proposal || (status === 'pending' && !reviewDocument)
    const stanceWords = proposal
      ? { agree: `同意${entry.removal?.into ? '并过去' : '删掉'}`, object: '不同意', none: '还没表态' }
      : { agree: '同意', object: '不同意', none: '还没表态' }
    const acts = entry.user === 'shelved' || status === 'removed' ? (
      <MrButton size="sm" icon={<Undo2 aria-hidden="true" />} disabled={working} data-entry-act="restore" onClick={() => void act({ type: 'restore_entry', entryId: entry.id }, key)}>恢复</MrButton>
    ) : proposal ? (
      <>
        <MrButton size="sm" icon={<Check aria-hidden="true" />} disabled={working} data-entry-act="decide" onClick={() => void act({ type: 'decide_entry', entryId: entry.id, version: entry.version }, key)}>{proposal.approve}</MrButton>
        <MrButton size="sm" icon={<Undo2 aria-hidden="true" />} disabled={working} data-entry-act="keep-entry" onClick={() => void act({ type: 'restore_entry', entryId: entry.id }, key)}>留着</MrButton>
      </>
    ) : (
      <>
        {status !== 'user' && <MrButton size="sm" icon={<Check aria-hidden="true" />} disabled={working} data-entry-act="decide" onClick={() => void act({ type: 'decide_entry', entryId: entry.id, version: entry.version }, key)}>就这么定</MrButton>}
        {entry.user === 'decided' && <MrButton size="sm" icon={<Undo2 aria-hidden="true" />} disabled={working} data-entry-act="undecide" onClick={() => void act({ type: 'restore_entry', entryId: entry.id }, key)}>撤回我的决定</MrButton>}
        <MrButton tone="ghost" size="sm" iconOnly icon={<Pencil aria-hidden="true" />} disabled={working} title="我来改" aria-label={`我来改「${entry.title}」`} data-entry-act="edit" onClick={() => startEdit(entry)} />
        <MrButton tone="ghost" size="sm" iconOnly icon={<X aria-hidden="true" />} disabled={working} title="先不要" aria-label={`先不要「${entry.title}」`} data-entry-act="shelve" onClick={() => void act({ type: 'shelve_entry', entryId: entry.id, version: entry.version }, key)} />
      </>
    )
    return (
      <article key={entry.id} className={`mr-ent${hit === entry.id ? ' is-hit' : ''}`} data-entry={entry.id} data-status={status}>
        {!original && (
          <span className={`mr-g is-${foot.tone}`} aria-hidden="true">
            {foot.tone === 'no' ? '!' : status === 'removed' ? <X /> : foot.tone === 'wait' ? null : <Check />}
          </span>
        )}
        {draft ? editor(entry, draft, working) : (
          <>
            <h3>
              {severity && <span className={`mr-sev is-${entry.severity}`}>{severity}</span>}
              {proposal ? <s>{entry.title}</s> : entry.user === 'shelved' ? `没选的：${entry.title}` : entry.title}
            </h3>
            {proposal && <p className="mr-proposal">{proposal.title}{proposal.reason ? `：${proposal.reason}` : ''}</p>}
            {view === 'issues' && entry.location && <div className="mr-loc">{reviewDocument ? `位置：${entry.location}` : entry.location}</div>}
            {body(entry)}
          </>
        )}
        {stale === entry.id && <p className="mr-stale" role="alert">这条刚被别人改过，已换成新内容。看过再改。</p>}
        {dispute && (
          <>
            <div
              className="mr-pick"
              role="radiogroup"
              aria-label={`「${entry.title}」怎么定`}
              onKeyDown={(event) => {
                if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
                const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
                const at = radios.indexOf(event.target as HTMLButtonElement)
                if (at < 0) return
                event.preventDefault()
                const next = radios[(at + (event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1) + radios.length) % radios.length]
                next.focus()
                setPicks({ ...picks, [entry.id]: next.dataset.option! })
              }}
            >
              {dispute.options.map((option) => (
                <button key={option.id} type="button" role="radio" aria-checked={picked === option.id} data-option={option.id} onClick={() => setPicks({ ...picks, [entry.id]: option.id })}>
                  <b>{option.title}<span className="mr-stack">{option.supporters.map((id) => <RoomAvatar key={id} member={members.get(id)} />)}</span></b>
                  <p>{option.detail}</p>
                </button>
              ))}
            </div>
            <div className="mr-row mr-pick-acts">
              <MrButton tone="primary" size="sm" disabled={working || !picked} data-entry-act="decide-option" onClick={() => { if (!editable || working || !picked) return; void act({ type: 'decide_entry', entryId: dispute.entry.id, version: dispute.entry.version, option: picked }, key) }}>按我选的定</MrButton>
              {discussable && <MrButton tone="ghost" size="sm" disabled={working} data-entry-act="discuss" onClick={() => void act({ type: 'discuss_entry', entryId: dispute.entry.id }, key)}>让他们再聊聊</MrButton>}
            </div>
          </>
        )}
        {!original && !editing && (
          <div className={`mr-foot${open ? ' is-open' : ''}`}>
            {showVotes && (
              <span className="mr-votes" role="img" aria-label={foot.view.votes.map((vote) => `${nameOf(vote.agentId)}${stanceWords[vote.vote]}`).join('，')}>
                {foot.view.votes.map((vote) => (
                  <RoomAvatar
                    key={vote.agentId}
                    member={members.get(vote.agentId)}
                    className={vote.vote === 'agree' ? '' : vote.vote === 'object' ? 'is-object' : 'is-none'}
                    title={`${nameOf(vote.agentId)}${stanceWords[vote.vote]}${vote.vote === 'object' && vote.reason ? `：${vote.reason}` : ''}`}
                  />
                ))}
              </span>
            )}
            <span className={`mr-verdict is-${foot.tone}`}>{foot.label}</span>
            {numbers.length > 0 && <span className="mr-faint">对应问题 {numbers.join('、')}</span>}
            {mentioned && <span className="mr-faint">{mentioned}</span>}
            <button type="button" className="mr-hs" aria-expanded={open} data-entry-act="history" onClick={() => setHistories({ ...histories, [entry.id]: !open })}>
              <History aria-hidden="true" />{historyLabel(entry, nameOf)}
            </button>
            {editable && view !== 'compare' && <span className={`mr-acts${pinnedActs ? '' : ' is-quiet'}`}>{acts}</span>}
          </div>
        )}
        {original && !editing && editable && view !== 'compare' && <span className="mr-acts is-quiet is-float">{acts}</span>}
        {open && (
          <ol className="mr-history">
            {entry.history.map((version, index) => (
              <li key={`${version.version}:${index}`} data-version={version.version}>
                {versionBy(version)}
                <span><span className="mr-sr">{nameOf(version.by)}：</span>{version.reason || version.title}</span>
                <span className="mr-push" />
                {version.turnId && version.by !== 'user' && version.by !== 'original' && (
                  <MrButton tone="ghost" size="sm" icon={<MessagesSquare aria-hidden="true" />} data-entry-act="source" onClick={() => onSource(version.turnId!)}>看原话</MrButton>
                )}
                {editable && version.version !== entry.version && (
                  <MrButton tone="ghost" size="sm" icon={<Undo2 aria-hidden="true" />} disabled={working} data-entry-act="revert" onClick={() => void act({ type: 'revert_entry', entryId: entry.id, toVersion: version.version }, key)}>退回这一版</MrButton>
                )}
              </li>
            ))}
          </ol>
        )}
      </article>
    )
  }

  const listed = view === 'compare' ? shownForCompare(doc, (entry) => gone(entry) && !edits[entry.id]) : shown
  const exportButton = <MrButton tone="ghost" size="sm" icon={<Download aria-hidden="true" />} disabled={busy.has('export')} data-doc-export onClick={onExport}>导出</MrButton>

  return (
    <section className="mr-doc" ref={scrollRef} aria-label="共用文档" tabIndex={0}>
      <div className="mr-bar">
        <Meter counts={counts} small />
        <span className="mr-cap mr-dim">{counts.total} 条里 {counts.user + counts.agreed} 条有结论</span>
        <span className="mr-push" />
        {reviewDocument && (
          <div className="mr-seg" role="group" aria-label="文档视图">
            {([['doc', '新版'], ['issues', `问题 ${issues.length}`], ['compare', '对照原稿']] as const).map(([key, label]) => (
              <button key={key} type="button" aria-pressed={view === key} data-doc-tab={key} onClick={() => onTab(key)}>{label}</button>
            ))}
          </div>
        )}
        {exportButton}
      </div>
      <div className="mr-sheet">
        <div className="mr-cover">
          <h2>{title}</h2>
          <p>{subtitle}</p>
          <Meter counts={counts} />
          <div className="mr-legend">
            {METER_KEYS.map(([key, field, label]) => <span key={key} className={`k-${key}`}>{label} <b>{counts[field]}</b></span>)}
          </div>
        </div>
        {listed.map(article)}
        {view !== 'compare' && removed.length > 0 && (
          <div className="mr-removed">
            <button type="button" aria-expanded={removedOpen} onClick={() => setRemovedOpen(!removedOpen)}>删掉的 {removed.length} 条</button>
            {removedOpen && removed.map(article)}
          </div>
        )}
      </div>
      {(editable || adding) && view !== 'compare' && <AddEntry adding={adding} setAdding={setAdding} busy={busy} act={act} area={area} editable={editable} lockReason={lockReason} />}
    </section>
  )
}

/** 对照原稿按节比较：没动过也照常列出；还没写内容的新节不列；整节删掉的仍要看得到 */
function shownForCompare(doc: MeetingDoc, gone: (entry: MeetingEntry) => boolean): MeetingEntry[] {
  return doc.entries.filter((entry) => entry.area === 'doc' && (entry.original || (!gone(entry) && entry.text.trim())))
}

function AddEntry({ adding, setAdding, busy, act, area, editable, lockReason }: {
  adding: { title: string; text: string } | null
  setAdding: (value: { title: string; text: string } | null) => void
  busy: ReadonlySet<string>
  act: RoomAct
  area: 'doc' | 'issue'
  editable: boolean
  lockReason: string | null
}) {
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const aliveRef = useRef(true)
  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false } }, [])
  if (!adding) {
    return (
      <div className="mr-add">
        <MrButton tone="ghost" size="sm" icon={<Plus aria-hidden="true" />} data-entry-act="add" onClick={() => setAdding({ title: '', text: '' })}>自己加一条</MrButton>
      </div>
    )
  }
  const addingBusy = submitting || busy.has('add_entry')
  const canSave = editable && !addingBusy && !!adding.title.trim() && !!adding.text.trim()
  const save = async () => {
    if (!canSave || submittingRef.current) return
    submittingRef.current = true
    setSubmitting(true)
    try {
      if (await act({ type: 'add_entry', area, title: adding.title.trim(), text: adding.text }, 'add_entry')) {
        if (aliveRef.current) setAdding(null)
      }
    } finally {
      submittingRef.current = false
      if (aliveRef.current) setSubmitting(false)
    }
  }
  return (
    <form className="mr-edit mr-add" onSubmit={(event) => { event.preventDefault(); void save() }} onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); setAdding(null) } }}>
      <input
        aria-label="新条目标题"
        placeholder="标题"
        autoFocus
        value={adding.title}
        onChange={(event) => setAdding({ ...adding, title: event.target.value })}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          if (!isComposingKey(event.nativeEvent)) void save()
        }}
      />
      <textarea aria-label="新条目正文" placeholder="内容" rows={3} value={adding.text} onChange={(event) => setAdding({ ...adding, text: event.target.value })} />
      <div className="mr-row">
        <MrButton tone="primary" size="sm" disabled={!canSave} onClick={() => void save()}>加进去</MrButton>
        <MrButton tone="ghost" size="sm" onClick={() => setAdding(null)}>取消</MrButton>
        {lockReason && <span className="mr-cap mr-faint" role="status">{lockReason}</span>}
      </div>
    </form>
  )
}
