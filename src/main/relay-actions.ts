import { createHash, randomUUID } from 'node:crypto'
import type { RelayAction } from '../shared/relay-live'
import type { Task } from '../shared/types'
import type { TaskStore, TaskTransaction } from './store'
import type { RunClaim } from './execution/identity'
import { isAgentDeckMcpToolName } from './mcp-delegation-server/tool-names'

/** The store transaction is the serialization point, including across processes. */
export type RelayActionStore = Pick<TaskStore, 'get' | 'list' | 'transaction'>
export type RelayActionKind = 'publish' | 'push' | 'message' | 'migration' | 'external_write'

export interface RelayActionKey {
  /** Stable business identity; individual attempts add a random suffix. */
  id: string
  kind: RelayActionKind
  scope: string
  target: string
  /** A truncated observation cannot safely identify a particular input. */
  partial: boolean
}

export interface RelayActionInput {
  kind: RelayActionKind
  scope: unknown
  target: unknown
  input: unknown
}

export type RelayActionVerification =
  | { outcome: 'confirmed'; receipt: string }
  | { outcome: 'not_executed'; receipt?: string }
  | { outcome: 'unknown' }

export type RelayActionLookup =
  | { state: 'available' }
  | { state: 'confirmed'; action: RelayAction }
  | { state: 'unresolved'; action: RelayAction }
  | { state: 'ambiguous'; action: RelayAction }
  | { state: 'missing_lineage' }

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const hashValue = (value: unknown) => `sha256:${digest(stable(value))}`
const attemptPrefix = (key: RelayActionKey) => `${key.id}:`
const localAttempts = new Set<string>()

function validKey(key: RelayActionKey): boolean {
  return /^(publish|push|message|migration|external_write)$/.test(key.kind)
    && /^relay:(?:v1|partial):[a-f0-9]{64}$/.test(key.id)
    && /^sha256:[a-f0-9]{64}$/.test(key.scope) && /^sha256:[a-f0-9]{64}$/.test(key.target)
    && key.partial === key.id.startsWith('relay:partial:')
}

// Authentication and transport identifiers are not business input. Keep them
// out of the digest as well, so a credential rotation does not create a new
// identity. No original value, target, command or receipt is persisted.
const omittedKeys = new Set([
  'authorization', 'proxyauthorization', 'cookie', 'setcookie', 'password', 'passwd', 'secret',
  'clientsecret', 'apikey', 'accesskey', 'privatekey', 'token', 'accesstoken', 'refreshtoken',
  'bearertoken', 'sessiontoken', 'xapikey', 'xauthtoken', 'xaccesstoken', 'awssecretaccesskey',
  'credentials', 'credential', 'requestid', 'toolcallid', 'toolid', 'callid'
])

