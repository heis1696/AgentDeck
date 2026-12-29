// 交互式变基的主进程实现：
// - planRebase：「捕获即中止」——让 git 自己生成 todo（--autosquash 排序），编辑器把 todo 复制出来后
//   以非零退出，变基在动任何东西之前中止；全程只读，返回前断言 HEAD / 索引字节 / 工作区 / 变基现场均无变化。
// - rebaseInteractive：按用户确认的计划把 todo（只含 pick/fixup 与 exec 改说明）注入 sequence.editor 执行，
//   GIT_EDITOR=true 全程不弹编辑器；冲突时复用 log.ts / refs.ts 的 conflict 返回路径。
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sanitizeGitOutput } from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'
import type {
  GitCommitOpData, GitCommitOpInput, GitRebasePlanCommit, GitRebasePlanData, GitRebasePlanRequest,
  GitUiErrorCode, GitUiResult
} from '../../shared/git-ui'
import type { WriteContext } from './commit'
import { classifyFailure, resolveErrorCode } from './git-errors'
import { detectConflict, type RepoContext } from './guard'
import { GIT_PROGRESS_POLICIES } from './progress'

type GitResult = Awaited<ReturnType<RepoContext['git']>> & { cancelled?: boolean; timedOut?: boolean; interruptedWrite?: boolean; staleLockDetected?: boolean; outputId?: string }
type GitRunner = (args: string[], opts?: { maxBytes?: number }) => Promise<GitResult>
const MAX_OUTPUT = 64 * 1024 * 1024
/** 单次交互式变基允许重排的提交上限（与 IPC 校验器的 steps 上限对齐） */
const MAX_REBASE_COMMITS = 2000
/** --update-refs 需要 git >= 2.38 */
const UPDATE_REFS_MINOR = 38

class RebaseError extends Error {
  constructor(readonly code: GitUiErrorCode, message: string, readonly outputId?: string) { super(message) }
}

function fail(error: unknown): GitUiResult<never> {
  const code = resolveErrorCode(error)
  return {
    ok: false,
    code,
    error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 2000),
    ...(error instanceof RebaseError && error.outputId ? { outputId: error.outputId } : {}),
    ...(code === 'cancelled' ? { cancelled: true } : {})
  }
}

function checked(result: GitResult, action: string): string {
  if (result.cancelled) throw new RebaseError('cancelled', `${action}已取消`, result.outputId)
  if (!result.ok || result.truncated) {
    throw new RebaseError(
      classifyFailure(result),
      `${action}失败：${result.truncated ? 'Git 输出超出安全限制' : result.stderr.trim() || result.stdout.trim() || 'Git 命令失败'}`,
      result.outputId
    )
  }
  return result.stdout
}

const posix = (p: string) => p.replace(/\\/g, '/')

/** 被其它 worktree 检出的本地分支名（update-ref 不得移动它们，与 git --update-refs 的跳过行为一致） */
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

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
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

