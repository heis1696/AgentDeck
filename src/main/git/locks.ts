// 进程内互斥：删除锁、worktree 路径锁、复用池入池锁与仓库级重检出闸门。
import fs from 'node:fs'
import type { WorktreeBuildController } from '../execution/worktree-build-monitor'
import { worktreePathKey } from './paths'

const WORKTREE_DELETE_LOCKS_KEY = Symbol.for('agentdeck.worktreeDeleteLocks')

function worktreeDeleteLockMap(): Map<string, number> {
  const g = globalThis as Record<PropertyKey, unknown>
  let map = g[WORKTREE_DELETE_LOCKS_KEY] as Map<string, number> | undefined
  if (!map) {
    map = new Map<string, number>()
    g[WORKTREE_DELETE_LOCKS_KEY] = map
  }
  return map
}

function canonicalWorktreeLockKeys(candidate?: string): string[] {
  if (!candidate || !candidate.trim()) return []
  const keys = new Set<string>([worktreePathKey(candidate)])
  try {
    keys.add(worktreePathKey(fs.realpathSync(candidate)))
  } catch { /* 目录可能不存在或已移除 */ }
  return [...keys]
}

/** 同步登记正在删除/回收的托管工作树路径锁（跨模块/跨 bundle 共享同一 globalThis 锁表）：
 *  与目录继承绑定（verifyManagedIntegrationWorktreeSync）、运行领取（TaskStore.claimRun）
 *  和目录删除（dismissIntegration / reclaimWorktree）共享同一互斥约束，闭合新旧持有者并发窗口。 */
export function acquireWorktreeDeleteLock(...wtPaths: Array<string | undefined>): () => void {
  const map = worktreeDeleteLockMap()
  const keys = new Set<string>()
  for (const wtPath of wtPaths) {
    for (const key of canonicalWorktreeLockKeys(wtPath)) keys.add(key)
  }
  const lockedKeys = [...keys]
  for (const key of lockedKeys) {
    map.set(key, (map.get(key) ?? 0) + 1)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    for (const key of lockedKeys) {
      const next = (map.get(key) ?? 0) - 1
      if (next <= 0) map.delete(key)
      else map.set(key, next)
    }
  }
}

export function isWorktreeLockedForDelete(candidate?: string): boolean {
  const map = worktreeDeleteLockMap()
  if (!map.size || !candidate || !candidate.trim()) return false
  for (const key of canonicalWorktreeLockKeys(candidate)) {
    if ((map.get(key) ?? 0) > 0) return true
  }
  return false
}
const worktreePathLocks = new Map<string, Promise<void>>()

/** 测试出口：路径锁计数探针（并发夹具证明别名路径写法串行化的观测面）。
 *  'acquire' 在锁真正到手后发出，'release' 在临界区退出时发出——键为规范化路径键。 */
export type WorktreePathLockProbe = (event: 'acquire' | 'release', key: string) => void
let worktreePathLockProbe: WorktreePathLockProbe | undefined

export function setWorktreePathLockProbeForTest(probe?: WorktreePathLockProbe): void {
  worktreePathLockProbe = probe
}

export async function withWorktreePathLock<T>(wtPath: string, operation: () => Promise<T>): Promise<T> {
  const key = worktreePathKey(wtPath)
  const previous = worktreePathLocks.get(key)
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  worktreePathLocks.set(key, current)
  if (previous) await previous
  try {
    worktreePathLockProbe?.('acquire', key)
    return await operation()
  } finally {
    worktreePathLockProbe?.('release', key)
    release()
    if (worktreePathLocks.get(key) === current) worktreePathLocks.delete(key)
  }
}

/** 仓库级归池锁（见 releaseWorktreeToPool）：串行化同仓并发归还的容量判定与登记。
 *  键为仓库根规范化路径键（与路径等价判定同源）。实现与 withWorktreePathLock 同构。 */
const repoRepoolLocks = new Map<string, Promise<void>>()

export async function withRepoRepoolLock<T>(repoRoot: string, operation: () => Promise<T>): Promise<T> {
  const key = worktreePathKey(repoRoot)
  const previous = repoRepoolLocks.get(key)
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  repoRepoolLocks.set(key, current)
  if (previous) await previous
  try { return await operation() }
  finally {
    release()
    if (repoRepoolLocks.get(key) === current) repoRepoolLocks.delete(key)
  }
}

const repoCheckoutGates = new Map<string, Promise<void>>()

type RepoCheckoutGateResult<T> =
  | { ok: true; value: T }
  | { ok: false; aborted: true; abortReason: string }

/** 大仓检出串行门闩：
 *  - 支持排队期间响应监测器中止（取消/失活/降级/关停）立即退出而不阻塞整个前驱；
 *  - 队列退出后把本节点的 release 链接到前驱 promise，严保后继仍等待前驱完成（零越过、零并发写穿）；
 *  - 全部钩子与清理均在 try/finally 保护内，任一异常绝不死锁后续队列。 */
export async function withRepoCheckoutGate<T>(
  repoRoot: string,
  isHeavy: boolean,
  operation: () => Promise<T>,
  hooks?: {
    onWaitStart?: () => void
    onAcquired?: () => void
    controller?: WorktreeBuildController
  }
): Promise<RepoCheckoutGateResult<T>> {
  const controller = hooks?.controller
  if (controller?.aborted) {
    return { ok: false, aborted: true, abortReason: controller.abortDecision?.reasonCode ?? 'user-stop' }
  }
  if (!isHeavy) {
    return { ok: true, value: await operation() }
  }
  const key = worktreePathKey(repoRoot)
  const previous = repoCheckoutGates.get(key)
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  repoCheckoutGates.set(key, current)
  let released = false
  let chainedToPrevious = false
  const releaseOnce = () => {
    if (released) return
    released = true
    release()
    if (repoCheckoutGates.get(key) === current) repoCheckoutGates.delete(key)
  }
  const handoffToPrevious = () => {
    if (!previous || chainedToPrevious || released) return
    chainedToPrevious = true
    void previous.finally(releaseOnce)
  }
  try {
    if (previous) {
      let abortedWhileWaiting = false
      let abortReason = 'user-stop'
      let unsubscribe: (() => void) | undefined
      try {
        hooks?.onWaitStart?.()
        if (controller?.aborted) {
          abortedWhileWaiting = true
          abortReason = controller.abortDecision?.reasonCode ?? 'user-stop'
        } else if (controller) {
          await new Promise<void>((resolve) => {
            let done = false
            const finishWait = () => { if (!done) { done = true; resolve() } }
            unsubscribe = controller.subscribeAbort((decision) => {
              abortedWhileWaiting = true
              abortReason = decision.reasonCode
              finishWait()
            })
            void previous.finally(finishWait)
          })
        } else {
          await previous
        }
      } catch (err) {
        handoffToPrevious()
        throw err
      } finally {
        try { unsubscribe?.() } catch {}
      }
      if (abortedWhileWaiting || controller?.aborted) {
        handoffToPrevious()
        return { ok: false, aborted: true, abortReason: controller?.abortDecision?.reasonCode ?? abortReason }
      }
      hooks?.onAcquired?.()
      if (controller?.aborted) {
        return { ok: false, aborted: true, abortReason: controller.abortDecision?.reasonCode ?? 'user-stop' }
      }
    }
    return { ok: true, value: await operation() }
  } finally {
    if (!chainedToPrevious) releaseOnce()
  }
}
