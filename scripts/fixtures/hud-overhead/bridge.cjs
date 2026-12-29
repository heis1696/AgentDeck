const { contextBridge, ipcRenderer } = require('electron')

const edge = new URLSearchParams(location.search).get('window') === 'edge-bar'
const timeline = []
const listeners = new Map()
const replies = new Set()
const mark = name => timeline.push({ name, ms: performance.now() })
let pushed = false
let pushedDom
let settling = false
let firstDomMs
let firstDataMs

function listen(name) {
  return callback => {
    mark(name + ':listen')
    listeners.set(name, callback)
    return () => listeners.delete(name)
  }
}
function initial(key) {
  return async () => {
    mark(key + ':request')
    const value = await ipcRenderer.invoke('hud:initial', key)
    mark(key + ':reply')
    replies.add(key)
    inspect()
    return value
  }
}
contextBridge.exposeInMainWorld('agentdeck', {
  platform: process.platform,
  attention: { snapshot: initial('snapshot'), onSnapshot: listen('attention') },
  subscriptions: { list: initial('list'), onUpdated: listen('subscriptions') },
  settings: { get: initial('get'), onUpdated: listen('settings') },
  quotaWidget: { getState: initial('getState'), onState: listen('quotaWidget') }
})
ipcRenderer.on('hud:push', (_event, data) => {
  pushed = true
  mark('push:revision2')
  listeners.get('attention')?.(data.snapshot)
  listeners.get('subscriptions')?.({ accounts: data.list })
})
for (const channel of ['task:event', 'fixture:task-batch']) {
  ipcRenderer.on(channel, (_event, payload) => ipcRenderer.send('hud:echo', payload))
}
window.addEventListener('error', event => ipcRenderer.send('hud:error', event.message))
window.addEventListener('unhandledrejection', event => ipcRenderer.send('hud:error', String(event.reason)))

function readDom() {
  const text = selector => document.querySelector(selector)?.textContent.trim()
  return edge
    ? { running: text('.edge-running'), quota: text('.edge-quota b') }
    : { account: text('.qw-name'), quota: text('.qw-cards')?.match(/\d+%/)?.[0] }
}
function matches(dom, revision) {
  return edge
    ? dom.running?.endsWith(String(revision)) && dom.quota === (revision === 1 ? '61%' : '82%')
    : dom.account?.includes('sample-' + revision) && dom.quota === (revision === 1 ? '61%' : '82%')
}
function inspect() {
  if (settling || !document.querySelector(edge ? '.edge-root button' : '.qw-root button')) return
  firstDomMs ??= performance.now()
  const dom = readDom()
  if (matches(dom, pushed ? 2 : 1)) {
    firstDataMs ??= performance.now()
    if (pushed && !pushedDom) {
      pushedDom = dom
      mark('push:dom')
      ipcRenderer.send('hud:release')
    }
  }
  if (!firstDataMs || !replies.has('get') || !replies.has('list') || !replies.has(edge ? 'snapshot' : 'getState')) return
  settling = true
  // Allow React to process the delayed reply before inspecting the final DOM.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const finalDom = readDom()
    ipcRenderer.send('hud:ready', {
      timeline, firstDomMs, firstDataMs, pushedDom, finalDom, retainedPush: pushed ? matches(finalDom, 2) : null
    })
  }))
}
new MutationObserver(inspect).observe(document, { childList: true, subtree: true, characterData: true })
