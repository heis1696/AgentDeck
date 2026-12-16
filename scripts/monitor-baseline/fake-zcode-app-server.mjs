// 假 zcode app-server（协议仿真，供 smoke-zcode-protocol 使用）
// 场景经 FAKE_SCENARIO 环境变量选择：
//   terminal-new-shape : 首回合以 0.16.x 事实形状收尾（session/event + kind:turn.terminal，
//                        payload 无 response/usage 字段）；后续 send 同样收尾
//   send-ack-hang      : 首回合正常收尾；第二个 session/send 既不 ack 也不发任何事件
//                        （复现响应帧丢失——旧实现会永久悬挂）
//   long-active-turn   : 首回合正常收尾；第二个 session/send 正常 ack，但事件每 120ms 一条持续流出、
//                        约 1.3s 后才给终态（回合上限必须按「静默」判停，不得掐断一直在出活的回合）
//   reasoning-level    : 仿 3.19 注册表对 session/setModel 的档位校验（拒绝文案照抄 zcode.cjs）——
//                        GLM-5.4 必须带档位（词表 low/high/max）、GLM-5.1 只认 disabled/high、
//                        GLM-9.9 不存在；每次 setModel 的 model 追加写入 $FAKE_SETMODEL_LOG（设了才写）
//   bg-callback        : 首回合登记后台任务 + 回 STARTED + 结束；300ms 后发完成 + 回调回合
//                        （turn.started 带 backgroundSource）+ 回 CALLBACK-DONE + 结束
//   bg-delegate        : 同 bg-callback，但首回合文本带 <delegate> 标记（委派扫描跨回合段累加）
//   bg-multi           : 两个后台任务、两轮回调，第一轮回调里又起一个新后台任务
//                        （第二轮回调只用 inputSource 识别，验证 OR 条件）
//   bg-wait-send       : 首回合登记后台任务进等待；第二个 session/send 当普通回合回答
//                        （APPEND-REPLY）；之后照常回调 CB-DONE
//   bg-callback-active-send : 回调回合挂着不结束（CALLBACK-PARTIAL），收到 session/stop
//                        才发 interrupted 终态；之后的 session/send 回 URGENT-REPLY
//   bg-wait-cap        : 登记后台任务后永不来回调（等待总上限兜底场景）
//   bg-then-exit       : 登记后台任务 + 回 STARTED + 结束；250ms 后进程退出（code 3）
//   bg-timed-out       : 后台任务以 status:'timed_out' 终态结束 → 正常移除并跑回调收尾
//   bg-pre-turn-end-race: 后台任务在回合终态（emitTerminal('STARTED')）前 50ms 就发 completed、
//                        之后 120ms 才发回调回合 → 验证竞态宽限窗接住回调、不提前判完成
//                        （配 AGENTDECK_BG_CALLBACK_GRACE_MS）
//   bg-subagent-workflow: 发射 SubagentSpawned（agentId+background、无 status）与
//                        DynamicWorkflowRunProgress（runId+run-started），之后分别发
//                        SubagentStopped（agentId+status）与 run-settled + 回调回合
//   bg-stale-orphan    : 后台任务启动后完全静默无新输出（仿死循环 until…sleep），等静默孤儿
//                        上限（AGENTDECK_BG_STALE_CAP_MS）自动 cancelBackgroundTask 并按已有回复收尾
//   bg-stale-progress-refresh: 持续推进 outputBytes/outputTail 的任务会重置静默计时不被误杀，
//                        最终 completed + 回调正常收尾（同用 AGENTDECK_BG_STALE_CAP_MS）
//   bg-manual-complete : 登记后台任务后永不来回调，等 smoke 调 completeBackgroundWait 跳过等待
//                        （验证发出 session/cancelBackgroundTask + 快照归 null + 按已有回复收尾）
//   bg-cancelled-no-callback: 等待态中任务发 status:'cancelled' 但永不发回调回合 → 排水窗
//                        （AGENTDECK_BG_DRAIN_GRACE_MS）到点自动 ok:true 收尾不死等
//   session/cancelBackgroundTask 处理：记录 taskId 并回 {cancelled:true,status:'cancelled',taskId}，
//   同时以 model.request.status 状态事件回显 `cancelBackgroundTask:<id>`（smoke 观测取消 RPC 已发出）
// 本文件会被别的 smoke 整段拼接（smoke-worktree-sessions 在源码前加 import fs from 'node:fs'）：
// 顶层只用带别名的具名导入，不占 fs 等通用绑定名
import { appendFileSync as appendSetModelLog, existsSync as monitorExists } from 'node:fs'
import readline from 'node:readline'

const scenario = process.env.FAKE_SCENARIO ?? 'terminal-new-shape'
const rl = readline.createInterface({ input: process.stdin })
let sendCount = 0
let bgCallbackHolding = false

