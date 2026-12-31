// 委派循环冒烟（续）：场景 F 起的独立场景，各自建仓建队，与 smoke-delegate.mjs 互不依赖
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { execSync } from 'node:child_process'
import { scopedCallbacks, workerVisibleSegment } from './fixtures/delegate-smoke.mjs'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-scenarios-bundle-'))
const load = async (src, name) => {
  const outfile = path.join(bundleDir, name)
  await build({ entryPoints: [path.join(root, src)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'] })
  return import(pathToFileURL(outfile).href)
}
const { TaskRunner, RESUME_UNSUPPORTED_MESSAGE } = await load('src/main/runner.ts', 'runner.cjs')
const { TaskStore } = await load('src/main/store.ts', 'store.cjs')
const { parseDelegates, parseReviews, parseConsults, parseInvestigates, parseRoundNotes, parseContinue, REPORT_INLINE_MAX } = await load('src/main/delegate.ts', 'delegate.cjs')
const { createWorktree, REPORTS_DIR_NAME } = await load('src/main/git.ts', 'git.cjs')
// 回灌的队员可控段逐一过堂，全部零命中才算过关
const sixParsers = [
  ['delegate', parseDelegates],
  ['consult', parseConsults],
  ['investigate', parseInvestigates],
  ['round', parseRoundNotes],
  ['review', parseReviews],
  ['continue', parseContinue]
]
const reportsToLeader = []
const store = new TaskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'dele-scenarios-store-')))
const assert = (cond, msg) => { if (!cond) { console.error('❌', msg); process.exit(1) } console.log('  ✓', msg) }

// ================= 场景 F：Issue 评论未送达（addComment → null）必须降级留痕，全文仍落报告副本 =================
{
  const repo6 = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-repo6-'))
  fs.writeFileSync(path.join(repo6, 'g.txt'), 'g v1\n')
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repo6 })
  const team6 = [
    { id: 'L6', name: 'Boss6', backend: 'lead6', role: '领队', subordinates: ['W6'] },
    { id: 'W6', name: 'Solo6', backend: 'w6', role: '工程师' }
  ]
  const leader6 = {
    id: 'lead6', label: 'lead6',
    async probe() { return { ok: true, detail: '' } },
    async start({ workdir, events: rawEvents, turn }) {
      const scoped = scopedCallbacks(rawEvents, turn)
      const events = scoped.events
      setTimeout(() => {
        const text = '我派一个人去改。<delegate to="Solo6">把 g.txt 升级到 v2</delegate>'
        events.onEvent({ ts: Date.now(), kind: 'final', text })
        events.onTurnEnd({ response: '我会在队员完成后汇总。', delegationText: text, ok: true })
      }, 30)
      return {
        sessionId: 's_lead6', turnScoped: true,
        async send(content, nextTurn) {
          scoped.setTurn(nextTurn)
          reportsToLeader.push(content)
          setTimeout(() => {
            const text = '最终总结：g.txt 已升级。'
            events.onEvent({ ts: Date.now(), kind: 'final', text })
            events.onTurnEnd({ response: text, ok: true })
          }, 30)
          await new Promise((r) => setTimeout(r, 50))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const w6 = {
    id: 'w6', label: 'w6',
    async probe() { return { ok: true, detail: '' } },
    async start({ workdir, events }) {
      setTimeout(() => {
        fs.writeFileSync(path.join(workdir, 'g.txt'), 'g v2 by Solo6\n')
        events.onEvent({ ts: Date.now(), kind: 'final', text: '已把 g.txt 升级到 v2，改动面完整说明。' })
        events.onTurnEnd({ response: '已把 g.txt 升级到 v2，改动面完整说明。', ok: true })
      }, 40)
      return { sessionId: 's_w6', async send() {}, async stop() {}, async close() {} }
    }
  }
  const runner6 = new TaskRunner(store, new Map([['lead6', leader6], ['w6', w6]]),
    () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2 }))
  runner6.attachTeam(() => team6)
  const leaderTask6 = store.create({ title: '评论缺失降级', prompt: '升级 g', workdir: repo6, backend: 'lead6', agentId: 'L6' })
  // 单上标了 issueId，但该 runner 没接 issueOps（Issue 通道缺失）→ 全文评论注定 addComment 落空
  store.update(leaderTask6.id, { issueId: 'iss_missing_in_store' })
  runner6.enqueue(leaderTask6)
  const tF = Date.now()
  while (Date.now() - tF < 90000) {
    const t = store.get(leaderTask6.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 150))
  }
  const finF = store.get(leaderTask6.id)
  assert(finF.status === 'done', `场景 F：领队 done（${finF.status}${finF.error ? ' ' + finF.error : ''}）`)
  const child6 = store.list().find((t) => t.parentTaskId === leaderTask6.id)
  assert(!!child6 && child6.status === 'done', '场景 F：子单 done')
  // A2：addComment 返回 null → 事件通道降级留痕可见（不静默丢弃）
  const eventsF = store.readEvents(leaderTask6.id).map((e) => e.text ?? '').join('\n')
  assert(eventsF.includes('全文评论未送达'), 'A2：全文评论 null → 任务事件降级留痕')
  // A2：全文不因 Issue 缺失而丢——报告副本照落
  const copy6 = path.join(repo6, REPORTS_DIR_NAME, `${child6.id}.md`)
  assert(fs.existsSync(copy6) && fs.readFileSync(copy6, 'utf8').includes('改动面完整说明'), 'A2：Issue 缺失时报告副本仍落全文')
  // A3：摘要指引如实标注——只有副本入口，没有评论入口
  const reportF = reportsToLeader.filter((c) => c.includes('结果汇报')).at(-1) ?? ''
  assert(reportF.includes(`${REPORTS_DIR_NAME}/${child6.id}.md`), 'A3：指引指向报告副本')
  assert(!reportF.includes('Issue 评论「队员报告全文'), 'A3：评论未送达时指引不虚标评论入口')
}

// ================= 场景 G：续链互殴——领队集成 worktree 未提交交付 + 同轮派单（块一/块三 live，先红） =================
{
  const repo7 = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-repo7-'))
  fs.writeFileSync(path.join(repo7, 'g.txt'), 'g v1\n')
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repo7 })
  const team7 = [
    { id: 'L7', name: 'Boss7', backend: 'lead7g', role: '领队', subordinates: ['W7'] },
    { id: 'W7', name: 'Solo7', backend: 'w7g', role: '工程师' }
  ]
  // 领队后端：续链轮（resume，cwd=集成 worktree）的汇报回合里自己写 leader-chain.txt——
  // 基线在此刻就地 merge 会被未提交交付拒掉，整轮集成静默失败
  let lead7Workdir = ''
  const commentsSpy = []
  const leader7 = {
    id: 'lead7g', label: 'lead7g',
    supportsResume: true, // followG 的追问经 resume 重建（resumeSessionId 分支）
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, workdir, resumeSessionId, events: rawEvents, turn }) {
      const scoped = scopedCallbacks(rawEvents, turn)
      const events = scoped.events
      lead7Workdir = workdir
      setTimeout(() => {
        const text = resumeSessionId
          ? '追问拆分。<delegate to="Solo7">把 g.txt 升级到 v3</delegate>'
          : '我派一个人去改。<delegate to="Solo7">把 g.txt 升级到 v2</delegate>'
        events.onEvent({ ts: Date.now(), kind: 'final', text })
        events.onTurnEnd({ response: '我会在队员完成后汇总。', delegationText: text, ok: true })
      }, 30)
      return {
        sessionId: 's_lead7', turnScoped: true,
        async send(content, nextTurn) {
          scoped.setTurn(nextTurn)
          setTimeout(() => {
            // 续链轮：领队在托管 worktree 里留下自己的未提交交付（汇报回合落笔）
            if (content.includes('结果汇报') && lead7Workdir && lead7Workdir.includes('.agentdeck-worktrees')) {
              fs.writeFileSync(path.join(lead7Workdir, 'leader-chain.txt'), '领队在集成 worktree 的续链交付\n')
            }
            const text = '最终总结：g.txt 已升级，领队交付也已处理。'
            events.onEvent({ ts: Date.now(), kind: 'final', text })
            events.onTurnEnd({ response: text, ok: true })
          }, 30)
          await new Promise((r) => setTimeout(r, 50))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const w7 = {
    id: 'w7g', label: 'w7g',
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, workdir, events }) {
      setTimeout(() => {
        const v3 = prompt.includes('v3')
        fs.writeFileSync(path.join(workdir, 'g.txt'), v3 ? 'g v3 by Solo7\n' : 'g v2 by Solo7\n')
        // 超 64KB 的 result：全文走副本（权威层），评论钳制持真实路径（块三① live）
        const response = '全文开头标记：' + '详尽说明'.repeat(12000)
        events.onEvent({ ts: Date.now(), kind: 'final', text: response })
        events.onTurnEnd({ response, ok: true })
      }, 40)
      return { sessionId: 's_w7', async send() {}, async stop() {}, async close() {} }
    }
  }
  const runner7 = new TaskRunner(store, new Map([['lead7g', leader7], ['w7g', w7]]),
    () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2 }))
  runner7.attachTeam(() => team7)
  runner7.attachIssueOps({
    addIssueComment: (issueId, text) => { commentsSpy.push({ issueId, text }); return { id: 'spy' } }
  })
  const leaderTask7 = store.create({ title: '续链互殴', prompt: '升级 g', workdir: repo7, backend: 'lead7g', agentId: 'L7' })
  store.update(leaderTask7.id, { issueId: 'iss_scenario_g' })
  runner7.enqueue(leaderTask7)
  const tG = Date.now()
  while (Date.now() - tG < 90000) {
    const t = store.get(leaderTask7.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 150))
  }
  const finG = store.get(leaderTask7.id)
  assert(finG.status === 'done', `场景 G：首轮 done（${finG.status}${finG.error ? ' ' + finG.error : ''}）`)
  const integratedWtG = finG.workdir
  assert(!!integratedWtG && integratedWtG.includes('.agentdeck-worktrees'), '场景 G：首轮后领队切到集成 worktree')
  const ibG = finG.integration?.branch
  assert(!!ibG, `场景 G：集成分支 ${ibG ?? '无'}`)
  // 块三① live：评论 64KB 有界 + 指引持真实副本路径；权威层（副本）保全文
  assert(commentsSpy.length >= 1, `场景 G：全文评论 spy 捕获（${commentsSpy.length} 条）`)
  const commentG1 = commentsSpy[0].text
  assert(Buffer.byteLength(commentG1, 'utf8') <= 64 * 1024, `块三①：超长评论有界（${Buffer.byteLength(commentG1, 'utf8')}B ≤ 64KB）`)
  assert(commentG1.includes('评论超出 64KB 通道上限已截断') && commentG1.includes(`${REPORTS_DIR_NAME}/`), '块三①：截断评论持报告副本真实路径指引')
  const copyG1 = path.join(repo7, REPORTS_DIR_NAME, store.list().find((t) => t.parentTaskId === leaderTask7.id)?.id + '.md')
  assert(fs.existsSync(copyG1), '块三①：报告副本先行落盘（权威层，主仓库根）')
  assert(fs.readFileSync(copyG1, 'utf8').includes('全文开头标记') && fs.statSync(copyG1).size > Buffer.byteLength(commentG1, 'utf8'), '块三①：副本保全文（比钳制后的评论完整）')

  // 续链轮：领队写文件 + 同轮派单 → 领队文件与队员改动同轮进集成分支（块一，先红×4）
  const followG = await runner7.followUp(leaderTask7.id, '追问派工')
  assert(followG.ok, '场景 G：续链追问成功')
  const tG2 = Date.now()
  while (Date.now() - tG2 < 90000) {
    const t = store.get(leaderTask7.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 150))
  }
  const finG2 = store.get(leaderTask7.id)
  assert(finG2.status === 'done', `场景 G：续链轮 done（${finG2.status}${finG2.error ? ' ' + finG2.error : ''}）`)
  assert(finG2.workdir === integratedWtG, '场景 G：领队 workdir 稳定')
  const childG3 = store.list().filter((t) => t.parentTaskId === leaderTask7.id).find((t) => t.title.includes('v3'))
  assert(!!childG3 && childG3.status === 'done', '场景 G：续链轮子单 done')
  assert(execSync(`git show ${ibG}:leader-chain.txt`, { cwd: repo7, encoding: 'utf8' }).includes('续链交付'), '块一：领队文件与队员改动同轮进集成分支（领队交付先行落盘）')
  assert(execSync(`git show ${ibG}:g.txt`, { cwd: repo7, encoding: 'utf8' }).includes('v3 by Solo7'), '块一：队员改动同轮合入集成分支')
  const statusG2 = execSync('git status --porcelain', { cwd: integratedWtG, encoding: 'utf8' }).trim()
  assert(statusG2 === '', `块一：续链集成后 worktree 干净（${JSON.stringify(statusG2)}）`)
  assert(!!finG2.integration?.note && finG2.integration.note.includes('先行落盘'), `块一：集成说明非空且标注领队交付（${finG2.integration?.note ?? '（空）'}）`)
  // 块四：headSha 观测链自洽 + 证据不混（diff 以 commitAll 后 HEAD 为基线）
  const headG2 = execSync(`git rev-parse ${ibG}`, { cwd: repo7, encoding: 'utf8' }).trim()
  assert(finG2.gitSnapshot?.headSha === headG2, '块四：finalizer headSha 观测链自洽（快照 headSha=分支实际 HEAD）')
  assert((finG2.gitDiff ?? '').includes('v3') && !(finG2.gitDiff ?? '').includes('leader-chain'), '块一：证据不混——diff 基线取 commitAll 后 HEAD，领队交付不与队员改动混算')
  // 块三② live：续链轮副本落主仓库根（不散落在托管 worktree 里）
  const copyG2 = path.join(repo7, REPORTS_DIR_NAME, `${childG3.id}.md`)
  assert(fs.existsSync(copyG2) && fs.readFileSync(copyG2, 'utf8').includes('全文开头标记'), '块三②：续链轮副本统一落主仓库根且可达')
  assert(!fs.existsSync(path.join(integratedWtG, REPORTS_DIR_NAME)), '块三②：托管 worktree 内不再散落副本目录')
}

