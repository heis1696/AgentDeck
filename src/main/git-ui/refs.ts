import path from 'node:path'
import { constants } from 'node:fs'
import { lstat, open, realpath, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { sanitizeGitOutput } from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'
import type { GitBranchOpData, GitBranchOpInput, GitConflictKind, GitIgnoreData, GitIgnoreInput, GitRefsData, GitRevealFileData, GitRevealFileInput, GitStashOpData, GitStashOpInput, GitTagOpData, GitTagOpInput, GitUiErrorCode, GitUiResult } from '../../shared/git-ui'
import { validateFiles, type WriteContext } from './commit'
import type { RepoContext } from './guard'
import { GIT_PROGRESS_POLICIES } from './progress'

type Git = RepoContext['git']
type Result = Awaited<ReturnType<Git>>
type Failure = Extract<GitUiResult<never>, { ok: false }>
const BLOCKED_OPEN_EXTENSIONS = new Set(['.exe', '.bat', '.cmd', '.com', '.msi', '.msp', '.ps1', '.psm1', '.psd1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.scr', '.hta', '.lnk', '.reg', '.pif', '.msc', '.cpl', '.jar', '.app', '.sh', '.command'])
class RefError extends Error {
  constructor(
    message: string,
    readonly code: GitUiErrorCode = 'git-failed',
    readonly outputId?: string,
    readonly interruptedWrite?: boolean,
    readonly staleLockDetected?: boolean
  ) { super(message) }
}
function fail(error: unknown): Failure {
  const issue = error instanceof RefError ? error : new RefError(error instanceof Error ? error.message : String(error))
  return {
    ok: false,
    code: issue.code,
    error: sanitizeGitOutput(issue.message).slice(0, 2000),
    ...(issue.outputId ? { outputId: issue.outputId } : {}),
    ...(issue.code === 'cancelled' ? { cancelled: true } : {}),
    ...(issue.interruptedWrite ? { interruptedWrite: true } : {}),
    ...(issue.staleLockDetected ? { staleLockDetected: true } : {})
  }
}
function check(result: Result, action: string): void {
  const extra = result as Result & { cancelled?: boolean; timedOut?: boolean; interruptedWrite?: boolean; staleLockDetected?: boolean; outputId?: string }
  if (extra.cancelled) throw new RefError(`${action}已取消`, 'cancelled', extra.outputId, extra.interruptedWrite, extra.staleLockDetected)
  if (!result.ok || result.truncated) {
    const timedOut = extra.timedOut === true || /\btimed?\s*out\b|\btimeout\b/i.test(result.stderr)
    throw new RefError(
      `${action}失败：${result.truncated ? '输出超出限制' : result.stderr.trim() || result.stdout.trim() || 'Git 命令失败'}`,
      timedOut ? 'timeout' : 'git-failed',
      extra.outputId,
      extra.interruptedWrite,
      extra.staleLockDetected
    )
  }
}
function safeName(name: string): void {
  if (typeof name !== 'string' || !name || name.startsWith('-') || /[\x00-\x20\x7f~^:?*[\\]/.test(name) || name.includes('..') || name.includes('@{')) throw new RefError('无效的引用名称', 'bad-request')
}
async function branchName(git: Git, name: string): Promise<void> {
  safeName(name)
  const result = await git(['check-ref-format', '--branch', name])
  if (!result.ok || result.truncated || result.stdout.trim() !== name) throw new RefError('无效的分支名称', 'bad-request')
}
async function exactRef(git: Git, ref: string): Promise<void> {
  const result = await git(['show-ref', '--verify', '--quiet', ref])
  if (!result.ok || result.truncated) throw new RefError('引用不存在', 'not-found')
}
async function localOrRemoteRef(git: Git, name: string): Promise<string> {
  const local = await git(['show-ref', '--verify', '--quiet', `refs/heads/${name}`])
  if (local.ok && !local.truncated) return `refs/heads/${name}`
  const remote = await git(['show-ref', '--verify', '--quiet', `refs/remotes/${name}`])
  if (remote.ok && !remote.truncated) return `refs/remotes/${name}`
  throw new RefError('引用不存在', 'not-found')
}
async function commitRef(git: Git, ref: string): Promise<string> {
  safeName(ref)
  const result = await git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])
  if (!result.ok || result.truncated || !/^[0-9a-f]{40,64}$/i.test(result.stdout.trim())) throw new RefError('目标不是有效的提交', 'bad-request')
  return result.stdout.trim()
}
async function conflict(git: Git, result: Result, kind?: GitConflictKind): Promise<Failure> {
  const files = await git(['diff', '--name-only', '--diff-filter=U', '-z'])
  const conflictFiles = files.ok && !files.truncated ? files.stdout.split('\0').filter(Boolean) : []
  const extra = result as Result & { outputId?: string; cancelled?: boolean; timedOut?: boolean; interruptedWrite?: boolean; staleLockDetected?: boolean }
  if (extra.cancelled) return fail(new RefError('操作已取消', 'cancelled', extra.outputId, extra.interruptedWrite, extra.staleLockDetected))
  if (conflictFiles.length) return { ok: false, code: 'conflict', error: sanitizeGitOutput(result.stderr.trim() || result.stdout.trim() || '操作产生冲突').slice(0, 2000), conflictFiles, ...(kind ? { conflictKind: kind } : {}), ...(extra.outputId ? { outputId: extra.outputId } : {}) }
  const timedOut = extra.timedOut === true || /\btimed?\s*out\b|\btimeout\b/i.test(result.stderr)
  return fail(new RefError(result.stderr.trim() || result.stdout.trim() || 'Git 命令失败', timedOut ? 'timeout' : 'git-failed', extra.outputId, extra.interruptedWrite, extra.staleLockDetected))
}

