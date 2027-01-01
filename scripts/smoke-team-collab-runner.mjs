// Real TaskRunner, HTTP MCP, task/issue persistence and Git. Only the CLI conversations are scripted.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-team-runner-'))
const out = path.join(temp, 'app.cjs')
await build({
  stdin: { contents: ['runner', 'store', 'issue-store', 'task-service', 'git-ui/delivery-apply', 'team-collab/review']
    .map(name => `export * from './src/main/${name}'`).join('\n'), resolveDir: process.cwd() },
  bundle: true, format: 'cjs', platform: 'node', external: ['electron'], outfile: out
})
const { TaskRunner, TaskStore, IssueStore, TaskService, applyDelivery, readTeamCollabDelivery } = createRequire(import.meta.url)(out)
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true }).trim()
const head = dir => git(dir, 'rev-parse', 'HEAD')
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8')
const write = (dir, file, value) => fs.writeFileSync(path.join(dir, file), value)
let requestId = 0
async function call(endpoint, tool, args = {}) {
  const response = await fetch(endpoint.url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + endpoint.token },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: ++requestId, params: { name: 'agentdeck_' + tool, arguments: args } }) })
  const body = await response.json()
  const result = JSON.parse(body.result?.content?.[0]?.text ?? JSON.stringify(body))
  assert.ok(!body.error && !body.result?.isError && result.ok !== false, tool + ' ' + JSON.stringify(result).slice(0, 700))
  return result
}

