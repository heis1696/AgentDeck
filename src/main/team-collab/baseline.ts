// 联合攻坚（阶段 2/4）根任务隔离与基线：原主区固定 repoDir/targetBranch/targetSha →
// 托管分支 agentdeck/task-<root.id> + 独立 worktree → 只回放一次未提交改动生成 B0
// （无改动 B0=targetSha）→ 失效协作运行环境拒绝（代际/分支/归属/B0 祖先）。
// 本模块只做 Git 与任务形态裁决，不触碰 TaskStore；编排与 CAS 落盘归 runner/integration-baseline.ts。
import type { AgentBackend, DelegationTransport } from '../backends/types'
import type { WorktreeBuildMonitorContext } from '../execution/worktree-build-monitor'
import {
  branchExists,
  branchHead,
  createWorktree,
  isBranchAncestor,
  probeCurrentBranch,
  resolveRepositoryRoot,
  sameWorktreePath,
  verifyManagedIntegrationWorktreeSync
} from '../git'
import { replayLeaderBaseline } from '../git/replay'
import type { Task, WorktreeInfo } from '../../shared/types'
import type { TeamCollab, TeamCollabRef } from '../../shared/team-collab'

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** 联合攻坚根的托管隔离分支与 worktree 名（worktree 名不含 agentdeck/ 前缀，建树时统一补）。 */
export function teamCollabBaselineBranch(rootId: string): string {
  return `agentdeck/task-${rootId}`
}

export type TeamCollabRuntimeClassification =
  | { kind: 'non_collab' }
  | { kind: 'root'; collab: TeamCollab }
  | { kind: 'child'; ref: TeamCollabRef; root: Task }
  | { kind: 'reject'; reason: string }

/** 首跑/续聊共用的运行时分型：根 = 需要基线物化/复验；子单 = 只核验隔离树，不另建根；普通 = 原路径。 */
export function classifyTeamCollabRuntime(
  task: Pick<Task, 'teamCollab' | 'teamCollabRef' | 'parentTaskId'>,
  getRootTask: (taskId: string) => Task | undefined
): TeamCollabRuntimeClassification {
  if (task.teamCollab) {
    if (task.parentTaskId || task.teamCollabRef) {
      return { kind: 'reject', reason: '联合攻坚根任务结构异常（同时存在父任务或子单归属标记），拒绝建立隔离基线' }
    }
    return { kind: 'root', collab: task.teamCollab }
  }
  if (task.teamCollabRef) {
    const root = getRootTask(task.teamCollabRef.rootTaskId)
    if (!root || !root.teamCollab) {
      return { kind: 'reject', reason: '未找到有效的联合攻坚根任务，拒绝在无基线环境运行' }
    }
    if (!root.teamCollab.baseline) {
      return { kind: 'reject', reason: '联合攻坚根任务尚未建立隔离基线（B0），子单拒绝先行运行' }
    }
    return { kind: 'child', ref: task.teamCollabRef, root }
  }
  return { kind: 'non_collab' }
}

/** 基线物化的状态闸：异常、不确定、已交付或未决意图禁止错误重跑（重放只允许发生一次）。 */
export function checkRootCollabBaselineEligible(collab: TeamCollab): string | undefined {
  if (collab.version !== 1) return '联合攻坚计划版本标记无效，拒绝建立隔离基线'
  if (collab.status === 'needs_check') return '联合攻坚处于 needs_check（结果不确定），禁止重建隔离基线，请先人工核对'
  if (collab.status === 'delivered') return '联合攻坚已交付（delivered），禁止重建隔离基线'
  if (collab.intents.length) return '联合攻坚存在未决写盘意图（intents 非空），禁止重建隔离基线，请先对账'
  return undefined
}

