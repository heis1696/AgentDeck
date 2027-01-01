// 收尾集成之二：子单分支并入集成分支，并切换续链基线。
import path from 'node:path'
import fs from 'node:fs'
import type { Task, TaskEvent } from '../../shared/types'
import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import { deliveryVersion } from '../delivery-handoff'
import type { TaskExpectation } from '../store'
import {
  branchExists,
  branchDiffSummary,
  branchHead,
  commitAllDetailed,
  runGit,
  createWorktreeAtBranch,
  isBranchAncestor,
  isLargeRepo,
  mergeBranchInto,
  mergeIntoManagedWorktree,
  mergeIntoManagedWorktreeDetached,
  reclaimWorktree,
  sameWorktreePath,
  snapshotGitAfter,
  worktreeInPool,
  worktreeOwnerTaskId
} from '../git'
import { reclaimWithAudit } from '../worktree-return'
import { archiveMergedBranch, releaseDeliveryTree } from '../delivery-cleanup'
import { needsArchivedSnapshot } from '../../shared/delivery-archive'
import type { WorktreeBuildMonitorEventMeta } from '../execution/worktree-build-monitor'
import type { DelegationSessionRuntime } from './runtime'
import { delegateChildBranch } from './budget'

/** 返回 null 表示运行已失效，调用方应按放弃处理。 */
export async function mergeIntoIntegrationBranch(rt: DelegationSessionRuntime): Promise<{
  integrationNote: string
  integrationBranch: string
  gitDiff: string
  gitStat: string
  gitSnapshot: Task['gitSnapshot']
} | null> {
  const { taskId, expected, ctx, runId, task, baseBranch, state, active, note, childOwnsWorktree } = rt
  const { store, runner, pushTask } = ctx
  const { allChildren, reportedChildren, reviewVerdicts } = state
  let integrationNote = ''
  let integrationBranch = ''
  let pendingFollow: Awaited<ReturnType<typeof createWorktreeAtBranch>> = null
  let gitDiff = ''
  let gitStat = ''
  let gitSnapshot: Task['gitSnapshot']
  const childIdentity = (child: Task): TaskExpectation => {
    const owner = effectiveDelegateOwner(child)
    return {
      status: child.status, runId: child.runId, executionOwner: child.executionOwner,
      attempt: child.attempt, startedAt: child.startedAt, phaseIndex: child.phaseIndex,
      workdir: child.workdir, workVersion: child.workVersion,
      ...(runId && owner ? { delegateOwnerRunId: runId } : {}),
      ...(child.deliveryHandoff ? { deliveryVersion: child.deliveryHandoff.childVersion } : {})
    }
  }
  const candidates = [...reportedChildren.values()].filter((child) => {
    if (!child.workdir) return false
    const h = store.get(child.id)?.deliveryHandoff
    if (h && (h.ownerTaskId !== taskId || h.ownerRunId !== runId || h.childRunId !== child.runId || h.childVersion !== deliveryVersion(child) || h.state !== 'approved')) return false
    if (state.observeOnlyChildIds.has(child.id)) return false
    const owner = effectiveDelegateOwner(child)
    if (runId && owner && owner !== runId) return false
    return true
  })
  const terminal = candidates.length > 0 && candidates.every((child) => ['done', 'failed', 'cancelled'].includes(child.status))
  const latestLeader = store.get(taskId)
  const leaderWorkVersion = latestLeader && sameWorktreePath(latestLeader.workdir, task.workdir) ? latestLeader.workVersion : task.workVersion
  const operation = terminal ? store.claimGitOperation([
    { id: taskId, expected: { ...expected, workdir: task.workdir, workVersion: leaderWorkVersion } },
    ...candidates.map((child) => ({ id: child.id, expected: childIdentity(child) }))
  ]) : undefined
  if (!candidates.length) {
    // 全为 observe 模式收编或归属已转移的子单：跳过集成分支聚合
  } else if (!operation) {
    note('Git integration deferred: an execution changed or another Git operation owns the workspace')
  } else {
    try {
      integrationBranch = `agentdeck/task-${taskId}`
      ctx.onRuntimePhase?.('integrating_git', `合入集成分支 ${integrationBranch}`)
      // 续链二次集成：领队 workdir 已是检出集成分支的托管 worktree（上一轮集成切过基线）。
      // 临时 worktree 再检出同一分支会被 git 拒绝——此轮 merge 就地做（mergeIntoManagedWorktree
      // 只接受 .agentdeck-worktrees 托管目录，用户工作副本绝不就地改）；证据 diff 改用本轮
      // 集成起点 sha（此时 base 分支即集成分支自身，base...integration 会得到空证据）。
      // 就地 merge 前置（续链互殴修复）：领队留在托管 worktree 的未提交交付先 commitAll
      // 落盘——否则干净校验直接拒掉整轮集成、任务带着空 note 静默 done。roundBaseSha 取
      // commitAll 之后的 HEAD：领队交付已成集成分支的净新增提交（finalizer headSha 观测
      // 链自洽），本轮 diff 证据以它为基线，不与队员改动混算。
      const leaderOnIntegration = baseBranch === integrationBranch
      let leaderDeliveryNote = ''
      let roundBaseSha = ''
      if (leaderOnIntegration) {
        const headBeforeDelivery = await branchHead(task.workdir, integrationBranch)
        if (!active()) return null
        const delivery = await commitAllDetailed(task.workdir, task.id, task.worktree)
        if (delivery.failed) throw new Error(`集成工作树落盘失败，已保留现场。${delivery.reason}`)
        const delivered = delivery.committed
        if (!active()) return null
        roundBaseSha = await branchHead(task.workdir, integrationBranch)
        if (!active()) return null
        if (delivered && roundBaseSha && roundBaseSha !== headBeforeDelivery) {
          leaderDeliveryNote = '；领队集成 worktree 的未提交交付已先行落盘（计入本轮净新增）'
          note('领队集成 worktree 的未提交交付已先行落盘，本轮集成继续')
        }
      }
      let allOk = true
      const problems: string[] = []
      let idx = 0
      let mergedCount = 0
      let skippedFailCount = 0
      for (const cid of allChildren) {
        idx++
        // P-2 R6-5：observe 模式收编的跨跨度交付绝不进入集成分支聚合候选
        if (state.observeOnlyChildIds.has(cid)) continue
        const c = reportedChildren.get(cid)
        if (!c || !c.workdir) continue
        const h = store.get(cid)?.deliveryHandoff
        if (h && (h.ownerTaskId !== taskId || h.ownerRunId !== runId || h.childRunId !== c.runId || h.childVersion !== deliveryVersion(c) || h.state !== 'approved')) continue
        const childOwner = effectiveDelegateOwner(c)
        if (runId && childOwner && childOwner !== runId) continue
        // cancelled 收编单只留终局回执：用户取消的半成品不进集成分支、现场不清理
        //（恢复「cancelled 现场保持原样交人工」契约——不 merge、不 commitAll、不回收，
        // 半成品改动以未提交状态留在其 worktree，交由保留判定与人工处理）。
        if (c.status === 'cancelled') continue
        // 审核 fail 且未翻盘的废弃单不并入集成分支（工作分支保留待查）：领队已裁决该单
        // 不合格且未走追问返工翻盘（追问收编时会清掉旧 fail 等新鲜审核），强行合并会让
        // 废弃改动顶掉替代实现——按 fail 语义跳过，现场与分支都留给人工排查或后续重派
        const priorVerdict = reviewVerdicts.get(cid)
        if (priorVerdict?.verdict === 'fail') {
          skippedFailCount++
          note(`单 #${idx} 审核为 fail（废弃单）不并入集成分支：工作分支 ${c.worktree?.branch || '（无元数据）'} 保留待查`)
          continue
        }
        // Every child write is bound to the exact child record this pass read:
        // a child that was re-run cannot receive a stale worktree conclusion.
        const capturedChild: TaskExpectation = { ...childIdentity(c), gitOperationToken: operation.token }
        // 该子任务需要合入的分支：自己的工作分支（有改动时）+ 它作为子领队的集成分支（二层委派递归交付）
        const ownBranch = delegateChildBranch(c, taskId, idx)
        const subIntegration = await branchExists(task.workdir, `agentdeck/task-${cid}`) ? `agentdeck/task-${cid}` : ''
        if (!active()) return null
        if (h && !ownBranch && !subIntegration) continue
        if (h && ownBranch && (!h.sourceHead || await branchHead(task.workdir, `refs/heads/${ownBranch}`) !== h.sourceHead)) {
          note(`单 #${idx} 源分支已变化，跳过集成`)
          continue
        }
        if (h && (!store.updateIf(taskId, { ...expected, gitOperationToken: operation.token }, { deliveryIntegrationNeedsReview: true })
          || !store.updateIf(cid, capturedChild, { deliveryHandoff: { ...h, state: 'quarantined', reason: '集成已开始，需核对结果' } }))) {
          allOk = false
          problems.push(`单 #${idx} 无法持久化集成屏障`)
          break
        }
        if (!ownBranch && !subIntegration) continue
        const earlyPooled = c.worktree?.cleanupStatus === 'pooled' || worktreeInPool(task.workdir, c.workdir)
        const terminalReclaimed = c.worktree?.cleanupStatus === 'removed'
        if (needsArchivedSnapshot(store.get(cid), ownBranch)) {
          allOk = false
          problems.push('单 #' + idx + ' 的来源含归档中的工作树改动，请先恢复完整交付')
          break
        }
        // 集成期兜底落盘（终态已 commitAll，此处通常零改动短路）：失败绝不静默合并——
        // 分支上没有的改动合了也是空，硬合会让「丢成果」伪装成「集成成功」。具名问题
        // + 现场保留（retained），本单不合并，后续集成停止（与冲突路径同规）。
        // 树仍归属本单才兜底（worktreeOwnerTaskId 以磁盘 sidecar 为准）：归池前移后
        // 本单的 workdir 可能已指向被后续派单复用的树——那棵树里的「未提交改动」是
        // 新子单的现场，绝不能由本单的落盘提交掉（cancelled 现场保留契约由此被打破）。
        let deliveryLost = false
        const treeStillOurs = !earlyPooled && !terminalReclaimed
          && !!c.workdir && (await worktreeOwnerTaskId(c.workdir)) === c.id
        if (ownBranch && h && c.workdir && fs.existsSync(c.workdir) && !earlyPooled) {
          const status = await runGit(c.workdir, ['status', '--porcelain=v1', '--untracked-files=all'])
          if (!status.ok || status.stdout.trim()) {
            allOk = false
            problems.push(`单 #${idx} 的原工作树有未核验改动，保留现场`)
            break
          }
        }
        if (ownBranch && treeStillOurs && !h) {
          const landed = await commitAllDetailed(c.workdir, c.id, c.worktree)
          if (!active()) return null
          if (landed.failed) {
            deliveryLost = true
            allOk = false
            problems.push(`单 #${idx} 的 worktree 改动落盘失败：${landed.reason}（改动未提交，不进集成分支；现场保留）`)
            if (c.worktree) store.updateIf(cid, capturedChild, {
              worktree: { ...c.worktree, cleanupStatus: 'retained', cleanupReason: `集成期落盘失败：${landed.reason}` }
            })
            note(`⚠ 单 #${idx} 集成期落盘失败：${landed.reason}；本单不合并，现场保留`)
          }
        }
        if (!active()) return null
        let childOk = !deliveryLost
        let childAdvanced = false
        let ownSha = ''
        for (const b of deliveryLost ? [] : [ownBranch, subIntegration].filter(Boolean)) {
          const reviewedSource = await branchHead(task.workdir, 'refs/heads/' + b)
          if (!reviewedSource || (h && b === ownBranch && reviewedSource !== h.sourceHead)) {
            childOk = false
            allOk = false
            problems.push('单 #' + idx + ' 源提交已变化，需重新核对')
            break
          }
          if (b === ownBranch) ownSha = reviewedSource
          const existingIntegrationHead = await branchHead(task.workdir, integrationBranch)
          if (!active()) return null
          const compareRef = existingIntegrationHead ?? (c.worktree?.baseSha || baseBranch)
          if (compareRef && (await isBranchAncestor(task.workdir, reviewedSource, compareRef))) {
            continue
          }
          if (!active()) return null
          // M3：merge 对 Already-up-to-date 的分支返回成功但不产生新提交——
          // 只有集成分支 HEAD 真实前进才计入 mergedCount，否则空 diff 会清掉既有证据
          const headBefore = await branchHead(task.workdir, integrationBranch)
          if (!active()) return null
          // P-2 正向恢复屏障：集成分支聚合与 detached 重试前写入 integration_started 屏障
          // （旁路非受保护通道，写失败打内存污点且绝不拒合入）
          try { ctx.recordIntegrationBarrier?.(c, c.runId) } catch {}
          if (h && b === ownBranch && await branchHead(task.workdir, `refs/heads/${b}`) !== h.sourceHead) {
            childOk = false
            allOk = false
            problems.push(`单 #${idx} 源提交已变化，需重新核对`)
            break
          }
          let r = leaderOnIntegration
            ? await mergeIntoManagedWorktree(task.workdir, reviewedSource, taskId)
            : await mergeBranchInto(task.workdir, integrationBranch, reviewedSource)
          if (!active()) return null
          // 续链退路：就地合并被拒且非冲突（commitAll 后仍不干净、状态不可判等）→
          // 退回临时 worktree 通道——同分支双检出（--detach）合并后 update-ref 回指，
          // 托管副本按幻影暂存守卫对齐。冲突不走此路（abort 后留待人工/下轮改派）。
          if (!r.ok && !r.conflict && leaderOnIntegration) {
            note(`就地合并 ${b} 被拒（${r.message.slice(0, 120)}），退回临时 worktree 通道重试`)
            const viaDetach = await mergeIntoManagedWorktreeDetached(task.workdir, reviewedSource, taskId)
            if (!active()) return null
            r = viaDetach.ok ? viaDetach : { ...viaDetach, message: `${r.message}；临时 worktree 通道仍失败：${viaDetach.message}` }
          }
          // 临时 merge worktree 的 finally 清理失败不再静默：目录名+原因记上时间线
          if (r.cleanupWarning) note(`合并临时 worktree 清理失败（保留现场，待下轮清扫兜底）：${r.cleanupWarning}`)
          if (!r.ok) {
            childOk = false
            allOk = false
            problems.push(r.message)
            if (c.worktree) store.updateIf(cid, capturedChild, {
              worktree: { ...c.worktree, cleanupStatus: 'retained', cleanupReason: r.message }
            })
            if (r.conflict) break
          } else {
            const headAfter = await branchHead(task.workdir, integrationBranch)
            if (headAfter && headAfter !== headBefore) childAdvanced = true
          }
        }
        if (childAdvanced) mergedCount++
        // 目录与分支分别核验。只删除实际并入集成分支的版本，清理失败不撤销集成。
        if (childOk && !h && childOwnsWorktree(c) && c.worktree && ownSha && c.worktree.branch === ownBranch) {
          const cleanup = { store, owner: c, host: runner, leaderId: taskId, token: operation.token, active }
          const released = earlyPooled || terminalReclaimed ? undefined : await releaseDeliveryTree(cleanup, ownSha)
          if (!active()) return null
          if (released && (!released.ok || released.residue?.length)) {
            note('单 #' + idx + ' 交付已合入，保留来源：' + (released.reason || released.residue?.join('、') || released.status))
          } else {
            const outcome = await archiveMergedBranch(cleanup, c.worktree.repoDir, ownBranch, ownSha)
            if (outcome !== 'deleted') note('单 #' + idx + ' 工作分支已变化或仍受保护，保留 ' + ownBranch)
          }
          if (!active()) return null
        }
        if (h && childOk) {
          store.updateIf(cid, capturedChild, {
            deliveryHandoff: { ...h, state: 'merged', reason: `已进入集成分支 ${integrationBranch}` },
            ...(c.worktree ? { worktree: { ...c.worktree, mergedIntoBranch: integrationBranch, mergedAt: Date.now() } } : {})
          })
        }
        if (!allOk) break
      }
      if (allOk && mergedCount > 0) {
        const sum = await branchDiffSummary(task.workdir, leaderOnIntegration && roundBaseSha ? roundBaseSha : baseBranch, integrationBranch)
        if (!active()) return null
        gitDiff = sum.diff
        gitStat = sum.stat
        gitSnapshot = sum.snapshot
        // B4 取舍标注：领队未提交基线经回放提交进了集成分支，领队原工作区仍持同一份
        // 未提交改动（跨线合并是人/后续流程的事）——集成证据与 UI 说明必须亮明这一点
        const replayedFiles = [...reportedChildren.values()]
          .reduce((total, child) => total + (child.worktree?.replay?.files ?? 0), 0)
        integrationNote = `改动已合入集成分支 ${integrationBranch}（基线 ${baseBranch}，${mergedCount} 个子任务${skippedFailCount ? `；${skippedFailCount} 个 fail 废弃单未合入（工作分支保留待查）` : ''}${replayedFiles ? `；含领队回放基线 ${replayedFiles} 文件` : ''}${leaderDeliveryNote}），确认后可应用到工作区，由用户自行提交`
        note(`集成完成 → ${integrationBranch}${replayedFiles ? `（含领队回放基线 ${replayedFiles} 文件）` : ''}`)
        // ---- 续链换基线：领队工作目录切到集成分支的托管 worktree ----
        // 只在首次集成成功（本轮基线还不是集成分支）时切换；用户当前分支/仓库根副本绝不改——
        // 只新建 .agentdeck-worktrees 下的 worktree 并把 task.workdir 指过去（owner metadata
        // 登记 + 删任务连带回收 + 启动清扫走既有渠道）。此后 followUp/续聊/二次派单自然以
        // 集成结果为基线（子单 base=集成分支）。早退/无改动/失败路径不切换。
        if (!leaderOnIntegration) {
          // M2 快照口径（切换前收编）：workdir 切走后，领队留在原目录的未提交改动不再属于
          // 任何快照——切换前先摘录进本轮证据，不从 gitDiff/gitStat 静默消失。
          const prior = await snapshotGitAfter(task.workdir)
          if (!active()) return null
          if (prior.diff.trim() || prior.stat.trim()) {
            const label = `\n\n--- 领队原目录未提交改动（切换前收编自 ${task.workdir}） ---\n`
            gitDiff = (gitDiff + label + prior.diff).slice(0, 200_000)
            gitStat = `${gitStat}\n${prior.stat}`.slice(0, 10_000)
            note(`领队原目录的未提交改动已收编进本轮证据（切换后原目录不再属于快照口径）`)
          }
          const deferredLarge = await isLargeRepo(task.workdir)
          if (!active()) return null
          if (deferredLarge) note(`大仓按需延迟检出：集成结果已保存在分支 ${integrationBranch}，后续追问时将自动按需检出（并优先复用工作树池）`)
          const terminalExpected: TaskExpectation = (expected.runId !== undefined || 'executionOwner' in expected)
            ? {
                ...(expected.runId !== undefined ? { runId: expected.runId } : {}),
                ...('executionOwner' in expected ? { executionOwner: expected.executionOwner } : {})
              }
            : expected
          const emitIntegrationMonitorEvent = (event: Omit<TaskEvent, 'seq'>, meta?: WorktreeBuildMonitorEventMeta) => {
            if (!ctx.emitHostMonitorEvent) return
            const isTerminalOrCleanup = meta?.phase === 'ended' || meta?.stage === 'cleanup-verification'
            ctx.emitHostMonitorEvent(taskId, event, isTerminalOrCleanup ? terminalExpected : expected)
          }
          const wt = deferredLarge ? null : await createWorktreeAtBranch(task.workdir, `task-${taskId}-integrated`, integrationBranch, taskId, {
            ...(ctx.monitorManager || ctx.emitHostMonitorEvent
              ? {
                  monitor: {
                    manager: ctx.monitorManager,
                    identity: { taskId, ...(runId ? { runId } : {}) },
                    targetId: `task-${taskId}-integrated`,
                    targetLabel: `集成工作树 ${integrationBranch}`,
                    isCallerActive: active,
                    ...(ctx.emitHostMonitorEvent ? { onMonitorEvent: emitIntegrationMonitorEvent } : {})
                  }
                }
              : {})
          })
          if (!deferredLarge && !wt) {
            note(`⚠ 续链基线切换失败：集成分支 ${integrationBranch} 已可用，但领队工作目录保持原位`)
          } else {
            // M1 拆两步：目录建好后只在此挂起，落盘挪到 git operation 释放后的第一条语句
            // （下方）——operation 持有期内 store 禁止 workVersion 变化，而改 workdir 必然
            // 触发自动 bump，落盘只能放在释放之后；从释放到落盘之间零 await、零 active()
            // 早退，窗口同样消除。若落盘仍失败（任务已被替换/取消），回滚目录、分支保留。
            pendingFollow = wt
          }
        }
      } else if (allOk) {
        // 没有任何子任务产生可合并改动（可能都改在了主目录或无改动）。
        // M3：工作副本也干净时整段省略证据键——否则一个 clean workspace 快照会顶掉
        // 既有集成快照，finalizer 随即把上一轮的 gitDiff/gitStat 当无证据清空。
        const dirty = await snapshotGitAfter(task.workdir)
        if (!active()) return null
        if (dirty.diff.trim() || dirty.stat.trim()) {
          gitDiff = dirty.diff || ''
          gitStat = dirty.stat || ''
          gitSnapshot = dirty.snapshot
        }
        integrationNote = skippedFailCount > 0
          ? `${skippedFailCount} 个子任务审核退回（fail）均未合入集成分支（工作分支保留待查）；领队若自己改了文件，改动保留在主目录工作区（未提交）`
          : '子任务无独立分支改动；领队若自己改了文件，改动保留在主目录工作区（未提交）'
      } else {
        // 绝不静默 done：失败原因既进时间线事件，也写进常驻集成说明（note 曾留空，
        // 任务看着正常完成、集成结果却整个丢失——跨轮重试也无从判断）。
        integrationNote = `集成失败：${problems.join('; ')}（现场已保留，排查后可追问重试集成）`
        note(`集成停止：${problems.join('; ')}`)
      }
    } finally {
      store.releaseGitOperation(operation)
    }
    // M1 拆两步（续）：operation 一释放立刻落盘续链 worktree 的归属——从上面的 finally
    // 到这里零 await、零 active() 早退，窗口消除。落盘成功后任何早退留下的都是已登记的
    // 续链 worktree（清扫按 owner.integration.branch 保留）；落盘失败（任务已被替换/
    // 取消）则回滚刚建的目录：集成分支保留（结果都在分支上），绝不留孤儿 worktree。
    if (pendingFollow) {
      const persisted = store.updateIf(taskId, expected, {
        integration: { branch: integrationBranch, note: integrationNote, ...(baseBranch && baseBranch !== integrationBranch ? { targetBranch: baseBranch } : {}), mode: 'integration_branch', ...(runId ? { runId } : {}) },
        workdir: pendingFollow.path,
        worktree: pendingFollow.metadata
      })
      if (persisted) {
        pushTask(taskId)
        note(`续链基线已切换：领队工作区 → 集成 worktree（检出 ${integrationBranch}），后续追问/续聊/派单以集成结果为基线`)
      } else {
        const follow = pendingFollow
        const terminalExpected: TaskExpectation = (expected.runId !== undefined || 'executionOwner' in expected)
          ? {
              ...(expected.runId !== undefined ? { runId: expected.runId } : {}),
              ...('executionOwner' in expected ? { executionOwner: expected.executionOwner } : {})
            }
          : expected
        await reclaimWithAudit({
          path: follow.path,
          reclaim: () => reclaimWorktree(follow.path, { expectedOwnerTaskId: taskId, expectedGenerationId: follow.metadata.generationId }),
          audit: {
            manager: ctx.monitorManager,
            onMonitorEvent: ctx.emitHostMonitorEvent
              ? (event) => ctx.emitHostMonitorEvent!(taskId, event, terminalExpected)
              : undefined,
            sourceMonitorId: follow.monitorId,
            targetId: path.basename(follow.path),
            targetLabel: `集成工作树 ${integrationBranch}`,
            runId,
            cause: 'persist-failed'
          },
          summary: (failure) => !failure
            ? `续链基线切换未落盘，已核验本人归属并回收集成工作树（集成分支 ${integrationBranch} 保留），无残留`
            : `续链基线切换未落盘，集成工作树回收存在残留（${failure}），集成分支保留`
        })
        note('⚠ 续链基线切换未落盘（任务归属已变化），集成结果保留在集成分支上')
      }
      pendingFollow = null
    }
  }
  return { integrationNote, integrationBranch, gitDiff, gitStat, gitSnapshot }
}
