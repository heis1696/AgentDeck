import type { Group } from 'three'
import type { CrewStateId } from '../stationModel'

/** Office coordinates in metres. +Y up, +Z faces camera. Desk and actor share the seat origin. */
export interface OfficePart {
  root: Group
  /** Absolute animation time (s). No independent timers. Called once even in reduced motion mode. */
  pose(time: number, state: CrewStateId, hovered: boolean): void
}

export interface SeatSpec {
  index: number
  seed: number
  leader: boolean
  accent: number
}

export interface RoomSpec {
  /** Edges x = ±width/2 and z = ±depth/2. Floor surface at y=0. */
  width: number
  depth: number
}

export type SeatFactory = (seat: SeatSpec) => OfficePart
export type RoomFactory = (room: RoomSpec) => OfficePart