function parseWorktreeBranches(raw: string, currentDir: string): Map<string, string> {
  const occupied = new Map<string, string>()
  const currentKey = sharedPathKey(currentDir)
  let worktreePath = ''
  for (const token of raw.split('\0')) {
    if (!token) { worktreePath = ''; continue }
    if (token.startsWith('worktree ')) {
      worktreePath = token.slice(9)
    } else if (token.startsWith('branch refs/heads/') && worktreePath) {
      if (sharedPathKey(worktreePath) !== currentKey) {
        occupied.set(token.slice('branch refs/heads/'.length), worktreePath)
      }
    }
  }
  return occupied
}

export async function getRefs(ctx: RepoContext): Promise<GitUiResult<GitRefsData>> {
  try {
    const [branches, remotes, tags, stashes, worktrees] = await Promise.all([
      ctx.git(['for-each-ref', '--format=%(refname:strip=2)%00%(HEAD)%00%(upstream:short)%00%(upstream:track)%00%(upstream:trackshort)%00%(objectname)', 'refs/heads']),
      ctx.git(['for-each-ref', '--format=%(refname:strip=3)%00%(refname:strip=2)%00%(objectname)%00%(symref)', 'refs/remotes']),
      ctx.git(['for-each-ref', '--sort=-creatordate', '--format=%(refname:strip=2)%00%(objectname)%00%(objectname:short)%00%(creatordate:iso-strict)%00%(subject)', 'refs/tags']),
      ctx.git(['stash', 'list', '--format=%gd%x00%gs%x00%aI%x00%H']),
      ctx.git(['worktree', 'list', '--porcelain', '-z']).catch(() => null)
    ])
    for (const result of [branches, remotes, tags, stashes]) check(result, '读取引用')
    const occupied = worktrees?.ok && !worktrees.truncated ? parseWorktreeBranches(worktrees.stdout, ctx.dir) : new Map<string, string>()
    const localBranches: GitRefsData['localBranches'] = branches.stdout.split('\n').filter(Boolean).map(line => {
      const [name, head, upstream, track, direction, sha] = line.split('\0')
      const nums = (track?.match(/\d+/g) ?? []).map(Number)
      const checkedOutWorktree = occupied.get(name)
      return {
        name,
        current: head === '*',
        sha: sha?.trim(),
        ...(upstream ? { upstream } : {}),
        ahead: direction === '>' || direction === '<>' ? nums[0] || 0 : 0,
        behind: direction === '<' ? nums[0] || 0 : direction === '<>' ? nums[1] || 0 : 0,
        isIntegration: name.startsWith('agentdeck/task-'),
        ...(checkedOutWorktree ? { checkedOutWorktree } : {})
      }
    })
    const remoteBranches: GitRefsData['remoteBranches'] = remotes.stdout.split('\n').filter(Boolean).flatMap(line => {
      const [shortName, name, sha, symref] = line.split('\0'); const slash = name.indexOf('/')
      return slash < 1 || symref || shortName === 'HEAD' ? [] : [{ name, remote: name.slice(0, slash), shortName, sha }]
    })
    const tagList: GitRefsData['tags'] = tags.stdout.split('\n').filter(Boolean).map(line => {
      const [name, sha, shortSha, date, message] = line.split('\0')
      return { name, sha, shortSha, ...(date ? { date } : {}), ...(message ? { message } : {}) }
    })
    const stashList: GitRefsData['stashes'] = stashes.stdout.split('\n').filter(Boolean).flatMap(line => {
      const [ref, subject, date, sha] = line.split('\0'); const match = /^stash@\{(\d+)\}$/.exec(ref)
      if (!match) return []
      const parts = /^(?:WIP on|On) (.+?): (.*)$/.exec(subject)
      return [{ index: Number(match[1]), ref, message: parts ? parts[2] : subject, ...(parts ? { branch: parts[1] } : {}), ...(date ? { date } : {}), sha }]
    })
    return { ok: true, data: { localBranches, remoteBranches, tags: tagList, stashes: stashList } }
  } catch (error) { return fail(error) }
}

