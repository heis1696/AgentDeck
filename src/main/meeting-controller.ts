// MeetingController 门面：对外导出与公开方法签名不变，实现按职责拆在 meeting-controller/ 下。
// 门面持有全部配置与各分组实例；可变状态归各分组文件所有，测试观察口（store/running/closing/releaseRechecks）
// 经 getter 暴露同一对象。组间互调走各自声明的窄依赖接口，不传整个实例；状态本体经 getter 延迟解引用。
import fs from 'node:fs'
import type { AgentLike } from './collab-types'
import type { AgentSessionRegistry } from './agent-sessions'
import type { MeetingStore } from './meeting-store'
import type { Meeting, MeetingTurnReadQuery } from '../shared/meeting'
import type { MeetingDoc, MeetingExportResult, MeetingExportTarget, MeetingRoomCreateInput, MeetingUserAction } from '../shared/meeting-room'
import type { Task } from '../shared/types'
import { MEETING_ROOM_QUIET_MS } from '../shared/meeting-room'
import { Actions } from './meeting-controller/actions'
import { Flow } from './meeting-controller/flow'
import { Lifecycle } from './meeting-controller/lifecycle'
import { Persist } from './meeting-controller/persist'
import { Queries } from './meeting-controller/queries'
import { Recover } from './meeting-controller/recover'
import { Release } from './meeting-controller/release'
import { Room } from './meeting-controller/room'
import { Seats } from './meeting-controller/seat'
import { Speech } from './meeting-controller/speech'
import { Stop } from './meeting-controller/stop'
import { Usage } from './meeting-controller/usage'
import type { MeetingControllerOptions, MeetingResult } from './meeting-controller/types'

export { stripMeetingTags } from './meeting-controller/types'
export type { MeetingControllerOptions, MeetingResult } from './meeting-controller/types'

export class MeetingController {
  private readonly store: MeetingStore
  private readonly offices: AgentSessionRegistry
  private readonly getAgents: () => AgentLike[]
  private readonly addIssueComment?: MeetingControllerOptions['addIssueComment']
  private readonly cancelTask?: MeetingControllerOptions['cancelTask']
  private readonly releaseSession?: MeetingControllerOptions['releaseSession']
  private readonly issueExists?: MeetingControllerOptions['issueExists']
  private readonly taskStore?: MeetingControllerOptions['taskStore']
  private readonly getIssueTask?: MeetingControllerOptions['getIssueTask']
  private readonly getIssueDescription?: MeetingControllerOptions['getIssueDescription']
  private readonly isFreshIssue?: MeetingControllerOptions['isFreshIssue']
  private readonly onTaskUpdated?: MeetingControllerOptions['onTaskUpdated']
  private readonly deleteTaskData?: MeetingControllerOptions['deleteTaskData']
  private readonly deleteIssue?: MeetingControllerOptions['deleteIssue']
  private readonly deleteMeetingComments?: MeetingControllerOptions['deleteMeetingComments']
  private readonly resolveTransport?: MeetingControllerOptions['resolveTransport']
  private readonly showSaveDialog?: MeetingControllerOptions['showSaveDialog']
  private readonly writeFile: NonNullable<MeetingControllerOptions['writeFile']>
  private readonly stopTimeoutMs: number
  private readonly releaseRecheckTimeoutMs: number
  private readonly releaseRecheckIntervalMs: number
  private readonly quietMs: number
  private readonly seatThrottleMs: number
  private readonly now: () => number

  private readonly persist: Persist
  private readonly usage: Usage
  private readonly seat: Seats
  private readonly speech: Speech
  private readonly flow: Flow
  private readonly lifecycle: Lifecycle
  private readonly release: Release
  private readonly stop: Stop
  private readonly actions: Actions
  private readonly room: Room
  private readonly queries: Queries
  private readonly recovery: Recover

