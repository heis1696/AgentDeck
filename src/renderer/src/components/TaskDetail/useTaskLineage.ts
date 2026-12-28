// 任务谱系：阶段接力链（含自动跳到新阶段）与 Fork 父子关系。
import { useEffect, useMemo, useRef } from 'react'
import type { Task } from '../../../../shared/types'
import { isParkedQueued } from '../../labels'
import { ui } from '../../ui/interaction-center'
import { buildRelayChain } from '../task/missionTreeModel'

export function useTaskLineage(rootTask: Task, rootId: string, tasks: Task[], onSelect: (id: string) => void) {
  const relays = useMemo(() => buildRelayChain(rootTask, tasks), [rootTask, tasks])
  const handoffSuccessor = useMemo(
    () => relays.find((entry) => entry.task.continuesFrom === rootId && entry.task.status !== 'cancelled')?.task ?? null,
    [relays, rootId]
  )
  // 当用户停留在当前任务详情页期间实时产出新的阶段接力后继时，自动切到新阶段并提示；
  // 若用户是主动切回历史阶段查阅，仅展示顶部跳转横幅，不强制拉走。
  const observedSuccessorRef = useRef<{ rootId: string; successorId: string | null }>({
    rootId,
    successorId: handoffSuccessor?.id ?? null
  })
  useEffect(() => {
    const prev = observedSuccessorRef.current
    const nextId = handoffSuccessor?.id ?? null
    observedSuccessorRef.current = { rootId, successorId: nextId }
    if (prev.rootId !== rootId) return
    if (!prev.successorId && handoffSuccessor && !handoffSuccessor.transfer) {
      ui.toast.success(
        isParkedQueued(handoffSuccessor)
          ? '阶段接力已备好（等你启动），已切换到下一阶段'
          : '阶段接力已创建，已自动切换到下一阶段'
      )
      onSelect(handoffSuccessor.id)
    }
  }, [handoffSuccessor, onSelect, rootId])
  const forkParent = useMemo(
    () => (rootTask.forkedFromTaskId ? tasks.find((t) => t.id === rootTask.forkedFromTaskId) ?? null : null),
    [rootTask.forkedFromTaskId, tasks]
  )
  const forkedChildren = useMemo(
    () => tasks.filter((t) => t.forkedFromTaskId === rootId),
    [rootId, tasks]
  )

  // 接力链定位：activeRelayIndex = 当前根任务在链中的棒次；顶栏胶囊仅多棒时显示，
  // 链尾收官横幅仅「最后一棒 + 根任务已完结 + 非选项栏等待中」时显示（未申报收官也以兜底态呈现）。
  const activeRelayIndex = useMemo(() => relays.findIndex((entry) => entry.task.id === rootId), [relays, rootId])
  const relayStage = Math.max(activeRelayIndex + 1, 1)
  const isLastRelay = relays.length > 0 && activeRelayIndex === relays.length - 1

  return { relays, handoffSuccessor, forkParent, forkedChildren, relayStage, isLastRelay }
}
