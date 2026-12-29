import type { PermissionDecision, PermissionOption } from '../../../shared/permission-protocol'
import { matchesPermissionDecision } from '../../../shared/permission-protocol'
import { isJsonObject, jsonObject, jsonString, type JsonObject } from '../cli-common'
import { type CodexRpcConnection, type CodexRpcId, isCodexRpcId } from '../codex-rpc'
import { bindPermissionConnection, selectPublishedOption } from '../permission-connection'
import type { BackendSessionEvents } from '../types'

const COMMAND = 'item/commandExecution/requestApproval'
const FILE = 'item/fileChange/requestApproval'
const PERMISSIONS = 'item/permissions/requestApproval'
const QUESTION = 'item/tool/requestUserInput'
const MAX_PENDING = 16
const MAX_REQUEST_IDS = 4096
const MAX_FILE_ITEMS = 128
const MAX_QUESTIONS = 12
const MAX_DETAILS = 4000

interface Offer {
  toolName: string
  input: string
  options: PermissionOption[]
  reply: (decision: PermissionDecision) => unknown
}

const once: PermissionOption = { optionId: 'accept', name: '仅允许本次', response: { decision: 'allow', scope: 'once' } }
const deny: PermissionDecision = { decision: 'deny' }

function questionOffer(params: JsonObject): Offer | undefined {
  if (!Array.isArray(params.questions) || !params.questions.length || params.questions.length > MAX_QUESTIONS) return
  const questions: Array<{ id: string; prompt: string; choices?: string[] }> = []
  for (const question of params.questions) {
    const { id, question: prompt, isSecret, isOther, options } = jsonObject(question)
    if (isSecret !== false && isSecret != null) return
    if (typeof id !== 'string' || !id.trim() || id.length > 128 || ['__proto__', 'constructor', 'prototype'].includes(id)
      || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2000 || questions.some(q => q.id === id)) return
    const choices = Array.isArray(options) ? options.map(option => jsonString(jsonObject(option).label)) : []
    if (choices.length > 24 || choices.some(choice => !choice.trim() || choice.length > 256)) return
    questions.push({ id, prompt, ...(choices.length && isOther !== true ? { choices } : {}) })
  }
  const options: PermissionOption[] = [{
    optionId: 'answer', name: '回答问题', response: { decision: 'answer' }, capability: { decision: 'answer', questions }
  }]
  return {
    toolName: 'AskUserQuestion',
    input: questions.map(q => q.prompt).join('\n').slice(0, 4000),
    options,
    reply: decision => ({
      answers: decision.decision === 'answer' && matchesPermissionDecision(options, decision)
        ? Object.fromEntries(questions.map(q => [q.id, { answers: [decision.answers[q.id]] }]))
        : {}
    })
  }
}

function oneShot(toolName: string, input: string, canOffer: boolean, reject: 'decline' | 'cancel'): Offer {
  const options = canOffer && input.length <= MAX_DETAILS ? [{ ...once, response: { ...once.response } }] : []
  return {
    toolName, input: input.slice(0, MAX_DETAILS), options,
    reply: decision => ({ decision: selectPublishedOption(options, decision) ? 'accept' : reject })
  }
}

function offerFor(method: string, params: JsonObject, files?: string | null): Offer | undefined {
  switch (method) {
    case COMMAND: {
      const choices = params.availableDecisions
      if (choices != null && !Array.isArray(choices)) return
      const decline = !choices || choices.includes('decline')
      if (!decline && !choices.includes('cancel')) return
      const input = JSON.stringify({ command: params.command, cwd: params.cwd, network: params.networkApprovalContext,
        additionalPermissions: params.additionalPermissions })
      const scoped = !!jsonString(params.command).trim() || !!jsonString(jsonObject(params.networkApprovalContext).host).trim()
      return oneShot('Shell', input, scoped && (!choices || choices.includes('accept')), decline ? 'decline' : 'cancel')
    }
    case FILE: {
      const input = JSON.stringify({ grantRoot: params.grantRoot, cwd: params.cwd, itemId: params.itemId, files })
      const id = jsonString(params.itemId)
      return oneShot('FileChange', input, !!id.trim() && id.length <= 256 && files !== null, 'decline')
    }
    case PERMISSIONS: {
      if (!isJsonObject(params.permissions)) return
      const input = JSON.stringify({ permissions: params.permissions, cwd: params.cwd, environmentId: params.environmentId })
      const options = input.length <= MAX_DETAILS ? [{ ...once, response: { ...once.response } }] : []
      return {
        toolName: 'Permissions', input: input.slice(0, MAX_DETAILS), options,
        reply: decision => ({ permissions: selectPublishedOption(options, decision) ? params.permissions : {}, scope: 'turn' })
      }
    }
    case QUESTION:
      return questionOffer(params)
    default:
      return undefined
  }
}

