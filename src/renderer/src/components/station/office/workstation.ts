import { Group } from 'three'
import type { CrewStateId } from '../stationModel'
import type { OfficePart, SeatFactory, SeatSpec } from './contract'
import { buildChair } from './workstation-chair'
import { buildDeskAndMonitor } from './workstation-desk'
import { createWorkstationMaterials } from './workstation-geo'
import { buildDeskProps } from './workstation-props'

/**
 * Creates a complete 3D soft-clay miniature workstation (chair, desk, monitor,
 * keyboard, mouse, mug, stationery/decor, status beacon, contact shadows).
 * Owns all per-instance geometries, materials, and textures with zero global cache.
 */
export const createWorkstation: SeatFactory = (seat: SeatSpec): OfficePart => {
  const root = new Group()
  root.name = `workstation-${seat.index}`

  const mats = createWorkstationMaterials(seat.accent)
  const chair = buildChair(seat, mats)
  const deskAndMonitor = buildDeskAndMonitor(seat, mats)
  const props = buildDeskProps(seat, mats)

  root.add(chair.group, deskAndMonitor.group, props.group)

  const pose = (time: number, state: CrewStateId, hovered: boolean): void => {
    const safeTime = Number.isFinite(time) ? time : 0
    chair.updatePose(safeTime, state, hovered)
    deskAndMonitor.updatePose(safeTime, state, hovered)
    props.updatePose(safeTime, state, hovered)
  }

  // Initialize default pose immediately so initial bounds & materials are consistent
  pose(0, 'executing', false)

  return { root, pose }
}
