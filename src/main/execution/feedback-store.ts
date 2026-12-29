// 统一回灌载体、Run 级状态（RunFeedbackState / FeedbackRegistry / TurnActionInbox）与全文无损落盘端口。
// 严格纯 Node 模块（仅 node:fs / node:path + type-only imports），绝不反向运行时 import runner/delegate/git/electron。
import fs from 'node:fs'
import path from 'node:path'
import type { FeedbackBoundaryChannel, ThinkingLevel } from '../../shared/types'
import type { DispatchRecoveryMode } from '../../shared/dispatch-identity'
import type { BorrowCall } from '../../shared/borrow'
import type { RelayConclusionInput } from '../../shared/family'
import type { TaskExpectation } from '../store'
import type { BackendTurnEndReason, TurnDelivery } from '../backends/types'
import type { ConsultCall, ContinueCall, InvestigateCall, ReviewCall, RoundNote } from '../collab-types'
import type { McpActiveReportEntry } from '../mcp-delegation-server'

export type FeedbackReportKind = 'delegate' | 'consult' | 'council' | 'investigate' | 'borrow'
export type ReportCopyLocation = 'repo' | 'userdata'

/** 统一回灌报告载体（四通道共源：派单 / 咨询 / 脑内会议 / 只读调查） */
export interface FeedbackReport {
  readonly reportId: string
  readonly kind: FeedbackReportKind
  /** 仅派单报告持有单调递增单号（#1, #2, ...） */
  readonly seq?: number
  /** 真实子任务 ID（落盘命名与 GC 归属依据；绝不直接拼 consultId/reportId） */
  readonly sourceTaskId: string
  readonly sourceRunId?: string
  readonly sourceRound?: number
  /** 业务分组 ID（consultId / councilId），用于 Run 内复用短别名序号 */
  readonly groupId?: string
  readonly title: string
  readonly worker: string
  readonly status: string
  /** 在 clampForStore / clampForFeedback 之前捕获的完整无损原文 */
  readonly fullText: string
  readonly summary?: string
  readonly summaryFallbackNote?: string
  readonly gitSection?: string | null
  readonly followUpDeltaStat?: string
  readonly commitLossNote?: string
  readonly sparseDirs?: string[]
  readonly thinking?: ThinkingLevel
  readonly copyPath?: string
  readonly copyAbsPath?: string
  readonly copyLocation?: ReportCopyLocation
  readonly issueCommentOk?: boolean
  readonly reviewable?: boolean
  readonly canFollowUp?: boolean
  readonly followUpUnavailableReason?: string
  readonly followUpTurn?: number
  readonly expected?: TaskExpectation
  /** P-2 报告归属的有效领队 owner Run（供审核窗口二次校验，防旧 Run 失权后误审） */
  readonly ownerRunId?: string
  /** P-2 跨 Run 恢复模式：observe 绝不进审核窗口 */
  readonly recoveryMode?: DispatchRecoveryMode
  readonly createdAt: number
}

export type FeedbackNoticeKind =
  | 'reject'
  | 'pending_child'
  | 'investigate_pending'
  | 'investigate_failed'
  | 'consult_skipped'
  | 'borrow_rejected'
  | 'borrow_info'
  | 'warning'
  | 'info'

export interface FeedbackNotice {
  readonly kind: FeedbackNoticeKind
  readonly title?: string
  readonly worker?: string
  readonly text: string
  readonly sourceTaskId?: string
  readonly sourceRunId?: string
  readonly pending?: boolean
  readonly groupId?: string
  readonly round?: number
}

export interface FeedbackBatch {
  readonly feedbackId: string
  readonly channel: FeedbackBoundaryChannel
  readonly reports: readonly FeedbackReport[]
  readonly notices?: readonly FeedbackNotice[]
  readonly header?: string
  readonly intro?: string
  readonly nextStep?: string
  readonly anchor?: string
  readonly familyNotesDelta?: string
  readonly boundaryText: string
}

export interface FeedbackDeliveryResult {
  readonly ok: boolean
  readonly feedbackId: string
  readonly batchCount: number
  readonly deliveredReportIds: string[]
  readonly deduplicated?: boolean
  /** 所有批次均已有回执，本次只补总确认，原回合响应不落账。 */
  readonly recovered?: boolean
  /** 已收到原回合回复，但报告在发送期间换代，不能以该回复确认当前版本。 */
  readonly stale?: boolean
  readonly delivery?: TurnDelivery
  readonly skippedEmpty?: boolean
  readonly response?: string
  readonly delegationText?: string
  readonly error?: string
  readonly endReason?: BackendTurnEndReason
}

/** 供 agentdeck_context.readableReports 暴露的有界可读元信息 */
export interface ReadableReportSummary {
  readonly reportId: string
  readonly kind: FeedbackReportKind
  readonly seq?: number
  readonly worker: string
  readonly title: string
  readonly status: string
  readonly groupId?: string
  readonly round?: number
  readonly fullChars: number
  readonly copyPath?: string
  readonly copyLocation?: ReportCopyLocation
  readonly reviewable: boolean
}

export type DelegateActiveReportView = McpActiveReportEntry

export interface DelegateBatchEntryInput extends McpActiveReportEntry {
  sourceRunId?: string
  summary?: string
  summaryFallbackNote?: string
  gitSection?: string | null
  followUpDeltaStat?: string
  commitLossNote?: string
  sparseDirs?: string[]
  thinking?: ThinkingLevel
  copyAbsPath?: string
  copyLocation?: ReportCopyLocation
  issueCommentOk?: boolean
  followUpTurn?: number
  /** P-2 报告归属的有效领队 owner Run */
  ownerRunId?: string
  /** P-2 跨 Run 恢复模式（observe 时强制 reviewable=false，不进审核窗口） */
  recoveryMode?: DispatchRecoveryMode
}

