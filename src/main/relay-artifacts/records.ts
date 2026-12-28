import { createHash } from 'node:crypto'
import type { TaskEvent } from '../../shared/types'

export const MAX_ARTIFACT_EVENTS = 64
export interface RelayIndexedArtifact {
  seq: number
  ts: number
  runId?: string
  digest: string
  report?: string
  imagePaths?: string[]
}

export function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

export function isIndexedArtifact(value: unknown, lastSeq: number): boolean {
  const { seq, ts, runId, digest, report, imagePaths } = fields(value)
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0 && seq <= lastSeq
    && typeof ts === 'number' && Number.isFinite(ts) && ts >= 0
    && (runId === undefined || (typeof runId === 'string' && !!runId.trim())) && isDigest(digest)
    && (report === undefined || (typeof report === 'string' && report.length <= 320))
    && (imagePaths === undefined || (Array.isArray(imagePaths) && imagePaths.length <= 16
      && imagePaths.every(p => typeof p === 'string' && screenshotPaths(undefined, { imagePath: p })[0] === p)))
}

export function recordDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function eventDigest(event: TaskEvent): string {
  return recordDigest([event.seq, event.ts, event.kind, event.type, event.rawKind, event.execution,
    event.eventId ?? event.id, event.text, event.data])
}

export function indexArtifactEvent(event: TaskEvent, report: string | undefined, runId: string | undefined): RelayIndexedArtifact | undefined {
  if (event.kind !== 'tool' && event.kind !== 'final' && event.kind !== 'status' && event.kind !== 'raw') return
  const imagePaths = screenshotPaths(event.kind === 'final' ? event.text : undefined, event.data)
  if (report || imagePaths.length) {
    return { seq: event.seq, ts: event.ts, runId, digest: eventDigest(event),
      ...(report ? { report } : {}), ...(imagePaths.length ? { imagePaths } : {}) }
  }
}

export function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

const IMAGE_EXT = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i

export function screenshotPaths(text: unknown, data?: unknown): string[] {
  const paths = new Set<string>()
  function add(value: unknown) {
    if (typeof value !== 'string' || value.length > 1024 || paths.size >= 16) return
    const path = value.trim()
    if (IMAGE_EXT.test(path) && !/[\x00-\x1f?#]/.test(path) && !/^[\\/]{2}/.test(path)
      && !path.replace(/^[a-z]:[\\/](?![\\/])/i, '').includes(':')) paths.add(path)
  }
  const record = fields(data)
  for (const key of ['screenshotPath', 'imagePath', 'screenshot']) {
    const value = record[key]
    add(typeof value === 'string' ? value : fields(value).path)
  }
  for (const value of [text, record.output, record.preview]) {
    if (typeof value !== 'string') continue
    // Markdown image references are reported paths. Their existence is checked separately.
    for (const match of value.matchAll(/!\[[^\]\r\n]*\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:[ \t]+"[^"\r\n]*")?\s*\)/g)) {
      add(match[1] ?? match[2])
      if (paths.size >= 16) break
    }
  }
  return [...paths]
}
