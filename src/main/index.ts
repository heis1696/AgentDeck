// AgentDeck 主进程入口
import { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, nativeTheme, net, safeStorage, screen, shell } from 'electron'
import { GitWorkbenchService } from './git-ui'
import { atomicWriteJson, readJsonFile } from './persistence'
import { createGitAiReadOnlyBackends } from './git-ui/ai'
import { sharedPathKey } from '../shared/path-key'
import { isTerminalTaskStatus } from '../shared/taskflow'
import fs from 'node:fs'
import path from 'node:path'
import { TaskStore } from './store'
import { BackgroundTaskStore } from './background-task-store'
import { TaskRunner } from './runner'
import { IssueStore } from './issue-store'
import { GoalStore } from './goal-store'
import { GoalController } from './goal-controller'
import { AgentSessionRegistry } from './agent-sessions'
import { consultRequestPrompt } from './prompts'
import { MeetingController } from './meeting-controller'
import { MeetingStore } from './meeting-store'
import { TaskService } from './task-service'
import { prepareManualTaskStart, reconcileStartupTasks } from './handoff'
import { EventLog } from './event-log'
import { startIssueRetention } from './retention'
import { AutomationStore } from './automation-store'
import { AutomationEngine } from './automation-engine'
import { loadSettings, saveSettings } from './settings'
import {
  loadWindowState,
  saveWindowState,
  WINDOW_MIN_HEIGHT,
  WINDOW_MIN_WIDTH,
  type WindowRect,
  type WindowWorkArea
} from './window-state'
import { loadAgents, newAgentId, saveAgents, type Agent } from './agents'
import { loadAgentGroups } from './agent-groups'
import { loadPresets, type ApiPreset } from './presets'
import { deriveWorkspaceKeySync } from '../shared/team-evolution'
import { AgentRevisionStore, TeamEvolutionService, WorkerReviewStore, recordWorkerReviewSafely } from './team-evolution'
import { InnerCouncilService, InnerCouncilStore } from './inner-council'
import { ConsultService, ConsultStore } from './consult-service'
import { BorrowService, BorrowStore } from './borrow-service'
import { FamilyNoteStore, pruneOrphanFamilyNotes } from './family-notes'
import { createZcodeBackend } from './backends/zcode'
import { createClaudeBackend } from './backends/claude'
import { createCodexBackend } from './backends/codex'
import { createOpencodeBackend } from './backends/opencode'
import { createDshBackend } from './backends/dsh'
import { resolveDshCredentialsBridge } from './backends/dsh-credentials'
import { createAgyBackend } from './backends/agy'
import { createPiBackend } from './backends/pi'
import { createWorkbuddyBackend } from './backends/workbuddy'
import type { AgentBackend } from './backends/types'
import { DEFAULT_SETTINGS, SKIN_CHROME, type AgentThinking, type AppSettings, type Task, type RunTrigger } from '../shared/types'
import type { AgentGroup } from '../shared/contracts'
import { ensureSharedDir } from './skills'
import { deleteReportCopies, evictIdlePoolEntries, listWorktreeMetadata, reclaimWorktree, removeWorktree, resolveRepositoryRoot, sameWorktreePath, shouldKeepTaskWorktree, setWorktreeOwner, sweepReportCopies, sweepWorktrees, uniquePathsByKey, worktreePathKey } from './git'
import { buildFeedbackCopyMarkdown, deleteFallbackReportCopies, FALLBACK_REPORTS_SUBDIR, formatReportTurnSuffix, sweepFallbackReportCopies } from './execution/feedback-store'
import { collectWorktreeReclaims } from './ipc/tasks'
import { relayIssueCommentOrEvent, type IssueRelayChannels } from './issue-relay'
import { registerIpcHandlers, type CreateTaskInput } from './ipc/register'
import { SidecarManager } from './sidecar'
import { verifyAcceptance } from './acceptance-verifier'
import { resolveHotState } from './hot/resolve'
import { clearPointer, readPointer } from './hot/pointer'
import { HotUpdater } from './hot/updater'
import { sweepOldShellDirs } from './hot/shell'
import { MergeQueue } from './merge-queue'
import { assessTaskThinking, TriageBroker } from './thinking-triage'
import { createElectronSubscriptionManager } from './ipc/subscriptions'
import { registerElectronNetFetch } from './net-fetch'
import { MonitorManager, createSystemMonitorClock } from './execution/monitor'
import type { SubscriptionManager } from './subscriptions'
import { createElectronQuotaWidget, type QuotaWidgetController } from './quota-widget'
import { DEFAULT_QUOTA_WIDGET_SHORTCUT } from '../shared/subscriptions'
import { PreviewStaticServer } from './preview-server'
import { DevServerManager } from './dev-server-manager'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
/** 真正退出进行中（托盘退出/热更 relaunch/app.quit 收尾）：close 不再拦截为隐藏到托盘 */
let quitting = false
let trayHintShown = false
let settings: AppSettings
let store: TaskStore
let backgroundTaskStore: BackgroundTaskStore | null = null
let runner: TaskRunner
let gitWorkbench: GitWorkbenchService | undefined
let mergeQueue: MergeQueue | undefined
let mergeQueueTimer: ReturnType<typeof setInterval> | undefined
let issueStore: IssueStore
let goalStore: GoalStore
let goalController!: GoalController
let automationStore: AutomationStore
let automationEngine: AutomationEngine | undefined
let taskService: TaskService
let agentSessions!: AgentSessionRegistry
let meetingController!: MeetingController
let innerCouncil: InnerCouncilService | null = null
let consultService: ConsultService | null = null
let borrowService: BorrowService | null = null
let familyNoteStore: FamilyNoteStore | null = null
let sidecarManager: SidecarManager
let triageBroker: TriageBroker | null = null
let subscriptionManager: SubscriptionManager | null = null
let quotaWidget: QuotaWidgetController | null = null
let previewServer: PreviewStaticServer | null = null
let devServerManager: DevServerManager | null = null
let automationTimer: NodeJS.Timeout | undefined
let worktreeMaintenanceTimer: NodeJS.Timeout | undefined
let hotUpdater: HotUpdater
/** 当前窗口加载的热更渲染层版本目录（null = 内置）；did-fail-load 溯源用（§4.3） */
let hotRendererVersionDir: string | null = null
let rendererGoneCount = 0
let rendererGoneAt = 0
let quitInProgress = false
let quitReady = false
let agents: Agent[]
let presets: ApiPreset[]
let agentGroups: AgentGroup[] = []
const backends = new Map<string, AgentBackend>()

// —— dev 数据目录隔离：dev 与打包版共用 userData 会互踩同一份数据（任一侧启动恢复都把对方
// running 的任务标记中断并反复补写同文评论，issues/index.json 双向覆盖打穿 runId 去重），
// dev 固定落到独立的 agentdeck-dev。必须先于单实例锁声明：锁以 userData 为键，dev 只与 dev 互斥。
// bootstrap 里显式指定的 AGENTDECK_USER_DATA_DIR 优先（测试隔离通道不被隐式重定向劫持） ——
if (!app.isPackaged && !process.env.AGENTDECK_USER_DATA_DIR) {
  app.setPath('userData', path.join(app.getPath('appData'), 'agentdeck-dev'))
  seedDevDataSnapshot()
}

/** dev 数据快照：首启把生产目录的应用数据（配置 + 各 store）拷入 agentdeck-dev，之后 dev 独立
 *  读写、永不回写生产。只拷数据文件——Chromium 缓存与 sidecar-*.json（活动进程状态）不拷；
 *  AGENTDECK_DEV_SEED=1 可强制用生产快照覆盖刷新（同名文件被替换，dev 独有数据保留）。 */
function seedDevDataSnapshot(): void {
  const dev = app.getPath('userData')
  const prod = path.join(app.getPath('appData'), 'agentdeck')
  if (!fs.existsSync(prod)) return
  const seeded = fs.existsSync(path.join(dev, 'settings.json')) || fs.existsSync(path.join(dev, 'tasks'))
  if (seeded && process.env.AGENTDECK_DEV_SEED !== '1') return
  const cp = (name: string, recursive: boolean) => {
    try {
      fs.cpSync(path.join(prod, name), path.join(dev, name), recursive ? { recursive: true } : {})
    } catch { /* 单项失败跳过，不阻断启动 */ }
  }
  for (const name of ['settings.json', 'agents.json', 'api-presets.json', 'agent-groups.json']) if (fs.existsSync(path.join(prod, name))) cp(name, false)
  for (const name of ['tasks', 'issues', 'goals', 'meetings', 'automations']) if (fs.existsSync(path.join(prod, name))) cp(name, true)
}

// —— 单实例锁（设计 §7.1）：声明先于 whenReady 注册；relaunch 的退出-取锁竞态由重试环吸收 ——
const focusMainWindow = () => {
  // 窗口曾被销毁（而非隐藏）时重建：否则二次启动只发 second-instance 给无窗的残留
  // 主进程，用户看到的就是「点了没反应」
  if (!mainWindow) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}
let hasInstanceLock = app.requestSingleInstanceLock()
if (hasInstanceLock) {
  app.on('second-instance', focusMainWindow)
} else if (process.argv.includes('--agentdeck-relaunch-retry')) {
  // 热更 relaunch 场景（§7.2 步 8）：旧进程未完全退出的竞态窗口，500ms × 10 次重试取锁
  let lockAttempts = 0
  const lockTimer = setInterval(() => {
    hasInstanceLock = app.requestSingleInstanceLock()
    if (hasInstanceLock) {
      clearInterval(lockTimer)
      app.on('second-instance', focusMainWindow)
      // ready 已过（重试窗口内就绪）则直接初始化，whenReady 不会再触发
      if (app.isReady()) void initMain()
    } else if (++lockAttempts >= 10) {
      clearInterval(lockTimer)
      app.quit()
    }
  }, 500)
} else {
  app.quit()
}

