import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const json = (value) => JSON.stringify(value, null, 2) + '\n'
const fixture = fileURLToPath(new URL('./fake-zcode-app-server.mjs', import.meta.url))

async function until(label, predicate) {
  let timer
  let timeout
  try {
    return await Promise.race([
      new Promise((resolve) => {
        const check = () => { const result = predicate(); if (result) resolve(result); else timer = setTimeout(check, 1) }
        check()
      }),
      new Promise((resolve, reject) => { timeout = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 10000) })
    ])
  } finally { clearTimeout(timer); clearTimeout(timeout) }
}

export async function runZcodeScenarios(modules, clock) {
  const scenarios = {}
  for (const kind of ['callback', 'stale-orphan', 'wait-cap', 'manual-complete', 'in-turn']) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-zcode-'))
    const localFixture = path.join(directory, 'fake-zcode-app-server.mjs')
    fs.copyFileSync(fixture, localFixture)
    const control = path.join(directory, 'control')
    const log = path.join(directory, 'requests.jsonl')
    const previous = { ...process.env }
    Object.assign(process.env, {
      FAKE_SCENARIO: kind === 'callback' ? 'monitor-callback' : kind === 'in-turn' ? 'monitor-in-turn' : `bg-${kind}`,
      FAKE_MONITOR_CONTROL: control,
      FAKE_MONITOR_LOG: log,
      AGENTDECK_BG_WAIT_CAP_MS: kind === 'wait-cap' ? '250' : kind === 'stale-orphan' ? '450' : '5000',
      AGENTDECK_BG_QUIET_MS: kind === 'stale-orphan' ? '80' : '2500',
      AGENTDECK_BG_STALE_CAP_MS: kind === 'stale-orphan' ? '160' : '5000',
      AGENTDECK_BG_KEEPALIVE_MS: '5000',
      AGENTDECK_BG_QUERY_POLL_MS: '60000'
    })
    const events = []
    const waits = []
    const results = []
    const prompts = ['hi']
    const backend = modules.createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: localFixture }))
    let session
    try {
      session = await backend.start({
        prompt: prompts[0], workdir: directory, mode: 'yolo', turn: { seq: 1, id: 'fixed-turn' },
        events: {
          onEvent: (event) => events.push(event),
          onHeartbeat: () => {},
          onBackgroundWait: (wait) => waits.push(wait),
          onTurnEnd: (result) => results.push(result)
        }
      })
      let manual
      let followUp
      if (kind === 'in-turn') {
        await until('in-turn registration', () => events.some((event) => event.text?.includes('后台任务已启动')))
        prompts.push('continue immediately')
        const sending = session.send('continue immediately', { seq: 2, id: 'next-turn' })
        await until('in-turn wait', () => waits.some((wait) => wait?.tasks?.length))
        manual = await session.completeBackgroundWait()
        await sending
        followUp = true
      } else {
        await until(`${kind} background wait`, () => waits.some((wait) => wait?.tasks?.length))
        if (kind === 'callback') fs.writeFileSync(control, 'continue')
        if (kind === 'manual-complete') manual = await session.completeBackgroundWait()
        // M4：后台等待改由 MonitorManager 按单调时钟裁决，installDeterminism 冻结了 performance.now()，需显式推进单调时钟
        if (kind === 'stale-orphan') {
          clock?.advanceMonotonic(160)
          await until('stale-orphan stalled', () => waits.some((w) => w?.progress === 'stalled'))
          clock?.advanceMonotonic(300)
        }
        if (kind === 'wait-cap') {
          clock?.advanceMonotonic(250)
        }
      }
      await until(`${kind} terminal`, () => results.length === 1)
      // M4（§14.4 有意识更新）：stale-orphan 与 wait-cap 均在总上限 capped 以 ok=false 且零 cancelBackgroundTask 收尾；
      // callback / manual-complete / in-turn 仍保持 ok=true，仅显式人工跳过 manual-complete 发出 cancelBackgroundTask
      if (kind === 'stale-orphan' || kind === 'wait-cap') {
        assert.equal(results[0].ok, false)
        if (kind === 'stale-orphan') assert.equal(waits.some((w) => w?.progress === 'stalled'), true)
      } else {
        assert.equal(results[0].ok, true)
      }
      if (kind === 'callback') assert.equal(results[0].response, 'CALLBACK-DONE')
      await session.close()
      session = undefined
      const requests = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []
      const cancelBackgroundTask = requests.filter((request) => request.method === 'session/cancelBackgroundTask').length
      if (kind === 'manual-complete') assert.equal(cancelBackgroundTask, 1)
      if (kind === 'stale-orphan' || kind === 'wait-cap') assert.equal(cancelBackgroundTask, 0)
      scenarios[`S05-${kind}`] = {
        events: json(events), result: json({ results, manual: manual ?? null, followUp: followUp ?? null, waits }), calls: json(requests),
        cancellations: json({ cancel: 0, stop: requests.filter((request) => request.method === 'session/stop').length, cancelBackgroundTask }),
        prompts: json(prompts)
      }
    } finally {
      if (session) await session.close()
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
      Object.assign(process.env, previous)
      const target = fs.realpathSync(directory)
      if (path.dirname(target) !== fs.realpathSync(os.tmpdir()) || !path.basename(target).startsWith('monitor-zcode-')) throw new Error(`Unsafe temporary directory: ${target}`)
      fs.rmSync(target, { recursive: true, force: true })
    }
  }
  return scenarios
}



