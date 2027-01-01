import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { AlarmClock, Command, FolderKanban, Gauge, GitBranch, Kanban, Layers, ListTodo, Moon, PictureInPicture2, Plus, Search, Settings, ShieldCheck, Sun, Users } from 'lucide-react'
import { bridge, useIssues, useSettings, useTasks, waitForTaskListed } from './api'
import {
  quotaWidgetGetState,
  quotaWidgetSupported,
  quotaWidgetToggle,
  subscribeAppNavigate,
  subscribeQuotaWidgetState
} from './api'
import type { UpdateStateSnapshot } from '../../shared/contracts'
import { DEFAULT_QUOTA_WIDGET_SHORTCUT, accountNeedsUrgentAttention, cloneDefaultQuotaAlertTiers, normalizeQuotaAlertTiers, quotaWindowRemainingPercent, quotaWindowUsedPercent } from '../../shared/subscriptions'
import type { QuotaAlertTiers, SubscriptionAccountView } from '../../shared/subscriptions'
import { isParkedQueued, taskDisplayStatusLabel } from './labels'
import { needsAttention } from './components/board/boardFilters'
import { TaskDetail } from './components/TaskDetail'
import { WorkspaceView } from './components/WorkspaceView'
import { usePinnedTabs } from './hooks/usePinnedTabs'
import { TabBar } from './components/TabBar'
import { BoardView } from './components/BoardView'
import { IssuesView } from './components/IssuesView'
import { QuickCreateModal } from './components/QuickCreateModal'
import {
  AppUpdateNotice,
  formatUpdateVersion,
  isUpdateSuppressed,
  mergeDismissedUpdate,
  resolveAvailableUpdate,
  type AvailableUpdateInfo,
  type DismissedUpdateRecord
} from './components/AppUpdateNotice'
import { useGitWorkbenchMounted } from './components/git/useGitWorkbenchWarmup'
import {
  LastIssueRestoreNotice,
  buildLastOpenIssueInput,
  clearLastOpenIssueRecord,
  lastOpenIssueSignature,
  loadLastOpenIssueRecords,
  removeLastOpenIssueRecord,
  resolveLastOpenIssueCandidates,
  saveLastOpenIssueRecord,
  type LastOpenIssueRecord
} from './components/LastIssueRestoreNotice'
import { MissionControl } from './components/mission/MissionControl'
import { TaskNoticeCenter } from './components/attention/TaskNoticeCenter'
import { ToastHost } from './ui/Toasts'
import { ConfirmHost } from './ui/Confirm'
import { TriageBar } from './ui/TriageBar'
import { ConsultConfirmBar } from './ui/ConsultConfirmBar'
import { BorrowConfirmBar } from './ui/BorrowConfirmBar'
import { Palette, type PaletteCommand } from './ui/Palette'
import { BrowserPage, BrowserRailButton } from './components/browser/BrowserPage'
import { useEmbeddedBrowserConnection } from './components/browser/embedded/embedded-store'
import { PageHeader } from './ui/PageHeader'
import { ui, rootTabsOf, UI_VIEWS, type UiView } from './ui/interaction-center'
import { useInteractionSelector } from './hooks/useInteraction'
import { clearTaskDraft } from './hooks/taskDrafts'
import { useWebPreviewMaterial } from './hooks/useWebPreviewMaterial'
import { CHAT_PALETTES, SKINS, type Issue, type Task } from '../../shared/types'
import { extendRecentWorkspaces, pushRecentWorkspace, sharedPathKey } from '../../shared/path-key'
import { publicTasksOf } from '../../shared/task-visibility'
import { useOnboarding } from './components/onboarding/useOnboarding'
import { dismissSplash } from './splash'
import { useMeetings } from './hooks/useMeetings'
import { MeetingDetail } from './components/meeting/MeetingDetail'
import { isMeetingInternalTask, meetingForNavigation, meetingNavigationCatalog, meetingNavigationEntries, meetingNavigationTasks, meetingRootId } from './components/meeting/meetingViewState'

const OnboardingStage = lazy(() => import('./components/OnboardingStage').then((m) => ({ default: m.OnboardingStage })))
const SettingsView = lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })))
const SubscriptionsView = lazy(() => import('./components/SubscriptionsView').then((m) => ({ default: m.SubscriptionsView })))
const UsageView = lazy(() => import('./components/UsageView').then((m) => ({ default: m.UsageView })))
const AutomationView = lazy(() => import('./components/AutomationView').then((m) => ({ default: m.AutomationView })))
const ExtensionsView = lazy(() => import('./components/ExtensionsView').then((m) => ({ default: m.ExtensionsView })))
const GitWorkbenchView = lazy(() => import('./components/git/GitWorkbenchView'))
const AgentsView = lazy(() => import('./components/AgentsView').then((m) => ({ default: m.AgentsView })))
const WorkspacesView = lazy(() => import('./components/WorkspacesView').then((m) => ({ default: m.WorkspacesView })))

type View = UiView
/** 最近工作区列表的上限（切换器下拉里展示） */
const MAX_RECENT_WORKSPACES = 8

