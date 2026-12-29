const STABILITY_MS = 2_000
const SWITCH_MS = 6_000
const GUARDED_SWITCH_MS = 12_000
const CHANGE_WINDOW_MS = 30_000
const GUARDED_CHANGE_COUNT = 4

export class MarkDirector {
  private featuredKey?: string
  private candidate?: { key: string; since: number }
  private lastSwitch = -Infinity
  private changes: number[] = []
  private guarded = false

  update(now: number, wanted: string | undefined, validKeys: ReadonlySet<string>): { featuredKey?: string; nextAt: number } {
    if (this.featuredKey !== undefined && !validKeys.has(this.featuredKey)) this.featuredKey = undefined
    if (now - this.lastSwitch >= CHANGE_WINDOW_MS) {
      this.guarded = false
      this.changes = []
    }
    if (wanted === undefined || !validKeys.has(wanted) || wanted === this.featuredKey) {
      this.candidate = undefined
      return { featuredKey: this.featuredKey, nextAt: Infinity }
    }
    if (this.candidate?.key !== wanted) this.candidate = { key: wanted, since: now }

    const nextAt = Math.max(this.candidate.since + STABILITY_MS, this.lastSwitch + (this.guarded ? GUARDED_SWITCH_MS : SWITCH_MS))
    if (now < nextAt) return { featuredKey: this.featuredKey, nextAt }

    this.featuredKey = wanted
    this.lastSwitch = now
    this.candidate = undefined
    this.changes = this.changes.filter(at => now - at < CHANGE_WINDOW_MS)
    this.changes.push(now)
    if (this.changes.length >= GUARDED_CHANGE_COUNT) this.guarded = true
    return { featuredKey: this.featuredKey, nextAt: Infinity }
  }
}
