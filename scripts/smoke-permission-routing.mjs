import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-permission-'))
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }))
process.env.HOME = process.env.USERPROFILE = home
fs.mkdirSync(path.join(home, '.zcode', 'cli'), { recursive: true })
fs.writeFileSync(path.join(home, '.zcode', 'cli', 'config.json'), JSON.stringify({ model: { main: 'fake' } }))
const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-permission-routing.cjs')
await build({ entryPoints: [path.join(root, 'src/main/backends/zcode.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { createZcodeBackend } = await import(pathToFileURL(outfile).href)
const option = (optionId, decision, scope = 'once') => ({ optionId, name: optionId, response: { decision, scope } })
const cases = [
  { label: 'Duplicate id with different scopes fails closed', options: [option('a', 'allow'), option('a', 'allow', 'always')], choice: { optionId: 'a', decision: 'allow' }, expected: { decision: 'deny' } },
  { label: 'Timeout denial with only allow options', options: [option('allow', 'allow')], choice: { decision: 'deny' }, expected: { decision: 'deny' } },
  { label: 'Deny cannot authorize a mismatched allow id', options: [option('allow', 'allow')], choice: { optionId: 'allow', decision: 'deny' }, expected: { decision: 'deny' } },
  { label: 'Allow cannot select an unknown or mismatched id', options: [option('allow', 'allow'), option('deny', 'deny')], choice: { optionId: 'missing', decision: 'allow' }, expected: { decision: 'deny' } },
  { label: 'Explicit always decision with precise scope hits the native allow+always option', options: [option('once', 'allow'), option('always', 'allow', 'always'), option('deny', 'deny')], choice: { optionId: 'always', decision: 'always', scope: 'always' }, expected: { decision: 'allow', scope: 'always' } },
  { label: 'A plain allow can never select the always option', options: [option('once', 'allow'), option('always', 'allow', 'always'), option('deny', 'deny')], choice: { optionId: 'always', decision: 'allow' }, expected: { decision: 'deny' } },
  { label: 'Always decision with a mismatched scope is denied', options: [option('always', 'allow', 'always')], choice: { optionId: 'always', decision: 'always', scope: 'session' }, expected: { decision: 'deny' } },
  { label: 'An allow without option id lands on the one-shot option only', options: [option('once', 'allow'), option('always', 'allow', 'always')], choice: { decision: 'allow' }, expected: { decision: 'allow', scope: 'once' } },
  { label: 'A provider denial option is preserved', options: [option('reject', 'deny')], choice: { optionId: 'reject', decision: 'deny' }, expected: { decision: 'deny', scope: 'once' } },
  { label: 'Empty options remain denied', options: [], choice: { decision: 'deny' }, expected: { decision: 'deny' } }
]
process.env.FAKE_SCENARIO = 'permission-choice'
for (const item of cases) {
  process.env.FAKE_PERMISSION_OPTIONS = JSON.stringify(item.options)
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: path.join(root, 'scripts/fixtures/fake-zcode-app-server.mjs') }))
  const events = []
  let permissionRequest = null
  let session
  let startPromise
  let timer
  try {
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${item.label}: fixture timed out`)), 5000)
      startPromise = backend.start({ prompt: 'permission fixture', workdir: root, mode: 'build', events: {
        onEvent: (event) => events.push(event),
        onPermission: async (request) => {
          permissionRequest = request
          return item.choice
        },
        onTurnEnd: resolve
      } })
      void startPromise.then((value) => { session = value }, reject)
    })
    session = await startPromise
    assert.equal(result.ok, true, item.label)
    assert.deepEqual(JSON.parse(result.response), item.expected, item.label)
    assert(events.some((event) => event.kind === 'status' && event.text.includes(item.expected.decision === 'deny' ? '拒绝' : '放行')), `${item.label}: status reflects actual response`)
    // 连接身份：原始请求 id 不加前缀（保留 string/number 类型）、connectionId 稳定下发、
    // 在途期间撤销信号存活、连接真实关闭后立即 abort
    assert(permissionRequest.requestId === 'permission-fixture', `${item.label}: raw request id is preserved without a prefix`)
    assert(typeof permissionRequest.connectionId === 'string' && permissionRequest.connectionId.length > 0, `${item.label}: connectionId is present`)
    assert(permissionRequest.connectionSignal instanceof AbortSignal && !permissionRequest.connectionSignal.aborted, `${item.label}: connection signal is live while the request is pending`)
    await session.close()
    assert(permissionRequest.connectionSignal.aborted, `${item.label}: connection signal aborts once the connection is closed`)
    console.log(`PASS ${item.label}`)
  } finally {
    clearTimeout(timer)
    await session?.close()
  }
}
delete process.env.FAKE_SCENARIO
delete process.env.FAKE_PERMISSION_OPTIONS
console.log('PERMISSION ROUTING SMOKE PASSED')
