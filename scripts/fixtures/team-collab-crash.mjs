// 联合攻坚恢复冒烟的崩溃注入子进程。
// 真实 TaskService/TaskRunner/TaskStore + HTTP MCP + 临时 Git，仅 CLI 对话脚本化：
// 跑到「Git 已执行、记账事务等待存储锁」的窗口后进程冻结在 .storage.lock 的锁等待循环上，
// 由主测试进程确认磁盘证据后 SIGKILL。未被杀即 150 秒自尽（fail-loud）。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const args = process.argv.slice(2)
const option = name => { const at = args.indexOf('--' + name); return at >= 0 ? args[at + 1] : undefined }
const scenario = option('scenario')
const workRoot = option('work-root')
const appPath = option('app')
if (!['integrate', 'deliver', 'deliver-tampered', 'deliver-missing'].includes(scenario) || !workRoot || !appPath) {
  console.error('usage: team-collab-crash.mjs --scenario integrate|deliver|deliver-tampered|deliver-missing --work-root <dir> --app <app.cjs>')
  process.exit(2)
}
const { TaskRunner, TaskStore, IssueStore, TaskService } = createRequire(import.meta.url)(appPath)
const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', windowsHide: true }).trim()
const head = dir => git(dir, 'rev-parse', 'HEAD')
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8')
const write = (dir, file, value) => fs.writeFileSync(path.join(dir, file), value)

const ids = ['alpha', 'beta']
const repo = path.join(workRoot, 'main-repo')
fs.mkdirSync(repo, { recursive: true })
git(repo, 'init', '-q', '-b', 'main')
git(repo, 'config', 'user.email', 'recovery-smoke@example.invalid')
git(repo, 'config', 'user.name', 'RecoverySmoke')
git(repo, 'config', 'core.autocrlf', 'false')
write(repo, 'local.txt', 'original\n')
write(repo, 'working.txt', 'original\n')
git(repo, 'add', 'local.txt', 'working.txt')
git(repo, 'commit', '-qm', 'initial')
const targetSha = head(repo)
// 与生产一致的主区现场：暂存区改动 + 未暂存改动 + 未跟踪文件，交付后必须原样保留
write(repo, 'local.txt', 'staged\n')
git(repo, 'add', 'local.txt')
write(repo, 'working.txt', 'unstaged\n')
write(repo, 'extra.txt', 'private\n')

const data = path.join(workRoot, 'data')
const store = new TaskStore(data)
const issues = new IssueStore(data, {
  taskDocument: () => store.documentForProjection(),
  noteTaskIndexWritten: () => store.noteIndexWrittenExternally()
})
const team = [{ id: 'lead', name: 'Lead', isLeader: true },
  ...ids.flatMap(id => [{ id, name: id, isLeader: true, subordinates: [id + '-dev'] },
    { id: id + '-dev', name: id + '-dev' }])].map(a => ({ ...a, backend: 'jointfake' }))
const service = new TaskService({ store, issueStore: issues, getAgent: id => team.find(a => a.id === id) })
const plan = { coordinatorScope: ['lead.txt'], sharedFiles: [], groups: ids.map(id => ({
  captainId: id, responsibility: id + ' 组', acceptance: ['写入 ' + id + '.txt'], dependsOn: [],
  writeScope: [id + '.txt'] })) }

let failure
async function call(endpoint, tool, argsJson = {}) {
  const response = await fetch(endpoint.url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + endpoint.token },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: 'agentdeck_' + tool, arguments: argsJson } }) })
  const body = await response.json()
  const result = JSON.parse(body.result?.content?.[0]?.text ?? JSON.stringify(body))
  assert.ok(!body.error && !body.result?.isError && result.ok !== false, tool + ' ' + JSON.stringify(result).slice(0, 500))
  return result
}

