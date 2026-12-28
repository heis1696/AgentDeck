// 并行派单的写入范围预约：建树前登记，与在途建单、已派子单和领队声明比对，只预警不拒单。
import type { Task } from '../../shared/types'
import { areWriteScopesEqual, findWriteScopeOverlaps, normalizeWriteScope, WRITE_SCOPE_MAX_ITEMS } from '../../shared/write-scope'
import type { ReserveWriteScopeInput } from '../execution/child-spawner'
import type { TaskStore } from '../store'

interface Reservation {
  reservationKey: string
  dispatchId?: string
  runId: string
  batchId?: string
  to: string
  scope: string[]
}

export interface WriteScopePorts {
  store: Pick<TaskStore, 'get' | 'list'>
  batchIdFor(leaderTaskId: string, runId: string): string
}

export class WriteScopeReservations {
  /** 领队任务 → 预约键 → 预约；建单落定（成功、失败、中止）即释放 */
  readonly reservations = new Map<string, Map<string, Reservation>>()
  /** 批次 → 领队声明的写入范围 */
  readonly leaderScopes = new Map<string, { taskId: string; runId: string; scope: string[] }>()

  constructor(private readonly ports: WriteScopePorts) {}

  /** P-2 C v1 写入范围同步预约：在建树前同一同步栈内登记并比对内存预约、在途账单与本批领队声明；命中只预警，绝不拒单 */
  reserve(input: ReserveWriteScopeInput): string[] {
    const platform = process.platform
    const scope = normalizeWriteScope(input.scope, { platform, maxItems: WRITE_SCOPE_MAX_ITEMS }).entries
    const leaderScopeInput = input.leaderScope?.length
      ? normalizeWriteScope(input.leaderScope, { platform, maxItems: WRITE_SCOPE_MAX_ITEMS }).entries
      : []
    const batchId = input.batchId?.trim() || (input.runId ? this.ports.batchIdFor(input.leaderTaskId, input.runId) : undefined)
    const warnings: string[] = []
    const formatScopeSample = (entries: readonly string[], maxSamples = 3): string => {
      const shown = entries.slice(0, maxSamples).join('、')
      return entries.length > maxSamples ? `${shown} 等 ${entries.length} 项` : shown
    }
    const formatOverlapSample = (overlaps: ReadonlyArray<{ left: string; right: string }>, maxSamples = 3): string => {
      const shown = overlaps.slice(0, maxSamples).map((pair) => (pair.left === pair.right ? pair.left : `${pair.left} ↔ ${pair.right}`)).join('、')
      return overlaps.length > maxSamples ? `${shown} 等 ${overlaps.length} 处` : shown
    }

    const existingBatchLeader = batchId ? this.leaderScopes.get(batchId) : undefined
    let boundLeaderScope: string[] | undefined = existingBatchLeader?.scope
    if (leaderScopeInput.length > 0) {
      if (!existingBatchLeader) {
        boundLeaderScope = [...leaderScopeInput]
        if (batchId) {
          this.leaderScopes.set(batchId, {
            taskId: input.leaderTaskId,
            runId: input.runId,
            scope: boundLeaderScope
          })
        }
      } else if (!areWriteScopesEqual(existingBatchLeader.scope, leaderScopeInput, platform)) {
        warnings.push(`范围预警：本批领队范围已绑定（${formatScopeSample(existingBatchLeader.scope)}），本次声明（${formatScopeSample(leaderScopeInput)}）不一致，沿用首次声明。`)
      }
    }

    if (scope.length === 0) return warnings

    const taskReservations = this.reservations.get(input.leaderTaskId)
    const reservedDispatchIds = new Set<string>()
    if (taskReservations) {
      for (const existing of taskReservations.values()) {
        if (existing.reservationKey === input.reservationKey) continue
        if (input.dispatchId && existing.dispatchId === input.dispatchId) continue
        if (existing.dispatchId) reservedDispatchIds.add(existing.dispatchId)
        const overlaps = findWriteScopeOverlaps(scope, existing.scope, platform)
        if (overlaps.length > 0) {
          const label = existing.dispatchId ? `${existing.to}（${existing.dispatchId}）` : existing.to
          warnings.push(`范围预警：与在途建单 ${label} 的写入范围重叠（${formatOverlapSample(overlaps)}）。`)
        }
      }
    }

    const leaderTask = this.ports.store.get(input.leaderTaskId)
    const ledgerRecords = leaderTask?.dispatchLedger?.records ?? []
    let childrenByDispatchId: Map<string, Task> | null = null
    for (const rec of ledgerRecords) {
      if (!rec.writeScope?.length) continue
      if (input.dispatchId && rec.dispatchId === input.dispatchId) continue
      if (reservedDispatchIds.has(rec.dispatchId)) continue
      if (rec.state === 'build_failed' || rec.state === 'abandoned') continue
      let child: Task | undefined
      if (rec.childTaskId) {
        child = this.ports.store.get(rec.childTaskId)
      } else if (rec.state === 'accepted') {
        if (!childrenByDispatchId) {
          childrenByDispatchId = new Map()
          for (const candidate of this.ports.store.list()) {
            if (candidate.parentTaskId === input.leaderTaskId && candidate.dispatchId) {
              childrenByDispatchId.set(candidate.dispatchId, candidate)
            }
          }
        }
        child = childrenByDispatchId.get(rec.dispatchId)
      }
      if (!child || (child.status !== 'queued' && child.status !== 'running')) continue
      const overlaps = findWriteScopeOverlaps(scope, rec.writeScope, platform)
      if (overlaps.length > 0) {
        const statusLabel = child.status === 'running' ? '运行中' : '排队中'
        warnings.push(`范围预警：与${statusLabel}子单 ${rec.to}（${child.id}）的写入范围重叠（${formatOverlapSample(overlaps)}）。`)
      }
    }

    if (boundLeaderScope && boundLeaderScope.length > 0) {
      const leaderOverlaps = findWriteScopeOverlaps(scope, boundLeaderScope, platform)
      if (leaderOverlaps.length > 0) {
        warnings.push(`范围预警：与本批领队写入范围重叠（${formatOverlapSample(leaderOverlaps)}）。`)
      }
    } else {
      warnings.push('范围预警：未声明领队范围，未检测与领队的重叠。')
    }

    let map = this.reservations.get(input.leaderTaskId)
    if (!map) {
      map = new Map()
      this.reservations.set(input.leaderTaskId, map)
    }
    map.set(input.reservationKey, {
      reservationKey: input.reservationKey,
      ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
      runId: input.runId,
      ...(batchId ? { batchId } : {}),
      to: input.to,
      scope: [...scope]
    })
    return warnings
  }
  /** P-2 C v1 释放内存写入范围预约（建单失败/中止/抛错，或 linked 后移交账中记录承担） */
  release(input: { leaderTaskId: string; reservationKey: string }): void {
    const map = this.reservations.get(input.leaderTaskId)
    if (!map) return
    map.delete(input.reservationKey)
    if (map.size === 0) this.reservations.delete(input.leaderTaskId)
  }

  endRun(taskId: string, runId: string): void {
    for (const [batchId, entry] of this.leaderScopes) {
      if (entry.taskId === taskId && entry.runId === runId) this.leaderScopes.delete(batchId)
    }
    const reservations = this.reservations.get(taskId)
    if (!reservations) return
    for (const [key, entry] of reservations) if (entry.runId === runId) reservations.delete(key)
    if (reservations.size === 0) this.reservations.delete(taskId)
  }

  forget(taskId: string): void {
    this.reservations.delete(taskId)
    for (const [batchId, entry] of this.leaderScopes) if (entry.taskId === taskId) this.leaderScopes.delete(batchId)
  }

  clear(): void {
    this.reservations.clear()
    this.leaderScopes.clear()
  }
}
