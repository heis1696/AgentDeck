import './ui-draft-bridge'
import '../../src/renderer/src/main'
import { getDraftBridge } from './ui-draft-bridge'
import { ui } from '../../src/renderer/src/ui/interaction-center'
import { DEFAULT_SETTINGS } from '../../src/shared/types'
import type { Meeting, MeetingTurnDetail } from '../../src/shared/meeting'

const mock = getDraftBridge()
const api = window.agentdeck
const now = Date.now()
const container = mock.seedTask({ id: 'visual_container', title: '评审：团队会议公开讨论与执行隔离', status: 'running' })
Object.assign(container, { meetingId: 'visual', meetingTaskRole: 'container' })
const participants = [
  { agentId: 'agent_c1', role: 'reporter' as const, sessionTaskId: 'visual_member_a', name: 'ZCode 工程队长', platform: 'ZCode' },
  { agentId: 'agent_c2', role: 'critic' as const, sessionTaskId: 'visual_member_b', name: 'Claude 质疑队长', platform: 'Claude' },
  { agentId: 'agent_c3', role: 'designer' as const, sessionTaskId: 'visual_member_c', name: 'Codex 架构队长', platform: 'Codex' }
]
for (const [index, participant] of participants.entries()) {
  const task = mock.seedTask({ id: participant.sessionTaskId, title: participant.name, status: 'running' })
  Object.assign(task, { meetingId: 'visual', meetingTaskRole: 'member', suppressIssue: true, runId: `run_${index + 1}`, backend: participant.platform.toLowerCase() })
}
const investigation = mock.seedTask({ id: 'visual_investigation', title: '核验历史日志与停止屏障', status: 'running', parentTaskId: 'visual_member_b' })
Object.assign(investigation, { meetingId: 'visual', meetingTaskRole: 'investigation', suppressIssue: true, runId: 'run_investigation' })
mock.store.issues = mock.store.issues.filter((issue) => issue.taskId === container.id)

const v2Participants = [
  { agentId: 'v2_c', role: 'host' as const, sessionTaskId: 'v2_member_c' },
  { agentId: 'v2_a', role: 'member' as const, sessionTaskId: 'v2_member_a' },
  { agentId: 'v2_n', role: 'member' as const, focus: '专挑风险', sessionTaskId: 'v2_member_n' }
]
mock.store.agents = [
  ...mock.store.agents,
  { id: 'v2_c', name: 'Claude大小姐', backend: 'claude', color: '#748ffc' },
  { id: 'v2_a', name: 'Astra大人', backend: 'codex', color: '#2dd4bf' },
  { id: 'v2_n', name: 'N基米', backend: 'zcode', color: '#f59e0b' }
]
for (const p of v2Participants) {
  const t = mock.seedTask({ id: p.sessionTaskId, title: p.agentId, status: 'done' })
  Object.assign(t, { meetingId: 'visual_v2_opening', meetingTaskRole: 'member', suppressIssue: true })
}

let meeting: Meeting = {
  id: 'visual', issueId: container.issueId!, containerTaskId: container.id, ownsIssue: true,
  topic: container.title, participants, status: 'active', round: 1, maxRounds: 3,
  maxInnerTurns: 3, maxDurationMs: 600000, minutes: [], noProgress: 0, noProgressCap: 3,
  failures: 0, pendingChairNotes: [], createdAt: now - 360000, updatedAt: now, turnVersion: 3,
  currentTurn: { agentId: 'agent_c3', role: 'designer', phase: 'defense', startedAt: now - 20000 }
}
const turns: MeetingTurnDetail[] = participants.map((participant, index) => ({
  id: `visual_speech_${index + 1}`, meetingId: 'visual', round: 1,
  phase: (['report', 'challenge', 'defense'] as const)[index], agentId: participant.agentId,
  officeTaskId: '', sessionTaskId: participant.sessionTaskId, runId: `run_${index + 1}`,
  executionTurnId: `execution_${index + 1}`, sequence: index + 1, version: index + 1,
  purpose: 'speech', status: index === 2 ? 'speaking' : 'done', contextVersion: index,
  speaker: { name: participant.name, platform: participant.platform, role: participant.role },
  startedAt: now - (3 - index) * 70000, endedAt: index === 2 ? undefined : now - (3 - index) * 50000,
  deliveryState: index === 2 ? 'dispatched' : 'accepted', delivery: { publicVersion: index, chairTurnIds: [] },
  body: index === 0 ? '## 方案\n\n公开讨论只保留正式发言；成员的工具和调查放在右侧。\n\n- 一个会议对应一个主 Issue。\n- 页面默认固定用户所选成员。\n- 停止失败不冒充退出确认。'
    : index === 1 ? '我同意展示方向，但还有两个需要复核的边界：\n\n1. 点击旧发言必须定位确切的 **Task / Run / Turn**。\n2. 若容器任务已经删除，仍能从历史会议入口看到正式讨论。\n\n请答辩者说明如何避免把最新一次执行当成这条旧发言。' : undefined
}))

