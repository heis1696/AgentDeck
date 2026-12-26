import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

console.log('场景 1：调查等待被在途派单终局失败唤醒，并续等')
console.log('场景 2：没有派单失败时调查正常回灌')
const root = path.resolve(import.meta.dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-investigate-wake-'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const assert = (condition, message) => { if (!condition) throw new Error(message) }
const plugin = { name: 'electron-stub', setup(b) {
  b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
  b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'module.exports = { app: { getPath: () => process.cwd() } }', loader: 'js' }))
} }
async function bundle(source, name) {
  const outfile = path.join(tmp, name + '.cjs')
  await build({ entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', plugins: [plugin], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}
try {
  const [{ TaskStore }, { TaskService }, { TaskRunner }] = await Promise.all([
    bundle('src/main/store.ts', 'store'), bundle('src/main/task-service.ts', 'service'), bundle('src/main/runner.ts', 'runner')
  ])
  async function scenario(number, failure) {
    const label = `场景 ${number}`
    const dir = path.join(tmp, `s${number}`)
    const repo = path.join(dir, 'repo')
    fs.mkdirSync(repo, { recursive: true })
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
    git('init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init')
    const store = new TaskStore(path.join(dir, 'data'))
    const team = [
      { id: 'lead', name: 'Lead', backend: 'lead', role: 'leader', canDelegate: true, subordinates: ['fast', 'slow', 'investigator'] },
      { id: 'fast', name: 'Fast', backend: 'fast', role: 'worker' },
      { id: 'slow', name: 'Slow', backend: 'slow', role: 'worker' },
      { id: 'investigator', name: 'Investigator', backend: 'investigator', role: 'worker' }
    ]
    const service = new TaskService({ store, defaultBackend: 'lead', getAgent: (id) => team.find((a) => a.id === id) })
    const gates = new Map()
    const feedback = []
    const worker = (id) => ({ id, label: id, async probe() { return { ok: true } },
      async start({ events, turn }) {
        gates.set(id, (ok, response) => {
          if (ok) events.onEvent({ ts: Date.now(), kind: 'final', text: response }, turn)
          events.onTurnEnd({ ok, response, ...(ok ? {} : { error: response }) }, turn)
        })
        return { sessionId: id, async send() {}, async stop() {}, async close() {} }
      }
    })
    const leader = { id: 'lead', label: 'lead', supportsResume: true, async probe() { return { ok: true } },
      async start({ events, turn }) {
        const initial = `${failure ? '<delegate to="Fast">FAST_TASK</delegate>\n<delegate to="Slow">SLOW_TASK</delegate>\n' : ''}<investigate to="Investigator" reason="evidence">INV_TASK</investigate>`
        setTimeout(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: initial }, turn); events.onTurnEnd({ ok: true, response: initial, delegationText: initial }, turn) }, 10)
        return { sessionId: 'leader', turnScoped: true,
          async send(content, nextTurn) {
            feedback.push(content)
            const text = 'LEADER_ACK'
            events.onEvent({ ts: Date.now(), kind: 'final', text }, nextTurn)
            events.onTurnEnd({ ok: true, response: text }, nextTurn)
          }, async stop() {}, async close() {} }
      }
    }
    const runner = new TaskRunner(store, new Map([['lead', leader], ...['fast', 'slow', 'investigator'].map((id) => [id, worker(id)])]),
      () => ({ concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
    runner.attachTeam(() => team)
    runner.attachTaskService(service)
    runner.attachInvestigate(runner.createInvestigateHandler({ pollMs: 5, heartbeatMs: 20 }))
    const task = service.create({ title: label, prompt: 'RUN_LEADER', workdir: repo, backend: 'lead', agentId: 'lead' })
    const children = () => store.list().filter((t) => t.parentTaskId === task.id)
    const investigation = () => children().filter((t) => t.investigation === true)
    const notes = () => store.readEvents(task.id).map((e) => e.text ?? '').join('\n')
    const waitFor = async (predicate, what, timeout = 30000) => {
      const until = Date.now() + timeout
      while (Date.now() < until) {
        const count = investigation().length
        assert(count <= 1, `${label}：调查子单重复创建（${count}）`)
        if (predicate()) return
        const parent = store.get(task.id)
        assert(parent?.status !== 'failed', `${label}：领队失败：${parent?.error}`)
        await sleep(10)
      }
      throw new Error(`${label}：等待${what}超时；parent=${JSON.stringify(store.get(task.id))} children=${JSON.stringify(children())} feedback=${JSON.stringify(feedback)} notes=${notes()}`)
    }
    runner.enqueue(task)
    await waitFor(() => investigation().length === 1 && gates.has('investigator') && store.get(task.id)?.suspended?.reason === 'investigating' && (!failure || (gates.has('fast') && gates.has('slow'))), '调查等待和子单启动')
    assert(investigation().length === 1 && investigation()[0].status === 'running', `${label}：调查子单应在运行`)
    if (failure) {
      gates.get('fast')(false, 'FAST_TERMINAL_FAILURE')
      await waitFor(() => feedback.some((s) => s.includes('FAST_TERMINAL_FAILURE')) && notes().includes('暂停等待只读调查'), '失败提前回灌及唤醒注记')
      assert(investigation()[0].status === 'running', `${label}：提前回灌时调查仍应运行`)
      assert(children().find((t) => t.agentId === 'slow')?.status === 'running', `${label}：提前回灌时慢派单仍应运行`)
      assert(children().find((t) => t.agentId === 'fast')?.status === 'failed', `${label}：失败派单应为终态`)
      await waitFor(() => !!children().find((t) => t.agentId === 'fast')?.delegateDeliveredAt, '失败派单送达盖戳')
    }
    gates.get('investigator')(true, 'INVESTIGATION_REPORT_MARKER')
    if (failure) gates.get('slow')(true, 'SLOW_DELEGATION_MARKER')
    await waitFor(() => store.get(task.id)?.status === 'done', '领队完成')
    assert(investigation().length === 1, `${label}：调查子单数量应为 1`)
    if (failure) assert(feedback.some((s) => s.includes('SLOW_DELEGATION_MARKER')), `${label}: slow delegation result missing`)
    assert(feedback.some((s) => s.includes('INVESTIGATION_REPORT_MARKER')), `${label}: investigation report missing`)
    if (!failure) assert(!notes().includes('\u6682\u505c\u7b49\u5f85\u53ea\u8bfb\u8c03\u67e5'), `${label}: unexpected wake`)
    console.log(`  ${label}通过：调查子单 1 个，领队 done`)
  }
  await scenario(1, true)
  await scenario(2, false)
  console.log('✅ INVESTIGATE WAKE SMOKE PASSED')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