export function App() {
  const { tasks, refresh, ready, error: tasksError, version: tasksVersion, source: tasksSource, latestVersion: tasksLatestVersion } = useTasks()
  const { settings, update } = useSettings()
  const { issues, ready: issuesReady, error: issuesError } = useIssues()
  const { meetings, ready: meetingsReady, error: meetingsError, refresh: refreshMeetings } = useMeetings()
  const navigationEntries = useMemo(() => meetingNavigationEntries(tasks, meetings, issues), [tasks, meetings, issues])
  // 界面交互状态（视图/页签/面板/设置分区）全部来自交互中心：宿主只订阅，不再各持一份
  const view = useInteractionSelector((state) => state.view)
  const gitMounted = useGitWorkbenchMounted(view === 'git')
  const activeId = useInteractionSelector((state) => state.activeId)
  const tabs = useInteractionSelector((state) => state.tabs)
  const unresolvedMeetingTabs = meetingsReady ? '' : tabs.filter((id) => id.startsWith('meeting:')).join('\n')
  const navigationTasks = useMemo(() => {
    const listed = meetingNavigationTasks(tasks, meetings, issues)
    if (meetingsReady) return listed
    const knownIds = new Set(listed.map((task) => task.id))
    const unresolved = [...new Set([...unresolvedMeetingTabs.split('\n'), ...ui.tasks().map((task) => task.id)])].filter((id) => id.startsWith('meeting:') && !knownIds.has(id))
    return [...listed, ...unresolved.map((id): Task => ({
      id, title: ui.tasks().find((task) => task.id === id)?.title ?? '会议目录待加载',
      prompt: '', workdir: '', backend: 'meeting', status: 'queued', createdAt: 0, eventCount: 0,
      meetingId: id.slice('meeting:'.length), meetingTaskRole: 'container'
    }))]
  }, [tasks, meetings, issues, meetingsReady, unresolvedMeetingTabs])
  const meetingRootIds = useMemo(() => new Set(meetings.map((meeting) => meetingRootId(meeting.id))), [meetings])
  const catalog = useMemo(() => meetingNavigationCatalog(navigationTasks.filter((task) => !meetingRootIds.has(task.id)), meetings, issues), [navigationTasks, meetingRootIds, meetings, issues])
  const issueLookup = useMemo(() => {
    const byTask = new Map<string, Issue>()
    const byId = new Map<string, Issue>()
    for (const item of issues) {
      byId.set(item.id, item)
      if (item.taskId) byTask.set(item.taskId, item)
    }
    return { byTask, byId }
  }, [issues])
  const paletteOpen = useInteractionSelector((state) => state.paletteOpen)
  const quickCreateOpen = useInteractionSelector((state) => state.quickCreateOpen)
  const settingsSection = useInteractionSelector((state) => state.settingsSection)
  const workspacesTab = useInteractionSelector((state) => state.workspacesTab)
  const [usageAccounts, setUsageAccounts] = useState<SubscriptionAccountView[]>([])
  // 三档剩余预警档位：通知文案的阈值兜底要读「此刻」配置，effect 只挂一次所以走镜像
  const [alertTiers, setAlertTiers] = useState<QuotaAlertTiers>(() => cloneDefaultQuotaAlertTiers())
  const alertTiersRef = useRef(alertTiers)
  alertTiersRef.current = alertTiers
  useEffect(() => {
    const api = bridge.subscriptions
    if (!api) return
    void api.list().then(setUsageAccounts).catch(() => {})
    void api.getAlertTiers?.().then((tiers) => setAlertTiers(normalizeQuotaAlertTiers(tiers))).catch(() => {})
    return api.onUpdated?.(({ accounts, alertTiers: nextTiers, alerts }) => {
      setUsageAccounts(accounts)
      // 同帧兜底：广播携带新档位时立刻回写 ref，随后 alerts 文案的阈值兜底直接用它，
      // 不读 alertTiersRef——同帧里 setState 尚未重渲染，旧 ref 会给出过期阈值
      const resolvedTiers = nextTiers ? normalizeQuotaAlertTiers(nextTiers) : alertTiersRef.current
      if (nextTiers) {
        alertTiersRef.current = resolvedTiers
        setAlertTiers(resolvedTiers)
      }
      for (const alert of alerts) {
        const level = alert.level ?? 'tier3'
        const fallback = resolvedTiers[level].remainingPercent
        const rem = quotaWindowRemainingPercent(alert.window)
        const used = quotaWindowUsedPercent(alert.window)
        const pctPart = rem !== null && used !== null ? `剩余 ${rem}%（已用 ${used}%）` : rem !== null ? `剩余 ${rem}%` : '配额不足'
        const resetPart = alert.window.resetLabel ? ` · ${alert.window.resetLabel}` : ''
        const body = `${alert.accountLabel}（${alert.provider}）${alert.window.label} ${pctPart}${resetPart}`
        const title = level === 'tier1'
          ? `订阅余量提醒（≤${alert.thresholdRemainingPercent ?? fallback}%）`
          : level === 'tier2'
            ? `订阅余量偏低（≤${alert.thresholdRemainingPercent ?? fallback}%）`
            : `订阅余量告急（≤${alert.thresholdRemainingPercent ?? fallback}%）`
        if (level === 'tier1') ui.toast.info(`${title}：${body}`)
        else if (level === 'tier2') ui.toast.warn(`${title}：${body}`)
        else ui.toast.error(`${title}：${body}`)
        bridge.notify(title, body)
      }
    })
  }, [])
  // 侧栏/小窗红点只认「最紧急」：第三档告急（已启用）或账号本身 error / expired
  const usageUrgentCount = usageAccounts.filter((account) => accountNeedsUrgentAttention(account, alertTiers)).length
  // 订阅配额小窗：状态只读镜像（开/关 + 快捷键文案）；渲染层不建窗，开关一律走主进程 quota-widget:*
  const widgetSupported = quotaWidgetSupported()
  const [quotaWidgetOpen, setQuotaWidgetOpen] = useState(false)
  const [quotaWidgetShortcut, setQuotaWidgetShortcut] = useState(DEFAULT_QUOTA_WIDGET_SHORTCUT)
  useEffect(() => {
    if (!widgetSupported) return
    void quotaWidgetGetState().then((state) => {
      setQuotaWidgetOpen(state.open)
      setQuotaWidgetShortcut(state.shortcut)
    }).catch(() => {})
    return subscribeQuotaWidgetState((state) => setQuotaWidgetOpen(state.open))
  }, [widgetSupported])
  useEffect(() => subscribeAppNavigate((target) => {
    if ((UI_VIEWS as readonly string[]).includes(target)) ui.navigate(target as UiView)
  }), [])
  useEmbeddedBrowserConnection('panel')
  const [contextTick, setContextTick] = useState(0)
  const [workspaceDir, setWorkspaceDir] = useState(() => localStorage.getItem('agentdeck:workspace-dir') ?? '')
  const [recentWorkspaces, setRecentWorkspaces] = useState<string[]>(() => {
    // 持久化列表读入即按路径键去重：历史版本可能存过同一目录的别名写法（大小写差异），
    // 不去重会一直重复展示（与主进程路径等价判定同语义）
    try {
      const stored = JSON.parse(localStorage.getItem('agentdeck:recent-workspaces') ?? '[]') as string[]
      return Array.isArray(stored) ? extendRecentWorkspaces([], stored, MAX_RECENT_WORKSPACES) : []
    } catch { return [] }
  })
  const selected = navigationTasks.find((task) => task.id === activeId) ?? null
  const selectedMeeting = meetingForNavigation(activeId ?? '', tasks, meetings)
  // 顶部页签条只列「普通页签」：子任务（祖先链完整）在领队详情的右侧分页里。
  // 判定与 openTask 的路由同源（rootTabsOf）：祖先链断裂的任务是普通页签，不能再按
  // parentTaskId 一刀切过滤——那会把它们从页签条上藏掉，只剩一个看不见的激活项。
  const rootTabs = useMemo(() => rootTabsOf(catalog, tabs), [catalog, tabs])

  const [systemLight, setSystemLight] = useState(() => window.matchMedia('(prefers-color-scheme: light)').matches)

  useEffect(() => {
    const theme = settings?.theme ?? 'light'
    const mq = window.matchMedia('(prefers-color-scheme: light)')
    const apply = () => {
      setSystemLight(mq.matches)
      document.documentElement.classList.toggle('light', theme === 'light' || (theme === 'system' && mq.matches))
    }
    apply()
    if (theme === 'system') { mq.addEventListener('change', apply); return () => mq.removeEventListener('change', apply) }
  }, [settings?.theme])

  // 开机动画（index.html 静态层，盖住 bundle 加载与首屏数据装载期的白屏）收场：
  // 任务目录拿到第一份真实快照即收场（片头未播完则等它播完，见 splash.ts）；加载故障/渲染崩溃的兜底在
  // main.tsx 顶层（不随 React 树陪葬），桌宠窗在 index.html 解析期就 display:none
  useEffect(() => {
    if (ready) dismissSplash()
  }, [ready])

  // 界面字号：只改 --ui-font-size 这一个变量（字阶令牌全部由它推导），
  // 绝不动 html 自身 font-size——图标/间距/圆角不随字号缩放。
  useEffect(() => {
    document.documentElement.style.setProperty('--ui-font-size', `${settings?.uiFontSize ?? 14}px`)
  }, [settings?.uiFontSize])

  // 聊天渲染配色：同步到根元素 data-chat-palette（tokens.css / chat-render.css 按属性选择器切换 4 套色板）
  useEffect(() => {
    document.documentElement.dataset.chatPalette = settings?.chatPalette ?? 'prism'
  }, [settings?.chatPalette])

  // 界面主题与视效开关：data-skin 切换 skins.css 的令牌块，data-effects 供 skin-effects.css 停用动画
  useEffect(() => {
    const root = document.documentElement
    const skin = settings?.skin ?? 'obsidian'
    root.dataset.effects = settings?.calmEffects ? 'calm' : 'full'
    const fade = root.dataset.skin && root.dataset.skin !== skin && !settings?.calmEffects
      && 'startViewTransition' in document && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (fade) document.startViewTransition(() => { root.dataset.skin = skin })
    else root.dataset.skin = skin
  }, [settings?.skin, settings?.calmEffects])

  // 中心持有最新任务目录：祖先链解析（子任务→领队）、删除清理、dock 桶剪枝都以它为准。
  // 目录写入带提交戳（数据面 source + 快照 version）：effect 用「本次渲染的快照」如实声明
  // 序号，openCreatedTask 的直写用「刚落地的快照」——中心按序号只进不退拒收旧值，
  // 渲染层目录双写（effect 写回 vs 创建链路直写）不再互相剪掉对方的页签。
  // 首份真实列表到达前不喂（ready 门控）：启动瞬间的空目录是「未加载」不是「没有任务」，
  // 喂进去会把待决路由乐观页签全部剪掉。
  useEffect(() => {
    if (ready) ui.setTasks(catalog, { source: tasksSource, version: tasksVersion })
  }, [catalog, ready, tasksSource, tasksVersion])
  const tabControls = usePinnedTabs(ready && issuesReady && meetingsReady && !tasksError && !issuesError && !meetingsError)
  useEffect(() => { if (tasksError) ui.toast.error(`读取任务失败：${tasksError}`) }, [tasksError])

  const openTask = (id: string) => {
    const meeting = meetingForNavigation(id, tasks, meetings)
    if (meeting) { ui.openTask(meetingRootId(meeting.id)); return }
    if (!navigationTasks.some((task) => task.id === id)) { void openCreatedTask(id, 'tab'); return }
    ui.openTask(id)
  }
  const openInWorkbenchStage = (id: string) => {
    const meeting = meetingForNavigation(id, tasks, meetings)
    if (meeting) ui.openTask(meetingRootId(meeting.id))
    else if (!navigationTasks.some((task) => task.id === id)) void openCreatedTask(id, 'stage')
    else ui.openInStage(id)
  }
  /** 草稿创建只广播 Issue 更新，必须把新任务写入页面目录后再导航。直写带提交戳
   *  （version=本次 refresh 刚落地的快照序号）：效果等于「把这份刷新立即生效」，随后
   *  渲染 effect 用同一份快照（相同 version）写回是幂等覆盖；任何携带更旧快照的写回
   *  （sync 渲染带出的旧 catalog）会被中心按序号拒收——刚打开的新页签不再被剪
   *  （渲染层目录双写竞态，见上方 effect 处注释）。 */
  const openCreatedTask = async (id: string, mode: 'tab' | 'stage' = 'tab') => {
    await waitForTaskListed(id)
    let list = await refresh()
    // 并行刷新覆盖序号时 refresh() 可能返回 null，兜底再拉一次最新任务列表，避免误报「目录暂未刷新」
    if (!list) {
      try { list = await bridge.tasks.list() } catch { list = null }
    }
    if (!list?.some((task) => task.id === id)) {
      ui.toast.error('任务已创建，目录暂未刷新，请稍后从看板打开')
      return
    }
    const latestMeetings = await refreshMeetings()
    if (!latestMeetings && list.find((task) => task.id === id)?.meetingId) {
      ui.toast.error('会议已创建，会议目录暂未刷新，请重试打开')
      return
    }
    ui.setTasks(meetingNavigationCatalog(list, latestMeetings ?? meetings, issues), { source: tasksSource, version: tasksLatestVersion.current })
    if (mode === 'stage') ui.openInStage(id)
    else ui.openTask(id)
  }
  /** Ctrl+N / 极窄轨 +：空工作台聚焦页内表单，其余视图呼出全局快捷新建弹窗 */
  const goWorkspace = () => {
    if (view === 'issues') ui.focusComposer()
    else ui.quickCreate.open()
  }
  /** 切到某个最近用过的工作区（或传空串切为「不分配工作区」）：新任务默认目录随之变化。
   *  最近列表按路径键上浮去重：别名写法（大小写/分隔符差异）是同一目录，不重复展示与持久化；
   *  切为不分配工作区时保留最近列表，方便随时一键切回。 */
  const chooseWorkspace = (dir: string) => {
    const trimmed = dir.trim()
    setWorkspaceDir(trimmed)
    localStorage.setItem('agentdeck:workspace-dir', trimmed)
    if (!trimmed) return
    setRecentWorkspaces((current) => {
      const next = pushRecentWorkspace(current, trimmed, MAX_RECENT_WORKSPACES)
      localStorage.setItem('agentdeck:recent-workspaces', JSON.stringify(next))
      return next
    })
  }
  const onboarding = useOnboarding({
    settings, update, quickCreateOpen, chooseWorkspace,
    ready: ready && issuesReady && meetingsReady && !tasksError && !issuesError && !meetingsError,
    empty: !tasks.length && !issues.length && !meetings.length
  })
  const pickWorkspace = async () => { const dir = await bridge.pickDir(); if (dir) chooseWorkspace(dir) }
  const removeRecentWorkspace = (target: string) => {
    const targetKey = sharedPathKey(target)
    const nextList = recentWorkspaces.filter((item) => sharedPathKey(item) !== targetKey)
    setRecentWorkspaces(nextList)
    localStorage.setItem('agentdeck:recent-workspaces', JSON.stringify(nextList))
    if (workspaceDir && sharedPathKey(workspaceDir) === targetKey) {
      const fallback = nextList[0] ?? ''
      setWorkspaceDir(fallback)
      localStorage.setItem('agentdeck:workspace-dir', fallback)
    }
  }
  // 任务里出现过的工作目录自动进最近列表（新装/清缓存后不用手动重选）；别名写法不重复并入
  useEffect(() => {
    const dirs = tasks.map((task) => task.workdir.trim()).filter(Boolean)
    if (!dirs.length) return
    setRecentWorkspaces((current) => {
      const next = extendRecentWorkspaces(current, dirs, MAX_RECENT_WORKSPACES)
      if (next.length === current.length && next.every((dir, index) => dir === current[index])) return current
      localStorage.setItem('agentdeck:recent-workspaces', JSON.stringify(next))
      return next
    })
  }, [tasks])
  useEffect(() => bridge.tasks.onDeleted((id) => { clearTaskDraft(id); ui.closeTab(id) }), [])
  useEffect(() => bridge.tasks.onFocusTask((id) => ui.openTask(id)), [])
  // 独立网页窗口确认后的资料回填：单订阅，追加到原任务根 id 的未发送草稿（hooks/useWebPreviewMaterial）
  useWebPreviewMaterial()
  const postUpdateToastKey = useRef<string | null>(null)
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdateInfo | null>(null)
  const [dismissedUpdate, setDismissedUpdate] = useState<DismissedUpdateRecord | null>(null)
  useEffect(() => {
    const updatesApi = bridge?.updates
    if (!updatesApi) return
    let mounted = true
    let receivedStreamSnapshot = false
    const handleSnapshot = (snapshot: UpdateStateSnapshot | null | undefined) => {
      if (!mounted || !snapshot || typeof snapshot !== 'object') return
      const nextAvailable = resolveAvailableUpdate(snapshot)
      setAvailableUpdate((prev) => (prev?.signature === nextAvailable?.signature ? prev : nextAvailable))

      if (!snapshot.justAppliedVersion || !snapshot.postUpdateStatus || snapshot.postUpdateStatus === 'checking') return
      const key = `${snapshot.justAppliedVersion}:${snapshot.postUpdateStatus}`
      if (postUpdateToastKey.current === key) return
      postUpdateToastKey.current = key
      const rawVer = snapshot.activeRendererVersion ?? snapshot.currentVersion ?? snapshot.justAppliedVersion
      const ver = formatUpdateVersion(rawVer) || `v${rawVer}`
      if (snapshot.postUpdateStatus === 'complete') {
        ui.toast.success(`已更新到 ${ver}，所有更新已全部完成`)
      } else if (snapshot.postUpdateStatus === 'has-more') {
        if (nextAvailable) {
          ui.toast.success(`已更新到 ${ver}`)
        } else {
          ui.toast.info(`已更新到 ${ver}，检测到还有新版本可更新，请前往「设置 → 更新」`)
        }
      } else {
        ui.toast.info(`已更新到 ${ver}（未能连接更新源复核是否还有后续更新）`)
      }
    }
    let off: (() => void) | undefined
    if (typeof updatesApi.onState === 'function') {
      try {
        const unsub = updatesApi.onState((snapshot) => {
          receivedStreamSnapshot = true
          handleSnapshot(snapshot)
        })
        if (typeof unsub === 'function') off = unsub
      } catch { /* 兼容旧 bridge */ }
    }
    if (typeof updatesApi.getState === 'function') {
      try {
        Promise.resolve(updatesApi.getState())
          .then((snapshot) => {
            if (!mounted || receivedStreamSnapshot) return
            handleSnapshot(snapshot)
          })
          .catch(() => {})
      } catch { /* 兼容旧 bridge */ }
    }
    return () => {
      mounted = false
      off?.()
    }
  }, [])
  // 全局快捷键：解析与执行都在交互中心（输入法组合中/可编辑元素/浮层打开时让路）
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const action = ui.handleKey({
        key: event.key,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        isComposing: event.isComposing,
        keyCode: event.keyCode,
        target: event.target as HTMLElement | null
      })
      if (action) event.preventDefault()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  const nav = (next: View) => { ui.navigate(next) }
  const navIssues = () => ui.navigate('issues')
  /** 智能工作台入口：有已打开页签时切回上次激活的 Issue（不强制退回空创建页），无页签时进空态新建 */
  const navWorkbench = () => {
    const fallback = activeId && rootTabs.includes(activeId) ? activeId : rootTabs[rootTabs.length - 1]
    if (fallback) ui.openInStage(fallback)
    else ui.navigate('issues')
  }
  const openSettings = (section?: string) => { ui.openSettings(section) }

  const commands: PaletteCommand[] = useMemo(() => {
    if (!paletteOpen) return []
    return [
      ...[['Issue', navIssues], ['看板', () => nav('board')], ['工作区', () => ui.openWorkspaces()], ['Git 工作台', () => ui.openGit()], ['浏览器', () => nav('private-browser')], ['Agent 管理', () => nav('agents')], ['自动化', () => nav('automation')], ['扩展', () => nav('skills')], ['订阅', () => nav('subscriptions')], ['用量', () => nav('usage')], ['设置', () => openSettings('general')], ['设置 · 运行时', () => openSettings('runtime')]].map(([label, run]) => ({ id: String(label), group: '跳转', label: String(label), run: run as () => void })),
      { id: 'new', group: '操作', label: '新建任务', hint: 'Ctrl+N', run: goWorkspace },
      { id: 'onboarding', group: '操作', label: '打开新手引导', keywords: 'onboarding welcome', run: () => onboarding.open() },
      { id: 'theme', group: '操作', label: '切换深浅主题', run: () => void update({ theme: (settings?.theme ?? 'light') === 'dark' ? 'light' : 'dark' }) },
      { id: 'skin', group: '操作', label: '切换界面主题', run: () => void update({ skin: SKINS[(SKINS.indexOf(settings?.skin ?? 'obsidian') + 1) % SKINS.length] }) },
      { id: 'chat-palette', group: '操作', label: '切换聊天渲染配色', run: () => { const order = CHAT_PALETTES; const next = order[(order.indexOf(settings?.chatPalette ?? 'prism') + 1) % order.length]; void update({ chatPalette: next }) } },
      ...(widgetSupported ? [{ id: 'quota-widget', group: '操作', label: quotaWidgetOpen ? '隐藏订阅配额小窗' : '打开订阅配额小窗', hint: quotaWidgetShortcut, run: () => void quotaWidgetToggle() }] : []),
      ...publicTasksOf(navigationEntries).map((task) => {
        const parked = isParkedQueued(task)
        const issue = issueLookup.byTask.get(task.id) ?? (task.issueId ? issueLookup.byId.get(task.issueId) : undefined)
        return {
          id: task.id,
          group: '任务',
          label: task.title,
          hint: parked ? `${taskDisplayStatusLabel(task)} · 打开详情` : taskDisplayStatusLabel(task),
          keywords: [
            task.id,
            task.issueId,
            issue?.id,
            issue?.identifier,
            task.prompt,
            task.backend,
            task.workdir,
            task.status,
            taskDisplayStatusLabel(task),
            issue?.status,
            ...(issue?.labels ?? [])
          ].filter(Boolean).join(' '),
          run: () => openTask(task.id)
        }
      })
    ]
  }, [onboarding.open, issueLookup, navigationEntries, paletteOpen, settings?.theme, settings?.skin, settings?.chatPalette, widgetSupported, quotaWidgetOpen, quotaWidgetShortcut])

  const publicList = useMemo(() => publicTasksOf(navigationEntries), [navigationEntries])
  const currentPublicList = publicList.filter((item) => {
    const issue = issueLookup.byId.get(item.issueId ?? 'iss_' + item.id)
    return !issue || issue.taskId === item.id
  })
  const anyRunning = currentPublicList.some((item) => item.status === 'running')
  const attentionCount = currentPublicList.filter(needsAttention).length
  const themePref = settings?.theme ?? 'light'
  const effectiveTheme = themePref === 'dark' ? 'dark' : themePref === 'light' ? 'light' : (systemLight ? 'light' : 'dark')
  const platform = bridge?.platform ?? ''
  const isMac = platform === 'darwin'
  const isDetailView = view === 'detail' && Boolean(selected || selectedMeeting || activeId?.startsWith('meeting:'))
  const showTitlebarTabs = isDetailView && rootTabs.length > 0

  const detailContent = selectedMeeting
    ? <MeetingDetail key={selectedMeeting.id} meeting={selectedMeeting} tasks={tasks} onDeleted={(id) => ui.closeTab(meetingRootId(id))} />
    : selected?.meetingId || (selected && isMeetingInternalTask(selected)) || activeId?.startsWith('meeting:')
      ? <div className="data-state-banner" role="status"><span>{meetingsError ? `会议目录读取失败：${meetingsError}` : meetingsReady ? '会议记录不存在，不能替换为普通任务详情。' : '正在读取会议目录…'}</span><button className="btn" onClick={() => void refreshMeetings()}>重试</button></div>
      : selected ? <TaskDetail task={selected} tasks={tasks} onSelect={openTask} /> : null

  const showUpdateNotice = Boolean(
    availableUpdate
    && !(view === 'settings' && settingsSection === 'updates')
    && !isUpdateSuppressed(availableUpdate, dismissedUpdate)
  )
  const dismissUpdateNotice = () => {
    if (!availableUpdate) return
    setDismissedUpdate((prev) => mergeDismissedUpdate(prev, availableUpdate))
  }
  const viewUpdatesFromNotice = () => {
    dismissUpdateNotice()
    openSettings('updates')
  }

  const [savedLastOpen, setSavedLastOpen] = useState<LastOpenIssueRecord[] | null>(null)
  const [hasOpenedIssue, setHasOpenedIssue] = useState(false)
  const [restoreDismissed, setRestoreDismissed] = useState(false)
  const openedInSessionRef = useRef(false)
  const openSessionRef = useRef<{ activeId: string; openedAt: number } | null>(null)
  const lastPersistedSigRef = useRef<string | null>(null)
  const inFlightPersistSigRef = useRef<string | null>(null)
  const persistSeqRef = useRef(0)
  /** 恢复浮窗触发的打开尚未被写盘 effect 消费：紧接着的那次激活页切换不关闭浮窗。
   *  按「标记」而非目标 id 判定——子任务会路由到根页签、接力后继会改写 id，激活页未必等于 openTargetId */
  const restoreOpenPendingRef = useRef(false)
  /** 正在摘除的失效记录 targetId：保证同一时刻只有一条删除请求在途 */
  const removalInFlightRef = useRef<string | null>(null)

  useEffect(() => {
    let mounted = true
    void loadLastOpenIssueRecords(bridge?.issues).then((records) => {
      if (!mounted || openedInSessionRef.current) return
      setSavedLastOpen(records)
    })
    return () => {
      mounted = false
    }
  }, [])

  useEffect(() => {
    if (!activeId) {
      // 关闭最后一个页签后不清空磁盘记录，但重置会话打开态：下次重新打开同一目标会记录新的打开时间并允许重落盘
      openSessionRef.current = null
      lastPersistedSigRef.current = null
      inFlightPersistSigRef.current = null
      return
    }
    openedInSessionRef.current = true
    setHasOpenedIssue(true)
    if (openSessionRef.current?.activeId !== activeId) {
      openSessionRef.current = { activeId, openedAt: Date.now() }
      // 切换到新目标即关闭恢复浮窗；由浮窗触发的打开除外，浮窗保留给其余候选继续逐条恢复
      const viaRestore = restoreOpenPendingRef.current
      restoreOpenPendingRef.current = false
      if (!viaRestore) setRestoreDismissed(true)
    }
    const input = buildLastOpenIssueInput(activeId, {
      tasks,
      issues,
      meetings,
      meetingsReady,
      openedAt: openSessionRef.current.openedAt
    })
    if (!input) return
    const sig = lastOpenIssueSignature(input)
    if (sig === lastPersistedSigRef.current || sig === inFlightPersistSigRef.current) return
    const seq = ++persistSeqRef.current
    inFlightPersistSigRef.current = sig
    void saveLastOpenIssueRecord(input, bridge?.issues).then((saved) => {
      if (inFlightPersistSigRef.current === sig) inFlightPersistSigRef.current = null
      if (seq !== persistSeqRef.current) return
      if (saved) lastPersistedSigRef.current = sig
    })
  }, [activeId, tasks, issues, meetings, meetingsReady])

  const lastOpenResolution = useMemo(
    () =>
      resolveLastOpenIssueCandidates(savedLastOpen, {
        tasks,
        issues,
        meetings,
        tasksReady: ready,
        issuesReady,
        meetingsReady,
        tasksError,
        issuesError,
        meetingsError
      }),
    [savedLastOpen, tasks, issues, meetings, ready, issuesReady, meetingsReady, tasksError, issuesError, meetingsError]
  )

  useEffect(() => {
    // 会话中已打开过 Issue 时不清理；以同步 ref 为准，堵住「同一提交里刚手开、state 尚未提交」时误发 clear 的窗口
    if (savedLastOpen === null || hasOpenedIssue || openedInSessionRef.current) return
    // 已有单条删除在途（StrictMode 双触发、依赖抖动）时不发任何清理请求，等它落地后由下一次 effect 重新判定：
    // 否则目录刷新把唯一有效候选也判失效时，clear 会抢在单条删除之前发出
    if (removalInFlightRef.current) return
    if (lastOpenResolution.status === 'missing') {
      void clearLastOpenIssueRecord(bridge?.issues)
      setSavedLastOpen(null)
      return
    }
    if (lastOpenResolution.status !== 'ready') return
    // 部分记录已失效：每次只摘一条，请求落地、状态更新后本 effect 自然接力下一条（串行、不重发）。
    // 不采纳 IPC 返回值——删除失败时它可能是 null 或未变的旧列表，会把仍有效的候选一起藏掉；
    // 本地列表总是剔除该条（幂等），磁盘上的残留留给下次启动再清。
    const targetId = lastOpenResolution.missingTargets[0]
    if (!targetId) return
    removalInFlightRef.current = targetId
    void removeLastOpenIssueRecord(targetId, bridge?.issues).then(() => {
      removalInFlightRef.current = null
      setSavedLastOpen((prev) => (prev ? prev.filter((item) => item.targetId !== targetId) : prev))
    })
  }, [savedLastOpen, hasOpenedIssue, lastOpenResolution])

  const lastOpenCandidates = lastOpenResolution.status === 'ready' ? lastOpenResolution.candidates : []
  const showLastIssueRestore = !restoreDismissed && lastOpenResolution.status === 'ready' && lastOpenCandidates.length > 0
  /** 接力前驱等来源记录解析到别的目标后已被取代：从磁盘与降级副本摘除，不再占着最近 N 条的名额 */
  const pruneSupersededRecords = (candidate: { openTargetId: string; sourceTargetIds?: string[] }) => {
    for (const sourceId of candidate.sourceTargetIds ?? []) {
      if (sourceId !== candidate.openTargetId) void removeLastOpenIssueRecord(sourceId, bridge?.issues)
    }
  }
  const restoreLastIssue = (targetId?: string) => {
    if (lastOpenResolution.status !== 'ready') return
    const target = targetId
      ? lastOpenResolution.candidates.find((candidate) => candidate.openTargetId === targetId)
      : lastOpenResolution.candidates[0]
    if (!target) return
    pruneSupersededRecords(target)
    if (lastOpenResolution.candidates.length > 1) {
      // 多条模式：只从本轮候选里摘掉本行（含解析到同一目标的全部来源记录），浮窗保留给其余候选继续逐条恢复
      const removed = new Set(target.sourceTargetIds ?? [target.openTargetId])
      const activeBefore = ui.getState().activeId
      restoreOpenPendingRef.current = true
      setSavedLastOpen((prev) => (prev ? prev.filter((item) => !removed.has(item.targetId)) : prev))
      openTask(target.openTargetId)
      // 同步导航没有改变激活页（如目标就在当前根页签的 dock 内）时没有可豁免的切换，立即回收标记，
      // 免得豁免到之后的一次手动打开
      if (ui.getState().activeId === activeBefore) restoreOpenPendingRef.current = false
    } else {
      setRestoreDismissed(true)
      openTask(target.openTargetId)
    }
  }
  const restoreAllLastIssues = () => {
    if (lastOpenResolution.status !== 'ready') return
    setRestoreDismissed(true)
    // 按打开时间升序（旧→新）依次打开成页签：页签按时间顺序排列，最新一条最后打开并成为激活页——
    // 落盘 effect 随后只给它盖新时间戳，历史顺序保持不变（降序打开会让最旧一条跳到首位）
    for (const candidate of [...lastOpenResolution.candidates].reverse()) {
      pruneSupersededRecords(candidate)
      try {
        openTask(candidate.openTargetId)
      } catch {
        // 单条导航失败不阻断其余候选
      }
    }
  }
  const dismissLastIssueRestore = () => {
    setRestoreDismissed(true)
  }

  return <div className="app" data-view={view} data-platform={platform}>
    <ToastHost /><div className="floating-confirm-stack"><TriageBar /><ConsultConfirmBar /><BorrowConfirmBar />{showLastIssueRestore && <LastIssueRestoreNotice candidates={lastOpenCandidates} onRestore={restoreLastIssue} onRestoreAll={restoreAllLastIssues} onDismiss={dismissLastIssueRestore} />}{showUpdateNotice && availableUpdate && <AppUpdateNotice update={availableUpdate} onLater={dismissUpdateNotice} onViewUpdates={viewUpdatesFromNotice} />}</div><ConfirmHost /><Palette open={paletteOpen} onClose={() => ui.palette.close()} commands={commands} />
    {onboarding.step && settings && <Suspense fallback={null}>
      <OnboardingStage settings={settings} initialStep={onboarding.step} workspaceDir={workspaceDir}
        recentWorkspaces={recentWorkspaces} onSettings={update} onClose={onboarding.close} />
    </Suspense>}
    <QuickCreateModal
      open={quickCreateOpen}
      firstIssue={onboarding.issue}
      preferredLeaderId={settings?.onboarding?.preferredLeaderId}
      onClose={() => ui.quickCreate.close()}
      onCreated={(task) => { void openCreatedTask(task.id) }}
      workspaceDir={workspaceDir}
      recentWorkspaces={recentWorkspaces}
      contextTick={contextTick}
      onPickWorkspace={pickWorkspace}
      onChooseWorkspace={chooseWorkspace}
      onOpenWorkspaces={(tab) => {
        ui.quickCreate.close()
        ui.openWorkspaces(tab)
      }}
    />
    <header className="app-titlebar" aria-label="窗口标题栏">
      <div className={`app-titlebar-brand brand${showTitlebarTabs ? ' is-compact' : ''}`} aria-label="AgentDeck">
        <span className="brand-mark" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor">
            <path d="M1.5 16 8.6 3.6a1.6 1.6 0 0 1 2.8 0L18.5 16h-3.9L10 7.7 5.4 16z" />
            <path d="m8.3 16 1.7-3 1.7 3z" />
          </svg>
        </span>
        {!showTitlebarTabs && <span className="app-titlebar-name">AgentDeck</span>}
      </div>
      <div className={`app-titlebar-center${showTitlebarTabs ? ' has-tabs' : ''}`}>
        {showTitlebarTabs ? (
          <TabBar tabs={rootTabs} {...tabControls} tasks={navigationTasks} activeId={activeId} onSelect={openTask} onClose={(id) => ui.closeTab(id)} onCreate={() => ui.quickCreate.open()} />
        ) : (
          <button
            type="button"
            className="app-titlebar-cmd"
            onClick={() => ui.palette.open()}
            title={isMac ? '搜索任务或跳转（⌘K）' : '搜索任务或跳转（Ctrl+K）'}
            aria-label="搜索任务或跳转"
            aria-keyshortcuts="Control+K Meta+K"
          >
            <Search size={12} aria-hidden="true" />
            <span>搜索任务、Issue 或命令…</span>
            <kbd>{isMac ? <><Command size={10} aria-hidden="true" /> K</> : 'Ctrl+K'}</kbd>
          </button>
        )}
      </div>
      <TaskNoticeCenter tasks={tasks} openTask={openTask} />
      <div className="app-titlebar-drag" aria-hidden="true" />
    </header>
    <div className="app-body">
      <aside className="sidebar rail-sidebar" aria-label="主导航">
        <button className="new-task-btn rail-create-btn" type="button" onClick={goWorkspace} title={isMac ? '新建任务（⌘N）' : '新建任务（Ctrl+N）'} aria-label="新建任务"><Plus size={16} aria-hidden="true" /></button>
        <nav className="nav" aria-label="主导航">
          <button className={view === 'issues' || view === 'detail' ? 'active' : ''} aria-current={view === 'issues' || view === 'detail' ? 'page' : undefined} onClick={navWorkbench} title={rootTabs.length ? '工作台（恢复当前打开的 Issue）' : '工作台 · 新建任务'} aria-label="工作台">
            <ListTodo size={18} aria-hidden="true" />
            {anyRunning && <span className="rail-live-dot" aria-hidden="true" />}
            <span className="nav-label">工作台</span>
          </button>
          <button className={view === 'board' ? 'active' : ''} aria-current={view === 'board' ? 'page' : undefined} onClick={() => nav('board')} title={attentionCount > 0 ? `看板（${attentionCount} 项待关注）` : '看板'} aria-label={attentionCount > 0 ? `看板（${attentionCount} 项待关注）` : '看板'}>
            <Kanban size={18} aria-hidden="true" />
            {attentionCount > 0 && <span className="rail-badge" aria-hidden="true">{attentionCount > 99 ? '99+' : attentionCount}</span>}
            <span className="nav-label">看板</span>
          </button>
          <MissionControl meetings={meetings} tasks={currentPublicList} onOpen={openTask} />
          <div className="rail-divider" aria-hidden="true" />
          <button className={view === 'workspaces' ? 'active' : ''} aria-current={view === 'workspaces' ? 'page' : undefined} onClick={() => ui.openWorkspaces()} title="工作区、开发规则与避坑记忆" aria-label="工作区"><FolderKanban size={17} aria-hidden="true" /><span className="nav-label">工作区</span></button>
          <button className={view === 'git' ? 'active' : ''} aria-current={view === 'git' ? 'page' : undefined} onClick={() => ui.openGit()} title="Git 工作台" aria-label="Git"><GitBranch size={17} aria-hidden="true" /><span className="nav-label">Git</span></button>
          <BrowserRailButton active={view === 'private-browser'} onOpen={() => nav('private-browser')} />
          <button className={view === 'agents' ? 'active' : ''} aria-current={view === 'agents' ? 'page' : undefined} onClick={() => nav('agents')} title="Agent 管理" aria-label="Agent"><Users size={17} aria-hidden="true" /><span className="nav-label">Agent</span></button>
          <button className={view === 'automation' ? 'active' : ''} aria-current={view === 'automation' ? 'page' : undefined} onClick={() => nav('automation')} title="自动化" aria-label="自动化"><AlarmClock size={17} aria-hidden="true" /><span className="nav-label">自动化</span></button>
          <button className={view === 'skills' ? 'active' : ''} aria-current={view === 'skills' ? 'page' : undefined} onClick={() => nav('skills')} title="扩展" aria-label="扩展"><Layers size={17} aria-hidden="true" /><span className="nav-label">扩展</span></button>
          <button className={view === 'subscriptions' ? 'active' : ''} aria-current={view === 'subscriptions' ? 'page' : undefined} onClick={() => nav('subscriptions')} title={usageUrgentCount > 0 ? `订阅（${usageUrgentCount} 个账号余量告急或异常）` : '订阅'} aria-label="订阅"><ShieldCheck size={17} aria-hidden="true" /><span className="nav-label">订阅</span>{usageUrgentCount > 0 && <span className="rail-badge" aria-hidden="true">{usageUrgentCount > 99 ? '99+' : usageUrgentCount}</span>}</button>
          <button className={view === 'usage' ? 'active' : ''} aria-current={view === 'usage' ? 'page' : undefined} onClick={() => nav('usage')} title="用量" aria-label="用量"><Gauge size={17} aria-hidden="true" /><span className="nav-label">用量</span></button>
          <button className={view === 'settings' ? 'active' : ''} aria-current={view === 'settings' ? 'page' : undefined} onClick={() => openSettings(availableUpdate ? 'updates' : undefined)} title={availableUpdate ? `设置（${availableUpdate.staged ? '新版本' : '有新版本'} ${formatUpdateVersion(availableUpdate.targetVersion)}${availableUpdate.staged ? ' 已就绪' : ''}）` : '设置'} aria-label="设置" aria-description={availableUpdate ? `有新版本 ${formatUpdateVersion(availableUpdate.targetVersion)}` : undefined} data-has-update={availableUpdate ? 'true' : undefined}><Settings size={17} aria-hidden="true" />{availableUpdate && <span className="rail-badge rail-badge-update" aria-hidden="true">1</span>}<span className="nav-label">设置</span></button>
        </nav>
        <div className="rail-bottom">
          {widgetSupported && (
            <button
              type="button"
              className={`rail-widget-btn${quotaWidgetOpen ? ' is-active' : ''}`}
              onClick={() => void quotaWidgetToggle()}
              title={quotaWidgetOpen ? '隐藏订阅配额小窗' : '打开订阅配额小窗'}
              aria-label="订阅配额小窗"
              aria-pressed={quotaWidgetOpen}
            >
              <PictureInPicture2 size={16} aria-hidden="true" />
              {usageUrgentCount > 0 && <span className="rail-widget-dot" aria-hidden="true" />}
            </button>
          )}
          <button
            type="button"
            className="rail-theme-btn"
            onClick={() => void update({ theme: effectiveTheme === 'dark' ? 'light' : 'dark' })}
            title={effectiveTheme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
            aria-label="切换深浅主题"
          >
            {effectiveTheme === 'dark' ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
          </button>
          <div className="sidebar-footer" title="本地引擎就绪"><span className="connection-dot" aria-hidden="true" /><span className="nav-label">本地引擎就绪</span></div>
        </div>
      </aside>
      <main className="main">
        {meetingsError && <div className="data-state-banner" role="status"><span>会议目录读取失败，普通任务仍可使用：{meetingsError}</span><button type="button" className="btn" data-meetings-retry onClick={() => void refreshMeetings()}>重试会议目录</button></div>}
        {gitMounted && (
          <div className="gw-keepalive" hidden={view !== 'git'}>
            <Suspense fallback={null}>
              <GitWorkbenchView
                active={view === 'git'}
                onAddWorkspace={chooseWorkspace}
                recentWorkspaces={workspaceDir ? [workspaceDir, ...recentWorkspaces] : recentWorkspaces}
                tasks={tasks}
                onOpenTask={openTask}
              />
            </Suspense>
          </div>
        )}
        {view !== 'git' && <Suspense fallback={null}>{view === 'workspaces' ? <WorkspacesView dir={workspaceDir} recent={recentWorkspaces} tab={workspacesTab} onTab={(tab) => ui.openWorkspaces(tab)} onChoose={chooseWorkspace} onPick={pickWorkspace} onRemoveRecent={removeRecentWorkspace} onChanged={() => setContextTick((t) => t + 1)} /> : view === 'agents' ? <AgentsView /> : view === 'automation' ? <AutomationView workspaceDir={workspaceDir} recentWorkspaces={recentWorkspaces} onOpenTask={openTask} /> : view === 'skills' ? <ExtensionsView /> : view === 'settings' ? <SettingsView onOnboarding={() => onboarding.open()} section={settingsSection} onSection={(section) => ui.openSettings(section)} /> : view === 'subscriptions' ? <SubscriptionsView /> : view === 'usage' ? <UsageView /> : view === 'private-browser' ? <BrowserPage /> : view === 'board' ? <div className="tasks-column"><PageHeader title="看板" icon={<Kanban size={16} />} actions={onboarding.header} />{onboarding.checklist}<BoardView tasks={tasks} onOpen={openInWorkbenchStage} onCreate={() => ui.quickCreate.open()} /></div> : isDetailView ? <div className="tasks-column detail-page">{detailContent}</div> : <IssuesView tasks={navigationEntries} tabs={tabs} onOpen={openTask} onClose={(id) => ui.closeTab(id)} onBrowseAll={() => ui.navigate('board')}><WorkspaceView preferredLeaderId={settings?.onboarding?.preferredLeaderId} onCreated={(task) => openCreatedTask(task.id)} workspaceDir={workspaceDir} recentWorkspaces={recentWorkspaces} contextTick={contextTick} onPickWorkspace={pickWorkspace} onChooseWorkspace={chooseWorkspace} onOpenWorkspaces={(tab) => ui.openWorkspaces(tab)} /></IssuesView>}</Suspense>}
      </main>
    </div>
  </div>
}
