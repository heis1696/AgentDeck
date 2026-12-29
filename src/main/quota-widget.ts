// 独立桌面悬浮订阅配额小窗（QuotaWidget）主进程控制器：
// - 单个无边框紧凑窗：关闭只隐藏（下次秒开），置顶可选（默认 pinned；Windows 用 screen-saver 层级
//   避开 Electron MoveBehindTaskBarIfNeeded 任务栏锚定丢置顶坑，macOS/Linux 用 floating；不抢焦点，
//   并在置顶切换与失焦/显示/恢复/显示器和电源事件中校验自愈）；
// - 几何持久化 quota-widget.json（atomicWriteJson），恢复时按显示器 workArea 钳制（clampWidgetBounds）；
// - 全局快捷键 Alt+Shift+Q：占用/失败降级为不注册（shortcutRegistered=false），绝不崩溃；
// - 窗口/快捷键/定时器/广播全部依赖注入（端口投影），离线 smoke 用假窗全覆盖；
//   Electron 落地只在 createElectronQuotaWidget（show/focus 延迟到 ready-to-show，避免白屏闪烁）。
import fs from 'node:fs'
import path from 'node:path'
import { BrowserWindow, globalShortcut, powerMonitor, screen } from 'electron'
import { DEFAULT_SETTINGS, SKIN_CHROME, type AppSettings, type Skin } from '../shared/types'
import { DEFAULT_QUOTA_WIDGET_SHORTCUT, type QuotaWidgetBounds, type QuotaWidgetState } from '../shared/subscriptions'
import { atomicWriteJson } from './persistence'

export const WIDGET_DEFAULT_SIZE = { width: 356, height: 500 }
export const WIDGET_MIN_SIZE = { width: 310, height: 300 }
export const WIDGET_MAX_SIZE = { width: 520, height: 840 }
export const WIDGET_MARGIN = 16

/** 视为「落在屏上」的最小可见重叠：与任一显示器 workArea 重叠宽高都 ≥48px 才原位恢复 */
const MIN_VISIBLE_OVERLAP = 48

const PERSIST_FILE = 'quota-widget.json'
const SAVE_DEBOUNCE_MS = 300
const DISPLAY_DEBOUNCE_MS = 200
const TOP_CHECK_DELAY_MS = 120
const MAX_AUTO_RECOVER_ATTEMPTS = 2
const RECOVERY_DELAYS = [500, 1500, 5000]
const WIDGET_STATE_CHANNEL = 'quota-widget:state'

export type QuotaWidgetAlwaysOnTopLevel = 'floating' | 'screen-saver'

/** 置顶层级：Windows 上 'floating' 会触发 Electron 的 MoveBehindTaskBarIfNeeded()，
 *  当主屏存在全屏窗口或任务栏短暂失去 WS_EX_TOPMOST 时，SetWindowPos(hwnd, Shell_TrayWnd)
 *  会把小窗一并剥离置顶并沉到所有普通窗口之下；Windows 改用 'screen-saver' 避开任务栏锚定。
 *  macOS / Linux 无此问题，继续使用 'floating'（不遮挡 Dock / 菜单栏）。 */
export function widgetAlwaysOnTopLevel(platform: NodeJS.Platform = process.platform): QuotaWidgetAlwaysOnTopLevel {
  return platform === 'win32' ? 'screen-saver' : 'floating'
}

/** Windows 跨窗切换后可能静默拒置，先复位 Z 序再重设。 */
export function writeWidgetAlwaysOnTop(
  win: Pick<QuotaWidgetWindow, 'setAlwaysOnTop' | 'isAlwaysOnTop'>,
  pinned: boolean,
  level: QuotaWidgetAlwaysOnTopLevel
): boolean | undefined {
  const write = (on: boolean) => on ? win.setAlwaysOnTop(true, level) : win.setAlwaysOnTop(false)
  write(pinned)
  if (win.isAlwaysOnTop?.() === !pinned) {
    write(!pinned)
    write(pinned)
  }
  return win.isAlwaysOnTop?.()
}

