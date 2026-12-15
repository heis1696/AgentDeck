import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import assert from 'node:assert/strict'

const root = path.resolve(import.meta.dirname, '..')
async function bundle(entry, name) {
  const outfile = path.join(root, 'out', `${name}.cjs`)
  await build({ entryPoints: [path.join(root, entry)], outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] })
  return import(pathToFileURL(outfile).href)
}
const { TaskRunner } = await bundle('src/main/runner.ts', 'smoke-inturn-runner')
const { TaskStore } = await bundle('src/main/store.ts', 'smoke-inturn-store')
const { createZcodeBackend } = await bundle('src/main/backends/zcode.ts', 'smoke-inturn-zcode')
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
  process.env.INTURN_MODE = name === 'R1b' ? 'samples' : 'silent'
  process.env.AGENTDECK_TURN_CAP_MS = name === 'R4' ? '5000' : '800'
  process.env.AGENTDECK_TURN_IDLE_MS = '3000'
  process.env.AGENTDECK_RETRY_DELAY_MS = '0'
  const store = new TaskStore(temp)
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fixture }))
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
    process.env.AGENTDECK_TURN_IDLE_MS = name === 'R4' ? '250' : name === 'R1b' ? '500' : '3000'
    const before = events().length
    check((await runner.followUp(task.id, 'WAIT-IN-TURN', { wait: false })).ok, `${name}: 接受测试续聊`)
    await waitUntil(() => events().slice(before).some((event) => event.kind === 'tool' && event.text === 'TaskOutput'), `${name}: TaskOutput started`)
    check(events().slice(before).some((event) => event.text?.includes('后台任务已启动')), `${name}: 台账登记状态已持久化`)
    if (name === 'R2') await runner.sendFollowUpNow(task.id, { content: '继续' })
    if (name === 'R3') await runner.cancel(task.id)
    if (name === 'R1b') {
      await waitUntil(() => requests().filter((entry) => entry === 'SAMPLE').length >= 10, `${name}: samples`)
      check(store.get(task.id).status === 'running', `${name}: 多次采样跨过回合上限仍运行`)
      fs.writeFileSync(control, 'complete')
    }
    await waitUntil(() => store.get(task.id)?.status !== 'running', `${name}: settled`)
    store.flushEvents(task.id)
    const snapshot = { task: store.get(task.id), events: events().slice(before), requests: requests() }
    console.log(JSON.stringify({ scenario: name, status: snapshot.task.status, error: snapshot.task.error, fired, turnResults, transitions, events: snapshot.events.map(({ seq, kind, text }) => ({ seq, kind, text })), requests: snapshot.requests }))
    if (name === 'R2') {
      check(fired === 1, 'R2: 取消借道 expire 调用 onFire')
      check(!transitions.some((entry) => entry.error?.includes('回合超时')), 'R2: 虚假超时未持久化为任务 error')
      check(turnResults.some((result) => result.error?.includes('回合超时')), 'R2: sendTurn 返回超时结果')
      check(snapshot.events.some((event) => event.text?.includes('⚡ 已中断')), 'R2: 持久化立即发送留痕')
      check(!snapshot.events.some((event) => event.text?.includes('回合超时')), 'R2: 旧回合超时文案未落入事件')
    }
    if (name === 'R1') {
      check(!snapshot.events.some((event) => event.kind === 'final' || event.kind === 'usage'), 'R1: 失败回合没有 final 或 usage')
      check((await runner.followUp(task.id, '继续', { wait: false })).ok, 'R1: 失败任务接受普通续聊')
      await waitUntil(() => store.get(task.id)?.status === 'done', 'R1: follow-up completed')
      check(requests().includes('session/resume'), 'R1: 普通续聊重新启动并 resume')
      check(!events().some((event) => event.text?.includes('⚡ 已中断')), 'R1: 普通续聊没有立即中断留痕')
    }
    if (name === 'R1' || name === 'R4') check(snapshot.task.status === 'failed', `${name}: 静默被判失败`)
    if (name === 'R1b') check(snapshot.task.status === 'done' && snapshot.task.result === 'CALLBACK-DONE', 'R1b: 后台回调正常完成回合')
    if (name === 'R3') check(snapshot.task.status === 'cancelled', `${name}: 主动停止保持 cancelled`)
  } finally {
    await runner.shutdown()
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}
for (const name of ['R1', 'R1b', 'R2', 'R3', 'R4']) await scenario(name)