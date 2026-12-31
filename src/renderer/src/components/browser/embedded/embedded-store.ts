// 浏览器的界面状态。只放在内存里：网址、标题和代理地址都不得写入持久化存储。
// 标签与会话以主进程快照为准。
import { useEffect, useSyncExternalStore } from 'react'
import type { ExternalProxy } from '../../../../../shared/browser/external'
import { EMBEDDED_BROWSER_TABS_MAX, type EmbeddedBrowserApi, type EmbeddedBrowserSnapshot } from '../../../../../shared/browser/embedded'
import { bridge } from '../../../api'
import { ui } from '../../../ui/interaction-center'
import { describeIpcError } from '../ipc-error'

export interface EmbeddedBrowserState {
  snapshot: EmbeddedBrowserSnapshot | null
  loadError: string | null
  /** 主窗口正停在浏览器页 */
  open: boolean
  proxyMode: ExternalProxy['mode']
  proxyServer: string
  /** 新建、切换、关闭等操作的失败说明 */
  actionError: string | null
  /** 已请求「关闭全部并清除」，还没返回 */
  closing: boolean
  /** 待执行的地址栏聚焦：event 来自主进程，一定全选；soft 不打断已在输入的内容 */
  focus: 'soft' | 'event' | null
}

const INITIAL: EmbeddedBrowserState = {
  snapshot: null, loadError: null, open: false, proxyMode: 'system', proxyServer: '',
  actionError: null, closing: false, focus: null
}

let state = INITIAL
const listeners = new Set<() => void>()
/** 浏览器页需要一个空白标签，等快照满足条件时兑现一次 */
let wantTab = false
/** 自动建标签的请求还没反映到快照里；StrictMode 重复挂载时靠它不多建 */
let creating = false
/** 上次清空以来建立过会话，决定要不要提示「已清除」 */
let hadSession = false
let closeRequested = false
let connections = 0
let disconnect: (() => void) | null = null

export const getEmbeddedBrowserApi = (): EmbeddedBrowserApi | undefined => {
  const api = bridge?.privateTabs
  return typeof api?.getState === 'function' ? api : undefined
}

export function updateEmbeddedBrowser(patch: Partial<EmbeddedBrowserState>): void {
  state = { ...state, ...patch }
  for (const listener of [...listeners]) listener()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** selector 必须返回原始值或状态里已有的引用 */
export function useEmbeddedBrowser<T>(selector: (current: EmbeddedBrowserState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state))
}

function applySnapshot(next: EmbeddedBrowserSnapshot, role: EmbeddedBrowserSnapshot['host']): void {
  const prev = state.snapshot
  // 迟到的 getState 和乱序推送一律丢弃
  if (prev && next.revision <= prev.revision) return
  const patch: Partial<EmbeddedBrowserState> = { snapshot: next, loadError: null }
  if (next.proxyMode || next.clearing) hadSession = true

  if (role === 'panel') {
    // 标签被拖走、关掉或清除后，停在浏览器页就补一个空白标签
    if (state.open && prev && (prev.clearing || prev.tabs.length > 0) && !next.tabs.length) wantTab = true
    const dirty = prev && (prev.clearing || prev.proxyMode || prev.total > 0 || (prev.error && !next.error))
    if (dirty && !next.clearing && !next.total && !next.proxyMode) {
      if (next.error) {
        // 停在浏览器页时错误就地显示，否则只能用通知
        if (!state.open) ui.toast.error(next.error)
      } else {
        if (hadSession || closeRequested) ui.toast.success('浏览数据已清除')
        Object.assign(patch, { proxyMode: 'system', proxyServer: '', actionError: null })
        hadSession = false
      }
      closeRequested = false
    }
  }
  updateEmbeddedBrowser(patch)
  if (role === 'panel') ensureTab()
}

function ensureTab(): void {
  const { snapshot, open } = state
  if (!wantTab || creating || !open || !snapshot || snapshot.host !== 'panel' || snapshot.clearing) return
  const needed = snapshot.supported && !snapshot.tabs.length
  // 标签已满：保留请求，等别的窗口关掉标签后再补
  if (needed && snapshot.total >= EMBEDDED_BROWSER_TABS_MAX) return
  wantTab = false
  if (!needed) return
  creating = true
  // 快照推送有合并延迟，主动取一次，确认新标签已经可见再放行
  void newEmbeddedBrowserTab(true).then(() => loadEmbeddedBrowser('panel')).finally(() => { creating = false; ensureTab() })
}

export async function loadEmbeddedBrowser(role: EmbeddedBrowserSnapshot['host']): Promise<void> {
  const api = getEmbeddedBrowserApi()
  if (!api) return
  const connection = disconnect
  try {
    const next = await api.getState()
    if (connection === disconnect && disconnect) applySnapshot(next, role)
  } catch (cause) {
    if (connection === disconnect && disconnect && !state.snapshot) updateEmbeddedBrowser({ loadError: describeIpcError(cause) })
  }
}

/** 每个窗口的根组件挂一次；卸载后状态全部丢弃 */
export function useEmbeddedBrowserConnection(role: EmbeddedBrowserSnapshot['host']): void {
  useEffect(() => {
    const api = getEmbeddedBrowserApi()
    if (!api) return
    if (connections++ === 0) {
      const offs = [
        api.onUpdated((next) => applySnapshot(next, role)),
        api.onFocusAddress(() => updateEmbeddedBrowser({ focus: 'event' }))
      ]
      disconnect = () => { for (const off of offs) off() }
      void loadEmbeddedBrowser(role)
    }
    return () => {
      if (--connections > 0) return
      disconnect?.()
      disconnect = null
      wantTab = hadSession = closeRequested = false
      updateEmbeddedBrowser(INITIAL)
    }
  }, [role])
}

/** 执行一次操作；失败说明显示在工具栏下方 */
export async function runEmbeddedBrowser(action: (api: EmbeddedBrowserApi) => Promise<unknown>): Promise<boolean> {
  const api = getEmbeddedBrowserApi()
  if (!api) return false
  if (state.actionError) updateEmbeddedBrowser({ actionError: null })
  try {
    await action(api)
    return true
  } catch (cause) {
    updateEmbeddedBrowser({ actionError: describeIpcError(cause) })
    return false
  }
}

export async function newEmbeddedBrowserTab(auto = false): Promise<void> {
  if (await runEmbeddedBrowser((api) => api.newTab(auto)) && !state.focus) updateEmbeddedBrowser({ focus: 'soft' })
}

export async function closeAllEmbeddedBrowser(): Promise<void> {
  if (state.closing) return
  closeRequested = true
  updateEmbeddedBrowser({ closing: true })
  if (!await runEmbeddedBrowser((api) => api.closeAll())) closeRequested = false
  updateEmbeddedBrowser({ closing: false })
}

/** 进入浏览器页：没有标签时补一个空白标签 */
export function enterBrowserPage(): void {
  wantTab = true
  updateEmbeddedBrowser({ open: true })
  if (!state.snapshot) void loadEmbeddedBrowser('panel')
  ensureTab()
}

/** 离开浏览器页：网页留在后台，不清除 */
export function leaveBrowserPage(): void {
  wantTab = false
  updateEmbeddedBrowser({ open: false, focus: null, actionError: null })
}
