import type { GitOpProgress, GitOpProgressPhase } from '../../shared/git-ui'

export type GitProgressStageKind =
  | 'enumerating'
  | 'counting'
  | 'compressing'
  | 'receiving'
  | 'resolving'
  | 'writing'
  | 'updating'
  | 'checkout'
  | 'filtering'
  | 'rebasing'

export interface ParsedGitProgress {
  kind: GitProgressStageKind
  /** Git 原始英文阶段名（如 "Receiving objects" / "Updating files"） */
  stageName: string
  /** 中文展示阶段名 */
  stageLabel: string
  /** 0..100（部分计数阶段无百分比） */
  percent?: number
  done?: number
  total?: number
  /** 传输体积文本（如 "210.50 MiB"） */
  transferredText?: string
  /** 解析后的传输字节数（供大单文件传输时单调推进判定） */
  transferredBytes?: number
  /** 传输速率文本（如 "8.50 MiB/s"） */
  speedText?: string
  /** 规范化后的原始进度行 */
  raw: string
}

export interface GitProgressPolicyPreset {
  baseTimeoutMs: number
  stallTimeoutMs: number
  maxTimeoutMs: number
}

/** Git 工作台大仓分档超时策略 */
export const GIT_PROGRESS_POLICIES = {
  /** 常规网络同步（fetch / push 非交互） */
  network: {
    baseTimeoutMs: 120_000,
    stallTimeoutMs: 90_000,
    maxTimeoutMs: 1_800_000
  },
  /** 交互式网络同步（系统 GCM / 2FA / OAuth 登录） */
  networkInteractive: {
    baseTimeoutMs: 300_000,
    stallTimeoutMs: 120_000,
    maxTimeoutMs: 1_800_000
  },
  /** 大型本地工作区写入（merge / rebase / switch / checkout / reset / stash） */
  worktreeWrite: {
    baseTimeoutMs: 180_000,
    stallTimeoutMs: 90_000,
    maxTimeoutMs: 900_000
  }
} as const satisfies Record<string, GitProgressPolicyPreset>

interface StageDef {
  kind: GitProgressStageKind
  stageName: string
  stageLabel: string
}

const STAGE_MAP: Record<string, StageDef> = {
  'enumerating objects': { kind: 'enumerating', stageName: 'Enumerating objects', stageLabel: '枚举对象' },
  'counting objects': { kind: 'counting', stageName: 'Counting objects', stageLabel: '统计对象' },
  'compressing objects': { kind: 'compressing', stageName: 'Compressing objects', stageLabel: '压缩对象' },
  'receiving objects': { kind: 'receiving', stageName: 'Receiving objects', stageLabel: '接收对象' },
  'resolving deltas': { kind: 'resolving', stageName: 'Resolving deltas', stageLabel: '解析增量' },
  'writing objects': { kind: 'writing', stageName: 'Writing objects', stageLabel: '上传对象' },
  'updating files': { kind: 'updating', stageName: 'Updating files', stageLabel: '更新工作区文件' },
  'checking out files': { kind: 'checkout', stageName: 'Checking out files', stageLabel: '检出工作区文件' },
  'filtering content': { kind: 'filtering', stageName: 'Filtering content', stageLabel: '处理大文件内容' }
}

const SIZE_UNIT_MULTIPLIER: Record<string, number> = {
  b: 1,
  byte: 1,
  bytes: 1,
  kb: 1_000,
  kib: 1024,
  mb: 1_000_000,
  mib: 1024 * 1024,
  gb: 1_000_000_000,
  gib: 1024 * 1024 * 1024,
  tb: 1_000_000_000_000,
  tib: 1024 * 1024 * 1024 * 1024
}

