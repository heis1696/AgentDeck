// 只读的改动视图：快照、单文件 diff、工作区摘要、区间统计与改动摘录。
import fs from 'node:fs'
import path from 'node:path'
import type { WorkspaceGitSummary, FileDiffErrorCode, FileDiffResult } from '../../shared/contracts'
import type { TaskGitSnapshot, WorktreeInfo } from '../../shared/types'
import { readOnlyGitEnv, runGit, gitPerfArgs, gitError, runGitWithLockRetry } from './exec'
import { isGitRepo, branchHead } from './repo'
import { planGitOpTimeout } from './scale'

/** 工作区 git 概览（渲染契约 workspace:gitSummary）：三次轻量探测合成一张状态卡。
 *  派单页与任务详情用它回答「这个目录现在长什么样」——分支/领先落后/未提交计数/最近提交。
 *  非仓库、git 失败一律 ok:false 带码，绝不抛：UI 显示灰态而不是报错。
 *  porcelain v1 双字符 XY 解析：'??' 未跟踪；X 非 = 暂存改动；Y 非 = 未暂存改动。 */
export async function workspaceGitSummary(workdir: string): Promise<WorkspaceGitSummary> {
  const roEnv = readOnlyGitEnv()
  const inside = await runGit(workdir, ['rev-parse', '--is-inside-work-tree'], 10_000, roEnv)
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return { ok: false, code: 'not-a-repo', error: '该目录不是 git 仓库' }
  }
  const statusTimeout = await planGitOpTimeout(workdir, 'status')
  const status = await runGit(workdir, [...gitPerfArgs(), 'status', '--porcelain=v1', '-b', '--untracked-files=normal'], statusTimeout, roEnv)
  if (!status.ok) return { ok: false, code: 'git-failed', error: gitError(status) }
  let branch: string | undefined
  let ahead: number | undefined
  let behind: number | undefined
  let staged = 0
  let unstaged = 0
  let untracked = 0
  for (const line of status.stdout.split('\n')) {
    if (line.startsWith('## ')) {
      const header = line.slice(3)
      const track = /\[(?:ahead (\d+))?(?:,\s*)?(?:behind (\d+))?\]/.exec(header)
      branch = header.split('...')[0].replace(/\s*\[.*$/, '').trim() || undefined
      ahead = track?.[1] ? Number(track[1]) : undefined
      behind = track?.[2] ? Number(track[2]) : undefined
      continue
    }
    if (line.length < 2) continue
    const x = line[0]
    const y = line[1]
    if (x === '?' && y === '?') { untracked++; continue }
    if (x !== ' ') staged++
    if (y !== ' ') unstaged++
  }
  let lastCommit: WorkspaceGitSummary['lastCommit']
  const log = await runGit(workdir, ['log', '-1', '--format=%h%x1f%s%x1f%cr'], 10_000)
  if (log.ok && log.stdout.trim()) {
    const [hash, subject, when] = log.stdout.trim().split('\x1f')
    lastCommit = { hash: hash ?? '', subject: subject ?? '', when: when ?? '' }
  }
  return { ok: true, branch, ahead, behind, staged, unstaged, untracked, lastCommit }
}

export interface GitSnapshotResult {
  diff: string
  stat: string
  snapshot: TaskGitSnapshot
}

function snapshotFailure(scope: TaskGitSnapshot['scope'], state: 'error' | 'unavailable', reason: string): GitSnapshotResult {
  return { diff: '', stat: '', snapshot: { scope, state, reason, capturedAt: Date.now() } }
}

function snapshotSuccess(scope: TaskGitSnapshot['scope'], diff: string, stat: string): GitSnapshotResult {
  return {
    diff: diff.slice(0, 200_000),
    stat: stat.slice(0, 10_000),
    snapshot: {
      scope, state: diff.trim() || stat.trim() ? 'available' : 'clean', capturedAt: Date.now(),
      truncated: diff.length > 200_000 || stat.length > 10_000
    }
  }
}

