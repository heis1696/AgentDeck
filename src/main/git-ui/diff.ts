import { promises as fs } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { sanitizeGitOutput } from '../../shared/git-ui'
import type { GitUiDiffData, GitUiDiffRequest, GitUiResult } from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'
import type { ReadContext } from './status'

const DIFF_MAX_BYTES = 256 * 1024
const METADATA_MAX_BYTES = 128 * 1024
const DIFF_OPTIONS = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']

type GitReadResult = Awaited<ReturnType<ReadContext['git']>>
type Failure = Extract<GitUiResult<never>, { ok: false }>

function failure(code: Failure['code'], error: string): Failure {
  return { ok: false, code, error: sanitizeGitOutput(error).slice(0, 2000) }
}

function gitFailure(result: GitReadResult): Failure {
  return failure('git-failed', result.stderr.trim() || result.stdout.trim() || 'Git 命令执行失败')
}

function normalizeFile(file: unknown): string | null {
  if (typeof file !== 'string' || !file || file.includes('\0') || Buffer.byteLength(file) > 32 * 1024) return null
  const raw = file.replace(/\\/g, '/')
  if (raw.startsWith('/') || raw.endsWith('/') || /^[a-zA-Z]:/.test(raw)) return null
  const parts = raw.split('/')
  if (parts.some((part) => part === '..' || /^\.git[. ]*$/i.test(part) || (process.platform === 'win32' && part.includes(':')))) return null
  const normalized = parts.filter((part) => part && part !== '.').join('/')
  return normalized || null
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

async function inspectFile(root: string, file: string): Promise<GitUiResult<{ exists: boolean }>> {
  const parts = file.split('/')
  let current = root
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index])
    let info
    try {
      info = await fs.lstat(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, data: { exists: false } }
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return failure('bad-request', '文件路径包含非目录组件')
      throw error
    }
    if (info.isSymbolicLink()) return failure('bad-request', '不支持通过符号链接读取差异')
    const resolved = await fs.realpath(current)
    const relative = path.relative(root, resolved)
    if (!inside(root, resolved) || relative.split(path.sep).some((part) => /^\.git[. ]*$/i.test(part))) {
      return failure('bad-request', '文件路径超出仓库或指向 Git 元数据')
    }
    if (index < parts.length - 1 && !info.isDirectory()) return failure('bad-request', '文件路径包含非目录组件')
    if (index === parts.length - 1 && !info.isFile()) return failure('bad-request', '只能读取普通文件的差异')
  }
  return { ok: true, data: { exists: true } }
}

async function resolveRef(ctx: ReadContext, root: string, ref: unknown): Promise<GitUiResult<string>> {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-') || ref.includes('\0') || ref.length > 4096) {
    return failure('bad-request', '提交引用无效')
  }
  const result = await ctx.git(['-C', root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { maxBytes: 4096 })
  if (!result.ok || result.truncated) return failure('bad-request', '提交引用不存在或不是提交')
  const oid = result.stdout.trim()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(oid)) return failure('bad-request', '提交引用无法解析为唯一 SHA')
  return { ok: true, data: oid }
}

async function checkIndexPath(ctx: ReadContext, root: string, file: string, literal: string): Promise<Failure | null> {
  const result = await ctx.git(['-C', root, 'ls-files', '--stage', '--full-name', '-z', '--', literal], { maxBytes: METADATA_MAX_BYTES })
  if (!result.ok) return gitFailure(result)
  if (result.truncated) return failure('bad-request', '路径不是可安全读取的单个文件')
  for (const entry of result.stdout.split('\0')) {
    if (!entry) continue
    const tab = entry.indexOf('\t')
    if (tab < 0 || entry.slice(tab + 1) !== file || entry.startsWith('160000 ')) return failure('bad-request', '路径不是单个普通文件')
  }
  return null
}

async function checkTreePath(ctx: ReadContext, root: string, file: string, refs: string[]): Promise<Failure | null> {
  for (const ref of refs) {
    const result = await ctx.git(['-C', root, 'cat-file', '-t', `${ref}:${file}`], { maxBytes: 4096 })
    if (result.truncated) return failure('git-failed', '无法读取 Git 对象类型')
    if (!result.ok) {
      if (result.code === 128) continue
      return gitFailure(result)
    }
    if (result.stdout.trim() !== 'blob') return failure('bad-request', '路径不是单个普通文件')
  }
  return null
}

interface Numstat {
  additions: number
  deletions: number
  binary: boolean
  entries: number
}

function parseNumstat(raw: string, file: string, noIndex: boolean): GitUiResult<Numstat> {
  const records = raw.split('\0')
  const data: Numstat = { additions: 0, deletions: 0, binary: false, entries: 0 }
  for (let index = 0; index < records.length; index++) {
    const record = records[index]
    if (!record) continue
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(record)
    if (!match) return failure('git-failed', '无法解析 Git 差异统计')
    let reportedFile = match[3]
    if (!reportedFile) {
      const oldFile = records[++index]
      reportedFile = records[++index]
      if (!noIndex || oldFile !== '/dev/null' || !reportedFile) return failure('bad-request', '差异不是单文件')
    }
    if (reportedFile !== file) return failure('bad-request', '差异包含其他文件或目录')
    data.entries++
    if (match[1] === '-' || match[2] === '-') data.binary = true
    else {
      data.additions += Number(match[1])
      data.deletions += Number(match[2])
    }
  }
  return { ok: true, data }
}

function trimDiff(raw: string, truncated: boolean): { diff: string; truncated: boolean } {
  const bytes = Buffer.from(raw, 'utf8')
  if (bytes.length > DIFF_MAX_BYTES) {
    raw = new StringDecoder('utf8').write(bytes.subarray(0, DIFF_MAX_BYTES))
    truncated = true
  }
  if (truncated) {
    const boundary = raw.lastIndexOf('\n')
    if (boundary >= 0) raw = raw.slice(0, boundary + 1)
  }
  return { diff: raw, truncated }
}