  constructor(options: MeetingControllerOptions) {
    this.store = options.store
    this.offices = options.offices
    this.getAgents = options.getAgents
    this.addIssueComment = options.addIssueComment
    this.cancelTask = options.cancelTask
    this.releaseSession = options.releaseSession
    this.issueExists = options.issueExists
    this.taskStore = options.taskStore
    this.getIssueTask = options.getIssueTask
    this.getIssueDescription = options.getIssueDescription
    this.isFreshIssue = options.isFreshIssue
    this.onTaskUpdated = options.onTaskUpdated
    this.deleteTaskData = options.deleteTaskData
    this.deleteIssue = options.deleteIssue
    this.deleteMeetingComments = options.deleteMeetingComments
    this.resolveTransport = options.resolveTransport
    this.showSaveDialog = options.showSaveDialog
    this.writeFile = options.writeFile ?? ((file, content) => fs.promises.writeFile(file, content, 'utf8'))
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5_000
    this.releaseRecheckTimeoutMs = options.releaseRecheckTimeoutMs ?? 15_000
    this.releaseRecheckIntervalMs = options.releaseRecheckIntervalMs ?? 1_500
    this.quietMs = options.quietMs ?? MEETING_ROOM_QUIET_MS
    this.seatThrottleMs = options.seatThrottleMs ?? 1_000
    this.now = options.now ?? Date.now
    const { store, offices, getAgents, now } = this
    // 组之间的状态本体引用都用 getter 延迟解引用：各组实例化有先后，但引用只在运行期取值
    const controller = this

    this.persist = new Persist({
      store,
      get taskStore() { return controller.taskStore },
      get onTaskUpdated() { return controller.onTaskUpdated },
      get addIssueComment() { return controller.addIssueComment },
      getAgents,
      now
    })
    this.usage = new Usage({
      store,
      offices,
      get taskStore() { return controller.taskStore },
      save: (id, patch) => this.persist.save(id, patch),
      now
    })
    this.seat = new Seats({
      store,
      now,
      quietMs: this.quietMs,
      seatThrottleMs: this.seatThrottleMs,
      save: (id, patch) => this.persist.save(id, patch),
      accrueActiveMs: (id) => this.usage.accrueActiveMs(id),
      flightOf: (id, agentId) => this.speech.flightOf(id, agentId),
      flightForTask: (taskId) => this.speech.flightForTask(taskId),
      flightCount: () => this.speech.flights.size
    })
    this.speech = new Speech({
      store,
      offices,
      getAgents,
      get taskStore() { return controller.taskStore },
      get cancelTask() { return controller.cancelTask },
      get resolveTransport() { return controller.resolveTransport },
      now,
      get admissionClosed() { return controller.lifecycle.admissionClosed },
      isPauseRequested: (id) => this.lifecycle.isPauseRequested(id),
      get runs() { return controller.lifecycle.runs },
      setSeat: (id, agentId, patch) => this.seat.setSeat(id, agentId, patch),
      armStuck: (flight, delay) => this.seat.armStuck(flight, delay),
      patchRoom: (id, patch) => this.seat.patchRoom(id, patch),
      save: (id, patch) => this.persist.save(id, patch),
      notifyTurns: (id) => this.persist.notifyTurns(id),
      mirrorTurn: (meeting, turnId) => this.persist.mirrorTurn(meeting, turnId),
      refreshUsage: (id) => this.usage.refreshUsage(id),
      flushActiveMs: (id, persist) => this.usage.flushActiveMs(id, persist),
      agentName: (agentId) => this.persist.agentName(agentId),
      memberNames: (meeting) => this.persist.memberNames(meeting),
      syncDoc: (id, doc) => this.room.syncDoc(id, doc),
      promoteLate: (id) => this.flow.promoteLate(id),
      settleTrouble: (id) => this.flow.settleTrouble(id),
      lastSectionN: (id, kind, current) => this.flow.lastSectionN(id, kind, current),
      releaseLate: (id, flight) => this.release.releaseLate(id, flight)
    })
    this.flow = new Flow({
      store,
      now,
      get runs() { return controller.lifecycle.runs },
      get activeClocks() { return controller.usage.clocks },
      get closing() { return controller.stop.closing },
      get admissionClosed() { return controller.lifecycle.admissionClosed },
      get pauseRequested() { return controller.lifecycle.pauseRequested },
      get pendingLate() { return controller.speech.pendingLate },
      isRunActive: (id, epoch) => this.lifecycle.isRunActive(id, epoch),
      isPauseRequested: (id) => this.lifecycle.isPauseRequested(id),
      replayUnapplied: (id) => this.speech.replayUnapplied(id),
      flightOf: (id, agentId) => this.speech.flightOf(id, agentId),
      startFlight: (id, agentId) => this.speech.startFlight(id, agentId),
      setSeat: (id, agentId, patch) => this.seat.setSeat(id, agentId, patch),
      armStuck: (flight, delay) => this.seat.armStuck(flight, delay),
      patchRoom: (id, patch) => this.seat.patchRoom(id, patch),
      save: (id, patch) => this.persist.save(id, patch),
      notifyTurns: (id) => this.persist.notifyTurns(id),
      syncDoc: (id, doc) => this.room.syncDoc(id, doc),
      agentName: (agentId) => this.persist.agentName(agentId),
      computeUsage: (meeting) => this.usage.computeUsage(meeting),
      flushActiveMs: (id, persist) => this.usage.flushActiveMs(id, persist),
      refreshUsage: (id) => this.usage.refreshUsage(id)
    })
    this.lifecycle = new Lifecycle({
      store,
      now,
      save: (id, patch) => this.persist.save(id, patch),
      cancelReleaseRecheck: (id) => this.release.cancelReleaseRecheck(id),
      get closing() { return controller.stop.closing },
      run: (id, epoch, runOptions) => this.flow.run(id, epoch, runOptions),
      stopAt: (id, waiting, lapsLeft, reason) => this.flow.stopAt(id, waiting, lapsLeft, reason),
      spokenThisSection: (meeting) => this.flow.spokenThisSection(meeting),
      settleStop: (id, meeting, expectedEpoch, opts) => this.stop.settleStop(id, meeting, expectedEpoch, opts),
      releaseAfterStop: (meeting, epoch) => this.stop.releaseAfterStop(meeting, epoch),
      get stopping() { return controller.stop.stopping },
      get deleting() { return controller.stop.deleting },
      get activeClocks() { return controller.usage.clocks },
      get creating() { return controller.room.creatingIssues },
      flightOf: (id, agentId) => this.speech.flightOf(id, agentId),
      flightForTask: (taskId) => this.speech.flightForTask(taskId),
      holdingIssue: (issueId) => this.queries.holdingIssue(issueId)
    })
    this.release = new Release({
      store,
      now,
      get releaseSession() { return controller.releaseSession },
      releaseRecheckTimeoutMs: this.releaseRecheckTimeoutMs,
      releaseRecheckIntervalMs: this.releaseRecheckIntervalMs,
      save: (id, patch) => this.persist.save(id, patch),
      stopExecutions: (meeting, epoch, tasksOverride) => this.stop.stopExecutions(meeting, epoch, tasksOverride),
      ownedTasks: (meeting) => this.usage.ownedTasks(meeting),
      currentEpoch: (id) => this.lifecycle.currentEpoch(id),
      isEpochCurrent: (id, epoch) => this.lifecycle.isEpochCurrent(id, epoch),
      get admissionClosed() { return controller.lifecycle.admissionClosed },
      get running() { return controller.lifecycle.running },
      get resuming() { return controller.lifecycle.resuming },
      get stopping() { return controller.stop.stopping },
      get deleting() { return controller.stop.deleting }
    })
    this.stop = new Stop({
      store,
      now,
      get cancelTask() { return controller.cancelTask },
      get releaseSession() { return controller.releaseSession },
      get deleteTaskData() { return controller.deleteTaskData },
      get deleteIssue() { return controller.deleteIssue },
      get deleteMeetingComments() { return controller.deleteMeetingComments },
      stopTimeoutMs: this.stopTimeoutMs,
      save: (id, patch) => this.persist.save(id, patch),
      ownedTasks: (meeting) => this.usage.ownedTasks(meeting),
      flightForTask: (taskId) => this.speech.flightForTask(taskId),
      abortFlights: (id, agentId) => this.speech.abortFlights(id, agentId),
      scheduleReleaseRecheck: (id, epoch, failedTasks, error, leftover) => this.release.scheduleReleaseRecheck(id, epoch, failedTasks, error, leftover),
      releaseReturnedSessions: (tasks) => this.release.releaseReturnedSessions(tasks),
      cancelReleaseRecheck: (id) => this.release.cancelReleaseRecheck(id),
      get runs() { return controller.lifecycle.runs },
      bumpEpoch: (id) => this.lifecycle.bumpEpoch(id),
      currentEpoch: (id) => this.lifecycle.currentEpoch(id),
      isEpochCurrent: (id, epoch) => this.lifecycle.isEpochCurrent(id, epoch),
      releaseRun: (id) => this.lifecycle.releaseRun(id),
      get admissionClosed() { return controller.lifecycle.admissionClosed },
      get pauseRequested() { return controller.lifecycle.pauseRequested },
      get epochs() { return controller.lifecycle.epochs },
      get flights() { return controller.speech.flights },
      get seatFlush() { return controller.seat.flushes }
    })
    this.actions = new Actions({
      store,
      now,
      save: (id, patch) => this.persist.save(id, patch),
      notifyTurns: (id) => this.persist.notifyTurns(id),
      mirrorTurn: (meeting, turnId) => this.persist.mirrorTurn(meeting, turnId),
      patchRoom: (id, patch) => this.seat.patchRoom(id, patch),
      setSeat: (id, agentId, patch) => this.seat.setSeat(id, agentId, patch),
      armStuck: (flight, delay) => this.seat.armStuck(flight, delay),
      flightOf: (id, agentId) => this.speech.flightOf(id, agentId),
      abortFlights: (id, agentId) => this.speech.abortFlights(id, agentId),
      get pendingLate() { return controller.speech.pendingLate },
      eligible: (meeting, agentId, only) => this.flow.eligible(meeting, agentId, only),
      settleTrouble: (id) => this.flow.settleTrouble(id),
      startSection: (id, section, lapsLeft) => this.flow.startSection(id, section, lapsLeft),
      lastSectionN: (id, kind, current) => this.flow.lastSectionN(id, kind, current),
      launch: (id, runOptions) => this.lifecycle.launch(id, runOptions),
      get runs() { return controller.lifecycle.runs },
      get admissionClosed() { return controller.lifecycle.admissionClosed },
      isBusyStopping: (id, meeting) => this.lifecycle.isBusyStopping(id, meeting),
      ensureSettled: (id) => this.lifecycle.ensureSettled(id),
      locked: (id, body) => this.lifecycle.locked(id, body),
      otherActive: (id) => this.lifecycle.otherActive(id),
      bumpEpoch: (id) => this.lifecycle.bumpEpoch(id),
      isEpochCurrent: (id, epoch) => this.lifecycle.isEpochCurrent(id, epoch),
      currentEpoch: (id) => this.lifecycle.currentEpoch(id),
      stopExecutions: (meeting, epoch, tasksOverride) => this.stop.stopExecutions(meeting, epoch, tasksOverride),
      get closing() { return controller.stop.closing },
      publishRecord: (meetingId) => this.room.publishRecord(meetingId),
      assertMember: (agentId) => this.room.assertMember(agentId),
      syncDoc: (id, doc) => this.room.syncDoc(id, doc),
      computeUsage: (meeting) => this.usage.computeUsage(meeting),
      ownedTasks: (meeting) => this.usage.ownedTasks(meeting),
      agentName: (agentId) => this.persist.agentName(agentId),
      memberNames: (meeting) => this.persist.memberNames(meeting),
      get taskStore() { return controller.taskStore }
    })
    this.room = new Room({
      store,
      now,
      getAgents,
      agentName: (agentId) => this.persist.agentName(agentId),
      save: (id, patch) => this.persist.save(id, patch),
      patchRoom: (id, patch) => this.seat.patchRoom(id, patch),
      get addIssueComment() { return controller.addIssueComment },
      get issueExists() { return controller.issueExists },
      get getIssueTask() { return controller.getIssueTask },
      get getIssueDescription() { return controller.getIssueDescription },
      get isFreshIssue() { return controller.isFreshIssue },
      get taskStore() { return controller.taskStore },
      get onTaskUpdated() { return controller.onTaskUpdated },
      get showSaveDialog() { return controller.showSaveDialog },
      writeFile: this.writeFile
    })
    this.queries = new Queries({
      store,
      offices,
      get taskStore() { return controller.taskStore },
      notifyTurns: (id) => this.persist.notifyTurns(id),
      mirrorTurn: (meeting, turnId) => this.persist.mirrorTurn(meeting, turnId),
      ownedTasks: (meeting) => this.usage.ownedTasks(meeting)
    })
    this.recovery = new Recover({
      store,
      now,
      save: (id, patch) => this.persist.save(id, patch),
      replayUnapplied: (id) => this.speech.replayUnapplied(id),
      rebuildAsks: (id) => this.speech.rebuildAsks(id),
      syncStats: (id) => this.room.syncStats(id),
      patchRoom: (id, patch) => this.seat.patchRoom(id, patch),
      promoteLate: (id) => this.flow.promoteLate(id),
      settleTrouble: (id) => this.flow.settleTrouble(id),
      delete: (id) => this.stop.delete(id),
      cancel: (id) => this.stop.cancel(id),
      settleStop: (id, meeting, expectedEpoch) => this.stop.settleStop(id, meeting, expectedEpoch),
      publishRecord: (meetingId) => this.room.publishRecord(meetingId),
      currentEpoch: (id) => this.lifecycle.currentEpoch(id),
      bumpEpoch: (id) => this.lifecycle.bumpEpoch(id)
    })
  }

