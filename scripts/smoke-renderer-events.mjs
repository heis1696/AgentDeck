import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-renderer-events.cjs')
await build({
  entryPoints: [path.join(root, 'src/renderer/src/hooks/taskEventsController.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18'
})
const { TaskEventsController, TASK_EVENT_BATCH_MAX_ITEMS, TASK_EVENTS_PAGE_LIMIT } = await import(pathToFileURL(outfile).href)
const cacheOutfile = path.join(root, 'out', 'smoke-renderer-events-cache.cjs')
await build({
  entryPoints: [path.join(root, 'src/renderer/src/hooks/taskEventsCache.ts')],
  outfile: cacheOutfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18'
})
const { TaskEventsCache } = await import(pathToFileURL(cacheOutfile).href)
const turnModelOutfile = path.join(root, 'out', 'smoke-renderer-turn-model.cjs')
const reactStub = {
  name: 'stub-react',
  setup(builder) {
    builder.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'react-stub' }))
    builder.onLoad({ filter: /.*/, namespace: 'react-stub' }, () => ({
      contents: [
        'let slot = null;',
        'export const useRef = (v) => { if (!slot) slot = { current: v }; return slot; };',
        'export const useMemo = (fn) => fn();',
        'globalThis.__resetTurnModelReactStub = () => { slot = null; };'
      ].join('\n'),
      loader: 'js'
    }))
  }
}
await build({
  entryPoints: [path.join(root, 'src/renderer/src/hooks/turnModel.ts')],
  outfile: turnModelOutfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  plugins: [reactStub]
})
const { buildTurnTimeline, useTurnTimeline } = await import(pathToFileURL(turnModelOutfile).href)
const markdownOutfile = path.join(root, 'out', 'smoke-renderer-markdown.cjs')
await build({
  entryPoints: [path.join(root, 'src/renderer/src/components/Markdown.tsx')],
  outfile: markdownOutfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  jsx: 'automatic',
  external: ['react', 'react-dom']
})
const { Markdown } = await import(pathToFileURL(markdownOutfile).href)

class FakeScheduler {
  nextId = 0
  timers = new Map()

  schedule(callback) {
    const id = ++this.nextId
    this.timers.set(id, callback)
    return id
  }

  cancel(id) {
    this.timers.delete(id)
  }

  flush() {
    const callbacks = [...this.timers.values()]
    this.timers.clear()
    for (const callback of callbacks) callback()
  }
}

