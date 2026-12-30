// 等待在途子单并回灌本轮汇报。
import type { Task } from '../../shared/types'
import type { TaskExpectation } from '../store'
import { readTurnEndReason, turnErrorWithReason, type BackendTurnResult } from '../backends/types'
import {
  buildRejectNotice,
  summaryFallbackNote,
  workerFullReportComment,
  reportCopyMarkdown,
  fullTextPointerLines,
  childSummaryPrompt,
  REPORT_INLINE_MAX
} from '../prompts'
import { commitAllDetailed, gitRangeStat, worktreeChangeDigest } from '../git'
import { returnSettledChildWorktree } from '../worktree-return'
import { reviewDeliveredChildren } from './review'
import { clampIssueCommentBytes } from '../issue-relay'
import { deliverBoundaryMail, hasBoundaryMail } from '../runner/mail-boundary'
import { waitForChildTasks } from '../execution/child-wait'
import { waitTotalCapMs } from '../execution/wait-policy'
import { countCodepoints } from '../execution/feedback-budget'
import type { McpActiveReportEntry } from '../mcp-delegation-server'
import type { DelegateCall } from '../collab-types'
import { parseRoundNotes, parseReviews } from './protocol'
import {
  GIT_REPORT_STAT_MAX_LINES,
  GIT_REPORT_STAT_MAX_CHARS,
  GIT_REPORT_UNTRACKED_MAX,
  buildGitReportSection,
  type ChildReportBodyInput,
  commitLossReportNote
} from './report'
import type { DelegationWaitResult } from './types'
import { type DelegateRenderSpec, type DelegationSessionRuntime, childVersionExpectation, sameChildVersion } from './runtime'
import { computeChildWriteScopeSection } from './write-scope'
import { persistChildCopy, sendBudgetedDelegateFeedback } from './feedback-send'
import { createRoundRevalidator, createRoundAssembler, postUndeliveredReportExcerpt } from './wait-send'

