// Pi extension_ui 交互专项冒烟（离线假 CLI，零网络/零密钥；协议基线 1.11.0 rpc-extension-ui.md）：
// 覆盖 smoke-pi.mjs 主冒烟之外的交互矩阵：
// - 纯函数：parsePiDialogPayload 非法载荷（choices 形态/空标题）、buildPiDialogOptions 单 answer 选项、
//   resolvePiDialogResponse（answer 逐题命中 / 误投 allow / deny / 题号不符 / 多余键 → 一律取消）
// - 拒绝、handler 抛错、误投 allow 均回 cancelled:true（提问绝不转为工具授权、不默认同意）
// - 同号重复请求：旧卡作废，仅新卡一次回包
// - 停止（session.stop）撤卡：回包槽 abort，迟到决定零线面写入，后续回合照常
// - 回合切换撤卡（pi 侧 timeout 自行兜底先行结算）：迟到决定不污染新回合
// - 多会话互不影响：同号原生请求按连接隔离，各自回包各归各的进程
// - 数字原始 id 逐字保留（题号/原始 ID 约束）
// - 会话关闭撤卡：close 后迟到决定零线面写入
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-pi-ix-'))
const backendOut = path.join(root, 'out', 'smoke-pi-interaction-backend.cjs')
const pureOut = path.join(root, 'out', 'smoke-pi-interaction-pure.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/backends/pi.ts')],
  outfile: backendOut,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  logLevel: 'silent'
})
await build({
  entryPoints: [path.join(root, 'src/main/backends/pi/extension-ui.ts')],
  outfile: pureOut,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  logLevel: 'silent'
})

const { createPiBackend } = await import(pathToFileURL(backendOut).href)
const { parsePiDialogPayload, buildPiDialogOptions, resolvePiDialogResponse } = await import(pathToFileURL(pureOut).href)

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) failures++
}
const eq = (got, want, label) => ok(JSON.stringify(got) === JSON.stringify(want), `${label}（got ${JSON.stringify(got)}）`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Windows 上子进程 cwd 释放有延迟：同步重试删除，失败不阻断结果汇报 */
const rmRfWithRetry = (target) => {
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      fs.rmSync(target, { recursive: true, force: true })
      return true
    } catch {}
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
  }
  return false
}
const waitFor = async (cond, ms = 3000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (cond()) return true
    await sleep(20)
  }
  return cond()
}

// === 1. 纯函数：载荷校验 / 选项构建 / 决策解析 ===
console.log('纯函数校验：')
eq(parsePiDialogPayload({ method: 'select', title: 'T', options: [] }), null, 'select 空 options 判非法')
eq(parsePiDialogPayload({ method: 'select', title: 'T', options: 'A,B' }), null, 'select options 为字符串判非法')
eq(parsePiDialogPayload({ method: 'select', title: 'T', options: ['A', 2] }), null, 'select options 混入非字符串判非法')
eq(parsePiDialogPayload({ method: 'select', title: 'T', options: ['A', ' '] }), null, 'select options 空白项判非法')
eq(parsePiDialogPayload({ method: 'select', title: '  ', options: ['A'] }), null, '空标题判非法')
eq(parsePiDialogPayload({ method: 'input', title: 'T' }), { method: 'input', title: 'T', message: '', placeholder: '', options: [] }, 'input 载荷缺省字段补空')
eq(
  parsePiDialogPayload({ method: 'confirm', title: 'T', message: 'M' }),
  { method: 'confirm', title: 'T', message: 'M', placeholder: '', options: [] },
  'confirm 载荷保留 message'
)
const selPayload = parsePiDialogPayload({ method: 'select', title: 'T', options: ['A', 'B'] })
const selOptions = buildPiDialogOptions(selPayload)
ok(
  selOptions.length === 1
    && selOptions[0].optionId === 'pi-select'
    && selOptions[0].response.decision === 'answer'
    && selOptions[0].capability?.decision === 'answer'
    && selOptions[0].capability.questions[0].id === 'value'
    && JSON.stringify(selOptions[0].capability.questions[0].choices) === JSON.stringify(['A', 'B']),
  'select 构建单 answer 选项，choices 原文保留'
)
const cfmPayload = parsePiDialogPayload({ method: 'confirm', title: 'T', message: 'M' })
const cfmOptions = buildPiDialogOptions(cfmPayload)
ok(
  cfmOptions[0].capability.questions[0].id === 'confirmed'
    && JSON.stringify(cfmOptions[0].capability.questions[0].choices) === JSON.stringify(['确认', '取消']),
  'confirm 构建题号 confirmed 与 确认/取消 choices'
)
eq(
  resolvePiDialogResponse(selPayload, selOptions, { decision: 'answer', optionId: 'pi-select', answers: { value: 'A' } }),
  { value: 'A' },
  'answer 命中 choices → value'
)
eq(resolvePiDialogResponse(selPayload, selOptions, { decision: 'answer', optionId: 'pi-select', answers: { value: 'C' } }), null, 'answer 未命中 choices → null')
eq(resolvePiDialogResponse(selPayload, selOptions, { decision: 'answer', optionId: 'pi-select', answers: { other: 'A' } }), null, 'answer 题号不符 → null')
eq(resolvePiDialogResponse(selPayload, selOptions, { decision: 'answer', optionId: 'pi-select', answers: { value: 'A', extra: 'x' } }), null, 'answer 多余键 → null')
eq(resolvePiDialogResponse(selPayload, selOptions, { decision: 'allow', optionId: 'pi-select' }), null, '误投 allow 绝不转为 value')
eq(resolvePiDialogResponse(selPayload, selOptions, { decision: 'deny' }), null, 'deny → null（由调用方回 cancelled）')
eq(
  resolvePiDialogResponse(cfmPayload, cfmOptions, { decision: 'answer', optionId: 'pi-confirm', answers: { confirmed: '确认' } }),
  { confirmed: true },
  'confirm 确认 → true'
)
eq(
  resolvePiDialogResponse(cfmPayload, cfmOptions, { decision: 'answer', optionId: 'pi-confirm', answers: { confirmed: '取消' } }),
  { confirmed: false },
  'confirm 取消 → false'
)

