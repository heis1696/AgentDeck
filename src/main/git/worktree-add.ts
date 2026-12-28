// 建树的公共保障：add 残尸检查、经归属核验的回滚，以及监测器预检裁决。
import fs from 'node:fs'
import path from 'node:path'
import type {
  WorktreeBuildController,
  WorktreeBuildMonitorContext,
  WorktreeBuildAbortDecision
} from '../execution/worktree-build-monitor'
import { branchExists, branchHead } from './repo'
import { verifyWorktreeGeneration } from './worktree-metadata'
// 变异测试（smoke-monitor-invariants）注入的旧实现会引用 deleteBranch，需在本文件作用域内。
import { removeWorktreeDir, deleteBranch, deleteBranchAtExpectedSha } from './worktree-remove'

/** Residue inventory observed after a failed worktree add. */
interface WorktreeAddResidueResult {
  directoryRemoved: boolean
  registrationPruned: boolean
  branchDeleted: boolean
  /** 部分失败残留清单（含残留分支名）：随拒单文案/时间线落盘，不静默 */
  residue: string[]
}

/** Failed-add residue inventory: failure alone does not prove ownership.
 *  Potential directory, registration, and branch residues are inspected only.
 *  "branch already exists"这类秒败里既存分支/目录是外部资产，删了会夷平别人现场、
 *  还会让内置重试意外成功改变派单语义）。全部 best-effort，失败不掩盖主失败原因，
 *  但不再静默——失败步骤进 residue 供时间线/拒单文案可见。 */
export function pathEntryExists(candidate: string): boolean {
  try { fs.lstatSync(candidate); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT' }
}

export async function inspectWorktreeAddResidue(repoDir: string, gitDir: string, wtPath: string, branch: string, includeBranch: boolean, includeDirectory = true): Promise<WorktreeAddResidueResult> {
  const residue: string[] = []
  // Failed add has no durable ownership proof; retain every possible residue.
  let directoryRemoved = true
  if (includeDirectory) {
    directoryRemoved = !pathEntryExists(wtPath)
    if (!directoryRemoved) residue.push(`目录 ${wtPath}（留待启动清扫兜底）`)
  }
  const registrationPath = path.join(gitDir, 'worktrees', path.basename(wtPath))
  const registrationPruned = !pathEntryExists(registrationPath)
  if (!registrationPruned) residue.push(`git 注册 ${registrationPath}`)
  let branchDeleted = true
  if (includeBranch && (await branchExists(repoDir, branch))) {
    branchDeleted = false
    residue.push(`分支 ${branch}`)
  }
  return { directoryRemoved, registrationPruned, branchDeleted, residue }
}

export async function safeVerifiedWorktreeRollback(opts: {
  repoDir: string
  root: string
  gitDir: string
  wtPath: string
  branch: string
  generationId?: string
  unwrittenCode?: 'no-admin-dir' | 'already-exists' | 'io-error'
  allowBranchDelete: boolean
  expectedBranchTipSha?: string
  treeKillConfirmed?: boolean
  reasonPrefix: string
  controller: WorktreeBuildController
  onCleanupResidue?: (failure: { name: string; reason: string; ownerTaskId?: string }) => void
  ownerTaskId?: string
  name: string
}): Promise<{ cleaned: boolean; ownership: 'owned' | 'foreign' | 'unverifiable'; residue: string[]; summary: string }> {
  const { repoDir, root, gitDir, wtPath, branch, generationId, unwrittenCode, allowBranchDelete, expectedBranchTipSha, treeKillConfirmed, reasonPrefix, controller, onCleanupResidue, ownerTaskId, name } = opts
  const notifyResidue = (summary: string, residue: string[]) => {
    if (!residue.length) return
    try { onCleanupResidue?.({ name, reason: summary, ownerTaskId }) } catch { /* 观测回调失败不掩盖主失败 */ }
  }
  // 红线 1：进程树未确认完全终止时绝不清理目录/分支，防止并发写锁竞争或误删现场
  if (treeKillConfirmed === false) {
    const inspected = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, allowBranchDelete, true)
    const summary = `${reasonPrefix}，且进程树未能确认完全终止，保留现场禁止清理${inspected.residue.length ? `：${inspected.residue.join('、')}` : ''}`
    const report = { cleaned: false, ownership: 'unverifiable' as const, residue: inspected.residue, summary }
    controller.reportCleanupVerification(report)
    notifyResidue(summary, inspected.residue)
    return report
  }
  // 红线 2：未成功写入本人代际标记时绝不强删目录、注册或分支（I16 fail-closed）
  if (!generationId) {
    const inspected = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, allowBranchDelete, true)
    const ownership = unwrittenCode === 'already-exists' ? 'foreign' as const : 'unverifiable' as const
    const ownershipText = ownership === 'foreign' ? '代际标记已存在（现场可能属非本人/已被替换）' : '无法写入并核验代际归属'
    const summary = inspected.residue.length
      ? `${reasonPrefix}（${ownershipText}），拒绝强删并保留现场：${inspected.residue.join('、')}`
      : `${reasonPrefix}（${ownershipText}），未发现残留且未执行清理`
    const report = { cleaned: false, ownership, residue: inspected.residue, summary }
    controller.reportCleanupVerification(report)
    notifyResidue(summary, inspected.residue)
    return report
  }
  // 红线 3：删除前必须重验当前注册与代际标记；不符则零删除（目录、注册、分支全部保留）
  const genProblem = await verifyWorktreeGeneration(root, wtPath, generationId, branch)
  if (genProblem) {
    const inspected = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, allowBranchDelete, true)
    const residue = inspected.residue.length ? inspected.residue : [`目录 ${wtPath}`, ...(allowBranchDelete ? [`分支 ${branch}`] : [])]
    const summary = `${reasonPrefix}但代际核验不符（${genProblem}），拒绝清理非本人资源并保留现场`
    const report = { cleaned: false, ownership: 'foreign' as const, residue, summary }
    controller.reportCleanupVerification(report)
    notifyResidue(summary, residue)
    return report
  }
  // 红线 4：目录删除确认停写 + 分支独立原子条件删除（checkout 守卫 + update-ref -d <expectedSha>）
  const branchHeadBefore = allowBranchDelete && expectedBranchTipSha
    ? await branchHead(root, branch)
    : null
  const branchAuthorized = Boolean(allowBranchDelete && expectedBranchTipSha && branchHeadBefore === expectedBranchTipSha)
  const rmGuard = () => verifyWorktreeGeneration(root, wtPath, generationId, branch)
  const rmRes = await removeWorktreeDir(root, wtPath, { force: true, beforeAttempt: rmGuard })
  if (rmRes.guardBlocked) {
    const inspected = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, allowBranchDelete, true)
    const residue = inspected.residue.length ? inspected.residue : [`目录 ${wtPath}`]
    const summary = `${reasonPrefix}后重试清理前代际核验不符（${rmRes.guardBlocked}），停止删除并保留现场：${residue.join('、')}`
    const report = { cleaned: false, ownership: 'foreign' as const, residue, summary }
    controller.reportCleanupVerification(report)
    notifyResidue(summary, residue)
    return report
  }
  if (rmRes.treeKillConfirmed === false) {
    const inspected = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, allowBranchDelete, true)
    const residue = inspected.residue.length ? inspected.residue : [`目录 ${wtPath}`, ...(allowBranchDelete ? [`分支 ${branch}`] : [])]
    const summary = `${reasonPrefix}后目录清理进程树终止未确认，停止分支删除并保留现场：${residue.join('、')}`
    const report = { cleaned: false, ownership: 'unverifiable' as const, residue, summary }
    controller.reportCleanupVerification(report)
    notifyResidue(summary, residue)
    return report
  }
  let branchPreservedReason: string | undefined
  if (allowBranchDelete) {
    if (branchAuthorized && expectedBranchTipSha) {
      const del = await deleteBranchAtExpectedSha(root, branch, expectedBranchTipSha)
      if (!del.ok && (await branchExists(repoDir, branch))) {
        branchPreservedReason = `分支 ${branch} 已偏离新建基线、被检出或条件删除被拒（${del.reason ?? '保留'}），已保留`
      }
    } else if (await branchExists(repoDir, branch)) {
      branchPreservedReason = `分支 ${branch} 已偏离新建基线或无权删除，已保留`
    }
  }
  const post = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, allowBranchDelete, true)
  const residue = branchPreservedReason && !post.residue.some((item) => item.includes(branch))
    ? [...post.residue, branchPreservedReason]
    : post.residue
  const cleaned = residue.length === 0
  const summary = cleaned
    ? `${reasonPrefix}，已核验本人归属并清理工作树，无残留`
    : `${reasonPrefix}，已核验本人归属并尝试清理，仍有残留：${residue.join('、')}`
  const report = { cleaned, ownership: 'owned' as const, residue, summary }
  controller.reportCleanupVerification(report)
  notifyResidue(summary, residue)
  return report
}

