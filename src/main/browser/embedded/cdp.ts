import { nativeImage, type NativeImage, type WebContents } from 'electron'
import {
  BROWSER_AGENT_DEFAULT_VIEWPORT,
  BROWSER_AGENT_EVAL_MAX_RESULT_CHARS,
  BROWSER_AGENT_SCREENSHOT_MAX_BYTES,
  type BrowserAgentModifier,
  type BrowserAgentMouseButton,
  type BrowserAgentScreenshotFormat
} from '../../../shared/browser/agent'
import { setPageScroll } from './dom-script'

interface Point { x: number; y: number }
interface Viewport { width: number; height: number }
interface CdpOptions { hidden?: boolean; viewport?: Viewport; signal?: AbortSignal; lockTimeoutMs?: number; execTimeoutMs?: number; assertAllowed?: () => void }
interface ScreenshotOptions { fullPage?: boolean; format?: BrowserAgentScreenshotFormat; quality?: number }
interface ClickOptions extends Point { button?: BrowserAgentMouseButton; clickCount?: number }
interface PressOptions { key: string; modifiers?: BrowserAgentModifier[] }
interface WheelOptions extends Point { deltaX: number; deltaY: number }
interface EvaluateOptions { expression: string; timeoutMs: number }

const pendingByContents = new WeakMap<WebContents, Promise<void>>()
const SCREENSHOT_TIMEOUT_MS = 10_000
const HIDDEN_SURFACE_TIMEOUT_MS = 750
const HIDDEN_FULL_PAGE_TIMEOUT_MS = 3_500

class ScreenshotDeadline extends Error {}

function deviceMetrics(viewport: Viewport) {
  return { ...viewport, deviceScaleFactor: 1, mobile: false }
}

async function within<T>(work: Promise<T>, timeoutMs: number, error: Error): Promise<T> {
  work.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(error), timeoutMs)
  })
  deadline.catch(() => {})
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
  }
}

/** DOM targeting and its input events can share one emulated viewport and debugger lease. */
export function withCdp<T>(wc: WebContents, opts: CdpOptions, fn: (session: CdpSession) => T | Promise<T>): Promise<T> {
  let rejectStopped!: (error: Error) => void
  let stopped = false
  const interrupted = new Promise<never>((_, reject) => { rejectStopped = reject })
  interrupted.catch(() => {})
  const stop = (error: Error) => { if (!stopped) { stopped = true; rejectStopped(error) } }
  const abort = () => stop(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error('Browser operation cancelled'))
  const destroyed = () => stop(new Error('Page closed'))
  const crashed = () => stop(new Error('Browser access revoked or page crashed'))
  wc.once('destroyed', destroyed)
  wc.once('render-process-gone', crashed)
  opts.signal?.addEventListener('abort', abort, { once: true })
  if (opts.signal?.aborted) abort()
  const timer = setTimeout(() => stop(new Error('Browser debug lock timed out')), opts.lockTimeoutMs ?? 15_000)
  let execTimer: ReturnType<typeof setTimeout> | undefined
  const previous = pendingByContents.get(wc) ?? Promise.resolve()
  const work = previous.then(async () => {
    if (stopped) return undefined as T
    clearTimeout(timer)
    execTimer = setTimeout(() => stop(new Error('Browser debug operation timed out')), opts.execTimeoutMs ?? 30_000)
    const lease = { active: true }
    if (wc.isDestroyed()) throw new Error('Page closed')
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error('Browser operation cancelled')
    opts.assertAllowed?.()
    const debug = wc.debugger
    const attachedHere = !debug.isAttached()
    if (attachedHere) debug.attach('1.3')
    const canSend = () => !wc.isDestroyed() && debug.isAttached()
    const send = (method: string, params?: Record<string, unknown>) => {
      if (!lease.active || stopped) throw new Error('Browser debug lease expired')
      opts.assertAllowed?.()
      return Promise.race([debug.sendCommand(method, params), interrupted])
    }
    const viewport = opts.hidden ? opts.viewport ?? BROWSER_AGENT_DEFAULT_VIEWPORT : undefined
    const bounded = <V>(p: Promise<V>) => within(p, 2_000, new Error('Browser access revoked or page crashed'))
    try {
      const run = async () => {
        if (viewport) {
          await bounded(send('Emulation.setDeviceMetricsOverride', deviceMetrics(viewport)))
          if (stopped) throw new Error('Browser operation cancelled')
          opts.assertAllowed?.()
          await bounded(send('Emulation.setFocusEmulationEnabled', { enabled: true }))
        }
        if (stopped) throw new Error('Browser operation cancelled')
        opts.assertAllowed?.()
        return fn(new CdpSession(debug, send, lease, viewport, opts.assertAllowed, opts.signal))
      }
      const running = run()
      running.catch(() => {})
      return await Promise.race([running, interrupted])
    } finally {
      lease.active = false
      let failed = false
      if (opts.hidden && canSend()) {
        try { await bounded(debug.sendCommand('Emulation.clearDeviceMetricsOverride')) } catch { failed = true }
        if (canSend()) try { await bounded(debug.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false })) } catch { failed = true }
      }
      if ((attachedHere || failed || stopped) && canSend()) { try { debug.detach() } catch {} }
    }
  })
  const settled = work.then(() => {}, () => {})
  pendingByContents.set(wc, settled)
  return Promise.race([work, interrupted]).finally(() => {
    clearTimeout(timer)
    clearTimeout(execTimer)
    wc.removeListener('destroyed', destroyed)
    wc.removeListener('render-process-gone', crashed)
    opts.signal?.removeEventListener('abort', abort)
    if (pendingByContents.get(wc) === settled) settled.then(() => { if (pendingByContents.get(wc) === settled) pendingByContents.delete(wc) })
  })
}

