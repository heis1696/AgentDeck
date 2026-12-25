import {
  isArchivedIntegrationItem,
  type GitDeliveryFile,
  type GitDeliveryVerdict,
  type GitIntegrationWorktreeItem,
  type GitUiDiffRequest,
  type GitWorkbenchStatus
} from '../../../../shared/git-ui'

export type DeliveryGroup = 'need' | 'check' | 'done' | 'running'
export type DeliveryTone = 'need' | 'check' | 'done' | 'run' | 'muted'
export type DeliveryDiffMode = 'task' | 'target'

const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

export function isFullSha(sha?: string): boolean {
  return FULL_SHA_RE.test(sha ?? '')
}

export function isAutoManagedBranch(branch?: string): boolean {
  return Boolean(branch && branch.startsWith('agentdeck/'))
}

export function canCleanupDeliveryTarget(item: GitIntegrationWorktreeItem): boolean {
  return Boolean(item.worktreePath) || isAutoManagedBranch(item.branch)
}

export function isDeliveryTaskRunning(item: GitIntegrationWorktreeItem, status?: GitWorkbenchStatus): boolean {
  if (item.taskStatus === 'running' || item.taskStatus === 'queued') return true
  return Boolean(status?.activeTasks.some(
    task => task.taskId === item.taskId && (task.status === 'running' || task.status === 'queued')
  ))
}

export function isPendingIntegration(item: GitIntegrationWorktreeItem, status?: GitWorkbenchStatus): boolean {
  return !isArchivedIntegrationItem(item) && !isDeliveryTaskRunning(item, status) && Boolean(item.needsMerge)
}

export function getDeliveryGroup(item: GitIntegrationWorktreeItem, status?: GitWorkbenchStatus): DeliveryGroup {
  if (isDeliveryTaskRunning(item, status)) return 'running'
  if (item.mode === 'dismissed' || item.archiveReason === 'dismissed' || item.archiveReason === 'orphan') {
    return 'done'
  }
  if (item.delivery) {
    if (item.archived === true) return 'done'
    const verdict = item.delivery.verdict
    if (verdict === 'landed' || verdict === 'empty') return 'done'
    if (verdict === 'likely-landed') return 'check'
    return 'need'
  }
  if (isArchivedIntegrationItem(item)) return 'done'
  if (item.needsMerge || item.preflight === 'conflict') return 'need'
  return 'check'
}

/** 批量清理只含已证明合入或没有改动的交付。标记为不需要的可能仍有未合入内容，须逐项清理 */
export function isCleanableDoneItem(item: GitIntegrationWorktreeItem): boolean {
  if (!canCleanupDeliveryTarget(item)) return false
  if (item.delivery) return item.delivery.verdict === 'landed' || item.delivery.verdict === 'empty'
  return item.archiveReason === 'merged' || item.archiveReason === 'equivalent'
}

export function getDeliveryFileCount(item: GitIntegrationWorktreeItem): number {
  if (item.delivery && item.delivery.files.length > 0) return item.delivery.files.length
  return item.changedFiles.length
}

export function getSidebarDeliverySummary(item: GitIntegrationWorktreeItem, status?: GitWorkbenchStatus): string {
  if (isDeliveryTaskRunning(item, status)) {
    return item.taskStatus === 'queued' ? '任务排队中，完成后核对' : '任务运行中，完成后核对'
  }
  const target = item.targetBranch || '目标分支'
  if (item.mode === 'dismissed' || item.archiveReason === 'dismissed') {
    return '已标记不需要'
  }
  if (item.archiveReason === 'orphan') {
    return '历史残留分支或工作树'
  }
  if (item.delivery) {
    const { verdict, files } = item.delivery
    const total = files.length > 0 ? files.length : item.changedFiles.length
    switch (verdict) {
      case 'empty':
        return '任务没有产生改动'
      case 'landed':
        return total > 0 ? `${total} 个文件都已在 ${target}` : `改动都已在 ${target}`
      case 'likely-landed':
        return `内容都能在 ${target} 找到`
      case 'partial': {
        if (files.length > 0) {
          const unlanded = files.filter(f => f.state !== 'identical' && f.state !== 'superseded').length
          if (unlanded > 0 && unlanded < files.length) return `${unlanded} / ${files.length} 个文件未完整合入`
        }
        return total > 0 ? `${total} 个文件，部分未合入` : '部分内容未合入'
      }
      case 'pending':
        return total > 0 ? `${total} 个文件，都未完整合入` : `尚未合入 ${target}`
      case 'unknown':
        return '暂时无法核对合入状态'
    }
  }
  if (item.archiveReason === 'equivalent' || item.preflight === 'equivalent' || item.preflight === 'identical') {
    return item.archived ? `内容都已在 ${target}` : `内容可能已在 ${target}`
  }
  if (item.archiveReason === 'merged' || item.preflight === 'merged') {
    return `已合入 ${target}`
  }
  if (item.preflight === 'conflict' || (item.conflictFiles?.length ?? 0) > 0) {
    return '合入可能有冲突'
  }
  if (item.needsMerge) {
    return item.changedFiles.length > 0 ? `${item.changedFiles.length} 个文件待核对` : `尚未合入 ${target}`
  }
  return '仅查看工作树'
}

