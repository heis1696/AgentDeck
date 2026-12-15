import fs from 'node:fs'
import readline from 'node:readline'

const log = process.env.INTURN_REQUEST_LOG
const mode = process.env.INTURN_MODE
const control = process.env.INTURN_CONTROL
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
const event = (type, payload) => write({ method: 'session/event', params: { type, payload } })
const terminal = (text) => {
  event('model.streaming', { kind: 'text_delta', delta: text })
  event('turn.completed', { kind: 'turn.terminal', status: 'success', resultType: 'finish', durationMs: 1, tokenCount: 1, toolCallCount: 0 })
}
fs.appendFileSync(log, 'PROCESS\n')
let samples
let completed = false
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (!message.method) return
  fs.appendFileSync(log, `${message.method}\n`)
  const result = message.method === 'session/create' || message.method === 'session/resume'
    ? { session: { sessionId: 'sess_inturn' } } : {}
  write({ id: message.id, result })
  if (message.method !== 'session/send') return
  const content = String(message.params?.content ?? '')
  if (content.includes('继续') && process.env.INTURN_LATE === '1') {
    let lateSent = false
    const latePoll = setInterval(() => {
      const command = fs.existsSync(control) ? fs.readFileSync(control, 'utf8') : ''
      if (command === 'late' && !lateSent) {
        lateSent = true
        fs.appendFileSync(log, 'LATE_SENT\n')
        event('session.updated', { taskId: 'exec_inturn', toolCallId: 'call_bash', toolName: 'Bash', taskKind: 'bash', status: 'completed' })
        event('turn.started', { inputSource: 'background_task', input: '<task-notification>exec_inturn</task-notification>' })
        event('model.request.status', { status: 'LATE-BARRIER' })
      }
      if (command === 'release') {
        clearInterval(latePoll)
        terminal('FOLLOWUP-REPLY')
      }
    }, 20)
    return
  }
  if (!content.includes('WAIT-IN-TURN')) {
    terminal('READY')
    return
  }
  event('model.streaming', { kind: 'tool_input_start', toolCallId: 'call_bash', toolName: 'Bash' })
  event('model.streaming', { kind: 'tool_input_delta', toolCallId: 'call_bash', delta: JSON.stringify({ command: 'fixture', run_in_background: true }) })
  event('tool.updated', { kind: 'started', toolCallId: 'call_bash', toolName: 'Bash' })
  event('tool.updated', { kind: 'result', toolCallId: 'call_bash', toolName: 'Bash', result: { success: true, content: 'Command running in background with ID: exec_inturn' } })
  event('session.updated', { taskId: 'exec_inturn', toolCallId: 'call_bash', toolName: 'Bash', taskKind: 'bash', status: 'running', description: 'fixture background' })
  event('model.streaming', { kind: 'tool_input_start', toolCallId: 'call_wait', toolName: 'TaskOutput' })
  event('model.streaming', { kind: 'tool_input_delta', toolCallId: 'call_wait', delta: JSON.stringify({ task_id: 'exec_inturn', block: true, timeout: 600000 }) })
  event('tool.updated', { kind: 'started', toolCallId: 'call_wait', toolName: 'TaskOutput' })
  if (mode === 'samples') samples = setInterval(() => { fs.appendFileSync(log, 'SAMPLE\n'); write({ method: 'process/resourceSample', params: { cpu: 0, rss: 1 } }) }, 200)
  const poll = setInterval(() => {
    if (!fs.existsSync(control) || completed) return
    completed = true
    clearInterval(poll)
    clearInterval(samples)
    event('session.updated', { taskId: 'exec_inturn', toolCallId: 'call_bash', toolName: 'Bash', taskKind: 'bash', status: 'completed' })
    event('turn.started', { backgroundSource: 'bash', inputSource: 'background_task', input: '<task-notification>exec_inturn</task-notification>' })
    terminal('CALLBACK-DONE')
  }, 20)
})