interface Outstanding {
  timer: NodeJS.Timeout
}

export class CodexApprovals {
  private readonly gate
  private readonly pending = new Map<CodexRpcId, Outstanding>()
  private readonly seen = new Map<CodexRpcId, string>()
  private readonly files = new Map<string, string | null>()

  constructor(private readonly rpc: CodexRpcConnection, private readonly timeoutMs = 5 * 60_000) {
    this.gate = bindPermissionConnection(rpc)
    rpc.wireSignal.addEventListener('abort', () => {
      this.clear()
      this.gate.close()
    }, { once: true })
  }

  clear(): void {
    for (const id of this.pending.keys()) this.withdraw(id)
    this.files.clear()
  }

  notice(method: string, params: JsonObject, turnId?: string): void {
    if (method === 'serverRequest/resolved') {
      const id = params.requestId
      if (turnId && isCodexRpcId(id) && this.seen.get(id) === turnId
        && (params.turnId === undefined || params.turnId === turnId)) this.withdraw(id)
      return
    }
    const item = jsonObject(params.item)
    if (method === 'item/completed') {
      this.files.delete(jsonString(item.id))
      return
    }
    const id = method === 'item/fileChange/patchUpdated' ? params.itemId : item.id
    const changes = method === 'item/fileChange/patchUpdated' ? params.changes : item.changes
    if ((method === 'item/started' || method === 'item/fileChange/patchUpdated')
      && typeof id === 'string' && id.length <= 256 && Array.isArray(changes)) {
      if (!this.files.has(id) && this.files.size >= MAX_FILE_ITEMS) throw new Error('Codex RPC 文件审批条目达到上限')
      const paths = changes.slice(0, 32).map(change => jsonString(jsonObject(change).path))
      const display = paths.join('\n')
      this.files.set(id, changes.length > paths.length || paths.some(path => !path) || display.length > 3000 ? null : display)
    }
  }

  request(method: string, params: JsonObject, id: CodexRpcId, events?: BackendSessionEvents, turnId?: string): void {
    if (!this.rpc.canWrite) return
    const owner = this.seen.get(id)
    const previous = this.pending.get(id)
    if (!turnId || params.turnId !== turnId) {
      if (previous) throw new Error('Codex RPC 审批 ID 的回合归属冲突')
      if (owner === undefined) this.rpc.rejectRequest(id, -32602)
      return
    }
    if (owner !== undefined && owner !== turnId) throw new Error('Codex RPC 跨回合复用了审批 ID')
    if (owner !== undefined && !previous) return
    if (owner === undefined && this.seen.size >= MAX_REQUEST_IDS) throw new Error('Codex RPC 审批 ID 达到上限')
    this.seen.set(id, turnId)
    this.withdraw(id)
    const offer = offerFor(method, params, this.files.get(jsonString(params.itemId)))
    if (!offer) {
      if (method === QUESTION) this.rpc.reply(id, { answers: {} })
      else this.rpc.rejectRequest(id, -32601)
      return
    }
    if (!offer.options.length || !events?.onPermission || this.pending.size >= MAX_PENDING) {
      this.rpc.reply(id, offer.reply(deny))
      return
    }
    const slot = this.gate.acquire(id)
    const lifetime = new AbortController()
    const connectionSignal = AbortSignal.any([slot.requestSignal, lifetime.signal])
    const complete = (decision: PermissionDecision) => {
      if (this.pending.get(id) !== outstanding || connectionSignal.aborted) return
      this.pending.delete(id)
      clearTimeout(outstanding.timer)
      try {
        if (this.rpc.canWrite) slot.reply(() => this.rpc.reply(id, offer.reply(decision)))
      } catch {
        void this.rpc.close('Codex RPC 审批回包失败').catch(() => {})
      } finally {
        lifetime.abort('permission request settled')
      }
    }
    const outstanding = { timer: setTimeout(() => complete(deny), this.timeoutMs) }
    this.pending.set(id, outstanding)
    void Promise.resolve().then(() => {
      if (connectionSignal.aborted) return deny
      return events.onPermission!({
        connectionId: this.gate.connectionId, connectionSignal, requestId: id,
        toolName: offer.toolName, reason: jsonString(params.reason, offer.toolName).slice(0, 600),
        riskLevel: 'unknown', input: offer.input, options: offer.options
      })
    }).then(complete, () => complete(deny))
  }

  private withdraw(id: CodexRpcId): void {
    const pending = this.pending.get(id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pending.delete(id)
    this.gate.revoke(id)
  }
}
