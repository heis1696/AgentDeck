import { constants as fsConstants, promises as fs } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { sanitizeGitOutput } from '../../shared/git-ui'
import type { GitUiDiffData, GitUiDiffRequest, GitUiResult } from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'
import type { ReadContext } from './status'
import { classifyFailure, resolveErrorCode } from './git-errors'
import { hashRawHunk, HUNK_DIFF_OPTIONS, parseRawDiffPatch } from './patch'

const DIFF_MAX_BYTES = 256 * 1024
const METADATA_MAX_BYTES = 128 * 1024
// 展示层基础选项；--no-renames 只在未开启 detectRenames 时追加（默认与补丁引擎 patch.ts 的固定选项一致）
const DIFF_OPTIONS = ['--no-ext-diff', '--no-textconv', '--no-color']
const DEFAULT_CONTEXT_LINES = 3

type GitReadResult = Awaited<ReturnType<ReadContext['git']>>
type Failure = Extract<GitUiResult<never>, { ok: false }>

function failure(code: Failure['code'], error: string): Failure {
  return { ok: false, code, error: sanitizeGitOutput(error).slice(0, 2000) }
}

function gitFailure(result: GitReadResult): Failure {
  return failure(classifyFailure(result), result.stderr.trim() || result.stdout.trim() || 'Git 命令执行失败')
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

interface FileIdentity {
  realPath: string
  stats: BigIntStats
}

async function inspectFile(root: string, file: string, captureIdentity = false): Promise<GitUiResult<{ exists: boolean; identity?: FileIdentity }>> {
  const parts = file.split('/')
  let current = root
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index])
    let info
    try {
      info = captureIdentity ? await fs.lstat(current, { bigint: true }) : await fs.lstat(current)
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
    if (index === parts.length - 1 && captureIdentity) {
      if (sharedPathKey(current) !== sharedPathKey(resolved)) return failure('bad-request', '文件路径已发生变化')
      const stats = info as BigIntStats
      if (stats.ino === 0n) return failure('unsupported', '文件系统无法验证文件身份')
      return { ok: true, data: { exists: true, identity: { realPath: resolved, stats } } }
    }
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

/** 返回 null 表示两端无共同祖先（git merge-base 退出码 1）；其余失败如实报错 */
async function resolveMergeBase(ctx: ReadContext, root: string, base: string, target: string): Promise<GitUiResult<string | null>> {
  const result = await ctx.git(['-C', root, 'merge-base', base, target], { maxBytes: 4096 })
  if (!result.ok && !result.truncated && result.code === 1) return { ok: true, data: null }
  if (!result.ok || result.truncated) return gitFailure(result)
  const oid = result.stdout.trim()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(oid)) return failure('git-failed', '无法解析 merge-base 结果')
  return { ok: true, data: oid }
}

