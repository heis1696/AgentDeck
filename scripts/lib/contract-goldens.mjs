import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const root = new URL('../../', import.meta.url)
export function fixture(name) {
  return JSON.parse(readFileSync(new URL(`scripts/fixtures/contract-goldens/${name}.json`, root), 'utf8'))
}

// Bundle each side separately. Only Electron crosses the test boundary.
export async function loadProduction(contents, electron) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: fileURLToPath(root) },
    bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
    packages: 'external', loader: { '.css': 'empty' }
  })
  const module = { exports: {} }
  const run = compileFunction(outputFiles[0].text, ['require', 'module', 'exports'])
  run(name => name === 'electron' ? electron : require(name), module, module.exports)
  return module.exports
}

export async function loadPreload(invoke) {
  const events = new EventEmitter()
  const calls = []
  let api
  await loadProduction("import './src/preload/index.ts'", {
    contextBridge: {
      exposeInMainWorld(name, value) {
        assert.equal(name, 'agentdeck')
        assert.equal(api, undefined)
        api = value
      }
    },
    ipcRenderer: {
      on: events.on.bind(events),
      removeListener: events.removeListener.bind(events),
      async invoke(channel, ...args) {
        if (channel === 'app:ready') return
        calls.push([channel, ...structuredClone(args)])
        return invoke?.(channel, ...structuredClone(args))
      }
    }
  })
  assert.ok(api)
  return { api, calls, events }
}

const { gitUi, events: gitEvents } = fixture('ipc')
const expected = Object.values(gitUi)

function checkChannels(source, actual) {
  const duplicates = actual.filter((channel, index) => actual.indexOf(channel) !== index)
  assert.deepEqual(duplicates, [], `${source} duplicate channels`)
  const missing = expected.filter(channel => !actual.includes(channel))
  const extra = actual.filter(channel => !expected.includes(channel))
  assert.deepEqual({ missing, extra }, { missing: [], extra: [] }, `${source} git-ui channels`)
}

export async function assertGitUiContract(registrations) {
  checkChannels('fixture', expected)
  checkChannels('ipcMain', registrations)
  const { api, calls, events } = await loadPreload()
  const methods = api.gitUi
  const invoked = new Map()
  // Exercise the exposed functions so aliases, computed names and formatting changes
  // are observed at ipcRenderer, including duplicate invokes in one method.
  for (const [method, fn] of Object.entries(methods)) {
    const start = calls.length
    if (Object.hasOwn(gitEvents, method)) {
      const unsubscribe = fn(() => {})
      assert.deepEqual(events.eventNames(), [gitEvents[method]], method)
      unsubscribe()
      assert.deepEqual(events.eventNames(), [], method)
    } else {
      const args = method === 'credentialList' ? [] : ['C:/fixtures/repo']
      await fn(...args)
    }
    invoked.set(method, calls.slice(start).map(([channel]) => channel))
  }
  checkChannels('preload', calls.map(([channel]) => channel))
  assert.deepEqual(Object.keys(methods).sort(), [...Object.keys(gitUi), ...Object.keys(gitEvents)].sort())
  for (const [method, channel] of Object.entries(gitUi)) {
    assert.deepEqual(invoked.get(method), [channel], method)
  }
}

export function checkChannelMutations() {
  const extra = 'git-ui:unexpected'
  for (const source of ['ipcMain', 'preload']) {
    for (const mutation of [
      expected.slice(1),
      [...expected, extra],
      [...expected, expected[0]],
      [extra, ...expected.slice(1)]
    ]) {
      assert.throws(() => checkChannels(source, mutation), assert.AssertionError)
    }
  }
}
