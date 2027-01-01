import { writeScopeCompareKey } from '../../../shared/write-scope'
import type { ApplyRequest, DeliveryError, DeliveryPreview, DeliverySelection, DeliveryView, InspectRequest } from '../../delivery-tools'
import { normalizeRepoFilePath } from '../../git/diff'
import { asRecord } from '../args'
import type { ToolCallContext } from '../context'
import { AGENTDECK_MCP_TOOLS } from '../tool-names'
import { type ActiveRunEntry, type McpContextSnapshot, type McpRunBinding, type McpToolDefinition, type McpToolCallOutcome, stateOf } from '../types'

const MAX_SEQS = 20
const MAX_FILES = 100
const MAX_CONTENT_CHARS = 32_000
const VERSION_PATTERN = '^[0-9a-f]{64}$'
const versionRe = new RegExp(VERSION_PATTERN)
const views: readonly DeliveryView[] = ['summary', 'diff', 'base', 'source', 'workspace', 'merged']
const modes: readonly ApplyRequest['mode'][] = ['safe', 'partial', 'files']
const COMMON_KEYS = ['seq', 'seqs', 'files', 'version']
const INSPECT_KEYS = new Set([...COMMON_KEYS, 'view', 'offset', 'limit'])
const APPLY_KEYS = new Set([...COMMON_KEYS, 'mode'])

function canUseDeliveryTools(entry: ActiveRunEntry, snap: McpContextSnapshot): boolean {
  return snap.roleKind === 'leader' && !snap.teamCollab && !entry.binding.teamCollab
    && !snap.readOnlyWorkspace && snap.workspaceKind !== 'shared-readonly'
}

export function deliveryToolDefinitions(entry: ActiveRunEntry, snap: McpContextSnapshot): McpToolDefinition[] {
  if (!canUseDeliveryTools(entry, snap) || entry.initialSubordinates.length === 0) return []
  const seq = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }
  const common = {
    seq,
    seqs: { type: 'array', minItems: 1, maxItems: MAX_SEQS, uniqueItems: true, items: seq },
    version: { type: 'string', pattern: VERSION_PATTERN },
    files: { type: 'array', minItems: 1, maxItems: MAX_FILES, uniqueItems: true, items: { type: 'string', minLength: 1 } }
  }
  const selector = [{ required: ['seq'] }, { required: ['seqs'] }]
  const tools: McpToolDefinition[] = []
  if (entry.binding.inspectDelivery) tools.push({
    name: AGENTDECK_MCP_TOOLS.inspectDelivery,
    description: '只读检查当前交付。传 seq 或有序 seqs，files 用仓库相对路径。summary 列出路径和冲突，其他 view 需 files。翻页用 nextOffset 和 version。',
    inputSchema: {
      type: 'object',
      properties: {
        ...common,
        view: { type: 'string', enum: views, default: 'summary' },
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        limit: { type: 'integer', minimum: 1, maximum: MAX_CONTENT_CHARS, description: 'summary 最多 100 项，其余最多 32000 字符' }
      },
      oneOf: selector,
      additionalProperties: false
    }
  })
  if (entry.binding.applyDelivery) tools.push({
    name: AGENTDECK_MCP_TOOLS.applyDelivery,
    description: '应用已审核通过的交付。沿用检查的单号顺序和 version。safe 要求全批安全，partial 只应用安全项，files 模式须指定安全文件。',
    inputSchema: {
      type: 'object',
      properties: { ...common, mode: { type: 'string', enum: modes, default: 'safe' } },
      required: ['version'],
      oneOf: selector,
      additionalProperties: false
    }
  })
  return tools
}

class DeliveryInputError extends Error {}

function readArgs(rawArgs: unknown, keys: ReadonlySet<string>): Record<string, unknown> {
  const args = asRecord(rawArgs)
  if (!args || Object.keys(args).some(key => !keys.has(key))) {
    throw new DeliveryInputError('交付工具仅接受其 schema 中的参数。')
  }
  return args
}

function readSeqs(args: Record<string, unknown>): number[] {
  const single = Object.hasOwn(args, 'seq')
  const batch = Object.hasOwn(args, 'seqs')
  if (single !== batch) {
    const seqs: unknown = single ? [args.seq] : args.seqs
    if (Array.isArray(seqs) && seqs.length >= 1 && seqs.length <= MAX_SEQS
      && [...seqs].every(seq => typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0)
      && new Set(seqs).size === seqs.length) return seqs as number[]
  }
  throw new DeliveryInputError('请传 seq 或 seqs 二者之一。单号必须为正安全整数，批量允许 1–20 个不重复单号。')
}

