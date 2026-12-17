// Run 级回灌仓库与无损落盘兜底（feedback-store.ts）单元冒烟：
// 覆盖统一可读索引、独立派单审核窗口（非派单不清空派单审核窗口）、派单追问旧版可读不可审、
// 编号契约（seq / cns_n_rR / ccl_n_mM_rR / inv_n）、有界 listReadableSummary、
// TurnActionInbox 分类 drain、可写 Git 仓 / 共享只读仓 / 非 Git 目录 / 不可写回退 userData 落盘、
// 以及基于真实 Task ID + __tN 的删单与启动 GC 清理。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-feedback-store')
fs.mkdirSync(bundleDir, { recursive: true })

const bundle = async (source, name) => {
  const outfile = path.join(bundleDir, name)
  await build({
    entryPoints: [path.join(root, source)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['electron'],
    logLevel: 'silent'
  })
  return import(pathToFileURL(outfile).href)
}

const [storeMod, gitMod] = await Promise.all([
  bundle('src/main/execution/feedback-store.ts', 'feedback-store.cjs'),
  bundle('src/main/git.ts', 'git.cjs')
])

let failures = 0
const check = (cond, label, detail) => {
  console.log(`  ${cond ? 'OK' : 'FAIL'} ${label}${!cond && detail ? ` — ${detail}` : ''}`)
  if (!cond) failures++
}

// ================= 1. FeedbackRegistry 编号、混合隔离与追问版本契约 =================
console.log('1. FeedbackRegistry 统一索引、审核窗口隔离与追问旧版本契约：')
{
  const reg = new storeMod.FeedbackRegistry()
  const dlgBatch1 = reg.registerDelegateBatch([
    { seq: 1, childId: 't_child_a', worker: 'CoderA', title: '任务A', status: 'done', fullText: 'A 第一轮全文', reviewable: true, canFollowUp: true },
    { seq: 2, childId: 't_child_b', worker: 'CoderB', title: '任务B', status: 'done', fullText: 'B 第一轮全文', reviewable: true, canFollowUp: true }
  ])
  check(dlgBatch1.length === 2 && dlgBatch1[0].reportId === 'dlg_1' && dlgBatch1[1].reportId === 'dlg_2', '派单批次按 seq 分配 dlg_1 / dlg_2')
  check(reg.getReviewableDelegate(1)?.sourceTaskId === 't_child_a' && reg.getReviewableDelegate(2)?.sourceTaskId === 't_child_b', '派单批次两单均进入审核窗口')

  // 登记咨询 / 会议 / 调查：绝不清空派单审核窗口！
  const cns1r1 = reg.registerConsultReport({
    consultId: 'cns_real_001',
    round: 1,
    sourceTaskId: 't_consult_1',
    title: '架构选型',
    worker: 'Astra大人',
    status: 'done',
    fullText: '首轮咨询完整全文'
  })
  const cns1r2 = reg.registerConsultReport({
    consultId: 'cns_real_001',
    round: 2,
    sourceTaskId: 't_consult_1',
    title: '架构选型',
    worker: 'Astra大人',
    status: 'done',
    fullText: '二轮追问完整全文'
  })
  const cns2r1 = reg.registerConsultReport({
    consultId: 'cns_real_002',
    round: 1,
    sourceTaskId: 't_consult_2',
    title: '安全复核',
    worker: 'SecSpec',
    status: 'done',
    fullText: '安全专员意见'
  })
  const ccl1m1r1 = reg.registerCouncilReport({
    councilId: 'ccl_real_001',
    memberIdx: 1,
    round: 1,
    sourceTaskId: 't_ccl_m1',
    title: '并发隐患',
    worker: '严格红队',
    status: 'done',
    fullText: '红队 R1'
  })
  const ccl1m1r2 = reg.registerCouncilReport({
    councilId: 'ccl_real_001',
    memberIdx: 1,
    round: 2,
    sourceTaskId: 't_ccl_m1',
    title: '并发隐患',
    worker: '严格红队',
    status: 'done',
    fullText: '红队 R2'
  })
  const inv1 = reg.registerInvestigateReport({
    sourceTaskId: 't_inv_1',
    title: '排查锁竞争',
    worker: 'DeepSeek',
    status: 'done',
    fullText: '调查正文'
  })

  check(cns1r1.reportId === 'cns_1_r1' && cns1r2.reportId === 'cns_1_r2' && cns2r1.reportId === 'cns_2_r1', '咨询短别名按 consultId 稳定映射 cns_1_r1 / cns_1_r2 / cns_2_r1')
  check(ccl1m1r1.reportId === 'ccl_1_m1_r1' && ccl1m1r2.reportId === 'ccl_1_m1_r2', '会议短别名按 councilId+成员+轮次映射 ccl_1_m1_r1 / ccl_1_m1_r2')
  check(inv1.reportId === 'inv_1', '只读调查短别名映射 inv_1')
  check(
    reg.getReviewableDelegate(1)?.sourceTaskId === 't_child_a'
    && reg.getReviewableDelegate(2)?.sourceTaskId === 't_child_b'
    && reg.listActiveDelegateReports().length === 2,
    '登记咨询/会议/调查后，既有派单审核窗口与 activeReports 完整保留'
  )

  // 对 t_child_a 追问返工产出 seq=3：旧版 seq=1 仍可读但不可再审，seq=3 可审
  reg.registerDelegateBatch([
    { seq: 3, childId: 't_child_a', worker: 'CoderA', title: '任务A（返工）', status: 'done', fullText: 'A 第二轮返工全文', reviewable: true, canFollowUp: true }
  ])
  check(reg.getBySeq(1)?.fullText === 'A 第一轮全文' && reg.getByReportId('dlg_1')?.fullText === 'A 第一轮全文', '追问后旧版本 #1 仍可通过 seq / dlg_1 读取原文')
  check(reg.getReviewableDelegate(1) === undefined, '追问后旧版本 #1 移出审核窗口（不可再审）')
  check(reg.getReviewableDelegate(3)?.fullText === 'A 第二轮返工全文', '追问新版本 #3 处于可审核状态')

  // 有界 listReadableSummary
  for (let i = 0; i < 60; i++) {
    reg.registerInvestigateReport({ sourceTaskId: `t_inv_extra_${i}`, title: `T${i}`, worker: 'W', status: 'done', fullText: `body ${i}` })
  }
  const bounded = reg.listReadableSummary(40)
  check(bounded.length === 40 && bounded[bounded.length - 1].reportId === 'inv_61', 'listReadableSummary(40) 严格有界并保留最新 40 条')
}

// ================= 2. RunFeedbackState 与 TurnActionInbox 分类 drain =================
console.log('2. RunFeedbackState 与 TurnActionInbox 分类 drain：')
{
  const state = storeMod.createRunFeedbackState('t_parent', 'run_1')
  state.actions.reviews.push({ seq: 1, childId: 't_c1', verdict: 'pass' })
  state.actions.roundNotes.push({ outcome: 'action', reason: 'r1' })
  state.actions.consults.push({ to: 'Astra', prompt: 'ask' })
  state.actions.councils.push('ccl_1')
  state.actions.investigates.push({ to: 'DeepSeek', prompt: 'check' })
  state.actions.handoff = { start: 'auto', brief: 'next' }
  state.actions.relayConclusion = { status: 'all_done', summary: 'ok' }

  const roundFb = storeMod.drainRoundFeedbackInbox(state.actions)
  check(roundFb.reviews.length === 1 && roundFb.roundNotes.length === 1 && state.actions.reviews.length === 0, 'drainRoundFeedbackInbox 取出并清空审核与回合评估')
  check(storeMod.drainConsultInbox(state.actions).length === 1 && state.actions.consults.length === 0, 'drainConsultInbox 清空咨询队列')
  check(storeMod.drainCouncilInbox(state.actions).length === 1 && state.actions.councils.length === 0, 'drainCouncilInbox 清空会议队列')
  check(storeMod.drainInvestigateInbox(state.actions).length === 1 && state.actions.investigates.length === 0, 'drainInvestigateInbox 清空调查队列')
  check(storeMod.drainHandoffInbox(state.actions)?.brief === 'next' && state.actions.handoff === null, 'drainHandoffInbox 消费一次即清')
  check(storeMod.drainRelayConclusionInbox(state.actions)?.status === 'all_done' && state.actions.relayConclusion === null, 'drainRelayConclusionInbox 消费一次即清')

  state.actions.reviews.push({ seq: 2, childId: 't_c2', verdict: 'fail' })
  state.actions.consults.push({ to: 'Astra', prompt: 'ask2' })
  state.actions.relayConclusion = { status: 'paused', summary: 'hold' }
  const allActions = storeMod.drainTurnActionInbox(state.actions)
  check(allActions.reviews.length === 1 && allActions.consults.length === 1 && state.actions.relayConclusion === null, 'drainTurnActionInbox 同步取出并重置收官台账')
}

// ================= 3. 无损落盘（可写 Git / 共享只读 / 非 Git / 写入失败）与 GC =================
console.log('3. 无损落盘（可写 Git / 共享只读 / 非 Git / 写入失败兜底 userData）与真实 Task ID GC：')
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-fb-store-'))
  try {
    const repoDir = path.join(tmpDir, 'git-repo')
    const nonGitDir = path.join(tmpDir, 'plain-dir')
    const fallbackDir = path.join(tmpDir, 'userdata', 'reports')
    fs.mkdirSync(repoDir, { recursive: true })
    fs.mkdirSync(nonGitDir, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repoDir })

    const ports = {
      resolveRepoRoot: (wd) => gitMod.resolveRepositoryRoot(wd),
      writeRepoCopy: (wd, id, md, suffix) => gitMod.writeReportCopy(wd, id, md, suffix),
      relPath: (wd, abs) => gitMod.reportCopyRelPath(wd, abs),
      fallbackReportsDir: fallbackDir
    }

    // 3a. 可写 Git 仓：落 .agentdeck-reports/<realTaskId>.md 与 __t2.md
    const md1 = storeMod.buildFeedbackCopyMarkdown({
      kind: 'consult',
      sourceTaskId: 't_cns_child_1',
      title: '首轮咨询',
      worker: 'Astra',
      status: 'done',
      groupId: 'cns_abc',
      round: 1,
      body: '首轮完整原文_PAYLOAD_R1'
    })
    const md2 = storeMod.buildFeedbackCopyMarkdown({
      kind: 'consult',
      sourceTaskId: 't_cns_child_1',
      title: '二轮咨询',
      worker: 'Astra',
      status: 'done',
      groupId: 'cns_abc',
      round: 2,
      body: '二轮完整原文_PAYLOAD_R2'
    })
    const c1 = await storeMod.persistFeedbackReportCopy(ports, {
      sourceTaskId: 't_cns_child_1',
      workdir: repoDir,
      markdown: md1,
      turnSuffix: storeMod.formatReportTurnSuffix(1)
    })
    const c2 = await storeMod.persistFeedbackReportCopy(ports, {
      sourceTaskId: 't_cns_child_1',
      workdir: repoDir,
      markdown: md2,
      turnSuffix: storeMod.formatReportTurnSuffix(2)
    })
    check(
      c1?.copyLocation === 'repo' && c1.copyAbsPath.endsWith(path.join('.agentdeck-reports', 't_cns_child_1.md'))
      && fs.readFileSync(c1.copyAbsPath, 'utf8').includes('首轮完整原文_PAYLOAD_R1'),
      '可写 Git 仓第 1 轮落盘 .agentdeck-reports/<realTaskId>.md 且内容无损'
    )
    check(
      c2?.copyLocation === 'repo' && c2.copyAbsPath.endsWith(path.join('.agentdeck-reports', 't_cns_child_1__t2.md'))
      && fs.readFileSync(c2.copyAbsPath, 'utf8').includes('二轮完整原文_PAYLOAD_R2'),
      '可写 Git 仓第 2 轮落盘 .agentdeck-reports/<realTaskId>__t2.md 不覆盖第 1 轮'
    )
    // git.ts 既有 deleteReportCopies 可直接按真实 Task ID 同时清理两轮文件
    gitMod.deleteReportCopies([repoDir], ['t_cns_child_1'])
    check(!fs.existsSync(c1.copyAbsPath) && !fs.existsSync(c2.copyAbsPath), 'git.ts deleteReportCopies 按真实 Task ID 同步清掉主文件与 __t2 副本')

    // 3b. 共享只读 Git 仓：绝不写 .agentdeck-reports，改落 userData/reports
    const roCopy = await storeMod.persistFeedbackReportCopy(ports, {
      sourceTaskId: 't_ro_child_1',
      workdir: repoDir,
      readOnlyWorkspace: true,
      markdown: md1,
      turnSuffix: ''
    })
    check(
      roCopy?.copyLocation === 'userdata'
      && roCopy.copyAbsPath.startsWith(fallbackDir)
      && !fs.existsSync(path.join(repoDir, '.agentdeck-reports', 't_ro_child_1.md')),
      '共享只读工作区零触碰用户仓库，自动兜底落盘 userData/reports'
    )

    // 3c. 非 Git 目录：绝不在工作目录建 .agentdeck-reports，改落 userData/reports
    const ngCopy1 = await storeMod.persistFeedbackReportCopy(ports, {
      sourceTaskId: 't_nongit_1',
      workdir: nonGitDir,
      markdown: md1,
      turnSuffix: ''
    })
    const ngCopy2 = await storeMod.persistFeedbackReportCopy(ports, {
      sourceTaskId: 't_nongit_1',
      workdir: nonGitDir,
      markdown: md2,
      turnSuffix: storeMod.formatReportTurnSuffix(2)
    })
    check(
      ngCopy1?.copyLocation === 'userdata'
      && ngCopy2?.copyLocation === 'userdata'
      && !fs.existsSync(path.join(nonGitDir, '.agentdeck-reports')),
      '非 Git 工作区不污染用户目录，两轮均落 userData/reports/<realTaskId>[__t2].md'
    )

    // 3d. 仓库写入失败（模拟只读文件系统权限错误）：自动回退 userData/reports
    const failCopy = await storeMod.persistFeedbackReportCopy({
      ...ports,
      writeRepoCopy: async () => null
    }, {
      sourceTaskId: 't_unwritable_1',
      workdir: repoDir,
      markdown: md1
    })
    check(failCopy?.copyLocation === 'userdata' && fs.existsSync(failCopy.copyAbsPath), '不可写仓库自动回退 userData/reports 落盘')

    // 3e. userData 兜底副本 GC：deleteFallbackReportCopies + sweepFallbackReportCopies
    const removed = storeMod.deleteFallbackReportCopies(fallbackDir, ['t_nongit_1'])
    check(
      removed.length === 2
      && !fs.existsSync(ngCopy1.copyAbsPath)
      && !fs.existsSync(ngCopy2.copyAbsPath)
      && fs.existsSync(roCopy.copyAbsPath),
      'deleteFallbackReportCopies 精确清掉目标任务两轮副本且不误删存活任务'
    )
    const swept = storeMod.sweepFallbackReportCopies(fallbackDir, (id) => id === 't_ro_child_1')
    check(
      swept.removed.includes('t_unwritable_1.md')
      && swept.kept === 1
      && fs.existsSync(roCopy.copyAbsPath)
      && !fs.existsSync(failCopy.copyAbsPath),
      'sweepFallbackReportCopies 启动清扫孤儿副本并保留存活任务副本'
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

if (failures > 0) {
  console.error(`\n[smoke-feedback-store] ${failures} check(s) failed`)
  process.exit(1)
}
console.log('\n[smoke-feedback-store] ALL PASSED')