function stable(value: unknown): string {
  const visited = new Set<object>()
  const normalize = (item: unknown): unknown => {
    if (typeof item === 'string') {
      return item
        .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[auth]@')
        .replace(/([?&](?:access_token|token|api_key|apikey|password)=)[^&#\s]+/gi, '$1[auth]')
        .replace(/(--(?:access-token|token|api-key|password|secret)(?:=|\s+))[^\s]+/gi, '$1[auth]')
        .replace(/(authorization\s*:\s*(?:bearer|basic)\s+)[^\s"']+/gi, '$1[auth]')
    }
    if (item === null || typeof item === 'boolean' || typeof item === 'number') return item
    if (typeof item !== 'object') return null
    if (visited.has(item)) return '[circular]'
    visited.add(item)
    let result: unknown
    if (Array.isArray(item)) result = item.map(normalize)
    else {
      const object: Record<string, unknown> = {}
      for (const key of Object.keys(item as Record<string, unknown>).sort()) {
        if (omittedKeys.has(key.toLowerCase().replace(/[^a-z0-9]/g, ''))) continue
        object[key] = normalize((item as Record<string, unknown>)[key])
      }
      result = object
    }
    visited.delete(item)
    return result
  }
  return JSON.stringify(normalize(value))
}

export function createRelayActionKey(input: RelayActionInput, partial = false): RelayActionKey {
  const scope = hashValue(input.scope)
  const target = hashValue(input.target)
  const id = `relay:${partial ? 'partial' : 'v1'}:${digest(stable([input.kind, scope, target, input.input]))}`
  return { id, kind: input.kind, scope, target, partial }
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function parseInput(input: unknown): unknown {
  if (typeof input !== 'string') return input
  const text = input.trim()
  if (!text || !/^[\[{]/.test(text)) return input
  try { return JSON.parse(text) as unknown } catch { return input }
}

function selectFields(object: Record<string, unknown> | undefined, keys: string[]): unknown {
  if (!object) return null
  const selected: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(object)) {
    if (keys.includes(name.toLowerCase().replace(/[^a-z0-9]/g, '')) && value !== undefined) selected[name.toLowerCase()] = value
  }
  return Object.keys(selected).length ? selected : null
}

function shellSegments(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote = ''
  let escaped = false
  for (const char of command) {
    if (escaped) { current += char; escaped = false; continue }
    if (char === '\\' && quote !== "'") { current += char; escaped = true; continue }
    if (quote) {
      current += char
      if (char === quote) quote = ''
    } else if (char === "'" || char === '"') {
      current += char
      quote = char
    } else if (';&|\n'.includes(char)) {
      segments.push(current.trim())
      current = ''
    } else current += char
  }
  segments.push(current.trim())
  return segments
}

function partialCommand(input: string): string {
  const match = /"(?:command|cmd)"\s*:\s*"((?:\\.|[^"\\])*)/i.exec(input)
  if (!match) return ''
  try { return JSON.parse(`"${match[1]}"`) as string } catch { return match[1] }
}

/** Conservative recognition of observable external writes, not a shell sandbox. */
export function classifyRelayTool(toolName: string, rawInput: unknown, observation = false): RelayActionKey | undefined {
  if (isAgentDeckMcpToolName(toolName)) return undefined
  const input = parseInput(rawInput)
  const object = objectValue(input)
  const name = toolName.toLowerCase().replace(/[^a-z0-9]+/g, '_')
  const shell = /^(bash|shell|terminal|exec|execute|exec_command|powershell|command)$/.test(name)
  const command = typeof input === 'string' ? (/^\s*\{/.test(input) ? partialCommand(input) : input)
    : typeof object?.command === 'string' ? object.command
      : typeof object?.cmd === 'string' ? object.cmd : ''
  const method = typeof object?.method === 'string' ? object.method.toUpperCase() : ''
  const http = /(^|_)(http|fetch|request|curl)(_|$)/.test(name)
  let kind: RelayActionKind | undefined
  if (shell) {
    // Restrict recognition to commands at a shell boundary; an echo of a
    // command is local. This is deliberately not a general shell parser.
    const segments = shellSegments(command)
    if (segments.some(part => /^git\s+(?:(?:-C|-c|--git-dir|--work-tree)\s+\S+\s+|(?:--git-dir|--work-tree)=\S+\s+)*push\b/i.test(part))) kind = 'push'
    else if (segments.some(part => /^(?:(?:npm|pnpm|yarn)\s+(?:publish|deploy)|gh\s+release\s+(?:create|upload|edit)|(?:docker|podman)\s+push)\b/i.test(part))) kind = 'publish'
    else if (segments.some(part => /^(?:(?:npx\s+)?prisma\s+migrate\s+deploy|alembic\s+upgrade|flyway\s+migrate|rake\s+db:migrate)\b/i.test(part))) kind = 'migration'
    else if (segments.some(part => /^(?:curl\b.*(?:-X\s*(?:POST|PUT|PATCH|DELETE)\b|--request\s+(?:POST|PUT|PATCH|DELETE)\b|\s(?:-d|--data(?:-raw|-binary)?)(?:\s|=))|gh\s+api\b.*(?:-X\s*|--method\s+)(?:POST|PUT|PATCH|DELETE)\b)/i.test(part))) kind = 'external_write'
  } else if (http && /^(GET|HEAD|OPTIONS)$/.test(method)) return undefined
  else if (http && /^(POST|PUT|PATCH|DELETE)$/.test(method)) kind = 'external_write'
  else if (/(^|_)(send|post)(_|.*_)(message|email|mail|notification)(_|$)|(^|_)(send_message|post_message|send_email|send_mail)(_|$)/.test(name)) kind = 'message'
  else if (/(^|_)(publish|deploy)(_|$)|(^|_)release_(create|upload|publish|update)(_|$)|(^|_)(create|publish)_release(_|$)/.test(name)) kind = 'publish'
  else if (/(^|_)(git_)?push(_|$)/.test(name)) kind = 'push'
  else if (/(^|_)(migrate|migration)(_|$)/.test(name)) kind = 'migration'
  else if (/(github|gitlab|jira|slack|linear|notion|discord)/.test(name)
    && /(^|_)(create|update|delete|post|send|merge|close)(_|$)/.test(name)) kind = 'external_write'
  if (!kind) return undefined

  // CLI adapters sometimes expose only the first 200 characters. A partial
  // observation blocks the kind until resolved; it never aliases a full input.
  const scope = shell ? 'shell' : selectFields(object, ['scope', 'workspace', 'workspaceid', 'organization', 'org', 'project', 'projectid', 'repository', 'repo', 'environment'])
  const target = shell ? command : selectFields(object, ['target', 'url', 'host', 'destination', 'recipient', 'recipients', 'to', 'channel', 'channelid', 'database', 'repository', 'repo', 'branch'])
  const partial = rawInput === undefined || rawInput === null || rawInput === '' || (!shell && scope === null && target === null)
    || (observation && typeof rawInput === 'string' && (rawInput.length >= 200 || rawInput.endsWith('…')
      || (/^[\[{]/.test(rawInput.trim()) && typeof input === 'string')))
  // Shell adapters differ: approval may contain {command}, while the event
  // contains only that command. Their shared observable input is the command.
  return createRelayActionKey({ kind, scope, target, input: shell ? command : input }, partial)
}

/** Current top-level task, its explicit predecessors, and their descendants.
 * familyId alone is insufficient: an independent fork may share that value. */
function lineage(tasks: readonly Task[], taskId: string): { ids: Set<string>; complete: boolean } {
  const byId = new Map(tasks.map(task => [task.id, task]))
  let top = byId.get(taskId)
  const visited = new Set<string>()
  if (!top) return { ids: visited, complete: false }
  while (top.parentTaskId) {
    if (visited.has(top.id)) return { ids: visited, complete: false }
    visited.add(top.id)
    const parent = byId.get(top.parentTaskId)
    if (!parent) return { ids: visited, complete: false }
    top = parent
  }
  const ids = new Set<string>()
  const issueId = top.issueId
  while (top) {
    if (ids.has(top.id) || top.parentTaskId || (issueId && top.issueId && top.issueId !== issueId)) return { ids, complete: false }
    ids.add(top.id)
    if (!top.continuesFrom) break
    const previous = byId.get(top.continuesFrom)
    if (!previous) return { ids, complete: false }
    top = previous
  }
  let added = true
  while (added) {
    added = false
    for (const task of tasks) {
      if (task.parentTaskId && ids.has(task.parentTaskId) && !ids.has(task.id)) {
        ids.add(task.id)
        added = true
      }
    }
  }
  return { ids, complete: true }
}

export function actionsInLineage(tasks: readonly Task[], taskId: string): { actions: RelayAction[]; complete: boolean } {
  const family = lineage(tasks, taskId)
  const actions: RelayAction[] = []
  for (const task of tasks) {
    if (!family.ids.has(task.id) || task.relayActions === undefined) continue
    if (!Array.isArray(task.relayActions)) return { actions, complete: false }
    for (const action of task.relayActions) {
      if (!action || typeof action.id !== 'string' || typeof action.kind !== 'string' || typeof action.scope !== 'string'
        || typeof action.target !== 'string' || action.taskId !== task.id || typeof action.runId !== 'string'
        || !['inflight', 'unknown', 'confirmed', 'not_executed'].includes(action.state)) return { actions, complete: false }
      actions.push({ ...action })
    }
  }
  return {
    complete: family.complete,
    actions
  }
}

/** Read-only entry point for retry, transfer, retention and UI verification. */
export function listRelayActions(store: RelayActionStore, taskId: string): { actions: RelayAction[]; complete: boolean } {
  return actionsInLineage(store.list(), taskId)
}

function lookup(tasks: readonly Task[], taskId: string, key: RelayActionKey): RelayActionLookup {
  const family = actionsInLineage(tasks, taskId)
  if (!family.complete) return { state: 'missing_lineage' }
  // Older/foreign identities cannot establish that they represent different
  // inputs. Treat them conservatively until they can be reconciled.
  const opaque = (action: RelayAction) => !/^relay:v1:[a-f0-9]{64}(?::[a-f0-9-]+)?$/.test(action.id)
  const knownKind = (kind: string) => /^(publish|push|message|migration|external_write)$/.test(kind)
  const matches = family.actions.filter(action => (action.kind === key.kind || !knownKind(action.kind)) && (
    key.partial || opaque(action) || action.id === key.id || action.id.startsWith(attemptPrefix(key))
  ))
  const unresolved = matches.find(action => action.state === 'inflight' || action.state === 'unknown')
  if (unresolved) return { state: 'unresolved', action: unresolved }
  const ambiguous = matches.find(action => action.state === 'confirmed' && (key.partial || opaque(action)))
  if (ambiguous) return { state: 'ambiguous', action: ambiguous }
  const confirmed = matches.find(action => action.state === 'confirmed')
  return confirmed ? { state: 'confirmed', action: confirmed } : { state: 'available' }
}

export function findRelayAction(store: RelayActionStore, taskId: string, key: RelayActionKey): RelayActionLookup {
  return lookup(store.list(), taskId, key)
}

function current(task: Task | undefined, claim: RunClaim): boolean {
  if (!task || task.status !== 'running' || task.runId !== claim.runId) return false
  const a = task.executionOwner
  const b = claim.owner
  return !a || !b ? a === b : a.pid === b.pid && a.instance === b.instance && a.token === b.token
}

function newAttempt(claim: RunClaim, key: RelayActionKey, toolId?: string): RelayAction {
  return {
    id: `${key.id}:${randomUUID()}`, kind: key.kind, target: key.target, scope: key.scope,
    taskId: claim.taskId, runId: claim.runId, at: Date.now(), state: 'inflight',
    ...(toolId ? { toolId: hashValue(toolId) } : {})
  }
}

/** Atomically reserve the identity after approval and before allowing a write. */
export function reserveRelayAction(store: RelayActionStore, claim: RunClaim, key: RelayActionKey, expectedWorkVersion?: string | null):
  | { ok: true; action: RelayAction }
  | { ok: false; reason: RelayActionLookup['state'] | 'stale' | 'partial' | 'invalid' } {
  if (!validKey(key)) return { ok: false, reason: 'invalid' }
  if (key.partial) return { ok: false, reason: 'partial' }
  return store.transaction(tx => {
    const task = tx.get(claim.taskId)
    if (!current(task, claim) || task?.deliveryTransferToTaskId || task?.relayControl === 'stop' || task?.relayControl === 'pause'
      || (expectedWorkVersion !== undefined && (task?.workVersion ?? null) !== expectedWorkVersion)) {
      return { ok: false as const, reason: 'stale' as const }
    }
    const found = lookup(tx.list(), claim.taskId, key)
    if (found.state !== 'available') return { ok: false as const, reason: found.state }
    const action = newAttempt(claim, key)
    const updated = tx.update(claim.taskId, { relayActions: [...(task!.relayActions ?? []), action] }, {
      status: 'running', runId: claim.runId, executionOwner: claim.owner
    })
    return updated ? { ok: true as const, action } : { ok: false as const, reason: 'stale' as const }
  })
}

function changeAction(tx: TaskTransaction, ownerId: string, id: string, change: (action: RelayAction) => RelayAction | undefined): RelayAction | undefined {
  const owner = tx.get(ownerId)
  const index = owner?.relayActions?.findIndex(action => action.id === id) ?? -1
  if (!owner || index < 0 || !owner.relayActions) return undefined
  const changed = change(owner.relayActions[index])
  if (!changed) return undefined
  const actions = owner.relayActions.slice()
  actions[index] = changed
  return tx.update(ownerId, { relayActions: actions }) ? { ...changed } : undefined
}

/** Apply verified evidence to the exact attempt, even after a restart/transfer. */
export function verifyRelayAction(store: RelayActionStore, taskId: string, actionId: string, evidence: RelayActionVerification): RelayAction | undefined {
  return store.transaction(tx => verifyRelayAttempt(tx, taskId, actionId, evidence))
}

export function verifyRelayAttempt(tx: TaskTransaction, taskId: string, actionId: string, evidence: RelayActionVerification): RelayAction | undefined {
  if (evidence.outcome === 'unknown' || (evidence.outcome === 'confirmed' && !evidence.receipt?.trim())) return undefined
  // A local callback that has not returned can still commit after a check.
  // A remote not_executed check must likewise prove the attempt is terminal,
  // not merely that the effect is absent at the instant of the query.
  if (evidence.outcome === 'not_executed' && localAttempts.has(actionId)) return undefined
  {
    const family = actionsInLineage(tx.list(), taskId)
    if (!family.complete) return undefined
    const action = family.actions.find(entry => entry.id === actionId)
    if (!action) return undefined
    return changeAction(tx, action.taskId, action.id, previous => {
      if (previous.state !== 'inflight' && previous.state !== 'unknown') return undefined
      return { ...previous, state: evidence.outcome, ...(evidence.receipt ? { receipt: hashValue(evidence.receipt) } : {}) }
    })
  }
}

function markUnknown(store: RelayActionStore, action: RelayAction, claim?: RunClaim): void {
  store.transaction(tx => {
    if (claim && !current(tx.get(claim.taskId), claim)) return undefined
    return changeAction(tx, action.taskId, action.id, previous =>
      previous.state === 'inflight' ? { ...previous, state: 'unknown' } : undefined)
  })
}

/** Host-owned writes go through this wrapper; callback outcomes must come from
 * the target's own authoritative response/check, not a generic tool success. */
export async function executeRelayAction(store: RelayActionStore, options: {
  claim: RunClaim
  /** Supply the classified key to share identity with the tool-event bridge. */
  action: RelayActionInput | RelayActionKey
  authorize: (task: Task) => boolean | Promise<boolean>
  execute: () => Promise<RelayActionVerification>
  verify?: (action: RelayAction) => Promise<RelayActionVerification>
}): Promise<{ state: 'confirmed' | 'reused' | 'not_executed' | 'unknown' | 'blocked'; action?: RelayAction; reason?: string }> {
  const identified = (value: unknown) => value !== undefined && value !== null && (typeof value !== 'string' || !!value.trim())
  const key = 'id' in options.action ? options.action : createRelayActionKey(options.action)
  if (!validKey(key)) return { state: 'blocked', reason: 'invalid' }
  if (key.partial) return { state: 'blocked', reason: 'partial' }
  if (!identified(options.action.scope) || !identified(options.action.target)) return { state: 'blocked', reason: 'missing_scope_or_target' }
  for (;;) {
    const found = findRelayAction(store, options.claim.taskId, key)
    if (found.state === 'confirmed') return { state: 'reused', action: found.action }
    if (found.state === 'missing_lineage' || found.state === 'ambiguous') return { state: 'blocked', reason: found.state }
    if (found.state === 'unresolved') {
      if (!options.verify) return { state: 'blocked', action: found.action, reason: 'verification_required' }
      let evidence: RelayActionVerification
      try { evidence = await options.verify(found.action) } catch { evidence = { outcome: 'unknown' } }
      if (evidence.outcome === 'unknown' || !verifyRelayAction(store, options.claim.taskId, found.action.id, evidence)) {
        return { state: 'blocked', action: found.action, reason: 'verification_required' }
      }
      continue
    }
    break
  }
  const authorized = async (): Promise<{ workVersion: string | null } | undefined> => {
    const task = store.get(options.claim.taskId)
    if (!current(task, options.claim)) return undefined
    const workVersion = task!.workVersion ?? null
    let allowed: boolean
    try { allowed = await options.authorize(task!) } catch { return undefined }
    const latest = store.get(options.claim.taskId)
    return allowed && current(latest, options.claim) && (latest?.workVersion ?? null) === workVersion ? { workVersion } : undefined
  }
  const before = await authorized()
  if (!before) return { state: 'blocked', reason: 'unauthorized' }
  const reserved = reserveRelayAction(store, options.claim, key, before.workVersion)
  if (!reserved.ok) return { state: 'blocked', reason: reserved.reason }
  localAttempts.add(reserved.action.id)
  let result: RelayActionVerification
  let unauthorized = false
  try {
    const after = await authorized()
    if (!after || after.workVersion !== before.workVersion || !current(store.get(options.claim.taskId), options.claim)) {
      unauthorized = true
      result = { outcome: 'not_executed' }
    } else {
      try { result = await options.execute() } catch { result = { outcome: 'unknown' } }
    }
  } finally {
    localAttempts.delete(reserved.action.id)
  }
  if (unauthorized) {
    const action = verifyRelayAction(store, options.claim.taskId, reserved.action.id, result)
    return { state: 'blocked', action, reason: 'unauthorized' }
  }
  if (result.outcome === 'unknown' || (result.outcome === 'confirmed' && !result.receipt?.trim())) {
    markUnknown(store, reserved.action)
    return { state: 'unknown', action: { ...reserved.action, state: 'unknown' } }
  }
  const action = verifyRelayAction(store, options.claim.taskId, reserved.action.id, result)
  if (!action) return { state: 'blocked', reason: 'verification_race' }
  return { state: result.outcome, action }
}

/** An observed backend start may already be executing. Record it, including a
 * duplicate, without pretending the host was able to prevent its execution. */
function recordObservedStart(store: RelayActionStore, claim: RunClaim, key: RelayActionKey, toolId?: string, approvedId?: string): RelayAction | undefined {
  return store.transaction(tx => {
    const task = tx.get(claim.taskId)
    if (!current(task, claim)) return undefined
    const hashedToolId = toolId ? hashValue(toolId) : undefined
    const sameTool = hashedToolId && task!.relayActions?.find(action => action.runId === claim.runId && action.state === 'inflight'
      && action.toolId === hashedToolId && (action.id === key.id || action.id.startsWith(attemptPrefix(key))))
    if (sameTool) return { ...sameTool }
    if (approvedId) {
      const approved = changeAction(tx, claim.taskId, approvedId, action =>
        action.state === 'inflight' && !action.toolId ? { ...action, ...(hashedToolId ? { toolId: hashedToolId } : {}) } : undefined)
      if (approved) return approved
    }
    const action = newAttempt(claim, key, toolId)
    return tx.update(claim.taskId, { relayActions: [...(task!.relayActions ?? []), action] }, {
      status: 'running', runId: claim.runId, executionOwner: claim.owner
    }) ? action : undefined
  })
}

export function createRelayToolObserver(store: RelayActionStore, claim: RunClaim) {
  const approved = new Map<string, string>()
  const started = new Map<string, RelayAction>()
  const tracked = new Set<string>()
  const track = (action: RelayAction) => { tracked.add(action.id); localAttempts.add(action.id) }
  const untrack = (id: string) => { tracked.delete(id); localAttempts.delete(id) }
  return {
    approved(key: RelayActionKey, action: RelayAction) { approved.set(key.id, action.id); track(action) },
    dispose() {
      for (const id of tracked) localAttempts.delete(id)
      tracked.clear()
      approved.clear()
      started.clear()
    },
    observe(event: { kind: string; type?: string; text?: string; data?: unknown }) {
      if (event.kind !== 'tool') return
      const data = objectValue(event.data) ?? {}
      const phase = typeof data.phase === 'string' ? data.phase : typeof data.status === 'string' ? data.status : ''
      const rawId = data.toolId ?? data.toolCallId ?? data.callId
      const toolId = typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId) : undefined
      if (phase === 'started' || phase === 'running') {
        const name = event.text || (typeof data.name === 'string' ? data.name : '')
        const key = classifyRelayTool(name, data.args ?? data.input, true)
        if (!key) return
        const action = recordObservedStart(store, claim, key, toolId, approved.get(key.id))
        if (action) {
          track(action)
          approved.delete(key.id)
          if (toolId) started.set(toolId, action)
        }
      } else if (phase === 'result' || phase === 'completed' || phase === 'error' || phase === 'failed') {
        if (!toolId) return
        const action = started.get(toolId) ?? store.get(claim.taskId)?.relayActions?.find(entry =>
          entry.runId === claim.runId && entry.toolId === hashValue(toolId))
        // A tool's generic ok/error or HTTP 429 is not proof of the remote outcome.
        if (action) { markUnknown(store, action, claim); untrack(action.id) }
        started.delete(toolId)
      }
    }
  }
}
