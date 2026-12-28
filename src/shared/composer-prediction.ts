export type PredictionMode = 'off' | 'local' | 'model'
export interface PredictionRequest {
  taskId: string
  sourceRunId: string
  requestId: string
}
export interface PredictionSuggestion {
  text: string
  source: 'local' | 'model'
}
export interface PredictionPolicy {
  workspace: string
  recipient?: string
  revision: string
  outbound: boolean
  unavailable?: string
}
export interface ComposerPredictionApi {
  request(input: PredictionRequest): Promise<PredictionSuggestion | null>
  cancel(input: PredictionRequest): Promise<{ ok: boolean }>
  policy(input: { taskId: string }): Promise<PredictionPolicy>
  setPolicy(input: { taskId: string; revision: string; outbound: boolean }): Promise<PredictionPolicy>
}
