// 单 Run 外层动作闭环调度器（TurnCoordinator · Batch 3）：
// 严格纯 Node 模块（零运行时 import runner / delegate / service / electron，严守单向依赖）。
// 职责：
// - 取代 runner.ts#completeTurn 原有的单向流水线（delegate → council → investigate → consult），
//   以统一 while 闭环按 P0..P6 优先级收口所有已受理动作，彻底消灭「先调查/咨询/开会后再派单或再开会变孤儿单」；
// - 每轮回灌后统一同步审核结论与评估记录（P1），确保任何非派单回灌回合内提交的 submit_review(fail) 不漏网；
// - 兜底处理 ask_user 停靠（P3：先登记未送达回执再停靠，不与后台等待竞态）；
// - 统一执行全局 feedbackTurns 保险上限防死循环；
// - 通过 finally 保证同一 Run 无论正常收口、预算触顶、问询停靠或异常退出，均执行唯一一次 Git 集成收尾。
import type { RunFeedbackState } from './feedback-store'

/** 默认全局单 Run 回灌回合数保险上限（防止跨通道往返死循环） */
export const DEFAULT_MAX_FEEDBACK_TURNS = 32

/** 按运行配置计算本 Run 的全局回灌保险上限（允许测试显式覆盖小值做压测） */
export function computeMaxFeedbackTurns(opts?: {
  explicitMaxFeedbackTurns?: number
  delegateMaxRounds?: number
  maxConsults?: number
  maxCouncils?: number
}): number {
  if (typeof opts?.explicitMaxFeedbackTurns === 'number' && Number.isFinite(opts.explicitMaxFeedbackTurns)) {
    return Math.max(1, Math.floor(opts.explicitMaxFeedbackTurns))
  }
  const delegateRounds = Math.max(1, Math.floor(opts?.delegateMaxRounds ?? 6))
  const consults = Math.max(0, Math.floor(opts?.maxConsults ?? 5))
  const councils = Math.max(0, Math.floor(opts?.maxCouncils ?? 3))
  return Math.max(DEFAULT_MAX_FEEDBACK_TURNS, delegateRounds * 3 + consults + councils * 2 + 8)
}

export interface TurnOutputSnapshot {
  response: string
  delegationText?: string
  scanTexts: string[]
}

export interface DelegateAdoptionResult {
  abandoned: boolean
  bailed: boolean
  budgetTailHandled: boolean
  adoptedCount: number
  hasRejections: boolean
  /** bail 政策拒单回灌或 collectBudgetTail 收尾回灌产生了新回合输出时携带 */
  turnOutput?: TurnOutputSnapshot
}

export interface ChannelTurnResult {
  handled: boolean
  abandoned?: boolean
  halted?: boolean
  response?: string
  delegationText?: string
  scanTexts?: string[]
  /** 已有派单成果时非派单通道回灌失败：已记录告警并同步审核，仍有在途派单则转去等派单，否则终止闭环进入唯一一次 Git 集成收尾 */
  softFailed?: boolean
  /** 本步未产生新领队回复，但已入队新的子任务（如审批通过的 edit 借调），需回到循环顶部收编并等待 */
  recheck?: boolean
}

export interface TurnCoordinatorPorts {
  readonly runState: RunFeedbackState
  readonly transport: 'mcp' | 'prompt'
  readonly maxFeedbackTurns: number
  readonly isActive: () => boolean
  readonly isPendingQuestion: () => boolean
  readonly note: (text: string) => void

  /** P1：同步本回合提交的审核结论（MCP submit_review）与评估记录（Prompt <round>） */
  readonly syncTurnFeedback: (responseText: string) => void

  /** P2a：按需激活委派会话（支持首回合即领队，或先调查/咨询/开会后再动态派单） */
  readonly ensureDelegation?: (scanTexts: readonly string[]) => Promise<boolean>
  /** P2b：吸收 Prompt 模式回合文本里的非派单标记（<investigate> / <consult>）进统一动作收件箱 */
  readonly absorbPromptActions?: (scanTexts: readonly string[], finalText: string) => { finalText: string; scanTexts: string[] }
  /** P2c：收编本回合已受理派单/追问（含流式建单与 MCP 异步建树），并处理护栏 bail / 预算收尾 */
  readonly adoptDelegation?: (scanTexts: readonly string[], latestResponse: string) => Promise<DelegateAdoptionResult>
  /** 查询是否存在尚未完成汇报的在途委派子单 */
  readonly hasPendingDelegationChildren?: () => boolean
  /** 在途委派子单里是否已有终局失败的单（真则派单等待插队到 investigate/borrow/consult/council 之前，先行回灌失败单） */
  readonly hasSettledDelegationFailure?: () => boolean
  /** 关闭后续流式/MCP 新建派单 */
  readonly suspendDelegationSpawns?: () => void
  /** P6：幂等执行唯一一次委派收尾（遗留拒单 + Git 集成） */
  readonly finalizeDelegation?: (finalResponse: string, scanTexts: readonly string[]) => Promise<string | undefined>

