import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { IpcResult } from '../shared/contracts'
import type { RelayReviewApi, RelayReviewModel, RelayReviewScope } from '../shared/relay-review'
import { isSubordinateActiveForLeader } from '../shared/team-evolution'
import { isSystemAgent } from '../shared/triage'
import type { Agent } from './agents'
import type { LlmChatMessage } from './llm-client'
import type { ApiPreset } from './presets'
import type { RelayArchive } from './relay-archive'
import { reviewText, reviewWorkspace, stageContext, SYSTEM_MESSAGE } from './relay-discussion/context'
import { endpointBase, requestText } from './relay-discussion/transport'

interface ResolvedReview {
  archive: RelayArchive
  agents: readonly Agent[]
  presets: readonly ApiPreset[]
  outbound: boolean
  policyRevision: string
}

interface RelayDiscussionPorts {
  resolve(taskId: string): ResolvedReview
  promote(id: string, scope: RelayReviewScope, instruction: string): Promise<IpcResult>
}

const MAX_ENTRIES = 16
const MAX_ROUNDS = 4
const MAX_QUESTION = 4000
const MAX_ANSWER = 4000
const MAX_MESSAGES = 24_000
const MAX_INSTRUCTION = 4000
const PREVIEW_TTL = 5 * 60_000
const ANSWER_TTL = 15 * 60_000
const TIMEOUT = 30_000
const STALE = '主任务、阶段、接收方或外发授权已变化，请重新预览。'
const failure = (error: string) => ({ ok: false as const, error })

interface Entry {
  id: string
  thread: string
  previousId?: string
  scope: RelayReviewScope
  recipient: RelayReviewModel
  binding: string
  messages: LlmChatMessage[]
  round: number
  state: 'preview' | 'sending' | 'complete'
  expiresAt: number
  timer?: ReturnType<typeof setTimeout>
  controller?: AbortController
  answer?: string
  continued?: boolean
  promoted?: boolean
}

/** Per-window, in-memory side conversation. The only write boundary is the
 * explicitly confirmed promotion callback, whose host owns the transaction. */
export class RelayDiscussion implements Pick<RelayReviewApi, 'preview' | 'ask' | 'close' | 'promote'> {
  private readonly entries = new Map<string, Entry>()
  private readonly revisionKey = randomBytes(32)

  constructor(private readonly ports: RelayDiscussionPorts,
    private readonly options: { fetch?: typeof fetch; timeoutMs?: number } = {}) {}

  models(taskId: string): RelayReviewModel[] {
    try {
      return this.resolve(taskId)?.recipients.map(recipient => recipient.model) ?? []
    } catch {
      return []
    }
  }

  preview: RelayReviewApi['preview'] = async input => {
    if (typeof input?.question !== 'string' || !input.question.trim() || input.question.length > MAX_QUESTION) {
      return failure('请输入有效的咨询问题，最多 4000 字符。')
    }
    try {
      const live = this.observe(input.taskId, input.stageTaskId, input.agentId, input.revision)
      if (!live) return failure(STALE)
      const previous = input.previousId === undefined ? undefined : this.entry(input.previousId)
      if (input.previousId !== undefined && (!previous || previous.state !== 'complete' || previous.continued
        || previous.binding !== live.binding || previous.round >= MAX_ROUNDS)) {
        return failure('原咨询不可续聊，请新建咨询。')
      }
      const question = live.clean(input.question, MAX_QUESTION)
      if (!question) return failure('咨询问题为空。')
      const messages: LlmChatMessage[] = previous ? [
        ...previous.messages,
        { role: 'assistant', content: live.clean(previous.answer!, MAX_ANSWER) },
        { role: 'user', content: question }
      ] : [
        { role: 'system', content: SYSTEM_MESSAGE },
        { role: 'user', content: JSON.stringify({ 所选阶段资料: live.context, 本轮问题: question }, null, 2) }
      ]
      if (messages.reduce((total, message) => total + message.content.length, 0) > MAX_MESSAGES) {
        return failure('咨询上下文已达上限，请新建咨询。')
      }
      if (this.entries.size >= MAX_ENTRIES) return failure('当前窗口的咨询已达上限，请先关闭部分咨询。')
      const id = randomUUID()
      const entry: Entry = {
        id, thread: previous?.thread ?? id, previousId: previous?.id, scope: live.scope,
        recipient: live.recipient.model, binding: live.binding, messages,
        round: (previous?.round ?? 0) + 1, state: 'preview', expiresAt: 0
      }
      this.entries.set(id, entry)
      this.expire(entry, PREVIEW_TTL)
      return { ok: true, value: structuredClone({ id, scope: entry.scope, recipient: entry.recipient, messages }) }
    } catch {
      return failure('无法生成咨询预览。')
    }
  }