export interface RegisterConsultReportInput {
  sourceTaskId: string
  sourceRunId?: string
  consultId?: string
  round?: number
  title: string
  worker: string
  status: string
  fullText: string
  copyPath?: string
  copyAbsPath?: string
  copyLocation?: ReportCopyLocation
}

export interface RegisterCouncilReportInput {
  sourceTaskId: string
  sourceRunId?: string
  councilId?: string
  memberIdx: number
  round: number
  title: string
  worker: string
  status: string
  fullText: string
  copyPath?: string
  copyAbsPath?: string
  copyLocation?: ReportCopyLocation
}

export interface RegisterInvestigateReportInput {
  expected?: TaskExpectation
  sourceTaskId: string
  sourceRunId?: string
  title: string
  worker: string
  status: string
  fullText: string
  copyPath?: string
  copyAbsPath?: string
  copyLocation?: ReportCopyLocation
}

export interface RegisterBorrowReportInput {
  sourceTaskId: string
  sourceRunId?: string
  borrowId?: string
  title: string
  worker: string
  status: string
  fullText: string
  copyPath?: string
  copyAbsPath?: string
  copyLocation?: ReportCopyLocation
}

export const TASK_FEEDBACK_ARCHIVE_CAP = 200

export interface ReportCopyHint {
  copyPath?: string
  copyPaths?: string[]
  copyDir?: string
}

interface ReportCopyFields {
  copyPath?: string
  copyAbsPath?: string
  copyLocation?: ReportCopyLocation
}

function pickCopyFields(input: ReportCopyFields & { fullText: string }, existing?: FeedbackReport): ReportCopyFields {
  const canInherit = Boolean(
    existing
    && (existing.copyPath || existing.copyAbsPath || existing.copyLocation)
  )
  const copyPath = input.copyPath ?? (canInherit ? existing?.copyPath : undefined)
  // 同源报告正文发生变化时保留路径线索，并让管线重新落盘新版全文。
  const copyAbsPath = input.copyAbsPath ?? (existing?.fullText === input.fullText ? existing.copyAbsPath : undefined)
  const copyLocation = input.copyLocation ?? (canInherit ? existing?.copyLocation : undefined)
  return {
    ...(copyPath ? { copyPath } : {}),
    ...(copyAbsPath ? { copyAbsPath } : {}),
    ...(copyLocation ? { copyLocation } : {})
  }
}

function applyCopyInfoToReport(existing: FeedbackReport, copy: ReportCopyFields): FeedbackReport {
  return {
    ...existing,
    ...(copy.copyPath !== undefined ? { copyPath: copy.copyPath } : {}),
    ...(copy.copyAbsPath !== undefined ? { copyAbsPath: copy.copyAbsPath } : {}),
    ...(copy.copyLocation !== undefined ? { copyLocation: copy.copyLocation } : {})
  }
}

function buildConsultReportRecord(
  reportId: string,
  round: number,
  input: RegisterConsultReportInput,
  existing?: FeedbackReport
): FeedbackReport {
  const sameInstance = Boolean(
    existing
    && existing.sourceTaskId === input.sourceTaskId
    && (existing.sourceRunId || undefined) === (input.sourceRunId || undefined)
  )
  return {
    reportId,
    kind: 'consult',
    sourceTaskId: input.sourceTaskId,
    ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
    sourceRound: round,
    ...(input.consultId ? { groupId: input.consultId } : {}),
    title: input.title,
    worker: input.worker,
    status: input.status,
    fullText: input.fullText,
    ...pickCopyFields(input, sameInstance ? existing : undefined),
    reviewable: false,
    createdAt: Date.now()
  }
}

function buildCouncilReportRecord(
  reportId: string,
  round: number,
  input: RegisterCouncilReportInput,
  existing?: FeedbackReport
): FeedbackReport {
  const sameInstance = Boolean(
    existing
    && existing.sourceTaskId === input.sourceTaskId
    && (existing.sourceRunId || undefined) === (input.sourceRunId || undefined)
  )
  return {
    reportId,
    kind: 'council',
    sourceTaskId: input.sourceTaskId,
    ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
    sourceRound: round,
    ...(input.councilId ? { groupId: input.councilId } : {}),
    title: input.title,
    worker: input.worker,
    status: input.status,
    fullText: input.fullText,
    ...pickCopyFields(input, sameInstance ? existing : undefined),
    reviewable: false,
    createdAt: Date.now()
  }
}

function buildInvestigateReportRecord(
  reportId: string,
  input: RegisterInvestigateReportInput,
  existing?: FeedbackReport
): FeedbackReport {
  return {
    reportId,
    kind: 'investigate',
    ...(input.expected ? { expected: input.expected } : {}),
    sourceTaskId: input.sourceTaskId,
    ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
    title: input.title,
    worker: input.worker,
    status: input.status,
    fullText: input.fullText,
    ...pickCopyFields(input, existing),
    reviewable: false,
    createdAt: Date.now()
  }
}

function buildBorrowReportRecord(
  reportId: string,
  input: RegisterBorrowReportInput,
  existing?: FeedbackReport
): FeedbackReport {
  return {
    reportId,
    kind: 'borrow',
    sourceTaskId: input.sourceTaskId,
    ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
    ...(input.borrowId ? { groupId: input.borrowId } : {}),
    title: input.title,
    worker: input.worker,
    status: input.status,
    fullText: input.fullText,
    ...pickCopyFields(input, existing),
    reviewable: false,
    createdAt: Date.now()
  }
}

/**
 * Task 级只读回灌报告档案（按 taskId 严格隔离，跨 Run 保留非派单全文索引）：
 * - 只承接 council / consult / investigate / borrow 四类非派单报告（绝不承接 delegate、审核窗口或 #seq）；
 * - 跨 Run 保持单调编号与分组映射，避免新 Run 覆盖旧 Run 报告编号；
 * - 对重跑替换旧版本与 FIFO 淘汰条目保留有界磁盘副本路径线索供 readReport 引导兜底。
 */