const backend = {
  id: 'jointfake', label: 'Joint', supportsResume: true, delegationTransport: 'mcp', systemPromptMode: 'native',
  async probe() { return { ok: true } },
  async start({ taskId, workdir, mcpEndpoint, events, turn }) {
    const id = store.get(taskId).agentId
    const isRoot = id === 'lead'
    const groupId = store.get(taskId).teamCollabRef?.groupId
    const invoke = (tool, argsJson) => call(mcpEndpoint, tool, argsJson)
    const act = async first => {
      if (id.endsWith('-dev')) {
        assert.notEqual(workdir, repo, '队员必须在独立工作树执行')
        write(workdir, groupId + '.txt', id + '\n')
        return
      }
      if (first) {
        if (isRoot) assert.equal((await invoke('team_plan', { expectedVersion: 0, plan })).planVersion, 1)
        for (const to of isRoot ? ids : [id + '-dev']) {
          assert.notEqual((await invoke('dispatch_worker', { to, prompt: 'implement ' + to })).accepted, false)
        }
        return
      }
      const { activeReports } = await invoke('context')
      for (const report of activeReports) {
        assert.ok(report.reviewable, id + ' 的报告应可审核')
        await invoke('submit_review', { seq: report.seq, verdict: 'pass' })
      }
      if (!isRoot) {
        const merged = await invoke('merge_reviewed')
        for (const result of merged.results) assert.equal(result.status, 'merged', JSON.stringify(result))
        assert.equal(read(workdir, groupId + '.txt'), groupId + '-dev\n', '队长树应已合入队员交付')
        return
      }
      // 根：integrate 场景在第一组的记账事务上等待存储锁，merge_reviewed 不会返回；
      // deliver 场景两组合入完成并验证后，回合收尾的交付记账事务停在存储锁上。
      assert.equal(activeReports.length, 2, '根应同时收到两个组的交付报告')
      const merged = await invoke('merge_reviewed')
      assert.equal(merged.remaining, 0, JSON.stringify(merged))
      for (const result of merged.results) assert.equal(result.status, 'merged', JSON.stringify(result))
      const state = store.get(taskId).teamCollab
      for (const name of ids) assert.equal(read(workdir, name + '.txt'), name + '-dev\n')
      assert.ok(state.groups.every(g => g.status === 'integrated'), JSON.stringify(state.groups))
      assert.equal(state.reviews.filter(r => r.integratedSha).length, 4)
      assert.equal(git(workdir, 'status', '--porcelain'), '')
      await invoke('team_verify', { planVersion: 1, sha: head(workdir), evidence: 'recovery smoke: integrated tree checked' })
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
    return { sessionId: 'session-' + taskId, turnScoped: true,
      async send(_, next) { await respond(next, false) }, async stop() {}, async close() {} }
  }
}

const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => ({
  concurrency: 1, workerConcurrency: 1, delegateMaxRounds: 4, delegateMaxDepth: 3,
  mode: 'yolo', notify: false, autoMergeToBase: true
}), undefined, { send() {}, notify() {} })
runner.attachTeam(() => team)
runner.attachTaskService(service)

try {
  const task = await service.createTeamCollabTask({ title: 'recovery-' + scenario, prompt: 'recovery smoke',
    workdir: repo, agentId: 'lead', teamCollab: { mode: 'negotiated', captainIds: ids } },
    { getTeam: () => team, canUseMcp: id => runner.teamCollabCanUseMcp(id) })
  fs.writeFileSync(path.join(workRoot, 'meta.json'), JSON.stringify({
    pid: process.pid, rootTaskId: task.id, repo, targetSha, scenario, team
  }))
  runner.enqueue(task)
  console.log('fixture launched', scenario, 'root', task.id, 'pid', process.pid)
  const watchdog = setInterval(() => {
    const current = store.get(task.id)
    if (failure || ['failed', 'cancelled'].includes(current?.status ?? '')) {
      console.error('FIXTURE-ABORT', failure?.stack ?? failure ?? current?.error)
      try { issues.close() } catch {}
      process.exit(3)
    }
  }, 250)
  setTimeout(() => { console.error('FIXTURE-NOT-KILLED: 未在窗口内被强杀'); process.exit(42) }, 150000)
} catch (error) {
  console.error('FIXTURE-SETUP-FAILED', error?.stack ?? error)
  try { issues.close() } catch {}
  process.exit(3)
}
