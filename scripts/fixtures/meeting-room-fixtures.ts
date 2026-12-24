/**
 * 团队会议 v3 界面夹具：内容照 docs/plan/meeting-v3-prototype.html 的 13 屏写，
 * smoke-ui-meeting-room 与 shot-meeting-room 共用。
 */
import type { AgentInfo } from '../../src/shared/contracts'
import type { Meeting, MeetingTurnDetail } from '../../src/shared/meeting'
import {
  countEntries,
  type MeetingDoc,
  type MeetingEntry,
  type MeetingRoom,
  type MeetingSeat,
  type MeetingSection,
  type MeetingSpeechChange
} from '../../src/shared/meeting-room'
import type { TaskEvent } from '../../src/shared/types'

type Who = 'C' | 'A' | 'L' | 'G'
export const AGENT_ID: Record<Who | 'me', string> = { C: 'mr_c', A: 'mr_a', L: 'mr_l', G: 'mr_g', me: 'user' }

export const ROOM_AGENTS: AgentInfo[] = [
  { id: 'mr_c', name: 'C基米', backend: 'agy', color: '#ec4899' },
  { id: 'mr_a', name: 'Astra大人', backend: 'codex', color: '#0ea5e9' },
  { id: 'mr_l', name: 'Claude大小姐', backend: 'claude', color: '#e0784c' },
  { id: 'mr_g', name: '噶啦玛', backend: 'zcode', color: '#8b5cf6' },
  { id: 'mr_x', name: 'N基米', backend: 'zcode', color: '#f59e0b' }
]

const at = (clock: string) => {
  const [hour, minute] = clock.split(':').map(Number)
  return new Date(2026, 11, 24, hour, minute).getTime()
}

const FIRST: MeetingSection = { kind: 'first', n: 1 }
const LAP2: MeetingSection = { kind: 'lap', n: 2 }
const FINAL: MeetingSection = { kind: 'final', n: 1 }

interface SayOptions {
  re?: Who | 'me'
  doc?: Array<[string, MeetingSpeechChange['op'], string]>
  report?: { title: string; items: string[] }
  id?: string
  late?: boolean
}

function say(who: Who, clock: string, section: MeetingSection, text: string, options: SayOptions = {}): MeetingTurnDetail {
  const report = options.report
    ? `\n<meeting-report title="${options.report.title}">\n${options.report.items.map((item) => `- ${item}`).join('\n')}\n</meeting-report>`
    : ''
  const changes: MeetingSpeechChange[] = (options.doc ?? []).map(([entryId, op, title]) => ({ op, entryId, title, ok: true }))
  return {
    id: options.id ?? `t_${section.kind}${section.n}_${who}`,
    meetingId: '',
    round: section.kind === 'lap' ? section.n : 1,
    phase: section.kind === 'final' ? 'final' : section.kind === 'lap' ? 'lap' : 'first',
    agentId: AGENT_ID[who],
    officeTaskId: `mr_task_${who}`,
    sessionTaskId: `mr_task_${who}`,
    runId: `run_${who}_${section.kind}`,
    executionTurnId: `et_${who}_${section.kind}`,
    status: 'done',
    purpose: 'speech',
    startedAt: at(clock),
    endedAt: at(clock),
    body: `${text}${report}\n<meeting-data>\n{"ops":[{"op":"agree_rest","secret":"OPERATION_DATA_MUST_NOT_SHOW"}]}\n</meeting-data>`,
    room: {
      section,
      ...(options.re ? { replyTo: AGENT_ID[options.re] } : {}),
      ...(changes.length ? { changes } : {}),
      ...(options.late ? { late: true } : {})
    }
  }
}

function mine(id: string, clock: string, section: MeetingSection, text: string): MeetingTurnDetail {
  return {
    id, meetingId: '', round: 1, phase: 'lap', agentId: 'user', officeTaskId: '', status: 'done', purpose: 'chair',
    startedAt: at(clock), endedAt: at(clock), body: text, room: { section }
  }
}