  /* 测试观察口：与分组内部状态是同一个对象，不是副本 */
  private get running() { return this.lifecycle.running }
  private get closing() { return this.stop.closing }
  private get releaseRechecks() { return this.release.releaseRechecks }

  /** 停止会话内直接释放当前调度器（smoke 直接调用此私有入口） */
  private releaseRun(id: string) {
    return this.lifecycle.releaseRun(id)
  }

  list() { return this.queries.list() }
  get(id: string) { return this.queries.get(id) }
  getDoc(id: string): MeetingDoc | null { return this.queries.getDoc(id) }
  readTurns(id: string, query: MeetingTurnReadQuery = {}) { return this.queries.readTurns(id, query) }
  getTurn(id: string, turnId: string) { return this.queries.getTurn(id, turnId) }

  memberExecutions(id: string, agentId: string) {
    return this.queries.memberExecutions(id, agentId)
  }

  retryMirrors(id: string): MeetingResult {
    return this.queries.retryMirrors(id)
  }

  forIssue(issueId: string) { return this.queries.forIssue(issueId) }

  /** 还管着这个 Issue 执行的那场会 */
  holdingIssue(issueId: string) {
    return this.queries.holdingIssue(issueId)
  }

  /** 这个任务该不该按会议处理：会议内部任务永远是；Issue 原有任务只在会还管着它时是 */
  forTask(taskId: string) {
    return this.queries.forTask(taskId)
  }

