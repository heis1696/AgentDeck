// 联合攻坚恢复冒烟：在「Git 已执行、结果未记账」的窗口强杀运行子进程，
// 重启重载磁盘 TaskStore 后按生产恢复路径对账：
//   store.recoverDeadGitOperations() → await reconcileStartupTasks(...)（连续两轮）。
// 场景：
//   integrate        根合入队长交付后未记账（merge commit 已落盘，review.integratedSha / 分组 integrated 未写）
//   deliver          主区已应用且 staging 快照（refs/agentdeck/staging/*）已写后未记账（delivered / integration / 意图清空未写）
//   deliver-tampered 负例：同 deliver，恢复对账前篡改已应用的目标文件——对账必须证据不足即停，
//                    保留意图转 needs_check，不重复应用
// 精准停窗手段（不改源码）：主测试进程按生产锁协议（candidate 目录 + owner-<nonce>.json + 原子 rename）
// 以活进程身份抢占 <data>/.storage.lock，记账事务在锁等待循环中冻结（活 owner 不可抢锁），
// 杀前逐一确认持久化意图与磁盘证据再 SIGKILL。锁等待 1 秒超时是硬上限，检测+击杀必须在其内完成。
// deliver-missing 模拟主区已写而 staging 引用尚未持久化。
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(here, '..')
process.chdir(rootDir)
const selected = process.argv.slice(2).filter(name => ['integrate', 'deliver', 'deliver-tampered', 'deliver-missing'].includes(name))
const scenarios = selected.length ? selected : ['integrate', 'deliver', 'deliver-tampered', 'deliver-missing']

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-team-recovery-'))
const appPath = path.join(temp, 'app.cjs')
await build({
  stdin: { contents: ['runner', 'store', 'issue-store', 'task-service', 'handoff', 'persistence']
    .map(name => `export * from './src/main/${name}'`).join('\n'), resolveDir: rootDir },
  bundle: true, format: 'cjs', platform: 'node', external: ['electron'], outfile: appPath
})
const app = createRequire(import.meta.url)(appPath)