/** 票型按 C A L G 排列：y 同意，n 反对，. 没表态 */
function entry(id: string, title: string, text: string, votes: string, history: Array<[Who | 'me', string, string?]>, extra: Partial<MeetingEntry> = {}): MeetingEntry {
  const version = history.length
  const stances: MeetingEntry['stances'] = {}
  ;(['C', 'A', 'L', 'G'] as const).forEach((who, index) => {
    const vote = votes[index]
    if (vote === 'y') stances[AGENT_ID[who]] = { version, verdict: 'agree', at: at('14:10') }
    if (vote === 'n') stances[AGENT_ID[who]] = { version, verdict: 'object', reason: '国内更稳，只在第一次麻烦一下。', alternative: '首选虚拟局域网，备用邀请码进房。', label: '虚拟局域网为主', at: at('14:10') }
  })
  return {
    id, area: 'doc', title, text, version, stances,
    history: history.map(([by, reason, turnId], index) => ({
      version: index + 1, title, text, by: AGENT_ID[by], change: index ? 'edit' : 'add', reason, at: at('14:00') + index, ...(turnId ? { turnId } : {})
    })),
    ...extra
  }
}

/* ------------------------------------------------------------------ 点子会 */

const firstRound = () => [
  say('C', '14:02', FIRST, '道具可以无限叠，后期满屏特效，叠得越多越离谱。', { doc: [['stack', 'add', '道具叠加']] }),
  say('A', '14:02', FIRST, '越贪心怪越强：多开一个箱子，全图的怪就强一点。', { doc: [['greed', 'add', '贪心惩罚']] }),
  say('L', '14:03', FIRST, '朋友一起玩，多余的道具可以直接扔给队友。', { doc: [['throw', 'add', '互扔道具']] }),
  say('G', '14:04', FIRST, '倒下的人变成小炮台，继续帮忙，不用干等。', { doc: [['turret', 'add', '倒下变炮台']] })
]
const myPick = () => mine('me_1', '14:05', LAP2, '扔道具和变炮台留着，贪心那个先不要。我朋友水平差很多，照顾一下菜的。')
const secondLap = () => [
  say('C', '14:06', LAP2, '那就扔给血最少的人，效果翻倍，正好照顾菜的。', { re: 'me', doc: [['throw', 'edit', '互扔道具']] }),
  say('A', '14:07', LAP2, '不上架也能联机，邀请码和虚拟局域网都行，各有麻烦。细节在报告里。', {
    re: 'me',
    doc: [['net', 'add', '怎么联机']],
    report: { title: '不上架怎么联机', items: ['**邀请码进房**：朋友输 6 位码就能进，不需要上架商店。', '**虚拟局域网**：延迟更低，但每个人都要先装一个小工具。', '**还没确认**：中转服务器在国内的实际延迟，需要实测。'] }
  }),
  say('L', '14:08', LAP2, '会有人故意残血骗加成。不如让扔的人也得好处，大家都愿意扔。', { re: 'C', doc: [['throw', 'edit', '互扔道具']] })
]
const secondLapG = () => say('G', '14:09', LAP2, '同意 Claude 的改法。炮台也该能接道具，这样倒下的人也有事做。', { re: 'L', doc: [['turret', 'edit', '倒下变炮台']] })
const speakingG = (section: MeetingSection): MeetingTurnDetail => ({
  ...say('G', '14:08', section, ''), id: 't_live_G', status: 'speaking', endedAt: undefined, body: undefined, room: { section }
})
const reviewPass = () => [
  say('C', '14:11', FINAL, '都同意。', { doc: [['', 'agree_rest', '']] }),
  say('A', '14:11', FINAL, '都同意。', { doc: [['', 'agree_rest', '']] }),
  say('L', '14:11', FINAL, '都同意。', { doc: [['', 'agree_rest', '']] }),
  say('G', '14:12', FINAL, '别的都同意。联机我觉得该反过来：虚拟局域网为主，国内更稳。', { doc: [['net', 'object', '怎么联机']] })
]

