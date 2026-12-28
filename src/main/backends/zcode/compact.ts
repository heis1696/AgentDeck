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
        const compacted = asString(params.reason) === 'session_compacted'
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
          onContextUsage?.({ compactEvent: true })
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
      await conn.request('session/compact', {
        sessionId,
        ...(instructions?.trim() ? { instructions: instructions.trim() } : {})
      })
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
