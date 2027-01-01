import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Bot, CircleCheck, CircleX, ExternalLink, GitCompareArrows, GitMerge, Trash2, X } from 'lucide-react'
import {
  isArchivedIntegrationItem,
  type GitApplyDeliveryData,
  type GitDeliveryFile,
  type GitIntegrationWorktreeItem,
  type GitWorkbenchStatus
} from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { AgentSelect, expectedRevision, type GitActions, type GitFailure } from './controls'
import {
  canCleanupDeliveryTarget,
  getDeliveryFileMergeInfo,
  getDeliveryFileStateInfo,
  getDeliveryName,
  getDeliveryPresentation,
  getMissingLines,
  reviewKey,
  isDefaultCheckedDeliveryFile,
  isDeliveryTaskRunning,
  isFullSha,
  type DeliveryDiffMode
} from './deliveryReview'
import { DeliveryOverview } from './DeliveryOverview'

interface Props {
  status: GitWorkbenchStatus
  actions: GitActions
  item?: GitIntegrationWorktreeItem
  items: GitIntegrationWorktreeItem[]
  checking: boolean
  failed: boolean
  onReview: (item: GitIntegrationWorktreeItem) => void
  onRequestDismiss?: (item: GitIntegrationWorktreeItem, defaultCleanup?: boolean) => void
  onBatchCleaned?: (cleanedKeys: string[]) => void
  onShowAll: () => void
  onCompare: (item: GitIntegrationWorktreeItem) => void
  mainDirty: boolean
  file?: string
  diffMode: DeliveryDiffMode
  onChangeDiffMode: (mode: DeliveryDiffMode) => void
  onSelect: (file: string) => void
  onWorkingTree: (file?: string) => void
}

function defaultCheckedSet(files: readonly GitDeliveryFile[]): Set<string> {
  return new Set(files.filter(isDefaultCheckedDeliveryFile).map(entry => entry.path))
}

function statusCodeLabel(code: string): string {
  if (code === 'A') return '新增'
  if (code === 'D') return '删除'
  if (code === 'R') return '重命名'
  return '修改'
}

