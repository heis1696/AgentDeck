// P4 自动重试冒烟：瞬态失败自动重跑、非瞬态不重试、上限 2 次
// 429 属 rate_limit → 生产默认退避 60s；测试置 0 立即重试
process.env.AGENTDECK_RETRY_DELAY_MS = '0'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

const root = path.resolve(import.meta.dirname, '..')
for (const [src, out] of [['runner', 'smoke-runner'], ['store', 'smoke-store']]) {
  await build({
    entryPoints: [path.join(root, `src/main/${src}.ts`)],
    outfile: path.join(root, `out/${out}.cjs`),
    bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron']
  })
}
const runnerModule = await import(pathToFileURL(path.join(root, 'out/smoke-runner.cjs')).href)
const storeModule = await import(pathToFileURL(path.join(root, 'out/smoke-store.cjs')).href)
const { TaskRunner } = runnerModule.default ?? runnerModule
const { TaskStore } = storeModule.default ?? storeModule

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(store, id, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const t = store.get(id)
    if (t && t.status !== 'queued' && t.status !== 'running') return t
    await wait(50)
  }
  return store.get(id)
}

/** 可编程假后端：按脚本依次决定每轮 start 的命运 */
function makeBackend(id, script, { supportsResume = true } = {}) {
  let i = 0
  const resumes = []
  const prompts = []
  return {
    id,
    label: id,
    supportsResume,
    probe: async () => ({ ok: true, detail: '' }),
    start: ({ prompt, events, resumeSessionId }) =>
      new Promise((resolve, reject) => {
        resumes.push(resumeSessionId)
        prompts.push(prompt)
        const step = script[Math.min(i++, script.length - 1)]
        setTimeout(() => {
          events.onSessionId?.(`s_${id}`)
          if (step.emitProgress) events.onEvent({ ts: Date.now(), kind: 'text', text: step.emitProgress })
          if (step.fail) return reject(new Error(step.fail))
          events.onEvent({ ts: Date.now(), kind: 'final', text: step.ok })
          events.onTurnEnd({ response: step.ok, ok: true })
          resolve({
            sessionId: `s_${id}`,
            send: async () => {},
            stop: async () => {},
            close: async () => {}
          })
        }, 30)
      }),
    getResumes: () => resumes,
    getPrompts: () => prompts
  }
}

let failed = 0
const ok = (cond, msg) => { console.log(`  ${cond ? '✓' : '✗'} ${msg}`); if (!cond) failed++ }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-retry-'))
const store = new TaskStore(tmp)

// 用例 1：首轮 429（可重试）→ 第二轮成功
const flaky = makeBackend('flaky', [{ fail: 'Error: 429 Too Many Requests' }, { ok: '第二次成了' }])
const retrySnapshots = []
const r1 = new TaskRunner(store, new Map([[flaky.id, flaky]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }),
  ({ status, attempt, error, failure, runId }) => retrySnapshots.push({ status, attempt, error, failure, runId }))
const t1 = store.create({ title: '瞬态失败', prompt: 'p', workdir: '', backend: 'flaky' })
r1.enqueue(t1)
const f1 = await waitFor(store, t1.id)
ok(f1.status === 'done', `429 后自动重试至 done（got ${f1.status}）`)
ok(f1.attempt === 1, `attempt = 1（got ${f1.attempt}）`)
ok(f1.result === '第二次成了', '结果来自第二轮')
const queued = retrySnapshots.find((t) => t.status === 'queued' && t.attempt === 1)
const restarted = retrySnapshots.find((t) => t.status === 'running' && t.attempt === 1)
ok(queued && !queued.runId && !queued.error && !queued.failure, '自动重排推送立即清除上次失败，不等再次认领')
ok(restarted?.runId === f1.runId && !restarted.error && !restarted.failure, '新运行首次 running 推送已无旧错误，不等 final')
ok(flaky.getResumes()[1] === 's_flaky', '首次 429 后使用失败前持久化的 session id 续跑')
ok(flaky.getPrompts()[1].includes('p'), '零进展即失败时第 2 轮仍保留原始任务 prompt')
ok(store.readEvents(t1.id).some((e) => e.kind === 'status' && e.text.includes('自动重试 1/2') && e.text.includes('续会话')), '事件流留有重试记录（失败前取得 session → 续会话）')

// 用例 2：401（不可重试）→ 直接 failed
const auth = makeBackend('auth', [{ fail: 'HTTP 401 Unauthorized' }, { ok: '不该出现' }])
const r2 = new TaskRunner(store, new Map([[auth.id, auth]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }))
const t2 = store.create({ title: '凭证失败', prompt: 'p', workdir: '', backend: 'auth' })
r2.enqueue(t2)
const f2 = await waitFor(store, t2.id)
ok(f2.status === 'failed' && f2.failure?.code === 'provider_auth', '401 → failed + provider_auth')
ok(!f2.attempt, '不自动重试')