// ================= 锁专项③（fail-closed）：worktree 建树失败 → 具名拒单回灌，不降级共享工作区、不建子任务 =================
// 环境构造（非 mock）：预置同名分支 agentdeck/<taskId>_c1 → worktree add -b 真实报
// "already exists" → createWorktree 重试 3 次全 null → 拒单回灌而非共享降级
{
  const repo8 = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-repo8-'))
  fs.writeFileSync(path.join(repo8, 'c.txt'), 'c v1\n')
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repo8 })
  const sent8 = []
  const leader8 = {
    id: 'lead8z', label: 'Boss8',
    async probe() { return { ok: true, detail: '' } },
    async start({ events: rawEvents, turn }) {
      let activeTurn = turn
      const events = {
        onEvent: (e) => rawEvents.onEvent(e, activeTurn),
        onTurnEnd: (r) => rawEvents.onTurnEnd(r, activeTurn)
      }
      setTimeout(() => {
        const text = '派一单。<delegate to="Alpha">把 c.txt 升级到 v2</delegate>'
        events.onEvent({ ts: Date.now(), kind: 'final', text })
        events.onTurnEnd({ response: '已派单。', delegationText: text, ok: true })
      }, 30)
      return {
        sessionId: 'sess_lead8', turnScoped: true,
        async send(content, nextTurn) {
          activeTurn = nextTurn
          sent8.push(content)
          setTimeout(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '建树被拒就先收尾。最终总结：本轮不派工。' })
            events.onTurnEnd({ response: '建树被拒就先收尾。最终总结：本轮不派工。', ok: true })
          }, 30)
          await new Promise((r) => setTimeout(r, 20))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const w8 = {
    id: 'w8a', label: 'w8a',
    async probe() { return { ok: true, detail: '' } },
    async start() { return { sessionId: 's_w8', async send() {}, async stop() {}, async close() {} } }
  }
  const team8 = [
    { id: 'L8', name: 'Boss8', backend: 'lead8z', role: '领队', systemPrompt: '', subordinates: ['W8'] },
    { id: 'W8', name: 'Alpha', backend: 'w8a', role: '工程师', systemPrompt: '' }
  ]
  const runner8 = new TaskRunner(store, new Map([['lead8z', leader8], ['w8a', w8]]),
    () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2 }))
  runner8.attachTeam(() => team8)
  const leaderTask8 = store.create({ title: '建树失败轮', prompt: '升级 c.txt', workdir: repo8, backend: 'lead8z', agentId: 'L8' })
  execSync(`git branch agentdeck/${leaderTask8.id}_c1`, { cwd: repo8 })
  runner8.enqueue(leaderTask8)
  const t8 = Date.now()
  while (Date.now() - t8 < 90000) {
    const t = store.get(leaderTask8.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 150))
  }
  const fin8 = store.get(leaderTask8.id)
  assert(fin8.status === 'done', `锁专项③：领队 done（${fin8.status}${fin8.error ? ' ' + fin8.error : ''}）`)
  assert(store.list().filter((t) => t.parentTaskId === leaderTask8.id).length === 0, '锁专项③：建树失败不建子任务（拒单而非共享降级，子任务未建）')
  const feedback8 = sent8.find((c) => c.includes('没有被执行') && c.includes('worktree 建立失败，请稍后重派'))
  assert(!!feedback8, '锁专项③：具名拒单回灌给领队（含「worktree 建立失败，请稍后重派」）')
  assert(feedback8.includes(`托管分支已存在（agentdeck/${leaderTask8.id}_c1）`), '锁专项③：回灌含首次失败原因与冲突分支')
  assert(store.list().every((t) => t.unavailableReason === undefined || !t.unavailableReason.includes('Git worktree creation failed')), '锁专项③：不再出现「worktree 建失败降级共享工作区」的 unavailableReason')
}

// ================= 场景 H/I：summary 层（五路径③④ live）——总结轮成功 / 失败回退 =================
// 场景 H：派单标 summary + 长结果 → 全文双落后对子单会话追加总结轮，产出（≤回灌界）
// 作为回灌体并前置非全文标注；原文与全文入口不进正文正文冲突（原文不进正文，入口仍在）。
{
  const repo9 = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-repo9-'))
  fs.writeFileSync(path.join(repo9, 'h.txt'), 'h v1\n')
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repo9 })
  const team9 = [
    { id: 'L9', name: 'Boss9', backend: 'lead9', role: '领队', systemPrompt: '', subordinates: ['W9'] },
    { id: 'W9', name: 'Worker9', backend: 'w9sum', role: '工程师', systemPrompt: '' }
  ]
  const sentToLeader9 = []
  const summaryRequests9 = []
  // 行为断言载体：假后端收到总结请求的「当场」，全文副本必须已落盘（先落盘后总结）
  let copyOnDiskAtSummaryRequest9 = false
  // 长结果：>4000 码点（触发 C），但远小于评论 64KB 通道（全文双落不触钳制）
  const longResult9 = '总结轮全文标记：' + '详尽说明'.repeat(1100)
  const summaryText9 = '队员总结：h.txt 已升级 v2，单文件改动，无风险。'
  const leader9 = {
    id: 'lead9', label: 'lead9',
    async probe() { return { ok: true, detail: '' } },
    async start({ events: rawEvents, turn }) {
      const scoped = scopedCallbacks(rawEvents, turn)
      setTimeout(() => {
        const text = '<delegate to="Worker9" summary>把 h.txt 升级到 v2</delegate>'
        scoped.events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
        scoped.events.onTurnEnd({ response: '已派活，等队员结果。', delegationText: text, ok: true }, turn)
      }, 30)
      return {
        sessionId: 's_lead9', turnScoped: true,
        async send(content, nextTurn) {
          scoped.setTurn(nextTurn)
          sentToLeader9.push(content)
          setTimeout(() => {
            const text = content.includes('结果汇报') ? '最终总结：h.txt 已升级（依据队员总结）。' : '继续等待'
            scoped.events.onEvent({ ts: Date.now(), kind: 'final', text }, nextTurn)
            scoped.events.onTurnEnd({ response: text, ok: true }, nextTurn)
          }, 30)
          await new Promise((r) => setTimeout(r, 50))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const w9 = {
    id: 'w9sum', label: 'w9sum',
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, workdir, events, turn }) {
      setTimeout(() => {
        fs.writeFileSync(path.join(workdir, 'h.txt'), 'h v2 by Worker9\n')
        events.onEvent({ ts: Date.now(), kind: 'final', text: longResult9 }, turn)
        events.onTurnEnd({ response: longResult9, ok: true }, turn)
      }, 40)
      return {
        sessionId: 's_w9', turnScoped: true,
        async send(content, nextTurn) {
          summaryRequests9.push(content)
          // 行为断言（先落盘后总结）：总结请求到达的此刻，领队工作区的报告副本必须已带着全文落盘
          try {
            const dir9 = path.join(repo9, REPORTS_DIR_NAME)
            copyOnDiskAtSummaryRequest9 = fs.existsSync(dir9)
              && fs.readdirSync(dir9).filter((f) => f.endsWith('.md'))
                .some((f) => fs.readFileSync(path.join(dir9, f), 'utf8').includes('总结轮全文标记'))
          } catch { copyOnDiskAtSummaryRequest9 = false }
          events.onTurnEnd({ response: summaryText9, ok: true }, nextTurn)
        },
        async stop() {}, async close() {}
      }
    }
  }
  const runner9 = new TaskRunner(store, new Map([['lead9', leader9], ['w9sum', w9]]),
    () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2 }))
  runner9.attachTeam(() => team9)
  const leaderTask9 = store.create({ title: '总结轮成功', prompt: '升级 h', workdir: repo9, backend: 'lead9', agentId: 'L9' })
  runner9.enqueue(leaderTask9)
  const t9 = Date.now()
  while (Date.now() - t9 < 90000) {
    const t = store.get(leaderTask9.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 150))
  }
  const fin9 = store.get(leaderTask9.id)
  assert(fin9.status === 'done', `场景 H：领队 done（${fin9.status}${fin9.error ? ' ' + fin9.error : ''}）`)
  const child9 = store.list().find((t) => t.parentTaskId === leaderTask9.id)
  assert(!!child9 && child9.status === 'done', '场景 H：子单 done（总结轮不改子单终态）')
  assert(summaryRequests9.length === 1 && summaryRequests9[0].includes('总结') && summaryRequests9[0].includes('1000'), '场景 H：全文双落后对子单会话恰好追加一轮总结请求（≤1000 字约束在提示词里）')
  const events9 = store.readEvents(leaderTask9.id).map((e) => e.text ?? '').join('\n')
  assert(events9.includes('总结轮已产出'), '场景 H：总结轮产出留痕任务时间线')
  // 全文双落先行：报告副本在总结轮之前已落，全文完整——时序由假后端在收到总结请求的
  // 当场断言（行为断言），终点断言只补副本内容完整性
  const copy9 = path.join(repo9, REPORTS_DIR_NAME, `${child9.id}.md`)
  assert(copyOnDiskAtSummaryRequest9 === true, '场景 H：行为断言——假后端收到总结请求时全文副本已落盘（先落盘后总结）')
  assert(fs.existsSync(copy9) && fs.readFileSync(copy9, 'utf8').includes('总结轮全文标记'), '场景 H：全文副本先行落盘（总结轮之前）')
  // 回灌体=总结（前置非全文标注）+ git 小节 + 入口；原文不进正文
  const report9 = sentToLeader9.find((c) => c.includes('结果汇报')) ?? ''
  assert(report9.includes('以下是队员总结（非全文）'), '场景 H③：回灌体前置非全文标注')
  assert(report9.includes(summaryText9), '场景 H③：总结产出作为回灌体')
  assert(!report9.includes('总结轮全文标记'), '场景 H③：长文原文不进正文')
  assert(report9.includes('— 全文入口 —') && report9.includes(`${REPORTS_DIR_NAME}/${child9.id}.md`), '场景 H③：全文入口指引仍在')
  assert(report9.includes('【git 改动摘录】'), '场景 H③：git 小节仍在')
  for (const [name, parse] of sixParsers) {
    assert(parse(workerVisibleSegment(report9)).length === 0, `场景 H 黑盒：回灌队员可控段过 ${name} 解析器零命中`)
  }
  // 独立通路红线：无存活会话的目标返回 null（不抛错、不写任何状态）
  assert(await runner9.sendChildSummaryTurn('no-such-task', 'x') === null, '场景 H：无存活会话 → 通路返回 null（回退由调用方裁决）')
}