const makeV2Base = (id: string, patch: Partial<Meeting>): Meeting => ({
  id,
  issueId: `iss_${id}`,
  flow: 2,
  topic: '团队会议 v2 试开前收尾验证',
  participants: v2Participants,
  status: 'active',
  stage: 'opening',
  round: 1,
  maxRounds: 6,
  maxInnerTurns: 3,
  maxDurationMs: 3_600_000,
  minutes: [],
  noProgress: 0,
  noProgressCap: 2,
  failures: 0,
  pendingChairNotes: [],
  speechCount: 0,
  maxSpeeches: 8,
  activeMs: 0,
  createdAt: now - 300_000,
  updatedAt: now,
  turnVersion: 0,
  ...patch
})

const v2DisputeOpen = {
  id: 'D1',
  question: '首轮发言要不要并行？',
  positions: [
    { agentId: 'v2_a', stance: '并行', evidence: '更快拿到三份独立观点，避免互相带偏' },
    { agentId: 'v2_n', stance: '串行', evidence: '同账号并发时存在限流风险' }
  ],
  responses: [
    { agentId: 'v2_a', verdict: 'accept' as const, reason: '同意并行加串行重试兜底' },
    { agentId: 'v2_n', verdict: 'hold' as const, reason: '极端高并发仍可能限流' }
  ],
  recommendation: '并行，失败成员串行重试一次',
  consequence: '不决定的话，这一项不会进入行动项',
  status: 'open' as const
}