function createSource(readSnapshot = async () => []) {
  const eventListeners = new Set()
  const invalidationListeners = new Set()
  const sidecarListeners = new Set()
  const deletionListeners = new Set()
  return {
    source: {
      readSnapshot,
      onEvent(callback) { eventListeners.add(callback); return () => eventListeners.delete(callback) },
      onEventsInvalidated(callback) { invalidationListeners.add(callback); return () => invalidationListeners.delete(callback) },
      onSidecarStatus(callback) { sidecarListeners.add(callback); return () => sidecarListeners.delete(callback) },
      onTaskDeleted(callback) { deletionListeners.add(callback); return () => deletionListeners.delete(callback) }
    },
    remove(taskId) { for (const callback of deletionListeners) callback(taskId) },
    emitEvent(taskId, event) { for (const callback of eventListeners) callback(taskId, event) },
    invalidate(taskId) { for (const callback of invalidationListeners) callback(taskId) },
    sidecar(status) { for (const callback of sidecarListeners) callback(status) },
    get listenerCount() { return eventListeners.size + invalidationListeners.size + sidecarListeners.size }
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const event = (seq, text = String(seq)) => ({ seq, ts: seq, kind: 'text', text })
const tick = () => new Promise((resolve) => setImmediate(resolve))

assert.equal(Markdown.compare({ text: 'unchanged' }, { text: 'unchanged' }), true, 'unchanged markdown skips rerender')
assert.equal(Markdown.compare({ text: 'before' }, { text: 'after' }), false, 'changed markdown rerenders')
console.log('  ✓ unchanged Markdown text skips parsing')

{
  const scheduler = new FakeScheduler()
  const bus = createSource()
  let merges = 0
  let latest = []
  const controller = new TaskEventsController('bulk', bus.source, (events) => { merges++; latest = events }, { scheduler })
  for (let seq = 1; seq <= 1000; seq++) bus.emitEvent('bulk', event(seq))
  scheduler.flush()
  assert.equal(latest.length, 1000, 'batching retains the complete log')
  assert.ok(merges < 1000, 'multiple events share each state merge')
  assert.ok(merges <= Math.ceil(1000 / TASK_EVENT_BATCH_MAX_ITEMS), 'batch size is capped')
  console.log(`  ✓ 1000 broadcasts retained in ${merges} batch merges (max ${TASK_EVENT_BATCH_MAX_ITEMS})`)
  controller.dispose()
}

{
  const firstRead = deferred()
  const oldBus = createSource(() => firstRead.promise)
  const nextBus = createSource()
  const nextScheduler = new FakeScheduler()
  const oldChanges = []
  const nextChanges = []
  const oldController = new TaskEventsController('task-a', oldBus.source, (events) => oldChanges.push(events))
  const staleRefresh = oldController.refresh()
  oldBus.emitEvent('task-a', event(1, 'old'))
  oldController.dispose()
  const nextController = new TaskEventsController('task-b', nextBus.source, (events) => nextChanges.push(events), { scheduler: nextScheduler })
  oldBus.emitEvent('task-a', event(2, 'stale'))
  nextBus.emitEvent('task-b', event(1, 'new'))
  nextScheduler.flush()
  firstRead.resolve([event(1, 'old-snapshot')])
  await staleRefresh
  assert.equal(oldBus.listenerCount, 0, 'task switch unsubscribes the old task')
  assert.equal(oldChanges.length, 0, 'late events and snapshots cannot update the new task')
  assert.equal(nextChanges.at(-1)[0].text, 'new')
  nextController.dispose()
}

{
  const snapshot = deferred()
  const scheduler = new FakeScheduler()
  const bus = createSource(() => snapshot.promise)
  let latest = []
  const controller = new TaskEventsController('snapshot', bus.source, (events) => { latest = events }, { scheduler })
  const refresh = controller.refresh()
  bus.emitEvent('snapshot', event(1, 'arrived-during-read'))
  scheduler.flush()
  snapshot.resolve([])
  await refresh
  assert.deepEqual(latest.map((item) => item.text), ['arrived-during-read'], 'snapshot merge retains broadcasts during the read')
  controller.dispose()
}

{
  let durable = [event(1, 'kept'), event(2, 'rewound')]
  let reads = 0
  const bus = createSource(async () => { reads++; return durable })
  const scheduler = new FakeScheduler()
  let latest = []
  const controller = new TaskEventsController('rewind', bus.source, (events) => { latest = events }, { scheduler })
  await controller.refresh()
  durable = [event(1, 'kept')]
  bus.invalidate('other-task')
  await tick()
  assert.equal(reads, 1, 'other task invalidation is ignored')
  bus.invalidate('rewind')
  await tick()
  assert.deepEqual(latest.map((item) => item.seq), [1], 'rewind invalidation applies the authoritative snapshot')

  durable = [event(1, 'reconnected')]
  bus.sidecar('ready')
  await tick()
  assert.equal(reads, 3, 'sidecar ready reconnect reloads the snapshot')
  assert.equal(latest[0].text, 'reconnected')
  controller.dispose()
}

{
  const scheduler = new FakeScheduler()
  let fail = true
  const bus = createSource(async () => {
    if (fail) { fail = false; throw new Error('snapshot failed') }
    return []
  })
  let latest = []
  const controller = new TaskEventsController('retry', bus.source, (events) => { latest = events }, { scheduler })
  await assert.rejects(controller.refresh(), /snapshot failed/)
  bus.emitEvent('retry', event(1, 'after-failure'))
  scheduler.flush()
  assert.equal(latest[0].text, 'after-failure', 'live updates continue after refresh failure')
  bus.emitEvent('retry', event(2, 'timer-cleanup'))
  assert.equal(scheduler.timers.size, 1)
  controller.dispose()
  assert.equal(scheduler.timers.size, 0, 'dispose cancels the batching timer')
  assert.equal(bus.listenerCount, 0, 'dispose removes all event subscriptions')
}

// ═══ readSnapshot 翻页：按每页最后 seq 继续读，直到读完，全部读完后一次提交 ═══
const pageLimit = TASK_EVENTS_PAGE_LIMIT ?? 5000 // 主进程 store.readEvents 默认上限（sidecar 同路径，见 src/main/store.ts）
{
  const total = 12000
  const store = Array.from({ length: total }, (_, i) => event(i + 1, `ev-${i + 1}`))
  const reads = []
  const changes = []
  const bus = createSource(async (taskId, afterSeq) => {
    reads.push(afterSeq)
    return store.filter((e) => e.seq > afterSeq).slice(0, pageLimit)
  })
  const controller = new TaskEventsController('paged', bus.source, (events) => { changes.push(events) }, { scheduler: new FakeScheduler() })
  await controller.refresh()
  assert.deepEqual(reads, [0, 5000, 10000], '翻页按每页最后的 seq 继续读（0 → 5000 → 10000）')
  assert.equal(changes.length, 1, '全部分页读完后才一次提交')
  assert.equal(changes[0].length, total, `超过主进程单页上限（5000）的事件全部保留（got ${changes[0].length}）`)
  controller.dispose()
}

// 普通短任务：只读一页，不多发一次请求
{
  const reads = []
  let latest = []
  const bus = createSource(async (taskId, afterSeq) => {
    reads.push(afterSeq)
    return [event(1, 'short')].filter((e) => e.seq > afterSeq)
  })
  const controller = new TaskEventsController('short', bus.source, (events) => { latest = events }, { scheduler: new FakeScheduler() })
  await controller.refresh()
  assert.deepEqual(reads, [0], '短日志只发一次读取请求')
  assert.deepEqual(latest.map((e) => e.text), ['short'])
  controller.dispose()
}

// 翻页期间到达的实时事件不丢（进入 pendingSnapshot，终态一次合并）
{
  const total = 5100
  const store = Array.from({ length: total }, (_, i) => event(i + 1, `p-${i + 1}`))
  const gate = deferred()
  const reads = []
  let latest = []
  const bus = createSource(async (taskId, afterSeq) => {
    reads.push(afterSeq)
    if (afterSeq === 0) await gate.promise
    return store.filter((e) => e.seq > afterSeq).slice(0, pageLimit)
  })
  const controller = new TaskEventsController('paged-live', bus.source, (events) => { latest = events }, { scheduler: new FakeScheduler() })
  const refresh = controller.refresh()
  gate.resolve()
  bus.emitEvent('paged-live', event(total + 1, 'live-during-pagination'))
  await refresh
  assert.equal(latest.length, total + 1, '翻页期间的实时事件并入快照提交')
  assert.ok(latest.some((e) => e.text === 'live-during-pagination'), '翻页期间到达的事件没有丢')
  controller.dispose()
}

// 任务切换/更新的刷新请求接管后：旧请求不再继续翻页，也不提交
{
  const total = 12000
  const store = Array.from({ length: total }, (_, i) => event(i + 1))
  const gate1 = deferred()
  const gate2 = deferred()
  let reads = 0
  let latest = []
  const bus = createSource(async (taskId, afterSeq) => {
    const myRead = ++reads
    if (afterSeq === 0 && myRead === 1) await gate1.promise
    if (afterSeq === 0 && myRead === 2) await gate2.promise
    return store.filter((e) => e.seq > afterSeq).slice(0, pageLimit)
  })
  const controller = new TaskEventsController('stale', bus.source, (events) => { latest = events }, { scheduler: new FakeScheduler() })
  const stale = controller.refresh()
  await tick()
  const fresh = controller.refresh()
  await tick()
  gate1.resolve()
  await stale
  assert.equal(reads, 2, '旧请求在第一页返回后即停止：不再继续翻页')
  gate2.resolve()
  await fresh
  assert.equal(reads, 4, '新请求正常翻页到读完')
  assert.equal(latest.length, total, '旧请求不提交，新请求的完整快照落地')
  controller.dispose()
}

// seq 没有前进时必须退出，不能死循环（服务端忽略 afterSeq 的兜底）
{
  const firstPage = Array.from({ length: pageLimit }, (_, i) => event(i + 1))
  let reads = 0
  let latest = []
  const bus = createSource(async () => { reads++; return firstPage })
  const controller = new TaskEventsController('stuck', bus.source, (events) => { latest = events }, { scheduler: new FakeScheduler() })
  await controller.refresh()
  assert.equal(reads, 2, 'seq 不前进时多读一页即退出（不无限翻页）')
  assert.equal(latest.length, pageLimit)
  controller.dispose()
}

// 翻页快照仍是权威替换：回退后旧尾部不能复活
{
  let durable = Array.from({ length: pageLimit + 100 }, (_, i) => event(i + 1, `d-${i + 1}`))
  let latest = []
  const bus = createSource(async (taskId, afterSeq) => durable.filter((e) => e.seq > afterSeq).slice(0, pageLimit))
  const controller = new TaskEventsController('paged-rewind', bus.source, (events) => { latest = events }, { scheduler: new FakeScheduler() })
  await controller.refresh()
  assert.equal(latest.length, pageLimit + 100)
  durable = [event(1, 'kept')]
  bus.invalidate('paged-rewind')
  await tick()
  assert.deepEqual(latest.map((e) => e.seq), [1], '翻页快照回退后旧尾部不复活')
  controller.dispose()
}

// ═══ 任务事件缓存：切回首帧有内容、只补增量，失效 / 删除 / 上限 / 串任务 ═══
function cacheHarness(options = {}) {
  const logs = new Map()
  const reads = []
  const gates = new Map()
  const bus = createSource(async (taskId, afterSeq) => {
    reads.push([taskId, afterSeq])
    await gates.get(taskId)?.promise
    return (logs.get(taskId) ?? []).filter((e) => e.seq > afterSeq).slice(0, pageLimit)
  })
  const cache = new TaskEventsCache(options.maxTasks, options.maxEvents)
  const scheduler = new FakeScheduler()
  const mount = (taskId) => {
    const view = { changes: [] }
    const controller = new TaskEventsController(taskId, bus.source, (events, urgent) => view.changes.push({ events, urgent }), { cache, scheduler })
    view.controller = controller
    view.loaded = controller.load()
    view.latest = () => view.changes.at(-1)?.events
    return view
  }
  const visit = async (taskId) => {
    const view = mount(taskId)
    await view.loaded
    view.controller.dispose()
    return view
  }
  return { logs, reads, gates, bus, cache, scheduler, mount, visit }
}
const range = (from, to, prefix = 'e') => Array.from({ length: to - from + 1 }, (_, i) => event(from + i, `${prefix}-${from + i}`))
const seqs = (events) => events.map((e) => e.seq)

{
  const h = cacheHarness()
  h.logs.set('a', range(1, 100))
  await h.visit('a')
  h.logs.set('a', range(1, 103))
  h.reads.length = 0
  const view = h.mount('a')
  assert.equal(view.latest()?.length, 100, '切回命中缓存：任何异步读取返回前就有内容')
  assert.equal(view.changes[0].urgent, true, '缓存首帧不降级')
  await view.loaded
  assert.deepEqual(h.reads, [['a', 99]], '只发一次从游标起的增量读')
  assert.deepEqual(seqs(view.latest()), seqs(range(1, 103)))
  view.controller.dispose()

  h.reads.length = 0
  const idle = h.mount('a')
  const cached = idle.latest()
  await idle.loaded
  assert.equal(idle.changes.length, 1, '没有新事件时不再提交')
  assert.equal(idle.latest(), cached)
  idle.controller.dispose()
  console.log('  ✓ cache hit shows content in the first frame and reads only the increment')
}

{
  const h = cacheHarness()
  h.logs.set('a', range(1, 100))
  await h.visit('a')
  h.bus.invalidate('a')
  h.logs.set('a', range(1, 40, 'after-rewind'))
  h.reads.length = 0
  const view = h.mount('a')
  assert.equal(view.changes.length, 0, '离开期间回退过：不显示旧内容')
  await view.loaded
  assert.deepEqual(h.reads, [['a', 0]])
  assert.equal(view.latest().length, 40)
  view.controller.dispose()

  // 没收到通知也要靠锚点发现：截断后续写出同一个 seq / 截断后更短
  for (const rewritten of [range(1, 60, 'rewritten'), range(1, 20, 'shorter')]) {
    h.logs.set('a', range(1, 40, 'after-rewind'))
    h.bus.invalidate('a')
    await h.visit('a')
    h.logs.set('a', rewritten)
    h.reads.length = 0
    const checked = h.mount('a')
    await checked.loaded
    assert.deepEqual(h.reads, [['a', 39], ['a', 0]], '锚点对不上退回全量')
    assert.deepEqual(checked.latest(), rewritten)
    checked.controller.dispose()
  }

  // 增量里 seq 不连续也退回全量
  h.bus.invalidate('a')
  h.logs.set('a', range(1, 40))
  await h.visit('a')
  h.logs.set('a', [...range(1, 40), event(45, 'gap')])
  h.reads.length = 0
  await h.visit('a')
  assert.deepEqual(h.reads, [['a', 39], ['a', 0]])
  console.log('  ✓ rewind while unmounted never shows stale content')
}

{
  const h = cacheHarness()
  h.logs.set('a', range(1, 100))
  const live = h.mount('a')
  await live.loaded
  h.bus.emitEvent('a', { ...event(100.000001, 'partial'), durability: 'live' })
  h.scheduler.flush()
  assert.equal(live.latest().at(-1).text, 'partial', '挂载期间 live 片段照常显示')
  h.bus.emitEvent('a', event(101, 'durable'))
  h.bus.emitEvent('a', { ...event(101.000002, 'partial-2'), durability: 'live' })
  h.bus.emitEvent('a', event(103, 'pushed-after-missed-102'))
  live.controller.dispose() // 尚未提交的批次也要进缓存
  assert.equal(h.cache.peek('a').cursor, 101, '游标只取连续持久事件的整数 seq')
  assert.deepEqual(seqs(h.cache.peek('a').events), seqs(range(1, 101)), 'live 片段与缺口之后的事件不缓存')
  h.logs.set('a', [...range(1, 100), event(101, 'durable'), event(102, 'missed'), event(103, 'pushed-after-missed-102')])
  h.reads.length = 0
  const back = await h.visit('a')
  assert.deepEqual(h.reads, [['a', 100]])
  assert.deepEqual(seqs(back.latest()), seqs(range(1, 103)), '漏推的事件补回，且无残缺 live 正文')
  console.log('  ✓ fractional live seq never pollutes the cursor')
}

{
  const h = cacheHarness()
  h.logs.set('a', range(1, 50))
  await h.visit('a')
  h.bus.sidecar('ready')
  h.logs.set('a', [...range(1, 49), event(50, 'authoritative')])
  h.reads.length = 0
  const view = h.mount('a')
  assert.equal(view.latest().length, 50, '重连后仍先显示缓存')
  h.bus.emitEvent('a', event(51, 'live'))
  h.scheduler.flush()
  assert.equal(view.latest().length, 51, '全量读期间的实时事件叠在缓存上，不会闪成只剩一条')
  await view.loaded
  assert.deepEqual(h.reads, [['a', 0]], '重连后以权威快照为准')
  assert.equal(view.latest()[49].text, 'authoritative')
  view.controller.dispose()

  h.bus.remove('a')
  assert.equal(h.cache.peek('a'), undefined, '删除任务清缓存')
  const ghost = h.mount('b')
  h.logs.set('b', range(1, 40))
  await ghost.controller.refresh()
  h.bus.remove('b')
  ghost.controller.dispose()
  assert.equal(h.cache.peek('b'), undefined, '删除后卸载的控制器不得写回')
  console.log('  ✓ sidecar ready and task deletion are honored')
}

{
  const h = cacheHarness({ maxTasks: 2, maxEvents: 100 })
  for (const id of ['a', 'b', 'c']) h.logs.set(id, range(1, 10))
  await h.visit('a')
  await h.visit('b')
  await h.visit('a')
  await h.visit('c')
  assert.deepEqual(['a', 'b', 'c'].map((id) => Boolean(h.cache.peek(id))), [true, false, true], '按最近使用淘汰')
  h.logs.set('big', range(1, 95))
  await h.visit('big')
  assert.equal(h.cache.size, 1)
  assert.equal(h.cache.eventCount, 95, '事件总量封顶')
  h.logs.set('huge', range(1, 101))
  await h.visit('huge')
  assert.equal(h.cache.peek('huge'), undefined, '单任务超过总量不缓存')
  assert.equal(h.cache.eventCount, 95)
  console.log('  ✓ LRU caps both task count and total events')
}

{
  const h = cacheHarness()
  h.logs.set('a', range(1, 50, 'a'))
  h.logs.set('b', range(1, 60, 'b'))
  await h.visit('a')
  await h.visit('b')
  h.logs.set('a', range(1, 55, 'a'))
  const gateA = deferred()
  h.gates.set('a', gateA)
  const first = h.mount('a')
  first.controller.dispose()
  const other = h.mount('b')
  h.bus.emitEvent('a', event(56, 'a-56'))
  other.controller.dispose()
  const again = h.mount('a')
  const staleChanges = first.changes.length
  gateA.resolve()
  await Promise.all([first.loaded, other.loaded, again.loaded])
  assert.equal(first.changes.length, staleChanges, '已卸载的 A 请求不再提交')
  assert.ok(other.changes.every((c) => c.events.every((e) => e.text.startsWith('b-'))), 'B 只见到自己的事件')
  assert.deepEqual(again.latest(), range(1, 55, 'a'))
  assert.ok(h.cache.peek('b').events.every((e) => e.text.startsWith('b-')))
  again.controller.dispose()
  console.log('  ✓ rapid A→B→A switches never cross tasks')
}

{
  const h = cacheHarness()
  const view = h.mount('burst')
  await view.loaded
  for (let seq = 1; seq <= 1000; seq++) h.bus.emitEvent('burst', event(seq))
  h.scheduler.flush()
  assert.deepEqual(seqs(view.latest()), seqs(range(1, 1000)), '突发 1000 条完整且有序')
  const streamed = view.changes.filter((c) => c.events.length)
  assert.equal(streamed[0].urgent, true, '空任务首次出现内容不降级')
  assert.ok(streamed.length > 1 && streamed.slice(1).every((c) => c.urgent === false), '后续流式提交可被输入打断')
  h.bus.emitEvent('burst', event(1001))
  h.bus.emitEvent('burst', { seq: 1002, ts: 1002, kind: 'error', text: 'boom' })
  assert.equal(view.latest().length, 1002, '错误事件不等批次定时器')
  assert.equal(view.changes.at(-1).urgent, true)
  assert.equal(h.scheduler.timers.size, 0)
  view.controller.dispose()
  console.log('  ✓ bursts stay complete and ordered; errors are not deferred')
}

// ═══ 首次出现内容的那次提交不降级（首开不走 transition），之后可打断 ═══
{
  const h = cacheHarness()
  h.logs.set('a', range(1, 100))
  const gate = deferred()
  h.gates.set('a', gate)
  const view = h.mount('a')
  // 运行中任务首开：实时事件先于全量快照到达，快照仍是首次历史内容
  h.bus.emitEvent('a', event(101, 'live'))
  h.scheduler.flush()
  gate.resolve()
  await view.loaded
  assert.equal(view.latest().length, 101)
  assert.deepEqual(view.changes.map((c) => c.urgent), [true, true], '首批实时内容与首个全量快照都紧急提交')
  h.gates.delete('a')
  h.logs.set('a', range(1, 102))
  await view.controller.refresh()
  assert.equal(view.changes.at(-1).urgent, false, '后续刷新可打断')
  view.controller.dispose()
  console.log('  ✓ first content commits urgently, later updates stay interruptible')
}

// ═══ turnModel final 分支：末尾开放气泡正文比 final 长且去空白后以 final 结尾 → 保留气泡完整正文转正 ═══
const tmev = (seq, kind, text) => ({ seq, ts: seq, kind, text })
{
  // dsh 分片 / codex 多条 agent_message 的旧日志形态：流式正文是完整回复，final 只回放最后一条
  const events = [
    tmev(1, 'user', '任务'),
    tmev(2, 'text', '第一段正文'),
    tmev(3, 'text', ' 第二段结论 '),
    tmev(4, 'final', '第二段结论')
  ]
  const full = buildTurnTimeline(events, 'x')
  const bubbles = full.turns[0].items.filter((item) => item.type === 'final')
  assert.equal(bubbles.length, 1, '正文比 final 长的回合收敛为单一 final 气泡（不重复）')
  assert.equal(bubbles[0].text, '第一段正文 第二段结论 ', 'final 气泡保留完整正文（含片间空白），前文不再被 final 覆盖')
  globalThis.__resetTurnModelReactStub()
  assert.deepEqual(useTurnTimeline(events, 'x'), full, '增量 useTurnTimeline 与全量 buildTurnTimeline 一致')
}
{
  // codex 新版日志形态：第二条 agent_message 带空行边界 → 边界随气泡完整保留
  const events = [
    tmev(1, 'user', '任务'),
    tmev(2, 'text', '前一条消息'),
    tmev(3, 'text', '\n\n后一条消息'),
    tmev(4, 'final', '后一条消息')
  ]
  const full = buildTurnTimeline(events, 'x')
  const bubbles = full.turns[0].items.filter((item) => item.type === 'final')
  assert.equal(bubbles.length, 1, '连续两条消息收敛为单一 final 气泡')
  assert.equal(bubbles[0].text, '前一条消息\n\n后一条消息', '连续两条消息的空行边界随气泡完整保留')
}
{
  // final 与流式内容完全不同：仍以 final 为准（历史行为不变）
  const events = [
    tmev(1, 'user', '任务'),
    tmev(2, 'text', '流式残片'),
    tmev(3, 'final', '终态是别的内容')
  ]
  const model = buildTurnTimeline(events, 'x')
  const bubbles = model.turns[0].items.filter((item) => item.type === 'text' || item.type === 'final')
  assert.equal(bubbles.length, 1, '无关 final 不产生双份回复')
  assert.equal(bubbles[0].text, '终态是别的内容', 'final 与流式完全不同时仍以 final 为准')
}
{
  // final 包含全部流式正文：收敛为一个气泡（历史行为不变）
  const events = [
    tmev(1, 'user', '任务'),
    tmev(2, 'text', '部分'),
    tmev(3, 'text', '回复'),
    tmev(4, 'final', '部分回复完整版')
  ]
  const model = buildTurnTimeline(events, 'x')
  const bubbles = model.turns[0].items.filter((item) => item.type === 'text' || item.type === 'final')
  assert.equal(bubbles.length, 1, 'final 包含全部流式正文时收敛为单一气泡')
  assert.equal(bubbles[0].type, 'final', '收敛气泡是终态气泡')
  assert.equal(bubbles[0].text, '部分回复完整版', '终态气泡携带完整 final 文本')
}
{
  // 空 final 不抹掉正文：只收口（历史行为不变）
  const events = [
    tmev(1, 'user', '任务'),
    tmev(2, 'text', '这段回复必须留下'),
    tmev(3, 'final', '   ')
  ]
  const model = buildTurnTimeline(events, 'x')
  const items = model.turns[0].items
  assert.equal(items.length, 1, '空 final 不新增气泡')
  assert.equal(items[0].type, 'text', '正文仍是普通 text 气泡')
  assert.equal(items[0].closed, true, '空 final 收口正文气泡')
  assert.equal(items[0].text, '这段回复必须留下', '空 final 不抹正文')
}
{
  // absorbFinalFragments 去重：status 切碎的尾段碎片仍被终态吸收（历史行为不变）
  const events = [
    tmev(1, 'user', '任务'),
    tmev(2, 'text', '先看结构。'),
    tmev(3, 'tool', 'Bash'),
    tmev(4, 'tool', 'Bash'),
    tmev(5, 'text', '根因定位完毕，现在派发修复：'),
    tmev(6, 'text', '<delegate to="zcode">实现补丁</delegate>'),
    tmev(7, 'status', '⚡ 已接单：ZCode ← 实现补丁'),
    tmev(8, 'text', ' <round outcome="action"/>'),
    tmev(9, 'final', '根因定位完毕，现在派发修复：<delegate to="zcode">实现补丁</delegate> <round outcome="action"/>')
  ]
  const model = buildTurnTimeline(events, 'x')
  const bubbles = model.turns[0].items.filter((item) => item.type === 'text' || item.type === 'final')
  assert.equal(bubbles.length, 2, '碎片吸收去重：早段正文气泡 + 单一终态气泡')
  assert.ok(bubbles.some((item) => item.type === 'final' && item.text.startsWith('根因定位完毕')), '尾段碎片收敛进终态不重复')
}

if (!process.exitCode) console.log('\n✅ RENDERER EVENTS SMOKE PASSED')