// 场景 I：总结轮回合失败（ok=false）→ 按 C 行为回退并注明「总结轮未产出」，原文不进正文
{
  const repo10 = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-repo10-'))
  fs.writeFileSync(path.join(repo10, 'i.txt'), 'i v1\n')
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repo10 })
  const team10 = [
    { id: 'L10', name: 'Boss10', backend: 'lead10', role: '领队', systemPrompt: '', subordinates: ['W10'] },
    { id: 'W10', name: 'Worker10', backend: 'w10sum', role: '工程师', systemPrompt: '' }
  ]
  const sentToLeader10 = []
  const summaryRequests10 = []
  const longResult10 = '总结轮失败标记：' + '冗长输出'.repeat(1100)
  const leader10 = {
    id: 'lead10', label: 'lead10',
    async probe() { return { ok: true, detail: '' } },
    async start({ events: rawEvents, turn }) {
      const scoped = scopedCallbacks(rawEvents, turn)
      setTimeout(() => {
        const text = '<delegate to="Worker10" summary>把 i.txt 升级到 v2</delegate>'
        scoped.events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
        scoped.events.onTurnEnd({ response: '已派活。', delegationText: text, ok: true }, turn)
      }, 30)
      return {
        sessionId: 's_lead10', turnScoped: true,
        async send(content, nextTurn) {
          scoped.setTurn(nextTurn)
          sentToLeader10.push(content)
          setTimeout(() => {
            const text = content.includes('结果汇报') ? '最终总结：i.txt 已按入口指引核实。' : '继续等待'
            scoped.events.onEvent({ ts: Date.now(), kind: 'final', text }, nextTurn)
            scoped.events.onTurnEnd({ response: text, ok: true }, nextTurn)
          }, 30)
          await new Promise((r) => setTimeout(r, 50))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const w10 = {
    id: 'w10sum', label: 'w10sum',
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, workdir, events, turn }) {
      setTimeout(() => {
        fs.writeFileSync(path.join(workdir, 'i.txt'), 'i v2 by Worker10\n')
        events.onEvent({ ts: Date.now(), kind: 'final', text: longResult10 }, turn)
        events.onTurnEnd({ response: longResult10, ok: true }, turn)
      }, 40)
      return {
        sessionId: 's_w10', turnScoped: true,
        async send(content, nextTurn) {
          summaryRequests10.push(content)
          events.onTurnEnd({ response: '', ok: false, error: '总结被队员拒绝' }, nextTurn)
        },
        async stop() {}, async close() {}
      }
    }
  }
  const runner10 = new TaskRunner(store, new Map([['lead10', leader10], ['w10sum', w10]]),
    () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2 }))
  runner10.attachTeam(() => team10)
  const leaderTask10 = store.create({ title: '总结轮失败回退', prompt: '升级 i', workdir: repo10, backend: 'lead10', agentId: 'L10' })
  runner10.enqueue(leaderTask10)
  const t10 = Date.now()
  while (Date.now() - t10 < 90000) {
    const t = store.get(leaderTask10.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 150))
  }
  const fin10 = store.get(leaderTask10.id)
  assert(fin10.status === 'done', `场景 I：领队 done（${fin10.status}${fin10.error ? ' ' + fin10.error : ''}）`)
  const child10 = store.list().find((t) => t.parentTaskId === leaderTask10.id)
  assert(!!child10 && child10.status === 'done', '场景 I：子单 done（回退也不改终态）')
  assert(summaryRequests10.length === 1, '场景 I：总结轮确实尝试过一次（不循环重试）')
  const report10 = sentToLeader10.find((c) => c.includes('结果汇报')) ?? ''
  assert(report10.includes('总结轮未产出'), '场景 I④：回退注明「总结轮未产出」')
  assert(!report10.includes('以下是队员总结'), '场景 I④：失败后不虚标总结标注')
  assert(!report10.includes('总结轮失败标记'), '场景 I④：回退后原文仍不进正文')
  assert(report10.includes('— 全文入口 —') && report10.includes(`${REPORTS_DIR_NAME}/${child10.id}.md`), '场景 I④：按 C 行为回退——git 小节/入口指引仍在')
  assert(fs.existsSync(path.join(repo10, REPORTS_DIR_NAME, `${child10.id}.md`)), '场景 I④：全文副本照常双落')
}

// 场景 J：总结轮真实通路③——总结产出仍超回灌界 → 按回退注记回灌（总结不采纳，原文不进正文）
{
  const repoJ = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-repoJ-'))
  fs.writeFileSync(path.join(repoJ, 'j.txt'), 'j v1\n')
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repoJ })
  const teamJ = [
    { id: 'LJ', name: 'BossJ', backend: 'leadJ', role: '领队', systemPrompt: '', subordinates: ['WJ'] },
    { id: 'WJ', name: 'WorkerJ', backend: 'wJsum', role: '工程师', systemPrompt: '' }
  ]
  const sentToLeaderJ = []
  const summaryRequestsJ = []
  const longResultJ = '总结轮超长标记：' + '详尽铺陈'.repeat(1100)
  const overlongSummaryJ = '超长总结标记：' + '结论要点'.repeat(1100)
  const leaderJ = {
    id: 'leadJ', label: 'leadJ',
    async probe() { return { ok: true, detail: '' } },
    async start({ events: rawEvents, turn }) {
      const scoped = scopedCallbacks(rawEvents, turn)
      setTimeout(() => {
        const text = '<delegate to="WorkerJ" summary>把 j.txt 升级到 v2</delegate>'
        scoped.events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
        scoped.events.onTurnEnd({ response: '已派活。', delegationText: text, ok: true }, turn)
      }, 30)
      return {
        sessionId: 's_leadJ', turnScoped: true,
        async send(content, nextTurn) {
          scoped.setTurn(nextTurn)
          sentToLeaderJ.push(content)
          setTimeout(() => {
            const text = content.includes('结果汇报') ? '最终总结：j.txt 已按入口指引核实。' : '继续等待'
            scoped.events.onEvent({ ts: Date.now(), kind: 'final', text }, nextTurn)
            scoped.events.onTurnEnd({ response: text, ok: true }, nextTurn)
          }, 30)
          await new Promise((r) => setTimeout(r, 50))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const wJ = {
    id: 'wJsum', label: 'wJsum',
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, workdir, events, turn }) {
      setTimeout(() => {
        fs.writeFileSync(path.join(workdir, 'j.txt'), 'j v2 by WorkerJ\n')
        events.onEvent({ ts: Date.now(), kind: 'final', text: longResultJ }, turn)
        events.onTurnEnd({ response: longResultJ, ok: true }, turn)
      }, 40)
      return {
        sessionId: 's_wJ', turnScoped: true,
        async send(content, nextTurn) {
          summaryRequestsJ.push(content)
          events.onTurnEnd({ response: overlongSummaryJ, ok: true }, nextTurn)
        },
        async stop() {}, async close() {}
      }
    }
  }
  const runnerJ = new TaskRunner(store, new Map([['leadJ', leaderJ], ['wJsum', wJ]]),
    () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2 }))
  runnerJ.attachTeam(() => teamJ)
  const leaderTaskJ = store.create({ title: '总结仍超长回退', prompt: '升级 j', workdir: repoJ, backend: 'leadJ', agentId: 'LJ' })
  runnerJ.enqueue(leaderTaskJ)
  const tJ = Date.now()
  while (Date.now() - tJ < 90000) {
    const t = store.get(leaderTaskJ.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 150))
  }
  const finJ = store.get(leaderTaskJ.id)
  assert(finJ.status === 'done', `场景 J：领队 done（${finJ.status}${finJ.error ? ' ' + finJ.error : ''}）`)
  const childJ = store.list().find((t) => t.parentTaskId === leaderTaskJ.id)
  assert(!!childJ && childJ.status === 'done', '场景 J：子单 done（回退不改终态）')
  assert(summaryRequestsJ.length === 1, '场景 J：总结轮恰好尝试一次（不循环重试）')
  assert([...overlongSummaryJ].length > REPORT_INLINE_MAX, `场景 J：前置——总结 ${[...overlongSummaryJ].length} 码点 > ${REPORT_INLINE_MAX}`)
  const reportJ = sentToLeaderJ.find((c) => c.includes('结果汇报')) ?? ''
  assert(reportJ.includes('总结仍超长') && reportJ.includes('原文超回灌界不进正文'), '场景 J③：超长总结被拒采并注明回退原因')
  assert(!reportJ.includes('以下是队员总结') && !reportJ.includes('超长总结标记'), '场景 J③：超长总结不进正文、不虚标总结标注')
  assert(!reportJ.includes('总结轮超长标记'), '场景 J③：原文仍不进正文')
  assert(reportJ.includes('— 全文入口 —') && reportJ.includes(`${REPORTS_DIR_NAME}/${childJ.id}.md`), '场景 J③：按 C 行为回退——入口指引仍在')
  assert(fs.existsSync(path.join(repoJ, REPORTS_DIR_NAME, `${childJ.id}.md`)) && fs.readFileSync(path.join(repoJ, REPORTS_DIR_NAME, `${childJ.id}.md`), 'utf8').includes('总结轮超长标记'), '场景 J③：全文副本照常双落')
}

// 场景 K：总结轮真实通路④——send 悬挂（不 resolve 不 reject、终态永不到达）也必须在预算内返回，
// 且超时收口在飞请求并退役连接（同会话不再复用，下个回合改走 resume 重建——见场景 M/L③）
{
  process.env.AGENTDECK_TURN_IDLE_MS = '1200'
  const dirK = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-hang-'))
  const teamK = [{ id: 'WK', name: 'WorkerK', backend: 'wk', role: '工程师', systemPrompt: '' }]
  let sendsK = 0
  const wk = {
    id: 'wk', label: 'wk',
    async probe() { return { ok: true, detail: '' } },
    async start({ events, turn }) {
      setTimeout(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: 'K 任务完成' }, turn)
        events.onTurnEnd({ response: 'K 任务完成', ok: true }, turn)
      }, 20)
      return {
        sessionId: 's_wk', turnScoped: true,
        async send(content, nextTurn) {
          sendsK++
          if (sendsK === 1) return new Promise(() => {}) // 第一条总结请求：send 永久悬挂
          events.onTurnEnd({ response: '第二轮总结：一切正常。', ok: true }, nextTurn)
        },
        async stop() {}, async close() {}
      }
    }
  }
  const runnerK = new TaskRunner(store, new Map([['wk', wk]]),
    () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2 }))
  runnerK.attachTeam(() => teamK)
  const taskK = store.create({ title: '悬挂总结', prompt: '直接执行', workdir: dirK, backend: 'wk', agentId: 'WK' })
  runnerK.enqueue(taskK)
  const tK = Date.now()
  while (Date.now() - tK < 90000) {
    const t = store.get(taskK.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 100))
  }
  assert(store.get(taskK.id).status === 'done', '场景 K：任务完成、会话存活')
  const hangAt = Date.now()
  const hangResult = await Promise.race([
    runnerK.sendChildSummaryTurn(taskK.id, '总结请求（send 悬挂）'),
    new Promise((resolve) => setTimeout(() => resolve('HARD'), 20000))
  ])
  assert(hangResult !== 'HARD', '场景 K①：send 悬挂不卡死通路（20s 硬护栏未触发）')
  assert(hangResult !== null && typeof hangResult === 'object' && hangResult.ok === false, '场景 K①：悬挂 send 按预算超时落败')
  const hangMs = Date.now() - hangAt
  assert(hangMs >= 1000 && hangMs < 10000, `场景 K①：在预算内返回（${hangMs}ms，预算 1200ms）`)
  // 超时已取消在飞请求并退役连接：同会话不得再开新回合——单槽在飞的适配器上旧请求
  // 尚未收口，复用同连接会让迟到响应顶着「当前回合」身份污染新回合（场景 M 的竞态）
  const secondK = await runnerK.sendChildSummaryTurn(taskK.id, '再来一条总结')
  assert(secondK === null, '场景 K②：超时退役连接后同会话拒绝再开回合（追问改走 resume 重建）')
}

// 场景 L：总结轮真实通路⑤——同会话单在飞回合互斥：总结轮×总结轮被拒（null），
// 总结轮×追问被仲裁（追问经重建会话放行，被顶掉的总结轮立即可靠撤销，不等预算）
{
  process.env.AGENTDECK_TURN_IDLE_MS = '60000'
  const dirL = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-arb-'))
  const teamL = [{ id: 'WL', name: 'WorkerL', backend: 'wl', role: '工程师', systemPrompt: '' }]
  const startsL = []
  const stopsL = []
  const wl = {
    id: 'wl', label: 'wl',
    supportsResume: true,
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, resumeSessionId, events, turn }) {
      const sid = `s_wl_${startsL.push({ resumeSessionId: resumeSessionId ?? '' })}`
      setTimeout(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: 'L 任务完成' }, turn)
        events.onTurnEnd({ response: 'L 任务完成', ok: true }, turn)
      }, 20)
      return {
        sessionId: sid, turnScoped: true,
        async send(content, nextTurn) {
          if (sid === 's_wl_1') return new Promise(() => {}) // 第一条总结请求挂住，占住在飞名额
          events.onTurnEnd({ response: `追问已收到：${content.slice(0, 20)}`, ok: true }, nextTurn)
        },
        async stop() { stopsL.push(sid) }, async close() {}
      }
    }
  }
  const runnerL = new TaskRunner(store, new Map([['wl', wl]]),
    () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2 }))
  runnerL.attachTeam(() => teamL)
  const taskL = store.create({ title: '互斥仲裁', prompt: '直接执行', workdir: dirL, backend: 'wl', agentId: 'WL' })
  runnerL.enqueue(taskL)
  const tL = Date.now()
  while (Date.now() - tL < 90000) {
    const t = store.get(taskL.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 100))
  }
  assert(store.get(taskL.id).status === 'done', '场景 L：任务完成、会话存活')
  // ①在飞总结轮：send 挂住、终态永不到达
  const sumA = runnerL.sendChildSummaryTurn(taskL.id, '总结请求（挂起）')
  await new Promise((r) => setTimeout(r, 80))
  // ②并发总结轮：被互斥仲裁直接拒（null），不得在同一连接上叠开第二回合
  const sumB = await runnerL.sendChildSummaryTurn(taskL.id, '第二条总结')
  assert(sumB === null, '场景 L①：并发总结轮被仲裁——在飞回合存在时第二个总结请求返回 null')
  // ③并发追问：被仲裁放行（重建会话），被顶掉的总结轮立即可靠撤销（不等 60s 预算）
  const tRevoke = Date.now()
  const followL = runnerL.followUp(taskL.id, '并发追问：补一句结论')
  const rA = await sumA
  const revokeMs = Date.now() - tRevoke
  const followResult = await followL
  assert(rA !== null && rA.ok === false && (rA.error ?? '').includes('撤销'), '场景 L②：被顶掉的总结轮以「撤销」落败（而非超时或悬挂）')
  assert(revokeMs < 30000, `场景 L②：撤销即时生效（${revokeMs}ms，远小于 60s 预算）`)
  assert(followResult.ok === true, `场景 L③：并发追问被仲裁放行（${followResult.error ?? 'ok'}）`)
  assert(startsL.length === 2 && startsL[1].resumeSessionId === 's_wl_1', '场景 L③：追问经 resume 重建会话执行（与被撤销回合的连接分离，不互殴）')
  assert(stopsL.includes('s_wl_1'), '场景 L④：被顶掉回合所在的旧连接已退役')
}

