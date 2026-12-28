import { createHash } from 'node:crypto'
import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import type { RelayCommand, RelayMessage, RelayReceipt } from '../../shared/relay-live'
import type { IpcResult } from '../../shared/contracts'
import { MAX_PENDING_FOLLOWUPS, type Task } from '../../shared/types'
import type { TaskStore, TaskTransaction } from '../store'
import type { TaskRunner } from '../runner'
import { relayEligible } from '../relay-archive'
import { relayBrief } from '../relay-brief'
import { transferSource } from '../transfer-state'
import { actionsInLineage, verifyRelayAttempt } from '../relay-actions'
import { relayHold, awaitingVerification, matchesTarget, pendingGuidance, relayTarget } from '../relay-gate'

type Runner = Pick<TaskRunner, 'pushTask' | 'cancel' | 'followUp' | 'hasPendingRetry' | 'pumpScheduler'>
type Prepared = { error: string } | { duplicate: true } | { tasks: Task[]; changed?: string; resume?: boolean; queued?: boolean }
const fail = (error: string) => ({ error })

function teamOf(all: Task[], root: Task) {
  const team = [root]
  const ids = new Set([root.id])
  for (const parent of team) {
    for (const task of all) {
      if (task.parentTaskId !== parent.id || ids.has(task.id) || task.deliveryHandoff) continue
      const owner = effectiveDelegateOwner(task)
      if (owner && owner !== parent.runId) continue
      ids.add(task.id)
      team.push(task)
    }
  }
  return team
}