/** Sync the durable projection and notify issue/run consumers for one task. */
function publishIssueUpdate(task: Task | null) {
  if (!task || !issueStore || !store) return
  const parent = task.parentTaskId ? store.get(task.parentTaskId) : undefined
  issueStore.syncTaskEventually(task, parent)
  const issueId = task.issueId ?? `iss_${task.id}`
  // The Task has already committed even when the Issue file is temporarily
  // unavailable. Broadcast a stable derived Issue so the renderer can update
  // immediately; IssueStore will replace it with the durable projection on
  // its retry.
  const issue = issueStore.issueForTask(task)
  const run = (() => {
    try { return issueStore.runForTask(task.id) } catch { return undefined }
  })()
  mainWindow?.webContents.send('issues:updated', {
    taskId: task.id,
    issueId: issue.id ?? issueId,
    issue,
    run: run ?? null
  })
}

/** Single task-change fanout used by runner transitions and parked handoffs. */
function notifyTaskChanged(task: Task | null) {
  if (!task) return
  publishIssueUpdate(task)
  goalController?.onTaskChanged(task)
  automationEngine?.onTaskChanged(task)
}

/** 集成标题栏总高 38px；Windows 原生控制按钮叠加层占 37px，让底部 1px 分割发丝线贯通左右不被遮断 */
const TITLEBAR_OVERLAY_HEIGHT = 37

function resolveWindowTheme(theme: AppSettings['theme'] | undefined): 'dark' | 'light' {
  if (theme === 'dark') return 'dark'
  if (theme === 'light') return 'light'
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

/** 标题栏配色随「主题 × 深浅」走，取值与渲染层 --app-shell / --text-dim 同源 */
function windowChromePalette(mode: 'dark' | 'light'): { backgroundColor: string; symbolColor: string } {
  return SKIN_CHROME[settings?.skin ?? DEFAULT_SETTINGS.skin][mode]
}

function applyWindowChrome(win: BrowserWindow | null, theme: AppSettings['theme'] | undefined): void {
  const source: 'dark' | 'light' | 'system' = theme === 'dark' || theme === 'light' ? theme : 'system'
  if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source
  if (!win || win.isDestroyed()) return
  const palette = windowChromePalette(resolveWindowTheme(source))
  try { win.setBackgroundColor(palette.backgroundColor) } catch { /* ignore */ }
  if (process.platform === 'win32') {
    try {
      win.setTitleBarOverlay({
        color: palette.backgroundColor,
        symbolColor: palette.symbolColor,
        height: TITLEBAR_OVERLAY_HEIGHT
      })
    } catch { /* ignore */ }
  }
}

/** 主窗口几何记忆用的工作区表：主屏排首位（normalize 以首项为居中基准），其余副屏参与可见性判定 */
function windowWorkAreas(): WindowWorkArea[] {
  try {
    const primary = screen.getPrimaryDisplay()
    return [primary, ...screen.getAllDisplays().filter((display) => display.id !== primary.id)]
      .map((display) => display.workArea)
  } catch {
    return []
  }
}

let windowStateTimer: NodeJS.Timeout | undefined
/** 最近一次「普通态」窗口几何（DIP）：最大化/最小化期间 getBounds 不再是还原尺寸，靠它兜住 */
let normalWindowBounds: WindowRect | undefined
/**
 * 窗口几何落盘（普通态 bounds + 最大化开关）。
 * 不用 getNormalBounds：Windows 高 DPI 下它返回物理像素（150% 缩放会存成 1.5 倍，下次启动撑爆屏幕），
 * 这里在非最大化/最小化时自采 getBounds（DIP），最大化时沿用最后一份普通态。
 */
function persistWindowState(): void {
  if (windowStateTimer) {
    clearTimeout(windowStateTimer)
    windowStateTimer = undefined
  }
  const win = mainWindow
  if (!win || win.isDestroyed()) return
  const maximized = win.isMaximized()
  if (!maximized && !win.isMinimized() && !win.isFullScreen()) {
    const live = win.getBounds()
    normalWindowBounds = { x: live.x, y: live.y, width: live.width, height: live.height }
  }
  const bounds = normalWindowBounds ?? win.getBounds()
  saveWindowState(app.getPath('userData'), { bounds, maximized })
}
/** resize/move 拖动期间防抖写；close / 真正退出时由 persistWindowState 立即收口 */
function schedulePersistWindowState(): void {
  if (windowStateTimer) clearTimeout(windowStateTimer)
  windowStateTimer = setTimeout(persistWindowState, 400)
  windowStateTimer.unref?.()
}

/** 渲染入口解析（主窗口与订阅配额小窗共用）：dev 走 dev server URL，生产优先热更渲染层（§4.1 单源） */
function resolveRendererHtml(): { devUrl?: string; htmlPath: string; hotVersionDir: string | null } {
  const builtinHtml = path.join(__dirname, '../renderer/index.html')
  if (process.env.ELECTRON_RENDERER_URL) {
    return { devUrl: process.env.ELECTRON_RENDERER_URL, htmlPath: builtinHtml, hotVersionDir: null }
  }
  const hot = app.isPackaged
    ? resolveHotState(app.getPath('userData'), app.getVersion())
    : resolveHotState(app.getPath('userData'), app.getVersion(), { skipPayload: true })
  return {
    htmlPath: hot.rendererIndexHtml ?? builtinHtml,
    hotVersionDir: hot.rendererIndexHtml ? path.dirname(path.dirname(hot.rendererIndexHtml)) : null
  }
}

function openUsageView(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    mainWindow?.webContents.once('did-finish-load', () => {
      mainWindow?.webContents.send('app:navigate', 'subscriptions')
    })
    return
  }
  focusMainWindow()
  mainWindow.webContents.send('app:navigate', 'subscriptions')
}

function createWindow() {
  const themeSource: 'dark' | 'light' | 'system' =
    settings?.theme === 'dark' || settings?.theme === 'light' ? settings.theme : 'system'
  if (nativeTheme.themeSource !== themeSource) nativeTheme.themeSource = themeSource
  const chrome = windowChromePalette(resolveWindowTheme(themeSource))
  // 上次退出时的窗口尺寸/位置与最大化状态（位置失效时自动回主屏居中，见 window-state）
  const restored = loadWindowState(app.getPath('userData'), windowWorkAreas())
  normalWindowBounds = restored.bounds

  mainWindow = new BrowserWindow({
    ...restored.bounds,
    // 侧栏 + 主内容最小宽 + SideDock 分栏最小宽（320）之和兜底：拉窄到极限时
    // 主内容与右侧分页都不会被挤没或互相遮挡（反馈二轮3）
    minWidth: WINDOW_MIN_WIDTH,
    minHeight: WINDOW_MIN_HEIGHT,
    autoHideMenuBar: true,
    backgroundColor: chrome.backgroundColor,
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            color: chrome.backgroundColor,
            symbolColor: chrome.symbolColor,
            height: TITLEBAR_OVERLAY_HEIGHT
          }
        }
      : process.platform === 'darwin'
        ? { titleBarStyle: 'hiddenInset' as const }
        : {}),
    icon: path.join(__dirname, '../../build/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  mainWindow.on('closed', () => {
    if (windowStateTimer) {
      clearTimeout(windowStateTimer)
      windowStateTimer = undefined
    }
    mainWindow = null
  })
  if (restored.maximized) mainWindow.maximize()
  // 几何变化后防抖落盘；最大化/还原立即改写 maximized 开关（否则托盘重启仍按上次普通态还原）
  mainWindow.on('resize', schedulePersistWindowState)
  mainWindow.on('move', schedulePersistWindowState)
  mainWindow.on('maximize', persistWindowState)
  mainWindow.on('unmaximize', persistWindowState)
  // 普通关闭 = 收进托盘继续跑（回灌/通知不中断）；真正退出走托盘菜单或 app.quit()
  //（quitting 已置位，不再拦截），退出时的任务终止与进程清理归 before-quit 统一处理
  mainWindow.on('close', (event) => {
    // 先收口窗口几何：关闭/退出路径之后窗口可能被隐藏或销毁，只有此刻拿得到真实 bounds
    persistWindowState()
    if (quitting) return
    event.preventDefault()
    mainWindow?.hide()
    if (tray && !trayHintShown) {
      trayHintShown = true
      try {
        if (process.platform === 'win32') {
          tray.displayBalloon({ iconType: 'info', title: 'AgentDeck 仍在后台运行', content: '任务会继续执行并在完成时通知；右键托盘图标可打开窗口或退出。' })
        }
      } catch { /* 提示失败不影响隐藏 */ }
    }
  })
  // 主窗口只显示应用自身：拖入文件、误点链接都不能把界面导航走（页面自身刷新除外）
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.split('#')[0] !== mainWindow?.webContents.getURL().split('#')[0]) event.preventDefault()
  })
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(?:https?|mailto):/i.test(url)) void import('electron').then(({ shell }) => shell.openExternal(url)).catch(() => {})
    return { action: 'deny' }
  })
  // 运行期自愈（§4.3）：热渲染层加载失败/渲染进程反复崩溃 → 隔离坏版本并回退内置
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, _errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 /* ERR_ABORTED 中断类 */) return
    const hotPrefix = hotRendererFilePrefix()
    if (!hotPrefix || !validatedURL.startsWith(hotPrefix)) return
    fallbackFromHotRenderer(`did-fail-load ${errorCode}`)
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (!hotRendererVersionDir) return
    const now = Date.now()
    if (now - rendererGoneAt > 5 * 60_000) rendererGoneCount = 0
    rendererGoneAt = now
    if (++rendererGoneCount >= 2) fallbackFromHotRenderer(`render-process-gone ×2 (${details.reason})`)
  })
  // 开发环境由 electron-vite 注入 ELECTRON_RENDERER_URL；生产态优先热更渲染层（与配额小窗共用同一解析）
  const target = resolveRendererHtml()
  if (target.devUrl) {
    mainWindow.loadURL(target.devUrl)
  } else {
    hotRendererVersionDir = target.hotVersionDir
    mainWindow.loadFile(target.htmlPath)
  }
}