async function run(mode) {
  const repo = path.join(temp, mode)
  fs.mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 'smoke@example.invalid')
  git(repo, 'config', 'user.name', 'Smoke')
  git(repo, 'config', 'core.autocrlf', 'false')
  write(repo, 'local.txt', 'original\n')
  write(repo, 'working.txt', 'original\n')
  git(repo, 'add', 'local.txt', 'working.txt')
  git(repo, 'commit', '-qm', 'initial')
  const target = head(repo)
  write(repo, 'local.txt', 'staged\n')
  git(repo, 'add', 'local.txt')
  if (mode === 'ambiguous') write(repo, 'local.txt', 'unstaged\n')
  write(repo, 'working.txt', 'unstaged\n')
  write(repo, 'extra.txt', 'private\n')
  const data = path.join(temp, mode + '-data')
  const store = new TaskStore(data)
  const issues = new IssueStore(data, { taskDocument: () => store.documentForProjection(), noteTaskIndexWritten: () => store.noteIndexWrittenExternally() })
  const ids = ['alpha', 'beta']
  const team = [{ id: 'lead', name: 'Lead', isLeader: true },
    ...ids.flatMap(id => [{ id, name: id, isLeader: true, subordinates: [id + '-dev'] },
      { id: id + '-dev', name: id + '-dev' }])].map(a => ({ ...a, backend: 'jointfake' }))
  const service = new TaskService({ store, issueStore: issues, getAgent: id => team.find(a => a.id === id) })
  const plan = { coordinatorScope: ['lead.txt'], sharedFiles: [], groups: ids.map(id => ({
    captainId: id, responsibility: id, acceptance: ['file'], dependsOn: [], writeScope: [id + '.txt']
  })) }
  let failure, verified = false, crossRejected = false
  let blockedRun, retried = false
  let conflict, continuing, readyResumed = false, captainResumed = false, restoredReport = false
  const backend = {
    id: 'jointfake', label: 'Joint', supportsResume: true, delegationTransport: 'mcp', systemPromptMode: 'native',
    async probe() { return { ok: true } },
    async start({ taskId, workdir, mcpEndpoint, events, turn }) {
      const task = store.get(taskId)
      const id = task.agentId
      const root = id === 'lead'
      console.log(mode, 'launch', id, task.worktree?.branch)
      const invoke = (name, args) => call(mcpEndpoint, name, args)
      const act = async first => {
        assert.equal(workdir, task.worktree.path)
        assert.notEqual(workdir, repo)
        assert.equal(read(workdir, 'local.txt'), 'staged\n')
        assert.equal(read(workdir, 'working.txt'), 'unstaged\n')
        assert.equal(read(workdir, 'extra.txt'), 'private\n')
        if (id.endsWith('-dev')) {
          assert.equal(store.get(task.parentTaskId).agentId, task.teamCollabRef.groupId)
          write(workdir, task.teamCollabRef.groupId + '.txt', id + '\n')
          return
        }
        if (continuing && root) {
          const live = store.get(taskId)
          assert.notEqual(live.runId, continuing.runId)
          const state = live.teamCollab
          assert.equal(state.status, 'active')
          assert.equal(state.verification, undefined)
          assert.deepEqual(state.baseline, continuing.teamCollab.baseline)
          const context = await invoke('context')
          for (const group of state.groups) {
            const captain = store.get(group.taskId)
            assert.equal(captain.delegateOwnerRunId, live.runId)
            const review = state.reviews.find(r => r.childTaskId === captain.id)
            if (review) {
              assert.equal(review.parentRunId, live.runId)
              assert.equal(captain.deliveryReview.reviewerRunId, live.runId)
            }
            const worker = store.list().find(c => c.parentTaskId === captain.id)
            assert.equal(worker.deliveryReview.reviewerRunId, captain.runId)
          }
          if (mode === 'ready-resume') {
            assert.deepEqual(context.activeReports, [])
            assert.equal(head(workdir), continuing.teamCollab.verification.sha)
            assert.equal((await invoke('merge_reviewed')).results.length, 0)
            await invoke('team_verify', { planVersion: 1, sha: head(workdir), evidence: 'confirmed again' })
            readyResumed = true
            return
          }
          if (mode === 'conflict' && !captainResumed) {
            assert.deepEqual(state.groups, conflict.groups)
            assert.equal(context.activeReports.length, 1, JSON.stringify(context.activeReports))
            const report = context.activeReports[0]
            assert.ok(report.reviewable && report.canFollowUp)
            assert.equal(report.childTaskId, state.groups.find(g => g.groupId === 'beta').taskId)
            assert.ok((await invoke('read_report', { seq: report.seq })).ok !== false)
            await invoke('submit_review', { seq: report.seq, verdict: 'fail' })
            restoredReport = true
            await invoke('followup_worker', { childTaskId: report.childTaskId, prompt: 'confirm after conflict' })
            return
          }
          if (mode === 'conflict') {
            assert.equal(context.activeReports.length, 1)
            const report = context.activeReports[0]
            assert.equal(report.worker, 'beta')
            await invoke('submit_review', { seq: report.seq, verdict: 'pass' })
            const batch = await invoke('merge_reviewed')
            assert.equal(batch.results.length, 1, JSON.stringify(batch))
            assert.equal(batch.results[0].status, 'merged', JSON.stringify(batch))
            const now = store.get(taskId).teamCollab
            assert.equal(now.reviews.find(r => r.childTaskId === conflict.alpha).integratedSha, conflict.sha)
            assert.ok(now.groups.every(g => g.status === 'integrated'))
            await invoke('team_verify', { planVersion: 1, sha: head(workdir), evidence: 'checked after conflict' })
            verified = true
            return
          }
        }
        if (continuing && id === 'beta') {
          const captain = store.get(taskId)
          const worker = store.list().find(c => c.parentTaskId === taskId)
          const receipt = store.get(captain.parentTaskId).teamCollab.reviews.find(r => r.childTaskId === worker.id)
          assert.notEqual(captain.runId, conflict.betaRun)
          assert.equal(worker.delegateOwnerRunId, captain.runId)
          assert.equal(worker.deliveryReview.reviewerRunId, captain.runId)
          assert.equal(receipt.parentRunId, captain.runId)
          assert.equal(receipt.integratedSha, conflict.workerSha)
          assert.equal(head(workdir), conflict.workerSha)
          assert.equal((await invoke('merge_reviewed')).results.length, 0)
          assert.deepEqual((await invoke('context')).activeReports, [])
          captainResumed = true
          return
        }
        if (mode === 'rework' && id === 'alpha' && !blockedRun) {
          blockedRun = task.runId
          await invoke('team_block', { planVersion: 1, blocker: 'need input' })
          return
        }
        const retry = mode === 'rework' && id === 'alpha' && !retried
        if (retry) {
          retried = true
          assert.notEqual(store.get(taskId).runId, blockedRun)
          const state = store.get(task.parentTaskId).teamCollab
          assert.ok(!state.reviews.some(r => r.childTaskId === taskId))
          assert.equal(state.groups.find(g => g.groupId === id).status, 'running')
        }
        if (first || retry) {
          if (root) {
            assert.equal((await runner.mergeTaskToBase(taskId)).ok, false)
            assert.equal((await invoke('team_plan', { expectedVersion: 0, plan })).planVersion, 1)
          }
          for (const to of root ? ids : [id + '-dev']) {
            const dispatched = await invoke('dispatch_worker', { to, prompt: 'implement ' + to })
            assert.notEqual(dispatched.accepted, false)
          }
          return
        }
        const { activeReports } = await invoke('context')
        console.log(mode, 'feedback', id, activeReports.map(r => [r.seq, r.status, r.reviewable]))
        assert.equal(activeReports.length, root && !retried ? 2 : 1)
        if (root && mode === 'rework' && !retried) {
          const group = store.get(taskId).teamCollab.groups.find(g => g.groupId === 'alpha')
          assert.equal(group.status, 'blocked')
          assert.equal(group.blocker, 'need input')
          for (const report of activeReports) {
            await invoke('submit_review', { seq: report.seq, verdict: report.worker === 'alpha' ? 'fail' : 'pass' })
          }
          const batch = await invoke('merge_reviewed')
          assert.equal(batch.results.length, 1, JSON.stringify(batch))
          assert.equal(batch.results[0].status, 'merged')
          assert.equal(read(workdir, 'beta.txt'), 'beta-dev\n')
          await invoke('followup_worker', { childTaskId: group.taskId, prompt: 'input ready' })
          return
        }
        if (!root) {
          const foreign = store.list().find(t => t.teamCollabRef?.role === 'worker' && t.parentTaskId !== taskId && t.status === 'done')
          if (foreign) {
            assert.throws(() => readTeamCollabDelivery(store, { taskId, runId: task.runId,
              expected: { executionOwner: task.executionOwner } }, foreign.id, 'pass'), /直属/)
            crossRejected = true
          }
        }
        for (const report of activeReports) {
          assert.ok(report.reviewable)
          await invoke('submit_review', { seq: report.seq, verdict: 'pass' })
        }
        if (root && mode === 'conflict') {
          // External change to beta's path after dispatch. Alpha must still integrate exactly once.
          write(workdir, 'beta.txt', 'concurrent\n')
          git(workdir, 'add', 'beta.txt')
          git(workdir, 'commit', '-qm', 'external beta conflict')
          const external = head(workdir)
          const batch = await invoke('merge_reviewed')
          assert.deepEqual(batch.results.map(r => r.status), ['merged', 'failed'], JSON.stringify(batch))
          const state = store.get(taskId).teamCollab
          const [alpha, beta] = state.groups
          assert.equal(alpha.status, 'integrated')
          assert.ok(beta.status === 'blocked' && beta.blocker, JSON.stringify(beta))
          assert.deepEqual(state.intents, [])
          conflict = { groups: state.groups, alpha: alpha.taskId, sha: head(workdir), betaRun: beta.runId,
            workerSha: state.reviews.find(r => r.parentTaskId === beta.taskId).integratedSha }
          assert.equal(state.reviews.find(r => r.childTaskId === alpha.taskId).integratedSha, conflict.sha)
          git(workdir, 'revert', '--no-edit', external)
          return
        }
        if (root && mode === 'manual') write(workdir, 'lead.txt', 'owned\n')
        const merged = await invoke('merge_reviewed')
        assert.equal(merged.remaining, 0, JSON.stringify(merged))
        assert.equal(merged.results.length, activeReports.length)
        for (const result of merged.results) assert.equal(result.status, 'merged', JSON.stringify(result))
        if (root) {
          for (const name of ids) {
            assert.equal(read(workdir, name + '.txt'), name + '-dev\n')
            assert.ok(!fs.existsSync(path.join(repo, name + '.txt')))
          }
          const sha = head(workdir)
          assert.equal(git(workdir, 'status', '--porcelain'), '')
          const state = store.get(taskId).teamCollab
          assert.equal(state.baseline.targetSha, target)
          assert.notEqual(state.baseline.replayBaseSha, target)
          assert.equal(state.reviews.filter(r => r.integratedSha).length, 4)
          assert.ok(state.groups.every(g => g.status === 'integrated'))
          assert.deepEqual(git(workdir, 'diff', '--name-only', state.baseline.replayBaseSha, sha).split('\n'), mode === 'manual' ? ['alpha.txt', 'beta.txt', 'lead.txt'] : ['alpha.txt', 'beta.txt'])
          await invoke('team_verify', { planVersion: 1, sha, evidence: 'git status --porcelain clean, both files checked' })
          assert.equal((await runner.mergeTaskToBase(taskId)).ok, false)
          if (mode === 'overlap') write(repo, 'alpha.txt', 'concurrent\n')
          if (mode === 'drift') {
            write(workdir, 'lead.txt', 'late\n')
            git(workdir, 'add', 'lead.txt')
            git(workdir, 'commit', '-qm', 'changed after verification')
          }
          verified = true
        }
      }
      const respond = async (stamp, first) => {
        try {
          await act(first)
          events.onEvent({ ts: Date.now(), kind: 'final', text: id + ' ready' }, stamp)
          events.onTurnEnd({ ok: true, response: id + ' ready' }, stamp)
        } catch (error) {
          failure ??= error
          events.onTurnEnd({ ok: false, error: String(error) }, stamp)
        }
      }
      setImmediate(() => void respond(turn, true))
      return { sessionId: 'session-' + taskId, turnScoped: true, async send(_, next) { await respond(next, false) }, async stop() {}, async close() {} }
    }
  }
  const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => ({
    concurrency: 1, workerConcurrency: 1, delegateMaxRounds: 4, delegateMaxDepth: 3,
    mode: 'yolo', notify: false, autoMergeToBase: !['manual', 'ready-resume'].includes(mode)
  }), undefined, { send() {}, notify() {} })
  runner.attachTeam(() => team)
  runner.attachTaskService(service)
  try {
    const task = await service.createTeamCollabTask({ title: mode, prompt: 'test', workdir: repo, agentId: 'lead',
      teamCollab: { mode: 'negotiated', captainIds: ids } }, { getTeam: () => team, canUseMcp: id => runner.teamCollabCanUseMcp(id) })
    runner.enqueue(task)
    const deadline = Date.now() + 90000
    while (Date.now() < deadline && !failure) {
      const current = store.get(task.id)
      if (['failed', 'cancelled'].includes(current.status) || (current.status === 'done' && runner.isIdle())) break
      await delay(70)
    }
    if (failure) throw failure
    let completed = store.get(task.id)
    if (['ready-resume', 'conflict'].includes(mode)) {
      continuing = completed
      assert.equal(completed.status, 'done', completed.error)
      assert.equal(completed.teamCollab.status, mode === 'conflict' ? 'active' : 'ready')
      const result = await runner.followUp(task.id, 'continue this plan', { origin: 'user', wait: true })
      if (failure) throw failure
      assert.ok(result.ok, JSON.stringify(result))
      while (!runner.isIdle() && Date.now() < deadline) await delay(60)
      if (failure) throw failure
      assert.equal(store.list().length, 5)
      completed = store.get(task.id)
      if (mode === 'ready-resume') {
        assert.ok(readyResumed)
        assert.equal(completed.teamCollab.verification.runId, completed.runId)
        const applied = await runner.mergeTaskToBase(task.id)
        assert.ok(applied.ok, JSON.stringify(applied))
      } else assert.ok(restoredReport && captainResumed)
    }
    if (mode === 'ambiguous') {
      assert.equal(completed.status, 'failed')
      assert.match(completed.error, /暂存.*不一致/)
      assert.equal(read(repo, 'local.txt'), 'unstaged\n')
      assert.equal(git(repo, 'show', ':local.txt'), 'staged')
      assert.equal(head(repo), target)
      console.log('PASS ambiguous index preserved')
      return
    }
    assert.equal(completed.status, 'done', completed.error ?? 'timeout')
    assert.ok(verified && crossRejected)
    const captain = store.list().find(t => t.teamCollabRef?.role === 'captain')
    assert.equal((await runner.mergeTaskToBase(captain.id)).ok, false)
    for (const source of [captain, completed]) {
      const result = await applyDelivery({ store, output: { record(log) { assert.equal(log.ok, false) } } }, { repoDir: repo }, {
        taskId: source.id, mode: 'theirs', files: ['alpha.txt'], expectedBaseSha: target, expectedSnapshotSha: head(source.workdir)
      })
      assert.equal(result.code, 'locked-by-task')
    }
    if (mode === 'manual') {
      assert.equal(completed.teamCollab.status, 'ready')
      assert.ok(!fs.existsSync(path.join(repo, 'alpha.txt')))
      const applied = await runner.mergeTaskToBase(task.id)
      assert.ok(applied.ok, JSON.stringify(applied))
      assert.equal(read(repo, 'lead.txt'), 'owned\n')
    }
    const state = store.get(task.id).teamCollab
    assert.equal(state.intents.length, 0)
    if (mode === 'overlap' || mode === 'drift') {
      assert.equal(state.status, mode === 'drift' ? 'active' : 'ready')
      if (mode === 'overlap') assert.equal(read(repo, 'alpha.txt'), 'concurrent\n')
      else assert.equal(state.verification, undefined)
      assert.ok(!fs.existsSync(path.join(repo, 'beta.txt')))
      assert.equal(read(completed.workdir, 'beta.txt'), 'beta-dev\n')
    } else {
      assert.equal(state.status, 'delivered', JSON.stringify(state))
      for (const id of ids) assert.equal(read(repo, id + '.txt'), id + '-dev\n')
      assert.equal((await runner.mergeTaskToBase(task.id)).ok, false)
    }
    assert.equal(head(repo), target)
    assert.equal(read(repo, 'local.txt'), 'staged\n')
    assert.equal(read(repo, 'working.txt'), 'unstaged\n')
    assert.equal(git(repo, 'show', ':local.txt'), 'staged')
    assert.equal(read(repo, 'extra.txt'), 'private\n')
    console.log('PASS', mode, state.status, 'two captains, two workers, cross-group rejected, main/index preserved')
  } catch (error) {
    for (const t of store.list()) console.error(t.agentId, t.status, t.error, t.teamCollab?.groups,
      store.readEvents(t.id).slice(-5).map(e => e.text?.slice(0, 170)))
    throw error
  } finally {
    await runner.shutdown()
    issues.close()
  }
}

try {
  const modes = ['rework', 'auto', 'manual', 'overlap', 'drift', 'ambiguous', 'ready-resume', 'conflict']
  const selected = process.argv.slice(2).filter(mode => modes.includes(mode))
  for (const mode of selected.length ? selected : modes) await run(mode)
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
}
