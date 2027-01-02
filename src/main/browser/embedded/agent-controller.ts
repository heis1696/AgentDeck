import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { WebContents } from 'electron'
import {
  BROWSER_AGENT_ALL_ACTION_SET,
  BROWSER_AGENT_CONSOLE_MAX_ENTRIES,
  BROWSER_AGENT_EVAL_DEFAULT_TIMEOUT_MS,
  BROWSER_AGENT_EVAL_MAX_CODE_CHARS,
  BROWSER_AGENT_EVAL_MAX_TIMEOUT_MS,
  BROWSER_AGENT_NAVIGATE_TIMEOUT_MS,
  BROWSER_AGENT_SNAPSHOT_DEFAULT_MAX_ELEMENTS,
  BROWSER_AGENT_SNAPSHOT_MAX_ELEMENTS,
  BROWSER_AGENT_TEXT_DEFAULT_LIMIT,
  BROWSER_AGENT_TEXT_MAX_LIMIT,
  BROWSER_AGENT_WAIT_DEFAULT_MS,
  BROWSER_AGENT_WAIT_MAX_MS,
  BROWSER_AGENT_WRITE_ACTION_SET,
  type BrowserAgentCall,
  type BrowserAgentCallerContext,
  type BrowserAgentController,
  type BrowserAgentPolicy,
  type BrowserAgentPolicyInput,
  type BrowserAgentResult,
  type BrowserAgentTabInfo
} from '../../../shared/browser/agent'
import type { EmbeddedBrowserAgentBridge, EmbeddedBrowserAgentTabRecord } from './agent-bridge'
import { cdpEvaluate, cdpPressKey, cdpScreenshot, withCdp } from './cdp'
import {
  checkWaitCondition,
  clearEditableValue,
  extractPageText,
  focusElement,
  resolveElementTarget,
  scrollPageOrElement,
  selectDropdownOption,
  takeDomSnapshot
} from './dom-script'

const MAX_SCREENSHOTS = 30
const UNTRUSTED_ACTIONS = BROWSER_AGENT_ALL_ACTION_SET
const NAVIGATION_COMMANDS = new Set(['back', 'forward', 'reload', 'stop'])

type Tab = EmbeddedBrowserAgentTabRecord
interface Page { wc: WebContents; hidden: boolean }

class DeadlineError extends Error {}

function integer(value: number | undefined, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('浏览器操作已取消')
}