export async function branchOp(write: WriteContext, input: GitBranchOpInput): Promise<GitUiResult<GitBranchOpData>> {
  try {
    const git = write.git
    await branchName(git, input.name)
    let args: string[]
    if (input.op === 'create') {
      const start = input.startPoint ? await commitRef(git, input.startPoint) : undefined
      args = input.checkout ? ['switch', '--progress', '-c', input.name, ...(start ? [start] : [])] : ['branch', '--', input.name, ...(start ? [start] : [])]
    } else if (input.op === 'checkout') {
      if (input.createLocal) {
        await branchName(git, input.createLocal); await exactRef(git, `refs/remotes/${input.name}`)
        args = ['switch', '--progress', '--track', '-c', input.createLocal, `refs/remotes/${input.name}`]
      } else { await exactRef(git, `refs/heads/${input.name}`); args = ['switch', '--progress', '--', input.name] }
    } else if (input.op === 'rename' || input.op === 'delete') {
      await exactRef(git, `refs/heads/${input.name}`)
      if (input.op === 'rename') { await branchName(git, input.newName); args = ['branch', '-m', '--', input.name, input.newName] }
      else {
        const current = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'])
        if (current.ok && current.stdout.trim() === input.name) throw new RefError('不能对当前分支执行此操作', 'bad-request')
        args = ['branch', input.force ? '-D' : '-d', '--', input.name]
      }
    } else {
      const targetRef = input.refKind ? `refs/${input.refKind === 'local' ? 'heads' : 'remotes'}/${input.name}` : await localOrRemoteRef(git, input.name)
      if (input.refKind) await exactRef(git, targetRef)
      const current = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'])
      if (targetRef.startsWith('refs/heads/') && current.ok && current.stdout.trim() === input.name) throw new RefError('不能对当前分支执行此操作', 'bad-request')
      if (input.op === 'merge') {
        if (!current.ok || current.truncated) throw new RefError('请先切换到本地分支', 'bad-request')
        if (/^refs\/(heads|remotes\/[^/]+)\/agentdeck\//i.test(targetRef)) throw new RefError('内部工作分支请通过任务审查应用到工作区', 'bad-request')
        if (input.noFf && input.ffOnly) throw new RefError('合并方式互斥', 'bad-request')
        const source = await commitRef(git, targetRef)
        if (source !== input.expectedSourceSha) throw new RefError('合并来源已变化，请刷新后重新选择', 'stale-ref')
        args = ['-c', `branch.${current.stdout.trim()}.mergeOptions=`, 'merge', '--progress', '--no-edit', '--commit', input.ffOnly ? '--ff-only' : input.noFf ? '--no-ff' : '--ff', '--', source]
      } else args = ['rebase', '--', targetRef]
    }
    const isWorktreeWrite = input.op === 'checkout' || (input.op === 'create' && !!input.checkout) || input.op === 'merge' || input.op === 'rebase'
    const result = await git(args, {
      readOnly: false,
      ...(input.op === 'merge' || input.op === 'rebase' ? { env: { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' } } : {}),
      ...(isWorktreeWrite ? {
        progressPolicy: GIT_PROGRESS_POLICIES.worktreeWrite,
        progressPhase: input.op === 'merge' ? 'merge' : input.op === 'rebase' ? 'rebase' : 'checkout',
        progressStage: 'writing',
        cancellable: false
      } : {})
    })
    if (!result.ok && (input.op === 'merge' || input.op === 'rebase')) return conflict(git, result, input.op)
    if (!result.ok && !result.cancelled && !result.truncated) {
      const raw = `${result.stderr}\n${result.stdout}`
      if (/already used by worktree|used by worktree at|checked out at/i.test(raw)) {
        throw new RefError(`分支 ${input.name} 正被其他工作树占用，暂不可切换或删除（请先在「集成分支审查」处理或清理工作树）`, 'git-failed', result.outputId)
      }
      if (/would be overwritten by (?:checkout|switch)/i.test(raw)) {
        throw new RefError(`切换分支失败：本地未提交改动与目标分支冲突，请先提交或点击顶栏「贮藏」暂存后再切换。\n${raw.trim()}`, 'git-failed', result.outputId)
      }
    }
    check(result, '分支操作')
    return { ok: true, data: { op: input.op, branch: input.op === 'rename' ? input.newName : input.op === 'checkout' && input.createLocal ? input.createLocal : input.name, summary: sanitizeGitOutput(result.stdout.trim() || result.stderr.trim() || '操作成功') }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) { return fail(error) }
}

export async function tagOp(write: WriteContext, input: GitTagOpInput): Promise<GitUiResult<GitTagOpData>> {
  try {
    safeName(input.name)
    const valid = await write.git(['check-ref-format', `refs/tags/${input.name}`])
    if (!valid.ok || valid.truncated) throw new RefError('无效的标签名称', 'bad-request')
    let args: string[]
    if (input.op === 'delete') { await exactRef(write.git, `refs/tags/${input.name}`); args = ['tag', '-d', '--', input.name] }
    else {
      const target = input.target ? await commitRef(write.git, input.target) : undefined
      args = ['tag', ...(input.message !== undefined ? ['-a', '-m', input.message] : []), '--', input.name, ...(target ? [target] : [])]
    }
    const result = await write.git(args, { readOnly: false }); check(result, '标签操作')
    return { ok: true, data: { op: input.op, name: input.name, summary: sanitizeGitOutput(result.stdout.trim() || result.stderr.trim() || '操作成功') }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) { return fail(error) }
}

async function stashSelected(git: WriteContext['git'], args: string[], requested: string[], includeUntracked: boolean) {
  let files: string[]
  try {
    const dirs = requested.filter(file => file.endsWith('/'))
    if (dirs.length && includeUntracked) {
      validateFiles(dirs.map(dir => dir.slice(0, -1)))
      const expanded = await git(['ls-files', '--full-name', '--others', '--exclude-standard', '-z', '--', ...dirs.map(dir => `:(top,literal)${dir}`)], { maxBytes: 1024 * 1024 })
      check(expanded, '展开未跟踪目录')
      const children = expanded.stdout.split('\0').filter(Boolean)
      if (!children.length || children.length > 2000 || children.some(child => !dirs.some(dir => child.startsWith(dir)))) {
        throw new RefError('无法安全展开未跟踪目录，请逐文件操作', 'bad-request')
      }
      files = validateFiles([...requested.filter(file => !file.endsWith('/')), ...children])
    } else {
      files = validateFiles(requested)
    }
  } catch (error) { throw error instanceof RefError ? error : new RefError(error instanceof Error ? error.message : String(error), 'bad-request') }
  const root = await git(['rev-parse', '--show-toplevel'])
  check(root, '获取仓库根目录')
  const dir = root.stdout.replace(/\r?\n$/, '')
  for (const file of files) await safePath(dir, file, true)
  const paths = files.map(file => `:(top,literal)${file}`)
  const status = await git(['status', '--porcelain=v1', '--no-renames', '-z', `--untracked-files=${includeUntracked ? 'all' : 'no'}`, '--', ...paths])
  check(status, '检查文件更改')
  if (!status.stdout) throw new RefError('没有可保存的更改', 'bad-request')
  const changes = status.stdout.split('\0').filter(Boolean)
  const staged = changes.filter(line => line[0] !== ' ' && line[0] !== '?').map(line => `:(top,literal)${line.slice(3)}`)
  const other = await git(['diff', '--cached', '--quiet', '--', ...files.map(file => `:(top,literal,exclude)${file}`)])
  if (other.code !== 1) check(other, '检查其他暂存文件')
  const push = [...args, '--', ...paths]
  const stashWriteOpts = {
    readOnly: false as const,
    progressPolicy: GIT_PROGRESS_POLICIES.worktreeWrite,
    progressPhase: 'other' as const,
    progressStage: 'writing' as const,
    cancellable: false
  }
  if (other.ok && !changes.some(line => line.startsWith('D '))) return git(push, stashWriteOpts)

  const gitDir = await git(['rev-parse', '--absolute-git-dir'])
  check(gitDir, '获取 Git 目录')
  const temporaryIndex = path.join(gitDir.stdout.trimEnd(), `agentdeck-stash-${randomUUID()}`)
  const isolated = { ...stashWriteOpts, temporaryIndex }
  try {
    check(await git(['read-tree', 'HEAD'], isolated), '准备贮藏索引')
    const entries = await git(['ls-files', '--stage', '-z', '--', ...paths])
    check(entries, '读取选中文件索引')
    if (entries.stdout) check(await git(['update-index', '-z', '--index-info'], { ...isolated, input: entries.stdout }), '准备选中文件索引')
    const result = await git(push, isolated)
    if (result.ok && staged.length && !/no local changes to save/i.test(result.stdout)) {
      const current = await git(['ls-files', '--stage', '-z', '--', ...paths])
      check(current, '复核选中文件索引')
      if (current.stdout !== entries.stdout) throw new RefError('贮藏已保存，但暂存区已变化，未清理暂存内容', 'stale-ref')
      check(await git(['restore', '--staged', '--', ...staged], { readOnly: false }), '贮藏已保存，但清理暂存内容')
    }
    return result
  } finally { await unlink(temporaryIndex).catch(() => {}) }
}

export async function stashOp(ctx: Pick<WriteContext, 'git'> | RepoContext, input: GitStashOpInput): Promise<GitUiResult<GitStashOpData>> {
  try {
    const git = ctx.git as WriteContext['git']
    if (input.op !== 'save' && !/^stash@\{\d+\}$/.test(input.ref)) throw new RefError('无效的 stash 引用', 'bad-request')
    if (input.op === 'show-diff') {
      const resolved = await git(['rev-parse', '--verify', '--end-of-options', `${input.expectedSha ?? input.ref}^{commit}`])
      check(resolved, '解析 stash')
      const sha = resolved.stdout.trim()
      const [patch, stats] = await Promise.all([
        git(['stash', 'show', '--include-untracked', '--no-ext-diff', '--no-textconv', '--no-color', '-p', sha], { maxBytes: 256 * 1024 }),
        git(['stash', 'show', '--include-untracked', '--no-ext-diff', '--no-textconv', '--numstat', sha], { maxBytes: 128 * 1024 })
      ])
      if (!patch.ok && !patch.truncated) check(patch, '读取 stash')
      check(stats, '读取 stash 统计')
      let additions = 0; let deletions = 0; let binary = false
      for (const line of stats.stdout.split('\n').filter(Boolean)) {
        const [added, removed] = line.split('\t')
        if (added === '-' || removed === '-') binary = true
        else { additions += Number(added) || 0; deletions += Number(removed) || 0 }
      }
      return { ok: true, data: { op: input.op, ref: input.ref, summary: '读取成功', diff: { file: input.ref, scope: 'commit', additions, deletions, diff: patch.stdout, binary, truncated: patch.truncated, empty: !patch.stdout } } }
    }
    let actualSha = ''
    if (input.op !== 'save') {
      if (!input.expectedSha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(input.expectedSha)) throw new RefError('缺少有效的 stash SHA 校验', 'bad-request')
      const resolved = await git(['rev-parse', '--verify', '--end-of-options', `${input.ref}^{commit}`])
      check(resolved, '解析 stash')
      actualSha = resolved.stdout.trim()
      if (actualSha.toLowerCase() !== input.expectedSha.toLowerCase()) throw new RefError('stash 已变化，请刷新后重试', 'stale-ref')
    }
    const args = input.op === 'save' ? ['stash', 'push', ...(input.includeUntracked ? ['-u'] : []), ...(input.message !== undefined ? ['-m', input.message] : [])] : input.op === 'drop' ? ['stash', 'drop', input.ref] : ['stash', 'apply', actualSha]
    const isWorktreeWrite = input.op === 'save' || input.op === 'apply' || input.op === 'pop'
    const result = input.op === 'save' && input.files?.length
      ? await stashSelected(git, args, input.files, !!input.includeUntracked)
      : await git(args, {
        readOnly: false,
        ...(isWorktreeWrite ? {
          progressPolicy: GIT_PROGRESS_POLICIES.worktreeWrite,
          progressPhase: 'other',
          progressStage: 'writing',
          cancellable: false
        } : {})
      })
    if (!result.ok && (input.op === 'apply' || input.op === 'pop')) return await conflict(git, result)
    check(result, 'stash 操作')
    if (input.op === 'pop') {
      const current = await git(['rev-parse', '--verify', '--end-of-options', `${input.ref}^{commit}`])
      let ref = current.ok && !current.truncated && current.stdout.trim().toLowerCase() === actualSha.toLowerCase() ? input.ref : ''
      if (!ref) {
        const list = await git(['stash', 'list', '--format=%gd%x00%H'])
        check(list, '读取 stash')
        ref = list.stdout.split('\n').map(line => line.split('\0')).find(([name, sha]) => /^stash@\{\d+\}$/.test(name) && sha?.toLowerCase() === actualSha.toLowerCase())?.[0] ?? ''
      }
      if (!ref) throw new RefError('贮藏已应用到工作区，但贮藏列表已被修改，未自动删除以避免误删', 'stale-ref')
      check(await git(['stash', 'drop', ref], { readOnly: false }), '删除 stash')
    }
    if (input.op === 'save' && /no local changes to save/i.test(result.stdout)) {
      throw new RefError(input.includeUntracked ? '没有可保存的更改' : '没有可保存的已跟踪改动（如需贮藏新建的未跟踪文件，请勾选「包含未跟踪文件 (-u)」）', 'bad-request')
    }
    return { ok: true, data: { op: input.op, ref: input.op === 'save' ? 'stash@{0}' : input.ref, summary: sanitizeGitOutput(result.stdout.trim() || result.stderr.trim() || '操作成功') }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) { return fail(error) }
}

function validatePath(file: string): void {
  if (typeof file !== 'string' || !file || /[\x00-\x1f\x7f\\:]/.test(file) || path.posix.isAbsolute(file) || path.win32.isAbsolute(file) || file.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git' || (process.platform === 'win32' && (/[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))) throw new RefError('不安全的文件路径', 'bad-request')
}
export async function safePath(root: string, file: string, allowMissing = false): Promise<string> {
  validatePath(file)
  const canonicalRoot = await realpath(root); let target = canonicalRoot
  const parts = file.split('/')
  for (let index = 0; index < parts.length; index++) {
    target = path.join(target, parts[index])
    let stat
    try { stat = await lstat(target) } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return path.join(target, ...parts.slice(index + 1))
      throw error
    }
    if (stat.isSymbolicLink()) throw new RefError('不允许符号链接', 'bad-request')
    if (allowMissing && index === parts.length - 1 && !stat.isFile()) throw new RefError('仅支持普通文件', 'bad-request')
    const canonical = await realpath(target); const relative = path.relative(canonicalRoot, canonical)
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || relative.split(path.sep).some(segment => segment.toLowerCase() === '.git')) throw new RefError('路径逃逸仓库', 'bad-request')
    if (index < parts.length - 1 && !stat.isDirectory()) throw new RefError('文件的父路径不是目录', 'bad-request')
  }
  return target
}
export async function ignoreFiles(write: WriteContext, input: GitIgnoreInput): Promise<GitUiResult<GitIgnoreData>> {
  try {
    if (!Array.isArray(input.patterns) || !input.patterns.length || input.patterns.some(pattern => typeof pattern !== 'string' || !pattern || /[\x00-\x1f\x7f]/.test(pattern))) throw new RefError('无效的忽略规则', 'bad-request')
    const result = await write.git(['rev-parse', '--show-toplevel']); check(result, '获取仓库根目录')
    const root = await realpath(result.stdout.replace(/\r?\n$/, '')); const target = path.join(root, '.gitignore')
    try { await safePath(root, '.gitignore') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const handle = await open(target, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW || 0), 0o666)
    try {
      const maxSize = 1024 * 1024
      const inspect = async () => {
        const [stat, pathname] = await Promise.all([handle.stat(), lstat(target)])
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxSize || pathname.isSymbolicLink() ||
          stat.ino !== pathname.ino || stat.dev !== pathname.dev || pathname.nlink !== 1) {
          throw new RefError('不安全的 .gitignore', 'bad-request')
        }
        return stat
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const stat = await inspect()
        const buffer = Buffer.alloc(stat.size)
        const read = await handle.read(buffer, 0, stat.size, 0)
        const text = buffer.subarray(0, read.bytesRead).toString('utf8')
        const eol = text.includes('\r\n') ? '\r\n' : '\n'
        const existing = new Set(text.split(/\r?\n/))
        const added: string[] = []
        const skipped: string[] = []
        for (const pattern of input.patterns) {
          if (existing.has(pattern)) skipped.push(pattern)
          else { existing.add(pattern); added.push(pattern) }
        }
        const after = await inspect()
        if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || read.bytesRead !== stat.size) continue
        if (added.length) {
          const needsLeadingEol = read.bytesRead > 0 && buffer[read.bytesRead - 1] !== 10
          const suffix = (needsLeadingEol ? eol : '') + added.join(eol) + eol
          if (after.size + Buffer.byteLength(suffix) > maxSize) throw new RefError('.gitignore 超过大小限制', 'bad-request')
          await handle.writeFile(suffix, 'utf8')
        }
        return { ok: true, data: { added, skipped } }
      }
      throw new RefError('.gitignore 已变化，请重试', 'stale-ref')
    } finally { await handle.close() }
  } catch (error) { return fail(error) }
}
export async function revealFile(ctx: RepoContext, input: GitRevealFileInput, showItemInFolder: (absPath: string) => void, openPath?: (absPath: string) => Promise<string>): Promise<GitUiResult<GitRevealFileData>> {
  try {
    const normalized = input.file.endsWith('/') ? input.file.replace(/\/+$/, '') : input.file
    const target = await safePath(ctx.dir, normalized)
    if (input.open === true) {
      if (!(await lstat(target)).isFile()) throw new RefError('仅支持打开普通文件', 'bad-request')
      const filename = path.basename(target).toLowerCase()
      if (BLOCKED_OPEN_EXTENSIONS.has(path.extname(filename)) || BLOCKED_OPEN_EXTENSIONS.has(filename)) throw new RefError('出于安全限制，不支持直接运行可执行文件或脚本，请在资源管理器中定位', 'unsupported')
      if (!openPath) throw new RefError('当前环境不支持打开文件', 'unsupported')
      const error = await openPath(target)
      if (error) throw new RefError(error, 'git-failed')
    } else showItemInFolder(target)
    return { ok: true, data: { path: target } }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail(new RefError('文件不存在', 'not-found'))
    return fail(error)
  }
}