export function IntegrationReviewPane({
  status, actions, item, items, checking, failed,
  onReview, onRequestDismiss, onBatchCleaned, onShowAll, onCompare, mainDirty, file, diffMode, onChangeDiffMode, onSelect, onWorkingTree
}: Props) {
  const { api, run, choice } = actions
  const [failure, setFailure] = useState<GitFailure>()
  const [applySummary, setApplySummary] = useState<GitApplyDeliveryData>()
  const itemKey = item ? reviewKey(item) : ''
  const delivery = item?.delivery
  const deliveryFiles = delivery?.files ?? []
  const filesSig = deliveryFiles.map(entry => `${entry.path}:${entry.state}`).join('|')
  const [checked, setChecked] = useState<Set<string>>(() => defaultCheckedSet(deliveryFiles))
  const selectAllRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setChecked(defaultCheckedSet(deliveryFiles))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemKey, delivery?.snapshotSha, delivery?.verdict, filesSig])

  useEffect(() => {
    setFailure(undefined)
    setApplySummary(undefined)
  }, [itemKey])

  const allChecked = deliveryFiles.length > 0 && deliveryFiles.every(entry => checked.has(entry.path))
  const someChecked = deliveryFiles.some(entry => checked.has(entry.path)) && !allChecked

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someChecked
  }, [someChecked])

  const picker = items.length > 0 && !item ? (
    <select
      className="gw-select gw-review-picker"
      aria-label="选择任务交付"
      value={itemKey}
      onChange={event => {
        const next = items.find(entry => reviewKey(entry) === event.target.value)
        if (next) onReview(next)
      }}
    >
      {!item && <option disabled value="">选择任务交付</option>}
      {items.map(entry => (
        <option key={reviewKey(entry)} value={reviewKey(entry)}>
          {entry.issueIdentifier ? `${entry.issueIdentifier} · ` : ''}{getDeliveryName(entry).title}
        </option>
      ))}
    </select>
  ) : null

  const activeCount = useMemo(
    () => items.filter(entry => !isArchivedIntegrationItem(entry) && !isDeliveryTaskRunning(entry, status)).length,
    [items, status]
  )

  if (!item && items.length > 0 && !failed) {
    return <DeliveryOverview status={status} actions={actions} items={items} checking={checking}
      onReview={onReview} onRequestDismiss={onRequestDismiss} onBatchCleaned={onBatchCleaned} />
  }

  if (!item) {
    return (
      <div className="gw-empty gw-review-empty" role="status">
        {checking
          ? '正在核对任务交付内容…'
          : failed
            ? '暂时无法判断任务交付状态'
            : items.length > 0
              ? (activeCount === 0 ? '当前没有待合入的任务交付，可在左侧边栏查看已合入记录。' : '该任务交付记录已变化，请从左侧重新选择。')
              : '当前没有任务交付或关联工作树。'}
        {picker}
        {actions.openDeliveryHistory && <button type="button" className="gw-btn" onClick={actions.openDeliveryHistory}>历史整理与恢复</button>}
      </div>
    )
  }

  const { branch, sourceSha, targetSha, targetBranch, taskId } = item
  const targetLabel = targetBranch || '目标分支'
  const running = isDeliveryTaskRunning(item, status)
  const dismissed = item.mode === 'dismissed' || item.archiveReason === 'dismissed'
  const archived = isArchivedIntegrationItem(item) || delivery?.verdict === 'landed' || delivery?.verdict === 'empty'
  const canCleanup = canCleanupDeliveryTarget(item)
  const hasRepoConflict = Boolean(status.conflictKind || status.conflictFiles.length)
  const supportsApply = typeof api.applyDelivery === 'function'
  const hasDelivery = Boolean(delivery)
  const useDeliveryFlow = hasDelivery && supportsApply

  const writeBlockedReason = checking
    ? '正在核对任务交付内容'
    : actions.busy
      ? (actions.busyLabel || '正在执行其他操作，请稍候')
      : status.ownership === 'locked-by-task'
        ? '有任务正在执行 Git 操作，暂时锁定写入'
        : status.ownership !== 'writable-main'
          ? '当前目录为只读状态，请在主仓库操作'
          : running
            ? '任务尚未结束，请等待任务完成后再操作'
            : hasRepoConflict
              ? '主仓库当前正在合并或存在未解决冲突，请先在工作区处理'
              : ''

  const dismissBlockedReason = checking
    ? '正在核对任务交付内容'
    : actions.busy
      ? (actions.busyLabel || '正在执行其他操作，请稍候')
      : status.ownership === 'locked-by-task'
        ? '有任务正在执行 Git 操作，暂时锁定写入'
        : status.ownership !== 'writable-main'
          ? '当前目录为只读状态，请在主仓库操作'
          : running
            ? '任务尚未结束，请等待任务完成后再操作'
            : ''

  const { title, from } = getDeliveryName(item)
  const missing = delivery?.workspaceApplied ? [] : getMissingLines(item)
  const presentation = getDeliveryPresentation(item, mainDirty, status)
  const selectedPaths = deliveryFiles.filter(entry => checked.has(entry.path)).map(entry => entry.path)
  const unlandedPaths = deliveryFiles
    .filter(entry => entry.state !== 'identical' && entry.state !== 'superseded')
    .map(entry => entry.path)
  const fallbackFiles = unlandedPaths.length > 0 ? unlandedPaths : deliveryFiles.map(entry => entry.path)
  const agentFiles = selectedPaths.length > 0
    ? selectedPaths
    : (fallbackFiles.length > 0 ? fallbackFiles : item.changedFiles.map(entry => entry.path))

  const validDeliveryRefs = Boolean(delivery && isFullSha(delivery.baseSha) && isFullSha(delivery.snapshotSha))
  const mergeBlockedReason = writeBlockedReason
    || (!validDeliveryRefs ? '缺少交付起点或快照提交，无法直接合入' : '')
    || (selectedPaths.length === 0 ? '请先勾选要合入的文件' : '')
  const forceMergeFiles = selectedPaths.length > 0 ? selectedPaths : fallbackFiles
  const forceMergeBlockedReason = writeBlockedReason
    || (!validDeliveryRefs ? '缺少交付起点或快照提交，无法直接合入' : '')
    || (forceMergeFiles.length === 0 ? '没有可合入的文件' : '')
  const agentBlockedReason = writeBlockedReason
    || (!validDeliveryRefs ? '缺少交付起点或快照提交，无法派发 Agent' : '')
    || (agentFiles.length === 0 ? '没有可交付的文件清单' : '')

  const selectedConflictCount = deliveryFiles.filter(entry => checked.has(entry.path) && entry.merge === 'conflict').length

  function toggleFile(path: string) {
    setChecked(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  function toggleAll() {
    if (allChecked) setChecked(new Set())
    else setChecked(new Set(deliveryFiles.map(entry => entry.path)))
  }

  async function applyFiles(targetFiles: string[], mode: 'merge' | 'theirs') {
    if (!delivery || delivery.workspaceApplied || !supportsApply || writeBlockedReason || !validDeliveryRefs || !targetFiles.length) return
    if (mode === 'theirs') {
      const targetFile = targetFiles[0]
      const ok = await actions.confirm(
        '用任务版本覆盖该文件？',
        `将用任务交付中的 ${targetFile} 直接覆盖主工作区当前内容（本地冲突改动将被替换，覆盖前原内容会先备份）。\n只写入工作区，不暂存、不提交。`,
        '确认覆盖'
      )
      if (!ok) return
    } else {
      const targetSet = new Set(targetFiles)
      const conflictCount = deliveryFiles.filter(entry => targetSet.has(entry.path) && entry.merge === 'conflict').length
      const hasDirty = mainDirty || deliveryFiles.some(entry => targetSet.has(entry.path) && entry.workspaceDirty)
      const lines = [
        `将把选中的 ${targetFiles.length} 个文件合入主工作区（只写入工作区，不暂存、不提交）。`,
        hasDirty ? '主工作区有未提交改动，合入时会保留现有改动。' : '',
        conflictCount > 0 ? `${conflictCount} 个文件预计会留下冲突标记。` : '',
        '覆盖前原内容会先备份。',
        status.activeTasks.length ? `当前仓库有 ${status.activeTasks.length} 个运行中任务，继续可能影响相关工作区。` : ''
      ].filter(Boolean)
      const ok = await ui.confirm({
        title: `合入 ${targetFiles.length} 个文件到工作区？`,
        body: lines.join('\n'),
        confirmText: '确认合入',
        danger: false
      })
      if (!ok) return
      if (delivery.verdict === 'likely-landed' && selectedPaths.length === 0) {
        setChecked(new Set(targetFiles))
      }
    }

    setFailure(undefined)
    setApplySummary(undefined)
    const data = await run(
      () => api.applyDelivery!({
        dir: status.dir,
        taskId,
        ...(branch ? { branch } : {}),
        ...(item?.worktreePath ? { worktreePath: item.worktreePath } : {}),
        files: targetFiles,
        mode,
        expectedBaseSha: delivery.baseSha,
        expectedSnapshotSha: delivery.snapshotSha,
        ...expectedRevision(status)
      }),
      {
        expectedStatus: status,
        label: mode === 'theirs' ? `正在用任务版本覆盖 ${targetFiles[0]}…` : `正在合入 ${targetFiles.length} 个文件到工作区…`,
        onFailure: result => {
          if (result.code !== 'cancelled' && result.code !== 'stale-ref') setFailure(result)
        }
      }
    )
    if (!data) return
    setFailure(undefined)
    if (data.conflictFiles.length > 0) {
      ui.toast.warn(
        `已写入工作区，${data.conflictFiles.length} 个文件留下冲突标记，请编辑解决或派 Agent 处理${data.skipped.length ? `（另有 ${data.skipped.length} 个跳过）` : ''}`
      )
      onWorkingTree(data.conflictFiles[0])
      return
    }
    setApplySummary(data)
    if (data.applied.length > 0) {
      ui.toast.success(
        `已合入 ${data.applied.length} 个文件，请检查后提交，提交后该条会自动归入已合入${data.skipped.length ? `（跳过 ${data.skipped.length} 个）` : ''}`
      )
    } else if (data.skipped.length > 0) {
      ui.toast.warn(`未写入文件，已跳过 ${data.skipped.length} 个文件`)
    } else {
      ui.toast.info(data.message || '合入已完成')
    }
  }

  async function dispatchDelivery() {
    if (agentBlockedReason || !delivery) return
    await actions.dispatch({
      action: 'integrate-delivery',
      deliveryBaseSha: delivery.baseSha,
      deliverySnapshotSha: delivery.snapshotSha,
      files: agentFiles,
      relatedTaskId: taskId,
      ...(branch ? { sourceBranch: branch } : {}),
      ...(targetBranch ? { targetBranch } : {}),
      ...(delivery.verdict === 'likely-landed'
        ? { note: '请核对这些改动是否已合入目标分支，如有遗漏再补齐到工作区。' }
        : {})
    })
  }

  const showDismissBtn = typeof api.dismissIntegration === 'function' && Boolean(onRequestDismiss)
  const isLikelyLanded = delivery?.verdict === 'likely-landed' || (!delivery && item.preflight === 'identical')
  const isLandedOrEmpty = delivery?.verdict === 'landed' || delivery?.verdict === 'empty'

  let hintText = ''
  let hintIsWarn = false
  if (delivery?.workspaceApplied) {
    hintText = ''
  } else if (writeBlockedReason) {
    hintText = writeBlockedReason
    hintIsWarn = true
  } else if (useDeliveryFlow && !dismissed && !isLandedOrEmpty && !isLikelyLanded) {
    if (!validDeliveryRefs) {
      hintText = '缺少交付起点或快照提交，无法直接合入。'
      hintIsWarn = true
    } else if (selectedPaths.length === 0 && deliveryFiles.length > 0) {
      hintText = '请先勾选要合入的文件。'
    } else if (selectedPaths.length > 0) {
      hintText = selectedConflictCount > 0
        ? `只写入工作区，不提交。${selectedConflictCount} 个文件会留下冲突标记，原内容会先备份。`
        : '只写入工作区，不提交。覆盖前原内容会先备份。'
    }
  } else if (useDeliveryFlow && isLikelyLanded && selectedConflictCount > 0) {
    hintText = `若选择仍要合入，${selectedConflictCount} 个文件会留下冲突标记，原内容会先备份。`
  } else if (!useDeliveryFlow && !archived) {
    hintText = hasDelivery
      ? '当前主进程版本不支持直接合入工作区，可查看差异或标记不需要。'
      : '当前主进程为旧版本，仅提供文件差异查看与清理标记。'
  }

  const snapshotSha = delivery?.snapshotSha || sourceSha
  const baseSha = delivery?.baseSha || item.mergeBaseSha
  const legacyFiles = item.changedFiles

  return (
    <section className="gw-review gw-delivery-pane gw-scroll">
      <div className="gw-delivery-head">
        <div className="gw-delivery-title">
          <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" onClick={onShowAll}><ArrowLeft size={14} aria-hidden="true" />全部交付</button>
          <strong title={item.worker?.title ?? item.taskTitle}>{title}</strong>
          <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost gw-end" onClick={() => actions.onOpenTask(taskId)}>
            <ExternalLink size={14} aria-hidden="true" />打开原任务
          </button>
        </div>

        {from && <div className="gw-delivery-from">{from}</div>}
        <div className={`gw-delivery-verdict is-${presentation.tone}`}>{presentation.headline}</div>
        <div className="gw-delivery-why">
          {presentation.reason}
          {!!item.conflictFiles?.length && <span> 工作树存在未解决冲突：{item.conflictFiles.join('、')}。</span>}
        </div>

        {missing.length > 0 && !dismissed && <details className="gw-delivery-missing" open={isLikelyLanded}>
          <summary>{targetLabel} 里没找到的内容，{missing.length} 个文件</summary>
          {missing.map(entry => <div key={entry.path}>
            <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" title={entry.path} onClick={() => { onChangeDiffMode('target'); onSelect(entry.path) }}>{entry.path.split('/').pop()}</button>
            <pre>{entry.lines.join('\n')}{entry.more > 0 ? `\n另有 ${entry.more} 行` : ''}</pre>
          </div>)}
        </details>}

        <div className="gw-delivery-actions">
          {delivery?.workspaceApplied ? null : useDeliveryFlow && delivery ? (
            dismissed ? (
              showDismissBtn && canCleanup && (
                <button
                  type="button"
                  className="gw-btn gw-btn-primary"
                  disabled={Boolean(dismissBlockedReason)}
                  title={dismissBlockedReason || '清理残留分支与工作树（删除前保留快照）'}
                  onClick={() => onRequestDismiss!(item, true)}
                >
                  <Trash2 size={14} aria-hidden="true" />清理分支与工作树
                </button>
              )
            ) : isLandedOrEmpty ? (
              showDismissBtn && (
                <button
                  type="button"
                  className="gw-btn gw-btn-primary"
                  disabled={Boolean(dismissBlockedReason)}
                  title={dismissBlockedReason || (canCleanup ? '清理分支与工作树（删除前保留快照）' : '标记为已处理并归档')}
                  onClick={() => onRequestDismiss!(item, canCleanup)}
                >
                  {canCleanup ? '清理分支与工作树' : '标记已处理'}
                </button>
              )
            ) : isLikelyLanded ? (
              <>
                {showDismissBtn && (
                  <button
                    type="button"
                    className="gw-btn gw-btn-primary"
                    disabled={Boolean(dismissBlockedReason)}
                    title={dismissBlockedReason || '确认已合入并清理关联分支或工作树'}
                    onClick={() => onRequestDismiss!(item, true)}
                  >
                    <CircleCheck size={14} aria-hidden="true" />确认已合入并清理
                  </button>
                )}
                <button
                  type="button"
                  className="gw-btn"
                  disabled={Boolean(agentBlockedReason)}
                  title={agentBlockedReason || '派 Agent 逐文件核对是否已合入'}
                  onClick={() => void dispatchDelivery()}
                >
                  <Bot size={14} aria-hidden="true" />派 Agent 核对
                </button>
                <AgentSelect className="gw-select" choice={choice} disabled={Boolean(agentBlockedReason)} />
                <button
                  type="button"
                  className="gw-btn gw-btn-ghost"
                  disabled={Boolean(forceMergeBlockedReason)}
                  title={forceMergeBlockedReason || '仍然把任务改动写入主工作区'}
                  onClick={() => void applyFiles(forceMergeFiles, 'merge')}
                >
                  <GitMerge size={14} aria-hidden="true" />仍要合入
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="gw-btn gw-btn-primary"
                  disabled={Boolean(mergeBlockedReason)}
                  title={mergeBlockedReason || '仅写入主工作区，不暂存、不提交'}
                  onClick={() => void applyFiles(selectedPaths, 'merge')}
                >
                  <GitMerge size={14} aria-hidden="true" />合入选中的 {selectedPaths.length} 个文件
                </button>
                <button
                  type="button"
                  className="gw-btn"
                  disabled={Boolean(agentBlockedReason)}
                  title={agentBlockedReason || '派 Agent 合入选中改动'}
                  onClick={() => void dispatchDelivery()}
                >
                  <Bot size={14} aria-hidden="true" />派 Agent 合入
                </button>
                <AgentSelect className="gw-select" choice={choice} disabled={Boolean(agentBlockedReason)} />
                {showDismissBtn && (
                  <button
                    type="button"
                    className="gw-btn gw-btn-ghost"
                    disabled={Boolean(dismissBlockedReason)}
                    title={dismissBlockedReason || '标记为不需要合入'}
                    onClick={() => onRequestDismiss!(item, false)}
                  >
                    <CircleX size={14} aria-hidden="true" />不需要了
                  </button>
                )}
              </>
            )
          ) : (
            <>
              {archived ? (
                showDismissBtn && canCleanup && (
                  <button
                    type="button"
                    className="gw-btn gw-btn-primary"
                    disabled={Boolean(dismissBlockedReason)}
                    title={dismissBlockedReason || '清理分支与工作树（删除前保留快照）'}
                    onClick={() => onRequestDismiss!(item, true)}
                  >
                    <Trash2 size={14} aria-hidden="true" />清理分支与工作树
                  </button>
                )
              ) : isLikelyLanded ? (
                <>
                  {showDismissBtn && (
                    <button
                      type="button"
                      className="gw-btn gw-btn-primary"
                      disabled={Boolean(dismissBlockedReason)}
                      title={dismissBlockedReason || '确认已合入并清理'}
                      onClick={() => onRequestDismiss!(item, true)}
                    >
                      <CircleCheck size={14} aria-hidden="true" />确认已合入并清理
                    </button>
                  )}
                  {delivery && (
                    <>
                      <button
                        type="button"
                        className="gw-btn"
                        disabled={Boolean(agentBlockedReason)}
                        title={agentBlockedReason || '派 Agent 核对是否已合入'}
                        onClick={() => void dispatchDelivery()}
                      >
                        <Bot size={14} aria-hidden="true" />派 Agent 核对
                      </button>
                      <AgentSelect className="gw-select" choice={choice} disabled={Boolean(agentBlockedReason)} />
                    </>
                  )}
                </>
              ) : (
                <>
                  {delivery && (
                    <>
                      <button
                        type="button"
                        className="gw-btn"
                        disabled={Boolean(agentBlockedReason)}
                        title={agentBlockedReason || '派 Agent 合入改动'}
                        onClick={() => void dispatchDelivery()}
                      >
                        <Bot size={14} aria-hidden="true" />派 Agent 合入
                      </button>
                      <AgentSelect className="gw-select" choice={choice} disabled={Boolean(agentBlockedReason)} />
                    </>
                  )}
                  {showDismissBtn && (
                    <button
                      type="button"
                      className="gw-btn"
                      disabled={Boolean(dismissBlockedReason)}
                      title={dismissBlockedReason || '标记为不需要合入'}
                      onClick={() => onRequestDismiss!(item, false)}
                    >
                      <CircleX size={14} aria-hidden="true" />不需要了
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </div>

        {hintText && (
          <div className={`gw-delivery-hint${hintIsWarn ? ' is-warn' : ''}`} role={hintIsWarn ? 'status' : undefined}>
            {hintText}
          </div>
        )}

        {failure && (
          <div className="gw-delivery-alert is-err" role="alert">
            <span className="gw-delivery-alert-text">{failure.error}</span>
            <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="关闭错误提示" onClick={() => setFailure(undefined)}>
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        )}

        {applySummary && (
          <div className="gw-delivery-alert is-ok" role="status">
            <div className="gw-delivery-alert-body">
              <span>
                {applySummary.applied.length > 0
                  ? `已写入 ${applySummary.applied.length} 个文件到工作区，请检查改动后提交，提交后该条会自动归入已合入。`
                  : '没有文件写入工作区。'}
              </span>
              {applySummary.skipped.length > 0 && (
                <span className="gw-delivery-alert-sub">
                  已跳过 {applySummary.skipped.length} 个文件：{applySummary.skipped.map(s => `${s.path}（${s.reason}）`).join('；')}
                </span>
              )}
            </div>
            <button
              type="button"
              className="gw-btn gw-btn-sm"
              onClick={() => onWorkingTree(applySummary.applied[0])}
            >
              去工作区查看
            </button>
            <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="关闭提示" onClick={() => setApplySummary(undefined)}>
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      <section className="gw-delivery-files" aria-label="交付文件清单">
        <div className="gw-delivery-files-bar">
          <span className="gw-delivery-files-title">
            文件列表
            <span className="gw-count">{deliveryFiles.length > 0 ? deliveryFiles.length : legacyFiles.length}</span>
          </span>
          <div className="gw-segmented gw-delivery-diff-mode" role="group" aria-label="差异对比方式">
            <button
              type="button"
              className={`gw-btn gw-btn-sm${diffMode === 'task' ? '' : ' gw-btn-ghost'}`}
              aria-pressed={diffMode === 'task'}
              onClick={() => onChangeDiffMode('task')}
            >
              任务改了什么
            </button>
            <button
              type="button"
              className={`gw-btn gw-btn-sm${diffMode === 'target' ? '' : ' gw-btn-ghost'}`}
              aria-pressed={diffMode === 'target'}
              onClick={() => onChangeDiffMode('target')}
            >
              与 {targetLabel} 现状对比
            </button>
          </div>
        </div>

        {deliveryFiles.length > 0 ? (
          <>
            <div className="gw-delivery-filehead">
              <input
                ref={selectAllRef}
                type="checkbox"
                disabled={delivery?.workspaceApplied}
                aria-label="全选"
                checked={allChecked}
                onChange={toggleAll}
              />
              <span aria-hidden="true" />
              <span>文件</span>
              <span>在 {targetLabel} 中</span>
              <span>合入预演</span>
            </div>
            {deliveryFiles.map(entry => {
              const isSelected = file === entry.path
              const isChecked = checked.has(entry.path)
              const stateInfo = getDeliveryFileStateInfo(entry)
              const mergeInfo = getDeliveryFileMergeInfo(entry)
              const showTheirsBtn = supportsApply && !delivery?.workspaceApplied
                && entry.merge === 'conflict'
                && entry.state !== 'identical'
                && entry.state !== 'superseded'
                && !dismissed
                && !isLandedOrEmpty
              const theirsDisabledReason = writeBlockedReason || (!validDeliveryRefs ? '缺少交付起点或快照提交' : '')
              return (
                <div
                  key={entry.path}
                  className={`gw-delivery-file${isSelected ? ' is-selected' : ''}`}
                  data-selected={isSelected || undefined}
                  onClick={event => {
                    const target = event.target as HTMLElement | null
                    if (target?.closest('input, button')) return
                    onSelect(entry.path)
                  }}
                >
                  <input
                    type="checkbox"
                    disabled={delivery?.workspaceApplied}
                    aria-label={`选择文件 ${entry.path}`}
                    checked={isChecked}
                    onChange={() => toggleFile(entry.path)}
                  />
                  <span
                    className={`gw-delivery-code is-${entry.status}`}
                    aria-label={statusCodeLabel(entry.status)}
                    title={statusCodeLabel(entry.status)}
                  >
                    {entry.status}
                  </span>
                  <button
                    type="button"
                    className="gw-delivery-filepath"
                    aria-pressed={isSelected}
                    title={entry.path}
                    onClick={() => onSelect(entry.path)}
                  >
                    <code>{entry.path}</code>
                  </button>
                  <span
                    className={`gw-delivery-col-state is-${stateInfo.tone}`}
                    aria-label={`在 ${targetLabel} 中：${stateInfo.label}`}
                  >
                    {stateInfo.label}
                  </span>
                  <span
                    className={`gw-delivery-col-merge is-${mergeInfo.tone}`}
                    aria-label={`合入预演：${mergeInfo.label}`}
                    title={entry.workspaceDirty ? '主工作区中该文件有未提交改动' : undefined}
                  >
                    <span>{mergeInfo.label}</span>
                    {showTheirsBtn && (
                      <button
                        type="button"
                        className="gw-btn gw-btn-sm gw-delivery-theirs-btn"
                        disabled={Boolean(theirsDisabledReason)}
                        title={theirsDisabledReason || `用任务中的 ${entry.path} 覆盖主工作区当前内容`}
                        onClick={() => void applyFiles([entry.path], 'theirs')}
                      >
                        用任务版本覆盖
                      </button>
                    )}
                  </span>
                </div>
              )
            })}
          </>
        ) : legacyFiles.length > 0 ? (
          <>
            <div className="gw-delivery-filehead is-legacy">
              <span aria-hidden="true" />
              <span>文件</span>
              <span aria-hidden="true" />
            </div>
            {legacyFiles.map(change => {
              const isSelected = file === change.path
              return (
                <div
                  key={change.path}
                  className={`gw-delivery-file is-legacy${isSelected ? ' is-selected' : ''}`}
                  data-selected={isSelected || undefined}
                >
                  <span
                    className={`gw-delivery-code is-${change.status}`}
                    aria-label={statusCodeLabel(change.status)}
                    title={statusCodeLabel(change.status)}
                  >
                    {change.status}
                  </span>
                  <button
                    type="button"
                    className="gw-delivery-filepath"
                    aria-pressed={isSelected}
                    title={change.path}
                    onClick={() => onSelect(change.path)}
                  >
                    <code>{change.path}</code>
                  </button>
                </div>
              )
            })}
          </>
        ) : (
          <div className="gw-note">
            {delivery?.verdict === 'empty'
              ? '任务没有产生文件改动。'
              : '没有列出文件改动，可在左侧查看或核对工作区状态。'}
          </div>
        )}
      </section>

      <div className="gw-delivery-meta">
        <span className="gw-delivery-meta-refs">
          来源 <code title={branch || '分离 HEAD'}>{branch || '分离 HEAD'}</code>
          {snapshotSha && <> <code title={snapshotSha}>{snapshotSha.slice(0, 7)}</code></>}
          {baseSha && <>，基线 <code title={baseSha}>{baseSha.slice(0, 7)}</code></>}
          ，对比 <code title={targetSha}>{targetBranch || 'HEAD'}{targetSha ? ` ${targetSha.slice(0, 7)}` : ''}</code>
        </span>
        <span className="gw-spacer" />
        {item.worktreePath && (
          <button
            type="button"
            className="gw-btn gw-btn-sm gw-btn-ghost"
            onClick={() => ui.openGit({ dir: item.worktreePath!, mode: 'working-tree', focusFile: file })}
          >
            查看工作树实时改动
          </button>
        )}
        {snapshotSha && targetSha && (
          <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" onClick={() => onCompare(item)}>
            <GitCompareArrows size={13} aria-hidden="true" />
            对比快照
          </button>
        )}
      </div>
    </section>
  )
}
