// MCP 派单：异步建单 + 快答窗口。
import type { Task } from '../../../shared/types'
import type { DelegateCall } from '../../collab-types'
import type { ChildSpawner } from '../../execution/child-spawner'
import { computeSpawnMutexKey } from '../../execution/child-spawner'
import type { DelegateLedger } from '../../execution/delegate-ledger'
import { raceDispatchAck } from '../../execution/dispatch-ack'
import { runIdentity, type RunClaim } from '../../execution/identity'
import type { MonitorManager } from '../../execution/monitor'
import type { McpRunBinding } from '../../mcp-delegation-server'
import type { TaskExpectation } from '../../store'
import type { DispatchRecovery } from '../dispatch-recovery'
import type { McpBindingContext } from './context'

export interface DispatchPorts {
  readonly dispatchRecovery: Pick<DispatchRecovery, 'ensureRecoveryAdoptedForRun'>
  readonly delegateLedger: Pick<DelegateLedger, 'trackPendingExternalSpawn' | 'consumeDelegateRejectionByKey'>
  readonly childSpawner: Pick<ChildSpawner, 'peekAcceptSnapshot'>
  readonly monitorManager: MonitorManager
  isCurrentRun(claim: RunClaim): boolean
  note(taskId: string, text: string, expected?: TaskExpectation): void
  spawnDelegateChild(taskId: string, call: DelegateCall, expectedRunId?: string): Promise<Task | null>
  recordDelegateRejection(
    taskId: string,
    reason: string,
    dispatch?: { to: string; prompt: string },
    origin?: { runId?: string; expected?: TaskExpectation }
  ): void
  registerExternalSpawn(
    taskId: string,
    call: DelegateCall,
    child: Task,
    expected: TaskExpectation,
    opts?: { alreadyDeliveredAdopted?: boolean }
  ): { child: Task; worker: string; deduplicated: boolean } | null
}

export function createDispatchHandlers(ctx: McpBindingContext, ports: DispatchPorts): Pick<McpRunBinding, 'dispatchWorker'> {
  const { taskId, claim, expected } = ctx
  return {
    dispatchWorker: async (call) => {
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
      // 建单（worktree 建树 + 领队基线回放）耗时与大仓规模成正比，冷建树可达数分钟：工具调用同步
      // 等它必撞 MCP 客户端超时——领队误判失败收场，子单建出来时领队已不归属而被撤销。故建单照常
      // 启动并登记为在途（回合末收编会等它），但只等一个快答窗口：超窗先回「已受理·建单中」。
      const mutexKey = computeSpawnMutexKey(taskId, call, claim.runId)
      const settled: Promise<{ child: Task; worker: string; deduplicated: boolean } | null> = ports.spawnDelegateChild(taskId, call, claim.runId)
        .catch((error): Task | null => {
          // 建单通道异常具名拒单：快答窗口内由工具结果原样带回，超窗后由回合末回灌；
          // P-2 #7：携带发起时的 runId 与原执行身份，失权即丢弃不污染新 Run；
          // §5.5.0 21b：recordDelegateRejection 隔离异常，防止 .catch 自身二次抛出未捕获拒绝。
          const msg = error instanceof Error ? error.message : String(error)
          const originRunId = claim.runId
          const originIdentity = runIdentity(claim)
          try {
            if (!ports.isCurrentRun(claim)) {
              ports.note(taskId, `⚠ 丢弃已失权运行（${originRunId}）迟到的建单异常拒单（to="${call.to}"：${msg}）`, originIdentity)
              return null
            }
            ports.recordDelegateRejection(
              taskId,
              `to="${call.to}"：建单异常（${msg}），本单未执行`,
              { to: call.to, prompt: call.prompt },
              { runId: originRunId, expected }
            )
          } catch (rejectErr) {
            console.warn('[TaskRunner] Failed to record delegate rejection after spawn error', taskId, rejectErr)
          }
          return null
        })
        .then((child) => {
          if (!child) return null
          const snap = ports.childSpawner.peekAcceptSnapshot(mutexKey)
          return ports.registerExternalSpawn(taskId, call, child, expected, {
            alreadyDeliveredAdopted: snap?.adopted === true && snap?.alreadyDelivered === true
          })
        })
      ports.delegateLedger.trackPendingExternalSpawn(taskId, settled)
      const spawned = await raceDispatchAck(settled, undefined, {
        manager: ports.monitorManager,
        identity: { taskId, runId: claim.runId },
        targetId: `dispatch:${call.to}`
      })
      const snap = ports.childSpawner.peekAcceptSnapshot(mutexKey)
      if (spawned === undefined) {
        ports.note(taskId, `⚡ 已受理：${call.to} ← ${call.prompt.slice(0, 50).replace(/\n/g, ' ')}${call.prompt.length > 50 ? '…' : ''}（隔离工作树建立中，大仓可能需要数分钟；建单后自动入队，结果照常回灌）`, expected)
        return {
          ok: true,
          pending: true,
          worker: call.to,
          status: 'preparing',
          isolatedWorktree: true,
          ...(snap?.dispatchId ? { dispatchId: snap.dispatchId } : {}),
          ...(snap?.adopted ? { adopted: true as const } : {}),
          ...(snap?.warnings?.length ? { warnings: snap.warnings } : {})
        }
      }
      if (spawned) {
        const resolvedDispatchId = snap?.dispatchId ?? (spawned.child.dispatchId?.trim() || undefined)
        const dedup = Boolean(spawned.deduplicated || snap?.deduplicated)
        return {
          ok: true,
          childId: spawned.child.id,
          worker: spawned.worker,
          status: spawned.child.status,
          isolatedWorktree: !!spawned.child.worktree,
          ...(dedup ? { deduplicated: true } : {}),
          ...(resolvedDispatchId ? { dispatchId: resolvedDispatchId } : {}),
          ...(snap?.adopted ? { adopted: true as const } : {}),
          ...(snap?.warnings?.length ? { warnings: snap.warnings } : {})
        }
      }
      const key = `${call.to}\n${call.prompt}`
      const consumed = ports.delegateLedger.consumeDelegateRejectionByKey(taskId, claim.runId, key)
      return { ok: false, error: consumed ?? '派单被护栏拒绝（未建单）' }
    }
  }
}
