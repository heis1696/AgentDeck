// 编外借调的回合执行：人工审批、只读与改代码两种落地、结果回灌。
import { DEFAULT_MAX_BORROWS_PER_TASK, type BorrowCall } from '../../../shared/borrow'
import type { Task } from '../../../shared/types'
import { deriveWorkspaceKeySync } from '../../../shared/team-evolution'
import { mergeChildToBase } from '../../auto-merge'
import { turnErrorWithReason, type BackendSession } from '../../backends/types'
import type { BorrowService } from '../../borrow-service'
import type { DelegateCall } from '../../collab-types'
import { waitForChildTasks } from '../../execution/child-wait'
import { buildBorrowFeedbackPlan } from '../../execution/feedback-pipeline'
import type { FeedbackReport } from '../../execution/feedback-store'
import { feedbackDigest } from '../../execution/feedback-journal'
import { runCondition, type RunClaim } from '../../execution/identity'
import { waitTotalCapMs } from '../../execution/wait-policy'
import { commitAllDetailed } from '../../git'
import type { BorrowTurnPorts } from './ports'

export class BorrowTurn {
  constructor(private readonly ports: BorrowTurnPorts) {}

  /**
   * 执行单批编外借调审批与落地：
   * - 必须经 BorrowService 弹出人工审批条（绝不倒计时自动通过）；
   * - 批准的 readonly 项并发执行共享只读子单并登记 brw_<n> 回灌；
   * - 批准的 edit 项走 ChildSpawner 隔离 worktree 建单：
   *   - 宿主具备 leader 审核通道时纳入 DelegationSession，照常审核 pass/fail 与自动合入；
   *   - 宿主为 solo（无 submit_review 工具）时在此等待完成、自动提交并按配置合入后回灌报告与 diff 摘录。
   */
  async executeBorrowCalls(
    taskId: string,
    session: BackendSession,
    rawCalls: readonly BorrowCall[],
    claim: RunClaim,
    canRouteEditToDelegation: boolean
  ): Promise<{ handled: boolean; recheck?: boolean; abandoned?: boolean; response?: string; delegationText?: string }> {
    if (!this.ports.borrowService()) return { handled: false }
    const task = this.ports.store.get(taskId)
    if (!task) return { handled: false }
    const expected = runCondition(claim)
    const runState = this.ports.ensureRunFeedbackState(claim)
    const workspaceKey = this.ports.taskScopes.peek(taskId)?.workspaceKey ?? deriveWorkspaceKeySync(task.workdir, task.worktree?.repoDir)
    const limit = this.ports.opts().borrowEnabled === false ? 0 : (this.ports.opts().maxBorrowsPerTask ?? DEFAULT_MAX_BORROWS_PER_TASK)

    const familyId = this.ports.resolveTaskFamilyMeta(task).familyId
    let batchOutcome: Awaited<ReturnType<BorrowService['executeBatch']>>
    try {
      this.ports.suspendForWait(taskId, claim, { reason: 'borrowing', waitingCount: rawCalls.length })
      batchOutcome = await this.ports.borrowService()!.executeBatch({
        parentTaskId: taskId,
        familyId,
        parentRunId: claim.runId,
        calls: rawCalls,
        workspaceKey,
        maxBorrowsPerTask: limit,
        isActive: () => this.ports.isCurrentRun(claim),
        onStatus: (text) => {
          this.ports.note(taskId, text, expected)
          const svc = this.ports.borrowService()
          if (text.startsWith('🛂')) {
            const batch = svc?.listPendingBatches().find((b) => b.parentTaskId === taskId)
            this.ports.runtimeStatus?.setPhase(taskId, 'waiting_borrow_approval', {
              runId: claim.runId,
              detail: text.replace(/^🛂\s*/, ''),
              blocker: {
                kind: 'borrow',
                label: '等待编外借调人工审批',
                count: batch?.items.length ?? rawCalls.length
              },
              afterReply: true
            })
          } else if (text.startsWith('⏳')) {
            const running = svc?.list(taskId).filter((r) => r.status === 'running') ?? []
            const targetId = running.find((r) => r.childTaskId)?.childTaskId
            this.ports.runtimeStatus?.setPhase(taskId, 'waiting_borrow', {
              runId: claim.runId,
              detail: text.replace(/^⏳\s*/, ''),
              blocker: {
                kind: 'borrow',
                label: `等待 ${running.length || rawCalls.length} 个只读借调子单完成`,
                count: running.length || rawCalls.length,
                ...(targetId ? { targetId } : {})
              },
              afterReply: true
            })
          }
        },
        onApprovalDecided: (item) => {
          if (!this.ports.isCurrentRun(claim)) return
          const modeLabel = item.mode === 'edit' ? '可改代码' : '只读'
          const grantLabel = item.reusedIssueGrant
            ? '本 Issue 临时队员 · 免再审批'
            : item.grant === 'add_subordinate'
              ? '并加入名下队员'
              : item.grant === 'add_consultant'
                ? '本 Issue 临时队员 · 并加入可咨询专员'
                : '本 Issue 临时队员'
          this.ports.emitProtocolAction(
            taskId,
            {
              kind: 'borrow',
              borrowId: item.borrowId,
              to: item.to,
              mode: item.mode,
              prompt: item.prompt,
              ...(item.reason ? { reason: item.reason } : {}),
              ...(item.sparse ? { sparse: item.sparse } : {}),
              ...(item.thinking ? { thinking: item.thinking } : {}),
              status: item.approved ? 'approved' : 'rejected',
              ...(item.grant ? { grant: item.grant } : {})
            },
            item.approved
              ? `✅ ${item.reusedIssueGrant ? '复用' : '已批准'}编外借调 → ${item.to} [${modeLabel} · ${grantLabel}]`
              : `❌ 已拒绝编外借调 → ${item.to} [${modeLabel}]${item.rejectNote ? `：${item.rejectNote}` : ''}`,
            expected
          )
        }
      })
    } finally {
      await this.ports.resumeFromWait(taskId, claim)
    }

    if (!this.ports.isCurrentRun(claim) || batchOutcome.abandoned) {
      return { handled: false, abandoned: true }
    }

    const grantNotes: string[] = []
    const editFailedNotes: string[] = []
    const delegatedEdits: Array<{ name: string; childId: string; borrowId: string }> = []
    const soloEditTasks: Array<{ item: (typeof batchOutcome.approvedEdits)[number]; child: Task }> = []

    const formatGrantNote = (
      name: string,
      mode: 'readonly' | 'edit',
      reusedIssueGrant: boolean | undefined,
      applied?: 'subordinate' | 'consultant',
      err?: string
    ) => {
      if (reusedIssueGrant) return
      if (applied === 'subordinate') {
        grantNotes.push(`- 用户已同时将「${name}」正式加入你的名下队员（后续可直接调用 \`agentdeck_dispatch_worker\` / \`agentdeck_investigate\`，无需再次借调）。`)
      } else if (applied === 'consultant') {
        grantNotes.push(`- 用户已同时将「${name}」正式加入你的可咨询专员（可直接调用 \`agentdeck_consult_captain\`），且在本 Issue 内已自动成为你的只读临时队员（后续可直接调用 \`agentdeck_investigate\` / \`agentdeck_dispatch_worker\`，无需再次审批）。`)
      } else if (err) {
        grantNotes.push(`- 「${name}」已获批成为你在本 Issue 的临时队员（后续本 Issue 内无需再次审批），但同步加入永久编制失败：${err}。`)
      } else if (mode === 'edit') {
        grantNotes.push(`- 「${name}」已获批成为你在本 Issue 的临时队员（可改代码 + 只读调查）；后续在本 Issue 内（含阶段接力）可直接通过 \`agentdeck_dispatch_worker\` / \`agentdeck_investigate\` 调用，无需再次审批。`)
      } else {
        grantNotes.push(`- 「${name}」已获批成为你在本 Issue 的临时队员（仅限只读）；后续在本 Issue 内（含阶段接力）可直接通过 \`agentdeck_investigate\` 或 \`agentdeck_dispatch_worker\`（自动以共享只读运行）调用，无需再次审批。`)
      }
    }

    for (const ro of batchOutcome.readonlyResults) {
      formatGrantNote(ro.targetName, 'readonly', ro.reusedIssueGrant, ro.grantApplied, ro.grantError)
    }

    for (const editItem of batchOutcome.approvedEdits) {
      formatGrantNote(editItem.targetName, 'edit', editItem.reusedIssueGrant, editItem.grantApplied, editItem.grantError)
      const delegateCall: DelegateCall = {
        to: editItem.targetName,
        prompt: editItem.call.prompt,
        ...(editItem.call.background ? { background: editItem.call.background } : {}),
        ...(editItem.call.reason ? { reason: editItem.call.reason } : {}),
        ...(editItem.call.sparse ? { sparse: editItem.call.sparse } : {}),
        ...(editItem.call.summary ? { summary: true } : {}),
        ...(editItem.call.thinking ? { thinking: editItem.call.thinking } : {}),
        ...(editItem.call.invalidThinking ? { invalidThinking: editItem.call.invalidThinking } : {})
      }
      const child = await this.ports.childSpawner
        .spawnDelegateChild(taskId, delegateCall, claim.runId, { allowBorrowedTarget: true, borrow: editItem.meta })
        .catch((err) => {
          this.ports.note(taskId, `⚠ 编外改代码借调建单异常（${editItem.targetName}）：${err instanceof Error ? err.message : String(err)}`, expected)
          return null
        })
      if (!this.ports.isCurrentRun(claim)) return { handled: false, abandoned: true }
      if (!child) {
        this.ports.borrowService()!.markEditRecordSettled(editItem.borrowId, 'failed', { error: '建立隔离 worktree 借调子单失败' })
        editFailedNotes.push(`- 借调「${editItem.targetName}」（可改代码）已获用户批准，但建立隔离 worktree 子单失败，请改由其他方式处理。`)
        continue
      }
      this.ports.borrowService()!.markEditRecordRunning(editItem.borrowId, child.id)
      if (canRouteEditToDelegation) {
        this.ports.registerExternalSpawn(taskId, delegateCall, child, expected)
        delegatedEdits.push({ name: editItem.targetName, childId: child.id, borrowId: editItem.borrowId })
      } else {
        soloEditTasks.push({ item: editItem, child })
      }
    }

    // solo 宿主无 submit_review 工具：直接在此等待已批准的 edit 子单完成、自动提交并按配置合入后一并回灌
    const soloEditReports: FeedbackReport[] = []
    if (soloEditTasks.length > 0) {
      try {
        const firstSoloId = soloEditTasks[0]?.child.id
        this.ports.suspendForWait(taskId, claim, {
          reason: 'borrowing',
          waitingCount: soloEditTasks.length,
          ...(firstSoloId ? { targetId: firstSoloId } : {}),
          detail: `等待 ${soloEditTasks.length} 个改代码借调子单完成`
        })
        const exit = await waitForChildTasks(
          {
            ids: () => soloEditTasks.map((s) => s.child.id),
            get: (id) => this.ports.store.get(id),
            isSettled: (t) => t.status === 'done' || t.status === 'cancelled' || (t.status === 'failed' && !this.ports.hasPendingRetry(t.id)),
            active: () => this.ports.isCurrentRun(claim),
            onHeartbeat: ({ elapsedMs, live }) => {
              this.ports.note(taskId, `⏳ 仍有 ${live.length} 个改代码借调子单执行中（已等待 ${Math.round(elapsedMs / 1000)}s）…`, expected)
            }
          },
          { pollMs: 300, totalCapMs: waitTotalCapMs(), heartbeatMs: 30_000 }
        )
        if (!this.ports.isCurrentRun(claim) || exit === 'inactive') return { handled: false, abandoned: true }
      } finally {
        await this.ports.resumeFromWait(taskId, claim)
      }

      const tracker = this.ports.opts().autoMergeToBase === true ? this.ports.getOrCreateMergeTracker(taskId, claim.runId) : null
      for (const { item, child } of soloEditTasks) {
        const latest = this.ports.store.get(child.id) ?? child
        let mergeNote = ''
        if (latest.status === 'done' && latest.worktree) {
          const landed = await commitAllDetailed(latest.worktree.path, latest.id, latest.worktree).catch(error => ({ failed: true, reason: String(error) }))
          if (landed.failed) {
            mergeNote = `\n\n> 隔离工作树落盘失败，已保留现场。${landed.reason}`
          } else if (tracker) {
            const mergeRes = await mergeChildToBase(this.ports.autoMergePorts(), tracker, {
              leaderTaskId: taskId,
              childId: latest.id,
              seq: 0,
              expectedLeader: expected,
              trigger: 'loop_end',
              isActive: () => this.ports.isCurrentRun(claim)
            }).catch(() => null)
            if (mergeRes?.status === 'merged') {
              mergeNote = `\n\n> 改动已应用到 ${mergeRes.targetBranch ?? ''} 工作区，未提交。`
            } else if (!mergeRes || mergeRes.status === 'failed') {
              mergeNote = `\n\n> 应用失败，已保留来源。${mergeRes?.message || '请检查工作树状态'}`
            } else if (mergeRes.status === 'fallback_conflict' || mergeRes.status === 'fallback_dirty') {
              mergeNote = `\n\n> 子分支 \`${latest.worktree.branch}\` 已保留（未自动合入主分支：${mergeRes.status}）。`
            }
          } else {
            mergeNote = `\n\n> 改动已保留在隔离分支 \`${latest.worktree.branch}\`。`
          }
        }
        const statBlock = latest.gitStat?.trim() ? `\n\n\`\`\`\n${latest.gitStat.trim()}\n\`\`\`` : ''
        const body = `${latest.result?.trim() || (latest.error ? `（失败：${latest.error}）` : '（未返回文字内容）')}${statBlock}${mergeNote}`
        soloEditReports.push(runState.registry.registerBorrowReport({
          sourceTaskId: latest.id,
          ...(latest.runId ? { sourceRunId: latest.runId } : {}),
          borrowId: item.borrowId,
          title: latest.title,
          worker: item.targetName,
          status: latest.status,
          fullText: body
        }))
      }
    }

    const registeredReports: FeedbackReport[] = [
      ...batchOutcome.readonlyResults.map((r) => runState.registry.registerBorrowReport({
        sourceTaskId: r.childTaskId,
        ...(r.sourceRunId ? { sourceRunId: r.sourceRunId } : {}),
        borrowId: r.borrowId,
        title: r.title,
        worker: r.targetName,
        status: r.status,
        fullText: r.fullText,
        ...(r.copyPath ? { copyPath: r.copyPath } : {}),
        ...(r.copyAbsPath ? { copyAbsPath: r.copyAbsPath } : {}),
        ...(r.copyLocation ? { copyLocation: r.copyLocation } : {})
      })),
      ...soloEditReports
    ]

    const noticeSections: string[] = []
    if (batchOutcome.rejected.length > 0) {
      noticeSections.push(
        '【系统·编外借调未批准】\n' +
        batchOutcome.rejected.map((r) => `- 借调「${r.targetName}」（${r.mode === 'edit' ? '可改代码' : '只读'}）未通过：${r.reason}`).join('\n') +
        '\n请改由名下现有队员、可咨询专员或自行推进（勿原样重复申请被拒绝的借调）。'
      )
    }
    if (grantNotes.length > 0) {
      noticeSections.push(`【系统·团队编制已更新】\n${grantNotes.join('\n')}`)
    }
    if (editFailedNotes.length > 0) {
      noticeSections.push(`【系统·借调建单失败】\n${editFailedNotes.join('\n')}`)
    }
    if (delegatedEdits.length > 0 && (registeredReports.length > 0 || noticeSections.length > 0)) {
      noticeSections.push(
        `【系统·已批准改代码借调在途】\n以下改代码借调子单已获批准并正在隔离 worktree 执行：${delegatedEdits.map((e) => `「${e.name}」`).join('、')}。完成后将照常进入派单回灌供你审核与合入；请勿现在输出最终总结。`
      )
    }

    const freshApprovalCount =
      batchOutcome.readonlyResults.filter((r) => !r.reusedIssueGrant).length +
      batchOutcome.approvedEdits.filter((e) => !e.reusedIssueGrant).length +
      batchOutcome.rejected.length

    // 全部都是已批准且成功挂入 DelegationSession 的 edit 子单，且无只读报告/拒绝/失败要立刻告知：
    // 编制更新直接记入时间线留痕，返回 recheck=true 让 TurnCoordinator 立刻收编并等待 edit 子单完成审核。
    if (!registeredReports.length && !batchOutcome.rejected.length && !editFailedNotes.length && delegatedEdits.length > 0) {
      for (const note of grantNotes) this.ports.note(taskId, note.replace(/^- /, '✅ '), expected)
      runState.budget.borrowCount += freshApprovalCount
      return { handled: false, recheck: true }
    }
    if (!registeredReports.length && !noticeSections.length) {
      return { handled: false }
    }

    const boundaryText = registeredReports.length > 0
      ? '编外借调结果已回灌，等待继续'
      : batchOutcome.rejected.length > 0
        ? '编外借调审批未通过，原因已告知领队'
        : '编外借调状态已回灌，等待继续'
    const pipeline = this.ports.createFeedbackPipeline(taskId, session, claim)
    const plan = buildBorrowFeedbackPlan({
      reports: registeredReports,
      noticeBlock: noticeSections.join('\n\n'),
      transport: 'mcp'
    })
    this.ports.runtimeStatus?.setPhase(taskId, 'delivering_feedback', {
      runId: claim.runId,
      detail: boundaryText,
      afterReply: true
    })
    const delivered = await pipeline.deliver({
      channel: 'borrow',
      requestKey: feedbackDigest(rawCalls.map(call => [call.to, call.mode, call.prompt, call.reason])),
      boundaryText,
      reports: registeredReports,
      ...plan,
      onCommitted: () => {
        runState.budget.borrowCount += freshApprovalCount
      }
    })
    if (!this.ports.isCurrentRun(claim)) return { handled: false, abandoned: true }
    if (!delivered.ok) throw turnErrorWithReason(delivered.error || '编外借调回灌回合失败', delivered.endReason)
    if (delivered.deduplicated || delivered.recovered) return { handled: false }
    return {
      handled: true,
      response: delivered.response ?? '',
      delegationText: delivered.delegationText ?? ''
    }
  }
}
