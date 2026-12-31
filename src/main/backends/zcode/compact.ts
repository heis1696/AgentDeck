import fs from 'node:fs'
import type { ContextUsagePatch } from '../../../shared/types'
import { resolveBackendCwd } from '../cli-common'
import type { AgentBackend } from '../types'
import {
  buildModelSelectionFromCliConfig as buildModelSelection,
  ensureZcodeCliConfig as ensureCliConfig,
  ensureZcodeCliProviderConfig as ensureProviderConfig,
  findZcodeBundle as findBundle,
  resolveNodeRuntime as resolveNode,
  zcodeProviderRuntimeEnv
} from '../zcode-config'
import { sessionEvent, zcodeRecord, zcodeString } from '../zcode-protocol'
import { ZcodeConnection, type ZcodeWireMessage } from '../zcode-transport'
import { setModelWithLevelFallback } from './config'
import { parseZcodeContextUsage } from './usage'

const asString = zcodeString

/** 手动压缩终态等待上限 */
export const COMPACT_TERMINAL_TIMEOUT_MS = 120_000

/** 压缩进行中状态行（活会话 state.updated 用；离线压缩无事件通道，只等终态） */
export const ZCODE_COMPACT_RUNNING_TEXT = '✦ ZCode 正在压缩会话上下文…'

/** session/compact 重复触发的立即失败文案（服务端回报 already_running） */
export const ZCODE_COMPACT_ALREADY_RUNNING_ERROR = 'ZCode 会话正在压缩上下文，请稍候'

/** session/compact 回执是否为「服务端已在压缩中」（重复触发时立即收场，不等 120s 超时） */
export function zcodeCompactAlreadyRunning(result: unknown): boolean {
  return zcodeRecord(zcodeRecord(result).compact).state === 'already_running'
}

/** 提取 state.updated 压缩失败/取消原因（params.errorMessage / params.error / patch.error 等，无则空串） */
export function zcodeCompactReasonDetail(params: unknown, patch: unknown): string {
  const p = zcodeRecord(params)
  const errObj = zcodeRecord(p.error)
  const patchObj = zcodeRecord(patch)
  const patchErrObj = zcodeRecord(patchObj.error)
  return asString(p.errorMessage)
    || asString(errObj.message)
    || asString(errObj.code)
    || asString(p.error)
    || asString(patchErrObj.message)
    || asString(patchObj.error)
    || asString(patchObj.errorMessage)
}

/** 失败/取消的统一错误文案（状态行仅多一个 ⚠ 前缀） */
export function zcodeCompactTerminalError(reason: 'session_compact_failed' | 'session_compact_cancelled', detail: string): string {
  const body = `ZCode 上下文压缩${reason === 'session_compact_cancelled' ? '已取消' : '失败'}${detail ? `：${detail}` : ''}`
  return body
}

/** compaction.terminal 成功时的压缩后真实 token 数（truePostCompactTokenCount 优先于 postCompactTokenCount，正整数才采纳） */
export function zcodePostCompactTokens(telemetry: unknown): number | undefined {
  const t = zcodeRecord(telemetry)
  const pick = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v > 0 ? v : undefined
  return pick(t.truePostCompactTokenCount) ?? pick(t.postCompactTokenCount)
}

/** compaction.terminal trigger 字段的状态行标签（manual/auto/reactive 等） */
export function zcodeCompactTriggerLabel(trigger: string): string {
  if (!trigger || trigger === 'manual') return '手动'
  if (trigger === 'auto') return '自动'
  if (trigger === 'reactive') return '被动'
  return trigger
}

/**
 * 离线压缩（无活会话时 runner 的入口）：拉起临时 ZcodeConnection 恢复既有会话 →
 * setModel → subscribe → session/compact，等压缩终态并透传上下文快照，finally 安全 kill。
 */