const v2Scenarios: Record<string, { meeting: Meeting; turns: MeetingTurnDetail[] }> = {
  opening: {
    meeting: makeV2Base('visual_v2_opening', {
      status: 'active',
      stage: 'opening',
      speechCount: 0,
      maxSpeeches: 8,
      currentTurns: [
        { agentId: 'v2_c', role: 'host', phase: 'opening', startedAt: now - 72_000 },
        { agentId: 'v2_a', role: 'member', phase: 'opening', startedAt: now - 72_000 },
        { agentId: 'v2_n', role: 'member', phase: 'opening', startedAt: now - 69_000 }
      ]
    }),
    turns: []
  },
  rebuttal: {
    meeting: makeV2Base('visual_v2_rebuttal', {
      status: 'active',
      stage: 'rebuttal',
      speechCount: 4,
      maxSpeeches: 8,
      turnVersion: 1,
      currentTurns: [{ agentId: 'v2_a', role: 'member', phase: 'rebuttal', startedAt: now - 25_000 }],
      disputes: [],
      minutes: [{
        round: 1,
        headline: '归纳完成，正在请提出者确认阻塞意见是否已解决',
        outcome: 'unresolved',
        decisions: ['统一采用 tokens.css 令牌表达结论状态'],
        objections: [],
        disputes: [],
        blocking: [
          { id: 'B1', agentId: 'v2_a', text: '需要核对 520px 窄窗不出现横向溢出', coveredBy: 'consensus', ref: '统一采用 tokens.css 令牌表达结论状态' }
        ],
        actionItems: [],
        openQuestions: [],
        provenance: 'consensus:advisory'
      }]
    }),
    turns: [
      { id: 'v2_r_1', meetingId: 'visual_v2_rebuttal', round: 1, phase: 'opening', agentId: 'v2_a', officeTaskId: '', purpose: 'speech', status: 'done', sequence: 1, version: 1, body: '需要核对 520px 窄窗不出现横向溢出。', speaker: { name: 'Astra大人', platform: 'Codex', role: 'member' } }
    ]
  },
  waiting: {
    meeting: makeV2Base('visual_v2_waiting', {
      status: 'waiting_user',
      stage: 'verdict',
      round: 1,
      verdictCompletedRound: 1,
      speechCount: 7,
      maxSpeeches: 8,
      activeMs: 8 * 60_000,
      usage: { totalTokens: 96_000, costUsd: 0.42, tokensReported: false, costReported: false },
      disputes: [v2DisputeOpen],
      minutes: [{
        round: 1,
        headline: '重做会议流程：各自独立发言，只讨论分歧，最后由你拍板。',
        outcome: 'unresolved',
        decisions: ['完整议题传给每位成员，标题只用于显示'],
        objections: [],
        disputes: [v2DisputeOpen],
        suggestions: ['散会时发系统通知'],
        openQuestions: ['token 上限设多少合适？'],
        actionItems: [{ title: '完善停止受阻与状态标签收敛', ownerAgentId: 'v2_n', acceptance: ['全部 smoke 通过'], approval: 'pending' }],
        provenance: 'consensus:advisory'
      }]
    }),
    turns: []
  },
  needs_chair: {
    meeting: makeV2Base('visual_v2_needs_chair', {
      status: 'waiting_user',
      stage: 'triage',
      round: 1,
      triageCompletedRound: 1,
      stopReason: 'needs_decision',
      speechCount: 4,
      maxSpeeches: 8,
      activeMs: 4 * 60_000,
      disputes: [{
        id: 'D1',
        question: '存储层定下文件锁还是 SQLite？',
        positions: [
          { agentId: 'v2_a', stance: '文件锁', evidence: '零外部依赖，稳定性更高' },
          { agentId: 'v2_n', stance: 'SQLite', evidence: '查询与事务能力更强，但依赖实验性 API' }
        ],
        recommendation: '优先选文件锁，先避开实验性 API 风险',
        consequence: '不定下来无法推进存储层改造',
        needsChair: true,
        status: 'open' as const
      }],
      minutes: [{
        round: 1,
        headline: '存储方案需由你拍板决定文件锁还是 SQLite',
        outcome: 'unresolved',
        decisions: ['保留现有落盘目录结构'],
        objections: [],
        disputes: [{
          id: 'D1',
          question: '存储层定下文件锁还是 SQLite？',
          positions: [
            { agentId: 'v2_a', stance: '文件锁', evidence: '零外部依赖，稳定性更高' },
            { agentId: 'v2_n', stance: 'SQLite', evidence: '查询与事务能力更强，但依赖实验性 API' }
          ],
          recommendation: '优先选文件锁，先避开实验性 API 风险',
          consequence: '不定下来无法推进存储层改造',
          needsChair: true,
          status: 'open' as const
        }],
        actionItems: [],
        openQuestions: [],
        provenance: 'consensus:advisory'
      }]
    }),
    turns: []
  },
  stop_adopt: {
    meeting: makeV2Base('visual_v2_stop_adopt', {
      status: 'waiting_user',
      stage: 'verdict',
      round: 1,
      verdictCompletedRound: 1,
      stopState: 'failed',
      stopIntent: 'adopt',
      pendingExits: ['v2_n'],
      disputes: [],
      minutes: [{
        round: 1,
        headline: '阻塞意见待确认时触发散会，停止受阻',
        outcome: 'unresolved',
        decisions: ['保留当前讨论成果'],
        objections: [],
        disputes: [],
        actionItems: [],
        openQuestions: [],
        provenance: 'consensus:advisory'
      }]
    }),
    turns: []
  },
  stop_plain: {
    meeting: makeV2Base('visual_v2_stop_plain', {
      status: 'waiting_user',
      stage: 'opening',
      stopState: 'failed',
      pendingExits: ['v2_n'],
      disputes: []
    }),
    turns: []
  },
  stop_cancelled: {
    meeting: makeV2Base('visual_v2_stop_cancelled', {
      status: 'cancelled',
      stopState: 'failed',
      stopIntent: 'cancel',
      pendingExits: ['v2_n'],
      executionEpoch: 1,
      disputes: []
    }),
    turns: []
  },
  cancelled: {
    meeting: makeV2Base('visual_v2_cancelled', {
      status: 'cancelled',
      executionEpoch: 1,
      speechCount: 4,
      minutes: [{
        round: 1,
        headline: '用户提前取消本场会议',
        outcome: 'unresolved',
        decisions: ['已有初稿记录保留'],
        objections: [],
        disputes: [],
        actionItems: [],
        openQuestions: [],
        provenance: 'consensus:advisory'
      }]
    }),
    turns: []
  },
  consensus: {
    meeting: makeV2Base('visual_v2_consensus', {
      status: 'concluded',
      stopReason: 'converged',
      speechCount: 4,
      maxSpeeches: 8,
      activeMs: 5 * 60_000,
      usage: { totalTokens: 52_000, costUsd: 0.21, tokensReported: false, costReported: false },
      minutes: [{
        round: 1,
        headline: '全员达成一致：修齐结论标签与停止受阻出路后即可试开',
        outcome: 'consensus',
        decisions: ['结论标签统一由 meetingResultTag 计算', '停止受阻提供继续、散会与停止出路'],
        blocking: [
          { id: 'B1', agentId: 'v2_a', text: '结论标签不可误报已达成共识', coveredBy: 'consensus', ref: '结论标签统一由 meetingResultTag 计算', confirmation: 'accepted' },
          { id: 'B2', agentId: 'v2_c', text: '主持人补充停止受阻闭环', coveredBy: 'consensus', ref: '停止受阻提供继续、散会与停止出路', confirmation: 'self' }
        ],
        objections: [],
        disputes: [],
        actionItems: [{ title: '完成试开前界面与测试收尾', ownerAgentId: 'v2_n', acceptance: ['smoke:ui 通过', 'smoke:ui-meeting-browser 通过'], approval: 'pending' }],
        openQuestions: [],
        provenance: 'consensus:advisory'
      }]
    }),
    turns: []
  }
}