/** 物化失败时交给调用方的回收指令（只在归属可凭出生凭据核验时给出，绝不误删他人资产）。 */
export interface TeamCollabBaselineCleanup {
  path: string
  ownerTaskId: string
  generationId: string
  branch: string
  /** 分支仅在该 tip 时允许删除（CAS）；回放已推进则不再等于 targetSha，交由调用方按需取舍 */
  expectedTipSha: string
}

export type TeamCollabBaselineMaterializeResult =
  | {
      ok: true
      baseline: NonNullable<TeamCollab['baseline']>
      worktree: WorktreeInfo
      note: string
      replayFiles: number
    }
  | { ok: false; error: string; scenePreserved?: boolean; cleanup?: TeamCollabBaselineCleanup }

const refuse = (error: string): TeamCollabBaselineMaterializeResult => ({ ok: false, error })
const short = (sha: string) => sha.slice(0, 8)

/**
 * 根首跑前的隔离基线物化（只允许在 collab.baseline 缺失时调用一次）：
 * 1. 从原主区固定 repoDir/targetBranch/targetSha（非 Git、无 HEAD、detached、分支探测失败一律具名拒绝）；
 * 2. createWorktree 建 agentdeck/task-<root.id> 托管分支与独立 worktree（ownerTaskId=root.id），
 *    分支或目录已存在时拒绝接管（严禁覆盖已有分支，上一轮失败残留须人工处理）；
 * 3. replayLeaderBaseline 只回放一次原主区未提交改动生成 B0（带出生归属凭据严格核验；
 *    无改动 skipped 时 B0=targetSha）；回放拒绝且现场不可核验时 scenePreserved 保留现场；
 * 4. 回放后复核主区 HEAD/分支仍等于固定值，漂移即视为 B0 与固定目标不一致，拒绝采用。
 * 全程零 stash、零 reset 用户区；主区字节与 index 不变（回放走私有临时 index + cherry-pick 子树）。
 */
