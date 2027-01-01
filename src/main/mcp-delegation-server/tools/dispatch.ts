// 派单、追问、审核与交付处置对账。
import {
  DISPATCH_DELIVERY_ID_MAX_LENGTH,
  DISPATCH_TASK_TYPES,
  isDispatchTaskType,
  normalizeDispatchAttachments,
  normalizeDispatchDeliveryId,
  type DispatchFactInput,
  type DispatchTaskType
} from '../../../shared/dispatch-identity'
import { normalizeWriteScope, WRITE_SCOPE_MAX_ITEMS } from '../../../shared/write-scope'
import { MANAGED_BRANCH_PREFIX } from '../../git/paths'
import type { DelegateCall } from '../../collab-types'
import type { ConfirmDeliveryResult } from '../../delivery-confirmation'
import { type DispatchWorkerReceipt, type McpToolCallOutcome, type McpRunBinding, stateOf } from '../types'
import { CONFIRM_DELIVERY_REASON_MAX_CHARS } from '../tool-names'
import { parseSparseArg, parseThinkingArg, parseWriteScopeArg, mergeReceiptWarnings, WRITE_SCOPE_ITEM_MAX_LENGTH } from '../args'
import { type ToolCallContext, awaitingUserQuestionError } from '../context'
import { inspectMergeFallbacks } from './delivery'