// === 2. 构造交互专用假 pi CLI ===
const fakeBinDir = path.join(tmpRoot, 'bin')
fs.mkdirSync(fakeBinDir, { recursive: true })
const launcherScript = path.join(fakeBinDir, 'pi-launcher.js')
fs.writeFileSync(launcherScript, `#!/usr/bin/env node
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')
const args = process.argv.slice(2)
const logFile = process.env.FAKE_PI_LOG

if (args.includes('--version')) {
  process.stdout.write('1.11.0\\n')
  process.exit(0)
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')

async function main() {
  if (logFile) {
    fs.appendFileSync(logFile, JSON.stringify({ kind: 'boot', pid: process.pid, args }) + '\\n')
  }
  let sessionId = 'ix-sess-001'
  const argVal = (flag) => {
    const idx = args.indexOf(flag)
    return idx >= 0 ? args[idx + 1] : undefined
  }
  if (argVal('--session')) sessionId = argVal('--session')

  let uiPending = null
  let abortPending = null
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\\n')) >= 0) {
      let line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (line.endsWith('\\r')) line = line.slice(0, -1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      if (logFile) {
        fs.appendFileSync(logFile, JSON.stringify({ kind: 'rpc_in', pid: process.pid, msg }) + '\\n')
      }

      if (msg.type === 'get_state') {
        send({
          type: 'response',
          id: msg.id,
          command: 'get_state',
          success: true,
          data: { sessionId, model: { provider: 'openai', id: 'gpt-5.4', contextWindow: 272000 } }
        })
        continue
      }

      if (msg.type === 'get_session_stats') {
        send({ type: 'response', id: msg.id, command: 'get_session_stats', success: true, data: { contextUsage: { tokens: 450, contextWindow: 128000 } } })
        continue
      }

      if (msg.type === 'extension_ui_response') {
        if (uiPending) {
          const done = uiPending
          uiPending = null
          done(msg)
        }
        continue
      }

      if (msg.type === 'abort') {
        if (abortPending) {
          const done = abortPending
          abortPending = null
          done()
        }
        continue
      }

      if (msg.type !== 'prompt') continue
      const text = msg.message || ''
      send({ type: 'response', id: msg.id, command: 'prompt', success: true })

      const finishWith = (echoText) => {
        send({ type: 'message_start' })
        send({
          type: 'message_end',
          message: {
            role: 'assistant',
            model: 'gpt-5.4',
            content: [{ type: 'text', text: echoText }],
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 15, cost: { total: 0 } },
            stopReason: 'stop'
          }
        })
        send({ type: 'agent_end', willRetry: false })
        send({ type: 'agent_settled' })
      }
      const valueEcho = (prefix) => (r) => prefix + (r.cancelled ? 'cancelled' : (r.confirmed === undefined ? String(r.value) : String(r.confirmed)))

      if (text === 'IX_SELECT') {
        send({ type: 'agent_start' })
        uiPending = (r) => finishWith(valueEcho('sel:')(r))
        send({ type: 'extension_ui_request', id: 'ix-1', method: 'select', title: '普通问题', options: ['第一选项', '第二选项'] })
        continue
      }
      if (text === 'IX_DENY') {
        send({ type: 'agent_start' })
        uiPending = (r) => finishWith(valueEcho('deny:')(r))
        send({ type: 'extension_ui_request', id: 'ix-2', method: 'select', title: 'deny:拒绝问题', options: ['拒绝选项'] })
        continue
      }
      if (text === 'IX_ALLOW') {
        send({ type: 'agent_start' })
        uiPending = (r) => finishWith(valueEcho('allow:')(r))
        send({ type: 'extension_ui_request', id: 'ix-3', method: 'select', title: 'allow:伪装放行', options: ['伪装选项'] })
        continue
      }
      if (text === 'IX_THROW') {
        send({ type: 'agent_start' })
        uiPending = (r) => finishWith(valueEcho('throw:')(r))
        send({ type: 'extension_ui_request', id: 'ix-4', method: 'select', title: 'throw:回调爆炸', options: ['爆炸选项'] })
        continue
      }
      if (text === 'IX_DUP') {
        send({ type: 'agent_start' })
        uiPending = (r) => finishWith('dup:' + JSON.stringify({ value: r.value, confirmed: r.confirmed, cancelled: r.cancelled }))
        send({ type: 'extension_ui_request', id: 'ix-dup', method: 'select', title: 'dup:first', options: ['首答'] })
        send({ type: 'extension_ui_request', id: 'ix-dup', method: 'select', title: 'dup:second', options: ['次答'] })
        continue
      }
      if (text === 'IX_STOP') {
        send({ type: 'agent_start' })
        send({ type: 'extension_ui_request', id: 'ix-stop', method: 'select', title: '停止问题', options: ['停止选项'] })
        abortPending = () => {
          send({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'Aborted by user' } })
          send({ type: 'agent_end', willRetry: false })
          send({ type: 'agent_settled' })
        }
        continue
      }
      if (text === 'IX_LATE') {
        // pi 侧 timeout 自行兜底：客户端不回包时 agent 也会继续；回合立即结算，提问卡随后被回合切换撤销
        send({ type: 'agent_start' })
        send({ type: 'extension_ui_request', id: 'ix-late', method: 'select', title: '迟到问题', options: ['迟答A', '迟答B'], timeout: 100 })
        finishWith('late-turn-done')
        continue
      }
      if (text === 'IX_NUMID') {
        send({ type: 'agent_start' })
        uiPending = (r) => finishWith(valueEcho('num:')(r))
        send({ type: 'extension_ui_request', id: 41007, method: 'select', title: '数字问题', options: ['数字甲', '数字乙'] })
        continue
      }
      if (text === 'IX_XSEL') {
        send({ type: 'agent_start' })
        send({ type: 'extension_ui_request', id: 'ix-x', method: 'select', title: '关闭问题', options: ['关闭选项'] })
        continue
      }
      finishWith('ok:' + text)
    }
  })
  process.stdin.on('end', () => process.exit(0))
}

main()
`, 'utf8')

