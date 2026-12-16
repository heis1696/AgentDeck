import assert from 'node:assert/strict'

export function createMonitorRuntime(MonitorManager, fault) {
  const traces = {}
  let current
  let clockSchedules = 0
  let writes = 0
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
      const port = fault === 'duplicate-signal' ? { deliver(signal) { duplicated++; manager.port.deliver(signal); manager.port.deliver(signal) } } : manager.port
      current = { id, manager, port, writes: () => count }
    },
    port() { assert(current, 'monitor scenario not started'); return current.port },
    finish,
    traces,
    verify() {
      assert.equal(clockSchedules, 0, 'shadow must not schedule timers')
      if (fault === 'sink-throw') assert(writes > 0, 'sink fault was not exercised')
      if (fault === 'ring-full') assert(dropped > 0, 'ring never filled')
      if (fault === 'duplicate-signal') assert(duplicated > 0, 'duplicate delivery was not exercised')
    }
  }
}
