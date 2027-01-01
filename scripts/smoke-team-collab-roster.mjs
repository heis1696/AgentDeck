// 联合攻坚名单：建单准入（assertTeamCollabCaptains）与运行期统一名单（resolveTeamCollabRoster）
// 在四条执行路径（host-context / delegation-context / delegate-session / child-delivery）的行为面。
// 纯函数 + 假 store：真实 esbuild 打包 src，覆盖授权根生效、禁用/共享/缺 MCP、身份歧义、
// 普通任务不变、子单无借调无旁路、末级 worker 不可再派。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-team-collab-roster-'))
let failed = 0
const check = (condition, label) => {
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) failed++
}

try {
  const outfile = path.join(temp, 'bundle.cjs')
  await build({
    stdin: {
      contents: [
        "export { assertTeamCollabCaptains, resolveTeamCollabRoster, teamCollabCaptainAdmissionError } from './src/main/team-collab/roster'",
        "export { resolveChildDelivery } from './src/main/execution/child-delivery'",
        "export { canDelegateFor } from './src/main/runner/turn-completion/delegation-context'",
        "export { deriveWorkspaceKeySync } from './src/shared/team-evolution'"
      ].join('\n'),
      resolveDir: root, loader: 'ts'
    },
    outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], logLevel: 'silent'
  })
  const { assertTeamCollabCaptains, resolveTeamCollabRoster, resolveChildDelivery, canDelegateFor, deriveWorkspaceKeySync }
    = createRequire(import.meta.url)(outfile)

  const canUseMcp = (backend) => backend !== 'nomcp'
  const WS = 'ws-key'
  const baseTeam = () => [
    { id: 'coord', name: '总协调', backend: 'zz', role: '领队', isLeader: true, subordinates: ['w1', 'w2'] },
    { id: 'w1', name: '焊工一', backend: 'zz' },
    { id: 'w2', name: '焊工二', backend: 'yy' },
    { id: 'cap1', name: '船长甲', backend: 'zz', isLeader: true, subordinates: ['c1w1'] },
    { id: 'c1w1', name: '甲组队员', backend: 'kk' },
    { id: 'cap2', name: '船长乙', backend: 'zz', isLeader: true, subordinates: ['c2w1'] },
    { id: 'c2w1', name: '乙组队员', backend: 'kk' }
  ]
  const collab = (captainIds = ['cap1', 'cap2']) => ({
    version: 1, mode: 'manual', captainIds, planVersion: 1, groups: [], reviews: [], intents: [], status: 'active'
  })
  const rootTask = (extra = {}) => ({
    id: 'root', title: 'root', prompt: 'p', workdir: 'C:/repo', backend: 'zcode', agentId: 'coord',
    status: 'running', teamCollab: collab(), ...extra
  })
  const captainTask = (extra = {}) => ({
    id: 'cap1task', title: 'cap1task', prompt: 'p', workdir: 'C:/repo', backend: 'zcode', agentId: 'cap1',
    parentTaskId: 'root', status: 'running',
    teamCollabRef: { rootTaskId: 'root', groupId: 'cap1', planVersion: 1, role: 'captain' }, ...extra
  })
  const workerTask = (extra = {}) => ({
    id: 'w1task', title: 'w1task', prompt: 'p', workdir: 'C:/repo', backend: 'zcode', agentId: 'w1',
    parentTaskId: 'cap1task', status: 'running',
    teamCollabRef: { rootTaskId: 'root', groupId: 'cap1', planVersion: 1, role: 'worker' }, ...extra
  })
  const normalTask = (extra = {}) => ({
    id: 't1', title: 't1', prompt: 'p', workdir: 'C:/repo', backend: 'zcode', agentId: 'coord',
    status: 'running', ...extra
  })
  const expectThrow = (fn, pattern, label) => {
    try {
      fn()
      check(false, `${label}（未抛出）`)
    } catch (err) {
      check(err instanceof Error && pattern.test(err.message), `${label}（实际：${err instanceof Error ? err.message : err}）`)
    }
  }

  console.log('S1 建单准入 assertTeamCollabCaptains')
  expectThrow(() => assertTeamCollabCaptains('coord', [], baseTeam(), undefined, canUseMcp), /至少需要一位协作队长/, '空队长名单拒绝')
  expectThrow(() => assertTeamCollabCaptains('coord', ['cap1', 'cap1'], baseTeam(), undefined, canUseMcp), /重复/, '队长 id 重复拒绝')
  expectThrow(() => assertTeamCollabCaptains('coord', ['coord'], baseTeam(), undefined, canUseMcp), /总协调不能兼任/, '总协调兼任队长拒绝')
  expectThrow(() => assertTeamCollabCaptains('coord', ['ghost'], baseTeam(), undefined, canUseMcp), /不存在/, '不存在的队长拒绝')
  expectThrow(() => assertTeamCollabCaptains('coord', ['ag_triage'], [...baseTeam(), { id: 'ag_triage', name: '分诊师', backend: 'zz', role: '系统', isLeader: true }], undefined, canUseMcp), /系统内置/, '系统 Agent 拒绝')
  expectThrow(() => assertTeamCollabCaptains('coord', ['capOff'], [...baseTeam(), { ...baseTeam()[3], id: 'capOff', name: '船长停', disabled: true }], undefined, canUseMcp), /停用/, '停用队长拒绝')
  expectThrow(() => assertTeamCollabCaptains('coord', ['capShare'], [...baseTeam(), { ...baseTeam()[3], id: 'capShare', name: '船长共', sharedWorkspace: true }], undefined, canUseMcp), /独立 Git 工作树/, '只读共享队长拒绝')
  expectThrow(() => assertTeamCollabCaptains('coord', ['capNomcp'], [...baseTeam(), { ...baseTeam()[3], id: 'capNomcp', name: '船长断', backend: 'nomcp' }], undefined, canUseMcp), /MCP/, 'MCP 不可用队长拒绝')
  expectThrow(() => assertTeamCollabCaptains('coord', ['capWs'], [...baseTeam(), { ...baseTeam()[3], id: 'capWs', name: '船长域', workspaceKeys: ['other-ws'] }], WS, canUseMcp), /工作区/, '工作区不匹配队长拒绝')
  expectThrow(() => assertTeamCollabCaptains('coord', ['capPlain'], [...baseTeam(), { id: 'capPlain', name: '船长素', backend: 'zz' }], undefined, canUseMcp), /队长身份/, '非队长身份拒绝')
  expectThrow(() => assertTeamCollabCaptains('coord', ['capDup1'], [...baseTeam(), { ...baseTeam()[3], id: 'capDup1', name: '焊工一' }], undefined, canUseMcp), /重名/, '队长与总协调队员重名拒绝')
  expectThrow(() => assertTeamCollabCaptains('coord', ['cap1', { ...baseTeam()[3], id: 'capDup2', name: '船长甲' }.id], [...baseTeam(), { ...baseTeam()[3], id: 'capDup2', name: '船长甲' }], undefined, canUseMcp), /重名/, '队长之间重名拒绝')
  const disabledCoord = baseTeam().map((a) => a.id === 'coord' ? { ...a, disabled: true } : a)
  expectThrow(() => assertTeamCollabCaptains('coord', ['cap1'], disabledCoord, undefined, canUseMcp), /总协调无效/, '总协调自身无效拒绝')
  {
    const team = [...baseTeam(), { ...baseTeam()[3], id: 'capWsOk', name: '船长域好', workspaceKeys: [WS] }]
    let threw = ''
    try { assertTeamCollabCaptains('coord', ['cap1', 'cap2', 'capWsOk'], team, WS, canUseMcp) } catch (err) { threw = err.message }
    check(!threw, `合法队长集通过（${threw}）`)
    let threw2 = ''
    try { assertTeamCollabCaptains('coord', ['cap1', 'cap2'], baseTeam(), undefined, canUseMcp) } catch (err) { threw2 = err.message }
    check(!threw2, `全局队长无需工作区绑定（${threw2}）`)
  }

  console.log('S2 运行期统一名单 resolveTeamCollabRoster')
  {
    const roster = resolveTeamCollabRoster({ task: normalTask(), team: baseTeam(), workspaceKey: WS })
    check(roster.role === 'none' && roster.subs === undefined && !roster.blockBorrow && !roster.blockBorrowedTarget, '普通任务返回 none，不接管名单')
    const root = resolveTeamCollabRoster({ task: rootTask(), team: baseTeam(), workspaceKey: WS })
    check(root.role === 'root', '授权根识别为 root')
    check(JSON.stringify(root.subs?.map((a) => a.id)) === JSON.stringify(['w1', 'w2', 'cap1', 'cap2']), `根名单=自有队员+受邀队长（${root.subs?.map((a) => a.id).join(',')}）`)
    check(JSON.stringify(root.captains.map((a) => a.id)) === JSON.stringify(['cap1', 'cap2']), 'captains 仅含有效受邀队长')
    check(root.blockBorrow && root.blockBorrowedTarget, '授权根关闭借调与旁路')
    const captain = resolveTeamCollabRoster({ task: captainTask(), team: baseTeam(), workspaceKey: WS, getRootTask: (id) => id === 'root' ? rootTask() : undefined })
    check(captain.role === 'captain' && JSON.stringify(captain.subs?.map((a) => a.id)) === JSON.stringify(['c1w1']), `队长名单只含自己队员（${captain.subs?.map((a) => a.id).join(',')}）`)
    const selfishCap = baseTeam().map((a) => a.id === 'cap1' ? { ...a, subordinates: ['c1w1', 'cap2', 'coord'] } : a)
    const captain2 = resolveTeamCollabRoster({ task: captainTask(), team: selfishCap, workspaceKey: WS, getRootTask: () => rootTask() })
    check(JSON.stringify(captain2.subs?.map((a) => a.id)) === JSON.stringify(['c1w1']), `队长名单剔除其他队长与总协调（${captain2.subs?.map((a) => a.id).join(',')}）`)
    const worker = resolveTeamCollabRoster({ task: workerTask(), team: baseTeam(), workspaceKey: WS, getRootTask: () => rootTask() })
    check(worker.role === 'worker' && worker.subs?.length === 0 && worker.blockBorrow, 'worker 名单为空且不可借调')
    const orphan = resolveTeamCollabRoster({
      task: workerTask({ teamCollabRef: { rootTaskId: 'ghost', groupId: 'cap1', planVersion: 1, role: 'worker' } }),
      team: baseTeam(), workspaceKey: WS, getRootTask: () => undefined
    })
    check(orphan.role === 'none', '缺根时 ref 不生效')
    const orphanLeader = resolveTeamCollabRoster({
      task: normalTask({ agentId: 'cap1', teamCollabRef: { rootTaskId: 'ghost', groupId: 'cap1', planVersion: 1, role: 'worker' } }),
      team: baseTeam(), workspaceKey: WS, getRootTask: () => undefined
    })
    check(orphanLeader.role === 'none' && orphanLeader.subs === undefined, `缺根不提升权限（返回 none，${orphanLeader.subs === undefined ? '名单交还原逻辑' : '异常接管'}）`)
    const noAuthRoot = resolveTeamCollabRoster({
      task: workerTask(), team: baseTeam(), workspaceKey: WS, getRootTask: (id) => id === 'root' ? { agentId: 'coord' } : undefined
    })
    check(noAuthRoot.role === 'none', '根上无 teamCollab 时协同不生效')
    const mismatch = resolveTeamCollabRoster({
      task: captainTask({ agentId: 'cap2' }), team: baseTeam(), workspaceKey: WS, getRootTask: () => rootTask()
    })
    check(mismatch.role === 'worker' && mismatch.subs?.length === 0, 'captain 身份与 ref 组不符按零名单（最小权限）')
    const droppedTeam = baseTeam().map((a) => a.id === 'cap2' ? { ...a, disabled: true } : a)
    const dropped = resolveTeamCollabRoster({ task: rootTask(), team: droppedTeam, workspaceKey: WS })
    check(!dropped.captainIdSet.has('cap2') && dropped.subs?.every((a) => a.id !== 'cap2'), '运行期停用的队长出名单')
    const overlapTeam = baseTeam().map((a) => a.id === 'coord' ? { ...a, subordinates: ['w1', 'w2', 'cap1'] } : a)
    assertTeamCollabCaptains('coord', ['cap1', 'cap2'], overlapTeam, WS, canUseMcp)
    const overlap = resolveTeamCollabRoster({ task: rootTask(), team: overlapTeam, workspaceKey: WS })
    check(overlap.subs?.filter((a) => a.id === 'cap1').length === 1 && overlap.captainIdSet.has('cap1'), '受邀队长兼任自有队员时只进队长通道、不重复')
  }

  console.log('S3 普通任务派单解析不变 resolveChildDelivery')
  const noExtra = () => []
  {
    const task = normalTask()
    const team = baseTeam()
    const get = () => undefined
    const r1 = resolveChildDelivery(task, { to: '焊工一', prompt: 'x' }, team, noExtra, get)
    check(r1.target?.id === 'w1' && !r1.effectiveBorrow, '按名字命中队员')
    const r2 = resolveChildDelivery(task, { to: 'zz', prompt: 'x' }, team, noExtra, get)
    check(r2.target?.id === 'w1', '普通任务保留后端兜底')
    const tempAgent = { id: 'tmp', name: '临时工', backend: 'zz', temporaryForIssue: true, sourceBorrowId: 'brw1' }
    const r3 = resolveChildDelivery(task, { to: '临时工', prompt: 'x' }, team, () => [tempAgent], get)
    check(r3.target?.id === 'tmp' && r3.effectiveBorrow?.targetAgentId === 'tmp', '临时借调名单与借调元数据不变')
    const r4 = resolveChildDelivery(task, { to: '船长甲', prompt: 'x' }, team, noExtra, get, {
      allowBorrowedTarget: true, borrow: { borrowId: 'b1', parentTaskId: 't1', mode: 'edit', targetAgentId: 'cap1', targetName: '船长甲', grant: 'once' }
    })
    check(r4.target?.id === 'cap1', '普通任务 allowBorrowedTarget 旁路不变')
    const r5 = resolveChildDelivery(task, { to: '陌生人', prompt: 'x' }, team, noExtra, get)
    check(r5.target === undefined, '名单外目标仍拒绝')
  }

  console.log('S4 协同任务派单解析（队长按名字精确区分、关旁路）')
  {
    const team = baseTeam()
    const root = rootTask()
    const get = (id) => id === 'root' ? root : undefined
    const r1 = resolveChildDelivery(root, { to: '船长甲', prompt: 'x' }, team, noExtra, get)
    check(r1.target?.id === 'cap1', '根按名字派到队长（同后端队员存在时仍准确）')
    const r2 = resolveChildDelivery(root, { to: 'zz', prompt: 'x' }, team, noExtra, get)
    check(r2.target?.id === 'w1', `后端兜底跳过队长（${r2.target?.id ?? '无'}）`)
    const r3 = resolveChildDelivery(root, { to: '船长乙', prompt: 'x' }, team, noExtra, get)
    check(r3.target?.id === 'cap2', '第二位队长按名字可达')
    const tempAgent = { id: 'tmp', name: '临时工', backend: 'zz', temporaryForIssue: true, sourceBorrowId: 'brw1' }
    const r4 = resolveChildDelivery(root, { to: '临时工', prompt: 'x' }, team, () => [tempAgent], get)
    check(r4.target === undefined, '协同任务忽略临时借调名单')
    const r5 = resolveChildDelivery(root, { to: '甲组队员', prompt: 'x' }, team, noExtra, get, {
      allowBorrowedTarget: true, borrow: { borrowId: 'b1', parentTaskId: 'root', mode: 'edit', targetAgentId: 'c1w1', targetName: '甲组队员', grant: 'once' }
    })
    check(r5.target === undefined, '协同任务关闭 allowBorrowedTarget 旁路')

    const cap = captainTask()
    const c1 = resolveChildDelivery(cap, { to: '甲组队员', prompt: 'x' }, team, noExtra, get)
    check(c1.target?.id === 'c1w1', '队长可派自己的队员')
    const c2 = resolveChildDelivery(cap, { to: '船长乙', prompt: 'x' }, team, noExtra, get)
    check(c2.target === undefined, '队长不可派其他项目队长')
    const c3 = resolveChildDelivery(cap, { to: '总协调', prompt: 'x' }, team, noExtra, get)
    check(c3.target === undefined, '队长不可派总协调')

    const worker = workerTask()
    const w1r = resolveChildDelivery(worker, { to: '焊工一', prompt: 'x' }, team, noExtra, get)
    check(w1r.target === undefined, '末级 worker 不可派任何人')
  }

  console.log('S5 委派激活判定 canDelegateFor')
  const fakePorts = (tasks) => {
    const byId = new Map(tasks.map((t) => [t.id, t]))
    return {
      store: { get: (id) => byId.get(id), list: () => tasks, matches: () => true },
      team: () => baseTeam(),
      opts: () => ({ autoMergeToBase: false }),
      borrowService: () => null,
      resolveTaskFamilyMeta: () => ({ familyId: 'fam' }),
      delegateLedger: { seenKeyCount: () => 0, hasPendingSpawns: () => false }
    }
  }
  const frameOf = (task) => ({ taskId: task.id, task, isInvestigation: false, isRestrictedHost: false, isMcp: true, claim: { runId: 'r1' } })
  {
    const tasks = [rootTask(), captainTask(), workerTask(), normalTask()]
    check(canDelegateFor(fakePorts(tasks), frameOf(rootTask()), []), '授权根可派单')
    check(!canDelegateFor(fakePorts(tasks), frameOf(workerTask()), []), '末级 worker 不可激活委派')
    check(canDelegateFor(fakePorts(tasks), frameOf(captainTask()), []), '协作队长可激活委派')
    check(canDelegateFor(fakePorts(tasks), frameOf(normalTask({ subordinates: ['w1'] })), []), '普通领队判定不变')
    check(!canDelegateFor(fakePorts(tasks), frameOf(normalTask({ agentId: 'w1' })), []), '普通单兵判定不变')
    const soloCoord = baseTeam().map((a) => a.id === 'coord' ? { ...a, subordinates: undefined } : a)
    const soloPorts = fakePorts([rootTask()])
    soloPorts.team = () => soloCoord
    check(canDelegateFor(soloPorts, frameOf(rootTask()), []), '总协调无自有队员也可经受邀队长激活委派')
    const workerAsLeader = workerTask({ agentId: 'cap1' })
    check(!canDelegateFor(fakePorts([rootTask(), workerAsLeader]), frameOf(workerAsLeader), []), 'worker ref 即使挂在队长名下也不可派')
  }

  console.log(`\n${failed ? `FAIL：${failed} 项未过` : '全部通过'}`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