export async function snapshotGitAfter(workdir: string): Promise<GitSnapshotResult> {
  if (!workdir) return snapshotFailure('workspace', 'unavailable', '此任务未绑定工作目录。')
  // Let Git resolve worktrees, ceilings and filesystem boundaries itself.
  // Fix only this probe's diagnostic language; do not change the host locale.
  const probeEnv: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C', GIT_OPTIONAL_LOCKS: '0' }
  const repo = await runGit(workdir, ['rev-parse', '--is-inside-work-tree'], 15000, probeEnv)
  if (!repo.ok) {
    return repo.code === 128 && /^fatal: not a git repository \(or any\b/m.test(repo.stderr)
      ? snapshotFailure('workspace', 'unavailable', '工作目录不是 Git 仓库。')
      : snapshotFailure('workspace', 'error', gitError(repo))
  }
  if (repo.stdout.trim() !== 'true') return snapshotFailure('workspace', 'unavailable', '工作目录不是 Git 工作区。')
  const statusTimeout = await planGitOpTimeout(workdir, 'status')
  // Include both index and working-tree changes, including an unborn HEAD.
  const [diff, stat, stagedDiff, stagedStat, untracked] = await Promise.all([
    runGit(workdir, [...gitPerfArgs(), 'diff', '--no-ext-diff', '--no-textconv'], statusTimeout, probeEnv, true),
    runGit(workdir, [...gitPerfArgs(), 'diff', '--no-ext-diff', '--no-textconv', '--stat'], statusTimeout, probeEnv, true),
    runGit(workdir, [...gitPerfArgs(), 'diff', '--cached', '--no-ext-diff', '--no-textconv'], statusTimeout, probeEnv, true),
    runGit(workdir, [...gitPerfArgs(), 'diff', '--cached', '--no-ext-diff', '--no-textconv', '--stat'], statusTimeout, probeEnv, true),
    runGit(workdir, ['ls-files', '--others', '--exclude-standard', '-z'], statusTimeout, probeEnv, true)
  ])
  const failed = [diff, stat, stagedDiff, stagedStat, untracked].find((result) => !result.ok)
  if (failed) return snapshotFailure('workspace', 'error', gitError(failed))
  const paths = untracked.stdout.split('\0').filter(Boolean)
  const untrackedBlock = paths.length ? '# 未跟踪文件:\n' + paths.map((file) => `+ ${JSON.stringify(file)}`).join('\n') : ''
  return snapshotSuccess('workspace',
    [diff.stdout.trim(), stagedDiff.stdout.trim(), untrackedBlock].filter(Boolean).join('\n'),
    [stat.stdout.trim(), stagedStat.stdout.trim(), paths.length ? `未跟踪: ${paths.length} 个文件` : ''].filter(Boolean).join('\n'))
}

// ---- 单文件未提交 diff（编辑详情：渲染层右侧只读代码分页） ----

/** 展示用 diff 文本上限（字符，256KB）：超出按行截断并置 truncated；± 行数仍按全量 numstat 统计。 */
export const FILE_DIFF_MAX_CHARS = 256 * 1024

const FILE_DIFF_TIMEOUT_MS = 15000

/** core.quotepath=false：中文文件名不转义成 \346\226\207 八进制串，渲染层直接可读。
 *  --no-ext-diff：用户全局配置的外部 diff 驱动（difftastic 等）不劫持输出。 */
const FILE_DIFF_PREFIX = ['-c', 'core.quotepath=false'] as const
const FILE_DIFF_OPTS = ['--no-ext-diff', '--unified=3'] as const

/** 统一失败形状：渲染层永远拿到完整字段，不必处理 reject。 */
export function fileDiffFailure(file: string, code: FileDiffErrorCode, error: string): FileDiffResult {
  return { ok: false, file, additions: 0, deletions: 0, diff: '', binary: false, truncated: false, code, error }
}

function fileDiffClean(file: string): FileDiffResult {
  return { ok: true, file, additions: 0, deletions: 0, diff: '', binary: false, truncated: false, note: 'clean' }
}

/** 仓库相对路径归一化：反斜杠转正斜杠；拒绝绝对路径/盘符/`..` 逃逸。
 *  IPC 边界已校验一次，这里再兜一层（本函数也被非 IPC 调用方复用）。 */
export function normalizeRepoFilePath(file: string): string | null {
  const raw = String(file ?? '').trim().replace(/\\/g, '/')
  if (!raw || raw.includes('\0')) return null
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null
  const segments: string[] = []
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') return null
    segments.push(segment)
  }
  return segments.length ? segments.join('/') : null
}