const getMeetingById = (id: string): Meeting | null => {
  if (id === meeting.id) return meeting
  const found = Object.values(v2Scenarios).find((item) => item.meeting.id === id)
  return found ? found.meeting : null
}
const getTurnsById = (id: string): MeetingTurnDetail[] => {
  if (id === meeting.id) return turns
  const found = Object.values(v2Scenarios).find((item) => item.meeting.id === id)
  return found ? found.turns : []
}

const listeners = new Set<(meeting: Meeting) => void>()
const readQueries: unknown[] = []
api.meetings.list = async () => [meeting, ...Object.values(v2Scenarios).map((item) => item.meeting)].map((item) => structuredClone(item))
api.meetings.get = async (id) => {
  const found = getMeetingById(id)
  return found ? structuredClone(found) : null
}
api.meetings.onUpdated = (callback) => { listeners.add(callback); return () => listeners.delete(callback) }
api.meetings.readTurns = async (id, query = {}) => {
  readQueries.push(structuredClone(query))
  const list = getTurnsById(id)
  const found = getMeetingById(id)
  const selected = list.filter((turn) => query.afterVersion === undefined || turn.version! > query.afterVersion)
  const offset = Number(query.cursor ?? 0)
  const chunk = selected.slice(offset, offset + 2)
  const hasMore = offset + 2 < selected.length
  const latestVersion = Math.max(found?.turnVersion ?? 0, ...list.map((turn) => turn.version ?? 0))
  return { meetingId: id, turns: structuredClone(chunk), latestVersion, hasMore, ...(hasMore ? { nextCursor: String(offset + 2) } : {}) }
}
api.meetings.getTurn = async (id, turnId) => {
  const list = getTurnsById(id)
  return structuredClone(list.find((turn) => turn.id === turnId) ?? null)
}
api.meetings.memberExecutions = async (id, agentId) => {
  const list = getTurnsById(id)
  const found = getMeetingById(id)
  const p = found?.participants.find((participant) => participant.agentId === agentId)
  return {
    agentId, sessionTaskId: p?.sessionTaskId,
    turns: structuredClone(list.filter((turn) => turn.agentId === agentId)),
    investigations: id === meeting.id && agentId === 'agent_c2' ? [{ taskId: investigation.id, runId: investigation.runId, status: investigation.status }] : []
  }
}
api.tasks.events = async (taskId) => taskId === 'visual_member_b' ? [
  { taskId, seq: 1, ts: now - 120000, kind: 'user', text: '核验公开输入 v1 和前一位的正式报告。', execution: { runId: 'run_2', turnId: 'execution_2' } },
  { taskId, seq: 2, ts: now - 118000, kind: 'text', text: '精确历史执行日志：只属于这条质疑发言。', execution: { runId: 'run_2', turnId: 'execution_2' } },
  { taskId, seq: 3, ts: now - 100000, kind: 'final', text: '精确历史执行日志：两个边界已明确，等待答辩。', execution: { runId: 'run_2', turnId: 'execution_2' } },
  { taskId, seq: 4, ts: now, kind: 'text', text: 'OTHER_RUN_SECRET', execution: { runId: 'run_new', turnId: 'execution_new' } }
] : taskId === 'visual_member_a' ? [
  { taskId, seq: 1, ts: now, kind: 'user', text: '开始第二轮汇报。', execution: { runId: 'run_1', turnId: 'execution_4' } },
  { taskId, seq: 2, ts: now, kind: 'text', text: '第二轮的确切执行记录。', execution: { runId: 'run_1', turnId: 'execution_4' } }
] : []
let settings = { ...DEFAULT_SETTINGS, theme: 'dark' as const }
const settingsListeners = new Set<(settings: typeof DEFAULT_SETTINGS) => void>()
api.settings.get = async () => settings
api.settings.set = async (patch) => { settings = { ...settings, ...patch } as typeof settings; for (const callback of settingsListeners) callback(settings); return settings }
api.settings.onUpdated = (callback) => { settingsListeners.add(callback); return () => settingsListeners.delete(callback) }
const broadcast = () => { for (const callback of listeners) callback(structuredClone(meeting)) }
Object.assign(window, { __meetingVisual: {
  ui, readQueries,
  advance: () => {
    turns[0] = { ...turns[0], version: 4, body: `${turns[0].body}\n\n**旧序号记录已增量更新。**` }
    turns.push({ ...turns[0], id: 'visual_speech_4', round: 2, sequence: 4, version: 5, status: 'speaking', body: undefined, endedAt: undefined, startedAt: Date.now(), executionTurnId: 'execution_4' })
    meeting = { ...meeting, turnVersion: 5, currentTurn: { agentId: 'agent_c1', role: 'reporter', phase: 'report', startedAt: Date.now() } }
    broadcast()
  },
  showState: (state: 'stopping' | 'failed') => { meeting = { ...meeting, status: 'cancelled', stopState: state, blockedReason: state === 'failed' ? '仍有成员执行未取得退出证明（隔离视觉夹具）。' : undefined }; broadcast() },
  openV2: (key: keyof typeof v2Scenarios) => {
    const scenario = v2Scenarios[key]
    if (!scenario) throw new Error(`Unknown v2 visual scenario: ${String(key)}`)
    const target = `meeting:${scenario.meeting.id}`
    const prevTabs = [...ui.getState().tabs]
    ui.openTask(target)
    for (const tab of prevTabs) {
      if (tab !== target) ui.closeTab(tab)
    }
  }
} })
ui.openTask('meeting:visual')
