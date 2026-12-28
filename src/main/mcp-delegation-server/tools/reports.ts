// 读取队员与协作报告。
import path from 'node:path'
import type { ReportCopyHint } from '../../execution/feedback-store'
import type { McpToolCallOutcome } from '../types'
import { readTextPage } from '../args'
import type { ToolCallContext } from '../context'

export function readReport(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, args } = ctx
  const hasSeq = args.seq !== undefined && args.seq !== null
  const hasReportId = args.reportId !== undefined && args.reportId !== null
  if (hasSeq && hasReportId) {
    return {
      isError: true,
      payload: {
        ok: false,
        error: '参数冲突：seq 与 reportId 只能二选一，请勿同时传入。',
        readableReports: runState.registry.listReadableSummary(40)
      }
    }
  }
  if (!hasSeq && !hasReportId) {
    return {
      isError: true,
      payload: {
        ok: false,
        error: '参数缺失：请传入 seq（委派子单号）或 reportId（回灌报告编号），二选一。',
        readableReports: runState.registry.listReadableSummary(40)
      }
    }
  }
  const resolveMissingCopyHint = (req: { reportId?: string; seq?: number }): ReportCopyHint => {
    const archiveHint = req.reportId ? runState.registry.getCopyHint(req.reportId) : null
    const bindingHint = archiveHint?.copyPath ? null : (entry.binding.resolveReportCopyHint?.(req) ?? null)
    const copyPath = archiveHint?.copyPath?.trim() || bindingHint?.copyPath?.trim() || undefined
    const rawCopyPaths = !copyPath
      ? (bindingHint?.copyPaths?.length ? bindingHint.copyPaths : archiveHint?.copyPaths)
      : undefined
    const copyPaths = rawCopyPaths?.map((p) => p.trim()).filter(Boolean)
    let copyDir = bindingHint?.copyDir?.trim() || archiveHint?.copyDir?.trim() || undefined
    if (!copyPath && !copyPaths?.length && !copyDir && !snap.readOnlyWorkspace && snap.workdir?.trim()) {
      copyDir = path.join(snap.workdir, '.agentdeck-reports')
    }
    return {
      ...(copyPath ? { copyPath } : {}),
      ...(copyPaths?.length ? { copyPaths } : {}),
      ...(copyDir ? { copyDir } : {})
    }
  }
  const formatMissingCopyError = (baseError: string, hint: ReportCopyHint): string => {
    if (hint.copyPath) return `${baseError}可改读磁盘副本：${hint.copyPath}。`
    if (hint.copyPaths?.length) return `${baseError}可改读本任务已落盘副本：${hint.copyPaths.join('、')}。`
    if (hint.copyDir) return `${baseError}可检查报告副本目录：${hint.copyDir}。`
    return baseError
  }
  if (hasSeq) {
    const seq = typeof args.seq === 'number' && Number.isInteger(args.seq) && args.seq >= 1 ? args.seq : Number.NaN
    const target = Number.isInteger(seq) ? runState.registry.getBySeq(seq) : undefined
    if (!target) {
      const available = runState.registry.listActiveDelegateReports().map((r) => ({ seq: r.seq, worker: r.worker, status: r.status }))
      const copyHint = resolveMissingCopyHint(Number.isInteger(seq) ? { seq } : {})
      const baseError = `未找到单号 #${Number.isFinite(seq) ? seq : String(args.seq ?? '')} 的报告。`
      return {
        isError: true,
        payload: {
          ok: false,
          error: formatMissingCopyError(baseError, copyHint),
          availableReports: available,
          readableReports: runState.registry.listReadableSummary(40),
          ...copyHint
        }
      }
    }
    const isCurrentBatch = runState.registry.isInCurrentDelegateBatch(seq)
    if (isCurrentBatch && target.expected && entry.binding.matchesChildVersion && !entry.binding.matchesChildVersion(target.sourceTaskId, target.expected)) {
      return {
        isError: true,
        payload: {
          ok: false,
          error: `单号 #${seq} 在报告发出后已进入新运行，旧版报告全文已作废，请等待最新结果对账。`
        }
      }
    }
    return {
      isError: false,
      payload: {
        ok: true,
        seq: target.seq,
        reportId: target.reportId,
        kind: target.kind,
        childId: target.sourceTaskId,
        worker: target.worker,
        title: target.title,
        status: target.status,
        ...(target.copyPath ? { copyPath: target.copyPath } : {}),
        ...readTextPage(target.fullText, args)
      }
    }
  }
  const reportId = typeof args.reportId === 'string' ? args.reportId.trim() : ''
  const target = reportId ? runState.registry.getByReportId(reportId) : undefined
  if (!target) {
    const copyHint = resolveMissingCopyHint(reportId ? { reportId } : {})
    const baseError = `未找到报告编号 "${reportId || String(args.reportId ?? '')}" 的报告。`
    return {
      isError: true,
      payload: {
        ok: false,
        error: formatMissingCopyError(baseError, copyHint),
        readableReports: runState.registry.listReadableSummary(40),
        ...copyHint
      }
    }
  }
  const isCurrentBatch = target.kind === 'delegate' && target.seq !== undefined && runState.registry.isInCurrentDelegateBatch(target.seq)
  if (isCurrentBatch && target.expected && target.sourceTaskId && entry.binding.matchesChildVersion && !entry.binding.matchesChildVersion(target.sourceTaskId, target.expected)) {
    return {
      isError: true,
      payload: {
        ok: false,
        error: `报告 ${target.reportId} 对应子单在报告发出后已进入新运行，旧版报告全文已作废，请等待最新结果对账。`
      }
    }
  }
  return {
    isError: false,
    payload: {
      ok: true,
      reportId: target.reportId,
      kind: target.kind,
      ...(target.seq !== undefined ? { seq: target.seq } : {}),
      ...(target.sourceTaskId ? { sourceTaskId: target.sourceTaskId, childId: target.sourceTaskId } : {}),
      ...(target.groupId ? { groupId: target.groupId } : {}),
      ...(target.sourceRound !== undefined ? { round: target.sourceRound } : {}),
      worker: target.worker,
      title: target.title,
      status: target.status,
      ...(target.copyPath ? { copyPath: target.copyPath } : {}),
      ...readTextPage(target.fullText, args)
    }
  }
}
