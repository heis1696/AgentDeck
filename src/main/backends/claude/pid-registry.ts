import type { MonitorEventLiveness } from '../../../shared/types'
import { isJsonObject } from '../cli-common'
import {
  MAX_CLAUDE_REGISTRY_BYTES,
  claudePathsMatch,
  currentPidDomain,
  parseUtcTimestampSec,
  probeClaudeProcess,
  resolveClaudeConfigHomes,
  safeReadClaudeSessionFile,
  type ClaudeProcessProbe
} from '../../platform/claude-process'

export type ClaudeRegistryLiveStatus = 'busy' | 'waiting' | 'idle'

export type ClaudeProcessEvidenceVerdict =
  | 'verified'
  | 'missing'
  | 'wrong-domain'
  | 'pid-mismatch'
  | 'pid-reused'
  | 'process-dead'
  | 'cross-session'
  | 'context-mismatch'
  | 'suspicious-path'
  | 'unknown'

/** Claude `sessions/<pid>.json` 关联校验后的窄结果接口（仅描述宿主 CLI 进程身份与存活，绝不代表子任务完成或进展） */
export interface ClaudeProcessEvidence {
  readonly verdict: ClaudeProcessEvidenceVerdict
  readonly trusted: boolean
  readonly hostLiveness: MonitorEventLiveness
  readonly pid?: number
  readonly procStartSec?: number
  readonly sessionId?: string
  readonly registryStatus?: ClaudeRegistryLiveStatus
  readonly cliVersion?: string
  readonly kind?: string
  readonly entrypoint?: string
  readonly registryPath?: string
  readonly providerInstanceId?: string
  readonly reason: string
  readonly observedAt: number
}

export interface ClaudePidAssociationContext {
  readonly pid: number | undefined
  readonly sessionId: string
  readonly workdir: string
  readonly active: boolean
  readonly pidDomain?: string
  readonly platform?: NodeJS.Platform
  readonly configHomes?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly processProbe?: ClaudeProcessProbe
  readonly now?: () => number
  readonly startToleranceSec?: number
  readonly maxFileBytes?: number
  readonly signal?: AbortSignal
}

export interface ClaudePidRegistryOptions {
  readonly processProbe?: ClaudeProcessProbe
  readonly configHomes?: readonly string[]
  readonly pidDomain?: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly startToleranceSec?: number
  readonly maxFileBytes?: number
  readonly now?: () => number
}

export interface ClaudePidObserver {
  probe(taskId: string, signal?: AbortSignal): Promise<ClaudeProcessEvidence>
  latest(): ClaudeProcessEvidence | undefined
  clear(): void
}

/** 供上层观察器或未来组合根接线注入的窄接口（不改公共类型） */
export interface ClaudeHostProcessEvidencePort {
  resolve(ctx: {
    taskId: string
    runId: string
    providerSessionId?: string
    workdir?: string
    signal?: AbortSignal
  }): Promise<{
    trusted: boolean
    hostLiveness: MonitorEventLiveness
    providerInstanceId?: string
    reason?: string
  } | null>
}

const DEFAULT_START_TOLERANCE_SEC = 2
const DISALLOWED_CONTEXT_KINDS = new Set(['daemon', 'daemon-worker'])
const DISALLOWED_CONTEXT_ENTRYPOINTS = new Set(['claude-desktop', 'claude-desktop-3p'])
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

function cleanField(raw: unknown, maxLen = 240): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (CONTROL_CHAR_RE.test(raw)) return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > maxLen) return undefined
  return trimmed
}

function parseLiveStatus(raw: unknown): ClaudeRegistryLiveStatus | undefined {
  return raw === 'busy' || raw === 'waiting' || raw === 'idle' ? raw : undefined
}

function unverifiedResult(
  verdict: Exclude<ClaudeProcessEvidenceVerdict, 'verified'>,
  hostLiveness: MonitorEventLiveness,
  reason: string,
  observedAt: number,
  extra?: { pid?: number; registryPath?: string }
): ClaudeProcessEvidence {
  return {
    verdict,
    trusted: false,
    hostLiveness,
    reason,
    observedAt,
    ...(extra?.pid !== undefined ? { pid: extra.pid } : {}),
    ...(extra?.registryPath ? { registryPath: extra.registryPath } : {})
  }
}