/** 小窗背景色：随「主题 × 深浅」取 SKIN_CHROME（'system' 由调用方解析后再传入 applyTheme） */
export function widgetThemeColor(theme: AppSettings['theme'] | undefined, skin: Skin = DEFAULT_SETTINGS.skin): string {
  return SKIN_CHROME[skin][theme === 'dark' ? 'dark' : 'light'].backgroundColor
}

/** 恢复几何钳制：宽高钳到 [MIN, MAX]；原位与任一 workArea 重叠足够大则夹回该屏，否则落主屏右下角（留 16px 边距） */
export function clampWidgetBounds(
  saved: Partial<QuotaWidgetBounds> | undefined,
  displays: ReadonlyArray<{ workArea: QuotaWidgetBounds }>,
  primaryWorkArea?: QuotaWidgetBounds
): QuotaWidgetBounds {
  const width = Math.min(WIDGET_MAX_SIZE.width, Math.max(WIDGET_MIN_SIZE.width, Math.round(saved?.width ?? WIDGET_DEFAULT_SIZE.width)))
  const height = Math.min(WIDGET_MAX_SIZE.height, Math.max(WIDGET_MIN_SIZE.height, Math.round(saved?.height ?? WIDGET_DEFAULT_SIZE.height)))
  if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) {
    const x0 = saved!.x!
    const y0 = saved!.y!
    for (const display of displays) {
      const workArea = display.workArea
      const overlapWidth = Math.min(x0 + width, workArea.x + workArea.width) - Math.max(x0, workArea.x)
      const overlapHeight = Math.min(y0 + height, workArea.y + workArea.height) - Math.max(y0, workArea.y)
      if (overlapWidth < MIN_VISIBLE_OVERLAP || overlapHeight < MIN_VISIBLE_OVERLAP) continue
      return {
        x: workArea.width >= width ? Math.min(Math.max(x0, workArea.x), workArea.x + workArea.width - width) : workArea.x,
        y: workArea.height >= height ? Math.min(Math.max(y0, workArea.y), workArea.y + workArea.height - height) : workArea.y,
        width,
        height
      }
    }
  }
  const primary = primaryWorkArea ?? displays[0]?.workArea
  if (!primary) return { x: 100, y: 100, width, height }
  return {
    x: Math.max(primary.x, primary.x + primary.width - width - WIDGET_MARGIN),
    y: Math.max(primary.y, primary.y + primary.height - height - WIDGET_MARGIN),
    width,
    height
  }
}

/** 渲染入口 URL（开发态 dev server）：带 ?window=quota-widget，保留已有 query 与 hash */
export function buildWidgetUrl(baseUrl: string): string {
  const url = new URL(baseUrl)
  url.searchParams.set('window', 'quota-widget')
  return url.toString()
}

/** 小窗端口（Electron BrowserWindow 的最小子集投影；smoke 注入假窗） */
export interface QuotaWidgetWindow {
  load?(onFailure: () => void): Promise<void>
  show(): void
  focus(): void
  hide(): void
  restore(): void
  isMinimized(): boolean
  isDestroyed(): boolean
  isVisible?(): boolean
  isAlwaysOnTop?(): boolean | undefined
  moveTop?(): void
  destroy(): void
  getBounds(): QuotaWidgetBounds
  setBounds?(bounds: QuotaWidgetBounds): void
  setAlwaysOnTop(on: boolean, level?: string): void
  setBackgroundColor?(color: string): void
  on(event: string, handler: (event?: { preventDefault?: () => void }, ...args: unknown[]) => void): void
}

/** 首次 open 建窗参数：几何/置顶/背景色全部由 controller 决定（主题经 applyTheme 流入） */
export interface QuotaWidgetWindowInit {
  bounds: QuotaWidgetBounds
  alwaysOnTop: boolean
  backgroundColor: string
}

