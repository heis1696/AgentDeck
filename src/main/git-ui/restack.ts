// Restack 主进程实现（阶段 4）：把当前分支 from..HEAD 的本地提交非交互地重放到新基底 onto 之上。
// - planRestack 只读：merge-base / log / rev-list 探针 + 一次性对象库 merge-tree 冲突预检（复刻
//   merge-preview.ts 的 mode='rebase' 净变更近似），不留任何 .git 现场；
// - restack 经 write() 漏斗执行：复核 HEAD 后跑 git -c core.editor=true rebase（GIT_EDITOR=true 不弹编辑器），
//   冲突时保留变基现场交给既有冲突流程；绝不 --force、绝不自动 --skip、绝不 --autostash。
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { sanitizeGitOutput } from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'
import type {
  GitRestackData, GitRestackInput, GitRestackPlanCommit, GitRestackPlanData, GitRestackPlanRequest,
  GitUiErrorCode, GitUiResult
} from '../../shared/git-ui'
import { runGitStream, type GitStreamResult } from './exec'
import type { WriteContext } from './commit'
import { detectConflict, type RepoContext } from './guard'
import { GIT_PROGRESS_POLICIES } from './progress'

type GitResult = Awaited<ReturnType<RepoContext['git']>> & { cancelled?: boolean; timedOut?: boolean; outputId?: string }
type GitRunner = (args: string[], opts?: { maxBytes?: number }) => Promise<GitResult>
const MAX_OUTPUT = 64 * 1024 * 1024
/** 单次 Restack 允许重放的提交上限（与交互式变基一致） */
const MAX_RESTACK_COMMITS = 2000
/** --update-refs 需要 git >= 2.38 */
const UPDATE_REFS_MINOR = 38
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const PREFLIGHT_TIMEOUT_MS = 5000
const PREFLIGHT_MAX_BYTES = 1024 * 1024
const fallbackPreviewReason = '无法可靠预检该变基'

class RestackError extends Error {
  constructor(readonly code: GitUiErrorCode, message: string, readonly outputId?: string) { super(message) }
}

function fail(error: unknown): GitUiResult<never> {
  const code = error instanceof RestackError ? error.code : 'git-failed'
  return {
    ok: false,
    code,
    error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 2000),
    ...(error instanceof RestackError && error.outputId ? { outputId: error.outputId } : {}),
    ...(code === 'cancelled' ? { cancelled: true } : {})
  }
}

function checked(result: GitResult, action: string): string {
  if (result.cancelled) throw new RestackError('cancelled', `${action}已取消`, result.outputId)
  if (!result.ok || result.truncated) {
    const timedOut = result.timedOut === true || /\btimed?\s*out\b|\btimeout\b/i.test(result.stderr)
    throw new RestackError(
      timedOut ? 'timeout' : 'git-failed',
      `${action}失败：${result.truncated ? 'Git 输出超出安全限制' : result.stderr.trim() || result.stdout.trim() || 'Git 命令失败'}`,
      result.outputId
    )
  }
  return result.stdout
}

const posix = (p: string) => p.replace(/\\/g, '/')

/** 被其它 worktree 检出的本地分支名（与 git --update-refs 的跳过行为一致） */
function parseWorktreeBranchesElsewhere(raw: string, currentDir: string): Set<string> {
  const occupied = new Set<string>()
  const currentKey = sharedPathKey(currentDir)
  let worktreePath = ''
  for (const token of raw.split('\0')) {
    if (!token) { worktreePath = ''; continue }
    if (token.startsWith('worktree ')) {
      worktreePath = token.slice(9)
    } else if (token.startsWith('branch refs/heads/') && worktreePath && sharedPathKey(worktreePath) !== currentKey) {
      occupied.add(token.slice('branch refs/heads/'.length))
    }
  }
  return occupied
}

