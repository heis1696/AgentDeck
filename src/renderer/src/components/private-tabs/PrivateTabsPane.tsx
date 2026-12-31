import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, ExternalLink, PanelRight, PanelRightClose, Plus, RotateCcw, Trash, X } from 'lucide-react'
import type { PrivateProxy } from '../../../../shared/private-browser'
import { PRIVATE_TABS_MAX, type PrivateTab, type PrivateTabCommand, type PrivateTabsSnapshot } from '../../../../shared/private-tabs'
import { confirmDialog } from '../../ui/Confirm'
import { isComposingKey } from '../../ui/interaction-center'
import { describeIpcError } from './ipc-error'
import {
  closeAllPrivateTabs, getPrivateTabsApi, loadPrivateTabs, newPrivateTab, runPrivateTabs, updatePrivateTabs, usePrivateTabs
} from './private-tabs-store'
import { usePrivateWebArea } from './usePrivateWebArea'
import '../../polish/private-tabs.css'

const PROXY_LABEL: Record<PrivateProxy['mode'], string> = { system: '跟随系统代理', direct: '直连', custom: '指定代理' }
const PROXY_MODES: ReadonlyArray<PrivateProxy['mode']> = ['system', 'direct', 'custom']

function tabLabel(tab: PrivateTab): string {
  if (tab.title) return tab.title
  try { return new URL(tab.url).host || '新标签' } catch { return '新标签' }
}

