import { findLastReportItemIndex, type DetachedMonitorGroup, type MonitorTimelineGroup, type Turn } from '../../hooks/turnModel'

interface ResponseGroupBounds {
  startIndex: number
  endIndex: number
}

function startsRequest(turns: readonly Turn[], index: number) {
  return index === 0 || turns[index].userText != null
    || turns[index].requestSpanId !== turns[index - 1].requestSpanId
}

// 仅将夹在末条正文与无正文收尾轮之间的独立横幅移到请求末尾。
// 有下一条正文时仍由横幅分隔两组，监测从不并入工作记录或跨过用户输入。
function alignCleanupMonitors(turns: readonly Turn[], byTurn: Map<number, MonitorTimelineGroup[]>) {
  if (!byTurn.size) return
  for (let end = turns.length - 1; end >= 0;) {
    let start = end
    while (!startsRequest(turns, start)) start--
    if (start === end) {
      end--
      continue
    }
    let report = end
    while (report >= start && findLastReportItemIndex(turns[report].items) < 0) report--
    if (report >= start && report < end) {
      const groups: MonitorTimelineGroup[] = []
      for (let i = report; i <= end; i++) {
        const bucket = byTurn.get(i)
        if (!bucket) continue
        groups.push(...bucket)
        byTurn.delete(i)
      }
      if (groups.length) byTurn.set(end, groups)
    }
    end = start - 1
  }
}

export function startsResponse(turns: readonly Turn[], index: number, detached: ReadonlyMap<number, readonly MonitorTimelineGroup[]>) {
  return startsRequest(turns, index) || detached.has(index - 1)
}

export function buildResponseGroups(
  turns: readonly Turn[],
  firstVisible: number,
  postTurnDetached: ReadonlyMap<number, readonly MonitorTimelineGroup[]>
): ResponseGroupBounds[] {
  if (firstVisible >= turns.length) return []
  const groups: ResponseGroupBounds[] = []
  for (let index = firstVisible; index < turns.length; index++) {
    if (index === firstVisible || startsResponse(turns, index, postTurnDetached)) {
      groups.push({ startIndex: index, endIndex: index })
    } else {
      groups[groups.length - 1].endIndex = index
    }
  }
  return groups
}

export function groupDetachedMonitors(turns: readonly Turn[], detachedMonitors?: readonly DetachedMonitorGroup[]) {
  const pre: MonitorTimelineGroup[] = []
  const byTurn = new Map<number, MonitorTimelineGroup[]>()
  const trailing: MonitorTimelineGroup[] = []
  if (detachedMonitors?.length) {
    for (const item of detachedMonitors) {
      if (item.afterTurnIndex < 0) {
        pre.push(item.group)
      } else if (item.afterTurnIndex >= turns.length) {
        trailing.push(item.group)
      } else {
        const bucket = byTurn.get(item.afterTurnIndex)
        if (bucket) bucket.push(item.group)
        else byTurn.set(item.afterTurnIndex, [item.group])
      }
    }
  }
  alignCleanupMonitors(turns, byTurn)
  return { preTurnDetached: pre, postTurnDetached: byTurn, trailingDetached: trailing }
}