const E = {
  you: () => entry('you', '前提', '用 Unity；美术全用现成素材；只给朋友玩，不上架。', '....', [['me', '你在开场回答的']], { user: 'decided' }),
  stack: (votes: string) => entry('stack', '道具叠加', '同一种道具可以无限叠，后期满屏特效。', votes, [['C', '喜欢后期叠满的爽感', 't_first1_C']]),
  greed: () => entry('greed', '贪心惩罚', '多开一个箱子，全图的怪就强一点。', '.y..', [['A', '让搜刮有取舍', 't_first1_A']]),
  drop: () => entry('greed', '贪心惩罚', '多开一个箱子，全图的怪就强一点。', '....', [['A', '让搜刮有取舍', 't_first1_A'], ['me', '先不要，留在这里备用']], { user: 'shelved' }),
  throw0: () => entry('throw', '互扔道具', '多余的道具可以直接扔给队友。', '..y.', [['L', '朋友局要有配合', 't_first1_L']]),
  throwNew: (votes: string) => entry('throw', '互扔道具', '扔给血最少的队友，效果翻倍；扔的人也得一份小加成。', votes, [['L', '朋友局要有配合', 't_first1_L'], ['C', '照顾水平差的人', 't_lap2_C'], ['L', '免得有人故意残血骗加成', 't_lap2_L']]),
  turret0: () => entry('turret', '倒下变炮台', '倒下的人变成小炮台，继续帮忙。', '...y', [['G', '倒下的人不用干等', 't_first1_G']]),
  turret: (votes: string) => entry('turret', '倒下变炮台', '倒下的人变成小炮台，还能接队友扔来的道具。', votes, [['G', '倒下的人不用干等', 't_first1_G'], ['G', '和互扔道具配合起来', 't_lap2_G']]),
  net: (votes: string) => entry('net', '怎么联机', '首选邀请码进房，备用虚拟局域网。国内延迟还没实测。', votes, [['A', '不上架就没有商店的好友房', 't_lap2_A']]),
  netMine: () => entry('net', '怎么联机', '首选邀请码进房，备用虚拟局域网，先实测国内延迟。', '....', [['A', '不上架就没有商店的好友房', 't_lap2_A'], ['me', '选邀请码，先测延迟']], { user: 'decided' })
}
const midEntries = () => [E.you(), E.throwNew('..y.'), E.stack('y...'), E.turret0(), E.net('.y..'), E.drop()]

/* ------------------------------------------------------------------ 评审会 */

const reviewFirst = () => [
  say('A', '15:10', FIRST, '3 个问题。最严重的是联机：写了邀请码，却没写断线了怎么办。', {
    doc: [['q1', 'add', '断线了怎么办']],
    report: { title: 'Astra大人的完整意见', items: ['**断线处理没写**：朋友网络一抖就掉，整局白打。', '**没写第一版做多少**：没有范围，容易越做越大。', '**道具叠加没有上限**：联机时可能卡。'] }
  }),
  say('C', '15:11', FIRST, '2 个问题。也觉得断线最要紧，另外道具无限叠，联机时大概率会卡。', { doc: [['q2', 'add', '无限叠可能卡']] }),
  say('L', '15:11', FIRST, '1 个问题。第一版范围没写，容易越做越大。', { doc: [['q3', 'add', '第一版做多少']] }),
  say('G', '15:12', FIRST, '断线这条我也看到了，没有别的补充。')
]
const reviewLap = () => [
  say('A', '15:14', LAP2, '断线：第一版就让人重新输码进来，道具保留，不做更复杂的。', { doc: [['n1', 'edit', '怎么联机']] }),
  say('C', '15:14', LAP2, '认，这样改就够了。道具叠加我建议效果封顶、数字照涨，爽感还在。', { re: 'A', doc: [['n2', 'edit', '道具叠加']] }),
  say('L', '15:15', LAP2, '断线同意。叠加不同意封顶，满屏特效就是你想要的，应该减少特效数量，不是效果。', { re: 'C', doc: [['n2', 'object', '道具叠加封顶']] })
]

const LINK = '首选邀请码进房，备用虚拟局域网，先实测国内延迟。'
const STACK = '同一种道具可以无限叠，后期满屏特效。'
const originalOf = (title: string, text: string) => ({ original: { heading: `## ${title}`, title, text } })