/** 解析 `--numstat`：`<+>\t<->\t<path>`；二进制行是 `-\t-`（行数不可数，只置 binary）。 */
function parseNumstat(stdout: string): { additions: number; deletions: number; binary: boolean; entries: number } {
  let additions = 0
  let deletions = 0
  let binary = false
  let entries = 0
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    entries++
    const [added, removed] = line.split('\t')
    if (added === '-' || removed === '-') { binary = true; continue }
    const plus = Number.parseInt(added ?? '', 10)
    const minus = Number.parseInt(removed ?? '', 10)
    if (Number.isInteger(plus)) additions += plus
    if (Number.isInteger(minus)) deletions += minus
  }
  return { additions, deletions, binary, entries }
}

function isBinaryDiff(text: string): boolean {
  return /(^|\n)Binary files /.test(text) || text.includes('GIT binary patch')
}

/** 多段 diff 按序拼接（未暂存在前、已暂存在后），每段补齐结尾换行。 */
function joinDiffSections(sections: string[]): string {
  return sections
    .filter((text) => text.trim() !== '')
    .map((text) => (text.endsWith('\n') ? text : `${text}\n`))
    .join('')
}

/** 超限按行截断（保留结尾换行，避免半行）。 */
function truncateDiff(text: string): { diff: string; truncated: boolean } {
  if (text.length <= FILE_DIFF_MAX_CHARS) return { diff: text, truncated: false }
  const head = text.slice(0, FILE_DIFF_MAX_CHARS)
  const boundary = head.lastIndexOf('\n')
  return { diff: boundary >= 0 ? head.slice(0, boundary + 1) : head, truncated: true }
}

/** 单文件未提交改动的统一 diff（git 权威，只读，不改索引）。
 *  - 未暂存段 `git diff --unified=3 -- <file>`：索引 → 工作区
 *  - 已暂存段 `git diff --cached --unified=3 -- <file>`：HEAD → 索引
 *  两段按序拼接（未跟踪新文件改走 `--no-index`，git 退出码 1 = 有差异，属正常）。
 *  失败一律返回 fileDiffFailure（带 code），不抛异常。 */
