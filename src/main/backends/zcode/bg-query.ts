import { isJsonObject, type JsonObject } from '../cli-common'
import type { BackgroundTaskQueryResult } from '../types'
import { zcodeString } from '../zcode-protocol'
import type { ZcodeConnection } from '../zcode-transport'
import type { ZcodeBgState } from './types'

/** ZCode 同实例主动查询 v4/conversation/backgroundBashOutput（仅 enforce 模式下由监测采样器调用，§5.4 / §19.2） */
export async function queryZcodeBackgroundTask(
  conn: ZcodeConnection,
  sessionIdHolder: { value: string },
  bg: ZcodeBgState,
  taskId: string,
  signal?: AbortSignal
): Promise<BackgroundTaskQueryResult | null> {
  const entry = bg.bgLedger.get(taskId)
  const sessionId = sessionIdHolder.value
  if (!entry || !sessionId || bg.bgKindOf(entry) !== 'bash') return null
  try {
    const raw = await conn.request<JsonObject>(
      'v4/conversation/backgroundBashOutput',
      { sessionId, workId: taskId },
      { timeoutMs: 3_000, ...(signal ? { signal } : {}) }
    )
    if (!isJsonObject(raw)) return null
    // 严格校验回包 workId 归属与 output 字段：workId 缺失/不匹配或非预期载荷一律丢弃，绝不跨任务误判 running
    const rawWorkId = zcodeString(raw.workId)
    if (!rawWorkId || rawWorkId !== taskId) return null
    const kind = zcodeString(raw.kind)
    if (kind !== 'output' && kind !== 'unavailable' && kind !== 'unsupported' && kind !== 'read_failed') return null
    if (kind !== 'output') return { kind }
    const status = zcodeString(raw.status)
    if (!status || typeof raw.output !== 'string') return null
    const output = raw.output
    const outputPath = zcodeString(raw.outputPath) || undefined
    const outputBytes = Buffer.byteLength(output, 'utf8')
    const outputSignature = `${outputBytes}|${output.slice(-256)}|${status}`
    return {
      kind: 'output',
      status,
      outputBytes,
      outputSignature,
      ...(outputPath ? { outputPath } : {})
    }
  } catch {
    return null
  }
}
