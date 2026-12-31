// 上次打开的 Issue 持久化：userData/last-open-issue.json
//
// 目的：无论应用通过何种方式退出（正常退出、热更重启、任务管理器强杀、崩溃、断电），
// 只要打开/切换 Issue 时触发了落盘，下次启动即可可靠读取恢复。
//
// 约定：
// - 纯文件读写 + 共享契约归一，**不 import electron**（smoke 可在纯 Node 下 esbuild 直连）。
// - 落盘走 persistence.atomicWriteJson（唯一 tmp + fsync + rename），写失败静默返回 null。
// - 读盘失败（非 ENOENT 错误码，如 EACCES/EIO/EISDIR）时写入与删除中止并记一行日志：
//   绝不把读不到的已有历史当空列表覆盖，原文件字节保持不动。
// - 旧单条格式迁移是惰性的：读取按单元素列表解析、零写盘，文件在下次写入时才改写为 v2，
//   因此回滚到旧载荷期间旧格式仍可读。
// - 列表语义（v2）：最多 LAST_OPEN_ISSUE_MAX_RECORDS 条，按 targetId 去重、openedAt 降序；
//   旧版单条记录对象格式读取时自动兼容（视为只有一条的列表）。
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteJson } from './persistence'
import {
  normalizeLastOpenIssueRecord,
  normalizeLastOpenIssueRecords,
  type LastOpenIssueInput,
  type LastOpenIssueKind,
  type LastOpenIssueRecord
} from '../shared/last-open-issue'

export type { LastOpenIssueInput, LastOpenIssueKind, LastOpenIssueRecord }
export type { LastOpenIssueRemoveInput, LastOpenIssueMutationInput } from '../shared/last-open-issue'
export { LAST_OPEN_ISSUE_MAX_RECORDS } from '../shared/last-open-issue'

/** 日志前缀，风格对齐 persistence.ts 的 `[persistence] ...` 单行写法 */
const LOG_PREFIX = '[last-open-issue]'

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code
  return typeof code === 'string' && code ? code : 'UNKNOWN'
}

export function lastOpenIssueFile(userDataDir: string): string {
  return path.join(userDataDir, 'last-open-issue.json')
}

/** 读盘结果三分类：missing=文件不存在（ENOENT）；corrupt=内容损坏（JSON 解析失败或归一化后为空）；
 *  failed=读盘失败（其他错误码）；loaded=读取成功并附归一化后的列表。 */
type LastOpenIssueReadState =
  | { state: 'missing' | 'corrupt' }
  | { state: 'failed'; code: string }
  | { state: 'loaded'; records: LastOpenIssueRecord[] }

