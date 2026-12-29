// 派单泳道 smoke 夹具（scripts/smoke-dispatch-timeline.mjs 专用，纯离线假数据）。
// 时间戳全部基于固定基准 T0，与真实时钟解耦；「进行中」分段终点用 renderNow 注入值断言。
import type { Task } from '../../../../src/shared/types'

/** 固定时间基准（ms），全部夹具时戳相对它偏移 */
export const T0 = 1_700_000_000_000
const s = (n: number) => T0 + n * 1000

let seq = 0

export function makeTask(overrides: Partial<Task> & { id: string }): Task {
  seq += 1
  return {
    title: `任务 ${seq}`,
    prompt: '做事',
    workdir: '',
    backend: 'zcode',
    status: 'done',
    createdAt: T0,
    eventCount: 0,
    ...overrides
  }
}

/** 全闭时间窗场景（确定性断言百分比/刻度）：领队 + 2 名队员，全部完成且交付。
 *  领队故意带 delegateDeliveredAt：父行不得画等待、不得延长窗口。 */
export function closedFamily(): Task[] {
  return [
    makeTask({
      id: 'dt_root',
      title: '领队 · 接口集成',
      status: 'done',
      createdAt: s(0),
      startedAt: s(5),
      endedAt: s(130),
      // 父单数据里出现交付时间也不得虚构等待段
      delegateDeliveredAt: s(140)
    }),
    makeTask({
      id: 'dt_w1',
      title: '疾风码手 · 补齐测试',
      parentTaskId: 'dt_root',
      workerIndex: 1,
      status: 'done',
      createdAt: s(10),
      startedAt: s(20),
      endedAt: s(80),
      delegateDeliveredAt: s(95),
      usage: { inputTokens: 3000, outputTokens: 400, totalTokens: 3400, costUsd: 0.1234, costReported: true }
    }),
    makeTask({
      id: 'dt_w2',
      title: '审码判官 · 权限核对',
      parentTaskId: 'dt_root',
      workerIndex: 2,
      status: 'done',
      createdAt: s(20),
      startedAt: s(50),
      endedAt: s(110),
      delegateDeliveredAt: s(120),
      // 合法零：tokens 全 0 且无费用回报
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 }
    })
  ]
}

/** 混合状态场景：区分未启动/活动/待交付/失败/取消/时序异常与用量未知。 */
export function mixedFamily(): Task[] {
  return [
    makeTask({ id: 'mx_root', title: '领队 · 进行中', status: 'running', createdAt: s(0), startedAt: s(0) }),
    makeTask({ id: 'mx_pending', title: '排队中队员', parentTaskId: 'mx_root', workerIndex: 1, status: 'queued', createdAt: s(1) }),
    makeTask({
      id: 'mx_awaiting',
      title: '待交付队员',
      parentTaskId: 'mx_root',
      workerIndex: 2,
      status: 'done',
      createdAt: s(2),
      startedAt: s(3),
      endedAt: s(200)
    }),
    makeTask({
      id: 'mx_failed',
      title: '失败队员',
      parentTaskId: 'mx_root',
      workerIndex: 3,
      status: 'failed',
      createdAt: s(2),
      startedAt: s(4),
      endedAt: s(40),
      error: 'boom'
    }),
    makeTask({
      id: 'mx_cancelled',
      title: '取消队员',
      parentTaskId: 'mx_root',
      workerIndex: 4,
      status: 'cancelled',
      createdAt: s(3),
      startedAt: s(5),
      endedAt: s(30)
    }),
    makeTask({
      id: 'mx_inconsistent',
      title: '时序异常队员',
      parentTaskId: 'mx_root',
      workerIndex: 5,
      status: 'done',
      createdAt: s(2),
      startedAt: s(100),
      endedAt: s(50)
    }),
    makeTask({
      id: 'mx_unknown_usage',
      title: '无用量队员',
      parentTaskId: 'mx_root',
      workerIndex: 6,
      status: 'done',
      createdAt: s(4),
      startedAt: s(6),
      endedAt: s(36),
      delegateDeliveredAt: s(38)
    })
  ]
}

/** 懒读事件场景：单队员 + 追问后新轮次变体工厂。 */
export function singleChildFamily(child: Partial<Task> & { id: string }): Task[] {
  return [
    makeTask({ id: 'lr_root', title: '领队 · 泳道', status: 'done', createdAt: s(0), startedAt: s(0), endedAt: s(60) }),
    makeTask({
      title: '队员 · 跑测试',
      parentTaskId: 'lr_root',
      workerIndex: 1,
      status: 'done',
      createdAt: s(5),
      startedAt: s(10),
      endedAt: s(40),
      delegateDeliveredAt: s(50),
      eventCount: 3,
      ...child
    })
  ]
}

export const emptyFamily = (): Task[] => [
  makeTask({ id: 'ep_root', title: '独行任务', status: 'done', createdAt: s(0), startedAt: s(1), endedAt: s(9) })
]

/** 事件样例（懒读返回值）：status→text→final，时间可核对 */
export function childEvents(startedAt: number): Array<{ seq: number; ts: number; kind: string }> {
  return [
    { seq: 1, ts: startedAt + 1000, kind: 'status' },
    { seq: 2, ts: startedAt + 5000, kind: 'text' },
    { seq: 3, ts: startedAt + 9000, kind: 'final' }
  ]
}