export async function getDiff(ctx: ReadContext, input: GitUiDiffRequest): Promise<GitUiResult<GitUiDiffData>> {
  try {
    if (ctx.ownership === 'not-a-repo') return failure('not-a-repo', '当前目录不是 Git 仓库')
    if (!input || typeof input.dir !== 'string' || !input.dir) return failure('bad-request', '工作区目录无效')
    if (!['unstaged', 'staged', 'untracked', 'commit', 'range'].includes(input.scope)) return failure('bad-request', '差异范围无效')
    const file = normalizeFile(input.file)
    if (!file) return failure('bad-request', '文件路径必须是仓库内的单个相对路径')
    const [contextDir, requestedDir] = await Promise.all([fs.realpath(ctx.dir), fs.realpath(input.dir)])
    if (sharedPathKey(contextDir) !== sharedPathKey(requestedDir)) return failure('dir-not-allowed', '请求目录与已授权目录不一致')
    const top = await ctx.git(['rev-parse', '--path-format=absolute', '--show-toplevel'], { maxBytes: 64 * 1024 })
    if (!top.ok || top.truncated) return gitFailure(top)
    const topPath = top.stdout.replace(/\r?\n$/, '')
    if (!path.isAbsolute(topPath)) return failure('git-failed', '无法确定仓库根目录')
    const root = await fs.realpath(topPath)
    if (!inside(root, contextDir)) return failure('dir-not-allowed', '工作区不在仓库内')
    const filePath = path.resolve(root, ...file.split('/'))
    if (!inside(root, filePath)) return failure('bad-request', '文件路径超出仓库')
    const inspected = await inspectFile(root, file)
    if (!inspected.ok) return inspected
    if (input.scope === 'untracked' && !inspected.data.exists) return failure('not-found', '未跟踪文件不存在')

    const literal = `:(top,literal)${file}`
    const revisions: string[] = []
    const trees: string[] = []
    if (input.scope === 'commit' || input.scope === 'range') {
      const base = await resolveRef(ctx, root, input.baseRef)
      if (!base.ok) return base
      revisions.push(base.data)
      trees.push(base.data)
      if (input.scope === 'commit') trees.push(`${base.data}^1`)
      else {
        const target = await resolveRef(ctx, root, input.targetRef)
        if (!target.ok) return target
        revisions.push(target.data)
        trees.push(target.data)
      }
    } else if (input.scope === 'staged') {
      trees.push('HEAD')
    }
    if (input.scope === 'staged' || input.scope === 'unstaged') {
      const indexError = await checkIndexPath(ctx, root, file, literal)
      if (indexError) return indexError
    }
    const treeError = await checkTreePath(ctx, root, file, trees)
    if (treeError) return treeError
    const noIndex = input.scope === 'untracked'
    if (noIndex) {
      const untracked = await ctx.git(['-C', root, 'ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--', literal], { maxBytes: METADATA_MAX_BYTES })
      if (!untracked.ok) return gitFailure(untracked)
      if (untracked.truncated || !untracked.stdout.split('\0').includes(file)) return failure('bad-request', '所选文件不是未跟踪文件')
    }

    const prefix = ['-C', root]
    if (input.scope === 'commit') prefix.push('diff-tree', '--root', '-m', '--first-parent', '--no-commit-id', '-r')
    else {
      prefix.push('diff')
      if (noIndex) prefix.push('--no-index')
      else if (input.scope === 'staged') prefix.push('--cached')
    }
    prefix.push(...DIFF_OPTIONS)
    const tail = [...revisions, '--', ...(noIndex ? ['/dev/null', file] : [literal])]
    const stats = await ctx.git([...prefix, '--numstat', '-z', ...tail], { maxBytes: METADATA_MAX_BYTES })
    if (stats.truncated || (!stats.ok && !(noIndex && stats.code === 1 && stats.stdout))) return gitFailure(stats)
    const counts = parseNumstat(stats.stdout, file, noIndex)
    if (!counts.ok) return counts
    const checked = await inspectFile(root, file)
    if (!checked.ok) return checked
    if (noIndex && !checked.data.exists) return failure('not-found', '未跟踪文件已不存在')
    if (!counts.data.entries || counts.data.binary) {
      return {
        ok: true,
        data: {
          file,
          scope: input.scope,
          additions: counts.data.additions,
          deletions: counts.data.deletions,
          diff: '',
          binary: counts.data.binary,
          truncated: false,
          empty: !counts.data.entries,
          ...(counts.data.binary ? { note: '二进制文件无法显示文本差异' } : {})
        }
      }
    }
    const patch = await ctx.git([...prefix, '--patch', ...tail], { maxBytes: DIFF_MAX_BYTES })
    if (!patch.ok && !patch.truncated && !(noIndex && patch.code === 1 && patch.stdout)) return gitFailure(patch)
    const finalCheck = await inspectFile(root, file)
    if (!finalCheck.ok) return finalCheck
    if (noIndex && !finalCheck.data.exists) return failure('not-found', '未跟踪文件已不存在')
    const bounded = trimDiff(patch.stdout, patch.truncated)
    return {
      ok: true,
      data: {
        file,
        scope: input.scope,
        additions: counts.data.additions,
        deletions: counts.data.deletions,
        diff: bounded.diff,
        binary: false,
        truncated: bounded.truncated,
        empty: false,
        ...(bounded.truncated ? { note: '差异内容超过上限，行数为完整统计' } : {})
      }
    }
  } catch (error) {
    return failure('git-failed', error instanceof Error ? error.message : String(error))
  }
}
