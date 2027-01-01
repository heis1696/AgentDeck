// MCP 追问既有子单：资格闸、重开工作树、续聊与失败回滚。
import { collabFollowUpError } from '../../team-collab/progress'
import { effectiveDelegateOwner } from '../../../shared/dispatch-identity'
import { needsArchivedSnapshot } from '../../../shared/delivery-archive'
import { extractProtocolAction, type ProtocolActionData, type Task, type TaskEvent, type ThinkingLevel, type ThinkingSource } from '../../../shared/types'
import type { AgentBackend } from '../../backends/types'
import type { AgentLike, DelegateCall } from '../../collab-types'
import type { DelegateLedger } from '../../execution/delegate-ledger'
import { raceDispatchAck } from '../../execution/dispatch-ack'
import { runIdentity, type RunClaim } from '../../execution/identity'
import type { MonitorManager } from '../../execution/monitor'
import type { WorktreeBuildMonitorEventMeta } from '../../execution/worktree-build-monitor'
import { branchHead, reopenWorktreeForBranch, sameWorktreePath } from '../../git'
import type { McpRunBinding } from '../../mcp-delegation-server'
import { buildChildFollowUpPrompt } from '../../prompts'
import type { TaskExpectation, TaskStore } from '../../store'
import { reclaimWithAudit, returnWorktree, type WorktreeSessionHost } from '../../worktree-return'
import { childSources, clearReviewSources, forgetReview } from '../../delivery-merge'
import type { RunBaseMergeTracker } from '../../merge-tracker'
import type { DispatchRecovery } from '../dispatch-recovery'
import type { McpBindingContext, McpHostContext } from './context'

/** 子单追问资格闸（MCP 追问工具、回灌报告「可追问」标注与 followableChildren 三处共用）：
 *  只讲可行动事实——终态要求、后端续聊能力、会话存活与工作分支元数据，领队据此改派或等待。 */
export function checkChildFollowUp(store: Pick<TaskStore, 'get'>, backends: ReadonlyMap<string, AgentBackend>, child: Task): { ok: boolean; reason?: string } {
  const collabError = collabFollowUpError(store, child)
  if (collabError) return { ok: false, reason: collabError }
  if (child.investigation || child.suppressIssue) return { ok: false, reason: '只读调查子单不支持追问' }
  if (child.borrow?.mode === 'readonly' && !child.delegateSourceRunId) return { ok: false, reason: '只读编外借调子单不支持追问' }
  if (child.status === 'cancelled') return { ok: false, reason: '已取消子单保留现场，不支持追问' }
  if (child.status !== 'done' && child.status !== 'failed') return { ok: false, reason: '子单尚未终态（仍在执行中），等结果回灌后再追问' }
  if (child.worktree && needsArchivedSnapshot(child, child.worktree.branch)) {
    return { ok: false, reason: '这份交付包含分支外的归档改动，请先从 Git 工作台恢复完整快照' }
  }
  const backend = backends.get(child.backend)
  if (!backend || backend.supportsResume !== true) return { ok: false, reason: `后端 ${child.backend} 不支持续聊，无法追问（可改派新单）` }
  if (!child.sessionId) return { ok: false, reason: '子单会话已丢失（如应用重启），无法续聊追问（可改派新单）' }
  if (child.worktree?.mergedIntoBranch) return { ok: false, reason: `子单改动已合入 ${child.worktree.mergedIntoBranch}（工作分支已归档），请改派新单基于最新代码继续` }
  if (child.worktree && !child.worktree.branch) return { ok: false, reason: '子单工作树缺少分支元数据，无法在原分支续聊追问' }
  return { ok: true }
}

