#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

const args = process.argv.slice(2)
const mode = process.env.AGENTDECK_FAKE_CODEX_MODE
const trace = process.env.AGENTDECK_FAKE_CODEX_TRACE
assert.ok(trace && path.isAbsolute(trace), 'only the offline smoke may start this fixture')
const log = data => fs.appendFileSync(trace, JSON.stringify({ pid: process.pid, ...data }) + '\n')
const send = data => process.stdout.write(JSON.stringify(data) + '\n')
log({ args, mcpToken: process.env.AGENTDECK_MCP_TOKEN, extraToken: process.env.AGENTDECK_EXTRA_MCP_TOKEN_0 })

if (args.includes('--version')) {
  console.log('codex-cli 0.177.4')
} else if (args[0] === 'exec') {
  process.stdin.setEncoding('utf8')
  let input = ''
  for await (const piece of process.stdin) input += piece
  log({ execPrompt: input })
  const thread = args[1] === 'resume' ? args[2] : args[1] === 'fork' ? 'forked-thread' : 'exec-thread'
  send({ type: 'thread.started', thread_id: thread })
  send({ type: 'item.completed', item: { type: 'agent_message', text: 'exec reply' } })
  send({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } })
} else {
  assert.equal(args.at(-1), 'app-server')
  let thread = 'rpc-thread'
  let number = 0
  let turn = ''
  let page = 0
  let compactNumber = 0
  let text = ''
  let replies = new Set()
  const command = 'item/commandExecution/requestApproval'
  const notice = (method, params) => send({ method, params: { threadId: thread, ...params } })
  const request = (id, method, params = {}) => send({ id, method, params: { threadId: thread, turnId: turn, ...params } })
  const done = (status = 'completed') => {
    if (status === 'completed') notice('item/completed', { turnId: turn, item: { id: 'm', type: 'agentMessage', text: '回合 😀 ' + text } })
    notice('turn/completed', { turn: { id: turn, status } })
  }
  const usage = (params = {}) => notice('thread/tokenUsage/updated', {
    tokenUsage: {
      last: { inputTokens: 300, cachedInputTokens: 100, outputTokens: 15, reasoningOutputTokens: 4, totalTokens: 315 },
      total: { totalTokens: 9_999 }, modelContextWindow: 32_000
    }, ...params
  })
  const initialize = frame => {
    if (mode === 'boot-fail') send({ id: frame.id, error: { code: -32601, message: 'unsupported protocol' } })
    else if (mode === 'frame-limit') process.stdout.write(Buffer.alloc(3 * 1024 * 1024, 97))
    else send({ id: frame.id, result: { userAgent: mode === 'unknown-version' ? 'codex/dev' : 'codex/0.177.4' } })
  }
  const models = frame => {
    page++
    const data = []
    if (page === 1) data.push({ model: 'default', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] })
    if (page === 2) data.push({ id: 'Later', supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'high' }] })
    send({ id: frame.id, result: { data, nextCursor: mode === 'repeat-page' ? 'same' : 'page-' + page } })
  }
  const quota = frame => {
    const credential = path.join(process.env.CODEX_HOME, 'auth.json')
    if (mode === 'quota-swap') {
      const raw = JSON.parse(fs.readFileSync(credential))
      raw.tokens.account_id = 'different-workspace'
      fs.writeFileSync(credential, JSON.stringify(raw))
    }
    if (mode === 'quota-limit') {
      send({ id: frame.id, error: { code: -32000, message: 'too many requests', data: { httpStatusCode: 429, retryAfterSeconds: 20 } } })
    } else if (mode === 'quota-unsupported') {
      send({ id: frame.id, error: { code: -32601, message: 'method not found' } })
    } else if (mode === 'quota-uncertain') {
      process.exitCode = 9
      process.stdin.destroy()
    } else {
      send({ id: frame.id, result: {
        ...(mode === 'quota-wrong-workspace' ? { accountId: 'wrong' } : {}),
        rateLimits: { primary: { usedPercent: 99 } },
        rateLimitsByLimitId: {
          codex: {
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1798550400 },
            secondary: { usedPercent: 73, windowDurationMins: 10080 },
            credits: { hasCredits: true, balance: '3.00' }, planType: 'plus'
          },
          reserve: { limitName: 'Reserve', primary: { usedPercent: 31, windowDurationMins: 300 } }
        }
      } })
    }
  }
  const openThread = frame => {
    thread = frame.params.threadId ?? thread
    if (mode === 'wrong-resume') thread += '-mismatch'
    send({ id: frame.id, result: {
      thread: { id: thread }, approvalPolicy: mode === 'wrong-policy' ? 'never' : 'on-request',
      approvalsReviewer: mode === 'wrong-reviewer' ? 'auto_review' : 'user', sandbox: { type: 'readOnly' }
    } })
  }
  const startTurn = frame => {
    text = frame.params.input[0].text
    turn = `turn-${++number}`
    replies = new Set()
    if (text === 'exit-before-ack') {
      process.exitCode = 7
      process.stdin.destroy()
      return
    }
    if (text === 'early') request(101, command, { command: 'fake command early' })
    if (text === 'context-monitor') {
      usage({ threadId: 'alien' })
      usage()
    }
    send({ id: frame.id, result: { turn: { id: turn } } })
    notice('turn/started', { turn: { id: turn } })
    switch (text) {
      case 'context-monitor':
        notice('item/started', { turnId: turn, item: { id: 'auto-compact', type: 'contextCompaction' } })
        notice('item/completed', { turnId: turn, item: { id: 'auto-compact', type: 'contextCompaction' } })
        done()
        return
      case 'early':
        return
      case 'replace':
        request(102, command, { command: 'first offer' })
        setTimeout(() => request(102, command, { command: 'replacement offer', availableDecisions: ['accept', 'cancel'] }), 100)
        return
      case 'resolved':
        request(103, command, { command: 'fake resolved' })
        setTimeout(() => notice('serverRequest/resolved', { requestId: 103 }), 100)
        setTimeout(() => done(), 170)
        return
      case 'scopes':
        request(104, command, { threadId: 'alien' })
        request(105, command, { turnId: 'old' })
        request(106, 'item/fileChange/requestApproval', { itemId: 'patch' })
        request(107, 'item/permissions/requestApproval', { permissions: { network: { enabled: false } } })
        request(108, 'item/tool/requestUserInput', { questions: [{ id: 'q', question: 'Pick', options: [{ label: 'yes' }] }] })
        request(109, 'item/tool/requestUserInput', { questions: [{ id: 'q', question: 'Secret', isSecret: true }] })
        request(110, 'item/unrecognized')
        return
      case 'cancel':
        request('cancel-approval', command, { command: 'fake cancel' })
        return
      case 'disconnect':
        request('disconnect-approval', command, { command: 'fake disconnect' })
        setTimeout(() => { process.exitCode = 9; process.stdin.destroy() }, 100)
        return
      case 'close-turn':
        request(111, command, { command: 'fake terminal withdrawal' })
        setTimeout(() => done(), 100)
        return
      default:
        done()
    }
  }

  const compact = frame => {
    assert.deepEqual(frame.params, { threadId: thread })
    const count = ++compactNumber
    if (mode === 'compact-live' && count === 6) {
      send({ id: frame.id, error: { code: -32601, message: 'compact rejected' } })
      return
    }
    send({ id: frame.id, result: {} })
    if (mode === 'compact-timeout') return
    if (mode === 'compact-disconnect') {
      process.exitCode = 9
      process.stdin.destroy()
      return
    }
    if (turn) notice('turn/completed', { turn: { id: turn, status: 'completed' } })
    const turnId = `compact-${count}`
    const item = { id: turnId, type: 'contextCompaction' }
    notice('turn/started', { turn: { id: turnId } })
    const complete = (status, error) => notice('turn/completed', { turn: { id: turnId, status, error } })
    if (mode === 'compact-live') {
      if (count === 2) { complete('failed', { message: 'compact failed' }); return }
      if (count === 3) {
        notice('error', { turnId, willRetry: true, error: { message: 'retrying compact' } })
        complete('completed')
        return
      }
      if (count === 5) {
        notice('error', { turnId, willRetry: false, error: { message: 'compact error' } })
        return
      }
      if (count === 7) { complete('interrupted'); return }
    }
    notice('item/started', { turnId, item })
    setTimeout(() => {
      notice('item/completed', { turnId, item })
      usage({ turnId: 'different-turn', tokenUsage: {
        last: { input_tokens: 120, cached_input_tokens: 40, output_tokens: 8, reasoning_output_tokens: 2 },
        model_context_window: 32_000
      } })
      if (mode === 'compact-live' && count === 8) complete('failed', { message: 'compact turn failed after item' })
      else if (mode !== 'compact-live' || count !== 4) complete('completed')
    }, 25)
  }

  const reader = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of reader) {
    const frame = JSON.parse(line)
    log({ frame })
    if (!frame.method) {
      replies.add(frame.id)
      if (text === 'early' && replies.has(101) || text === 'replace' && replies.has(102)
        || text === 'scopes' && [104, 105, 106, 107, 108, 109, 110].every(id => replies.has(id))) done()
      continue
    }
    switch (frame.method) {
      case 'initialize': initialize(frame); break
      case 'model/list': models(frame); break
      case 'account/read':
        send({ id: frame.id, result: { account: {
          type: 'chatgpt', email: mode === 'quota-wrong-email' ? 'other@example.test' : 'local@example.test', planType: 'plus'
        }, requiresOpenaiAuth: true } })
        break
      case 'account/rateLimits/read': quota(frame); break
      case 'thread/start':
      case 'thread/resume': openThread(frame); break
      case 'thread/compact/start': compact(frame); break
      case 'turn/start': startTurn(frame); break
      case 'turn/interrupt':
        assert.deepEqual(frame.params, { threadId: thread, turnId: turn })
        send({ id: frame.id, result: {} })
        done('interrupted')
        break
      case 'crash': process.exitCode = 12; process.stdin.destroy(); break
    }
  }
}