  /** P3：防御性兜底 ask_user 混合态——清理未执行的挂起非派单动作并返回摘要列表用于留痕 */
  readonly dropDeferredActionsForAskUser?: () => string[]

  /** P4：零新单/全被拒时的委派拒单回灌 */
  readonly deliverDelegationRejections?: () => Promise<ChannelTurnResult>

  /** P5 待处理探针（用于判断自然退出还是触发 feedbackTurns 保险上限） */
  readonly hasPendingInvestigate?: () => boolean
  readonly hasPendingBorrow?: () => boolean
  readonly hasPendingConsult?: () => boolean
  readonly hasPendingCouncil?: () => boolean

  /** P5 五通道单步执行（优先级：investigate → borrow → consult → council → delegate） */
  readonly runInvestigateStep?: () => Promise<ChannelTurnResult>
  readonly runBorrowStep?: () => Promise<ChannelTurnResult>
  readonly runConsultStep?: () => Promise<ChannelTurnResult>
  readonly runCouncilStep?: () => Promise<ChannelTurnResult>
  readonly runDelegationWaitStep?: () => Promise<ChannelTurnResult>

  /** 最终展示文本清理（如 Prompt 模式剥离残留协议标记） */
  readonly formatFinalText?: (finalText: string) => string
}

export interface TurnCoordinatorResult {
  /** 所有动作自然收口，才允许发起收尾核对。 */
  settled?: boolean
  finalText: string
  scanTexts: string[]
  abandoned: boolean
  parkedForUserQuestion: boolean
  budgetCapped: boolean
  iterations: number
}

export class TurnCoordinator {
  private readonly ports: TurnCoordinatorPorts

  constructor(ports: TurnCoordinatorPorts) {
    this.ports = ports
  }

