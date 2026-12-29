import { useLayoutEffect, useState, useSyncExternalStore } from 'react'
import type { ComposerPredictionApi, PredictionMode, PredictionPolicy, PredictionRequest, PredictionSuggestion } from '../../../shared/composer-prediction'
import { ui } from '../ui/interaction-center'
import { interactionLayers } from '../ui/interaction-layer'
import { patchTaskDraft, taskDraftSlot } from './taskDrafts'
import { useInteractionSelector } from './useInteraction'

const hasPendingInteraction = () => {
  const { confirm, paletteOpen, quickCreateOpen, triage } = ui.getState()
  return Boolean(confirm || paletteOpen || quickCreateOpen || triage.stage !== 'idle')
}

interface PredictionInput {
  api?: ComposerPredictionApi
  mode: PredictionMode
  taskId: string
  sourceRunId?: string
  requestSpanId?: string
  promptRevision: number
  eligible: boolean
  policyMode?: PredictionPolicy['mode']
  policyRevision?: string
  policyRecipient?: string
  primaryAllowed: boolean
  fallbackRevision?: string
  fallbackRecipient?: string
  fallbackAllowed: boolean
  refreshPolicy?: () => Promise<void>
}

function isSuggestionAllowed(
  suggestion: PredictionSuggestion | null | undefined,
  mode: PredictionMode,
  policyMatches: boolean,
  primaryAllowed: boolean,
  fallbackAllowed: boolean
): suggestion is PredictionSuggestion {
  if (!suggestion || typeof suggestion.text !== 'string' || !suggestion.text.trim()) return false
  switch (suggestion.source) {
    case 'local':
      return mode !== 'off'
    case 'native':
      return mode === 'native' && policyMatches && primaryAllowed
    case 'model':
      return (mode === 'model' && policyMatches && primaryAllowed)
        || (mode === 'native' && policyMatches && fallbackAllowed)
    case 'issue':
      return mode === 'issue' && policyMatches && primaryAllowed
    default:
      return false
  }
}

function activeGrantKeys(
  mode: PredictionMode,
  policyMatches: boolean,
  primaryAllowed: boolean,
  policyRecipient: string | undefined,
  fallbackAllowed: boolean,
  fallbackRecipient: string | undefined
): string[] {
  if (!policyMatches) return []
  if (mode === 'model' && primaryAllowed && policyRecipient) return [`model:${policyRecipient}`]
  if (mode === 'issue' && primaryAllowed && policyRecipient) return [`issue:${policyRecipient}`]
  if (mode === 'native') {
    const grants: string[] = []
    if (primaryAllowed && policyRecipient) grants.push(`native:primary:${policyRecipient}`)
    if (fallbackAllowed && fallbackRecipient) grants.push(`native:fallback:${fallbackRecipient}`)
    return grants
  }
  return []
}

export function useComposerPrediction({
  api,
  mode,
  taskId,
  sourceRunId,
  requestSpanId,
  promptRevision,
  eligible,
  policyMode,
  policyRevision,
  policyRecipient,
  primaryAllowed,
  fallbackRevision,
  fallbackRecipient,
  fallbackAllowed,
  refreshPolicy
}: PredictionInput) {
  const layerOpen = useSyncExternalStore(interactionLayers.subscribe, interactionLayers.hasOpen)
  const pendingInteraction = useInteractionSelector(hasPendingInteraction)
  const isRemoteMode = mode === 'native' || mode === 'model' || mode === 'issue'
  const policyMatches = !isRemoteMode || (policyMode === mode && Boolean(policyRevision))
  const canPredict = Boolean(
    api && typeof api.request === 'function' && typeof api.cancel === 'function'
    && mode !== 'off' && sourceRunId && eligible && !layerOpen && !pendingInteraction && policyMatches
  )
  const scope = JSON.stringify([
    mode, sourceRunId, requestSpanId, promptRevision,
    policyMode, policyRevision, policyRecipient, primaryAllowed,
    fallbackRevision, fallbackRecipient, fallbackAllowed
  ])
  const [candidate, setCandidate] = useState<{ scope: string; suggestion: PredictionSuggestion } | null>(null)

  function canUseDraft() {
    const draft = taskDraftSlot(taskId)
    return draft.prompt === '' && draft.promptRevision === promptRevision && !draft.busy
      && !interactionLayers.hasOpen() && !hasPendingInteraction()
  }

  useLayoutEffect(() => {
    if (!canPredict || !api || !sourceRunId) return
    let cancelled = false
    let pending: PredictionRequest | undefined
    const neededGrants = activeGrantKeys(
      mode, policyMatches, primaryAllowed, policyRecipient, fallbackAllowed, fallbackRecipient
    )
    // Wait until the committed input and interaction layers are in place (including StrictMode cleanup).
    queueMicrotask(async () => {
      if (cancelled || !canUseDraft()) return
      const { predictionAttempt } = taskDraftSlot(taskId)
      const sameTurn = predictionAttempt?.sourceRunId === sourceRunId
        && predictionAttempt?.requestSpanId === requestSpanId
      const prevAttempted = sameTurn ? Boolean(predictionAttempt?.attempted) : false
      const prevSources = sameTurn ? (predictionAttempt?.sources ?? []) : []
      const missingGrants = neededGrants.filter((grant) => !prevSources.includes(grant))
      if (neededGrants.length > 0 ? missingGrants.length === 0 : prevAttempted) return
      patchTaskDraft(taskId, {
        predictionAttempt: {
          sourceRunId,
          requestSpanId,
          attempted: true,
          sources: missingGrants.length > 0 ? [...new Set([...prevSources, ...neededGrants])] : prevSources
        }
      })
      const request = { taskId, sourceRunId, requestId: crypto.randomUUID() }
      pending = request
      try {
        const next = await api.request(request)
        if (!cancelled && mode === 'native' && next?.source !== 'native') void refreshPolicy?.()
        if (!cancelled && canUseDraft() && isSuggestionAllowed(next, mode, policyMatches, primaryAllowed, fallbackAllowed)) {
          setCandidate({ scope, suggestion: next })
        }
      } catch {
        // A failed or unavailable prediction leaves the composer usable with no suggestion.
      } finally {
        pending = undefined
      }
    })
    return () => {
      cancelled = true
      if (pending) void api.cancel(pending).catch(() => {})
    }
  }, [
    api, canPredict, refreshPolicy, fallbackAllowed, fallbackRecipient, mode, policyMatches,
    policyRecipient, primaryAllowed, promptRevision, requestSpanId, scope, sourceRunId, taskId
  ])

  // Discard an earlier result even if a later settings change restores its exact scope.
  useLayoutEffect(() => { setCandidate(null) }, [scope])

  const suggestion = canPredict && candidate?.scope === scope
    && isSuggestionAllowed(candidate.suggestion, mode, policyMatches, primaryAllowed, fallbackAllowed)
    ? candidate.suggestion
    : null
  return {
    suggestion,
    take(key: 'Tab' | 'Escape') {
      if (!suggestion || !canUseDraft()) return null
      setCandidate(null)
      return key === 'Tab' ? suggestion.text : ''
    }
  }
}
