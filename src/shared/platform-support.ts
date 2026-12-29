/** A probe is scoped to one host, provider build and action. It never grants a different capability. */
export type Support<T> =
  | { status: 'verified'; value: T; evidence: string }
  | { status: 'unverified'; reason: string; fallback?: 'distinct-headless-sessions' }
  | { status: 'unsupported'; reason: string }
export type PlatformSupport<T> = Record<'win32' | 'darwin' | 'linux', Support<T>>
export type PlatformAction = 'launch' | 'resume' | 'fork' | 'approval' | 'question' | 'usage'
  | 'discovery' | 'enqueue' | 'withdraw' | 'process' | 'parallel' | 'shim'
export interface PlatformQuery {
  backend: string
  os: string
  action: PlatformAction
  version?: string
  // Only observations from the current invocation belong here. Never persisted in settings.
  shim?: 'native' | 'node' | 'discovered' | 'rejected'
  approval?: { policy: unknown; sandbox: unknown; reviewer?: unknown }
}

const unverified = (reason: string): Support<true> => ({ status: 'unverified', reason })
const unavailable = (reason: string): Support<true> => ({ status: 'unsupported', reason })
const verified = (evidence: string): Support<true> => ({ status: 'verified', value: true, evidence })

export function stableVersion(text?: string): number[] | undefined {
  const parts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[\w.-]+)?$/.exec(text ?? '')?.slice(1).map(Number)
  return parts?.every(Number.isSafeInteger) ? parts : undefined
}

const unresolved: PlatformSupport<true> = {
  win32: unverified('暂无匹配当前 Windows 版本和动作的 CLI 证据'),
  darwin: unverified('暂无匹配当前 macOS 版本和动作的 CLI 证据'),
  linux: unverified('暂无匹配当前 Linux 版本和动作的 CLI 证据')
}

export function platformSupport(q: PlatformQuery): Support<true> {
  const { os, action, backend } = q
  if (os !== 'win32' && os !== 'darwin' && os !== 'linux') return unavailable('当前系统不支持此操作')
  if (action === 'shim') {
    if (os !== 'win32') return unavailable('仅适用于 Windows')
    if (q.shim === 'native' || q.shim === 'node') return verified('本次已解析为可直接执行的 ' + q.shim + ' 目标')
    return q.shim === 'rejected' ? unavailable('启动目标遭拒绝') : unverified('仅发现启动脚本，未核实执行目标')
  }
  const version = stableVersion(q.version)
  if (backend === 'agy' && action === 'parallel') {
    if (!version) return unverified('版本未知或为预发布版，同一数据目录串行执行')
    const [major, minor, patch] = version
    if (major < 1 || (major === 1 && (minor < 5 || (minor === 5 && patch < 24)))) {
      return unavailable('当前版本仅串行执行，避免会话被接管')
    }
    // A version threshold is not independent evidence of real login safety.
    return {
      status: 'unverified', fallback: 'distinct-headless-sessions',
      reason: '仅普通 CLI 的不同会话可在进程内目录锁保护下并行，真实登录态尚未验证'
    }
  }
  if (backend === 'codex' && action === 'approval') {
    if (!version) return unverified('需通过 app-server 核验稳定版号与审批策略')
    if (!q.approval) return unverified('新会话启动时核验只读沙箱和逐次审批策略')
    const { policy, sandbox, reviewer } = q.approval
    if (policy !== 'on-request' || sandbox !== 'readOnly' || (reviewer !== undefined && reviewer !== 'user')) {
      return unavailable('服务端未确认受控审批策略与只读沙箱')
    }
    return verified(os + ' Codex ' + q.version + ' 本次线程已确认 on-request 和 readOnly')
  }
  if (backend === 'agy' && (action === 'approval' || action === 'fork')) return unavailable('普通 CLI 未接入此操作')
  return unresolved[os]
}

/** Preserve the existing headless policy separately from the strength of its evidence. */
export function agyParallel(os: string, version?: string): boolean {
  const verdict = platformSupport({ backend: 'agy', os, version, action: 'parallel' })
  return verdict.status === 'verified' || (verdict.status === 'unverified' && verdict.fallback === 'distinct-headless-sessions')
}

/** Runtime health snapshot exposed by the main process. A runtime maps to one
 * registered backend/CLI provider and is intentionally independent from an
 * agent, so several agents can share the same runtime. */
export type RuntimeHealth = 'online' | 'offline' | 'degraded' | 'unknown'

export interface RuntimeSnapshot {
  platform?: string
  id: string
  label: string
  backend: string
  kind: 'local' | 'cloud'
  health: RuntimeHealth
  detail: string
  version?: string
  activeTaskCount: number
  checkedAt: number
}
