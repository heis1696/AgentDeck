// 交付历史的只读清单与显式恢复。凭据只取自任务持久记录，不接受外部路径或引用。
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import type { DeliveryCleanup } from '../../shared/delivery-archive'
import type { GitUiErrorCode, GitUiResult } from '../../shared/git-ui'
import type { DeliveryRecoveryItem, HistoryReason } from '../../shared/git-ui/types-history'
import type { Task } from '../../shared/types'
import { sameWorktreePath } from '../git/paths'
import { message, OID } from './delivery'
import { restoreDelivery, verifyDelivery } from './delivery-archive'
import type { HistoryDeps, ListRecoveries, RestoreHistory } from './history-contract'

const STATUSES: readonly string[] = ['pinned', 'pooled', 'removed', 'retained', 'failed', 'archived']
const VERSION = /^[0-9a-f]{64}$/

type Row = Partial<DeliveryCleanup>

function isObject(value: unknown): value is object {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 只用于归属比较。目录已不存在时退回字面路径。 */
async function samePlace(candidate: unknown, root: string) {
  if (typeof candidate !== 'string' || !candidate) return false
  return sameWorktreePath(await realpath(candidate).catch(() => candidate), root)
}

function rowsOf(task: Task): unknown[] {
  const rows: unknown = task.deliveryCleanup
  if (rows === undefined || rows === null) return []
  return Array.isArray(rows) ? rows : [rows]
}

/** 版本绑定仓库、任务和这一条记录的全部字段，记录任何变化都会使旧版本失效。 */
function versionOf(root: string, taskId: string, row: DeliveryCleanup) {
  const a = row.archive!
  return createHash('sha256').update(JSON.stringify([
    'agentdeck-recovery', root, taskId,
    row.branch, row.repoDir, row.generationId, row.poolLeaseId, row.runId, row.status, row.reason, row.updatedAt,
    a.ref, a.branch, a.baseSha, a.sourceSha, a.snapshotSha, a.indexTreeSha, a.rawTreeSha, a.dirty, a.createdAt
  ])).digest('hex')
}

/** 返回不可恢复的原因。通过后 row 可按完整记录使用。 */
async function distrust(root: string, task: Task, row: Row, tasks: readonly Task[]):
  Promise<{ reason: HistoryReason; detail: string } | undefined> {
  if (typeof row.branch !== 'string' || !row.branch.startsWith('agentdeck/') || !STATUSES.includes(row.status!)
    || !Number.isFinite(row.updatedAt)) return { reason: 'unknown', detail: '交付记录损坏或字段缺失' }
  const archive: unknown = row.archive
  if (archive === undefined) return { reason: 'incomplete', detail: '该记录没有独立恢复归档' }
  if (!isObject(archive)) return { reason: 'archive', detail: '恢复凭据损坏' }
  const { ref, branch, sourceSha } = row.archive!
  if (typeof ref !== 'string' || typeof sourceSha !== 'string' || !OID.test(sourceSha) || branch !== row.branch) {
    return { reason: 'archive', detail: '恢复凭据损坏，或与记录的分支不一致' }
  }
  if (task.worktree?.repoDir && !await samePlace(task.worktree.repoDir, root)) {
    return { reason: 'ownership', detail: '记录恢复凭据的任务已离开当前仓库' }
  }
  if (tasks.some(other => other.id !== task.id
    && rowsOf(other).some(entry => (entry as Row | null)?.archive?.ref === ref))) {
    return { reason: 'ownership', detail: '多个任务声明了同一份恢复凭据，无法确认归属' }
  }
}

function classify(row: Row): HistoryReason | undefined {
  const text = typeof row.reason === 'string' ? row.reason : ''
  if (row.status === 'pinned') return 'incomplete'
  if (row.status !== 'retained' && row.status !== 'failed' && !text) return
  if (/归属|换代|所有者|权限/.test(text)) return 'ownership'
  if (/其他任务|依赖|仍持有|仍用于/.test(text)) return 'dependency'
  if (/占用|运行|会话|重试|在用|EBUSY|EPERM/i.test(text)) return 'busy'
  if (/未提交|脏|改动/.test(text)) return 'uncommitted'
  if (/归档|恢复凭据|恢复引用/.test(text)) return 'archive'
  if (/保护|保留|人工/.test(text)) return 'protected'
  return row.status === 'failed' ? 'cleanup' : 'unknown'
}

/** 无法读出记录归属时，只有任务本身指向当前仓库才展示这条损坏记录。 */
async function taskInRepo(task: Task, root: string) {
  return await samePlace(task.worktree?.repoDir, root) || await samePlace(task.workdir, root)
}

export const listRecoveries: ListRecoveries = async (deps, repoDir) => {
  const root = await realpath(repoDir)
  const tasks = deps.store.list()
  const items: DeliveryRecoveryItem[] = []
  for (const task of tasks) {
    const seen = new Set<string>()
    for (const entry of rowsOf(task)) {
      const row: Row = isObject(entry) ? entry as Row : {}
      const item: DeliveryRecoveryItem = {
        taskId: task.id,
        title: typeof task.title === 'string' ? task.title : task.id,
        branch: typeof row.branch === 'string' ? row.branch : '',
        status: STATUSES.includes(row.status!) ? row.status! : 'failed',
        updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt! : 0
      }
      try {
        const readable = typeof row.repoDir === 'string' && !!row.repoDir
        if (!(readable ? await samePlace(row.repoDir, root) : await taskInRepo(task, root))) continue
        const problem = readable ? await distrust(root, task, row, tasks)
          : { reason: 'unknown' as const, detail: '交付记录损坏，缺少所属仓库' }
        const recorded = typeof row.reason === 'string' && row.reason ? row.reason : undefined
        if (problem) {
          Object.assign(item, {
            reason: problem.reason === 'incomplete' ? classify(row) ?? problem.reason : problem.reason,
            detail: recorded ? `${problem.detail}。${recorded}` : problem.detail
          })
        } else {
          const record = row as DeliveryCleanup
          const version = versionOf(root, task.id, record)
          if (seen.has(version)) continue
          seen.add(version)
          Object.assign(item, { reason: classify(record), detail: recorded })
          await verifyDelivery(root, record.archive!)
          Object.assign(item, { version, snapshotSha: record.archive!.snapshotSha, dirty: record.archive!.dirty })
        }
      } catch (error) {
        Object.assign(item, { reason: 'archive', detail: message(error) })
      }
      items.push(item)
    }
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt)
}

function refuse(code: GitUiErrorCode, error: string) {
  return { ok: false as const, code, error }
}

/** 从 store 重新定位版本对应的唯一记录，并复验归属与占用。 */
async function locate(deps: HistoryDeps, root: string, taskId: string, version: string, token?: string):
  Promise<{ ok: true; task: Task; row: DeliveryCleanup } | ReturnType<typeof refuse>> {
  const task = deps.store.get(taskId)
  if (!task) return refuse('not-found', '任务不存在，无法定位恢复记录')
  let row: DeliveryCleanup | undefined
  for (const entry of rowsOf(task)) {
    if (!isObject(entry)) continue
    const candidate = entry as DeliveryCleanup
    if (isObject(candidate.archive) && await samePlace(candidate.repoDir, root)
      && versionOf(root, task.id, candidate) === version) { row = candidate; break }
  }
  if (!row) return refuse('stale-ref', '恢复记录已变化或不属于当前仓库，请刷新后重试')
  const problem = await distrust(root, task, row, deps.store.list())
  if (problem) return refuse('stale-ref', problem.detail)
  if (task.status === 'running' || task.status === 'queued' || deps.runner.hasPendingRetry(task.id)
    || (task.gitOperation && task.gitOperation.token !== token)) {
    return refuse('locked-by-task', '任务正在运行、等待重试或被其他 Git 操作占用，请结束后重试')
  }
  return { ok: true, task, row }
}

export const restoreHistory: RestoreHistory = async (deps, repoDir, input): Promise<GitUiResult<{ path: string }>> => {
  if (input?.confirmed !== true) return refuse('bad-request', '恢复需要明确确认')
  const { taskId, version } = input
  if (typeof taskId !== 'string' || !taskId || typeof version !== 'string' || !VERSION.test(version)) {
    return refuse('bad-request', '任务或恢复版本无效')
  }
  try {
    const root = await realpath(repoDir)
    const found = await locate(deps, root, taskId, version)
    if (!found.ok) return found
    const { status, runId, workVersion, workdir, attempt, executionOwner } = found.task
    const claim = deps.store.claimGitOperation([{
      id: taskId, expected: { status, runId, workVersion, workdir, attempt, executionOwner }
    }])
    if (!claim) return refuse('locked-by-task', '无法取得任务操作租约，任务可能已变化或正在使用')
    try {
      const held = await locate(deps, root, taskId, version, claim.token)
      if (!held.ok) return held
      await verifyDelivery(root, held.row.archive!)
      // 校验是异步的，落盘前再确认记录和租约仍是同一份。
      const latest = await locate(deps, root, taskId, version, claim.token)
      if (!latest.ok) return latest
      if (deps.store.get(taskId)?.gitOperation?.token !== claim.token) return refuse('stale-ref', '任务操作租约已失效')
      return { ok: true, data: await restoreDelivery(root, latest.row.archive!) }
    } finally {
      try { deps.store.releaseGitOperation(claim) } catch (error) {
        // store 会自行重试释放，不能因此丢掉已经恢复出的目录路径。
        console.warn('[history-recovery] 任务操作租约释放失败', error)
      }
    }
  } catch (error) {
    return refuse('git-failed', message(error))
  }
}