export async function materializeTeamCollabBaseline(
  root: Pick<Task, 'id' | 'workdir'>,
  opts: { monitor?: WorktreeBuildMonitorContext } = {}
): Promise<TeamCollabBaselineMaterializeResult> {
  const workdir = root.workdir?.trim()
  if (!workdir) return refuse('联合攻坚根任务未绑定工作目录，无法建立隔离基线')
  const repo = await resolveRepositoryRoot(workdir)
  if (!repo) return refuse(`无法解析原主区 Git 仓库根（${workdir}），拒绝建立联合攻坚隔离基线`)
  const branchProbe = await probeCurrentBranch(workdir)
  if (!branchProbe.ok) return refuse(`无法确认原主区当前分支（${branchProbe.reason}），拒绝建立联合攻坚隔离基线`)
  if (!branchProbe.branch || branchProbe.branch === 'HEAD') {
    return refuse('原主区处于 detached HEAD，没有可固定的目标分支，拒绝建立联合攻坚隔离基线')
  }
  const targetBranch = branchProbe.branch
  const headSha = await branchHead(workdir, 'HEAD')
  const branchTipSha = await branchHead(repo, `refs/heads/${targetBranch}`)
  if (!oid.test(headSha) || headSha !== branchTipSha) {
    return refuse(`原主区分支 ${targetBranch} 与 HEAD 不一致（探测期间发生变化或非分支检出），拒绝建立联合攻坚隔离基线`)
  }
  const targetSha = headSha
  const branch = teamCollabBaselineBranch(root.id)
  if (await branchExists(repo, branch)) {
    return refuse(`联合攻坚托管分支已存在（${branch}），禁止覆盖已有分支；上一轮基线建立未完成且现场不确定，请人工核对后处理`)
  }
  let buildFailure = ''
  const created = await createWorktree(repo, `task-${root.id}`, targetBranch, root.id, (message) => {
    buildFailure = message
  }, { monitor: opts.monitor })
  const generationId = created?.metadata.generationId
  if (!created || !generationId) {
    return refuse(`联合攻坚隔离工作树建立失败：${buildFailure || '原因未知'}，拒绝在原主区继续执行`)
  }
  const meta = created.metadata
  const replay = await replayLeaderBaseline(workdir, created.path, targetSha, undefined, {
    expectedWorktree: { repoDir: repo, branch, generationId, ownerTaskId: root.id }
  })
  if (replay.status === 'refused') {
    const error = `联合攻坚基线 B0 回放失败：${replay.reason}`
    if (replay.scenePreserved) return { ok: false, error, scenePreserved: true }
    return {
      ok: false,
      error,
      cleanup: { path: created.path, ownerTaskId: root.id, generationId, branch, expectedTipSha: targetSha }
    }
  }
  // 固定目标复核：B0 必须对应物化起点冻结的 targetSha；期间主区提交/切分支即视为不确定，拒绝采用
  const headAfter = await branchHead(workdir, 'HEAD')
  const branchProbeAfter = await probeCurrentBranch(workdir)
  const frozenTip = await branchHead(repo, `refs/heads/${targetBranch}`)
  if (!branchProbeAfter.ok || branchProbeAfter.branch !== targetBranch || headAfter !== targetSha || frozenTip !== targetSha) {
    return {
      ok: false,
      error: `基线建立期间原主区 ${targetBranch} 的 HEAD 或分支发生变化（固定 ${short(targetSha)}，当前 ${short(headAfter || '')}），B0 与固定目标不一致，拒绝采用并保留现场待人工核对`,
      scenePreserved: true
    }
  }
  const b0 = replay.status === 'applied' ? replay.commitSha : targetSha
  const worktree: WorktreeInfo = replay.status === 'applied'
    ? { ...meta, baseSha: b0, replay: { commitSha: b0, files: replay.files, at: Date.now() } }
    : { ...meta }
  return {
    ok: true,
    baseline: { repoDir: repo, targetBranch, targetSha, replayBaseSha: b0 },
    worktree,
    note: replay.status === 'applied'
      ? `联合攻坚隔离基线就绪：托管分支 ${branch}（B0=${short(b0)}，回放原主区未提交改动 ${replay.files} 文件）`
      : `联合攻坚隔离基线就绪：托管分支 ${branch}（B0=${short(b0)}，原主区无未提交改动）`,
    replayFiles: replay.status === 'applied' ? replay.files : 0
  }
}

const no = (reason: string) => ({ ok: false as const, reason })

/**
 * 根重进（追问/重试/重开）的基线复验：只验证、绝不重复回放、绝不退回主区。
 * 核对代际（sidecar+generation 文件）、托管分支、归属与 B0 祖先；工作目录必须仍在隔离树内。
 */
export async function verifyTeamCollabRootBaseline(
  root: Pick<Task, 'id' | 'workdir' | 'worktree' | 'teamCollab'>
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseline = root.teamCollab?.baseline
  if (!root.teamCollab || !baseline) return no('联合攻坚基线记录缺失，拒绝在不确定环境运行')
  const wt = root.worktree
  if (!wt) return no('联合攻坚根任务缺少隔离工作树登记，拒绝回退主区运行')
  const branch = teamCollabBaselineBranch(root.id)
  if (wt.ownerTaskId !== root.id) return no(`联合攻坚隔离工作树归属异常（登记 owner=${wt.ownerTaskId}，期望 ${root.id}），拒绝运行`)
  if (wt.branch !== branch) return no(`联合攻坚托管分支异常（当前 ${wt.branch}，期望 ${branch}），拒绝错误重跑`)
  if (!sameWorktreePath(wt.repoDir, baseline.repoDir)) return no('联合攻坚基线仓库与工作树登记仓库不一致，拒绝运行')
  if (!sameWorktreePath(root.workdir, wt.path)) return no('联合攻坚根任务工作目录已不在隔离工作树内，禁止退回主区运行')
  if (!verifyManagedIntegrationWorktreeSync(wt)) return no('联合攻坚隔离工作树归属、代际或检出分支已变化，拒绝错误重跑')
  const head = await branchHead(wt.path, 'HEAD')
  if (!oid.test(head)) return no('联合攻坚隔离工作树无法确认当前 HEAD，拒绝运行')
  if (head !== await branchHead(baseline.repoDir, `refs/heads/${branch}`)) {
    return no('联合攻坚托管分支 tip 与工作树 HEAD 不一致（分支被并发移动），拒绝错误重跑')
  }
  if (!oid.test(baseline.replayBaseSha) || !await isBranchAncestor(wt.path, baseline.replayBaseSha, head)) {
    return no(`联合攻坚托管分支不再包含基线 B0（${short(baseline.replayBaseSha)}）祖先，拒绝运行`)
  }
  return { ok: true }
}

