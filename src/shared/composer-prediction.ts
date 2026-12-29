/** The existing 'model' setting now selects the dedicated prediction agent.
 * Workspace consent for that agent is distinct from legacy triage consent. */
export type PredictionMode = 'off' | 'local' | 'native' | 'model' | 'issue'
export const PREDICTION_AGENT_ID = 'ag_prediction'
export function isPredictionAgent(agent: { id: string }) {
  return agent.id === PREDICTION_AGENT_ID
}

/** Only public identifiers plus a non-reversible binding, never connection secrets. */
export interface PredictionRunModel {
  runId: string
  agentId: string
  backend: string
  model: string
  presetId: string
  binding: string
}

export interface PredictionRequest {
  taskId: string
  sourceRunId: string
  requestId: string
}
export interface PredictionSuggestion {
  text: string
  source: 'local' | 'native' | 'model' | 'issue'
}
export interface PredictionPolicy {
  workspace: string
  recipient?: string
  revision: string
  /** Opaque identity of this policy, stable across renewals of the confirmation deadline. */
  scopeId?: string
  /** Explanation for the last attempt, without response text or credentials. */
  notice?: string
  outbound: boolean
  unavailable?: string
  nativeNotice?: string
  mode?: 'native' | 'model' | 'issue'
  /** Only present in native mode. Opt in independently of the primary source. */
  fallback?: Pick<PredictionPolicy, 'recipient' | 'revision' | 'scopeId' | 'outbound' | 'unavailable'>
}
export interface ComposerPredictionApi {
  request(input: PredictionRequest): Promise<PredictionSuggestion | null>
  cancel(input: PredictionRequest): Promise<{ ok: boolean }>
  policy(input: { taskId: string }): Promise<PredictionPolicy>
  setPolicy(input: { taskId: string; revision: string; outbound: boolean; target?: 'fallback' }): Promise<PredictionPolicy>
}
