import { ArchiveRestore, ArrowRight, CircleCheck, CircleX, Trash2 } from 'lucide-react'
import type { GitIntegrationWorktreeItem, GitWorkbenchStatus } from '../../../../shared/git-ui'
import type { GitActions } from './controls'
import { getDeliveryGroup, getDeliveryName, getMissingLines, getSidebarDeliverySummary, isCleanableDoneItem, reviewKey, type DeliveryGroup } from './deliveryReview'
import { useBatchClean } from './useBatchClean'

interface Props {
  status: GitWorkbenchStatus
  actions: GitActions
  items: GitIntegrationWorktreeItem[]
  checking: boolean
  onReview: (item: GitIntegrationWorktreeItem) => void
  onRequestDismiss?: (item: GitIntegrationWorktreeItem, defaultCleanup?: boolean) => void
  onBatchCleaned?: (cleanedKeys: string[]) => void
}

/** 任务交付总览：先说清每份改动在不在当前分支里，再给出对应的下一步 */
export function DeliveryOverview({ status, actions, items, checking, onReview, onRequestDismiss, onBatchCleaned }: Props) {
  const target = status.branch || '当前分支'
  const groups: Record<DeliveryGroup, GitIntegrationWorktreeItem[]> = { need: [], check: [], applied: [], manual: [], running: [], done: [] }
  for (const item of items) groups[getDeliveryGroup(item, status)].push(item)
  const cleanable = groups.done.filter(isCleanableDoneItem)
  const batchClean = useBatchClean(cleanable, status, actions, onBatchCleaned)
  const canDismiss = typeof actions.api.dismissIntegration === 'function' && !!onRequestDismiss
  const disabled = actions.busy || status.ownership !== 'writable-main'
  const sections: { key: DeliveryGroup; title: string; desc: string }[] = [
    { key: 'need', title: `还没合入 ${target}`, desc: '有改动没进来，或暂时无法判断。打开后可以合入、派 Agent 处理，或标记不需要。' },
    { key: 'check', title: '看起来已经合入', desc: `内容都能在 ${target} 找到，或只差少量行，通常是合入后又改过。确认不缺内容就可以清理。` },
    { key: 'applied', title: '已应用，未提交', desc: '改动已在工作区，无需再次合入。提交前保留来源，撤销后会重新核对。' },
    { key: 'manual', title: '已人工处理', desc: '领队已记录解决或替代理由。保留原始交付，相关文件变化后重新核对。' },
    { key: 'running', title: '任务还在运行', desc: '完成后会自动核对，现在不用处理。' },
    { key: 'done', title: '已处理，可以清理', desc: `改动已在 ${target}，或任务没有产生改动，或你标记过不需要。` }
  ]
  const headline = groups.need.length ? `${groups.need.length} 份改动还没合入 ${target}`
    : groups.check.length ? `没有确定漏掉的改动，${groups.check.length} 份等你确认`
      : groups.applied.length ? `${groups.applied.length} 份交付已应用，尚未提交`
      : groups.running.length ? '任务完成后会在这里核对' : `所有任务改动都已处理`

  function row(item: GitIntegrationWorktreeItem, group: DeliveryGroup) {
    const { title, from } = getDeliveryName(item)
    const missing = group === 'check' ? getMissingLines(item) : []
    const first = missing[0]
    return <li key={reviewKey(item)} className="gw-overview-row">
      <button type="button" className="gw-overview-main" title={item.branch || undefined} onClick={() => onReview(item)}>
        <b>{title}</b>
        <small><span>{getSidebarDeliverySummary(item, status)}</span>{from}</small>
        {first && <code title={first.path}>{first.path.split('/').pop()}：{first.lines[0]}</code>}
      </button>
      <span className="gw-overview-acts">
        {canDismiss && group === 'need' && <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" disabled={disabled} onClick={() => onRequestDismiss!(item, false)}>
          <CircleX size={13} aria-hidden="true" />不需要了</button>}
        {canDismiss && group === 'check' && <button type="button" className="gw-btn gw-btn-sm" disabled={disabled} onClick={() => onRequestDismiss!(item, true)}>
          <CircleCheck size={13} aria-hidden="true" />确认已合入</button>}
        <button type="button" className={`gw-btn gw-btn-sm${group === 'need' ? '' : ' gw-btn-ghost'}`} onClick={() => onReview(item)}>
          {group === 'need' ? '查看并合入' : '看改动'}<ArrowRight size={13} aria-hidden="true" /></button>
      </span>
    </li>
  }

  return <section className="gw-review gw-delivery-overview gw-scroll" aria-label="任务交付总览">
    <header className="gw-overview-head">
      <div className="gw-overview-title">
        <h2>{headline}</h2>
        {actions.openDeliveryHistory && <button type="button" className="gw-btn gw-btn-sm gw-end" onClick={actions.openDeliveryHistory}>
          <ArchiveRestore size={14} aria-hidden="true" />历史整理与恢复</button>}
      </div>
      <p role="status">{checking ? '正在逐个文件核对，结果可能还会变化…' : `Agent 在独立分支里完成的改动会列在这里，已逐个文件与 ${target} 比对。`}</p>
    </header>
    {sections.filter(section => groups[section.key].length).map(({ key, title, desc }) => {
      const rows = groups[key].map(item => row(item, key))
      return <section key={key} className={`gw-overview-group is-${key}`} aria-label={title}>
        <div className="gw-overview-title">
          <i aria-hidden="true" />
          <h3>{title}</h3><span>{groups[key].length}</span>
          {key === 'done' && canDismiss && !actions.openDeliveryHistory && <button type="button" className="gw-btn gw-btn-sm gw-end" disabled={disabled || !cleanable.length} onClick={() => void batchClean()}>
            <Trash2 size={13} aria-hidden="true" />清理 {cleanable.length} 份</button>}
        </div>
        <p>{desc}</p>
        {key === 'done' ? <details><summary>查看清单</summary><ul>{rows}</ul></details> : <ul>{rows}</ul>}
      </section>
    })}
  </section>
}
