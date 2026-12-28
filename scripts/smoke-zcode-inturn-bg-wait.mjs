import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

const root = path.resolve(import.meta.dirname, '..')
const wireTap = {
  name: 'inturn-wire-tap',
  setup(context) {
    context.onLoad({ filter: /[\\/]zcode(?:[\\/]background)?\.ts$/ }, async ({ path: file }) => {
      const source = await fs.promises.readFile(file, 'utf8')
      const marker = 'const bgLedger = createZcodeBackgroundLedger()'
      if (!source.includes(marker)) {
        if (/[\\/]zcode\.ts$/.test(file) && fs.existsSync(path.join(path.dirname(file), 'zcode', 'background.ts'))) return undefined
        throw new Error(`ledger tap marker missing in ${file}`)
      }
      return { contents: source.replace(marker, `${marker}\n      ;(globalThis as any).__inturnLedgers?.push(bgLedger)`), loader: 'ts', resolveDir: path.dirname(file) }
    })
    context.onLoad({ filter: /zcode-transport\.ts$/ }, async ({ path: file }) => {
      const source = await fs.promises.readFile(file, 'utf8')
      const marker = 'onMessage(handler: (message: ZcodeWireMessage) => void): () => void {'
      if (!source.includes(marker)) throw new Error(`wire tap marker missing in ${file}`)
      return { contents: source.replace(marker, `${marker}\n    ;(globalThis as any).__inturnWireHandlers?.push(handler)`), loader: 'ts' }
    })
  }
}
async function bundle(entry, name) {
  const outfile = path.join(root, 'out', `${name}.cjs`)
  await build({ entryPoints: [path.join(root, entry)], outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], plugins: entry.endsWith('/zcode.ts') ? [wireTap] : [] })
  return import(pathToFileURL(outfile).href)
}
const { TaskRunner } = await bundle('src/main/runner.ts', 'smoke-inturn-runner')
const { TaskStore } = await bundle('src/main/store.ts', 'smoke-inturn-store')
const { createZcodeBackend } = await bundle('src/main/backends/zcode.ts', 'smoke-inturn-zcode')
// 旧版源码只用 git 检出到临时目录（临时索引文件，不碰仓库真实索引，也不依赖 PATH 上的 tar：
// npm run 走 cmd 时 tar 会解析到 Windows 自带的 bsdtar，处理不了这种路径）
const oldRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-zcode-040-'))
const oldEnv = { ...process.env, GIT_INDEX_FILE: path.join(oldRoot, '.git-index') }
for (const args of [['read-tree', '3d57ff5'], ['checkout-index', '-a', `--prefix=${oldRoot.replace(/\\/g, '/')}/`]]) {
  const step = spawnSync('git', args, { cwd: root, env: oldEnv, maxBuffer: 100 * 1024 * 1024 })
  assert.equal(step.status, 0, `git ${args.join(' ')} failed: ${step.stderr}`)
}
const oldOut = path.join(oldRoot, 'zcode-040.cjs')
await build({ absWorkingDir: oldRoot, entryPoints: ['src/main/backends/zcode.ts'], outfile: oldOut, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], plugins: [wireTap] })
const { createZcodeBackend: createOldBackend } = await import(pathToFileURL(oldOut).href)
const fixture = path.join(root, 'scripts/fixtures/fake-zcode-app-server-inturn.mjs')
const waitUntil = async (predicate, label, limit = 12000) => {
  const deadline = Date.now() + limit
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
const check = (condition, description) => { assert.ok(condition, description); console.log(`  ✓ ${description}`) }

async function scenario(name) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `inturn-${name}-`))
  const log = path.join(temp, 'requests')
  const control = path.join(temp, 'complete')
  process.env.INTURN_REQUEST_LOG = log
  process.env.INTURN_CONTROL = control
  process.env.INTURN_LATE = name === 'R0' || name === 'R1' ? '1' : '0'
  process.env.INTURN_MODE = name === 'R1b' || name === 'R0' ? 'samples' : 'silent'
  process.env.AGENTDECK_TURN_CAP_MS = name === 'R4' ? '5000' : name === 'R0' ? '800' : '200'
  process.env.AGENTDECK_TURN_IDLE_MS = '3000'
  process.env.AGENTDECK_RETRY_DELAY_MS = '0'
  globalThis.__inturnWireHandlers = []
  globalThis.__inturnLedgers = []
  const store = new TaskStore(temp)
  const backend = (name === 'R0' ? createOldBackend : createZcodeBackend)(() => ({ nodePath: process.execPath, zcodePath: fixture }))
  const runner = new TaskRunner(store, new Map([['zcode', backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }))
  const transitions = []
  const updateIf = store.updateIf.bind(store)
  store.updateIf = (...args) => { const result = updateIf(...args); if (result && args[2]?.status) transitions.push({ status: args[2].status, error: args[2].error }); return result }
  const turnResults = []
  let fired = 0
  const originalSendTurn = runner.sendTurn.bind(runner)
  runner.sendTurn = async (...args) => { const result = await originalSendTurn(...args); turnResults.push(result); return result }
  const sentinel = runner.kernel.idleSentinel.bind(runner.kernel)
  runner.kernel.idleSentinel = (id, onFire) => sentinel(id, (budget) => { fired++; onFire?.(budget) })
  const task = store.create({ title: name, prompt: 'INITIAL', workdir: temp, backend: 'zcode' })
  const events = () => store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER)
  const requests = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []
  try {
    runner.enqueue(task)
    await waitUntil(() => store.get(task.id)?.status === 'done', `${name}: initial`)
    process.env.AGENTDECK_TURN_IDLE_MS = name === 'R4' ? '250' : (name === 'R1' || name === 'R1b') ? '300' : '3000'
    const before = events().length
    check((await runner.followUp(task.id, 'WAIT-IN-TURN', { wait: false })).ok, `${name}: 接受测试续聊`)
    await waitUntil(() => events().slice(before).some((event) => event.kind === 'tool' && event.text === 'TaskOutput'), `${name}: TaskOutput started`)
    check(events().slice(before).some((event) => event.text?.includes('后台任务已启动')), `${name}: 台账登记状态已持久化`)
    check(globalThis.__inturnLedgers[0]?.size() === 1, '后台任务在旧适配器台账中')
    store.flushEvents(task.id)
    const file = path.join(temp, 'tasks', task.id, 'events.jsonl')
    const persisted = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const bashArgs = JSON.stringify({ command: 'fixture', run_in_background: true })
    const waitArgs = JSON.stringify({ task_id: 'exec_inturn', block: true, timeout: 600000 })
    check(persisted.some((event) => event.text === 'Bash' && event.data?.phase === 'started' && event.data.args === bashArgs), `${name}: Bash started 的 args 字节原样落盘`)
    check(persisted.some((event) => event.text === 'TaskOutput' && event.data?.phase === 'started' && event.data.args === waitArgs), `${name}: TaskOutput started 的 args 字节原样落盘`)
    if (name === 'R2') await runner.sendFollowUpNow(task.id, { content: '继续' })
    if (name === 'R3') await runner.cancel(task.id)
    if (name === 'R1b') {
      // M6（§14.5 有意识更新，I03/I05）：process/resourceSample 属连接层无关遥测，绝不续命内核看门狗或 ZCode 回合静默判停，
      // 持续采样期间到达回合预算后必须正常按回合超时判败（不再无限拖延）
      await waitUntil(() => requests().filter((entry) => entry === 'SAMPLE').length >= 2, `${name}: samples`)
    }
    await waitUntil(() => store.get(task.id)?.status !== 'running', `${name}: settled`)
    store.flushEvents(task.id)
    const snapshot = { task: store.get(task.id), events: events().slice(before), requests: requests() }
    console.log(JSON.stringify({ scenario: name, status: snapshot.task.status, error: snapshot.task.error, fired, turnResults, transitions, events: snapshot.events.map(({ seq, kind, text }) => ({ seq, kind, text })), requests: snapshot.requests }))
    if (name === 'R0' || name === 'R1') {
      check(snapshot.requests.includes('session/stop') && snapshot.requests.includes('session/close'), `${name}: 失败后请求 stop 和 close`)
      check(!snapshot.requests.includes('session/cancelBackgroundTask'), `${name}: 失败未请求取消后台任务`)
      check(!snapshot.events.some((event) => event.text?.includes('⚡ 已中断')), `${name}: 失败回合无立即发送留痕`)
    }
    if (name === 'R1') {
      // M6（§13 M6 / §14.5 有意识更新，单裁决者交权）：托管 ZCode 回合不再由适配器 cap(200ms) 抢跑独立结算，
      // 唯一裁决权归宿主 ExecutionKernel('turn')，经工具宽限（3x=900ms）后统一判超时并落 kind:'monitor'，且超时与 closeSession 共享单次 session/stop
      check(fired === 1 && snapshot.task.error === '回合超时（0 分钟无进展，已停止本回合）', 'R1(M6 单裁决者): 托管 ZCode 由宿主统一看门狗唯一裁决，不被适配器 200ms cap 抢跑')
      check(snapshot.events.some((event) => event.kind === 'monitor' && event.data?.exit === 'idle-expired'), 'R1(M6 单裁决者): 落盘统一 idle-expired 结构化监测事件')
      check(snapshot.requests.filter((r) => r === 'session/stop').length === 1, `R1(M6 单次 stop): 超时与关闭会话共享唯一 session/stop RPC (got ${snapshot.requests.filter((r) => r === 'session/stop').length})`)
    }
    if (name === 'R1b') {
      check(snapshot.requests.filter((entry) => entry === 'SAMPLE').length >= 2, 'R1b(M6 I03/I05): 期间持续收到 process/resourceSample')
      check(fired === 1 && snapshot.task.error === '回合超时（0 分钟无进展，已停止本回合）', 'R1b(M6 I03/I05 + 单裁决者): 纯采样不续命宿主看门狗，也不被适配器 200ms cap 抢跑')
      check(snapshot.events.some((event) => event.kind === 'monitor' && event.data?.exit === 'idle-expired'), 'R1b(M6 单裁决者): 落盘统一 idle-expired 结构化监测事件')
      check(snapshot.requests.filter((r) => r === 'session/stop').length === 1 && snapshot.requests.includes('session/close'), 'R1b(M6 I03/I05): 超时后发出唯一 session/stop 和 session/close')
    }
    if (name === 'R4') {
      check(fired === 1 && snapshot.task.error === '回合超时（0 分钟无进展，已停止本回合）', 'R4: 真空转持久化内核超时原文')
      check(snapshot.requests.filter((r) => r === 'session/stop').length === 1, 'R4(M6 单次 stop): 真空转与关会话共享唯一 session/stop')
    }
    if (name === 'R2') {
      // M6（§11.2 / §14.5 有意识更新，I09）：sendFollowUpNow 走 releaseWaiter('superseded')，不再借道 expire 调 onFire 或返回虚假回合超时
      check(fired === 0, 'R2(M6 §11.2): 立即发送走 releaseWaiter，绝不调 onFire')
      check(!transitions.some((entry) => entry.error?.includes('回合超时')), 'R2: 虚假超时未持久化为任务 error')
      check(!turnResults.some((result) => result.error?.includes('回合超时')), 'R2(M6 §11.2): sendTurn 返回非超时释放结果')
      check(snapshot.events.some((event) => event.text?.includes('⚡ 已中断')), 'R2: 持久化立即发送留痕')
      check(snapshot.events.some((event) => event.kind === 'monitor' && event.data?.reasonCode === 'superseded'), 'R2(M6 I09): 落盘 superseded 结构化监测事件')
      check(!snapshot.events.some((event) => event.text?.includes('回合超时')), 'R2: 旧回合超时文案未落入事件')
    }
    if (['R0', 'R1', 'R1b', 'R3', 'R4'].includes(name)) {
      check(!snapshot.events.some((event) => event.kind === 'final' || event.kind === 'usage'), `${name}: 旧回合没有 final 或 usage`)
      if (name === 'R0' || name === 'R1') check(globalThis.__inturnLedgers[0]?.size() === 0, '关闭旧连接时清空旧适配器台账')
      const followStart = events().length
      const requestStart = requests().length
      check((await runner.followUp(task.id, '继续', { wait: false })).ok, `${name}: 终态任务接受普通续聊`)
      if (name === 'R0' || name === 'R1') {
        await waitUntil(() => requests().slice(requestStart).includes('session/send'), `${name}: resumed send`)
        const oldHandler = globalThis.__inturnWireHandlers[0]
        check(typeof oldHandler === 'function', `${name}: 捕获旧适配器线级处理器`)
        oldHandler({ method: 'session/event', params: { type: 'session.updated', payload: { taskId: 'exec_inturn', toolCallId: 'call_bash', toolName: 'Bash', taskKind: 'bash', status: 'completed' } } })
        oldHandler({ method: 'session/event', params: { type: 'turn.started', payload: { inputSource: 'background_task', input: '<task-notification>exec_inturn</task-notification>' } } })
        oldHandler({ method: 'session/event', params: { type: 'model.request.status', payload: { status: 'OLD-BARRIER' } } })
        fs.writeFileSync(control, 'late')
        await waitUntil(() => events().slice(followStart).some((event) => event.text === 'LATE-BARRIER'), `${name}: late barrier`)
        const lateEvents = events().slice(followStart)
        check(!lateEvents.some((event) => event.text === 'OLD-BARRIER'), '旧连接迟到消息被运行归属门丢弃')
        check(globalThis.__inturnLedgers.every((ledger) => ledger.size() === 0), '迟到完成后旧、新实例台账均为空')
        check(store.get(task.id).status === 'running', `${name}: 迟到完成和回调帧不提前结束新回合`)
        check(!lateEvents.some((event) => event.text?.includes('后台任务已完成')), `${name}: 新实例未把旧 taskId 识别为台账任务`)
        fs.writeFileSync(control, 'release')
      }
      await waitUntil(() => store.get(task.id)?.status === 'done', `${name}: follow-up completed`)
      store.flushEvents(task.id)
      const followEvents = events().slice(followStart)
      const followRequests = requests().slice(requestStart)
      check(followRequests.includes('PROCESS') && followRequests.includes('session/resume'), `${name}: 普通续聊重新启动并 resume`)
      check(!followEvents.some((event) => event.text?.includes('⚡ 已中断')), `${name}: 普通续聊没有立即中断留痕`)
      console.log(JSON.stringify({ followup: name, events: followEvents.map(({ seq, kind, text }) => ({ seq, kind, text })), requests: followRequests, result: store.get(task.id)?.result }))
    }
    if (name === 'R0') {
      check(snapshot.requests.filter((entry) => entry === 'SAMPLE').length >= 2, 'R0: 采样持续时旧硬上限仍到期')
      check(snapshot.task.error === '等待回合结束超时（1 秒）', 'R0: 旧硬上限文案原样落盘')
    }
    if (name === 'R1' || name === 'R1b' || name === 'R4' || name === 'R0') check(snapshot.task.status === 'failed', `${name}: 回合被判失败`)
    if (name === 'R3') check(snapshot.task.status === 'cancelled', `${name}: 主动停止保持 cancelled`)
  } finally {
    await runner.shutdown()
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}
try {
  for (const name of ['R0', 'R1', 'R1b', 'R2', 'R3', 'R4']) await scenario(name)
} finally {
  fs.rmSync(oldRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}