export class TaskFeedbackArchive {
  readonly taskId: string
  private readonly maxReports: number
  private readonly reportsById = new Map<string, FeedbackReport>()
  private readonly sourceTaskIndex = new Map<string, string>()
  private readonly evictedCopyHints = new Map<string, ReportCopyHint>()
  private readonly consultGroupIndex = new Map<string, number>()
  private readonly councilGroupIndex = new Map<string, number>()
  private nextConsultNum = 1
  private nextCouncilNum = 1
  private nextInvestigateNum = 1
  private nextBorrowNum = 1

  constructor(taskId: string, maxReports = TASK_FEEDBACK_ARCHIVE_CAP) {
    this.taskId = taskId
    this.maxReports = Math.max(1, Math.floor(maxReports))
  }

  private sourceKeyOf(kind: FeedbackReportKind, sourceTaskId: string): string {
    const trimmed = sourceTaskId.trim()
    return trimmed ? `${kind}:${trimmed}` : ''
  }

  private recordEvictedCopyHint(report: FeedbackReport): void {
    const copyPath = report.copyPath?.trim() || report.copyAbsPath?.trim()
    if (!copyPath) return
    this.evictedCopyHints.delete(report.reportId)
    this.evictedCopyHints.set(report.reportId, { copyPath })
    while (this.evictedCopyHints.size > this.maxReports) {
      const oldestHintId = this.evictedCopyHints.keys().next().value
      if (oldestHintId === undefined) break
      this.evictedCopyHints.delete(oldestHintId)
    }
  }

  private evictReport(reportId: string): void {
    const old = this.reportsById.get(reportId)
    if (!old) return
    this.reportsById.delete(reportId)
    const srcKey = this.sourceKeyOf(old.kind, old.sourceTaskId)
    if (srcKey && this.sourceTaskIndex.get(srcKey) === reportId) {
      this.sourceTaskIndex.delete(srcKey)
    }
    this.recordEvictedCopyHint(old)
  }

  private storeReport(report: FeedbackReport): FeedbackReport {
    this.evictedCopyHints.delete(report.reportId)
    this.reportsById.set(report.reportId, report)
    const srcKey = this.sourceKeyOf(report.kind, report.sourceTaskId)
    if (srcKey) {
      this.sourceTaskIndex.set(srcKey, report.reportId)
    }
    while (this.reportsById.size > this.maxReports) {
      const oldestId = this.reportsById.keys().next().value
      if (oldestId === undefined) break
      this.evictReport(oldestId)
    }
    return report
  }

  private registerBySourceTask(
    kind: 'investigate' | 'borrow',
    sourceTaskId: string,
    sourceRunId: string | undefined,
    allocateReportId: () => string,
    buildReport: (reportId: string, existing?: FeedbackReport) => FeedbackReport
  ): FeedbackReport {
    const srcKey = this.sourceKeyOf(kind, sourceTaskId)
    const existingId = srcKey ? this.sourceTaskIndex.get(srcKey) : undefined
    const existing = existingId ? this.reportsById.get(existingId) : undefined
    if (existing) {
      const sameRun = (existing.sourceRunId || undefined) === (sourceRunId || undefined)
      if (sameRun) {
        return this.storeReport(buildReport(existing.reportId, existing))
      }
      // 子任务重跑产生新版本：淘汰旧 reportId（保留旧副本路径线索），再分配下一个单调编号
      this.evictReport(existing.reportId)
    }
    return this.storeReport(buildReport(allocateReportId()))
  }

  registerConsultReport(input: RegisterConsultReportInput): FeedbackReport {
    let groupNum: number
    if (input.consultId) {
      const existing = this.consultGroupIndex.get(input.consultId)
      if (existing !== undefined) {
        groupNum = existing
      } else {
        groupNum = this.nextConsultNum++
        this.consultGroupIndex.set(input.consultId, groupNum)
      }
    } else {
      groupNum = this.nextConsultNum++
    }
    const round = Math.max(1, Math.floor(input.round ?? 1))
    const reportId = `cns_${groupNum}_r${round}`
    const existing = this.reportsById.get(reportId)
    return this.storeReport(buildConsultReportRecord(reportId, round, input, existing))
  }

  registerCouncilReport(input: RegisterCouncilReportInput): FeedbackReport {
    let groupNum: number
    if (input.councilId) {
      const existing = this.councilGroupIndex.get(input.councilId)
      if (existing !== undefined) {
        groupNum = existing
      } else {
        groupNum = this.nextCouncilNum++
        this.councilGroupIndex.set(input.councilId, groupNum)
      }
    } else {
      groupNum = this.nextCouncilNum++
    }
    const memberIdx = Math.max(1, Math.floor(input.memberIdx))
    const round = Math.max(1, Math.floor(input.round))
    const reportId = `ccl_${groupNum}_m${memberIdx}_r${round}`
    const existing = this.reportsById.get(reportId)
    return this.storeReport(buildCouncilReportRecord(reportId, round, input, existing))
  }

  registerInvestigateReport(input: RegisterInvestigateReportInput): FeedbackReport {
    return this.registerBySourceTask(
      'investigate',
      input.sourceTaskId,
      input.sourceRunId,
      () => `inv_${this.nextInvestigateNum++}`,
      (reportId, existing) => buildInvestigateReportRecord(reportId, input, existing)
    )
  }

  registerBorrowReport(input: RegisterBorrowReportInput): FeedbackReport {
    return this.registerBySourceTask(
      'borrow',
      input.sourceTaskId,
      input.sourceRunId,
      () => `brw_${this.nextBorrowNum++}`,
      (reportId, existing) => buildBorrowReportRecord(reportId, input, existing)
    )
  }

