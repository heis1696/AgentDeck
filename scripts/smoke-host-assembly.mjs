// 两个宿主（index.ts / sidecar-runtime.ts）共用装配：接线点名单、sidecar 能力声明、
// 阶段接力处理器、Goal 端口，以及设置变更后取值函数读到新值。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-host-assembly-'))
const require = createRequire(import.meta.url)
let failed = 0
async function scenario(label, run) {
  try {
    await run()
    console.log(`  OK ${label}`)
  } catch (error) {
    failed++
    console.log(`  FAIL ${label}\n${error.stack ?? error}`)
  }
}
const tmp = (name) => fs.mkdtempSync(path.join(temp, `${name}-`))

const contents = [
  "export * from './src/main/host-assembly'",
  "export { SidecarRuntime, SIDECAR_UNSUPPORTED_WIRING } from './src/main/sidecar-runtime'",
  "export { TaskRunner } from './src/main/runner'",
  "export { TaskStore } from './src/main/store'",
  "export { IssueStore } from './src/main/issue-store'",
  "export { TaskService } from './src/main/task-service'",
  "export { DEFAULT_SETTINGS } from './src/shared/types'"
].join('\n')

async function bundle(name, plugins = []) {
  const outfile = path.join(temp, `${name}.cjs`)
  await build({
    stdin: { contents, resolveDir: root, loader: 'ts' },
    outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], plugins, logLevel: 'silent'
  })
  return require(outfile)
}

// 只替换后端工厂，记录传入的取值函数
const recordingBackends = {
  name: 'recording-backends',
  setup(b) {
    b.onResolve({ filter: /backends\/(agy|claude|codex|dsh|dsh-credentials|opencode|pi|workbuddy|zcode)$/ }, (args) => (
      args.importer.endsWith('host-assembly.ts') ? { path: args.path.split('/').pop(), namespace: 'recording' } : undefined
    ))
    b.onLoad({ filter: /.*/, namespace: 'recording' }, (args) => {
      if (args.path === 'dsh-credentials') {
        return { loader: 'js', contents: 'export const resolveDshCredentialsBridge = (opts) => { globalThis.__hostBackends.bridgeDirs.push(opts.dir); return null }' }
      }
      const factory = `create${args.path[0].toUpperCase()}${args.path.slice(1)}Backend`
      return { loader: 'js', contents: `export const ${factory} = (...args) => { globalThis.__hostBackends.args['${args.path}'] = args; return { id: '${args.path}' } }` }
    })
  }
}

const SHARED_OPTION_KEYS = [
  'autoCompact', 'autoMergeToBase', 'codexControlled', 'concurrency', 'delegateMaxDepth', 'delegateMaxRounds', 'delegateMaxTotalRounds', 'doomLoopThreshold',
  'maxRetryAttempts', 'mode', 'notify', 'permissionTimeoutMs', 'retryBackoffMs', 'rulesInjectMaxChars', 'turnIdleTimeoutMs', 'workerConcurrency'
]
const PORT_FIELDS = {
  attachTeam: 'getTeam',
  attachSharedDir: 'getSharedDir',
  attachFallbackReportsDir: 'fallbackReportsDir',
  attachTeamEvolution: 'teamEvolution',
  attachInnerCouncil: 'innerCouncil',
  attachConsultService: 'consultService',
  attachBorrowService: 'borrowService',
  attachPresets: 'getPresets',
  attachTriage: 'triageAssessor',
  attachContinue: 'onContinue',
  attachConsult: 'onConsult',
  attachInvestigate: 'onInvestigate',
  attachMeetingGuard: 'meetingGuard',
  attachFamilyNotes: 'familyNotesPort',
  attachMeetingsLookup: 'getMeetingsLookup',
  attachTaskService: 'taskCreator',
  attachIssueOps: 'issueOps',
  attachEmbeddedBrowser: 'browserController'
}

