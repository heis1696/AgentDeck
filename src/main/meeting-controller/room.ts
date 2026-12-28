// 建会与导出：会议创建（材料快照、初始座位）、文档导出、结束记录镜像与文档↔房间进度同步。
// creating 状态归本文件所有，其他分组经注入的窄依赖读取。
import { backendHas } from '../../shared/backend-capabilities'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createDoc, exportMarkdown } from '../meeting-room-doc'
import { snapshotSources } from '../meeting-room-materials'
import { createSeats, initialSection, isParallelSection, isRoomMeeting, stepOf } from '../meeting-room-flow'
import type { AgentLike } from '../collab-types'
import type { MeetingStore } from '../meeting-store'
import { MEETING_FOCUS_MAX_CHARS, type Meeting, type MeetingParticipant } from '../../shared/meeting'
import {
  MEETING_ROOM_FLOW,
  MEETING_ROOM_MAX_MEMBERS,
  MEETING_ROOM_MIN_MEMBERS,
  countEntries,
  resolveEntry,
  type MeetingDoc,
  type MeetingExportResult,
  type MeetingExportTarget,
  type MeetingRoom,
  type MeetingRoomCreateInput
} from '../../shared/meeting-room'
import { isSystemAgent } from '../../shared/triage'
import { errorText, safeFileName, type MeetingControllerOptions } from './types'

export interface RoomDeps {
  readonly store: MeetingStore
  readonly now: () => number
  readonly getAgents: () => AgentLike[]
  readonly agentName: (agentId: string) => string
  readonly save: (id: string, patch: Partial<Meeting>) => Meeting | null
  readonly patchRoom: (id: string, patch: Partial<MeetingRoom>) => void
  readonly addIssueComment?: MeetingControllerOptions['addIssueComment']
  readonly issueExists?: MeetingControllerOptions['issueExists']
  readonly getIssueTask?: MeetingControllerOptions['getIssueTask']
  readonly getIssueDescription?: MeetingControllerOptions['getIssueDescription']
  readonly isFreshIssue?: MeetingControllerOptions['isFreshIssue']
  readonly taskStore?: MeetingControllerOptions['taskStore']
  readonly onTaskUpdated?: MeetingControllerOptions['onTaskUpdated']
  readonly showSaveDialog?: MeetingControllerOptions['showSaveDialog']
  readonly writeFile: (file: string, content: string) => Promise<void>
}

export class Room {
  /** 正在建会（材料快照还没落完）的 Issue */
  private readonly creating = new Set<string>()

  constructor(private readonly deps: RoomDeps) {}

  /** 准入判断读（lifecycle 的 canRunTask 用） */
  get creatingIssues(): Pick<Set<string>, 'has'> {
    return this.creating
  }

  /* ================================================================ 创建 */

