// 交付详情阅读（领队 MCP 单的只读内容面）：把内存 BatchFile 渲染成 DeliveryContent。
// 只读约定：不触碰工作区、索引与 Git 对象，不按外部路径读磁盘；diff 用 git diff --no-index
// 在系统临时目录（mkdtemp 隔离）的固定文件名上生成（--no-ext-diff --no-textconv 禁外部差异器），
// 头部整行改写为真实仓相对路径后整目录清理；无建议的合并结果明确拒绝，绝不渲染成空删除。
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { BatchFile, DeliveryContent, DeliveryView, FileContribution, ReadDeliveryContent } from '../delivery-tools'
import { readOnlyGitEnv, runGit } from '../git/exec'
import { binary, sameBytes } from './delivery'

export type ContentView = Exclude<DeliveryView, 'summary'>

/** 单条 diff 的超时，对齐 git/diff.ts 的 FILE_DIFF_TIMEOUT_MS */
const DIFF_TIMEOUT_MS = 15_000
/** 每次调用的 diff 并发上限（Windows spawn 有冷启动成本，100 份贡献顺序跑太慢） */
const DIFF_CONCURRENCY = 8
/** 调用方传入的 limit 无效时的兜底页长（UTF-16 code unit 数） */
export const DELIVERY_PAGE_DEFAULT_LIMIT = 20_000
/** --no-index 固定参数：quotepath=false 让中文路径原样展示；禁外部 diff 与 textconv；-U3 统一补丁 */
const DIFF_ARGS = ['-c', 'core.quotepath=false', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--unified=3', '--'] as const

const VIEWS: readonly ContentView[] = ['diff', 'base', 'source', 'workspace', 'merged']

const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff
const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff

/** 按文本分页：offset/limit 是 UTF-16 code unit；代理对不允许截断——
 *  起点落在低半区时回退一格整对纳入本页（宁重复不截半）；
 *  终点切断整对时把整对推给下一页；limit=1 的退化场景保对完整、允许超限 1。 */
export function pageText(text: string, offset: number, limit: number): { text: string; nextOffset?: number } {
  const length = text.length
  let start = Number.isFinite(offset) && offset > 0 ? Math.min(offset, length) : 0
  if (start > 0 && start < length && isLow(text.charCodeAt(start)) && isHigh(text.charCodeAt(start - 1))) start -= 1
  const rawEnd = Math.min(length, start + limit)
  let end = rawEnd
  if (end < length && end > start && isLow(text.charCodeAt(end)) && isHigh(text.charCodeAt(end - 1))) {
    end = end - 1 > start ? end - 1 : Math.min(length, end + 1)
  }
  const page = text.slice(start, end)
  return end < length ? { text: page, nextOffset: end } : { text: page }
}

/** git 头部路径写法与 git 自身一致：含引号/反斜杠/TAB/控制字符时 C 转义加引号；
 *  含空格时 ---/+++ 行尾补 TAB 消歧（diff --git 行不补，与 git 实测行为一致） */
function gitHeaderPath(prefix: 'a' | 'b', realPath: string, tab: boolean): string {
  if (/["\\\t\x00-\x1f]/.test(realPath)) return quotedGitPath(`${prefix}/${realPath}`)
  const prefixed = `${prefix}/${realPath}`
  return tab && realPath.includes(' ') ? `${prefixed}\t` : prefixed
}

/** git 的 C 风格引号路径：转义反斜杠、双引号与控制字符（八进制） */
function quotedGitPath(prefixed: string): string {
  const escaped = prefixed
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\x00-\x1f]/g, unit => `\\${unit.charCodeAt(0).toString(8).padStart(3, '0')}`)
  return `"${escaped}"`
}

/** --no-index 头部携带的是临时目录绝对路径：整行改写为真实仓相对路径；/dev/null 侧保留 */
function rewritePatchHeader(raw: string, realPath: string): string {
  const lines = raw.split('\n')
  const out: string[] = []
  let header = true
  for (const line of lines) {
    if (header) {
      if (line.startsWith('diff --git ')) {
        out.push(`diff --git ${gitHeaderPath('a', realPath, false)} ${gitHeaderPath('b', realPath, false)}`)
        continue
      }
      if (line.startsWith('--- ')) {
        out.push(line.startsWith('--- /dev/null') ? line : `--- ${gitHeaderPath('a', realPath, true)}`)
        continue
      }
      if (line.startsWith('+++ ')) {
        out.push(line.startsWith('+++ /dev/null') ? line : `+++ ${gitHeaderPath('b', realPath, true)}`)
        continue
      }
      if (line.startsWith('@@')) header = false
    }
    out.push(line)
  }
  return out.join('\n')
}

interface Job { file: BatchFile; contribution: FileContribution }

interface DiffPlan {
  kind: 'same' | 'binary' | 'add' | 'delete' | 'modify'
  /** 二进制场景的展示大小：优先队员版本，删除场景取基线 */
  size?: number
  basePath?: string
  nextPath?: string
}

const assertView = (view: ContentView) => {
  if (!VIEWS.includes(view)) throw new Error(`未知的交付视图：${String(view)}`)
}
const clampOffset = (offset: number) => Number.isFinite(offset) && offset > 0 ? offset : 0
const clampLimit = (limit: number) => Number.isFinite(limit) && limit > 0 ? limit : DELIVERY_PAGE_DEFAULT_LIMIT
/** 上游批次的二进制旗标（info / plan.file），与字节启发式独立 */
const flaggedBinary = (file: BatchFile) => file.info.binary === true || file.plan.file.binary === true

/** 单份字节渲染：二进制（旗标或字节判定）只给标志和大小，文本按页切 */
function contentOf(bytes: Buffer, flagged: boolean, offset: number, limit: number):
  Pick<DeliveryContent, 'text' | 'binary' | 'size' | 'nextOffset'> {
  if (flagged || binary(bytes)) return { binary: true, size: bytes.length }
  const page = pageText(bytes.toString('utf8'), offset, limit)
  return page.nextOffset === undefined ? { text: page.text } : { text: page.text, nextOffset: page.nextOffset }
}

/** workspace / merged 视图：无建议时明确拒绝（抛错由调用方转成 DeliveryError），禁止渲染成空删除 */
function renderPlanView({ file, contribution }: Job, view: 'workspace' | 'merged', offset: number, limit: number): DeliveryContent {
  const base = { seq: contribution.seq, branch: contribution.branch, path: contribution.path, view }
  const disk = view === 'workspace' ? file.plan.original : file.plan.next
  if (view === 'merged' && file.plan.skip && disk.bytes && disk === file.plan.original) {
    throw new Error(`交付路径 ${contribution.path} 没有可展示的合并建议：${file.plan.skip}`)
  }
  if (disk.bytes === undefined) {
    if (view === 'workspace' && file.plan.skip) {
      throw new Error(`交付路径 ${contribution.path} 的工作区内容不可读，拒绝渲染为空内容：${file.plan.skip}`)
    }
    if (view === 'merged' && (file.plan.skip || file.info.action === 'blocked')) {
      throw new Error(`交付路径 ${contribution.path} 没有可展示的合并建议，拒绝渲染为空删除：${file.plan.skip ?? file.info.reason ?? '已阻断'}`)
    }
    // 无 skip 的空 next 是删除落地、无字节的 original 是尚未写入工作区：如实渲染 absent
    return { ...base, absent: true }
  }
  return { ...base, ...contentOf(disk.bytes, flaggedBinary(file), offset, limit) }
}

/** base / source 视图：直接取贡献对应字节；未定义即该侧不存在（新增/删除） */
function renderFileView({ file, contribution }: Job, view: 'base' | 'source', offset: number, limit: number): DeliveryContent {
  const bytes = view === 'base' ? contribution.base?.bytes : contribution.source?.bytes
  const base = { seq: contribution.seq, branch: contribution.branch, path: contribution.path, view }
  return bytes === undefined
    ? { ...base, absent: true }
    : { ...base, ...contentOf(bytes, flaggedBinary(file), offset, limit) }
}

async function putTempFile(dir: string, name: string, bytes: Buffer): Promise<string> {
  const target = path.join(dir, name)
  await writeFile(target, bytes)
  return target
}

/** 预备单份 diff：二进制/相同字节不落盘不 spawn；新增/删除/修改写成固定文件名等待 --no-index */
async function prepareDiff(dir: string, index: number, { file, contribution }: Job): Promise<DiffPlan> {
  const base = contribution.base?.bytes
  const source = contribution.source?.bytes
  if (flaggedBinary(file) || binary(base) || binary(source)) {
    return { kind: 'binary', size: source?.length ?? base?.length ?? 0 }
  }
  if (sameBytes(base, source)) return { kind: 'same' }
  if (base === undefined) return { kind: 'add', nextPath: await putTempFile(dir, `next-${index}`, source!) }
  if (source === undefined) return { kind: 'delete', basePath: await putTempFile(dir, `base-${index}`, base) }
  return {
    kind: 'modify',
    basePath: await putTempFile(dir, `base-${index}`, base),
    nextPath: await putTempFile(dir, `next-${index}`, source)
  }
}

function diffArgs(plan: DiffPlan): string[] {
  if (plan.kind === 'add') return [...DIFF_ARGS, '/dev/null', plan.nextPath!]
  if (plan.kind === 'delete') return [...DIFF_ARGS, plan.basePath!, '/dev/null']
  return [...DIFF_ARGS, plan.basePath!, plan.nextPath!]
}

/** 保序的有界并发池 */
async function mapPool<T, R>(items: readonly T[], concurrency: number, run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await run(items[index]!, index)
    }
  }))
  return results
}