// 场景 M：总结轮超时后的真实竞态——旧请求超时 → 同会话追问开始 → 旧响应迟到到达：
// 断言新回合不受污染、旧 send 收口。场景 K 测不出这条：K 的假后端每条 send 各自应答；
// 真实适配器（dsh-acp）是每连接一个「当前槽」（session/prompt 单槽在飞，settleTurn 按
// 槽裁决、经当前槽的回合身份投递 onTurnEnd）——若超时后同连接还能开新回合，旧响应会
// 顶替新回合的终态（污染）且旧 send 永悬。修复语义：超时即取消在飞（stop）+ 退役连接，
// 重建时 close 按真实 ACP 语义裁决在飞槽（旧 send 的 Promise 随之失败收口），追问经
// resume 重建到新连接，迟到响应找不到槽、随旧连接消亡。
{
  process.env.AGENTDECK_TURN_IDLE_MS = '1200'
  const dirM = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-race-'))
  const teamM = [{ id: 'WM', name: 'WorkerM', backend: 'wm', role: '工程师', systemPrompt: '' }]
  // 单槽在飞模拟（对应 dsh-acp runTurn/settleTurn 的槽语义）：send=开新槽（旧请求的迟到
  // 响应从此顶槽投递）；settle=只裁决当前槽并按当前槽的回合身份投递 onTurnEnd；stop 只
  // 记脉冲不落槽——模拟取消通知丢失/服务端悬挂的保险路径，迟到响应成为旧 send 的唯一收口。
  const startsM = [] // 每次 start：{ resumeSessionId, state }（state = 该连接的槽状态）
  const makeSessionM = (sid, state) => {
    const session = {
      sessionId: sid, turnScoped: true,
      async send(content, stamp) {
        state.sends.push(content)
        // 对应 runTurn 的 setTurn：新回合换槽——此后到达的旧响应会顶槽投递（竞态根源）
        state.slotStamp = stamp
        const p = new Promise((resolve) => { state.slot = { content, resolve } })
        // 记录 send Promise 的真实收口（兑现/拒绝都算）：区别于槽记录变化
        p.then(
          (r) => state.sendSettled.push({ content, ok: !!(r && r.ok), error: (r && r.error) ?? '' }),
          (e) => state.sendSettled.push({ content, ok: false, error: e instanceof Error ? e.message : String(e) })
        )
        // s_wm_1 的第一条 send（总结轮）永不主动应答；重建连接健康应答
        if (sid !== 's_wm_1') setTimeout(() => session.settle({ ok: true, response: '追问已收到：新回合自己的结论。' }), 10)
        return p
      },
      settle(result) {
        const t = state.slot
        if (!t) return
        state.slot = undefined
        state.settled.push(t.content)
        state.settledResults.push({ content: t.content, ok: !!result.ok, error: result.error ?? '' })
        // 经「当前槽」的回合身份投递（settleTurn 语义：迟到响应顶着开槽回合的身份）
        state.events.onTurnEnd(result, state.slotStamp)
        t.resolve(result)
      },
      async stop() { state.stops.push(sid) },
      // 真实 ACP 语义（dsh-acp close → settleTurn）：关闭裁决在飞槽——旧请求以
      // 「会话已关闭」失败收口，此后到达的迟到响应找不到槽、无人接收
      async close() {
        state.closes.push(sid)
        session.settle({ ok: false, response: '', error: '会话已关闭' })
      }
    }
    state.settle = session.settle // 测试驱动口：从连接状态触发「线上响应到达」
    return session
  }
  const wm = {
    id: 'wm', label: 'wm',
    supportsResume: true, // 对应 zcode/claude/codex：resumeSessionId 通路真实生效
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, events, resumeSessionId, turn }) {
      const state = { events, sends: [], settled: [], settledResults: [], sendSettled: [], stops: [], closes: [], slot: undefined, slotStamp: undefined }
      const sid = `s_wm_${startsM.push({ resumeSessionId: resumeSessionId ?? '', state })}`
      // start 即首回合投递：重建连接的追问本体走这里（resume 通路不经 send）
      state.sends.push(prompt ?? '')
      setTimeout(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: 'M 任务完成' }, turn)
        events.onTurnEnd({ response: resumeSessionId ? '追问已收到：新回合自己的结论。' : 'M 任务完成', ok: true }, turn)
      }, 20)
      return makeSessionM(sid, state)
    }
  }
  const runnerM = new TaskRunner(store, new Map([['wm', wm]]),
    () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2 }))
  runnerM.attachTeam(() => teamM)
  const taskM = store.create({ title: '超时竞态', prompt: '直接执行', workdir: dirM, backend: 'wm', agentId: 'WM' })
  runnerM.enqueue(taskM)
  const tM = Date.now()
  while (Date.now() - tM < 90000) {
    const t = store.get(taskM.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 100))
  }
  assert(store.get(taskM.id).status === 'done', '场景 M：任务完成、会话存活')
  const conn1 = startsM[0]
  assert(!!conn1 && conn1.resumeSessionId === '', '场景 M：首回合新建会话（无 resume）')
  // ①旧请求在飞：总结请求开槽后永不主动应答
  const raceAt = Date.now()
  const raceM = await runnerM.sendChildSummaryTurn(taskM.id, '总结请求（响应会迟到）')
  assert(raceM !== null && raceM.ok === false && (raceM.error ?? '').includes('回合超时'), '场景 M①：旧请求按预算超时落败')
  const raceMs = Date.now() - raceAt
  assert(raceMs >= 1000 && raceMs < 10000, `场景 M①：在预算内返回（${raceMs}ms，预算 1200ms）`)
  assert(conn1.state.stops.includes('s_wm_1'), '场景 M①：超时即取消在飞请求（session.stop 已发出）')
  assert(conn1.state.settled.length === 0, '场景 M①：取消丢失路径下旧请求暂未收口（保险路径由④收口）')
  // ②同会话追问开始：连接已退役，追问必须经 resume 重建到新连接（恢复能力后端的重建成功路径）
  const followM = runnerM.followUp(taskM.id, '追问：给一句结论', { collectFinal: true })
  const tRebuild = Date.now()
  while (Date.now() - tRebuild < 90000 && !(startsM.length === 2 && startsM[1].state.sends.length >= 1)) {
    await new Promise((r) => setTimeout(r, 50))
  }
  assert(startsM.length === 2 && startsM[1].resumeSessionId === 's_wm_1', '场景 M②：追问被复用门禁拒绝旧连接、经 resume 重建执行')
  assert(startsM[1].state.sends[0].includes('追问'), '场景 M②：重建成功且新连接收到的是追问本体（start 首回合即追问原文）')
  assert(conn1.state.closes.includes('s_wm_1'), '场景 M②：重建前旧连接已关闭')
  assert(conn1.state.sendSettled.some((e) => e.content.includes('总结请求') && !e.ok && e.error.includes('会话已关闭')),
    '场景 M②：close 按真实 ACP 语义裁决在飞槽——旧 send 的 Promise 真正收口（失败收场，非永悬、非仅槽记录变化）')
  // ③旧响应迟到到达（追问已在新连接上开跑之后）：旧槽已被 close 裁决，迟到正文无人接收
  conn1.state.settle({ ok: true, response: '迟到响应：这是旧总结的正文' })
  const followResultM = await followM
  assert(followResultM.ok === true, `场景 M③：追问正常完成（${followResultM.error ?? 'ok'}）`)
  assert(!(followResultM.finalText ?? '').includes('迟到响应'), '场景 M③：新回合不受污染——旧响应未进入新回合结论')
  assert((followResultM.finalText ?? '').includes('新回合自己的结论'), '场景 M③：新回合拿到的是自己的响应')
  assert(conn1.state.settledResults.every((r) => !r.ok && r.error.includes('会话已关闭')),
    '场景 M③：迟到响应找不到槽——旧请求唯一一次收口来自 close，迟到正文随旧连接消亡')
  // ④收口归属：旧请求只在旧连接自己的槽上收口，未窜入新连接
  assert(conn1.state.settled.includes('总结请求（响应会迟到）'), '场景 M④：旧 send 收口——由旧连接自己的槽裁决')
  assert(!startsM[1].state.settled.includes('总结请求（响应会迟到）'), '场景 M④：迟到响应未窜入新连接')
}

// 场景 N：诚实降级——不支持跨进程恢复的后端（supportsResume=false，对应 dsh：
// ACP 固定 session/new、headless 无续聊），旧会话退役后的追问必须按失败收场并给出
// 可行动报错，绝不静默开新会话冒充恢复成功
{
  process.env.AGENTDECK_TURN_IDLE_MS = '1200'
  const dirN = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-nores-'))
  const teamN = [{ id: 'WN', name: 'WorkerN', backend: 'wn', role: '工程师', systemPrompt: '' }]
  const startsN = []
  const wn = {
    id: 'wn', label: 'wn',
    supportsResume: false, // 提供 resumeSessionId 也只会被静默忽略、开新会话
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, events, turn }) {
      startsN.push({ prompt: prompt ?? '' })
      setTimeout(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: 'N 任务完成' }, turn)
        events.onTurnEnd({ response: 'N 任务完成', ok: true }, turn)
      }, 20)
      return {
        sessionId: `s_wn_${startsN.length}`, turnScoped: true,
        async send() { return new Promise(() => {}) }, // 在飞请求永不收口（等预算超时退役连接）
        async stop() {}, async close() {}
      }
    }
  }
  const runnerN = new TaskRunner(store, new Map([['wn', wn]]),
    () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2 }))
  runnerN.attachTeam(() => teamN)
  const taskN = store.create({ title: '无恢复降级', prompt: '直接执行', workdir: dirN, backend: 'wn', agentId: 'WN' })
  runnerN.enqueue(taskN)
  const tN = Date.now()
  while (Date.now() - tN < 90000) {
    const t = store.get(taskN.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 100))
  }
  assert(store.get(taskN.id).status === 'done', '场景 N：任务完成、会话存活')
  // ①制造「已退役」前提：总结轮在飞悬挂 → 预算超时取消在飞并退役连接
  const raceN = await runnerN.sendChildSummaryTurn(taskN.id, '总结请求（悬挂）')
  assert(raceN !== null && raceN.ok === false && (raceN.error ?? '').includes('回合超时'), '场景 N①：总结轮按预算超时落败、连接退役')
  // ②追问重建：门禁必须拒绝——回合失败、报错可行动、绝不静默二次 start 冒充恢复
  const followN = await runnerN.followUp(taskN.id, '追问：继续', { collectFinal: true })
  assert(followN.ok === false, `场景 N②：追问按失败收场（${followN.error ?? '意外成功'}）`)
  assert((followN.error ?? '').includes('不支持跨进程恢复') && (followN.error ?? '').includes('重新派单'),
    `场景 N②：报错可行动（${followN.error}）`)
  assert(followN.error === RESUME_UNSUPPORTED_MESSAGE, '场景 N②：报错与 runner 契约文案逐字一致')
  assert(startsN.length === 1, `场景 N②：未发生静默重建（start 次数 ${startsN.length}，不得开新会话冒充恢复）`)
  const failedN = store.get(taskN.id)
  assert(failedN.status === 'failed' && (failedN.error ?? '').includes('不支持跨进程恢复'),
    `场景 N②：任务显式 failed 且错误可见（${failedN.status}${failedN.error ? ' ' + failedN.error : ''}）`)
}