export async function fileDiff(workdir: string, file: string): Promise<FileDiffResult> {
  const relative = normalizeRepoFilePath(file)
  if (!relative) return fileDiffFailure(String(file ?? ''), 'bad-request', '文件路径必须是仓库相对路径')
  if (!workdir) return fileDiffFailure(relative, 'no-workdir', '任务没有绑定工作目录')
  let stat: fs.Stats | null = null
  try { stat = fs.statSync(workdir) } catch { stat = null }
  if (!stat?.isDirectory()) return fileDiffFailure(relative, 'no-workdir', `工作目录不存在或不是目录: ${workdir}`)
  if (!(await isGitRepo(workdir))) return fileDiffFailure(relative, 'not-a-repo', '工作目录不是 Git 仓库')

  const tracked = (await runGit(workdir, ['ls-files', '--error-unmatch', '--', relative], FILE_DIFF_TIMEOUT_MS)).ok
  if (!tracked) {
    let exists = false
    try { exists = fs.statSync(path.resolve(workdir, relative)).isFile() } catch { exists = false }
    if (!exists) return fileDiffFailure(relative, 'file-missing', `文件不存在: ${relative}`)
    // 未跟踪新文件不在 `git diff` 视野内：用 --no-index 对 /dev/null 生成「新增整文件」diff
    // （注意用相对路径，否则 git 会把绝对路径写进 +++ 头）
    const [text, numstat] = await Promise.all([
      runGit(workdir, [...FILE_DIFF_PREFIX, 'diff', '--no-index', ...FILE_DIFF_OPTS, '--', '/dev/null', relative], FILE_DIFF_TIMEOUT_MS),
      runGit(workdir, [...FILE_DIFF_PREFIX, 'diff', '--no-index', '--numstat', '--', '/dev/null', relative], FILE_DIFF_TIMEOUT_MS)
    ])
    const failed = [text, numstat].find((result) => !result.ok && result.code !== 1)
    if (failed) return fileDiffFailure(relative, 'git-failed', gitError(failed))
    const counts = parseNumstat(numstat.stdout)
    const binary = counts.binary || isBinaryDiff(text.stdout)
    const { diff, truncated } = truncateDiff(binary ? '' : joinDiffSections([text.stdout]))
    return { ok: true, file: relative, additions: counts.additions, deletions: counts.deletions, diff, binary, truncated }
  }

  const [unstaged, staged, unstagedStat, stagedStat] = await Promise.all([
    runGit(workdir, [...FILE_DIFF_PREFIX, 'diff', ...FILE_DIFF_OPTS, '--', relative], FILE_DIFF_TIMEOUT_MS),
    runGit(workdir, [...FILE_DIFF_PREFIX, 'diff', '--cached', ...FILE_DIFF_OPTS, '--', relative], FILE_DIFF_TIMEOUT_MS),
    // numstat 与 diff 分开取：截断只影响展示文本，± 行数始终是全量真值
    runGit(workdir, [...FILE_DIFF_PREFIX, 'diff', '--numstat', '--', relative], FILE_DIFF_TIMEOUT_MS),
    runGit(workdir, [...FILE_DIFF_PREFIX, 'diff', '--cached', '--numstat', '--', relative], FILE_DIFF_TIMEOUT_MS)
  ])
  const failed = [unstaged, staged, unstagedStat, stagedStat].find((result) => !result.ok)
  if (failed) return fileDiffFailure(relative, 'git-failed', gitError(failed))
  const unstagedCounts = parseNumstat(unstagedStat.stdout)
  const stagedCounts = parseNumstat(stagedStat.stdout)
  // 文件存在但没有未提交改动：交渲染层回退事件里的 +/- 参数快照
  if (unstagedCounts.entries + stagedCounts.entries === 0) return fileDiffClean(relative)
  const binary = unstagedCounts.binary || stagedCounts.binary || isBinaryDiff(unstaged.stdout) || isBinaryDiff(staged.stdout)
  const { diff, truncated } = truncateDiff(binary ? '' : joinDiffSections([unstaged.stdout, staged.stdout]))
  return {
    ok: true,
    file: relative,
    additions: unstagedCounts.additions + stagedCounts.additions,
    deletions: unstagedCounts.deletions + stagedCounts.deletions,
    diff,
    binary,
    truncated
  }
}

/** 计算两次提交之间的简洁改动统计（供子单追问回灌展示本轮增量改动） */
export async function gitRangeStat(
  wtDir: string,
  fromRef: string,
  toRef = 'HEAD',
  maxLines = 30,
  maxChars = 800
): Promise<{ ok: boolean; stat: string; truncated: boolean }> {
  if (!wtDir || !fromRef) return { ok: false, stat: '', truncated: false }
  const statusTimeout = await planGitOpTimeout(wtDir, 'status')
  const res = await runGit(wtDir, [...gitPerfArgs(), 'diff', '--no-ext-diff', '--no-textconv', '--stat', `${fromRef}..${toRef}`], statusTimeout, readOnlyGitEnv(), true)
  if (!res.ok) return { ok: false, stat: '', truncated: false }
  const lines = res.stdout.replace(/\n$/, '').split('\n').filter((line) => line.trim() !== '')
  if (!lines.length) return { ok: true, stat: '', truncated: false }
  const kept: string[] = []
  let used = 0
  let truncated = false
  for (const line of lines) {
    if (kept.length >= maxLines || used + line.length + 1 > maxChars) {
      truncated = kept.length < lines.length
      break
    }
    kept.push(line)
    used += line.length + 1
  }
  return { ok: true, stat: kept.join('\n'), truncated }
}

