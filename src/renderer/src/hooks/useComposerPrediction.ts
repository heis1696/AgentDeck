import { useLayoutEffect, useState, useSyncExternalStore } from 'react'
import type { ComposerPredictionApi, PredictionMode, PredictionRequest, PredictionSuggestion } from '../../../shared/composer-prediction'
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
  policyRevision?: string
  modelAllowed: boolean
}

export function useComposerPrediction({
  api, mode, taskId, sourceRunId, requestSpanId, promptRevision, eligible, policyRevision, modelAllowed
}: PredictionInput) {
  const layerOpen = useSyncExternalStore(interactionLayers.subscribe, interactionLayers.hasOpen)
  const pendingInteraction = useInteractionSelector(hasPendingInteraction)
  const canPredict = Boolean(api && mode !== 'off' && sourceRunId && eligible
    && !layerOpen && !pendingInteraction && (mode !== 'model' || policyRevision))
  const scope = JSON.stringify([mode, sourceRunId, requestSpanId, promptRevision, policyRevision, modelAllowed])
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
    // Wait until the committed input and interaction layers are in place (including StrictMode cleanup).
    queueMicrotask(async () => {
      if (cancelled || !canUseDraft()) return
      const { predictionAttempt } = taskDraftSlot(taskId)
      if (predictionAttempt?.sourceRunId === sourceRunId && predictionAttempt.requestSpanId === requestSpanId) return
      patchTaskDraft(taskId, { predictionAttempt: { sourceRunId, requestSpanId } })
      const request = { taskId, sourceRunId, requestId: crypto.randomUUID() }
      pending = request
      try {
        const suggestion = await api.request(request)
        if (!cancelled && canUseDraft() && suggestion?.text.trim()
          && (suggestion.source === 'local' || (mode === 'model' && modelAllowed && suggestion.source === 'model'))) {
          setCandidate({ scope, suggestion })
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
  }, [api, canPredict, mode, modelAllowed, promptRevision, requestSpanId, scope, sourceRunId, taskId])

  // Discard an earlier result even if a later settings change restores its exact scope.
  useLayoutEffect(() => { setCandidate(null) }, [scope])

  const suggestion = canPredict && candidate?.scope === scope ? candidate.suggestion : null
  return {
    suggestion,
    take(key: 'Tab' | 'Escape') {
      if (!suggestion || !canUseDraft()) return null
      setCandidate(null)
      return key === 'Tab' ? suggestion.text : ''
    }
  }
}
