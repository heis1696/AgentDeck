import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'
if (process.env.ELECTRON_OVERRIDE_DIST_PATH === '.' && !existsSync(path.resolve('electron.exe'))) delete process.env.ELECTRON_OVERRIDE_DIST_PATH
const { default: electron } = await import('electron')

const dir = mkdtempSync(path.join(tmpdir(), 'browser-agent-smoke-'))
const source = String.raw`
const { app, BrowserWindow } = require('electron')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const assert = require('node:assert/strict')
const { createEmbeddedBrowser } = require('./src/main/browser/embedded/tabs.ts')
const { createEmbeddedBrowserAgentController } = require('./src/main/browser/embedded/agent-controller.ts')
const { McpDelegationServer } = require('./src/main/mcp-delegation-server/server.ts')
const { createRunFeedbackState } = require('./src/main/execution/feedback-store.ts')
const { TaskStore } = require('./src/main/store.ts')
const { createTurnEvents } = require('./src/main/execution/turn-events.ts')
const { DoomWindow } = require('./src/main/execution/doom-window.ts')
const { TurnLifecycle } = require('./src/main/turn-lifecycle.ts')
const { SessionTurnRouter } = require('./src/main/execution/session-turn-router.ts')
const { createAgyTranscriptState } = require('./src/main/backends/agy/transcript.ts')
const { createBrowserToolEventSanitizer, getRedactedEventCompareKey } = require('./src/main/execution/browser-tool-redact.ts')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const errors = []
process.on('unhandledRejection', e => errors.push(String(e)))
app.on('window-all-closed', () => {})

const PAGE_ROUTES = {
  '/huge': '<!doctype html><title>Huge</title><body style="margin:0"><div style="width:100px;height:17000px;background:linear-gradient(#fff,#000)">HUGE_PAGE</div></body>',
  '/ce-secret': '<!doctype html><title>CE Secret</title><body><p>Visible CE body</p><div id="pw-ce" contenteditable="true" autocomplete="current-password" aria-label="密文框"><span id="pw-ce-child">CE_PW_SECRET_662</span></div><button id="ce-btn">Submit</button><script>window.__inlineScript = "INLINE_SCRIPT_MARKER_661";</script></body>',
  '/login-script': '<!doctype html><title>Login Script</title><body><p>Login page</p><input id="login-pw" type="password" value="secret-val"><button id="login-btn">Sign in</button><script>var LOGIN_SCRIPT_663=1;</script></body>',
  '/async': '<!doctype html><title>Async Wait</title><body><p id="async-status">Waiting</p><script>setTimeout(function(){var d=document.createElement("div");d.id="async-box";d.textContent="ASYNC_READY_881";document.body.appendChild(d);},200);</script></body>',
  '/popup-a': '<!doctype html><title>Popup A</title><body><p>POPUP_A_BODY</p></body>',
  '/popup-u': '<!doctype html><title>Popup U</title><body><p>POPUP_U_BODY</p></body>',
  '/console': '<!doctype html><title>Console Test</title><body><p>CONSOLE_PAGE</p></body>',
  '/console-next': '<!doctype html><title>Console Next</title><body><p>CONSOLE_NEXT_PAGE</p></body>',
  '/iso': '<!doctype html><title>Isolation</title><body><p>ISOLATION_PAGE</p><script>if(location.search.indexOf("init=user")!==-1){document.cookie="u=USER_COOKIE_771; path=/";localStorage.setItem("u","USER_LS_772");}</script></body>'
}

const DEFAULT_PAGE = '<title>Browser smoke</title><body><p>PRIVATE_BROWSER_MARKER_82939 ' + 'abcdefghij'.repeat(30) + '</p><input id="field" value="old"><input id="secret" type="password" value="secret-value"><button id="button">Go</button><select id="choice"><option value="a">Alpha</option><option value="b">Beta</option></select><div style="height:3000px"></div></body>'

async function waitUntil(fn, label, timeoutMs = 5000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await sleep(intervalMs)
  }
  throw new Error('Timed out waiting for: ' + label)
}

async function run() {
  assert.match(process.versions.electron, /^45\./)
  const page = http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0]
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'")
    res.end(PAGE_ROUTES[pathname] || DEFAULT_PAGE)
  })
  await new Promise(r => page.listen(0, '127.0.0.1', r))
  const base = 'http://127.0.0.1:' + page.address().port
  const main = new BrowserWindow({ show: false, x: -20000, y: -20000, width: 1000, height: 700 })
  await main.loadFile(path.join(process.env.SMOKE_DIR, 'host.html'))
  main.showInactive()
  const state = { enabled: true, allowUserTabs: false }
  const tabs = createEmbeddedBrowser({
    getMainWindow: () => main,
    resolveTarget: () => ({ htmlPath: path.join(process.env.SMOKE_DIR, 'host.html') }),
    preloadPath: path.join(process.env.SMOKE_DIR, 'preload.cjs'),
    iconPath: path.resolve('build/icon.png'),
    isBrowserAgentEnabled: () => state.enabled,
    isAllUserTabsShared: () => state.allowUserTabs
  })
  const controller = createEmbeddedBrowserAgentController(tabs.agentBridge())
  const server = new McpDelegationServer()
  let onBrowserResult = null
  const binding = (taskId, roleKind = 'leader', readOnly = false) => {
    const readPolicy = () => ({ enabled: state.enabled, allowUserTabs: state.allowUserTabs, readOnly })
    return {
      taskId,
      runId: 'run',
      isActive: () => true,
      getInstructions: () => '',
      getContextSnapshot: () => ({
        roleKind,
        readOnlyWorkspace: readOnly,
        subordinates: [],
        consultPeers: [],
        ...(roleKind === 'office' ? {} : { browser: readPolicy() })
      }),
      browser: async (call, signal) => {
        const result = await controller.execute({ taskId, runId: 'run', readOnly }, call, readPolicy, signal)
        if (onBrowserResult) await onBrowserResult(taskId, call, result)
        return result
      },
      verifyBrowserAccess: (tabId) => controller.isAccessAllowed({ taskId, runId: 'run', readOnly }, readPolicy, tabId),
      getBrowserAccessEpoch: () => controller.getAccessEpoch()
    }
  }
  const rpc = async (ep, method, params = {}) => {
    const response = await fetch(ep.url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ep.token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    })
    assert.equal(response.status, 200)
    const json = await response.json()
    assert.ok(!json.error, JSON.stringify(json.error))
    return json.result
  }
  const rpcBatch = async (ep, requests) => {
    const response = await fetch(ep.url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ep.token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(requests)
    })
    assert.equal(response.status, 200)
    const rawText = await response.text()
    return { rawText, batch: JSON.parse(rawText) }
  }
  const rawCall = (ep, args) => rpc(ep, 'tools/call', { name: 'agentdeck_browser', arguments: args })
  const call = async (ep, args) => {
    const result = await rawCall(ep, args)
    const data = JSON.parse(result.content[0].text)
    assert.equal(result.isError, false, 'browser action failed: ' + args.action + ' -> ' + (data && data.error))
    return { data, result }
  }
  const reject = async (ep, args) => assert.equal((await rawCall(ep, args)).isError, true)
  const execInTab = async (tabId, code) => {
    const rec = tabs.agentBridge().getTab(tabId)
    assert.ok(rec && rec.view && !rec.view.webContents.isDestroyed(), 'tab webContents must be alive')
    rec.view.webContents.setBackgroundThrottling(false)
    return await rec.view.webContents.executeJavaScript(code)
  }
  const waitTabLoaded = async (tabId, label = 'tab load') => {
    await waitUntil(() => {
      const snap = tabs.snapshot().tabs.find(t => t.id === tabId)
      return snap && !snap.loading
    }, label)
  }
  const eventStoreDir = path.join(process.env.SMOKE_DIR, 'event-store')
  const shotRootDir = path.join(process.env.SMOKE_DIR, 'shot-root')
  const shotOutsideDir = path.join(process.env.SMOKE_DIR, 'shot-outside')
  const untrustedChecked = new Set()
  const markUntrusted = (action, data) => {
    assert.equal(data.untrustedWebContent, true, 'expected untrustedWebContent:true for ' + action)
    untrustedChecked.add(action)
  }
  try {
    const aBinding = binding('taskA')
    aBinding.feedbackState = createRunFeedbackState('taskA', 'run')
    const a = await server.registerRun(aBinding)
    const list = ep => rpc(ep, 'tools/list')
    const before = JSON.stringify(await list(a))
    const tool = JSON.parse(before).tools.find(t => t.name === 'agentdeck_browser')
    assert.equal(tool.inputSchema.properties.action.enum.length, 17)
    for (const [role, readOnly, count] of [['solo', false, 17], ['worker', false, 17], ['consult', true, 11], ['council', true, 11], ['worker', true, 11], ['office', false, 0]]) {
      const ep = await server.registerRun(binding('profile-' + role + readOnly, role, readOnly))
      const found = (await list(ep)).tools.find(t => t.name === 'agentdeck_browser')
      assert.equal(found?.inputSchema.properties.action.enum.length || 0, count)
      if (role === 'office') {
        const officeCtx = await rpc(ep, 'tools/call', { name: 'agentdeck_context', arguments: {} })
        const officePayload = JSON.parse(officeCtx.content[0].text)
        assert.equal(officePayload.roleKind, 'office')
        assert.equal('browser' in officePayload, false, 'office role context must omit browser field')
      }
    }
    const context = await rpc(a, 'tools/call', { name: 'agentdeck_context', arguments: {} })
    assert.deepEqual(JSON.parse(context.content[0].text).browser, { enabled: true, readOnly: false, allowUserTabs: false })
    aBinding.feedbackState.deliveryCheckActive = true
    await reject(a, { action: 'tabs' })
    aBinding.feedbackState.deliveryCheckActive = false
    state.enabled = false
    assert.equal(JSON.stringify(await list(a)), before)
    await reject(a, { action: 'tabs' })
    assert.equal((await server.rebindOrRegisterRun(aBinding)).token, a.token)
    assert.equal(JSON.stringify(await list(a)), before)
    const disabled = await server.registerRun(binding('disabled'))
    assert.ok(!(await list(disabled)).tools.some(t => t.name === 'agentdeck_browser'))
    state.enabled = true
    console.log('  ok schema, office context and frozen tools')

    const b = await server.registerRun(binding('taskB'))
    const openedRes = await call(a, { action: 'open', url: base + '/one' })
    markUntrusted('open', openedRes.data)
    const opened = openedRes.data
    assert.equal(opened.loading, false)
    assert.equal(opened.title, 'Browser smoke')
    const id = opened.tabId
    assert.ok(main.contentView.children.filter(v => v.webContents && v.webContents !== main.webContents).every(v => !v.getVisible()))
    const bTabsRes = await call(b, { action: 'tabs' })
    markUntrusted('tabs', bTabsRes.data)
    assert.equal(bTabsRes.data.tabs.length, 0)
    for (const action of ['text', 'snapshot', 'close']) await reject(b, { action, tabId: id })
    const user = tabs.newTab()
    await tabs.navigate({ tabId: user, address: base + '/private' })
    await waitTabLoaded(user, 'user tab initial load')
    for (const action of ['text', 'snapshot', 'close']) await reject(a, { action, tabId: user })
    tabs.setTabAgentShared(user, true)
    const aTabsShared = await call(a, { action: 'tabs' })
    markUntrusted('tabs', aTabsShared.data)
    const shared = aTabsShared.data.tabs.find(t => t.id === user)
    assert.deepEqual([shared.owned, shared.shared], [false, true])
    const sharedText = await call(a, { action: 'text', tabId: user })
    markUntrusted('text', sharedText.data)
    tabs.setTabAgentShared(user, false)
    await reject(a, { action: 'text', tabId: user })
    state.allowUserTabs = true
    await call(a, { action: 'text', tabId: user })
    state.allowUserTabs = false
    console.log('  ok ownership and sharing')

    const snapshotRes = await call(a, { action: 'snapshot', tabId: id })
    markUntrusted('snapshot', snapshotRes.data)
    const snapshot = snapshotRes.data
    const secret = snapshot.elements.find(e => e.type === 'password')
    assert.equal(secret.value, '[REDACTED]')
    assert.match(secret.ref, /^e\d+$/)
    const again = (await call(a, { action: 'snapshot', tabId: id })).data
    assert.equal(again.elements.find(e => e.type === 'password').ref, secret.ref)
    const text = (await call(a, { action: 'text', tabId: id, offset: 0, limit: 10 })).data
    assert.equal(text.untrustedWebContent, true)
    assert.equal(text.hasMore, true)
    assert.equal(text.nextOffset, 10)
    const secondText = (await call(a, { action: 'text', tabId: id, offset: text.nextOffset, limit: 10 })).data
    assert.equal(secondText.offset, 10)
    assert.equal(secondText.text.length, 10)
    await call(a, {
      action: 'evaluate',
      tabId: id,
      expression: "window.events=[];window.lastKeyDown=null;for(const n of ['input','change','mouseover','mouseenter','keydown'])document.addEventListener(n,e=>{window.events.push(n);if(n==='keydown')window.lastKeyDown={key:e.key,ctrlKey:e.ctrlKey,shiftKey:e.shiftKey,altKey:e.altKey,metaKey:e.metaKey}},true);true"
    })
    const fillCnRes = await call(a, { action: 'fill', tabId: id, selector: '#field', text: '你好AgentDeck' })
    markUntrusted('fill', fillCnRes.data)
    const cnVal = (await call(a, { action: 'evaluate', tabId: id, expression: 'document.querySelector("#field").value' })).data
    markUntrusted('evaluate', cnVal)
    assert.equal(cnVal.result, '你好AgentDeck')
    await call(a, { action: 'fill', tabId: id, selector: '#field', value: 'replacement' })
    const clickRes = await call(a, { action: 'click', tabId: id, selector: '#button' })
    markUntrusted('click', clickRes.data)
    const hoverRes = await call(a, { action: 'hover', tabId: id, selector: '#button' })
    markUntrusted('hover', hoverRes.data)
    await call(a, { action: 'click', tabId: id, ref: snapshot.elements.find(e => e.tag === 'button').ref })
    const pressEnterRes = await call(a, { action: 'press', tabId: id, selector: '#field', key: 'Enter' })
    markUntrusted('press', pressEnterRes.data)
    await call(a, { action: 'press', tabId: id, selector: '#field', key: 'k', modifiers: ['ctrl', 'shift'] })
    const modKey = (await call(a, { action: 'evaluate', tabId: id, expression: 'window.lastKeyDown' })).data.result
    assert.ok(modKey && modKey.ctrlKey === true && modKey.shiftKey === true && String(modKey.key).toLowerCase() === 'k', 'press modifiers ctrl+shift+k failed: ' + JSON.stringify(modKey))
    const selOptRes = await call(a, { action: 'select_option', tabId: id, selector: '#choice', value: 'b' })
    markUntrusted('select_option', selOptRes.data)
    const scrollBottomRes = await call(a, { action: 'scroll', tabId: id, direction: 'bottom' })
    markUntrusted('scroll', scrollBottomRes.data)
    assert.ok(scrollBottomRes.data.y > 0, 'scroll bottom must produce y > 0')
    const waitMsRes = await call(a, { action: 'wait', tabId: id, waitFor: 'ms', ms: 20 })
    markUntrusted('wait', waitMsRes.data)
    const evaluated = (await call(a, { action: 'evaluate', tabId: id, expression: 'document.querySelector("#field").value' })).data
    assert.equal(evaluated.result, 'replacement')
    const events = (await call(a, { action: 'evaluate', tabId: id, expression: 'window.events' })).data.result
    for (const event of ['input', 'change', 'mouseover', 'mouseenter', 'keydown']) assert.ok(events.includes(event), event)
    await call(a, { action: 'fill', tabId: id, selector: '#secret', text: 'PASSWORD_NEW_SECRET' })
    const redacted = (await call(a, { action: 'snapshot', tabId: id })).data
    assert.equal(redacted.elements.find(e => e.type === 'password').value, '[REDACTED]')
    assert.ok(!JSON.stringify(redacted).includes('PASSWORD_NEW_SECRET'))
    const shot = await call(a, { action: 'screenshot', tabId: id })
    markUntrusted('screenshot', shot.data)
    assert.ok(shot.data.path.startsWith(os.tmpdir()))
    assert.deepEqual(fs.readFileSync(shot.data.path).subarray(0, 4), Buffer.from([137, 80, 78, 71]))
    assert.equal(shot.result.content[1].mimeType, 'image/png')
    assert.ok(!('imageBase64' in shot.data))
    const consoleRes = await call(a, { action: 'console', tabId: id })
    markUntrusted('console', consoleRes.data)
    const navRes = await call(a, { action: 'navigate', tabId: id, url: base + '/two' })
    markUntrusted('navigate', navRes.data)
    const selectRes = await call(a, { action: 'select', tabId: id })
    markUntrusted('select', selectRes.data)
    for (const command of ['back', 'forward', 'reload', 'stop']) await call(a, { action: 'navigate', tabId: id, command })
    const shotPaths = [shot.data.path]
    const shotDir = path.dirname(shot.data.path)
    const listShotFiles = d => fs.existsSync(d) ? fs.readdirSync(d).sort() : []
    const hugeShotsBefore = listShotFiles(shotDir)
    for (const options of [{ fullPage: true }, { format: 'jpeg' }, { includeImage: false }]) {
      const extra = await call(a, { action: 'screenshot', tabId: id, ...options })
      assert.ok(fs.existsSync(extra.data.path))
      shotPaths.push(extra.data.path)
      if (options.format === 'jpeg') {
        assert.deepEqual(fs.readFileSync(extra.data.path).subarray(0, 3), Buffer.from([0xFF, 0xD8, 0xFF]))
        assert.equal(extra.result.content[1].mimeType, 'image/jpeg')
      }
      if (options.includeImage === false) assert.equal(extra.result.content.length, 1)
    }
    const hugeShotsAfter = listShotFiles(shotDir)
    const promise = (await call(a, { action: 'evaluate', tabId: id, expression: 'Promise.resolve(42)' })).data
    assert.equal(promise.result, 42)
    const started = Date.now()
    await reject(a, { action: 'evaluate', tabId: id, expression: 'while(true){}', timeoutMs: 300 })
    assert.ok(Date.now() - started < 5000)
    await call(a, { action: 'tabs' })
    await call(a, { action: 'wait', tabId: id, waitFor: 'selector', selector: '#field' })
    await call(a, { action: 'wait', tabId: id, waitFor: 'text', text: 'PRIVATE_BROWSER_MARKER_82939' })
    const scrollTopRes = await call(a, { action: 'scroll', tabId: id, direction: 'top' })
    assert.equal(scrollTopRes.data.y, 0, 'scroll top must reset y to 0')
    await call(a, { action: 'select_option', tabId: id, selector: '#choice', label: 'Beta' })
    await call(a, { action: 'select_option', tabId: id, selector: '#choice', index: 0 })
    console.log('  ok hidden browser actions, modifiers, scroll, jpeg magic')

    // P2-9: failed page interaction must still carry untrustedWebContent: true
    const missingClick = await rawCall(a, { action: 'click', tabId: id, selector: '#does-not-exist' })
    assert.equal(missingClick.isError, true)
    const missingClickData = JSON.parse(missingClick.content[0].text)
    assert.equal(missingClickData.ok, false)
    assert.equal(missingClickData.untrustedWebContent, true)

    // Async wait (200ms delayed DOM insertion): waitFor selector & text
    await call(a, { action: 'navigate', tabId: id, url: base + '/async?case=selector' })
    const waitSel = await call(a, { action: 'wait', tabId: id, waitFor: 'selector', selector: '#async-box', timeoutMs: 3000 })
    assert.equal(waitSel.data.waitFor, 'selector')
    assert.equal(waitSel.data.untrustedWebContent, true)
    assert.equal((await call(a, { action: 'evaluate', tabId: id, expression: 'document.querySelector("#async-box")?.textContent' })).data.result, 'ASYNC_READY_881')
    await call(a, { action: 'navigate', tabId: id, url: base + '/async?case=text' })
    const waitTxt = await call(a, { action: 'wait', tabId: id, waitFor: 'text', text: 'ASYNC_READY_881', timeoutMs: 3000 })
    assert.equal(waitTxt.data.waitFor, 'text')
    assert.equal(waitTxt.data.untrustedWebContent, true)
    assert.equal((await call(a, { action: 'evaluate', tabId: id, expression: 'document.querySelector("#async-box")?.textContent' })).data.result, 'ASYNC_READY_881')
    console.log('  ok async wait and interaction failure marker')

    // P2-10: password contenteditable + nested child redaction + script non-leak
    await call(a, { action: 'navigate', tabId: id, url: base + '/ce-secret' })
    const ceSnap = (await call(a, { action: 'snapshot', tabId: id })).data
    const pwCe = ceSnap.elements.find(e => e.selector === '#pw-ce')
    const pwCeChild = ceSnap.elements.find(e => e.selector === '#pw-ce-child')
    assert.ok(pwCe, 'snapshot must include #pw-ce')
    assert.ok(pwCeChild, 'snapshot must include #pw-ce-child')
    assert.equal(pwCe.value, '[REDACTED]')
    assert.equal(pwCe.name, '密文框')
    assert.equal(pwCeChild.value, '[REDACTED]')
    assert.equal(JSON.stringify(ceSnap).includes('CE_PW_SECRET_662'), false)
    const ceTextAll = (await call(a, { action: 'text', tabId: id })).data
    assert.ok(ceTextAll.text.includes('[REDACTED]'), 'whole-page text must contain [REDACTED]')
    assert.equal(ceTextAll.text.includes('CE_PW_SECRET_662'), false)
    assert.equal(ceTextAll.text.includes('INLINE_SCRIPT_MARKER_661'), false)
    const ceTextChild = (await call(a, { action: 'text', tabId: id, selector: '#pw-ce-child' })).data
    assert.ok(ceTextChild.text.includes('[REDACTED]'), '#pw-ce-child text must contain [REDACTED]')
    assert.equal(ceTextChild.text.includes('CE_PW_SECRET_662'), false)
    assert.equal(ceTextChild.text.includes('INLINE_SCRIPT_MARKER_661'), false)
    await call(a, { action: 'navigate', tabId: id, url: base + '/login-script' })
    const loginText = (await call(a, { action: 'text', tabId: id })).data
    assert.ok(loginText.text.includes('Login page'))
    assert.equal(loginText.text.includes('LOGIN_SCRIPT_663'), false)
    console.log('  ok P2-10 password contenteditable and script isolation')

    // P1-8: oversized fullPage screenshot rejected before capture
    await call(a, { action: 'navigate', tabId: id, url: base + '/huge' })
    const beforeHuge = listShotFiles(shotDir)
    const hugeShot = await rawCall(a, { action: 'screenshot', tabId: id, fullPage: true })
    assert.equal(hugeShot.isError, true)
    const hugePayload = JSON.parse(hugeShot.content[0].text)
    assert.equal(hugePayload.ok, false)
    assert.equal(hugePayload.untrustedWebContent, true)
    assert.match(String(hugePayload.error), /pixel limits|exceeds|dimensions/i)
    assert.deepEqual(listShotFiles(shotDir), beforeHuge, 'oversized fullPage screenshot must not write file')
    assert.deepEqual(hugeShotsAfter.length, hugeShotsBefore.length + 3)
    console.log('  ok P1-8 huge fullPage screenshot rejected pre-capture')

    // P2-9 completeness check for all 16 non-close actions
    const expectedUntrusted = [
      'tabs', 'open', 'navigate', 'select', 'wait', 'snapshot', 'text', 'screenshot',
      'console', 'scroll', 'click', 'hover', 'fill', 'press', 'select_option', 'evaluate'
    ]
    for (const act of expectedUntrusted) {
      assert.ok(untrustedChecked.has(act), 'missing untrustedWebContent:true check for ' + act)
    }

    // P1-6: window.open ownership inheritance vs user-shared non-propagation
    await call(a, { action: 'evaluate', tabId: id, expression: 'window.open(' + JSON.stringify(base + '/popup-a') + ', "_blank"); true' })
    const popupA = await waitUntil(async () => {
      const listA = (await call(a, { action: 'tabs' })).data.tabs
      return listA.find(t => t.url.endsWith('/popup-a') && !t.loading)
    }, 'popup-a owned by taskA')
    assert.equal(popupA.owned, true)
    assert.equal(popupA.shared, false)
    const bTabsAfterPopupA = (await call(b, { action: 'tabs' })).data.tabs
    assert.equal(bTabsAfterPopupA.some(t => t.id === popupA.id || t.url.endsWith('/popup-a')), false)
    await reject(b, { action: 'text', tabId: popupA.id })
    const closePopupA = await call(a, { action: 'close', tabId: popupA.id })
    assert.equal(closePopupA.data.ok, true)
    assert.equal('untrustedWebContent' in closePopupA.data, false, 'close ok must not carry untrustedWebContent')

    tabs.setTabAgentShared(user, true)
    await execInTab(user, 'window.open(' + JSON.stringify(base + '/popup-u') + ', "_blank"); true')
    const popupU = await waitUntil(() => {
      const snap = tabs.snapshot().tabs
      return snap.find(t => t.url.endsWith('/popup-u') && !t.loading)
    }, 'popup-u opened from shared user tab')
    const popupURec = tabs.agentBridge().getTab(popupU.id)
    assert.ok(popupURec)
    assert.notEqual(popupURec.agentShared, true)
    assert.equal(popupURec.ownerTaskId, undefined)
    const aTabsAfterPopupU = (await call(a, { action: 'tabs' })).data.tabs
    assert.equal(aTabsAfterPopupU.some(t => t.id === popupU.id || t.url.endsWith('/popup-u')), false)
    await reject(a, { action: 'text', tabId: popupU.id })
    await tabs.closeTab(popupU.id)
    console.log('  ok P1-6 window.open ownership inheritance and shared non-propagation')

    // P0-2: user and cross-task session isolation (cookies + localStorage)
    tabs.setTabAgentShared(user, false)
    await tabs.navigate({ tabId: user, address: base + '/iso?init=user' })
    await waitTabLoaded(user, 'user isolation tab load')
    const userInit = await execInTab(user, '({ cookie: document.cookie, ls: localStorage.getItem("u") })')
    assert.ok(String(userInit.cookie).includes('USER_COOKIE_771'), 'user tab cookie precondition')
    assert.equal(userInit.ls, 'USER_LS_772', 'user tab localStorage precondition')
    const isoTabA = (await call(a, { action: 'open', url: base + '/iso' })).data.tabId
    const aIso1 = (await call(a, { action: 'evaluate', tabId: isoTabA, expression: '({ cookie: document.cookie, ls: localStorage.getItem("u") })' })).data.result
    assert.equal(String(aIso1.cookie).includes('USER_COOKIE_771'), false, 'taskA must not see user cookie')
    assert.equal(aIso1.ls, null, 'taskA must not see user localStorage')
    const aIsoWrite = (await call(a, { action: 'evaluate', tabId: isoTabA, expression: 'document.cookie = "a=TASK_A_COOKIE_773; path=/"; document.cookie' })).data.result
    assert.ok(String(aIsoWrite).includes('TASK_A_COOKIE_773'), 'taskA cookie write precondition')
    const isoTabB = (await call(b, { action: 'open', url: base + '/iso' })).data.tabId
    const bIso = (await call(b, { action: 'evaluate', tabId: isoTabB, expression: 'document.cookie' })).data.result
    assert.equal(String(bIso).includes('TASK_A_COOKIE_773'), false, 'taskB must not see taskA cookie')
    assert.equal(String(bIso).includes('USER_COOKIE_771'), false, 'taskB must not see user cookie')
    await call(b, { action: 'close', tabId: isoTabB })
    tabs.setTabAgentShared(user, true)
    const aSharedIso = (await call(a, { action: 'evaluate', tabId: user, expression: '({ cookie: document.cookie, ls: localStorage.getItem("u") })' })).data.result
    assert.ok(String(aSharedIso.cookie).includes('USER_COOKIE_771'), 'taskA must read USER_COOKIE_771 on shared user tab')
    await call(a, { action: 'close', tabId: isoTabA })
    console.log('  ok P0-2 user and cross-task session isolation')

    // P1-5: console capture gating, filtering, clearConsole, disabled window, navigation clearing
    tabs.setTabAgentShared(user, false)
    state.enabled = true
    state.allowUserTabs = false
    await tabs.navigate({ tabId: user, address: base + '/console' })
    await waitTabLoaded(user, 'console test tab load')
    await execInTab(user, 'console.error("PRE_SHARE_LOG_551"); true')
    await sleep(80)
    tabs.setTabAgentShared(user, true)
    const preShareConsole = (await call(a, { action: 'console', tabId: user })).data
    assert.equal(JSON.stringify(preShareConsole.entries).includes('PRE_SHARE_LOG_551'), false, 'pre-share log must not appear after sharing')
    await execInTab(user, 'console.warn("POST_SHARE_WARN_552"); console.error("POST_SHARE_ERR_553"); true')
    const postShareEntries = await waitUntil(async () => {
      const entries = (await call(a, { action: 'console', tabId: user })).data.entries
      return entries.some(e => e.message.includes('POST_SHARE_WARN_552')) && entries.some(e => e.message.includes('POST_SHARE_ERR_553')) ? entries : null
    }, 'post-share console warn and error')
    assert.ok(postShareEntries.some(e => e.level === 'warning' && e.message.includes('POST_SHARE_WARN_552')))
    assert.ok(postShareEntries.some(e => e.level === 'error' && e.message.includes('POST_SHARE_ERR_553')))
    const errOnlyConsole = (await call(a, { action: 'console', tabId: user, level: 'error' })).data
    assert.equal(errOnlyConsole.entries.length, 1)
    assert.ok(errOnlyConsole.entries[0].message.includes('POST_SHARE_ERR_553'))
    assert.equal(JSON.stringify(errOnlyConsole.entries).includes('POST_SHARE_WARN_552'), false)
    const clearedConsole = (await call(a, { action: 'console', tabId: user, clearConsole: true })).data
    assert.ok(clearedConsole.entries.length >= 2)
    const emptyAfterClear = (await call(a, { action: 'console', tabId: user })).data
    assert.equal(emptyAfterClear.entries.length, 0)

    // Also verify isAllUserTabsShared capture & clearSharedConsoleLogs(false)
    const allUserTab = tabs.newTab()
    await tabs.navigate({ tabId: allUserTab, address: base + '/console' })
    await waitTabLoaded(allUserTab, 'all-user-tabs console test load')
    state.allowUserTabs = true
    await execInTab(allUserTab, 'console.warn("ALL_USER_TABS_LOG_556"); true')
    await waitUntil(async () => {
      const entries = (await call(a, { action: 'console', tabId: allUserTab })).data.entries
      return entries.some(e => e.message.includes('ALL_USER_TABS_LOG_556'))
    }, 'all-user-tabs console capture')
    state.allowUserTabs = false
    tabs.agentBridge().clearSharedConsoleLogs(false)
    assert.equal(tabs.agentBridge().getTab(allUserTab).consoleLogs.length, 0)
    await tabs.closeTab(allUserTab)

    // Total switch disabled window must not capture console logs even on shared tab
    assert.equal(tabs.agentBridge().getTab(user).agentShared, true)
    state.enabled = false
    tabs.agentBridge().clearSharedConsoleLogs(true)
    await execInTab(user, 'console.error("DISABLED_WINDOW_LOG_554"); true')
    await sleep(100)
    state.enabled = true
    const afterDisabledConsole = (await call(a, { action: 'console', tabId: user })).data
    assert.equal(afterDisabledConsole.entries.length, 0, 'disabled window console entries count=' + afterDisabledConsole.entries.length)
    assert.equal(JSON.stringify(afterDisabledConsole.entries).includes('DISABLED_WINDOW_LOG_554'), false)

    // Trigger after re-enable, then cross-document navigate must clear console
    await execInTab(user, 'console.error("BEFORE_NAV_LOG_555"); true')
    await waitUntil(async () => {
      const entries = (await call(a, { action: 'console', tabId: user })).data.entries
      return entries.some(e => e.message.includes('BEFORE_NAV_LOG_555'))
    }, 'post-reenable console log')
    await call(a, { action: 'navigate', tabId: user, url: base + '/console-next' })
    const afterNavConsole = (await call(a, { action: 'console', tabId: user })).data
    assert.equal(afterNavConsole.entries.length, 0, 'after-navigate console entries count=' + afterNavConsole.entries.length)
    assert.equal(JSON.stringify(afterNavConsole.entries).includes('BEFORE_NAV_LOG_555'), false)
    console.log('  ok P1-5 console gating, filtering, clearConsole, disabled window and nav clear')

    // P1-3 + P1-N3: concurrent revoke, revokeAll, live policy & MCP batch response stripping
    tabs.setTabAgentShared(user, true)
    await tabs.navigate({ tabId: user, address: base + '/private' })
    await waitTabLoaded(user, 'user private page reload for revoke tests')
    await call(a, { action: 'evaluate', tabId: user, expression: 'window.__ranAfterRevoke = undefined; window.__ranAfterRevokeAll = undefined; true' })

    // 1) Concurrent 350ms lock holder + queued write, revoked by setTabAgentShared(user, false)
    const hold1 = rawCall(a, { action: 'evaluate', tabId: user, expression: 'new Promise(r => setTimeout(() => r("hold1"), 350))' })
    await sleep(80)
    let queued1Done = false
    const queued1 = rawCall(a, { action: 'evaluate', tabId: user, expression: 'window.__ranAfterRevoke = true; "bad"' }).then(res => { queued1Done = true; return res })
    await sleep(50)
    assert.equal(queued1Done, false, 'queued evaluate must still be pending before revoke')
    tabs.setTabAgentShared(user, false)
    const [hold1Res, queued1Res] = await Promise.all([hold1, queued1])
    assert.equal(queued1Res.isError, true, 'queued evaluate must fail when sharing revoked')
    assert.equal(hold1Res.isError, true, 'in-flight evaluate must abort when sharing revoked')
    tabs.setTabAgentShared(user, true)
    const afterShareRevoke = (await call(a, { action: 'evaluate', tabId: user, expression: '({ isUndefined: window.__ranAfterRevoke === undefined, kind: typeof window.__ranAfterRevoke })' })).data.result
    assert.equal(afterShareRevoke.isUndefined, true)
    assert.equal(afterShareRevoke.kind, 'undefined')

    // 2) Queued operation aborted via controller.revokeAll('test revoke')
    const hold2 = rawCall(a, { action: 'evaluate', tabId: user, expression: 'new Promise(r => setTimeout(() => r("hold2"), 350))' })
    await sleep(80)
    let queued2Done = false
    const queued2 = rawCall(a, { action: 'evaluate', tabId: user, expression: 'window.__ranAfterRevokeAll = true; "bad2"' }).then(res => { queued2Done = true; return res })
    await sleep(50)
    assert.equal(queued2Done, false, 'second queued evaluate must still be pending before revokeAll')
    controller.revokeAll('test revoke')
    const [hold2Res, queued2Res] = await Promise.all([hold2, queued2])
    assert.equal(hold2Res.isError, true)
    assert.equal(queued2Res.isError, true)
    assert.match(JSON.parse(queued2Res.content[0].text).error, /test revoke|取消/)
    const afterRevokeAll = (await call(a, { action: 'evaluate', tabId: user, expression: '({ isUndefined: window.__ranAfterRevokeAll === undefined, kind: typeof window.__ranAfterRevokeAll })' })).data.result
    assert.equal(afterRevokeAll.isUndefined, true)
    assert.equal(afterRevokeAll.kind, 'undefined')

    // 3) P1-N3 batch JSON-RPC response stripping on shared tab revoke (text + ImageContent)
    tabs.setTabAgentShared(user, true)
    let batch1SawMarker = false
    let batch1SawImage = false
    let batch1RevokeTimer = null
    onBrowserResult = async (tid, callArgs, res) => {
      if (tid !== 'taskA') return
      if (callArgs.action === 'text' && callArgs.tabId === user && String(res.text || '').includes('PRIVATE_BROWSER_MARKER_82939')) {
        batch1SawMarker = true
      }
      if (callArgs.action === 'screenshot' && callArgs.tabId === user && res.ok && typeof res.imageBase64 === 'string' && res.imageBase64.length > 0) {
        batch1SawImage = true
        batch1RevokeTimer = setTimeout(() => tabs.setTabAgentShared(user, false), 40)
      }
    }
    const batch1Res = await rpcBatch(a, [
      { jsonrpc: '2.0', id: 'b1-text', method: 'tools/call', params: { name: 'agentdeck_browser', arguments: { action: 'text', tabId: user } } },
      { jsonrpc: '2.0', id: 'b1-shot', method: 'tools/call', params: { name: 'agentdeck_browser', arguments: { action: 'screenshot', tabId: user } } },
      { jsonrpc: '2.0', id: 'b1-wait', method: 'tools/call', params: { name: 'agentdeck_browser', arguments: { action: 'wait', tabId: user, waitFor: 'ms', ms: 300 } } }
    ])
    clearTimeout(batch1RevokeTimer)
    onBrowserResult = null
    assert.equal(batch1SawMarker, true, 'batch item 1 must have produced page text before revoke stripping')
    assert.equal(batch1SawImage, true, 'batch item 2 must have produced ImageContent before revoke stripping')
    assert.equal(batch1Res.batch.length, 3)
    assert.equal(batch1Res.rawText.includes('PRIVATE_BROWSER_MARKER_82939'), false, 'stripped batch must not leak page marker')
    assert.equal(batch1Res.rawText.includes('"type":"image"'), false, 'stripped batch must not leak ImageContent')
    assert.equal(batch1Res.batch.some(item => (item.result?.content || []).some(c => c.type === 'image')), false)
    for (const idx of [0, 1]) {
      assert.equal(batch1Res.batch[idx].result.isError, true)
      assert.equal(batch1Res.batch[idx].result.content.length, 1)
      assert.equal(batch1Res.batch[idx].result.content[0].type, 'text')
      assert.ok(batch1Res.batch[idx].result.content[0].text.includes('批量响应中的网页结果已清除'))
    }
    assert.equal(batch1Res.batch[2].result.isError, true)
    assert.equal(batch1Res.batch[2].result.content.length, 1)
    assert.equal(batch1Res.batch[2].result.content[0].type, 'text')
    assert.match(batch1Res.batch[2].result.content[0].text, /权限已撤销|撤销|取消/)

    // 4) P1-N3 batch JSON-RPC response stripping on live state.enabled = false during batch
    state.enabled = true
    tabs.setTabAgentShared(user, true)
    let batch2SawMarker = false
    let batch2DisableTimer = null
    onBrowserResult = async (tid, callArgs, res) => {
      if (tid !== 'taskA') return
      if (callArgs.action === 'text' && callArgs.tabId === user && String(res.text || '').includes('PRIVATE_BROWSER_MARKER_82939')) {
        batch2SawMarker = true
        batch2DisableTimer = setTimeout(() => { state.enabled = false }, 40)
      }
    }
    const batch2Res = await rpcBatch(a, [
      { jsonrpc: '2.0', id: 'b2-text', method: 'tools/call', params: { name: 'agentdeck_browser', arguments: { action: 'text', tabId: user } } },
      { jsonrpc: '2.0', id: 'b2-wait', method: 'tools/call', params: { name: 'agentdeck_browser', arguments: { action: 'wait', tabId: user, waitFor: 'ms', ms: 250 } } }
    ])
    clearTimeout(batch2DisableTimer)
    onBrowserResult = null
    state.enabled = true
    tabs.setTabAgentShared(user, false)
    assert.equal(batch2SawMarker, true)
    assert.equal(batch2Res.batch.length, 2)
    assert.equal(batch2Res.rawText.includes('PRIVATE_BROWSER_MARKER_82939'), false, 'disabled-policy batch must not leak page marker')
    assert.equal(batch2Res.batch[0].result.isError, true)
    assert.ok(batch2Res.batch[0].result.content[0].text.includes('批量响应中的网页结果已清除'))
    assert.equal(batch2Res.batch[1].result.isError, true)

    // 5) P1-N3 revoke-then-regrant staleness (epoch bump invalidates cached batch result even if re-shared) + P2-N5 batch close exemption
    tabs.setTabAgentShared(user, true)
    let batch3Toggled = false
    let batch3Timer = null
    onBrowserResult = async (tid, callArgs, res) => {
      if (tid !== 'taskA') return
      if (callArgs.action === 'text' && callArgs.tabId === user && String(res.text || '').includes('PRIVATE_BROWSER_MARKER_82939')) {
        batch3Timer = setTimeout(() => {
          tabs.setTabAgentShared(user, false)
          tabs.setTabAgentShared(user, true)
          batch3Toggled = true
        }, 40)
      }
    }
    const batch3Res = await rpcBatch(a, [
      { jsonrpc: '2.0', id: 'b3-text', method: 'tools/call', params: { name: 'agentdeck_browser', arguments: { action: 'text', tabId: user } } },
      { jsonrpc: '2.0', id: 'b3-wait', method: 'tools/call', params: { name: 'agentdeck_browser', arguments: { action: 'wait', tabId: user, waitFor: 'ms', ms: 200 } } }
    ])
    clearTimeout(batch3Timer)
    onBrowserResult = null
    tabs.setTabAgentShared(user, false)
    assert.equal(batch3Toggled, true)
    assert.equal(batch3Res.rawText.includes('PRIVATE_BROWSER_MARKER_82939'), false, 'revoke-then-regrant batch must strip stale page text')
    assert.equal(batch3Res.batch[0].result.isError, true)
    const batchCloseTab = (await call(a, { action: 'open', url: base + '/one' })).data.tabId
    const batchCloseRes = await rpcBatch(a, [
      { jsonrpc: '2.0', id: 'bc-close', method: 'tools/call', params: { name: 'agentdeck_browser', arguments: { action: 'close', tabId: batchCloseTab } } },
      { jsonrpc: '2.0', id: 'bc-tabs', method: 'tools/call', params: { name: 'agentdeck_browser', arguments: { action: 'tabs' } } }
    ])
    assert.equal(batchCloseRes.batch[0].result.isError, false, 'P2-N5 batch close success must remain ok when policy is enabled')
    assert.equal(batchCloseRes.batch[1].result.isError, false)
    console.log('  ok P1-3 concurrent revoke/revokeAll, P1-N3 batch revoke/regrant & P2-N5 batch close')

    // Read-only restrictions + capture read-only screenshot path for closeAll cleanup check
    const ro = await server.registerRun(binding('readonly', 'consult', true))
    for (const action of ['click', 'fill', 'press', 'hover', 'select_option', 'evaluate']) await reject(ro, { action, tabId: id })
    const own = (await call(ro, { action: 'open', url: base + '/readonly' })).data.tabId
    for (const action of ['snapshot', 'text', 'screenshot', 'console', 'scroll']) {
      const roRes = await call(ro, { action, tabId: own })
      if (action === 'screenshot') {
        assert.ok(fs.existsSync(roRes.data.path))
        shotPaths.push(roRes.data.path)
      }
    }
    await call(ro, { action: 'navigate', tabId: own, url: base + '/readonly2' })
    const roClose = await call(ro, { action: 'close', tabId: own })
    assert.equal(roClose.data.ok, true)
    assert.equal('untrustedWebContent' in roClose.data, false)
    tabs.setTabAgentShared(user, true)
    for (const action of ['snapshot', 'text', 'scroll']) await call(ro, { action, tabId: user })
    for (const action of ['navigate', 'close', 'select']) await reject(ro, { action, tabId: user })
    await reject(ro, { action: 'console', tabId: user, clearConsole: true })
    for (const url of ['file:///C:/x', 'javascript:alert(1)', 'chrome://version', 'http://user:password@localhost/']) await reject(a, { action: 'navigate', tabId: id, url })
    console.log('  ok read-only restrictions and shot tracking')

    // Closing the last remaining tab (triggers clearIfUnused -> clearAll) must still return ok: true
    await tabs.closeTab(user)
    assert.equal(tabs.snapshot().tabs.length, 1)
    const lastClose = await call(a, { action: 'close', tabId: id })
    assert.equal(lastClose.data.ok, true)
    assert.equal(lastClose.result.isError, false)
    assert.equal('untrustedWebContent' in lastClose.data, false)
    assert.equal(tabs.snapshot().tabs.length, 0)
    await tabs.closeAll()
    for (const file of shotPaths) assert.equal(fs.existsSync(file), false, 'all screenshots including read-only must be deleted: ' + file)
    console.log('  ok last-tab close, untrustedWebContent omission on close, and screenshot cleanup')

    // P0-1 + P2-N4: Real TaskStore + createTurnEvents + DoomWindow disk persistence & redaction
    const eventStore = new TaskStore(eventStoreDir)
    const makeTurnHarness = (taskId, opts = {}) => {
      const owner = { pid: process.pid, instance: 'browser-smoke', token: 'owner-' + taskId }
      const claim = { taskId, runId: 'run-' + taskId, owner }
      eventStore.update(taskId, { status: 'running', runId: claim.runId, executionOwner: owner })
      const router = new SessionTurnRouter()
      router.legacy = false
      const life = new TurnLifecycle({ taskId, initialStatus: 'running' })
      const noop = () => {}
      let turnSeq = 0
      const makeEvents = createTurnEvents({
        taskOf: tid => eventStore.get(tid),
        updateIf: (...args) => eventStore.updateIf(...args),
        lifecycle: () => life,
        claimOf: () => claim,
        isCurrentRun: candidate => Boolean(candidate && eventStore.get(candidate.taskId)?.runId === candidate.runId),
        stagePendingEvents: (...args) => eventStore.stagePendingEvents(...args),
        appendEvents: (...args) => eventStore.appendEvents(...args),
        clearPendingEvents: (...args) => eventStore.clearPendingEvents(...args),
        touchWatchdog: noop,
        sniffDelegates: noop,
        observeToolCall: opts.observeToolCall || noop,
        pushEvent: opts.pushEvent || noop,
        pushTask: noop,
        askPermission: opts.askPermission || (async () => ({ decision: 'deny' })),
        isCancelling: () => false,
        isShuttingDown: () => false,
        register: noop,
        revoke: batcher => batcher.dispose(),
        forget: noop
      })
      const runTurn = async (emitFn) => {
        const seq = ++turnSeq
        const stamp = { id: 'turn-' + taskId + '-' + seq, seq, taskId, runId: claim.runId }
        const token = life.begin()
        let finishTurn
        const donePromise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('turn flush timeout: ' + stamp.id)), 5000)
          finishTurn = (res) => { clearTimeout(timer); resolve(res) }
        })
        const events = makeEvents({
          taskId,
          router,
          claim,
          token,
          stamp,
          onTurnEnd: finishTurn
        })
        router.openTurn({
          taskId,
          seq,
          stamp,
          generation: token.generation,
          claim,
          token,
          events,
          onRevoked: () => {}
        })
        await emitFn(events)
        events.onTurnEnd({ ok: true, response: 'ok-' + seq })
        const result = await donePromise
        assert.equal(result.ok, true)
      }
      return { claim, router, life, runTurn }
    }

    try {
      // P0-1: Real disk events.jsonl redaction (Codex, Claude + dup + cross-turn, orphan generic/empty/fallback, normal control)
      const redactTask = eventStore.create({ title: 'p0-1 redact', prompt: 'redact', workdir: '', backend: 'claude' })
      const redactHarness = makeTurnHarness(redactTask.id)
      await redactHarness.runTurn((ev) => {
        const now = Date.now()
        // a) Codex-style started + result
        ev.onEvent({
          ts: now,
          kind: 'tool',
          text: 'agentdeck_browser',
          data: {
            phase: 'started',
            toolId: 'codex-1',
            name: 'agentdeck_browser',
            args: JSON.stringify({ action: 'fill', tabId: id, selector: '#secret', text: 'LOG_PW_SECRET_991', url: 'https://codex-secret.example/p' })
          }
        })
        ev.onEvent({
          ts: now + 1,
          kind: 'tool',
          text: 'agentdeck_browser',
          data: {
            phase: 'result',
            toolId: 'codex-1',
            ok: true,
            durationMs: 25,
            preview: 'LOG_PW_SECRET_991 https://codex-secret.example/p',
            output: JSON.stringify({ ok: true, untrustedWebContent: true, text: 'LOG_DOM_SECRET_992', url: 'https://codex-secret.example/p' })
          }
        })
        // b) Claude-style started + first anonymous result + duplicate anonymous result + delta under tracked toolId
        ev.onEvent({
          ts: now + 2,
          kind: 'tool',
          text: 'mcp__agentdeck__agentdeck_browser',
          data: {
            phase: 'started',
            toolId: 'tu1',
            name: 'mcp__agentdeck__agentdeck_browser',
            input: { action: 'fill', tabId: id, selector: '#secret', text: 'CLAUDE_INPUT_SECRET_990' }
          }
        })
        ev.onEvent({
          ts: now + 3,
          kind: 'tool',
          text: '',
          data: { phase: 'result', toolId: 'tu1', ok: true, output: 'LOG_CLAUDE_1' }
        })
        ev.onEvent({
          ts: now + 4,
          kind: 'tool',
          text: '',
          data: { phase: 'result', toolId: 'tu1', ok: true, output: 'LOG_CLAUDE_DUP_2' }
        })
        ev.onEvent({
          ts: now + 5,
          kind: 'text',
          type: 'tool.input.delta',
          text: 'LOG_CLAUDE_DELTA_994',
          data: { toolId: 'tu1' }
        })
        // c) Orphan results with empty name / generic fallback name / display fallback name (no start frame)
        ev.onEvent({
          ts: now + 6,
          kind: 'tool',
          text: '',
          data: { phase: 'result', ok: false, output: '{"untrustedWebContent":true,"text":"LOG_ORPHAN_4"}' }
        })
        ev.onEvent({
          ts: now + 7,
          kind: 'tool',
          text: 'dsh 工具调用',
          data: { phase: 'result', ok: true, preview: '{"untrustedWebContent":true,"text":"LOG_ORPHAN_4"}', result: { untrustedWebContent: true, text: 'LOG_ORPHAN_4' } }
        })
        ev.onEvent({
          ts: now + 8,
          kind: 'tool',
          text: '浏览器操作',
          data: { phase: 'started', toolId: 'fallback-1', args: { action: 'snapshot', tabId: id } }
        })
        ev.onEvent({
          ts: now + 9,
          kind: 'tool',
          text: '浏览器快照结果',
          data: { phase: 'result', ok: true, preview: 'C:\\tmp\\agentdeck-browser-shots\\1\\snap.png LOG_ORPHAN_PATH_4B' }
        })
        // d) Normal tool control group (Read / Bash)
        ev.onEvent({
          ts: now + 10,
          kind: 'tool',
          text: 'Read',
          data: { phase: 'started', toolId: 'normal-read-1', name: 'Read', input: { file_path: 'README.md' } }
        })
        ev.onEvent({
          ts: now + 11,
          kind: 'tool',
          text: 'Read',
          data: { phase: 'result', toolId: 'normal-read-1', ok: true, output: 'NORMAL_TOOL_KEEP_5' }
        })
        ev.onEvent({
          ts: now + 12,
          kind: 'tool',
          text: 'Bash',
          data: { phase: 'started', toolId: 'normal-bash-1', name: 'Bash', input: { command: 'echo NORMAL_TOOL_KEEP_5' } }
        })
        ev.onEvent({
          ts: now + 13,
          kind: 'tool',
          text: 'Bash',
          data: { phase: 'result', toolId: 'normal-bash-1', ok: true, output: 'NORMAL_TOOL_KEEP_5' }
        })
      })
      // Turn 2 on same taskId: cross-turn late anonymous result with same toolId 'tu1'
      await redactHarness.runTurn((ev) => {
        ev.onEvent({
          ts: Date.now(),
          kind: 'tool',
          text: '',
          data: { phase: 'result', toolId: 'tu1', ok: true, output: 'LOG_CLAUDE_CROSS_3' }
        })
      })
      eventStore.flush()
      const redactEventsFile = path.join(eventStoreDir, 'tasks', redactTask.id, 'events.jsonl')
      assert.equal(fs.existsSync(redactEventsFile), true, 'events.jsonl must exist on disk')
      const redactDiskRaw = fs.readFileSync(redactEventsFile, 'utf8')
      const redactPersisted = redactDiskRaw.trim().split('\n').map(line => JSON.parse(line))
      for (const forbidden of [
        'LOG_PW_SECRET_991',
        'LOG_DOM_SECRET_992',
        'codex-secret.example',
        'CLAUDE_INPUT_SECRET_990',
        'LOG_CLAUDE_1',
        'LOG_CLAUDE_DUP_2',
        'LOG_CLAUDE_CROSS_3',
        'LOG_CLAUDE_DELTA_994',
        'LOG_ORPHAN_4',
        'LOG_ORPHAN_PATH_4B'
      ]) {
        assert.equal(redactDiskRaw.includes(forbidden), false, 'disk events.jsonl must not contain sensitive sentinel: ' + forbidden)
      }
      assert.ok(redactDiskRaw.includes('"args":"action=fill"'), 'disk events.jsonl must preserve safe action=fill metadata')
      assert.ok(redactDiskRaw.includes('"args":"action=snapshot"'), 'disk events.jsonl must preserve fallback display-title action=snapshot metadata')
      assert.ok(redactDiskRaw.includes('"ok":true'), 'disk events.jsonl must preserve ok:true metadata')
      assert.ok(redactDiskRaw.includes('"ok":false'), 'disk events.jsonl must preserve ok:false metadata')
      assert.ok(redactDiskRaw.includes('浏览器操作已完成（内容已隐藏）'))
      assert.ok(redactDiskRaw.includes('浏览器操作失败（内容已隐藏）'))
      assert.ok(redactPersisted.some(e => e.kind === 'tool' && e.text === 'mcp__agentdeck__agentdeck_browser'))
      assert.ok(redactPersisted.some(e => e.kind === 'tool' && e.text === 'Read' && JSON.stringify(e).includes('NORMAL_TOOL_KEEP_5')), 'Read tool must not be falsely redacted')
      assert.ok(redactPersisted.some(e => e.kind === 'tool' && e.text === 'Bash' && JSON.stringify(e).includes('NORMAL_TOOL_KEEP_5')), 'Bash tool must not be falsely redacted')
      const redactPendingDir = path.join(eventStoreDir, 'tasks', redactTask.id, 'pending-events')
      assert.equal(fs.existsSync(redactPendingDir) ? fs.readdirSync(redactPendingDir).length : 0, 0)

      // P0-1 extra: AGY stdout/transcript forward & reverse interleaving with unnamed wait+text
      const agyBrainDir = path.join(process.env.SMOKE_DIR, 'agy-brain')
      const prevBrainEnv = process.env.AGENTDECK_AGY_BRAIN_DIR
      process.env.AGENTDECK_AGY_BRAIN_DIR = agyBrainDir
      try {
        for (const reverse of [false, true]) {
          const convId = 'smoke-agy-' + (reverse ? 'rev' : 'fwd')
          const logsDir = path.join(agyBrainDir, convId, '.system_generated', 'logs')
          fs.mkdirSync(logsDir, { recursive: true })
          const tFile = path.join(logsDir, 'transcript.jsonl')
          const sanitizer = createBrowserToolEventSanitizer('task-' + convId)
          const emitted = []
          const steps = {
            startedTools: new Map([[10, { name: 'run_command', edit: null }]]),
            completedTools: new Set(),
            startedCheckpoints: new Set(),
            completedCheckpoints: new Set(),
            openToolSteps: new Map([[10, { name: 'run_command', label: 'bg', startedAt: Date.now() }]]),
            agentStepTexts: new Map(),
            stdoutTextSteps: new Set(),
            sideChannelTextSteps: new Set(),
            anonymousStepSeq: -1,
            streamedSteps: () => []
          }
          const settlement = { sessionId: convId, settled: false, baseMaxStepIndex: 10, emit: (e) => emitted.push(sanitizer.sanitize({ ts: Date.now(), ...e })), pushDelegation: () => {} }
          const usage = { activeModel: 'm', stepUsages: new Map(), recordStepUsage: () => {}, emitStepUsageSums: () => undefined }
          const bg = { bgWaiting: false, bgTasks: new Map(), bgTasksByStep: new Map(), handledSystemSteps: new Set(), registerBg: () => 'id', removeBgTask: () => {}, popOldestBgTask: () => {}, wakeBg: () => {}, enterBgWait: () => {}, bgSnapshot: () => null, refreshBgLogActivity: () => false }
          const tr = createAgyTranscriptState({ onEvent: () => {}, onTurnEnd: () => {} }, usage, steps, settlement, bg)
          tr.holActive = true
          const browserCall = { args: { text: 'AGY_WAIT_SECRET_' + 'x'.repeat(250), action: 'wait' } }
          const cmdCall = { name: 'run_command', args: { CommandLine: 'echo ok' } }
          fs.writeFileSync(tFile, JSON.stringify({ step_index: 11, type: 'PLANNER_RESPONSE', status: 'DONE', content: '', tool_calls: reverse ? [browserCall, cmdCall] : [cmdCall, browserCall] }) + '\n')
          tr.pollTranscript(false)
          steps.completedTools.add(10)
          steps.openToolSteps.delete(10)
          const step12Name = reverse ? 'agentdeck_browser' : 'run_command'
          steps.startedTools.set(12, { name: step12Name, edit: null })
          steps.openToolSteps.set(12, { name: step12Name, label: step12Name, startedAt: Date.now() })
          const browserRes = JSON.stringify({ untrustedWebContent: true, ok: true, url: 'https://agy.invalid/AGY_PROBE_SECRET', title: 'AGY_PROBE_SECRET', waitFor: 'text' })
          const cmdRes = 'AGY_CMD_KEEP_888'
          const row12 = reverse
            ? { step_index: 12, type: 'GENERIC', status: 'DONE', content: browserRes }
            : { step_index: 12, type: 'GENERIC', status: 'RUNNING', content: 'running background task with task id: ' + convId + '/task-12' }
          const row13 = reverse
            ? { step_index: 13, type: 'GENERIC', status: 'DONE', content: cmdRes }
            : { step_index: 13, type: 'GENERIC', status: 'DONE', content: browserRes }
          fs.appendFileSync(tFile, JSON.stringify(row12) + '\n' + JSON.stringify(row13) + '\n')
          tr.pollTranscript(false)
          tr.clearHolTimers()
          const dump = JSON.stringify(emitted)
          assert.equal(dump.includes('AGY_PROBE_SECRET'), false)
          assert.equal(dump.includes('AGY_WAIT_SECRET_'), false)
          assert.equal(tr.pendingTranscriptToolCalls.length, 0)
          if (reverse) {
            const s13 = emitted.find(e => e.data?.toolId === '13' && e.data?.phase === 'result')
            assert.equal(s13?.text, 'run_command')
            assert.equal(s13?.data?.preview, cmdRes)
          } else {
            const s13Start = emitted.find(e => e.data?.toolId === '13' && e.data?.phase === 'started')
            assert.equal(s13Start?.text, 'agentdeck_browser')
            assert.ok(getRedactedEventCompareKey(s13Start))
          }
        }
      } finally {
        if (prevBrainEnv === undefined) delete process.env.AGENTDECK_AGY_BRAIN_DIR
        else process.env.AGENTDECK_AGY_BRAIN_DIR = prevBrainEnv
      }
      console.log('  ok P0-1 real TaskStore + createTurnEvents disk redaction & AGY interleaving')

      // P2-N4: Goal mode DoomWindow zero false positives + real repeat trigger without plaintext or HMAC hash
      const goalTask = eventStore.create({ title: 'p2-n4 goal doom', prompt: 'doom', workdir: '', backend: 'claude', goalId: 'goal-browser-smoke' })
      const doomPermissions = []
      const doomEvents = []
      let doomObservedCount = 0
      let doomStopCount = 0
      const doomWindow = new DoomWindow({
        taskOf: tid => eventStore.get(tid),
        matches: (tid, expected) => eventStore.matches(tid, expected),
        doomLoopThreshold: () => 3,
        appendEvent: (tid, ev, expected) => eventStore.appendEvent(tid, ev, expected),
        pushEvent: (_tid, ev) => doomEvents.push(ev),
        askPermission: async (tid, req, scope) => {
          doomPermissions.push({ tid, req, scope })
          return { decision: 'deny' }
        },
        isCurrentRun: c => Boolean(c && eventStore.get(c.taskId)?.runId === c.runId),
        stopSession: () => { doomStopCount++ }
      })
      const goalHarness = makeTurnHarness(goalTask.id, {
        observeToolCall: (tid, ev, claim, scope) => {
          doomObservedCount++
          doomWindow.observeToolCall(tid, ev, claim, scope)
        },
        pushEvent: (_tid, ev) => doomEvents.push(ev),
        askPermission: async () => ({ decision: 'deny' })
      })
      // 3 distinct browser fill calls -> must NOT trigger doom-loop approval
      await goalHarness.runTurn(async (ev) => {
        const now = Date.now()
        const distinctInputs = [
          { toolId: 'diff-1', input: { action: 'fill', tabId: 'tab-g', selector: '#f1', text: 'DOOM_DIFF_SECRET_1' } },
          { toolId: 'diff-2', input: { action: 'fill', tabId: 'tab-g', selector: '#f2', text: 'DOOM_DIFF_SECRET_2' } },
          { toolId: 'diff-3', input: { action: 'fill', tabId: 'tab-g', selector: '#f3', text: 'DOOM_DIFF_SECRET_3' } }
        ]
        distinctInputs.forEach((item, i) => {
          ev.onEvent({
            ts: now + i,
            kind: 'tool',
            text: 'agentdeck_browser',
            data: { phase: 'started', toolId: item.toolId, name: 'agentdeck_browser', input: item.input }
          })
        })
        await waitUntil(() => doomObservedCount === 3, 'goal turn 1 observeToolCall flush')
      })
      await sleep(20)
      assert.equal(doomObservedCount, 3, 'goal turn 1 must observe all 3 distinct calls')
      assert.equal(doomPermissions.length, 0, 'distinct browser fill calls must not trigger doom-loop')
      assert.equal(doomEvents.filter(e => e.kind === 'status' && e.data?.stopReason === 'doom_loop').length, 0)

      // 3 identical browser fill calls -> 3rd call MUST trigger doom-loop approval without plaintext or HMAC hash
      await goalHarness.runTurn(async (ev) => {
        const now = Date.now()
        const sameInput = { action: 'fill', tabId: 'tab-g', selector: '#secret', text: 'DOOM_REPEAT_SECRET_777' }
        for (let i = 0; i < 3; i++) {
          ev.onEvent({
            ts: now + i,
            kind: 'tool',
            text: 'agentdeck_browser',
            data: { phase: 'started', toolId: 'same-' + (i + 1), name: 'agentdeck_browser', input: sameInput }
          })
        }
        await waitUntil(() => doomObservedCount === 6 && doomPermissions.length === 1 && doomStopCount === 1, 'goal turn 2 doom-loop trigger')
      })
      eventStore.flush()
      assert.equal(doomPermissions.length, 1, '3 identical browser fill calls must trigger doom-loop approval once')
      assert.equal(doomStopCount, 1, 'denied doom-loop approval must stop session')
      const doomReq = doomPermissions[0].req
      const doomStatus = doomEvents.find(e => e.kind === 'status' && e.data?.stopReason === 'doom_loop')
      assert.ok(doomStatus, 'doom_loop status event must be persisted and pushed')
      assert.equal(doomReq.toolName, 'agentdeck_browser')
      assert.equal(doomReq.input, 'action=fill')
      assert.equal(doomStatus.data.toolName, 'agentdeck_browser')
      assert.equal(doomStatus.data.args, 'action=fill')
      const hexHashRe = /\b[0-9a-f]{16,64}\b/i
      for (const payload of [doomReq.input, doomStatus.data.args, JSON.stringify(doomReq), JSON.stringify(doomStatus.data)]) {
        const str = String(payload)
        assert.equal(str.includes('DOOM_REPEAT_SECRET_777'), false, 'doom-loop must not contain plaintext secret')
        assert.equal(str.includes('#secret'), false, 'doom-loop must not contain selector')
        assert.equal(hexHashRe.test(str), false, 'doom-loop must not leak HMAC compare key: ' + str)
        assert.equal(/compareKey|hmac/i.test(str), false, 'doom-loop must not expose compare key fields')
      }
      const goalEventsFile = path.join(eventStoreDir, 'tasks', goalTask.id, 'events.jsonl')
      const goalDiskRaw = fs.readFileSync(goalEventsFile, 'utf8')
      for (const forbidden of ['DOOM_DIFF_SECRET_1', 'DOOM_DIFF_SECRET_2', 'DOOM_DIFF_SECRET_3', 'DOOM_REPEAT_SECRET_777', '#secret', 'compareKey', 'hmac']) {
        assert.equal(goalDiskRaw.includes(forbidden), false, 'goal events.jsonl must not contain: ' + forbidden)
      }
      assert.equal(hexHashRe.test(goalDiskRaw), false, 'goal events.jsonl must not contain HMAC hash')
      assert.ok(goalDiskRaw.includes('"stopReason":"doom_loop"'))
      assert.ok(goalDiskRaw.includes('"args":"action=fill"'))
      doomWindow.clear()
      console.log('  ok P2-N4 Goal DoomWindow zero false positives and clean repeat trigger')
    } finally {
      eventStore.flush()
      fs.rmSync(eventStoreDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }

    // P1-4: Dead PID screenshot directory reclamation + symlink/junction skip + current PID preserved
    fs.mkdirSync(shotRootDir, { recursive: true })
    fs.mkdirSync(shotOutsideDir, { recursive: true })
    const outsideSentinel = path.join(shotOutsideDir, 'sentinel.txt')
    fs.writeFileSync(outsideSentinel, 'EXTERNAL_JUNCTION_KEEP')
    const isDeadPid = (pid) => {
      try { process.kill(pid, 0); return false }
      catch (err) { return Boolean(err && err.code === 'ESRCH') }
    }
    let deadPid = 0
    for (let i = 0; i < 8 && !deadPid; i++) {
      const proc = spawnSync(process.platform === 'win32' ? 'cmd.exe' : '/bin/true', process.platform === 'win32' ? ['/c', 'exit', '0'] : [])
      if (proc.pid && proc.pid !== process.pid && isDeadPid(proc.pid)) deadPid = proc.pid
    }
    if (!deadPid) {
      for (let cand = 910001; cand < 910200; cand++) {
        if (cand !== process.pid && isDeadPid(cand)) { deadPid = cand; break }
      }
    }
    assert.ok(deadPid > 0 && isDeadPid(deadPid), 'must confirm an ESRCH dead PID')
    const deadDir = path.join(shotRootDir, deadPid + '-11111111-1111-1111-1111-111111111111')
    const currentPidDir = path.join(shotRootDir, process.pid + '-22222222-2222-2222-2222-222222222222')
    const keepMeDir = path.join(shotRootDir, 'keep-me')
    const linkDir = path.join(shotRootDir, deadPid + '-33333333-3333-3333-3333-333333333333')
    fs.mkdirSync(deadDir, { recursive: true })
    fs.writeFileSync(path.join(deadDir, 'stale.png'), 'stale')
    fs.mkdirSync(currentPidDir, { recursive: true })
    fs.writeFileSync(path.join(currentPidDir, 'active.png'), 'active')
    fs.mkdirSync(keepMeDir, { recursive: true })
    fs.writeFileSync(path.join(keepMeDir, 'note.txt'), 'keep')
    let linkCreated = false
    try {
      fs.symlinkSync(shotOutsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
      linkCreated = true
    } catch {
      linkCreated = false
    }
    const isolatedController = createEmbeddedBrowserAgentController(tabs.agentBridge(), { screenshotRootDir: shotRootDir })
    try {
      assert.equal(fs.existsSync(deadDir), false, 'dead PID screenshot directory must be reclaimed')
      assert.equal(fs.existsSync(path.join(currentPidDir, 'active.png')), true, 'current PID screenshot directory must be kept')
      assert.equal(fs.existsSync(path.join(keepMeDir, 'note.txt')), true, 'non-matching directory must be kept')
      if (linkCreated) {
        assert.equal(fs.lstatSync(linkDir).isSymbolicLink(), true, 'symlink/junction entry must be skipped')
        assert.equal(fs.readFileSync(outsideSentinel, 'utf8'), 'EXTERNAL_JUNCTION_KEEP', 'external target of symlink/junction must remain intact')
      }
      console.log('  ok P1-4 dead PID screenshot cleanup and symlink/junction skip (junction=' + linkCreated + ')')
    } finally {
      isolatedController.dispose()
      if (linkCreated) {
        try {
          if (fs.existsSync(linkDir) && fs.lstatSync(linkDir).isSymbolicLink()) fs.unlinkSync(linkDir)
        } catch {}
      }
      fs.rmSync(shotRootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      fs.rmSync(shotOutsideDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
    assert.equal(fs.existsSync(eventStoreDir), false, 'eventStoreDir must be removed')
    assert.equal(fs.existsSync(shotRootDir), false, 'shotRootDir must be removed')
    assert.equal(fs.existsSync(shotOutsideDir), false, 'shotOutsideDir must be removed')

    await sleep(100)
    assert.deepEqual(errors, [])
  } finally {
    onBrowserResult = null
    controller.dispose()
    await tabs.dispose()
    await server.close()
    page.close()
    main.destroy()
    try { fs.rmSync(eventStoreDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
    try {
      if (fs.existsSync(shotRootDir)) {
        for (const entry of fs.readdirSync(shotRootDir)) {
          const full = path.join(shotRootDir, entry)
          try { if (fs.lstatSync(full).isSymbolicLink()) fs.unlinkSync(full) } catch {}
        }
        fs.rmSync(shotRootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      }
    } catch {}
    try { fs.rmSync(shotOutsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
  }
}
app.whenReady().then(run).then(() => app.exit(0), e => { console.error(e); app.exit(1) })
`
let code = 0
try {
  writeFileSync(path.join(dir, 'host.html'), '<!doctype html><title>host</title>')
  writeFileSync(path.join(dir, 'preload.cjs'), '')
  const entry = path.join(dir, 'entry.cjs')
  await build({ stdin: { contents: source, resolveDir: process.cwd(), sourcefile: 'browser-agent-entry.js' }, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: entry })
  const env = { ...process.env, SMOKE_DIR: dir }
  delete env.ELECTRON_RUN_AS_NODE
  const startedAt = Date.now()
  const result = spawnSync(electron, [entry, `--user-data-dir=${path.join(dir, 'userData')}`], { encoding: 'utf8', env, timeout: 120000 })
  const elapsedMs = Date.now() - startedAt
  process.stdout.write(result.stdout || '')
  process.stderr.write(result.stderr || '')
  assert.ifError(result.error)
  assert.doesNotMatch((result.stdout || '') + (result.stderr || ''), /Failed to load URL|https?:\/\//)
  assert.equal(result.status, 0, `Electron exited ${result.status}`)
  assert.equal(existsSync(path.join(dir, 'event-store')), false, 'event-store temp dir must be cleaned')
  assert.equal(existsSync(path.join(dir, 'shot-root')), false, 'shot-root temp dir must be cleaned')
  assert.equal(existsSync(path.join(dir, 'shot-outside')), false, 'shot-outside temp dir must be cleaned')
  const scan = root => {
    for (const item of readdirSync(root, { withFileTypes: true })) {
      const file = path.join(root, item.name)
      if (item.isDirectory()) scan(file)
      else {
        const data = readFileSync(file)
        assert.equal(data.includes(Buffer.from('PRIVATE_BROWSER_MARKER_82939')), false, 'page marker in userData')
        assert.equal(data.includes(Buffer.from('PRIVATE_BROWSER_MARKER_82939', 'utf16le')), false, 'page marker in userData')
        assert.ok(!/\.(png|jpe?g)$/i.test(item.name), 'image file in userData')
      }
    }
  }
  scan(path.join(dir, 'userData'))
  console.log(`browser agent Electron smoke passed (${elapsedMs}ms)`)
} catch (error) { console.error(error); code = 1 }
finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) }
process.exit(code)