export async function dispatchWorker(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, runState, snap, args } = ctx
  const reportDispatchRejected = (code: DispatchFactInput['code']) => {
    try {
      entry.binding.recordDispatchFact?.({ kind: 'dispatch_rejected', code })
    } catch {
      // 旁路事实写入失败不得阻断或改变工具返回
    }
  }
  if (runState.awaitingUserQuestion) {
    reportDispatchRejected('awaiting_user')
    return awaitingUserQuestionError('派单')
  }
  if (snap.roleKind !== 'leader' || snap.subordinates.length === 0) {
    reportDispatchRejected('no_roster')
    return { isError: true, payload: { ok: false, accepted: false, error: '当前任务角色没有可驱使的队员，不能派发子任务。' } }
  }
  const deliveryId = normalizeDispatchDeliveryId(args.deliveryId)
  if (args.deliveryId !== undefined && !deliveryId) {
    reportDispatchRejected('invalid_args')
    return { isError: true, payload: { ok: false, accepted: false, error: `deliveryId 必须是非空且不含控制字符的字符串（最多 ${DISPATCH_DELIVERY_ID_MAX_LENGTH} 字符）。` } }
  }
  const replayOnly = snap.spawnsSuspended || snap.remainingRounds <= 0
  if (replayOnly && !deliveryId) {
    reportDispatchRejected('budget')
    return { isError: true, payload: { ok: false, accepted: false, error: '当前委派轮数预算已耗尽或已进入收尾阶段，不再受理新派单；请直接完成或输出最终总结。' } }
  }
  const to = typeof args.to === 'string' ? args.to.trim() : ''
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
  if (!to || !prompt) {
    reportDispatchRejected('invalid_args')
    return {
      isError: true,
      payload: {
        ok: false,
        accepted: false,
        error: '参数缺失：to 与 prompt 均必须为非空字符串。',
        validWorkers: snap.subordinates.map((s) => ({ name: s.name, backend: s.backend, sharedWorkspace: !!s.sharedWorkspace }))
      }
    }
  }
  const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
  const summary = args.summary === true
  const sparse = parseSparseArg(args.sparse)
  const { thinking, invalidThinking } = parseThinkingArg(args.thinking)
  let taskType: DispatchTaskType | undefined
  let taskTypeIgnored = false
  const parseWarnings: string[] = []
  if (args.taskType !== undefined) {
    if (isDispatchTaskType(args.taskType)) {
      taskType = args.taskType
    } else {
      taskTypeIgnored = true
      parseWarnings.push(`taskType 非法（允许值：${DISPATCH_TASK_TYPES.join(' / ')}），已忽略分类标注。`)
    }
  }
  // 协作写入范围是硬限制：按原始入参整单拒绝，不能静默过滤后放宽成整组范围。
  if (snap.teamCollab && args.writeScope !== undefined) {
    const raw = args.writeScope
    if (!Array.isArray(raw) || !raw.length || raw.length > WRITE_SCOPE_MAX_ITEMS
      || raw.some(item => typeof item !== 'string' || item.length > WRITE_SCOPE_ITEM_MAX_LENGTH)
      || normalizeWriteScope(raw, { maxItems: WRITE_SCOPE_MAX_ITEMS }).rejected.length) {
      reportDispatchRejected('invalid_args')
      return { isError: true, payload: { ok: false, accepted: false, error: `writeScope 须为 1 至 ${WRITE_SCOPE_MAX_ITEMS} 项合法的仓库相对路径；如需继承整组范围请省略。` } }
    }
  }
  const parsedWriteScope = parseWriteScopeArg(args.writeScope, 'writeScope')
  const parsedLeaderWriteScope = parseWriteScopeArg(args.leaderWriteScope, 'leaderWriteScope')
  parseWarnings.push(...parsedWriteScope.warnings, ...parsedLeaderWriteScope.warnings)
  const attachments = normalizeDispatchAttachments(args.attachments === undefined ? [] : args.attachments)
  if (!attachments) {
    reportDispatchRejected('invalid_args')
    return { isError: true, payload: { ok: false, accepted: false, error: 'attachments 必须提供有效的附件身份和版本。' } }
  }
  const call: DelegateCall = {
    to,
    prompt,
    ...(deliveryId ? { deliveryId } : {}),
    ...(replayOnly ? { replayOnly: true } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(typeof args.background === 'string' && args.background.trim() ? { background: args.background.trim() } : {}),
    ...(reason ? { reason } : {}),
    ...(summary ? { summary: true } : {}),
    ...(sparse !== undefined ? { sparse } : {}),
    ...(thinking ? { thinking } : {}),
    ...(invalidThinking ? { invalidThinking } : {}),
    ...(taskType ? { taskType } : {}),
    ...(parsedWriteScope.entries ? { writeScope: parsedWriteScope.entries } : {}),
    ...(parsedLeaderWriteScope.entries ? { leaderWriteScope: parsedLeaderWriteScope.entries } : {})
  }
  runState.inFlightAsyncAccepts++
  let res: Awaited<ReturnType<McpRunBinding['dispatchWorker']>>
  try {
    res = await entry.binding.dispatchWorker(call)
  } finally {
    runState.inFlightAsyncAccepts = Math.max(0, runState.inFlightAsyncAccepts - 1)
  }
  if (!res.ok) {
    return {
      isError: true,
      payload: {
        ok: false,
        accepted: res.accepted === true,
        ...receiptFields(res),
        ...(res.deliveryState ? { deliveryState: res.deliveryState } : {}),
        error: res.error,
        validWorkers: snap.subordinates.map((s) => ({ name: s.name, backend: s.backend, role: s.role ?? '', sharedWorkspace: !!s.sharedWorkspace })),
        hint: res.accepted
          ? '原投递已受理。请按原凭证核对建单状态。'
          : '请按错误原因核对投递或调整参数。'
      }
    }
  }
  const accepted = !('pending' in res) || res.accepted !== false
  if (accepted) runState.mcpMutationSeq++
  const warnings = mergeReceiptWarnings(parseWarnings, res.warnings)
  const isB1 = entry.collabProtocol === 'b1'
  if (res.ok && 'pending' in res) {
    // 建单仍在后台进行（大仓冷建树数分钟）：先回受理，绝不让工具调用挂到撞客户端超时——
    // 否则领队拿到超时报错后误判失败收场，子单建出来时因领队已不归属而被撤销
    return {
      isError: false,
      payload: {
        ok: true,
        accepted,
        pending: true,
        ...receiptFields(res),
        worker: res.worker,
        status: res.status,
        isolatedWorktree: res.isolatedWorktree,
        ...(taskTypeIgnored ? { taskTypeIgnored: true } : {}),
        ...(warnings ? { warnings } : {}),
        nextStep: !accepted
          ? '正在核对派单状态，尚未确认受理。请保留原参数及投递编号，勿重复派发。'
          : isB1
          ? '本单已受理，正在后台建立隔离工作树并建单（大仓冷建树可能需要数分钟）；建单完成后自动入队执行，结果照常回灌。不要重复派发这一单，不轮询等待；可继续提交本批其余派单，或做不产生写入的只读工作，完成后结束当前回复，结果自动回灌。'
          : '本单已受理，正在后台建立隔离工作树并建单（大仓冷建树可能需要数分钟）；建单完成后自动入队执行，结果照常回灌。不要重复派发这一单，也不要轮询等待；请继续提交本批其余派单（如有），本批全部派完后请直接结束当前回复。'
      }
    }
  }
  return {
    isError: false,
    payload: {
      ok: true,
      accepted: true,
      ...receiptFields(res),
      childTaskId: res.childId,
      worker: res.worker,
      status: res.status,
      isolatedWorktree: res.isolatedWorktree,
      ...(taskTypeIgnored ? { taskTypeIgnored: true } : {}),
      ...(warnings ? { warnings } : {}),
      nextStep: res.deduplicated
        ? (isB1
          ? '完全相同的派单已在队列中，未重复建单，勿重复派发。可继续提交本批其余新派单，或做不产生写入的只读工作，完成后结束当前回复，结果自动回灌（不轮询）。'
          : '完全相同的派单已在队列中，未重复建单。请继续提交其余新派单或结束当前回复等待回灌。')
        : (isB1
          ? '已异步派单并在后台执行。可继续提交本批其余派单（如有），或做不产生写入的只读工作，完成后结束当前回复，不轮询，AgentDeck 会在全部子任务结束后自动开启下一轮汇总回灌结果。期间若有子单提前失败，失败单会先行回灌供你及时处理（其余子单继续推进，全部结束后统一回灌）。'
          : '已异步派单并在后台执行。请继续提交本批其余派单（如有）；本批全部派完后请直接结束当前回复，不要轮询等待，AgentDeck 会在全部子任务结束后自动开启下一轮汇总回灌结果。期间若有子单提前失败，失败单会先行回灌供你及时处理（其余子单继续推进，全部结束后统一回灌）。')
    }
  }
}

