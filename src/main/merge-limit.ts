/** 审核或收尾里的自动合入总时限，含排队。须明显短于 CLI 的工具超时（codex 为 5 分钟），否则领队会当成失败重审 */
export const REVIEW_MERGE_LIMIT_MS = 120_000

export function slowMergeNote(res: { elapsedMs?: number; slowestStep?: string }): string {
  const elapsed = res.elapsedMs ?? 0
  return elapsed >= 10_000 ? `（用时 ${Math.round(elapsed / 1000)} 秒${res.slowestStep ? `，主要花在${res.slowestStep}` : ''}）` : ''
}

/** 排队超过时限先给调用方答复。真正轮到时已过时限，合入只登记待重试，不会再改工作区 */
export async function answerWithinLimit<T>(limitMs: number, start: (markStarted: () => void, deadline: number) => Promise<T>, queuedTooLong: () => T): Promise<T> {
  let started = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = start(() => { started = true }, Date.now() + limitMs)
  const queued = new Promise<T>(resolve => {
    timer = setTimeout(() => { if (!started) resolve(queuedTooLong()) }, limitMs)
  })
  try { return await Promise.race([run, queued]) } finally { clearTimeout(timer) }
}
