// 评审材料：创建会议时落盘快照、给成员列出绝对路径。只读用户文件，只写会议自己的临时目录。
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { reviewTargetOf, type MeetingReviewTarget, type MeetingSource } from '../shared/meeting-room'

export const MATERIAL_TEXT_MAX = 1_000_000
export const MATERIAL_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const MATERIAL_DESCRIPTION_MAX = 4_000
const DOCUMENT_MAX_BYTES = 2 * 1024 * 1024
const DIFF_MAX_BYTES = 4 * 1024 * 1024
const UNTRACKED_MAX_FILES = 100
const UNTRACKED_MAX_BYTES = 200 * 1024
const PREVIEW_CHARS = 500
const IMAGE_TYPES: Record<string, string> = { png: 'png', jpg: 'jpg', jpeg: 'jpg', gif: 'gif', webp: 'webp' }

export interface SnapshotInput {
  scratchDir: string
  workdir: string
  sources: readonly MeetingSource[]
  /** 另一场会的导出内容 */
  loadMeeting: (meetingId: string) => { title: string; markdown: string } | null
}

export interface SnapshotResult {
  /** 广播用：正文截短、不留 dataUrl */
  sources: MeetingSource[]
  target: MeetingReviewTarget
  /** 文档类评审的原稿全文 */
  original?: string
}

/** 未跟踪文件里名字像密钥或凭据的：只列路径，内容绝不送给模型 */
const SECRET_NAME = /^(?:\.env.*|\.npmrc|\.netrc|id_(?:rsa|dsa|ecdsa|ed25519).*|.*\.(?:pem|key|pfx|p12|ppk|keystore|jks)|.*(?:credential|secret).*)$/i

/** 快照文件名只由序号决定，不含任何用户输入 */
export function materialFile(scratchDir: string, index: number, source: MeetingSource): string | undefined {
  const name = `source-${index + 1}`
  if (source.type === 'text' || source.type === 'meeting' || source.type === 'description') return path.join(scratchDir, `${name}.md`)
  if (source.type === 'changes') return path.join(scratchDir, `${name}.diff`)
  if (source.type === 'image') return source.path
  return undefined
}

/** 给成员的材料清单（绝对路径） */
export function describeMaterials(scratchDir: string, sources: readonly MeetingSource[]): string[] {
  return sources.map((source, index) => {
    const file = materialFile(scratchDir, index, source)
    if (source.type === 'path') return `${source.directory ? '文件夹' : '文件'}：${source.path}`
    if (source.type === 'text') return `文字稿「${source.title}」：${file}`
    if (source.type === 'image') return `截图「${source.title}」：${file}`
    if (source.type === 'meeting') return `另一场会议「${source.title}」的文档：${file}`
    if (source.type === 'changes') return `代码改动（${source.scope === 'uncommitted' ? '未提交的' : `当前分支相对 ${source.base}`}）的 diff：${file}`
    return `用户的描述：${file}`
  })
}

function userPath(value: string): string {
  if (!path.isAbsolute(value) || value.split(/[\\/]/).includes('..')) throw new Error(`路径必须是不含 .. 的绝对路径：${value}`)
  return path.normalize(value)
}

function statOf(file: string): fs.Stats {
  try {
    return fs.statSync(file)
  } catch {
    throw new Error(`找不到：${file}`)
  }
}

function readDocument(file: string): string {
  if (statOf(file).size > DOCUMENT_MAX_BYTES) throw new Error('文字稿超过 2MB，无法直接改稿')
  try {
    // ignoreBOM：保留 BOM，导出时逐字节还原
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file))
  } catch {
    throw new Error('文字稿不是 UTF-8 编码')
  }
}

function git(workdir: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_EXTERNAL_DIFF']) delete env[key]
  return new Promise((resolve) => {
    execFile('git', ['-C', workdir, '-c', 'core.quotepath=off', '-c', 'core.fsmonitor=false', ...args], { env, windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || (error ? error.message : '') })
    })
  })
}