  updateCopyInfo(reportId: string, copy: ReportCopyFields): void {
    const existing = this.reportsById.get(reportId)
    if (existing) {
      this.reportsById.set(reportId, applyCopyInfoToReport(existing, copy))
      return
    }
    const hintPath = copy.copyPath?.trim() || copy.copyAbsPath?.trim()
    if (hintPath && this.evictedCopyHints.has(reportId)) {
      this.evictedCopyHints.set(reportId, { copyPath: hintPath })
    }
  }

  getByReportId(reportId: string): FeedbackReport | undefined {
    return this.reportsById.get(reportId)
  }

  getCopyHint(reportId: string): ReportCopyHint | null {
    if (!reportId) return null
    const active = this.reportsById.get(reportId)
    if (active) {
      const copyPath = active.copyPath?.trim() || active.copyAbsPath?.trim()
      return copyPath ? { copyPath } : null
    }
    return this.evictedCopyHints.get(reportId) ?? null
  }

  listReports(): FeedbackReport[] {
    return [...this.reportsById.values()]
  }

  size(): number {
    return this.reportsById.size
  }

  clear(): void {
    this.reportsById.clear()
    this.sourceTaskIndex.clear()
    this.evictedCopyHints.clear()
    this.consultGroupIndex.clear()
    this.councilGroupIndex.clear()
    this.nextConsultNum = 1
    this.nextCouncilNum = 1
    this.nextInvestigateNum = 1
    this.nextBorrowNum = 1
  }
}

/**
 * Run 级统一回灌报告索引：
 * - 一张统一可读索引（reportsById + delegateBySeq，可选挂接 TaskFeedbackArchive 跨 Run 读非派单报告）；
 * - 独立派单审核窗口（reviewWindowSeqs + currentDelegateBatchSeqs）：
 *   非派单报告登记绝不清空派单审核窗口；
 *   派单追问出现同 sourceTaskId 新版本时，旧版本移出审核窗口（不可再审）但保持可读。
 */
export class FeedbackRegistry {
  private readonly archive?: TaskFeedbackArchive
  private readonly reportsById = new Map<string, FeedbackReport>()
  private readonly delegateBySeq = new Map<number, string>()
  private readonly reviewWindowSeqs = new Set<number>()
  private currentDelegateBatchSeqs: number[] = []
  private readonly consultGroupIndex = new Map<string, number>()
  private readonly councilGroupIndex = new Map<string, number>()
  private readonly registrationOrder = new Map<string, number>()
  private nextRegistrationOrder = 1
  private nextConsultNum = 1
  private nextCouncilNum = 1
  private nextInvestigateNum = 1
  private nextBorrowNum = 1

  constructor(archive?: TaskFeedbackArchive) {
    this.archive = archive
  }

  private trackRegistrationOrder(reportId: string): void {
    if (!this.registrationOrder.has(reportId)) {
      this.registrationOrder.set(reportId, this.nextRegistrationOrder++)
    }
  }

  /** 登记一轮派单报告；默认刷新当前派单审核窗口，同时保留历史派单全文可读（绝不进 archive） */
  registerDelegateBatch(
    entries: ReadonlyArray<DelegateBatchEntryInput>,
    opts: { replaceReviewWindow?: boolean } = {}
  ): FeedbackReport[] {
    const replaceWindow = opts.replaceReviewWindow !== false
    if (replaceWindow) {
      this.reviewWindowSeqs.clear()
      this.currentDelegateBatchSeqs = []
    }
    const now = Date.now()
    const registered: FeedbackReport[] = []
    for (const entry of entries) {
      // 同子单追问产生了新单号：移除该子单旧单号的审核资格（旧版本仍保留在可读索引中）
      if (entry.childId) {
        for (const oldSeq of [...this.reviewWindowSeqs]) {
          const oldId = this.delegateBySeq.get(oldSeq)
          const oldReport = oldId ? this.reportsById.get(oldId) : undefined
          if (oldReport && oldReport.sourceTaskId === entry.childId && oldSeq !== entry.seq) {
            this.reviewWindowSeqs.delete(oldSeq)
          }
        }
      }
      const reportId = `dlg_${entry.seq}`
      const effectiveReviewable = entry.recoveryMode === 'observe' ? false : entry.reviewable
      const report: FeedbackReport = {
        reportId,
        kind: 'delegate',
        seq: entry.seq,
        sourceTaskId: entry.childId,
        ...(entry.sourceRunId ? { sourceRunId: entry.sourceRunId } : {}),
        ...(entry.followUpTurn ? { sourceRound: entry.followUpTurn, followUpTurn: entry.followUpTurn } : {}),
        title: entry.title,
        worker: entry.worker,
        status: entry.status,
        fullText: entry.fullText,
        ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
        ...(entry.summaryFallbackNote !== undefined ? { summaryFallbackNote: entry.summaryFallbackNote } : {}),
        ...(entry.gitSection !== undefined ? { gitSection: entry.gitSection } : {}),
        ...(entry.followUpDeltaStat !== undefined ? { followUpDeltaStat: entry.followUpDeltaStat } : {}),
        ...(entry.commitLossNote !== undefined ? { commitLossNote: entry.commitLossNote } : {}),
        ...(entry.sparseDirs ? { sparseDirs: entry.sparseDirs } : {}),
        ...(entry.thinking ? { thinking: entry.thinking } : {}),
        ...(entry.copyPath ? { copyPath: entry.copyPath } : {}),
        ...(entry.copyAbsPath ? { copyAbsPath: entry.copyAbsPath } : {}),
        ...(entry.copyLocation ? { copyLocation: entry.copyLocation } : {}),
        ...(entry.issueCommentOk !== undefined ? { issueCommentOk: entry.issueCommentOk } : {}),
        reviewable: effectiveReviewable,
        ...(entry.canFollowUp !== undefined ? { canFollowUp: entry.canFollowUp } : {}),
        ...(entry.followUpUnavailableReason ? { followUpUnavailableReason: entry.followUpUnavailableReason } : {}),
        ...(entry.expected ? { expected: entry.expected } : {}),
        ...(entry.ownerRunId ? { ownerRunId: entry.ownerRunId } : {}),
        ...(entry.recoveryMode ? { recoveryMode: entry.recoveryMode } : {}),
        createdAt: now
      }
      this.reportsById.set(reportId, report)
      this.trackRegistrationOrder(reportId)
      this.delegateBySeq.set(entry.seq, reportId)
      if (!this.currentDelegateBatchSeqs.includes(entry.seq)) {
        this.currentDelegateBatchSeqs.push(entry.seq)
      }
      if (effectiveReviewable) {
        this.reviewWindowSeqs.add(entry.seq)
      } else {
        this.reviewWindowSeqs.delete(entry.seq)
      }
      registered.push(report)
    }
    return registered
  }