if (process.platform === 'win32') {
  fs.writeFileSync(
    path.join(fakeBinDir, 'pi.cmd'),
    `@ECHO OFF\r\nnode "%~dp0\\pi-launcher.js" %*\r\n`,
    'utf8'
  )
} else {
  const posixBin = path.join(fakeBinDir, 'pi')
  fs.writeFileSync(posixBin, `#!/bin/sh\nexec "${process.execPath}" "${launcherScript}" "$@"\n`, { mode: 0o755 })
}

const origEnv = {
  PATH: process.env.PATH,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  APPDATA: process.env.APPDATA,
  USERPROFILE: process.env.USERPROFILE,
  HOME: process.env.HOME,
  AGENTDECK_PI_DISABLE_FALLBACK: process.env.AGENTDECK_PI_DISABLE_FALLBACK,
  FAKE_PI_LOG: process.env.FAKE_PI_LOG
}
const logFile = path.join(tmpRoot, 'pi-ix-invocations.jsonl')
process.env.FAKE_PI_LOG = logFile
process.env.PATH = `${fakeBinDir}${path.delimiter}${origEnv.PATH ?? ''}`
process.env.LOCALAPPDATA = tmpRoot
process.env.AGENTDECK_PI_DISABLE_FALLBACK = '1'

const readLogs = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [])
const wireReplies = (pid, id) => readLogs().filter((l) => l.kind === 'rpc_in' && l.pid === pid && l.msg.type === 'extension_ui_response' && l.msg.id === id).map((l) => l.msg)

