// 未命中内存报告时，从当前任务的磁盘副本里找路径线索。
import fs from 'node:fs'
import path from 'node:path'
import type { Task } from '../../../shared/types'
import type { AgentBackend } from '../../backends/types'
import type { ConsultService } from '../../consult-service'
import { formatReportTurnSuffix, sanitizeReportTaskId, type ReportCopyHint } from '../../execution/feedback-store'
import { reportCopyRelPath } from '../../git'
import type { InnerCouncilService } from '../../inner-council'
import type { TaskStore } from '../../store'
import type { TaskScopes } from '../scopes'

export interface ReportCopyHintPorts {
  readonly store: Pick<TaskStore, 'get' | 'list'>
  readonly backends: ReadonlyMap<string, AgentBackend>
  readonly taskScopes: Pick<TaskScopes, 'peek'>
  resolveHostContext(task: Task, backend: AgentBackend): { readOnlyWorkspace: boolean }
  readonly fallbackReportsDir: string | null
  readonly innerCouncil: InnerCouncilService | null
  readonly consultService: ConsultService | null
}

/** 未命中内存报告时解析归属于当前 taskId 的磁盘副本路径线索（严格按 taskId 隔离，绝不跨任务泄露） */
export function resolveTaskReportCopyHint(ports: ReportCopyHintPorts, taskId: string, req: { reportId?: string; seq?: number }): ReportCopyHint | null {
  const reportId = typeof req.reportId === 'string' ? req.reportId.trim() : ''
  if (reportId) {
    const archiveHint = ports.taskScopes.peek(taskId)?.feedbackArchive?.getCopyHint(reportId)
    if (archiveHint?.copyPath || archiveHint?.copyPaths?.length || archiveHint?.copyDir) {
      return archiveHint
    }
  }
  const task = ports.store.get(taskId)
  if (!task) return null
  const backend = ports.backends.get(task.backend)
  const host = backend ? ports.resolveHostContext(task, backend) : null
  const leaderWorkdir = (task.workdir || '').trim()
  const repoBaseDir = (task.worktree?.repoDir || task.workdir || '').trim()
  const repoReportsDir = !host?.readOnlyWorkspace && repoBaseDir
    ? path.join(repoBaseDir, '.agentdeck-reports')
    : undefined
  const candidateDirs: Array<{ dir: string; isRepo: boolean }> = []
  if (repoReportsDir) candidateDirs.push({ dir: repoReportsDir, isRepo: true })
  if (ports.fallbackReportsDir) candidateDirs.push({ dir: ports.fallbackReportsDir, isRepo: false })
  if (candidateDirs.length === 0) return null

  const findExactCopy = (childTaskId: string, round?: number): string | null => {
    const safeId = sanitizeReportTaskId(childTaskId)
    if (!safeId) return null
    const fileName = `${safeId}${formatReportTurnSuffix(round)}.md`
    for (const { dir, isRepo } of candidateDirs) {
      const abs = path.join(dir, fileName)
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          return isRepo && leaderWorkdir ? reportCopyRelPath(leaderWorkdir, abs) : abs
        }
      } catch {
        // 忽略不可读目录/文件状态探测异常
      }
    }
    return null
  }

  if (reportId) {
    const councilMatch = /^ccl_(\d+)_m(\d+)_r([12])$/.exec(reportId)
    if (councilMatch && ports.innerCouncil) {
      const councilIdx = Number(councilMatch[1]) - 1
      const memberIdx = Number(councilMatch[2]) - 1
      const round = Number(councilMatch[3])
      const councils = [...ports.innerCouncil.list(taskId)].sort((a, b) => a.createdAt - b.createdAt)
      const member = councilIdx >= 0 && memberIdx >= 0 ? councils[councilIdx]?.members?.[memberIdx] : undefined
      if (member?.taskId) {
        const copyPath = findExactCopy(member.taskId, round)
        if (copyPath) return { copyPath }
      }
    }
    const consultMatch = /^cns_(\d+)_r(\d+)$/.exec(reportId)
    if (consultMatch && ports.consultService) {
      const consultIdx = Number(consultMatch[1]) - 1
      const round = Number(consultMatch[2])
      const consults = [...ports.consultService.list(taskId)]
        .filter((c) => Boolean(c.childTaskId))
        .sort((a, b) => a.createdAt - b.createdAt)
      const consult = consultIdx >= 0 ? consults[consultIdx] : undefined
      if (consult?.childTaskId) {
        const copyPath = findExactCopy(consult.childTaskId, round)
        if (copyPath) return { copyPath }
      }
    }
  }

  const children = ports.store.list()
    .filter((c) => c.parentTaskId === taskId)
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  const copyPaths: string[] = []
  let firstMatchedDir: string | undefined
  if (children.length > 0) {
    const childIdSet = new Set(
      children.map((c) => sanitizeReportTaskId(c.id)).filter((id): id is string => Boolean(id))
    )
    const filesByChild = new Map<string, Array<{ formatted: string; dir: string }>>()
    for (const { dir, isRepo } of candidateDirs) {
      let entries: fs.Dirent[] = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue
        const baseId = entry.name.slice(0, -3).replace(/__t\d+$/, '')
        if (!childIdSet.has(baseId)) continue
        const abs = path.join(dir, entry.name)
        const formatted = isRepo && leaderWorkdir ? reportCopyRelPath(leaderWorkdir, abs) : abs
        const bucket = filesByChild.get(baseId) ?? []
        if (!bucket.some((item) => item.formatted === formatted)) {
          bucket.push({ formatted, dir })
        }
        filesByChild.set(baseId, bucket)
      }
    }
    for (const child of children) {
      const safeId = sanitizeReportTaskId(child.id)
      if (!safeId) continue
      const bucket = filesByChild.get(safeId)
      if (!bucket) continue
      bucket.sort((a, b) => a.formatted.localeCompare(b.formatted))
      for (const item of bucket) {
        if (!copyPaths.includes(item.formatted)) {
          copyPaths.push(item.formatted)
          if (!firstMatchedDir) firstMatchedDir = item.dir
        }
        if (copyPaths.length >= 5) break
      }
      if (copyPaths.length >= 5) break
    }
  }

  const existingDir = firstMatchedDir ?? candidateDirs.find(({ dir }) => {
    try {
      return fs.existsSync(dir) && fs.statSync(dir).isDirectory()
    } catch {
      return false
    }
  })?.dir
  const copyDir = existingDir ?? repoReportsDir ?? ports.fallbackReportsDir ?? undefined
  if (!copyPaths.length && !copyDir) return null
  return {
    ...(copyPaths.length ? { copyPaths } : {}),
    ...(copyDir ? { copyDir } : {})
  }
}
