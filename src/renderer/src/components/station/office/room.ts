// 微缩办公室壳体入口：装配地台/地板/墙窗/天空城市与装饰件，pose 以绝对时间驱动全部环境动效。
// 工位区留空（家具只贴左右缘 0.98m / 后墙前 0.85m），不做人物与工位；卸载由领队遍历全树 dispose。

import { Group } from 'three'
import type { CrewStateId } from '../stationModel'
import type { OfficePart, RoomFactory, RoomSpec } from './contract'
import { buildShell } from './room-build'
import { buildProps } from './room-props'

export const createRoom: RoomFactory = (room: RoomSpec): OfficePart => {
  const root = new Group()
  root.name = 'office-room'
  const shell = buildShell(room.width, room.depth)
  const props = buildProps(shell.info)
  root.add(shell.group, props.group)

  let hover = 0
  let last = -1
  return {
    root,
    pose(time: number, state: CrewStateId, hovered: boolean): void {
      void state // 房间氛围与九态无关，仅保留签名
      const dt = last < 0 ? 0 : Math.min(0.1, Math.max(0, time - last))
      last = time
      // hover 平滑加码环境动效幅度（蒸汽/摇曳/风扇），无状态突变
      hover += ((hovered ? 1 : 0) - hover) * Math.min(1, dt * 7)
      const sway = 1 + hover * 0.9
      shell.cloudGroup.position.x = Math.sin(time * 0.045) * 0.55
      shell.cloudGroup.position.y = Math.cos(time * 0.03) * 0.1
      props.tick(time, sway)
    }
  }
}
