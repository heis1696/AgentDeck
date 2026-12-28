// 咨询、脑内会议、借调共用的记录存储：加载校验、原子落盘、容量裁剪、按任务删除、重启收口。
// 三种业务各自的状态含义与收口文案仍由子类决定，这里不含业务判断。
import { randomBytes } from 'node:crypto'
import { escapeProtocolLiterals } from './execution/feedback-budget'
import { atomicWriteJson, isJsonObject, readJsonFile } from './persistence'

export interface CollabRecord {
  id: string
  parentTaskId: string
  createdAt: number
}

export interface CollabRecordStoreOptions<T extends CollabRecord> {
  file: string
  /** 记录数组在文档里的字段名 */
  key: string
  schemaVersion: number
  /** 记录总数上限；仍在进行的记录不参与裁剪 */
  cap: number
  isValid: (raw: unknown) => raw is T
  /** 仍在进行：不裁剪，重启时需要收口 */
  isLive: (record: T) => boolean
  /** 读取文档里记录以外的字段 */
  onLoad?: (document: Record<string, unknown>) => void
}

export class CollabRecordStore<T extends CollabRecord> {
  private records: T[]

  constructor(private readonly options: CollabRecordStoreOptions<T>) {
    const raw: unknown = readJsonFile<unknown>(options.file, undefined)
    const document = isJsonObject(raw) ? raw : {}
    // 早期文件直接存数组
    const items = Array.isArray(raw) ? raw : document[options.key]
    this.records = Array.isArray(items) ? items.filter(options.isValid) : []
    options.onLoad?.(document)
  }

  /** 与记录同文件保存的其他字段 */
  protected extraDocument(): Record<string, unknown> {
    return {}
  }

  protected save(): void {
    const { file, key, schemaVersion } = this.options
    atomicWriteJson(file, { schemaVersion, [key]: this.records, ...this.extraDocument() })
  }

  /** 新的在前 */
  list(parentTaskId?: string): T[] {
    const base = parentTaskId ? this.records.filter((r) => r.parentTaskId === parentTaskId) : this.records
    return [...base].sort((a, b) => b.createdAt - a.createdAt)
  }

  get(id: string): T | undefined {
    return this.records.find((r) => r.id === id)
  }

  upsert(record: T): T {
    const idx = this.records.findIndex((r) => r.id === record.id)
    if (idx >= 0) this.records[idx] = record
    else this.records.push(record)
    this.prune()
    this.save()
    return record
  }

  private prune(): void {
    const { cap, isLive } = this.options
    if (this.records.length <= cap) return
    const live = this.records.filter(isLive)
    const settled = this.records.filter((r) => !isLive(r)).sort((a, b) => a.createdAt - b.createdAt)
    const keep = Math.max(0, cap - live.length)
    this.records = [...settled.slice(settled.length - Math.min(keep, settled.length)), ...live].sort((a, b) => a.createdAt - b.createdAt)
  }

  /** 删除命中的记录，返回被删 id */
  protected removeWhere(match: (record: T) => boolean): string[] {
    const removed = this.records.filter(match).map((r) => r.id)
    if (!removed.length) return []
    this.records = this.records.filter((r) => !match(r))
    this.save()
    return removed
  }

  /** 重启后把仍在进行的记录逐条改为终态，返回改动后的记录 */
  protected settleLive(settle: (record: T) => T): T[] {
    const settled: T[] = []
    this.records = this.records.map((record) => {
      if (!this.options.isLive(record)) return record
      const next = settle(record)
      settled.push(next)
      return next
    })
    if (settled.length) this.save()
    return settled
  }
}

export function newCollabId<P extends string>(prefix: P): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
}

/** 回灌正文：截断并转义协议标记 */
export function clampForFeedback(text: string | undefined, max: number): string | undefined {
  const trimmed = text?.trim()
  if (!trimmed) return undefined
  return escapeProtocolLiterals(trimmed.length > max ? `${trimmed.slice(0, max)}…（已截断）` : trimmed)
}

/** 落盘正文：只截断，保留原文 */
export function clampForStore(text: string | undefined, max: number): string | undefined {
  const trimmed = text?.trim()
  if (!trimmed) return undefined
  return trimmed.length > max ? `${trimmed.slice(0, max)}\n\n…（过长已截断）` : trimmed
}

export function formatCapLabel(capMs: number): string {
  return capMs < 120_000 ? `${Math.max(1, Math.round(capMs / 1000))} 秒` : `${Math.round(capMs / 60_000)} 分钟`
}