function receiptFields(res: DispatchWorkerReceipt) {
  const { dispatchId, requestSpanId, deliveryId, attemptId, payloadFingerprint, deliveryGuaranteed, adopted, deduplicated } = res
  return {
    ...(dispatchId ? { dispatchId } : {}),
    ...(requestSpanId ? { requestSpanId } : {}),
    ...(deliveryId ? { deliveryId, attemptId, payloadFingerprint } : {}),
    ...(deliveryGuaranteed === false ? { deliveryGuaranteed } : {}),
    ...(adopted === true ? { adopted } : {}),
    ...(deduplicated ? { deduplicated } : {})
  }
}

export async function followupWorker(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, runState, snap, args } = ctx
  if (runState.awaitingUserQuestion) return awaitingUserQuestionError('追问子单')
  if (snap.roleKind !== 'leader' || !entry.binding.followupWorker) {
    return { isError: true, payload: { ok: false, accepted: false, error: '只有领队任务可追问既有子单。' } }
  }
  if (snap.spawnsSuspended || snap.remainingRounds <= 0) {
    return { isError: true, payload: { ok: false, accepted: false, error: '当前委派轮数预算已耗尽或已进入收尾阶段，不再受理追问；请直接完成或输出最终总结。' } }
  }
  const childTaskId = typeof args.childTaskId === 'string' ? args.childTaskId.trim() : ''
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
  if (!childTaskId || !prompt) {
    return {
      isError: true,
      payload: {
        ok: false,
        accepted: false,
        error: '参数缺失：childTaskId 与 prompt 均必须为非空字符串。',
        ...(snap.followableChildren?.length ? { followableChildren: snap.followableChildren } : {})
      }
    }
  }
  const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
  const summary = args.summary === true
  const { thinking, invalidThinking } = parseThinkingArg(args.thinking)
  runState.inFlightAsyncAccepts++
  let res: Awaited<ReturnType<NonNullable<McpRunBinding['followupWorker']>>>
  try {
    res = await entry.binding.followupWorker({
      childTaskId,
      prompt,
      ...(reason ? { reason } : {}),
      ...(summary ? { summary: true } : {}),
      ...(thinking ? { thinking } : {}),
      ...(invalidThinking ? { invalidThinking } : {})
    })
  } finally {
    runState.inFlightAsyncAccepts = Math.max(0, runState.inFlightAsyncAccepts - 1)
  }
  if (!res.ok) {
    return {
      isError: true,
      payload: {
        ok: false,
        accepted: false,
        error: res.error,
        ...(snap.followableChildren?.length ? { followableChildren: snap.followableChildren } : {}),
        hint: '本条追问未受理（原单会话未动）。请按错误原因改用正确的 childTaskId、改派新单或自行处理。'
      }
    }
  }
  runState.mcpMutationSeq++
  if ('pending' in res) {
    return {
      isError: false,
      payload: {
        ok: true,
        accepted: true,
        pending: true,
        childTaskId: res.childId,
        worker: res.worker,
        status: res.status,
        isolatedWorktree: res.isolatedWorktree,
        nextStep: '追问已受理，正在后台准备（隔离工作树按需重开可能需要时间）；准备完成后自动在原单会话续聊，结果照常回灌。不要重复追问，也不要轮询等待；请直接结束当前回复。'
      }
    }
  }
  return {
    isError: false,
    payload: {
      ok: true,
      accepted: true,
      ...(res.deduplicated ? { deduplicated: true } : {}),
      ...(res.reusedSamePath ? { reusedSamePath: true } : {}),
      childTaskId: res.childId,
      worker: res.worker,
      status: res.status,
      isolatedWorktree: res.isolatedWorktree,
      nextStep: res.deduplicated
        ? '完全相同的追问已在队列中，未重复发起。请直接结束当前回复，等待追问结果回灌。'
        : '追问已在原单会话异步续聊。请直接结束当前回复，不要轮询等待；AgentDeck 会在追问完成后自动把结果回灌给你（含本轮增量改动摘录）。'
    }
  }
}