let cachedUpdateRefs: boolean | undefined
async function supportsUpdateRefs(git: GitRunner): Promise<boolean> {
  if (cachedUpdateRefs !== undefined) return cachedUpdateRefs
  try {
    const version = await git(['--version'], { maxBytes: 256 })
    if (!version.ok || version.truncated) return false
    const match = /git version (\d+)\.(\d+)/i.exec(version.stdout)
    if (!match) return false
    const major = Number.parseInt(match[1], 10)
    const minor = Number.parseInt(match[2], 10)
    cachedUpdateRefs = major > 2 || (major === 2 && minor >= UPDATE_REFS_MINOR)
    return cachedUpdateRefs
  } catch {
    return false
  }
}

/** onto / from 都必须是当前仓库中存在的完整提交 SHA，否则 bad-request */
async function resolveRestackSha(git: GitRunner, sha: string, label: string): Promise<string> {
  if (typeof sha !== 'string' || !OID.test(sha)) throw new RestackError('bad-request', `${label}必须是完整的提交 SHA`)
  const probe = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{commit}`])
  if (probe.cancelled || probe.truncated || (!probe.ok && probe.code !== 1)) checked(probe, `校验${label}`)
  if (!probe.ok) throw new RestackError('bad-request', `${label}不存在：${sha.slice(0, 7)}`)
  return probe.stdout.trim().toLowerCase()
}

/** from 缺省时取 merge-base(onto, HEAD)；无共同祖先返回 undefined（由调用方给 blocked / bad-request） */
async function resolveFrom(git: GitRunner, input: { from?: string }, onto: string): Promise<string | undefined> {
  if (input.from !== undefined) return resolveRestackSha(git, input.from, '旧基底')
  const base = await git(['merge-base', onto, 'HEAD'])
  if (base.cancelled || base.truncated || (!base.ok && base.code !== 1)) checked(base, '计算合并基点')
  if (!base.ok) return undefined
  const sha = base.stdout.trim().toLowerCase()
  return OID.test(sha) ? sha : undefined
}

function conflictLabel(conflict: NonNullable<Awaited<ReturnType<typeof detectConflict>>>): string {
  return conflict === 'rebase' ? '变基' : conflict === 'merge' ? '合并' : conflict === 'cherry-pick' ? '拣选' : '撤销'
}

type PreflightGit = (args: string[]) => Promise<GitStreamResult>
type RestackSimulation =
  | { outcome: 'clean' }
  | { outcome: 'conflict'; conflictFiles: string[] }
  | { outcome: 'unknown'; reason?: string }

/** 一次性对象库里的 merge-tree 预检（复刻 merge-preview.ts 的隔离与合并属性/config 检查）：模拟把 HEAD 相对 from 的净变更重放到 onto */
async function simulateRestackMergeTree(git: PreflightGit, onto: string, headSha: string, from: string): Promise<RestackSimulation> {
  const unknown: RestackSimulation = { outcome: 'unknown' }
  const files = await Promise.all([onto, headSha, from].map(ref => git(['ls-tree', '-r', '--name-only', '-z', ref])))
  if (files.some(result => result.stdout.split('\0').some(name => name === '.gitattributes' || name.endsWith('/.gitattributes')))) {
    return { outcome: 'unknown', reason: '仓库包含合并属性，无法安全模拟' }
  }
  if (files.some(result => !result.ok || result.truncated)) {
    return { outcome: 'unknown', reason: files.some(result => result.timedOut) ? '检查合并属性超时' : '无法可靠检查合并属性' }
  }
  const config = await git(['config', '--get-regexp', '^(merge\\.|core\\.attributesfile$)'])
  if (config.ok || config.code !== 1 || config.truncated) {
    return { outcome: 'unknown', reason: '合并配置需人工核对，无法可靠模拟' }
  }
  const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const commonDir = common.stdout.trim()
  if (!common.ok || common.truncated || !path.isAbsolute(commonDir)) return unknown
  if (await stat(path.join(commonDir, 'info', 'attributes')).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) {
    return { outcome: 'unknown', reason: '仓库包含本地合并属性，无法安全模拟' }
  }

  let temporary = ''
  try {
    temporary = await mkdtemp(path.join(os.tmpdir(), 'agentdeck-restack-preview-'))
    const emptyConfig = path.join(temporary, 'empty-config')
    await writeFile(emptyConfig, '')
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' })
    const run = (args: string[]) => promisify(execFile)('git', args, {
      cwd: temporary, env, timeout: PREFLIGHT_TIMEOUT_MS, maxBuffer: PREFLIGHT_MAX_BYTES, windowsHide: true
    })
    const format = onto.length === 64 ? ['--object-format=sha256'] : []
    await run(['init', '--bare', ...format, '.'])
    await mkdir(path.join(temporary, 'objects', 'info'), { recursive: true })
    await writeFile(path.join(temporary, 'objects', 'info', 'alternates'), path.join(commonDir, 'objects') + '\n')
    try {
      const result = await run(['-c', `core.attributesFile=${emptyConfig}`, 'merge-tree', '--write-tree', '-z', `--merge-base=${from}`, onto, headSha])
      const treeSha = result.stdout.split('\0')[0].trim()
      return OID.test(treeSha) ? { outcome: 'clean' } : unknown
    } catch (error) {
      const failure = error as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean }
      if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { outcome: 'unknown', reason: '合并模拟输出超出限制' }
      if (failure.killed) return { outcome: 'unknown', reason: '合并模拟超时' }
      if (failure.code === 129 && /\b(?:write-tree|merge-base)\b/.test(failure.stderr ?? '')) {
        return { outcome: 'unknown', reason: '当前 Git 版本不支持所需的合并模拟选项' }
      }
      if (failure.code !== 1 || typeof failure.stdout !== 'string') return unknown
      // NUL 分隔的 tree ID 与冲突条目先于提示信息出现
      const fields = failure.stdout.split('\0')
      if (!OID.test(fields[0] || '')) return unknown
      const conflicts = new Set<string>()
      for (const field of fields.slice(1)) {
        if (!field) break
        const match = /^[0-7]+ [0-9a-f]+ [123]\t([\s\S]+)$/i.exec(field)
        if (!match) return unknown
        conflicts.add(match[1])
      }
      return conflicts.size ? { outcome: 'conflict', conflictFiles: [...conflicts] } : unknown
    }
  } catch {
    return unknown
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => {})
  }
}

export async function planRestack(ctx: RepoContext, input: GitRestackPlanRequest): Promise<GitUiResult<GitRestackPlanData>> {
  try {
    const git: GitRunner = ctx.git
    const onto = await resolveRestackSha(git, input.onto, '新基底')
    const [headProbe, branchProbe] = await Promise.all([
      git(['rev-parse', '--verify', '--quiet', 'HEAD']),
      git(['symbolic-ref', '--quiet', '--short', 'HEAD'])
    ])
    if (headProbe.cancelled || headProbe.truncated || (!headProbe.ok && headProbe.code !== 1)) checked(headProbe, '读取 HEAD')
    if (branchProbe.cancelled || branchProbe.truncated || (!branchProbe.ok && branchProbe.code !== 1)) checked(branchProbe, '读取当前分支')
    const headSha = headProbe.ok ? headProbe.stdout.trim().toLowerCase() : ''
    const detached = !branchProbe.ok
    const branch = detached ? '' : branchProbe.stdout.trim()
    const updateRefsSupported = await supportsUpdateRefs(git)

    const blockedPlan = (reason: string, from = ''): GitUiResult<GitRestackPlanData> => ({
      ok: true,
      data: { branch, headSha, onto, from, commits: [], mergeCount: 0, upToDate: false, preview: 'unknown', conflictFiles: [], updateRefsSupported, movableBranches: [], blocked: reason }
    })

    if (detached) return blockedPlan('游离 HEAD 状态无法规划 Restack，请先切换到分支')
    const conflict = await detectConflict(ctx.gitDir)
    if (conflict) return blockedPlan(`已有进行中的${conflictLabel(conflict)}操作，请先完成或中止后再规划`)
    const dirty = await git(['status', '--porcelain', '--untracked-files=no'], { maxBytes: 16 * 1024 * 1024 })
    checked(dirty, '检查工作区')
    if (dirty.stdout.trim()) return blockedPlan('工作区有未提交的改动，请先提交或贮藏后再规划')
    if (!headSha) return blockedPlan('无法读取当前 HEAD，请确认仓库状态')

    const from = await resolveFrom(git, input, onto)
    if (!from) return blockedPlan('两分支无共同祖先，无法 Restack')

    // up-to-date：onto 已是 HEAD 祖先且没有待重放的普通提交（合并提交展平后也不会产生新内容）
    const [ancestor, ontoCountRaw, fromCountRaw] = await Promise.all([
      git(['merge-base', '--is-ancestor', onto, 'HEAD']),
      git(['rev-list', '--count', '--no-merges', `${onto}..HEAD`]),
      git(['rev-list', '--count', '--no-merges', `${from}..HEAD`])
    ])
    if (ancestor.cancelled || ancestor.truncated || (!ancestor.ok && ancestor.code !== 1)) checked(ancestor, '校验基底')
    const ontoCount = countOf(checked(ontoCountRaw, '统计待重放提交'))
    const fromCount = countOf(checked(fromCountRaw, '统计待重放提交'))
    const isAncestor = ancestor.ok
    if (isAncestor && ontoCount === 0) {
      return { ok: true, data: { branch, headSha, onto, from, commits: [], mergeCount: 0, upToDate: true, preview: 'clean', conflictFiles: [], updateRefsSupported, movableBranches: [] } }
    }
    if (fromCount > MAX_RESTACK_COMMITS) return blockedPlan('提交过多，请选择更近的基点', from)

    // 待重放提交（从旧到新，合并提交会被展平、不进清单）
    const logRaw = checked(await git(['log', '--reverse', '--date-order', '--no-merges', '--format=%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%s', `${from}..HEAD`], { maxBytes: MAX_OUTPUT }), '读取待重放提交')
    const commits: GitRestackPlanCommit[] = []
    for (const record of logRaw.split('\n')) {
      if (!record.trim()) continue
      const [sha, shortHash, parents, author, authorDate, subject] = record.split('\x1f')
      if (!sha || !OID.test(sha)) throw new RestackError('git-failed', '读取待重放提交输出格式无效')
      commits.push({
        sha: sha.toLowerCase(),
        shortHash: shortHash ?? '',
        subject: subject ?? '',
        author: author ?? '',
        authorDate: authorDate ?? '',
        parents: parents ? parents.split(' ').filter(Boolean) : []
      })
    }
    const mergesRaw = checked(await git(['rev-list', '--count', '--merges', `${from}..HEAD`]), '统计范围内合并提交')
    const mergeCount = countOf(mergesRaw)
    // movableBranches：from..HEAD 内指向这些提交、非当前分支、非其它 worktree 检出的本地分支
    const [rangeRaw, refsRaw, worktrees] = await Promise.all([
      git(['rev-list', `${from}..HEAD`], { maxBytes: MAX_OUTPUT }),
      git(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/'], { maxBytes: 2 * 1024 * 1024 }),
      git(['worktree', 'list', '--porcelain', '-z'], { maxBytes: 2 * 1024 * 1024 }).catch(() => null)
    ])
    const rangeSet = new Set(checked(rangeRaw, '读取变基范围').split('\n').map(sha => sha.trim().toLowerCase()).filter(Boolean))
    const occupied = worktrees?.ok && !worktrees.truncated ? parseWorktreeBranchesElsewhere(worktrees.stdout, ctx.dir) : new Set<string>()
    const movableBranches = checked(refsRaw, '读取本地分支').split('\n').flatMap(line => {
      const space = line.indexOf(' ')
      const name = space > 0 ? line.slice(0, space) : ''
      const tip = space > 0 ? line.slice(space + 1).trim().toLowerCase() : ''
      return name && tip && name !== branch && !occupied.has(name) && rangeSet.has(tip) ? [name] : []
    })

    // 冲突预检：一次性对象库 merge-tree，按净变更近似（base 取 from：分支栈场景即旧基底的树）
    const preflight: PreflightGit = args => runGitStream(ctx.dir, args, {
      timeoutMs: PREFLIGHT_TIMEOUT_MS, maxBytes: PREFLIGHT_MAX_BYTES, env: { GIT_NO_LAZY_FETCH: '1' }, repoDir: ctx.repoDir
    })
    const simulation = await simulateRestackMergeTree(preflight, onto, headSha, from)
    const preview = simulation.outcome === 'unknown' ? 'unknown' : simulation.outcome
    return {
      ok: true,
      data: {
        branch, headSha, onto, from, commits, mergeCount, upToDate: false,
        preview,
        conflictFiles: simulation.outcome === 'conflict' ? simulation.conflictFiles : [],
        ...(simulation.outcome === 'unknown' ? { previewReason: simulation.reason ?? fallbackPreviewReason } : {}),
        updateRefsSupported, movableBranches
      }
    }
  } catch (error) {
    return fail(error)
  }
}

const countOf = (stdout: string): number => Number.parseInt(stdout.trim(), 10) || 0

/** 被跳过的「已是上游内容」提交数：新 git 在 stderr 打 warning: skipped previously applied commit；旧版本在 stdout 打 dropping … already upstream / nothing to commit */
function countSkipped(result: { stdout: string; stderr: string }): number {
  return `${result.stdout}\n${result.stderr}`.split(/\r?\n/).filter(line =>
    (/dropping/i.test(line) && (/already upstream/i.test(line) || /nothing to commit/i.test(line)))
    || /skipped previously applied commit/i.test(line)
  ).length
}

export async function restack(write: WriteContext, input: GitRestackInput): Promise<GitUiResult<GitRestackData>> {
  try {
    const git: GitRunner = write.git
    // write() 漏斗已复核 expectedHeadSha / expectedBranch，这里对 HEAD 再复核一次（写前最后一道）
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'])
    if (head.cancelled || head.truncated || (!head.ok && head.code !== 1)) checked(head, '读取 HEAD')
    if (!head.ok || head.stdout.trim().toLowerCase() !== input.expectedHeadSha.toLowerCase()) {
      throw new RestackError('stale-ref', 'HEAD 已变化，请刷新后重新规划')
    }
    const oldHeadSha = head.stdout.trim().toLowerCase()
    const onto = await resolveRestackSha(git, input.onto, '新基底')
    const from = await resolveFrom(git, input, onto)
    if (!from) throw new RestackError('bad-request', '两分支无共同祖先，无法 Restack')

    const [branchProbe, conflict, dirty] = await Promise.all([
      git(['symbolic-ref', '--quiet', '--short', 'HEAD']),
      write.conflictKind(),
      git(['status', '--porcelain', '--untracked-files=no'], { maxBytes: 16 * 1024 * 1024 })
    ])
    if (branchProbe.cancelled || branchProbe.truncated || (!branchProbe.ok && branchProbe.code !== 1)) checked(branchProbe, '读取当前分支')
    if (!branchProbe.ok) throw new RestackError('bad-request', '游离 HEAD 状态无法 Restack，请先切换到分支')
    const branch = branchProbe.stdout.trim()
    if (conflict) throw new RestackError('bad-request', `已有进行中的${conflictLabel(conflict)}操作，请先完成或中止后再 Restack`)
    checked(dirty, '检查工作区')
    if (dirty.stdout.trim()) throw new RestackError('bad-request', '工作区有未提交的改动，请先提交或贮藏后再 Restack')

    // up-to-date：无需动仓库，直接成功
    const [ancestor, ontoCountRaw] = await Promise.all([
      git(['merge-base', '--is-ancestor', onto, 'HEAD']),
      git(['rev-list', '--count', '--no-merges', `${onto}..HEAD`])
    ])
    if (ancestor.cancelled || ancestor.truncated || (!ancestor.ok && ancestor.code !== 1)) checked(ancestor, '校验基底')
    if (ancestor.ok && countOf(checked(ontoCountRaw, '统计待重放提交')) === 0) {
      return {
        ok: true,
        data: { branch, onto, from, oldHeadSha, newHeadSha: oldHeadSha, replayed: 0, summary: `当前分支已基于新基底，无需变基（${branch}）` }
      }
    }

    if (input.updateRefs === true && !(await supportsUpdateRefs(git))) {
      throw new RestackError('bad-request', '当前 Git 版本过低（需要 2.38 以上），不支持同步移动分支（--update-refs）')
    }
    // from 已解析成 merge-base 或入参值：统一用 --onto 形式，不依赖 git 的 fork-point 启发式
    const args = [
      '-c', 'core.editor=true',
      'rebase',
      ...(input.updateRefs === true ? ['--update-refs'] : []),
      '--onto', onto, from
    ]
    const result = await write.git(args, {
      readOnly: false,
      env: { GIT_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0' },
      progressPolicy: GIT_PROGRESS_POLICIES.worktreeWrite,
      progressPhase: 'rebase',
      progressStage: 'writing',
      cancellable: false,
      maxBytes: MAX_OUTPUT
    })
    if (!result.ok) {
      // 变基现场（.git/rebase-merge）保留给既有冲突流程；绝不自动 --abort / --skip
      const kind = await write.conflictKind()
      const files = await git(['diff', '--name-only', '--diff-filter=U', '-z'], { maxBytes: MAX_OUTPUT })
      const conflictFiles = files.ok && !files.truncated ? files.stdout.split('\0').filter(Boolean) : []
      if (result.cancelled) return fail(new RestackError('cancelled', 'Restack 已取消', result.outputId))
      if (kind === 'rebase' || conflictFiles.length) {
        return {
          ok: false,
          code: 'conflict',
          error: sanitizeGitOutput(result.stderr.trim() || result.stdout.trim() || '变基发生冲突').slice(0, 2000),
          conflictKind: 'rebase',
          conflictFiles,
          ...(result.outputId ? { outputId: result.outputId } : {})
        }
      }
      checked(result, 'Restack')
    }
    const newHeadRaw = await git(['rev-parse', '--verify', '--quiet', 'HEAD'])
    if (newHeadRaw.cancelled || newHeadRaw.truncated || (!newHeadRaw.ok && newHeadRaw.code !== 1)) checked(newHeadRaw, '读取新 HEAD')
    if (!newHeadRaw.ok) throw new RestackError('git-failed', '变基后无法读取新 HEAD')
    const newHeadSha = newHeadRaw.stdout.trim().toLowerCase()
    const replayedRaw = checked(await git(['rev-list', '--count', '--no-merges', `${onto}..${newHeadSha}`]), '统计重放提交')
    const replayed = countOf(replayedRaw)
    const skipped = countSkipped(result)
    const summary = `已将 ${branch} 的 ${replayed} 个提交变基到新基底 ${onto.slice(0, 7)}${skipped > 0 ? `，跳过 ${skipped} 个已是上游内容的提交` : ''}`
    return {
      ok: true,
      data: { branch, onto, from, oldHeadSha, newHeadSha, replayed, ...(skipped > 0 ? { skipped } : {}), summary },
      ...(result.outputId ? { outputId: result.outputId } : {})
    }
  } catch (error) {
    return fail(error)
  }
}