// 用例 3：恒 429 → 重试打满 2 次后终态 failed
const dead = makeBackend('dead', [{ fail: 'Error: 429 rate limit' }])
const r3 = new TaskRunner(store, new Map([[dead.id, dead]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }))
const t3 = store.create({ title: '持续限流', prompt: 'p', workdir: '', backend: 'dead' })
r3.enqueue(t3)
const f3 = await waitFor(store, t3.id, 30000)
ok(f3.status === 'failed', `打满上限后 failed（got ${f3.status}）`)
ok(f3.error?.includes('429') && f3.failure?.retryable, '重试耗尽保留本次错误与分类')
ok(f3.attempt === 2, `attempt = 2（got ${f3.attempt}）`)
const retries3 = store.readEvents(t3.id).filter((e) => e.kind === 'status' && e.text.includes('自动重试'))
ok(retries3.length === 2, `事件流两条重试记录（got ${retries3.length}）`)

// 用例 4：429 退避窗口内可以取消，定时器不能复活任务。
process.env.AGENTDECK_RETRY_DELAY_MS = '250'
const cancellable = makeBackend('cancellable', [{ fail: 'Error: 429 Too Many Requests' }, { ok: '不应执行' }])
const r4 = new TaskRunner(store, new Map([[cancellable.id, cancellable]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }))
const t4 = store.create({ title: '退避取消', prompt: 'p', workdir: '', backend: 'cancellable' })
r4.enqueue(t4)
const backoff = await waitFor(store, t4.id)
ok(backoff.status === 'failed' && backoff.error?.includes('429') && backoff.failure?.retryable && r4.hasPendingRetry(t4.id), '退避中仍保留真实失败与重试提示')
const c4 = await r4.cancel(t4.id)
await wait(350)
ok(c4.ok && store.get(t4.id).status === 'cancelled', '退避中的自动重试可取消且保持 cancelled')
ok(cancellable.getResumes().length === 1, '取消后退避定时器未再次启动 provider')

// A transfer or a manual park during backoff invalidates the scheduled retry.
for (const mode of ['transfer', 'park']) {
  const backend = makeBackend('backoff-' + mode, [{ fail: 'Error: 429 Too Many Requests' }, { ok: 'must not run' }])
  const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }))
  const leader = store.create({ title: 'old leader', prompt: 'p', workdir: '', backend: backend.id, parked: true })
  store.update(leader.id, { status: 'failed' })
  const child = store.create({ title: 'old worker', prompt: 'p', workdir: '', backend: backend.id, parentTaskId: leader.id })
  runner.enqueue(child)
  await waitFor(store, child.id)
  ok(runner.hasPendingRetry(child.id), mode + ' retry timer pending')
  if (mode === 'transfer') {
    const successor = store.create({ title: 'new leader', prompt: 'p', workdir: '', backend: backend.id, continuesFrom: leader.id, parked: true })
    store.update(successor.id, { transfer: { fromTaskId: leader.id } })
  } else store.update(child.id, { parked: true })
  await wait(400)
  ok(store.get(child.id).status === 'failed' && backend.getResumes().length === 1 && !runner.hasPendingRetry(child.id), mode + ' prevents backoff retry')
  await runner.shutdown()
}

await Promise.all([r1.shutdown(), r2.shutdown(), r3.shutdown(), r4.shutdown()])

// 用例 5：已有模型输出进展的瞬态失败在带 sessionId 续跑时只发精简续跑指令，不重复塞完整首轮 prompt
process.env.AGENTDECK_RETRY_DELAY_MS = '0'
const resumeProg = makeBackend('resumeprog', [
  { emitProgress: '已读取前两份文件', fail: 'Error: 429 Too Many Requests' },
  { ok: '从已有进度续跑完成' }
])
const r5 = new TaskRunner(store, new Map([[resumeProg.id, resumeProg]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }))
const t5 = store.create({ title: '有进展重试', prompt: 'ORIGINAL_LONG_TASK_PROMPT', workdir: '', backend: 'resumeprog' })
r5.enqueue(t5)
const f5 = await waitFor(store, t5.id)
await r5.shutdown()
ok(f5.status === 'done' && resumeProg.getResumes()[1] === 's_resumeprog', '有进展 429 重试正常完成并带原 sessionId 续跑')
ok(
  resumeProg.getPrompts()[1].includes('自动重试续跑') && !resumeProg.getPrompts()[1].includes('ORIGINAL_LONG_TASK_PROMPT'),
  '有进展续跑回合改发精简续跑指令，不重复注入首轮长 prompt'
)

if (failed) { console.error(`\n❌ RETRY SMOKE FAILED (${failed})`); process.exit(1) }
console.log('\n✅ RETRY SMOKE PASSED')