export async function submitReview(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, runState, snap, args } = ctx
  const seq = typeof args.seq === 'number' && Number.isInteger(args.seq) ? args.seq : Number.NaN
  const verdict = args.verdict === 'pass' || args.verdict === 'fail' ? args.verdict : null
  const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim() : undefined
  const target = Number.isInteger(seq) ? runState.registry.getReviewableDelegate(seq) : undefined
  if (!target || target.kind !== 'delegate') {
    const available = runState.registry.listReviewableDelegates().map((r) => ({ seq: r.seq, worker: r.worker, title: r.title }))
    return { isError: true, payload: { ok: false, error: `单号 #${Number.isFinite(seq) ? seq : String(args.seq ?? '')} 不可审核或不存在。`, reviewableReports: available } }
  }
  if (!verdict) {
    return { isError: true, payload: { ok: false, error: 'verdict 必须为 "pass" 或 "fail"。' } }
  }
  if (target.expected && entry.binding.matchesChildVersion && !entry.binding.matchesChildVersion(target.sourceTaskId, target.expected)) {
    return { isError: true, payload: { ok: false, error: `单号 #${seq} 在报告发出后已进入新运行，旧版报告已失效，禁止把基于旧报告的审核结论写入新版子单。` } }
  }
  const boundRunId = entry.binding.runId
  const boundState = runState
  const res = await entry.binding.submitReview({
    childId: target.sourceTaskId,
    seq,
    verdict,
    note,
    ...(target.expected ? { expected: target.expected } : {})
  })
  if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
  if (!entry.active || entry.binding.runId !== boundRunId || stateOf(entry) !== boundState || boundState.phase !== 'active') {
    return { isError: true, payload: { ok: false, error: '当前运行已切换或已结束，审核结果未写入新运行' } }
  }
  if (target.expected?.deliveryVersion) boundState.registry.markDelegateNotReviewable(seq)
  boundState.actions.reviews = boundState.actions.reviews.filter((r) => r.childId !== target.sourceTaskId)
  boundState.actions.reviews.push({ of: `#${seq}`, seq, childId: target.sourceTaskId, verdict, ...(note ? { note } : {}) })
  boundState.mcpMutationSeq++
  const highFailureHint = verdict === 'fail' && res.workerReview?.highFailureAlert
    ? `队员「${target.worker}」近期退回率偏高（总计 ${res.workerReview.total} 单，退回 ${res.workerReview.failed} 单）：可调用 agentdeck_worker_reviews 查看历史退回明细，并考虑用 agentdeck_clone_worker / agentdeck_tune_worker 专职化或调优该队员。`
    : undefined
  const mergeHint = snap.teamCollab && verdict === 'pass'
    ? '已通过，联合攻坚须调用 agentdeck_merge_reviewed 显式合入。'
    : res.pendingMerge
    ? '已通过，改动尚未合入，收尾时自动合入。需要在合入后的代码上验证，或后续派单依赖这些改动时，先调用 agentdeck_merge_reviewed。'
    : undefined
  const hint = highFailureHint ?? mergeHint
  return {
    isError: false,
    payload: {
      ok: true,
      seq,
      childId: target.sourceTaskId,
      worker: target.worker,
      verdict,
      ...(note ? { note } : {}),
      ...(res.workerReview ? { workerReview: res.workerReview } : {}),
      ...(res.pendingMerge ? { pendingMerge: true } : {}),
      ...(hint ? { hint } : {})
    }
  }
}