// 场景 O：预算收尾（复核④）——单轮预算模拟：最后一轮报告回灌自身流式提前建单的 B
// 必须在循环退出前被收编（等待终态 + 计入集成 + 最后一轮报告回灌），绝不悬空；
// 未受理的新标记（只在终态文本里出现的 C）必须具名拒单，不得静默消失。
{
  const repoN = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-repoN-'))
  fs.writeFileSync(path.join(repoN, 'alpha-n.txt'), 'alpha v1\n')
  fs.writeFileSync(path.join(repoN, 'beta-n.txt'), 'beta v1\n')
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repoN })
  const teamN = [
    { id: 'LN', name: 'BossN', backend: 'leadN', role: '领队', systemPrompt: '', subordinates: ['WN1', 'WN2'] },
    { id: 'WN1', name: 'WorkerN1', backend: 'wn1', role: '工程师', systemPrompt: '' },
    { id: 'WN2', name: 'WorkerN2', backend: 'wn2', role: '工程师', systemPrompt: '' }
  ]
  const sentToLeaderN = []
  const markerB = '<delegate to="WorkerN2">把 beta-n.txt 升级到 v3</delegate>'
  // C：合法队员 + 新 prompt，但只出现在终态文本（从不流式）→ 预算已尽，必须具名拒单而非建单
  const markerC = '<delegate to="WorkerN1">顺手把 alpha-n.txt 压缩</delegate>'
  const leaderN = {
    id: 'leadN', label: 'leadN',
    async probe() { return { ok: true, detail: '' } },
    async start({ events: rawEvents, turn }) {
      const scoped = scopedCallbacks(rawEvents, turn)
      setTimeout(() => {
        const text = '<delegate to="WorkerN1">把 alpha-n.txt 升级到 v2</delegate>'
        scoped.events.onEvent({ ts: Date.now(), kind: 'text', text })
        scoped.events.onTurnEnd({ response: '已派活，等结果。', delegationText: text, ok: true })
      }, 30)
      return {
        sessionId: 's_leadN', turnScoped: true,
        async send(content, nextTurn) {
          scoped.setTurn(nextTurn)
          sentToLeaderN.push(content)
          setTimeout(() => {
            if (content.includes('预算收尾')) {
              // 预算收尾回灌：只许总结，绝不再派发（再派也不会被受理）
              const text = '预算收尾确认：alpha-n.txt 与 beta-n.txt 均已升级，任务结束。'
              scoped.events.onTurnEnd({ response: text, ok: true }, nextTurn)
              return
            }
            if (content.includes('结果汇报')) {
              // 最后预算回合的报告回灌：B 走流式（提前建单），C 只进终态文本
              scoped.events.onEvent({ ts: Date.now(), kind: 'text', text: markerB })
              const text = `第一轮完成。<round outcome="action" reason="加派一单"/>${markerB}${markerC}`
              scoped.events.onTurnEnd({ response: text, delegationText: markerB, ok: true }, nextTurn)
              return
            }
            scoped.events.onTurnEnd({ response: '继续等待', ok: true }, nextTurn)
          }, 30)
          await new Promise((r) => setTimeout(r, 50))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const makeWorkerN = (tag, file, version) => ({
    id: tag, label: tag,
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, workdir, events }) {
      setTimeout(() => {
        if (prompt.includes(file)) fs.writeFileSync(path.join(workdir, file), `${file.split('.')[0]} ${version} by ${tag}\n`)
        events.onTurnEnd({ response: `done ${tag}`, ok: true })
      }, 40)
      return { sessionId: `s_${tag}`, async send() {}, async stop() {}, async close() {} }
    }
  })
  const storeN = new TaskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'dele-storeN-')))
  const runnerN = new TaskRunner(storeN, new Map([
    ['leadN', leaderN],
    ['wn1', makeWorkerN('WorkerN1', 'alpha-n.txt', 'v2')],
    ['wn2', makeWorkerN('WorkerN2', 'beta-n.txt', 'v3')]
  ]), () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 3, delegateMaxRounds: 1 }))
  runnerN.attachTeam(() => teamN)
  const leaderTaskN = storeN.create({ title: '单轮预算收尾', prompt: '升级两个文件', workdir: repoN, backend: 'leadN', agentId: 'LN' })
  runnerN.enqueue(leaderTaskN)
  const tN = Date.now()
  while (Date.now() - tN < 90000) {
    const t = storeN.get(leaderTaskN.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 150))
  }
  const finN = storeN.get(leaderTaskN.id)
  assert(finN.status === 'done', `场景 O：领队 done（${finN.status}${finN.error ? ' ' + finN.error : ''}）`)
  const childrenN = storeN.list().filter((t) => t.parentTaskId === leaderTaskN.id)
  assert(childrenN.length === 2, `场景 O：恰好两个子单（A 流式 + B 收编；C 未建单，实际 ${childrenN.length}）`)
  assert(childrenN.every((t) => t.status === 'done'), '场景 O：两个子单全部跑到终态（B 不悬空）')
  assert(!childrenN.some((t) => t.prompt.includes('压缩')), '场景 O：未受理的新标记 C 没有被建单')
  assert(finN.roundsUsed === 1, `场景 O：单轮预算只计一轮（roundsUsed=${finN.roundsUsed}）`)
  assert(sentToLeaderN.length === 2, `场景 O：恰好两轮回灌（首轮报告 + 预算收尾；实际 ${sentToLeaderN.length}）`)
  const tailReportN = sentToLeaderN[1]
  assert(tailReportN.includes('预算收尾') && tailReportN.includes('队员 WorkerN2 的结果'), '场景 O：B 被收编并回灌最后一轮报告')
  assert(tailReportN.includes('委派轮数预算已耗尽') && tailReportN.includes('to="WorkerN1"'), '场景 O：未受理的新标记 C 具名拒单随报告捎带')
  assert(tailReportN.includes('不要再输出派发标记'), '场景 O：收尾指令明确新派单不再受理')
  const ibN = finN.integration?.branch
  assert(!!ibN, `场景 O：集成分支 ${ibN ?? '无'}`)
  assert(execSync(`git show ${ibN}:alpha-n.txt`, { cwd: repoN, encoding: 'utf8' }).includes('v2 by WorkerN1'), '场景 O：首轮 A 的改动照常合入')
  assert(execSync(`git show ${ibN}:beta-n.txt`, { cwd: repoN, encoding: 'utf8' }).includes('v3 by WorkerN2'), '场景 O：收编单 B 的改动合入集成分支（不悬空、不丢弃）')
  const receiptsN = finN.delegateRejections ?? []
  assert(receiptsN.length === 1 && receiptsN[0].deliveredAt && receiptsN[0].reason.includes('委派轮数预算已耗尽'), '场景 O：C 的拒单恰好一条且已送达')
}

// ================= 场景 P：用户打断回执——队员单打断（原因可空）落时间线并回灌领队 =================
{
  // 场景装配：真 git 仓 + 挂起不结束回合的队员后端（等用户打断终结）+ 收到汇报即收尾的领队
  const makeInterruptScene = (label) => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), `delegate-interrupt-${label}-`))
    fs.writeFileSync(path.join(repoDir, 'w.txt'), 'w v1\n')
    execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repoDir })
    const store = new TaskStore(fs.mkdtempSync(path.join(os.tmpdir(), `delegate-interrupt-store-${label}-`)))
    const hangingWorker = {
      id: `wp-${label}`, label: `wp-${label}`,
      async probe() { return { ok: true, detail: '' } },
      async start({ events }) {
        events.onEvent({ ts: Date.now(), kind: 'status', text: '开工，先摸清现场' })
        return { sessionId: `s_wp_${label}`, async send() {}, async stop() {}, async close() {} }
      }
    }
    return { repoDir, store, hangingWorker }
  }
  const interruptLeader = (backendId, reportSink) => ({
    id: backendId, label: backendId,
    async probe() { return { ok: true, detail: '' } },
    async start({ events: rawEvents, turn }) {
      const scoped = scopedCallbacks(rawEvents, turn)
      const events = scoped.events
      setTimeout(() => {
        const text = '<delegate to="InterruptWorker">慢慢改 w.txt</delegate>'
        events.onEvent({ ts: Date.now(), kind: 'final', text })
        events.onTurnEnd({ response: '已派活。', delegationText: text, ok: true })
      }, 20)
      return {
        sessionId: `s_${backendId}`, turnScoped: true,
        async send(content, nextTurn) {
          scoped.setTurn(nextTurn)
          reportSink.push(content)
          setTimeout(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '收到，本轮收尾。' })
            events.onTurnEnd({ response: '收到，本轮收尾。', ok: true })
          }, 20)
        },
        async stop() {}, async close() {}
      }
    }
  })
  const interruptTeam = (leadBackend, workerBackend) => [
    { id: 'LP', name: 'BossP', backend: leadBackend, role: '领队', subordinates: ['WP'] },
    { id: 'WP', name: 'InterruptWorker', backend: workerBackend, role: '工程师' }
  ]
  const waitChildRunning = async (store, parentId) => {
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      const child = store.list().find((t) => t.parentTaskId === parentId && t.status === 'running')
      if (child) return child
      await new Promise((r) => setTimeout(r, 50))
    }
    return null
  }
  const waitLeaderTerminal = async (store, leaderId) => {
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      const t = store.get(leaderId)
      if (t.status === 'done' || t.status === 'failed' || t.status === 'cancelled') return t
      await new Promise((r) => setTimeout(r, 100))
    }
    return store.get(leaderId)
  }
  const reportRound = (reports) => reports.find((c) => c.includes('结果汇报')) ?? ''

  // P① running 子单带原因打断：error 字段 + status 事件落「用户打断：<原因>」，随回灌正文到领队
  {
    const reports = []
    const scene = makeInterruptScene('reason')
    const runner = new TaskRunner(scene.store, new Map([['leadP-reason', interruptLeader('leadP-reason', reports)], ['wp-reason', scene.hangingWorker]]),
      () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2, maxRetryAttempts: 0 }))
    runner.attachTeam(() => interruptTeam('leadP-reason', 'wp-reason'))
    const leaderTask = scene.store.create({ title: '打断回执-带原因', prompt: '改 w.txt', workdir: scene.repoDir, backend: 'leadP-reason', agentId: 'LP' })
    runner.enqueue(leaderTask)
    const child = await waitChildRunning(scene.store, leaderTask.id)
    assert(!!child, '场景 P①：子单进入 running')
    const cancelResult = await runner.cancel(child.id, { reason: '方向偏了，重新派单' })
    assert(cancelResult.ok, `场景 P①：带原因打断成功（${cancelResult.error ?? ''}）`)
    const childAfter = scene.store.get(child.id)
    assert(childAfter.status === 'cancelled', `场景 P①：子单 cancelled（${childAfter.status}）`)
    assert(childAfter.error === '用户打断：方向偏了，重新派单', `场景 P①：error 字段落回执文案（${childAfter.error ?? '无'}）`)
    const childEventLines = scene.store.readEvents(child.id).map((e) => `${e.kind}:${e.text ?? ''}`)
    assert(childEventLines.includes('status:用户打断：方向偏了，重新派单'), `场景 P①：时间线落 status 事件（${JSON.stringify(childEventLines)}）`)
    const finP = await waitLeaderTerminal(scene.store, leaderTask.id)
    assert(finP.status === 'done', `场景 P①：领队收尾 done（${finP.status}${finP.error ? ' ' + finP.error : ''}）`)
    assert(reportRound(reports).includes('状态 cancelled: 用户打断：方向偏了，重新派单'), '场景 P①：回灌正文带打断回执（状态 cancelled 行）')
  }

  // P② 空原因打断：文案「用户打断（未填写原因）」，同样落时间线并回灌
  {
    const reports = []
    const scene = makeInterruptScene('empty')
    const runner = new TaskRunner(scene.store, new Map([['leadP-empty', interruptLeader('leadP-empty', reports)], ['wp-empty', scene.hangingWorker]]),
      () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2, maxRetryAttempts: 0 }))
    runner.attachTeam(() => interruptTeam('leadP-empty', 'wp-empty'))
    const leaderTask = scene.store.create({ title: '打断回执-空原因', prompt: '改 w.txt', workdir: scene.repoDir, backend: 'leadP-empty', agentId: 'LP' })
    runner.enqueue(leaderTask)
    const child = await waitChildRunning(scene.store, leaderTask.id)
    assert(!!child, '场景 P②：子单进入 running')
    const cancelResult = await runner.cancel(child.id, { reason: '' })
    assert(cancelResult.ok, `场景 P②：空原因打断成功（${cancelResult.error ?? ''}）`)
    const childAfter = scene.store.get(child.id)
    assert(childAfter.error === '用户打断（未填写原因）', `场景 P②：error 字段落未填写文案（${childAfter.error ?? '无'}）`)
    const childEventLines = scene.store.readEvents(child.id).map((e) => `${e.kind}:${e.text ?? ''}`)
    assert(childEventLines.includes('status:用户打断（未填写原因）'), `场景 P②：时间线落 status 事件（${JSON.stringify(childEventLines)}）`)
    const finP = await waitLeaderTerminal(scene.store, leaderTask.id)
    assert(finP.status === 'done', `场景 P②：领队收尾 done（${finP.status}${finP.error ? ' ' + finP.error : ''}）`)
    assert(reportRound(reports).includes('状态 cancelled: 用户打断（未填写原因）'), '场景 P②：回灌正文带未填写回执')
  }

  // P③ 领队级联取消子单：系统取消不打标——error 为空、时间线无「用户打断」字样
  {
    const reports = []
    const scene = makeInterruptScene('cascade')
    const runner = new TaskRunner(scene.store, new Map([['leadP-cascade', interruptLeader('leadP-cascade', reports)], ['wp-cascade', scene.hangingWorker]]),
      () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2, maxRetryAttempts: 0 }))
    runner.attachTeam(() => interruptTeam('leadP-cascade', 'wp-cascade'))
    const leaderTask = scene.store.create({ title: '打断回执-级联对照', prompt: '改 w.txt', workdir: scene.repoDir, backend: 'leadP-cascade', agentId: 'LP' })
    runner.enqueue(leaderTask)
    const child = await waitChildRunning(scene.store, leaderTask.id)
    assert(!!child, '场景 P③：子单进入 running')
    const cancelResult = await runner.cancel(leaderTask.id)
    assert(cancelResult.ok, `场景 P③：领队取消成功（${cancelResult.error ?? ''}）`)
    const deadline = Date.now() + 90000
    let childAfter = scene.store.get(child.id)
    while (Date.now() < deadline && childAfter.status !== 'cancelled') {
      await new Promise((r) => setTimeout(r, 50))
      childAfter = scene.store.get(child.id)
    }
    assert(childAfter.status === 'cancelled', `场景 P③：级联取消到子单（${childAfter.status}）`)
    assert(!childAfter.error, `场景 P③：级联取消不写回执 error（${childAfter.error ?? '无'}）`)
    const childEventLines = scene.store.readEvents(child.id).map((e) => `${e.kind}:${e.text ?? ''}`)
    assert(!childEventLines.some((line) => line.includes('用户打断')), `场景 P③：级联取消不误标「用户打断」（${JSON.stringify(childEventLines)}）`)
  }
}