  /** 登记 1v1 专项咨询报告（短别名 cns_<n>_r<round>；绝不触动派单审核窗口） */
  registerConsultReport(input: RegisterConsultReportInput): FeedbackReport {
    if (this.archive) {
      const report = this.archive.registerConsultReport(input)
      this.trackRegistrationOrder(report.reportId)
      return report
    }
    let groupNum: number
    if (input.consultId) {
      const existing = this.consultGroupIndex.get(input.consultId)
      if (existing !== undefined) {
        groupNum = existing
      } else {
        groupNum = this.nextConsultNum++
        this.consultGroupIndex.set(input.consultId, groupNum)
      }
    } else {
      groupNum = this.nextConsultNum++
    }
    const round = Math.max(1, Math.floor(input.round ?? 1))
    const reportId = `cns_${groupNum}_r${round}`
    const report = buildConsultReportRecord(reportId, round, input, this.reportsById.get(reportId))
    this.reportsById.set(reportId, report)
    this.trackRegistrationOrder(reportId)
    return report
  }

  /** 登记脑内会议单人单轮报告（短别名 ccl_<n>_m<memberIdx>_r<round>；绝不触动派单审核窗口） */
  registerCouncilReport(input: RegisterCouncilReportInput): FeedbackReport {
    if (this.archive) {
      const report = this.archive.registerCouncilReport(input)
      this.trackRegistrationOrder(report.reportId)
      return report
    }
    let groupNum: number
    if (input.councilId) {
      const existing = this.councilGroupIndex.get(input.councilId)
      if (existing !== undefined) {
        groupNum = existing
      } else {
        groupNum = this.nextCouncilNum++
        this.councilGroupIndex.set(input.councilId, groupNum)
      }
    } else {
      groupNum = this.nextCouncilNum++
    }
    const memberIdx = Math.max(1, Math.floor(input.memberIdx))
    const round = Math.max(1, Math.floor(input.round))
    const reportId = `ccl_${groupNum}_m${memberIdx}_r${round}`
    const report = buildCouncilReportRecord(reportId, round, input, this.reportsById.get(reportId))
    this.reportsById.set(reportId, report)
    this.trackRegistrationOrder(reportId)
    return report
  }

  /** 登记只读调查报告（短别名 inv_<n>；绝不触动派单审核窗口） */
  registerInvestigateReport(input: RegisterInvestigateReportInput): FeedbackReport {
    if (this.archive) {
      const report = this.archive.registerInvestigateReport(input)
      this.trackRegistrationOrder(report.reportId)
      return report
    }
    const num = this.nextInvestigateNum++
    const reportId = `inv_${num}`
    const report = buildInvestigateReportRecord(reportId, input)
    this.reportsById.set(reportId, report)
    this.trackRegistrationOrder(reportId)
    return report
  }

  /** 登记编外借调报告（短别名 brw_<n>；绝不触动派单审核窗口） */
  registerBorrowReport(input: RegisterBorrowReportInput): FeedbackReport {
    if (this.archive) {
      const report = this.archive.registerBorrowReport(input)
      this.trackRegistrationOrder(report.reportId)
      return report
    }
    const num = this.nextBorrowNum++
    const reportId = `brw_${num}`
    const report = buildBorrowReportRecord(reportId, input)
    this.reportsById.set(reportId, report)
    this.trackRegistrationOrder(reportId)
    return report
  }

  getByReportId(reportId: string): FeedbackReport | undefined {
    return this.reportsById.get(reportId) ?? this.archive?.getByReportId(reportId)
  }

  getCopyHint(reportId: string): ReportCopyHint | null {
    return this.archive?.getCopyHint(reportId) ?? null
  }

  /** 按派单 seq 读取报告全文（本 Run 内历史派单版本持续可读，含追问前旧版本） */
  getBySeq(seq: number): FeedbackReport | undefined {
    const id = this.delegateBySeq.get(seq)
    return id ? this.reportsById.get(id) : undefined
  }

  /** 是否属于当前最新派单批次（用于 H1b 活跃报告换代拦截，追问前归档的历史版本持续可读） */
  isInCurrentDelegateBatch(seq: number): boolean {
    return this.currentDelegateBatchSeqs.includes(seq)
  }

  /** 审核专用查询：严格校验 kind === 'delegate'、非 observe 模式、处于当前审核窗口、reviewable === true 及可选 ownerRunId */
  getReviewableDelegate(seq: number, expectedOwnerRunId?: string): FeedbackReport | undefined {
    if (!this.reviewWindowSeqs.has(seq)) return undefined
    const report = this.getBySeq(seq)
    if (!report || report.kind !== 'delegate' || !report.reviewable || report.recoveryMode === 'observe') return undefined
    if (expectedOwnerRunId !== undefined && report.ownerRunId && report.ownerRunId !== expectedOwnerRunId) return undefined
    return report
  }

  markDelegateNotReviewable(seq: number): void {
    this.reviewWindowSeqs.delete(seq)
  }

