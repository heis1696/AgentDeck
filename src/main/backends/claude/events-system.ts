import type { BackgroundTaskKind } from '../../../shared/types'
import { jsonNumber, jsonObject, jsonString, type JsonObject } from '../cli-common'
import { bgDrainGraceMs } from '../background-tasks'
import type { ClaudeTurnContext } from './types'

function handleSystemInit(ctx: ClaudeTurnContext, j: JsonObject): void {
  const { bg, settlement, usage, config } = ctx
  bg.clearDrainTimer()
  settlement.cliVersion = jsonString(j.claude_code_version)
  settlement.sessionId = jsonString(j.session_id, settlement.sessionId)
  if (settlement.sessionId) config.events.onSessionId?.(settlement.sessionId)
  settlement.sessionIdResolve(settlement.sessionId)
  const initModel = jsonString(j.model).trim()
  if (initModel) usage.activeModel = initModel
  settlement.emit({ kind: 'status', text: `claude ${jsonString(j.model)}` })
  if (bg.bgWaiting) {
    // 等待期收到新 init = 回调回合开始：唤醒继续执行
    settlement.emit({ kind: 'status', text: '▶ 后台任务跑完了，继续执行' })
    bg.exitBgWait()
  }
}

function handleCompactBoundary(ctx: ClaudeTurnContext, j: JsonObject): void {
  const { settlement, usage, config } = ctx
  // Claude Code 压缩边界：按 compact_metadata.trigger 区分手动/自动，发送状态行 + 显式压缩事件（压缩计数/时间戳由上层合并）
  const meta = jsonObject(j.compact_metadata)
  const trigger = jsonString(meta.trigger).trim().toLowerCase()
  const text = trigger === 'manual' ? '✦ Claude 已手动压缩会话上下文' : '✦ Claude 已自动压缩会话上下文'
  settlement.emit({ kind: 'status', text })
  // 压缩前的 assistant 快照作废；新占用等下一条主会话请求采样
  usage.lastAssistantContext = undefined
  usage.segmentStepIds.clear()
  usage.segmentCompacted = true
  config.events.onContextUsage?.({ compactEvent: true, ...(usage.activeModel ? { model: usage.activeModel } : {}) })
}

function handleSystemStatus(ctx: ClaudeTurnContext, j: JsonObject): void {
  const { settlement } = ctx
  if (jsonString(j.status).trim().toLowerCase() === 'compacting') {
    settlement.emit({ kind: 'status', text: '✦ Claude 正在压缩会话上下文…' })
  }
  if (jsonString(j.compact_result).trim().toLowerCase() === 'failed') {
    const err = jsonString(j.compact_error).trim()
    settlement.emit({
      kind: 'status',
      text: err ? `✦ Claude 上下文压缩失败：${err}` : '✦ Claude 上下文压缩失败'
    })
  }
}