function reviewEntries(ended: boolean): MeetingEntry[] {
  const capped = (who: string) => ({ [AGENT_ID.L]: { version: 2, verdict: 'object' as const, reason: who, alternative: '效果不封顶，只限制同屏特效数量。', label: '只减特效数量', at: at('15:15') } })
  const n1 = entry('n1', '怎么联机', `${LINK}掉线后重新输码就能回来，道具保留。`, ended ? 'yyyy' : 'yyy.', [['A', '原稿'], ['A', '补上断线处理', 't_lap2_A']], originalOf('怎么联机', LINK))
  const n2 = entry('n2', '道具叠加', `${STACK}${ended ? '效果不封顶，只限制同屏特效数量。' : '单种道具的效果有上限。'}`, ended ? '....' : 'y...',
    ended ? [['C', '原稿'], ['C', '防止联机时卡顿', 't_lap2_C'], ['me', '不封顶，只减特效']] : [['C', '原稿'], ['C', '防止联机时卡顿', 't_lap2_C']],
    { ...originalOf('道具叠加', STACK), ...(ended ? { user: 'decided' as const } : {}) })
  if (!ended) Object.assign(n2.stances, capped('保住叠满的爽感。'))
  const n3 = entry('n3', '第一版做什么', ended ? '1 个角色、2 张图、16 种道具，2 到 4 人联机打通就算完成。' : '', ended ? 'yyyy' : '....', [['L', ended ? '先定范围' : '还没动笔']])
  const issue = (id: string, title: string, text: string, votes: string, by: Who, extra: Partial<MeetingEntry>) =>
    entry(id, title, text, votes, [[by, '第一轮提出', `t_first1_${by}`]], { area: 'issue', ...extra })
  return [
    issue('q1', '断线了怎么办没写', '朋友网络一抖就掉，整局白打。', '....', 'A', { severity: 'high', location: '怎么联机', mentionedBy: ['mr_a', 'mr_c', 'mr_g'], linkedIds: ['n1'] }),
    issue('q2', '道具无限叠可能卡', '4 个人同时满屏特效，要同步的东西太多。', '....', 'C', { location: '道具叠加', mentionedBy: ['mr_c', 'mr_a'], linkedIds: ['n2'] }),
    issue('q3', '第一版做多少没写', '没有范围，容易越做越大。', '....', 'L', { location: '整份方案', mentionedBy: ['mr_l', 'mr_a'], linkedIds: ['n3'] }),
    n1, n2, n3
  ]
}

const codeEntries = () => [
  entry('c1', '断线后没有清掉旧玩家', '重进后会出现两个自己。改法：重新进房前，先按玩家编号移除旧的。', 'yyyy', [['A', '第一轮提出', 't_first1_A']], { area: 'issue', severity: 'high', location: 'NetRoom.cs:88', mentionedBy: ['mr_a', 'mr_c', 'mr_l'] }),
  entry('c2', '捡道具没有防重复', '两个人同时捡，会各得一份。改法：由房主判定谁先捡到。', 'yyyy', [['A', '第一轮提出', 't_first1_A'], ['C', '改成由房主判定', 't_lap2_C']], { area: 'issue', severity: 'high', location: 'Pickup.cs:41', mentionedBy: ['mr_a', 'mr_l'] }),
  entry('c3', '炮台每帧都找一遍目标', '怪多时会卡。改法：每 0.2 秒找一次。', 'yyy.', [['C', '第一轮提出', 't_first1_C']], { area: 'issue', location: 'Turret.cs:23', mentionedBy: ['mr_c'] })
]

/* ------------------------------------------------------------------ 屏 */

export interface RoomScreen {
  meeting: Meeting
  turns: MeetingTurnDetail[]
  doc: MeetingDoc
}

export const ROOM_SCREENS = ['先问你', '第一轮', '停下等你', '轮流聊', '看执行过程', '有人卡住', '看一遍', '点子会结束', '评审文档', '评审结束', '评审代码'] as const
export type RoomScreenName = typeof ROOM_SCREENS[number]

interface Spec {
  review?: boolean
  target?: MeetingRoom['target']
  status: Meeting['status']
  step: MeetingRoom['step']
  waiting?: MeetingRoom['waiting']
  section: MeetingSection
  /** 按发言顺序的席位状态 */
  seats: Array<MeetingSeat['state']>
  parallel?: boolean
  doing?: string[]
  minutes: number
  seconds?: number
  tokens: number
  turns: MeetingTurnDetail[]
  entries: MeetingEntry[]
  questions?: MeetingRoom['questions']
}