function appendNote(...notes: Array<string | undefined>): string | undefined {
  const text = notes.filter(Boolean).join('；')
  return text || undefined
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

async function checkTreePath(ctx: ReadContext, root: string, file: string, ref: string): Promise<Failure | null> {
  const result = await ctx.git(['-C', root, 'cat-file', '-t', `${ref}:${file}`], { maxBytes: 4096 })
  if (result.truncated) return failure('git-failed', '无法读取 Git 对象类型')
  if (!result.ok) return result.code === 128 ? null : gitFailure(result)
  return result.stdout.trim() === 'blob' ? null : failure('bad-request', '路径不是单个普通文件')
}

interface Numstat {
  additions: number
  deletions: number
  binary: boolean
  entries: number
  /** -z numstat 重命名记录的源路径（旧路径原始字节，未加引号） */
  renamedFrom?: string
}

function parseNumstat(raw: string, file: string, noIndex: boolean, detectRenames = false): GitUiResult<Numstat> {
  const records = raw.split('\0')
  const data: Numstat = { additions: 0, deletions: 0, binary: false, entries: 0 }
  for (let index = 0; index < records.length; index++) {
    const record = records[index]
    if (!record) continue
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(record)
    if (!match) return failure('git-failed', '无法解析 Git 差异统计')
    let reportedFile = match[3]
    let renameSource: string | undefined
    if (!reportedFile) {
      const oldFile = records[++index]
      reportedFile = records[++index]
      // -z numstat 对新建文件（/dev/null）与重命名记录都拆成额外 NUL 字段
      const renamePair = detectRenames && oldFile && oldFile !== '/dev/null' && !!reportedFile
      const nullNew = noIndex && oldFile === '/dev/null'
      if (!renamePair && !nullNew) return failure('bad-request', '差异不是单文件')
      if (renamePair) renameSource = oldFile
    }
    if (reportedFile !== file) {
      // detectRenames 下相似度低于阈值时旧路径按独立删除展示：跳过它，只统计目标文件
      if (!detectRenames) return failure('bad-request', '差异包含其他文件或目录')
      continue
    }
    if (renameSource) data.renamedFrom = renameSource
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

function sameFileStats(first: BigIntStats, second: BigIntStats): boolean {
  return second.isFile() && first.dev === second.dev && first.ino === second.ino && first.size === second.size &&
    first.mode === second.mode && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs
}

async function checkUntrackedIdentity(root: string, file: string, expected: FileIdentity): Promise<Failure | null> {
  const checked = await inspectFile(root, file, true)
  if (!checked.ok) return checked
  const actual = checked.data.identity
  if (!actual || sharedPathKey(actual.realPath) !== sharedPathKey(expected.realPath) || !sameFileStats(expected.stats, actual.stats)) {
    return failure('bad-request', '未跟踪文件或路径已发生变化')
  }
  return null
}

function quoteDiffPath(file: string): string {
  let result = '"'
  for (const character of file) {
    const code = character.codePointAt(0)!
    if (character === '"' || character === '\\') result += `\\${character}`
    else if (code < 32 || code === 127) result += `\\${code.toString(8).padStart(3, '0')}`
    else result += character
  }
  return `${result}"`
}

async function readUntrackedDiff(root: string, file: string, filePath: string, expected: FileIdentity): Promise<GitUiResult<GitUiDiffData>> {
  const initialError = await checkUntrackedIdentity(root, file, expected)
  if (initialError) return initialError
  if (expected.stats.size > BigInt(Number.MAX_SAFE_INTEGER)) return failure('unsupported', '文件过大，无法安全读取')
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  try {
    if (!sameFileStats(expected.stats, await handle.stat({ bigint: true }))) return failure('bad-request', '未跟踪文件或路径已发生变化')
    const openedError = await checkUntrackedIdentity(root, file, expected)
    if (openedError) return openedError

    const size = Number(expected.stats.size)
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let position = 0
    let additions = 0
    let lastByte = 0
    let binary = false
    while (position < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position)
      if (!bytesRead) return failure('bad-request', '未跟踪文件读取期间发生变化')
      for (let index = 0; index < bytesRead; index++) {
        if (buffer[index] === 0) binary = true
        if (buffer[index] === 10) additions++
      }
      lastByte = buffer[bytesRead - 1]
      position += bytesRead
    }
    if (size && lastByte !== 10) additions++
    if (!sameFileStats(expected.stats, await handle.stat({ bigint: true }))) return failure('bad-request', '未跟踪文件读取期间发生变化')

    let diff = ''
    let truncated = false
    if (!binary) {
      const parts: string[] = []
      let outputBytes = 0
      const append = (value: string): void => {
        if (!value || truncated) return
        const bytes = Buffer.from(value, 'utf8')
        const remaining = DIFF_MAX_BYTES - outputBytes
        if (bytes.length > remaining) {
          const partial = new StringDecoder('utf8').write(bytes.subarray(0, remaining))
          parts.push(partial)
          outputBytes += Buffer.byteLength(partial)
          truncated = true
        } else {
          parts.push(value)
          outputBytes += bytes.length
        }
      }
      const oldPath = quoteDiffPath(`a/${file}`)
      const newPath = quoteDiffPath(`b/${file}`)
      const mode = (expected.stats.mode & 0o111n) !== 0n ? '100755' : '100644'
      append(`diff --git ${oldPath} ${newPath}\nnew file mode ${mode}\n`)
      if (size) {
        append(`--- /dev/null\n+++ ${newPath}\n@@ -0,0 +1,${additions} @@\n`)
        position = 0
        let lineStart = true
        const decoder = new StringDecoder('utf8')
        const appendContent = (value: string): void => {
          if (!value || truncated) return
          append(`${lineStart ? '+' : ''}${value.replace(/\n(?=[\s\S])/g, '\n+')}`)
          lineStart = value.endsWith('\n')
        }
        while (position < size && !truncated) {
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position)
          if (!bytesRead) return failure('bad-request', '未跟踪文件读取期间发生变化')
          position += bytesRead
          appendContent(decoder.write(buffer.subarray(0, bytesRead)))
        }
        if (!truncated) {
          appendContent(decoder.end())
          if (lastByte !== 10) append('\n\\ No newline at end of file\n')
        }
      }
      const bounded = trimDiff(parts.join(''), truncated)
      diff = bounded.diff
      truncated = bounded.truncated
    }
    if (!sameFileStats(expected.stats, await handle.stat({ bigint: true }))) return failure('bad-request', '未跟踪文件读取期间发生变化')
    const finalError = await checkUntrackedIdentity(root, file, expected)
    if (finalError) return finalError
    return {
      ok: true,
      data: {
        file,
        scope: 'untracked',
        additions: binary ? 0 : additions,
        deletions: 0,
        diff,
        binary,
        truncated,
        empty: false,
        ...(binary ? { note: '二进制文件无法显示文本差异' } : truncated ? { note: '差异内容超过上限，行数为完整统计' } : {})
      }
    }
  } finally {
    await handle.close()
  }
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
    const inspected = await inspectFile(root, file, input.scope === 'untracked')
    if (!inspected.ok) return inspected
    if (input.scope === 'untracked' && !inspected.data.exists) return failure('not-found', '未跟踪文件不存在')

    const literal = `:(top,literal)${file}`
    const revisions: string[] = []
    const trees: string[] = []
    let rangeNote: string | undefined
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
        const mode = input.compareMode ?? 'three-dot'
        if (mode === 'three-dot') {
          // 三点语义与 integration.ts 的 target...source 同源：只展示 targetRef 自分叉以来的改动
          const mergeBase = await resolveMergeBase(ctx, root, base.data, target.data)
          if (!mergeBase.ok) return mergeBase
          if (mergeBase.data) {
            revisions[0] = mergeBase.data
            trees[0] = mergeBase.data
          } else {
            rangeNote = '两分支无共同祖先，当前展示两端直接差异'
          }
        }
      }
    } else if (input.scope === 'staged') {
      trees.push('HEAD')
    }
    const actionable = input.scope === 'staged' || input.scope === 'unstaged'
    const errors = await Promise.all([
      actionable ? checkIndexPath(ctx, root, file, literal) : null,
      ...trees.map(ref => checkTreePath(ctx, root, file, ref))
    ])
    for (const error of errors) if (error) return error
    const noIndex = input.scope === 'untracked'
    if (noIndex) {
      const untracked = await ctx.git(['-C', root, 'ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--', literal], { maxBytes: METADATA_MAX_BYTES })
      if (!untracked.ok) return gitFailure(untracked)
      if (untracked.truncated || !untracked.stdout.split('\0').includes(file)) return failure('bad-request', '所选文件不是未跟踪文件')
      if (!inspected.data.identity) return failure('bad-request', '无法验证未跟踪文件身份')
      return await readUntrackedDiff(root, file, filePath, inspected.data.identity)
    }

    // 展示选项归一化（IPC 校验器已约束取值，这里对直连调用再做防御性钳制）
    const contextLines = typeof input.contextLines === 'number' && Number.isFinite(input.contextLines)
      ? Math.min(100000, Math.max(0, Math.floor(input.contextLines))) : DEFAULT_CONTEXT_LINES
    const ignoreWhitespace = input.ignoreWhitespace === true
    const detectRenames = input.detectRenames === true
    // 硬规则：非默认选项时不产出 hunkHashes——补丁引擎 patch.ts 按固定选项（-U3、--no-renames）
    // 重读 diff 生成补丁，展示选项一变 hunk 序号与行序号就对不上；前端据此隐藏块级/行级暂存按钮。
    const nonDefaultOptions = contextLines !== DEFAULT_CONTEXT_LINES || ignoreWhitespace || detectRenames
    // 上下文行数：默认沿用 HUNK_DIFF_OPTIONS 的 -U3；显式指定时替换同位置的 -U 值
    const hunkOptions = contextLines === DEFAULT_CONTEXT_LINES
      ? HUNK_DIFF_OPTIONS
      : HUNK_DIFF_OPTIONS.map(option => option === '-U3' ? `-U${contextLines}` : option)

    const prefix = ['-C', root, '-c', 'diff.suppressBlankEmpty=false']
    if (input.scope === 'commit') prefix.push('diff-tree', '--root', '-m', '--first-parent', '--no-commit-id', '-r')
    else {
      prefix.push('diff')
      if (input.scope === 'staged') prefix.push('--cached')
    }
    prefix.push(...DIFF_OPTIONS)
    // detectRenames：显式 --find-renames（diff-tree 是 plumbing，不读 diff.renames 默认值；
    // porcelain 传显式旗标也免受用户 diff.renames=false 配置影响）。默认路径保持 --no-renames 与补丁引擎一致。
    prefix.push(detectRenames ? '--find-renames' : '--no-renames')
    // detectRenames：git 的重命名探测要求 pathspec 同时匹配新旧两个路径，单路径过滤会在树差
    // 阶段剪掉旧路径导致探测失效；先用同参数的 name-status 全量扫描找到源路径（截断则放弃）。
    let renameSource: string | undefined
    if (detectRenames) {
      const scan = await ctx.git([...prefix, '--name-status', '-z', ...revisions], { maxBytes: METADATA_MAX_BYTES })
      if (scan.ok && !scan.truncated) {
        const fields = scan.stdout.split('\0')
        for (let index = 0; index < fields.length; index++) {
          const status = fields[index]
          if (!status) continue
          // R（重命名）/ C（复制）记录带两个路径字段，其余状态一个
          const paired = status[0] === 'R' || status[0] === 'C'
          const source = fields[++index] ?? ''
          const target = paired ? fields[++index] ?? '' : source
          if (target === file) {
            if (paired) renameSource = source
            break
          }
        }
      }
    }
    const tail = [...revisions, '--', ...(renameSource ? [renameSource, file] : [file]).map(path => `:(top,literal)${path}`)]
    // 工作区单文件只遍历一次。-z --patch 用双 NUL 分隔统计和原始补丁，
    // 字节切分可保留非 UTF-8 行的 hunk 校验值。冲突合并输出等特殊格式走原路径。
    let statsText: string | undefined
    let combined: GitReadResult | undefined
    if (actionable) {
      const both = await ctx.git([...prefix, '--numstat', '-z', '--patch', ...hunkOptions, ...(ignoreWhitespace ? ['-w'] : []), ...tail],
        { maxBytes: METADATA_MAX_BYTES + DIFF_MAX_BYTES, captureBuffer: true })
      if (!both.ok && !both.truncated) return gitFailure(both)
      const bytes = both.stdoutBuffer
      const end = bytes?.indexOf('\0\0') ?? -1
      if (bytes && end >= 0 && end < METADATA_MAX_BYTES) {
        statsText = bytes.toString('utf8', 0, end)
        const patch = bytes.subarray(end + 2)
        combined = { ...both, stdout: patch.toString('utf8'), stdoutBuffer: patch, truncated: both.truncated || patch.length > DIFF_MAX_BYTES }
      } else if (!both.truncated && !both.stdout) statsText = ''
    }
    if (statsText === undefined) {
      const stats = await ctx.git([...prefix, '--numstat', '-z', ...(ignoreWhitespace ? ['-w'] : []), ...tail], { maxBytes: METADATA_MAX_BYTES })
      if (stats.truncated || !stats.ok) return gitFailure(stats)
      statsText = stats.stdout
    }
    const counts = parseNumstat(statsText, file, false, detectRenames)
    if (!counts.ok) return counts
    const checked = await inspectFile(root, file)
    if (!checked.ok) return checked
    if (!counts.data.entries || counts.data.binary) {
      const note = appendNote(counts.data.binary ? '二进制文件无法显示文本差异' : undefined, rangeNote)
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
          contextLines,
          ...(counts.data.renamedFrom ? { renamedFrom: counts.data.renamedFrom } : {}),
          ...(note ? { note } : {})
        }
      }
    }
    const options = { maxBytes: DIFF_MAX_BYTES, captureBuffer: actionable }
    const patch = combined ?? await ctx.git([
      ...prefix, '--patch',
      ...(actionable ? hunkOptions : contextLines !== DEFAULT_CONTEXT_LINES ? [`-U${contextLines}`] : []),
      ...(ignoreWhitespace ? ['-w'] : []),
      ...tail
    ], options)
    if (!patch.ok && !patch.truncated) return gitFailure(patch)
    const finalCheck = await inspectFile(root, file)
    if (!finalCheck.ok) return finalCheck
    const bounded = trimDiff(patch.stdout, patch.truncated)
    const note = appendNote(rangeNote, bounded.truncated ? '差异内容超过上限，行数为完整统计' : undefined)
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
        contextLines,
        ...(counts.data.renamedFrom ? { renamedFrom: counts.data.renamedFrom } : {}),
        ...(actionable && !nonDefaultOptions && !bounded.truncated && patch.stdoutBuffer
          ? { hunkHashes: parseRawDiffPatch(patch.stdoutBuffer).hunks.map(hunk => hashRawHunk(hunk.bytes)) } : {}),
        ...(note ? { note } : {})
      }
    }
  } catch (error) {
    return failure(resolveErrorCode(error), error instanceof Error ? error.message : String(error))
  }
}