const logDir = path.join(rootDir, 'out', 'smoke-logs')
fs.mkdirSync(logDir, { recursive: true })
const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', windowsHide: true }).trim()
// 轮询探针专用：预期中的失败（HEAD^2 尚不存在等）不得刷 stderr
const gitQuiet = (dir, ...a) => execFileSync('git', ['-C', dir, ...a],
  { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
const readRepo = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8')
// 磁盘形态：TaskIndexIO 把索引写在 <userDataDir>/tasks/tasks.json（事件 JSONL 同目录逐任务存放）
const readTasks = dataDir => {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks', 'tasks.json'), 'utf8')).tasks ?? [] }
  catch { return [] }
}
const stagingRefs = repo => git(repo, 'for-each-ref', 'refs/agentdeck/staging', '--format=%(refname) %(objectname)')
  .split('\n').filter(Boolean).sort()
const identity = app.currentProcessIdentity()
const GROUP_IDS = ['alpha', 'beta']

function makeLog(name) {
  const file = path.join(logDir, `smoke-team-collab-recovery-${name}.log`)
  const stream = fs.createWriteStream(file)
  const write = line => { stream.write(line + '\n'); console.log(line) }
  return { file, write, close: () => new Promise(resolve => stream.end(resolve)) }
}

async function acquireStorageLock(dataDir, deadline) {
  const lockPath = path.join(dataDir, '.storage.lock')
  for (;;) {
    const nonce = randomUUID()
    const candidate = `${lockPath}.${process.pid}.${nonce}.candidate`
    try {
      fs.mkdirSync(candidate)
      fs.writeFileSync(path.join(candidate, `owner-${nonce}.json`), JSON.stringify({ ...identity, nonce }), { flag: 'wx' })
      fs.renameSync(candidate, lockPath)
      return
    } catch (error) {
      fs.rmSync(candidate, { recursive: true, force: true })
      if (!['EEXIST', 'ENOTEMPTY', 'EISDIR', 'EPERM', 'EACCES'].includes(error.code ?? '')) throw error
      if (Date.now() > deadline) throw new Error('无法抢占 .storage.lock：子进程长期持锁')
      await delay(5)
    }
  }
}
const releaseStorageLock = dataDir => fs.rmSync(path.join(dataDir, '.storage.lock'), { recursive: true, force: true })

function makeWaiter(childDiedRef) {
  const guard = () => {
    if (childDiedRef.info && !childDiedRef.killed) {
      throw new Error(`fixture 在窗口建立前退出 ${JSON.stringify(childDiedRef.info)}，末行输出：${childDiedRef.tail ?? ''}`)
    }
  }
  // intervalMs：读 tasks.json 的轮询必须低频（Windows 上与子进程的原子 rename 碰撞会让记账写入 EPERM，
  // 持久化层虽有瞬态重试也扛不住高频占用）；git 探针不受影响可保持 5ms。
  return async (label, limitMs, probe, intervalMs = 5) => {
    const deadline = Date.now() + limitMs
    for (;;) {
      guard()
      const value = probe()
      if (value) return value
      if (Date.now() > deadline) throw new Error(`等待 ${label} 超时（${limitMs}ms）`)
      await delay(intervalMs)
    }
  }
}

function freezeKey(tasks, rootId) {
  const root = tasks.find(task => task.id === rootId)
  const state = root?.teamCollab
  return { status: root?.status, intents: state?.intents, integration: root?.integration,
    gitOperation: root?.gitOperation,
    reviews: state?.reviews?.map(item => [item.childTaskId, item.integratedSha ?? null]),
    groups: state?.groups?.map(group => [group.groupId, group.status]) }
}

async function continueRoot(store, meta, firstHead, log) {
  const root = store.get(meta.rootTaskId)
  const beta = store.get(root.teamCollab.groups.find(group => group.groupId === 'beta').taskId)
  let error, turns = 0, launches = 0
  const backend = {
    id: 'jointfake', label: 'Joint', supportsResume: true, delegationTransport: 'mcp', systemPromptMode: 'native',
    async start({ taskId, mcpEndpoint, events, turn }) {
      launches++
      assert.equal(taskId, root.id)
      const invoke = async (tool, args = {}) => {
        const res = await fetch(mcpEndpoint.url, { method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + mcpEndpoint.token },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 1,
            params: { name: 'agentdeck_' + tool, arguments: args } }) })
        const body = await res.json()
        const result = JSON.parse(body.result?.content?.[0]?.text ?? JSON.stringify(body))
        assert.ok(!body.error && !body.result?.isError && result.ok !== false, JSON.stringify(result))
        return result
      }
      const respond = async stamp => {
        try {
          turns++
          const { activeReports } = await invoke('context')
          assert.ok(turns <= 2)
          if (turns === 1 && !beta.delegateDeliveredAt) {
            assert.deepEqual(activeReports, [])
          } else {
            assert.equal(activeReports.length, 1, JSON.stringify(activeReports))
            assert.equal(activeReports[0].childTaskId, beta.id)
            assert.ok(activeReports[0].reviewable)
            const batch = await invoke('merge_reviewed')
            assert.equal(batch.results.length, 1, JSON.stringify(batch))
            assert.equal(batch.results[0].status, 'merged')
            const sha = git(root.workdir, 'rev-parse', 'HEAD')
            assert.equal(git(root.workdir, 'rev-parse', 'HEAD^1'), firstHead)
            await invoke('team_verify', { planVersion: 1, sha, evidence: 'after restart, both groups present' })
          }
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'continued' }, stamp)
          events.onTurnEnd({ ok: true, response: 'continued' }, stamp)
        } catch (e) {
          error = e
          events.onTurnEnd({ ok: false, error: String(e) }, stamp)
        }
      }
      setImmediate(() => void respond(turn))
      return { sessionId: root.sessionId, turnScoped: true, async send(_, next) { await respond(next) },
        async stop() {}, async close() {} }
    }
  }
  const runner = new app.TaskRunner(store, new Map([[backend.id, backend]]), () => ({
    concurrency: 1, workerConcurrency: 1, delegateMaxRounds: 4, delegateMaxDepth: 3,
    mode: 'yolo', notify: false, autoMergeToBase: true
  }), undefined, { send() {}, notify() {} })
  runner.attachTeam(() => meta.team)
  try {
    const result = await runner.followUp(root.id, 'continue the remaining group', { origin: 'user', wait: true })
    if (error) throw error
    assert.ok(result.ok, JSON.stringify(result))
    const until = Date.now() + 30000
    while (!runner.isIdle() && Date.now() < until) await delay(50)
    const current = store.get(root.id)
    assert.notEqual(current.runId, root.runId)
    assert.equal(launches, 1)
    assert.equal(turns, beta.delegateDeliveredAt ? 1 : 2)
    assert.equal(store.list().length, 5)
    assert.equal(current.teamCollab.status, 'delivered', current.teamCollab.detail)
    assert.equal(readRepo(meta.repo, 'beta.txt'), 'beta-dev\n')
    log.write(`PASS explicit continuation, only beta merged, launches=${launches} turns=${turns}`)
  } finally {
    await runner.shutdown()
  }
}

