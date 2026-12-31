import type { ThinkingLevel } from '../../../shared/types'
import { turnErrorWithReason, type BackendSession, type BackendTurnStamp, type TurnMonitorController } from '../types'
import { buildModelSelectionFromCliConfig as buildModelSelection, modelLevelAdjustment } from '../zcode-config'
import { COMPACT_TERMINAL_TIMEOUT_MS, ZCODE_COMPACT_ALREADY_RUNNING_ERROR, zcodeCompactAlreadyRunning } from './compact'
import { setModelWithLevelFallback } from './config'
import { turnSettleCapMs } from './monitor'
import type { ZcodeTurnContext } from './types'

/** 组装单连接复用型 ZCode 会话（compact / send / stop / detachDegradedTurn / detach / close） */
export function createZcodeSession(ctx: ZcodeTurnContext, sessionId: string): BackendSession {
  const { bg, config, context, monitor, turn } = ctx
  const { bundle, connection, conn, model, thinkingProtocol } = config

  return {
    sessionId,
    turnScoped: true,
    // 逃生舱（与 onLaunch 句柄同一实现）：runner.completeBackgroundWait 的会话级出口
    completeBackgroundWait: bg.completeBackgroundWait,
    // 空闲态原生压缩：session/compact → 等 compaction.terminal 或 state.updated(session_compacted)
    async compact(instructions?: string) {
      if (turn.turnActive || turn.turnInFlight) return { ok: false, error: '当前回合仍在进行，请待回合结束后再压缩上下文' }
      if (context.compactWaiter) return { ok: false, error: '正在压缩会话上下文，请稍候' }
      const waiting = context.waitCompactTerminal(COMPACT_TERMINAL_TIMEOUT_MS)
      try {
        const res = await conn.request('session/compact', {
          sessionId,
          ...(instructions?.trim() ? { instructions: instructions.trim() } : {})
        })
        // 重复触发：服务端立即回报已在压缩中（res.compact.state=already_running），
        // 立刻唤醒 waiter 失败收场，不再干等 120s 超时
        if (zcodeCompactAlreadyRunning(res)) {
          context.wakeCompactWaiter({ ok: false, error: ZCODE_COMPACT_ALREADY_RUNNING_ERROR })
        }
      } catch (error) {
        // 请求被拒（不支持/会话不可压缩）：立刻唤醒 waiter，返回可行动错误
        context.wakeCompactWaiter({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      const result = await waiting
      if (!result.ok) return { ok: false, error: result.error }
      return { ok: true, ...(context.latestContextUsage ? { contextUsage: context.latestContextUsage } : {}) }
    },
    async send(content: string, turnStamp?: BackendTurnStamp, opts?: { thinking?: ThinkingLevel; thinkingProtocol?: string }) {
      // 新回合先立新通道：旧通道连同它的身份一起作废，旧回合的迟到消息带不回新回合
      turn.setTurn(turnStamp)
      // 等待态里的追问与原回合同属一个逻辑回合：委派扫描文本要保留原回合的 <delegate> 标记
      const continuingBgWait = bg.waitingBg
      // 旧回合没等到终态帧就被放弃（超时、超限等）：此刻起它的帧一律作废
      if (!turn.turnActive) turn.closeTurn(turn.liveTurnId)
      // 本回合 supersedes 一切未决的回调回合段与竞态定时器：清掉它们的超时，
      // 避免宽限/排水/静默孤儿定时器误杀新回合
      monitor.clearCallbackCap('released', 'superseded')
      bg.lastBgTerminalAt = 0
      if (bg.bgGraceTimer) { clearTimeout(bg.bgGraceTimer); bg.bgGraceTimer = undefined }
      bg.bgGraceEnded = null
      bg.bgGraceTurnId = ''
      if (bg.bgDrainTimer) { clearTimeout(bg.bgDrainTimer); bg.bgDrainTimer = undefined }
      // 串行化：上一回合仍在跑（调用方已放弃等待/被中断，含回调回合进行中）时，先停掉它
      // 并等终态，否则两个回合的流式事件与终态会互相错配——旧终态误 resolve 新等待、
      // 新终态又被 lastTurnEnd 去重守卫吞掉。回调回合进行中服务端会把直接 send 当
      // steer 丢弃（实测两次），所以 stop-再发是唯一不被吞的路径
      if (turn.turnActive) {
        turn.swallowingStaleTurnEnd = true
        // 切回合撤卡：被放弃旧回合的在途审批立即撤销（迟到决策不再回包，不误答已废弃回合）
        ctx.revokeOpenPermissions?.('turn superseded by new send')
        try {
          // 等待者必须先于 stop 请求注册：被停回合的终态（如回调回合被中断）与 stop 的
          // ack 可能背靠背到达，晚注册会被 flushTurnEndWaiters 空放、白等满 15 秒
          const staleEnded = new Promise<void>((resolve) => {
            const giveUp = setTimeout(resolve, 15000)
            turn.turnEndWaiters.add(() => {
              clearTimeout(giveUp)
              resolve()
            })
          })
          try {
            await conn.request('session/stop', { sessionId })
          } catch {}
          await staleEnded
          // stop 后一直没等到终态也要作废，免得它迟到时收掉新回合
          turn.closeTurn(turn.liveTurnId)
          turn.turnActive = false
        } finally {
          turn.swallowingStaleTurnEnd = false
        }
      } else if (bg.waitingBg) {
        // 等待态（后台任务在跑、没有回合在飞）：不用 stop、不等终态，清掉等待监测句柄直接发；
        // UI 等待栏同步清空（后台任务继续在 CLI 里跑，其回调回合若来按迟到回调处理）
        bg.clearBgWaitTimers('released', 'superseded')
        turn.channel()?.onBackgroundWait?.(null)
      }
      // 同会话热切思考强度：仅档位真实变化时发 session/setModel；失败容错沿用原档，不炸回合
      if (opts?.thinking && opts.thinking !== context.appliedThinking) {
        // 本回合带了协议就用本回合的，否则沿用会话建立时的
        const protocol = opts.thinkingProtocol ?? thinkingProtocol
        try {
          const baseSel = context.selection ?? buildModelSelection(model, connection, opts.thinking, bundle, protocol) ?? buildModelSelection(undefined, undefined, opts.thinking, bundle, protocol)
          if (baseSel) {
            const nextSel = buildModelSelection(model?.trim() ? model : `${baseSel.providerId}/${baseSel.modelId}`, connection, opts.thinking, bundle, protocol) ?? baseSel
            const level = await setModelWithLevelFallback(conn, sessionId, nextSel, opts.thinking)
            context.appliedThinking = opts.thinking
            const adjustment = modelLevelAdjustment(nextSel, opts.thinking, level)
            if (adjustment) turn.emit({ kind: 'status', text: adjustment })
          }
        } catch (error) {
          turn.emit({ kind: 'status', text: `⚠ 思考档位热切失败（沿用原档）：${error instanceof Error ? error.message.slice(0, 120) : String(error)}` })
        }
      }
      turn.currentText = ''
      turn.lastSegment = ''
      turn.lastTurnEnd = null
      turn.lastTurnError = ''
      turn.textOverflowed = false
      context.resetContextTurnState()
      bg.resetBgStartHints()
      if (!continuingBgWait) turn.delegationScanAccum = ''
      turn.turnActive = true
      turn.turnInFlight = true
      turn.liveTurnId = ''
      turn.permissionsStopped = false
      turn.logicalOpen = true
      const capMs = turnSettleCapMs()
      let rejectSettle: (error: Error) => void = () => {}
      const myToken = ++turn.turnToken
      // 新回合 supersedes 旧回合：撤掉旧回合的静默监测，它之后触发时会误清本回合的裁决句柄
      turn.releaseSendSettleCap?.('released', 'superseded')
      // M6：按静默判停交权给统一 MonitorManager('turn')，仅被有归属回合协议消息续命（绝不被 process/resourceSample 续命）
      let sendMonitor: TurnMonitorController | undefined
      let sendReleased = false
      const releaseSettleCap = (
        outcome: 'settled' | 'released' = 'released',
        reason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
      ) => {
        if (sendReleased) return
        sendReleased = true
        const mon = sendMonitor
        sendMonitor = undefined
        if (monitor.sendTurnMonitor === mon) monitor.sendTurnMonitor = undefined
        mon?.finish(outcome, reason)
      }
      const onSettleCapIdle = () => {
        sendReleased = true
        if (monitor.sendTurnMonitor === sendMonitor) monitor.sendTurnMonitor = undefined
        sendMonitor = undefined
        if (turn.turnToken !== myToken) return
        turn.turnResolver = null
        turn.turnActive = false
        turn.flushTurnEndWaiters()
        const budget = capMs >= 120_000 ? `${Math.round(capMs / 60000)} 分钟` : `${Math.round(capMs / 1000)} 秒`
        rejectSettle(new Error(`等待回合结束超时（${budget}无事件）`))
      }
      const p = new Promise<void>((resolve, reject) => {
        rejectSettle = reject
        turn.releaseSendSettleCap = releaseSettleCap
        // 只裁决本回合：stop 后放行的新回合已接管 turnResolver 时，旧回合的终态不再染指共享状态
        turn.turnResolver = (r) => {
          if (turn.turnToken !== myToken) return
          releaseSettleCap(r.ok ? 'settled' : 'released', 'disposed')
          turn.turnActive = false
          turn.flushTurnEndWaiters()
          r.ok ? resolve() : reject(turnErrorWithReason(r.error || '回合失败', r.endReason))
        }
        const openedMonitor = monitor.startTurnMonitor({
          scope: 'zcode-send',
          idleMs: capMs,
          onTimeout: onSettleCapIdle,
          onReleased: (reason) => {
            if (reason === 'shutdown') return
            sendReleased = true
            if (monitor.sendTurnMonitor === sendMonitor) monitor.sendTurnMonitor = undefined
            sendMonitor = undefined
            if (turn.turnToken !== myToken) return
            turn.turnResolver = null
            turn.turnActive = false
            turn.flushTurnEndWaiters()
            rejectSettle(new Error('回合监测已释放'))
          }
        })
        if (!sendReleased) {
          sendMonitor = openedMonitor
          monitor.sendTurnMonitor = openedMonitor
        }
      })
      // 调用方可能已放弃等待（runner 超时/连接死亡时 send 提前失败或被中断），
      // 这时 p 的 rejection 无人接——不挂兜底会以 unhandled rejection 打崩主进程
      p.catch(() => {})
      // send 请求的 ack 与回合终态必须赛跑裁决：若 ack 永远不回（进程半死/响应帧
      // 丢失），旧实现卡在 await conn.request、p 的 30 分钟 rejection 被 catch 兜底
      // 吞掉——send 永久悬挂，任务永久卡在 running。现在 p 先裁决就以上抛收场。
      const reqP = conn.request('session/send', { sessionId, content })
      reqP.catch(() => {})
      let reqError: Error | null = null
      const reqSettled = reqP.then(
        () => 'ack' as const,
        (e) => { reqError = e instanceof Error ? e : new Error(String(e)); throw reqError }
      )
      try {
        const winner = await Promise.race([
          p.then(() => 'turn' as const, (e) => { throw e }),
          reqSettled
        ])
        if (winner === 'ack') await p
        // winner === 'turn'：回合已有裁决（正常结束或超时），ack 的迟到结果不再左右
        // 本回合结论——回合终态是权威，send 请求此后的失败留给下一回合暴露
      } catch (e) {
        // send 请求本身失败或回合超时：撤掉本回合的等待句柄与裁决监测——悬挂的监测
        // 之后触发时会误杀新回合的 turnResolver；裁决权已被新回合接走时，本回合的迟到失败不动共享状态
        releaseSettleCap('released', 'disposed')
        if (turn.releaseSendSettleCap === releaseSettleCap) turn.releaseSendSettleCap = undefined
        if (turn.turnToken === myToken) {
          turn.turnResolver = null
          turn.turnActive = false
          turn.flushTurnEndWaiters()
        }
        throw e
      }
    },
    async stop() {
      // 用户停止撤卡：本回合在途审批全部撤销（进程还活着，连接闸门不受影响）
      turn.permissionsStopped = true
      ctx.revokeOpenPermissions?.('session stopped')
      try {
        await conn.request('session/stop', { sessionId })
      } catch {}
    },
    detachDegradedTurn(reason?: string) {
      ctx.detachDegraded(reason)
    },
    async detach() {
      // 等待中被上层收走会话：逻辑回合随会话一起作废（之后的进程退出通知不再收尾）
      if (bg.waitingBg) turn.logicalOpen = false
      turn.releaseSendSettleCap?.('released', 'disposed')
      bg.clearBgWaitTimers()
      bg.bgLedger.clear()
      turn.channel()?.onBackgroundWait?.(null)
      const result = await conn.kill()
      if (!result.ok) throw new Error(result.error || 'zcode process cleanup failed')
    },
    async close() {
      if (bg.waitingBg) turn.logicalOpen = false
      turn.releaseSendSettleCap?.('released', 'disposed')
      bg.clearBgWaitTimers()
      bg.bgLedger.clear()
      turn.channel()?.onBackgroundWait?.(null)
      try {
        await Promise.race([
          conn.request('session/close', { sessionId }),
          new Promise((r) => setTimeout(r, 1500))
        ])
      } catch {}
      const result = await conn.kill()
      if (!result.ok) throw new Error(result.error || 'zcode process cleanup failed')
    }
  }
}