const modifierBits: Record<BrowserAgentModifier, number> = { alt: 1, ctrl: 2, meta: 4, shift: 8 }
const keyCodes: Record<string, number> = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Home: 36, End: 35, PageUp: 33, PageDown: 34, Space: 32
}
const punctuation: ReadonlyArray<readonly [string, string, string, number]> = [
  ['`', '~', 'Backquote', 192], ['-', '_', 'Minus', 189], ['=', '+', 'Equal', 187],
  ['[', '{', 'BracketLeft', 219], [']', '}', 'BracketRight', 221], ['\\', '|', 'Backslash', 220],
  [';', ':', 'Semicolon', 186], ["'", '"', 'Quote', 222], [',', '<', 'Comma', 188],
  ['.', '>', 'Period', 190], ['/', '?', 'Slash', 191]
]

function describeKey(input: string, shift: boolean) {
  const key = input === ' ' ? 'Space' : input
  if (Object.hasOwn(keyCodes, key)) {
    const text = key === 'Space' ? ' ' : key === 'Enter' ? '\r' : ''
    return { key: key === 'Space' ? ' ' : key, code: key, virtualKey: keyCodes[key], text, unmodifiedText: text }
  }
  if (/^F(?:[1-9]|1[0-2])$/.test(key)) {
    return { key, code: key, virtualKey: 111 + Number(key.slice(1)), text: '', unmodifiedText: '' }
  }
  if ([...key].length !== 1) throw new Error('不支持的按键')
  if (/^[a-z]$/i.test(key)) {
    const letter = key.toUpperCase()
    const text = shift ? letter : key
    return { key: text, code: `Key${letter}`, virtualKey: letter.charCodeAt(0), text, unmodifiedText: key.toLowerCase() }
  }
  const digits = '0123456789'
  const shiftedDigits = ')!@#$%^&*('
  const digitIndex = Math.max(digits.indexOf(key), shiftedDigits.indexOf(key))
  if (digitIndex !== -1) {
    const digit = digits[digitIndex]
    const text = shift ? shiftedDigits[digitIndex] : key
    return { key: text, code: `Digit${digit}`, virtualKey: digit.charCodeAt(0), text, unmodifiedText: digit }
  }
  const pair = punctuation.find(([plain, shifted]) => plain === key || shifted === key)
  if (pair) {
    const [plain, shifted, code, virtualKey] = pair
    const text = shift ? shifted : key
    return { key: text, code, virtualKey, text, unmodifiedText: plain }
  }
  return { key, text: key, unmodifiedText: key }
}

