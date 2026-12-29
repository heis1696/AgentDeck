/** Mutually exclusive categories. A provider may report only a total. */
export interface TokenBreakdown {
  freshInput: number
  cacheRead: number
  cacheWrite: number
  visibleOutput: number
  reasoning: number
}

export interface ModelUsageRow extends TokenBreakdown {
  model: string
  totalTokens: number
  costUsd?: number
}

export interface UsageBreakdown extends Partial<TokenBreakdown> {
  /** Only input tokens from records with cache read telemetry count towards the hit rate. */
  cacheInputTokens?: number
  modelUsage?: ModelUsageRow[]
}