const needsWork = (verdict: GitDeliveryVerdict) => verdict === 'partial' || verdict === 'pending'

function verdictTone(verdict: GitDeliveryVerdict): DeliveryTone {
  switch (verdict) {
    case 'landed':
    case 'empty':
      return 'done'
    case 'likely-landed':
      return 'check'
    case 'partial':
    case 'pending':
    case 'unknown':
      return 'need'
  }
}

export function getDeliveryPresentation(
  item: GitIntegrationWorktreeItem,
  mainDirty: boolean,
  status?: GitWorkbenchStatus
): { tone: DeliveryTone; headline: string; reason: string } {
  const target = item.targetBranch || '目标分支'
  const fileCount = getDeliveryFileCount(item)

  if (isDeliveryTaskRunning(item, status)) {
    return {
      tone: 'run',
      headline: item.taskStatus === 'queued' ? '任务排队中，完成后会自动核对' : '任务运行中，完成后会自动核对',
      reason: '当前只能查看已有改动，任务结束后再合入或清理。'
    }
  }

  if (item.mode === 'dismissed' || item.archiveReason === 'dismissed') {
    return {
      tone: 'muted',
      headline: '已标记不需要合入',
      reason: item.note || '已从待合入列表移出，不会再提醒合入。'
    }
  }

  if (item.delivery) {
    const { verdict, files, includesUncommitted, reason } = item.delivery
    const dirtyHint = mainDirty ? '主工作区有未提交改动，合入时会保留。' : ''
    const uncommittedHint = includesUncommitted ? '已包含工作树里尚未提交的改动。' : ''
    const extraNotes = [dirtyHint, uncommittedHint].filter(Boolean).join('')

    const waiting = files.filter(f => f.state !== 'identical' && f.state !== 'superseded')
    if (needsWork(verdict) && waiting.length && waiting.every(f => f.merge === 'applied')) {
      return { tone: 'check', headline: `改动已在工作区，提交后就算合入 ${target}`, reason: '请到工作区检查并提交，提交后这条会自动归入已合入。' }
    }

    switch (verdict) {
      case 'partial': {
        const unlanded = files.filter(f => f.state !== 'identical' && f.state !== 'superseded').length
        const headline = files.length > 0 && unlanded === files.length
          ? `${files.length} 个文件都还没有完整合入 ${target}`
          : files.length > 0 && unlanded > 0
            ? `${unlanded} / ${files.length} 个文件还没有完整合入 ${target}`
            : fileCount > 0
              ? `${fileCount} 个文件还没有完整合入 ${target}`
              : `部分改动还没有完整合入 ${target}`
        return {
          tone: verdictTone(verdict),
          headline,
          reason: `部分内容已通过其他提交进入 ${target}。${extraNotes}`
        }
      }
      case 'pending': {
        const headline = fileCount > 0
          ? `${fileCount} 个文件都还没有合入 ${target}`
          : `这份交付还没有合入 ${target}`
        return {
          tone: verdictTone(verdict),
          headline,
          reason: `这些改动在 ${target} 里还没有找到。${extraNotes}`
        }
      }
      case 'likely-landed': {
        const addedLines = files.reduce((sum, entry) => sum + (entry.totalLines ?? 0), 0)
        return {
          tone: verdictTone(verdict),
          headline: `看起来已经合入 ${target}`,
          reason: addedLines > 0
            ? `这份交付新增的 ${addedLines} 行都能在 ${target} 当前内容里找到，但提交记录对不上，请点开文件确认。`
            : `这份交付的改动都能在 ${target} 当前内容里找到，但提交记录对不上，请点开文件确认。`
        }
      }
      case 'landed':
        return {
          tone: verdictTone(verdict),
          headline: `已合入 ${target}，可以清理`,
          reason: fileCount > 0
            ? `${fileCount} 个文件都与 ${target} 一致，或曾以同样内容进入 ${target} 后又被继续修改。`
            : `所有改动都已进入 ${target}。`
        }
      case 'empty':
        return {
          tone: verdictTone(verdict),
          headline: '任务没有产生改动，可以清理',
          reason: `相比交付起点没有新增或修改文件，不需要合入。`
        }
      case 'unknown':
        return {
          tone: verdictTone(verdict),
          headline: `暂时无法判断是否已合入 ${target}`,
          reason: reason || '缺少交付起点或读取对比失败，未自动标为已合入，请先点开文件查看差异。'
        }
    }
  }

  // 旧版主进程降级（item.delivery 缺失）
  if (item.archiveReason === 'equivalent' || item.preflight === 'equivalent' || (item.archived && item.preflight === 'identical')) {
    return {
      tone: 'done',
      headline: `已合入 ${target}，可以清理`,
      reason: `任务改动均已在 ${target} 中。${item.note ? ` ${item.note}` : ''}`
    }
  }
  if (item.archiveReason === 'merged' || item.preflight === 'merged') {
    return {
      tone: 'done',
      headline: `已合入 ${target}，可以清理`,
      reason: `提交历史已包含在 ${target} 中。${item.note ? ` ${item.note}` : ''}`
    }
  }
  if (item.archiveReason === 'orphan') {
    return {
      tone: 'muted',
      headline: '历史残留交付，可以清理',
      reason: item.note || '关联的旧分支或工作树已归档，如需释放空间可直接清理。'
    }
  }
  if (item.preflight === 'identical') {
    return {
      tone: 'check',
      headline: `看起来已经合入 ${target}`,
      reason: item.preflightReason || `两端快照内容一致，但提交记录未对齐，请点开文件确认。`
    }
  }
  if (item.preflight === 'conflict') {
    return {
      tone: 'need',
      headline: `与 ${target} 存在冲突，需要核对`,
      reason: item.preflightReason || `部分文件在 ${target} 也有改动。当前主进程为旧版本，请核对文件差异后处理。`
    }
  }
  if (item.needsMerge) {
    return {
      tone: 'need',
      headline: fileCount > 0 ? `${fileCount} 个文件还没有合入 ${target}` : `这份交付还没有合入 ${target}`,
      reason: item.preflightReason || item.note || '当前主进程未返回逐文件核对信息，可查看文件差异或标记不需要。'
    }
  }
  return {
    tone: 'muted',
    headline: '仅查看工作树改动',
    reason: item.note || `该工作树当前不需要合入 ${target}。`
  }
}

