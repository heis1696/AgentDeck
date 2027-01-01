import React from 'react'
import { createRoot } from 'react-dom/client'
import { EdgeBarApp } from './components/attention/EdgeBarApp'
import { EmbeddedBrowserApp } from './components/browser/embedded/EmbeddedBrowserApp'
import { QuotaWidgetApp } from './components/usage/QuotaWidgetApp'
import { bridge } from './api'
import { dismissSplash } from './splash'
import { setSharedPathKeyPlatform } from '../../shared/path-key'
import './styles.css'
import './tokens.css'
import './skins.css'
import './polish/foundation.css'
import './polish/page-shell.css'
import './polish/issue-home.css'
import './polish/board.css'
import './polish/detail.css'
import './polish/usage.css'
import './polish/subscriptions.css'
import './polish/team.css'
import './polish/agent-studio.css'
import './polish/agent-groups.css'
import './polish/dock.css'
import './polish/operations.css'
import './polish/confirm.css'
import './polish/triage-bar.css'
import './polish/consult-bar.css'
import './polish/borrow-bar.css'
import './polish/consult.css'
import './polish/council.css'
import './polish/workbench.css'
import './polish/last-issue-restore.css'
import './polish/family-relay.css'
import './polish/quota-widget.css'
import './polish/chat-render.css'
import './polish/context-monitor.css'
import './polish/runtime-status.css'
import './polish/git-workbench.css'
import './polish/automation-deck.css'
import './polish/capability-hub.css'
import './polish/chat-stream.css'
import './polish/chat-tools.css'
import './polish/chat-actions.css'
import './polish/chat-composer.css'
import './polish/chat-preview.css'
import './polish/dispatch-fact.css'
import './polish/git-changes.css'
import './polish/git-history.css'
import './polish/git-repositories.css'
import './polish/git-restack.css'
import './polish/git-history-search.css'
import './polish/git-worktrees.css'
import './polish/git-error-hints.css'
import './polish/settings-refresh.css'
import './components/memory-budget.css'
import './polish/workspace-sections.css'
import './polish/creation-motion.css'
import './polish/skin-effects.css'
import './polish/refine.css'

// 渲染页没有 process：平台语义（sharedPathKey 的 win32 折叠/posix 精确分支）只能
// 用 preload 白名单注入的字面量，必须在首次渲染前落位
setSharedPathKeyPlatform(bridge?.platform)

// 订阅配额悬浮小窗（?window=quota-widget）：独立渲染树，绝不挂载主应用 <App />——
// 避免拉任务目录、订阅桌面告警通知（桌面通知由主窗统一发）。index.html 的同步内联
// 脚本已先行摘除开机动画层（小窗永不播放开机视频），这里 dismissSplash 兜底幂等。
const windowKind = new URLSearchParams(window.location.search).get('window')
const host = document.getElementById('root')!
if (windowKind === 'edge-bar') {
  dismissSplash()
  createRoot(host).render(<React.StrictMode><EdgeBarApp /></React.StrictMode>)
} else if (windowKind === 'private-tabs') {
  dismissSplash()
  createRoot(host).render(<React.StrictMode><EmbeddedBrowserApp /></React.StrictMode>)
} else if (windowKind === 'quota-widget') {
  dismissSplash()
  createRoot(host).render(
    <React.StrictMode>
      <QuotaWidgetApp />
    </React.StrictMode>
  )
}

// Keep the main App import synchronous. Older shells can still open widgets via index.html.
export function mountDesktop(App: React.ComponentType) {
  if (windowKind === 'edge-bar' || windowKind === 'quota-widget' || windowKind === 'private-tabs') return
  createRoot(host).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  )

  // 开机动画兜底：数据就绪的快路径在 App（tasksReady 即淡出），但 React 树若在
  // 装载期崩溃（effect 不执行，splash 会永远盖住空页面），这里在 bundle 顶层
  // 保底收场——动画最长多停留 10 秒，不把故障界面挡死
  window.setTimeout(dismissSplash, 10_000)
}