const PERCENT_PROGRESS_RE = /^(?:remote:\s*)?(Enumerating objects|Counting objects|Compressing objects|Receiving objects|Resolving deltas|Writing objects|Updating files|Checking out files|Filtering content):\s*(\d{1,3})%\s*\((\d+)\/(\d+)\)(?:,\s*([0-9]+(?:\.[0-9]+)?\s*(?:[KMGT]i?B|bytes?))(?:\s*\|\s*([^,\r\n]+?))?)?(?:,\s*done\.?)?\s*$/i
const COUNT_ONLY_PROGRESS_RE = /^(?:remote:\s*)?(Enumerating objects|Counting objects|Compressing objects|Receiving objects|Resolving deltas|Writing objects|Updating files|Checking out files|Filtering content):\s*(\d+)(?:,\s*done\.?)?\s*$/i
const REBASING_PROGRESS_RE = /^Rebasing\s*\((\d+)\/(\d+)\)\s*$/i
const SIZE_VALUE_RE = /^([0-9]+(?:\.[0-9]+)?)\s*([KMGT]i?B|bytes?)$/i

function parseSizeBytes(text: string | undefined): number | undefined {
  if (!text) return undefined
  const match = SIZE_VALUE_RE.exec(text.trim())
  if (!match) return undefined
  const value = Number.parseFloat(match[1])
  const multiplier = SIZE_UNIT_MULTIPLIER[match[2].toLowerCase()]
  if (!Number.isFinite(value) || value < 0 || !multiplier) return undefined
  return Math.round(value * multiplier)
}

/** 解析单条 Git --progress 输出帧（不含 \r / \n） */
export function parseGitProgressLine(rawLine: string): ParsedGitProgress | undefined {
  const cleaned = rawLine.trim().replace(/\s+/g, ' ')
  if (!cleaned) return undefined

  const percentMatch = PERCENT_PROGRESS_RE.exec(cleaned)
  if (percentMatch) {
    const def = STAGE_MAP[percentMatch[1].toLowerCase()]
    if (!def) return undefined
    const percent = Number.parseInt(percentMatch[2], 10)
    const done = Number.parseInt(percentMatch[3], 10)
    const total = Number.parseInt(percentMatch[4], 10)
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) return undefined
    if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0 || done < 0 || done > total) return undefined
    const transferredText = percentMatch[5]?.trim() || undefined
    const transferredBytes = parseSizeBytes(transferredText)
    const speedText = percentMatch[6]?.trim().replace(/,\s*done\.?$/i, '').trim() || undefined
    return {
      kind: def.kind,
      stageName: def.stageName,
      stageLabel: def.stageLabel,
      percent,
      done,
      total,
      ...(transferredText ? { transferredText } : {}),
      ...(transferredBytes !== undefined ? { transferredBytes } : {}),
      ...(speedText ? { speedText } : {}),
      raw: cleaned.replace(/^remote:\s*/i, '').replace(/,\s*done\.?$/i, '').trim()
    }
  }

  const countMatch = COUNT_ONLY_PROGRESS_RE.exec(cleaned)
  if (countMatch) {
    const def = STAGE_MAP[countMatch[1].toLowerCase()]
    if (!def) return undefined
    const done = Number.parseInt(countMatch[2], 10)
    if (!Number.isFinite(done) || done < 0) return undefined
    return {
      kind: def.kind,
      stageName: def.stageName,
      stageLabel: def.stageLabel,
      done,
      raw: cleaned.replace(/^remote:\s*/i, '').replace(/,\s*done\.?$/i, '').trim()
    }
  }

  const rebaseMatch = REBASING_PROGRESS_RE.exec(cleaned)
  if (rebaseMatch) {
    const done = Number.parseInt(rebaseMatch[1], 10)
    const total = Number.parseInt(rebaseMatch[2], 10)
    if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0 || done < 0 || done > total) return undefined
    const percent = Math.min(100, Math.max(0, Math.floor((done / total) * 100)))
    return {
      kind: 'rebasing',
      stageName: 'Rebasing',
      stageLabel: '重放提交',
      percent,
      done,
      total,
      raw: cleaned
    }
  }

  return undefined
}

export function formatGitProgressLabel(parsed: ParsedGitProgress): string {
  const parts: string[] = [parsed.stageLabel]
  if (parsed.percent !== undefined && parsed.done !== undefined && parsed.total !== undefined) {
    parts.push(`${parsed.percent}% (${parsed.done}/${parsed.total})`)
  } else if (parsed.percent !== undefined) {
    parts.push(`${parsed.percent}%`)
  } else if (parsed.done !== undefined) {
    parts.push(String(parsed.done))
  }
  const transfer = parsed.transferredText && parsed.speedText
    ? `${parsed.transferredText} | ${parsed.speedText}`
    : parsed.transferredText || parsed.speedText
  return transfer ? `${parts.join(' ')} · ${transfer}` : parts.join(' ')
}