export function createCompactOfflineSession(
  getPaths: () => { nodePath: string; zcodePath: string }
): NonNullable<AgentBackend['compactSession']> {
  return async ({ sessionId, workdir, model, connection, instructions, onContextUsage }) => {
    const { nodePath, zcodePath } = getPaths()
    const bundle = findBundle(zcodePath || undefined)
    if (!bundle) return { ok: false, error: '找不到 zcode.cjs' }
    const provider = ensureProviderConfig(bundle)
    if (!provider.ok) return { ok: false, error: provider.detail }
    const cfgCheck = ensureCliConfig()
    if (!cfgCheck.ok) return { ok: false, error: cfgCheck.detail }
    const cwd = resolveBackendCwd(workdir)
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`工作目录不存在或不是目录：${cwd}`)
    const node = resolveNode(nodePath || undefined)
    const modelSelection = model?.trim()
      ? buildModelSelection(model, connection, undefined, bundle)
      : buildModelSelection(undefined, undefined, undefined, bundle)
    const label = modelSelection?.modelId ?? (model?.trim() ? model.trim().slice(model.trim().lastIndexOf('/') + 1) : undefined)
    const conn = new ZcodeConnection(node.path, bundle, cwd, zcodeProviderRuntimeEnv(bundle))
    let usage: ContextUsagePatch | undefined
    let settled = false
    let resolveTerminal!: (result: { ok: boolean; error?: string }) => void
    const terminal = new Promise<{ ok: boolean; error?: string }>((resolve) => { resolveTerminal = resolve })
    const finish = (result: { ok: boolean; error?: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveTerminal(result)
    }
    const timer = setTimeout(
      () => finish({ ok: false, error: `上下文压缩超时（${Math.round(COMPACT_TERMINAL_TIMEOUT_MS / 1000)}s 未收到压缩终态）` }),
      COMPACT_TERMINAL_TIMEOUT_MS
    )
    timer.unref?.()
    const report = (patch: ContextUsagePatch) => {
      usage = usage ? { ...usage, ...patch } : patch
      onContextUsage?.(patch)
    }
    const off = conn.onMessage((m: ZcodeWireMessage) => {
      if (m.method === 'zcode.exit') {
        const code = zcodeRecord(m.params).code
        finish({ ok: false, error: `zcode app-server 进程退出${code != null ? ` (code ${code})` : ''}` })
        return
      }
      const event = sessionEvent(m)
      if (event) {
        const { type, payload } = event
        if (payload.contextUsage !== undefined) {
          const parsed = parseZcodeContextUsage(payload.contextUsage, label)
          if (parsed) report(parsed)
        }
        if (type === 'timeline' && asString(payload.timelineType) === 'context_compaction') {
          onContextUsage?.({ compactEvent: true })
          finish({ ok: true })
        }
        return
      }
      if (m.method === 'state.updated') {
        const params = zcodeRecord(m.params)
        const patch = zcodeRecord(params.patch)
        const reason = asString(params.reason)
        const compacted = reason === 'session_compacted'
        // 压缩失败/取消：state.updated 就带终态（telemetry 可能缺失），立即收场不干等 120s 超时
        if (reason === 'session_compact_failed' || reason === 'session_compact_cancelled') {
          finish({
            ok: false,
            error: zcodeCompactTerminalError(reason, zcodeCompactReasonDetail(params, patch))
          })
          return
        }
        if (patch.contextUsage !== undefined) {
          const parsed = parseZcodeContextUsage(patch.contextUsage, label)
          if (parsed) report(compacted ? { ...parsed, compactEvent: true } : parsed)
          else if (compacted) onContextUsage?.({ compactEvent: true })
        } else if (compacted) {
          onContextUsage?.({ compactEvent: true })
        }
        if (compacted) finish({ ok: true })
        return
      }
      if (m.method === 'v4/telemetry/event') {
        const telemetry = zcodeRecord(m.params)
        if (asString(telemetry.kind) !== 'compaction.terminal') return
        const status = asString(telemetry.status)
        if (status === 'completed' || status === 'success') {
          // 压缩后真实 token 数优先于纯布尔压缩事件（无该字段时保持原行为）
          const postTokens = zcodePostCompactTokens(telemetry)
          if (postTokens !== undefined) report({ compactEvent: true, usedTokens: postTokens })
          else onContextUsage?.({ compactEvent: true })
          finish({ ok: true })
        } else {
          finish({
            ok: false,
            error: asString(telemetry.errorMessage) || asString(telemetry.errorCode) || `上下文压缩失败: ${status || 'unknown'}`
          })
        }
      }
    })
    try {
      await conn.request('session/resume', {
        sessionId,
        workspace: { workspaceKey: cwd, workspacePath: cwd }
      })
      if (modelSelection) await setModelWithLevelFallback(conn, sessionId, modelSelection)
      await conn.request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' })
      const compactedRes = await conn.request('session/compact', {
        sessionId,
        ...(instructions?.trim() ? { instructions: instructions.trim() } : {})
      })
      // 重复触发：服务端立即回报已在压缩中，立刻失败收场，不等 120s 超时
      if (zcodeCompactAlreadyRunning(compactedRes)) {
        finish({ ok: false, error: ZCODE_COMPACT_ALREADY_RUNNING_ERROR })
      }
      const result = await terminal
      if (!result.ok) return { ok: false, error: result.error }
      return { ok: true, ...(usage ? { contextUsage: usage } : {}) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      clearTimeout(timer)
      off()
      await conn.kill().catch(() => {})
    }
  }
}
