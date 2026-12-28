// git status 解析：porcelain v2 解析、系统产物过滤与 git 输出脱敏。

import type { GitFileStatusCode, GitStatusEntry } from './types-status'

/* ============================================================
   纯解析函数（主进程、渲染层、smoke 共用）
   ============================================================ */

const SYSTEM_EXCLUDED_PREFIXES = ['.agentdeck-worktrees', '.agentdeck-reports'] as const
function isSystemArtifactPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/\/+$/, '')
  return SYSTEM_EXCLUDED_PREFIXES.some((prefix) => norm === prefix || norm.startsWith(`${prefix}/`))
}
function toStatusCode(ch: string): GitFileStatusCode | undefined {
  if (ch === 'M' || ch === 'A' || ch === 'D' || ch === 'R' || ch === 'C' || ch === 'U') return ch
  if (ch === 'T') return 'M'
  return undefined
}
export interface ParsedPorcelainV2 {
  headSha: string
  branch: string
  detached: boolean
  unborn: boolean
  upstream?: string
  /** 当前分支对应远端的规范化 Origin（protocol://host[:port]，脱敏无凭据/路径），供密码库与登录窗预填 */
  remoteOrigin?: string
  ahead: number
  behind: number
  staged: GitStatusEntry[]
  unstaged: GitStatusEntry[]
  untracked: GitStatusEntry[]
  conflictFiles: string[]
  truncated: boolean
  totalEntries: number
}
/**
 * 解析 `git status --porcelain=v2 --branch -z --untracked-files=normal` 原始输出。
 * - 完整处理中文/空格路径（-z 不做八进制转义）；
 * - 正确消费 `2`（重命名/复制）记录紧随其后的 NUL 分隔 `origPath`；
 * - 自动过滤 `.agentdeck-worktrees/` 与 `.agentdeck-reports/` 运行态目录；
 * - 超出 maxEntries 时截断列表并保留精确 totalEntries 计数。
 */
export function parsePorcelainV2Z(raw: string, maxEntries = 2000): ParsedPorcelainV2 {
  const tokens = raw.split('\0')
  let headSha = ''
  let branch = ''
  let detached = false
  let unborn = false
  let upstream: string | undefined
  let ahead = 0
  let behind = 0

  const staged: GitStatusEntry[] = []
  const unstaged: GitStatusEntry[] = []
  const untracked: GitStatusEntry[] = []
  const conflictFiles: string[] = []
  let totalEntries = 0
  let truncated = false

  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i]
    if (!rec) continue

    if (rec.startsWith('# ')) {
      if (rec.startsWith('# branch.oid ')) {
        const oid = rec.slice('# branch.oid '.length).trim()
        if (oid === '(initial)') { unborn = true; headSha = '' }
        else headSha = oid
      } else if (rec.startsWith('# branch.head ')) {
        const head = rec.slice('# branch.head '.length).trim()
        if (head === '(detached)') { detached = true; branch = '' }
        else branch = head
      } else if (rec.startsWith('# branch.upstream ')) {
        upstream = rec.slice('# branch.upstream '.length).trim() || undefined
      } else if (rec.startsWith('# branch.ab ')) {
        const match = /\+(\d+)\s+-(\d+)/.exec(rec)
        if (match) {
          ahead = Number(match[1]) || 0
          behind = Number(match[2]) || 0
        }
      }
      continue
    }

    const kind = rec[0]
    if (kind === '?') {
      const filePath = rec.slice(2)
      if (!filePath || isSystemArtifactPath(filePath)) continue
      totalEntries++
      if (totalEntries > maxEntries) { truncated = true; continue }
      untracked.push({ path: filePath, untracked: true, unstaged: '?' })
      continue
    }

    if (kind === '1') {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parts = splitFields(rec, 8)
      if (parts.length < 9) continue
      const xy = parts[1]
      const filePath = parts[8]
      if (!filePath || isSystemArtifactPath(filePath)) continue
      totalEntries++
      if (totalEntries > maxEntries) { truncated = true; continue }
      const x = toStatusCode(xy[0] ?? '.')
      const y = toStatusCode(xy[1] ?? '.')
      if (x) staged.push({ path: filePath, staged: x, ...(y ? { unstaged: y } : {}) })
      if (y) unstaged.push({ path: filePath, unstaged: y, ...(x ? { staged: x } : {}) })
      continue
    }

    if (kind === '2') {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
      const origPath = tokens[i + 1] ?? ''
      i++ // 无论是否截断都必须消费 origPath，避免错位
      const parts = splitFields(rec, 9)
      if (parts.length < 10) continue
      const xy = parts[1]
      const filePath = parts[9]
      if (!filePath || isSystemArtifactPath(filePath)) continue
      totalEntries++
      if (totalEntries > maxEntries) { truncated = true; continue }
      const x = toStatusCode(xy[0] ?? '.')
      const y = toStatusCode(xy[1] ?? '.')
      if (x) staged.push({ path: filePath, ...(origPath ? { origPath } : {}), staged: x, ...(y ? { unstaged: y } : {}) })
      if (y) unstaged.push({ path: filePath, ...(origPath ? { origPath } : {}), unstaged: y, ...(x ? { staged: x } : {}) })
      continue
    }

    if (kind === 'u') {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parts = splitFields(rec, 10)
      if (parts.length < 11) continue
      const xy = parts[1]
      const filePath = parts[10]
      if (!filePath || isSystemArtifactPath(filePath)) continue
      conflictFiles.push(filePath)
      totalEntries++
      if (totalEntries > maxEntries) { truncated = true; continue }
      unstaged.push({ path: filePath, unstaged: 'U', conflicted: true, conflictCode: xy })
    }
  }

  return {
    headSha,
    branch,
    detached,
    unborn,
    ...(upstream ? { upstream } : {}),
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    conflictFiles,
    truncated,
    totalEntries
  }
}
/** 按单空格拆分前 count 个字段，保留最后一段完整文本（允许路径含空格） */
function splitFields(line: string, count: number): string[] {
  const out: string[] = []
  let start = 0
  for (let k = 0; k < count; k++) {
    const idx = line.indexOf(' ', start)
    if (idx === -1) break
    out.push(line.slice(start, idx))
    start = idx + 1
  }
  out.push(line.slice(start))
  return out
}
/** 对命令文本与输出中的 URL 内嵌凭据（含 HTTP(S)/SOCKS 代理与含 @ 密码）及 Authorization 头做脱敏 */
export function sanitizeGitOutput(text: string): string {
  if (!text) return ''
  return text
    .replace(/((?:https?|socks(?:4a?|5h?)?):\/\/)[^\s/?#"'<>]+@/gi, '$1***@')
    .replace(/(authorization[ \t]*:[ \t]*(?:(?:bearer|basic)[ \t]+)?)[^\r\n]*/gi, '$1***')
}
