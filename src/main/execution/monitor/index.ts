export * from './monitor-clock'
export * from './monitor-signal'
export * from './monitor'
export * from './monitor-manager'
export * from './strategies'

// All built-in monitor strategies (including worktree-build and external-process) are exported via ./strategies.

import type { MonitorSignal, MonitorSignalPort } from './monitor-signal'

export interface MonitorTap { signal(partial: Omit<MonitorSignal, 'at'>): void }
const emptyTap: MonitorTap = Object.freeze({ signal: () => {} })
export function createMonitorTap(port?: MonitorSignalPort): MonitorTap {
  if (!port) return emptyTap
  return { signal(partial) { try { port.deliver({ ...partial }) } catch {} } }
}
