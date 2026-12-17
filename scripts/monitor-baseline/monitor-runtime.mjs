import assert from 'node:assert/strict'

export function createMonitorRuntime(MonitorManager, fault) {
  const traces = {}
  let current
  let clockSchedules = 0
  let hostShadowSchedules = 0
  let writes = 0
  let hostWrites = 0
  let dropped = 0
  let duplicated = 0
  const clock = {
    monotonicNow: () => performance.now(),
    wallNow: () => Date.now(),
    schedule() { clockSchedules++; throw new Error('Shadow scheduled a timer') }
  }
  function finish() {
    if (!current) return
    const entries = current.manager.drainTrace()
    if (fault === 'ring-full') dropped += Math.max(0, current.writes() - entries.length)
    traces[current.id] = JSON.stringify(entries, null, 2) + '\n'
    current.hostManager.dispose('disposed')
    current = undefined
  }
  return {
    begin(id) {
      finish()
      let count = 0
      const manager = new MonitorManager({
        clock, hostInstanceId: 'monitor-baseline', mode: { default: 'shadow' },
        ...(fault === 'ring-full' ? { ringCapacity: 4 } : {}),
        traceSink: { write() { count++; writes++; if (fault === 'sink-throw') throw new Error('injected sink failure') } }
      })
      // M2 组合根同构宿主管理器：未交权种类 shadow + 已交权 child-task/dispatch-ack enforce，挂同一套故障注入；
      // 若没有任何 enforce owner 在途却触发调度，立即判 shadow 越界调度失败
      let hostManager
      const hostClock = {
        monotonicNow: () => performance.now(),
        wallNow: () => Date.now(),
        schedule(delayMs, callback) {
          if (!hostManager || hostManager.activeOwnerCount() === 0) {
            hostShadowSchedules++
            throw new Error('Shadow scheduled a timer on host manager')
          }
          const clamped = Math.max(0, delayMs)
          const timer = setTimeout(callback, clamped > 0 ? Math.ceil(clamped) : 0)
          return { cancel: () => clearTimeout(timer) }
        }
      }
      hostManager = new MonitorManager({
        clock: hostClock,
        hostInstanceId: 'monitor-baseline-host',
        mode: { default: 'shadow', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce', 'worktree-build': 'enforce' } },
        ...(fault === 'ring-full' ? { ringCapacity: 4, endedRetentionLimit: 1 } : {}),
        traceSink: { write() { hostWrites++; if (fault === 'sink-throw') throw new Error('injected host sink failure') } }
      })
      const deliverBoth = (signal) => {
        manager.port.deliver(signal)
        hostManager.port.deliver(signal)
      }
      const port = fault === 'duplicate-signal'
        ? { deliver(signal) { duplicated++; deliverBoth(signal); deliverBoth(signal) } }
        : { deliver: deliverBoth }
      current = { id, manager, hostManager, port, writes: () => count }
    },
    port() { assert(current, 'monitor scenario not started'); return current.port },
    hostManager() { assert(current, 'monitor scenario not started'); return current.hostManager },
    finish,
    traces,
    verify() {
      assert.equal(clockSchedules, 0, 'shadow must not schedule timers')
      assert.equal(hostShadowSchedules, 0, 'host manager must not schedule timers for shadow kinds')
      assert(hostWrites > 0, 'M2 host manager trace was not exercised')
      if (fault === 'sink-throw') assert(writes > 0, 'sink fault was not exercised')
      if (fault === 'ring-full') assert(dropped > 0, 'ring never filled')
      if (fault === 'duplicate-signal') assert(duplicated > 0, 'duplicate delivery was not exercised')
    }
  }
}
