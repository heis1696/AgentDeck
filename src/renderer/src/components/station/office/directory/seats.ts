import { parseStored, readStored, writeStored, type DirectoryStorage } from './storage'

const SEAT_KEY = 'agentdeck.office.seats.v1'
const SEATS_PER_FLOOR = 24

export function assignSeats(ids: readonly string[], storage: DirectoryStorage | undefined) {
  const previous = readStored(storage, SEAT_KEY)
  const parsed = parseStored(previous)
  const seats = new Map<string, number>()
  const positions: Array<string | null> = []
  const residents = new Set(ids)

  // The array index is the permanent address. Vacated addresses can be reused.
  if (Array.isArray(parsed)) {
    parsed.forEach((id: unknown, position) => {
      if (typeof id !== 'string' || !residents.has(id) || seats.has(id)) return
      seats.set(id, position)
      positions[position] = id
    })
  }

  let vacant = 0
  for (const id of ids) {
    if (seats.has(id)) continue
    while (positions[vacant] != null) vacant++
    positions[vacant] = id
    seats.set(id, vacant)
  }

  const next = JSON.stringify(positions)
  if (next !== previous && (previous !== null || positions.length > 0)) writeStored(storage, SEAT_KEY, next)

  return {
    floorCount: Math.max(1, Math.ceil(positions.length / SEATS_PER_FLOOR)),
    people: [...seats].sort((a, b) => a[1] - b[1]).map(([id, position]) => ({
      id,
      floor: Math.floor(position / SEATS_PER_FLOOR),
      slot: position % SEATS_PER_FLOOR
    }))
  }
}
