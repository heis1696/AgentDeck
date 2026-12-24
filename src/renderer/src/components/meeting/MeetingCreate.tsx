/**
 * 「开个会」新建表单：两张大卡片选会议类型，选完只显示这种会需要的内容。
 * 新建页与 Issue 详情浮窗（compact）共用。创建链路：issues.create（不启动）→
 * meetings.createRoom → 后台 meetings.start → 进入会议页。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Check, ClipboardPaste, FileText, FolderInput, GitCompare, History, Image as ImageIcon, LoaderCircle, Play, Plus, TextQuote, X } from 'lucide-react'
import {
  MEETING_ROOM_MAX_MEMBERS,
  MEETING_ROOM_MIN_MEMBERS,
  type MeetingKind,
  type MeetingSource
} from '../../../../shared/meeting-room'
import { MEETING_FOCUS_MAX_CHARS, type Meeting } from '../../../../shared/meeting'
import { bridge, type AgentInfo } from '../../api'
import { isComposingKey, ui } from '../../ui/interaction-center'
import { clearMeetingDraft, nextSourceKey, readMeetingDraft, writeMeetingDraft, type MeetingCreateDraft } from './meetingCreateDraft'
import { deriveMeetingTitle, eligibleMeetingAgents, normalizeMeetingSeats, type MeetingSeat } from './meetingParticipants'
import { baseName, sourceCaption, sourceTitle } from './meetingRoomModel'
import { MrButton, platformLabel, RoomAvatar } from './roomAtoms'
import '../../polish/meeting-room.css'
import '../../polish/meeting-create.css'

const MAX_TEXT_FILE = 1_000_000

const KINDS: Array<{ kind: MeetingKind; title: string; body: string }> = [
  { kind: 'idea', title: '我有个想法', body: '还很模糊，想和大家一起聊清楚' },
  { kind: 'review', title: '我有现成的东西', body: '想让大家挑毛病，一起改好' }
]

type Picker = 'path' | 'changes' | 'paste' | 'meeting' | 'description' | null

export function MeetingCreate({ scope, issueId, workdir, compact = false, footer, header, focusSignal, onCreated }: {
  /** 草稿归属：新建页用 'new'，Issue 浮窗用 `issue:<id>` */
  scope: string
  /** 给了就挂在这个 Issue 下，不另建 */
  issueId?: string
  workdir: string
  compact?: boolean
  /** 开始按钮同一行右侧的附加内容（工作区切换等） */
  footer?: ReactNode
  /** 标题同一行右侧的附加内容（Issue 类型切换） */
  header?: ReactNode
  /** 值变化时把焦点放到表单上（Ctrl+N 等「新建」请求） */
  focusSignal?: number
  onCreated: (meeting: Meeting, issueTaskId?: string) => void | Promise<void>
}) {
  const [draft, setDraft] = useState<MeetingCreateDraft>(() => readMeetingDraft(scope))
  const patch = useCallback((next: Partial<MeetingCreateDraft> | ((current: MeetingCreateDraft) => Partial<MeetingCreateDraft>)) => {
    setDraft((current) => {
      const merged = { ...current, ...(typeof next === 'function' ? next(current) : next) }
      writeMeetingDraft(scope, merged)
      return merged
    })
  }, [scope])

  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agentsState, setAgentsState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [agentsError, setAgentsError] = useState('')
  const loadAgents = useCallback(async () => {
    setAgentsState('loading')
    try {
      setAgents(await bridge.agents.list())
      setAgentsState('ready')
    } catch (cause) {
      setAgentsError(cause instanceof Error ? cause.message : String(cause))
      setAgentsState('error')
    }
  }, [])
  useEffect(() => { void loadAgents() }, [loadAgents])
  const eligible = useMemo(() => eligibleMeetingAgents(agents), [agents])
  const seats = useMemo(() => (agentsState === 'ready' ? normalizeMeetingSeats(draft.seats, eligible) : []), [agentsState, draft.seats, eligible])
  const spare = eligible.filter((agent) => !seats.some((seat) => seat.agentId === agent.id))
  const setSeats = (next: MeetingSeat[]) => patch({ seats: next })
  const move = (index: number, delta: number) => {
    const next = [...seats]
    const [seat] = next.splice(index, 1)
    next.splice(index + delta, 0, seat)
    setSeats(next)
  }

  const rootRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focusSignal === undefined) return
    const root = rootRef.current
    ;(root?.querySelector<HTMLElement>('.mc-idea') ?? root?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]'))?.focus()
  }, [focusSignal])

  const [picker, setPicker] = useState<Picker>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState<string | null>(null)

  const addSource = (source: MeetingSource, note?: string) => {
    patch((current) => ({ sources: [...current.sources, { key: nextSourceKey(), source, ...(note ? { note } : {}) }] }))
    setPicker(null)
  }

  const missing = draft.kind === 'idea'
    ? (!draft.idea.trim() ? '先写一句你的想法' : '')
    : (!draft.sources.length ? '先放一样要审的东西' : '')
  const memberMissing = agentsState !== 'ready' ? (agentsState === 'loading' ? '正在读取成员' : '成员读取失败')
    : seats.length < MEETING_ROOM_MIN_MEMBERS ? (eligible.length < MEETING_ROOM_MIN_MEMBERS ? '能参会的成员不足两位，先去「Agent」页添加' : `至少要 ${MEETING_ROOM_MIN_MEMBERS} 个人`) : ''
  const blocked = missing || memberMissing

  const submit = async () => {
    if (blocked || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    const kind = draft.kind
    const sources = draft.sources.map((item) => item.source)
    const worry = draft.worry.trim()
    const topic = kind === 'idea' ? deriveMeetingTitle(draft.idea) : `评审：${sourceTitle(sources[0])}`.slice(0, 72)
    const brief = kind === 'idea' ? draft.idea.trim() : [worry && `特别担心：${worry}`, ...sources.map((source) => `${sourceTitle(source)}：${sourceCaption(source)}`)].filter(Boolean).join('\n')
    try {
      let issue = issueId ? undefined : draft.issue
      if (issue) issue = await reusableIssue(issue, workdir, topic)
      if (!issueId && !issue) {
        patch({ issue: undefined })
        const created = await bridge.issues.create({ title: topic, description: brief, workdir, agentId: seats[0].agentId, startNow: false, trigger: 'assignment' })
        issue = { id: created.id, taskId: created.taskId, workdir, title: topic }
        patch({ issue })
      }
      const meeting = await bridge.meetings.createRoom({
        issueId: issueId ?? issue!.id,
        kind,
        topic,
        brief,
        participants: seats.map((seat) => ({ agentId: seat.agentId, ...(seat.focus.trim() ? { focus: seat.focus.trim() } : {}) })),
        ...(kind === 'review' ? { sources, ...(worry ? { worry } : {}) } : {})
      })
      clearMeetingDraft(scope)
      setDraft(readMeetingDraft(scope))
      // start 要等整场会议结束才返回：后台跑，失败提示原因
      void bridge.meetings.start(meeting.id)
        .then((result) => { if (!result.ok) ui.toast.error(result.error ?? '会议启动失败') })
        .catch((cause) => ui.toast.error(`会议启动失败：${cause instanceof Error ? cause.message : String(cause)}`))
      await onCreated(meeting, issueId ? undefined : issue!.taskId)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setError(`没建成：${message}。写好的内容都还在。`)
      ui.toast.error(`创建会议失败：${message}`)
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const submitOnEnter = (event: React.KeyboardEvent) => {
    if (event.key !== 'Enter' || event.shiftKey || isComposingKey(event.nativeEvent)) return
    event.preventDefault()
    void submit()
  }

  const artColors = seats.map((seat) => agents.find((agent) => agent.id === seat.agentId)?.color)
  return (
    <div ref={rootRef} className={`mc${compact ? ' is-compact' : ''}`} data-meeting-create={draft.kind}>
      <div className="mc-form">
        {!compact && <div className="mc-title"><h1>开个会</h1>{header}</div>}
        <div className="mc-kinds" role="radiogroup" aria-label="会议类型">
          {KINDS.map((item, index) => {
            const checked = draft.kind === item.kind
            return (
              <button
                key={item.kind}
                type="button"
                className="mc-kind"
                role="radio"
                aria-checked={checked}
                tabIndex={checked ? 0 : -1}
                data-kind={item.kind}
                onClick={() => { patch({ kind: item.kind }); setPicker(null) }}
                onKeyDown={(event) => {
                  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
                  event.preventDefault()
                  const other = KINDS[1 - index]
                  patch({ kind: other.kind })
                  setPicker(null)
                  event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-kind="${other.kind}"]`)?.focus()
                }}
              >
                {!compact && (item.kind === 'idea' ? <IdeaArt colors={artColors} /> : <ReviewArt colors={artColors} />)}
                <b>{item.title}</b>
                <p>{item.body}</p>
                <span className="mc-checked"><Check aria-hidden="true" />已选</span>
              </button>
            )
          })}
        </div>

        {draft.kind === 'idea' ? (
          <div className="mc-field">
            <h2>你的想法 <span>一句话也行，不需要工作区</span></h2>
            <textarea className="mc-idea" aria-label="你的想法" value={draft.idea} onChange={(event) => patch({ idea: event.target.value })} onKeyDown={submitOnEnter} />
          </div>
        ) : (
          <div className="mc-field">
            <h2>要审的东西</h2>
            {draft.sources.map(({ key, source, note }) => (
              <div className="mc-src" key={key} data-source={source.type}>
                <span className="mc-medal" aria-hidden="true">
                  {source.type === 'image' ? (source.dataUrl ? <img src={source.dataUrl} alt="" /> : <ImageIcon />)
                    : source.type === 'changes' ? <GitCompare /> : source.type === 'path' && source.directory ? <FolderInput /> : <FileText />}
                </span>
                <div>
                  <b>{sourceTitle(source)}</b>
                  <div className="mc-cap">{note ?? sourceCaption(source)}</div>
                </div>
                <MrButton tone="ghost" size="sm" iconOnly icon={<X aria-hidden="true" />} aria-label={`移除${sourceTitle(source)}`} onClick={() => patch((current) => ({ sources: current.sources.filter((item) => item.key !== key) }))} />
              </div>
            ))}
            <div className="mc-adds">
              {([
                ['path', '文件或文件夹', FolderInput],
                ['changes', '代码改动', GitCompare],
                ['paste', '贴文字或截图', ClipboardPaste],
                ['meeting', '以前的会议', History],
                ['description', '只写一段描述', TextQuote]
              ] as const).map(([key, label, Icon]) => (
                <MrButton key={key} size="sm" icon={<Icon aria-hidden="true" />} aria-expanded={picker === key} data-add-source={key} onClick={() => setPicker(picker === key ? null : key)}>{label}</MrButton>
              ))}
            </div>
            {picker && <SourcePicker key={picker} picker={picker} workdir={workdir} onAdd={addSource} />}
            <input className="mc-in mc-worry" aria-label="特别担心哪里" placeholder="特别担心哪里？可不填" value={draft.worry} onChange={(event) => patch({ worry: event.target.value })} />
          </div>
        )}

        <div className="mc-field">
          <h2>谁来聊 <span>最多 {MEETING_ROOM_MAX_MEMBERS} 人，按这个顺序轮流说</span></h2>
          {agentsState === 'loading' && <p className="mc-cap" aria-live="polite"><LoaderCircle className="spin" aria-hidden="true" /> 正在读取成员…</p>}
          {agentsState === 'error' && (
            <p className="mc-error" role="alert">成员读取失败：{agentsError} <MrButton size="sm" onClick={() => void loadAgents()}>重试</MrButton></p>
          )}
          {agentsState === 'ready' && (
            <div className="mc-pal">
              {seats.map((seat, index) => {
                const agent = eligible.find((item) => item.id === seat.agentId)!
                return (
                  <div className="mc-p" key={seat.agentId} data-seat={seat.agentId}>
                    <span className="mc-order">
                      <MrButton tone="ghost" size="sm" iconOnly icon={<ArrowLeft aria-hidden="true" />} aria-label={`把${agent.name}往前挪`} disabled={index === 0} onClick={() => move(index, -1)} />
                      <MrButton tone="ghost" size="sm" iconOnly icon={<ArrowRight aria-hidden="true" />} aria-label={`把${agent.name}往后挪`} disabled={index === seats.length - 1} onClick={() => move(index, 1)} />
                    </span>
                    <MrButton tone="ghost" size="sm" iconOnly className="mc-x" icon={<X aria-hidden="true" />} aria-label={`移除${agent.name}`} onClick={() => setSeats(seats.filter((item) => item.agentId !== seat.agentId))} />
                    <div className="mc-who">
                      <RoomAvatar member={{ id: agent.id, name: agent.name, color: agent.color, platform: '' }} />
                      <div><b>{agent.name}</b><span className="mc-cap">{platformLabel(agent.backend)}</span></div>
                    </div>
                    <input
                      className="mc-in"
                      aria-label={`给${agent.name}的提示`}
                      placeholder={draft.kind === 'review' ? '多看看哪里，可不填' : '从哪儿想起，可不填'}
                      maxLength={MEETING_FOCUS_MAX_CHARS}
                      value={seat.focus}
                      onChange={(event) => setSeats(seats.map((item) => (item.agentId === seat.agentId ? { ...item, focus: event.target.value } : item)))}
                    />
                  </div>
                )
              })}
              {seats.length < MEETING_ROOM_MAX_MEMBERS && spare.length > 0 && (
                <label className="mc-p is-add">
                  <Plus aria-hidden="true" />
                  <select aria-label="添加成员" value="" onChange={(event) => { if (event.target.value) setSeats([...seats, { agentId: event.target.value, focus: '' }]) }}>
                    <option value="">添加成员</option>
                    {spare.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                  </select>
                </label>
              )}
            </div>
          )}
        </div>

        {error && <p className="mc-error" role="alert">{error}</p>}
        <div className="mc-start">
          <MrButton tone="primary" size="lg" icon={busy ? <LoaderCircle className="spin" aria-hidden="true" /> : <Play aria-hidden="true" />} disabled={!!blocked || busy} data-meeting-start onClick={() => void submit()}>{busy ? '正在创建' : '开始'}</MrButton>
          <span className="mc-cap">{blocked || '只讨论，不改你的文件，也不会开工'}</span>
          {footer && <span className="mc-foot">{footer}</span>}
        </div>
      </div>
    </div>
  )
}

/**
 * 上次建好的 Issue 还能不能接着用。工作区或标题变了就另建，旧的确实空着才删；
 * 删不掉就留着，不拿它挡住这次建会。
 */
async function reusableIssue(issue: NonNullable<MeetingCreateDraft['issue']>, workdir: string, title: string) {
  const [record, task, meetings] = await Promise.all([bridge.issues.get(issue.id), bridge.tasks.get(issue.taskId), bridge.meetings.list()])
  const met = meetings.some((meeting) => meeting.issueId === issue.id)
  if (record && task && !met && issue.workdir === workdir && issue.title === title) return issue
  try {
    const untouched = !!record && !!task && !met && task.status === 'queued' && !!task.parked && !task.startedAt && !task.runId && !task.eventCount && !task.meetingId
    if (untouched) {
      const [comments, runs] = await Promise.all([bridge.issues.comments(issue.id), bridge.issues.runs(issue.id)])
      if (!comments.length && !runs.length) await bridge.tasks.delete(issue.taskId)
    }
  } catch { /* 留着旧的空 Issue */ }
  return undefined
}

/** 各类来源的录入小面板 */
function SourcePicker({ picker, workdir, onAdd }: { picker: Exclude<Picker, null>; workdir: string; onAdd: (source: MeetingSource, note?: string) => void }) {
  const [path, setPath] = useState('')
  const [directory, setDirectory] = useState(false)
  const [base, setBase] = useState('main')
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  const [meetings, setMeetings] = useState<Meeting[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (picker !== 'meeting') return
    let alive = true
    bridge.meetings.list()
      .then((list) => { if (alive) setMeetings(list.filter((meeting) => meeting.flow === 3 && meeting.room && meeting.room.counts.total > 0)) })
      .catch((cause) => { if (alive) { setMeetings([]); setError(cause instanceof Error ? cause.message : String(cause)) } })
    return () => { alive = false }
  }, [picker])

  const readImage = (file: File) => {
    const reader = new FileReader()
    reader.onload = () => onAdd({ type: 'image', title: file.name || '截图', dataUrl: String(reader.result) })
    reader.onerror = () => setError('图片没读出来')
    reader.readAsDataURL(file)
  }
  const readText = async (file: File) => {
    if (file.size > MAX_TEXT_FILE) { setError('文件超过 1MB，请改用路径'); return }
    const content = await file.text()
    if (content.includes('\u0000')) { setError('这不是文本文件，请改用路径'); return }
    onAdd({ type: 'text', title: file.name, text: content })
  }
  const addPath = () => { if (path.trim()) onAdd({ type: 'path', path: path.trim(), directory }) }
  const enter = (run: () => void) => (event: React.KeyboardEvent) => {
    if (event.key !== 'Enter' || isComposingKey(event.nativeEvent)) return
    event.preventDefault()
    run()
  }

  return (
    <div className="mc-picker" data-picker={picker}>
      {picker === 'path' && (
        <>
          <div className="mc-line">
            <input className="mc-in" aria-label="文件或文件夹路径" placeholder="粘贴完整路径" autoFocus value={path} onChange={(event) => { setPath(event.target.value); setDirectory(!/\.[A-Za-z0-9]{1,8}$/.test(event.target.value.trim())) }} onKeyDown={enter(addPath)} />
            <select aria-label="这个路径是" value={directory ? 'dir' : 'file'} onChange={(event) => setDirectory(event.target.value === 'dir')}>
              <option value="file">文件</option>
              <option value="dir">文件夹</option>
            </select>
            <MrButton size="sm" tone="primary" disabled={!path.trim()} data-add-confirm="path" onClick={addPath}>添加</MrButton>
          </div>
          <div className="mc-line">
            <MrButton size="sm" icon={<FolderInput aria-hidden="true" />} onClick={() => void bridge.pickDir().then((dir) => { if (dir) onAdd({ type: 'path', path: dir, directory: true }, `文件夹：${baseName(dir)}`) })}>选文件夹</MrButton>
            {typeof bridge.pickFile === 'function'
              ? <MrButton size="sm" icon={<FileText aria-hidden="true" />} data-pick-file onClick={() => void bridge.pickFile().then((file) => { if (file) onAdd({ type: 'path', path: file, directory: false }, `文件：${baseName(file)}`) })}>选文件</MrButton>
              : <label className="mc-file">读入一个文本文件<input type="file" onChange={(event) => { const file = event.target.files?.[0]; if (file) void readText(file) }} /></label>}
          </div>
        </>
      )}
      {picker === 'changes' && (workdir ? (
        <div className="mc-line">
          <MrButton size="sm" data-add-confirm="uncommitted" onClick={() => onAdd({ type: 'changes', scope: 'uncommitted' })}>还没提交的改动</MrButton>
          <span className="mc-cap">或者当前分支相对</span>
          <input className="mc-in is-short" aria-label="基线分支" value={base} onChange={(event) => setBase(event.target.value)} />
          <MrButton size="sm" disabled={!base.trim()} data-add-confirm="branch" onClick={() => onAdd({ type: 'changes', scope: 'branch', base: base.trim() })}>的改动</MrButton>
        </div>
      ) : <p className="mc-cap">审代码改动需要先选一个工作区。</p>)}
      {picker === 'paste' && (
        <>
          <input className="mc-in" aria-label="标题" placeholder="给它起个名字，可不填" value={title} onChange={(event) => setTitle(event.target.value)} />
          <textarea
            className="mc-idea is-small"
            aria-label="贴上文字或截图"
            placeholder="把文字贴在这里，也可以直接粘贴截图"
            autoFocus
            value={text}
            onChange={(event) => setText(event.target.value)}
            onPaste={(event) => {
              const file = [...(event.clipboardData?.files ?? [])].find((item) => item.type.startsWith('image/'))
              if (file) { event.preventDefault(); readImage(file) }
            }}
          />
          <div className="mc-line">
            <MrButton size="sm" tone="primary" disabled={!text.trim()} data-add-confirm="text" onClick={() => onAdd({ type: 'text', title: title.trim() || deriveMeetingTitle(text) || '贴的文字', text: text.trim() })}>添加</MrButton>
            <label className="mc-file">选一张截图<input type="file" accept="image/*" onChange={(event) => { const file = event.target.files?.[0]; if (file) readImage(file) }} /></label>
          </div>
        </>
      )}
      {picker === 'meeting' && (
        meetings === null ? <p className="mc-cap">正在读取…</p>
          : meetings.length ? (
            <ul className="mc-meetings">
              {meetings.slice(0, 20).map((meeting) => (
                <li key={meeting.id}>
                  <button type="button" data-add-meeting={meeting.id} onClick={() => onAdd({ type: 'meeting', meetingId: meeting.id, title: meeting.room!.docTitle || meeting.topic }, `来自${meeting.room!.kind === 'idea' ? '点子会' : '评审会'}，${meeting.room!.counts.total} 条内容`)}>
                    <b>{meeting.room!.docTitle || meeting.topic}</b>
                    <span className="mc-cap">{meeting.room!.kind === 'idea' ? '点子会' : '评审会'}，{meeting.room!.counts.total} 条内容</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="mc-cap">还没有带文档的会议。</p>
      )}
      {picker === 'description' && (
        <>
          <textarea className="mc-idea is-small" aria-label="描述要审的东西" placeholder="例如：登录页的记住密码功能。成员会先找相关内容给你确认" autoFocus value={text} onChange={(event) => setText(event.target.value)} />
          <div className="mc-line">
            <MrButton size="sm" tone="primary" disabled={!text.trim()} data-add-confirm="description" onClick={() => onAdd({ type: 'description', text: text.trim() })}>添加</MrButton>
          </div>
        </>
      )}
      {error && <p className="mc-error" role="alert">{error}</p>}
    </div>
  )
}

/* ------------------------------------------------------------------ 插图 */

const dot = (colors: Array<string | undefined>, index: number): CSSProperties => (
  { '--c': colors[index] ?? ['var(--violet)', 'var(--type-meeting)', 'var(--status-queued)', 'var(--status-running)'][index] } as CSSProperties
)

function IdeaArt({ colors }: { colors: Array<string | undefined> }) {
  const glow = useId()
  return (
    <svg className="mc-art" viewBox="0 0 190 150" fill="none" aria-hidden="true">
      <defs>
        <radialGradient id={glow}><stop className="mc-glow-in" /><stop className="mc-glow-out" offset="1" /></radialGradient>
      </defs>
      <circle cx="118" cy="82" r="66" fill={`url(#${glow})`} />
      <g className="mc-art-lines">
        <path d="M40 40Q80 44 118 82" style={dot(colors, 0)} />
        <path d="M168 26Q150 58 118 82" style={dot(colors, 1)} />
        <path d="M52 124Q86 112 118 82" style={dot(colors, 2)} />
        <path d="M174 118Q148 106 118 82" style={dot(colors, 3)} />
      </g>
      <g className="mc-art-dots">
        <circle cx="40" cy="40" r="8" style={dot(colors, 0)} />
        <circle cx="168" cy="26" r="6" style={dot(colors, 1)} />
        <circle cx="52" cy="124" r="6" style={dot(colors, 2)} />
        <circle cx="174" cy="118" r="8" style={dot(colors, 3)} />
      </g>
      <circle className="mc-art-core" cx="118" cy="82" r="17" />
      <path className="mc-art-mark" d="M111 82h14M118 75v14" />
    </svg>
  )
}

function ReviewArt({ colors }: { colors: Array<string | undefined> }) {
  return (
    <svg className="mc-art" viewBox="0 0 190 150" fill="none" aria-hidden="true">
      <rect className="mc-art-sheet" x="58" y="22" width="98" height="140" rx="11" />
      <path className="mc-art-text" d="M74 46h42M74 64h66M74 100h66M74 118h36" />
      <rect className="mc-art-add" x="70" y="76" width="74" height="13" rx="4" />
      <path className="mc-art-addline" d="M75 82.5h50" />
      <path className="mc-art-warn" d="M74 64h40" />
      <g className="mc-art-dots">
        <circle cx="156" cy="64" r="10" style={dot(colors, 0)} />
        <circle cx="58" cy="82" r="10" style={dot(colors, 2)} />
        <circle cx="156" cy="108" r="10" style={dot(colors, 1)} />
      </g>
      <path className="mc-art-tick" d="M151.5 64l3 3 6-6M53.5 82l3 3 6-6M151.5 108l3 3 6-6" />
    </svg>
  )
}