  async run(initial: TurnOutputSnapshot): Promise<TurnCoordinatorResult> {
    const { ports } = this
    let finalText = initial.response
    let scanTexts: string[] = initial.scanTexts.length
      ? [...initial.scanTexts]
      : [initial.delegationText ?? '', initial.response]
    let abandoned = false
    let parkedForUserQuestion = false
    let budgetCapped = false
    let iterations = 0
    let delegationActive = false
    let delegationHalted = false
    let settled = false
    // 其他通道回灌失败但派单仍在途：先停这些通道去等派单，派单回灌成功后再恢复
    let channelsPaused = false

    const maxFeedbackTurns = Math.max(1, Math.floor(ports.maxFeedbackTurns))
    const maxLoopIterations = Math.max(64, maxFeedbackTurns * 4)

    const applyTurn = (res: { response?: string; delegationText?: string; scanTexts?: string[] }) => {
      if (res.response !== undefined) finalText = res.response
      if (res.scanTexts) {
        scanTexts = [...res.scanTexts]
      } else if (res.response !== undefined || res.delegationText !== undefined) {
        scanTexts = [res.delegationText ?? '', res.response ?? finalText]
      }
    }

    try {
      // 首回合尝试按角色初始化委派会话（保持首回合深度/预算护栏与既有语义一致）
      if (ports.ensureDelegation) {
        delegationActive = await ports.ensureDelegation(scanTexts)
        if (!ports.isActive()) {
          abandoned = true
          return { finalText, scanTexts, abandoned: true, parkedForUserQuestion: false, budgetCapped: false, iterations }
        }
      }

      while (iterations < maxLoopIterations) {
        // P0：取消 / 换 Run / 失归属立刻止损
        if (!ports.isActive()) {
          abandoned = true
          break
        }
        iterations++

        // P1：每轮先采集审核与评估，任何回灌回合内提交的 fail 结论均实时入账
        ports.syncTurnFeedback(finalText)

        // P2a：动态激活委派会话（如先调查/先咨询/先开会后再首次发出派单）
        if (!delegationActive && ports.ensureDelegation) {
          delegationActive = await ports.ensureDelegation(scanTexts)
          if (!ports.isActive()) {
            abandoned = true
            break
          }
        }

        // P2b：Prompt 模式将本回合文本中的 <investigate>/<consult> 收编进统一收件箱，避免多标记互覆丢单
        if (ports.absorbPromptActions) {
          const absorbed = ports.absorbPromptActions(scanTexts, finalText)
          finalText = absorbed.finalText
          scanTexts = absorbed.scanTexts
        }

        // P2c：收编本回合已受理派单/追问（含流式提前建单与 MCP 异步建树），并处理护栏 bail / 预算收尾
        let adoptedNewThisTurn = false
        let hasRejections = false
        if (delegationActive && !delegationHalted && ports.adoptDelegation) {
          const adopted = await ports.adoptDelegation(scanTexts, finalText)
          if (adopted.abandoned || !ports.isActive()) {
            abandoned = true
            break
          }
          if (adopted.bailed) delegationHalted = true
          if (adopted.budgetTailHandled) delegationHalted = true
          if (adopted.turnOutput) {
            applyTurn(adopted.turnOutput)
            continue
          }
          if (adopted.adoptedCount > 0) adoptedNewThisTurn = true
          hasRejections = adopted.hasRejections
        }

        // P3：ask_user 停靠检查（防御性兜底历史/并发混合态：先登记未送达回执再停靠）
        if (ports.isPendingQuestion()) {
          const deferred = ports.dropDeferredActionsForAskUser?.() ?? []
          if (deferred.length) {
            ports.note(`⚠ 当前回合已向用户提问并进入等待选择态，以下未执行动作已登记未送达并暂停继续回灌：${deferred.join('、')}`)
          }
          if (ports.hasPendingDelegationChildren?.()) {
            ports.note('⚠ 当前回合已向用户提问并进入等待选择态，仍在途的派单子任务保留未送达标记，待用户提交选择续聊时自动对账回灌')
          }
          parkedForUserQuestion = true
          break
        }

        const wantRejectFeedback = delegationActive && !delegationHalted && !adoptedNewThisTurn && hasRejections && !!ports.deliverDelegationRejections
        const wantInvestigate = !channelsPaused && Boolean(ports.hasPendingInvestigate?.())
        const wantBorrow = !channelsPaused && Boolean(ports.hasPendingBorrow?.())
        const wantConsult = !channelsPaused && Boolean(ports.hasPendingConsult?.())
        const wantCouncil = !channelsPaused && Boolean(ports.hasPendingCouncil?.())
        const wantDelegateWait = Boolean(delegationActive && !delegationHalted && ports.hasPendingDelegationChildren?.() && ports.runDelegationWaitStep)

        if (!wantRejectFeedback && !wantInvestigate && !wantBorrow && !wantConsult && !wantCouncil && !wantDelegateWait) {
          // 全部通道均无待执行动作 → 闭环自然收口
          settled = !delegationHalted && !channelsPaused
          break
        }

        // 全局 feedbackTurns 保险上限：仅在仍有待回灌工作时触发拦截，不影响恰好在末轮正常收尾的 Run
        if (ports.runState.budget.feedbackTurns >= maxFeedbackTurns) {
          budgetCapped = true
          ports.suspendDelegationSpawns?.()
          ports.note(`⚠ 本次运行回灌总次数已达保险上限（${maxFeedbackTurns} 次），停止继续自动回灌并进入收尾`)
          break
        }

        // P4：零新单/全被拒时的委派拒单回灌（有新建单时拒单随报告捎带）
        if (wantRejectFeedback && ports.deliverDelegationRejections) {
          const rejRes = await ports.deliverDelegationRejections()
          if (rejRes.abandoned || !ports.isActive()) {
            abandoned = true
            break
          }
          if (rejRes.handled) {
            applyTurn(rejRes)
            continue
          }
        }

        // P5：统一动作闭环（按优先级 investigate → consult → council → delegate）
        // 例外：在途派单里已有终局失败单时，派单等待插队——它只会把失败单先行回灌（其余在途单留在
        // pendingChildren），避免被可能长达数十分钟的调查/借调/咨询/会议等待饿死。未提供的动作不被消费，
        // 领队处理完失败单的下一轮迭代照常继续。
        let delegateAttempted = false
        const delegateFailureFirst = async (): Promise<boolean> => {
          if (!wantDelegateWait || delegateAttempted || !ports.hasSettledDelegationFailure?.() || !ports.runDelegationWaitStep) return false
          delegateAttempted = true
          const dlgRes = await ports.runDelegationWaitStep()
          if (dlgRes.abandoned || !ports.isActive()) {
            abandoned = true
            return true
          }
          if (dlgRes.halted) {
            delegationHalted = true
            return true
          }
          if (dlgRes.handled) {
            channelsPaused = false
            applyTurn(dlgRes)
          }
          return dlgRes.handled
        }
        if (wantDelegateWait && ports.hasSettledDelegationFailure?.()) {
          if (await delegateFailureFirst()) continue
        }

        if (wantInvestigate && ports.runInvestigateStep) {
          const invRes = await ports.runInvestigateStep()
          if (invRes.abandoned || !ports.isActive()) {
            abandoned = true
            break
          }
          if (invRes.softFailed) {
            if (!wantDelegateWait) break
            channelsPaused = true
            continue
          }
          if (invRes.handled) {
            applyTurn(invRes)
            continue
          }
          // 调查等待中途被在途派单的终局失败唤醒而让位（handled=false）：失败单先回灌，
          // 未完成的调查留到下一轮续等
          if (await delegateFailureFirst()) continue
        }

        if (wantBorrow && ports.runBorrowStep) {
          if (await delegateFailureFirst()) continue
          const brwRes = await ports.runBorrowStep()
          if (brwRes.abandoned || !ports.isActive()) {
            abandoned = true
            break
          }
          if (brwRes.softFailed) {
            if (!wantDelegateWait) break
            channelsPaused = true
            continue
          }
          if (brwRes.handled) {
            applyTurn(brwRes)
            continue
          }
          if (brwRes.recheck) {
            continue
          }
        }

        if (wantConsult && ports.runConsultStep) {
          if (await delegateFailureFirst()) continue
          const cnsRes = await ports.runConsultStep()
          if (cnsRes.abandoned || !ports.isActive()) {
            abandoned = true
            break
          }
          if (cnsRes.softFailed) {
            if (!wantDelegateWait) break
            channelsPaused = true
            continue
          }
          if (cnsRes.handled) {
            applyTurn(cnsRes)
            continue
          }
        }

        if (wantCouncil && ports.runCouncilStep) {
          if (await delegateFailureFirst()) continue
          const cclRes = await ports.runCouncilStep()
          if (cclRes.abandoned || !ports.isActive()) {
            abandoned = true
            break
          }
          if (cclRes.softFailed) {
            if (!wantDelegateWait) break
            channelsPaused = true
            continue
          }
          if (cclRes.handled) {
            applyTurn(cclRes)
            continue
          }
        }

        if (wantDelegateWait && !delegateAttempted && ports.runDelegationWaitStep) {
          const dlgRes = await ports.runDelegationWaitStep()
          if (dlgRes.abandoned || !ports.isActive()) {
            abandoned = true
            break
          }
          if (dlgRes.halted) {
            delegationHalted = true
            break
          }
          if (dlgRes.handled) {
            channelsPaused = false
            applyTurn(dlgRes)
            continue
          }
        }

        // 若所有候选项均因护栏/开关跳过（handled=false），退出闭环避免空转
        break
      }

      if (!abandoned && !budgetCapped && iterations >= maxLoopIterations) {
        budgetCapped = true
        ports.suspendDelegationSpawns?.()
        ports.note(`⚠ 本次运行动作闭环迭代次数已达安全上限（${maxLoopIterations} 次），强制收尾`)
      }
    } finally {
      // P6 兜底：无论正常收口、预算触顶、问询停靠还是中途异常，只要本 Run 仍有效，
      // 必须先同步残余审核并执行唯一一次委派 Git 集成收尾！
      if (!abandoned && ports.isActive()) {
        ports.syncTurnFeedback(finalText)
        if (delegationActive && ports.finalizeDelegation) {
          const finalizedText = await ports.finalizeDelegation(finalText, scanTexts)
          if (finalizedText !== undefined && finalizedText.length > 0) {
            finalText = finalizedText
          }
        }
      }
    }

    if (!abandoned && ports.formatFinalText) {
      finalText = ports.formatFinalText(finalText)
    }

    return {
      finalText,
      scanTexts,
      settled,
      abandoned,
      parkedForUserQuestion,
      budgetCapped,
      iterations
    }
  }
}