export async function mergeReviewed(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, snap } = ctx
  const binding = entry.binding
  if (!binding.mergeReviewed) return { isError: true, payload: { ok: false, error: '当前任务没有可合入的交付。' } }
  const res = await binding.mergeReviewed()
  if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
  const { results, remaining } = res
  if (snap.teamCollab) {
    const hint = remaining ? '尚有未合入的交付，请核对失败原因。收尾不会自动重试。' : '请按逐份结果核对托管工作树和提交号。'
    return { isError: false, payload: { ok: true, results, remaining, hint } }
  }
  const fallbackSeqs = results.filter(item => item.status === 'fallback_dirty' || item.status === 'fallback_conflict').map(item => item.seq)
  const deliveryCheck = entry.binding === binding
    ? await inspectMergeFallbacks(ctx, fallbackSeqs).catch(() => undefined)
    : undefined
  const has = (status: string) => results.some((item) => item.status === status)
  const hints = [
    !results.length ? '没有已通过且待合入的交付。' : '',
    has('merged') ? '标为 merged 的改动已在工作区，未暂存、未提交，可以直接验证或继续派单。' : '',
    has('fallback_conflict') ? '有冲突的可用 agentdeck_followup_worker 让原队员处理，回灌后重新审核。' : '',
    has('fallback_dirty') ? '与工作区未提交改动重叠的已保留来源，重叠解除后自动重试。' : '',
    entry.binding.confirmDelivery && (has('fallback_conflict') || has('fallback_dirty'))
      ? '手工处理后用 agentdeck_confirm_delivery，传来源 branch 和 disposition=applied 逐份核对。' : '',
    remaining > 0 ? `还有 ${remaining} 份未合入，收尾时会再试，总结里请列出仍未合入的。` : ''
  ].filter(Boolean)
  return {
    isError: false,
    payload: { ok: true, results, remaining, ...(deliveryCheck ? { deliveryCheck } : {}), ...(hints.length ? { hint: hints.join('') } : {}) }
  }
}

const CONFIRM_DELIVERY_ALLOWED_KEYS = new Set(['branch', 'disposition', 'version', 'reason'])
const CONFIRM_DELIVERY_VERSION_RE = /^[0-9a-f]{64}$/

/**
 * agentdeck_confirm_delivery：自动合入冲突人工处置后的对账申报。
 * 仅校验参数形态并原样转交绑定端口（核对与决定权在 ConfirmDeliveryContext.inspect）；
 * 拒绝额外参数、无端口绑定与无法核对的裸声明（未知分支/版本由端口返回 ok:false 透传）。
 */
