// 子单审核裁决：正文 <review>（常规回灌与预算收尾两处）与 MCP submit_review 走同一套规则。
// 真实 TaskRunner + TaskStore + git 工作树，假后端。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execSync } from 'node:child_process'
import { build } from 'esbuild'
import { scopedCallbacks } from './fixtures/delegate-smoke.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-child-review-'))
const stores = []
let failed = 0
const check = (condition, label) => {
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) failed++
}

try {
  const outfile = path.join(temp, 'bundle.cjs')
  await build({
    stdin: { contents: "export { TaskStore } from './src/main/store'\nexport { TaskRunner } from './src/main/runner'", resolveDir: root, loader: 'ts' },
    outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], logLevel: 'silent'
  })
  const { TaskStore, TaskRunner } = createRequire(import.meta.url)(outfile)

  const team = [
    { id: 'L', name: 'Boss', backend: 'lead', role: '领队', systemPrompt: '', subordinates: ['A', 'B', 'C'] },
    ...['A', 'B', 'C'].map((id) => ({ id, name: `Worker${id}`, backend: 'work', role: '队员', systemPrompt: '' }))
  ]

  async function run(name, { firstReply, onFeedback, opts = {}, workReply = '完成', blockRepoReports = false }) {
    const repo = path.join(temp, name)
    fs.mkdirSync(repo)
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n')
    execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repo })
    // 同名文件占住报告目录，副本只能落到托管目录
    if (blockRepoReports) fs.writeFileSync(path.join(repo, '.agentdeck-reports'), '')
    const store = new TaskStore(path.join(temp, `${name}-data`))
    stores.push(store)
    const applied = []
    const comments = []
    let leaderId = ''
    const children = () => store.list().filter((task) => task.parentTaskId === leaderId)
    const childFor = (worker) => children().find((task) => task.agentId === worker)
    const lead = {
      id: 'lead', label: 'lead',
      async probe() { return { ok: true, detail: '' } },
      async start({ events: raw, turn }) {
        const scoped = scopedCallbacks(raw, turn)
        const reply = (text) => setTimeout(() => {
          // 派单标记走流式文本，领队在最后预算回合派的单才会提前建单、进入预算收尾
          if (text.includes('<delegate')) scoped.events.onEvent({ ts: Date.now(), kind: 'text', text })
          else scoped.events.onEvent({ ts: Date.now(), kind: 'final', text })
          scoped.events.onTurnEnd({ response: text, ...(text.includes('<delegate') ? { delegationText: text } : {}), ok: true })
        }, 20)
        reply(firstReply)
        return {
          sessionId: 's_lead', turnScoped: true,
          async send(content, nextTurn) {
            scoped.setTurn(nextTurn)
            reply(onFeedback(String(content), { store, childFor, leaderId }) ?? '全部完成。')
          },
          async stop() {}, async close() {}
        }
      }
    }
    const work = {
      id: 'work', label: 'work',
      async probe() { return { ok: true, detail: '' } },
      async start({ workdir, events }) {
        setTimeout(() => {
          fs.writeFileSync(path.join(workdir, `${path.basename(workdir)}.txt`), 'done\n')
          events.onEvent({ ts: Date.now(), kind: 'final', text: '完成' })
          events.onTurnEnd({ response: workReply, ok: true })
        }, 20)
        return { sessionId: 's_work', async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner = new TaskRunner(store, new Map([['lead', lead], ['work', work]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 3, ...opts }))
    runner.attachTeam(() => team)
    runner.attachFallbackReportsDir(path.join(temp, `${name}-reports`))
    runner.attachIssueOps({ addIssueComment: (_issueId, text) => { comments.push(text); return { id: `c${comments.length}` } }, reviewStatus: (childId, verdict, note) => {
      // 屏障必须先于审核写入，且此刻还没有任何合入动作，只能是 review_started
      const barrier = store.get(leaderId).dispatchLedger?.records.find((record) => record.childTaskId === childId)?.barrier
      applied.push({ childId, verdict, note, barrier: barrier?.kind })
    } })
    const leader = store.create({ title: name, prompt: '派单', workdir: repo, backend: 'lead', agentId: 'L', ...(blockRepoReports ? { issueId: 'iss_reports' } : {}) })
    leaderId = leader.id
    runner.enqueue(leader)
    const deadline = Date.now() + 90_000
    while (Date.now() < deadline && !['done', 'failed'].includes(store.get(leaderId).status)) await new Promise((resolve) => setTimeout(resolve, 50))
    const events = store.readEvents(leaderId)
    await runner.shutdown?.()
    return {
      leader: store.get(leaderId), childFor, applied, comments, events,
      actions: events.filter((event) => event.type === 'agentdeck.action' && event.data?.action?.kind === 'review').map((event) => event.data.action)
    }
  }

  // 领队回复审核结论之前：把受理记录改成受保护的 MCP 记录（切换通道后仍由正文审核），并让指定子单已合入
  const arrange = ({ store, leaderId, childFor }, mergedWorker) => {
    const ledger = store.get(leaderId).dispatchLedger
    store.update(leaderId, { dispatchLedger: { ...ledger, records: ledger.records.map((record) => ({ ...record, channel: 'mcp', protectable: true })) } })
    const child = childFor(mergedWorker)
    store.update(child.id, { worktree: { ...child.worktree, mergedIntoBranch: 'main', mergedAt: Date.now() } })
  }
  const verify = (result, label, { pass, merged }) => {
    check(result.leader.status === 'done', `${label}：领队正常结束（${result.leader.status}${result.leader.error ? ` ${result.leader.error}` : ''}）`)
    const passed = result.childFor(pass)
    const kept = result.childFor(merged)
    check(result.applied.some((item) => item.childId === passed.id && item.verdict === 'pass'), `${label}：pass 写入`)
    const barrier = result.applied.find((item) => item.childId === passed.id)?.barrier
    check(barrier === 'review_started', `${label}：审核前写入恢复屏障（${barrier}）`)
    const action = result.actions.find((item) => item.childId === passed.id)
    check(action?.verdict === 'pass' && action.note === 'ok' && action.fromText === true, `${label}：审核留下结构化动作事件`)
    check(result.events.filter((event) => /审核通过/.test(event.text ?? '')).length === 1, `${label}：审核结论只记一条`)
    check(!result.applied.some((item) => item.childId === kept.id), `${label}：已合入的子单不可改判 fail`)
    check(!result.actions.some((item) => item.childId === kept.id), `${label}：被拒的改判不留审核动作`)
    check(!result.events.some((event) => /废弃单/.test(event.text ?? '')), `${label}：被拒的改判不影响收尾集成`)
    check(result.events.some((event) => /已合入 main，无法再改判为 fail/.test(event.text ?? '')), `${label}：被拒的改判在时间线说明原因`)
  }

  console.log('[1] 常规回灌')
  verify(await run('round', {
    firstReply: '<delegate to="WorkerA">任务 A</delegate>\n<delegate to="WorkerB">任务 B</delegate>',
    onFeedback: (content, env) => {
      if (!content.includes('单号 #2')) return
      arrange(env, 'B')
      return '<review of="#1" verdict="pass" note="ok"/>\n<review of="#2" verdict="fail" note="重做"/>\n完成。'
    }
  }), '常规回灌', { pass: 'A', merged: 'B' })

  console.log('[2] 预算收尾回灌')
  verify(await run('tail', {
    opts: { delegateMaxRounds: 1 },
    firstReply: '<delegate to="WorkerC">任务 C</delegate>',
    onFeedback: (content, env) => {
      if (!content.includes('预算收尾')) return '<delegate to="WorkerA">任务 A</delegate>\n<delegate to="WorkerB">任务 B</delegate>'
      arrange(env, 'B')
      return '<review of="#2" verdict="pass" note="ok"/>\n<review of="#3" verdict="fail" note="重做"/>\n完成。'
    }
  }), '预算收尾', { pass: 'A', merged: 'B' })

  console.log('[2b] 副本存到托管目录时，超长评论不得报副本写入失败')
  {
    const { leader, comments } = await run('tail-copy', {
      opts: { delegateMaxRounds: 1 }, blockRepoReports: true, workReply: '长'.repeat(30_000),
      firstReply: '<delegate to="WorkerC">任务 C</delegate>',
      onFeedback: (content) => content.includes('预算收尾') ? undefined : '<delegate to="WorkerA">任务 A</delegate>'
    })
    const clamped = comments.filter((text) => text.includes('通道上限已截断'))
    check(leader.status === 'done' && clamped.length === 2, `常规与预算收尾两处评论都被截断（${clamped.length}）`)
    check(clamped.every((text) => text.includes('托管报告目录') && !text.includes('写入失败')), '两处都说明全文已留存')
  }

  console.log('[3] MCP 审核走同一套规则')
  {
    const store = new TaskStore(path.join(temp, 'mcp-data'))
    stores.push(store)
    const backend = { id: 'lead', label: 'lead', async probe() { return { ok: true, detail: '' } }, async start() { throw new Error('unused') } }
    const runner = new TaskRunner(store, new Map([['lead', backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }))
    const applied = []
    runner.attachIssueOps({ reviewStatus: (childId, verdict) => { applied.push([childId, verdict]) } })
    const owner = { pid: process.pid, instance: 'review', token: 'review' }
    const leader = store.create({ title: 'mcp', prompt: 'p', workdir: '', backend: 'lead' })
    store.update(leader.id, { status: 'running', runId: 'run_lead', executionOwner: owner })
    const child = (title, extra = {}) => {
      const task = store.create({ title, prompt: 'p', workdir: '', backend: 'lead', parentTaskId: leader.id, delegateSourceRunId: 'run_lead', ...extra })
      store.update(task.id, { status: 'done', runId: `run_${title}`, endedAt: 1 })
      return task.id
    }
    const merged = child('merged', { worktree: { path: path.join(temp, 'gone'), branch: 'agentdeck/gone', mergedIntoBranch: 'main' } })
    const tracked = child('tracked')
    const open = child('open')
    const tracker = runner.getOrCreateMergeTracker(leader.id, 'run_lead')
    tracker.baseBranch = 'main'
    tracker.mergedChildIds.add(tracked)
    const { submitReview } = runner.buildMcpRunBinding(leader.id, { taskId: leader.id, runId: 'run_lead', owner }, backend)
    for (const [childId, label] of [[merged, '已合入'], [tracked, '本次运行刚合入']]) {
      const result = await submitReview({ childId, seq: 1, verdict: 'fail' })
      check(!result.ok && /已合入 main/.test(result.error), `MCP：${label}的子单不可改判 fail`)
    }
    check(!(await submitReview({ childId: open, seq: 1, verdict: 'pass', expected: { runId: 'run_old' } })).ok, 'MCP：子单换代后旧结论被拒')
    check((await submitReview({ childId: open, seq: 1, verdict: 'fail', note: '重做' })).ok && applied.length === 1 && applied[0][0] === open, 'MCP：只有合规的结论写入')
    await runner.shutdown?.()
  }

  if (failed) { console.error(`\nCHILD REVIEW SMOKE FAILED (${failed})`); process.exitCode = 1 }
  else console.log('\nCHILD REVIEW SMOKE PASSED')
} finally {
  for (const store of stores) store.flush()
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