async function runScenario(name) {
  const log = makeLog(name)
  const workRoot = path.join(temp, name)
  fs.mkdirSync(workRoot, { recursive: true })
  const dataDir = path.join(workRoot, 'data')
  const child = spawn(process.execPath, [path.join(rootDir, 'scripts', 'fixtures', 'team-collab-crash.mjs'),
    '--scenario', name, '--work-root', workRoot, '--app', appPath], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const childDied = { info: undefined, tail: '', killed: false }
  child.stdout.on('data', chunk => { childDied.tail = String(chunk).trimEnd(); log.write('[fixture] ' + childDied.tail) })
  child.stderr.on('data', chunk => { childDied.tail = String(chunk).trimEnd(); log.write('[fixture!] ' + childDied.tail) })
  child.on('exit', (code, signal) => { childDied.info = { code, signal } })
  const waitFor = makeWaiter(childDied)
  const result = { name, unexpected: undefined, reds: [] }
  try {
    const meta = await waitFor('fixture meta.json', 90000, () => {
      try { return JSON.parse(fs.readFileSync(path.join(workRoot, 'meta.json'), 'utf8')) } catch { return undefined }
    })
    assert.equal(meta.scenario, name)
    log.write(`[main] fixture pid=${meta.pid} root=${meta.rootTaskId} target=${meta.targetSha.slice(0, 12)}`)
    const repo = meta.repo
    const rootId = meta.rootTaskId

    // —— 等待持久化意图 + gitOperation（claim 先于 intent 落盘，两者齐备才算 armed）——
    const armed = await waitFor('持久化意图（teamCollab.intents）', 90000, () => {
      const root = readTasks(dataDir).find(task => task.id === rootId)
      const deliverWindow = name.startsWith('deliver')
      const intent = root?.teamCollab?.intents?.find(item => deliverWindow
        ? item.kind === 'deliver' && item.ownerTaskId === rootId
        : item.kind === 'integrate' && item.ownerTaskId === rootId)
      if (!intent || root?.gitOperation?.owner?.pid !== meta.pid) return undefined
      return { intent, gitOperation: root.gitOperation, rootTree: root.worktree?.path }
    }, 100)
    log.write(`[main] armed：intent=${JSON.stringify(armed.intent)} owner.pid=${armed.gitOperation.owner.pid}`)
    if (name === 'integrate') {
      const childClaim = await waitFor('子单同 token claim', 30000, () =>
        readTasks(dataDir).find(task => task.teamCollabRef?.role === 'captain' && task.gitOperation?.token === armed.gitOperation.token), 100)
      assert.ok(childClaim, 'integrate 场景应同时 claim 根与队长两条 gitOperation')
    }

    // —— 等「Git 已执行」的磁盘证据，随后立刻抢占存储锁冻结记账事务 ——
    let evidence
    if (name === 'integrate') {
      evidence = await waitFor('根集成树 merge commit', 30000, () => {
        try {
          const [first, second, current] = gitQuiet(armed.rootTree, 'rev-parse', 'HEAD^1', 'HEAD^2', 'HEAD').split('\n')
          return first === armed.intent.targetSha && second === armed.intent.sourceSha && current !== armed.intent.targetSha
            ? { integratedHead: current } : undefined
        } catch { return undefined }
      })
    } else {
      evidence = await waitFor('主区已应用（交付文件落盘）', 30000, () => {
        try { return readRepo(repo, 'alpha.txt') === 'alpha-dev\n' || readRepo(repo, 'beta.txt') === 'beta-dev\n' ? {} : undefined }
        catch { return undefined }
      })
      await acquireStorageLock(dataDir, Date.now() + 5000)
      evidence.stagingRefs = await waitFor('staging 快照 ref', 15000, () => {
        const refs = stagingRefs(repo)
        return refs.length ? refs : undefined
      })
    }
    log.write(`[main] Git 磁盘证据：${JSON.stringify(evidence)}`)

    // —— 杀前确认：意图与 gitOperation 仍在、记账未发生 ——
    const before = readTasks(dataDir)
    const beforeKey = freezeKey(before, rootId)
    assert.deepEqual(beforeKey.intents, [armed.intent], '杀前根意图必须恰为当前这一条')
    assert.equal(beforeKey.gitOperation?.owner?.pid, meta.pid, '杀前 gitOperation 必须仍在（未 release）')
    if (name === 'integrate') {
      // 队长合入队员交付已在杀前正常记账（worker 的 integratedSha 已写）；未记账的只是根层的队长合入
      const captainIds = new Set(before.filter(task => task.teamCollabRef?.role === 'captain').map(task => task.id))
      assert.ok(beforeKey.reviews.every(([childId, sha]) => captainIds.has(childId) ? sha === null : true),
        '杀前队长层合入不得已有 integratedSha 记账')
      assert.ok(beforeKey.groups.some(([id, status]) => id === 'alpha' && status !== 'integrated'), '杀前 alpha 组尚未 integrated')
    } else {
      assert.notEqual(beforeKey.status, 'delivered', '杀前不得已 delivered')
      assert.notEqual(beforeKey.integration?.mode, 'merged_to_base', '杀前不得已 merged_to_base')
    }
    log.write('[main] 杀前确认通过：持久化意图与磁盘证据齐备，记账未发生')

    const baseline = { tasks: before.map(({ id, runId, status, teamCollab, integration, gitOperation }) =>
      ({ id, runId, status, integration, gitOperation, teamCollab: JSON.parse(JSON.stringify(teamCollab ?? null)) })),
      evidence, rootTree: armed.rootTree }

    // —— SIGKILL 并核对磁盘冻结 ——
    childDied.killed = true
    child.kill('SIGKILL')
    const exit = await new Promise(resolve => child.on('exit', resolve))
    log.write(`[main] SIGKILL 完成 exit=${JSON.stringify(exit)}`)
    await delay(400)
    const afterKey = freezeKey(readTasks(dataDir), rootId)
    assert.deepEqual(afterKey, beforeKey, '强杀后磁盘记录必须冻结（记账不得发生）')
    log.write('[main] 强杀后冻结核对通过：意图与证据原样保留，未记账')

    // —— 负例注入：对账之前篡改已应用的目标文件 ——
    const tampered = name === 'deliver-tampered'
    const uncertain = tampered || name === 'deliver-missing'
    if (name === 'deliver-missing') {
      assert.equal(evidence.stagingRefs.length, 1)
      const [ref, sha] = evidence.stagingRefs[0].split(' ')
      git(repo, 'update-ref', '-d', ref, sha)
      evidence.stagingRefs = stagingRefs(repo)
      assert.deepEqual(evidence.stagingRefs, [])
    }
    if (tampered) {
      fs.writeFileSync(path.join(repo, 'alpha.txt'), 'alpha-dev\ntampered-by-user\n')
      log.write('[main] 负例注入：对账前主区 alpha.txt 已被篡改')
    }

    // —— 重启：重载磁盘 TaskStore，按生产恢复路径连续对账两轮 ——
    releaseStorageLock(dataDir) // 执行者已死，锁随之归还；恢复进程按生产路径重新获取
    const probe = app.probeProcess(meta.pid)
    assert.equal(probe.state, 'dead', `原执行进程必须被证实死亡（${JSON.stringify(probe)}）`)
    const store = new app.TaskStore(dataDir)
    const enqueueCalls = []
    const makeDeps = currentStore => ({
      store: currentStore, pushEvent: () => {}, notifyTaskChanged: () => {}, probeProcess: app.probeProcess,
      enqueue: task => { enqueueCalls.push(task.id) }
    })
    const recoveredOps = store.recoverDeadGitOperations()
    log.write(`[main] recoverDeadGitOperations#1 → [${recoveredOps.map(task => task.id).join(', ')}]`)
    const reconcile1 = await app.reconcileStartupTasks(makeDeps(store))
    log.write(`[main] reconcileStartupTasks#1 → recovered=${reconcile1.recovered.length} queued=${reconcile1.queued.length}` +
      ` holdingResumed=${reconcile1.holdingResumed.length} holdingTerminated=${reconcile1.holdingTerminated.length}`)
    const afterRound1Key = freezeKey(readTasks(dataDir), rootId)
    const eventsLen1 = store.readEvents(rootId).length
    const reloaded = new app.TaskStore(dataDir)
    const recoveredOps2 = reloaded.recoverDeadGitOperations()
    const reconcile2 = await app.reconcileStartupTasks(makeDeps(reloaded))
    const afterRound2Key = freezeKey(readTasks(dataDir), rootId)
    log.write(`[main] 第二轮对账完成：recover=${recoveredOps2.length} recovered=${reconcile2.recovered.length} queued=${reconcile2.queued.length}`)

    // 两轮对账后逐项核对现场。
    const check = async (label, run) => {
      try { await run(); log.write('PASS ' + label) }
      catch (error) { result.reds.push(label); log.write(`RED  ${label} :: ${error.message.split('\n')[0]}`) }
    }
    const root = store.get(rootId)
    const state = root?.teamCollab
    const tasksNow = readTasks(dataDir)
    const captainsNow = Object.fromEntries(GROUP_IDS.map(id => [id,
      tasksNow.find(task => task.teamCollabRef?.role === 'captain' && task.teamCollabRef?.groupId === id)]))
    const beforeState = baseline.tasks.find(task => task.id === rootId).teamCollab

    await check('R0 死亡 owner 的 gitOperation 被清理（含恢复事件）', async () => {
      const recoveredIds = new Set(recoveredOps.map(task => task.id))
      const claimed = baseline.tasks.filter(task => task.gitOperation).map(task => task.id)
      assert.ok(claimed.length, '杀前应有被 claim 的 gitOperation')
      for (const id of claimed) assert.ok(recoveredIds.has(id), `recoverDeadGitOperations#1 应覆盖 ${id}`)
      assert.equal(recoveredOps2.length, 0, '第二轮 recover 应无残留')
      for (const task of readTasks(dataDir)) assert.equal(task.gitOperation, undefined, `${task.id} 的 gitOperation 应已清空`)
      assert.match(store.readEvents(rootId).map(event => JSON.stringify(event)).join('\n'), /git-operation-recovery/,
        '根任务时间线应记录 gitOperation 恢复事件')
    })
    await check('R1 无重复建单：任务集合与杀前一致', () => {
      assert.deepEqual(tasksNow.map(task => task.id).sort(), baseline.tasks.map(task => task.id).sort())
    })
    await check('R2 无模型重跑：各任务 runId 与终态保持', () => {
      for (const beforeTask of baseline.tasks) {
        const now = tasksNow.find(task => task.id === beforeTask.id)
        assert.ok(now, `任务 ${beforeTask.id} 仍在`)
        assert.equal(now.runId, beforeTask.runId, `${beforeTask.id} 的 runId 不得变化`)
        for (const groupId of GROUP_IDS) assert.ok(captainsNow[groupId], `队长任务 ${groupId} 必须可定位`)
        if (beforeTask.id !== rootId) assert.equal(now.status, beforeTask.status, `${beforeTask.id} 的终态不得变化`)
      }
    })
    await check('R3 启动对账不得重派任何任务（enqueue 为空）', () => {
      assert.deepEqual(enqueueCalls, [])
    })
    await check('R4 第二轮对账幂等：记录与事件零新增', () => {
      assert.deepEqual(afterRound2Key, afterRound1Key, '第二轮对账不得改动任务记录')
      assert.equal(store.readEvents(rootId).length, eventsLen1, '第二轮对账不得追加事件')
      assert.equal(reconcile2.recovered.length, 0)
    })
    await check('R5 计划保持：plan/planVersion/captainIds/groups 不变', () => {
      assert.equal(state?.planVersion, beforeState.planVersion)
      assert.deepEqual(state?.captainIds, beforeState.captainIds)
      assert.deepEqual(state?.plan, beforeState.plan)
      assert.deepEqual(state?.groups?.map(group => group.groupId), beforeState.groups.map(group => group.groupId))
    })

    if (name === 'integrate') {
      await check('R6 根合入记账：alpha 队长 review.integratedSha=根集成树 HEAD', () => {
        const review = state?.reviews?.find(item => item.childTaskId === captainsNow.alpha?.id)
        assert.equal(review?.integratedSha, baseline.evidence.integratedHead)
      })
      await check('R7 alpha 分组转为 integrated 且绑定队长任务', () => {
        const group = state?.groups?.find(item => item.groupId === 'alpha')
        assert.equal(group?.status, 'integrated')
        assert.equal(group?.taskId, captainsNow.alpha?.id)
      })
      await check('R8 合入意图清空', () => {
        assert.deepEqual(state?.intents, [])
      })
      await check('R9 其他组不动：beta 组/review/树保持杀前原样', () => {
        assert.deepEqual(state?.groups?.find(item => item.groupId === 'beta'),
          beforeState.groups.find(item => item.groupId === 'beta'))
        const betaReview = state?.reviews?.find(item => item.childTaskId === captainsNow.beta?.id)
        assert.equal(betaReview?.integratedSha ?? null, null)
        assert.ok(!fs.existsSync(path.join(baseline.rootTree, 'beta.txt')), 'beta 交付不得被写入根集成树')
      })
      await check('R10 只应用一次：集成树 HEAD 与工作区保持杀前快照', () => {
        assert.equal(git(baseline.rootTree, 'rev-parse', 'HEAD'), baseline.evidence.integratedHead)
        assert.equal(git(baseline.rootTree, 'status', '--porcelain'), '')
        assert.equal(readRepo(baseline.rootTree, 'alpha.txt'), 'alpha-dev\n')
      })
      if (!result.reds.length) await continueRoot(reloaded, meta, baseline.evidence.integratedHead, log)
    } else {
      await check(`R6' 交付记账：status=${uncertain ? 'needs_check（证据不足）' : 'delivered'}`, () => {
        assert.equal(state?.status, uncertain ? 'needs_check' : 'delivered', JSON.stringify(state?.status))
      })
      await check(`R7' integration.mode=${uncertain ? '保持 integration_branch' : 'merged_to_base'}`, () => {
        assert.equal(root?.integration?.mode, uncertain ? 'integration_branch' : 'merged_to_base')
        if (!uncertain) assert.equal(root?.integration?.runId, baseline.tasks.find(task => task.id === rootId).runId)
      })
      await check(`R8' 意图${uncertain ? '保留（needs_check 不得清意图）' : '清空'}`, () => {
        if (uncertain) {
          assert.equal(state?.intents?.length, 1, JSON.stringify(state?.intents))
          assert.equal(state?.intents?.[0]?.kind, 'deliver')
        } else {
          assert.deepEqual(state?.intents, [])
        }
      })
      await check(`R9' 主区内容${tampered ? '保持篡改现场（不重复应用）' : '正确且只应用一次'}`, () => {
        if (tampered) {
          assert.equal(readRepo(repo, 'alpha.txt'), 'alpha-dev\ntampered-by-user\n', '不得覆盖对账前的用户改动')
        } else {
          assert.equal(readRepo(repo, 'alpha.txt'), 'alpha-dev\n')
          assert.equal(readRepo(repo, 'beta.txt'), 'beta-dev\n')
        }
        assert.equal(git(repo, 'rev-parse', 'HEAD'), meta.targetSha)
        assert.deepEqual(stagingRefs(repo), baseline.evidence.stagingRefs, 'staging 快照不得重复写入')
      })
      await check(`R10' 主区无关脏文件与暂存区原样保留`, () => {
        assert.equal(readRepo(repo, 'working.txt'), 'unstaged\n')
        assert.equal(readRepo(repo, 'local.txt'), 'staged\n')
        assert.equal(git(repo, 'show', ':local.txt'), 'staged')
        assert.equal(readRepo(repo, 'extra.txt'), 'private\n')
      })
      await check(`R11 组与审核记账与杀前一致（无重复合入）`, () => {
        assert.deepEqual(state?.groups, beforeState.groups)
        assert.deepEqual(state?.reviews, beforeState.reviews)
      })
    }
  } catch (error) {
    result.unexpected = error
    log.write(`UNEXPECTED ${error?.stack ?? error}`)
  } finally {
    if (child.exitCode === null && !childDied.info) child.kill('SIGKILL')
    releaseStorageLock(dataDir)
    await log.close()
  }
  return result
}

const outcomes = []
try {
  for (const name of scenarios) outcomes.push(await runScenario(name))
} finally {
  try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }) }
  catch (error) { console.warn('临时目录保留（清理失败）：', temp, String(error)) }
}
console.log('\n==== smoke-team-collab-recovery 汇总 ====')
for (const outcome of outcomes) {
  const verdict = outcome.unexpected ? 'UNEXPECTED-FAILURE'
    : outcome.reds.length ? 'FAILED' : 'GREEN'
  console.log(`${outcome.name}: ${verdict}${outcome.reds.length ? ' → ' + outcome.reds.join(' | ') : ''}`)
  if (outcome.unexpected) console.log(outcome.unexpected.stack ?? String(outcome.unexpected))
}
const unexpected = outcomes.filter(outcome => outcome.unexpected)
const red = outcomes.some(outcome => outcome.reds.length)
if (unexpected.length) console.log('强杀或启动流程失败，请查看场景日志。')
else if (red) console.log('恢复对账断言失败，请查看场景日志。')
else console.log('全部场景转绿：恢复对账生产路径验证通过。')
process.exit(unexpected.length || red ? 1 : 0)