// ================= 场景 Q：失败单提前返回 + 领队改派 + 全部完成后统一回灌与 git 集成 =================
// 场景 K–N 为测看门狗遗留 AGENTDECK_TURN_IDLE_MS=1200 且未恢复；Q–T 的慢队员（1.8–2s）
// 会被它判死，先放宽到 60s（场景 L 同款），四个场景跑完再还原
const prevIdleMs = process.env.AGENTDECK_TURN_IDLE_MS
process.env.AGENTDECK_TURN_IDLE_MS = '60000'
{
  const repoQ = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-q-repo-'))
  fs.writeFileSync(path.join(repoQ, 'q1.txt'), 'q1 v1\n')
  fs.writeFileSync(path.join(repoQ, 'q2.txt'), 'q2 v1\n')
  fs.writeFileSync(path.join(repoQ, 'q3.txt'), 'q3 v1\n')
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repoQ })
  const teamQ = [
    { id: 'LQ', name: 'BossQ', backend: 'leadQ', role: '领队', systemPrompt: '', subordinates: ['WQF', 'WQS', 'WQR'] },
    { id: 'WQF', name: 'FastQ', backend: 'wqf', role: '快队员', systemPrompt: '' },
    { id: 'WQS', name: 'SlowQ', backend: 'wqs', role: '慢队员', systemPrompt: '' },
    { id: 'WQR', name: 'RepairQ', backend: 'wqr', role: '改派队员', systemPrompt: '' }
  ]
  // Keep the slow fixture in flight until the early report is observed, independent of Git latency.
  let releaseSlowQ
  const earlyReportQ = new Promise(resolve => { releaseSlowQ = resolve })
  const earlyFeedbacksQ = []
  const fullFeedbacksQ = []
  let leaderTaskQ = null
  const leaderQ = {
    id: 'leadQ', label: 'leadQ',
    async probe() { return { ok: true, detail: '' } },
    async start({ events: rawEvents, turn }) {
      const scoped = scopedCallbacks(rawEvents, turn)
      const events = scoped.events
      setTimeout(() => {
        const text = '并行派两单。\n<delegate to="FastQ">把 q1.txt 升级到 v2</delegate>\n<delegate to="SlowQ">把 q2.txt 升级到 v2</delegate>'
        events.onEvent({ ts: Date.now(), kind: 'final', text })
        events.onTurnEnd({ response: '已派活。', delegationText: text, ok: true })
      }, 30)
      return {
        sessionId: 's_leadQ', turnScoped: true,
        async send(content, nextTurn) {
          scoped.setTurn(nextTurn)
          setTimeout(() => {
            if (content.includes('部分派单提前失败回报')) {
              earlyFeedbacksQ.push(content)
              releaseSlowQ()
              // 首次回灌时慢单必须仍在途，送达回执只标失败单；防误解文案与在途单名单齐备
              const fastChild = store.list().find((t) => t.parentTaskId === leaderTaskQ.id && t.agentId === 'WQF')
              const slowChild = store.list().find((t) => t.parentTaskId === leaderTaskQ.id && t.agentId === 'WQS')
              assert(!!fastChild && fastChild.status === 'failed', `场景 Q：失败单已终态（实际 ${fastChild?.status ?? '无'}）`)
              assert(!!slowChild && slowChild.status === 'running', `场景 Q：首次回灌时慢单仍在 running（实际 ${slowChild?.status ?? '无'}）`)
              assert(content.includes('切勿误以为本轮已全部结束') && content.includes('尚未汇总的其它派单'), '场景 Q：提前回报带防误解文案与在途单说明')
              assert(content.includes('SlowQ（执行中）'), '场景 Q：在途单名单列出慢单（执行中，无伪单号）')
              assert(content.includes('状态 failed'), '场景 Q：失败单报告随提前回报回灌')
              const visibleQ = workerVisibleSegment(content)
              for (const [name, parse] of sixParsers) {
                assert(parse(visibleQ).length === 0, `场景 Q：提前回报队员可控段过 ${name} 解析器零命中`)
              }
              const text = '收到失败回报，改派修复。<delegate to="RepairQ">改派：把 q3.txt 升级到 v2</delegate>'
              events.onEvent({ ts: Date.now(), kind: 'final', text })
              events.onTurnEnd({ response: '改派 RepairQ。', delegationText: text, ok: true })
              return
            }
            if (content.includes('结果汇报')) {
              fullFeedbacksQ.push(content)
              const text = '全部完成。最终总结：q1/q2/q3 均已升级。'
              events.onEvent({ ts: Date.now(), kind: 'final', text })
              events.onTurnEnd({ response: text, ok: true })
              return
            }
            const text = '继续等待'
            events.onEvent({ ts: Date.now(), kind: 'final', text })
            events.onTurnEnd({ response: text, ok: true })
          }, 30)
          await new Promise((r) => setTimeout(r, 50))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const makeQWorker = (file, ms, fail, waitForReport = false) => ({
    id: 'wq', label: 'wq',
    async probe() { return { ok: true, detail: '' } },
    async start({ workdir, events }) {
      setTimeout(async () => {
        if (waitForReport) {
          const timeout = setTimeout(() => assert(false, '场景 Q：等待提前回报超时'), 30000)
          await earlyReportQ
          clearTimeout(timeout)
        }
        fs.writeFileSync(path.join(workdir, file), `${file} v2\n`)
        if (fail) events.onTurnEnd({ response: `${file} 改完但收尾失败`, ok: false, error: 'boom: fast fail' })
        else events.onTurnEnd({ response: `已升级 ${file}`, ok: true })
      }, ms)
      return { sessionId: 's_wq', async send() {}, async stop() {}, async close() {} }
    }
  })
  const runnerQ = new TaskRunner(store, new Map([
    ['leadQ', leaderQ],
    ['wqf', { ...makeQWorker('q1.txt', 60, true), id: 'wqf', label: 'wqf' }],
    ['wqs', { ...makeQWorker('q2.txt', 2000, false, true), id: 'wqs', label: 'wqs' }],
    ['wqr', { ...makeQWorker('q3.txt', 60, false), id: 'wqr', label: 'wqr' }]
  ]), () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 3, maxRetryAttempts: 0 }))
  runnerQ.attachTeam(() => teamQ)
  leaderTaskQ = store.create({ title: '提前失败改派', prompt: '升级 q1/q2/q3', workdir: repoQ, backend: 'leadQ', agentId: 'LQ' })
  runnerQ.enqueue(leaderTaskQ)
  const tQ = Date.now()
  while (Date.now() - tQ < 90000) {
    const t = store.get(leaderTaskQ.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 150))
  }
  const finQ = store.get(leaderTaskQ.id)
  assert(finQ.status === 'done', `场景 Q：领队 done（${finQ.status}${finQ.error ? ' ' + finQ.error : ''}）`)
  assert(earlyFeedbacksQ.length === 1, `场景 Q：恰好一次提前失败回报（${earlyFeedbacksQ.length}）`)
  assert(fullFeedbacksQ.length === 1, `场景 Q：恰好一次统一完整回灌（${fullFeedbacksQ.length}）`)
  const childrenQ = store.list().filter((t) => t.parentTaskId === leaderTaskQ.id)
  assert(childrenQ.length === 3, `场景 Q：三个子单（快失败/慢/改派；实际 ${childrenQ.length}）`)
  assert(childrenQ.every((c) => ['done', 'failed'].includes(c.status)), '场景 Q：全部子单到达终态')
  // 送达回执：失败单在提前返回时就被标记（早于慢单在统一回灌时的标记）——慢单未被提前误标
  const fastQ = childrenQ.find((c) => c.agentId === 'WQF')
  const slowQ = childrenQ.find((c) => c.agentId === 'WQS')
  const repairQ = childrenQ.find((c) => c.agentId === 'WQR')
  assert(!!fastQ?.delegateDeliveredAt && !!slowQ?.delegateDeliveredAt && !!repairQ?.delegateDeliveredAt
    && fastQ.delegateDeliveredAt < slowQ.delegateDeliveredAt && fastQ.delegateDeliveredAt < repairQ.delegateDeliveredAt,
    '场景 Q：delegateDeliveredAt 先标失败单（提前返回时），慢单/改派单晚于统一回灌（未被误标）')
  // 失败单只在提前回报里回灌一次，完整回灌只含慢单与改派单（单号顺延 #2/#3）
  const fullVisibleQ = workerVisibleSegment(fullFeedbacksQ[0])
  assert(fullVisibleQ.includes('单号 #2') && fullVisibleQ.includes('单号 #3') && !fullVisibleQ.includes('单号 #1'), '场景 Q：完整回灌单号顺延，失败单不重复回灌')
  assert(finQ.roundsUsed === 2, `场景 Q：两轮派发各计一轮（roundsUsed=${finQ.roundsUsed}）`)
  const ibQ = finQ.integration?.branch
  assert(!!ibQ, `场景 Q：集成分支 ${ibQ ?? '无'}`)
  assert(execSync(`git show ${ibQ}:q1.txt`, { cwd: repoQ, encoding: 'utf8' }).includes('q1.txt v2'), '场景 Q：失败单的实际改动合入集成分支')
  assert(execSync(`git show ${ibQ}:q2.txt`, { cwd: repoQ, encoding: 'utf8' }).includes('q2.txt v2'), '场景 Q：慢单改动随统一回灌后合入')
  assert(execSync(`git show ${ibQ}:q3.txt`, { cwd: repoQ, encoding: 'utf8' }).includes('q3.txt v2'), '场景 Q：改派单改动合入集成分支')
}

// ================= 场景 R：失败单提前返回 + 领队不改派（继续等待）→ 不提前退出、完整回灌不扣轮次 =================
{
  const repoR = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-r-repo-'))
  fs.writeFileSync(path.join(repoR, 'r1.txt'), 'r1 v1\n')
  fs.writeFileSync(path.join(repoR, 'r2.txt'), 'r2 v1\n')
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repoR })
  const teamR = [
    { id: 'LR', name: 'BossR', backend: 'leadR', role: '领队', systemPrompt: '', subordinates: ['WRF', 'WRS'] },
    { id: 'WRF', name: 'FastR', backend: 'wrf', role: '快队员', systemPrompt: '' },
    { id: 'WRS', name: 'SlowR', backend: 'wrs', role: '慢队员', systemPrompt: '' }
  ]
  const earlyFeedbacksR = []
  const fullFeedbacksR = []
  let leaderTaskR = null
  const leaderR = {
    id: 'leadR', label: 'leadR',
    async probe() { return { ok: true, detail: '' } },
    async start({ events: rawEvents, turn }) {
      const scoped = scopedCallbacks(rawEvents, turn)
      const events = scoped.events
      setTimeout(() => {
        const text = '并行派两单。\n<delegate to="FastR">把 r1.txt 升级到 v2</delegate>\n<delegate to="SlowR">把 r2.txt 升级到 v2</delegate>'
        events.onEvent({ ts: Date.now(), kind: 'final', text })
        events.onTurnEnd({ response: '已派活。', delegationText: text, ok: true })
      }, 30)
      return {
        sessionId: 's_leadR', turnScoped: true,
        async send(content, nextTurn) {
          scoped.setTurn(nextTurn)
          setTimeout(() => {
            if (content.includes('部分派单提前失败回报')) {
              earlyFeedbacksR.push(content)
              // 不改派：自行记下失败，等待其余在途单完成
              const text = '失败单暂不补派，先自行记录，等待其余派单完成。'
              events.onEvent({ ts: Date.now(), kind: 'final', text })
              events.onTurnEnd({ response: text, ok: true })
              return
            }
            if (content.includes('结果汇报')) {
              fullFeedbacksR.push(content)
              const text = '最终总结：r1 失败已记录，r2 已完成。'
              events.onEvent({ ts: Date.now(), kind: 'final', text })
              events.onTurnEnd({ response: text, ok: true })
              return
            }
            events.onTurnEnd({ response: '继续等待', ok: true })
          }, 30)
          await new Promise((r) => setTimeout(r, 50))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const makeRWorker = (file, ms, fail) => ({
    id: 'wr', label: 'wr',
    async probe() { return { ok: true, detail: '' } },
    async start({ workdir, events }) {
      setTimeout(() => {
        fs.writeFileSync(path.join(workdir, file), `${file} v2\n`)
        if (fail) events.onTurnEnd({ response: `${file} 改完但收尾失败`, ok: false, error: 'boom: fast fail' })
        else events.onTurnEnd({ response: `已升级 ${file}`, ok: true })
      }, ms)
      return { sessionId: 's_wr', async send() {}, async stop() {}, async close() {} }
    }
  })
  const runnerR = new TaskRunner(store, new Map([
    ['leadR', leaderR],
    ['wrf', { ...makeRWorker('r1.txt', 60, true), id: 'wrf', label: 'wrf' }],
    ['wrs', { ...makeRWorker('r2.txt', 1800, false), id: 'wrs', label: 'wrs' }]
  ]), () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2, maxRetryAttempts: 0 }))
  runnerR.attachTeam(() => teamR)
  leaderTaskR = store.create({ title: '提前失败不改派', prompt: '升级 r1/r2', workdir: repoR, backend: 'leadR', agentId: 'LR' })
  runnerR.enqueue(leaderTaskR)
  const tR = Date.now()
  while (Date.now() - tR < 90000) {
    const t = store.get(leaderTaskR.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 150))
  }
  const finR = store.get(leaderTaskR.id)
  assert(finR.status === 'done', `场景 R：领队 done（${finR.status}${finR.error ? ' ' + finR.error : ''}）`)
  assert(earlyFeedbacksR.length === 1, `场景 R：恰好一次提前失败回报（${earlyFeedbacksR.length}）`)
  assert(fullFeedbacksR.length === 1, `场景 R：循环未提前退出，慢单完成后恰好一次完整回灌（${fullFeedbacksR.length}）`)
  assert(finR.roundsUsed === 1, `场景 R：不改派不重复扣轮次（roundsUsed=${finR.roundsUsed}）`)
  const fullVisibleR = workerVisibleSegment(fullFeedbacksR[0])
  assert(fullVisibleR.includes('SlowR') && fullVisibleR.includes('单号 #2'), '场景 R：完整回灌含慢单结果（单号顺延 #2）')
  const ibR = finR.integration?.branch
  assert(!!ibR, `场景 R：集成分支 ${ibR ?? '无'}`)
  assert(execSync(`git show ${ibR}:r1.txt`, { cwd: repoR, encoding: 'utf8' }).includes('r1.txt v2'), '场景 R：失败单改动照常合入')
  assert(execSync(`git show ${ibR}:r2.txt`, { cwd: repoR, encoding: 'utf8' }).includes('r2.txt v2'), '场景 R：慢单改动合入')
}