  async createRoom(input: MeetingRoomCreateInput): Promise<Meeting> {
    const { store, now } = this.deps
    if (this.deps.issueExists && !this.deps.issueExists(input.issueId)) throw new Error(`Issue 不存在: ${input.issueId}`)
    if (this.forIssue(input.issueId) || this.creating.has(input.issueId)) throw new Error('该 Issue 已有关联会议')
    const container = this.deps.getIssueTask?.(input.issueId)
    if (container?.status === 'running') throw new Error('请先停止该 Issue 的普通执行')
    if (input.kind !== 'idea' && input.kind !== 'review') throw new Error('会议类型无效')
    const topic = input.topic.trim()
    if (!topic) throw new Error('议题不能为空')
    if (input.participants.length < MEETING_ROOM_MIN_MEMBERS || input.participants.length > MEETING_ROOM_MAX_MEMBERS) {
      throw new Error(`参会人数需要 ${MEETING_ROOM_MIN_MEMBERS} 到 ${MEETING_ROOM_MAX_MEMBERS} 位`)
    }
    const seen = new Set<string>()
    const participants: MeetingParticipant[] = input.participants.map((item) => {
      const focus = item.focus?.trim()
      if (focus && focus.length > MEETING_FOCUS_MAX_CHARS) throw new Error(`关注点不能超过 ${MEETING_FOCUS_MAX_CHARS} 字`)
      if (seen.has(item.agentId)) throw new Error('参会成员不能重复')
      seen.add(item.agentId)
      this.assertMember(item.agentId)
      return { agentId: item.agentId, role: 'member', ...(focus ? { focus } : {}) }
    })
    const requested = input.kind === 'review' ? input.sources ?? [] : []
    if (input.kind === 'review' && !requested.length) throw new Error('评审会需要选定要审的东西')

    const brief = input.brief?.trim()
      || container?.prompt?.trim()
      || this.deps.getIssueDescription?.(input.issueId)?.trim()
      || topic
    const workdir = container?.workdir ?? ''
    // 材料与文档先落到会议自己的目录，索引里第一次出现这场会就是完整的：中途被强杀只留下下次启动回收的孤儿文件
    const id = store.newMeetingId()
    const memberIds = participants.map((item) => item.agentId)
    this.creating.add(input.issueId)
    try {
      const scratch = store.scratchDir(id)
      fs.mkdirSync(scratch, { recursive: true })
      const material = input.kind === 'review'
        ? await snapshotSources({ scratchDir: scratch, workdir, sources: requested, loadMeeting: (otherId) => this.meetingExport(otherId) })
        : undefined
      const doc = createDoc(id, topic, now(), material?.original)
      store.saveDoc(doc)
      const section = initialSection(input.kind, material?.sources ?? [])
      const room: MeetingRoom = {
        kind: input.kind,
        step: stepOf(section),
        section,
        lapsLeft: 0,
        seats: createSeats(memberIds),
        parallel: isParallelSection(section),
        questions: [],
        sources: material?.sources ?? [],
        ...(input.kind === 'review' && input.worry?.trim() ? { worry: input.worry.trim() } : {}),
        ...(material ? { target: material.target } : {}),
        docRevision: doc.revision,
        docTitle: doc.title,
        counts: countEntries(doc, memberIds, this.countArea(input.kind, material?.target)),
        ...(workdir ? {} : { scratchDir: scratch })
      }
      const ownsIssue = !!container && !!this.deps.isFreshIssue?.(input.issueId)
      const meeting = store.create({ issueId: input.issueId, topic, brief, participants }, {
        id,
        flow: MEETING_ROOM_FLOW,
        room,
        round: 1,
        workdir,
        containerTaskId: container?.id,
        ownsIssue,
        activeMs: 0,
        executionEpoch: 0
      })
      if (ownsIssue && container && this.deps.taskStore) {
        const updated = this.deps.taskStore.update(container.id, { meetingId: meeting.id, meetingTaskRole: 'container', parked: true, trigger: 'meeting' })
        if (updated) this.deps.onTaskUpdated?.(updated)
      }
      return this.deps.save(meeting.id, {})!
    } catch (error) {
      try {
        if (!store.delete(id)) store.discardRoom(id)
      } catch (cleanup) { console.error('[Meeting] failed creation cleanup', cleanup) }
      throw error
    } finally {
      this.creating.delete(input.issueId)
    }
  }

  async exportDoc(id: string, target: MeetingExportTarget): Promise<MeetingExportResult> {
    const meeting = this.deps.store.get(id)
    const doc = meeting && isRoomMeeting(meeting) ? this.deps.store.getDoc(id) : null
    if (!meeting || !doc) return { ok: false, error: '这场会没有共用文档' }
    if (target === 'project' && !meeting.workdir) return { ok: false, error: '这场会没有工作区，请另存为文件' }
    if (!this.deps.showSaveDialog) return { ok: false, error: '当前环境无法弹出保存框' }
    try {
      const fileName = `${safeFileName(doc.title)}.md`
      const chosen = await this.deps.showSaveDialog(target === 'project' ? path.join(meeting.workdir!, fileName) : fileName)
      if (!chosen) return { ok: false, cancelled: true }
      await this.deps.writeFile(chosen, this.exportText(meeting, doc))
      return { ok: true, path: chosen }
    } catch (error) {
      return { ok: false, error: `导出失败：${errorText(error)}` }
    }
  }