/** 会话级 onPermission 装具：普通请求按规则即时作答；deferred 集合内的请求挂起，由测试用例手动裁决 */
function makeHarness(deferred, selectAnswer) {
  const pending = []
  const seen = []
  return {
    pending,
    seen,
    onPermission: async (req) => {
      seen.push(req)
      const question = req.options[0]?.capability?.questions?.[0]
      if (deferred.has(String(req.requestId))) {
        return new Promise((resolve) => { pending.push({ req, resolve }) })
      }
      const prompt = String(question?.prompt ?? '')
      if (prompt.startsWith('deny:')) return { decision: 'deny' }
      if (prompt.startsWith('allow:')) return { decision: 'allow', optionId: req.options[0].optionId }
      if (prompt.startsWith('throw:')) throw new Error('回调爆炸')
      if (req.toolName === 'pi:extension_ui:confirm') {
        return { decision: 'answer', optionId: req.options[0].optionId, answers: { confirmed: '确认' } }
      }
      if (req.toolName === 'pi:extension_ui:input') {
        return { decision: 'answer', optionId: req.options[0].optionId, answers: { value: '默认输入' } }
      }
      const value = selectAnswer ?? String(question?.choices?.[0] ?? '默认答')
      return { decision: 'answer', optionId: req.options[0].optionId, answers: { value } }
    }
  }
}

