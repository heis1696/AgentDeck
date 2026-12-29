import type { IssueStore } from './issue-store'
import type { IssueUpdate } from '../shared/contracts'

let revision = 0

/** Runner 投影与用户编辑共享一个顺序。投影文件暂不可读时仍能发出任务派生的 Issue。 */
export function issueUpdateMeta(store: IssueStore, id: string): Pick<IssueUpdate, 'revision' | 'commentsVersion'> {
  const order = ++revision
  try {
    return { revision: order, commentsVersion: store.commentsVersion?.(id) }
  } catch {
    return { revision: order }
  }
}