// ================= 场景 S：无失败（快 done + 慢 done）→ 不提前返回，全部完成后仅 1 次完整回灌 =================
{
  const repoS = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-s-repo-'))
  fs.writeFileSync(path.join(repoS, 's1.txt'), 's1 v1\n')
  fs.writeFileSync(path.join(repoS, 's2.txt'), 's2 v1\n')
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repoS })
  const teamS = [
    { id: 'LS', name: 'BossS', backend: 'leadS', role: '领队', systemPrompt: '', subordinates: ['WSF', 'WSS'] },
    { id: 'WSF', name: 'FastS', backend: 'wsf', role: '快队员', systemPrompt: '' },
    { id: 'WSS', name: 'SlowS', backend: 'wss', role: '慢队员', systemPrompt: '' }
  ]
  const earlyFeedbacksS = []
  const fullFeedbacksS = []
  let leaderTaskS = null
  const leaderS = {
    id: 'leadS', label: 'leadS',
    async probe() { return { ok: true, detail: '' } },
    async start({ events: rawEvents, turn }) {
      const scoped = scopedCallbacks(rawEvents, turn)
      const events = scoped.events
      setTimeout(() => {
        const text = '并行派两单。\n<delegate to="FastS">把 s1.txt 升级到 v2</delegate>\n<delegate to="SlowS">把 s2.txt 升级到 v2</delegate>'
        events.onEvent({ ts: Date.now(), kind: 'final', text })
        events.onTurnEnd({ response: '已派活。', delegationText: text, ok: true })
      }, 30)
      return {
        sessionId: 's_leadS', turnScoped: true,
        async send(content, nextTurn) {
          scoped.setTurn(nextTurn)
          setTimeout(() => {
            if (content.includes('部分派单提前失败回报')) earlyFeedbacksS.push(content)
            if (content.includes('结果汇报')) fullFeedbacksS.push(content)
            const text = '最终总结：s1/s2 均已升级。'
            events.onEvent({ ts: Date.now(), kind: 'final', text })
            events.onTurnEnd({ response: text, ok: true })
          }, 30)
          await new Promise((r) => setTimeout(r, 50))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const makeSWorker = (file, ms) => ({
    id: 'ws', label: 'ws',
    async probe() { return { ok: true, detail: '' } },
    async start({ workdir, events }) {
      setTimeout(() => {
        fs.writeFileSync(path.join(workdir, file), `${file} v2\n`)
        events.onTurnEnd({ response: `已升级 ${file}`, ok: true })
      }, ms)
      return { sessionId: 's_ws', async send() {}, async stop() {}, async close() {} }
    }
  })
  const runnerS = new TaskRunner(store, new Map([
    ['leadS', leaderS],
    ['wsf', { ...makeSWorker('s1.txt', 60), id: 'wsf', label: 'wsf' }],
    ['wss', { ...makeSWorker('s2.txt', 1800), id: 'wss', label: 'wss' }]
  ]), () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2 }))
  runnerS.attachTeam(() => teamS)
  leaderTaskS = store.create({ title: '无失败不提前', prompt: '升级 s1/s2', workdir: repoS, backend: 'leadS', agentId: 'LS' })
  runnerS.enqueue(leaderTaskS)
  const tS = Date.now()
  while (Date.now() - tS < 90000) {
    const t = store.get(leaderTaskS.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 150))
  }
  const finS = store.get(leaderTaskS.id)
  assert(finS.status === 'done', `场景 S：领队 done（${finS.status}${finS.error ? ' ' + finS.error : ''}）`)
  assert(earlyFeedbacksS.length === 0, `场景 S：无失败绝不提前返回（提前回报 ${earlyFeedbacksS.length} 次）`)
  assert(fullFeedbacksS.length === 1, `场景 S：全部完成后仅 1 次完整回灌（实际 ${fullFeedbacksS.length}）`)
  const fullVisibleS = workerVisibleSegment(fullFeedbacksS[0] ?? '')
  assert(fullVisibleS.includes('FastS') && fullVisibleS.includes('SlowS'), '场景 S：完整回灌同时含快单与慢单')
  const ibS = finS.integration?.branch
  assert(!!ibS && execSync(`git show ${ibS}:s1.txt`, { cwd: repoS, encoding: 'utf8' }).includes('s1.txt v2') && execSync(`git show ${ibS}:s2.txt`, { cwd: repoS, encoding: 'utf8' }).includes('s2.txt v2'), '场景 S：两单改动都合入集成分支')
}