export interface QuotaWidgetTimers {
  start(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

export interface QuotaWidgetDeps {
  /** 持久化目录（quota-widget.json 落此处，惯例 app.getPath('userData')） */
  storageDir: string
  /** 全局快捷键（缺省 Alt+Shift+Q；空串禁用注册） */
  shortcut?: string
  /** 置顶层级（缺省按平台自动选择：win32 用 screen-saver，其余用 floating） */
  alwaysOnTopLevel?: QuotaWidgetAlwaysOnTopLevel
  /** 首次 open 时创建并装载窗口（工厂里延迟到 ready-to-show 再 show） */
  createWindow: (init: QuotaWidgetWindowInit) => QuotaWidgetWindow
  /** 持久化 bounds 恢复（缺省无显示器信息 → 兜底 100/100） */
  resolveBounds?: (saved: Partial<QuotaWidgetBounds> | undefined) => QuotaWidgetBounds
  registerShortcut?: (accelerator: string, handler: () => void) => boolean
  unregisterShortcut?: (accelerator: string) => void
  /** 状态广播（'quota-widget:state'；工厂向所有未销毁窗口发送） */
  broadcast?: (state: QuotaWidgetState) => void
  /** 「查看完整用量」：跳主窗口用量页（index.ts 注入导航逻辑） */
  onOpenUsage?: () => void
  /** 销毁时的宿主清理钩子（如注销 screen / powerMonitor 监听） */
  onDispose?: () => void
  /** move/resize 防抖定时器（缺省 setTimeout；smoke 注入手动走钟） */
  timers?: QuotaWidgetTimers
}

interface QuotaWidgetPersisted { pinned?: boolean; bounds?: Partial<QuotaWidgetBounds> }

function loadPersisted(file: string): QuotaWidgetPersisted {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as QuotaWidgetPersisted
  } catch {
    return {}
  }
}

function defaultResolveBounds(saved: Partial<QuotaWidgetBounds> | undefined): QuotaWidgetBounds {
  return clampWidgetBounds(saved, [], undefined)
}

export class QuotaWidgetController {
  private window: QuotaWidgetWindow | null = null
  /** 「打开」状态：close = 只隐藏窗口（窗口本体保留以便秒开），dispose 才销毁 */
  private visible = false
  private pinned: boolean
  private savedBounds: Partial<QuotaWidgetBounds> | undefined
  private theme: AppSettings['theme'] | undefined
  private skin: Skin | undefined
  private readonly shortcut: string
  private readonly alwaysOnTopLevel: QuotaWidgetAlwaysOnTopLevel
  private shortcutRegistered = false
  private disposing = false
  private saveHandle: unknown = null
  private displayHandle: unknown = null
  private retryHandle: unknown = null
  private topCheckHandle: unknown = null
  private syncingAlwaysOnTop = false
  private autoRecoverAttempts = 0
  private retries = 0
  private readonly timers: QuotaWidgetTimers
  private readonly persistFile: string

  constructor(private readonly deps: QuotaWidgetDeps) {
    this.shortcut = deps.shortcut ?? DEFAULT_QUOTA_WIDGET_SHORTCUT
    this.alwaysOnTopLevel = deps.alwaysOnTopLevel ?? widgetAlwaysOnTopLevel()
    this.timers = deps.timers ?? {
      start: (fn, ms) => setTimeout(fn, ms),
      clear: (handle) => clearTimeout(handle as NodeJS.Timeout)
    }
    this.persistFile = path.join(deps.storageDir, PERSIST_FILE)
    const persisted = loadPersisted(this.persistFile)
    this.pinned = persisted.pinned !== false
    this.savedBounds = persisted.bounds
    // 全局快捷键：占用/失败降级为不注册，绝不崩溃
    if (deps.registerShortcut && this.shortcut) {
      try {
        this.shortcutRegistered = deps.registerShortcut(this.shortcut, () => { this.toggle() }) === true
      } catch {
        this.shortcutRegistered = false
      }
    }
  }

