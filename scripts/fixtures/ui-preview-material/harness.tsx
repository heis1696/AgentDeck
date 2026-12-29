/**
 * 预览资料回填专项夹具：真实 hook / 真实组件（无 App 全量导航），断言在 smoke-ui-preview-material.mjs。
 *
 * import 顺序即执行顺序：bridge 必须最先执行——api.ts 的 bridge 常量在模块初始化时读 window.agentdeck。
 */
import './bridge'
import { createElement, type ReactNode } from 'react'
import { useWebPreviewMaterial } from '../../../src/renderer/src/hooks/useWebPreviewMaterial'

export { act } from 'react'
export { createRoot } from 'react-dom/client'
export { ui } from '../../../src/renderer/src/ui/interaction-center'
export { useWebPreviewMaterial }
export { patchTaskDraft, resetTaskDrafts, taskDraftSlot } from '../../../src/renderer/src/hooks/taskDrafts'
export { ChatLink, ChatResources } from '../../../src/renderer/src/components/ChatResources'
export { WorkspacePreview } from '../../../src/renderer/src/ui/WorkspacePreview'
export { SideDock } from '../../../src/renderer/src/ui/SideDock'
export { ToastHost } from '../../../src/renderer/src/ui/Toasts'
export { emitWebPreviewMaterial, getPreviewMaterialBridge } from './bridge'

/** 挂载真实 useWebPreviewMaterial（单订阅），外壳可携带场景组件 */
export function MaterialHost({ children }: { children?: ReactNode }) {
  useWebPreviewMaterial()
  return <div data-material-host="true">{children}</div>
}

export const h = createElement
