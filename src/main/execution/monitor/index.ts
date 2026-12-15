export * from './monitor-clock'
export * from './monitor-signal'
export * from './monitor'
export * from './monitor-manager'
export * from './strategies'

// Worktree-build and external-process strategies are reserved for M7.

import type { MonitorSignal, MonitorSignalPort } from './monitor-signal'

export interface MonitorTap { signal(partial: Omit<MonitorSignal, 'at'>): void }
const emptyTap: MonitorTap = Object.freeze({ signal: () => {} })
export function createMonitorTap(port?: MonitorSignalPort): MonitorTap {
  if (!port) return emptyTap
  return { signal(partial) { try { port.deliver({ ...partial }) } catch {} } }
}