export interface FollowUpPorts {
  readonly store: Pick<TaskStore, 'get' | 'updateIf' | 'claimGitOperation' | 'releaseGitOperation' | 'readEvents'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'ensureRecoveryAdoptedForRun'>
  readonly delegateLedger: Pick<DelegateLedger,
    'isSpawnsSuspended' | 'tryReserveFollowUp' | 'releaseFollowUpReservation' | 'recordExternalFollowUp' | 'trackPendingExternalSpawn' | 'consumeDelegateRejectionByKey'>
  readonly backends: ReadonlyMap<string, AgentBackend>
  readonly monitorManager: MonitorManager
  /** 回收重开工作树前释放后端会话 */
  readonly sessionHost: WorktreeSessionHost
  /** 本次运行的合入追踪（尚无则 undefined）：追问撤回旧结论时用它清掉按旧 SHA 自动重试的记录 */
  readonly mergeTracker?: () => RunBaseMergeTracker | undefined
  isCurrentRun(claim: RunClaim): boolean
  readonly getTeam: (() => AgentLike[]) | null
  note(taskId: string, text: string, expected?: TaskExpectation): void
  emitProtocolAction(taskId: string, action: ProtocolActionData, text: string, expected?: TaskExpectation): void
  emitHostMonitorEvent(taskId: string, event: Omit<TaskEvent, 'seq'>, expected?: TaskExpectation): void
  resolveDelegationBudget(taskId: string, runId: string, host: McpHostContext, task?: Task): {
    depth: number
    remainingRounds: number
    maxDepth: number
    spawnsSuspended: boolean
  }
  childFollowUpGate(child: Task): { ok: boolean; reason?: string }
  followUp(
    taskId: string,
    content: string,
    opts: { wait?: boolean; skipTriage?: boolean; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string }
  ): Promise<{ ok: boolean; error?: string }>
  cancel(taskId: string): Promise<unknown>
  recordDelegateRejection(
    taskId: string,
    reason: string,
    dispatch?: { to: string; prompt: string },
    origin?: { runId?: string; expected?: TaskExpectation }
  ): void
}

/** 追问撤回后，去掉领队待合入清单里仍指向该子单来源的旧 SHA 与工作区落地证据（pendingBranches 保留供核对） */
function dropLeaderRetryHeads(store: FollowUpPorts['store'], leaderTaskId: string, child: Task, expected: TaskExpectation): void {
  const leader = store.get(leaderTaskId)
  const integration = leader?.integration
  if (!integration) return
  const sources = new Set(childSources(child, leaderTaskId, 0))
  const retryHeads = integration.retryHeads
  const workspaceApplied = integration.workspaceApplied
  const keptRetry = retryHeads ? Object.entries(retryHeads).filter(([branch]) => !sources.has(branch)) : undefined
  const keptApplied = workspaceApplied ? Object.entries(workspaceApplied).filter(([branch]) => !sources.has(branch)) : undefined
  const retryChanged = !!retryHeads && keptRetry!.length !== Object.keys(retryHeads).length
  const appliedChanged = !!workspaceApplied && keptApplied!.length !== Object.keys(workspaceApplied).length
  if (!retryChanged && !appliedChanged) return
  const { retryHeads: _droppedRetry, workspaceApplied: _droppedApplied, ...rest } = integration
  store.updateIf(leaderTaskId, expected, {
    integration: {
      ...rest,
      ...(keptRetry?.length ? { retryHeads: Object.fromEntries(keptRetry) } : {}),
      ...(keptApplied?.length ? { workspaceApplied: Object.fromEntries(keptApplied) } : {})
    }
  })
}

