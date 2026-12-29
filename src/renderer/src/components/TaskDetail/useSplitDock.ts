// 右侧分屏对照：读取当前 dock 桶、响应展开请求，并提供固定到分屏的动作。
import { useCallback, useEffect } from 'react'
import type { ConsultRecord } from '../../../../shared/consult'
import { useInteractionSelector } from '../../hooks/useInteraction'
import { ui } from '../../ui/interaction-center'
import type { MissionTreeNode } from '../task/missionTreeModel'
import type { DrawerTab } from '../task/RightDrawer'

interface SplitDockOptions {
  rootId: string
  dockRootId: string
  consults: ConsultRecord[]
  viewportWidth: number
  /** 右抽屉当前是否停在「分屏对照」页：关闭或切到别的页签时分屏内容不可见 */
  splitDrawerOpen: boolean
  setDrawerTab: (next: DrawerTab | null) => void
  setNarrowTreeCollapsed: (next: boolean) => void
}

export function useSplitDock({ rootId, dockRootId, consults, viewportWidth, splitDrawerOpen, setDrawerTab, setNarrowTreeCollapsed }: SplitDockOptions) {
  const dockBucket = useInteractionSelector((state) => state.docks[dockRootId])
  // 「分屏中」只认右栏真的在显示分屏：抽屉收起后 dock 桶里的分页只是保留，不算正在对照
  const pinnedSplitId = splitDrawerOpen ? (dockBucket?.activeId ?? dockBucket?.items[0]?.id ?? null) : null
  const dockCount = dockBucket?.items.length ?? 0
  // 打开令牌也进签名：同 id 重开（token 递增）同样是一次新的展开请求
  const dockMaxToken = dockBucket?.items.reduce((max, item) => Math.max(max, item.token), 0) ?? 0
  const dockSig = `${dockRootId}:${dockCount}:${dockBucket?.activeId ?? ''}:${dockMaxToken}`

  // dock 被主动写入（点击文件改动徽章、分屏、或 ui.openTask(子单)）时自动展开右侧「分屏对照」；
  // 无 dock 项时抽屉保持默认关闭。只认交互中心的一次性展开请求：切窗口/切视图重挂载时
  // 桶里已有的旧分页不算新请求，用户收起的抽屉不会被自动顶开（bug：收起后切页签又打开）。
  useEffect(() => {
    if (!ui.dock.takeReveal(dockRootId)) return
    if (dockCount === 0) return
    setDrawerTab('split')
    if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
  }, [dockRootId, dockCount, dockSig, viewportWidth])

  const handlePinSplit = useCallback((node: MissionTreeNode) => {
    if (node.kind === 'council' && node.councilId) {
      ui.dock.open(
        { id: `council:${node.councilId}`, kind: 'council', title: node.title, payload: { councilId: node.councilId, taskId: rootId } },
        { rootId: dockRootId }
      )
    } else if (node.kind === 'consult' && node.consultId) {
      const targetConsult = consults.find((c) => c.id === node.consultId)
      ui.dock.open(
        {
          id: `consult:${node.consultId}`,
          kind: 'consult',
          title: targetConsult ? `咨询 · ${targetConsult.targetAgentName}` : node.title,
          payload: { consultId: node.consultId, taskId: targetConsult?.parentTaskId ?? rootId }
        },
        { rootId: dockRootId }
      )
    } else if (node.taskId) {
      ui.dock.open(
        { id: `task:${node.taskId}`, kind: 'task', title: node.title, payload: { taskId: node.taskId } },
        { rootId: dockRootId }
      )
    }
    setDrawerTab('split')
    if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
  }, [consults, dockRootId, rootId, viewportWidth])

  const pinWorkerSplit = useCallback((workerTaskId: string, title: string) => {
    ui.dock.open(
      { id: `task:${workerTaskId}`, kind: 'task', title, payload: { taskId: workerTaskId } },
      { rootId: dockRootId }
    )
    setDrawerTab('split')
    if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
  }, [dockRootId, viewportWidth])

  const pinConsultSplit = useCallback((consultId: string, parentTaskId: string, title: string) => {
    ui.dock.open(
      { id: `consult:${consultId}`, kind: 'consult', title, payload: { consultId, taskId: parentTaskId } },
      { rootId: dockRootId }
    )
    setDrawerTab('split')
    if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
  }, [dockRootId, viewportWidth])

  return { pinnedSplitId, dockCount, handlePinSplit, pinWorkerSplit, pinConsultSplit }
}
