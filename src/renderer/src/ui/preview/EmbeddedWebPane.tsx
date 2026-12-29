import { useState } from 'react'
import type { AgentDeckApi } from '../../../../shared/contracts'
import { ui } from '../interaction-center'
import { PreviewHeader } from './PreviewHeader'
import { WebPreviewPane } from './WebPreviewPane'

export function EmbeddedWebPane({
  url,
  title,
  rootId,
  fullscreen,
  onToggleFullscreen
}: {
  url: string
  title?: string
  /** 独立窗资料回填的原任务根 id（SideDock 按页签 payload.taskId 解析）；缺省时主进程走手动复制兜底 */
  rootId?: string
  fullscreen?: boolean
  onToggleFullscreen?: () => void
}) {
  const [reloadKey, setReloadKey] = useState(0)

  const popout = () => {
    const host = (window as unknown as { agentdeck?: AgentDeckApi }).agentdeck
    if (!host?.openWebPreview) {
      ui.toast.error('网页独立窗口暂不可用，请重启 AgentDeck 后再试')
      return
    }
    void (rootId ? host.openWebPreview(url, rootId) : host.openWebPreview(url)).catch(() => ui.toast.error('无法打开独立网页窗口'))
  }

  const openExternal = () => {
    const host = (window as unknown as { agentdeck?: AgentDeckApi }).agentdeck
    void host?.openPath(url)?.catch(() => ui.toast.error('无法打开外部浏览器'))
  }

  return (
    <section className="workspace-preview" aria-label={`${title || url} 网页预览`}>
      <PreviewHeader
        badge="WEB"
        tone="web"
        pathLabel={url}
        pathTitle={url}
        onRefresh={() => setReloadKey((v) => v + 1)}
        onPopout={popout}
        popoutLabel="在独立网页窗口打开（绕过站点 iframe 限制）"
        onOpenExternal={openExternal}
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
      />
      <WebPreviewPane
        url={url}
        title={title || url}
        reloadKey={reloadKey}
        statusLeft="右侧分屏内嵌网页 · 若目标站点拒绝嵌入可点右上角「独立窗口」"
        statusRight="沙箱隔离"
      />
    </section>
  )
}
