import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Automation, AutomationOutputMode, AutomationRunRecord } from '../shared/types'
import { atomicWriteJson, replaceFileSync } from './persistence'
import { computeNextRunAt } from './automation-engine'

const MAX_RUNS_PER_AUTOMATION = 50

export type AutomationCreateInput = Pick<Automation, 'name' | 'prompt' | 'workdir' | 'scheduleMinutes' | 'output'>
  & Partial<Pick<Automation,
    'agentId' | 'enabled' | 'kind' | 'description' | 'thinking' | 'variables' | 'pinned' | 'schedule'
    | 'missedPolicy' | 'changeGate' | 'quotaGuard' | 'outputMode'>>

export class AutomationStore {
  private readonly dir: string
  private readonly runsDir: string
  private readonly file: string
  private items: Automation[] = []
  constructor(userDataDir: string) {
    this.dir = path.join(userDataDir, 'automations')
    this.runsDir = path.join(this.dir, 'runs')
    fs.mkdirSync(this.dir, { recursive: true })
    this.file = path.join(this.dir, 'index.json')
    let migrated = false
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown
      if (Array.isArray(parsed)) {
        this.items = parsed.filter(isAutomation).map((item) => {
          const next = migrateAutomation(item)
          if (next !== item) migrated = true
          return next
        })
      }
    } catch { /* first launch */ }
    if (migrated) this.save()
  }
  private save() { atomicWriteJson(this.file, this.items) }
  list() { return [...this.items].sort((a, b) => b.createdAt - a.createdAt) }
  get(id: string) { return this.items.find((item) => item.id === id) }
  create(input: AutomationCreateInput): Automation {
    const now = Date.now()
    const minutes = Math.max(1, Math.round(input.scheduleMinutes || 60))
    const kind = input.kind ?? 'patrol'
    const output = input.output ?? (input.outputMode === 'log_only' ? 'run_only' : 'issue')
    const outputMode = input.outputMode ?? mapOutputMode(output)
    const schedule = input.schedule ?? (kind === 'patrol' ? { mode: 'interval' as const, minutes } : undefined)
    const enabled = input.enabled ?? true
    const item: Automation = {
      id: `auto_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      kind,
      name: input.name.trim() || 'Untitled automation',
      ...(input.description !== undefined ? { description: input.description } : {}),
      prompt: input.prompt.trim(),
      workdir: input.workdir || '',
      ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
      ...(input.thinking !== undefined ? { thinking: input.thinking } : {}),
      ...(input.variables !== undefined ? { variables: input.variables } : {}),
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(schedule ? { schedule } : {}),
      scheduleMinutes: minutes,
      ...(input.missedPolicy !== undefined ? { missedPolicy: input.missedPolicy } : {}),
      ...(input.changeGate !== undefined ? { changeGate: input.changeGate } : {}),
      ...(input.quotaGuard !== undefined ? { quotaGuard: input.quotaGuard } : {}),
      outputMode,
      output,
      enabled,
      createdAt: now,
      updatedAt: now,
      ...(kind === 'patrol' && enabled ? { nextRunAt: computeNextRunAt(schedule, minutes, now) } : {})
    }
    this.items.push(item); this.save(); return item
  }
  update(id: string, patch: Partial<Automation>) {
    const item = this.get(id); if (!item) return null
    const wasEnabled = item.enabled
    const scheduleChanged = patch.schedule !== undefined || patch.scheduleMinutes !== undefined
    Object.assign(item, patch)
    if (patch.scheduleMinutes !== undefined) item.scheduleMinutes = Math.max(1, Math.round(patch.scheduleMinutes))
    if (patch.output !== undefined && patch.outputMode === undefined) item.outputMode = mapOutputMode(patch.output)
    if (item.kind === undefined) item.kind = 'patrol'
    if (item.outputMode === undefined) item.outputMode = mapOutputMode(item.output)
    const now = Date.now()
    item.updatedAt = now
    const reEnabled = patch.enabled === true && !wasEnabled
    if ((item.kind ?? 'patrol') !== 'playbook' && (scheduleChanged || reEnabled)) {
      item.nextRunAt = computeNextRunAt(item.schedule, item.scheduleMinutes, now)
    }
    this.save(); return item
  }
  remove(id: string) {
    const before = this.items.length
    this.items = this.items.filter((item) => item.id !== id)
    try { fs.rmSync(this.runFile(id), { force: true }) } catch { /* 运行台账清理失败不阻断自动化删除 */ }
    if (this.items.length !== before) this.save()
    return this.items.length !== before
  }
  markRun(id: string, now = Date.now()) {
    const item = this.get(id); if (!item) return null
    item.lastRunAt = now
    item.nextRunAt = computeNextRunAt(item.schedule, item.scheduleMinutes, now)
    this.save(); return item
  }

  appendRun(record: AutomationRunRecord): AutomationRunRecord {
    const file = this.runFile(record.automationId)
    const existing = readRunsFile(file)
    existing.push(record)
    const retained = existing.slice(-MAX_RUNS_PER_AUTOMATION)
    writeRunsFile(file, retained)
    return record
  }

  updateRun(automationId: string, runId: string, patch: Partial<AutomationRunRecord>): AutomationRunRecord | null {
    const file = this.runFile(automationId)
    const existing = readRunsFile(file)
    let index = -1
    for (let i = existing.length - 1; i >= 0; i--) if (existing[i].id === runId) { index = i; break }
    if (index < 0) return null
    const updated = { ...existing[index], ...patch, id: existing[index].id, automationId: existing[index].automationId }
    existing[index] = updated
    writeRunsFile(file, existing.slice(-MAX_RUNS_PER_AUTOMATION))
    return updated
  }

  listRuns(automationId?: string, limit = 50): AutomationRunRecord[] {
    const max = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 50
    let all: AutomationRunRecord[] = []
    if (automationId) {
      all = readRunsFile(this.runFile(automationId))
    } else {
      let entries: string[] = []
      try { entries = fs.readdirSync(this.runsDir).filter((name) => name.endsWith('.jsonl')) } catch { /* no runs yet */ }
      for (const name of entries) all.push(...readRunsFile(path.join(this.runsDir, name)))
    }
    return all
      .sort((a, b) => (b.startedAt - a.startedAt) || b.id.localeCompare(a.id))
      .slice(0, max)
  }

  private runFile(automationId: string): string {
    const safe = automationId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown'
    return path.join(this.runsDir, `${safe}.jsonl`)
  }
}

function mapOutputMode(output: Automation['output']): AutomationOutputMode {
  return output === 'run_only' ? 'log_only' : 'always_issue'
}

function migrateAutomation(item: Automation): Automation {
  const raw = item as Automation & Record<string, unknown>
  const needsKind = raw.kind !== 'playbook' && raw.kind !== 'patrol'
  const needsOutputMode = raw.outputMode !== 'always_issue' && raw.outputMode !== 'issue_on_alert' && raw.outputMode !== 'log_only'
  if (!needsKind && !needsOutputMode) return item
  const next: Automation = { ...item }
  if (needsKind) next.kind = 'patrol'
  if (needsOutputMode) next.outputMode = mapOutputMode(next.output ?? 'issue')
  return next
}

function readRunsFile(file: string): AutomationRunRecord[] {
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return [] }
  const runs: AutomationRunRecord[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (isRunRecord(parsed)) runs.push(parsed)
    } catch { /* 跳过损毁行，保留其余台账 */ }
  }
  return runs
}

function writeRunsFile(file: string, runs: AutomationRunRecord[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const body = runs.map((run) => JSON.stringify(run)).join('\n')
  const serialized = body ? body + '\n' : ''
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, serialized, { encoding: 'utf8', flag: 'wx' })
    try {
      const fd = fs.openSync(temporary, 'r+')
      try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    } catch { /* fsync 失败时仍尝试落盘 */ }
    replaceFileSync(temporary, file)
  } finally {
    try { fs.unlinkSync(temporary) } catch { /* 已改名或残留 tmp 不影响目标文件 */ }
  }
}

function isRunRecord(value: unknown): value is AutomationRunRecord {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<AutomationRunRecord>
  return typeof item.id === 'string'
    && typeof item.automationId === 'string'
    && typeof item.startedAt === 'number'
    && typeof item.status === 'string'
    && typeof item.trigger === 'string'
}

function isAutomation(value: unknown): value is Automation {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<Automation>
  return typeof item.id === 'string' && typeof item.name === 'string' && typeof item.prompt === 'string' && typeof item.scheduleMinutes === 'number'
}