function readLastOpenIssueState(userDataDir: string): LastOpenIssueReadState {
  let text: string
  try {
    text = fs.readFileSync(lastOpenIssueFile(userDataDir), 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    // 读阶段的任何异常（含没有错误码的）都不能当作「没有历史」：只有文件确实不存在才是 missing
    if (code === 'ENOENT') return { state: 'missing' }
    return { state: 'failed', code: typeof code === 'string' && code ? code : 'UNKNOWN' }
  }
  let records: LastOpenIssueRecord[] | null
  try {
    records = normalizeLastOpenIssueRecords(JSON.parse(text.replace(/^\uFEFF/, '')) as unknown)
  } catch {
    // JSON 解析失败：内容损坏，由下次写入修复
    return { state: 'corrupt' }
  }
  return records ? { state: 'loaded', records } : { state: 'corrupt' }
}

/** 读取上次打开的 Issue 记录列表（openedAt 降序，≤ LAST_OPEN_ISSUE_MAX_RECORDS）；
 *  兼容旧版单条格式；缺失、损坏或读盘失败一律静默返回 null。
 *  旧格式迁移是惰性的：旧单条文件按单元素列表读取、读取零写盘，文件在下次写入时
 *  才改写为 v2 列表格式，因此回滚到旧载荷期间旧格式仍可读。 */
export function loadLastOpenIssue(userDataDir: string): LastOpenIssueRecord[] | null {
  const state = readLastOpenIssueState(userDataDir)
  return state.state === 'loaded' ? state.records : null
}

/** 校验单条输入并 upsert 进列表（按 targetId 去重、openedAt 降序、截断上限）后原子落盘。
 *  读盘失败时中止本次写入：不落盘、返回 null、保留原文件字节（记一行日志，带操作名与
 *  错误码，不打印文件内容），防止瞬时读错误把已有历史当空列表覆盖；文件缺失或内容损坏
 *  时按空列表正常写入（损坏文件由本次写入修复）。
 *  合并顺序新记录在前：同毫秒 upsert 时新快照获胜。
 *  输入非法（不写盘）或写失败均静默返回 null；成功返回更新后的完整列表。 */
export function saveLastOpenIssue(
  userDataDir: string,
  input: LastOpenIssueInput,
  now = Date.now()
): LastOpenIssueRecord[] | null {
  const record = normalizeLastOpenIssueRecord(input, now)
  if (!record) return null
  const state = readLastOpenIssueState(userDataDir)
  if (state.state === 'failed') {
    console.error(`${LOG_PREFIX} save 预读 last-open-issue.json 失败（${state.code}），已中止写入以保留已有历史`)
    return null
  }
  const existing = state.state === 'loaded' ? state.records : []
  const current = existing.find((item) => item.targetId === record.targetId)
  // 盘上已有更新的快照（时钟回拨或沿用旧会话时间戳）：旧写入既不覆盖，也不得借同毫秒平局把该目标顶到最前
  if (current && current.openedAt > record.openedAt) return existing
  const updated = normalizeLastOpenIssueRecords([record, ...existing.filter((item) => item.targetId !== record.targetId)])
  if (!updated) return null
  try {
    atomicWriteJson(lastOpenIssueFile(userDataDir), { version: 2, records: updated }, { compact: true })
  } catch {
    return null
  }
  return updated
}

/** 按 targetId 从列表摘除单条记录，按「列表是否变化」区分结果：
 *  - 成功：返回摘除后的剩余列表；删空且文件删除成功（或 ENOENT）返回 null。
 *  - 列表未变（目标不在列表中；或删空时 unlink 报非 ENOENT、非空列表原子写失败）：
 *    返回删除前的现有列表，失败路径记一行日志带错误码。
 *  - 读盘失败：返回 null、不写盘、记日志；文件缺失或内容损坏：无可删条目，幂等返回 null。 */
export function removeLastOpenIssue(userDataDir: string, targetId: string): LastOpenIssueRecord[] | null {
  try {
    const state = readLastOpenIssueState(userDataDir)
    if (state.state === 'failed') {
      console.error(`${LOG_PREFIX} remove 预读 last-open-issue.json 失败（${state.code}），已中止删除`)
      return null
    }
    if (state.state !== 'loaded') return null
    const existing = state.records
    const trimmed = targetId.trim()
    const updatedRecords = existing.filter((item) => item.targetId !== trimmed)
    if (updatedRecords.length === existing.length) return existing
    if (updatedRecords.length === 0) {
      try {
        fs.unlinkSync(lastOpenIssueFile(userDataDir))
        return null
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
        console.error(`${LOG_PREFIX} remove 删除 last-open-issue.json 失败（${errorCode(error)}），列表保持不变`)
        return existing
      }
    }
    try {
      atomicWriteJson(lastOpenIssueFile(userDataDir), { version: 2, records: updatedRecords }, { compact: true })
    } catch (error) {
      console.error(`${LOG_PREFIX} remove 写入 last-open-issue.json 失败（${errorCode(error)}），列表保持不变`)
      return existing
    }
    return updatedRecords
  } catch {
    return null
  }
}

/** 删除上次打开的 Issue 记录；文件不存在（ENOENT）视为成功返回 true，其他 fs 错误返回 false。 */
export function clearLastOpenIssue(userDataDir: string): boolean {
  try {
    fs.unlinkSync(lastOpenIssueFile(userDataDir))
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
  }
}