function isSafeFile(file: unknown): file is string {
  return typeof file === 'string' && normalizeRepoFilePath(file) === file
    && !/[\x00-\x1f\x7f:]/.test(file)
    && file.split('/').every(part => part.toLowerCase() !== '.git'
      && (process.platform !== 'win32' || (!/[<>"|?*]|[. ]$/.test(part)
        && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))
}

function readFiles(args: Record<string, unknown>): string[] | undefined {
  if (!Object.hasOwn(args, 'files')) return
  const files = args.files
  if (Array.isArray(files) && files.length >= 1 && files.length <= MAX_FILES && [...files].every(isSafeFile)
    && new Set(files.map(file => writeScopeCompareKey(file))).size === files.length) return files
  throw new DeliveryInputError('files 必须包含 1–100 个不重复的安全仓库相对文件路径。')
}

function isVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && versionRe.test(value)
}

function readVersion(args: Record<string, unknown>, required: boolean): string | undefined {
  if (Object.hasOwn(args, 'version')) {
    if (isVersion(args.version)) return args.version
  } else if (!required) {
    return
  }
  throw new DeliveryInputError('version 必须为检查返回的小写 64 位十六进制。')
}

function readInteger(args: Record<string, unknown>, key: 'offset' | 'limit', min: number, max: number): number | undefined {
  if (!Object.hasOwn(args, key)) return
  const value = args[key]
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max) return value
  throw new DeliveryInputError(key + ' 必须为 ' + min + '–' + max + ' 范围内的整数。')
}

function isCurrent({ entry, runState }: ToolCallContext, binding: McpRunBinding): boolean {
  return entry.active && entry.binding === binding && binding.isActive() && stateOf(entry) === runState
    && entry.taskId === binding.taskId && runState.taskId === binding.taskId && runState.runId === binding.runId
    && runState.phase === 'active'
}

function resolveSelections({ entry, runState }: ToolCallContext, seqs: readonly number[]): DeliverySelection[] {
  const binding = entry.binding
  return seqs.map(seq => {
    const report = runState.registry.getReviewableDelegate(seq, binding.runId)
    if (!report) throw new DeliveryInputError('单号 #' + seq + ' 不在当前运行的交付审核窗口。')
    if (report.expected?.deliveryVersion || report.expected?.deliveryTransferToTaskId) {
      throw new DeliveryInputError('单号 #' + seq + ' 为转接交付，请使用对应的审核流程。')
    }
    const expectedOwner = report.expected?.delegateOwnerRunId
    if (expectedOwner && expectedOwner !== binding.runId) {
      throw new DeliveryInputError('单号 #' + seq + ' 的交付归属已变化，请重新获取当前报告。')
    }
    if (report.expected && binding.matchesChildVersion?.(report.sourceTaskId, report.expected) !== true) {
      throw new DeliveryInputError('单号 #' + seq + ' 的报告版本已变更或无法核验，请重新获取当前报告。')
    }
    return { seq, childId: report.sourceTaskId, ...(report.expected ? { expected: report.expected } : {}) }
  })
}

function assertSelectionsCurrent(ctx: ToolCallContext, binding: McpRunBinding, selections: DeliverySelection[]): void {
  if (ctx.entry.binding !== binding || !canCall({ ...ctx, snap: binding.getContextSnapshot() })) {
    throw new DeliveryInputError('当前运行已失效，请重新检查交付。')
  }
  const live = resolveSelections(ctx, selections.map(item => item.seq))
  if (live.some((item, i) => item.childId !== selections[i].childId || item.expected !== selections[i].expected)) {
    throw new DeliveryInputError('交付审核窗口已更新，请重新检查。')
  }
}

function canCall(ctx: ToolCallContext): boolean {
  return canUseDeliveryTools(ctx.entry, ctx.snap) && ctx.entry.initialSubordinates.length > 0
    && ctx.snap.subordinates.length > 0 && isCurrent(ctx, ctx.entry.binding)
}

function applyIsBlocked(ctx: ToolCallContext): boolean {
  return ctx.runState.deliveryCheckActive === true || ctx.runState.awaitingUserQuestion
}

