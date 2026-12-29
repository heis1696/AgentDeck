/** One pico is 10^-12 USD. Only unsigned base-10 integer strings cross the wire. */
export interface UsageAmount {
  currency: 'USD'
  pico: string
  /** Number of tasks included in this amount, out of the selected tasks. */
  coverage: { covered: number; total: number }
}

/** Omit unknown amounts, including estimates without a trusted price catalog. */
export interface UsagePricing {
  reportedCost?: UsageAmount
  estimatedApiEquivalent?: UsageAmount & { pricingVersion: string }
  /** Lower bound, rounded down to hundredths, for one verified plan period on this board. */
  boardReturnHundredths?: string
}