try {
  const mod = await bundle('real')
  await scenario('旧接力上限不进入任一宿主和回写配置，独立重试及委派预算保留', async () => {
    const dir = tmp('settings-migration')
    const file = path.join(dir, 'settings.json')
    const outfile = path.join(dir, 'settings.cjs')
    await build({ entryPoints: [path.join(root, 'src/main/settings.ts')], outfile, bundle: true, platform: 'node',
      plugins: [{ name: 'isolated-user-data', setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fake' }))
        b.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents: 'export const app = { getPath: () => ' + JSON.stringify(dir) + ' }' }))
      } }] })
    const { loadSettings, saveSettings } = require(outfile)
    assert.equal('maxHandoffChain' in mod.DEFAULT_SETTINGS, false)
    for (const maxHandoffChain of [undefined, 1, 8, 100]) {
      fs.writeFileSync(file, JSON.stringify({ maxHandoffChain, maxRetryAttempts: 4, delegateMaxRounds: 5, rulesInjectMaxChars: 12_000 }))
      const runtime = new mod.SidecarRuntime(dir)
      try {
        const current = loadSettings()
        const saved = saveSettings({ ...current, maxHandoffChain })
        for (const options of [current, saved, JSON.parse(fs.readFileSync(file, 'utf8')), runtime.settings, runtime.runner.opts()]) {
          assert.equal('maxHandoffChain' in options, false)
          assert.equal(options.maxRetryAttempts, 4)
          assert.equal(options.delegateMaxRounds, 5)
          assert.equal(options.rulesInjectMaxChars, 12_000, '规则注入预算应从 settings.json 一路传到 runner 选项')
        }
      } finally { await runtime.close() }
    }
  })
  const attachMethods = () => Object.getOwnPropertyNames(mod.TaskRunner.prototype).filter((name) => name.startsWith('attach'))
  const canonical = (name) => mod.HOST_WIRING_ALIASES[name] ?? name

  await scenario('接线点名单与 TaskRunner.prototype 的 attach* 一致', () => {
    const points = [...mod.HOST_WIRING_POINTS]
    assert.equal(new Set(points).size, points.length, '名单有重复')
    assert.deepEqual([...points, ...Object.keys(mod.HOST_WIRING_ALIASES)].sort(), attachMethods().sort())
    assert.deepEqual(Object.keys(PORT_FIELDS).sort(), [...points].sort(), '本测试的端口字段表需同步')
  })

  await scenario('真实构造 SidecarRuntime：已接 + 声明不支持 = 全部接线点', async () => {
    const called = new Set()
    const originals = attachMethods().map((name) => [name, mod.TaskRunner.prototype[name]])
    for (const [name, original] of originals) {
      mod.TaskRunner.prototype[name] = function (...args) { called.add(canonical(name)); return original.apply(this, args) }
    }
    let runtime
    try { runtime = new mod.SidecarRuntime(tmp('sidecar')) } finally {
      for (const [name, original] of originals) mod.TaskRunner.prototype[name] = original
    }
    try {
      const unsupported = Object.keys(mod.SIDECAR_UNSUPPORTED_WIRING)
      assert.deepEqual([...called].sort(), ['attachContinue', 'attachFamilyNotes', 'attachTaskService', 'attachTeam'])
      assert.deepEqual([...called, ...unsupported].sort(), [...mod.HOST_WIRING_POINTS].sort())
      for (const point of called) assert.ok(runtime.runner[PORT_FIELDS[point]], `${point} 应已接`)
      for (const point of unsupported) {
        assert.ok(PORT_FIELDS[point] in runtime.runner, `${point} 端口字段不存在`)
        assert.ok(!runtime.runner[PORT_FIELDS[point]], `${point} 应保持未接`)
        assert.ok(mod.SIDECAR_UNSUPPORTED_WIRING[point].trim(), `${point} 缺原因`)
      }
      // consult / council / borrow / clone 字段 sidecar 不传，也不补默认值
      assert.deepEqual(Object.keys(runtime.runner.opts()).sort(), SHARED_OPTION_KEYS)
      const file = path.join(runtime.userDataDir, 'settings.json')
      assert.equal(runtime.runner.opts().autoCompact, undefined)
      fs.writeFileSync(file, JSON.stringify({ autoCompact: { pi: { mode: 'on', threshold: 78 }, agy: { mode: 'off' } } }))
      assert.deepEqual(runtime.runner.opts().autoCompact, { pi: { mode: 'on', threshold: 78 } })
      fs.writeFileSync(file, JSON.stringify({ autoCompact: {} }))
      assert.deepEqual(runtime.runner.opts().autoCompact, {})
      for (const kind of ['child-task', 'dispatch-ack', 'background-task', 'turn', 'tool-call', 'worktree-build']) {
        assert.equal(runtime.monitorManager.modeFor(kind), 'enforce', kind)
      }
      assert.equal(runtime.monitorManager.modeFor('external-process'), 'off')
    } finally {
      await runtime.close()
    }
  })

  // —— 阶段接力处理器 ——
  function relayFixture({ issueExists = true } = {}) {
    const dir = tmp('relay')
    const store = new mod.TaskStore(dir)
    const issueStore = new mod.IssueStore(dir, {
      taskDocument: () => store.documentForProjection(),
      noteTaskIndexWritten: () => store.noteIndexWrittenExternally()
    })
    const missing = new mod.IssueStore(tmp('no-issue'))
    const taskService = new mod.TaskService({ store, issueStore })
    const log = { enqueued: [], notified: [], pushed: [] }
    const handler = mod.createStageRelayHandler({
      store,
      taskService,
      enqueueTask: (task) => log.enqueued.push(task.id),
      notifyTaskChanged: (task) => log.notified.push(task.id),
      issueRelay: {
        addComment: (issueId, text, author) => (issueExists ? issueStore : missing).addComment(issueId, text, author),
        appendEvent: (taskId, event) => store.appendEvent(taskId, event),
        pushEvent: (taskId, event) => log.pushed.push({ taskId, event })
      }
    })
    const source = (extra = {}) => {
      const task = taskService.createTask({ title: '阶段一', prompt: '干活', workdir: '', backend: 'zcode', ...extra }, 'manual')
      issueStore.syncEventually(store.list())
      return task
    }
    const relay = (src, start) => handler({ sourceTaskId: src.id, issueId: src.issueId, brief: '阶段2：继续施工下一模块', start })
    return { store, issueStore, handler, log, source, relay, close: () => { store.flush(); issueStore.close(); missing.close() } }
  }

  await scenario('接力：来源任务不存在返回 null，不通知不入队', () => {
    const f = relayFixture()
    assert.equal(f.handler({ sourceTaskId: 'task_missing', issueId: 'iss_missing', brief: '阶段2', start: 'auto' }), null)
    assert.deepEqual([f.store.list().length, f.log.enqueued, f.log.notified], [0, [], []])
    f.close()
  })

  await scenario('接力：新建 auto 后继只入队', () => {
    const f = relayFixture()
    const src = f.source()
    const next = f.relay(src, 'auto')
    assert.equal(next.continuesFrom, src.id)
    assert.deepEqual([f.log.enqueued, f.log.notified, f.issueStore.comments(src.issueId).length], [[next.id], [], 0])
    f.close()
  })

  await scenario('接力：复用已有后继只通知，不入队不评论', () => {
    const f = relayFixture()
    const src = f.source()
    const first = f.relay(src, 'parked')
    const comments = f.issueStore.comments(src.issueId).length
    f.log.notified.length = 0
    const again = f.relay(src, 'auto')
    assert.equal(again.id, first.id)
    assert.deepEqual([f.log.notified, f.log.enqueued, f.issueStore.comments(src.issueId).length], [[first.id], [], comments])
    f.close()
  })

  await scenario('接力：新建停放后继通知并落一条评论（作者为来源成员，缺省 relay）', () => {
    for (const agentId of ['A1', undefined]) {
      const f = relayFixture()
      const src = f.source(agentId ? { agentId } : {})
      const next = f.relay(src, 'parked')
      const comments = f.issueStore.comments(src.issueId)
      assert.equal(next.parked, true)
      assert.deepEqual([f.log.notified, f.log.enqueued, comments.length], [[next.id], [], 1])
      assert.match(JSON.stringify(comments[0]), /阶段接力已备好：阶段2：继续施工下一模块/)
      assert.equal(comments[0].author.id, agentId ?? 'relay')
      f.close()
    }
  })

  await scenario('接力：Issue 不存在时停放通知降级为后继任务事件', () => {
    const f = relayFixture({ issueExists: false })
    const src = f.source()
    const next = f.relay(src, 'parked')
    assert.ok(f.store.readEvents(next.id).some((event) => event.text?.includes('停放通知未送达')))
    assert.deepEqual(f.log.pushed.map((item) => item.taskId), [next.id])
    f.close()
  })

  await scenario('Goal 端口：恰好八个，agents 与设置按调用时读取', () => {
    let agents = [{ id: 'A1', thinking: 'high' }]
    let settings = { maxRetryAttempts: 1 }
    const created = []
    const ports = mod.hostGoalPorts({
      taskService: { createTask: (...args) => (created.push(args), { id: 't' }) },
      store: {}, runner: {},
      getAgents: () => agents,
      getSettings: () => settings
    })
    assert.deepEqual(Object.keys(ports).sort(), ['cancelTask', 'continueTask', 'createTask', 'enqueueTask', 'isAutoThinking', 'listTasks', 'maxRetryAttempts', 'startTask'])
    assert.equal(ports.isAutoThinking('A1'), false)
    agents = [{ id: 'A1', thinking: 'auto' }]
    settings = { maxRetryAttempts: 3 }
    assert.deepEqual([ports.isAutoThinking('A1'), ports.isAutoThinking(undefined), ports.maxRetryAttempts()], [true, false, 3])
    ports.createTask({ title: 'g', prompt: 'p', workdir: '', backend: 'zcode', issueId: 'i', goalId: 'g1', phaseIndex: 2, dedupeKey: 'k', startNow: false, trigger: 'goal' })
    const [input, trigger] = created[0]
    assert.deepEqual([input.goalId, input.phaseIndex, input.dedupeKey, input.startNow, 'thinking' in input, trigger], ['g1', 2, 'k', false, false, 'goal'])
  })

  const stubbed = await bundle('stubbed', [recordingBackends])

  await scenario('后端注册：顺序固定、沿用传入的 Map', () => {
    globalThis.__hostBackends = { args: {}, bridgeDirs: [] }
    const backends = new Map([['existing', { id: 'existing' }]])
    const zcode = stubbed.registerHostBackends(backends, { zcodePaths: () => ({}), dshPaths: () => ({}), dshCredentialsDir: () => '' })
    assert.deepEqual([...backends.keys()], ['existing', 'zcode', 'claude', 'codex', 'opencode', 'dsh', 'agy', 'pi', 'workbuddy'])
    assert.equal(backends.get('zcode'), zcode)
  })

  await scenario('设置变更后：runner 选项与后端取值函数读到新值', async () => {
    globalThis.__hostBackends = { args: {}, bridgeDirs: [] }
    let dir = 'first'
    stubbed.registerHostBackends(new Map(), { zcodePaths: () => ({}), dshPaths: () => ({}), dshCredentialsDir: () => dir })
    globalThis.__hostBackends.args.dsh[1]()
    dir = 'second'
    globalThis.__hostBackends.args.dsh[1]()
    assert.deepEqual(globalThis.__hostBackends.bridgeDirs, ['first', 'second'])

    const userData = tmp('settings')
    const runtime = new stubbed.SidecarRuntime(userData)
    try {
      const { args, bridgeDirs } = globalThis.__hostBackends
      Object.assign(runtime.settings, { concurrency: 7, autoMergeToBase: false, nodePath: 'n2', zcodePath: 'z2', dshPath: 'd2' })
      assert.deepEqual([runtime.runner.opts().concurrency, runtime.runner.opts().autoMergeToBase], [7, false])
      assert.deepEqual(args.zcode[0](), { nodePath: 'n2', zcodePath: 'z2' })
      assert.deepEqual(args.dsh[0](), { dshPath: 'd2' })
      args.dsh[1]()
      assert.equal(bridgeDirs.at(-1), userData)
      runtime.settings.autoMergeToBase = undefined
      assert.equal(runtime.runner.opts().autoMergeToBase, stubbed.DEFAULT_SETTINGS.autoMergeToBase)
    } finally {
      await runtime.close()
    }
  })
} catch (error) {
  failed++
  console.log(`  FAIL ${error.stack ?? error}`)
} finally {
  try { fs.rmSync(temp, { recursive: true, force: true }) } catch {}
}

console.log(failed ? `\nsmoke-host-assembly: ${failed} 项失败` : '\nsmoke-host-assembly: 全部通过')
process.exit(failed ? 1 : 0)