function handleBackgroundTasksChanged(ctx: ClaudeTurnContext, j: JsonObject): void {
  const { bg, settlement, config } = ctx
  // 权威全量同步：以本行 tasks 为准重建台账
  const now = Date.now()
  const prevRecords = new Map(bg.bgTasks)
  const prevStatusById = new Map(bg.bgStatusById)
  const prevKey = [...bg.bgTasks.keys()].sort().join(',')
  const nextIds = new Set<string>()
  const list = Array.isArray(j.tasks) ? j.tasks : []
  bg.bgTasks.clear()
  for (const item of list) {
    const rec = jsonObject(item)
    const taskId = jsonString(rec.task_id)
    if (!taskId) continue
    const prevRec = prevRecords.get(taskId)
    const taskType = jsonString(rec.task_type)
    const kind: BackgroundTaskKind = taskType === 'local_agent' ? 'subagent' : taskType === 'local_bash' ? 'bash' : 'other'
    const label = jsonString(rec.description) || taskType || taskId
    const outputPath = bg.bgOutputPathOf(rec) ?? prevRec?.outputPath
    const outputBytes = jsonNumber(rec.output_bytes) ?? jsonNumber(rec.outputBytes) ?? prevRec?.outputBytes
    const status = jsonString(rec.status)
    if (status) bg.bgStatusById.set(taskId, status)
    bg.bgLabelsById.set(taskId, label)
    bg.bgTasks.set(taskId, {
      taskId,
      label,
      kind,
      ...(taskType ? { toolName: taskType } : {}),
      startedAt: bg.bgFirstSeen.get(taskId) ?? now,
      lastActivityAt: now,
      ...(outputPath ? { outputPath } : {}),
      ...(outputBytes !== undefined ? { outputBytes } : {})
    })
    if (!bg.bgFirstSeen.has(taskId)) bg.bgFirstSeen.set(taskId, now)
    nextIds.add(taskId)
  }
  if (list.length > 0) bg.sawBackgroundTask = true
  // M3 观测：对新增发 registered；对已有 ID 在元数据/outputPath/outputBytes/status 真实变化时发 updated；
  // 静默移除不抢先锁死 bgTerminalEmitted，由紧随其后带真实 status 的 task_notification 触发 terminal
  for (const taskId of nextIds) {
    if (bg.bgTerminalEmitted.has(taskId)) continue
    const rec = bg.bgTasks.get(taskId)
    if (!rec) continue
    const prevRec = prevRecords.get(taskId)
    if (!prevRec) {
      bg.emitBgSignal(rec, 'registered', { status: bg.bgStatusById.get(taskId) ?? 'running' })
    } else {
      const curStatus = bg.bgStatusById.get(taskId)
      const metaChanged = rec.label !== prevRec.label
        || rec.kind !== prevRec.kind
        || (!!rec.outputPath && rec.outputPath !== prevRec.outputPath)
        || (rec.outputBytes !== undefined && rec.outputBytes !== prevRec.outputBytes)
        || (!!curStatus && curStatus !== prevStatusById.get(taskId))
      if (metaChanged) bg.emitBgSignal(rec, 'updated', { status: curStatus })
    }
  }
  // 权威列表重现活跃后台任务：立刻撤销任何排水窗定时器，绝不允许旧排水窗绕过唯一裁决者提前判成功
  if (bg.bgTasks.size > 0) {
    bg.clearDrainTimer()
  }
  if (bg.bgWaiting) {
    if (bg.bgTasks.size > 0) {
      if (!bg.bgWaitController) {
        // 此前台账曾清空交权给排水窗，现在权威列表重新非空 → 按单调剩余总预算重挂唯一监测器
        bg.attachBgWaitController()
      } else {
        const nextKey = [...bg.bgTasks.keys()].sort().join(',')
        if (nextKey !== prevKey) {
          bg.bgWaitController.noteProgress(`claude:set:${nextKey}:${now}`, 'target-status')
        }
      }
      if (bg.bgWaiting && !settlement.settled) config.events.onBackgroundWait?.(bg.bgSnapshot())
    } else {
      // 台账已清空：先按单调时钟记录剩余总预算再原子释放 owner 并交权给排水宽限窗，彻底消除与 totalMs 的双裁决竞速；
      // 幂等守卫：重复收到空列表时绝不重置已有排水锚点与注入时钟，防止反复空列表延长原总预算截止点
      const ctrl = bg.bgWaitController
      bg.bgWaitController = undefined
      if (ctrl) {
        if (ctrl.remainingTotalMs) {
          bg.bgWaitRemainingBudgetMs = ctrl.remainingTotalMs()
          bg.bgWaitDrainClock = ctrl.monotonicNow
          bg.bgWaitDrainStartedMono = bg.bgWaitDrainClock ? bg.bgWaitDrainClock() : performance.now()
        } else if (bg.bgWaitRemainingBudgetMs !== undefined && bg.bgWaitDrainStartedMono === undefined) {
          bg.bgWaitDrainClock = ctrl.monotonicNow
          bg.bgWaitDrainStartedMono = bg.bgWaitDrainClock ? bg.bgWaitDrainClock() : performance.now()
        }
        ctrl.finish('settled')
      } else if (bg.bgWaitRemainingBudgetMs !== undefined && bg.bgWaitDrainStartedMono === undefined) {
        bg.bgWaitDrainStartedMono = bg.bgWaitDrainClock ? bg.bgWaitDrainClock() : performance.now()
      }
      bg.bgWaitProgress = undefined
      bg.bgWaitTaskLiveness = undefined
      bg.armDrainGrace(process.env.AGENTDECK_BG_DRAIN_GRACE_MS ? bgDrainGraceMs() : Math.max(bgDrainGraceMs(), 30_000))
    }
  }
}