function failed(error: string): McpToolCallOutcome {
  return { isError: true, payload: { ok: false, error } }
}

function settleError(result: DeliveryError): McpToolCallOutcome {
  return { isError: true, payload: { ...result, error: result.error.split(/[\r\n]/, 1)[0].slice(0, 500) } }
}

function approvedArgs(preview: DeliveryPreview, seqs: readonly number[]): DeliveryPreview['apply'] {
  const apply = preview.apply
  if (apply && apply.version === preview.version && isVersion(apply.version)
    && (apply.mode === 'safe' || apply.mode === 'partial')
    && apply.seqs.length === seqs.length && apply.seqs.every((seq, i) => seq === seqs[i])) return apply
}

export async function inspectDelivery(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const binding = ctx.entry.binding
  if (!binding.inspectDelivery || !canCall(ctx)) return failed('当前任务无权检查交付或没有检查端口。')
  try {
    const args = readArgs(ctx.rawArgs, INSPECT_KEYS)
    const seqs = readSeqs(args)
    const files = readFiles(args)
    const rawView = Object.hasOwn(args, 'view') ? args.view : 'summary'
    const view = views.find(candidate => candidate === rawView)
    if (!view || (view !== 'summary' && !files)) throw new DeliveryInputError('view 必须为 summary、diff、base、source、workspace 或 merged，非 summary 须传 files。')
    const offset = readInteger(args, 'offset', 0, Number.MAX_SAFE_INTEGER)
    const limit = readInteger(args, 'limit', 1, view === 'summary' ? MAX_FILES : MAX_CONTENT_CHARS)
    const version = readVersion(args, !!offset)
    const selections = resolveSelections(ctx, seqs)
    const request: InspectRequest = {
      selections, view, ...(files ? { files } : {}),
      ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }),
      ...(version ? { version } : {})
    }
    const result = await binding.inspectDelivery(request)
    assertSelectionsCurrent(ctx, binding, selections)
    if (!result.ok) return settleError(result)
    if (version && result.version !== version) return settleError({ ok: false, stale: true, error: '交付检查版本已变化，请重新检查。' })
    const { apply: _apply, ...preview } = result
    const apply = binding.applyDelivery && !applyIsBlocked(ctx) ? approvedArgs(result, seqs) : undefined
    return { isError: false, payload: { ...preview, ...(apply ? { apply } : {}) } }
  } catch (error) {
    return failed(error instanceof DeliveryInputError ? error.message : '交付检查未完成，请重试。')
  }
}

export async function applyDelivery(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, runState } = ctx
  const binding = entry.binding
  if (!binding.applyDelivery || !canCall(ctx)) return failed('当前任务无权应用交付或没有应用端口。')
  if (applyIsBlocked(ctx)) return failed('当前回合只允许检查交付。')
  try {
    const args = readArgs(ctx.rawArgs, APPLY_KEYS)
    const seqs = readSeqs(args)
    const version = readVersion(args, true)!
    const rawMode = Object.hasOwn(args, 'mode') ? args.mode : 'safe'
    const mode = modes.find(candidate => candidate === rawMode)
    const files = readFiles(args)
    if (!mode || (mode === 'files') !== !!files) throw new DeliveryInputError('mode 必须为 safe、partial 或 files，仅 files 模式须传 files。')
    const selections = resolveSelections(ctx, seqs)
    // 审核回合台账会清空。配对端口以检查回执中的 apply 读取当前已通过批次。
    if (binding.inspectDelivery) {
      const preview = await binding.inspectDelivery({ selections, view: 'summary', limit: 1, version })
      assertSelectionsCurrent(ctx, binding, selections)
      if (!preview.ok) return settleError(preview)
      if (preview.version !== version) return settleError({ ok: false, stale: true, error: '交付检查版本已变化，请重新检查。' })
      if (!approvedArgs(preview, seqs)) return failed('检查未确认本批可应用。所选交付须全部审核通过，请重新检查。')
    } else if (!selections.every(({ childId, seq }) => runState.actions.reviews.some(review =>
      review.childId === childId && review.seq === seq && review.verdict === 'pass'))) {
      return failed('无法核实所选交付均已审核通过，请先审核交付。')
    }
    if (applyIsBlocked(ctx) || !canCall({ ...ctx, snap: binding.getContextSnapshot() })) {
      return failed('当前运行已切换或回合只允许检查交付。')
    }
    runState.mcpMutationSeq++
    const result = await binding.applyDelivery({ selections, version, mode, ...(files ? { files } : {}) })
    if (!result.ok) return settleError(result)
    return { isError: false, payload: { ...result } }
  } catch (error) {
    return failed(error instanceof DeliveryInputError ? error.message : '应用结果未能确认，请先检查交付再决定是否重试。')
  }
}