function prepare(tx: TaskTransaction, cmd: RelayCommand, runner: Runner): Prepared {
  const all = tx.list()
  const root = tx.get(cmd.taskId)
  if (!root || !relayEligible(root)) return fail('当前任务不支持施工控制')
  const commandKey = createHash('sha256').update(JSON.stringify(cmd)).digest('hex')
  let messages = root.relayMessages ?? []
  const prior = messages.find(m => m.id === cmd.id)
  if (prior) return prior.commandKey === commandKey && prior.taskId === cmd.taskId ? { duplicate: true } : fail('指令编号已被占用')
  if (root.deliveryTransferToTaskId || transferSource(all, root, root.issueId!)?.id !== root.id ||
    !matchesTarget(root, cmd) || (root.relayProgress?.requirementVersion ?? 1) !== cmd.requirementVersion) {
    return fail('执行、负责人或需求已变化，请核对最新任务后再操作')
  }
  const at = Date.now()
  const entry: RelayMessage = { ...relayTarget(root), commandKey, id: cmd.id, at,
    action: cmd.action, requirementVersion: cmd.requirementVersion, receipts: [] }
  let tasks: Task[] = []
  let changed: string | undefined
  const patch: Partial<Task> = {}
  const stopping = messages.some(m => m.receipts.some(r => r.state === 'stopping'))
  switch (cmd.action) {
    case 'guide': {
      if (cmd.review) {
        const archive = tx.relayArchive?.(root.id)
        const target = cmd.targets?.[0]
        const hold = relayHold(all, root.id)
        if (hold) return fail(hold)
        if (!archive || !target || cmd.targets?.length !== 1 || !matchesTarget(root, target) || !cmd.content ||
          archive.progress.planVersion !== cmd.review.planVersion || archive.progress.requirementVersion !== cmd.requirementVersion ||
          !archive.snapshot.stages.some(s => s.stageTaskId === cmd.review!.stageTaskId) ||
          (root.workVersion ?? null) !== cmd.review.workVersion) return fail('施工现场已变化，请重新预览')
        if (root.pendingQuestion?.status === 'pending' || root.parked || root.gitOperation ||
          root.relayControl === 'stop' || archive.progress.state === 'paused') return fail('请先处理主任务的暂停、待答或未决操作')
        // A finished turn has no live recipient. Use the normal durable user queue
        // and let its delivery path record the revision exactly once.
        if (root.status === 'done' || root.status === 'queued') {
          const queue = root.pendingFollowUps ?? []
          const previous = queue.find(item => item.id === cmd.id)
          if (previous) return previous.content === cmd.content ? { duplicate: true } : fail('消息编号已占用')
          if (queue.length >= MAX_PENDING_FOLLOWUPS) return fail('待发送队列已满')
          if (!tx.update(root.id, { pendingFollowUps: [...queue, { id: cmd.id, createdAt: at, content: cmd.content }] })) {
            throw new Error('保存施工指令失败')
          }
          return { tasks: [], queued: true }
        }
      }
      if (root.status !== 'running' || root.relayControl === 'pause' || root.relayControl === 'stop' || stopping) return fail('当前运行不能接收指导')
      if (pendingGuidance(root)) return fail('请先处理或撤回尚未送达的指导')
      for (const target of cmd.targets ?? []) {
        const t = tx.get(target.taskId)
        if (!t || t.status !== 'running' || !t.runId || !matchesTarget(t, target) || (t.id !== root.id &&
          (t.parentTaskId !== root.id || effectiveDelegateOwner(t) !== root.runId || t.investigation || t.consult || t.council || t.suppressIssue || t.deliveryHandoff))) {
          return fail('指导对象已变化，请重新选择')
        }
        entry.receipts.push({ ...target, at, state: 'queued', detail: t.delegationTransport === 'mcp'
          ? '等待接收方确认或下一安全执行点' : '后端不支持即时插入，等待回合边界' })
      }
      if (!entry.receipts.length || !cmd.content) return fail('缺少指导内容或对象')
      entry.content = cmd.content
      // Store the original instruction exactly once. Delivery callbacks are system events.
      if (!tx.appendEvent(root.id, { kind: 'user', text: cmd.content, ts: at, execution: { runId: root.runId! },
        data: { relayOrigin: 'user', relayMessageId: cmd.id } })) return fail('保存指导失败')
      if (root.relayProgress) entry.requirementVersion++
      patch.relayIntent = undefined
      break
    }
    case 'withdraw': {
      const target = messages.find(m => m.id === cmd.referenceId && m.action === 'guide')
      if (target?.receipts.some(r => r.state === 'sending' && tx.get(r.taskId)?.status === 'running')) return fail('正在发送，请等待本轮回执')
      if (!target || !target.receipts.some(r => !['delivered', 'withdrawn'].includes(r.state))) return fail('指导已经送达或撤回')
      messages = messages.map(m => m !== target ? m : { ...m, receipts: m.receipts.map(r =>
        r.state === 'delivered' ? r : { ...r, state: 'withdrawn' as const, at, detail: '用户撤回待送达指导' }) })
      entry.content = '撤回未送达指导 ' + target.id
      tx.appendEvent(root.id, { kind: 'user', ts: at, text: entry.content, data: { relayOrigin: 'user', relayMessageId: cmd.id } })
      break
    }
    case 'verify': {
      const action = actionsInLineage(all, root.id).actions.find(a => a.id === cmd.referenceId)
      if (!action || !cmd.outcome || (action.state === 'inflight' && tx.get(action.taskId)?.status === 'running')) return fail('操作仍在执行或记录已变化')
      const updated = verifyRelayAttempt(tx, root.id, action.id, { outcome: cmd.outcome, receipt: 'user:' + cmd.id })
      if (!updated) return fail('结果已变化或操作尚未终止，未更新回执')
      entry.content = action.kind + ' ' + action.id + (cmd.outcome === 'confirmed' ? ' 已核实成功' : ' 已核实未执行')
      changed = action.taskId
      break
    }
    case 'resume': {
      if (root.relayGuard?.fingerprint === 'damaged') return fail(root.relayGuard.reason)
      if (root.relayControl === 'stop' || !(root.relayControl === 'pause' || root.relayProgress?.state === 'paused')) return fail('当前没有可恢复的暂停断点')
      if (stopping || teamOf(all, root).some(t => t.status === 'running') || awaitingVerification(all, root.id) || pendingGuidance(root)) return fail('请先核对仍在运行的任务、指导与外部回执')
      if ([...messages].reverse().find(m => m.action === 'pause')?.receipts.some(r => r.state === 'failed')) return fail('上次停止未确认，请先核实现场')
      patch.relayControl = 'resume'
      patch.relayGuard = undefined
      patch.relayConclusion = undefined
      if (root.status === 'queued' && root.parked && root.pendingQuestion?.status !== 'pending') {
        patch.parked = undefined
        patch.manualStartConfirmedAt = at
      }
      break
    }
    default: {
      if (stopping) return fail('正在确认停止结果，请稍后重试')
      if (cmd.action === 'pause' && (root.relayControl === 'stop' || !root.relayProgress)) return fail('当前施工不可暂停')
      patch.relayControl = cmd.action === 'pause' ? 'pause' : 'stop'
      patch.relayIntent = undefined
      tasks = teamOf(all, root).filter(t => t.status === 'running' || t.status === 'queued' || runner.hasPendingRetry(t.id))
      entry.receipts = tasks.map(t => ({ ...relayTarget(t), at, state: 'stopping' }))
    }
  }
  if (!tx.update(root.id, { ...patch, relayMessages: [...messages, entry] })) throw new Error('施工控制写入失败')
  return { tasks, changed, resume: cmd.action === 'resume' }
}