export function isDefaultCheckedDeliveryFile(file: GitDeliveryFile): boolean {
  return file.merge !== 'applied' && (file.state === 'partial' || file.state === 'missing')
}

export function getDeliveryFileStateInfo(file: GitDeliveryFile): { label: string; tone: 'ok' | 'warn' | 'dim' } {
  switch (file.state) {
    case 'identical':
      return { label: '内容一致', tone: 'ok' }
    case 'superseded':
      return { label: '合入后又有修改', tone: 'ok' }
    case 'contained':
      return {
        label: file.totalLines !== undefined && file.totalLines > 0
          ? `找到 ${file.matchedLines ?? file.totalLines} / ${file.totalLines} 行`
          : '内容都已找到',
        tone: 'ok'
      }
    case 'partial':
      if (file.totalLines && file.matchedLines === file.totalLines) return { label: '新增都在，旧内容未删', tone: 'warn' }
      return {
        label: file.totalLines !== undefined && file.totalLines > 0
          ? `找到 ${file.matchedLines ?? 0} / ${file.totalLines} 行`
          : '部分已合入',
        tone: 'warn'
      }
    case 'missing':
      return { label: file.binary ? '二进制不同' : '没有找到', tone: 'warn' }
  }
}

export function getDeliveryFileMergeInfo(file: GitDeliveryFile): { label: string; tone: 'ok' | 'warn' | 'dim' } {
  if (file.state === 'identical' || file.state === 'superseded') {
    return { label: '无需处理', tone: 'dim' }
  }
  switch (file.merge) {
    case 'applied':
      return { label: '已在工作区，待提交', tone: 'ok' }
    case 'conflict':
      return { label: '有冲突', tone: 'warn' }
    case 'clean':
      return { label: '可直接合入', tone: 'dim' }
    case 'unknown':
      return { label: '无法预演', tone: 'dim' }
    default:
      return { label: file.state === 'contained' ? '无需处理' : '待核对', tone: 'dim' }
  }
}

export function getDeliveryDiffRequest(
  repoDir: string,
  review: GitIntegrationWorktreeItem,
  file: string,
  diffMode: DeliveryDiffMode,
  fallbackHeadSha?: string
): GitUiDiffRequest | undefined {
  if (!file) return undefined
  if (review.delivery) {
    const targetRef = review.delivery.snapshotSha || review.sourceSha
    if (!targetRef) return undefined
    if (diffMode === 'target') {
      const baseRef = review.targetSha || fallbackHeadSha
      return baseRef ? { dir: repoDir, scope: 'range', file, baseRef, targetRef, compareMode: 'two-dot' } : undefined
    }
    const baseRef = review.delivery.baseSha || review.mergeBaseSha || review.targetSha || fallbackHeadSha
    return baseRef ? { dir: repoDir, scope: 'range', file, baseRef, targetRef, compareMode: 'two-dot' } : undefined
  }
  if (!review.sourceSha) return undefined
  if (diffMode === 'target') {
    const baseRef = review.targetSha || fallbackHeadSha
    return baseRef ? { dir: repoDir, scope: 'range', file, baseRef, targetRef: review.sourceSha, compareMode: 'two-dot' } : undefined
  }
  const baseRef = review.mergeBaseSha || review.targetSha || fallbackHeadSha
  return baseRef ? { dir: repoDir, scope: 'range', file, baseRef, targetRef: review.sourceSha } : undefined
}