function handleTaskStarted(ctx: ClaudeTurnContext, j: JsonObject): void {
  const { bg, settlement, config } = ctx
  if (j.is_backgrounded === false) return // 前台任务走主时间线 tool 事件，不进后台台账
  const taskId = jsonString(j.task_id)
  // 缺失或空 task_id 的畸形帧不得撤排水窗或空挂载后台监测器（防后续空台账触顶/静默永久冻结）
  if (!taskId) return
  bg.clearDrainTimer()
  bg.sawBackgroundTask = true
  const now = Date.now()
  const taskType = jsonString(j.task_type)
  const label = jsonString(j.description) || taskType || taskId
  if (taskId) {
    const kind: BackgroundTaskKind = taskType === 'local_agent' ? 'subagent' : taskType === 'local_bash' ? 'bash' : 'other'
    const outputPath = bg.bgOutputPathOf(j)
    const status = jsonString(j.status)
    if (status) bg.bgStatusById.set(taskId, status)
    const prev = bg.bgTasks.get(taskId)
    bg.bgLabelsById.set(taskId, label)
    bg.bgTasks.set(taskId, {
      taskId,
      label,
      kind,
      ...(taskType ? { toolName: taskType } : {}),
      startedAt: prev?.startedAt ?? bg.bgFirstSeen.get(taskId) ?? now,
      lastActivityAt: now,
      ...(outputPath ? { outputPath } : {})
    })
    if (!bg.bgFirstSeen.has(taskId)) bg.bgFirstSeen.set(taskId, now)
    // M3 观测：首次登记发 registered；已存在（background_tasks_changed 背靠背先登记过）
    // 仅在元数据/label/outputPath 有变化时发 updated，绝不重复发两次 registered
    const merged = bg.bgTasks.get(taskId)
    if (merged && !bg.bgTerminalEmitted.has(taskId)) {
      if (!prev) {
        bg.emitBgSignal(merged, 'registered', { status: status || 'running' })
      } else {
        const metaChanged = merged.label !== prev.label
          || merged.kind !== prev.kind
          || (!!merged.outputPath && merged.outputPath !== prev.outputPath)
        if (metaChanged) bg.emitBgSignal(merged, 'updated', { status: status || bg.bgStatusById.get(taskId) })
      }
    }
  }
  settlement.emit({ kind: 'status', text: `后台任务已启动: ${label}` })
  if (bg.bgWaiting) {
    if (!bg.bgWaitController) bg.attachBgWaitController()
    else if (taskId) bg.bgWaitController.noteProgress(`claude:start:${taskId}:${now}`, 'target-status', taskId)
    if (bg.bgWaiting && !settlement.settled) config.events.onBackgroundWait?.(bg.bgSnapshot())
  }
}

function handleTaskUpdated(ctx: ClaudeTurnContext, j: JsonObject): void {
  const { bg, config } = ctx
  const taskId = jsonString(j.task_id)
  const rec = taskId ? bg.bgTasks.get(taskId) : undefined
  if (!rec) return
  rec.lastActivityAt = Date.now()
  // M3 观测：仅在可见字段（输出路径/字节）真实变化时发 updated——重复无变化快照不发冗余信号
  const outputPath = bg.bgOutputPathOf(j)
  const outputBytes = jsonNumber(j.output_bytes) ?? jsonNumber(j.outputBytes)
  const outputChanged = (!!outputPath && outputPath !== rec.outputPath)
    || (outputBytes !== undefined && outputBytes !== rec.outputBytes)
  if (outputPath && outputPath !== rec.outputPath) rec.outputPath = outputPath
  if (outputBytes !== undefined && outputBytes !== rec.outputBytes) rec.outputBytes = outputBytes
  if (outputChanged && !bg.bgTerminalEmitted.has(taskId)) {
    const status = jsonString(j.status)
    if (status) bg.bgStatusById.set(taskId, status)
    bg.emitBgSignal(rec, 'updated', { status: status || bg.bgStatusById.get(taskId) })
  }
  if (bg.bgWaiting) {
    const patchStr = j.patch !== undefined ? JSON.stringify(j.patch).slice(0, 120) : ''
    const fp = `claude:upd:${taskId}:${outputBytes ?? ''}:${outputPath ?? ''}:${patchStr}`
    bg.bgWaitController?.noteProgress(fp, 'target-status', taskId)
    config.events.onBackgroundWait?.(bg.bgSnapshot())
  }
}