const MAX_SCREENSHOT_SIDE = 16_384
const MAX_SCREENSHOT_PIXELS = 16_000_000
function assertScreenshotSize(area: { width: number; height: number }): void {
  const width = Math.ceil(area.width), height = Math.ceil(area.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0
    || width > MAX_SCREENSHOT_SIDE || height > MAX_SCREENSHOT_SIDE || width * height > MAX_SCREENSHOT_PIXELS) {
    throw new Error('Full-page screenshot exceeds pixel limits or has invalid dimensions')
  }
}

const screenshotTooLarge = () => new Error('截图超过 4 MiB，请缩小截图范围或使用 JPEG')

function screenshotResult(image: NativeImage, buffer: Buffer, format: BrowserAgentScreenshotFormat) {
  if (buffer.length > BROWSER_AGENT_SCREENSHOT_MAX_BYTES) throw screenshotTooLarge()
  if (image.isEmpty() || buffer.length === 0) throw new Error('网页截图为空')
  const size = image.getSize()
  assertScreenshotSize(size)
  const mimeType = format === 'jpeg' ? 'image/jpeg' as const : 'image/png' as const
  return { buffer, mimeType, ...size }
}

class CdpSession {
  constructor(
    private readonly debug: WebContents['debugger'],
    private readonly send: (method: string, params?: Record<string, unknown>) => Promise<any>,
    private readonly lease: { active: boolean },
    private readonly viewport?: Viewport,
    private readonly assertAllowed?: () => void,
    private readonly signal?: AbortSignal
  ) {}

  async screenshot(opts: ScreenshotOptions) {
    const format = opts.format ?? 'png'
    const params: Record<string, unknown> = { format, fromSurface: true }
    if (format === 'jpeg' && opts.quality !== undefined) {
      params.quality = Math.min(100, Math.max(0, Math.round(opts.quality)))
    }
    if (opts.fullPage || this.viewport) {
      this.assertAllowed?.()
      const { cssContentSize, cssVisualViewport } = await this.send('Page.getLayoutMetrics')
      if (opts.fullPage) assertScreenshotSize(cssContentSize)
      const area = opts.fullPage ? cssContentSize : {
        x: cssVisualViewport.pageX, y: cssVisualViewport.pageY, ...this.viewport
      }
      params.captureBeyondViewport = true
      params.clip = { ...area, scale: 1 }
    }
    if (this.viewport) {
      const { width, height } = this.viewport
      // Refresh Chromium's capture surface after prior hidden-page emulation.
      // The protocol viewport is separate from the page's layout viewport.
      this.assertAllowed?.()
      await this.send('Emulation.setDeviceMetricsOverride', {
        ...deviceMetrics(this.viewport), viewport: { x: 0, y: 0, width, height: height + 1, scale: 1 }
      })
    }
    const timeout = this.viewport
      ? (opts.fullPage ? HIDDEN_FULL_PAGE_TIMEOUT_MS : HIDDEN_SURFACE_TIMEOUT_MS) : SCREENSHOT_TIMEOUT_MS
    this.assertAllowed?.()
    const { data } = await within(
      this.send('Page.captureScreenshot', params) as Promise<{ data: string }>,
      timeout,
      new ScreenshotDeadline('等待网页截图超时')
    )
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
    if (Math.floor(data.length * 3 / 4) - padding > BROWSER_AGENT_SCREENSHOT_MAX_BYTES) throw screenshotTooLarge()
    const buffer = Buffer.from(data, 'base64')
    if (buffer.length > BROWSER_AGENT_SCREENSHOT_MAX_BYTES) throw screenshotTooLarge()
    return screenshotResult(nativeImage.createFromBuffer(buffer), buffer, format)
  }

