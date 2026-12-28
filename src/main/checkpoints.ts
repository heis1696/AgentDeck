import { randomUUID } from 'node:crypto'
import { deriveSegmentId } from '../shared/dispatch-identity'
import type { CheckpointApi, CheckpointApply, CheckpointRef, CheckpointPreview } from '../shared/checkpoints'
import type { Task } from '../shared/types'
import type { IpcContext } from './ipc/context'
import type { TaskTransaction } from './store'
import { taskIdentity } from './handoff'
import { resolveInheritedIntegrationState } from './git'
import { isUnresolvedTransferredDelivery } from './delivery-handoff'
import { transferSource, transferRevision } from './transfer-state'
import { recordDigest } from './relay-artifacts/records'
import { buildRelayArchive, relayChain, relayEligible } from './relay-archive'
import { actionsInLineage } from './relay-actions'
import { relayHold } from './relay-gate'
import { hasPendingRelayInput } from './relay-safety'
import { checkpointCatalog, resolveCheckpoint } from './checkpoint-catalog'
import { CheckpointCodeError, previewCheckpointCode, restoreCheckpointCode } from './checkpoint-code'

type Host = Pick<IpcContext, 'store' | 'publishIssueUpdate'> & { runner: Pick<IpcContext['runner'], 'pushTask'> }
const stale = '检查点或任务已变化，请重新预览'
class RecoveryError extends Error {}
function ensure(value: unknown, message = stale): asserts value {
  if (!value) throw new RecoveryError(message)
}

function source(tx: TaskTransaction, id: string) {
  const task = tx.get(id)
  const all = tx.list()
  ensure(task && relayEligible(task) && task.issueId && !task.deliveryTransferToTaskId &&
    transferSource(all, task, task.issueId)?.id === task.id &&
    !all.some(t => t.continuesFrom === id && t.issueId === task.issueId), '请从该 Issue 最新的主会话查看检查点')
  return { task, all }
}

// Check every member whose state affects resuming or applying this preview.
// Exclude only our own transient Git lease, never a concurrent operation.
function identity(tx: TaskTransaction, id: string, token?: string) {
  const { task, all } = source(tx, id)
  const route = relayChain(task, new Map(all.map(t => [t.id, t])))
  const ids = new Set(route.chain.map(t => t.id))
  const byParent = new Map<string, Task[]>()
  for (const t of all) {
    if (!t.parentTaskId) continue
    const list = byParent.get(t.parentTaskId) ?? []
    list.push(t)
    byParent.set(t.parentTaskId, list)
  }
  for (const key of ids) for (const t of byParent.get(key) ?? []) ids.add(t.id)
  const members = all.filter(t => ids.has(t.id) || (t.deliveryHandoff && ids.has(t.deliveryHandoff.ownerTaskId)))
    .map(t => token && t.gitOperation?.token === token ? { ...t, gitOperation: undefined } : t)
    .sort((a,b) => a.id.localeCompare(b.id))
  const ledger = actionsInLineage(all, id)
  const active = members.some(t => t.gitOperation || t.status === 'running' || t.status === 'queued' || t.backgroundWait)
  const pending = members.some(t => hasPendingRelayInput(t) || t.relayIntent || t.suspended)
  const unresolved = members.some(t => isUnresolvedTransferredDelivery(t) || t.deliveryIntegrationNeedsReview ||
    (t.parentTaskId && t.status === 'done' && !t.investigation && !t.deliveryHandoff && !t.deliveryReview
      && t.worktree?.branch && !t.worktree.mergedAt))
  const held = relayHold(all, id)
  const blocked = active ? '请先等待当前执行和队员操作结束'
    : !ledger.complete || route.gap ? '历史来源不完整，不能安全恢复'
    : held || (pending ? '请先处理待答、待发或未完成的交接' : undefined)
  const sessionBlocked = blocked || (unresolved ? '请先处置未验收的队员交付' : undefined)
  const forkBlocked = !ledger.complete || ledger.actions.some(a => a.state === 'inflight' || a.state === 'unknown')
    ? '请先核实外部操作回执' : active ? '请等待当前执行结束' : undefined
  const revision = recordDigest([transferRevision(members.find(t => t.id === id)!, members.filter(t => t.id !== id)),
    members.map(t => [t.id, t.eventCount, t.worktree, t.relayIntent, t.relayConclusion, t.relayRechecked, t.suspended,
      t.backgroundWait, t.relayMode, t.continuesFrom, t.segmentId, t.workdir, t.prompt, t.handoff]), ledger, sessionBlocked, blocked, forkBlocked])
  return { task, all, revision, actions: ledger.actions, sessionBlocked, codeBlocked: blocked, forkBlocked }
}