export async function runDelegationWaitStep(rt: DelegationSessionRuntime): Promise<DelegationWaitResult> {
  const { taskId, session, ctx, runId, task, isMcp, hasRepo, autoMergeToBase, rosterText, state, active, checkActive, note, safeNote, isChildSettled, isSettledFailure, notifyPendingChildren, pendingRejections, acknowledgeRejections, buildPendingSummaries } = rt
  const { store, runner } = ctx
  const { pendingChildren, reportedChildren, deliveredChildExpectations, reviewVerdicts } = state
  if (!active()) {
    state.abandoned = true
    return { handled: false, abandoned: true }
  }
  if (!pendingChildren.size) return { handled: false }
  const round = state.rounds
  const budget = state.budget

    // ---- 等待在途子单（提前失败返回状态机）----
    // 统一子任务等待原语（execution/child-wait）等 pendingChildren（含本批新单与此前尚未汇报的在途单）。
    // 唤醒条件：① 全部终态 → 完整回灌；② 任一单 failed 且仍有在途 → 只把失败单提前回灌；
    // ③ 等待触顶 → 不回灌未终态单，留痕后收场（它们仍带来源运行与未送达标记，领队下次被唤起时进恢复对账）；
    // ④ 运行已不再归属本循环 → abandoned 早退；
    // ⑤ 用户给领队发了运行中指导 → 就地送一回合。送达后交回协调器续跑，未送达则继续等，绝不因此退出等待。
    let deliverIds: string[] = []
    let isEarlyFailureReturn = false
    let mailWake = true
    const waitOnce = () => waitForChildTasks({
      ids: () => [...pendingChildren.keys()],
      get: (id) => store.get(id),
      isSettled: (child) => isChildSettled(child.id),
      wakeIf: (ids) => ids.some(isSettledFailure) || (mailWake && hasBoundaryMail(store, store.get(taskId) ?? task)),
      active,
      onWaiting: (live) => {
        if (live > 0) {
          const firstActive = [...pendingChildren.keys()].find((id) => !isChildSettled(id)) ?? [...pendingChildren.keys()][0]
          ctx.onWaitStart?.({ reason: 'delegating', waitingCount: live, ...(firstActive ? { targetId: firstActive } : {}) })
        } else {
          return ctx.onWaitEnd?.()
        }
      }
    }, ctx.monitorManager ? {
      monitor: {
        manager: ctx.monitorManager,
        identity: { taskId, ...(runId ? { runId } : {}) },
        targetId: `delegate-wait:${taskId}`
      }
    } : undefined)
    let waitExit: Awaited<ReturnType<typeof waitOnce>>
    for (;;) {
      waitExit = await waitOnce()
      if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
      const leader = store.get(taskId)
      if (mailWake && runId && leader?.runId === runId && hasBoundaryMail(store, leader)) {
        const turn = await deliverBoundaryMail(store, { taskId, runId, owner: leader.executionOwner },
          content => runner.sendTurn(taskId, session, content, runId), ctx.pushTask, note)
        if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
        if (turn?.ok) {
          rt.scanTexts = [turn.delegationText ?? '', turn.response]
          rt.finalResponse = turn.response
          return { handled: true, response: turn.response, delegationText: turn.delegationText ?? '', scanTexts: [...rt.scanTexts] }
        }
        // 没发出去的指导仍在排队，本次等待不再为它唤醒，避免空转；发出但未确认的已标失败，不会重投
        if (turn) note('运行中指导未确认送达，保留记录并继续等待子单')
        else mailWake = false
      }
      const ids = [...pendingChildren.keys()]
      if (waitExit !== 'woken' || ids.some(isSettledFailure) || ids.every(isChildSettled)) break
    }
    if (waitExit === 'capped') {
      note(`⚠ 等待在途派单已超过上限（${Math.round(waitTotalCapMs() / 60_000)} 分钟）：仍有 ${pendingChildren.size} 个在途派单未汇报，保留未送达标记；领队下次被唤起时会看到它们的状态对账`)
      return { handled: false, halted: true }
    }
    {
      const pendingIds = [...pendingChildren.keys()]
      const allTerminal = pendingIds.every(isChildSettled)
      const failedIds = pendingIds.filter(isSettledFailure)
      // 仍有在途单（含正挂自动重试退避的单）而本批出现真正终局失败：只把失败单先行回灌，
      // 其余单留在 pendingChildren 等全部终局后统一回灌
      isEarlyFailureReturn = !allTerminal && failedIds.length > 0
      deliverIds = isEarlyFailureReturn ? failedIds : pendingIds
    }
    if (!deliverIds.length) return { handled: false }
    const deliverCalls = new Map<string, DelegateCall>()
    for (const id of deliverIds) {
      const call = pendingChildren.get(id)
      if (call) deliverCalls.set(id, call)
      pendingChildren.delete(id)
    }
    notifyPendingChildren()
    // 单号顺延已汇报总次数之后：提前失败返回与同子单多轮追问均单调递增，绝不撞号
    const seqBase = state.deliveredReportSeq
    state.deliveredReportSeq += deliverIds.length

    // multica「nothing silently discarded」：队员终态（含 failed）即把 worktree 改动 commitAll
    // 落盘到其工作分支，不等集成期——此后即便领队被替换/取消（本循环任何一步早退），
    // 队员的实际改动都已留在可发现的分支提交里，而不是悬在随时可能被清扫的未提交状态。
    // 只对带 worktree 元数据的队员执行（workdir 属于隔离 worktree）；cancelled 不在此列，
    // 其现场保持原样交由保留判定与人工处理。
    // 落盘失败绝不静默（P0：稀疏树 add 曾整批拒收+调用方无视返回值=成果全丢）：具名
    // 时间线注记 + 回灌报告标记（commitLosses 随下方报告组装进正文），现场保留。
    const commitLosses = new Map<string, string>()
    ctx.onRuntimePhase?.('collecting_reports', `落盘并归档 ${deliverIds.length} 个子单报告`)
    for (const id of deliverIds) {
      const c = store.get(id)
      if (!c?.worktree || !c.workdir || c.deliveryHandoff || (c.status !== 'done' && c.status !== 'failed')) continue
      const landed = await commitAllDetailed(c.workdir, c.id, c.worktree)
      if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
      if (landed.failed) commitLosses.set(id, landed.reason)
    }
    for (const [id, reason] of commitLosses) {
      note(`⚠ 单 #${seqBase + deliverIds.indexOf(id) + 1} 的 worktree 改动落盘失败：${reason}——改动未提交到工作分支，现场保留；已随报告标记`)
    }

    // H1b：全文双落、总结轮、报告正文、MCP 全文与送达期望必须绑定同一子单运行快照，
    // 任一异步间隙子单换代或重跑均不得拿旧版摘要/全文给新版运行盖 delegateDeliveredAt。
    const initialSnapshots = new Map<string, { child: Task; expected: TaskExpectation }>()
    for (const id of deliverIds) {
      const c = store.get(id)
      if (c && isChildSettled(id)) {
        initialSnapshots.set(id, { child: c, expected: childVersionExpectation(c) })
      }
    }

    // ---- 全文双落（队员终态即执行，不随摘要回灌的成败）：完整 result 同时落到
    // ① 领队主仓库根 .agentdeck-reports/<单号>.md（info/exclude 忽略，零污染；worktree
    // 内写入经 git-common-dir 归位主仓库根）与 ② 领队 Issue 评论（64KB 通道上限：钳制后
    // 持真实副本路径指引回权威层）。副本先行落盘（权威层），评论只是第二通道；
    // 评论未送达（返回 null）必须留痕降级，绝不静默丢弃。
    const fullTextEntries = new Map<string, { seq: number; issueOk: boolean; copyPath: string; copyAbs: string; copyLocation?: 'repo' | 'userdata'; fullBody: string; expected: TaskExpectation }>()
    for (let idx = 0; idx < deliverIds.length; idx++) {
      const id = deliverIds[idx]
      const snap = initialSnapshots.get(id)
      if (!snap || !store.matches(id, snap.expected)) continue
      const c = snap.child
      if (c.status !== 'done' && c.status !== 'failed' && c.status !== 'cancelled') continue
      const call = deliverCalls.get(id)
      const seq = seqBase + idx + 1
      const fullBody = c.status === 'done'
        ? (c.result ?? '').trim() || '（无最终输出）'
        : `状态 ${c.status}${c.error ? ': ' + c.error : ''}`
      let copyAbs = ''
      let copyRel = ''
      let copyLocation: 'repo' | 'userdata' | undefined
      if (ctx.persistReportCopy || (task.workdir && hasRepo)) {
        // 追问轮副本带轮次后缀（__t2）：首轮 <id>.md 不被覆盖（轮次版本化，GC 按 baseId 清理）
        const turnSuffix = call?.followUpChildId && (call.followUpTurn ?? 2) >= 2 ? `__t${call.followUpTurn ?? 2}` : ''
        const persisted = await persistChildCopy(rt, id, reportCopyMarkdown({
          childId: id, title: c.title, seq, status: c.status, runId: c.runId ?? '', finishedAt: Date.now(), body: fullBody
        }), turnSuffix)
        if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
        if (persisted) {
          copyAbs = persisted.copyAbs
          copyRel = persisted.copyRel
          copyLocation = persisted.copyLocation
        } else if (task.workdir && hasRepo) {
          note(`⚠ 单 #${seq} 的报告副本写入失败（领队工作区不可写），全文仅存 Issue 评论`)
        }
      }
      if (!store.matches(id, snap.expected)) continue
      let issueOk = false
      if (task.issueId) {
        let commentText = workerFullReportComment(c.title, seq, c.status, c.runId ?? '', fullBody)
        const clamped = clampIssueCommentBytes(commentText)
        if (clamped.truncated) {
          commentText = copyRel
            ? `${clamped.text}\n\n…（评论超出 64KB 通道上限已截断，完整全文以报告副本为准：${copyRel}）`
            : copyAbs
              ? `${clamped.text}\n\n…（评论超出 64KB 通道上限已截断，完整全文已持久化留存于托管报告目录）`
              : `${clamped.text}\n\n…（评论超出 64KB 通道上限已截断，且报告副本写入失败，全文未完整留存）`
        }
        const comment = ctx.addIssueComment?.(task.issueId, commentText) ?? null
        issueOk = !!comment
        if (!issueOk) note(`⚠ 单 #${seq} 的全文评论未送达（Issue 不存在或已删除），全文以报告副本与任务时间线为准`)
      }
      fullTextEntries.set(id, { seq, issueOk, copyPath: copyRel, copyAbs, copyLocation, fullBody, expected: snap.expected })
    }

    // ---- summary 层（可选）：派单标了 summary 且结果超回灌界时，在全文双落之后向该
    // 子单会话追加一轮总结请求，产出（≤回灌界才采纳）作为回灌体并前置「非全文」标注。
    // 时序契约：commitAll 与全文双落已在上方完成且行为不变；总结轮不改子单终态；
    // 领队反馈等总结回合完成后才发出（下方回灌组装在此之后）。失败/不支持续轮/
    // 总结仍超长都只按 C 行为回退并注明原因，绝不循环重试。
    const summaryBodies = new Map<string, { expected: TaskExpectation; text: string }>()
    const summaryFallbackNotes = new Map<string, { expected: TaskExpectation; text: string }>()
    for (let idx = 0; idx < deliverIds.length; idx++) {
      const id = deliverIds[idx]
      const snap = initialSnapshots.get(id)
      const call = deliverCalls.get(id)
      if (!snap || snap.child.status !== 'done' || call?.summary !== true) continue
      if (!store.matches(id, snap.expected)) continue
      const fullResult = (snap.child.result ?? '').trim()
      if (!fullResult || countCodepoints(fullResult) <= REPORT_INLINE_MAX) continue
      if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
      const seq = seqBase + idx + 1
      ctx.onRuntimePhase?.('summarizing_worker', `生成子单 #${seq} 摘要（${id}）`)
      let turn: BackendTurnResult | null | undefined
      try {
        turn = await ctx.sendChildSummaryTurn?.(id, childSummaryPrompt())
      } catch {
        turn = null
      }
      if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
      // 总结轮期间子单已换代则丢弃陈旧摘要，绝不跨代复用
      if (!store.matches(id, snap.expected)) continue
      const produced = turn?.ok ? (turn.response ?? '').trim() : ''
      if (produced && countCodepoints(produced) <= REPORT_INLINE_MAX) {
        summaryBodies.set(id, { expected: snap.expected, text: produced })
        note(`单 #${seq} 总结轮已产出（${countCodepoints(produced)} 字），作为回灌体`)
      } else {
        const why = produced ? '总结仍超长' : '总结轮未产出'
        summaryFallbackNotes.set(id, { expected: snap.expected, text: summaryFallbackNote(why) })
        note(`单 #${seq} ${why}，回灌按全文入口指引回退`)
      }
    }

    // 汇报回灌（带单号；审核协议追加）。正文按 C 保底组装：短文原文整段回灌；长文只回
    // git 改动小节 + 全文入口指引（标 summary 的单先走总结轮，产出前置非全文标注）。
    // 任何路径不做切片、不留截断标记；全文已双落，正文不承担携带全文的职责。
    // done 单的 git 小节：集成期 commitAll 在循环之后才跑，此刻 worktree 里是未提交
    // 改动——digest 只读计算（对 worktree 基线 sha diff + 未跟踪列名），让领队不依赖
    // 集成就能「验收」改动面。
    const childSeqMap = new Map<string, number>()
    const deliverExpectations = new Map<string, TaskExpectation>()
    const roundRenderSpecs: DelegateRenderSpec[] = []
    const roundMcpReports: McpActiveReportEntry[] = []
    const roundEntryIndex = new Map<string, { entryIdx: number; mcpIdx: number; workerLabel: string; seq: number }>()
    for (let idx = 0; idx < deliverIds.length; idx++) {
      const id = deliverIds[idx]
      const c = store.get(id)
      const seq = seqBase + idx + 1
      childSeqMap.set(id, seq)
      if (!c) {
        roundRenderSpecs.push({
          seq,
          childId: id,
          workerLabel: 'worker',
          title: 'worker',
          status: 'cancelled',
          bodyInput: { status: 'cancelled', error: 'Task was removed' }
        })
        continue
      }
      const call = deliverCalls.get(id)
      const workerLabel = call?.to ?? c.agentId ?? c.backend
      const snap = initialSnapshots.get(id)
      const versionAligned = !!snap && isChildSettled(id) && store.matches(id, snap.expected)
      if (!versionAligned) {
        // H1b：全文/总结采集之后子单已换代或进入新运行——绝不拿旧版缓存拼正文/MCP 全文，
        // 亦绝不给新运行盖 delegateDeliveredAt，保留未送达以便后续按新版本干净回灌。
        const driftNote = '状态已变化：组装报告期间该子单已进入新运行，本次不确认送达，最新结果留待后续对账'
        roundMcpReports.push({
          seq,
          childId: id,
          worker: workerLabel,
          title: c.title,
          status: c.status,
          fullText: driftNote,
          reviewable: false
        })
        roundRenderSpecs.push({
          seq,
          childId: id,
          workerLabel,
          title: c.title,
          status: c.status,
          bodyInput: { status: c.status },
          overrideBody: driftNote
        })
        continue
      }
      const snapChild = snap.child
      let gitSection: string | null = null
      if (snapChild.status === 'done' && snapChild.worktree && snapChild.workdir && !snapChild.deliveryHandoff) {
        const digest = await worktreeChangeDigest(snapChild.workdir, snapChild.worktree, {
          diffChars: 1200, statLines: GIT_REPORT_STAT_MAX_LINES, statChars: GIT_REPORT_STAT_MAX_CHARS, untrackedNames: GIT_REPORT_UNTRACKED_MAX
        })
        if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
        gitSection = buildGitReportSection(digest)
      }
      // 追问轮增量 stat（preFollowUpSha..HEAD）：领队直接看到本轮追问新增了什么
      let followUpDeltaStat: string | undefined
      if (snapChild.status === 'done' && snapChild.worktree && snapChild.workdir && call?.followUpChildId && call.preFollowUpSha) {
        const range = await gitRangeStat(snapChild.workdir, call.preFollowUpSha, 'HEAD')
        if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
        if (range.ok) {
          followUpDeltaStat = range.stat.trim()
            ? `【追问增量】本轮追问新增文件改动：\n${range.stat}${range.truncated ? '\n…（增量清单截断）' : ''}`
            : '【追问增量】本轮追问未产生新增文件改动'
        }
      }
      const writeScopeSection = await computeChildWriteScopeSection(rt, snapChild, call, commitLosses.get(id))
      if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
      if (!isChildSettled(id) || !store.matches(id, snap.expected)) {
        const liveAfterGit = store.get(id)
        const driftNote = '状态已变化：组装报告期间该子单已进入新运行，本次不确认送达，最新结果留待后续对账'
        const liveStatus = liveAfterGit?.status ?? snapChild.status
        const liveTitle = liveAfterGit?.title ?? snapChild.title
        roundMcpReports.push({
          seq,
          childId: id,
          worker: workerLabel,
          title: liveTitle,
          status: liveStatus,
          fullText: driftNote,
          reviewable: false
        })
        roundRenderSpecs.push({
          seq,
          childId: id,
          workerLabel,
          title: liveTitle,
          status: liveStatus,
          bodyInput: { status: liveStatus },
          overrideBody: driftNote
        })
        continue
      }
      deliverExpectations.set(id, snap.expected)
      reportedChildren.set(id, snapChild)
      const fullCandidate = fullTextEntries.get(id)
      const full = fullCandidate && sameChildVersion(fullCandidate.expected, snap.expected) ? fullCandidate : undefined
      const summaryCandidate = summaryBodies.get(id)
      const matchedSummary = summaryCandidate && sameChildVersion(summaryCandidate.expected, snap.expected) ? summaryCandidate.text : undefined
      const fallbackCandidate = summaryFallbackNotes.get(id)
      const matchedFallback = fallbackCandidate && sameChildVersion(fallbackCandidate.expected, snap.expected) ? fallbackCandidate.text : undefined
      const bodyInput: ChildReportBodyInput = {
        status: snapChild.status,
        result: snapChild.result,
        error: snapChild.error,
        gitSection,
        followUpDeltaStat,
        ...(writeScopeSection ? { writeScopeSection } : {}),
        pointers: full ? fullTextPointerLines(full.copyPath, full.issueOk, full.seq) : [],
        summary: matchedSummary,
        summaryFallbackNote: matchedFallback,
        sparseDirs: snapChild.worktree?.sparseDirs,
        commitLossNote: commitLosses.has(id) ? commitLossReportNote(commitLosses.get(id)!) : undefined,
        thinking: snapChild.thinking
      }
      // MCP 模式逐单计算「可追问」并随报告/回灌条目暴露（childReportEntry 第 5 参数仅此模式传 meta）
      const followMeta = isMcp && ctx.canFollowUpChild
        ? (() => {
            const gate = snapChild.deliveryHandoff ? { ok: false, reason: '原子单未移交执行权' } : ctx.canFollowUpChild!(snapChild)
            return {
              childId: id,
              canFollowUp: gate.ok,
              ...(gate.ok ? {} : (gate.reason ? { followUpUnavailableReason: gate.reason } : { followUpUnavailableReason: '当前状态不可追问' })),
              ...(call?.followUpTurn && call.followUpTurn >= 2 ? { followUpTurn: call.followUpTurn } : {})
            }
          })()
        : undefined
      const isObserveOnly = call?.recoveryMode === 'observe' || (state.observeOnlyChildIds.has(id) && !call?.followUpChildId)
      const mcpIdx = roundMcpReports.length
      roundMcpReports.push({
        seq,
        childId: id,
        worker: workerLabel,
        title: snapChild.title,
        status: snapChild.status,
        fullText: full?.fullBody ?? (snapChild.status === 'done' ? (snapChild.result ?? '').trim() || '（无最终输出）' : `状态 ${snapChild.status}${snapChild.error ? ': ' + snapChild.error : ''}`),
        ...(full?.copyPath ? { copyPath: full.copyPath } : {}),
        reviewable: !isObserveOnly && snapChild.status === 'done',
        expected: snap.expected,
        ...(followMeta ? { canFollowUp: followMeta.canFollowUp, ...(followMeta.followUpUnavailableReason ? { followUpUnavailableReason: followMeta.followUpUnavailableReason } : {}) } : {})
      })
      const entryIdx = roundRenderSpecs.length
      roundRenderSpecs.push({ seq, childId: id, workerLabel, title: snapChild.title, status: snapChild.status, expected: snap.expected, bodyInput, followMeta })
      roundEntryIndex.set(id, { entryIdx, mcpIdx, workerLabel, seq })
    }
    // ---- 归池时机前移（大仓根因——多轮派单时每单都等到集成段才归还，逐单付全量建树
    // 全款）：子单终态（commitAll 成功 + 全文双落 + 总结与报告采集之后）即尝试归池，同会话下一轮派单
    // 换基线秒级复用。沿用 reclaimWorktree(repool) 既有条件语义零放宽：世代有效、非 force、
    // 托管分支、容量、clean（commitAll 已落盘即 clean；落盘失败的树不干净自然 retained
    // 留现场）；cancelled 不在此列（现场保留契约不变）；集成仍按分支合并——归池只 detach
    // 不删分支，集成分支合并不受影响；崩溃恢复与现状一致（同一 releaseWorktreeToPool
    // 通道，owner=池标记 + poolProcess，启动清扫照旧回收）。归池成败与原因都落时间线。
    for (let idx = 0; idx < deliverIds.length; idx++) {
      const id = deliverIds[idx]
      const c = reportedChildren.get(id)
      if (c?.deliveryHandoff) continue
      const returned = await returnSettledChildWorktree({ store, host: runner, active }, c)
      if (returned.state === 'abandoned') { state.abandoned = true; return { handled: false, abandoned: true } }
      if (returned.state === 'busy') note(`⚠ 单 #${seqBase + idx + 1} 的执行状态已变化，跳过提前归池`)
      if (returned.state !== 'returned') continue
      if (returned.result.ok && returned.result.status === 'pooled') {
        note(`单 #${seqBase + idx + 1} worktree 已提前归池（下一轮派单秒级换基线复用；集成仍按分支合并）`)
      } else {
        note(`⚠ 单 #${seqBase + idx + 1} 提前归池未成（${returned.result.reason ?? returned.result.status}），现场按既有回收语义处理`)
      }
      if (returned.child) reportedChildren.set(id, returned.child)
    }

    // 拒单随报告捎带：只靠「整轮零新单」兜底送达的话，领队每轮都有新单时永远收不到，
    // 会带着「该单在途」的幻觉继续排计划（iss_t_mu5t2em6_ymbllw 实测：混合轮里一单被拒，
    // 领队连着多轮评估「仍在途等回灌」，该工作项无人领）。take 即清空，兜底通道不会重复送。
    const rideAlongRejects = pendingRejections()
    let rejectNotice = ''
    if (rideAlongRejects.length) {
      note(`⚠ ${rideAlongRejects.length} 条派单被拒（未建单），原因随报告回灌给领队改派`)
      rejectNotice = buildRejectNotice(rideAlongRejects, rosterText, isMcp ? 'mcp' : 'prompt')
    }
    const remainingPending = isEarlyFailureReturn ? buildPendingSummaries() : []
    const budgetExhausted = isEarlyFailureReturn && round >= budget
    if (budgetExhausted) runner.suspendDelegateSpawns?.(taskId)
    const resultNote = isEarlyFailureReturn
      ? `⚡ 检测到 ${deliverIds.length} 个派单失败，已先行回灌领队（另有 ${remainingPending.length} 个派单尚未完成，继续等待）`
      : `第 ${round} 轮结果已回灌，等待领队继续`
    const roundNotePrefix = isEarlyFailureReturn ? '领队评估' : `第 ${round} 轮评估`
    const revalidateRoundBeforeSend = createRoundRevalidator(rt, { deliverExpectations, roundRenderSpecs, roundMcpReports, roundEntryIndex })
    const buildRoundAnchor = () => ctx.buildTurnAnchor?.({
      remainingRounds: Math.max(0, budget - round),
      activeReportSeqs: isEarlyFailureReturn ? [] : roundMcpReports.filter((r) => r.reviewable).map((r) => r.seq)
    }) ?? ''
    let delivered = false
    try {
      ctx.onRuntimePhase?.('delivering_feedback', resultNote)
      const turn = await sendBudgetedDelegateFeedback(rt, {
        channel: isEarlyFailureReturn ? 'delegate_early_fail' : 'delegate',
        boundaryText: resultNote,
        specs: roundRenderSpecs,
        anchor: buildRoundAnchor,
        revalidateBeforeSend: revalidateRoundBeforeSend,
        receipts: deliverExpectations,
        onAcknowledge: () => {
          acknowledgeRejections(rideAlongRejects.length)
          // 兼容无事务的旧宿主。正常路径的子单送达戳已绑定总确认事务。
          if (typeof store.transaction !== 'function') {
            runner.acknowledgeDelegateReceipts?.(taskId, runId, [...deliverExpectations.keys()], deliverExpectations)
          }
        },
        assemble: createRoundAssembler(ctx, { isMcp, isEarlyFailureReturn, rejectNotice, remainingPending, budgetExhausted })
      })
      const structuredTurnErr = !turn.ok && turn.endReason ? turnErrorWithReason(turn.error || '回灌回合失败', turn.endReason) : undefined
      if (!checkActive(structuredTurnErr)) { state.abandoned = true; return { handled: false, abandoned: true } }
      if (!turn.ok) throw structuredTurnErr ?? turnErrorWithReason(turn.error || '回灌回合失败', turn.endReason)
      delivered = true
      for (const [cid, exp] of deliverExpectations) {
        if (store.matches(cid, exp) && (typeof store.transaction !== 'function' || store.get(cid)?.delegateDeliveredAt)) {
          deliveredChildExpectations.set(cid, exp)
        }
      }
      // 重启补签没有新的模型回复，保留本轮原始回复，避免重复解析派单或审核动作。
      if (turn.recovered || turn.deduplicated) return { handled: false }
      const mcpActions = isMcp ? ctx.drainMcpRoundActions?.() : undefined
      for (const r of mcpActions?.reviews ?? []) reviewVerdicts.set(r.childId, { verdict: r.verdict, ...(r.note ? { note: r.note } : {}) })
      if (!isMcp) {
        for (const n of parseRoundNotes(turn.response)) {
          note(`${roundNotePrefix}：${n.outcome}${n.reason ? ' — ' + n.reason : ''}`)
        }
        rt.turnNotesAlreadyLogged = true
      }
      // 处理审核结论（MCP 模式已在 agentdeck_submit_review 调用时实时落看板，此处仅补记未审核条目）
      const mcpReviewedIds = new Set((mcpActions?.reviews ?? []).map((r) => r.childId))
      const reviews = isMcp ? [] : parseReviews(turn.response)
      const settledReviews = await reviewDeliveredChildren({
        store, note, active, observeOnlyChildIds: state.observeOnlyChildIds, reviewVerdicts: state.reviewVerdicts,
        applyReview: ctx.applyReview, ...(autoMergeToBase ? { readReviewSources: ctx.readReviewSources, trackReview: ctx.trackReview, mergeApproved: ctx.mergeApproved } : {})
      }, deliverIds.map((childId) => ({ childId, seq: childSeqMap.get(childId) ?? 0, call: deliverCalls.get(childId) })), deliverExpectations, reviews, mcpReviewedIds)
      if (!settledReviews) { state.abandoned = true; return { handled: false, abandoned: true } }
      rt.scanTexts = [turn.delegationText ?? '', turn.response]
      rt.finalResponse = turn.response
      void session
      return { handled: true, response: turn.response, delegationText: turn.delegationText ?? '', scanTexts: [...rt.scanTexts] }
    } catch (e) {
      const endReason = readTurnEndReason(e)
      if (!checkActive(endReason ? e : undefined)) { state.abandoned = true; return { handled: false, abandoned: true } }
      safeNote(`⚠ 回灌失败: ${e instanceof Error ? e.message : String(e)}`)
      // 重试保留原批次。结构化退场或已进入审核时沿用原收尾路径，避免二次读盘覆盖退场原因。
      if (!delivered && !endReason) {
        for (const [id, call] of deliverCalls) {
          if (!pendingChildren.has(id)) pendingChildren.set(id, call)
        }
        notifyPendingChildren()
      }
      postUndeliveredReportExcerpt(rt)
      if (pendingChildren.size) safeNote(`仍有 ${pendingChildren.size} 个在途派单未汇报，保留未送达标记；领队下次被唤起时会看到它们的状态对账`)
      // 后台等待触顶/监测降级必须原样重抛（读写 EIO 绝不得覆盖 endReason），禁止回退旧回复进而 finalizeDone 伪造整单成功
      if (endReason) throw e
      return { handled: false, halted: true }
    }
}
