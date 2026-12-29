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

// ================= 4. TaskFeedbackArchive 跨 Run 读取、单调防碰撞、跨任务隔离与版本淘汰 =================
console.log('4. TaskFeedbackArchive 跨 Run 读取、防碰撞、防旧版与有界淘汰：')
{
  check(storeMod.TASK_FEEDBACK_ARCHIVE_CAP === 200, 'TASK_FEEDBACK_ARCHIVE_CAP 默认上限为 200')
  const archiveA = new storeMod.TaskFeedbackArchive('task_A')
  const archiveB = new storeMod.TaskFeedbackArchive('task_B')

  // Run 1：登记 4 类非派单报告 + 1 个派单报告
  const run1 = storeMod.createRunFeedbackState('task_A', 'run_1', 0, archiveA)
  run1.registry.registerDelegateBatch([
    { seq: 1, childId: 't_dlg_r1', worker: 'Coder', title: '派单1', status: 'done', fullText: 'RUN1_DELEGATE', reviewable: true }
  ])
  const r1Ccl = run1.registry.registerCouncilReport({
    councilId: 'ccl_real_1',
    memberIdx: 1,
    round: 1,
    sourceTaskId: 't_ccl_1_m1',
    title: '红队审视',
    worker: '红队',
    status: 'done',
    fullText: 'RUN1_COUNCIL_M1_R1'
  })
  run1.registry.updateCopyInfo(r1Ccl.reportId, {
    copyPath: '.agentdeck-reports/t_ccl_1_m1.md',
    copyAbsPath: path.join(os.tmpdir(), 'agentdeck-fb-archive', '.agentdeck-reports', 't_ccl_1_m1.md'),
    copyLocation: 'repo'
  })
  run1.registry.registerConsultReport({
    consultId: 'cns_real_1',
    round: 1,
    sourceTaskId: 't_cns_1',
    title: '架构咨询',
    worker: 'Astra',
    status: 'done',
    fullText: 'RUN1_CONSULT_1_R1'
  })
  run1.registry.registerInvestigateReport({
    sourceTaskId: 't_inv_1',
    sourceRunId: 'run_inv_1',
    title: '调查1',
    worker: 'W1',
    status: 'done',
    fullText: 'RUN1_INV_1'
  })
  run1.registry.registerBorrowReport({
    borrowId: 'brw_real_1',
    sourceTaskId: 't_brw_1',
    sourceRunId: 'run_brw_1',
    title: '借调1',
    worker: 'Guest',
    status: 'done',
    fullText: 'RUN1_BRW_1'
  })

  // Run 2：新建 RunFeedbackState 挂载同一 archiveA
  const run2 = storeMod.createRunFeedbackState('task_A', 'run_2', 0, archiveA)
  check(
    run2.registry.getByReportId('ccl_1_m1_r1')?.fullText === 'RUN1_COUNCIL_M1_R1'
    && run2.registry.getByReportId('ccl_1_m1_r1')?.copyPath === '.agentdeck-reports/t_ccl_1_m1.md'
    && run2.registry.getByReportId('cns_1_r1')?.fullText === 'RUN1_CONSULT_1_R1'
    && run2.registry.getByReportId('inv_1')?.fullText === 'RUN1_INV_1'
    && run2.registry.getByReportId('brw_1')?.fullText === 'RUN1_BRW_1',
    'Run 2 跨 Run 读取 Run 1 全部四类非派单报告及 updateCopyInfo 补写路径'
  )
  check(
    run2.registry.getBySeq(1) === undefined
    && run2.registry.getByReportId('dlg_1') === undefined
    && run2.registry.getReviewableDelegate(1) === undefined
    && run2.registry.listActiveDelegateReports().length === 0,
    'Run 1 派单报告、审核窗口与 #seq 严格按 Run 隔离，不进 archive 也不泄漏到 Run 2'
  )

  // Run 2 新开会议 / 续旧咨询 / 新咨询 / 新调查 / 新借调 / 新派单：编号单调递增防碰撞
  const r2Ccl = run2.registry.registerCouncilReport({
    councilId: 'ccl_real_2',
    memberIdx: 1,
    round: 1,
    sourceTaskId: 't_ccl_2_m1',
    title: '二场会议',
    worker: '红队',
    status: 'done',
    fullText: 'RUN2_COUNCIL_2_M1_R1'
  })
  const r2CnsCont = run2.registry.registerConsultReport({
    consultId: 'cns_real_1',
    round: 2,
    sourceTaskId: 't_cns_1',
    title: '续聊旧咨询',
    worker: 'Astra',
    status: 'done',
    fullText: 'RUN2_CONSULT_1_R2'
  })
  const r2CnsNew = run2.registry.registerConsultReport({
    consultId: 'cns_real_2',
    round: 1,
    sourceTaskId: 't_cns_2',
    title: '新咨询',
    worker: 'Sec',
    status: 'done',
    fullText: 'RUN2_CONSULT_2_R1'
  })
  const r2Inv = run2.registry.registerInvestigateReport({
    sourceTaskId: 't_inv_2',
    sourceRunId: 'run_inv_2',
    title: '调查2',
    worker: 'W1',
    status: 'done',
    fullText: 'RUN2_INV_2'
  })
  const r2Brw = run2.registry.registerBorrowReport({
    borrowId: 'brw_real_2',
    sourceTaskId: 't_brw_2',
    sourceRunId: 'run_brw_2',
    title: '借调2',
    worker: 'Guest2',
    status: 'done',
    fullText: 'RUN2_BRW_2'
  })
  run2.registry.registerDelegateBatch([
    { seq: 1, childId: 't_dlg_r2', worker: 'Coder', title: 'Run2派单1', status: 'done', fullText: 'RUN2_DELEGATE', reviewable: true }
  ])
  check(
    r2Ccl.reportId === 'ccl_2_m1_r1'
    && run2.registry.getByReportId('ccl_1_m1_r1')?.fullText === 'RUN1_COUNCIL_M1_R1'
    && r2CnsCont.reportId === 'cns_1_r2'
    && r2CnsNew.reportId === 'cns_2_r1'
    && r2Inv.reportId === 'inv_2'
    && r2Brw.reportId === 'brw_2',
    'Run 2 单调编号防碰撞：ccl_2_m1_r1 不覆盖 ccl_1_m1_r1、续聊 cns_1_r2、新开 cns_2_r1 / inv_2 / brw_2'
  )
  const summary2 = run2.registry.listReadableSummary(50)
  check(
    run2.registry.size() === 10
    && summary2.length === 10
    && summary2.find((s) => s.reportId === 'dlg_1')?.reviewable === true
    && summary2.filter((s) => s.reportId !== 'dlg_1').every((s) => s.reviewable === false),
    'size() 返回去重后总条数(10)，listReadableSummary 合并 archive 与本地派单且仅本 Run 派单 reviewable=true'
  )

  // 跨任务严格隔离
  const taskB = storeMod.createRunFeedbackState('task_B', 'run_b1', 0, archiveB)
  check(
    taskB.registry.getByReportId('ccl_1_m1_r1') === undefined
    && taskB.registry.getByReportId('cns_1_r1') === undefined
    && taskB.registry.getCopyHint('ccl_1_m1_r1') === null
    && taskB.registry.size() === 0,
    '不同任务 Task B 的档案完全隔离，读不到 Task A 任何报告或副本线索'
  )

  // 同 sourceTaskId 幂等更新 vs 新 sourceRunId 淘汰旧版防指向旧报告
  const verArchive = new storeMod.TaskFeedbackArchive('task_ver')
  const invA = verArchive.registerInvestigateReport({
    sourceTaskId: 't_sub_inv',
    sourceRunId: 'sr_1',
    title: '调查',
    worker: 'W',
    status: 'done',
    fullText: 'INV_OLD_V1',
    copyPath: '.agentdeck-reports/t_sub_inv.md'
  })
  const invIdem = verArchive.registerInvestigateReport({
    sourceTaskId: 't_sub_inv',
    sourceRunId: 'sr_1',
    title: '调查',
    worker: 'W',
    status: 'done',
    fullText: 'INV_OLD_V1_UPDATED'
  })
  check(
    invA.reportId === 'inv_1' && invIdem.reportId === 'inv_1'
    && verArchive.getByReportId('inv_1')?.fullText === 'INV_OLD_V1_UPDATED'
    && verArchive.getByReportId('inv_1')?.copyPath === '.agentdeck-reports/t_sub_inv.md',
    '调查同 sourceTaskId + 同 sourceRunId 幂等就地更新同一 reportId 且保留 copyPath'
  )
  const invRerun = verArchive.registerInvestigateReport({
    sourceTaskId: 't_sub_inv',
    sourceRunId: 'sr_2',
    title: '调查',
    worker: 'W',
    status: 'done',
    fullText: 'INV_NEW_V2'
  })
  check(
    invRerun.reportId === 'inv_2'
    && verArchive.getByReportId('inv_1') === undefined
    && verArchive.getCopyHint('inv_1')?.copyPath === '.agentdeck-reports/t_sub_inv.md'
    && verArchive.getByReportId('inv_2')?.fullText === 'INV_NEW_V2',
    '调查同 sourceTaskId + 新 sourceRunId 淘汰旧版 inv_1（保留副本路径线索）并分配新号 inv_2'
  )
  const brwA = verArchive.registerBorrowReport({
    borrowId: 'b1',
    sourceTaskId: 't_sub_brw',
    sourceRunId: 'br_1',
    title: '借调',
    worker: 'B',
    status: 'done',
    fullText: 'BRW_V1',
    copyPath: '.agentdeck-reports/t_sub_brw.md'
  })
  const brwRerun = verArchive.registerBorrowReport({
    borrowId: 'b1',
    sourceTaskId: 't_sub_brw',
    sourceRunId: 'br_2',
    title: '借调',
    worker: 'B',
    status: 'done',
    fullText: 'BRW_V2'
  })
  check(
    brwA.reportId === 'brw_1' && brwRerun.reportId === 'brw_2'
    && verArchive.getByReportId('brw_1') === undefined
    && verArchive.getCopyHint('brw_1')?.copyPath === '.agentdeck-reports/t_sub_brw.md',
    '借调同 sourceTaskId + 新 sourceRunId 淘汰旧版 brw_1（保留副本线索）并分配新号 brw_2'
  )

  // 同 (councilId, memberIdx, round) / (consultId, round) 就地覆盖最新版本
  verArchive.registerCouncilReport({
    councilId: 'c_same', memberIdx: 1, round: 1, sourceTaskId: 'tm1', title: 't', worker: 'm', status: 'done', fullText: 'CCL_V1'
  })
  verArchive.registerCouncilReport({
    councilId: 'c_same', memberIdx: 1, round: 1, sourceTaskId: 'tm1', title: 't', worker: 'm', status: 'done', fullText: 'CCL_V2'
  })
  check(verArchive.getByReportId('ccl_1_m1_r1')?.fullText === 'CCL_V2', '同 (councilId, memberIdx, round) 就地覆盖更新')

  // 超上限 FIFO 淘汰 + evictedCopyHints 有界保留副本路径
  const capped = new storeMod.TaskFeedbackArchive('task_cap', 3)
  for (let i = 1; i <= 4; i++) {
    capped.registerInvestigateReport({
      sourceTaskId: `t_cap_${i}`,
      sourceRunId: `r_${i}`,
      title: `C${i}`,
      worker: 'W',
      status: 'done',
      fullText: `BODY_${i}`,
      copyPath: `.agentdeck-reports/t_cap_${i}.md`
    })
  }
  check(
    capped.size() === 3
    && capped.getByReportId('inv_1') === undefined
    && capped.getCopyHint('inv_1')?.copyPath === '.agentdeck-reports/t_cap_1.md'
    && capped.getByReportId('inv_4')?.fullText === 'BODY_4',
    '超 maxReports(3) FIFO 淘汰最早 inv_1，且 getCopyHint 仍精确返回其副本路径'
  )
  for (let i = 5; i <= 8; i++) {
    capped.registerInvestigateReport({
      sourceTaskId: `t_cap_${i}`,
      sourceRunId: `r_${i}`,
      title: `C${i}`,
      worker: 'W',
      status: 'done',
      fullText: `BODY_${i}`,
      copyPath: `.agentdeck-reports/t_cap_${i}.md`
    })
  }
  check(
    capped.getCopyHint('inv_1') === null && capped.getCopyHint('inv_5')?.copyPath === '.agentdeck-reports/t_cap_5.md',
    'evictedCopyHints 同样按 maxReports 有界淘汰最旧线索（保留最新 3 条）'
  )
  capped.clear()
  check(capped.size() === 0 && capped.getCopyHint('inv_5') === null, 'TaskFeedbackArchive.clear 清空档案与淘汰线索')
}

if (failures > 0) {
  console.error(`\n[smoke-feedback-store] ${failures} check(s) failed`)
  process.exit(1)
}
console.log('\n[smoke-feedback-store] ALL PASSED')