/**
 * 读取并校验单个 Claude CLI 主进程的 `sessions/<pid>.json`：
 * 1) 先验现有会话上下文（active、有效 pid、真实非占位 sessionId）；
 * 2) 有界且不跟随符号链接/联接读取 `<configHome>/sessions/<pid>.json`；
 * 3) 依次校验 `pidDomain`、`pid`、`sessionId`、运行上下文（`cwd`/`kind`/`entrypoint`）；
 * 4) 核对 `procStart`（UTC）与 OS 实测进程启动时间（防 PID 复用）；
 * 任一证据缺失或不可验证一律收敛为 `unknown`，绝不串会话/串进程。
 */
export async function verifyClaudePidRegistry(ctx: ClaudePidAssociationContext): Promise<ClaudeProcessEvidence> {
  const observedAt = (ctx.now ?? Date.now)()
  if (!ctx.active) {
    return unverifiedResult('unknown', 'unknown', 'session-inactive', observedAt)
  }
  if (typeof ctx.pid !== 'number' || !Number.isSafeInteger(ctx.pid) || ctx.pid <= 0 || ctx.pid > 2_147_483_647) {
    return unverifiedResult('unknown', 'unknown', 'invalid-or-missing-pid', observedAt)
  }
  const expectedSessionId = cleanField(ctx.sessionId, 240)
  if (!expectedSessionId || expectedSessionId.startsWith('unknown_')) {
    return unverifiedResult('unknown', 'unknown', 'unverified-session-id', observedAt, { pid: ctx.pid })
  }

  const platform = ctx.platform ?? process.platform
  const expectedDomain = ctx.pidDomain ?? currentPidDomain(platform)
  const homes = ctx.configHomes
    ? ctx.configHomes.filter((home) => typeof home === 'string' && home.trim().length > 0)
    : resolveClaudeConfigHomes(ctx.env ?? process.env, platform)
  if (homes.length === 0) {
    return unverifiedResult('missing', 'unknown', 'no-claude-config-home', observedAt, { pid: ctx.pid })
  }

  const maxBytes = ctx.maxFileBytes ?? MAX_CLAUDE_REGISTRY_BYTES
  for (const configHome of homes) {
    const read = safeReadClaudeSessionFile(configHome, ctx.pid, maxBytes)
    if (read.kind === 'missing') continue
    if (read.kind === 'suspicious') {
      return unverifiedResult('suspicious-path', 'unknown', read.reason, observedAt, { pid: ctx.pid, registryPath: read.filePath })
    }
    if (read.kind === 'unreadable') {
      return unverifiedResult('unknown', 'unknown', read.reason, observedAt, { pid: ctx.pid, registryPath: read.filePath })
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(read.content.replace(/^\uFEFF/, ''))
    } catch {
      return unverifiedResult('unknown', 'unknown', 'invalid-registry-json', observedAt, { pid: ctx.pid, registryPath: read.filePath })
    }
    if (!isJsonObject(parsed)) {
      return unverifiedResult('unknown', 'unknown', 'non-object-registry-json', observedAt, { pid: ctx.pid, registryPath: read.filePath })
    }

    // 先核 pidDomain：跨平台/容器/WSL 的 PID 文件绝不得拿去探测本机同号 PID
    const domain = cleanField(parsed.pidDomain, 64)
    if (!domain) {
      return unverifiedResult('unknown', 'unknown', 'missing-pid-domain', observedAt, { pid: ctx.pid, registryPath: read.filePath })
    }
    if (domain !== expectedDomain) {
      return unverifiedResult('wrong-domain', 'unknown', `pid-domain-mismatch:${domain}!=${expectedDomain}`, observedAt, {
        pid: ctx.pid,
        registryPath: read.filePath
      })
    }

    if (typeof parsed.pid !== 'number' || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) {
      return unverifiedResult('unknown', 'unknown', 'missing-registry-pid', observedAt, { pid: ctx.pid, registryPath: read.filePath })
    }
    if (parsed.pid !== ctx.pid) {
      return unverifiedResult('pid-mismatch', 'unknown', `registry-pid-mismatch:${parsed.pid}!=${ctx.pid}`, observedAt, {
        pid: ctx.pid,
        registryPath: read.filePath
      })
    }

    const regSessionId = cleanField(parsed.sessionId, 240)
    if (!regSessionId) {
      return unverifiedResult('unknown', 'unknown', 'missing-registry-session-id', observedAt, { pid: ctx.pid, registryPath: read.filePath })
    }
    if (regSessionId !== expectedSessionId) {
      return unverifiedResult('cross-session', 'unknown', 'session-id-mismatch', observedAt, {
        pid: ctx.pid,
        registryPath: read.filePath
      })
    }

    // 运行上下文核验：存在 cwd 时必须匹配当前工作目录；daemon/desktop 宿主的进程不得冒充本会话无头 CLI
    if (parsed.cwd !== undefined) {
      const regCwd = cleanField(parsed.cwd, 1024)
      if (!regCwd) {
        return unverifiedResult('unknown', 'unknown', 'invalid-registry-cwd', observedAt, { pid: ctx.pid, registryPath: read.filePath })
      }
      if (!ctx.workdir || !claudePathsMatch(regCwd, ctx.workdir, platform)) {
        return unverifiedResult('context-mismatch', 'unknown', 'cwd-mismatch', observedAt, {
          pid: ctx.pid,
          registryPath: read.filePath
        })
      }
    }
    const kind = parsed.kind === undefined ? undefined : cleanField(parsed.kind, 64)
    if (parsed.kind !== undefined && !kind) {
      return unverifiedResult('unknown', 'unknown', 'invalid-registry-kind', observedAt, { pid: ctx.pid, registryPath: read.filePath })
    }
    if (kind && DISALLOWED_CONTEXT_KINDS.has(kind)) {
      return unverifiedResult('context-mismatch', 'unknown', `unexpected-kind:${kind}`, observedAt, {
        pid: ctx.pid,
        registryPath: read.filePath
      })
    }
    const entrypoint = parsed.entrypoint === undefined ? undefined : cleanField(parsed.entrypoint, 64)
    if (parsed.entrypoint !== undefined && !entrypoint) {
      return unverifiedResult('unknown', 'unknown', 'invalid-registry-entrypoint', observedAt, { pid: ctx.pid, registryPath: read.filePath })
    }
    if (entrypoint && DISALLOWED_CONTEXT_ENTRYPOINTS.has(entrypoint)) {
      return unverifiedResult('context-mismatch', 'unknown', `unexpected-entrypoint:${entrypoint}`, observedAt, {
        pid: ctx.pid,
        registryPath: read.filePath
      })
    }

    // procStart 与 OS 实际进程启动时间双核验：缺失或不可验证一律降级 unknown，超时偏差判为 PID 复用
    const procStartSec = parseUtcTimestampSec(parsed.procStart)
    if (procStartSec === undefined) {
      return unverifiedResult('unknown', 'unknown', 'missing-or-invalid-proc-start', observedAt, {
        pid: ctx.pid,
        registryPath: read.filePath
      })
    }

    const probeFn = ctx.processProbe ?? probeClaudeProcess
    let probed
    try {
      probed = await probeFn(ctx.pid, ctx.signal)
    } catch {
      return unverifiedResult('unknown', 'unknown', 'process-probe-failed', observedAt, {
        pid: ctx.pid,
        registryPath: read.filePath
      })
    }
    if (probed.state === 'dead') {
      return unverifiedResult('process-dead', 'dead', 'process-not-running', observedAt, {
        pid: ctx.pid,
        registryPath: read.filePath
      })
    }
    if (probed.state !== 'alive' || probed.startedAtSec === undefined || !Number.isFinite(probed.startedAtSec)) {
      return unverifiedResult('unknown', 'unknown', 'unverifiable-os-process', observedAt, {
        pid: ctx.pid,
        registryPath: read.filePath
      })
    }

    const tolerance = ctx.startToleranceSec ?? DEFAULT_START_TOLERANCE_SEC
    if (Math.abs(procStartSec - probed.startedAtSec) > tolerance) {
      return unverifiedResult('pid-reused', 'dead', 'pid-reused', observedAt, {
        pid: ctx.pid,
        registryPath: read.filePath
      })
    }

    const registryStatus = parseLiveStatus(parsed.status)
    const cliVersion = cleanField(parsed.version, 64)
    return {
      verdict: 'verified',
      trusted: true,
      hostLiveness: 'alive',
      pid: ctx.pid,
      procStartSec,
      sessionId: expectedSessionId,
      ...(registryStatus ? { registryStatus } : {}),
      ...(cliVersion ? { cliVersion } : {}),
      ...(kind ? { kind } : {}),
      ...(entrypoint ? { entrypoint } : {}),
      registryPath: read.filePath,
      providerInstanceId: `claude:${ctx.pid}:${procStartSec}`,
      reason: 'verified',
      observedAt
    }
  }

  return unverifiedResult('missing', 'unknown', 'registry-file-missing', observedAt, { pid: ctx.pid })
}