  /** 兼容 agentdeck_context.activeReports：返回当前派单批次（非派单登记不改变此列表） */
  listActiveDelegateReports(): DelegateActiveReportView[] {
    const out: DelegateActiveReportView[] = []
    for (const seq of this.currentDelegateBatchSeqs) {
      const report = this.getBySeq(seq)
      if (!report || report.kind !== 'delegate' || report.seq === undefined) continue
      out.push({
        seq: report.seq,
        childId: report.sourceTaskId,
        worker: report.worker,
        title: report.title,
        status: report.status,
        fullText: report.fullText,
        ...(report.copyPath ? { copyPath: report.copyPath } : {}),
        reviewable: report.reviewable === true && this.reviewWindowSeqs.has(report.seq),
        ...(report.canFollowUp !== undefined ? { canFollowUp: report.canFollowUp } : {}),
        ...(report.followUpUnavailableReason ? { followUpUnavailableReason: report.followUpUnavailableReason } : {})
      })
    }
    return out
  }

  listReviewableDelegates(): FeedbackReport[] {
    const out: FeedbackReport[] = []
    for (const seq of this.reviewWindowSeqs) {
      const report = this.getReviewableDelegate(seq)
      if (report) out.push(report)
    }
    return out
  }

  /** 返回所有可读报告的有界元信息列表（合并 Task 档案与本 Run 报告，超限时保留最新 limit 条并保持登记顺序） */
  listReadableSummary(limit = 50): ReadableReportSummary[] {
    const merged = new Map<string, FeedbackReport>()
    if (this.archive) {
      for (const report of this.archive.listReports()) {
        merged.set(report.reportId, report)
      }
    }
    for (const report of this.reportsById.values()) {
      merged.set(report.reportId, report)
    }
    const ordered = this.archive && this.registrationOrder.size > 0
      ? [...merged.values()].sort((a, b) => (this.registrationOrder.get(a.reportId) ?? 0) - (this.registrationOrder.get(b.reportId) ?? 0))
      : [...merged.values()]
    const cap = Math.max(1, Math.floor(limit))
    const slice = ordered.length > cap ? ordered.slice(ordered.length - cap) : ordered
    return slice.map((r) => ({
      reportId: r.reportId,
      kind: r.kind,
      ...(r.seq !== undefined ? { seq: r.seq } : {}),
      worker: r.worker,
      title: r.title,
      status: r.status,
      ...(r.groupId ? { groupId: r.groupId } : {}),
      ...(r.sourceRound !== undefined ? { round: r.sourceRound } : {}),
      fullChars: r.fullText.length,
      ...(r.copyPath ? { copyPath: r.copyPath } : {}),
      ...(r.copyLocation ? { copyLocation: r.copyLocation } : {}),
      reviewable: r.kind === 'delegate' && r.seq !== undefined && r.reviewable === true && this.reviewWindowSeqs.has(r.seq)
    }))
  }

  /** 更新已登记报告的无损副本路径信息（同时同步 Run 本地与 Task 档案，确保后续 Run 可见 copyPath） */
  updateCopyInfo(
    reportId: string,
    copy: ReportCopyFields
  ): void {
    const existing = this.reportsById.get(reportId)
    if (existing) {
      this.reportsById.set(reportId, applyCopyInfoToReport(existing, copy))
    }
    this.archive?.updateCopyInfo(reportId, copy)
  }

  size(): number {
    if (!this.archive) return this.reportsById.size
    const ids = new Set<string>(this.reportsById.keys())
    for (const report of this.archive.listReports()) {
      ids.add(report.reportId)
    }
    return ids.size
  }

  clear(): void {
    this.reportsById.clear()
    this.delegateBySeq.clear()
    this.reviewWindowSeqs.clear()
    this.currentDelegateBatchSeqs = []
    this.consultGroupIndex.clear()
    this.councilGroupIndex.clear()
    this.registrationOrder.clear()
    this.nextRegistrationOrder = 1
    this.nextConsultNum = 1
    this.nextCouncilNum = 1
    this.nextInvestigateNum = 1
    this.nextBorrowNum = 1
  }
}

// ---- Run 级状态容器（由 TaskRunner 按 RunClaim 持有，McpDelegationServer 穿透读写） ----

export interface TurnActionInbox {
  reviews: Array<ReviewCall & { childId: string; seq: number }>
  roundNotes: RoundNote[]
  consults: ConsultCall[]
  investigates: InvestigateCall[]
  borrows: BorrowCall[]
  handoff: ContinueCall | null
  councils: string[]
  relayConclusion: RelayConclusionInput | null
}

export interface RunFeedbackBudget {
  delegateRounds: number
  investigationCount: number
  consultRounds: number
  councilCount: number
  borrowCount: number
  feedbackTurns: number
}

export type RunFeedbackPhase = 'active' | 'closing' | 'closed'

export interface RunFeedbackState {
  readonly taskId: string
  readonly runId: string
  readonly registry: FeedbackRegistry
  readonly actions: TurnActionInbox
  readonly budget: RunFeedbackBudget
  readonly controller: AbortController
  /** 本 Run 已完成总确认的 feedbackId，跨 Run 重试以任务的 feedbackDelivery 为准。 */
  readonly deliveredFeedbackIds: Set<string>
  /** 本 Run 仍在途（尚未最终汇报）的委派子单 ID 集合（供 ask_user 受理期互斥查询） */
  readonly pendingDelegateChildIds: Set<string>
  /** 启动本 Run 时 Task.roundsUsed 的基线值（用于单写计算 roundsUsed = base + delegateRounds + investigationCount） */
  readonly baseRoundsUsed: number
  /** 本回合是否已受理 ask_user 进入等待用户选择态（双向互斥：已提问拒新增异步动作） */
  awaitingUserQuestion: boolean
  /** 正在 await 中的异步建单/开会受理数（防止并发工具调用窗口绕过 ask_user 互斥） */
  inFlightAsyncAccepts: number
  /** 本 Run 已受理的写/副作用类 MCP 工具调用序号（供 sendTurn 断链恢复副作用证据检查） */
  mcpMutationSeq: number
  phase: RunFeedbackPhase
}

