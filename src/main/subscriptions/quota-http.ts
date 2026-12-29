import type { QuotaCooldown } from './types'
import { quotaHttpError } from './utils'

const DEFAULT_RETRY_DELAY_MS = 60_000
const MAX_RETRY_DELAY_MS = 3_600_000

function retryDeadline(value: string | null, now: number): number {
  const header = value?.trim() ?? ''
  let delay = DEFAULT_RETRY_DELAY_MS
  if (/^\d+$/.test(header)) {
    delay = Number(header) * 1000
  } else if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*(?:,| )/i.test(header)) {
    const date = Date.parse(header)
    if (Number.isFinite(date) && date >= now) delay = date - now
  }
  return now + Math.min(delay, MAX_RETRY_DELAY_MS)
}

export class QuotaRateLimit extends Error {
  constructor(readonly cooldown: QuotaCooldown, label: string) {
    super(quotaHttpError(429, label))
  }
}

export class EmptyQuotaError extends Error {}

export async function requestQuotaEndpoint(
  fetchFn: typeof fetch, now: () => number, label: string, url: string, options: RequestInit
): Promise<Response> {
  const response = await fetchFn(url, options)
  if (response.status === 429) {
    throw new QuotaRateLimit({ endpoint: url, retryAt: retryDeadline(response.headers.get('Retry-After'), now()) }, label)
  }
  return response
}