  ask: RelayReviewApi['ask'] = async input => {
    if (input?.confirmed !== true) return failure('请先确认咨询外发。')
    const entry = this.entry(input.id)
    if (!entry || entry.state !== 'preview') return failure('咨询预览已失效或已发送。')

    try {
      const live = this.revalidate(entry)
      if (!live) return this.reject(entry, STALE)
      if (live.outbound !== true) return this.reject(entry, '当前工作区未启用咨询外发。')
      const previous = entry.previousId ? this.entry(entry.previousId) : undefined
      if (entry.previousId && (!previous || previous.state !== 'complete' || previous.continued)) {
        return this.reject(entry, '原咨询已关闭或已用于续聊。')
      }
      // Claim both before the first await. Each preview and continuation is single-use.
      if (previous) previous.continued = true
      entry.state = 'sending'
      const controller = new AbortController()
      entry.controller = controller
      this.expire(entry, this.options.timeoutMs ?? TIMEOUT)
      let stop!: () => void
      const cancelled = new Promise<never>((_, reject) => {
        stop = () => reject(new Error())
        controller.signal.addEventListener('abort', stop, { once: true })
      })
      let answer: string
      try {
        answer = await Promise.race([cancelled, requestText(live.recipient.preset, live.recipient.base,
          entry.recipient.model, entry.messages, controller.signal, this.options.fetch)])
      } finally {
        controller.signal.removeEventListener('abort', stop)
      }
      if (this.entry(entry.id) !== entry) return failure('咨询已取消或超时。')
      const checked = this.revalidate(entry)
      if (!checked?.outbound) return this.reject(entry, STALE)
      const text = checked.clean(answer, MAX_ANSWER)
      if (!text) return this.reject(entry, '接收方未返回文本。')
      entry.controller = undefined
      entry.answer = text
      entry.state = 'complete'
      this.expire(entry, ANSWER_TTL)
      return { ok: true, value: { answer: text } }
    } catch {
      const cancelled = !this.entry(entry.id)
      return this.reject(entry, cancelled ? '咨询已取消或超时。' : '咨询请求失败。')
    }
  }

  close: RelayReviewApi['close'] = async id => {
    const entry = this.entry(id)
    if (entry && entry.state !== 'complete') {
      this.remove(entry)
    } else if (entry) {
      for (const other of this.entries.values()) {
        if (other.thread === entry.thread) this.remove(other)
      }
    }
    return { ok: true, value: undefined }
  }

  promote: RelayReviewApi['promote'] = async input => {
    if (input?.confirmed !== true || typeof input.instruction !== 'string' || !input.instruction.trim()
      || input.instruction.length > MAX_INSTRUCTION) return failure('请确认并填写有效的施工指令。')
    const entry = this.entry(input.id)
    if (!entry || entry.state !== 'complete' || entry.promoted) return failure('仅可将已完成的咨询转为施工指令。')
    try {
      const live = this.revalidate(entry)
      if (!live?.outbound) return this.reject(entry, STALE)
      entry.promoted = true
      const result = await this.ports.promote(entry.id, { ...entry.scope }, input.instruction)
      // Only a definite rejection permits a retry. A lost acknowledgement stays claimed.
      if (!result.ok) entry.promoted = false
      if (!result.ok) return failure(result.error ? live.clean(result.error, 400) : '施工指令未被接受。')
      return { ok: true, value: undefined, ...(result.warning ? { warning: live.clean(result.warning, 400) } : {}) }
    } catch {
      return failure('无法提交施工指令。')
    }
  }

  dispose(): void {
    for (const entry of this.entries.values()) this.remove(entry)
  }

  private entry(id: string) {
    const entry = this.entries.get(id)
    if (entry && Date.now() >= entry.expiresAt) {
      this.remove(entry)
      return
    }
    return entry
  }

  private expire(entry: Entry, ms: number) {
    clearTimeout(entry.timer)
    entry.expiresAt = Date.now() + ms
    entry.timer = setTimeout(() => this.remove(entry), ms)
    if (entry.state !== 'sending') entry.timer.unref()
  }

  private remove(entry: Entry) {
    if (this.entries.get(entry.id) !== entry) return
    this.entries.delete(entry.id)
    if (entry.state === 'sending' && entry.previousId) {
      const previous = this.entries.get(entry.previousId)
      if (previous) previous.continued = false
    }
    clearTimeout(entry.timer)
    entry.controller?.abort()
  }

  private reject(entry: Entry, error: string) {
    this.remove(entry)
    return failure(error)
  }