export function createTurnActionInbox(): TurnActionInbox {
  return {
    reviews: [],
    roundNotes: [],
    consults: [],
    investigates: [],
    borrows: [],
    handoff: null,
    councils: [],
    relayConclusion: null
  }
}

export function createRunFeedbackBudget(): RunFeedbackBudget {
  return {
    delegateRounds: 0,
    investigationCount: 0,
    consultRounds: 0,
    councilCount: 0,
    borrowCount: 0,
    feedbackTurns: 0
  }
}

export function createRunFeedbackState(
  taskId: string,
  runId: string,
  baseRoundsUsed = 0,
  archive?: TaskFeedbackArchive
): RunFeedbackState {
  return {
    taskId,
    runId,
    registry: new FeedbackRegistry(archive),
    actions: createTurnActionInbox(),
    budget: createRunFeedbackBudget(),
    controller: new AbortController(),
    deliveredFeedbackIds: new Set<string>(),
    pendingDelegateChildIds: new Set<string>(),
    baseRoundsUsed: Math.max(0, Math.floor(baseRoundsUsed)),
    awaitingUserQuestion: false,
    inFlightAsyncAccepts: 0,
    mcpMutationSeq: 0,
    phase: 'active'
  }
}

export function drainTurnActionInbox(inbox: TurnActionInbox): {
  reviews: Array<ReviewCall & { childId: string; seq: number }>
  roundNotes: RoundNote[]
  consults: ConsultCall[]
  investigates: InvestigateCall[]
  borrows: BorrowCall[]
  handoff: ContinueCall | null
} {
  const snapshot = {
    reviews: [...inbox.reviews],
    roundNotes: [...inbox.roundNotes],
    consults: [...inbox.consults],
    investigates: [...inbox.investigates],
    borrows: [...inbox.borrows],
    handoff: inbox.handoff
  }
  inbox.reviews = []
  inbox.roundNotes = []
  inbox.consults = []
  inbox.investigates = []
  inbox.borrows = []
  inbox.handoff = null
  inbox.relayConclusion = null
  return snapshot
}

export function drainRoundFeedbackInbox(inbox: TurnActionInbox): {
  reviews: Array<ReviewCall & { childId: string; seq: number }>
  roundNotes: RoundNote[]
} {
  const out = { reviews: [...inbox.reviews], roundNotes: [...inbox.roundNotes] }
  inbox.reviews = []
  inbox.roundNotes = []
  return out
}

export function drainConsultInbox(inbox: TurnActionInbox): ConsultCall[] {
  const out = [...inbox.consults]
  inbox.consults = []
  return out
}

export function drainInvestigateInbox(inbox: TurnActionInbox): InvestigateCall[] {
  const out = [...inbox.investigates]
  inbox.investigates = []
  return out
}

export function drainBorrowInbox(inbox: TurnActionInbox): BorrowCall[] {
  const out = [...inbox.borrows]
  inbox.borrows = []
  return out
}

export function drainHandoffInbox(inbox: TurnActionInbox): ContinueCall | null {
  const out = inbox.handoff
  inbox.handoff = null
  return out
}

export function drainCouncilInbox(inbox: TurnActionInbox): string[] {
  const out = [...inbox.councils]
  inbox.councils = []
  return out
}

export function drainRelayConclusionInbox(inbox: TurnActionInbox): RelayConclusionInput | null {
  const out = inbox.relayConclusion
  inbox.relayConclusion = null
  return out
}

// ---- 全文无损落盘端口与 userData 托管目录 GC（严格沿用真实 Task.id + __tN 命名契约） ----

/** userData 下非 Git / 只读 / 不可写工作区的托管报告兜底子目录 */
export const FALLBACK_REPORTS_SUBDIR = 'reports'

/** 校验用于落盘文件名的真实 Task ID（严禁路径穿越或非法字符） */
export function sanitizeReportTaskId(taskId: string): string | null {
  const trimmed = taskId.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('.') || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) return null
  if (/[\u0000-\u001f\u007f<>:"|?*]/.test(trimmed)) return null
  return trimmed
}

/** 轮次后缀：首轮为空，第 2 轮起为 `__t<round>`（与 git.ts:2851/2879/2902 GC 规则完全一致） */
export function formatReportTurnSuffix(round?: number): string {
  if (typeof round !== 'number' || !Number.isFinite(round)) return ''
  const n = Math.floor(round)
  return n >= 2 ? `__t${n}` : ''
}

function formatLocalTimestamp(ts: number): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  if (!Number.isFinite(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  const offsetMin = -d.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMin)
  const tz = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} (${tz})`
}

const KIND_TITLE_LABEL: Record<FeedbackReportKind, string> = {
  delegate: '队员报告',
  consult: '专项咨询回复',
  council: '脑内会议发言',
  investigate: '只读调查报告',
  borrow: '编外借调报告'
}

/** 生成统一无损报告副本 Markdown（文件头带完整身份元信息，正文零截断原样落盘） */
export function buildFeedbackCopyMarkdown(input: {
  kind: FeedbackReportKind
  reportId?: string
  seq?: number
  sourceTaskId: string
  title: string
  worker: string
  status: string
  runId?: string
  groupId?: string
  round?: number
  finishedAt?: number
  body: string
}): string {
  const label = KIND_TITLE_LABEL[input.kind]
  const head = [
    `# ${label}：${input.title}`,
    ...(input.seq !== undefined ? [`- 单号：#${input.seq}（${input.sourceTaskId}）`] : [`- 任务：${input.sourceTaskId}`]),
    ...(input.reportId ? [`- 报告编号：${input.reportId}`] : []),
    `- 通道：${input.kind}`,
    `- 来源：${input.worker}`,
    ...(input.groupId ? [`- 会话分组：${input.groupId}`] : []),
    ...(input.round !== undefined ? [`- 轮次：第 ${input.round} 轮`] : []),
    `- 状态：${input.status}`,
    ...(input.runId ? [`- 运行：${input.runId}`] : []),
    `- 落盘时间：${formatLocalTimestamp(input.finishedAt ?? Date.now())}`
  ].join('\n')
  return `${head}\n\n${input.body}\n`
}