  /** 删掉这些任务后 Issue 就没有原任务了：返回要跟着一起删的会，免得文档和临时目录没人认领 */
  strandedByDeleting(taskIds: readonly string[]): Meeting[] {
    return this.queries.strandedByDeleting(taskIds)
  }

  /** 保留期清理要跳过的 Issue：会还没完，或共用文档里有内容（文档只存在会议里） */
  retainedIssueIds(): Set<string> {
    return this.queries.retainedIssueIds()
  }

  canRunTask(task: Task): boolean {
    return this.lifecycle.canRunTask(task)
  }

  subscribe(listener: (meeting: Meeting) => void) {
    return this.persist.subscribe(listener)
  }

  async createRoom(input: MeetingRoomCreateInput): Promise<Meeting> {
    return this.room.createRoom(input)
  }

  async exportDoc(id: string, target: MeetingExportTarget): Promise<MeetingExportResult> {
    return this.room.exportDoc(id, target)
  }

  async start(id: string): Promise<MeetingResult> {
    return this.lifecycle.start(id)
  }

  async resume(id: string): Promise<MeetingResult> {
    return this.lifecycle.resume(id)
  }

  pause(id: string): MeetingResult {
    return this.lifecycle.pause(id)
  }

  /** 受理即返回，不等发言结束 */
  async act(id: string, action: MeetingUserAction): Promise<MeetingResult> {
    return this.actions.act(id, action)
  }

  /** 用户说话。停下时只记录，不自动派发 */
  interject(id: string, note: string, opts?: { mirrorCommentId?: string }): MeetingResult {
    return this.actions.interject(id, note, opts)
  }

  async cancel(id: string): Promise<MeetingResult> {
    return this.stop.cancel(id)
  }

  async delete(id: string): Promise<MeetingResult> {
    return this.stop.delete(id)
  }

  recover(): Meeting[] {
    return this.recovery.recover()
  }

  /** 运行事件的只读观察口：只更新「正在做什么」与动静时间，不影响任何执行 */
  observeTaskEvent(taskId: string, event: { kind: string; type?: string; data?: unknown }) {
    this.seat.observeTaskEvent(taskId, event)
  }
}
