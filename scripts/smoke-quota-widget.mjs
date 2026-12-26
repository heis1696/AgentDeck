// 订阅配额悬浮小窗冒烟（全离线：假窗端口/假 electron 垫片/假定时器注入，零真实窗口）：
// 覆盖 clampWidgetBounds（正常恢复、多屏、越界回落右下角、宽高超限钳制、无屏兜底、48px 重叠阈值）、
// buildWidgetUrl（无参/已有 query/含 hash）、QuotaWidgetController（持久化恢复、open/close/toggle/
// setPinned 状态与广播、非 disposing 关闭只隐藏不销毁、move/resize 防抖与 hide 立即落盘、
// openUsageView 回调、快捷键注册成功与占用降级、dispose 幂等注销+销毁）、
// createElectronQuotaWidget（dev URL 与生产 loadFile 装载、ready-to-show 状态收敛（就绪前 show/focus/置顶
// 空操作、hide/背景色即时执行、就绪按实时 isOpen+pinned 一次收敛、open→close→open 不重放过期指令）、
// close 事件 preventDefault 透传与 dispose 放行、quota-widget:state 广播）、registerSubscriptionsIpc 挂载的 quota-widget:* 全部 6 个 handler
// 与 set-pinned 非布尔参数拒绝、subscriptions:alert-tiers-get/set 注册与透传（极简 fakeManager 回落默认三档不崩，
// subscriptions:updated 广播载荷携带 alertTiers）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-quota-widget-smoke-'))
const outdir = path.join(tmpRoot, 'out')

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) failures++
}
const rejects = async (promise, label) => {
  try {
    await promise
    ok(false, label)
  } catch {
    ok(true, label)
  }
}
const throws = (fn, label) => {
  try {
    fn()
    ok(false, label)
  } catch {
    ok(true, label)
  }
}

// —— 测试环境（electron 垫片经 globalThis 共享给全部 bundle）——
const PRIMARY_WA = { x: 0, y: 0, width: 1920, height: 1040 }
const SECOND_WA = { x: 1920, y: 0, width: 1920, height: 1040 }

globalThis.__quotaWidgetSmoke = {
  ipcHandlers: new Map(),
  browserWindows: [],
  sends: [],
  displays: [],
  shortcutHandlers: new Map(),
  shortcutConflict: false
}

// electron 垫片：ipcMain.handle 收进 map，BrowserWindow 是可实例化的假类（记录调用/监听器），
// screen/globalShortcut 可脚本化（多屏布局与占用冲突）
const electronShim = {
  name: 'fixture-electron',
  setup(plugin) {
    plugin.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fixture-electron' }))
    plugin.onLoad({ filter: /.*/, namespace: 'fixture-electron' }, () => ({
      loader: 'js',
      contents: `
        import os from 'node:os'
        const S = () => globalThis.__quotaWidgetSmoke
        export const ipcMain = { handle: (channel, handler) => { S().ipcHandlers.set(channel, handler) } }
        export class BrowserWindow {
          static getAllWindows() { return S().browserWindows.filter((w) => !w.__destroyed) }
          constructor(opts) {
            this.opts = opts
            this.__destroyed = false
            this.calls = []
            this.listeners = new Map()
            this.onceListeners = new Map()
            const g = S()
            this.webContents = { send: (channel, payload) => g.sends.push({ channel, payload }) }
            g.browserWindows.push(this)
          }
          on(event, handler) { this.listeners.set(event, handler) }
          once(event, handler) { this.onceListeners.set(event, handler) }
          emit(event, ...args) { const h = this.listeners.get(event); if (h) h(...args) }
          emitOnce(event, ...args) { const h = this.onceListeners.get(event); if (h) h(...args) }
          loadFile(file, options) { this.loadedFile = { file, query: options?.query }; return Promise.resolve() }
          loadURL(url) { this.loadedUrl = url; return Promise.resolve() }
          getBounds() { return { x: this.opts.x, y: this.opts.y, width: this.opts.width, height: this.opts.height } }
          show() { this.calls.push('show') }
          focus() { this.calls.push('focus') }
          hide() { this.calls.push('hide'); this.emit('hide') }
          restore() { this.calls.push('restore') }
          isMinimized() { return false }
          isDestroyed() { return this.__destroyed }
          destroy() { this.__destroyed = true }
          setAlwaysOnTop(on, level) { this.calls.push(['alwaysOnTop', on, level]) }
          setBackgroundColor(color) { this.calls.push(['bg', color]) }
        }
        export const screen = {
          getAllDisplays: () => S().displays,
          getPrimaryDisplay: () => S().displays[0]
        }
        export const globalShortcut = {
          register: (accel, handler) => {
            const g = S()
            if (g.shortcutConflict) return false
            g.shortcutHandlers.set(accel, handler)
            return true
          },
          unregister: (accel) => { S().shortcutHandlers.delete(accel) }
        }
        export const app = { isPackaged: false, getPath: () => os.tmpdir(), once: () => {}, on: () => {} }
        export const dialog = { showOpenDialog: async () => ({ filePaths: [] }) }
        export const safeStorage = { isEncryptionAvailable: () => false }
        export const shell = { openExternal: () => Promise.resolve() }
        export const nativeTheme = { shouldUseDarkColors: false, on: () => {} }
      `
    }))
  }
}

