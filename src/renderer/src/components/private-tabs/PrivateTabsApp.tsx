import { useEffect } from 'react'
import { ConfirmHost } from '../../ui/Confirm'
import { useEdgeTheme } from '../attention/useEdgeBarData'
import { PrivateTabsPane } from './PrivateTabsPane'
import { getPrivateTabsApi, usePrivateTabsConnection } from './private-tabs-store'

/** 独立窗口入口（?window=private-tabs） */
export function PrivateTabsApp() {
  usePrivateTabsConnection('window')
  useEdgeTheme()
  useEffect(() => { document.title = '无痕侧栏' }, [])
  return <>
    <main className="ptb is-window" aria-label="无痕侧栏">
      {getPrivateTabsApi() ? <PrivateTabsPane host="window" /> : <p className="ptb-status">重启 AgentDeck 后可用</p>}
    </main>
    <ConfirmHost />
  </>
}