export async function runRelayCommand(store: TaskStore, runner: Runner, cmd: RelayCommand,
  drain: (id: string) => void): Promise<IpcResult> {
  const result = store.transaction(tx => prepare(tx, cmd, runner))
  if ('error' in result) return { ok: false, error: result.error }
  if ('duplicate' in result) return { ok: true }
  const id = cmd.taskId
  runner.pushTask(id)
  if (result.queued) {
    drain(id)
    return { ok: true, warning: '已进入主任务待发送队列，请查看送达状态' }
  }
  if (result.changed && result.changed !== id) runner.pushTask(result.changed)
  // The durable fence precedes all asynchronous cleanup. Never cancel by ID alone.
  const failures: string[] = []
  await Promise.all(result.tasks.map(async t => {
    let detail = ''
    if (cmd.action === 'pause' && t.status === 'queued') {
      detail = '已冻结排队，保留原启动意图'
    } else {
      try {
        const stopped = await runner.cancel(t.id, {
          reason: cmd.action === 'pause' ? '暂停施工' : '停止施工',
          preserveProviderSession: cmd.action === 'pause', releaseCause: 'user-stop',
          transferExpected: { status: t.status, runId: t.runId, executionOwner: t.executionOwner }
        })
        if (!stopped.ok || stopped.warning) detail = stopped.warning || stopped.error || '停止未确认'
      } catch (err) { detail = String(err) }
    }
    const failed = !!detail && !(cmd.action === 'pause' && t.status === 'queued')
    if (failed) failures.push(t.id + ' ' + detail)
    store.transaction(tx => {
      const current = tx.get(id)
      if (!current?.relayMessages) return
      const receipts = (r: RelayReceipt): RelayReceipt => r.state !== 'stopping' || !matchesTarget(t, r) ? r :
        { ...r, state: failed ? 'failed' : 'stopped', at: Date.now(), detail: detail || '已停止' }
      tx.update(id, { relayMessages: current.relayMessages.map(m => m.id === cmd.id ? { ...m, receipts: m.receipts.map(receipts) } : m) })
    })
    runner.pushTask(id)
  }))
  if (failures.length) return { ok: true, warning: '已拦截新执行，以下停止尚未确认 ' + failures.join('，') }
  const current = store.get(id)
  if (result.resume && current && matchesTarget(current, cmd) && current.relayControl === 'resume') {
    if (current.pendingQuestion?.status === 'pending') return { ok: true, warning: '已解除暂停，请先回答原问题' }
    if (current.status !== 'queued') {
      const archive = store.relayArchive(id)
      const prompt = '【恢复施工】先复核工作区、未决交付与审批，不重放外部动作。按最新用户要求从断点继续。'
        + (archive ? '\n' + relayBrief(archive, true) : '')
      if (!current.sessionId && current.status === 'cancelled' && !current.gitOperation) {
        const queued = store.updateIf(id, { status: 'cancelled', runId: current.runId, executionOwner: current.executionOwner },
          { status: 'queued', runId: undefined, executionOwner: undefined, startedAt: undefined, endedAt: undefined, error: undefined })
        if (!queued) return { ok: false, error: '恢复前运行已变化' }
        runner.pushTask(id)
        runner.pumpScheduler()
        return { ok: true, warning: '后端会话尚未建立，使用原任务和施工断点重新启动。' }
      }
      const resumed = await runner.followUp(id, prompt, { wait: false })
      if (!resumed.ok) {
        store.updateIf(id, { runId: current.runId, status: current.status }, { relayControl: 'pause' })
        runner.pushTask(id)
        return resumed
      }
    }
  }
  if (cmd.action === 'withdraw' || cmd.action === 'verify' || result.resume) {
    runner.pumpScheduler()
    drain(id)
  }
  return { ok: true }
}