export interface DiffNameOnlyResult {
  ok: boolean
  paths: string[]
  reason?: string
}

/** 只读计算两个提交之间的全部改动文件路径（仓库相对正斜杠路径；禁用重命名检测使重命名天然拆成新旧两条路径）。
 *  用于 C v1 回灌越界清单实算（baseSha → branchHead），沿用只读命令的 fscache 约定与 NUL 严格校验。 */
export async function diffNameOnlyBetween(
  repoDir: string,
  baseSha: string,
  headSha: string
): Promise<DiffNameOnlyResult> {
  const dir = repoDir?.trim()
  const base = baseSha?.trim()
  const head = headSha?.trim()
  if (!dir || !base || !head) {
    return { ok: false, paths: [], reason: '缺少仓库路径或对比提交 SHA' }
  }
  if (base.startsWith('-') || head.startsWith('-')) {
    return { ok: false, paths: [], reason: '提交引用格式非法' }
  }
  const timeout = await planGitOpTimeout(dir, 'status')
  const res = await runGitWithLockRetry(
    dir,
    [
      ...gitPerfArgs(true),
      'diff',
      '--no-relative',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      '--name-only',
      '-z',
      base,
      head,
      '--'
    ],
    timeout,
    readOnlyGitEnv(),
    true
  )
  if (!res.ok) {
    return { ok: false, paths: [], reason: gitError(res) }
  }
  if (res.stdout !== '' && !res.stdout.endsWith('\0')) {
    return { ok: false, paths: [], reason: 'git diff 输出未以 NUL 正常结束，疑似截断' }
  }
  if (res.stdout.includes('\ufffd')) {
    return { ok: false, paths: [], reason: 'git diff 路径包含无法解码的字符' }
  }
  const paths = res.stdout === '' ? [] : res.stdout.slice(0, -1).split('\0').filter(Boolean)
  return { ok: true, paths }
}

// ---- 队员终态回灌的改动摘录（只读；集成期 commitAll 在循环后才跑，反馈时全是未提交改动） ----

export interface WorktreeChangeDigest {
  ok: boolean
  branch: string
  /** diff 基线（worktree 创建点的 baseSha；缺失时退回 HEAD） */
  baseSha: string
  stat: string
  statTruncated: boolean
  /** `--name-status` 改动清单：A/M/D/R 逐文件一行，二进制文件也占一行——diff 摘录
   *  被文本改动挤掉时，二进制/删除等改动仍凭这份清单可见 */
  nameStatus: string
  nameStatusTruncated: boolean
  diff: string
  diffTruncated: boolean
  untracked: string[]
  untrackedTruncated: boolean
  reason?: string
}

export interface WorktreeChangeDigestBudgets {
  /** diff 摘要字符预算（超限按行截断并留标记） */
  diffChars: number
  /** 文件清单行数上限 */
  statLines: number
  /** 文件清单字符预算（超长路径的清单也要截） */
  statChars: number
  /** 未跟踪文件名数量上限 */
  untrackedNames: number
  /** name-status 清单行数上限（缺省 40） */
  nameStatusLines?: number
}

/** 对 worktree 基线 sha 做 `git diff`（覆盖已暂存+未暂存的已跟踪改动）并列出未跟踪文件。
 *  全程只读；任何 git 失败都降级为 ok:false——回灌绝不因摘录失败而阻塞。 */
