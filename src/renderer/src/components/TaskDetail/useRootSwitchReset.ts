// 切换根任务时在渲染期结算上一个任务残留的界面状态。
import { useRef, type MutableRefObject } from 'react'
import type { DrawerTab } from '../task/RightDrawer'

interface RootSwitchResetOptions {
  rootId: string
  familyId: string
  renaming: boolean
  setRenaming: (next: boolean) => void
  narrowTreeCollapsed: boolean
  setNarrowTreeCollapsed: (next: boolean) => void
  autoTreeOverridden: boolean
  setAutoTreeOverridden: (next: boolean) => void
  drawerTab: DrawerTab | null
  setDrawerTab: (next: DrawerTab | null) => void
  checkpointsOpen: boolean
  setCheckpointsOpen: (next: boolean) => void
  quickGuideOpen: boolean
  setQuickGuideOpen: (next: boolean) => void
  reportedMeetingRef: MutableRefObject<string | null>
}

export function useRootSwitchReset({
  rootId, familyId, renaming, setRenaming, narrowTreeCollapsed, setNarrowTreeCollapsed,
  autoTreeOverridden, setAutoTreeOverridden,
  drawerTab, setDrawerTab, checkpointsOpen, setCheckpointsOpen, quickGuideOpen, setQuickGuideOpen, reportedMeetingRef
}: RootSwitchResetOptions) {
  // 跨家族时抽屉与临时收起回归默认；同家族切根保留，左树偏好保存在交互中心
  const prevRootRef = useRef(rootId)
  const prevFamilyRef = useRef(familyId)
  if (prevRootRef.current !== rootId) {
    prevRootRef.current = rootId
    reportedMeetingRef.current = null
    if (renaming) setRenaming(false)
    if (checkpointsOpen) setCheckpointsOpen(false)
    if (quickGuideOpen) setQuickGuideOpen(false)
    if (prevFamilyRef.current !== familyId) {
      if (narrowTreeCollapsed) setNarrowTreeCollapsed(false)
      if (autoTreeOverridden) setAutoTreeOverridden(false)
      if (drawerTab !== null) setDrawerTab(null)
    }
  }
  prevFamilyRef.current = familyId
}