function build(name: RoomScreenName, spec: Spec): RoomScreen {
  const id = `room_${ROOM_SCREENS.indexOf(name) + 1}`
  const order: Who[] = spec.review ? ['A', 'C', 'L', 'G'] : ['C', 'A', 'L', 'G']
  const title = name === '评审代码' ? '联机房间的代码改动' : '联机肉鸽游戏'
  const doc: MeetingDoc = { meetingId: id, revision: 1, title, entries: spec.entries, appliedTurnIds: [] }
  const ids = order.map((who) => AGENT_ID[who])
  const turns = spec.turns.map((turn, index) => ({ ...turn, meetingId: id, sequence: index + 1, version: index + 1 }))
  const room: MeetingRoom = {
    kind: spec.review ? 'review' : 'idea',
    step: spec.step,
    ...(spec.waiting ? { waiting: spec.waiting } : {}),
    section: spec.section,
    lapsLeft: spec.status === 'active' ? 1 : 0,
    seats: order.map((who, index) => ({
      agentId: AGENT_ID[who],
      state: spec.seats[index],
      ...(spec.doing?.[index] ? { doing: spec.doing[index] } : {})
    })),
    parallel: !!spec.parallel,
    questions: spec.questions ?? [],
    sources: [],
    ...(spec.review ? { target: spec.target ?? 'document' } : {}),
    docRevision: 1,
    docTitle: title,
    counts: countEntries(doc, ids)
  }
  const meeting: Meeting = {
    id,
    issueId: `iss_${id}`,
    flow: 3,
    room,
    workdir: 'C:/Projects/game',
    topic: name === '评审代码' ? '评审：联机房间的代码改动' : spec.review ? '评审：联机肉鸽游戏方案' : '联机肉鸽游戏',
    participants: order.map((who) => ({ agentId: AGENT_ID[who], role: 'member' })),
    status: spec.status,
    round: spec.section.n,
    maxRounds: 6,
    maxInnerTurns: 3,
    maxDurationMs: 0,
    minutes: [],
    noProgress: 0,
    noProgressCap: 2,
    failures: 0,
    pendingChairNotes: [],
    activeMs: spec.seconds ? spec.seconds * 1000 : spec.minutes * 60_000,
    usage: { totalTokens: spec.tokens, costUsd: 0, tokensReported: true, costReported: false },
    turnVersion: turns.length,
    createdAt: at('14:00'),
    updatedAt: at('14:00')
  }
  return { meeting, turns, doc }
}

