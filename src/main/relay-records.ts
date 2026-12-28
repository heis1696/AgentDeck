import type { RelayMessage, RelayReceipt } from '../shared/relay-live'

function validTarget(value: RelayMessage | RelayReceipt) {
  return !!value && typeof value.taskId === 'string' && (typeof value.runId === 'string' || value.runId === null)
    && (typeof value.requestSpanId === 'string' || value.requestSpanId === null) && Number.isFinite(value.at)
}
const states = new Set(['queued', 'sending', 'stopping', 'stopped', 'delivered', 'failed', 'stale', 'withdrawn'])
const actions = new Set(['guide', 'blocker', 'finding', 'pause', 'resume', 'emergency', 'end', 'verify', 'withdraw'])

/** Invalid receipts must never be interpreted as approval to retry a write. */
export function normalizeRelayLive(out: Record<string, unknown>) {
  const hasDamage = () => {
    out.relayGuard = { decision: 'pause', reason: '消息或回执记录损坏，请先核对原始操作历史。', fingerprint: 'damaged' }
    out.relayControl = 'pause'
  }
  if (out.relayMessages !== undefined) {
    const raw = out.relayMessages
    const valid = Array.isArray(raw) ? raw.filter((m: RelayMessage) => validTarget(m)
      && typeof m.id === 'string' && actions.has(m.action) && Number.isSafeInteger(m.requirementVersion)
      && (m.content === undefined || typeof m.content === 'string') && Array.isArray(m.receipts)
      && m.receipts.every(r => validTarget(r) && states.has(r.state) && (r.detail === undefined || typeof r.detail === 'string'))) : []
    if (!Array.isArray(raw) || valid.length !== raw.length) hasDamage()
    out.relayMessages = valid
  }
  if (out.relayActions !== undefined) {
    const raw = out.relayActions
    const valid = Array.isArray(raw) ? raw.filter(a => a && a.taskId === out.id && typeof a.runId === 'string'
      && typeof a.id === 'string' && typeof a.kind === 'string' && typeof a.target === 'string' && typeof a.scope === 'string'
      && (a.receipt === undefined || typeof a.receipt === 'string') && Number.isFinite(a.at)
      && ['unknown', 'inflight', 'confirmed', 'not_executed'].includes(a.state)) : []
    if (!Array.isArray(raw) || raw.length !== valid.length) hasDamage()
    out.relayActions = valid
  }
  const guard = out.relayGuard as Record<string, unknown> | undefined
  if (guard !== undefined && (!guard || typeof guard.reason !== 'string' || typeof guard.fingerprint !== 'string'
    || !['continue', 'correct', 'pause'].includes(String(guard.decision)))) hasDamage()
  const resources = out.relayResources as Record<string, unknown> | undefined
  if (!resources || !Number.isSafeInteger(resources.idleStages) || !Array.isArray(resources.models)
    || !resources.models.every(m => m && typeof m.model === 'string' && ['durationMs', 'tokens', 'idleTokens', 'idleMs']
      .every(k => m[k] === undefined || Number.isFinite(m[k])))) delete out.relayResources
}
