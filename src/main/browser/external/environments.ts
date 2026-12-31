// 指纹环境列表：<baseDir>/environments.json。只存设置，浏览数据在 <baseDir>/environments/<id>/。
// 列表读不出来时必须拒绝一切修改和清扫，否则保留的登录数据会被当成无主目录删掉。
import { randomInt, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { FINGERPRINT_ENVIRONMENTS_MAX, type FingerprintEnvironment, type FingerprintEnvironmentInput } from '../../../shared/browser/external'
import { isSessionId } from './cleanup'
import { parseFingerprintEnvironmentInput } from './input'

const LOAD_ERROR = '指纹环境列表丢失或损坏，已停止修改和清理，原有数据没有动'

export interface EnvironmentStore {
  list(): FingerprintEnvironment[]
  get(id: string): FingerprintEnvironment
  error(): string | undefined
  create(input: FingerprintEnvironmentInput): FingerprintEnvironment
  update(id: string, patch: Partial<Omit<FingerprintEnvironment, 'id' | 'createdAt'>>): void
  remove(id: string): void
}

/** 引擎按 32 位整数解析种子 */
export const newSeed = (): number => randomInt(1, 2 ** 31 - 1)

function parseStored(value: unknown): FingerprintEnvironment {
  const item = value as Record<string, unknown>
  const input = parseFingerprintEnvironmentInput(item)
  const { id, seed, createdAt, lastOpenedAt } = item
  if (typeof id !== 'string' || !isSessionId(id) || id !== id.toLowerCase()) throw new Error('id')
  if (!Number.isInteger(seed) || (seed as number) < 1 || (seed as number) > 2 ** 31 - 1) throw new Error('seed')
  if (!Number.isFinite(createdAt)) throw new Error('createdAt')
  return {
    ...input, id, seed: seed as number, createdAt: createdAt as number,
    ...(Number.isFinite(lastOpenedAt) ? { lastOpenedAt: lastOpenedAt as number } : {})
  }
}

/** 列表不存在但有数据目录，说明是丢失而不是首次使用；看不清时也按丢失处理 */
function hasProfiles(dataDir: string): boolean {
  try {
    return fs.readdirSync(dataDir).some(isSessionId)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

export function createEnvironmentStore(file: string, dataDir: string, onChange: () => void): EnvironmentStore {
  let items: FingerprintEnvironment[] = []
  let broken = false
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { schema?: unknown; items?: unknown }
    if (data.schema !== 1 || !Array.isArray(data.items)) throw new Error('schema')
    items = data.items.map(parseStored)
    if (new Set(items.map((item) => item.id)).size !== items.length) throw new Error('duplicate')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || hasProfiles(dataDir)) {
      items = []
      broken = true
    }
  }

  /** 先落盘再改内存：写失败时界面与磁盘保持一致 */
  const save = (next: FingerprintEnvironment[]): void => {
    const temp = `${file}.tmp`
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(temp, JSON.stringify({ schema: 1, items: next }), { flush: true })
      fs.renameSync(temp, file)
    } catch {
      throw new Error('环境设置没能保存，请检查磁盘空间和权限')
    }
    items = next
    onChange()
  }
  const assertUsable = (): void => { if (broken) throw new Error(LOAD_ERROR) }
  const get = (id: string): FingerprintEnvironment => {
    assertUsable()
    const item = items.find((entry) => entry.id === id)
    if (!item) throw new Error('找不到这个指纹环境')
    return item
  }

  return {
    list: () => items,
    get,
    error: () => broken ? LOAD_ERROR : undefined,
    create(input) {
      assertUsable()
      if (items.length >= FINGERPRINT_ENVIRONMENTS_MAX) throw new Error(`最多创建 ${FINGERPRINT_ENVIRONMENTS_MAX} 个指纹环境`)
      const item: FingerprintEnvironment = { ...input, id: randomUUID(), seed: newSeed(), createdAt: Date.now() }
      save([...items, item])
      return item
    },
    update(id, patch) {
      get(id)
      save(items.map((item) => item.id === id ? { ...item, ...patch } : item))
    },
    remove(id) {
      get(id)
      save(items.filter((item) => item.id !== id))
    }
  }
}