/** 把完整 SHA 基点解析成规范 SHA；不存在或格式非法都按「不在历史中」拒绝 */
async function resolveOnto(git: GitRunner, onto: string): Promise<string> {
  if (typeof onto !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(onto)) {
    throw new RebaseError('bad-request', '基点必须是完整的提交 SHA')
  }
  const probe = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${onto}^{commit}`])
  if (probe.cancelled || probe.truncated || (!probe.ok && probe.code !== 1)) checked(probe, '校验基点')
  if (!probe.ok) throw new RebaseError('bad-request', '基点不在当前分支历史中')
  return probe.stdout.trim().toLowerCase()
}

async function readIndexBytes(gitDir: string): Promise<Buffer> {
  return fs.readFile(path.join(gitDir, 'index')).catch(() => Buffer.alloc(0))
}

/** 只读批量取提交元数据（sha / shortHash / parents / author / authorDate / subject），按命令行顺序解析 */
async function fetchCommitMetadata(git: GitRunner, action: string, shas: string[]): Promise<Map<string, GitRebasePlanCommit>> {
  const metadata = new Map<string, GitRebasePlanCommit>()
  for (let offset = 0; offset < shas.length; offset += 200) {
    const chunk = shas.slice(offset, offset + 200)
    const raw = checked(await git(['show', '-s', '--no-walk=unsorted', '--format=%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%s%x1e', ...chunk], { maxBytes: 16 * 1024 * 1024 }), action)
    for (const record of raw.split('\x1e')) {
      if (!record.trim()) continue
      const [hash, shortHash, parents, author, authorDate, subject] = record.replace(/^\r?\n/, '').split('\x1f')
      if (!hash || !/^[0-9a-f]{40,64}$/i.test(hash) || !shortHash) throw new RebaseError('git-failed', `${action}输出格式无效`)
      metadata.set(hash.toLowerCase(), {
        sha: hash.toLowerCase(),
        shortHash,
        subject: subject ?? '',
        author: author ?? '',
        authorDate: authorDate ?? '',
        parents: parents ? parents.split(' ').filter(Boolean) : []
      })
    }
  }
  return metadata
}

/** 只读批量取提交完整原说明（%B），供 squash 组拼接改写说明；%x1e 收尾保证分隔换行落在记录边界 */
async function fetchCommitBodies(git: GitRunner, shas: string[]): Promise<Map<string, string>> {
  const bodies = new Map<string, string>()
  for (let offset = 0; offset < shas.length; offset += 200) {
    const chunk = shas.slice(offset, offset + 200)
    const raw = checked(await git(['show', '-s', '--no-walk=unsorted', '--format=%x1e%H%x1f%B%x1e', ...chunk], { maxBytes: 16 * 1024 * 1024 }), '读取提交原说明')
    for (const record of raw.split('\x1e')) {
      const trimmed = record.replace(/^\r?\n/, '')
      if (!trimmed.trim()) continue
      const sep = trimmed.indexOf('\x1f')
      const hash = sep < 0 ? '' : trimmed.slice(0, sep).trim()
      if (!/^[0-9a-f]{40,64}$/i.test(hash)) throw new RebaseError('git-failed', '读取提交原说明输出格式无效')
      bodies.set(hash.toLowerCase(), trimmed.slice(sep + 1))
    }
  }
  return bodies
}

export async function planRebase(ctx: RepoContext, input: GitRebasePlanRequest): Promise<GitUiResult<GitRebasePlanData>> {
  try {
    const git: GitRunner = ctx.git
    const onto = await resolveOnto(git, input.onto)
    const [headProbe, branchProbe] = await Promise.all([
      git(['rev-parse', '--verify', '--quiet', 'HEAD']),
      git(['symbolic-ref', '--quiet', '--short', 'HEAD'])
    ])
    if (headProbe.cancelled || headProbe.truncated || (!headProbe.ok && headProbe.code !== 1)) checked(headProbe, '读取 HEAD')
    if (branchProbe.cancelled || branchProbe.truncated || (!branchProbe.ok && branchProbe.code !== 1)) checked(branchProbe, '读取当前分支')
    const headSha = headProbe.ok ? headProbe.stdout.trim() : ''
    const detached = !branchProbe.ok
    const branch = detached ? '' : branchProbe.stdout.trim()
    const updateRefsSupported = await supportsUpdateRefs(ctx.git)
    if (!headSha) throw new RebaseError('bad-request', '基点不在当前分支历史中')
    const ancestor = await git(['merge-base', '--is-ancestor', onto, 'HEAD'])
    if (ancestor.cancelled || ancestor.truncated || (!ancestor.ok && ancestor.code !== 1)) checked(ancestor, '校验基点')
    if (!ancestor.ok) throw new RebaseError('bad-request', '基点不在当前分支历史中')

    const planBlocked = (reason: string): GitUiResult<GitRebasePlanData> => ({
      ok: true,
      data: { onto, headSha, branch, commits: [], mergeCount: 0, updateRefsSupported, movableBranches: [], blocked: reason }
    })
    if (detached) return planBlocked('游离 HEAD 状态无法规划变基，请先切换到分支')
    const conflict = await detectConflict(ctx.gitDir)
    if (conflict) {
      const label = conflict === 'rebase' ? '变基' : conflict === 'merge' ? '合并' : conflict === 'cherry-pick' ? '拣选' : '撤销'
      return planBlocked(`已有进行中的${label}操作，请先完成或中止后再规划`)
    }
    const dirty = await git(['status', '--porcelain', '--untracked-files=no'], { maxBytes: 16 * 1024 * 1024 })
    checked(dirty, '检查工作区')
    if (dirty.stdout.trim()) return planBlocked('工作区有未提交的改动，请先提交或贮藏后再规划变基')
    // 空范围与超上限在捕获之前就拦下，避免无谓的变基试跑
    const countRaw = checked(await git(['rev-list', '--count', '--no-merges', `${onto}..HEAD`]), '统计待重排提交')
    const commitCount = Number.parseInt(countRaw.trim(), 10) || 0
    if (!commitCount) return planBlocked('基点之后没有需要重排的提交')
    if (commitCount > MAX_REBASE_COMMITS) return planBlocked('提交过多，请选择更近的基点')

    // ---- 捕获即中止：编辑器把 git 生成的 todo 复制出来后退出非零，变基在动任何东西之前中止 ----
    const captureTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdeck-rebase-plan-'))
    try {
      const capturePath = path.join(captureTemp, 'captured-todo')
      const editorScript = path.join(captureTemp, 'capture-editor.sh')
      // 脚本由 git 的 sh 执行（Windows 上是 Git 自带的 sh）：$1 是 git 传入的 todo 路径，
      // 路径统一正斜杠并加引号，命令行含引号元字符保证 git 走 shell 分支
      await fs.writeFile(editorScript, `cp "$1" "${posix(capturePath)}" && exit 1\n`)
      // status 刚刷新过索引的 stat 缓存，干净工作区下 rebase 内部的 refresh 不会改写字节
      const indexBefore = await readIndexBytes(ctx.gitDir)
      const args = [
        '-c', `sequence.editor="${posix(editorScript)}"`,
        'rebase', '-i', '--autosquash',
        // --no-update-refs 是 2.38 才有的选项；旧版 Git 本就没有 update-refs，无需关闭
        ...(updateRefsSupported ? ['--no-update-refs'] : []),
        onto
      ]
      const capture = await git(args, { maxBytes: 1024 * 1024 })
      if (capture.cancelled) throw new RebaseError('cancelled', '捕获变基计划已取消', capture.outputId)
      if (classifyFailure(capture) === 'timeout') throw new RebaseError('timeout', `捕获变基计划超时：${sanitizeGitOutput(capture.stderr.trim() || 'Git 命令超时').slice(0, 500)}`, capture.outputId)
      if (capture.ok) throw new RebaseError('git-failed', '捕获变基计划时 Git 意外执行了变基，为保护现场已拒绝解析')
      // ---- 断言捕获没有留下任何痕迹，任何一项不成立都按 git-failed 放弃 ----
      const headAfter = await git(['rev-parse', '--verify', '--quiet', 'HEAD'])
      if (!headAfter.ok || headAfter.stdout.trim() !== headSha) {
        throw new RebaseError('git-failed', '捕获变基计划后 HEAD 已变化，为保护现场已放弃解析')
      }
      if (await pathExists(path.join(ctx.gitDir, 'rebase-merge')) || await pathExists(path.join(ctx.gitDir, 'rebase-apply'))) {
        throw new RebaseError('git-failed', '捕获变基计划后残留变基现场，为保护现场已放弃解析')
      }
      if (!(await readIndexBytes(ctx.gitDir)).equals(indexBefore)) {
        throw new RebaseError('git-failed', '捕获变基计划后索引已变化，为保护现场已放弃解析')
      }
      const statusAfter = await git(['status', '--porcelain', '--untracked-files=no'], { maxBytes: 16 * 1024 * 1024 })
      checked(statusAfter, '检查工作区')
      if (statusAfter.stdout !== dirty.stdout) {
        throw new RebaseError('git-failed', '捕获变基计划后工作区已变化，为保护现场已放弃解析')
      }
      const todoText = await fs.readFile(capturePath, 'utf8').catch(() => '')
      if (!todoText.trim()) throw new RebaseError('git-failed', '未能捕获变基计划：Git 未生成待办清单')

      // ---- 解析 todo：只认 pick / fixup / squash（含单字母缩写），忽略注释与空行 ----
      interface TodoLine { action: 'pick' | 'fixup' | 'squash'; sha: string }
      const lines: TodoLine[] = []
      for (const rawLine of todoText.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        const tokens = line.split(/\s+/)
        const word = (tokens[0] ?? '').toLowerCase()
        const action = word === 'pick' || word === 'p' ? 'pick' as const
          : word === 'fixup' || word === 'f' ? 'fixup' as const
          : word === 'squash' || word === 's' ? 'squash' as const
          : null
        if (!action) throw new RebaseError('git-failed', `变基计划包含无法识别的指令：${sanitizeGitOutput(line).slice(0, 80)}`)
        const shaToken = tokens[1]?.startsWith('-') ? tokens[2] : tokens[1]
        if (!shaToken || !/^[0-9a-f]{7,64}$/i.test(shaToken)) {
          throw new RebaseError('git-failed', `变基计划指令缺少有效提交 SHA：${sanitizeGitOutput(line).slice(0, 80)}`)
        }
        lines.push({ action, sha: shaToken.toLowerCase() })
      }
      if (!lines.length) throw new RebaseError('git-failed', '捕获的变基计划为空')
      const metadata = await fetchCommitMetadata(git, '读取待重排提交', [...new Set(lines.map(line => line.sha))])
      // git 生成的 todo 用缩写 SHA，按前缀展开成完整 SHA（元数据已按完整 SHA 建好键）
      const fullSha = (short: string): string => {
        const full = short.length >= 40 ? short : [...metadata.keys()].find(key => key.startsWith(short))
        if (!full) throw new RebaseError('git-failed', '无法读取待重排提交的元数据')
        return full
      }
      const commits: GitRebasePlanCommit[] = []
      let lastPick = ''
      for (const line of lines) {
        const sha = fullSha(line.sha)
        const meta = metadata.get(sha)
        if (!meta) throw new RebaseError('git-failed', '无法读取待重排提交的元数据')
        if (line.action === 'pick') {
          commits.push(meta)
          lastPick = sha
        } else {
          if (!lastPick) throw new RebaseError('git-failed', '变基计划的修补项缺少目标提交')
          commits.push({ ...meta, fixupTarget: lastPick })
        }
      }

      const [mergesRaw, rangeRaw, refsRaw] = await Promise.all([
        git(['rev-list', '--count', '--merges', `${onto}..HEAD`]),
        git(['rev-list', `${onto}..HEAD`], { maxBytes: MAX_OUTPUT }),
        git(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/'], { maxBytes: 2 * 1024 * 1024 })
      ])
      const mergeCount = Number.parseInt(checked(mergesRaw, '统计范围内合并提交').trim(), 10) || 0
      const rangeSet = new Set(checked(rangeRaw, '读取变基范围').split('\n').map(sha => sha.trim().toLowerCase()).filter(Boolean))
      const movableBranches = checked(refsRaw, '读取本地分支').split('\n').flatMap(line => {
        const space = line.indexOf(' ')
        const name = space > 0 ? line.slice(0, space) : ''
        const tip = space > 0 ? line.slice(space + 1).trim() : ''
        return name && tip && name !== branch && rangeSet.has(tip.toLowerCase()) ? [name] : []
      })
      return { ok: true, data: { onto, headSha, branch, commits, mergeCount, updateRefsSupported, movableBranches } }
    } finally {
      await fs.rm(captureTemp, { recursive: true, force: true }).catch(() => {})
    }
  } catch (error) {
    return fail(error)
  }
}

/** 变基停止时的冲突返回路径（与 refs.ts 的 conflict() 一致）：有未合并文件返回 conflict + rebase，否则保留 Git 原文 */
async function rebaseConflictFailure(write: WriteContext, result: GitResult): Promise<GitUiResult<GitCommitOpData>> {
  const files = await write.git(['diff', '--name-only', '--diff-filter=U', '-z'], { maxBytes: MAX_OUTPUT })
  const conflictFiles = files.ok && !files.truncated ? files.stdout.split('\0').filter(Boolean) : []
  if (result.cancelled) return fail(new RebaseError('cancelled', '交互式变基已取消', result.outputId))
  if (conflictFiles.length) {
    return {
      ok: false,
      code: 'conflict',
      error: sanitizeGitOutput(result.stderr.trim() || result.stdout.trim() || '交互式变基发生冲突').slice(0, 2000),
      conflictKind: 'rebase',
      conflictFiles,
      ...(result.outputId ? { outputId: result.outputId } : {})
    }
  }
  return fail(new RebaseError(classifyFailure(result), sanitizeGitOutput(result.stderr.trim() || result.stdout.trim() || '交互式变基失败').slice(0, 2000), result.outputId))
}

/**
 * 按用户确认的计划执行交互式变基。todo 只允许 pick / fixup 与改说明用的
 * `exec git commit --amend --allow-empty -F "<msgfile>"`：
 * - pick → pick；fixup → fixup；drop → 整行省略；
 * - reword → pick 后紧跟 exec 改说明（说明文件 = step.message）；
 * - squash → 转成 fixup，并在其所在组（该 pick 及其后连续的 squash/fixup）末尾紧跟一条 exec，
 *   说明 = 组内 pick 与 squash 的原说明（%B）从旧到新拼接，fixup 的原说明不参与；
 *   组失去保留的目标 pick 时直接拒绝，避免 fixup 并入错误的提交。
 */
export async function rebaseInteractive(write: WriteContext, input: Extract<GitCommitOpInput, { op: 'rebase-interactive' }>): Promise<GitUiResult<GitCommitOpData>> {
  try {
    const git: GitRunner = write.git
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'])
    if (head.cancelled || head.truncated || (!head.ok && head.code !== 1)) checked(head, '读取 HEAD')
    if (!head.ok || head.stdout.trim() !== input.expectedHeadSha.toLowerCase()) {
      throw new RebaseError('stale-ref', 'HEAD 已变化，请刷新后重新规划')
    }
    const onto = await resolveOnto(write.git, input.onto)
    const ancestor = await git(['merge-base', '--is-ancestor', onto, 'HEAD'])
    if (ancestor.cancelled || ancestor.truncated || (!ancestor.ok && ancestor.code !== 1)) checked(ancestor, '校验基点')
    if (!ancestor.ok) throw new RebaseError('bad-request', '基点不在当前分支历史中')
    if (input.updateRefs && !(await supportsUpdateRefs(write.git))) {
      throw new RebaseError('bad-request', '当前 Git 版本过低（需要 2.38 以上），不支持同步移动分支（--update-refs）')
    }
    const rangeRaw = checked(await git(['rev-list', '--parents', `${onto}..HEAD`], { maxBytes: MAX_OUTPUT }), '读取变基范围')
    const inRange = new Set<string>()
    const mergeShas = new Set<string>()
    for (const line of rangeRaw.split('\n')) {
      const shas = line.trim().split(/\s+/).filter(Boolean).map(sha => sha.toLowerCase())
      if (!shas.length) continue
      inRange.add(shas[0]!)
      if (shas.length > 2) mergeShas.add(shas[0]!)
    }
    const steps = input.steps
    if (!steps.length) throw new RebaseError('bad-request', '提交清单不能为空')
    const seen = new Set<string>()
    for (const step of steps) {
      const sha = String(step.sha).toLowerCase()
      if (seen.has(sha)) throw new RebaseError('bad-request', `提交 ${String(step.sha).slice(0, 7)} 在清单中重复出现`)
      seen.add(sha)
      if (!inRange.has(sha)) throw new RebaseError('bad-request', `提交 ${String(step.sha).slice(0, 7)} 不在变基范围内`)
      if (mergeShas.has(sha)) throw new RebaseError('bad-request', `提交 ${String(step.sha).slice(0, 7)} 是合并提交，不能参与交互式变基`)
      if (step.action === 'reword' && !step.message?.trim()) throw new RebaseError('bad-request', '改写说明的操作缺少新说明')
    }
    const bodies = await fetchCommitBodies(write.git, [...seen])

    // --update-refs 的分支跟随由 todo 里的 update-ref 行实现（与 git 原生同机制；
    // 我们的编辑器会整体覆盖 git 自动生成的 todo，因此标记必须由我们自己写进注入内容）
    const updateRefTargets: Array<{ ref: string; sha: string }> = []
    if (input.updateRefs) {
      const [refsRaw, toplevel, worktrees, currentRef] = await Promise.all([
        git(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/'], { maxBytes: 2 * 1024 * 1024 }),
        git(['rev-parse', '--show-toplevel']),
        git(['worktree', 'list', '--porcelain', '-z'], { maxBytes: 2 * 1024 * 1024 }).catch(() => null),
        git(['symbolic-ref', '--quiet', '--short', 'HEAD'])
      ])
      const refsText = checked(refsRaw, '读取本地分支')
      checked(toplevel, '获取仓库根目录')
      const currentBranch = currentRef.ok ? currentRef.stdout.trim() : ''
      const occupiedElsewhere = parseWorktreeBranchesElsewhere(worktrees?.ok && !worktrees.truncated ? worktrees.stdout : '', toplevel.stdout.replace(/\r?\n$/, ''))
      for (const line of refsText.split('\n')) {
        const space = line.indexOf(' ')
        const name = space > 0 ? line.slice(0, space) : ''
        const tip = space > 0 ? line.slice(space + 1).trim().toLowerCase() : ''
        if (name && tip && name !== currentBranch && !occupiedElsewhere.has(name) && inRange.has(tip)) {
          updateRefTargets.push({ ref: `refs/heads/${name}`, sha: tip })
        }
      }
    }

    type TodoItem = { kind: 'pick' | 'fixup'; sha: string } | { kind: 'exec'; message: string } | { kind: 'update-ref'; ref: string }
    const items: TodoItem[] = []
    // 每个提交在其所在组末尾的位置（组可能以 exec 收尾），update-ref 行插在组后才能拿到改写后的提交
    const tipPosition = new Map<string, number>()
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index]!
      if (step.action === 'drop') continue
      if (step.action === 'fixup' || step.action === 'squash') {
        throw new RebaseError('bad-request', `提交 ${String(step.sha).slice(0, 7)} 的目标提交已被丢弃，请保持修补项与其目标相邻`)
      }
      const sha = step.sha.toLowerCase()
      items.push({ kind: 'pick', sha })
      let end = index + 1
      while (end < steps.length && (steps[end]!.action === 'fixup' || steps[end]!.action === 'squash')) end++
      const group = steps.slice(index + 1, end)
      const hasSquash = group.some(item => item.action === 'squash')
      let execMessage: string | undefined
      if (hasSquash) {
        const parts = [step.action === 'reword' ? step.message! : (bodies.get(sha) ?? '')]
        for (const item of group) if (item.action === 'squash') parts.push(bodies.get(item.sha.toLowerCase()) ?? '')
        // 各段说明以空行分隔（与原生 squash 一致），否则 git 会把多行折叠成单个 subject
        execMessage = `${parts.map(part => part.replace(/\s+$/, '')).join('\n\n')}\n`
      } else if (step.action === 'reword') {
        execMessage = step.message
      }
      for (const item of group) items.push({ kind: 'fixup', sha: item.sha.toLowerCase() })
      if (execMessage !== undefined) items.push({ kind: 'exec', message: execMessage })
      tipPosition.set(sha, items.length)
      for (const item of group) tipPosition.set(item.sha.toLowerCase(), items.length)
      index = end - 1
    }
    if (!items.some(item => item.kind === 'pick')) throw new RebaseError('bad-request', '所有提交都被丢弃')
    // update-ref 插到目标提交所在组之后；目标被丢弃的分支退到收尾位置（指向最终 HEAD）
    const finalItems: TodoItem[] = []
    const pendingRefs = [...updateRefTargets]
    for (let index = 0; index < items.length; index++) {
      for (let scan = pendingRefs.length - 1; scan >= 0; scan--) {
        if (tipPosition.get(pendingRefs[scan]!.sha) === index) {
          finalItems.push({ kind: 'update-ref', ref: pendingRefs[scan]!.ref })
          pendingRefs.splice(scan, 1)
        }
      }
      finalItems.push(items[index]!)
    }
    for (const branch of pendingRefs) finalItems.push({ kind: 'update-ref', ref: branch.ref })

    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdeck-rebase-run-'))
    try {
      const todoLines: string[] = []
      let msgIndex = 0
      for (const item of finalItems) {
        if (item.kind === 'exec') {
          const msgPath = path.join(tempRoot, `msg-${msgIndex++}.txt`)
          await fs.writeFile(msgPath, item.message, 'utf8')
          todoLines.push(`exec git commit --amend --allow-empty -F "${posix(msgPath)}"`)
        } else if (item.kind === 'update-ref') {
          todoLines.push(`update-ref ${item.ref}`)
        } else {
          todoLines.push(`${item.kind} ${item.sha}`)
        }
      }
      const todoPath = path.join(tempRoot, 'git-rebase-todo')
      await fs.writeFile(todoPath, `${todoLines.join('\n')}\n`, 'utf8')
      const args = [
        // 编辑器把我们的 todo 复写到 git 的 todo 后正常退出（`>` 的目标是 git 追加的 todo 路径）
        '-c', `sequence.editor=cat "${posix(todoPath)}" >`,
        '-c', 'core.editor=true',
        'rebase', '-i', '--autosquash',
        ...(input.updateRefs ? ['--update-refs'] : []),
        onto
      ]
      // 执行走 WriteContext.git：完整的 GitStreamOptions（readOnly/进度策略/输出日志）只有它接得住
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
        const kind = await write.conflictKind()
        if (kind === 'rebase') return await rebaseConflictFailure(write, result)
      }
      checked(result, '交互式变基')
      const newHead = await git(['rev-parse', '--verify', '--quiet', 'HEAD'])
      if (newHead.cancelled || newHead.truncated || (!newHead.ok && newHead.code !== 1)) checked(newHead, '读取新 HEAD')
      const summary = sanitizeGitOutput(result.stdout.trim() || result.stderr.trim() || '交互式变基完成').slice(0, 2000)
      return {
        ok: true,
        data: { op: 'rebase-interactive', summary, headSha: newHead.ok ? newHead.stdout.trim() : '' },
        ...(result.outputId ? { outputId: result.outputId } : {})
      }
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {})
    }
  } catch (error) {
    return fail(error)
  }
}