  getState(): QuotaWidgetState {
    return { open: this.visible, pinned: this.pinned, shortcut: this.shortcut, shortcutRegistered: this.shortcutRegistered }
  }

  /** 快捷键按下 / 托盘菜单 / 渲染层请求共用同一开关 */
  toggle(): QuotaWidgetState {
    if (this.disposing) return this.getState()
    return this.visible ? this.close() : this.open()
  }

  open(): QuotaWidgetState {
    if (this.disposing) return this.getState()
    this.cancelRetry()
    this.cancelTopCheck()
    this.autoRecoverAttempts = 0
    this.visible = true
    this.present(true)
    this.broadcast()
    return this.getState()
  }

  private present(focus: boolean): void {
    if (!this.window || this.window.isDestroyed()) {
      try {
        const win = this.window = this.deps.createWindow({
          bounds: (this.deps.resolveBounds ?? defaultResolveBounds)(this.savedBounds),
          alwaysOnTop: this.pinned,
          backgroundColor: widgetThemeColor(this.theme, this.skin)
        })
        this.wireWindow(win)
        const failed = () => this.recover(win)
        void win.load?.(failed).catch(failed)
      } catch {
        this.recover(this.window)
        return
      }
      // show/focus 经端口发出：Electron 工厂在 ready-to-show 前空操作（就绪时按 isOpen 收敛，避免白屏闪烁），假窗直通
    } else {
      if (this.window.isMinimized()) this.window.restore()
      this.reclampBounds(this.window)
    }
    this.window.show()
    if (focus) this.window.focus()
    this.syncAlwaysOnTop({ raise: true })
  }

  private cancelRetry(): void {
    if (this.retryHandle !== null) this.timers.clear(this.retryHandle)
    this.retryHandle = null
    this.retries = 0
  }

  private cancelTopCheck(): void {
    if (this.topCheckHandle !== null) this.timers.clear(this.topCheckHandle)
    this.topCheckHandle = null
  }

  private recover(win: QuotaWidgetWindow | null): void {
    if (this.disposing || this.window !== win) return
    this.cancelDisplayCheck()
    this.cancelTopCheck()
    this.window = null
    if (win && !win.isDestroyed()) {
      this.saveBoundsNow(win)
      win.destroy()
    }
    if (!this.visible) return
    const delay = RECOVERY_DELAYS[this.retries++]
    if (delay === undefined) {
      this.close()
      return
    }
    this.retryHandle = this.timers.start(() => {
      this.retryHandle = null
      if (!this.disposing && this.visible && !this.window) this.present(false)
    }, delay)
  }

  close(): QuotaWidgetState {
    if (this.disposing) return this.getState()
    this.cancelDisplayCheck()
    this.cancelRetry()
    this.cancelTopCheck()
    if (this.window && !this.window.isDestroyed()) {
      this.window.hide() // hide 事件同步落盘当前 bounds（见 wireWindow）
    }
    if (this.visible) {
      this.visible = false
      this.broadcast()
    }
    return this.getState()
  }

  setPinned(pinned: boolean): QuotaWidgetState {
    if (this.disposing) return this.getState()
    this.pinned = pinned
    this.autoRecoverAttempts = 0
    this.cancelTopCheck()
    this.persist()
    this.syncAlwaysOnTop({ raise: this.visible })
    this.broadcast()
    return this.getState()
  }

  applyTheme(theme: AppSettings['theme'] | undefined, skin?: Skin): void {
    this.theme = theme
    this.skin = skin
    if (!this.window || this.window.isDestroyed()) return
    try { this.window.setBackgroundColor?.(widgetThemeColor(theme, skin)) } catch { /* ignore */ }
  }

  openUsageView(): void {
    this.deps.onOpenUsage?.()
  }

  /** 供工厂 ready-to-show 判定：加载完成那一刻用户是否仍要开窗（open→close 竞态丢弃挂起的 show） */
  isOpen(): boolean {
    return this.visible
  }

