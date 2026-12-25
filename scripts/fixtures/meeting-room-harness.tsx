/**
 * 团队会议 v3 浏览器夹具页：真实组件 + 全站样式 + 假桥。
 * ?screen=<屏名>&theme=light|dark；window.__room 供脚本改数据、看调用记录。
 */
import { getDraftBridge } from './ui-draft-bridge'
import { createElement, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
// 样式清单与 src/renderer/src/main.tsx 一致，截图才可信
import '../../src/renderer/src/styles.css'
import '../../src/renderer/src/tokens.css'
import '../../src/renderer/src/polish/foundation.css'
import '../../src/renderer/src/polish/page-shell.css'
import '../../src/renderer/src/polish/issue-home.css'
import '../../src/renderer/src/polish/board.css'
import '../../src/renderer/src/polish/detail.css'
import '../../src/renderer/src/polish/usage.css'
import '../../src/renderer/src/polish/subscriptions.css'
import '../../src/renderer/src/polish/team.css'
import '../../src/renderer/src/polish/agent-studio.css'
import '../../src/renderer/src/polish/agent-groups.css'
import '../../src/renderer/src/polish/dock.css'
import '../../src/renderer/src/polish/operations.css'
import '../../src/renderer/src/polish/confirm.css'
import '../../src/renderer/src/polish/triage-bar.css'
import '../../src/renderer/src/polish/consult-bar.css'
import '../../src/renderer/src/polish/borrow-bar.css'
import '../../src/renderer/src/polish/consult.css'
import '../../src/renderer/src/polish/council.css'
import '../../src/renderer/src/polish/workbench.css'
import '../../src/renderer/src/polish/family-relay.css'
import '../../src/renderer/src/polish/quota-widget.css'
import '../../src/renderer/src/polish/chat-render.css'
import '../../src/renderer/src/polish/context-monitor.css'
import '../../src/renderer/src/polish/git-workbench.css'
import '../../src/renderer/src/polish/automation-deck.css'
import '../../src/renderer/src/polish/capability-hub.css'
import '../../src/renderer/src/polish/chat-stream.css'
import '../../src/renderer/src/polish/chat-composer.css'
import '../../src/renderer/src/polish/chat-preview.css'
import '../../src/renderer/src/polish/dispatch-fact.css'
import '../../src/renderer/src/polish/git-changes.css'
import '../../src/renderer/src/polish/git-history.css'
import '../../src/renderer/src/polish/git-repositories.css'
import type { Meeting, MeetingTurnDetail } from '../../src/shared/meeting'
import { countEntries, type MeetingDoc, type MeetingSource } from '../../src/shared/meeting-room'
import { MeetingDetail } from '../../src/renderer/src/components/meeting/MeetingDetail'
import { MeetingPanel } from '../../src/renderer/src/components/meeting/MeetingPanel'
import { QuickCreateModal } from '../../src/renderer/src/components/QuickCreateModal'
import { requestMeetingReview, writeMeetingDraft } from '../../src/renderer/src/components/meeting/meetingCreateDraft'
import { WorkspaceView } from '../../src/renderer/src/components/WorkspaceView'
import { ConfirmHost } from '../../src/renderer/src/ui/Confirm'
import { ToastHost } from '../../src/renderer/src/ui/Toasts'
import { ui } from '../../src/renderer/src/ui/interaction-center'
import { memberEvents, ROOM_AGENTS, ROOM_SCREENS, roomScreen, type RoomScreen, type RoomScreenName } from './meeting-room-fixtures'

const params = new URLSearchParams(location.search)
const screenName = params.get('screen') ?? '轮流聊'
document.documentElement.classList.toggle('light', params.get('theme') === 'light')
document.documentElement.style.setProperty('--ui-font-size', '14px')

const draft = getDraftBridge()
draft.store.agents = ROOM_AGENTS.map((agent) => ({ ...agent }))
const api = window.agentdeck as unknown as Record<string, any>

const screens = new Map<string, RoomScreen>()
for (const name of ROOM_SCREENS) {
  const screen = roomScreen(name)
  screens.set(screen.meeting.id, screen)
}
const meetingListeners = new Set<(meeting: Meeting) => void>()
const calls: Array<{ method: string; args: unknown[] }> = []
/** method → 依次返回的结果；'hang' 表示一直不返回，直到 release() */
const scripted = new Map<string, unknown[]>()
const hanging: Array<(value: unknown) => void> = []
const clone = <T,>(value: T): T => (value === undefined || value === null ? value : JSON.parse(JSON.stringify(value)))
const record = (method: string, args: unknown[], fallback: unknown) => {
  calls.push({ method, args: clone(args) })
  const queue = scripted.get(method)
  if (queue?.length) {
    const next = queue.shift()
    if (next === 'hang') return new Promise((resolve) => hanging.push(resolve))
    return Promise.resolve(next)
  }
  return Promise.resolve(fallback)
}

let created = 0
api.meetings = {
  list: async () => clone([...screens.values()].map((screen) => screen.meeting)),
  get: async (id: string) => clone(screens.get(id)?.meeting ?? null),
  onUpdated: (listener: (meeting: Meeting) => void) => { meetingListeners.add(listener); return () => meetingListeners.delete(listener) },
  onDeleted: () => () => {},
  readTurns: async (id: string, query: { afterVersion?: number } = {}) => {
    const turns = screens.get(id)?.turns ?? []
    const latestVersion = turns.reduce((max, turn) => Math.max(max, turn.version ?? 0), 0)
    return clone({ meetingId: id, turns: turns.filter((turn) => query.afterVersion === undefined || (turn.version ?? 0) > query.afterVersion), latestVersion, hasMore: false })
  },
  getTurn: async (id: string, turnId: string) => clone(screens.get(id)?.turns.find((turn) => turn.id === turnId) ?? null),
  memberExecutions: async (id: string, agentId: string) => ({ agentId, turns: [], investigations: [] }),
  retryMirrors: async () => ({ ok: true }),
  getDoc: (id: string) => record('getDoc', [id], clone(screens.get(id)?.doc ?? null)),
  act: (id: string, action: unknown) => record('act', [id, action], { ok: true }),
  exportDoc: (id: string, target: string) => record('exportDoc', [id, target], { ok: true, path: 'C:/导出/方案.md' }),
  createRoom: (input: { issueId: string; kind: string; topic: string }) => {
    calls.push({ method: 'createRoom', args: clone([input]) })
    const queue = scripted.get('createRoom')
    if (queue?.length) return Promise.reject(new Error(String(queue.shift())))
    const base = roomScreen('先问你')
    const meeting: Meeting = { ...base.meeting, id: `created_${++created}`, issueId: input.issueId, topic: input.topic, status: 'draft' }
    screens.set(meeting.id, { meeting, turns: [], doc: { ...base.doc, meetingId: meeting.id } })
    return Promise.resolve(clone(meeting))
  },
  create: async () => { throw new Error('旧版会议不应再被创建') },
  start: (id: string) => record('start', [id], { ok: true }),
  pause: (id: string) => record('pause', [id], { ok: true }),
  resume: (id: string) => record('resume', [id], { ok: true }),
  cancel: (id: string) => record('cancel', [id], { ok: true }),
  delete: (id: string) => record('delete', [id], { ok: true }),
  interject: (id: string, note: string) => record('interject', [id, note], { ok: true }),
  adopt: (id: string) => record('adopt', [id], { ok: true }),
  rule: (...args: unknown[]) => record('rule', args, { ok: true }),
  approveAction: (...args: unknown[]) => record('approveAction', args, { ok: true })
}
const issueCreate = api.issues.create
api.issues.create = (input: unknown) => { calls.push({ method: 'issues.create', args: clone([input]) }); return issueCreate(input) }
api.tasks.delete = (id: string) => record('tasks.delete', [id], { ok: true })
api.pickDir = async () => 'C:/Projects/game/docs'
api.pickFile = async () => 'C:/Projects/game/plan.md'

for (const who of ['C', 'A', 'L', 'G']) draft.seedTask({ id: `mr_task_${who}`, title: `会议成员会话 ${who}`, status: 'running' })
api.tasks.events = async (taskId: string) => memberEvents(taskId)

function publish(id: string, patch: (screen: RoomScreen) => void) {
  const screen = screens.get(id)!
  patch(screen)
  screen.meeting = { ...screen.meeting, updatedAt: screen.meeting.updatedAt + 1 }
  for (const listener of meetingListeners) listener(clone(screen.meeting))
}

const idOf = (name: string) => `room_${ROOM_SCREENS.indexOf(name as RoomScreenName) + 1}`

Object.assign(window, {
  __room: {
    calls,
    ui,
    script: (method: string, ...results: unknown[]) => scripted.set(method, results),
    release: (value: unknown = { ok: true }) => hanging.shift()?.(value),
    /** 模拟用户在别处删掉了刚建的 Issue */
    dropIssues: () => { draft.store.issues.length = 0 },
    screen: (id: string) => screens.get(id),
    meeting: (id: string, patch: Partial<Meeting> = {}, room: Record<string, unknown> = {}) => publish(id, (screen) => {
      screen.meeting = { ...screen.meeting, ...patch, room: { ...screen.meeting.room!, ...room } as Meeting['room'] }
    }),
    doc: (id: string, mutate: string) => publish(id, (screen) => {
      const doc: MeetingDoc = clone(screen.doc)
      new Function('doc', mutate)(doc)
      doc.revision += 1
      screen.doc = doc
      screen.meeting = { ...screen.meeting, room: { ...screen.meeting.room!, docRevision: doc.revision, counts: countEntries(doc, screen.meeting.participants.map((item) => item.agentId)) } }
    }),
    turn: (id: string, turn: Partial<MeetingTurnDetail> & { id: string }) => publish(id, (screen) => {
      const version = screen.turns.reduce((max, item) => Math.max(max, item.version ?? 0), 0) + 1
      const index = screen.turns.findIndex((item) => item.id === turn.id)
      if (index >= 0) screen.turns[index] = { ...screen.turns[index], ...turn, version }
      else screen.turns.push({ ...screen.turns[0], room: undefined, ...turn, meetingId: id, sequence: screen.turns.length + 1, version } as MeetingTurnDetail)
      screen.meeting = { ...screen.meeting, turnVersion: version }
    })
  }
})

/* ------------------------------------------------------------------ 页面 */

function Room({ id }: { id: string }) {
  const [meeting, setMeeting] = useState<Meeting>(() => clone(screens.get(id)!.meeting))
  const [deleted, setDeleted] = useState(false)
  useEffect(() => api.meetings.onUpdated((next: Meeting) => { if (next.id === id) setMeeting(next) }), [id])
  if (deleted) return createElement('p', { 'data-deleted': id }, '已删除')
  return createElement(MeetingDetail, { meeting, tasks: draft.store.tasks, onDeleted: () => setDeleted(true) })
}

function prepareCreate(review: boolean) {
  const seats = (review ? ['mr_a', 'mr_c', 'mr_l', 'mr_g'] : ['mr_c', 'mr_a', 'mr_l', 'mr_g'])
  const source: MeetingSource = { type: 'meeting', meetingId: idOf('点子会结束'), title: '联机肉鸽游戏方案' }
  requestMeetingReview({ source, note: '来自点子会，6 条内容', participants: seats, workdir: '' })
  if (!review) writeMeetingDraft('new', { kind: 'idea', idea: '想做个类似雨中冒险 2 的联机游戏，大家先聊聊', sources: [], worry: '', seats: seats.map((agentId) => ({ agentId, focus: '' })) })
}

function App() {
  const [current, setCurrent] = useState(screenName)
  const [workdir, setWorkdir] = useState('')
  useEffect(() => { Object.assign((window as any).__room, { show: setCurrent, workdir: setWorkdir }) }, [])
  const create = current === '新建点子会' || current === '新建评审会'
  let body
  if (create) {
    prepareCreate(current === '新建评审会')
    body = createElement(WorkspaceView, { key: current, workspaceDir: workdir, onCreated: (task: { id: string }) => { calls.push({ method: 'onCreated', args: [task.id] }) }, onPickWorkspace: () => {} })
  } else if (current === '弹窗') {
    prepareCreate(false)
    body = createElement(QuickCreateModal, { open: true, onClose: () => {}, onCreated: () => {}, workspaceDir: '', recentWorkspaces: [], contextTick: 0, onPickWorkspace: () => {}, onChooseWorkspace: () => {}, onOpenWorkspaces: () => {} })
  } else if (current === '浮窗' || current === '浮窗已开过会') {
    const issueId = current === '浮窗' ? 'iss_panel' : `iss_${idOf('点子会结束')}`
    body = createElement(MeetingPanel, { issueId, open: true, onToggle: (open: boolean) => { calls.push({ method: 'panelToggle', args: [open] }) }, onMeeting: () => {} })
  } else {
    const id = current.startsWith('room_') || current.startsWith('legacy_') ? current : idOf(current)
    body = createElement(Room, { key: id, id })
  }
  return createElement('main', { className: 'main', style: { height: '100vh', width: '100vw' } },
    createElement(ToastHost), createElement(ConfirmHost),
    create
      ? createElement('div', { className: 'page-surface issue-home', style: { overflow: 'auto', height: '100%' } }, body)
      : createElement('div', { className: 'tasks-column detail-page' }, body))
}

createRoot(document.getElementById('root')!).render(createElement(App))