async function withDeadline<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  work: (operation: AbortSignal) => Promise<T>
): Promise<T> {
  checkAbort(signal)
  const operation = new AbortController()
  const cancel = () => operation.abort(new Error('浏览器操作已取消'))
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => operation.abort(new DeadlineError('等待浏览器操作超时')), timeoutMs)
  const stopped = new Promise<never>((_resolve, reject) => {
    operation.signal.addEventListener('abort', () => reject(operation.signal.reason), { once: true })
  })
  stopped.catch(() => {})
  try {
    const running = work(operation.signal)
    running.catch(() => {})
    return await Promise.race([stopped, running])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

async function poll<T>(signal: AbortSignal, check: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (;;) {
    signal.throwIfAborted()
    const value = await check()
    signal.throwIfAborted()
    if (value !== undefined) return value
    await delay(50, undefined, { signal })
  }
}

function details(tab: Tab) {
  return { tabId: tab.id, url: tab.url, title: tab.title }
}

function navigationResult(tab: Tab, error = tab.error): BrowserAgentResult {
  return { ok: true, ...details(tab), loading: tab.loading, ...(error ? { error } : {}) }
}

function tabInfo(tab: Tab, taskId: string): BrowserAgentTabInfo {
  return {
    id: tab.id, url: tab.url, title: tab.title, loading: tab.loading, active: tab.active,
    canGoBack: tab.canGoBack, canGoForward: tab.canGoForward,
    owned: tab.ownerTaskId === taskId, shared: !tab.ownerTaskId && tab.agentShared,
    ...(tab.error ? { error: tab.error } : {})
  }
}

export function createEmbeddedBrowserAgentController(
  bridge: EmbeddedBrowserAgentBridge,
  options?: { screenshotRootDir?: string }
): BrowserAgentController {
  const screenshotRoot = resolve(options?.screenshotRootDir ?? join(tmpdir(), 'agentdeck-browser-shots'))
  const newDir = () => join(screenshotRoot, `${process.pid}-${randomUUID()}`)
  let screenshotDir = newDir()
  const pendingCleanup = new Set<string>()
  const active = new Map<AbortController, { tabId?: string; selfClosing?: boolean }>()
  try {
    for (const name of readdirSync(screenshotRoot)) {
      const match = /^(\d+)-[0-9a-f-]+$/i.exec(name)
      if (!match) continue
      const pid = Number(match[1]), path = join(screenshotRoot, name)
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue
      try {
        const stat = lstatSync(path)
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue
        try { process.kill(pid, 0); continue } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue
        }
        try { rmSync(path, { recursive: true, force: true }) } catch { pendingCleanup.add(path) }
      } catch { /* inaccessible entries are left untouched */ }
    }
  } catch { /* missing or inaccessible root */ }
  function retryCleanup() {
    for (const path of pendingCleanup) {
      try { rmSync(path, { recursive: true, force: true }); pendingCleanup.delete(path) } catch { /* retry later */ }
    }
  }
  let accessEpoch = 0
  function revokeAll(reason = 'Browser operation cancelled'): void {
    accessEpoch++
    for (const operation of active.keys()) operation.abort(new Error(reason))
  }
  const stopAccess = bridge.onAccessChanged((tabId) => {
    accessEpoch++
    for (const [operation, target] of active) {
      if (target.selfClosing && (!tabId || target.tabId === tabId)) continue
      if (!tabId || target.tabId === tabId) operation.abort(new Error('Browser access revoked or page crashed'))
    }
  })
  const shots: string[] = []
  const initialized = new WeakSet<WebContents>()
  let generation = 0
  let disposed = false

  function wipeScreenshots(): boolean {
    accessEpoch++
    generation++
    retryCleanup()
    try { rmSync(screenshotDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 }) }
    catch { pendingCleanup.add(screenshotDir); screenshotDir = newDir() }
    shots.length = 0
    return pendingCleanup.size === 0
  }
  const stopListening = bridge.onCleared(wipeScreenshots)

  function currentTab(tabId: string): Tab {
    const tab = bridge.getTab(tabId)
    if (!tab) throw new Error('标签已关闭')
    return tab
  }

  function page(tab: Tab): Page {
    const wc = tab.view?.webContents
    if (!wc || wc.isDestroyed()) throw new Error('标签尚未加载网页')
    const host = bridge.ensureHostAttached(tab.id)
    if (!initialized.has(wc)) {
      wc.setBackgroundThrottling(false)
      initialized.add(wc)
    }
    return { wc, hidden: host.wasHidden || !host.window.isVisible() || host.window.isMinimized() }
  }

  function withLayout<T>({ wc, hidden }: Page, work: () => Promise<T>, signal: AbortSignal, assertAllowed: () => void): Promise<T> {
    return hidden ? withCdp(wc, { hidden, signal, assertAllowed }, work) : (assertAllowed(), work())
  }

  async function navigate(tab: Tab, call: BrowserAgentCall, signal: AbortSignal, assertAllowed: () => void): Promise<BrowserAgentResult> {
    const { command } = call
    const url = call.url?.trim()
    if (command && (!NAVIGATION_COMMANDS.has(command) || url)) throw new Error('请提供网址或单个导航命令')
    if (!command && !url) throw new Error('请提供要打开的网址或导航命令')
    const wait = call.waitUntil !== 'none' && command !== 'stop'
    const timeout = integer(call.timeoutMs, BROWSER_AGENT_NAVIGATE_TIMEOUT_MS, 1, 2_147_483_647)
    try {
      return await withDeadline(timeout, signal, async (operation) => {
        const wc = tab.view?.webContents
        const observeCommand = wait && wc && !wc.isDestroyed() && command
          && (command === 'reload' || (command === 'back' && tab.canGoBack) || (command === 'forward' && tab.canGoForward))
        let completed = !observeCommand
        const stopped = () => { completed = true }
        const inPage = (_event: unknown, _url: string, isMainFrame: boolean) => { if (isMainFrame) stopped() }
        if (observeCommand) {
          wc.on('did-stop-loading', stopped)
          wc.on('did-navigate-in-page', inPage)
        }
        try {
          assertAllowed()
          if (command) bridge.command(tab.id, command)
          else if (url) await bridge.navigate(tab.id, url, () => { operation.throwIfAborted(); assertAllowed() })
          operation.throwIfAborted()
          const started = currentTab(tab.id)
          if (started.view && command !== 'stop') page(started)
          if (!wait) return navigationResult(started)
          return navigationResult(await poll(operation, () => {
            assertAllowed()
            const latest = currentTab(tab.id)
            return !latest.loading && (completed || latest.error) ? latest : undefined
          }))
        } finally {
          if (observeCommand && !wc.isDestroyed()) {
            wc.removeListener('did-stop-loading', stopped)
            wc.removeListener('did-navigate-in-page', inPage)
          }
        }
      })
    } catch (error) {
      if (error instanceof DeadlineError) {
        return navigationResult(currentTab(tab.id), '等待网页加载超时')
      }
      throw error
    }
  }

  async function waitFor(tab: Tab, call: BrowserAgentCall, signal: AbortSignal, assertAllowed: () => void): Promise<BrowserAgentResult> {
    const waitFor = call.waitFor ?? (call.selector !== undefined ? 'selector'
      : call.text !== undefined ? 'text' : call.ms !== undefined ? 'ms' : 'load')
    const timeout = integer(call.timeoutMs, BROWSER_AGENT_WAIT_DEFAULT_MS, 1, BROWSER_AGENT_WAIT_MAX_MS)
    switch (waitFor) {
      case 'ms': {
        const duration = integer(call.ms, 1_000, 0, BROWSER_AGENT_WAIT_MAX_MS)
        const budget = integer(call.timeoutMs, Math.max(timeout, duration), 1, BROWSER_AGENT_WAIT_MAX_MS)
        await delay(Math.min(budget, duration), undefined, { signal })
        if (duration > budget) throw new DeadlineError('等待浏览器操作超时')
        break
      }
      case 'load':
        await withDeadline(timeout, signal, (operation) => poll(operation, () => {
          assertAllowed()
          const latest = currentTab(tab.id)
          return latest.loading ? undefined : latest
        }))
        break
      case 'selector':
      case 'text': {
        if (waitFor === 'selector' && !call.selector?.trim()) throw new Error('等待元素需要提供 CSS selector')
        if (waitFor === 'text' && !call.text) throw new Error('等待文本需要提供 text')
        await withDeadline(timeout, signal, (operation) => poll(operation, async () => {
          assertAllowed()
          const latest = currentTab(tab.id)
          if (latest.error) throw new Error(latest.error)
          if (!latest.view || latest.loading) return undefined
          const target = page(latest)
          try {
            return await withLayout(target, () => {
              operation.throwIfAborted()
              return checkWaitCondition(target.wc, {
                selector: call.selector, text: waitFor === 'text' ? call.text : undefined
              }, { signal: operation })
            }, operation, assertAllowed) ? true : undefined
          } catch (error) {
            operation.throwIfAborted()
            assertAllowed()
            if (!currentTab(tab.id).loading) throw error
            return undefined
          }
        }))
        break
      }
      default:
        throw new Error('未知的浏览器等待条件')
    }
    checkAbort(signal)
    return { ...navigationResult(currentTab(tab.id)), waitFor }
  }

  async function screenshot(tab: Tab, target: Page, call: BrowserAgentCall, signal: AbortSignal, assertAllowed: () => void): Promise<BrowserAgentResult> {
    retryCleanup()
    const revision = generation
    const format = call.format ?? 'png'
    if (format !== 'png' && format !== 'jpeg') throw new Error('截图格式必须是 png 或 jpeg')
    const image = await cdpScreenshot(target.wc, {
      hidden: target.hidden, signal, assertAllowed, fullPage: call.fullPage, format,
      quality: call.quality === undefined ? undefined : integer(call.quality, 80, 0, 100)
    })
    checkAbort(signal)
    if (disposed || revision !== generation) throw new Error('浏览器数据已清除，截图已取消')
    const latest = currentTab(tab.id)
    assertAllowed()
    const path = join(screenshotDir, `${randomUUID()}.${format === 'jpeg' ? 'jpg' : 'png'}`)
    mkdirSync(screenshotDir, { recursive: true })
    if (shots.length >= MAX_SCREENSHOTS) {
      try { rmSync(shots[0], { force: true }) } catch { pendingCleanup.add(shots[0]) }
      shots.shift()
    }
    try {
      writeFileSync(path, image.buffer, { flag: 'wx', mode: 0o600 })
      shots.push(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        try { rmSync(path, { force: true }) } catch { pendingCleanup.add(path) }
      }
      throw error
    }
    return {
      ok: true, untrustedWebContent: true, ...details(latest), path, format,
      width: image.width, height: image.height, bytes: image.buffer.length,
      ...(call.includeImage === false ? {} : {
        imageBase64: image.buffer.toString('base64'), imageMimeType: image.mimeType
      })
    }
  }

  async function interact(tab: Tab, call: BrowserAgentCall, signal: AbortSignal, assertAllowed: () => void): Promise<BrowserAgentResult> {
    assertAllowed()
    const target = page(tab)
    const { wc, hidden } = target
    const base = { ok: true, ...details(tab) }
    const untrusted = { ...base, untrustedWebContent: true as const }
    switch (call.action) {
      case 'snapshot': {
        const maxElements = integer(call.maxElements, BROWSER_AGENT_SNAPSHOT_DEFAULT_MAX_ELEMENTS, 1, BROWSER_AGENT_SNAPSHOT_MAX_ELEMENTS)
        const snapshot = await withLayout(target, () => takeDomSnapshot(wc, { maxElements, interactiveOnly: call.interactiveOnly }, { signal }), signal, assertAllowed)
        return { ...untrusted, ...snapshot }
      }
      case 'text': {
        const offset = integer(call.offset, 0, 0, Number.MAX_SAFE_INTEGER)
        const limit = integer(call.limit, BROWSER_AGENT_TEXT_DEFAULT_LIMIT, 1, BROWSER_AGENT_TEXT_MAX_LIMIT)
        const text = await withLayout(target, () => extractPageText(wc, { selector: call.selector, offset, limit }, { signal }), signal, assertAllowed)
        return { ...untrusted, ...text }
      }
      case 'screenshot':
        return screenshot(tab, target, call, signal, assertAllowed)
      case 'scroll': {
        const scroll = await withLayout(target, () => scrollPageOrElement(wc, call, { signal }), signal, assertAllowed)
        return { ...base, ...scroll }
      }
      case 'click':
      case 'hover':
        return withCdp(wc, { hidden, signal, assertAllowed }, async (cdp) => {
          assertAllowed()
          const coordinates = {
            x: typeof call.x === 'number' ? call.x : NaN, y: typeof call.y === 'number' ? call.y : NaN
          }
          const hasTarget = call.ref !== undefined || call.selector !== undefined
          const position = hasTarget ? await resolveElementTarget(wc, call, false, { signal }) : coordinates
          if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) throw new Error('请提供元素或有效的 x 和 y 坐标')
          assertAllowed()
          const { x, y } = position
          if (call.action === 'click') await cdp.click({ x, y, button: call.button, clickCount: call.doubleClick ? 2 : 1 })
          else await cdp.hover({ x, y })
          return { ...base, x, y }
        })
      case 'fill': {
        const fillText = typeof call.text === 'string' ? call.text : typeof call.value === 'string' ? call.value : undefined
        if (fillText === undefined) throw new Error('请提供要填写的文本')
        return withCdp(wc, { hidden, signal, assertAllowed }, async (cdp) => {
          assertAllowed()
          const element = await resolveElementTarget(wc, call, false, { signal })
          if (!element.isEditable) throw new Error('目标元素不可编辑')
          assertAllowed()
          await focusElement(wc, call, { editableOnly: true, signal })
          assertAllowed()
          if (call.clear !== false) {
            await cdp.pressKey({ key: 'a', modifiers: ['ctrl'] })
            assertAllowed()
            await cdp.pressKey({ key: 'Backspace' })
            assertAllowed()
            await clearEditableValue(wc, call, { signal })
          }
          assertAllowed()
          if (fillText) await cdp.insertText({ text: fillText })
          if (call.submit) {
            assertAllowed()
            await cdp.pressKey({ key: 'Enter' })
          }
          return { ...base, filled: true, isPassword: element.isPassword }
        })
      }
      case 'press':
        if (!call.key) throw new Error('请提供按键')
        if (call.ref !== undefined || call.selector !== undefined) {
          return withCdp(wc, { hidden, signal, assertAllowed }, async (cdp) => {
            assertAllowed()
            await resolveElementTarget(wc, call, false, { signal })
            assertAllowed()
            await focusElement(wc, call, { signal })
            assertAllowed()
            await cdp.pressKey({ key: call.key!, modifiers: call.modifiers })
            return base
          })
        }
        await cdpPressKey(wc, { hidden, signal, assertAllowed, key: call.key, modifiers: call.modifiers })
        return base
      case 'select_option':
        if (call.value === undefined && call.label === undefined && call.index === undefined) {
          throw new Error('请提供下拉选项的 value、label 或 index')
        }
        return withLayout(target, async () => {
          await resolveElementTarget(wc, call, false, { signal })
          assertAllowed()
          return { ...base, ...(await selectDropdownOption(wc, call, call, { signal })) }
        }, signal, assertAllowed)
      case 'evaluate': {
        if (!call.expression?.trim()) throw new Error('请提供要执行的网页脚本')
        if (call.expression.length > BROWSER_AGENT_EVAL_MAX_CODE_CHARS) throw new Error('网页脚本超过长度上限')
        const timeoutMs = integer(call.timeoutMs, BROWSER_AGENT_EVAL_DEFAULT_TIMEOUT_MS, 100, BROWSER_AGENT_EVAL_MAX_TIMEOUT_MS)
        const evaluated = await cdpEvaluate(wc, { hidden, signal, assertAllowed, expression: call.expression, timeoutMs })
        return { ...untrusted, ...evaluated }
      }
      default:
        throw new Error('未知的浏览器动作')
    }
  }

  async function execute(
    caller: BrowserAgentCallerContext,
    call: BrowserAgentCall,
    policyInput: BrowserAgentPolicyInput,
    signal?: AbortSignal
  ): Promise<BrowserAgentResult> {
    const operation = new AbortController()
    const target: { tabId?: string; selfClosing?: boolean } = { tabId: call.tabId }
    active.set(operation, target)
    const cancel = () => operation.abort(signal?.reason instanceof Error ? signal.reason : new Error('Browser operation cancelled'))
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    const opSignal = operation.signal
    const assertAllowed = () => {
      if (opSignal.aborted) throw opSignal.reason
      if (disposed) throw new Error('Browser Agent is disposed')
      const policy = typeof policyInput === 'function' ? policyInput() : policyInput
      if (!policy.enabled) throw new Error('Browser Agent is disabled')
      const usable = bridge.isUsable()
      if (!usable.ok) throw new Error(usable.error)
      const effectiveReadOnly = policy.readOnly ?? caller.readOnly
      if (effectiveReadOnly && BROWSER_AGENT_WRITE_ACTION_SET.has(call.action)) throw new Error('Read-only task cannot perform page interaction')
      if (target.tabId) {
        const tab = bridge.getTab(target.tabId)
        if (!tab || !(tab.ownerTaskId === caller.taskId || (!tab.ownerTaskId && (tab.agentShared || policy.allowUserTabs)))) throw new Error('Browser access revoked or page crashed')
        if (effectiveReadOnly && tab.ownerTaskId !== caller.taskId && (['navigate', 'close', 'select'].includes(call.action) || (call.action === 'console' && call.clearConsole))) throw new Error('Read-only task cannot modify shared tabs')
      }
    }
    try {
      const run = async (signal: AbortSignal): Promise<BrowserAgentResult> => {
    const policy: BrowserAgentPolicy = typeof policyInput === 'function' ? policyInput() : policyInput
    if (!policy.enabled) return { ok: false, error: '内置浏览器 Agent 接口已在设置中关闭' }
    if (disposed) return { ok: false, error: '内置浏览器 Agent 接口已关闭' }
    try {
      const usable = bridge.isUsable()
      if (!usable.ok) return usable
      if ((policy.readOnly ?? caller.readOnly) && BROWSER_AGENT_WRITE_ACTION_SET.has(call.action)) {
        return { ok: false, error: '当前只读任务不允许执行页面交互或脚本执行动作' }
      }
      if (!BROWSER_AGENT_ALL_ACTION_SET.has(call.action)) throw new Error('未知的浏览器动作')
      checkAbort(signal)
      const owns = (tab: Tab) => tab.ownerTaskId === caller.taskId
      const canAccess = (tab: Tab) => owns(tab) || (!tab.ownerTaskId && (tab.agentShared || (typeof policyInput === 'function' ? policyInput() : policyInput).allowUserTabs))
      if (call.action === 'tabs') {
        return { ok: true, tabs: bridge.listTabs().filter(canAccess).map((tab) => tabInfo(tab, caller.taskId)) }
      }
      if (call.action === 'open') {
        const { taskId, runId, label } = caller
        assertAllowed()
        const tab = currentTab(bridge.openTab({ taskId, runId, label }))
        target.tabId = tab.id
        assertAllowed()
        return call.url?.trim() ? await navigate(tab, { ...call, command: undefined }, signal, assertAllowed) : navigationResult(tab)
      }

      const accessible = call.tabId === undefined ? bridge.listTabs().filter(canAccess) : []
      const tab = call.tabId === undefined
        ? accessible.find((item) => item.active) ?? accessible.find(owns) ?? accessible[0]
        : bridge.getTab(call.tabId)
      if (!tab || !canAccess(tab)) throw new Error('没有可访问的标签，请先打开标签或通过 tabs 获取可用的 tabId')
      target.tabId = tab.id
      assertAllowed()
      if ((policy.readOnly ?? caller.readOnly) && !owns(tab)
        && (call.action === 'navigate' || call.action === 'close' || call.action === 'select'
          || (call.action === 'console' && call.clearConsole))) {
        throw new Error('当前只读任务只能读取和滚动用户共享的标签')
      }

      switch (call.action) {
        case 'navigate':
          return await navigate(tab, call, signal, assertAllowed)
        case 'select':
          assertAllowed()
          bridge.select(tab.id)
          return navigationResult(currentTab(tab.id))
        case 'close':
          if (!owns(tab) && call.tabId === undefined) throw new Error('关闭用户标签必须显式指定 tabId')
          assertAllowed()
          target.selfClosing = true
          try {
            await bridge.closeTab(tab.id)
          } finally {
            target.selfClosing = false
          }
          return { ok: true, tabId: tab.id }
        case 'wait':
          return await waitFor(tab, call, signal, assertAllowed)
        case 'console': {
          assertAllowed()
          const limit = integer(call.limit, BROWSER_AGENT_CONSOLE_MAX_ENTRIES, 1, BROWSER_AGENT_CONSOLE_MAX_ENTRIES)
          const entries = tab.consoleLogs.filter(({ level }) => !call.level || call.level === 'all' || level === call.level).slice(-limit)
          if (call.clearConsole) tab.consoleLogs.length = 0
          return { ok: true, untrustedWebContent: true, ...details(tab), entries }
        }
        default:
          return await interact(tab, call, signal, assertAllowed)
      }
    } catch (error) {
      return {
        ok: false,
        ...(UNTRUSTED_ACTIONS.has(call.action) ? { untrustedWebContent: true } : {}),
        error: signal?.aborted ? '浏览器操作已取消' : error instanceof Error ? error.message : '浏览器操作失败'
      }
    }
      }
      const stopped = new Promise<never>((_, reject) => {
        if (opSignal.aborted) reject(opSignal.reason)
        else opSignal.addEventListener('abort', () => reject(opSignal.reason), { once: true })
      })
      stopped.catch(() => {})
      const running = run(opSignal)
      running.catch(() => {})
      const result = await Promise.race([running, stopped])
      if (!(call.action === 'close' && result.ok)) assertAllowed()
      return UNTRUSTED_ACTIONS.has(call.action) && !(call.action === 'close' && result.ok)
        ? { untrustedWebContent: true as const, ...result }
        : result
    } catch (error) {
      return { ok: false, ...(UNTRUSTED_ACTIONS.has(call.action) ? { untrustedWebContent: true as const } : {}),
        error: error instanceof Error ? error.message : 'Browser operation failed' }
    } finally {
      active.delete(operation)
      signal?.removeEventListener('abort', cancel)
    }
  }

  return {
    execute,
    isAccessAllowed(caller, policyInput, tabId) {
      try {
        const policy = typeof policyInput === 'function' ? policyInput() : policyInput
        if (disposed || !policy.enabled || !bridge.isUsable().ok) return false
        if (!tabId) return true
        const tab = bridge.getTab(tabId)
        return !!tab && (tab.ownerTaskId === caller.taskId || (!tab.ownerTaskId && (tab.agentShared || policy.allowUserTabs)))
      } catch { return false }
    },
    getAccessEpoch: () => accessEpoch,
    revokeAll,
    dispose() {
      if (!disposed) {
        disposed = true
        revokeAll('Browser Agent is disposed')
        stopAccess()
        stopListening()
      }
      wipeScreenshots()
    }
  }
}