function IconButton({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return <button type="button" className="ptb-ico" title={label} aria-label={label} disabled={disabled} onClick={onClick}>{children}</button>
}

/** 标签条、工具栏和内容区；主窗口侧栏与独立窗口共用 */
export function PrivateTabsPane({ host, resizing = false, onHide, onOpenBrowserPage }: {
  host: PrivateTabsSnapshot['host']
  /** 正在拖动调宽：网页要让开，否则会吃掉鼠标事件 */
  resizing?: boolean
  onHide?: () => void
  /** 独立窗口没有这个页面，不传 */
  onOpenBrowserPage?: () => void
}) {
  const api = getPrivateTabsApi()
  const snapshot = usePrivateTabs((state) => state.snapshot)
  const loadError = usePrivateTabs((state) => state.loadError)
  const actionError = usePrivateTabs((state) => state.actionError)
  const closing = usePrivateTabs((state) => state.closing)
  const focus = usePrivateTabs((state) => state.focus)
  const proxyMode = usePrivateTabs((state) => state.proxyMode)
  const proxyServer = usePrivateTabs((state) => state.proxyServer)

  const viewRef = useRef<HTMLDivElement>(null)
  const urlRef = useRef<HTMLInputElement>(null)
  const proxyRef = useRef<HTMLInputElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const submission = useRef(0)
  /** 用户改过、还没提交成功的网址；null 表示跟随快照 */
  const [draft, setDraft] = useState<string | null>(null)
  const [addressError, setAddressError] = useState<string | null>(null)
  const [proxyError, setProxyError] = useState<string | null>(null)

  const tabs = snapshot?.tabs ?? []
  const active = tabs.find((tab) => tab.id === snapshot?.activeId)
  const activeId = active?.id
  const supported = snapshot?.supported !== false
  const clearing = closing || snapshot?.clearing === true
  const locked = clearing || !snapshot
  const showWeb = Boolean(supported && !clearing && !resizing && snapshot?.host === host && active?.url && !active.error)
  const shot = usePrivateWebArea(api, viewRef, activeId, showWeb)

  // 换标签时放弃没提交的输入，也作废还没返回的提交
  useLayoutEffect(() => {
    submission.current += 1
    setDraft(null)
    setAddressError(null)
    setProxyError(null)
    stripRef.current?.querySelector('[aria-selected="true"]')?.parentElement?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeId])

  useEffect(() => {
    const input = urlRef.current
    if (!focus || !input || input.disabled) return
    updatePrivateTabs({ focus: null })
    if (focus === 'soft' && document.activeElement === input) return
    input.focus()
    input.select()
  }, [focus, activeId, locked])

  const submit = async () => {
    if (!api || !active || locked) return
    const address = (draft ?? active.url).trim()
    const choosable = snapshot.proxyMode === undefined
    const server = proxyServer.trim()
    setAddressError(null)
    setProxyError(null)
    if (choosable && proxyMode === 'custom' && !server) {
      setProxyError('请填写代理地址')
      proxyRef.current?.focus()
      return
    }
    const current = ++submission.current
    try {
      await api.navigate({
        tabId: active.id,
        address,
        ...(choosable ? { proxy: proxyMode === 'custom' ? { mode: 'custom', server } : { mode: proxyMode } } : {})
      })
      if (current !== submission.current) return
      setDraft(null)
      urlRef.current?.blur()
    } catch (cause) {
      if (current !== submission.current) return
      const message = describeIpcError(cause)
      if (choosable && proxyMode === 'custom' && message.includes('代理')) setProxyError(message)
      else setAddressError(message)
    }
  }

  const onUrlKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Enter') {
      event.preventDefault()
      void submit()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      submission.current += 1
      setDraft(null)
      setAddressError(null)
      const input = event.currentTarget
      requestAnimationFrame(() => { if (document.activeElement === input) input.select() })
    }
  }

  const select = (id: string) => { if (id !== activeId) void runPrivateTabs((target) => target.select(id)) }
  const close = (id: string) => { if (!locked) void runPrivateTabs((target) => target.closeTab(id)) }
  const command = (name: PrivateTabCommand) => { if (activeId) void runPrivateTabs((target) => target.command(activeId, name)) }

  const onTabKey = (event: KeyboardEvent, index: number) => {
    if (event.key === 'Delete') { event.preventDefault(); close(tabs[index].id); return }
    const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (index - 1 + tabs.length) % tabs.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1
    if (next < 0 || locked) return
    event.preventDefault()
    stripRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus()
    select(tabs[next].id)
  }

  const closeAll = async () => {
    const pages = tabs.filter((tab) => tab.url).length
    if (pages && !await confirmDialog({
      title: '关闭全部并清除',
      body: `会关闭 ${pages} 个网页，并清除它们的浏览数据。`,
      danger: true,
      confirmText: '关闭并清除'
    })) return
    await closeAllPrivateTabs()
  }

  const content = () => {
    if (!snapshot) {
      return loadError
        ? <Message title="读取失败" text={loadError} action={<button type="button" className="btn" onClick={() => void loadPrivateTabs(host)}>重试</button>} />
        : <p className="ptb-status" role="status">正在读取…</p>
    }
    if (!supported) {
      return <Message title="需要新版安装包" text="当前安装包的浏览器内核过旧，打开网页不安全。更新安装包后即可使用侧栏。"
        action={onOpenBrowserPage && <button type="button" className="btn" onClick={onOpenBrowserPage}>改用无痕浏览器页面</button>} />
    }
    if (clearing) return <p className="ptb-status" role="status" data-ptb-clearing>正在清除</p>
    if (!active) return null
    if (active.error) {
      return <Message title="网页打不开" text={active.error} action={<button type="button" className="btn" onClick={() => command('reload')}>重试</button>} />
    }
    if (active.url) return shot ? <img className="ptb-shot" src={shot} alt="" decoding="sync" data-ptb-shot /> : null
    return <div className="ptb-start" data-ptb-start>
      <h2>无痕侧栏</h2>
      <p className="ptb-hint">网页数据只放在内存里，关闭全部标签后清除。收起侧栏不会清除，下载保存的文件会留在电脑上。</p>
      <div className="ptb-field">
        <span>网络</span>
        {snapshot.proxyMode ? <>
          <strong data-ptb-proxy-locked>{PROXY_LABEL[snapshot.proxyMode]}</strong>
          <p className="ptb-hint">关闭全部标签后可以重选。</p>
        </> : <>
          <div className="ptb-seg" role="radiogroup" aria-label="网络方式">
            {PROXY_MODES.map((mode) => <label key={mode} className={proxyMode === mode ? 'is-on' : ''}>
              <input type="radio" name="ptb-proxy" value={mode} checked={proxyMode === mode}
                onChange={() => { updatePrivateTabs({ proxyMode: mode }); setProxyError(null) }} />
              {PROXY_LABEL[mode]}
            </label>)}
          </div>
          {proxyMode === 'custom' && <>
            <input ref={proxyRef} className="ptb-input" aria-label="代理地址" placeholder="socks5://127.0.0.1:7890"
              autoComplete="off" spellCheck={false} value={proxyServer} aria-invalid={proxyError ? true : undefined}
              onChange={(event) => { updatePrivateTabs({ proxyServer: event.target.value }); setProxyError(null) }} />
            <p className="ptb-hint">支持 http、https、socks5。代理连不上时网页会打不开，不会改走直连。</p>
            {proxyError && <p className="ptb-hint is-err" role="alert" data-ptb-proxy-error>{proxyError}</p>}
          </>}
          <p className="ptb-hint">打开第一个网页后不能再改，关闭全部标签后可以重选。</p>
        </>}
      </div>
      <p className="ptb-hint">对隐私要求高时，请改用独立的浏览器内核。</p>
      {onOpenBrowserPage && <button type="button" className="ptb-link" onClick={onOpenBrowserPage}>打开无痕浏览器页面</button>}
    </div>
  }

  const notice = addressError ?? actionError ?? snapshot?.error
  const full = tabs.length >= PRIVATE_TABS_MAX
  return <>
    {supported && <>
      <div className="ptb-tabs">
        <div className="ptb-strip" role="tablist" aria-label="网页标签" ref={stripRef}
          onWheel={(event) => { if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY }}>
          {tabs.map((tab, index) => {
            const on = tab.id === activeId
            return <div key={tab.id} role="presentation" className={`ptb-tab${on ? ' is-on' : ''}`} data-ptb-tab={tab.id}
              onMouseDown={(event) => { if (event.button === 1) event.preventDefault() }}
              onAuxClick={(event) => { if (event.button === 1) close(tab.id) }}>
              <button type="button" role="tab" aria-selected={on} tabIndex={on || (!activeId && index === 0) ? 0 : -1}
                title={tabLabel(tab)} disabled={locked} onClick={() => select(tab.id)} onKeyDown={(event) => onTabKey(event, index)}>{tabLabel(tab)}</button>
              <IconButton label="关闭标签" disabled={locked} onClick={() => close(tab.id)}><X aria-hidden="true" /></IconButton>
            </div>
          })}
        </div>
        <IconButton label={full ? `最多打开 ${PRIVATE_TABS_MAX} 个标签` : '新标签'} disabled={locked || full} onClick={() => void newPrivateTab()}><Plus aria-hidden="true" /></IconButton>
        {host === 'window'
          ? <IconButton label="收回侧栏" disabled={locked} onClick={() => void runPrivateTabs((target) => target.setHost('panel'))}><PanelRight aria-hidden="true" /></IconButton>
          : <IconButton label="在独立窗口打开" disabled={locked || !tabs.length} onClick={() => void runPrivateTabs((target) => target.setHost('window'))}><ExternalLink aria-hidden="true" /></IconButton>}
        <IconButton label="关闭全部并清除" disabled={locked || (!tabs.length && !snapshot?.error)} onClick={() => void closeAll()}><Trash aria-hidden="true" /></IconButton>
        {onHide && <IconButton label="收起侧栏" onClick={onHide}><PanelRightClose aria-hidden="true" /></IconButton>}
      </div>
      <div className="ptb-bar">
        <IconButton label="后退" disabled={locked || !active?.canGoBack} onClick={() => command('back')}><ChevronLeft aria-hidden="true" /></IconButton>
        <IconButton label="前进" disabled={locked || !active?.canGoForward} onClick={() => command('forward')}><ChevronRight aria-hidden="true" /></IconButton>
        {active?.loading
          ? <IconButton label="停止" disabled={locked} onClick={() => command('stop')}><X aria-hidden="true" /></IconButton>
          : <IconButton label="刷新" disabled={locked || !active?.url} onClick={() => command('reload')}><RotateCcw aria-hidden="true" /></IconButton>}
        <input ref={urlRef} className="ptb-url" aria-label="网址" placeholder="输入网址" autoComplete="off" spellCheck={false}
          disabled={locked || !active} value={draft ?? active?.url ?? ''} aria-invalid={addressError ? true : undefined}
          onChange={(event) => { setDraft(event.target.value); setAddressError(null) }}
          onMouseDown={(event) => {
            // 点进来时全选；不拦默认行为的话，松开鼠标会把选区清掉
            if (event.button !== 0 || document.activeElement === event.currentTarget) return
            event.preventDefault()
            event.currentTarget.focus()
          }}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={onUrlKey} />
        {active?.loading && !clearing && <div className="ptb-load" role="progressbar" aria-label="正在加载" />}
      </div>
      {notice && !clearing && <p className="ptb-note" role="alert" data-ptb-note>{notice}</p>}
    </>}
    <div className="ptb-view" ref={viewRef} data-ptb-view>{content()}</div>
  </>
}

function Message({ title, text, action }: { title: string; text: string; action?: ReactNode }) {
  return <div className="ptb-error" role="alert">
    <strong>{title}</strong>
    <p className="ptb-hint">{text}</p>
    {action}
  </div>
}