function handleTaskNotification(ctx: ClaudeTurnContext, j: JsonObject): void {
  const { bg, settlement, config } = ctx
  const taskId = jsonString(j.task_id)
  if (!taskId) return
  bg.sawBackgroundTask = true
  const rec = bg.bgTasks.get(taskId)
  const label = rec?.label ?? bg.bgLabelsById.get(taskId) ?? taskId
  const rawStatus = jsonString(j.status)
  // 非终态通知（running/in_progress/pending 等）不得提前发射 terminal 或锁死 bgTerminalEmitted，
  // 否则后续真实 completed 通知会被去重吞掉
  if (rawStatus && /^(?:running|in_progress|pending|queued|starting|started)$/i.test(rawStatus)) {
    if (rec) {
      rec.lastActivityAt = Date.now()
      const prevStatus = bg.bgStatusById.get(taskId)
      bg.bgStatusById.set(taskId, rawStatus)
      if (!bg.bgTerminalEmitted.has(taskId) && prevStatus !== rawStatus) {
        bg.emitBgSignal(rec, 'updated', { status: rawStatus })
      }
    }
    if (bg.bgWaiting) {
      bg.bgWaitController?.noteProgress(`claude:notif:${taskId}:${rawStatus}:${Date.now()}`, 'target-status', taskId)
      config.events.onBackgroundWait?.(bg.bgSnapshot())
    }
    return
  }
  bg.clearDrainTimer()
  const status = rawStatus || 'completed'
  if (rec) rec.lastActivityAt = Date.now()
  if (rawStatus) bg.bgStatusById.set(taskId, rawStatus)
  // M3 观测：仅对显式可识别 status 映射 outcome，缺失/未知 status 保留 unknown（绝不捏造成功或失败）；
  // 台账可能已被 background_tasks_changed 提前移除：回退 bgFirstSeen/bgLabelsById 组装条目
  const observedOutcome = bg.bgNotificationOutcome(rawStatus)
  bg.emitBgTerminal(rec ?? {
    taskId,
    label,
    startedAt: bg.bgFirstSeen.get(taskId) ?? Date.now(),
    lastActivityAt: Date.now()
  }, {
    ...(rawStatus ? { status: rawStatus } : {}),
    ...(observedOutcome ? { outcome: observedOutcome } : {})
  })
  if (status === 'failed') settlement.emit({ kind: 'status', text: `后台任务失败: ${label}` })
  else settlement.emit({ kind: 'status', text: `后台任务已完成: ${label}` })
  bg.bgTasks.delete(taskId)
  if (bg.bgWaiting) {
    if (bg.bgTasks.size === 0) {
      // 最后一个后台任务收尾：回调回合即将开始
      settlement.emit({ kind: 'status', text: '▶ 后台任务跑完了，继续执行' })
      bg.exitBgWait()
    } else {
      config.events.onBackgroundWait?.(bg.bgSnapshot())
    }
  }
}

export function handleClaudeSystemEvent(ctx: ClaudeTurnContext, j: JsonObject): void {
  // 子代理自身的 init / 压缩帧不代表主会话；后台任务帧照常处理
  const sidechain = j.parent_tool_use_id != null && j.parent_tool_use_id !== ''
  if (sidechain && (j.subtype === 'init' || j.subtype === 'status' || j.subtype === 'compact_boundary')) return
  if (j.subtype === 'init') handleSystemInit(ctx, j)
  else if (j.subtype === 'status') handleSystemStatus(ctx, j)
  else if (j.subtype === 'compact_boundary') handleCompactBoundary(ctx, j)
  else if (j.subtype === 'background_tasks_changed') handleBackgroundTasksChanged(ctx, j)
  else if (j.subtype === 'task_started') handleTaskStarted(ctx, j)
  else if (j.subtype === 'task_updated') handleTaskUpdated(ctx, j)
  else if (j.subtype === 'task_notification') handleTaskNotification(ctx, j)
}
