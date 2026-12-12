// 假 zcode app-server（协议仿真，供 smoke-zcode-protocol 使用）
// 场景经 FAKE_SCENARIO 环境变量选择：
//   terminal-new-shape : 首回合以 0.16.x 事实形状收尾（session/event + kind:turn.terminal，
//                        payload 无 response/usage 字段）；后续 send 同样收尾
//   send-ack-hang      : 首回合正常收尾；第二个 session/send 既不 ack 也不发任何事件
//                        （复现响应帧丢失——旧实现会永久悬挂）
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
// 本文件会被别的 smoke 整段拼接（smoke-worktree-sessions 在源码前加 import fs from 'node:fs'）：
// 顶层只用带别名的具名导入，不占 fs 等通用绑定名
import { appendFileSync as appendSetModelLog } from 'node:fs'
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

rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.id === undefined) return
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
      if (scenario === 'permission-choice') {
        write({ id: 'permission-fixture', method: 'interaction/requestPermission', params: {
          toolName: 'Fixture', reason: 'Protocol regression', riskLevel: 'low',
          options: JSON.parse(process.env.FAKE_PERMISSION_OPTIONS ?? '[]')
        } })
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
      if (scenario === 'bg-callback-active-send' && bgCallbackHolding) {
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
    case 'session/close':
      write({ id: msg.id, result: {} })
      break
    default:
      write({ id: msg.id, result: {} })
  }
})
