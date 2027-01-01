import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'smoke-event-log.mjs')], {
  // 探测阻塞窗口要远大于父进程的释放延迟：T 探测结束才重试 rename，若此时 A 仍未释放
  // （负载下 80ms 释放定时器被拖慢）就撞上 250ms 锁 deadline 抛 Timed out。窗口 ~900ms，
  // 三套件并行重载下也留足余量（曾以 300ms 在 stage6 pool 内抖动）。
  env: { ...process.env, EVENT_LOG_PROBE_DELAY_MS: '900', EVENT_LOG_RELEASE_DELAY_MS: '80' },
  stdio: 'inherit', windowsHide: true
})
assert.equal(result.error, undefined)
assert.equal(result.signal, null)
assert.equal(result.status, 0, 'a slow owner probe must retry the released lock before declaring a timeout')
console.log('SLOW OWNER PROBE REGRESSION PASSED')