async function collectChanges(workdir: string, source: Extract<MeetingSource, { type: 'changes' }>): Promise<{ diff: string; base?: string }> {
  if (!workdir) throw new Error('没有工作区，无法读取代码改动')
  if (!(await git(workdir, ['rev-parse', '--is-inside-work-tree'])).ok) throw new Error('工作区不是 git 仓库，无法读取代码改动')
  // 参数末尾一律加 --：仓库里叫 HEAD 或分支名的文件不会让 git 认错
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color']
  const must = async (args: string[]) => {
    const result = await git(workdir, args)
    if (!result.ok) throw new Error(`读取改动失败：${result.stderr.trim().slice(0, 300)}`)
    return result.stdout
  }
  if (source.scope === 'branch') {
    const exists = async (ref: string) => (await git(workdir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).ok
    let base = source.base?.trim()
    if (base && (base.startsWith('-') || !(await exists(base)))) throw new Error(`找不到用来比较的分支或提交：${base}`)
    if (!base) {
      for (const candidate of ['main', 'master', 'origin/main', 'origin/master']) {
        if (await exists(candidate)) { base = candidate; break }
      }
      if (!base) throw new Error('没找到主分支，请指定要比较的分支')
    }
    const diff = await must([...diffArgs, `${base}...HEAD`, '--'])
    if (!diff.trim()) throw new Error(`当前分支相对 ${base} 没有改动，没有可审的内容`)
    return { diff, base }
  }
  const hasHead = (await git(workdir, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok
  let diff = hasHead ? await must([...diffArgs, 'HEAD', '--']) : `${await must([...diffArgs, '--cached', '--'])}${await must([...diffArgs, '--'])}`
  const root = (await must(['rev-parse', '--show-toplevel'])).trim()
  const untracked = (await must(['ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--', ':/'])).split('\0').filter(Boolean)
  untracked.forEach((relative, index) => {
    const secret = SECRET_NAME.test(path.basename(relative))
    let body = secret ? '（可能含密钥，没有收录）\n' : '（内容未收录，请直接打开文件查看）\n'
    if (!secret) try {
      const file = path.join(root, relative)
      const stat = fs.lstatSync(file)
      if (index < UNTRACKED_MAX_FILES && stat.isFile() && stat.size <= UNTRACKED_MAX_BYTES) {
        const bytes = fs.readFileSync(file)
        if (!bytes.includes(0)) body = bytes.toString('utf8')
      }
    } catch {}
    diff += `\n=== 新文件（未跟踪）: ${relative} ===\n${body}`
  })
  if (!diff.trim()) throw new Error('工作区没有未提交的改动，没有可审的内容')
  return { diff }
}

function writeImage(scratchDir: string, index: number, source: Extract<MeetingSource, { type: 'image' }>): string {
  let bytes: Buffer
  let extension: string | undefined
  if (source.dataUrl) {
    const match = /^data:image\/([a-z]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(source.dataUrl)
    extension = match ? IMAGE_TYPES[match[1]] : undefined
    if (!match || !extension) throw new Error('截图只支持 png、jpg、gif、webp')
    bytes = Buffer.from(match[2], 'base64')
  } else if (source.path) {
    const file = userPath(source.path)
    extension = IMAGE_TYPES[path.extname(file).slice(1).toLowerCase()]
    if (!extension) throw new Error('截图只支持 png、jpg、gif、webp')
    if (statOf(file).size > MATERIAL_IMAGE_MAX_BYTES) throw new Error('截图超过 10MB')
    bytes = fs.readFileSync(file)
  } else throw new Error('截图缺少内容')
  if (!bytes.length || bytes.length > MATERIAL_IMAGE_MAX_BYTES) throw new Error('截图为空或超过 10MB')
  const target = path.join(scratchDir, `source-${index + 1}.${extension}`)
  fs.writeFileSync(target, bytes)
  return target
}

export async function snapshotSources(input: SnapshotInput): Promise<SnapshotResult> {
  const { scratchDir } = input
  fs.mkdirSync(scratchDir, { recursive: true })
  const target = reviewTargetOf(input.sources)
  const sources: MeetingSource[] = []
  let original: string | undefined
  for (const [index, source] of input.sources.entries()) {
    const file = materialFile(scratchDir, index, source)
    if (source.type === 'text') {
      if (!source.text.trim() || source.text.length > MATERIAL_TEXT_MAX) throw new Error('贴的文字为空或过长')
      fs.writeFileSync(file!, source.text)
      if (target === 'document') original = source.text
      sources.push({ type: 'text', title: source.title, text: source.text.length > PREVIEW_CHARS ? `${source.text.slice(0, PREVIEW_CHARS)}…` : source.text })
    } else if (source.type === 'description') {
      const text = source.text.trim()
      if (!text || text.length > MATERIAL_DESCRIPTION_MAX) throw new Error(`描述为空或超过 ${MATERIAL_DESCRIPTION_MAX} 字`)
      fs.writeFileSync(file!, text)
      sources.push({ type: 'description', text })
    } else if (source.type === 'meeting') {
      const loaded = input.loadMeeting(source.meetingId)
      if (!loaded || !loaded.markdown.trim()) throw new Error('那场会没有共用文档')
      fs.writeFileSync(file!, loaded.markdown)
      if (target === 'document') original = loaded.markdown
      sources.push({ type: 'meeting', meetingId: source.meetingId, title: loaded.title })
    } else if (source.type === 'path') {
      const resolved = userPath(source.path)
      const directory = statOf(resolved).isDirectory()
      if (directory !== source.directory) throw new Error(`${resolved} ${directory ? '是文件夹' : '不是文件夹'}`)
      if (target === 'document') {
        original = readDocument(resolved)
        if (!original.trim()) throw new Error('文字稿是空的')
      }
      sources.push({ type: 'path', path: resolved, directory })
    } else if (source.type === 'changes') {
      const { diff, base } = await collectChanges(input.workdir, source)
      const bytes = Buffer.from(diff, 'utf8')
      fs.writeFileSync(file!, bytes.length > DIFF_MAX_BYTES
        ? Buffer.concat([bytes.subarray(0, DIFF_MAX_BYTES), Buffer.from('\n（diff 太长，后面已截断，请直接读工作区里的文件）\n')])
        : bytes)
      sources.push({ type: 'changes', scope: source.scope, ...(base ? { base } : {}) })
    } else {
      sources.push({ type: 'image', title: source.title, path: writeImage(scratchDir, index, source) })
    }
  }
  return { sources, target, ...(original === undefined ? {} : { original }) }
}
