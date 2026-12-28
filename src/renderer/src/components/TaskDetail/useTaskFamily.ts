// 由当前任务推导根任务、Issue、分屏归属与家族身份。
import { useMemo } from 'react'
import type { Task } from '../../../../shared/types'
import { buildTaskLookup, collectFamilyTaskIds, resolveFamilyId } from '../../../../shared/family'
import { ui } from '../../ui/interaction-center'
import { walkToRootTask } from './helpers'

export function useTaskFamily(task: Task, tasks: Task[]) {
  const rootTask = useMemo(() => walkToRootTask(task, tasks), [task, tasks])
  const rootId = rootTask.id
  const issueId = rootTask.issueId ?? `iss_${rootId}`
  const dockRootId = ui.rootTaskId(rootId)

  // 统一家族身份（familyId）：接力/转接/多层委派/脑内会议同源（src/shared/family.ts）；
  // 家族任务 id 列表用于同步深层嵌套脑内会议——collectFamilyTaskIds 覆盖跨接力链节点，
  // 比旧手写 parentTaskId BFS 多覆盖接力前棒上的深层节点。
  const familyId = useMemo(() => resolveFamilyId(rootTask, buildTaskLookup(tasks)), [rootTask, tasks])
  const familyIds = useMemo(() => collectFamilyTaskIds(rootTask, tasks), [rootTask, tasks])
  const familyKey = familyIds.join(',')
  return { rootTask, rootId, issueId, dockRootId, familyId, familyKey }
}