const write = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)

function emitTerminal(text = '仿真回复文本') {
  // 流式增量 + 0.16.x 回合终态事实（无 response/usage 字段）
  write({ method: 'session/event', params: { type: 'model.streaming', payload: { kind: 'text_delta', delta: text } } })
  write({
    method: 'session/event',
    params: {
      type: 'turn.completed',
      payload: { kind: 'turn.terminal', status: 'success', resultType: 'finish', durationMs: 12, tokenCount: 42, toolCallCount: 0 }
    }
  })
}

// 后台任务族事件（真机时序仿真，2026-12-12）：登记 → 工具结果 → （完成）→ 回调回合
const bgSessionUpdate = (taskId, status, extra = {}) => write({
  method: 'session/event',
  params: {
    type: 'session.updated',
    payload: {
      taskId,
      toolCallId: `call_${taskId}`,
      toolName: 'Bash',
      taskKind: 'bash',
      command: 'sleep 12',
      description: `Fake background ${taskId}`,
      status,
      ...extra
    }
  }
})
const bgToolResult = (taskId) => write({
  method: 'session/event',
  params: {
    type: 'tool.updated',
    payload: {
      kind: 'result',
      toolCallId: `call_${taskId}`,
      toolName: 'Bash',
      result: { success: true, content: `Command running in background with ID: ${taskId}. Output is being written to: ${taskId}.log. You will be notified when it completes.` }
    }
  }
})
const bgTurnStart = (payload = {}) => write({
  method: 'session/event',
  params: {
    type: 'turn.started',
    payload: { backgroundSource: 'bash', inputSource: 'background_task', input: '<task-notification>\n<task-id>exec</task-id>\n</task-notification>', ...payload }
  }
})
// 子代理 / 动态工作流族事件（zcode.cjs 协议仿真 2026-12-13）：
// He.SubagentSpawned / He.SubagentStopped / He.DynamicWorkflowRunProgress 经 default 分支
// 均映射为 session.updated，载荷原样透传
const subagentSpawned = (extra = {}) => write({
  method: 'session/event',
  params: {
    type: 'session.updated',
    payload: {
      agentId: 'agent_w1', background: true, agentType: 'subagent',
      childSessionId: 'sess_child_w1', parentToolCallId: 'call_agent_w1',
      description: 'Probe subagent', prompt: 'probe the target',
      ...extra
    }
  }
})
const subagentStopped = (extra = {}) => write({
  method: 'session/event',
  params: {
    type: 'session.updated',
    payload: { agentId: 'agent_w1', background: true, agentType: 'subagent', childSessionId: 'sess_child_w1', parentToolCallId: 'call_agent_w1', ...extra }
  }
})
const workflowProgress = (extra = {}) => write({
  method: 'session/event',
  params: {
    type: 'session.updated',
    payload: { runId: 'wf_9', name: 'Deploy workflow', toolCallId: 'call_wf9', ...extra }
  }
})

rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.id === undefined) return
  if (process.env.FAKE_MONITOR_LOG && msg.method) appendSetModelLog(process.env.FAKE_MONITOR_LOG, JSON.stringify({ method: msg.method, taskId: msg.params?.taskId ?? null }) + '\n')
  if (scenario === 'permission-choice' && msg.id === 'permission-fixture' && !msg.method) {
    emitTerminal(JSON.stringify(msg.result))
    return
  }
  switch (msg.method) {
    case 'session/create':
      write({ id: msg.id, result: { session: { sessionId: 'sess_fake_zcode' } } })
      break
    case 'session/resume':
      write({ id: msg.id, result: { session: { sessionId: String(msg.params?.sessionId ?? 'sess_fake_zcode') } } })
      break
    case 'session/subscribe':
      write({ id: msg.id, result: {} })
      break
    case 'session/send': {
      sendCount++
      if (scenario === 'send-ack-hang' && sendCount >= 2) return // 不 ack、不吐事件：模拟响应帧丢失
      write({ id: msg.id, result: {} })
      if (scenario === 'long-active-turn' && sendCount >= 2) {
        // 事件持续流出的长回合：每 120ms 一条增量，约 1.3s 后才给终态——远超冒烟里缩到 700ms 的回合上限
        let beats = 0
        const timer = setInterval(() => {
          beats++
          if (beats < 11) {
            write({ method: 'session/event', params: { type: 'model.streaming', payload: { kind: 'text_delta', delta: `beat ${beats} ` } } })
            return
          }
          clearInterval(timer)
          write({
            method: 'session/event',
            params: {
              type: 'turn.completed',
              payload: { kind: 'turn.terminal', status: 'success', resultType: 'finish', durationMs: 1300, tokenCount: 42, toolCallCount: 0 }
            }
          })
        }, 120)
        return
      }
      if (scenario === 'permission-choice') {
        write({ id: 'permission-fixture', method: 'interaction/requestPermission', params: {
          toolName: 'Fixture', reason: 'Protocol regression', riskLevel: 'low',
          options: JSON.parse(process.env.FAKE_PERMISSION_OPTIONS ?? '[]')
        } })
        break
      }
      if (scenario === 'monitor-in-turn') {
        if (sendCount === 1) {
          bgSessionUpdate('exec_in_turn', 'running')
          bgToolResult('exec_in_turn')
          write({ method: 'session/event', params: { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'ACTIVE' } } })
        } else emitTerminal('FOLLOWUP')
        break
      }
      if (scenario === 'monitor-callback') {
        bgSessionUpdate('exec_bg1', 'running')
        bgToolResult('exec_bg1')
        emitTerminal('STARTED')
        const control = setInterval(() => {
          if (!monitorExists(process.env.FAKE_MONITOR_CONTROL)) return
          clearInterval(control)
          bgSessionUpdate('exec_bg1', 'completed')
          bgTurnStart()
          emitTerminal('CALLBACK-DONE')
        }, 1)
        break
      }
      if (scenario === 'bg-callback' || scenario === 'bg-delegate') {
        bgSessionUpdate('exec_bg1', 'running')
        bgToolResult('exec_bg1')
        emitTerminal(scenario === 'bg-delegate' ? '<delegate to="worker-a">跑检查</delegate>STARTED' : 'STARTED')
        setTimeout(() => {
          bgSessionUpdate('exec_bg1', 'completed', { completedAt: Date.now() })
          bgTurnStart()
          emitTerminal('CALLBACK-DONE')
        }, 300)
        break
      }
      if (scenario === 'bg-multi') {
        bgSessionUpdate('exec_a', 'running')
        bgSessionUpdate('exec_b', 'running')
        emitTerminal('T1')
        setTimeout(() => {
          bgSessionUpdate('exec_a', 'completed')
          bgTurnStart()
          bgSessionUpdate('exec_c', 'running')
          bgToolResult('exec_c')
          emitTerminal('CB1')
          setTimeout(() => {
            bgSessionUpdate('exec_b', 'completed')
            bgSessionUpdate('exec_c', 'completed')
            // 第二轮回调只用 inputSource 识别（无 backgroundSource），验证 OR 条件
            write({
              method: 'session/event',
              params: { type: 'turn.started', payload: { inputSource: 'background_task', input: '<task-notification>2</task-notification>' } }
            })
            emitTerminal('CB2-DONE')
          }, 300)
        }, 300)
        break
      }
      if (scenario === 'bg-wait-send') {
        if (sendCount === 1) {
          bgSessionUpdate('exec_bg1', 'running')
          bgToolResult('exec_bg1')
          emitTerminal('STARTED')
          setTimeout(() => {
            bgSessionUpdate('exec_bg1', 'completed')
            bgTurnStart()
            emitTerminal('CB-DONE')
          }, 800)
        } else {
          emitTerminal('APPEND-REPLY')
        }
        break
      }
      if (scenario === 'bg-callback-active-send') {
        if (sendCount === 1) {
          bgSessionUpdate('exec_bg1', 'running')
          bgToolResult('exec_bg1')
          emitTerminal('STARTED')
          setTimeout(() => {
            bgSessionUpdate('exec_bg1', 'completed')
            bgTurnStart()
            write({ method: 'session/event', params: { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'CALLBACK-PARTIAL' } } })
            bgCallbackHolding = true // 回调回合挂着不结束，等 session/stop
          }, 200)
        } else {
          emitTerminal('URGENT-REPLY')
        }
        break
      }
      if (scenario === 'bg-wait-cap' || scenario === 'bg-then-exit') {
        bgSessionUpdate('exec_bg1', 'running')
        bgToolResult('exec_bg1')
        emitTerminal('STARTED')
        if (scenario === 'bg-then-exit') setTimeout(() => process.exit(3), 250)
        break
      }
      if (scenario === 'bg-timed-out') {
        bgSessionUpdate('exec_to', 'running')
        bgToolResult('exec_to')
        emitTerminal('STARTED')
        setTimeout(() => {
          bgSessionUpdate('exec_to', 'timed_out', { completedAt: Date.now() })
          bgTurnStart()
          emitTerminal('TO-CALLBACK-DONE')
        }, 300)
        break
      }
      if (scenario === 'bg-pre-turn-end-race') {
        bgSessionUpdate('exec_race', 'running')
        bgToolResult('exec_race')
        // 竞态 1：回合终态前瞬间完成（emitTerminal('STARTED') 之前 50ms）
        bgSessionUpdate('exec_race', 'completed')
        setTimeout(() => emitTerminal('STARTED'), 50)
        // 回合终态之后 120ms 才发回调回合（宽限窗内 → 应被接住）
        setTimeout(() => {
          bgTurnStart()
          emitTerminal('RACE-CALLBACK-DONE')
        }, 170)
        break
      }
      if (scenario === 'bg-subagent-workflow') {
        subagentSpawned()
        workflowProgress({ eventType: 'run-started', status: 'started' })
        emitTerminal('STARTED')
        setTimeout(() => {
          subagentStopped({ status: 'completed', summaryText: 'probe done' })
          workflowProgress({ eventType: 'run-settled', status: 'completed' })
          bgTurnStart()
          emitTerminal('SUB-WF-DONE')
        }, 300)
        break
      }
      if (scenario === 'bg-stale-orphan') {
        bgSessionUpdate('exec_orphan', 'running')
        bgToolResult('exec_orphan')
        emitTerminal('STARTED')
        // 之后完全静默（仿死循环 until … sleep 不产生新输出），等静默孤儿上限兜底
        break
      }
      if (scenario === 'bg-stale-progress-refresh') {
        let ticks = 0
        bgSessionUpdate('exec_live', 'running', { outputBytes: 10, outputTail: 'tick 0' })
        bgToolResult('exec_live')
        emitTerminal('STARTED')
        // 持续推进输出（指纹每次变化 → 重置静默计时），不应被误杀
        const live = setInterval(() => {
          ticks++
          bgSessionUpdate('exec_live', 'running', { outputBytes: 10 + ticks * 100, outputTail: `tick ${ticks}` })
          if (ticks >= 4) {
            clearInterval(live)
            setTimeout(() => {
              bgSessionUpdate('exec_live', 'completed')
              bgTurnStart()
              emitTerminal('LIVE-CB-DONE')
            }, 120)
          }
        }, 150)
        break
      }
      if (scenario === 'bg-manual-complete') {
        bgSessionUpdate('exec_manual', 'running')
        bgToolResult('exec_manual')
        emitTerminal('STARTED')
        // 永不来回调：等 smoke 调 completeBackgroundWait 跳过等待
        break
      }
      if (scenario === 'bg-cancelled-no-callback') {
        bgSessionUpdate('exec_cn', 'running')
        bgToolResult('exec_cn')
        emitTerminal('STARTED')
        setTimeout(() => {
          // 竞态 2：被取消但 CLI 永不发回调回合（等待排水窗兜底）
          bgSessionUpdate('exec_cn', 'cancelled')
        }, 200)
        break
      }
      setTimeout(() => emitTerminal(), 20)
      break
    }
    case 'session/setModel': {
      const model = msg.params?.model ?? {}
      if (process.env.FAKE_SETMODEL_LOG) appendSetModelLog(process.env.FAKE_SETMODEL_LOG, `${JSON.stringify(model)}\n`)
      const reject = (message) => write({ id: msg.id, error: { code: -32603, message, data: { name: 'ModelProtocolError' } } })
      if (scenario === 'reasoning-level') {
        const name = `${model.providerId}/${model.modelId}`
        const level = model.options?.reasoningLevel
        if (model.modelId === 'GLM-9.9') {
          reject(`Provider Registry 中不存在 Model: ${name}`)
          break
        }
        const levels = { 'GLM-5.4': ['low', 'high', 'max'], 'GLM-5.1': ['disabled', 'high'] }[model.modelId]
        if (levels) {
          if (level === undefined) {
            reject(`Reasoning level is required for ${name}`)
            break
          }
          if (!levels.includes(level)) {
            reject(`Reasoning effort "${level}" is not supported by ${name}`)
            break
          }
        }
      }
      write({ id: msg.id, result: {} })
      break
    }
    case 'session/stop':
      write({ id: msg.id, result: {} })
      if ((scenario === 'bg-callback-active-send' && bgCallbackHolding) || scenario === 'monitor-in-turn') {
        bgCallbackHolding = false
        write({
          method: 'session/event',
          params: {
            type: 'turn.completed',
            payload: { kind: 'turn.terminal', status: 'interrupted', resultType: 'interrupted', durationMs: 5, tokenCount: 3, toolCallCount: 0 }
          }
        })
      }
      break
    case 'session/cancelBackgroundTask': {
      const taskId = String(msg.params?.taskId ?? '')
      // 以 model.request.status 状态事件回显取消（smoke 据此断言取消 RPC 已发出）
      write({ method: 'session/event', params: { type: 'model.request.status', payload: { status: `cancelBackgroundTask:${taskId}` } } })
      write({ id: msg.id, result: { cancelled: true, status: 'cancelled', taskId } })
      break
    }
    case 'session/close':
      write({ id: msg.id, result: {} })
      break
    default:
      write({ id: msg.id, result: {} })
  }
})


