/** Internal side channel, bound to the host turn before launching a provider.
 * A completed empty suggestion is deliberate. Never relay it to another model. */
export type NativePredictionResult =
  | { status: 'completed'; text: string | null }
  | { status: 'unavailable' | 'failed' }

export interface NativePredictionSink {
  (sessionId: string, result: NativePredictionResult): void
  /** Recheck the connection captured by the live CLI session after an asynchronous probe. */
  isAllowed?: (model?: string, connection?: { baseURL: string; apiKey: string }) => boolean
}

export interface CodexPredictionInput {
  threadId: string
  /** If exec provides no turn id, verify the last completed turn against its final text. */
  sourceTurnId?: string
  finalText: string
  workdir: string
  signal: AbortSignal
  /** Called before requesting a prediction, after verifying the resumed thread. */
  isCurrent: () => boolean
}
