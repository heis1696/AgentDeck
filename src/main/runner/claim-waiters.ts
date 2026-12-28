// 等待某次运行失去归属：取代、取消、关机时立即唤醒，不靠轮询。
export type ClaimInvalidation = 'shutdown' | 'invalidated'
type Wake = (reason: ClaimInvalidation) => void

export class ClaimWaiters {
  private readonly waiters = new Map<string, Set<Wake>>()

  get size(): number {
    return this.waiters.size
  }

  /** 登记唤醒回调，返回注销函数 */
  add(runId: string, wake: Wake): () => void {
    const set = this.waiters.get(runId) ?? new Set<Wake>()
    this.waiters.set(runId, set)
    set.add(wake)
    return () => {
      set.delete(wake)
      if (!set.size && this.waiters.get(runId) === set) this.waiters.delete(runId)
    }
  }

  notify(runId: string | undefined, reason: ClaimInvalidation = 'invalidated'): void {
    if (!runId) return
    const set = this.waiters.get(runId)
    if (!set) return
    this.waiters.delete(runId)
    for (const wake of set) {
      try { wake(reason) } catch {}
    }
  }

  notifyAll(reason: ClaimInvalidation): void {
    for (const runId of [...this.waiters.keys()]) this.notify(runId, reason)
  }
}
