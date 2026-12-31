import { lazy, Suspense, useEffect, useState } from 'react'
import { Globe } from 'lucide-react'
import { subscribeAppNavigate } from '../../api'
import { EmptyState } from '../../ui/EmptyState'
import { EmbeddedBrowserPane } from './embedded/EmbeddedBrowserPane'
import { enterBrowserPage, getEmbeddedBrowserApi, leaveBrowserPage, useEmbeddedBrowser } from './embedded/embedded-store'

import type { ExternalPanel } from './external/ExternalBrowserView'

const ExternalBrowserView = lazy(() => import('./external/ExternalBrowserView').then((m) => ({ default: m.ExternalBrowserView })))

/** 主窗口的浏览器页：整页就是浏览器；拖出去的标签在各自的窗口里 */
export function BrowserPage() {
  const [panel, setPanel] = useState<ExternalPanel | null>(null)
  // 从独立窗口收回时要看到网页，不能停在二级页
  useEffect(() => subscribeAppNavigate((target) => { if (target === 'private-browser') setPanel(null) }), [])
  if (panel) return <Suspense fallback={null}><ExternalBrowserView initialPanel={panel} onBack={() => setPanel(null)} /></Suspense>
  if (!getEmbeddedBrowserApi()) {
    return <EmptyState icon={Globe} title="重启 AgentDeck 后可用" description="浏览器组件还没有随当前窗口加载，重启 AgentDeck 后即可使用。" />
  }
  return <Browser onOpenExternal={setPanel} />
}

function Browser({ onOpenExternal }: { onOpenExternal: (panel: ExternalPanel) => void }) {
  useEffect(() => {
    enterBrowserPage()
    return leaveBrowserPage
  }, [])
  return <section className="ptb is-page" aria-label="浏览器" data-browser-page>
    <EmbeddedBrowserPane host="panel" onOpenExternal={onOpenExternal} />
  </section>
}

/** 导航栏入口；离开页面后仍有网页开着时带圆点 */
export function BrowserRailButton({ active, onOpen }: { active: boolean; onOpen: () => void }) {
  const pages = useEmbeddedBrowser((state) => state.snapshot?.pages ?? 0)
  const background = !active && pages > 0
  return <button type="button" className={active ? 'active' : ''} aria-current={active ? 'page' : undefined} onClick={onOpen}
    title={background ? `浏览器（${pages} 个网页开着）` : '浏览器'} aria-label="浏览器">
    <Globe size={17} aria-hidden="true" />
    {background && <span className="rail-widget-dot ptb-rail-dot" aria-hidden="true" />}
    <span className="nav-label">浏览器</span>
  </button>
}