/** diff 视图：每份贡献一个完整统一补丁（基线 → 队员版本），在独立临时目录里 --no-index 生成 */
async function renderDiffs(jobs: Job[], offset: number, limit: number): Promise<DeliveryContent[]> {
  const dir = await mkdtemp(path.join(tmpdir(), 'agentdeck-delivery-'))
  try {
    const plans: DiffPlan[] = []
    for (const [index, job] of jobs.entries()) plans.push(await prepareDiff(dir, index, job))
    const patches = await mapPool(plans, DIFF_CONCURRENCY, async (plan, index) => {
      if (plan.kind === 'same') return ''
      if (plan.kind === 'binary') return undefined
      const result = await runGit(dir, diffArgs(plan), DIFF_TIMEOUT_MS, readOnlyGitEnv(), true)
      const target = jobs[index]!.contribution.path
      if (result.timedOut) throw new Error(`交付 diff 超时（${target}），已终止并清理临时目录`)
      if (!result.ok && result.code !== 1) {
        // --no-index 约定退出码 1 = 有差异；其余退出码一律失败并带出 stderr
        throw new Error(`git diff --no-index 失败（exit ${result.code}）：${(result.stderr || result.stdout).trim().slice(0, 500) || target}`)
      }
      return rewritePatchHeader(result.stdout, target)
    })
    return jobs.map((job, index) => {
      const plan = plans[index]!
      const base = { seq: job.contribution.seq, branch: job.contribution.branch, path: job.contribution.path, view: 'diff' as const }
      if (plan.kind === 'binary') return { ...base, binary: true, size: plan.size! }
      const page = pageText(patches[index] ?? '', offset, limit)
      return page.nextOffset === undefined ? { ...base, text: page.text } : { ...base, text: page.text, nextOffset: page.nextOffset }
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** 详情模式：每份贡献独立输出一条 DeliveryContent（workspace / merged 取 plan 层内容，逐贡献重复以便归属 seq）。
 *  offset / limit 是对每份文本的 UTF-16 位置与最大长度，代理对不截断，nextOffset 可续读；
 *  调用方持有仓库锁与任务租约，本函数零磁盘路径读取、零工作区写入。 */
export const readDeliveryContent: ReadDeliveryContent = async (files, view, offset, limit) => {
  assertView(view)
  const pageOffset = clampOffset(offset)
  const pageLimit = clampLimit(limit)
  const jobs: Job[] = []
  for (const file of files ?? []) for (const contribution of file?.contributions ?? []) jobs.push({ file, contribution })
  if (!jobs.length) return []
  if (view === 'diff') return renderDiffs(jobs, pageOffset, pageLimit)
  if (view === 'workspace' || view === 'merged') return jobs.map(job => renderPlanView(job, view, pageOffset, pageLimit))
  return jobs.map(job => renderFileView(job, view, pageOffset, pageLimit))
}