  /** 将窗口原生置顶态收敛到 this.pinned：
   *  - 置顶开启时：写入平台对应层级；若 Electron/Win32 静默拒置（isAlwaysOnTop 仍为 false，
   *    多见于他进程前景态下跨窗切换焦点后），先 setAlwaysOnTop(false) 复位 Z 序槽位再重设；
   *    raise=true 且窗口可见时补一次 moveTop() 压过同级置顶窗（不抢焦点）。
   *  - 置顶关闭时：仅传 false（不带 level），若仍残留置顶则做一次对称复位。
   *  - 若复位后原生状态仍与期望不一致，在解除同步保护后安排一次有界延迟复检。 */
  syncAlwaysOnTop(opts?: { raise?: boolean }): void {
    if (this.disposing || !this.window || this.window.isDestroyed()) return
    const win = this.window
    let stillMismatched = false
    this.syncingAlwaysOnTop = true
    try {
      const actual = writeWidgetAlwaysOnTop(win, this.pinned, this.alwaysOnTopLevel)
      if (actual === this.pinned) this.autoRecoverAttempts = 0
      else if (actual !== undefined) stillMismatched = true
      if (this.pinned && opts?.raise && this.visible && !stillMismatched && (win.isVisible?.() ?? true)) {
        win.moveTop?.()
      }
    } catch { /* ignore */ } finally {
      this.syncingAlwaysOnTop = false
    }
    if (stillMismatched) this.scheduleTopCheck(win)
  }

  /** 供系统级事件（显示器/DPI 变更、锁屏解锁、休眠唤醒）触发：仅在打开且置顶态下巩固置顶，
   *  并安排一次延迟校验兜住 Windows DWM 在系统事件回调结束后才剥离 WS_EX_TOPMOST 的时序 */
  reassertAlwaysOnTop(): void {
    if (this.disposing || !this.visible || !this.pinned || !this.window || this.window.isDestroyed()) return
    this.autoRecoverAttempts = 0
    this.syncAlwaysOnTop({ raise: true })
    this.scheduleTopCheck(this.window)
  }

  onDisplayChanged(): void {
    this.reassertAlwaysOnTop()
    const win = this.window
    if (this.disposing || !this.visible || !win || win.isDestroyed()) return
    this.cancelDisplayCheck()
    this.displayHandle = this.timers.start(() => {
      this.displayHandle = null
      this.reclampBounds(win)
    }, DISPLAY_DEBOUNCE_MS)
  }

  private cancelDisplayCheck(): void {
    if (this.displayHandle !== null) this.timers.clear(this.displayHandle)
    this.displayHandle = null
  }

  private reclampBounds(win: QuotaWidgetWindow): void {
    if (this.disposing || !this.visible || this.window !== win || win.isDestroyed() || !win.setBounds) return
    try {
      const current = win.getBounds()
      const next = this.deps.resolveBounds?.(current)
      if (next && (current.x !== next.x || current.y !== next.y ||
        current.width !== next.width || current.height !== next.height)) {
        win.setBounds(next)
      }
    } catch { /* 显示器切换中可能暂时取不到工作区 */ }
  }

  /** 幂等清理：防抖定时器、全局快捷键、宿主监听、窗口（dispose 后 close 拦截直通，窗口直接销毁） */
  dispose(): void {
    if (this.disposing) return
    this.disposing = true
    this.cancelDisplayCheck()
    this.cancelRetry()
    this.cancelTopCheck()
    if (this.saveHandle !== null) {
      this.timers.clear(this.saveHandle)
      this.saveHandle = null
    }
    try { this.deps.onDispose?.() } catch { /* ignore */ }
    if (this.deps.unregisterShortcut && this.shortcut) {
      try { this.deps.unregisterShortcut(this.shortcut) } catch { /* ignore */ }
    }
    this.shortcutRegistered = false
    if (this.window && !this.window.isDestroyed()) this.window.destroy()
    this.window = null
    this.visible = false
  }