  private digest(value: unknown) {
    return createHmac('sha256', this.revisionKey).update(JSON.stringify(value)).digest('hex')
  }

  private resolve(taskId: string) {
    const resolved = this.ports.resolve(taskId)
    const current = resolved.archive.chain.at(-1)
    if (!current?.issueId || current.id !== taskId || current.issueId !== resolved.archive.snapshot.issueId
      || resolved.archive.progress.rootTaskId !== resolved.archive.chain[0]?.id) return
    const workspace = reviewWorkspace(current)
    const agents = new Map(resolved.agents.map(agent => [agent.id, agent]))
    const presets = new Map(resolved.presets.map(preset => [preset.id, preset]))
    const secrets = [...new Set(resolved.presets.map(preset => preset.apiKey))].sort((a, b) => b.length - a.length)
    const localPaths = [current.workdir, current.worktree?.repoDir, current.worktree?.path].filter(
      (path): path is string => !!path && path.length > 3
    )
    const redactions = [...secrets, ...localPaths.flatMap(path => [path, path.replaceAll('\\', '/')])]
    const clean = (text: string, limit: number) => reviewText(text, redactions, limit)
    const owner = current.agentId ? agents.get(current.agentId) : undefined
    const eligible = (agent: Agent | undefined): agent is Agent =>
      !!agent && !isSystemAgent(agent) && isSubordinateActiveForLeader(undefined, agent, workspace)
    const validOwner = (agent: Agent) => {
      if (!agent.derivedFrom) return !agent.ownerLeaderId
      const source = agents.get(agent.derivedFrom)
      const leader = agent.ownerLeaderId ? agents.get(agent.ownerLeaderId) : undefined
      return eligible(source) && !source.derivedFrom && eligible(leader) && leader.id !== agent.id
    }
    if (!eligible(owner) || !validOwner(owner)) return { ...resolved, current, workspace, clean, recipients: [] }
    const recipients = []
    for (const id of new Set([owner.id, ...(owner.consultants ?? [])])) {
      const agent = agents.get(id)
      if (!eligible(agent) || !validOwner(agent)
        || (agent !== owner && (agent.derivedFrom ? agent.ownerLeaderId !== owner.id : owner.mutedPrototypes?.includes(id)))) continue
      const name = agent.model?.trim()
      const preset = agent.presetId ? presets.get(agent.presetId) : undefined
      if (!name || name.length > 256 || /[\s\u0000-\u001f\u007f]/.test(name)
        || !preset?.apiKey.trim() || /[^\x21-\x7e]/.test(preset.apiKey)) continue
      const base = endpointBase(preset.baseURL)
      if (!base || secrets.some(secret => secret && (name === secret || (secret.length >= 8 &&
        (name.includes(secret) || base.href.includes(secret)))))) continue
      // CLI-backed agents can only appear through an independently configured
      // text API. No persona, tools or CLI/session fallback is used.
      const model: RelayReviewModel = {
        agentId: id, label: clean(agent.name, 120) || '咨询模型', model: name, origin: base.origin,
        revision: this.digest([agent, preset, base.href])
      }
      recipients.push({ model, preset, base })
    }
    return { ...resolved, current, workspace, clean, recipients }
  }

  private observe(taskId: string, stageTaskId: string, agentId: string, revision: string) {
    const live = this.resolve(taskId)
    const recipient = live?.recipients.find(item => item.model.agentId === agentId && item.model.revision === revision)
    if (!live || !recipient) return
    const { current, archive, workspace, clean, outbound, policyRevision } = live
    if (typeof policyRevision !== 'string') return
    const context = stageContext(archive, stageTaskId, workspace, clean)
    if (!context) return
    const scope: RelayReviewScope = {
      taskId, stageTaskId, runId: current.runId ?? null, requestSpanId: current.requestSpanId ?? null,
      workVersion: current.workVersion ?? null, requirementVersion: archive.progress.requirementVersion,
      planVersion: archive.progress.planVersion
    }
    const binding = this.digest([scope, current.issueId, archive.progress.rootTaskId, workspace, current.workdir,
      current.agentId, current.backend, current.segmentId, current.parked, current.dispatchHold,
      current.executionOwner?.token, current.executionOwner?.instance, current.executionOwner?.pid,
      current.relayControl, archive.progress.stageTaskId, policyRevision, outbound === true, recipient.model.revision, context])
    return { recipient, scope, binding, context, clean, outbound }
  }

  private revalidate(entry: Entry) {
    const live = this.observe(entry.scope.taskId, entry.scope.stageTaskId, entry.recipient.agentId, entry.recipient.revision)
    return live?.binding === entry.binding ? live : undefined
  }
}