// ================= 场景 T：单轮预算下失败单提前返回（提示预算已尽）→ 预算收尾等慢单完成并集成 =================
{
  const repoT = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-t-repo-'))
  fs.writeFileSync(path.join(repoT, 't1.txt'), 't1 v1\n')
  fs.writeFileSync(path.join(repoT, 't2.txt'), 't2 v1\n')
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repoT })
  const teamT = [
    { id: 'LT', name: 'BossT', backend: 'leadT', role: '领队', systemPrompt: '', subordinates: ['WTF', 'WTS'] },
    { id: 'WTF', name: 'FastT', backend: 'wtf', role: '快队员', systemPrompt: '' },
    { id: 'WTS', name: 'SlowT', backend: 'wts', role: '慢队员', systemPrompt: '' }
  ]
  const earlyFeedbacksT = []
  const tailFeedbacksT = []
  let leaderTaskT = null
  const leaderT = {
    id: 'leadT', label: 'leadT',
    async probe() { return { ok: true, detail: '' } },
    async start({ events: rawEvents, turn }) {
      const scoped = scopedCallbacks(rawEvents, turn)
      const events = scoped.events
      setTimeout(() => {
        const text = '并行派两单。\n<delegate to="FastT">把 t1.txt 升级到 v2</delegate>\n<delegate to="SlowT">把 t2.txt 升级到 v2</delegate>'
        events.onEvent({ ts: Date.now(), kind: 'final', text })
        events.onTurnEnd({ response: '已派活。', delegationText: text, ok: true })
      }, 30)
      return {
        sessionId: 's_leadT', turnScoped: true,
        async send(content, nextTurn) {
          scoped.setTurn(nextTurn)
          setTimeout(() => {
            if (content.includes('部分派单提前失败回报')) {
              earlyFeedbacksT.push(content)
              assert(content.includes('委派轮数预算已用完') && content.includes('不要再输出派发标记'), '场景 T：提前回报明确预算已尽、新派单不受理')
              assert(content.includes('请勿现在输出最终任务总结') && content.includes('预算收尾'), '场景 T：提前回报防提前总结并预告预算收尾')
              const text = '预算已尽，失败单自行记录，等待收尾。'
              events.onEvent({ ts: Date.now(), kind: 'final', text })
              events.onTurnEnd({ response: text, ok: true })
              return
            }
            if (content.includes('预算收尾')) {
              tailFeedbacksT.push(content)
              const text = '最终总结：预算收尾完成。'
              events.onEvent({ ts: Date.now(), kind: 'final', text })
              events.onTurnEnd({ response: text, ok: true })
              return
            }
            events.onTurnEnd({ response: '继续等待', ok: true })
          }, 30)
          await new Promise((r) => setTimeout(r, 50))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const makeTWorker = (file, ms, fail) => ({
    id: 'wt', label: 'wt',
    async probe() { return { ok: true, detail: '' } },
    async start({ workdir, events }) {
      setTimeout(() => {
        fs.writeFileSync(path.join(workdir, file), `${file} v2\n`)
        if (fail) events.onTurnEnd({ response: `${file} 改完但收尾失败`, ok: false, error: 'boom: fast fail' })
        else events.onTurnEnd({ response: `已升级 ${file}`, ok: true })
      }, ms)
      return { sessionId: 's_wt', async send() {}, async stop() {}, async close() {} }
    }
  })
  const runnerT = new TaskRunner(store, new Map([
    ['leadT', leaderT],
    ['wtf', { ...makeTWorker('t1.txt', 60, true), id: 'wtf', label: 'wtf' }],
    ['wts', { ...makeTWorker('t2.txt', 1800, false), id: 'wts', label: 'wts' }]
  ]), () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2, maxRetryAttempts: 0, delegateMaxRounds: 1 }))
  runnerT.attachTeam(() => teamT)
  leaderTaskT = store.create({ title: '单轮预算提前失败', prompt: '升级 t1/t2', workdir: repoT, backend: 'leadT', agentId: 'LT' })
  runnerT.enqueue(leaderTaskT)
  const tT = Date.now()
  while (Date.now() - tT < 90000) {
    const t = store.get(leaderTaskT.id)
    if (t.status === 'done' || t.status === 'failed') break
    await new Promise((r) => setTimeout(r, 150))
  }
  const finT = store.get(leaderTaskT.id)
  assert(finT.status === 'done', `场景 T：领队 done（${finT.status}${finT.error ? ' ' + finT.error : ''}）`)
  assert(earlyFeedbacksT.length === 1, `场景 T：恰好一次提前失败回报（${earlyFeedbacksT.length}）`)
  assert(tailFeedbacksT.length === 1, `场景 T：领队回复后进入预算收尾等慢单完成（预算收尾回灌 ${tailFeedbacksT.length} 次）`)
  assert(tailFeedbacksT[0].includes('SlowT') && tailFeedbacksT[0].includes('单号 #2'), '场景 T：预算收尾回灌含慢单结果（单号顺延 #2）')
  assert(finT.roundsUsed === 1, `场景 T：单轮预算只计一轮（roundsUsed=${finT.roundsUsed}）`)
  const ibT = finT.integration?.branch
  assert(!!ibT, `场景 T：集成分支 ${ibT ?? '无'}`)
  assert(execSync(`git show ${ibT}:t1.txt`, { cwd: repoT, encoding: 'utf8' }).includes('t1.txt v2'), '场景 T：失败单改动合入集成分支')
  assert(execSync(`git show ${ibT}:t2.txt`, { cwd: repoT, encoding: 'utf8' }).includes('t2.txt v2'), '场景 T：慢单改动经预算收尾合入集成分支')
}

// ================= 场景 T2：预算收尾等待触顶——仍在跑的收编单不进报告、也不被盖「已送达」 =================
// 现场由统一等待原语引入（触顶不再死等）：收尾确认若按收编清单全量盖戳，仍在跑的 B 会被当成已回灌，
// 它之后的结果永远进不了恢复对账。
{
  const repoT = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-t2-repo-'))
  fs.writeFileSync(path.join(repoT, 't1.txt'), 't1 v1\n')
  fs.writeFileSync(path.join(repoT, 't2.txt'), 't2 v1\n')
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repoT })
  const teamT = [
    { id: 'LT2', name: 'BossT2', backend: 'leadT2', role: '领队', systemPrompt: '', subordinates: ['WTF2', 'WTS2'] },
    { id: 'WTF2', name: 'FastT2', backend: 'wtf2', role: '快队员', systemPrompt: '' },
    { id: 'WTS2', name: 'SlowT2', backend: 'wts2', role: '慢队员', systemPrompt: '' }
  ]
  const tailFeedbacksT = []
  const leaderT = {
    id: 'leadT2', label: 'leadT2',
    async probe() { return { ok: true, detail: '' } },
    async start({ events: rawEvents, turn }) {
      const scoped = scopedCallbacks(rawEvents, turn)
      const events = scoped.events
      setTimeout(() => {
        const text = '并行派两单。\n<delegate to="FastT2">把 t1.txt 升级到 v2</delegate>\n<delegate to="SlowT2">把 t2.txt 升级到 v2</delegate>'
        events.onEvent({ ts: Date.now(), kind: 'final', text })
        events.onTurnEnd({ response: '已派活。', delegationText: text, ok: true })
      }, 30)
      return {
        sessionId: 's_leadT2', turnScoped: true,
        async send(content, nextTurn) {
          scoped.setTurn(nextTurn)
          setTimeout(() => {
            const text = content.includes('预算收尾') ? (tailFeedbacksT.push(content), '最终总结：预算收尾完成。') : '预算已尽，等待收尾。'
            events.onEvent({ ts: Date.now(), kind: 'final', text })
            events.onTurnEnd({ response: text, ok: true })
          }, 30)
          await new Promise((r) => setTimeout(r, 50))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const runnerT = new TaskRunner(store, new Map([
    ['leadT2', leaderT],
    ['wtf2', {
      id: 'wtf2', label: 'wtf2',
      async probe() { return { ok: true, detail: '' } },
      async start({ workdir, events }) {
        setTimeout(() => {
          fs.writeFileSync(path.join(workdir, 't1.txt'), 't1.txt v2\n')
          events.onTurnEnd({ response: 't1.txt 改完但收尾失败', ok: false, error: 'boom: fast fail' })
        }, 60)
        return { sessionId: 's_wtf2', async send() {}, async stop() {}, async close() {} }
      }
    }],
    ['wts2', {
      id: 'wts2', label: 'wts2',
      async probe() { return { ok: true, detail: '' } },
      async start() {
        return { sessionId: 's_wts2', async send() {}, async stop() {}, async close() {} }
      }
    }]
  ]), () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2, maxRetryAttempts: 0, delegateMaxRounds: 1 }))
  runnerT.attachTeam(() => teamT)
  const prevCap = process.env.AGENTDECK_BG_WAIT_CAP_MS
  process.env.AGENTDECK_BG_WAIT_CAP_MS = '600'
  let leaderTaskT
  try {
    leaderTaskT = store.create({ title: '预算收尾等待触顶', prompt: '升级 t1/t2', workdir: repoT, backend: 'leadT2', agentId: 'LT2' })
    runnerT.enqueue(leaderTaskT)
    const tT = Date.now()
    while (Date.now() - tT < 90000) {
      const t = store.get(leaderTaskT.id)
      if (t.status === 'done' || t.status === 'failed') break
      await new Promise((r) => setTimeout(r, 150))
    }
    const finT = store.get(leaderTaskT.id)
    assert(finT.status === 'done', `场景 T2：等待触顶后领队照常收场（${finT.status}${finT.error ? ' ' + finT.error : ''}）`)
    assert(tailFeedbacksT.length === 1 && tailFeedbacksT[0].includes('FastT2'), `场景 T2：预算收尾只回灌已终态的收编单（回灌 ${tailFeedbacksT.length} 次）`)
    // 仍在跑的收编单只出现在途状态行，不出现「### 队员 … 的结果」区块
    assert(!tailFeedbacksT[0].includes('### 队员 SlowT2 的结果') && tailFeedbacksT[0].includes('SlowT2（执行中）'), '场景 T2：仍在跑的收编单只列在途状态行，不进收尾报告')
    const slowT = store.list().find((t) => t.parentTaskId === leaderTaskT.id && t.agentId === 'WTS2')
    assert(!!slowT && slowT.status === 'running', `场景 T2：仍在跑的收编单未被取消（${slowT?.status}）`)
    assert(slowT?.delegateDeliveredAt === undefined, '场景 T2：仍在跑的收编单不被盖「已送达」——结果出来后仍可回灌')
  } finally {
    if (prevCap === undefined) delete process.env.AGENTDECK_BG_WAIT_CAP_MS
    else process.env.AGENTDECK_BG_WAIT_CAP_MS = prevCap
    await runnerT.shutdown?.()
  }
}

// ================= 场景 U（P1-1 回归）：可重试失败（429 退避挂重试定时器）不触发提前失败回报也不提前归池 =================
{
  const prevRetryDelay = process.env.AGENTDECK_RETRY_DELAY_MS
  process.env.AGENTDECK_RETRY_DELAY_MS = '1200'
  try {
    const repoU = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-u-repo-'))
    fs.writeFileSync(path.join(repoU, 'u1.txt'), 'u1 v1\n')
    fs.writeFileSync(path.join(repoU, 'u2.txt'), 'u2 v1\n')
    execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repoU })
    const teamU = [
      { id: 'LU', name: 'BossU', backend: 'leadU', role: '领队', systemPrompt: '', subordinates: ['WUR', 'WUS'] },
      { id: 'WUR', name: 'RetryU', backend: 'wur', role: '限流重试队员', systemPrompt: '' },
      { id: 'WUS', name: 'SlowU', backend: 'wus', role: '慢队员', systemPrompt: '' }
    ]
    const earlyFeedbacksU = []
    const fullFeedbacksU = []
    let retryWorkerCalls = 0
    const leaderU = {
      id: 'leadU', label: 'leadU',
      async probe() { return { ok: true, detail: '' } },
      async start({ events: rawEvents, turn }) {
        const scoped = scopedCallbacks(rawEvents, turn)
        const events = scoped.events
        setTimeout(() => {
          const text = '并行派两单。\n<delegate to="RetryU">把 u1.txt 升级到 v2</delegate>\n<delegate to="SlowU">把 u2.txt 升级到 v2</delegate>'
          events.onEvent({ ts: Date.now(), kind: 'final', text })
          events.onTurnEnd({ response: '已派活。', delegationText: text, ok: true })
        }, 30)
        return {
          sessionId: 's_leadU', turnScoped: true,
          async send(content, nextTurn) {
            scoped.setTurn(nextTurn)
            setTimeout(() => {
              if (content.includes('部分派单提前失败回报')) {
                earlyFeedbacksU.push(content)
                events.onTurnEnd({ response: '收到提前失败', ok: true })
                return
              }
              fullFeedbacksU.push(content)
              const text = '两单均已通过。\n<review of="#1" verdict="pass" note="ok"/>\n<review of="#2" verdict="pass" note="ok"/>'
              events.onEvent({ ts: Date.now(), kind: 'final', text })
              events.onTurnEnd({ response: text, ok: true })
            }, 30)
            await new Promise((r) => setTimeout(r, 50))
          },
          async stop() {}, async close() {}
        }
      }
    }
    const retryWorkerU = {
      id: 'wur', label: 'wur',
      async probe() { return { ok: true, detail: '' } },
      async start({ workdir, events }) {
        retryWorkerCalls++
        const attempt = retryWorkerCalls
        setTimeout(() => {
          if (attempt === 1) {
            // 首次触发可重试 429 限流（1200ms 退避 > 500ms 轮询间隔，必须不触发提前失败与归池）
            events.onTurnEnd({ response: '', ok: false, error: 'HTTP 429 rate limit exceeded' })
          } else {
            fs.writeFileSync(path.join(workdir, 'u1.txt'), 'u1.txt v2\n')
            events.onTurnEnd({ response: '重试成功，已升级 u1.txt', ok: true })
          }
        }, 60)
        return { sessionId: `s_wur_${attempt}`, async send() {}, async stop() {}, async close() {} }
      }
    }
    const slowWorkerU = {
      id: 'wus', label: 'wus',
      async probe() { return { ok: true, detail: '' } },
      async start({ workdir, events }) {
        setTimeout(() => {
          fs.writeFileSync(path.join(workdir, 'u2.txt'), 'u2.txt v2\n')
          events.onTurnEnd({ response: '已升级 u2.txt', ok: true })
        }, 2000)
        return { sessionId: 's_wus', async send() {}, async stop() {}, async close() {} }
      }
    }
    const runnerU = new TaskRunner(store, new Map([
      ['leadU', leaderU],
      ['wur', retryWorkerU],
      ['wus', slowWorkerU]
    ]), () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2, maxRetryAttempts: 2, delegateMaxRounds: 2 }))
    runnerU.attachTeam(() => teamU)
    const leaderTaskU = store.create({ title: '重试不误判提前失败', prompt: '升级 u1/u2', workdir: repoU, backend: 'leadU', agentId: 'LU' })
    runnerU.enqueue(leaderTaskU)
    const tU = Date.now()
    while (Date.now() - tU < 90000) {
      const t = store.get(leaderTaskU.id)
      if (t.status === 'done' || t.status === 'failed') break
      await new Promise((r) => setTimeout(r, 150))
    }
    const finU = store.get(leaderTaskU.id)
    assert(finU.status === 'done', `场景 U：领队 done（${finU.status}${finU.error ? ' ' + finU.error : ''}）`)
    assert(retryWorkerCalls === 2, `场景 U：限流子单自动重试并执行 2 次（实 ${retryWorkerCalls} 次）`)
    assert(earlyFeedbacksU.length === 0, `场景 U：挂重试退避期间绝不提前失败回报（实际提前回报 ${earlyFeedbacksU.length} 次）`)
    assert(fullFeedbacksU.length === 1, `场景 U：重试成功后与慢单统一完整回灌（实际 ${fullFeedbacksU.length} 次）`)
    const ibU = finU.integration?.branch
    assert(!!ibU, `场景 U：集成分支已产出（${ibU ?? '无'}）`)
    assert(execSync(`git show ${ibU}:u1.txt`, { cwd: repoU, encoding: 'utf8' }).includes('u1.txt v2'), '场景 U：重试成功后的 u1.txt 改动完整合入集成分支')
    assert(execSync(`git show ${ibU}:u2.txt`, { cwd: repoU, encoding: 'utf8' }).includes('u2.txt v2'), '场景 U：慢单 u2.txt 改动完整合入集成分支')
  } finally {
    if (prevRetryDelay === undefined) delete process.env.AGENTDECK_RETRY_DELAY_MS
    else process.env.AGENTDECK_RETRY_DELAY_MS = prevRetryDelay
  }
}
if (prevIdleMs === undefined) delete process.env.AGENTDECK_TURN_IDLE_MS
else process.env.AGENTDECK_TURN_IDLE_MS = prevIdleMs

// ================= 场景 V：公共队员按有效名单接受派单与只读调查 =================
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dele-public-'))
  try {
    execSync('git init -q -b main && git -c user.email=t@t -c user.name=t commit -qm init --allow-empty', { cwd: repo })
    const leader = { id: 'LV', name: 'BossV', backend: 'leadV', role: '领队', subordinates: ['WV'] }
    const explicit = { id: 'WV', name: 'ExplicitWorker', backend: 'workerV' }
    const worker = { id: 'PV', name: 'SharedWorker', backend: 'workerV' }
    const membershipRejection = /不是你的队员|不在你的队员名单里/

    const markedLeader = { ...leader, role: '工程师', subordinates: [], isLeader: true }
    for (const [captain, tag, isPublic, label] of [
      [leader, 'delegate', true, '公共派单'],
      [leader, 'delegate', false, '非公共派单'],
      [leader, 'investigate', true, '公共调查'],
      [leader, 'investigate', false, '非公共调查'],
      [markedLeader, 'delegate', true, '显式队长公共派单']
    ]) {
      const workerReport = '已核对任务要求。'
      const feedbacks = []
      const action = `<${tag} to="${worker.name}">核对任务要求</${tag}>`
      const leadBackend = {
        id: captain.backend, label: captain.backend,
        async probe() { return { ok: true, detail: '' } },
        async start({ events: rawEvents, turn }) {
          const scoped = scopedCallbacks(rawEvents, turn)
          const events = scoped.events
          const finish = (text) => {
            events.onEvent({ ts: Date.now(), kind: 'final', text })
            events.onTurnEnd({ response: text, ok: true })
          }
          setTimeout(() => finish(action), 30)
          return {
            sessionId: 's_leadV', turnScoped: true,
            async send(content, nextTurn) {
              feedbacks.push(content)
              scoped.setTurn(nextTurn)
              finish('已汇总本轮结果。')
            },
            async stop() {}, async close() {}
          }
        }
      }
      const workerBackend = {
        id: worker.backend, label: worker.backend,
        async probe() { return { ok: true, detail: '' } },
        async start({ events }) {
          setTimeout(() => events.onTurnEnd({ response: workerReport, ok: true }), 30)
          return { sessionId: 's_workerV', async send() {}, async stop() {}, async close() {} }
        }
      }
      const runner = new TaskRunner(store, new Map([[captain.backend, leadBackend], [worker.backend, workerBackend]]),
        () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 2 }))
      try {
        runner.attachTeam(() => [captain, explicit, { ...worker, isPublic }])
        runner.attachInvestigate(runner.createInvestigateHandler({ pollMs: 10 }))
        const parent = store.create({ title: label, prompt: '核对任务要求', workdir: repo, backend: captain.backend, agentId: captain.id })
        runner.enqueue(parent)
        const deadline = Date.now() + 30_000
        while (!['done', 'failed'].includes(store.get(parent.id).status) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        const finished = store.get(parent.id)
        const timeline = store.readEvents(parent.id).map((event) => event.text ?? '').join('\n')
        const children = store.list().filter((task) => task.parentTaskId === parent.id)
        assert(finished.status === 'done', `场景 V ${label}：领队 done（${finished.status} ${finished.error ?? ''}）`)
        if (isPublic) {
          assert(children.length === 1 && children[0].agentId === worker.id && children[0].status === 'done'
            && Boolean(children[0].investigation) === (tag === 'investigate'), `场景 V ${label}：唯一子单由公共队员完成，类型正确`)
          assert(!membershipRejection.test(timeline) && !timeline.includes('未找到可调查队员'), `场景 V ${label}：时间线无队员资格拒绝记录`)
          if (tag === 'delegate') {
            assert(Boolean(children[0].delegateDeliveredAt) && feedbacks.some((content) => content.includes(workerReport)),
              `场景 V ${label}：队员结果已回灌给队长`)
          }
        } else {
          const rejected = tag === 'delegate' ? membershipRejection.test(timeline) : timeline.includes('未找到可调查队员')
          assert(children.length === 0 && rejected && timeline.includes(worker.name), `场景 V ${label}：具名拒绝且未建子单`)
        }
      } finally {
        await runner.shutdown()
      }
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
}

console.log('\n✅ DELEGATION SCENARIOS SMOKE PASSED (F–V)')
process.exit(0)