export function mapStageToPhase(kind: GitProgressStageKind, fallback: GitOpProgressPhase): GitOpProgressPhase {
  switch (kind) {
    case 'updating':
    case 'checkout':
    case 'filtering':
      return 'checkout'
    case 'rebasing':
      return 'rebase'
    case 'writing':
      return fallback === 'push' ? 'push' : fallback
    default:
      return fallback
  }
}

export function toGitOpProgress(
  parsed: ParsedGitProgress,
  fallbackPhase: GitOpProgressPhase,
  cancellable: boolean,
  stage?: 'network' | 'writing'
): GitOpProgress {
  return {
    phase: mapStageToPhase(parsed.kind, fallbackPhase),
    label: formatGitProgressLabel(parsed),
    ...(parsed.percent !== undefined ? { percent: parsed.percent } : {}),
    cancellable,
    ...(stage ? { stage } : {})
  }
}

interface StageWatermark {
  maxPercent: number
  maxDone: number
  maxTransferredBytes: number
}

export interface GitProgressTracker {
  /** 消费增量 stderr 文本块，返回本块内触发单调推进的最新进度帧（无推进则返回 undefined） */
  feed(chunk: string): ParsedGitProgress | undefined
  /** 刷出流末尾未带换行符的残留段 */
  flush(): ParsedGitProgress | undefined
  /** 返回最近一次确认单调推进的进度帧 */
  last(): ParsedGitProgress | undefined
}

/**
 * 追踪 Git 进度流的单调推进：
 * - 切入从未出现过的新阶段视为推进；
 * - 同一阶段内仅当 percent / done / transferredBytes 严格高于历史最高水位时才判推进；
 * - 重复帧、空心跳或回退帧均不续命，防止服务端异常输出导致超时机制失效。
 */
export function createGitProgressTracker(): GitProgressTracker {
  let carry = ''
  let latest: ParsedGitProgress | undefined
  const watermarks = new Map<GitProgressStageKind, StageWatermark>()

  const inspectSegment = (segment: string): ParsedGitProgress | undefined => {
    const parsed = parseGitProgressLine(segment)
    if (!parsed) return undefined
    const existing = watermarks.get(parsed.kind)
    if (!existing) {
      watermarks.set(parsed.kind, {
        maxPercent: parsed.percent ?? -1,
        maxDone: parsed.done ?? -1,
        maxTransferredBytes: parsed.transferredBytes ?? -1
      })
      latest = parsed
      return parsed
    }
    let advanced = false
    if (parsed.percent !== undefined && parsed.percent > existing.maxPercent) {
      existing.maxPercent = parsed.percent
      advanced = true
    }
    if (parsed.done !== undefined && parsed.done > existing.maxDone) {
      existing.maxDone = parsed.done
      advanced = true
    }
    if (parsed.transferredBytes !== undefined && parsed.transferredBytes > existing.maxTransferredBytes) {
      existing.maxTransferredBytes = parsed.transferredBytes
      advanced = true
    }
    if (!advanced) return undefined
    latest = parsed
    return parsed
  }

  return {
    feed(chunk: string): ParsedGitProgress | undefined {
      if (!chunk) return undefined
      const combined = carry + chunk
      const segments = combined.split(/[\r\n]/)
      carry = segments.pop() ?? ''
      let advanced: ParsedGitProgress | undefined
      for (const segment of segments) {
        const next = inspectSegment(segment)
        if (next) advanced = next
      }
      // 部分进度帧可能不带结尾 \r/\n 而在下一次刷新前静默；仅当行本身可完整解析时允许即时识别，
      // 但仍保留 carry 直到收到分隔符，避免把半截数字（如 "6" / "64"）错误锁入水位。
      if (carry.length > 512) carry = carry.slice(-512)
      return advanced
    },
    flush(): ParsedGitProgress | undefined {
      if (!carry) return undefined
      const tail = carry
      carry = ''
      return inspectSegment(tail)
    },
    last(): ParsedGitProgress | undefined {
      return latest
    }
  }
}