  async captureHiddenSurface(wc: WebContents, opts: ScreenshotOptions) {
    const format = opts.format ?? 'png'
    const captureFrame = (rect?: Electron.Rectangle) => within(
      wc.capturePage(rect, { stayHidden: true, stayAwake: true }),
      SCREENSHOT_TIMEOUT_MS,
      new ScreenshotDeadline('等待网页截图超时')
    )
    const capture = async (rect?: Electron.Rectangle) => {
      // The first copy wakes the hidden surface and can still contain the previous viewport.
      this.assertAllowed?.()
      await captureFrame(rect)
      this.assertAllowed?.()
      return captureFrame(rect)
    }
    const result = (image: NativeImage) => screenshotResult(
      image,
      format === 'jpeg' ? image.toJPEG(Math.min(100, Math.max(0, Math.round(opts.quality ?? 80)))) : image.toPNG(),
      format
    )
    if (!opts.fullPage || !this.viewport) return result(await capture())

    this.assertAllowed?.()
    const { cssContentSize, cssLayoutViewport } = await this.send('Page.getLayoutMetrics')
    assertScreenshotSize(cssContentSize)
    const { pageX, pageY } = cssLayoutViewport
    const width = Math.ceil(cssContentSize.width)
    const height = Math.ceil(cssContentSize.height)
    const targetWidth = Math.max(width, this.viewport.width)
    const targetHeight = Math.max(height, this.viewport.height)
    assertScreenshotSize({ width: targetWidth, height: targetHeight })
    try {
      // Electron's hidden capture copies the painted viewport, so expand it to paint the whole page.
      this.assertAllowed?.()
      await this.send('Emulation.setDeviceMetricsOverride', deviceMetrics({
        width: targetWidth, height: targetHeight
      }))
      this.assertAllowed?.()
      await setPageScroll(wc, { x: 0, y: 0 }, { signal: this.signal })
      const image = await capture({ x: 0, y: 0, width, height })
      const size = image.getSize()
      if (size.width < width || size.height < height) throw new Error('整页截图未覆盖完整页面')
      return result(image)
    } finally {
      if (this.lease.active && !wc.isDestroyed() && this.debug.isAttached()) {
        await within(
          this.send('Emulation.setDeviceMetricsOverride', deviceMetrics(this.viewport)),
          2_000,
          new Error('恢复隐藏视口超时')
        ).catch(() => {})
      }
      if (this.lease.active && !wc.isDestroyed()) {
        try { this.assertAllowed?.(); await setPageScroll(wc, { x: pageX, y: pageY }, { timeoutMs: 2_000, signal: this.signal }) } catch {}
      }
    }
  }

  async hover({ x, y }: Point): Promise<void> {
    this.assertAllowed?.()
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  }

  async click({ x, y, button = 'left', clickCount = 1 }: ClickOptions): Promise<void> {
    await this.hover({ x, y })
    const buttons = { left: 1, right: 2, middle: 4 }[button]
    for (let count = 1; count <= clickCount; count++) {
      const event = { x, y, button, clickCount: count }
      this.assertAllowed?.()
      await this.send('Input.dispatchMouseEvent', { ...event, buttons, type: 'mousePressed' })
      this.assertAllowed?.()
      await this.send('Input.dispatchMouseEvent', { ...event, buttons: 0, type: 'mouseReleased' })
    }
  }

  async insertText({ text }: { text: string }): Promise<void> {
    this.assertAllowed?.()
    await this.send('Input.insertText', { text })
  }