export async function worktreeChangeDigest(
  wtDir: string,
  meta: Pick<WorktreeInfo, 'branch' | 'baseSha'>,
  budgets: WorktreeChangeDigestBudgets
): Promise<WorktreeChangeDigest> {
  const empty = (reason: string): WorktreeChangeDigest => ({
    ok: false, branch: meta?.branch ?? '', baseSha: meta?.baseSha ?? '',
    stat: '', statTruncated: false, nameStatus: '', nameStatusTruncated: false,
    diff: '', diffTruncated: false, untracked: [], untrackedTruncated: false, reason
  })
  if (!wtDir) return empty('no workdir')
  const baseRef = meta?.baseSha || 'HEAD'
  const statusTimeout = await planGitOpTimeout(wtDir, 'status')
  const roEnv = readOnlyGitEnv()
  const perf = gitPerfArgs()
  const [stat, diff, nameStatus, untracked] = await Promise.all([
    runGit(wtDir, [...perf, 'diff', '--no-ext-diff', '--no-textconv', '--stat', baseRef], statusTimeout, roEnv, true),
    runGit(wtDir, [...perf, 'diff', '--no-ext-diff', '--no-textconv', baseRef], statusTimeout, roEnv, true),
    runGit(wtDir, [...perf, 'diff', '--no-ext-diff', '--no-textconv', '--name-status', baseRef], statusTimeout, roEnv, true),
    runGit(wtDir, [...perf, 'ls-files', '--others', '--exclude-standard', '-z'], statusTimeout, roEnv, true)
  ])
  if (!stat.ok || !diff.ok || !nameStatus.ok) return empty(gitError(!stat.ok ? stat : !diff.ok ? diff : nameStatus))
  const untrackedPaths = untracked.ok ? untracked.stdout.split('\0').filter(Boolean) : []
  const cutLines = (text: string, maxLines: number, maxChars: number): { text: string; truncated: boolean } => {
    const lines = text.replace(/\n$/, '').split('\n').filter((line) => line.trim() !== '')
    const kept: string[] = []
    let used = 0
    let truncated = false
    for (const line of lines) {
      if (kept.length >= maxLines || used + line.length + 1 > maxChars) {
        truncated = kept.length < lines.length
        break
      }
      kept.push(line)
      used += line.length + 1
    }
    return { text: kept.join('\n'), truncated }
  }
  const cutDiff = (text: string): { text: string; truncated: boolean } => {
    if (text.length <= budgets.diffChars) return { text: text.replace(/\n$/, ''), truncated: false }
    const head = text.slice(0, budgets.diffChars)
    const boundary = head.lastIndexOf('\n')
    return { text: (boundary > 0 ? head.slice(0, boundary) : head).replace(/\n$/, ''), truncated: true }
  }
  const statCut = cutLines(stat.stdout, budgets.statLines, budgets.statChars)
  const nameStatusCut = cutLines(nameStatus.stdout, budgets.nameStatusLines ?? 40, Number.MAX_SAFE_INTEGER)
  const diffCut = cutDiff(diff.stdout)
  return {
    ok: true,
    branch: meta?.branch ?? '',
    baseSha: baseRef,
    stat: statCut.text,
    statTruncated: statCut.truncated,
    nameStatus: nameStatusCut.text,
    nameStatusTruncated: nameStatusCut.truncated,
    diff: diffCut.text,
    diffTruncated: diffCut.truncated,
    untracked: untrackedPaths.slice(0, budgets.untrackedNames),
    untrackedTruncated: untrackedPaths.length > budgets.untrackedNames
  }
}

/** 集成分支 vs 基线分支的总 diff（leader 任务展示用） */
export async function branchDiffSummary(
  repoDir: string,
  baseBranch: string,
  integrationBranch: string
): Promise<GitSnapshotResult> {
  const statusTimeout = await planGitOpTimeout(repoDir, 'status')
  const roEnv = readOnlyGitEnv()
  const perf = gitPerfArgs()
  const [stat, diff, head] = await Promise.all([
    runGit(repoDir, [...perf, 'diff', '--no-ext-diff', '--no-textconv', '--stat', `${baseBranch}...${integrationBranch}`], statusTimeout, roEnv, true),
    runGit(repoDir, [...perf, 'diff', '--no-ext-diff', '--no-textconv', `${baseBranch}...${integrationBranch}`], statusTimeout, roEnv, true),
    branchHead(repoDir, integrationBranch)
  ])
  const failed = [stat, diff].find((result) => !result.ok)
  if (failed) return snapshotFailure('integration', 'error', gitError(failed))
  const result = snapshotSuccess('integration', diff.stdout, stat.stdout.trim())
  // 记录采集时点的分支 HEAD：finalizer 据此直接观测「集成分支没动」，不从工作副本干净推断
  result.snapshot.headSha = head || undefined
  return result
}