const FALLBACK_CHECK_MS = 6000
const FALLBACK_CHECK_FILES = 12
const FALLBACK_CHECK_BYTES = 6000

export async function inspectMergeFallbacks(ctx: ToolCallContext, fallbackSeqs: number[]): Promise<Record<string, unknown> | undefined> {
  const binding = ctx.entry.binding
  if (!fallbackSeqs.length || !binding.inspectDelivery || !canCall(ctx)) return
  const retryHint = '可用 agentdeck_inspect_delivery 传当前审核窗口内的回退单号继续检查。'
  const selections: DeliverySelection[] = []
  for (const seq of new Set(fallbackSeqs)) {
    if (selections.length === MAX_SEQS) break
    if (!Number.isSafeInteger(seq) || seq <= 0) continue
    try {
      selections.push(...resolveSelections(ctx, [seq]))
    } catch {
      // 回退结果仍保留，旧版、越权或转接单不传给检查端口。
    }
  }
  if (!selections.length) return { ok: false, hint: retryHint }
  const seqs = selections.map(item => item.seq)
  const manual = { seqs }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      binding.inspectDelivery({ selections, view: 'summary', limit: MAX_FILES }),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), FALLBACK_CHECK_MS) })
    ])
    if (!isCurrent(ctx, binding)) return
    if (!result?.ok) return {
      ok: false, inspect: manual, hint: result ? '自动检查未完成，请用 inspect 参数重查。' : '自动检查仍在等待，请用 inspect 参数重查。'
    }
    assertSelectionsCurrent(ctx, binding, selections)
    const { targetBranch, targetSha, version, total } = result
    if (!isVersion(version)) return { ok: false, inspect: manual, hint: retryHint }
    const candidates = result.files.slice(0, MAX_FILES)
    const conflicts = candidates.filter(file => file.action === 'conflict').slice(0, FALLBACK_CHECK_FILES / 2)
    const safe = candidates.filter(file => file.action === 'direct' || file.action === 'merge').slice(0, FALLBACK_CHECK_FILES / 2)
    const preferred = new Set([...conflicts, ...safe])
    const summaryFiles = [...candidates.filter(file => preferred.has(file)), ...candidates.filter(file => !preferred.has(file))]
      .slice(0, FALLBACK_CHECK_FILES)
    const apply = binding.applyDelivery && !applyIsBlocked(ctx) ? approvedArgs(result, seqs) : undefined
    const brief = {
      ok: true, targetBranch, targetSha, version, total,
      sources: [] as DeliveryPreview['sources'],
      files: [] as Array<Pick<DeliveryPreview['files'][number], 'path' | 'action' | 'conflicts'>>,
      truncated: true,
      inspect: { seqs, version }, ...(apply ? { apply } : {})
    }
    const fits = () => Buffer.byteLength(JSON.stringify(brief), 'utf8') < FALLBACK_CHECK_BYTES
    if (!fits()) return { ok: false, inspect: manual, hint: retryHint }
    for (const { seq, branch, baseSha, sourceSha, snapshotSha } of result.sources.slice(0, MAX_SEQS)) {
      brief.sources.push({ seq, branch, baseSha, sourceSha, snapshotSha })
      if (!fits()) brief.sources.pop()
    }
    for (const { path, action, conflicts } of summaryFiles) {
      brief.files.push({ path, action, ...(conflicts?.length ? { conflicts: conflicts.slice(0, 3) } : {}) })
      if (!fits()) brief.files.pop()
    }
    brief.truncated = !!result.nextOffset || total > brief.files.length || result.sources.length > brief.sources.length
      || selections.length < new Set(fallbackSeqs).size || summaryFiles.some(file => (file.conflicts?.length ?? 0) > 3)
    return brief
  } catch {
    return { ok: false, inspect: manual, hint: retryHint }
  } finally {
    clearTimeout(timer)
  }
}