export async function confirmDelivery(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, snap, args } = ctx
  if (snap.roleKind !== 'leader') return { isError: true, payload: { ok: false, error: '只有领队任务可申报交付处置。' } }
  if (!entry.binding.confirmDelivery) return { isError: true, payload: { ok: false, error: '当前任务没有交付核对端口，不能申报交付处置。' } }
  const extraKeys = Object.keys(args).filter((key) => !CONFIRM_DELIVERY_ALLOWED_KEYS.has(key))
  if (extraKeys.length) {
    return { isError: true, payload: { ok: false, error: `不接受额外参数：${extraKeys.join('、')}。仅支持 branch、disposition 与按处置类型可选的 version/reason。` } }
  }
  const branch = typeof args.branch === 'string' ? args.branch.trim() : ''
  const branchRemainder = branch.startsWith(MANAGED_BRANCH_PREFIX) ? branch.slice(MANAGED_BRANCH_PREFIX.length) : ''
  if (!branch || !branchRemainder || /\s/.test(branch) || branch.includes('..') || /[\u0000-\u001f\u007f]/.test(branch)) {
    return { isError: true, payload: { ok: false, error: `branch 必须是合法的交付来源分支（${MANAGED_BRANCH_PREFIX} 开头、前缀后非空且不含空白或 ..）。` } }
  }
  const disposition = args.disposition === 'applied' || args.disposition === 'resolved' || args.disposition === 'superseded' ? args.disposition : null
  if (!disposition) {
    return { isError: true, payload: { ok: false, error: 'disposition 必填且只能为 applied、resolved 或 superseded。' } }
  }
  const version = typeof args.version === 'string' ? args.version.trim() : undefined
  if (args.version !== undefined && (version === undefined || !CONFIRM_DELIVERY_VERSION_RE.test(version))) {
    return { isError: true, payload: { ok: false, error: 'version 必须是上次核对给出的版本：小写 64 位十六进制。' } }
  }
  if (disposition === 'applied') {
    if (args.reason !== undefined) {
      return { isError: true, payload: { ok: false, error: 'disposition=applied 表示按原样应用，禁止携带 reason；需要说明人工改写或替代时改传 resolved 或 superseded。' } }
    }
    const res = await entry.binding.confirmDelivery({ branch, disposition, ...(version ? { version } : {}) })
    return settleConfirmDelivery(res)
  }
  const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
  if (!version) {
    return { isError: true, payload: { ok: false, error: 'disposition=' + disposition + ' 必须附上次核对给出的 version（小写 64 位十六进制），不接受未核对版本的裸声明。' } }
  }
  if (!reason) {
    return { isError: true, payload: { ok: false, error: 'disposition=' + disposition + ' 必须附去空非空的 reason，说明人工改写或替代的依据。' } }
  }
  if (reason.length > CONFIRM_DELIVERY_REASON_MAX_CHARS) {
    return { isError: true, payload: { ok: false, error: `reason 最多 ${CONFIRM_DELIVERY_REASON_MAX_CHARS} 字符（当前 ${reason.length}）。` } }
  }
  const res = await entry.binding.confirmDelivery({ branch, disposition, version, reason })
  return settleConfirmDelivery(res)
}

function settleConfirmDelivery(res: ConfirmDeliveryResult): McpToolCallOutcome {
  if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
  if (res.status === 'pending') {
    // pending：路径与版本必须原样回传，供人工应用后按同一分支与该版本先 applied 核对
    return {
      isError: false,
      payload: {
        ok: true,
        branch: res.branch,
        status: res.status,
        version: res.version,
        paths: res.paths,
        nextStep: `交付尚未按该版本应用到工作区。请按 paths 列表人工应用或处置（不授权清理分支）；完成后用同一 branch 与本回执的 version 先传 disposition=applied 核对，再按真实情况决定是否需要 resolved/superseded（须附 version 与 reason）。`
      }
    }
  }
  const hint = res.status === 'applied' || res.status === 'landed'
    ? '核对通过：工作区内容与该来源一致或已按其应用；本工具不执行合入、不清理分支。'
    : '人工处置已记录（原分支仍可恢复）；本工具不执行合入、不清理分支。'
  return { isError: false, payload: { ok: true, branch: res.branch, status: res.status, hint } }
}
