import { Ban, Check, GitCompare, Pause, ShieldCheck, Star, TriangleAlert, X } from 'lucide-react'
import type { PipelineGlyph, PlaybookFavMark, RunStatusIconKind } from './automationModel'

const RUN_STATUS_ICONS = { check: Check, alert: TriangleAlert, x: X, ban: Ban, pause: Pause }
const PIPELINE_ICONS = { gate: GitCompare, ban: Ban, quota: ShieldCheck, pause: Pause }

export function RunStatusIcon({ kind, size = 11 }: { kind?: RunStatusIconKind; size?: number }) {
  if (!kind) return null
  if (kind === 'dot') return <span className="ad-pill-dot" aria-hidden="true" />
  const Icon = RUN_STATUS_ICONS[kind]
  return <Icon size={size} aria-hidden="true" />
}

export function PipelineGlyphIcon({ kind, size = 16 }: { kind: PipelineGlyph; size?: number }) {
  const Icon = PIPELINE_ICONS[kind]
  return <Icon size={size} aria-hidden="true" />
}

export function FavMarkIcon({ mark }: { mark: PlaybookFavMark }) {
  const Icon = mark === 'pinned' ? Star : GitCompare
  return <Icon size={12} aria-hidden="true" />
}