  private healAlwaysOnTopIfDrifted(window: QuotaWidgetWindow): void {
    if (this.disposing || this.window !== window || window.isDestroyed() || this.syncingAlwaysOnTop) return
    if (this.pinned && !this.visible) return
    let actual: boolean | undefined
    try { actual = window.isAlwaysOnTop?.() } catch { return }
    if (actual === undefined) return
    if (actual === this.pinned) {
      this.autoRecoverAttempts = 0
      return
    }
    if (this.autoRecoverAttempts >= MAX_AUTO_RECOVER_ATTEMPTS) return
    this.autoRecoverAttempts += 1
    this.syncAlwaysOnTop({ raise: this.pinned && this.visible })
  }

  private scheduleTopCheck(window: QuotaWidgetWindow): void {
    if (this.disposing || this.window !== window || window.isDestroyed()) return
    if (this.pinned && !this.visible) return
    if (this.autoRecoverAttempts >= MAX_AUTO_RECOVER_ATTEMPTS) return
    this.cancelTopCheck()
    this.topCheckHandle = this.timers.start(() => {
      this.topCheckHandle = null
      this.healAlwaysOnTopIfDrifted(window)
    }, TOP_CHECK_DELAY_MS)
  }

  private broadcast(): void {
    try { this.deps.broadcast?.(this.getState()) } catch { /* 广播失败不阻断 */ }
  }

  private wireWindow(window: QuotaWidgetWindow): void {
    // 关闭只藏不销毁：拦截关闭事件（转发 preventDefault，否则 Windows Alt+F4 仍会销毁窗口）
    // + bounds 落盘 + 状态广播，托盘/快捷键下次秒开；dispose 后放行让窗口正常关闭
    window.on('close', (event) => {
      if (this.disposing || this.window !== window) return
      event?.preventDefault?.()
      this.close()
    })
    // hide/close 事件的统一保存点（hide 在 hide() 调用内同步发出）
    window.on('hide', () => {
      if (this.disposing || this.window !== window || window.isDestroyed()) return
      this.cancelDisplayCheck()
      this.cancelTopCheck()
      this.saveBoundsNow(window)
    })
    // 运行期置顶漂移自愈（Windows 切全屏/任务栏/他窗切换偶发剥离 WS_EX_TOPMOST）：
    // 正常仍置顶时只做一次只读 isAlwaysOnTop() 判断，零闪烁、不抢焦点；仅实测跌落时补置顶
    window.on('blur', () => {
      if (this.disposing || this.window !== window || window.isDestroyed() || !this.visible || !this.pinned || this.syncingAlwaysOnTop) return
      this.healAlwaysOnTopIfDrifted(window)
      this.scheduleTopCheck(window)
    })
    const onActive = () => {
      if (this.disposing || this.window !== window || window.isDestroyed() || !this.visible || !this.pinned || this.syncingAlwaysOnTop) return
      this.autoRecoverAttempts = 0
      this.healAlwaysOnTopIfDrifted(window)
    }
    window.on('focus', onActive)
    window.on('show', onActive)
    window.on('restore', onActive)
    window.on('always-on-top-changed', (_event, isAlwaysOnTop) => {
      if (this.disposing || this.window !== window || window.isDestroyed() || !this.visible || !this.pinned || this.syncingAlwaysOnTop) return
      if (isAlwaysOnTop === true) {
        this.autoRecoverAttempts = 0
        return
      }
      if (isAlwaysOnTop === false || window.isAlwaysOnTop?.() === false) {
        this.scheduleTopCheck(window)
      }
    })
    // move/resize 防抖 300ms 落盘；hide 时立即保存（防抖来不及）
    const scheduleSave = () => {
      if (this.disposing || this.window !== window || window.isDestroyed()) return
      try { this.savedBounds = window.getBounds() } catch { return }
      if (this.saveHandle !== null) this.timers.clear(this.saveHandle)
      this.saveHandle = this.timers.start(() => {
        this.saveHandle = null
        this.persist()
      }, SAVE_DEBOUNCE_MS)
    }
    window.on('move', scheduleSave)
    window.on('resize', scheduleSave)
  }