  /** 结束时把导出稿作为一条会议记录镜像到 Issue 评论；失败标待补，绝不回退结束状态 */
  publishRecord(meetingId: string) {
    const meeting = this.deps.store.get(meetingId)
    if (!meeting || !isRoomMeeting(meeting) || !this.deps.addIssueComment) return
    try {
      const doc = this.deps.store.getDoc(meetingId)
      if (!doc) return
      const markdown = this.exportText(meeting, doc)
      const recordId = `record_${meetingId}_${createHash('sha256').update(markdown).digest('hex').slice(0, 16)}`
      this.deps.addIssueComment(meeting.issueId, `【会议记录】\n\n${markdown.slice(0, 40_000)}`, 'meeting', meetingId, recordId)
      if (meeting.pendingMinutesPublish) this.deps.save(meetingId, { pendingMinutesPublish: undefined })
    } catch (error) {
      console.error('[Meeting] record publication failed; deferred to recovery', error)
      try {
        this.deps.save(meetingId, { pendingMinutesPublish: '会议记录' })
      } catch (markError) {
        console.error('[Meeting] could not persist pendingMinutesPublish marker', markError)
      }
    }
  }

  assertMember(agentId: string): AgentLike {
    const agent = this.deps.getAgents().find((candidate) => candidate.id === agentId)
    if (!agent) throw new Error(`会议成员不存在: ${agentId}`)
    if (isSystemAgent(agent)) throw new Error(`系统内置 Agent 不能参加会议: ${agent.name}`)
    if (!backendHas(agent.backend, 'resumable')) throw new Error('DeepSeek Harness 不支持会议续聊')
    return agent
  }

  private forIssue(issueId: string) {
    return this.deps.store.list().find((meeting) => meeting.issueId === issueId) ?? null
  }

  private countArea(kind: MeetingRoom['kind'], target: MeetingRoom['target']) {
    return kind === 'idea' ? undefined : target === 'document' ? 'doc' as const : 'issue' as const
  }

  private meetingExport(meetingId: string): { title: string; markdown: string } | null {
    const meeting = this.deps.store.get(meetingId)
    const doc = meeting && isRoomMeeting(meeting) ? this.deps.store.getDoc(meetingId) : null
    const memberIds = meeting?.participants.map((item) => item.agentId) ?? []
    if (!meeting || !doc || !doc.entries.some((entry) => resolveEntry(doc, entry, memberIds).status !== 'removed')) return null
    return { title: doc.title, markdown: this.exportText(meeting, doc) }
  }

  private exportText(meeting: Meeting, doc: MeetingDoc): string {
    return exportMarkdown({
      doc,
      kind: meeting.room!.kind,
      target: meeting.room!.target,
      topic: meeting.topic,
      memberIds: meeting.participants.map((item) => item.agentId),
      nameOf: (agentId) => this.deps.agentName(agentId)
    })
  }

  /** 进度统计跟着文档走：只在对不上时写一次 */
  syncStats(id: string) {
    const meeting = this.deps.store.get(id)
    const doc = this.deps.store.getDoc(id)
    if (!meeting?.room || !doc) return
    const counts = countEntries(doc, meeting.participants.map((item) => item.agentId), this.countArea(meeting.room.kind, meeting.room.target))
    if (doc.revision !== meeting.room.docRevision || doc.title !== meeting.room.docTitle || JSON.stringify(counts) !== JSON.stringify(meeting.room.counts)) this.syncDoc(id, doc)
  }

  syncDoc(id: string, doc: MeetingDoc) {
    const meeting = this.deps.store.get(id)
    if (!meeting?.room) return
    const memberIds = meeting.participants.map((item) => item.agentId)
    this.deps.patchRoom(id, {
      docRevision: doc.revision,
      docTitle: doc.title,
      counts: countEntries(doc, memberIds, this.countArea(meeting.room.kind, meeting.room.target))
    })
  }
}