export function createFollowUpHandlers(ctx: McpBindingContext, ports: FollowUpPorts): Pick<McpRunBinding, 'followupWorker'> {
  const { taskId, claim, expected, getLiveContext } = ctx
  return {
    followupWorker: async (call) => {
      if (!ports.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效，追问未受理' }
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
      const leaderTask = ports.store.get(taskId)
      if (!leaderTask) return { ok: false, error: '当前任务不存在，追问未受理' }
      // 剩余轮数预算与暂停态（兼查全链总轮数闸）：与 getContextSnapshot 共用 resolveDelegationBudget 同一事实源
      const live = getLiveContext()
      const delegationBudget = live ? ports.resolveDelegationBudget(taskId, claim.runId, live.host, live.task) : null
      if (delegationBudget ? delegationBudget.spawnsSuspended : ports.delegateLedger.isSpawnsSuspended(taskId)) {
        return { ok: false, error: '委派已进入收尾阶段，不再受理追问' }
      }
      if (delegationBudget && (delegationBudget.depth >= delegationBudget.maxDepth || delegationBudget.remainingRounds <= 0)) {
        return { ok: false, error: '委派轮数预算已耗尽，不再受理追问；请直接完成或输出最终总结' }
      }
      const child = ports.store.get(call.childTaskId)
      if (!child || child.parentTaskId !== taskId || effectiveDelegateOwner(child) !== claim.runId || child.suppressIssue || child.investigation) {
        return { ok: false, error: `子单 ${call.childTaskId} 不属于本次运行的派发（或已废弃/归属已变化），不能追问` }
      }
      const team = ports.getTeam?.() ?? []
      const workerAgent = team.find((a) => a.id === child.agentId)
      const workerName = workerAgent?.name ?? child.agentId ?? child.backend
      const sharesLeaderWorkspace = workerAgent?.sharedWorkspace === true && !!leaderTask.workdir && !!child.workdir
        && sameWorktreePath(child.workdir, leaderTask.workdir)
      const isolated = !!child.worktree && !sharesLeaderWorkspace
      // 同回合幂等去重与同单并发互斥先于状态闸：首条追问已受理时子单必然回到 running，
      // 第二条相同指令若先过状态闸会被「尚未终态」误拒——在途追问必须命中去重回重用，
      // 不同指令则被 followUpChildIds 互斥锁同步拒绝。
      const reserve = ports.delegateLedger.tryReserveFollowUp(taskId, child.id, call.prompt)
      if (reserve.status === 'deduplicated') {
        return { ok: true, childId: child.id, worker: workerName, status: child.status, isolatedWorktree: isolated, deduplicated: true }
      }
      if (reserve.status === 'conflict') {
        return { ok: false, error: '同一子单本回合已发起另一条追问且尚未回灌（同单追问并发互斥）：请合并为一条追问，或等本轮结果回灌后再追问。' }
      }
      const key = reserve.key
      const release = () => ports.delegateLedger.releaseFollowUpReservation(taskId, child.id, key)
      // 预约后再核最新状态：预约与闸之间零 await，但首条追问刚把子单带回 running 的窗口
      // 会被状态闸拦下（不对在途子单重复追问）；拦截即释放预约，不留死锁占位。
      const childNow = ports.store.get(child.id)
      if (!childNow) {
        release()
        return { ok: false, error: '该子单当前不可追问：子单已不存在' }
      }
      const gate = ports.childFollowUpGate(childNow)
      if (!gate.ok) {
        release()
        return { ok: false, error: `该子单当前不可追问：${gate.reason}` }
      }
      const expectedChild: TaskExpectation = {
        status: childNow.status, runId: childNow.runId, executionOwner: childNow.executionOwner,
        attempt: childNow.attempt, startedAt: childNow.startedAt, phaseIndex: childNow.phaseIndex,
        workdir: childNow.workdir, workVersion: childNow.workVersion,
        delegateOwnerRunId: claim.runId
      }
      // 要求返工即撤回原先的通过，中断后不再自动合入旧改动
      clearReviewSources(ports.store, [child.id])
      // 提前合入留在领队 integration 的 retryHeads 一并撤回（pendingBranches 保留供核对），
      // 并清本次运行的合入追踪，避免待合入队列同回合按旧 SHA 写回；已聚合进领队集成分支的内容不在此列
      const tracker = ports.mergeTracker?.()
      if (!tracker?.aggregatedChildIds.has(child.id)) {
        dropLeaderRetryHeads(ports.store, taskId, child, expected)
        if (tracker) forgetReview(tracker, taskId, child)
      }
      const followupRejectKey = `${workerName}\n${call.prompt}`
      // 异步启动（重开工作树 + followUp）：与 dispatchWorker 同款快答窗口，防大仓检出撞 MCP 超时
      const started: Promise<
        | { ok: true; childId: string; worker: string; status: string; isolatedWorktree: boolean; reusedSamePath?: boolean }
        | { ok: false; error: string }
      > = (async () => {
        let preFollowUpSha = ''
        let reopened: { path: string; metadata: Task['worktree']; reusedSamePath: boolean; monitorId?: string } | null = null
        if (isolated && childNow.worktree) {
          const worktree = childNow.worktree
          const repoDir = worktree.repoDir || leaderTask.workdir
          const branch = worktree.branch
          if (!repoDir || !branch) {
            release()
            return { ok: false, error: '子单工作树缺少仓库或分支元数据，无法重开工作树追问' }
          }
          preFollowUpSha = await branchHead(repoDir, branch)
          if (!ports.isCurrentRun(claim)) {
            release()
            return { ok: false, error: '当前运行已失效，追问未受理' }
          }
          if (!preFollowUpSha) {
            release()
            return { ok: false, error: `子单工作分支 ${branch} 已不存在或无法定位，无法在原分支追问（可改派新单）` }
          }
          const operation = ports.store.claimGitOperation([{ id: child.id, expected: expectedChild }])
          if (!operation) {
            release()
            return { ok: false, error: '子单状态已变化（正被其他 Git 操作占用），追问未受理' }
          }
          type ReopenedTree = Extract<Awaited<ReturnType<typeof reopenWorktreeForBranch>>, { ok: true }>
          let tree: ReopenedTree | null = null
          try {
            // requireSamePath 取**子单自己的后端**语义（resume 是否强绑定原 cwd），不是领队后端
            const childBackend = ports.backends.get(childNow.backend)
            const r = await reopenWorktreeForBranch(repoDir, worktree.path, branch, worktree.baseSha, child.id, {
              expectedTree: worktree,
              sparseDirs: worktree.sparseDirs,
              replay: worktree.replay,
              requireSamePath: childBackend?.resumeRequiresSameCwd === true,
              monitor: {
                manager: ports.monitorManager,
                identity: { taskId, runId: claim.runId },
                targetId: `reopen:${child.id}`,
                targetLabel: `追问重开工作树 · ${workerName}`,
                isCallerActive: () => ports.isCurrentRun(claim),
                onMonitorEvent: (event, meta?: WorktreeBuildMonitorEventMeta) => {
                  const isTerminalOrCleanup = meta?.phase === 'ended' || meta?.stage === 'cleanup-verification'
                  ports.emitHostMonitorEvent(taskId, event, isTerminalOrCleanup ? runIdentity(claim) : expected)
                }
              }
            })
            if (!r.ok) {
              release()
              return { ok: false, error: r.reason }
            }
            tree = r
          } finally {
            ports.store.releaseGitOperation(operation)
          }
          const auditReopenReclaim = async (cause: 'user-stop' | 'caller-inactive' | 'persist-failed', label: string) => {
            await reclaimWithAudit({
              path: tree.path,
              reclaim: () => returnWorktree({ ...tree.metadata, path: tree.path, ownerTaskId: child.id }),
              audit: {
                manager: ports.monitorManager,
                onMonitorEvent: (event) => ports.emitHostMonitorEvent(taskId, event, runIdentity(claim)),
                sourceMonitorId: tree.monitorId,
                targetId: `reopen:${child.id}`,
                targetLabel: `追问重开工作树 · ${workerName}`,
                runId: claim.runId,
                cause
              },
              summary: (failure) => !failure
                ? `${label}，已核验归属并回收重开工作树（子分支保留），无残留`
                : `${label}，重开工作树回收存在残留（${failure}），现场保留`
            })
          }
          if (!ports.isCurrentRun(claim)) {
            const cause = ports.store.get(taskId)?.status === 'cancelled' ? 'user-stop' as const : 'caller-inactive' as const
            await auditReopenReclaim(cause, '追问重开后当前运行已失效')
            release()
            return { ok: false, error: '当前运行已失效，追问未受理' }
          }
          // M1 拆两步（与续链基线切换同规）：operation 释放后零 await 立即落盘——
          // operation 持有期内 store 禁止 workVersion 变化，而改 workdir 必然触发
          // 自动 bump，落盘只能放在释放之后；失败则回滚刚重开的树（绝不删子分支）。
          const persisted = ports.store.updateIf(child.id, expectedChild, {
            workdir: tree.path,
            worktree: tree.metadata
          })
          if (!persisted) {
            await auditReopenReclaim('persist-failed', '追问重开后子单状态已变化未落盘')
            release()
            return { ok: false, error: '子单状态已变化，追问未受理（重开的工作树已归池回收，子分支保留）' }
          }
          reopened = { path: tree.path, metadata: tree.metadata, reusedSamePath: tree.reusedSamePath, monitorId: tree.monitorId }
          ports.note(taskId, tree.reusedSamePath
            ? `追问重开工作树：原路径${tree.pooled ? '从复用池秒级检回' : '就地复用'}（${workerName}，检出 ${branch}）`
            : `追问另开备用工作树检出原分支 ${branch}（原路径不可用；${workerName}）`, expected)
        }
        const followUpText = buildChildFollowUpPrompt(call.prompt, { sharedWorkspace: sharesLeaderWorkspace })
        // 按领队侧已落盘的同子单 followup 协议动作计数（不数子单 user 事件，避免自动重试拉偏轮次号）
        const priorFollowUps = ports.store.readEvents(taskId)
          .map((e) => extractProtocolAction(e))
          .filter((a) => a?.kind === 'followup' && a.childId === child.id).length
        const followUpTurn = priorFollowUps + 2
        const fu = await ports.followUp(child.id, followUpText, {
          wait: false,
          skipTriage: !!call.thinking,
          ...(call.thinking ? { thinking: call.thinking, thinkingSource: 'leader' as const, thinkingReason: call.reason || '领队追问指定' } : {})
        })
        if (!fu.ok || !ports.isCurrentRun(claim)) {
          // 启动失败/领队归属失效：若子单已启动则先 cancel 停掉再归池回滚隔离树（绝不在运行中抽走工作树、绝不删子分支），释放预约
          if (fu.ok) {
            await ports.cancel(child.id).catch(() => {})
          }
          if (reopened) {
            const cause = !fu.ok
              ? 'followup-failed' as const
              : ports.store.get(taskId)?.status === 'cancelled'
                ? 'user-stop' as const
                : 'caller-inactive' as const
            const label = !fu.ok
              ? `追问启动失败（${fu.error ?? '未知原因'}）`
              : cause === 'user-stop'
                ? '追问启动后领队已取消'
                : '追问启动后当前运行已失效'
            const failedTree = reopened
            await reclaimWithAudit({
              path: failedTree.path,
              reclaim: () => returnWorktree({ ...failedTree.metadata, path: failedTree.path, ownerTaskId: child.id }, ports.sessionHost),
              audit: {
                manager: ports.monitorManager,
                onMonitorEvent: (event) => ports.emitHostMonitorEvent(taskId, event, runIdentity(claim)),
                sourceMonitorId: failedTree.monitorId,
                targetId: `reopen:${child.id}`,
                targetLabel: `追问重开工作树 · ${workerName}`,
                runId: claim.runId,
                cause
              },
              summary: (failure) => !failure
                ? `${label}，已核验归属并回收重开工作树（子分支保留），无残留`
                : `${label}，重开工作树回收存在残留（${failure}），现场保留`
            })
          }
          release()
          return !fu.ok
            ? { ok: false, error: `追问启动失败：${fu.error ?? '未知原因'}` }
            : { ok: false, error: '当前运行已失效，追问结果不再回灌本回合' }
        }
        const enrichedCall: DelegateCall = {
          to: workerName,
          prompt: call.prompt,
          ...(call.reason ? { reason: call.reason } : {}),
          ...(call.summary ? { summary: true } : {}),
          ...(call.thinking ? { thinking: call.thinking } : {}),
          ...(call.invalidThinking ? { invalidThinking: call.invalidThinking } : {}),
          followUpChildId: child.id,
          ...(preFollowUpSha ? { preFollowUpSha } : {}),
          followUpTurn
        }
        ports.delegateLedger.recordExternalFollowUp(taskId, enrichedCall, child.id, key)
        ports.emitProtocolAction(
          taskId,
          {
            kind: 'followup',
            to: workerName,
            childId: child.id,
            ...(call.reason ? { reason: call.reason } : {}),
            prompt: call.prompt,
            ...(call.thinking ? { thinking: call.thinking } : {}),
            ...(isolated ? { isolatedWorktree: true } : {})
          },
          `🔁 追问 → ${workerName}（第 ${followUpTurn} 轮）${call.reason ? `（${call.reason}）` : ''}：${call.prompt.slice(0, 80).replace(/\n/g, ' ')}`,
          expected
        )
        const latestChild = ports.store.get(child.id)
        return {
          ok: true,
          childId: child.id,
          worker: workerName,
          status: latestChild?.status ?? 'running',
          isolatedWorktree: isolated,
          ...(reopened?.reusedSamePath ? { reusedSamePath: true } : {})
        }
      })()
      const guarded = started
        .then((result) => {
          if (!result.ok && ports.isCurrentRun(claim)) {
            ports.recordDelegateRejection(
              taskId,
              `追问子单 ${child.id}（${workerName}）未执行：${result.error}`,
              { to: workerName, prompt: call.prompt },
              { runId: claim.runId, expected }
            )
          }
          return result
        })
        .catch((error): { ok: false; error: string } => {
          const msg = error instanceof Error ? error.message : String(error)
          const err = `追问启动异常：${msg}`
          const originRunId = claim.runId
          const originIdentity = runIdentity(claim)
          if (!ports.isCurrentRun(claim)) {
            try {
              ports.note(taskId, `⚠ 丢弃已失权运行（${originRunId}）迟到的追问异常拒单（${child.id}：${msg}）`, originIdentity)
            } catch {}
            return { ok: false, error: err }
          }
          ports.delegateLedger.releaseFollowUpReservation(taskId, child.id, key)
          ports.note(taskId, `⚠ 追问启动异常（${msg}），预约已释放`, expected)
          try {
            ports.recordDelegateRejection(
              taskId,
              `追问子单 ${child.id}（${workerName}）未执行：${err}`,
              { to: workerName, prompt: call.prompt },
              { runId: originRunId, expected }
            )
          } catch (rejectErr) {
            console.warn('[TaskRunner] Failed to record follow-up delegate rejection after error', taskId, rejectErr)
          }
          return { ok: false, error: err }
        })
      ports.delegateLedger.trackPendingExternalSpawn(taskId, guarded)
      const ack = await raceDispatchAck(guarded, undefined, {
        manager: ports.monitorManager,
        identity: { taskId, runId: claim.runId },
        targetId: `followup:${child.id}`
      })
      if (ack === undefined) {
        ports.note(taskId, `⚡ 已受理追问：${workerName} ← ${call.prompt.slice(0, 50).replace(/\n/g, ' ')}${call.prompt.length > 50 ? '…' : ''}（工作树重开中，稍后自动在原单会话续聊）`, expected)
        return { ok: true, pending: true, childId: child.id, worker: workerName, status: 'preparing', isolatedWorktree: isolated }
      }
      if (!ack.ok) {
        ports.delegateLedger.consumeDelegateRejectionByKey(taskId, claim.runId, followupRejectKey)
      }
      return ack
    }
  }
}