export function roomScreen(name: RoomScreenName): RoomScreen {
  const allDone: Array<MeetingSeat['state']> = ['done', 'done', 'done', 'done']
  const midTurns = () => [...firstRound(), myPick(), ...secondLap(), speakingG(LAP2)]
  const lapping = (state: MeetingSeat['state'], minutes: number): Spec => ({
    status: 'active', step: 'laps', section: LAP2, seats: ['done', 'done', 'done', state], doing: ['', '', '', '正在写'], minutes, tokens: 150_000, turns: midTurns(), entries: midEntries()
  })
  switch (name) {
    case '先问你':
      return build(name, {
        status: 'waiting_user', step: 'questions', waiting: 'answers', section: { kind: 'questions', n: 1 }, seats: allDone, parallel: true, minutes: 0, seconds: 40, tokens: 18_000, turns: [], entries: [],
        questions: ([['A', '你会写代码、做美术吗？', '有 Unity 经验，不会美术'], ['C', '给谁玩，要不要上架？', '只给朋友玩，不上架'], ['L', '一局想玩多久？', ''], ['G', '雨中冒险里你最喜欢哪一点？', '后期道具叠满的爽感']] as const)
          .map(([who, text, answer], index) => ({ id: `ask_${index + 1}`, agentId: AGENT_ID[who], text, answer }))
      })
    case '第一轮':
      return build(name, {
        status: 'active', step: 'first', section: FIRST, seats: ['done', 'speaking', 'speaking', 'speaking'], parallel: true,
        doing: ['', '正在写', '正在写', '正在查资料：雨中冒险 2 的多人机制'], minutes: 2, tokens: 60_000,
        turns: [firstRound()[0]], entries: [E.you(), E.stack('y...')]
      })
    case '停下等你':
      return build(name, { status: 'waiting_user', step: 'first', waiting: 'talk', section: FIRST, seats: allDone, minutes: 4, tokens: 110_000, turns: firstRound(), entries: [E.you(), E.stack('y...'), E.greed(), E.throw0(), E.turret0()] })
    case '轮流聊':
    case '看执行过程':
      return build(name, lapping('speaking', 6))
    case '有人卡住':
      return build(name, lapping('stuck', 14))
    case '看一遍':
      return build(name, {
        status: 'waiting_user', step: 'final', waiting: 'decide', section: FINAL, seats: allDone, minutes: 9, tokens: 210_000,
        turns: [...firstRound(), myPick(), ...secondLap(), secondLapG(), ...reviewPass()],
        entries: [E.you(), E.throwNew('yyyy'), E.stack('yyyy'), E.turret('yyyy'), E.net('yyyn'), E.drop()]
      })
    case '点子会结束':
      return build(name, {
        status: 'concluded', step: 'done', section: FINAL, seats: allDone, minutes: 9, tokens: 210_000,
        turns: [...firstRound(), myPick(), ...secondLap(), secondLapG(), ...reviewPass(), mine('me_2', '14:13', FINAL, '联机选邀请码，先实测延迟。')],
        entries: [E.you(), E.throwNew('yyyy'), E.stack('yyyy'), E.turret('yyyy'), E.netMine(), E.drop()]
      })
    case '评审文档':
      return build(name, {
        review: true, status: 'active', step: 'laps', section: LAP2, seats: ['done', 'done', 'done', 'speaking'], doing: ['', '', '', '正在写'], minutes: 7, tokens: 180_000,
        turns: [...reviewFirst(), ...reviewLap(), speakingG(LAP2)], entries: reviewEntries(false)
      })
    case '评审结束':
      return build(name, {
        review: true, status: 'concluded', step: 'done', section: FINAL, seats: allDone, minutes: 12, tokens: 290_000,
        turns: [...reviewFirst(), ...reviewLap(), say('G', '15:16', LAP2, '断线同意。叠加我站 Claude，减特效就够了。', { re: 'L' }), mine('me_3', '15:18', LAP2, '叠加不封顶，只减特效。'),
          say('A', '15:20', FINAL, '都改对了。', { doc: [['', 'agree_rest', '']] }), say('C', '15:20', FINAL, '都同意。', { doc: [['', 'agree_rest', '']] }),
          say('L', '15:20', FINAL, '都同意。', { doc: [['', 'agree_rest', '']] }), say('G', '15:21', FINAL, '都同意。', { doc: [['', 'agree_rest', '']] })],
        entries: reviewEntries(true)
      })
    case '评审代码':
      return build(name, {
        review: true, target: 'issues', status: 'waiting_user', step: 'laps', waiting: 'talk', section: LAP2, seats: allDone, minutes: 8, tokens: 240_000,
        turns: [
          say('A', '16:01', FIRST, '断线重进会出现两个自己，捡道具会重复。', { doc: [['c1', 'add', '清掉旧玩家'], ['c2', 'add', '捡道具防重复']] }),
          say('C', '16:02', FIRST, '也看到断线这条，另外炮台每帧都在找目标。', { doc: [['c3', 'add', '炮台找目标']] }),
          say('L', '16:02', FIRST, '断线和捡道具两条我也有。'),
          say('G', '16:03', FIRST, '没有别的补充。'),
          say('A', '16:05', LAP2, '重复进房这条认，按玩家编号清掉旧的就行。', { doc: [['c1', 'agree', '清掉旧玩家']] }),
          say('C', '16:05', LAP2, '捡道具应该由房主判定，客户端先播动画，手感不会差。', { doc: [['c2', 'edit', '捡道具防重复']] }),
          say('L', '16:06', LAP2, '都同意。炮台那条不严重，但改起来很小，顺手做掉。', { re: 'C', doc: [['c3', 'agree', '炮台找目标']] }),
          say('G', '16:07', LAP2, '前两条同意。炮台那条我看不出影响有多大，先不表态。')
        ],
        entries: codeEntries()
      })
  }
}

/** 成员页签要读的执行事件（按确切的 run / turn 归属） */
export function memberEvents(taskId: string): TaskEvent[] {
  const who = taskId.replace('mr_task_', '')
  const tool = (seq: number, clock: string, section: string, name: string, args: Record<string, string>): TaskEvent => ({
    seq, ts: at(clock), kind: 'tool', text: name, data: { phase: 'started', args }, execution: { runId: `run_${who}_${section}`, turnId: `et_${who}_${section}` }
  })
  if (who === 'G') return [tool(1, '14:04', 'first', 'WebSearch', { query: '雨中冒险 2 的多人机制' }), tool(2, '14:08', 'lap', 'Read', { path: '共用文档：6 条，重点看了互扔道具' }),
    { seq: 3, ts: at('14:08'), kind: 'text', text: '草稿 <meeting-data>{"ops":"OPERATION_DATA_MUST_NOT_SHOW"}</meeting-data>', execution: { runId: 'run_G_lap', turnId: 'et_G_lap' } }]
  if (who === 'A') return [tool(1, '14:06', 'lap', 'WebSearch', { query: '不上架 Steam 怎么邀请朋友联机' }), tool(2, '14:06', 'lap', 'Read', { path: '中转服务、虚拟局域网和端口映射的说明' })]
  return []
}