/** file:// URL 前缀（含尾部分隔符）形式的当前热渲染层版本目录，供 did-fail-load 溯源比对 */
function hotRendererFilePrefix(): string | null {
  if (!hotRendererVersionDir) return null
  try {
    const url = new URL('file:///')
    url.pathname = `${hotRendererVersionDir.replace(/\\/g, '/')}/`
    return url.href
  } catch {
    return null
  }
}

/** 热渲染层坏版本自愈：隔离版本目录 + 清指针 + 回退内置 + 推 updates:state（§4.3） */
function fallbackFromHotRenderer(reason: string): void {
  try {
    const userData = app.getPath('userData')
    const pointer = readPointer(userData, 'renderer')
    if (pointer) {
      const dir = path.join(userData, pointer.dir)
      if (fs.existsSync(dir)) fs.renameSync(dir, `${dir}.quarantine-${Date.now()}`)
      clearPointer(userData, 'renderer', 'fallback')
    }
  } catch { /* 处置失败不阻断回退 */ }
  hotRendererVersionDir = null
  rendererGoneCount = 0
  mainWindow?.loadFile(path.join(__dirname, '../renderer/index.html'))
  hotUpdater?.notifyRendererFallback(reason)
}

/** 托盘：普通关闭后应用的唯一可见入口；「退出」是唯一真正结束进程的用户路径 */
function createTray() {
  try {
    tray = new Tray(path.join(__dirname, '../../build/icon.png'))
    tray.setToolTip('AgentDeck')
    const show = () => {
      if (!mainWindow) {
        createWindow()
        return
      }
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: show },
      { label: `订阅配额小窗（${DEFAULT_QUOTA_WIDGET_SHORTCUT}）`, click: () => quotaWidget?.toggle() },
      { type: 'separator' },
      {
        label: '退出（结束后台任务）',
        click: () => {
          quitting = true
          app.quit()
        }
      }
    ]))
    tray.on('click', show)
  } catch {
    tray = null
  }
}