  async pressKey({ key, modifiers = [] }: PressOptions): Promise<void> {
    const mask = modifiers.reduce((bits, modifier) => bits | modifierBits[modifier], 0)
    const { text, unmodifiedText, virtualKey, ...description } = describeKey(key, (mask & modifierBits.shift) !== 0)
    const event = { ...description, modifiers: mask, windowsVirtualKeyCode: virtualKey }
    const insertsText = text && !(mask & (modifierBits.ctrl | modifierBits.alt | modifierBits.meta))
    this.assertAllowed?.()
    await this.send('Input.dispatchKeyEvent', {
      ...event,
      type: insertsText ? 'keyDown' : 'rawKeyDown',
      ...(insertsText ? { text, unmodifiedText } : {})
    })
    this.assertAllowed?.()
    await this.send('Input.dispatchKeyEvent', { ...event, type: 'keyUp' })
  }

  async wheel({ x, y, deltaX, deltaY }: WheelOptions): Promise<void> {
    this.assertAllowed?.()
    await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY })
  }

  async evaluate({ expression, timeoutMs }: EvaluateOptions) {
    const timeoutError = '网页脚本执行超时'
    this.assertAllowed?.()
    const command = this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs
    }).catch((error: unknown) => {
      if (error instanceof Error && /timed out|timeout|terminated/i.test(error.message)) throw new Error(timeoutError)
      throw error
    })
    // CDP bounds synchronous execution. A pending page promise also needs a host-side deadline.
    const response = await within(command, timeoutMs, new Error(timeoutError))
    if (response.exceptionDetails) {
      const { exception, text } = response.exceptionDetails
      throw new Error(String(exception?.description ?? text ?? '网页脚本执行失败')
        .slice(0, BROWSER_AGENT_EVAL_MAX_RESULT_CHARS))
    }
    const result: unknown = response.result?.value ?? response.result?.unserializableValue ?? null
    const serialized = JSON.stringify(result)
    if (serialized.length > BROWSER_AGENT_EVAL_MAX_RESULT_CHARS) {
      return { result: serialized.slice(0, BROWSER_AGENT_EVAL_MAX_RESULT_CHARS), truncated: true }
    }
    return { result, truncated: false }
  }
}

export async function cdpScreenshot(wc: WebContents, opts: ScreenshotOptions & CdpOptions & { hidden: boolean }) {
  try {
    return await withCdp(wc, opts, (cdp) => cdp.screenshot(opts))
  } catch (error) {
    if (!opts.hidden || !(error instanceof ScreenshotDeadline)) throw error
    // Let the CDP lease clean up the pending copy before trying Electron's hidden capture path.
    return withCdp(wc, opts, (cdp) => cdp.captureHiddenSurface(wc, opts))
  }
}

export function cdpClick(wc: WebContents, opts: ClickOptions & { hidden: boolean }) {
  return withCdp(wc, opts, (cdp) => cdp.click(opts))
}

export function cdpHover(wc: WebContents, opts: Point & { hidden: boolean }) {
  return withCdp(wc, opts, (cdp) => cdp.hover(opts))
}

export function cdpInsertText(wc: WebContents, opts: { hidden: boolean; text: string }) {
  return withCdp(wc, opts, (cdp) => cdp.insertText(opts))
}

export function cdpPressKey(wc: WebContents, opts: PressOptions & CdpOptions & { hidden: boolean }) {
  return withCdp(wc, opts, (cdp) => cdp.pressKey(opts))
}

export function cdpWheel(wc: WebContents, opts: WheelOptions & { hidden: boolean }) {
  return withCdp(wc, opts, (cdp) => cdp.wheel(opts))
}

export function cdpEvaluate(wc: WebContents, opts: EvaluateOptions & CdpOptions & { hidden: boolean }) {
  return withCdp(wc, { ...opts, execTimeoutMs: Math.max(30_000, opts.timeoutMs + 5_000) }, (cdp) => cdp.evaluate(opts))
}
