import type { ContextUsagePatch } from '../../../shared/types'
import { jsonNumber, jsonObject, jsonString, resolveBackendCwd } from '../cli-common'
import { resolvePi } from './locator'
import { HANDSHAKE_TIMEOUT_MS, CLOSE_GRACE_MS, PiRpcConnection } from './rpc'
import { parseCompactionAfterTokens, positiveInteger, querySessionContextStats } from './settlement'
import { createTempFiles, cleanupFiles } from './temp-files'
import type { PiConnectionPreset } from './extension'

export const COMPACT_TIMEOUT_MS = 120_000

/** 离线/跨连接原生上下文压缩（AgentBackend.compactSession）：独立短连 RPC 进程跑一次 compact（原 compactSession 方法体提升） */
export async function runPiOfflineCompact({ sessionId, workdir, model, connection, instructions, onContextUsage }: {
  sessionId: string
  workdir: string
  model?: string
  connection?: PiConnectionPreset
  instructions?: string
  onContextUsage?: (usage: ContextUsagePatch) => void
}): Promise<{ ok: boolean; error?: string; contextUsage?: ContextUsagePatch }> {
  const resolved = resolvePi()
  if (!resolved) return { ok: false, error: 'PATH 或默认安装路径上找不到 pi' }
  const sid = sessionId?.trim()
  if (!sid) return { ok: false, error: '缺少可恢复的会话 ID' }

  let tempFiles: string[] = []
  let conn: PiRpcConnection | undefined
  try {
    const built = createTempFiles({ connection, model })
    tempFiles = built.tempFiles
    const args = [
      '--mode', 'rpc',
      ...(built.extFile ? ['--extension', built.extFile] : []),
      ...(built.ext?.providerArg && built.ext?.modelArg
        ? ['--provider', built.ext.providerArg, '--model', built.ext.modelArg]
        : model?.trim()
          ? ['--model', model.trim()]
          : []),
      '--session', sid
    ]
    conn = new PiRpcConnection(resolved.command, resolved.prefixArgs, args, resolveBackendCwd(workdir))
    let activeModel = model?.trim() || ''
    let knownContextWindow: number | undefined
    let estimatedTokensAfter: number | undefined

    conn.onEvent = (j) => {
      if (j.type === 'compaction_end' && j.aborted !== true && j.success !== false && !jsonString(j.errorMessage) && !jsonString(j.error)) {
        const after = parseCompactionAfterTokens(j)
        if (after) estimatedTokensAfter = after
      }
    }

    const stateRes = await Promise.race([
      conn.request('get_state', {}, HANDSHAKE_TIMEOUT_MS),
      conn.exited.then((info) => {
        throw new Error(`pi 进程提前退出 code=${info.code}${info.stderrTail ? `: ${info.stderrTail.slice(0, 200)}` : ''}`)
      })
    ])
    if (stateRes.success === false) {
      return { ok: false, error: jsonString(stateRes.error) || 'pi get_state 失败' }
    }
    const stateData = jsonObject(stateRes.data)
    const stateModel = jsonObject(stateData.model)
    const stateProvider = jsonString(stateModel.provider).trim()
    const stateModelId = jsonString(stateModel.id).trim()
    if (stateProvider && stateModelId) activeModel = `${stateProvider}/${stateModelId}`
    else if (stateModelId) activeModel = stateModelId
    const stateWindow = positiveInteger(stateModel.contextWindow)
    if (stateWindow) knownContextWindow = stateWindow

    const trimmedInstructions = instructions?.trim()
    const compactRes = await Promise.race([
      conn.request(
        'compact',
        trimmedInstructions ? { customInstructions: trimmedInstructions } : {},
        COMPACT_TIMEOUT_MS
      ),
      conn.exited.then((info) => {
        throw new Error(`pi 压缩期间进程退出 code=${info.code}${info.stderrTail ? `: ${info.stderrTail.slice(0, 200)}` : ''}`)
      })
    ])
    if (compactRes.success === false) {
      return { ok: false, error: jsonString(compactRes.error) || 'pi compact 失败' }
    }

    const resData = jsonObject(compactRes.data)
    const resAfter = jsonNumber(resData.estimatedTokensAfter) ?? jsonNumber(resData.tokensAfter)
    if (resAfter !== undefined && resAfter > 0) estimatedTokensAfter = Math.round(resAfter)

    if (!estimatedTokensAfter || !knownContextWindow) {
      const stats = await querySessionContextStats(conn)
      if (!knownContextWindow && stats.contextWindow) knownContextWindow = stats.contextWindow
      if (!estimatedTokensAfter && stats.tokens) estimatedTokensAfter = stats.tokens
    }

    const patch: ContextUsagePatch = {
      compactEvent: true,
      ...(estimatedTokensAfter ? { usedTokens: estimatedTokensAfter } : {}),
      ...(knownContextWindow ? { maxTokens: knownContextWindow, maxTokensSource: 'provider' as const } : {}),
      ...(activeModel ? { model: activeModel } : {})
    }
    onContextUsage?.(patch)
    return { ok: true, contextUsage: patch }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    if (conn) {
      conn.closeStdin()
      const exitedGracefully = await Promise.race([
        conn.exited.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), CLOSE_GRACE_MS))
      ])
      if (!exitedGracefully) await conn.kill().catch(() => {})
      else conn.destroyStreams()
    }
    cleanupFiles(tempFiles)
  }
}