/** 主进程初始化（原 whenReady 体；单实例锁重试环拿锁晚于 ready 时可直接调用） */
let initStarted = false
const initMain = async (): Promise<void> => {
  // 幂等闸：单实例锁重试环（拿锁晚于 ready 时直接调用）与 whenReady 回调可能先后触发，
  // 双初始化会双建窗口/双注册 IPC（handler 二次注册即抛）——实测表现为"白+深两个主题窗口"
  if (initStarted) return
  initStarted = true
  // Windows 通知身份：不设置时打包版 Notification 静默失效（后台任务完成不弹 toast）
  app.setAppUserModelId('ai.agentdeck.desktop')
  // 外网请求（订阅 OAuth/配额、API 预设、LLM 客户端、热更拉取）走 Chromium 网络栈以自动遵循系统代理/PAC
  registerElectronNetFetch((input, init) => net.fetch(input, init))
  settings = loadSettings()
  // 共享目录解析集中在主进程：settings.sharedDir 非空用之，否则 home 默认；首次启动即初始化 README + skills/
  const resolveSharedDir = () => {
    const custom = typeof settings.sharedDir === 'string' ? settings.sharedDir.trim() : ''
    return custom || path.join(app.getPath('home'), '.agentdeck')
  }
  ensureSharedDir(resolveSharedDir())
  // 就绪屏障（框架层启动契约）：窗口先出、渲染层先画壳，全部数据面（sidecar 握手、
  // store 水合、启动对账、IPC 注册）完成前，渲染层初始装载挂在本 invoke 上等待。
  // handler 必须先于 createWindow 注册——渲染进程可能在任何水合完成前就发起调用。
  let resolveStoresReady: () => void = () => {}
  const storesReady = new Promise<void>((resolve) => { resolveStoresReady = resolve })
  ipcMain.handle('app:ready', () => storesReady)
  createWindow()
  nativeTheme.on('updated', () => {
    if (settings?.theme === 'system') applyWindowChrome(mainWindow, 'system')
    quotaWidget?.applyTheme(resolveWindowTheme(settings?.theme), settings?.skin)
  })
  // 订阅配额小窗：settings 就绪后、托盘/IPC 注册之前初始化——托盘菜单与 quota-widget:* IPC 都要用
  //（全局快捷键占用时降级为不注册；窗口建在首次 open，主题/导航经回调注入）
  quotaWidget = createElectronQuotaWidget({
    storageDir: app.getPath('userData'),
    iconPath: path.join(__dirname, '../../build/icon.png'),
    resolveTarget: () => {
      const rendererTarget = resolveRendererHtml()
      return { url: rendererTarget.devUrl, htmlPath: rendererTarget.htmlPath }
    },
    onOpenUsage: () => openUsageView()
  })
  quotaWidget.applyTheme(resolveWindowTheme(settings?.theme), settings?.skin)
  createTray()
  const fallbackReportsDir = path.join(app.getPath('userData'), FALLBACK_REPORTS_SUBDIR)
  try {
    // Claim raw orphan runs before TaskStore performs restart migration. The
    // sidecar is the durable owner of this boundary; otherwise the compatibility
    // store would eagerly rewrite `running` to `failed` before takeover sees it.
    sidecarManager = new SidecarManager({
      userDataDir: app.getPath('userData'),
      entrypoint: path.join(__dirname, 'sidecar-server.js'),
      preferredPort: Number(process.env.AGENTDECK_SIDECAR_PORT) || undefined
    })
    sidecarManager.onStatus((snapshot) => {
      const { token: _token, ...publicSnapshot } = snapshot
      mainWindow?.webContents.send('sidecar:status', publicSnapshot)
    })
    try { await sidecarManager.reconnect() } catch { /* compatibility fallback keeps main-process execution available */ }
    store = new TaskStore(app.getPath('userData'))
    store.recoverDeadGitOperations()
    backgroundTaskStore = new BackgroundTaskStore(app.getPath('userData'))
    issueStore = new IssueStore(app.getPath('userData'), {
      taskDocument: () => store.documentForProjection(),
      noteTaskIndexWritten: () => store.noteIndexWrittenExternally()
    })
    issueStore.syncEventually(store.list())
    goalStore = new GoalStore(app.getPath('userData'))
    automationStore = new AutomationStore(app.getPath('userData'))
    familyNoteStore = new FamilyNoteStore(app.getPath('userData'))
    familyNoteStore.subscribe({
      onUpdated: (snapshot) => mainWindow?.webContents.send('family-notes:updated', snapshot),
      onDeleted: (familyId) => mainWindow?.webContents.send('family-notes:deleted', familyId)
    })

    const zcode = createZcodeBackend(() => ({ nodePath: settings.nodePath, zcodePath: settings.zcodePath }))
    backends.set(zcode.id, zcode)
    backends.set('claude', createClaudeBackend())
    backends.set('codex', createCodexBackend())
    backends.set('opencode', createOpencodeBackend())
    // 凭证桥接的老格式投影含密钥，落应用数据目录（不进可入库同步的共享目录）
    backends.set('dsh', createDshBackend(
      () => ({ dshPath: settings.dshPath }),
      () => resolveDshCredentialsBridge({ dir: app.getPath('userData') })
    ))
    backends.set('agy', createAgyBackend())
    backends.set('pi', createPiBackend())
    backends.set('workbuddy', createWorkbuddyBackend())
    agents = loadAgents()
    agentGroups = loadAgentGroups()

    taskService = new TaskService({
      store,
      issueStore,
      getAgent: (agentId) => agents.find((agent) => agent.id === agentId)
    })

    // Electron 主进程宿主统一监测器（§2.3 一宿主一管理器；M2–M7 全 6 类活跃策略已交权 enforce）
    const monitorManager = new MonitorManager({
      clock: createSystemMonitorClock(),
      hostInstanceId: 'electron-main',
      mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce', 'worktree-build': 'enforce' } }
    })

    runner = new TaskRunner(store, backends, () => ({
      concurrency: settings.concurrency,
      mode: settings.mode,
      notify: settings.notifyOnDone,
      workerConcurrency: settings.workerConcurrency,
      turnIdleTimeoutMs: settings.turnIdleTimeoutMs,
      permissionTimeoutMs: settings.permissionTimeoutMs,
      maxRetryAttempts: settings.maxRetryAttempts,
      retryBackoffMs: settings.retryBackoffMs,
      maxHandoffChain: settings.maxHandoffChain,
      delegateMaxRounds: settings.delegateMaxRounds,
      delegateMaxTotalRounds: settings.delegateMaxTotalRounds,
      delegateMaxDepth: settings.delegateMaxDepth,
      doomLoopThreshold: settings.doomLoopThreshold,
      autoMergeToBase: settings.autoMergeToBase ?? DEFAULT_SETTINGS.autoMergeToBase,
      consultMode: settings.consultMode ?? DEFAULT_SETTINGS.consultMode,
      consultConfirmSeconds: settings.consultConfirmSeconds ?? DEFAULT_SETTINGS.consultConfirmSeconds,
      maxConsultsPerTask: settings.maxConsultsPerTask ?? DEFAULT_SETTINGS.maxConsultsPerTask,
      consultEnabled: settings.consultEnabled,
      maxGlobalClonesPerLeader: settings.maxGlobalClonesPerLeader,
      maxWorkspaceClonesPerLeader: settings.maxWorkspaceClonesPerLeader,
      maxCouncilsPerTask: settings.maxCouncilsPerTask,
      maxCouncilMembers: settings.maxCouncilMembers,
      borrowEnabled: settings.borrowEnabled,
      maxBorrowsPerTask: settings.maxBorrowsPerTask
    }), (task) => notifyTaskChanged(task), {
      monitorManager,
      backgroundTaskStore,
      send: (channel, payload) => {
        mainWindow?.webContents.send(channel, payload)
        if (channel === 'task:updated') {
          const task = payload as Task
          if (isTerminalTaskStatus(task.status)) gitWorkbench?.notifyRepoChanged(task.worktree?.repoDir || task.workdir)
        }
      },
      onTaskEvent: (taskId, event) => {
        goalController?.onTaskEvent(taskId, event)
        // 会议只读观察「正在做什么」，不参与执行
        meetingController?.observeTaskEvent(taskId, event)
      },
      notify: (task, what, body) => {
        try {
          if (!Notification.isSupported()) return
          const notification = new Notification({ title: `任务${what}: ${task.title}`, body: (body || '').slice(0, 180) })
          notification.on('click', () => {
            mainWindow?.show()
            mainWindow?.focus()
            mainWindow?.webContents.send('task:focus', task.id)
          })
          notification.show()
        } catch {}
      }
    })
    const broadcastAgents = (list: Agent[]) => {
      mainWindow?.webContents.send('agents:updated', list)
    }
    const broadcastAgentGroups = (list: AgentGroup[]) => {
      mainWindow?.webContents.send('agents:groups-updated', list)
    }
    const workerReviewStore = new WorkerReviewStore(app.getPath('userData'))
    const agentRevisionStore = new AgentRevisionStore(app.getPath('userData'))
    const teamEvolution = new TeamEvolutionService({
      getAgents: () => agents,
      commitAgents: (next) => {
        agents = saveAgents(next.filter((agent) => backends.has(agent.backend)))
        broadcastAgents(agents)
        return agents
      },
      reviewStore: workerReviewStore,
      revisionStore: agentRevisionStore,
      newId: newAgentId
    })

    const isReadOnlyParentOf = (childTaskId: string): boolean => {
      const child = store.get(childTaskId)
      const parent = child?.parentTaskId ? store.get(child.parentTaskId) : undefined
      const parentAgent = parent?.agentId ? agents.find((a) => a.id === parent.agentId) : undefined
      return parentAgent?.sharedWorkspace === true
    }
    runner.attachTeam(() => agents)
    runner.attachSharedDir(() => resolveSharedDir())
    runner.attachFallbackReportsDir(fallbackReportsDir)
    runner.attachTeamEvolution(teamEvolution)
    runner.attachTaskService(taskService)
    const innerCouncilStore = new InnerCouncilStore(app.getPath('userData'))
    innerCouncil = new InnerCouncilService({
      store: innerCouncilStore,
      taskStore: store,
      getAgents: () => agents,
      listBackends: () => [...backends.keys()],
      createCouncilMemberTask: (input) => taskService.createTask({
        title: input.title,
        prompt: input.prompt,
        workdir: input.workdir,
        backend: input.backend,
        ...(input.thinking ? { thinking: input.thinking } : {}),
        ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
        ...(input.thinkingReason ? { thinkingReason: input.thinkingReason } : {}),
        parentTaskId: input.parentTaskId,
        ...(input.familyId ? { familyId: input.familyId } : {}),
        suppressIssue: input.suppressIssue,
        trigger: input.trigger,
        unavailableReason: input.unavailableReason,
        council: input.council
      }, 'meeting'),
      enqueueTask: (task) => runner.enqueue(task),
      followUpTask: (taskId, content, opts) => runner.followUp(taskId, content, opts ? { collectFinal: opts.collectFinal } : undefined),
      cancelTask: (taskId) => runner.cancel(taskId),
      hasPendingRetry: (taskId) => runner.hasPendingRetry(taskId),
      supportsResume: (backendId) => backends.get(backendId)?.supportsResume === true,
      supportsMemoryTools: (backendId, workdir) => backends.get(backendId)?.delegationTransport === 'mcp'
        && process.env.AGENTDECK_DELEGATION_TRANSPORT?.trim().toLowerCase() !== 'prompt'
        && !!resolveSharedDir()
        && !!workdir.trim(),
      persistReportCopy: (input) => runner.persistFeedbackCopy({
        sourceTaskId: input.sourceTaskId,
        workdir: input.workdir,
        readOnlyWorkspace: isReadOnlyParentOf(input.sourceTaskId),
        turnSuffix: formatReportTurnSuffix(input.round),
        markdown: buildFeedbackCopyMarkdown({
          kind: 'council',
          sourceTaskId: input.sourceTaskId,
          title: input.title,
          worker: input.worker,
          status: input.status,
          runId: input.runId,
          groupId: input.councilId,
          round: input.round,
          finishedAt: input.finishedAt,
          body: input.body
        })
      }),
      onUpdated: (council) => mainWindow?.webContents.send('councils:updated', council),
      onDeleted: (councilId) => mainWindow?.webContents.send('councils:deleted', councilId),
      monitorManager,
      emitMonitorEvent: (taskId, event, expectedRunId) => {
        if (monitorManager.modeFor('child-task') !== 'enforce') return
        runner.emitHostMonitorEvent(taskId, event, expectedRunId ? { runId: expectedRunId } : {})
      }
    })
    innerCouncil.recover()
    runner.attachInnerCouncil(innerCouncil)
    const consultStore = new ConsultStore(app.getPath('userData'))
    consultService = new ConsultService({
      store: consultStore,
      taskStore: store,
      getAgents: () => agents,
      createConsultTask: (input) => taskService.createTask({
        title: input.title,
        prompt: input.prompt,
        workdir: input.workdir,
        backend: input.backend,
        agentId: input.agentId,
        ...(input.thinking ? { thinking: input.thinking } : {}),
        ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
        ...(input.thinkingReason ? { thinkingReason: input.thinkingReason } : {}),
        parentTaskId: input.parentTaskId,
        ...(input.familyId ? { familyId: input.familyId } : {}),
        suppressIssue: input.suppressIssue,
        trigger: input.trigger,
        unavailableReason: input.unavailableReason,
        consult: input.consult
      }, 'meeting'),
      enqueueTask: (task) => runner.enqueue(task),
      followUpTask: (taskId, content, opts) => runner.followUp(taskId, content, opts ? { collectFinal: opts.collectFinal, ...(opts.thinking ? { thinking: opts.thinking } : {}) } : undefined),
      cancelTask: (taskId) => runner.cancel(taskId),
      hasPendingRetry: (taskId) => runner.hasPendingRetry(taskId),
      supportsResume: (backendId) => backends.get(backendId)?.supportsResume === true,
      hasUiClient: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
      persistReportCopy: (input) => runner.persistFeedbackCopy({
        sourceTaskId: input.sourceTaskId,
        workdir: input.workdir,
        readOnlyWorkspace: isReadOnlyParentOf(input.sourceTaskId),
        turnSuffix: formatReportTurnSuffix(input.round),
        markdown: buildFeedbackCopyMarkdown({
          kind: 'consult',
          sourceTaskId: input.sourceTaskId,
          title: input.title,
          worker: input.worker,
          status: input.status,
          runId: input.runId,
          groupId: input.consultId,
          round: input.round,
          finishedAt: input.finishedAt,
          body: input.body
        })
      }),
      onUpdated: (record) => mainWindow?.webContents.send('consults:updated', record),
      onDeleted: (consultId) => mainWindow?.webContents.send('consults:deleted', consultId),
      onConfirmRequest: (batch) => mainWindow?.webContents.send('consults:confirm-request', batch),
      onConfirmClosed: (batchId) => mainWindow?.webContents.send('consults:confirm-closed', batchId),
      onActionRecorded: (action) => runner.recordConsultAction(action),
      monitorManager,
      emitMonitorEvent: (taskId, event, expectedRunId) => {
        if (monitorManager.modeFor('child-task') !== 'enforce') return
        runner.emitHostMonitorEvent(taskId, event, expectedRunId ? { runId: expectedRunId } : {})
      }
    })
    consultService.recover()
    runner.attachConsultService(consultService)
    const borrowStore = new BorrowStore(app.getPath('userData'))
    borrowService = new BorrowService({
      store: borrowStore,
      taskStore: store,
      getAgents: () => agents,
      listBackends: () => [...backends.keys()],
      createReadonlyTask: (input) => taskService.createTask({
        title: input.title,
        prompt: input.prompt,
        workdir: input.workdir,
        backend: input.backend,
        agentId: input.agentId,
        ...(input.thinking ? { thinking: input.thinking } : {}),
        ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
        ...(input.thinkingReason ? { thinkingReason: input.thinkingReason } : {}),
        parentTaskId: input.parentTaskId,
        ...(input.familyId ? { familyId: input.familyId } : {}),
        suppressIssue: input.suppressIssue,
        trigger: input.trigger,
        unavailableReason: input.unavailableReason,
        borrow: input.borrow
      }, 'assignment'),
      enqueueTask: (task) => runner.enqueue(task),
      cancelTask: (taskId) => runner.cancel(taskId),
      hasPendingRetry: (taskId) => runner.hasPendingRetry(taskId),
      hasUiClient: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
      grantRelation: async ({ leaderId, targetId, relation }) => {
        const res = await teamEvolution.grantRelation(leaderId, targetId, relation)
        return res.ok ? { ok: true } : { ok: false, error: res.error }
      },
      persistReportCopy: (input) => runner.persistFeedbackCopy({
        sourceTaskId: input.sourceTaskId,
        workdir: input.workdir,
        readOnlyWorkspace: isReadOnlyParentOf(input.sourceTaskId),
        markdown: buildFeedbackCopyMarkdown({
          kind: 'borrow',
          sourceTaskId: input.sourceTaskId,
          title: input.title,
          worker: input.worker,
          status: input.status,
          runId: input.runId,
          groupId: input.borrowId,
          finishedAt: input.finishedAt,
          body: input.body
        })
      }),
      onUpdated: (record) => mainWindow?.webContents.send('borrows:updated', record),
      onDeleted: (borrowId) => mainWindow?.webContents.send('borrows:deleted', borrowId),
      onApprovalRequest: (batch) => mainWindow?.webContents.send('borrows:approval-request', batch),
      onApprovalClosed: (batchId) => mainWindow?.webContents.send('borrows:approval-closed', batchId)
    })
    borrowService.recover()
    runner.attachBorrowService(borrowService)
    agentSessions = new AgentSessionRegistry({
      store,
      taskService,
      runner,
      getAgents: () => agents,
      monitorManager,
      hasPendingRetry: (taskId) => runner.hasPendingRetry(taskId),
      emitMonitorEvent: (taskId, event, expectedRunId) => {
        if (monitorManager.modeFor('child-task') !== 'enforce') return
        runner.emitHostMonitorEvent(taskId, event, expectedRunId ? { runId: expectedRunId } : {})
      }
    })
    runner.attachConsult(async ({ sourceTaskId, call, depth }) => {
      const source = store.get(sourceTaskId)
      const target = agentSessions.resolve(call.to, source?.agentId)
      if (!target || target.backend.toLowerCase() === 'dsh') return `未找到可咨询的队长：${call.to}`
      if (depth >= 1) return '咨询深度已达上限；请基于当前信息自行判断。'
      const sourceName = agents.find((agent) => agent.id === source?.agentId)?.name ?? '队长'
      const result = await agentSessions.followUp(target.id,
        consultRequestPrompt(sourceName, call.prompt),
        { collectFinal: true, consultDepth: depth + 1 })
      return result.ok ? (result.finalText ?? '（对方未返回文字意见）') : `咨询失败：${result.error ?? '未知错误'}`
    })
    // 只读调查：建调查子单后经统一子任务等待原语等其终态（不设固定时限；等待期间挂起并让出调度槽）
    runner.attachInvestigate(runner.createInvestigateHandler())
    const resolveBackendTransport = (backendId?: string): 'mcp' | 'prompt' => {
      const override = process.env.AGENTDECK_DELEGATION_TRANSPORT?.trim().toLowerCase()
      if (override === 'prompt') return 'prompt'
      if (!backendId) return 'prompt'
      return backends.get(backendId)?.delegationTransport === 'mcp' ? 'mcp' : 'prompt'
    }
    meetingController = new MeetingController({
      store: new MeetingStore(app.getPath('userData')),
      offices: agentSessions,
      getAgents: () => agents,
      resolveTransport: resolveBackendTransport,
      showSaveDialog: async (defaultPath) => {
        const options = { defaultPath, filters: [{ name: 'Markdown', extensions: ['md'] }] }
        const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
        return result.canceled ? null : result.filePath || null
      },
      issueExists: (issueId) => !!issueStore.get(issueId),
      taskStore: store,
      getIssueTask: (issueId) => {
        const issue = issueStore.get(issueId)
        return issue ? store.get(issue.taskId) : undefined
      },
      getIssueDescription: (issueId) => issueStore.get(issueId)?.description,
      isFreshIssue: (issueId) => {
        const issue = issueStore.get(issueId)
        const task = issue ? store.get(issue.taskId) : undefined
        return !!task && task.status === 'queued' && task.parked === true && !task.startedAt && !task.runId
          && (task.eventCount ?? 0) === 0 && issueStore.comments(issueId).length === 0
          && issueStore.runs(issueId).length === 0
      },
      onTaskUpdated: (task) => runner.pushTask(task.id),
      addIssueComment: (issueId, content, authorId, meetingId, sourceTurnId) => {
        const comment = issueStore.addComment(issueId, content, { type: authorId === 'user' ? 'user' : 'agent', id: authorId ?? 'meeting' }, { meetingId, sourceTurnId })
        if (!comment) throw new Error('会议评论镜像未写入')
      },
      cancelTask: (taskId) => runner.terminateTask(taskId),
      releaseSession: (taskId) => runner.detachTaskSession(taskId),
      deleteTaskData: async (meeting, tasks) => {
        const matchesStoppedTask = (task: Task): boolean => {
          const current = store.get(task.id)
          return !!current && current.meetingId === meeting.id && !current.gitOperation
            && ['done', 'failed', 'cancelled'].includes(current.status)
            && store.matches(task.id, { runId: task.runId, executionOwner: task.executionOwner })
        }
        if (!tasks.every(matchesStoppedTask)) return { ok: false, error: '会议执行归属已变化，未清理任务与日志' }
        if (meeting.ownsIssue && store.list().some((task) => task.issueId === meeting.issueId && task.meetingId !== meeting.id)) {
          return { ok: false, error: 'Issue 存在不属于会议的执行，已保留历史，不能整单删除' }
        }
        const roots = new Set<string>()
        for (const task of tasks) {
          if (task.worktree?.repoDir) roots.add(task.worktree.repoDir)
          else if (task.workdir) {
            const root = await resolveRepositoryRoot(task.workdir)
            if (root) roots.add(root)
          }
          if (task.worktree) {
            const reclaimed = await reclaimWorktree(task.worktree.path, {
              deleteBranch: true,
              expectedOwnerTaskId: task.worktree.ownerTaskId,
              expectedGenerationId: task.worktree.generationId,
              beforeReclaim: async (workdir) => matchesStoppedTask(task)
                && await runner.releaseWorktreeSessions(workdir) && matchesStoppedTask(task)
            })
            if (!reclaimed.ok) return { ok: false, error: `会议工作树尚未安全回收：${task.worktree.path}` }
          }
        }
        const deleted = await taskService.deleteTerminalCascade(tasks.map((task) => task.id), (taskId) => runner.forget(taskId),
          (current) => current.every((task) => tasks.some((captured) => captured.id === task.id && matchesStoppedTask(captured))))
        if (!deleted) return { ok: false, error: '会议任务状态或归属已变化，请重试删除' }
        deleteReportCopies([...roots], deleted)
        deleteFallbackReportCopies(fallbackReportsDir, deleted)
        for (const taskId of deleted) mainWindow?.webContents.send('task:deleted', taskId)
        return { ok: true }
      },
      deleteMeetingComments: (meetingId) => issueStore.deleteMeetingComments(meetingId),
      deleteIssue: (issueId) => { issueStore.deleteIssue(issueId) }
    })
    runner.attachMeetingGuard((task: Task) => meetingController.canRunTask(task))
    // 家族临时备注与会议查表挂接：家族备注（首条注入/运行中热同步/MCP 写工具）+ 脑内会议成员经 meetingId 归族
    runner.attachFamilyNotes(familyNoteStore)
    runner.attachMeetingsLookup(() => new Map(meetingController.list().map((meeting) => [meeting.id, { id: meeting.id, issueId: meeting.issueId }])))
    meetingController.recover()
    meetingController.subscribe((meeting) => mainWindow?.webContents.send('meetings:updated', meeting))
    // Issue 评论统一中继（全文层统一降级出口）：评论未送达（Issue 不存在）= warn + 任务事件 + 推送，
    // 重启续报/审核备注/停放通知三处共用，绝不静默丢
    const issueRelay: IssueRelayChannels = {
      addComment: (issueId, text, author) => issueStore.addComment(issueId, text, author ?? { type: 'agent', id: 'relay' }),
      appendEvent: (taskId, event) => store.appendEvent(taskId, event),
      pushEvent: (taskId, event) => runner.pushEvent(taskId, event)
    }
    // 启动对账：执行只活在主进程内存里，快照里遗留的 running 只有在**执行身份被证实
    // 已死**时才是僵尸——活跃或身份不可读的运行一律保留（租约过期不是死亡证据）。
    // 接管统一走 store.recoverDeadRuns：锁外探活、锁内按捕获身份条件提交，每个死运行
    // 只认领一次；日志尾部按捕获运行绑定，替换运行之前的旧日志不能决定它的结论。
    // dispatchHold 子单（建单在翻面前被打断）的磁盘归属核实接线 setWorktreeOwner。
    // 整体兜底：启动对账跑在窗口/IPC 建立之前，绝不允许它把启动炸掉——对账失败只
    // 降级为遗留任务待手动处理（子单级异常已按单捕获走具名失败路径，这里是最后防线）。
    try {
      await reconcileStartupTasks({
        store,
        backgroundTaskStore: backgroundTaskStore ?? undefined,
        hostInstanceId: 'electron-main',
        pushEvent: (taskId, event) => runner.pushEvent(taskId, event),
        enqueue: (task) => runner.enqueue(task),
        notifyTaskChanged,
        bindWorktreeOwner: (wtDir, ownerTaskId, expected) => setWorktreeOwner(wtDir, ownerTaskId, expected),
        relayInterruptedLeader: (stale, kids) => {
          if (!stale.issueId) return
          const excerpts = kids.slice(0, 5).map((kid) => `- **${kid.title}**（${kid.status}）：${(kid.result ?? '').slice(0, 400) || '（无最终输出）'}`).join('\n')
          relayIssueCommentOrEvent(issueRelay, {
            issueId: stale.issueId,
            taskId: stale.id,
            comment: `⚠ 委派报告未送达：领队执行被应用重启打断。以下为队员报告摘要：\n${excerpts}`,
            fallbackEventText: `⚠ Issue 评论未送达（Issue 不存在），队员报告摘要转投任务时间线：\n${excerpts}`
          })
        }
      })
    } catch (error) {
      console.error('[startup] 启动对账失败（应用继续启动，遗留任务保留可手动处理）', error)
    }
    const collectKnownWorktreeRepos = () => uniquePathsByKey([
      ...store.list().map((t) => t.worktree?.repoDir || t.workdir),
      ...goalStore.list().map((g) => g.workdir),
      ...automationStore.list().map((a) => a.workdir)
    ])
    const repoHasNoTasks = (repoDir: string) => {
      const rootKey = worktreePathKey(repoDir)
      const rootPrefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`
      return !store.list().some((t) => [t.worktree?.repoDir, t.workdir].some((candidate) => {
        if (!candidate) return false
        const key = worktreePathKey(candidate)
        return key === rootKey || key.startsWith(rootPrefix)
      }))
    }
    const makeWorktreeLease = (repoDir: string, owner: string, merge: boolean) => {
      const claim = store.claimWorktreeCleanup(repoDir, owner, merge)
      if (claim) return { release: () => { try { store.releaseGitOperation(claim) } catch {} } }
      if (merge && repoHasNoTasks(repoDir)) return { release: () => {} }
      return undefined
    }
    let worktreeMaintenanceBusy = false
    const INTEGRATED_WORKTREE_IDLE_TTL_MS = 24 * 60 * 60 * 1000
    const runWorktreeMaintenancePass = async ({ startup }: { startup: boolean }) => {
      if (quitting || worktreeMaintenanceBusy) return
      worktreeMaintenanceBusy = true
      try {
        if (!startup) {
          await evictIdlePoolEntries().catch(() => {})
        }
        for (const dir of collectKnownWorktreeRepos()) {
          if (quitting) break
          try {
            const allTasks = store.list()
            const report = await sweepWorktrees(dir, (owner, worktree) => shouldKeepTaskWorktree(allTasks, dir, owner, worktree, { maxIntegratedIdleMs: INTEGRATED_WORKTREE_IDLE_TTL_MS }), {
              beforeReclaim: (wtDir) => runner.releaseWorktreeSessions(wtDir),
              claimWorktree: (owner, merge) => makeWorktreeLease(dir, owner, merge)
            })
            for (const failure of report.failed) store.noteWorktreeCleanupFailure(dir, failure)
            const taskByWtKey = new Map<string, Task>()
            for (const item of allTasks) {
              if (item.worktree) taskByWtKey.set(worktreePathKey(item.worktree.path), item)
            }
            for (const metadata of listWorktreeMetadata(dir)) {
              const task = taskByWtKey.get(worktreePathKey(metadata.path))
              if (task && task.worktree && (metadata.ownerTaskId === task.id || metadata.cleanupStatus !== 'pooled') && task.worktree.cleanupStatus !== metadata.cleanupStatus) {
                store.update(task.id, { worktree: metadata })
              }
            }
          } catch {}
          if (startup) {
            void sweepReportCopies(dir, (id) => !!store.get(id)).catch(() => {})
          }
        }
        if (startup) {
          try { sweepFallbackReportCopies(fallbackReportsDir, (id) => !!store.get(id)) } catch {}
        }
      } finally {
        worktreeMaintenanceBusy = false
      }
    }
    // 启动对账完成后再后台清扫遗留 worktree（避免早于启动对账误触孤儿状态）
    void runWorktreeMaintenancePass({ startup: true })
    worktreeMaintenanceTimer = setInterval(() => void runWorktreeMaintenancePass({ startup: false }), 30 * 60 * 1000)
    worktreeMaintenanceTimer.unref?.()
    presets = loadPresets()
    runner.attachPresets(() => presets)
    triageBroker = new TriageBroker()
    runner.attachTriage((input) => assessTaskThinking({
      agents,
      presets,
      backends,
      mode: settings.mode,
      sharedDir: resolveSharedDir(),
      homedir: app.getPath('home'),
      timeoutMs: settings.triageTimeoutMs
    }, input))
    runner.attachIssueOps({
      reviewStatus: (childId, verdict, note, meta) => {
        const child = store.get(childId)
        if (!child) return
        if (child.agentId) {
          const parent = child.parentTaskId ? store.get(child.parentTaskId) : undefined
          const workerAgent = agents.find((a) => a.id === child.agentId)
          const wsKey = deriveWorkspaceKeySync(parent?.workdir || child.workdir, child.worktree?.repoDir)
          recordWorkerReviewSafely(workerReviewStore, {
            leaderId: parent?.agentId ?? '',
            workerId: child.agentId,
            workerName: workerAgent?.name ?? child.backend,
            childTaskId: child.id,
            childTitle: child.title,
            ...(wsKey ? { workspaceKey: wsKey } : {}),
            verdict,
            ...(note ? { note } : {}),
            ...(child.thinking ? { thinking: child.thinking } : {}),
            ...(child.worktree ? { isolatedWorktree: true } : {}),
            ...(meta ? { meta } : {})
          })
        }
        if (!child.issueId) return
        // 机器收口通道：审核裁决直达终态/受阻，不走人工流转矩阵
        issueStore.settleWorkflow(child.issueId, verdict === 'pass' ? 'done' : 'blocked')
        if (note) {
          // 审核备注走统一中继：评论未送达（Issue 不存在）降级为子任务事件留痕
          relayIssueCommentOrEvent(issueRelay, {
            issueId: child.issueId,
            taskId: childId,
            comment: `审核${verdict === 'pass' ? '通过' : '退回'}：${note}`,
            fallbackEventText: `⚠ 审核评论未送达（Issue 不存在）；审核${verdict === 'pass' ? '通过' : '退回'}：${note}`,
            author: { type: 'agent', id: 'reviewer' }
          })
        }
        publishIssueUpdate(child)
      },
      addIssueComment: (issueId, text) => {
        return issueStore.addComment(issueId, text, { type: 'agent', id: 'relay' })
      }
    })

    /** Single creation path for user issues, automation runs, and legacy tasks. */
    const createTask = (input: CreateTaskInput, trigger: RunTrigger = 'assignment') => taskService.createTask(input, trigger)

    // Goals reuse the existing TaskRunner/Issue projection.  The controller is
    // intentionally installed after createTask so every compatibility run uses
    // the same creation path and retains the existing task/JSONL contract.
    goalController = new GoalController(goalStore, {
      createTask: (input) => taskService.createTask({
        title: input.title,
        prompt: input.prompt,
        workdir: input.workdir,
        backend: input.backend,
        agentId: input.agentId,
        ...(input.thinking ? { thinking: input.thinking } : {}),
        ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
        ...(input.thinkingReason ? { thinkingReason: input.thinkingReason } : {}),
        issueId: input.issueId,
        goalId: input.goalId,
        phaseIndex: input.phaseIndex,
        dedupeKey: input.dedupeKey,
        startNow: input.startNow
      }, input.trigger),
      doomLoopThreshold: () => settings.doomLoopThreshold,
      maxRetryAttempts: () => settings.maxRetryAttempts,
      verifyAcceptance: (goal, task) => verifyAcceptance(goal, task),
      enqueueTask: (task) => runner.enqueue(task),
      startTask: (task) => {
        return prepareManualTaskStart(store, task.id) ?? store.get(task.id) ?? task
      },
      cancelTask: (taskId) => runner.cancel(taskId),
      listTasks: () => store.list(),
      continueTask: (taskId, content, opts) => runner.followUp(taskId, content, opts ? {
        ...(opts.thinking ? { thinking: opts.thinking } : {}),
        ...(opts.thinkingSource ? { thinkingSource: opts.thinkingSource } : {}),
        ...(opts.thinkingReason ? { thinkingReason: opts.thinkingReason } : {})
      } : undefined),
      isAutoThinking: (agentId) => !!agentId && agents.find((agent) => agent.id === agentId)?.thinking === 'auto',
      resolveTransport: resolveBackendTransport,
      onGuard: (goal, reason, detail) => {
        const task = store.list().find((candidate) => candidate.goalId === goal.id)
        if (!task) return
        const event = store.appendEvent(task.id, {
          ts: Date.now(),
          kind: 'status',
          text: `Goal guard ${reason}: ${detail}`,
          data: { stopReason: reason, goalId: goal.id }
        })
        if (event) runner.pushEvent(task.id, event)
      },
      finalizeIssue: (issueId) => {
        const issue = issueStore.get(issueId)
        if (!issue) return
        // 机器收口：finalize 直达已完成（等价旧行为，矩阵只约束人工通道）
        issueStore.settleWorkflow(issueId, 'done')
        const task = store.get(issue.taskId)
        if (task) publishIssueUpdate(task)
      }
    })
    goalController.subscribe((goal) => mainWindow?.webContents.send('goals:updated', goal))
    // An active goal must never resume silently after an application restart.
    goalController.recover(store.list())

    // 阶段接力（<continue>）：同一 Issue 上创建后继执行——新会话硬切，简报为唯一携带物
    runner.attachContinue(({ sourceTaskId, issueId, brief, start, thinking, thinkingSource, thinkingReason }) => {
      const source = store.get(sourceTaskId)
      if (!source) return null
      const resolved = taskService.resolveHandoffTask({ sourceTaskId, issueId, brief, start, thinking, thinkingSource, thinkingReason })
      if (!resolved) return null
      const { task, created } = resolved
      if (!created) {
        notifyTaskChanged(task)
        return task
      }
      if (!task.parked && task.status === 'queued') runner.enqueue(task)
      else {
        notifyTaskChanged(task)
        // 停放的后继对用户是隐形的（调度泵与重启对账都跳过 parked）——落一条 Issue 评论
        // 把"等你启动"喊到用户看得到的地方，而不是只留在旧执行的时间线尾部。
        // Only a newly created successor gets a visible handoff notice.
        if (task.parked && task.issueId) {
          const firstLine = task.prompt.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? task.title
          // 停放通知走统一中继：评论未送达（Issue 不存在）降级为后继任务事件留痕
          relayIssueCommentOrEvent(issueRelay, {
            issueId: task.issueId,
            taskId: task.id,
            comment: `⏸ 阶段接力已备好：${firstLine.slice(0, 80)}——下一阶段在等你启动（打开该 Issue 的最新执行，点「▶ 启动」）`,
            fallbackEventText: `⚠ 停放通知未送达（Issue 不存在）：阶段接力已备好，等用户启动`,
            author: { type: 'agent', id: source.agentId ?? 'relay' }
          })
        }
      }
      return task
    })

    // 自动化 v2：任务剧本（Playbooks）+ 智能值班（Patrols）统一由 AutomationEngine 调度，
    // 运行历史、Git 变动门控、配额熔断、Dry-Run 与 PATROL_VERDICT 终态回写全部在引擎内闭环。
    automationEngine = new AutomationEngine({
      automationStore,
      store,
      issueStore,
      runner: { enqueue: (task) => runner.enqueue(task) },
      createTask,
      getAgent: (agentId) => agents.find((agent) => agent.id === agentId),
      getAgents: () => agents,
      getSubscriptionAccounts: () => subscriptionManager?.list() ?? [],
      getAlertTiers: () => subscriptionManager?.getAlertTiers?.(),
      notify: ({ title, body, taskId }) => {
        try {
          if (!Notification.isSupported()) return
          const notification = new Notification({ title, body: (body || '').slice(0, 180) })
          notification.on('click', () => {
            mainWindow?.show()
            mainWindow?.focus()
            if (taskId) mainWindow?.webContents.send('task:focus', taskId)
          })
          notification.show()
        } catch {}
      },
      notifyTaskChanged: (task) => notifyTaskChanged(task)
    })
    const runAutomation = (id: string) => automationEngine?.runNow(id).task ?? null
    const listAutomationRuns = (automationId?: string, limit?: number) => automationStore.listRuns(automationId, limit)
    const dryRunAutomation = async (id: string) => automationEngine!.dryRun(id)
    const runPlaybook = async (id: string, input?: { workdir?: string; variables?: Record<string, string>; agentId?: string; thinking?: AgentThinking }) => automationEngine!.runPlaybook(id, input)
    let automationBusy = false
    const automationTick = () => {
      automationBusy = true
      try {
        automationEngine?.tick()
      } finally {
        automationBusy = false
      }
    }
    automationTimer = setInterval(automationTick, 15_000)
    automationTick()

    // 自动化 tick 临界区迁入 Issue 管线在途源：空闲判定单点化（不再各自组合布尔）
    runner.pipeline.addSource({ label: 'automation', size: () => (automationBusy ? 1 : 0) })

    // 热更状态机装配（§5.1 UpdaterDeps 注入；空闲门控 = runner.isIdle 单点，automation 已入管线）
    hotUpdater = new HotUpdater({
      getWindow: () => mainWindow,
      isMainIdle: () => runner.isIdle(),
      getBusyReasons: () => runner.describeBusyReasons(),
      relaunchForUpdate: (version) => {
        quitting = true
        // 剥离上一轮热更参数再补新值：逐轮累积会让后续实例带着一堆陈旧的
        // --agentdeck-hot-applied/--relaunch-retry 启动，干扰取锁重试环与状态上报
        const stale = new Set(['--agentdeck-hot-applied', '--agentdeck-relaunch-retry', '--agentdeck-hot-fallback'])
        const cleanArgs: string[] = []
        const rest = process.argv.slice(1)
        for (let i = 0; i < rest.length; i++) {
          if (stale.has(rest[i])) {
            if (rest[i] === '--agentdeck-hot-applied') i++ // 跳过其版本值参数
            continue
          }
          cleanArgs.push(rest[i])
        }
        app.relaunch({ args: [...cleanArgs, '--agentdeck-hot-applied', version, '--agentdeck-relaunch-retry'] })
        app.quit()
      },
      settings: () => settings,
      getUserDataDir: () => app.getPath('userData'),
      getShellVersion: () => app.getVersion(),
      getAppDir: () => (app.isPackaged ? path.dirname(process.execPath) : null),
      quitForShellUpdate: () => {
        quitting = true
        app.quit()
      }
    })

    subscriptionManager = createElectronSubscriptionManager()

    const knownFile = path.join(app.getPath('userData'), 'git-known-workspaces.json')
    const legacyAllowedFile = path.join(app.getPath('userData'), 'git-allowed-workspaces.json')
    const pickedWorkspaces = new Map<string, { dir: string; realDir: string }>()
    const addDirs = (dirs: Map<string, string>, values: unknown) => {
      if (!Array.isArray(values)) return
      for (const dir of values) {
        if (typeof dir === 'string' && path.isAbsolute(dir)) dirs.set(sharedPathKey(dir), dir)
      }
    }
    const addVerifiedDirs = (dirs: Map<string, string>, values: unknown) => {
      if (!Array.isArray(values)) return false
      let found = false
      for (const dir of values) {
        if (typeof dir !== 'string' || !path.isAbsolute(dir)) continue
        try { fs.realpathSync(dir) } catch { continue }
        dirs.set(sharedPathKey(dir), dir)
        found = true
      }
      return found
    }
    const loadWorkspaceFile = (file: string) => {
      let saved: unknown
      try {
        saved = readJsonFile<unknown>(file, [])
      } catch { return 0 }
      if (!Array.isArray(saved)) return 0
      let accepted = 0
      for (const item of saved) {
        const dir = typeof item === 'string' ? item : item?.dir
        if (typeof dir !== 'string' || !path.isAbsolute(dir)) continue
        const recordedReal = typeof item === 'string' ? undefined : item.realDir
        if (recordedReal !== undefined && (typeof recordedReal !== 'string' || !path.isAbsolute(recordedReal))) continue
        const key = sharedPathKey(dir)
        if (pickedWorkspaces.has(key)) continue
        try {
          const currentReal = fs.realpathSync(dir)
          if (recordedReal && sharedPathKey(currentReal) !== sharedPathKey(recordedReal)) continue
          pickedWorkspaces.set(key, { dir, realDir: currentReal })
          accepted++
        } catch {}
      }
      return accepted
    }
    loadWorkspaceFile(knownFile)
    if (loadWorkspaceFile(legacyAllowedFile) > 0) {
      try { atomicWriteJson(knownFile, [...pickedWorkspaces.values()]) } catch {}
    }
    const rememberPickedWorkspace = async (dir: string) => {
      if (!dir || !path.isAbsolute(dir)) return
      try {
        const realDir = fs.realpathSync(dir)
        pickedWorkspaces.set(sharedPathKey(dir), { dir, realDir })
        atomicWriteJson(knownFile, [...pickedWorkspaces.values()])
      } catch {}
    }
    const recentDirs = async () => {
      const dirs = new Map<string, string>()
      for (const entry of pickedWorkspaces.values()) {
        try {
          if (sharedPathKey(fs.realpathSync(entry.dir)) === sharedPathKey(entry.realDir)) {
            dirs.set(sharedPathKey(entry.dir), entry.dir)
          }
        } catch {}
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        const contents = mainWindow.webContents
        const script = `(() => {
          const current = localStorage.getItem('agentdeck:workspace-dir')
          let recent = []
          try { recent = JSON.parse(localStorage.getItem('agentdeck:recent-workspaces') || '[]') } catch {}
          return [current, ...(Array.isArray(recent) ? recent : [])]
        })()`
        let isolatedValid = false
        try {
          const saved = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: script }])
          isolatedValid = addVerifiedDirs(dirs, saved)
        } catch {}
        if (!isolatedValid) {
          try { addVerifiedDirs(dirs, await contents.executeJavaScript(script)) } catch {}
        }
      }
      addDirs(dirs, goalStore.list().map(goal => goal.workdir))
      addDirs(dirs, automationStore.list().map(automation => automation.workdir))
      addDirs(dirs, store.list().map(task => task.worktree?.repoDir || task.workdir))
      return [...dirs.values()]
    }
    gitWorkbench = new GitWorkbenchService({
      store, issueStore, runner, userData: app.getPath('userData'), recentDirs,
      trashItem: file => shell.trashItem(file),
      showItemInFolder: file => shell.showItemInFolder(file),
      openPath: dir => shell.openPath(dir),
      credentialCrypto: {
        isEncryptionAvailable: () => {
          try { return safeStorage.isEncryptionAvailable() } catch { return false }
        },
        encrypt: (plain: string) => {
          if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密不可用')
          return `enc:${safeStorage.encryptString(plain).toString('base64')}`
        },
        decrypt: (cipher: string) => {
          if (!cipher.startsWith('enc:') || !safeStorage.isEncryptionAvailable()) return ''
          try { return safeStorage.decryptString(Buffer.from(cipher.slice(4), 'base64')) } catch { return '' }
        }
      },
      ai: {
        get agents() { return agents },
        get presets() { return presets },
        readOnlyBackends: createGitAiReadOnlyBackends(() => ({ nodePath: settings.nodePath, zcodePath: settings.zcodePath })),
        createTask, enqueueTask: task => runner.enqueue(task)
      }
    })
    gitWorkbench.onOutput(entry => mainWindow?.webContents.send('git-ui:output', entry))
    gitWorkbench.onChanged(event => {
      mainWindow?.webContents.send('git-ui:changed', event)
      mergeQueue?.schedule()
    })
    mergeQueue = new MergeQueue({
      store,
      enabled: () => settings.autoMergeToBase ?? DEFAULT_SETTINGS.autoMergeToBase ?? true,
      merge: (taskId, options) => runner.mergeTaskToBase(taskId, options),
      pushTask: taskId => runner.pushTask(taskId)
    })
    mergeQueue.schedule()
    // 用户在终端或编辑器里提交、还原文件时没有应用内事件，定时补查
    mergeQueueTimer = setInterval(() => mergeQueue?.schedule(), 2 * 60 * 1000)
    mergeQueueTimer.unref?.()
    gitWorkbench.onFetchAllProgress(event => mainWindow?.webContents.send('git-ui:fetch-all-progress', event))
    previewServer = new PreviewStaticServer()
    devServerManager = new DevServerManager({
      onUpdate: (state) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('workspace:dev-server-updated', state)
        }
      }
    })
    registerIpcHandlers({
      gitWorkbench,
      previewServer,
      devServerManager,
      rememberPickedWorkspace,
      getWindow: () => mainWindow,
      get settings() { return settings },
      setSettings: (next) => {
        settings = saveSettings(next)
        applyWindowChrome(mainWindow, settings.theme)
        quotaWidget?.applyTheme(resolveWindowTheme(settings.theme), settings.skin)
      },
      get sharedDir() { return resolveSharedDir() },
      store,
      runner,
      issueStore,
      goalController,
      meetingController,
      automationStore,
      backends,
      zcode,
      sidecar: sidecarManager,
      updates: hotUpdater,
      triageBroker: triageBroker ?? undefined,
      subscriptions: subscriptionManager ?? undefined,
      quotaWidget: quotaWidget ?? undefined,
      workerReviewStore,
      agentRevisionStore,
      teamEvolution,
      broadcastAgents,
      innerCouncil: innerCouncil ?? undefined,
      consultService: consultService ?? undefined,
      borrowService: borrowService ?? undefined,
      familyNoteStore: familyNoteStore ?? undefined,
      onFamilyNotesDeleted: (familyId) => mainWindow?.webContents.send('family-notes:deleted', familyId),
      fallbackReportsDir,
      get agents() { return agents },
      set agents(value) { agents = value },
      get presets() { return presets },
      set presets(value) { presets = value },
      get agentGroups() { return agentGroups },
      set agentGroups(value) { agentGroups = value },
      broadcastAgentGroups,
      createTask,
      runAutomation,
      listAutomationRuns,
      dryRunAutomation,
      runPlaybook,
      publishIssueUpdate
    })
  } finally {
    // 数据面终态（含中途失败）必放行就绪屏障：初始化抛错时渲染层立即拿到真实的
    // 「handler 未注册」错误，而不是假死到 preload 的 30s 超时兜底
    resolveStoresReady()
  }

  const stopRetention = startIssueRetention({
    store, issueStore, taskService,
    activeGoalIssueIds: () => new Set(goalStore.list().filter((goal) => !['completed', 'cancelled'].includes(goal.status)).map((goal) => goal.issueId)),
    activeMeetingIssueIds: () => meetingController.retainedIssueIds(),
    forget: (id) => runner.forget(id),
    onFamilyNotesPrune: (candidateFamilyIds) => {
      if (!familyNoteStore) return
      try {
        const meetingsById = new Map(meetingController.list().map((meeting) => [meeting.id, { id: meeting.id, issueId: meeting.issueId }]))
        pruneOrphanFamilyNotes(candidateFamilyIds, store.list(), issueStore.list(), familyNoteStore, undefined, meetingsById)
      } catch (error) {
        console.warn('[retention] 家族备注回收失败（非致命）', error)
      }
    },
    reclaimWorktrees: async (tasks) => {
      for (const item of collectWorktreeReclaims(tasks, store.list())) {
        await removeWorktree(item.worktreePath, item.ownerTaskId, (w) => runner.releaseWorktreeSessions(w)).catch(() => false)
      }
    },
    eventLog: new EventLog(path.join(app.getPath('userData'), 'issues', 'retention.jsonl')),
    fallbackReportsDir,
    onTaskDeleted: (id) => {
      innerCouncil?.deleteForTasks([id])
      consultService?.deleteForTasks([id])
      borrowService?.deleteForTasks([id])
      mainWindow?.webContents.send('task:deleted', id)
    }
  })
  app.once('before-quit', stopRetention)

  // 热更：relaunch 回带参数 → 记录刚应用版本并在 1.5s 内提前复核（常态 10s + 6h 定时），
  // 让用户第一时间看到「已全部更新完成」的明确结论（§1.2 / §7.2 步 11）
  const appliedIndex = process.argv.indexOf('--agentdeck-hot-applied')
  const appliedVersion = appliedIndex >= 0 ? process.argv[appliedIndex + 1] : undefined
  if (appliedVersion) hotUpdater.notifyApplied(appliedVersion)
  hotUpdater.startPeriodicCheck(appliedVersion ? 1_500 : 10_000, 6 * 60 * 60 * 1000)
  // 壳替换残留清扫（§5.4）：后台延迟执行，被占用的 .old-<ts> 留待下次启动
  if (app.isPackaged) {
    const appDir = path.dirname(process.execPath)
    setTimeout(() => {
      try {
        sweepOldShellDirs(appDir)
      } catch { /* 清扫失败无碍，下次再试 */ }
    }, 5_000)
  }

  app.on('activate', () => {
    // 只认主窗口本体：配额小窗存活（隐藏）时 getAllWindows 非空，但 Dock/macOS 激活仍要重建主窗
    if (!mainWindow) createWindow()
  })
}

app.whenReady().then(() => {
  // 未取得单实例锁的实例不初始化（§7.1；正常路径已 app.quit，此处是竞态兜底）
  if (!hasInstanceLock) return
  void initMain()
})

app.on('before-quit', (event) => {
  quitting = true
  if (quitReady) return
  event.preventDefault()
  if (quitInProgress) return
  quitInProgress = true
  const workbenchDispose = gitWorkbench?.dispose()
  if (automationTimer) clearInterval(automationTimer)
  if (worktreeMaintenanceTimer) clearInterval(worktreeMaintenanceTimer)
  if (mergeQueueTimer) clearInterval(mergeQueueTimer)
  const mergeQueueDispose = mergeQueue?.dispose()
  hotUpdater?.stop()
  void (async () => {
    try { await mergeQueueDispose } catch {}
    try { await workbenchDispose } catch { /* 清理失败不阻断退出 */ }
    // 空闲门控挂起的载荷在退出时补应用（§5.1 autoInstallOnAppQuit 语义；翻转指针 + relaunch 已排程）
    if (hotUpdater?.hasStagedPayload()) await hotUpdater.applyStagedOnQuit()
    consultService?.shutdown()
    borrowService?.broker.cancelAll()
    consultService = null
    innerCouncil?.shutdown()
    innerCouncil = null
    agentSessions?.dispose()
    await runner?.shutdown()
    triageBroker?.shutdown()
    triageBroker = null
    subscriptionManager?.dispose()
    subscriptionManager = null
    try { quotaWidget?.dispose() } catch { /* 清理失败不阻断退出 */ }
    quotaWidget = null
    try { await devServerManager?.dispose() } catch { /* 清理失败不阻断退出 */ }
    devServerManager = null
    try { await previewServer?.dispose() } catch { /* 清理失败不阻断退出 */ }
    previewServer = null
    await sidecarManager?.stop()
    try { backgroundTaskStore?.dispose() } catch {}
    backgroundTaskStore = null
    store?.flush()
  })().finally(() => {
    quitReady = true
    app.quit()
  })
})

app.on('window-all-closed', () => {
  // Keep the main process (and its runner) alive when the renderer window is
  // closed. A later window can reconnect to the same in-process state; only an
  // explicit application quit should tear down execution.
})

app.on('will-quit', () => {
  // 托盘图标随进程销毁，否则 Windows 上会残留幽灵图标直到鼠标划过
  try { tray?.destroy() } catch {}
  tray = null
  // 配额小窗兜底清理（before-quit 已 dispose 则幂等空跑；注销全局快捷键不留系统级残留）
  try { quotaWidget?.dispose() } catch {}
  quotaWidget = null
})