const commonBuild = { bundle: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent' }
await build({ ...commonBuild, entryPoints: [path.join(root, 'src/shared/subscriptions.ts')], outfile: path.join(outdir, 'shared.cjs') })
await build({ ...commonBuild, entryPoints: [path.join(root, 'src/main/quota-widget.ts')], outfile: path.join(outdir, 'widget.cjs'), plugins: [electronShim] })
await build({ ...commonBuild, entryPoints: [path.join(root, 'src/main/ipc/subscriptions.ts')], outfile: path.join(outdir, 'ipc.cjs'), plugins: [electronShim] })

const { DEFAULT_QUOTA_WIDGET_SHORTCUT } = await import(pathToFileURL(path.join(outdir, 'shared.cjs')).href)
const {
  WIDGET_DEFAULT_SIZE,
  WIDGET_MIN_SIZE,
  WIDGET_MAX_SIZE,
  WIDGET_MARGIN,
  clampWidgetBounds,
  buildWidgetUrl,
  widgetThemeColor,
  QuotaWidgetController,
  createElectronQuotaWidget
} = await import(pathToFileURL(path.join(outdir, 'widget.cjs')).href)
const { registerSubscriptionsIpc } = await import(pathToFileURL(path.join(outdir, 'ipc.cjs')).href)

// —— 假基建 ——
const DISPLAYS = [{ workArea: PRIMARY_WA }, { workArea: SECOND_WA }]

/** 假定时器：不自动走钟，测试手动 fire；clear 打 cleared 标记 */
function makeTimers() {
  const pending = []
  return {
    pending,
    timers: {
      start: (fn, ms) => { const t = { fn, ms, cleared: false }; pending.push(t); return t },
      clear: (t) => { t.cleared = true }
    },
    fire(ms) {
      const t = pending.find((x) => !x.cleared && x.ms === ms)
      if (!t) return false
      t.cleared = true
      t.fn()
      return true
    }
  }
}

/** 假窗端口：记录 show/focus/置顶/背景色调用与事件监听，hide 同步发 'hide' 事件（对齐 Electron 语义） */
function makeFakeWindow(init) {
  const handlers = new Map()
  const win = {
    init,
    bounds: { ...init.bounds },
    shown: false,
    focused: false,
    destroyed: false,
    minimized: false,
    alwaysOnTop: [],
    backgroundColors: [],
    show() { win.shown = true },
    focus() { win.focused = true },
    hide() { win.shown = false; handlers.get('hide')?.() },
    restore() { win.minimized = false },
    isMinimized() { return win.minimized },
    isDestroyed() { return win.destroyed },
    destroy() { win.destroyed = true },
    getBounds() { return { ...win.bounds } },
    setAlwaysOnTop(on, level) { win.alwaysOnTop.push({ on, level }) },
    setBackgroundColor(color) { win.backgroundColors.push(color) },
    on(event, handler) { handlers.set(event, handler) },
    emit(event, ev) { handlers.get(event)?.(ev) }
  }
  return win
}

/** 控制器测试台：假窗 + 假快捷键 + 手动定时器 + 广播/用量回调录制 */
function makeHarness({ conflict = false, persisted = null, resolveBounds } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-quota-widget-ctl-'))
  if (persisted) fs.writeFileSync(path.join(dir, 'quota-widget.json'), JSON.stringify(persisted))
  const created = []
  const broadcasts = []
  const usageCalls = []
  const shortcuts = new Map()
  const timers = makeTimers()
  const controller = new QuotaWidgetController({
    storageDir: dir,
    ...(resolveBounds === undefined ? {} : { resolveBounds }),
    createWindow: (init) => { const win = makeFakeWindow(init); created.push(win); return win },
    registerShortcut: (accel, handler) => {
      if (conflict) return false
      shortcuts.set(accel, handler)
      return true
    },
    unregisterShortcut: (accel) => shortcuts.delete(accel),
    broadcast: (state) => broadcasts.push({ ...state }),
    onOpenUsage: () => usageCalls.push(usageCalls.length),
    timers: timers.timers
  })
  const persistFile = path.join(dir, 'quota-widget.json')
  return {
    controller, created, broadcasts, usageCalls, shortcuts, timers, dir, persistFile,
    persistedJson: () => JSON.parse(fs.readFileSync(persistFile, 'utf8')),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** 工厂测试台：走 electron 垫片的假 BrowserWindow/screen/globalShortcut */
function makeFactoryHarness({ target, conflict = false } = {}) {
  const g = globalThis.__quotaWidgetSmoke
  g.browserWindows.length = 0
  g.sends.length = 0
  g.displays = [{ id: 1, workArea: PRIMARY_WA }, { id: 2, workArea: SECOND_WA }]
  g.shortcutHandlers.clear()
  g.shortcutConflict = conflict
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-quota-widget-fac-'))
  const controller = createElectronQuotaWidget({
    storageDir: dir,
    resolveTarget: () => target,
    onOpenUsage: () => {}
  })
  return {
    controller, dir, windows: () => g.browserWindows, sends: () => g.sends, shortcuts: g.shortcutHandlers,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  }
}

try {
  // === 1. clampWidgetBounds ===
  console.log('clampWidgetBounds：')
  {
    const restored = clampWidgetBounds({ x: 120, y: 80, width: 400, height: 400 }, DISPLAYS, PRIMARY_WA)
    ok(JSON.stringify(restored) === JSON.stringify({ x: 120, y: 80, width: 400, height: 400 }), '正常恢复：屏内位置与尺寸原样保留')

    const second = clampWidgetBounds({ x: 2000, y: 100, width: 356, height: 500 }, DISPLAYS, PRIMARY_WA)
    ok(second.x === 2000 && second.y === 100, `多屏：落在副屏原位恢复 (${second.x},${second.y})`)

    const partial = clampWidgetBounds({ x: 3534, y: 100, width: 356, height: 500 }, DISPLAYS, PRIMARY_WA)
    ok(partial.x === 3484, `多屏：副屏右缘溢出 50px 夹回屏内 (${partial.x})`)

    const thin = clampWidgetBounds({ x: 1880, y: 100, width: 356, height: 500 }, [{ workArea: PRIMARY_WA }], PRIMARY_WA)
    ok(thin.x === 1548 && thin.y === 524, `重叠 40px <48 阈值 → 回落主屏右下角 (${thin.x},${thin.y})`)

    const off = clampWidgetBounds({ x: -5000, y: -5000, width: 356, height: 500 }, DISPLAYS, PRIMARY_WA)
    ok(off.x === 1920 - 356 - WIDGET_MARGIN && off.y === 1040 - 500 - WIDGET_MARGIN, `越界 → 主屏右下角留 ${WIDGET_MARGIN}px 边距`)

    const clamped = clampWidgetBounds({ x: 0, y: 0, width: 2000, height: 100 }, DISPLAYS, PRIMARY_WA)
    ok(clamped.width === WIDGET_MAX_SIZE.width && clamped.height === WIDGET_MIN_SIZE.height, `宽高超限钳制：${clamped.width}x${clamped.height}`)

    const rounded = clampWidgetBounds({ x: 0, y: 0, width: 400.6, height: 299.4 }, DISPLAYS, PRIMARY_WA)
    ok(rounded.width === 401 && rounded.height === 300, `宽高取整（${rounded.width}x${rounded.height}）`)

    const fallback = clampWidgetBounds(undefined, [], undefined)
    ok(fallback.x === 100 && fallback.y === 100 && fallback.width === WIDGET_DEFAULT_SIZE.width && fallback.height === WIDGET_DEFAULT_SIZE.height, '无屏兜底：100/100 + 默认尺寸')

    const fallbackDims = clampWidgetBounds({ width: 200, height: 2000 }, [], undefined)
    ok(fallbackDims.width === WIDGET_MIN_SIZE.width && fallbackDims.height === WIDGET_MAX_SIZE.height, `无屏兜底仍钳宽高（${fallbackDims.width}x${fallbackDims.height}）`)

    const explicitPrimary = clampWidgetBounds({ x: -9999, y: -9999 }, [{ workArea: SECOND_WA }], PRIMARY_WA)
    ok(explicitPrimary.x === 1920 - WIDGET_DEFAULT_SIZE.width - WIDGET_MARGIN, 'primaryWorkArea 参数优先于 displays[0]')
    const implicitPrimary = clampWidgetBounds({ x: -9999, y: -9999 }, [{ workArea: SECOND_WA }])
    ok(implicitPrimary.x === 3840 - WIDGET_DEFAULT_SIZE.width - WIDGET_MARGIN, 'primary 缺省用 displays[0].workArea')
  }

  // === 2. buildWidgetUrl ===
  console.log('buildWidgetUrl：')
  {
    ok(buildWidgetUrl('http://127.0.0.1:5173/') === 'http://127.0.0.1:5173/?window=quota-widget', '无参 dev URL 追加 window=quota-widget')
    const withQuery = new URL(buildWidgetUrl('http://127.0.0.1:5173/?foo=1'))
    ok(withQuery.searchParams.get('foo') === '1' && withQuery.searchParams.get('window') === 'quota-widget', '已有 query 保留')
    const withHash = new URL(buildWidgetUrl('http://127.0.0.1:5173/?foo=1#/board'))
    ok(withHash.searchParams.get('window') === 'quota-widget' && withHash.hash === '#/board', '含 hash 原样保留')
    const overwritten = new URL(buildWidgetUrl('http://127.0.0.1:5173/?window=other'))
    ok(overwritten.searchParams.get('window') === 'quota-widget', '已有 window 参数被覆盖')
  }

  // === 3. Controller：默认开窗 / 关闭只藏 / toggle / setPinned ===
  console.log('Controller 开关与置顶：')
  {
    const h = makeHarness({ resolveBounds: (saved) => clampWidgetBounds(saved, DISPLAYS, PRIMARY_WA) })
    const initial = h.controller.getState()
    ok(initial.open === false && initial.pinned === true && initial.shortcut === 'Alt+Shift+Q' && initial.shortcutRegistered === true, '初始状态：关、置顶、快捷键注册成功')
    ok(h.shortcuts.get('Alt+Shift+Q') instanceof Function, '全局快捷键 handler 已挂')
    ok(DEFAULT_QUOTA_WIDGET_SHORTCUT === 'Alt+Shift+Q', '共享常量默认快捷键一致')

    const opened = h.controller.open()
    ok(opened.open === true && opened.pinned === true, 'open() 返回 open:true')
    ok(h.created.length === 1 && h.created[0].init.bounds.x === 1548 && h.created[0].init.bounds.y === 524, '首窗落主屏右下角（经 resolveBounds）')
    ok(h.created[0].init.alwaysOnTop === true && h.created[0].init.backgroundColor === '#e9ebf1', '首窗 init：置顶 + 浅色背景（theme 未设）')
    ok(h.broadcasts.at(-1)?.open === true, 'open 广播 open:true')

    const closed = h.controller.close()
    ok(closed.open === false && h.created[0].destroyed === false, 'close() 只隐藏不销毁')
    ok(h.broadcasts.at(-1)?.open === false, 'close 广播 open:false')
    ok(h.persistedJson().bounds.width === 356, 'hide 时 bounds 立即落盘')

    const reopened = h.controller.toggle()
    ok(reopened.open === true && h.created.length === 1, 'toggle() 复用既有窗口秒开（不重建）')
    ok(h.created[0].focused === true && h.created[0].alwaysOnTop.at(-1)?.on === true, '复用路径 show+focus+同步置顶 floating')

    const pinnedOff = h.controller.setPinned(false)
    ok(pinnedOff.pinned === false && h.broadcasts.at(-1)?.pinned === false, 'setPinned(false) 更新并广播')
    ok(h.persistedJson().pinned === false, 'setPinned 持久化 pinned:false')
    ok(h.controller.toggle().open === false, '再次 toggle 关闭')

    h.controller.setPinned(true)
    ok(h.controller.getState().pinned === true && h.persistedJson().pinned === true, 'setPinned(true) 恢复置顶')
    h.cleanup()
  }

  // === 4. Controller：close 拦截 / move·resize 防抖 / 主题 / 用量跳转 / 无 resolveBounds 兜底 ===
  console.log('Controller 事件与持久化：')
  {
    const h = makeHarness({ resolveBounds: (saved) => clampWidgetBounds(saved, DISPLAYS, PRIMARY_WA) })
    h.controller.open()
    const win = h.created[0]
    win.bounds = { x: 500, y: 600, width: 400, height: 420 }
    win.emit('move')
    ok(h.timers.pending.some((t) => !t.cleared && t.ms === 300), 'move 挂 300ms 防抖定时器')
    ok(!fs.existsSync(h.persistFile), '防抖窗口期内尚未落盘（首窗 move 前无持久化文件）')
    win.emit('resize')
    ok(h.timers.pending.filter((t) => !t.cleared && t.ms === 300).length === 1, 'move+resize 共用一个防抖定时器')
    ok(h.timers.fire(300), '防抖定时器可手动触发')
    const moved = h.persistedJson().bounds
    ok(moved.x === 500 && moved.y === 600 && moved.width === 400 && moved.height === 420, `防抖到期落盘新 bounds (${moved.x},${moved.y},${moved.width}x${moved.height})`)

    win.bounds = { x: 700, y: 700, width: 400, height: 420 }
    win.emit('move')
    win.emit('hide')
    ok(h.timers.pending.every((t) => t.cleared), 'hide 取消防抖定时器')
    ok(h.persistedJson().bounds.x === 700, 'hide 时 bounds 立即落盘')

    const prevented = []
    win.emit('close', { preventDefault: () => prevented.push(1) })
    ok(prevented.length === 1, '非 disposing 触发 close → 转发调用 event.preventDefault()（Windows Alt+F4 不销毁）')
    ok(win.destroyed === false && win.shown === false, 'close 事件拦截：只隐藏不销毁')
    ok(h.controller.getState().open === false && h.broadcasts.at(-1)?.open === false, 'close 拦截广播 open:false')

    h.controller.open()
    h.controller.applyTheme('dark')
    ok(win.backgroundColors.at(-1) === '#0a0b0f', 'applyTheme(dark) 活窗换深色背景')
    ok(widgetThemeColor('dark') === '#0a0b0f' && widgetThemeColor('light') === '#e9ebf1' && widgetThemeColor(undefined) === '#e9ebf1' && widgetThemeColor('dark', 'deck') === '#0a1012', 'widgetThemeColor 主题映射')

    h.controller.openUsageView()
    ok(h.usageCalls.length === 1, 'openUsageView 转发注入回调')

    h.controller.dispose()
    win.emit('close', { preventDefault: () => prevented.push(1) })
    ok(prevented.length === 1, 'dispose() 后 close 事件放行：不再调用 preventDefault（窗口可正常关闭）')

    const noResolve = makeHarness()
    noResolve.controller.open()
    ok(noResolve.created[0].init.bounds.x === 100 && noResolve.created[0].init.bounds.y === 100, '未注入 resolveBounds → 无屏兜底 100/100')
    noResolve.cleanup()
    h.cleanup()
  }

  // === 5. Controller：持久化恢复 / 快捷键占用降级 / dispose ===
  console.log('Controller 恢复与销毁：')
  {
    const h = makeHarness({
      persisted: { pinned: false, bounds: { x: 2000, y: 100, width: 400, height: 420 } },
      resolveBounds: (saved) => clampWidgetBounds(saved, DISPLAYS, PRIMARY_WA)
    })
    ok(h.controller.getState().pinned === false, '持久化 pinned:false 恢复')
    h.controller.applyTheme('dark')
    h.controller.open()
    const init = h.created[0].init
    ok(init.bounds.x === 2000 && init.bounds.y === 100 && init.bounds.width === 400 && init.bounds.height === 420, '持久化 bounds 原位恢复（副屏内）')
    ok(init.alwaysOnTop === false && init.backgroundColor === '#0a0b0f', '恢复置顶状态与已应用主题')
    h.controller.dispose()
    ok(h.shortcuts.size === 0, 'dispose 注销全局快捷键')
    ok(h.created[0].destroyed === true, 'dispose 销毁窗口')
    h.controller.dispose()
    ok(h.created.length === 1, 'dispose 幂等（二次空跑）')
    const after = h.controller.toggle()
    ok(after.open === false && h.created.length === 1, 'dispose 后 toggle 不再建窗')
    ok(h.controller.open().open === false, 'dispose 后 open 直通返回状态')
    ok(h.controller.setPinned(true).pinned === false, 'dispose 后 setPinned 直通不改状态')
    h.cleanup()

    const conflicted = makeHarness({ conflict: true })
    ok(conflicted.controller.getState().shortcutRegistered === false, '快捷键被占用 → 降级不注册，不崩溃')
    ok(conflicted.shortcuts.size === 0, '占用时不挂 handler')
    conflicted.cleanup()

    const throwing = (() => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-quota-widget-ctl-'))
      const controller = new QuotaWidgetController({
        storageDir: dir,
        createWindow: (init) => makeFakeWindow(init),
        registerShortcut: () => { throw new Error('register failed') },
        unregisterShortcut: () => { throw new Error('unregister failed') }
      })
      const fine = controller.getState().shortcutRegistered === false
      controller.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
      return fine
    })()
    ok(throwing, 'registerShortcut 抛异常 → 降级且 dispose 不炸')

    const corrupt = makeHarness()
    fs.writeFileSync(corrupt.persistFile, '{ not valid json')
    const revivedWindows = []
    const revived = new QuotaWidgetController({
      storageDir: corrupt.dir,
      createWindow: (init) => { const win = makeFakeWindow(init); revivedWindows.push(win); return win },
      resolveBounds: (saved) => clampWidgetBounds(saved, DISPLAYS, PRIMARY_WA)
    })
    ok(revived.getState().pinned === true, '持久化文件损坏 → 回落默认值（pinned:true），不抛错')
    corrupt.cleanup()

    const shortcutCtl = makeHarness()
    const handler = shortcutCtl.shortcuts.get('Alt+Shift+Q')
    handler()
    ok(shortcutCtl.controller.getState().open === true && shortcutCtl.created.length === 1, '快捷键按下 → toggle 开窗')
    handler()
    ok(shortcutCtl.controller.getState().open === false, '再次按下 → toggle 关窗')
    shortcutCtl.cleanup()
  }

  // === 6. createElectronQuotaWidget：装载与 ready-to-show 延迟 ===
  console.log('Electron 工厂：')
  {
    const h = makeFactoryHarness({ target: { url: 'http://127.0.0.1:5173/' } })
    h.controller.open()
    const win = h.windows()[0]
    ok(!!win, '工厂创建 BrowserWindow 假实例')
    ok(win.opts.frame === false && win.opts.skipTaskbar === true && win.opts.show === false
      && win.opts.minWidth === 310 && win.opts.maxHeight === 840
      && win.opts.webPreferences.contextIsolation === true && win.opts.webPreferences.nodeIntegration === false, '窗口配置：无边框/不进任务栏/尺寸钳制/安全 webPreferences')
    ok(win.loadedUrl === 'http://127.0.0.1:5173/?window=quota-widget', `dev URL 装载带窗口参数 (${win.loadedUrl})`)
    ok(win.calls.length === 0, 'ready-to-show 前 show/focus 全部空操作（不白屏闪烁）')
    ok(h.sends().some((send) => send.channel === 'quota-widget:state' && send.payload.open === true), 'open 即广播 quota-widget:state')

    win.emitOnce('ready-to-show')
    ok(win.calls.includes('show') && win.calls.includes('focus'), 'ready-to-show 按实时状态收敛 show+focus')
    ok(win.calls.some((call) => Array.isArray(call) && call[0] === 'alwaysOnTop' && call[1] === true && call[2] === 'floating'), 'ready-to-show 同步置顶 floating')

    const factoryPrevented = []
    win.emit('close', { preventDefault: () => factoryPrevented.push(1) })
    ok(factoryPrevented.length === 1, '工厂 on 封装透传 Electron 事件对象（preventDefault 到达 close 拦截）')

    h.controller.setPinned(false)
    ok(win.calls.some((call) => Array.isArray(call) && call[0] === 'alwaysOnTop' && call[1] === false), 'setPinned 实时更新置顶')

    h.controller.open()
    h.controller.openUsageView()
    h.controller.dispose()
    ok(win.__destroyed === true, 'dispose 销毁工厂窗')
    ok(h.shortcuts.size === 0, 'dispose 注销工厂注册的快捷键')
    fs.rmSync(h.dir, { recursive: true, force: true })

    const race = makeFactoryHarness({ target: { htmlPath: 'D:/hot/0.31.0/out/renderer/index.html' } })
    race.controller.open()
    const raceWin = race.windows()[0]
    ok(raceWin.loadedFile?.query?.window === 'quota-widget', `生产 loadFile 带 window query (${raceWin.loadedFile?.file})`)
    race.controller.close()
    ok(raceWin.calls.includes('hide'), 'close 立即执行 hide（不排队）')
    raceWin.emitOnce('ready-to-show')
    ok(!raceWin.calls.includes('show'), 'open→close 竞态：ready-to-show 时按实时 isOpen 保持隐藏')
    race.controller.open()
    ok(raceWin.calls.includes('show'), '就绪后 open 直接显示（不再依赖 ready-to-show）')
    race.controller.dispose()
    fs.rmSync(race.dir, { recursive: true, force: true })

    // ready-to-show 状态收敛：就绪前 open→close→open→setPinned(false) 全部空操作，
    // 就绪那一刻只按实时状态执行一次 show/focus，用最新 pinned，绝不重放过期 hide
    const conv = makeFactoryHarness({ target: { url: 'http://127.0.0.1:5173/' } })
    conv.controller.open()
    conv.controller.close()
    conv.controller.open()
    conv.controller.setPinned(false)
    const convWin = conv.windows()[0]
    ok(convWin.calls.every((call) => call === 'hide'), '就绪前 show/focus/置顶一律空操作（无过期指令队列）')
    convWin.emitOnce('ready-to-show')
    ok(convWin.calls.filter((call) => call === 'show').length === 1 && convWin.calls.filter((call) => call === 'focus').length === 1, '就绪只执行一次 show+focus')
    ok(convWin.calls.filter((call) => call === 'hide').length === 1, '过期 hide 不重放（仅 close 当时立即执行的一次）')
    ok(convWin.calls.some((call) => Array.isArray(call) && call[0] === 'alwaysOnTop' && call[1] === false && call[2] === 'floating'), '就绪用最新 pinned=false 同步置顶 floating')
    conv.controller.dispose()
    fs.rmSync(conv.dir, { recursive: true, force: true })

    const conflicted = makeFactoryHarness({ target: { url: 'http://127.0.0.1:5173/' }, conflict: true })
    ok(conflicted.controller.getState().shortcutRegistered === false, '工厂：快捷键占用降级')
    conflicted.cleanup()
  }

  // === 7. IPC 层：quota-widget:* 六个 handler + set-pinned 校验 ===
  console.log('IPC 层：')
  {
    const handlers = globalThis.__quotaWidgetSmoke.ipcHandlers
    const h = makeHarness({ resolveBounds: (saved) => clampWidgetBounds(saved, DISPLAYS, PRIMARY_WA) })
    const fakeManager = { list: () => [], setObserver: () => {}, getQuotaThreshold: () => 80 }
    registerSubscriptionsIpc({ quotaWidget: h.controller, subscriptions: fakeManager, presets: [], getWindow: () => null })

    const state = handlers.get('quota-widget:state')
    const open = handlers.get('quota-widget:open')
    const close = handlers.get('quota-widget:close')
    const toggle = handlers.get('quota-widget:toggle')
    const setPinned = handlers.get('quota-widget:set-pinned')
    const openUsage = handlers.get('quota-widget:open-usage')
    ok(!!state && !!open && !!close && !!toggle && !!setPinned && !!openUsage, '六个 quota-widget:* handler 全部注册')
    ok(!!handlers.get('subscriptions:threshold-get'), 'subscriptions:* handler 也随 registerSubscriptionsIpc 注册')

    // subscriptions:alert-tiers-get/set 也已注册；极简 fakeManager（无 alert-tiers 方法）不崩并回落默认三档
    const alertTiersGet = handlers.get('subscriptions:alert-tiers-get')
    const alertTiersSet = handlers.get('subscriptions:alert-tiers-set')
    ok(!!alertTiersGet && !!alertTiersSet, 'subscriptions:alert-tiers-get/set 已注册')
    const fallbackTiers = await alertTiersGet(null)
    ok(!!fallbackTiers && fallbackTiers.tier1?.remainingPercent === 50 && fallbackTiers.tier3?.remainingPercent === 5, 'fakeManager 缺 getAlertTiers → 回落默认三档（50/25/5）不崩')
    const appliedTiers = await alertTiersSet(null, { tier1: { enabled: true, remainingPercent: 60 }, tier2: { enabled: true, remainingPercent: 30 }, tier3: { enabled: true, remainingPercent: 10 } })
    ok(!!appliedTiers && appliedTiers.tier1?.remainingPercent === 50, 'fakeManager 缺 setAlertTiers → 校验通过后回落默认配置不崩')
    throws(() => alertTiersSet(null, { tier1: { enabled: true, remainingPercent: 20 }, tier2: { enabled: true, remainingPercent: 50 }, tier3: { enabled: true, remainingPercent: 5 } }), 'alert-tiers-set 非严格递增档位拒绝')
    throws(() => alertTiersSet(null, { tier1: { enabled: true, remainingPercent: 100 }, tier2: { enabled: true, remainingPercent: 50 }, tier3: { enabled: true, remainingPercent: 5 } }), 'alert-tiers-set 越界档位（100）拒绝')

    // 完整 manager：透传 get/set，且 subscriptions:updated 广播载荷携带 alertTiers
    const smokeState = globalThis.__quotaWidgetSmoke
    smokeState.sends.length = 0
    smokeState.browserWindows.push({ isDestroyed: () => false, webContents: { send: (channel, payload) => smokeState.sends.push({ channel, payload }) } })
    let observerFn
    const richTiers = { tier1: { enabled: true, remainingPercent: 70 }, tier2: { enabled: true, remainingPercent: 40 }, tier3: { enabled: true, remainingPercent: 10 } }
    const richManager = {
      list: () => [],
      setObserver: (cb) => { observerFn = cb },
      getQuotaThreshold: () => 80,
      getAlertTiers: () => richTiers,
      setAlertTiers: (tiers) => tiers
    }
    registerSubscriptionsIpc({ subscriptions: richManager, presets: [] })
    ok(handlers.get('subscriptions:alert-tiers-get')(null).tier1.remainingPercent === 70, 'alert-tiers-get 透传 manager.getAlertTiers')
    ok(handlers.get('subscriptions:alert-tiers-set')(null, richTiers).tier1.remainingPercent === 70, 'alert-tiers-set 校验后透传 manager.setAlertTiers')
    observerFn([])
    const updatedPayload = smokeState.sends.find((send) => send.channel === 'subscriptions:updated')
    ok(!!updatedPayload && updatedPayload.payload.alertTiers?.tier1?.remainingPercent === 70 && updatedPayload.payload.threshold === 80, 'subscriptions:updated 广播载荷携带 alertTiers')

    ok(typeof state(null) === 'object' && state(null).open === false, 'state 转发 getState')
    ok((await open(null)).open === true, 'open 转发并开窗')
    ok((await toggle(null)).open === false, 'toggle 开→关')
    ok((await toggle(null)).open === true, 'toggle 关→开')
    throws(() => setPinned(null, 'yes'), 'set-pinned 非布尔字符串拒绝')
    throws(() => setPinned(null, 1), 'set-pinned 数字拒绝')
    ok((await setPinned(null, false)).pinned === false, 'set-pinned 布尔放行')
    openUsage(null)
    ok(h.usageCalls.length === 1, 'open-usage 转发注入回调')
    ok((await close(null)).open === false, 'close 转发')

    // 无 quotaWidget 的 ctx：不注册任何 quota-widget handler（测试/旧装配安全）
    delete globalThis.__quotaWidgetSmoke.ipcHandlers
    globalThis.__quotaWidgetSmoke.ipcHandlers = new Map()
    registerSubscriptionsIpc({ subscriptions: fakeManager, presets: [] })
    ok(![...globalThis.__quotaWidgetSmoke.ipcHandlers.keys()].some((channel) => channel.startsWith('quota-widget:')), 'ctx.quotaWidget 缺省 → 不注册 quota-widget:*')
    h.cleanup()
  }
} finally {
  delete globalThis.__quotaWidgetSmoke
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

if (failures) {
  console.error(`\n❌ QUOTA WIDGET SMOKE FAILED (${failures})`)
  process.exit(1)
}
console.log('\n✅ QUOTA WIDGET SMOKE PASSED')
