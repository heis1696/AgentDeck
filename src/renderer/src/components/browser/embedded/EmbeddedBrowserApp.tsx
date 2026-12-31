import { useEffect } from 'react'
import { ConfirmHost } from '../../../ui/Confirm'
import { useEdgeTheme } from '../../attention/useEdgeBarData'
import { EmbeddedBrowserPane } from './EmbeddedBrowserPane'
import { getEmbeddedBrowserApi, useEmbeddedBrowserConnection } from './embedded-store'

/** 独立窗口入口（?window=private-tabs） */
export function EmbeddedBrowserApp() {
  useEmbeddedBrowserConnection('window')
  useEdgeTheme()
  useEffect(() => { document.title = '浏览器' }, [])
  return <>
    <main className="ptb is-window" aria-label="浏览器">
      {getEmbeddedBrowserApi() ? <EmbeddedBrowserPane host="window" /> : <p className="ptb-status">重启 AgentDeck 后可用</p>}
    </main>
    <ConfirmHost />
  </>
}
