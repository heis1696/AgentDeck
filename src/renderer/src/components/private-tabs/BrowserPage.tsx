import { lazy, Suspense, useEffect, useState } from 'react'
import { Globe } from 'lucide-react'
import { subscribeAppNavigate } from '../../api'
import { EmptyState } from '../../ui/EmptyState'
import { PrivateTabsPane } from './PrivateTabsPane'
import { enterBrowserPage, getPrivateTabsApi, leaveBrowserPage, usePrivateTabs } from './private-tabs-store'

const PrivateBrowserView = lazy(() => import('../PrivateBrowserView').then((m) => ({ default: m.PrivateBrowserView })))

/** 主窗口的浏览器页：整页就是浏览器；拖出去的标签在各自的窗口里 */
export function BrowserPage() {
  const [kernels, setKernels] = useState(false)
  // 从独立窗口收回时要看到网页，不能停在二级页
  useEffect(() => subscribeAppNavigate((target) => { if (target === 'private-browser') setKernels(false) }), [])
  if (kernels) return <Suspense fallback={null}><PrivateBrowserView onBack={() => setKernels(false)} /></Suspense>
  if (!getPrivateTabsApi()) {
    return <EmptyState icon={Globe} title="重启 AgentDeck 后可用" description="浏览器组件还没有随当前窗口加载，重启 AgentDeck 后即可使用。" />
  }
  return <Browser onOpenKernels={() => setKernels(true)} />
}

function Browser({ onOpenKernels }: { onOpenKernels: () => void }) {
  useEffect(() => {
    enterBrowserPage()
    return leaveBrowserPage
  }, [])
  return <section className="ptb is-page" aria-label="浏览器" data-browser-page>
    <PrivateTabsPane host="panel" onOpenKernels={onOpenKernels} />
  </section>
}

/** 导航栏入口；离开页面后仍有网页开着时带圆点 */
export function BrowserRailButton({ active, onOpen }: { active: boolean; onOpen: () => void }) {
  const pages = usePrivateTabs((state) => state.snapshot?.pages ?? 0)
  const background = !active && pages > 0
  return <button type="button" className={active ? 'active' : ''} aria-current={active ? 'page' : undefined} onClick={onOpen}
    title={background ? `浏览器（${pages} 个网页开着）` : '浏览器'} aria-label="浏览器">
    <Globe size={17} aria-hidden="true" />
    {background && <span className="rail-widget-dot ptb-rail-dot" aria-hidden="true" />}
    <span className="nav-label">浏览器</span>
  </button>
}
