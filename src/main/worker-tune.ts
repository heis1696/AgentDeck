import { createHash } from 'node:crypto'
import { stripProtocolTags } from '../shared/protocol-tags'
import {
  EVOLUTION_NAME_MAX_CHARS,
  EVOLUTION_NOTE_MAX_CHARS,
  EVOLUTION_PROMPT_MAX_CHARS,
  EVOLUTION_REASON_MAX_CHARS,
  EVOLUTION_ROLE_MAX_CHARS,
  type TuneWorkerInput
} from '../shared/team-evolution'
import { isAgentThinking } from '../shared/types'
import type { WorkerTuneField, WorkerTuneProposal } from '../shared/worker-tune'
import type { Agent } from './agents'

export const TUNE_WORKER_QUERY_MAX_CHARS = 200
export const TUNE_PROPOSAL_CAP = 64

const limits = {
  worker: TUNE_WORKER_QUERY_MAX_CHARS,
  reason: EVOLUTION_REASON_MAX_CHARS,
  name: EVOLUTION_NAME_MAX_CHARS,
  role: EVOLUTION_ROLE_MAX_CHARS,
  systemPrompt: EVOLUTION_PROMPT_MAX_CHARS,
  note: EVOLUTION_NOTE_MAX_CHARS
}

type TuneInput = Omit<TuneWorkerInput, 'sharedWorkspace'>

export function parseTuneProposal(raw: unknown): { input: TuneInput; errors: string[] } {
  const input: TuneInput = { worker: '' }
  const errors: string[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { input, errors: ['调优参数必须是对象'] }
  }
  const proto = Object.getPrototypeOf(raw)
  if (proto !== null && proto !== Object.prototype) errors.push('调优参数必须是普通对象')
  if (!Object.hasOwn(raw, 'worker')) errors.push('worker 必填')
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string' || (key !== 'thinking' && !Object.hasOwn(limits, key))) {
      errors.push(`禁止字段 ${String(key)}`)
      continue
    }
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)
    const value = descriptor?.value
    if (typeof value !== 'string') {
      errors.push(`${key} 必须是字符串`)
      continue
    }
    if (key === 'thinking') {
      if (isAgentThinking(value)) input.thinking = value
      else errors.push('thinking 档位无效')
      continue
    }
    const field = key as keyof typeof limits
    const trimmed = value.trim()
    if (value.length > limits[field]) errors.push(`${key} 超长（最多 ${limits[field]} 字符）`)
    if (stripProtocolTags(value) !== value) errors.push(`${key} 含协作协议标记`)
    if (!trimmed && (key === 'worker' || key === 'name' || key === 'systemPrompt')) {
      errors.push(`${key} 不能为空`)
    }
    input[field] = trimmed
  }
  return { input, errors }
}

/** 只向界面提供不透明版本，覆盖目标的全部配置，包括权限和工作区。 */
export function tuneBaseVersion(target: Agent): string {
  const entries = Object.entries(target).sort(([a], [b]) => a.localeCompare(b))
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

export function tuneNameConflict(team: Agent[], target: Agent, name: string): boolean {
  const key = name.toLowerCase()
  return team.some((agent) => agent.id !== target.id &&
    (agent.name.trim().toLowerCase() === key || agent.id.toLowerCase() === key))
}

export function tuneChanges(target: Agent, input: TuneInput): WorkerTuneProposal['changes'] {
  const fields: WorkerTuneField[] = ['name', 'role', 'systemPrompt', 'note', 'thinking']
  const changes: WorkerTuneProposal['changes'] = []
  for (const field of fields) {
    const before = target[field] ?? ''
    const after = input[field]
    if (after !== undefined && after !== before) changes.push({ field, before, after })
  }
  return changes
}