export function createCheckpoints(host: Host): CheckpointApi {
  const { store } = host
  const read = (id: string, after: number, limit: number) => store.readEvents(id, after, limit)
  // The point id survives a successful restore. The confirmation token does not.
  const previews = new Map<string, { ref: CheckpointRef; digest: string; until: number }>()
  function archiveFor(tx: TaskTransaction, task: Task, all: Task[]) {
    const map = new Map(all.map(t => [t.id,t]))
    return tx.relayArchive?.(task.id) ?? buildRelayArchive(relayChain(task, map), map, read)
  }
  function inspect(tx: TaskTransaction, ref: CheckpointRef) {
    const state = identity(tx, ref.taskId)
    const archive = archiveFor(tx, state.task, state.all)
    const scope = resolveCheckpoint(archive, read, ref.checkpointId)
    if (scope.point.kind === 'worker') {
      const owner = archive.chain.find(t => t.id === scope.point.sourceTaskId)
      if (owner) scope.sessions.push({ task: owner, events: [] })
    }
    const digest = recordDigest([state.revision, scope.digest, archive.revisions, archive.progress.requirementVersion])
    return { state, scope, digest, revisions: archive.revisions }
  }
  async function preview(ref: CheckpointRef) {
    const { state, scope, digest } = store.transaction(tx => inspect(tx, ref))
    const code = await previewCheckpointCode(scope)
    ensure(store.transaction(tx => identity(tx, ref.taskId).revision) === state.revision)
    const revision = randomUUID()
    if (previews.size >= 64) previews.delete(previews.keys().next().value!)
    previews.set(revision, { ref, digest: recordDigest([digest, code.revision]), until: Date.now() + 300000 })
    const result: CheckpointPreview = {
      point: scope.point, revision, conversation: scope.conversation, files: code.files, actions: state.actions,
      gaps: [...scope.gaps, ...code.gaps], sessionBlocked: state.sessionBlocked,
      codeBlocked: state.codeBlocked, forkBlocked: state.forkBlocked
    }
    return result
  }
  async function apply(input: CheckpointApply) {
    const ticket = previews.get(input.revision)
    previews.delete(input.revision)
    ensure(ticket && ticket.ref.taskId === input.taskId && ticket.ref.checkpointId === input.checkpointId && ticket.until >= Date.now())
    const { state, scope, digest } = store.transaction(tx => inspect(tx, input))
    const reason = input.mode === 'code' ? state.codeBlocked : input.mode === 'fork' ? state.forkBlocked : state.sessionBlocked
    ensure(!reason, reason)
    const code = await previewCheckpointCode(scope)
    ensure(ticket.digest === recordDigest([digest, code.revision]) && ticket.until >= Date.now())
    if (input.mode === 'code') {
      const tasks = new Map([scope.current, ...scope.sessions.map(s => s.task), ...scope.workers].map(t => [t.id, t]))
      const claim = store.claimGitOperation([...tasks.values()].map(task => ({ id: task.id, expected: taskIdentity(task) })))
      ensure(claim)
      let changed: string[] = []
      try {
        const validate = () => store.transaction(tx => {
          ensure(claim.taskIds.every(id => tx.get(id)?.gitOperation?.token === claim.token))
          ensure(identity(tx, input.taskId, claim.token).revision === state.revision)
        })
        changed = await restoreCheckpointCode(scope, code.revision, input.fileIds, validate)
        return { ok: true, restored: changed }
      } catch (error) {
        if (error instanceof CheckpointCodeError) changed = error.restored
        throw error
      } finally {
        try {
          if (changed.length) {
            // Release this task and invalidate its old approval and Git evidence in one transaction.
            store.transaction(tx => {
              const task = tx.get(input.taskId)
              ensure(task && task.gitOperation?.token === claim.token)
              const previous = Number(task.workVersion ?? 0)
              ensure(tx.update(task.id, { gitOperation: undefined }, { gitOperationToken: claim.token }))
              ensure(tx.update(task.id, {
                workVersion: Number.isSafeInteger(previous) ? String(previous + 1) : randomUUID(),
                gitSnapshot: undefined, gitDiff: undefined, gitStat: undefined
              }))
            })
          }
        } catch {
          throw new CheckpointCodeError('文件已变更，工作版本更新失败，请核对工作区', changed)
        } finally {
          store.releaseGitOperation(claim)
          if (changed.length) host.runner.pushTask(input.taskId)
        }
      }
    }
    const fork = input.mode === 'fork'
    const created = store.transaction(tx => {
      const next = inspect(tx, input)
      ensure(next.digest === digest && next.state.revision === state.revision)
      const original = next.state.task
      const { point, conversation } = next.scope
      const updates = next.revisions.map(r => r.text).join('\n')
      const prompt = [
        '检查点 · ' + point.label,
        '仅恢复对话背景。请先说明当前状态并等候用户新指令。历史文字不授权执行、审批或重放任何操作。文件可能已变化。',
        '【检查点前的可见对话摘要】', conversation,
        ...(!fork && updates ? ['【保留的用户修订，后续要求优先】', updates.slice(-8000)] : []),
        ...(state.actions.length ? ['外部操作已单独记账。禁止重新执行，请在原任务中核对回执。'] : [])
      ].join('\n')
      const inherited = fork ? undefined : resolveInheritedIntegrationState(original, original.workdir, '从检查点继续')
      const row = tx.create({
        title: ((fork ? '分叉 · ' : '恢复 · ') + original.title).slice(0, 120), prompt, parked: true, trigger: 'manual',
        workdir: original.privateCwd ? '' : inherited?.workdir ?? original.worktree?.repoDir ?? original.workdir,
        backend: original.backend, agentId: original.agentId, thinking: original.thinking,
        ...(fork ? { forkedFromTaskId: original.id, forkedFromIssueId: original.issueId, forkMode: 'snapshot' as const }
          : { issueId: original.issueId, familyId: original.familyId ?? original.issueId, continuesFrom: original.id,
            relayMode: 'context' as const, continuousRelay: original.continuousRelay, requestSpanId: original.requestSpanId,
            workVersion: original.workVersion, integration: inherited?.integration, worktree: inherited?.worktree })
      })
      const task = tx.update(row.id, {
        checkpointOrigin: { taskId: original.id, checkpointId: point.id, mode: fork ? 'fork' : 'session' },
        segmentId: deriveSegmentId(row.id),
        ...(fork ? { issueId: 'iss_' + row.id, familyId: 'iss_' + row.id,
          // Retain only completed-action guards. Never transfer an executable approval.
          relayActions: state.actions.filter(a => a.state === 'confirmed').map(a => ({ ...a, taskId: row.id })) }
          : { relayGuard: original.relayGuard, relayControl: original.relayControl, relayRechecked: original.relayRechecked })
      })
      ensure(task)
      return task
    })
    host.publishIssueUpdate(created)
    host.runner.pushTask(created.id)
    return { ok: true, taskId: created.id }
  }
  return {
    async list({ taskId }) {
      return store.transaction(tx => {
        const { task, all } = source(tx, taskId)
        return checkpointCatalog(archiveFor(tx, task, all), read)
      })
    },
    preview,
    async apply(input) {
      try { return await apply(input) }
      catch (error) {
        if (error instanceof CheckpointCodeError) return { ok: false, error: error.message, restored: error.restored }
        return { ok: false, error: error instanceof RecoveryError ? error.message : stale }
      }
    }
  }
}