/**
 * 创建单回合 Claude PID 注册表观察器：
 * - 同一轮询批次内的多个后台任务共享一次 OS 探活（避免 N 个后台任务起 N 次探针）；
 * - 同一 taskId 再次查询立即开启新一轮实测（确保状态变更与单步测试无陈旧缓存干扰）。
 */
export function createClaudePidObserver(
  bindings: {
    getPid: () => number | undefined
    getSessionId: () => string
    workdir: string
    isActive: () => boolean
  },
  options?: ClaudePidRegistryOptions
): ClaudePidObserver {
  let latestEvidence: ClaudeProcessEvidence | undefined
  let inFlight: Promise<ClaudeProcessEvidence> | undefined
  let batchResult: ClaudeProcessEvidence | undefined
  const seenInBatch = new Set<string>()

  const runProbe = async (signal?: AbortSignal): Promise<ClaudeProcessEvidence> => {
    const result = await verifyClaudePidRegistry({
      pid: bindings.getPid(),
      sessionId: bindings.getSessionId(),
      workdir: bindings.workdir,
      active: bindings.isActive(),
      ...(options?.pidDomain !== undefined ? { pidDomain: options.pidDomain } : {}),
      ...(options?.platform !== undefined ? { platform: options.platform } : {}),
      ...(options?.configHomes !== undefined ? { configHomes: options.configHomes } : {}),
      ...(options?.env !== undefined ? { env: options.env } : {}),
      ...(options?.processProbe !== undefined ? { processProbe: options.processProbe } : {}),
      ...(options?.startToleranceSec !== undefined ? { startToleranceSec: options.startToleranceSec } : {}),
      ...(options?.maxFileBytes !== undefined ? { maxFileBytes: options.maxFileBytes } : {}),
      ...(options?.now !== undefined ? { now: options.now } : {}),
      ...(signal ? { signal } : {})
    })
    latestEvidence = result
    return result
  }

  return {
    async probe(taskId: string, signal?: AbortSignal): Promise<ClaudeProcessEvidence> {
      if (signal?.aborted) {
        return unverifiedResult('unknown', 'unknown', 'aborted', (options?.now ?? Date.now)(), { pid: bindings.getPid() })
      }
      if (seenInBatch.has(taskId)) {
        seenInBatch.clear()
        batchResult = undefined
      }
      if (batchResult) {
        seenInBatch.add(taskId)
        return batchResult
      }
      if (!inFlight) {
        inFlight = runProbe(signal).finally(() => {
          inFlight = undefined
        })
      }
      const res = await inFlight
      if (!signal?.aborted) {
        batchResult = res
        seenInBatch.add(taskId)
      }
      return res
    },
    latest: () => latestEvidence,
    clear: () => {
      latestEvidence = undefined
      batchResult = undefined
      seenInBatch.clear()
    }
  }
}
