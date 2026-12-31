// 运行记录：异常退出、子进程崩溃和内存告急都写进 userData/diagnostics.jsonl。
// 闪退当下来不及写日志，因此运行期间保留一个状态文件，正常退出时删除；
// 下次启动还能看到它，就说明上次没有正常退出，并能带出退出前最后的内存读数。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { MemorySample } from './platform/process-guard'

const HEARTBEAT_MS = 10_000
const MAX_LOG_BYTES = 1024 * 1024

interface RunState { pid: number; version: string; startedAt: number; seenAt: number; memory?: MemorySample }

export interface RunJournal {
  record: (kind: string, data?: Record<string, unknown>) => void
  close: () => void
}

export function appendDiagnostic(dir: string, kind: string, data: Record<string, unknown>): void {
  const logPath = path.join(dir, 'diagnostics.jsonl')
  try {
    if ((fs.statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES) fs.renameSync(logPath, `${logPath}.old`)
    fs.appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), kind, ...data }) + '\n')
  } catch (error) { console.warn('[diagnostics] 写入失败', error) }
}

export function openRunJournal(dir: string, version: string, sample: () => MemorySample | undefined): RunJournal {
  const statePath = path.join(dir, 'run-state.json')
  const startedAt = Date.now()
  let closed = false

  const record: RunJournal['record'] = (kind, data = {}) => appendDiagnostic(dir, kind, { version, ...data })
  const beat = () => {
    const state: RunState = { pid: process.pid, version, startedAt, seenAt: Date.now(), memory: sample() }
    // 先写临时文件再改名：崩溃正好撞上写入时，旧标记仍然完整
    try { fs.writeFileSync(`${statePath}.tmp`, JSON.stringify(state)); fs.renameSync(`${statePath}.tmp`, statePath) } catch { /* 下次心跳重试 */ }
  }

  try {
    const last = JSON.parse(fs.readFileSync(statePath, 'utf8')) as RunState
    const bootedAt = Date.now() - os.uptime() * 1000
    record('abnormal-exit', {
      // 关机和断电也不会走正常退出，单独标出来，避免误当成闪退
      cause: bootedAt > last.seenAt ? 'system-restart' : 'unknown',
      previous: last
    })
  } catch { /* 没有状态文件（上次正常退出）或内容不完整 */ }
  beat()
  const timer = setInterval(beat, HEARTBEAT_MS)
  timer.unref()

  return {
    record,
    close() {
      if (closed) return
      closed = true
      clearInterval(timer)
      try { fs.rmSync(statePath, { force: true }) } catch { /* 最多多记一条异常退出 */ }
    }
  }
}