try {
  const backend = createPiBackend()

  // === 3. 主会话：拒绝 / allow 误投 / 抛错 / 重号 / 停止撤卡 / 迟到 / 数字 id ===
  console.log('交互矩阵（拒绝 / allow 误投 / 抛错 / 重号 / 停止撤卡 / 迟到不污染 / 数字 id）：')
  const mainDeferred = new Set(['ix-dup', 'ix-stop', 'ix-late'])
  const mainHarness = makeHarness(mainDeferred)
  let mainSession
  const mainTurnEnds = []
  let mainSeq = 0
  const newStamp = () => ({ seq: ++mainSeq, id: 'mt-' + mainSeq })

  mainSession = await backend.start({
    prompt: 'boot',
    workdir: tmpRoot,
    mode: 'yolo',
    turn: newStamp(),
    events: {
      onEvent: () => {},
      onTurnEnd: (r, t) => mainTurnEnds.push({ r, t }),
      onPermission: mainHarness.onPermission
    }
  })
  const mainPid = readLogs().filter((l) => l.kind === 'boot').at(-1).pid

  // 3a. 拒绝 → cancelled:true，回合继续
  const denyStamp = newStamp()
  await mainSession.send('IX_DENY', denyStamp)
  const denyEnd = mainTurnEnds.find(({ t }) => t?.id === denyStamp.id)
  ok(
    denyEnd?.r.ok === true && denyEnd?.r.response === 'deny:cancelled'
      && wireReplies(mainPid, 'ix-2').length === 1 && wireReplies(mainPid, 'ix-2')[0].cancelled === true,
    '拒绝决策回 cancelled:true 且回合继续'
  )

  // 3b. 误投 allow → cancelled:true（提问绝不转为工具授权、不默认同意）
  const allowStamp = newStamp()
  await mainSession.send('IX_ALLOW', allowStamp)
  const allowEnd = mainTurnEnds.find(({ t }) => t?.id === allowStamp.id)
  ok(
    allowEnd?.r.ok === true && allowEnd?.r.response === 'allow:cancelled'
      && wireReplies(mainPid, 'ix-3').length === 1 && wireReplies(mainPid, 'ix-3')[0].cancelled === true,
    '误投 allow 决策不转为放行，按取消收场'
  )

  // 3c. handler 抛错 → cancelled:true
  const throwStamp = newStamp()
  await mainSession.send('IX_THROW', throwStamp)
  const throwEnd = mainTurnEnds.find(({ t }) => t?.id === throwStamp.id)
  ok(
    throwEnd?.r.ok === true && throwEnd?.r.response === 'throw:cancelled'
      && wireReplies(mainPid, 'ix-4').length === 1 && wireReplies(mainPid, 'ix-4')[0].cancelled === true,
    'onPermission 回调抛错按取消收场'
  )

  // 3d. 普通有效选择（choices 命中第一项）
  const selStamp = newStamp()
  await mainSession.send('IX_SELECT', selStamp)
  const selEnd = mainTurnEnds.find(({ t }) => t?.id === selStamp.id)
  ok(
    selEnd?.r.ok === true && selEnd?.r.response === 'sel:第一选项'
      && wireReplies(mainPid, 'ix-1').length === 1 && wireReplies(mainPid, 'ix-1')[0].value === '第一选项',
    '有效选择按 answers.value 原文回包'
  )

  // 3e. 同号重复请求：旧卡作废，仅剩一次回包且归属第二张卡
  const dupStamp = newStamp()
  const dupTurn = mainSession.send('IX_DUP', dupStamp)
  ok(
    await waitFor(() => mainHarness.pending.length >= 2),
    '同号两张提问卡都进入审批流（旧卡随同号替换作废）'
  )
  const dupSecond = mainHarness.pending[1]
  const dupFirst = mainHarness.pending[0]
  ok(
    String(dupSecond?.req.options[0].capability.questions[0].prompt) === 'dup:second'
      && String(dupFirst?.req.options[0].capability.questions[0].prompt) === 'dup:first'
      && dupFirst.req.connectionId === dupSecond.req.connectionId,
    '重号请求共享连接身份且按注册顺序可辨'
  )
  dupSecond.resolve({ decision: 'answer', optionId: 'pi-select', answers: { value: '次答' } })
  await sleep(60)
  dupFirst.resolve({ decision: 'answer', optionId: 'pi-select', answers: { value: '首答' } })
  await dupTurn
  const dupRows = wireReplies(mainPid, 'ix-dup')
  ok(
    dupRows.length === 1 && dupRows[0].value === '次答',
    `同号重复请求仅一次回包且归属第二张卡（got ${JSON.stringify(dupRows)}）`
  )

  // 3f. 停止撤卡：stop 后迟到决定零线面写入，后续回合照常
  const stopStamp = newStamp()
  const stopTurn = mainSession.send('IX_STOP', stopStamp).then(
    () => ({ ok: true }),
    (e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) })
  )
  ok(await waitFor(() => mainHarness.pending.some((p) => String(p.req.requestId) === 'ix-stop')), '停止场景提问卡已挂起')
  const stopEntry = mainHarness.pending.find((p) => String(p.req.requestId) === 'ix-stop')
  await mainSession.stop()
  const stopRes = await stopTurn
  ok(
    stopRes.ok === false && stopRes.error.includes('Aborted by user') && wireReplies(mainPid, 'ix-stop').length === 0,
    `stop() 撤卡：回合中止且零回包 (${stopRes.error})`
  )
  stopEntry.resolve({ decision: 'answer', optionId: 'pi-select', answers: { value: '停止选项' } })
  await sleep(80)
  ok(
    wireReplies(mainPid, 'ix-stop').length === 0,
    '停止撤卡后的迟到决定零线面写入'
  )

  // 3g. 回合切换撤卡（pi timeout 先行结算）：迟到决定不污染新回合
  const lateStamp = newStamp()
  await mainSession.send('IX_LATE', lateStamp)
  const lateEnd = mainTurnEnds.find(({ t }) => t?.id === lateStamp.id)
  ok(
    lateEnd?.r.ok === true && lateEnd?.r.response === 'late-turn-done' && wireReplies(mainPid, 'ix-late').length === 0,
    'pi timeout 字段先行结算：回合正常收口且提问卡已随结算撤销'
  )
  const lateEntry = mainHarness.pending.find((p) => String(p.req.requestId) === 'ix-late')
  lateEntry.resolve({ decision: 'answer', optionId: 'pi-select', answers: { value: '迟答A' } })
  await sleep(80)
  ok(wireReplies(mainPid, 'ix-late').length === 0, '回合切换后的迟到决定零线面写入')

  // 3h. 数字原始 id 逐字保留
  const numStamp = newStamp()
  await mainSession.send('IX_NUMID', numStamp)
  const numEnd = mainTurnEnds.find(({ t }) => t?.id === numStamp.id)
  ok(
    numEnd?.r.ok === true && numEnd?.r.response === 'num:数字甲'
      && wireReplies(mainPid, 41007).length === 1 && wireReplies(mainPid, 41007)[0].id === 41007,
    '数字原始 id 逐字保留且回包 id 保持数字类型'
  )

  // 3i. 新回合提问照常（迟到丢弃不污染）
  const nextStamp = newStamp()
  await mainSession.send('IX_SELECT', nextStamp)
  const nextEnd = mainTurnEnds.find(({ t }) => t?.id === nextStamp.id)
  ok(
    nextEnd?.r.ok === true && nextEnd?.r.response === 'sel:第一选项',
    '后续回合提问照常（迟到丢弃不污染新回合）'
  )

  // === 4. 多会话互不影响 ===
  console.log('多会话互不影响：')
  const harnessA = makeHarness(new Set(), '第一选项')
  const harnessB = makeHarness(new Set(), '第二选项')
  const [sessionA, sessionB] = await Promise.all([
    backend.start({ prompt: 'bootA', workdir: tmpRoot, mode: 'yolo', turn: { seq: 1, id: 'sa-1' }, events: { onEvent: () => {}, onTurnEnd: () => {}, onPermission: harnessA.onPermission } }),
    backend.start({ prompt: 'bootB', workdir: tmpRoot, mode: 'yolo', turn: { seq: 1, id: 'sb-1' }, events: { onEvent: () => {}, onTurnEnd: () => {}, onPermission: harnessB.onPermission } })
  ])
  const bootPids = readLogs().filter((l) => l.kind === 'boot').slice(-2).map((l) => l.pid)
  const pidA = bootPids[0]
  const pidB = bootPids[1]
  ok(pidA !== pidB, '两个会话各自独立 pi 进程')
  await Promise.all([sessionA.send('IX_SELECT', { seq: 2, id: 'sa-2' }), sessionB.send('IX_SELECT', { seq: 2, id: 'sb-2' })])
  ok(
    wireReplies(pidA, 'ix-1').length === 1 && wireReplies(pidA, 'ix-1')[0].value === '第一选项'
      && wireReplies(pidB, 'ix-1').length === 1 && wireReplies(pidB, 'ix-1')[0].value === '第二选项',
    '同号原生请求按连接隔离：各会话各回各答，零串扰'
  )
  const connA = harnessA.seen[0]?.connectionId
  const connB = harnessB.seen[0]?.connectionId
  ok(
    typeof connA === 'string' && connA.length > 0 && typeof connB === 'string' && connB.length > 0 && connA !== connB,
    'connectionId 按会话独立生成且互不相同'
  )
  await Promise.all([sessionA.close(), sessionB.close()])

  // === 5. 会话关闭撤卡 ===
  console.log('会话关闭撤卡：')
  const closeDeferred = new Set(['ix-x'])
  const closeHarness = makeHarness(closeDeferred)
  let closeErr = ''
  const sessionX = await backend.start({
    prompt: 'bootX',
    workdir: tmpRoot,
    mode: 'yolo',
    turn: { seq: 1, id: 'sx-1' },
    events: { onEvent: () => {}, onTurnEnd: () => {}, onPermission: closeHarness.onPermission }
  })
  const pidX = readLogs().filter((l) => l.kind === 'boot').at(-1).pid
  const xTurn = sessionX.send('IX_XSEL', { seq: 2, id: 'sx-2' }).then(() => '', (e) => (e instanceof Error ? e.message : String(e)))
  ok(await waitFor(() => closeHarness.pending.length === 1), '关闭场景提问卡已挂起')
  await sessionX.close()
  const xError = await xTurn
  ok(xError.includes('关闭'), `close() 收口在途回合 (${xError})`)
  closeHarness.pending[0].resolve({ decision: 'answer', optionId: 'pi-select', answers: { value: '关闭选项' } })
  await sleep(80)
  ok(wireReplies(pidX, 'ix-x').length === 0, '关闭撤卡后的迟到决定零线面写入')
  await mainSession.close()
} finally {
  process.env.PATH = origEnv.PATH
  for (const key of ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME', 'AGENTDECK_PI_DISABLE_FALLBACK', 'FAKE_PI_LOG']) {
    if (origEnv[key] === undefined) delete process.env[key]
    else process.env[key] = origEnv[key]
  }
  if (!rmRfWithRetry(tmpRoot)) console.warn(`⚠ 临时目录未能清理（子进程 cwd 仍占用）: ${tmpRoot}`)
}

if (failures) {
  console.error(`\n❌ PI INTERACTION SMOKE FAILED (${failures})`)
  process.exit(1)
}
console.log('\n✅ PI INTERACTION SMOKE PASSED')