/** 写入 userData 托管兜底目录（<fallbackDir>/<realTaskId>[__tN].md，原子落盘；失败返回 null） */
export function writeFallbackReportCopy(
  fallbackDir: string,
  sourceTaskId: string,
  markdown: string,
  turnSuffix = ''
): string | null {
  const safeId = sanitizeReportTaskId(sourceTaskId)
  if (!fallbackDir || !safeId || !markdown.trim()) return null
  try {
    fs.mkdirSync(fallbackDir, { recursive: true })
    const safeSuffix = /^__t\d+$/.test(turnSuffix) ? turnSuffix : ''
    const file = path.join(fallbackDir, `${safeId}${safeSuffix}.md`)
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, markdown, 'utf8')
    fs.renameSync(tmp, file)
    return file
  } catch {
    return null
  }
}

/** 删除 userData 托管兜底目录中指定 Task ID 的报告副本（含 `__tN.md` 轮次版本；幂等，与 git.ts GC 同口径） */
export function deleteFallbackReportCopies(
  fallbackDir: string | undefined | null,
  taskIds: readonly string[]
): string[] {
  const removed: string[] = []
  if (!fallbackDir) return removed
  const idSet = new Set(taskIds.filter(Boolean))
  if (!idSet.size) return removed
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(fallbackDir, { withFileTypes: true })
  } catch {
    return removed
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const baseId = entry.name.slice(0, -3).replace(/__t\d+$/, '')
    if (!idSet.has(baseId)) continue
    const file = path.join(fallbackDir, entry.name)
    try {
      fs.unlinkSync(file)
      removed.push(file)
    } catch {
      // 缺失或不可删：幂等跳过
    }
  }
  return removed
}

/** 启动清扫 userData 托管兜底目录中的孤儿副本（按 baseId 判活，与 git.ts#sweepReportCopies 同口径） */
export function sweepFallbackReportCopies(
  fallbackDir: string | undefined | null,
  keepTaskId: (taskId: string) => boolean
): { removed: string[]; kept: number } {
  if (!fallbackDir) return { removed: [], kept: 0 }
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(fallbackDir, { withFileTypes: true })
  } catch {
    return { removed: [], kept: 0 }
  }
  const removed: string[] = []
  let kept = 0
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const baseId = entry.name.slice(0, -3).replace(/__t\d+$/, '')
    if (!baseId || keepTaskId(baseId)) {
      kept++
      continue
    }
    try {
      fs.unlinkSync(path.join(fallbackDir, entry.name))
      removed.push(entry.name)
    } catch {
      // 不可删留下轮
    }
  }
  return { removed, kept }
}

export interface PersistFeedbackReportCopyPorts {
  /** 解析仓库根（非 Git 目录返回 null） */
  resolveRepoRoot?: (workdir: string) => Promise<string | null>
  /** 写入仓库根 `.agentdeck-reports/<taskId>[__tN].md`（失败返回 null） */
  writeRepoCopy?: (workdir: string, taskId: string, markdown: string, turnSuffix?: string) => Promise<string | null>
  /** 计算相对领队工作区的路径展示 */
  relPath?: (workdir: string, absPath: string) => string
  /** 非 Git / 只读 / 不可写工作区的 userData 托管报告兜底目录 */
  fallbackReportsDir?: string
}

export interface PersistFeedbackReportCopyInput {
  /** 真实子任务 Task.id（禁止传 consultId / reportId） */
  sourceTaskId: string
  workdir?: string
  /** 共享只读工作区绝不写入用户仓库，直接走 userData 兜底 */
  readOnlyWorkspace?: boolean
  markdown: string
  turnSuffix?: string
}

export interface PersistedReportCopyInfo {
  copyAbsPath: string
  copyPath: string
  copyLocation: ReportCopyLocation
}

/**
 * 统一无损落盘入口：
 * - 可写 Git 仓库：落主仓库根 `.agentdeck-reports/<realTaskId>[__tN].md`；
 * - 非 Git / 共享只读 / 仓库不可写：自动降级落 `userData` 托管报告目录 `<fallbackDir>/<realTaskId>[__tN].md`；
 * - 严格按真实 Task ID 命名，兼容删除/retention/启动清扫三处 GC 挂线。
 */
export async function persistFeedbackReportCopy(
  ports: PersistFeedbackReportCopyPorts,
  input: PersistFeedbackReportCopyInput
): Promise<PersistedReportCopyInfo | null> {
  const safeId = sanitizeReportTaskId(input.sourceTaskId)
  if (!safeId || !input.markdown.trim()) return null

  const workdir = (input.workdir ?? '').trim()
  if (!input.readOnlyWorkspace && workdir && ports.resolveRepoRoot && ports.writeRepoCopy) {
    try {
      const repoRoot = await ports.resolveRepoRoot(workdir)
      if (repoRoot) {
        const written = await ports.writeRepoCopy(workdir, safeId, input.markdown, input.turnSuffix ?? '')
        if (written) {
          return {
            copyAbsPath: written,
            copyPath: ports.relPath ? ports.relPath(workdir, written) : written,
            copyLocation: 'repo'
          }
        }
      }
    } catch {
      // 仓库探测或写入失败，降级至 userData 托管兜底目录
    }
  }

  if (ports.fallbackReportsDir) {
    const fb = writeFallbackReportCopy(ports.fallbackReportsDir, safeId, input.markdown, input.turnSuffix ?? '')
    if (fb) {
      return {
        copyAbsPath: fb,
        copyPath: fb,
        copyLocation: 'userdata'
      }
    }
  }

  return null
}
