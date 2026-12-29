// 舞台导航：左树开合、节点聚焦、接力胶囊与会议弹窗回报后的跳转。
import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { Meeting } from '../../../../shared/meeting'
import { ui } from '../../ui/interaction-center'
import type { buildRelayChain } from '../task/missionTreeModel'
import type { DrawerTab } from '../task/RightDrawer'

interface StageNavigationOptions {
  rootId: string
  relays: ReturnType<typeof buildRelayChain>
  treeCollapsed: boolean
  baseTreeCollapsed: boolean
  autoTreeCollapsed: boolean
  onOverrideAutoTreeCollapse: () => void
  viewportWidth: number
  setDrawerTab: (next: DrawerTab | null) => void
  setNarrowTreeCollapsed: (next: boolean) => void
  setLineageOpenSeq: Dispatch<SetStateAction<number>>
  setMeetingOpen: (next: boolean) => void
  meetingOpenRef: MutableRefObject<boolean>
  reportedMeetingRef: MutableRefObject<string | null>
}

export function useStageNavigation({
  rootId, relays, treeCollapsed, baseTreeCollapsed, autoTreeCollapsed, onOverrideAutoTreeCollapse,
  viewportWidth, setDrawerTab, setNarrowTreeCollapsed,
  setLineageOpenSeq, setMeetingOpen, meetingOpenRef, reportedMeetingRef
}: StageNavigationOptions) {
  const setRelayTreeOpen = useCallback((open: boolean) => {
    if (relays.length <= 1) {
      ui.setTreeOpen(rootId, open)
      return
    }
    for (const entry of relays) ui.setTreeOpen(entry.task.id, open)
  }, [relays, rootId])

  const handleToggleTree = useCallback(() => {
    // 双侧栏空间协调临时收起左树时，点击左树开关只解除临时收起，不篡改用户已存偏好
    if (autoTreeCollapsed) {
      onOverrideAutoTreeCollapse()
      if (baseTreeCollapsed) setRelayTreeOpen(true)
      return
    }
    const nextOpen = treeCollapsed
    if (nextOpen && viewportWidth <= 960) setDrawerTab(null)
    setNarrowTreeCollapsed(false)
    setRelayTreeOpen(nextOpen)
  }, [autoTreeCollapsed, baseTreeCollapsed, onOverrideAutoTreeCollapse, setDrawerTab, setNarrowTreeCollapsed, setRelayTreeOpen, treeCollapsed, viewportWidth])

  const handleFocusNode = useCallback((nodeId: string) => {
    ui.focusStageNode(rootId, nodeId)
    if (viewportWidth <= 700) setNarrowTreeCollapsed(true)
  }, [rootId, viewportWidth])

  // 顶栏接力胶囊：收起状态下先展开左栏拓扑，并自动展开接力谱系 rail 定位各棒；
  // 若只是双侧栏协调导致的临时收起（用户原偏好已展开），仅解除临时收起，不覆写同家族各棒独立偏好（P2 #2）
  const handleRelayPillClick = useCallback(() => {
    if (autoTreeCollapsed) {
      onOverrideAutoTreeCollapse()
      if (baseTreeCollapsed) setRelayTreeOpen(true)
    } else {
      if (treeCollapsed) setNarrowTreeCollapsed(false)
      if (treeCollapsed || relays.length > 1) setRelayTreeOpen(true)
    }
    setLineageOpenSeq((seq) => seq + 1)
    handleFocusNode(rootId)
  }, [autoTreeCollapsed, baseTreeCollapsed, handleFocusNode, onOverrideAutoTreeCollapse, relays.length, rootId, setNarrowTreeCollapsed, setRelayTreeOpen, treeCollapsed])

  const handleMeetingReport = useCallback((meeting: Meeting | null) => {
    if (!meeting) {
      reportedMeetingRef.current = null
      return
    }
    const prevId = reportedMeetingRef.current
    reportedMeetingRef.current = meeting.id
    if (meetingOpenRef.current && prevId !== meeting.id) {
      setMeetingOpen(false)
      handleFocusNode(`meeting:${meeting.id}`)
    }
  }, [handleFocusNode])

  return { handleToggleTree, handleFocusNode, handleRelayPillClick, handleMeetingReport }
}
