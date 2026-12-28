// 上次打开的 Issue 持久化：userData/last-open-issue.json
//
// 目的：无论应用通过何种方式退出（正常退出、热更重启、任务管理器强杀、崩溃、断电），
// 只要打开/切换 Issue 时触发了落盘，下次启动即可可靠读取恢复。
//
// 约定：
// - 纯文件读写 + 共享契约归一，**不 import electron**（smoke 可在纯 Node 下 esbuild 直连）。
// - 落盘走 persistence.atomicWriteJson（唯一 tmp + fsync + rename），写失败静默返回 null。
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteJson } from './persistence'
import {
  normalizeLastOpenIssueRecord,
  type LastOpenIssueInput,
  type LastOpenIssueKind,
  type LastOpenIssueRecord
} from '../shared/last-open-issue'

export type { LastOpenIssueInput, LastOpenIssueKind, LastOpenIssueRecord }

export function lastOpenIssueFile(userDataDir: string): string {
  return path.join(userDataDir, 'last-open-issue.json')
}

/** 读取上次打开的 Issue 记录；缺失、损坏、字段非法或读盘失败一律静默返回 null。 */
export function loadLastOpenIssue(userDataDir: string): LastOpenIssueRecord | null {
  try {
    // 容忍 BOM：人工/脚本编辑（Windows PowerShell 的 utf8 默认带 BOM）后 JSON.parse 不再整份作废
    const text = fs.readFileSync(lastOpenIssueFile(userDataDir), 'utf8').replace(/^\uFEFF/, '')
    const raw = JSON.parse(text) as unknown
    return normalizeLastOpenIssueRecord(raw)
  } catch {
    return null
  }
}

/** 校验并原子落盘上次打开的 Issue；输入非法（不写盘）或写失败均静默返回 null。 */
export function saveLastOpenIssue(
  userDataDir: string,
  input: LastOpenIssueInput,
  now = Date.now()
): LastOpenIssueRecord | null {
  try {
    const normalized = normalizeLastOpenIssueRecord(input, now)
    if (!normalized) return null
    atomicWriteJson(lastOpenIssueFile(userDataDir), normalized, { compact: true })
    return normalized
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
