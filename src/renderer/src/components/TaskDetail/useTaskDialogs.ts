// 弹窗开合状态（Fork / 转接 / 目标 / 会议 / 打断）以及会议上报用到的 ref。
import { useCallback, useRef, useState } from 'react'

export function useTaskDialogs() {
  const [forkOpen, setForkOpen] = useState(false)
  const [transferOpen, setTransferOpen] = useState(false)
  const [goalCreateOpen, setGoalCreateOpen] = useState(false)
  const [meetingOpen, setMeetingOpen] = useState(false)
  const [interruptOpen, setInterruptOpen] = useState(false)
  const [interruptBusy, setInterruptBusy] = useState(false)

  const reportedMeetingRef = useRef<string | null>(null)
  const meetingOpenRef = useRef(false)
  meetingOpenRef.current = meetingOpen

  const onOpenGoalCreate = useCallback(() => setGoalCreateOpen(true), [])
  const onOpenMeetingModal = useCallback(() => setMeetingOpen(true), [])
  const onOpenForkModal = useCallback(() => setForkOpen(true), [])

  return {
    forkOpen, setForkOpen, transferOpen, setTransferOpen, goalCreateOpen, setGoalCreateOpen,
    meetingOpen, setMeetingOpen, interruptOpen, setInterruptOpen, interruptBusy, setInterruptBusy,
    reportedMeetingRef, meetingOpenRef, onOpenGoalCreate, onOpenMeetingModal, onOpenForkModal
  }
}
