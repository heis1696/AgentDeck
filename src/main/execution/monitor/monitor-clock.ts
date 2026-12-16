import { performance } from 'node:perf_hooks'

export interface CancelHandle { cancel(): void; readonly timer?: unknown }
export interface MonitorClock {
  monotonicNow(): number
  wallNow(): number
  schedule(delayMs: number, callback: () => void): CancelHandle
}

export function createSystemMonitorClock(opts: { unref?: boolean } = {}): MonitorClock {
  return {
    monotonicNow: () => performance.now(),
    wallNow: () => Date.now(),
    schedule(delayMs, callback) {
      const clamped = Math.max(0, delayMs)
      const timer = setTimeout(callback, clamped > 0 ? Math.ceil(clamped) : 0)
      if (opts.unref) timer.unref?.()
      return { cancel: () => clearTimeout(timer), timer }
    }
  }
}

interface ScheduledCallback { at: number; sequence: number; callback: () => void }

export class ManualMonitorClock implements MonitorClock {
  private monotonic: number
  private wall: number
  private sequence = 0
  private readonly callbacks = new Map<number, ScheduledCallback>()
  scheduleCount = 0

  constructor(opts: { monotonic?: number; wall?: number } = {}) {
    this.monotonic = opts.monotonic ?? 0
    this.wall = opts.wall ?? 0
  }

  monotonicNow(): number { return this.monotonic }
  wallNow(): number { return this.wall }

  schedule(delayMs: number, callback: () => void): CancelHandle {
    if (!Number.isFinite(delayMs)) throw new RangeError('delayMs must be finite')
    const sequence = this.sequence++
    this.scheduleCount++
    this.callbacks.set(sequence, { at: this.monotonic + Math.max(0, delayMs), sequence, callback })
    return { cancel: () => { this.callbacks.delete(sequence) } }
  }

  pending(): number { return this.callbacks.size }

  advance(ms: number): number {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError('advance must be finite and non-negative')
    const end = this.monotonic + ms
    let fired = 0
    while (true) {
      let next: ScheduledCallback | undefined
      for (const item of this.callbacks.values()) {
        if (item.at <= end && (!next || item.at < next.at || (item.at === next.at && item.sequence < next.sequence))) next = item
      }
      if (!next) break
      this.wall += next.at - this.monotonic
      this.monotonic = next.at
      this.callbacks.delete(next.sequence)
      fired++
      next.callback()
    }
    this.wall += end - this.monotonic
    this.monotonic = end
    return fired
  }
}

export function createManualMonitorClock(opts?: { monotonic?: number; wall?: number }): ManualMonitorClock {
  return new ManualMonitorClock(opts)
}