/** 为 worker 创建隔离 worktree（含独立分支）；失败返回 null（调用方 fail-closed 拒单，
 *  不再降级共享工作区——降级会让队员在旧基线上白写、并行队员互相踩）。onError（可选）
 *  逐次带回失败现场的 git 错误细节，供具名拒单文案使用。
 *  worktree add 走规模自适应超时 + 进程树击杀（worktreeAddTimeoutFor/killProcessTree）；
 *  超时（killed/SIGTERM）一律判失败并就地清残肢，绝不走「目录像合法 worktree 就当成功」容错
 *  任一失败时，归属无法核验的目录/注册/分支均保留并具名报告。 */
export function preflightMonitorRejectReason(monitor?: WorktreeBuildMonitorContext): string | undefined {
  if (!monitor) return undefined
  if (monitor.manager?.isDisposed()) return 'disposed'
  if (monitor.signal?.aborted) return 'user-stop'
  if (monitor.isCallerActive) {
    let active = true
    try { active = monitor.isCallerActive() } catch { active = true }
    if (!active) return 'caller-inactive'
  }
  return undefined
}

export function preflightAbortDecision(reason: string): WorktreeBuildAbortDecision {
  if (reason === 'caller-inactive') {
    return { exit: 'inactive', reasonCode: 'caller-inactive', endedBy: 'ownership', elapsedMs: 0, timedOut: false }
  }
  if (reason === 'user-stop') {
    return { exit: 'released', reasonCode: 'user-stop', endedBy: 'caller', elapsedMs: 0, timedOut: false }
  }
  return { exit: 'released', reasonCode: 'disposed', endedBy: 'manager', elapsedMs: 0, timedOut: false }
}