/**
 * 联合攻坚子单（task.teamCollabRef，含队长与 worker）运行环境守卫：
 * 只能运行在自己名下（属主与代际匹配）的隔离树内，基线必须含根 B0 祖先；缺一即拒绝，绝不另建根。
 */
export async function verifyTeamCollabChildRuntime(
  child: Pick<Task, 'id' | 'workdir' | 'worktree'>,
  root: Pick<Task, 'teamCollab'>
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseline = root.teamCollab?.baseline
  if (!baseline) return no('联合攻坚根任务基线缺失，拒绝子单运行')
  const wt = child.worktree
  if (!wt || wt.ownerTaskId !== child.id) return no('联合攻坚子单必须运行在自己名下的隔离 worktree，拒绝共享工作区或主区运行')
  if (!sameWorktreePath(child.workdir, wt.path)) return no('联合攻坚子单工作目录与隔离 worktree 登记不一致，拒绝运行')
  if (!verifyManagedIntegrationWorktreeSync(wt)) return no('联合攻坚子单隔离 worktree 归属、代际或检出状态已变化，拒绝运行')
  if (!sameWorktreePath(wt.repoDir, baseline.repoDir)) return no('联合攻坚子单 worktree 所属仓库与根基线仓库不一致，拒绝运行')
  if (!oid.test(wt.baseSha) || !await isBranchAncestor(child.workdir, baseline.replayBaseSha, wt.baseSha)) {
    return no(`联合攻坚子单基线不含根 B0（${short(baseline.replayBaseSha)}）祖先，拒绝在未派生的树上运行`)
  }
  return { ok: true }
}

export type TeamCollabPrincipalKind = 'root' | 'captain'

/** 联合攻坚「真实协作主体」：根（总协调）与协作队长；worker 子单与普通任务不适用通道闸。 */
export function teamCollabPrincipalKind(
  task: Pick<Task, 'teamCollab' | 'teamCollabRef'> | undefined
): TeamCollabPrincipalKind | undefined {
  if (!task) return undefined
  if (task.teamCollab) return 'root'
  if (task.teamCollabRef?.role === 'captain') return 'captain'
  return undefined
}

/**
 * 首跑/续聊启动通道硬闸：真实协作 root 与 captain 必须使用可跨重启续聊的后端、
 * 实际 transport=mcp 且端点有效（端点由调用方在 prepareMcpEndpoint 后另行校验），
 * 不许静默回退 prompt 协议。返回 undefined = 放行。
 */
export function teamCollabLaunchChannelRejection(
  principal: TeamCollabPrincipalKind | undefined,
  backend: Pick<AgentBackend, 'id' | 'supportsResume'>,
  transport: DelegationTransport
): string | undefined {
  if (!principal) return undefined
  const label = principal === 'root' ? '联合攻坚总协调' : '联合攻坚协作队长'
  if (!backend.supportsResume) return `${label}必须使用支持跨重启续聊的后端（当前 ${backend.id} 不支持续聊），拒绝启动`
  if (transport !== 'mcp') return `${label}必须以 MCP 委派通道运行（当前实际 transport=${transport}），禁止静默回退 prompt 协议`
  return undefined
}
