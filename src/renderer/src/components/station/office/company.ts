import type { Group } from 'three'
import type { AgentInfo } from '../../../../../shared/contracts'
import type { Meeting } from '../../../../../shared/meeting'
import type { Task } from '../../../../../shared/types'
import type { CrewStateId } from '../stationModel'
import type { SeatSpec } from './contract'

export interface AvatarLook {
  head: string
  hair: string
  torso: string
  forearm: string
  accessories: string[]
  palette: { skin: string; hair: string; cloth: string; pants: string }
}
export type Activity = 'desk' | 'idle' | 'meeting' | 'coffee' | 'chat' | 'walk' | 'handoff'
export interface Avatar {
  root: Group
  pose(time: number, state: CrewStateId, hovered: boolean, activity: Activity): void
  setLook(look: AvatarLook): void
  dispose(): void
}
export interface AvatarLibrary {
  create(seat: SeatSpec, look: AvatarLook): Avatar
  dispose(): void
}

export interface Resident {
  id: string // stable Agent ID, missing agents may use a synthetic key
  name: string
  leader: boolean
  department: string // display name
  slot: number // permanent zero-based seat number on this floor
  floor: number // zero-based
  tasks: Task[] // public tasks, ranked, primary first
  meetingId?: string // real Meeting.id; navigate via meetingRootId
  state: CrewStateId // animation state, idle staff must be labelled by activity
  label: string
  activity: 'desk' | 'idle' | 'meeting'
}
export interface Directory {
  people: Resident[]
  floorCount: number
}
export type RosterBuilder = (agents: readonly AgentInfo[], tasks: readonly Task[], meetings: readonly Meeting[],
  storage?: Pick<Storage, 'getItem' | 'setItem'>) => Directory

export type FloorMember = Pick<Resident, 'id' | 'slot' | 'department' | 'leader' | 'activity' | 'state' | 'meetingId'>
export interface Spot { x: number; z: number; yaw: number }
export interface OfficeFloor {
  width: number
  depth: number
  root: Group // common areas and decor ONLY. Building shell, desks, avatars supplied separately
  desks: Spot[] // same order as input members
  /** Compute actor transforms in room space. walkTime in seconds, used for footfalls. */
  step(time: number, members: readonly FloorMember[], snap: boolean): readonly (Spot & { activity: Activity; walkTime: number })[]
}
export type FloorFactory = (members: readonly FloorMember[]) => OfficeFloor

export interface EditSession {
  id: string
  name: string
  saved: AvatarLook
  look: AvatarLook
}

export interface OutfitProps {
  name: string
  look: AvatarLook
  onPreview(look: AvatarLook): void
  onSave(look: AvatarLook): void
  onCancel(): void
}
