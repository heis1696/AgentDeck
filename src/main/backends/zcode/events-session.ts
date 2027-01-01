import type { JsonObject } from '../cli-common'
import { parseEditMeta } from '../edit-meta'
import {
  backgroundEntryFromUpdate,
  backgroundTaskLabel,
  isBackgroundCallbackTurnStart,
  isZcodeBackgroundUpdate,
  zcodeBackgroundHasProgress
} from '../zcode-background'
import { compactToolArgs, zcodeRecord, zcodeString } from '../zcode-protocol'
import { isZcodeMainUsage, parseZcodeContextUsage, parseZcodeModelCompleteContextUsage } from './usage'
import type { ZcodeTurnContext } from './types'

const asString = zcodeString

/** 工具参数 JSON 压缩成一行短预览 */
function compactArgs(args?: string): string {
  return compactToolArgs(args)
}

/** 处理 ZCode `session/event` / `session/event/v2` 会话事件 */
export function handleZcodeSessionEvent(
  ctx: ZcodeTurnContext,
  event: { type: string; payload: JsonObject; turnId: string }
): void {
  const { bg, config, context, monitor, turn } = ctx
  const { type, payload, turnId } = event
  const stale = turn.isClosedTurn(turnId)
  // 旧回合的帧整个丢弃。例外：session.updated（后台任务台账跨回合有效）与压缩时间线
  if (stale && type !== 'session.updated' && type !== 'timeline') {
    // 迟到登记窗口开放期间：收尾回合的同 turnId 工具结果可能迟到宣告后台任务
    // （成功终态先于登记的乱序帧序）——允许穿过旧帧过滤，仅用于登记，
    // 正文不当普通事件回放（此刻回合段已结束，回放只会污染已交付的终段）
    if (bg.bgGraceTurnId !== '' && turnId === bg.bgGraceTurnId && type === 'tool.updated' && asString(payload.kind) === 'result') {
      bg.registerBackgroundFromToolResult(asString(payload.toolCallId), asString(payload.toolName), zcodeRecord(payload.result).content)
    }
    // 尚未开下一回合时，第二个终态帧的 usage 仍是本回合的上下文兜底来源
    if ((type === 'turn.completed' || type === 'turn.terminal') && payload.usage !== undefined && isZcodeMainUsage(payload)
      && turn.lastTurnEnd && turn.closedTurns.get(turnId) === turn.channel()) {
      context.maybeEmitUsageFallback(payload.usage)
    }
    return
  }
  // 正在停掉的旧回合：新通道已经立起，它停下前吐的内容不能进新回合
  const abandoning = turn.swallowingStaleTurnEnd && !!turnId
  if (type === 'model.streaming' || type === 'tool.updated') {
    turn.liveTurnId = turnId || turn.liveTurnId
    if (abandoning) return
  }
  // §5.4 / I03 / I05：仅真实回合协议消息刷新回合空转证据；标题更新/流恢复噪音、心跳及 process/resourceSample 绝不续命
  const isNoisySessionEvent = type === 'session.titleUpdated' || type === 'streamRecovery.updated' || /heartbeat|ping/i.test(type)
  if (!isNoisySessionEvent && !stale) {
    monitor.noteTurnActivity(type === 'tool.updated' ? 'tool-phase' : 'attributed-message', type)
    turn.channel()?.onTurnActivity?.(type)
  }
  let usage: ReturnType<typeof parseZcodeModelCompleteContextUsage> = null
  if (!stale && !abandoning && !context.compactWaiter && isZcodeMainUsage(payload)) {
    if (type === 'session.updated') {
      usage = parseZcodeModelCompleteContextUsage(payload, context.currentModelLabel())
      if ((usage || payload.type === 'model_request_completed') && typeof payload.modelId === 'string' && payload.modelId.trim()) {
        context.observedModel = payload.modelId.trim()
      }
    }
    if (!usage && payload.contextUsage !== undefined) usage = parseZcodeContextUsage(payload.contextUsage, context.currentModelLabel())
  }
  if (usage) context.reportContextUsage(usage)
  // 服务端时间线压缩标记（context_compaction）：显式记一次压缩
  if (type === 'timeline' && asString(payload.timelineType) === 'context_compaction') {
    context.emitCompactEvent()
    context.wakeCompactWaiter({ ok: true })
  }
  // 回合级错误（invalid_model_request 等）以 payload.error 单独下发、不带在终态里，
  // 先记住最近一条，终态无 errorMessage 时用它还原真实原因
  const turnError = zcodeRecord(payload.error)
  if ((turnError.message || turnError.code) && !stale && !abandoning) {
    turn.lastTurnError = asString(turnError.message) || asString(turnError.code)
    turn.emit({ kind: 'status', text: `⚠ ${turn.lastTurnError}` })
  }
  if (type === 'model.streaming') {
    const k = asString(payload.kind)
    if (k === 'text_delta') {
      const delta = asString(payload.delta)
      turn.currentText += delta
      turn.lastSegment += delta
      turn.emit({ kind: 'text', text: delta })
      if (!turn.textOverflowed && turn.currentText.length > turn.TEXT_LIMIT) {
        turn.textOverflowed = true
        turn.emit({ kind: 'status', text: `⚠ 输出超过 ${turn.TEXT_LIMIT / 1000}KB，疑似模型生成循环，强制停止本回合` })
        config.conn.request('session/stop', { sessionId: turn.sessionIdHolder.value }).catch(() => {})
        turn.closeTurn(turnId, turn.channel())
        ctx.handleTurnEnd({
          response: turn.currentText.slice(0, turn.TEXT_LIMIT),
          ok: true,
          error: undefined
        }, { force: true }, turnId)
      }
    } else if (k === 'tool_input_start') {
      // 工具活动开始：此后的文本属于新的一条 assistant 消息
      turn.lastSegment = ''
      const toolCallId = asString(payload.toolCallId)
      turn.toolInputs.set(toolCallId, { name: asString(payload.toolName), args: '' })
    } else if (k === 'tool_input_delta') {
      const ti = turn.toolInputs.get(asString(payload.toolCallId))
      if (ti) ti.args += asString(payload.delta)
    }
    // tool_input_end / 其余 streaming 子类静默
  } else if (type === 'tool.updated') {
    const k = asString(payload.kind)
    const toolCallId = asString(payload.toolCallId)
    const ti = turn.toolInputs.get(toolCallId)
    const toolName = asString(payload.toolName, ti?.name ?? '')
    // 编辑元数据必须从 tool_input_delta 累积的**原始未截断**入参算（args 字段给的是
    // compactToolArgs 压过的预览，content/old/new 早就被切掉，渲染层没法查看全文）；
    // 原始串解析失败（增量还没收全/坏 JSON）时为 null，不影响事件本身
    const edit = k === 'started' || k === 'result' ? parseEditMeta(toolName, ti?.args) : null
    if (k === 'started') {
      turn.lastSegment = ''
      // 新工具活动开始：竞态 1 的「刚完成」宽限窗不再适用（CLI 明显在跑新东西）
      bg.lastBgTerminalAt = 0
      // 迟到登记窗口判定输入：在途工具起点（started/scheduled 起算，收到 result 即销项）
      bg.bgLastToolStartAt = Date.now()
      bg.bgGotResultSinceStart = false
      turn.emit({
        kind: 'tool',
        text: toolName,
        data: {
          phase: 'started',
          toolCallId,
          args: compactArgs(ti?.args),
          ...(edit ? { edit } : {})
        }
      })
    } else if (k === 'result') {
      turn.lastSegment = ''
      // 工具已出结果：在途工具的「后台启动迹象」销项
      bg.bgGotResultSinceStart = true
      const res = zcodeRecord(payload.result)
      const preview =
        typeof res.content === 'string'
          ? res.content.slice(0, 400)
          : typeof res.content === 'object' && res.content !== null
            ? JSON.stringify(res.content).slice(0, 400)
            : ''
      turn.emit({
        kind: 'tool',
        text: toolName,
        data: {
          phase: 'result',
          toolCallId,
          ok: res.success !== false,
          durationMs: payload.duration ?? zcodeRecord(res.perf).totalMs,
          preview,
          ...(edit ? { edit } : {})
        }
      })
      // 兜底登记：result 内容宣告后台任务而台账里没有（session.updated 登记乱序/丢失）。
      // 不在这里报「已启动」：紧随其后的 session.updated 才带 description/command，状态行由它发
      // 内容命中后台启动文案即记「后台启动迹象」（迟到登记窗口的判定输入，与是否登记成功无关）
      if (bg.registerBackgroundFromToolResult(toolCallId, toolName, res.content)) bg.bgSawStartText = true
    } else if (k === 'scheduled') {
      // 排程同样是在途工具（迟到登记窗口的判定输入），正文照旧静默
      bg.bgLastToolStartAt = Date.now()
      bg.bgGotResultSinceStart = false
    }
    // 其余阶段静默
  } else if (payload.response !== undefined && payload.usage !== undefined) {
    // 回合终态：payload 带 response + usage。
    // usage 必须在 handleTurnEnd（同步触发 batcher.close 关门）之前发射，否则会被 batcher 静默丢弃；
    // telemetry 的 turn.terminal 可能先到并已发过 usage/final，此时跳过，避免每回合双份用量
    const alreadyEnded = turn.lastTurnEnd !== null
    if (payload.usage && !alreadyEnded && !turn.swallowingStaleTurnEnd) {
      turn.emit({ kind: 'usage', data: payload.usage })
    }
    // 尚无实时推送时的兜底上下文快照（目录窗口，maxTokensSource='catalog'）
    if (!abandoning && isZcodeMainUsage(payload)) context.maybeEmitUsageFallback(payload.usage)
    // 必须先记账再收尾：onTurnEnd 里可能同步开下一回合
    turn.closeTurn(turnId, turn.channel())
    ctx.handleTurnEnd({
      response: String(payload.response ?? ''),
      ok: payload.resultType !== 'error',
      error: payload.resultType === 'error' ? String(payload.response ?? '') : undefined
    }, undefined, turnId)
  } else if (type === 'turn.completed' || type === 'turn.failed' || asString(payload.kind) === 'turn.terminal') {
    // 0.16.x 服务端的回合终态事实：kind:"turn.terminal" + status/resultType +
    // tokenCount/durationMs/toolCallCount，payload 里没有 response/usage 字段
    // （旧分支在 0.16.5 实测永不命中，漏认会让回合在 send 侧挂到 30 分钟上限）
    const alreadyEnded = turn.lastTurnEnd !== null
    const status = asString(payload.status)
    const failed = type === 'turn.failed' || status === 'failed'
    const interrupted = status === 'interrupted'
    if (!alreadyEnded && !turn.swallowingStaleTurnEnd && (payload.tokenCount !== undefined || payload.durationMs !== undefined)) {
      turn.emit({ kind: 'usage', data: { tokenCount: payload.tokenCount, durationMs: payload.durationMs, toolCallCount: payload.toolCallCount } })
    }
    if (payload.usage !== undefined && !abandoning && isZcodeMainUsage(payload)) context.maybeEmitUsageFallback(payload.usage)
    turn.closeTurn(turnId, turn.channel())
    ctx.handleTurnEnd({
      response: turn.currentText,
      ok: !failed && !interrupted,
      error: failed
        ? (asString(payload.errorMessage) || asString(payload.errorCode) || turn.lastTurnError || `turn ended: ${type}`)
        : interrupted
          ? `turn interrupted: ${asString(payload.resultType) || 'user stopped'}`
          : undefined
    }, undefined, turnId)
  } else if (type === 'checkpoint.created') {
    turn.emit({ kind: 'status', text: 'checkpoint' })
  } else if (type === 'model.request.status') {
    turn.emit({ kind: 'status', text: asString(payload.status) })
  } else if (type === 'session.updated' && isZcodeBackgroundUpdate(payload)) {
    // CLI 自挂后台任务的登记/终态/进展推送（Bash 族 + SubagentSpawned/Stopped +
    // DynamicWorkflowRunProgress 经 default 分支都映射为 session.updated；同 type 的
    // 模型请求追踪等无关载荷不会命中）：在跑 → 登记，终态 → 移除，真实进展 → 续命静默计时
    const update = backgroundEntryFromUpdate(payload)
    if (update) {
      const known = bg.bgLedger.get(update.entry.taskId)
      const progressed = zcodeBackgroundHasProgress(known, update.entry)
      if (update.terminal) {
        const removed = bg.bgLedger.remove(update.entry.taskId)
        if (removed) {
          const terminalEntry = {
            ...removed,
            ...(update.entry.status ? { status: update.entry.status } : {}),
            ...(update.entry.outputPath ? { outputPath: update.entry.outputPath } : {}),
            ...(update.entry.outputBytes !== undefined ? { outputBytes: update.entry.outputBytes } : {})
          }
          turn.emit({ kind: 'status', text: `后台任务已完成: ${backgroundTaskLabel(removed)}` })
          // M3 观测：真实终态推送 → terminal（必须以本次终态推送的 update.entry.status 映射 outcome，而非登记时的旧 status；不改既有收尾裁决）
          bg.emitBgMonitorSignal(bg.bgObservation(terminalEntry, 'terminal', bg.bgOutcomeForStatus(update.entry.status)))
          // 竞态 1：回合还在飞时任务刚终态 → 记宽限锚点（回合结束前回调回合可能已在排队）
          if (turn.turnInFlight) bg.lastBgTerminalAt = Date.now()
          if (bg.waitingBg) {
            // 竞态 2：最后一个任务已移除 → 原子释放后台等待裁决句柄并交权给回调排水窗（防止 totalMs 抢跑把已完成任务判成 capped）；
            // 还有任务在跑 → 仅通知集合进展（不带 taskId，绝不把剩余任务的 liveness 传染为 alive）并刷新快照
            if (bg.bgLedger.size() === 0) {
              bg.handoverToDrain()
            } else {
              bg.bgWaitController?.noteProgress(`terminal:${removed.taskId}:${Date.now()}`, 'target-status')
              bg.pushBgWaitSnapshot()
            }
          }
        }
      } else {
        // 首次登记，或先经工具结果兜底登记过（只有 id）、这次补到了任务名 → 报一次「已启动」
        bg.bgLedger.register(update.entry)
        if (!known || !(known.description || known.command)) {
          turn.emit({ kind: 'status', text: `后台任务已启动: ${backgroundTaskLabel(update.entry)}` })
        }
        // M3 观测：首次登记发 registered；已知条目仅在真实变化（进展指纹/文案/输出路径）
        // 时发 updated——重复无变化快照不发冗余信号
        const merged = bg.bgLedger.get(update.entry.taskId)
        if (merged) {
          if (!known) {
            bg.emitBgMonitorSignal(bg.bgObservation(merged, 'registered'))
          } else {
            const labelChanged = backgroundTaskLabel(update.entry) !== backgroundTaskLabel(known)
            const outputPathAdded = !!update.entry.outputPath && update.entry.outputPath !== known.outputPath
            if (progressed || labelChanged || outputPathAdded) {
              bg.emitBgMonitorSignal(bg.bgObservation(merged, 'updated'))
            }
          }
        }
        if (bg.waitingBg) {
          const fp = `${update.entry.taskId}:${update.entry.outputSignature ?? (known ? Date.now() : 'added')}`
          bg.onWaitingBgLedgerPopulated(update.entry.taskId, fp, progressed)
        }
      }
    }
  } else if (type === 'turn.started') {
    if (!isBackgroundCallbackTurnStart(payload)) {
      turn.liveTurnId = turnId || turn.liveTurnId
    } else if (turn.turnInFlight) {
      // 我们自己的回合在跑（服务端不会并行开回调回合），静默
    } else if (turn.logicalOpen) {
      // 后台任务跑完，CLI 自己发起回调回合：续跑本逻辑回合
      ctx.startCallbackTurn()
      turn.liveTurnId = turnId
    } else {
      turn.closeTurn(turnId)
      // 没识别到的后台任务迟到的回调：本逻辑回合已收尾，台账由 session.updated 分支
      // 照常维护，不抛错也不把输出混进已结束的回合
      turn.emit({ kind: 'status', text: '⚠ 收到后台任务回调，但本回合已结束' })
    }
  }
  // session.titleUpdated / streamRecovery.updated 等噪音静默
}