  private saveBoundsNow(window: QuotaWidgetWindow): void {
    if (this.saveHandle !== null) {
      this.timers.clear(this.saveHandle)
      this.saveHandle = null
    }
    try { this.savedBounds = window.getBounds() } catch { return }
    this.persist()
  }

  private persist(): void {
    try {
      atomicWriteJson(this.persistFile, { pinned: this.pinned, bounds: this.savedBounds ?? null })
    } catch { /* 持久化失败不阻断（下次 hide/move 再试） */ }
  }
}

export interface ElectronQuotaWidgetOptions {
  storageDir: string
  timers?: QuotaWidgetTimers
  iconPath?: string
  preloadPath?: string
  shortcut?: string
  /** 渲染入口动态解析（与主窗口共用热更解析 resolveRendererHtml；每次建窗时重新求值，完美兼容热更） */
  resolveTarget: () => { url?: string; htmlPath: string }
  /** 小窗「查看完整用量」：跳主窗口 usage 页 */
  onOpenUsage?: () => void
}

/** Electron 落地工厂：窗口 show/focus 延迟到 ready-to-show（期间 open→close 竞态丢弃挂起 show，避免白屏闪烁） */
export function createElectronQuotaWidget(opts: ElectronQuotaWidgetOptions): QuotaWidgetController {
  const workAreas = (): Array<{ workArea: QuotaWidgetBounds }> => {
    try {
      const primary = screen.getPrimaryDisplay()
      const others = screen.getAllDisplays().filter((display) => display.id !== primary.id)
      return [primary, ...others]
    } catch {
      return []
    }
  }
  const broadcastState = (state: QuotaWidgetState): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue
      try { win.webContents.send(WIDGET_STATE_CHANNEL, state) } catch { /* 单窗失败不阻断 */ }
    }
  }
  const hostCleanups: Array<() => void> = []
  const listenHost = (
    emitter: { on?: (event: string, listener: () => void) => unknown; removeListener?: (event: string, listener: () => void) => unknown } | undefined,
    event: string,
    listener: () => void
  ): void => {
    if (typeof emitter?.on !== 'function') return
    try {
      emitter.on(event, listener)
      hostCleanups.push(() => {
        try { emitter.removeListener?.(event, listener) } catch { /* ignore */ }
      })
    } catch { /* ignore */ }
  }
  const controller = new QuotaWidgetController({
    storageDir: opts.storageDir,
    timers: opts.timers,
    ...(opts.shortcut !== undefined ? { shortcut: opts.shortcut } : {}),
    resolveBounds: (saved) => {
      const areas = workAreas()
      return clampWidgetBounds(saved, areas, areas[0]?.workArea)
    },
    registerShortcut: (accelerator, handler) => globalShortcut.register(accelerator, handler),
    unregisterShortcut: (accelerator) => { globalShortcut.unregister(accelerator) },
    broadcast: broadcastState,
    ...(opts.onOpenUsage ? { onOpenUsage: opts.onOpenUsage } : {}),
    onDispose: () => {
      for (const off of hostCleanups.splice(0)) off()
    },
    createWindow: (init) => {
      const win = new BrowserWindow({
        x: init.bounds.x,
        y: init.bounds.y,
        width: init.bounds.width,
        height: init.bounds.height,
        frame: false,
        resizable: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        show: false,
        alwaysOnTop: init.alwaysOnTop,
        minWidth: WIDGET_MIN_SIZE.width,
        minHeight: WIDGET_MIN_SIZE.height,
        maxWidth: WIDGET_MAX_SIZE.width,
        maxHeight: WIDGET_MAX_SIZE.height,
        backgroundColor: init.backgroundColor,
        ...(opts.iconPath ? { icon: opts.iconPath } : {}),
        webPreferences: {
          preload: opts.preloadPath ?? path.join(__dirname, '../preload/index.js'),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: false
        }
      })
      // ready-to-show 状态收敛：就绪前 show/focus/置顶一律空操作（不排队——open→close→open
      // 绝不重放过期 hide），hide/背景色就绪前即安全可执行；就绪那一刻按实时 pinned 收敛顺序：
      // - 未置顶（如加载期被 setPinned(false)）：先清除残留原生置顶再 show，避免首显闪现旧置顶态；
      // - 置顶：先在 ready=false 下呈现（避免同步 show 事件重复写置顶），再开启 ready 并一次收敛置顶态。
      let ready = false
      let focusRequested = false
      win.once('ready-to-show', () => {
        if (win.isDestroyed()) return
        const showIfOpen = () => {
          if (!controller.isOpen()) return
          if (focusRequested) {
            try { win.show(); win.focus() } catch { /* ignore */ }
          } else {
            try { win.showInactive() } catch { /* ignore */ }
          }
        }
        if (!controller.getState().pinned) {
          ready = true
          controller.syncAlwaysOnTop({ raise: false })
          showIfOpen()
        } else {
          showIfOpen()
          ready = true
          controller.syncAlwaysOnTop({ raise: controller.isOpen() })
        }
      })
      return {
        load: async (onFailure) => {
          win.webContents.once('render-process-gone', onFailure)
          const target = opts.resolveTarget()
          if (target.url) await win.loadURL(buildWidgetUrl(target.url))
          else await win.loadFile(target.htmlPath, { query: { window: 'quota-widget' } })
        },
        show: () => { if (ready) { try { win.show() } catch { /* ignore */ } } },
        focus: () => { focusRequested = true; if (ready) { try { win.focus() } catch { /* ignore */ } } },
        hide: () => { try { win.hide() } catch { /* ignore */ } },
        restore: () => { try { win.restore() } catch { /* ignore */ } },
        isMinimized: () => { try { return win.isMinimized() } catch { return false } },
        isDestroyed: () => { try { return win.isDestroyed() } catch { return true } },
        isVisible: () => { if (!ready) return false; try { return win.isVisible() } catch { return false } },
        isAlwaysOnTop: () => { if (!ready) return undefined; try { return win.isAlwaysOnTop() } catch { return undefined } },
        moveTop: () => { if (ready) { try { win.moveTop() } catch { /* ignore */ } } },
        destroy: () => { try { win.destroy() } catch { /* ignore */ } },
        getBounds: () => win.getBounds(),
        setBounds: (bounds) => {
          if (workAreas().length) win.setBounds(bounds)
        },
        setAlwaysOnTop: (on, level) => {
          if (!ready) return
          try {
            if (on) win.setAlwaysOnTop(true, (level ?? widgetAlwaysOnTopLevel()) as Parameters<typeof win.setAlwaysOnTop>[1])
            else win.setAlwaysOnTop(false)
          } catch { /* ignore */ }
        },
        setBackgroundColor: (color) => { try { win.setBackgroundColor(color) } catch { /* ignore */ } },
        on: (event, handler) => win.on(event as 'close', (ev?: Electron.Event, ...args: unknown[]) => handler(ev, ...args))
      }
    }
  })
  // 显示器/DPI 变更、锁屏解锁、休眠唤醒后 Windows DWM 可能丢失无边框小窗置顶，收到系统事件时补一次巩固
  const reassert = () => { controller.reassertAlwaysOnTop() }
  for (const event of ['display-metrics-changed', 'display-added', 'display-removed']) {
    listenHost(screen as unknown as Parameters<typeof listenHost>[0], event, () => controller.onDisplayChanged())
  }
  listenHost(powerMonitor as unknown as { on?: (e: string, fn: () => void) => unknown; removeListener?: (e: string, fn: () => void) => unknown }, 'unlock-screen', reassert)
  listenHost(powerMonitor as unknown as { on?: (e: string, fn: () => void) => unknown; removeListener?: (e: string, fn: () => void) => unknown }, 'resume', reassert)
  return controller
}
