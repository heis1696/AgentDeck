import type { TaskEvent } from '../../../shared/types'
import { bindTurn, type BackendSessionEvents, type BackendTurnStamp } from '../types'
import { mergeTurnTexts as mergeTexts } from '../zcode-protocol'
import type { ZcodeMonitorState, ZcodeTurnState } from './types'

/** 已收尾回合 turnId 的记录上限：迟到帧只在收尾后一两秒内出现，保留最近若干个即可 */
const CLOSED_TURN_LIMIT = 64

/**
 * 委派解析用的回合文本来源合并。
 * 终态全文（服务端完整回复，带消息分隔、可含未流式展示的思考内容）与流式累计
 * （全部中间消息的裸拼接）都可能独占含有 <delegate> 标记，长度不能当完整性代理。
 * 包含判断空白不敏感；互含时取终态全文（保真消息边界）；互不包含时拼接，重复
 * 解析由 parseDelegatesMerged 按 to+prompt 去重。
 */
export function mergeTurnTexts(full: string, streamed: string): string {
  return mergeTexts(full, streamed)
}

/** 创建在飞回合与发射通道状态（含 turnId 归属表与流式累计） */
export function createZcodeTurnState(
  rawEvents: BackendSessionEvents,
  resumeSessionId: string | undefined,
  forkFromSessionId: string | undefined,
  turn: BackendTurnStamp | undefined,
  monitor: ZcodeMonitorState
): ZcodeTurnState {
  /**
   * 常驻连接上"在飞回合"的发射通道：每个回合一个不可变通道（bindTurn 固定住身份），
   * 换回合只换指针、绝不改写既有通道。没有回合身份时退回会话级通道（老调用方零变化），
   * 归属由上层按"未标记回调"处理。
   */
  const state: ZcodeTurnState = {
    active: turn ? bindTurn(rawEvents, turn) : rawEvents,
    channel: () => state.active,
    setTurn: (stamp?: BackendTurnStamp) => {
      state.active = stamp ? bindTurn(rawEvents, stamp) : rawEvents
    },
    emit: (e: Omit<TaskEvent, 'seq' | 'ts'>) => {
      state.channel()?.onEvent({ ...e, ts: Date.now() })
      monitor.noteTurnActivity(e.kind === 'tool' ? 'tool-phase' : 'attributed-message')
    },
    turnResolver: null,
    releaseSendSettleCap: undefined,
    turnToken: 0,
    currentText: '',
    lastSegment: '',
    lastTurnEnd: null,
    lastTurnError: '',
    turnActive: false,
    swallowingStaleTurnEnd: false,
    turnEndWaiters: new Set<() => void>(),
    flushTurnEndWaiters: () => {
      if (!state.turnEndWaiters.size) return
      const waiters = [...state.turnEndWaiters]
      state.turnEndWaiters.clear()
      for (const w of waiters) w()
    },
    textOverflowed: false,
    TEXT_LIMIT: 300_000,
    turnInFlight: false,
    logicalOpen: false,
    delegationScanAccum: '',
    sessionIdHolder: { value: '' },
    toolInputs: new Map<string, { name: string; args: string }>(),
    // ── 按 turnId 归属 ─────────────────────────────────────────────────
    // 服务端每回合先后发两个终态帧（telemetry turn.terminal，1～2ms 后 turn.completed 带整段旧正文），
    // 标题生成等旁路请求还会带着旧 turnId 迟到一两秒。上层在首帧回调里就能开下一回合并清掉
    // lastTurnEnd，所以只能按 turnId 认帧。帧里没有 turnId（旧版 CLI）时一律按原行为处理。
    closedTurns: new Map<string, BackendSessionEvents | null>(),
    liveTurnId: '',
    openingResumed: !!(resumeSessionId || forkFromSessionId),
    closeTurn: (turnId: string, owner: BackendSessionEvents | null = null) => {
      if (!turnId || state.closedTurns.has(turnId)) return
      state.closedTurns.set(turnId, owner)
      if (state.closedTurns.size > CLOSED_TURN_LIMIT) state.closedTurns.delete(state.closedTurns.keys().next().value!)
    },
    isClosedTurn: (turnId: string): boolean => {
      if (!turnId) return false
      if (state.openingResumed) state.closeTurn(turnId)
      return state.closedTurns.has(turnId)
    }
  }
  return state
}
