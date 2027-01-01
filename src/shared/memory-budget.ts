/** Windows Job 的提交量上限。两项同时指定，避免只调整单进程后仍被整树额度拦下。 */
export interface MemoryBudget {
  processGiB: number
  treeGiB: number
}

export const GIB = 1024 ** 3

/** 配置、任务输入和审批共用，同一对额度必须能无溢出地转换为整数个字节。 */
export function isMemoryBudget(value: unknown): value is MemoryBudget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { processGiB, treeGiB } = value as Partial<MemoryBudget>
  return typeof processGiB === 'number' && typeof treeGiB === 'number' &&
    processGiB >= 1 / 1024 && processGiB <= treeGiB && treeGiB * GIB <= Number.MAX_SAFE_INTEGER &&
    Object.keys(value).every(key => key === 'processGiB' || key === 'treeGiB')
}

export function parseMemoryBudget(value: unknown): MemoryBudget {
  if (!isMemoryBudget(value)) throw new Error('内存额度无效，请填写正数，单进程额度不能超过整树额度（GiB）')
  return { processGiB: value.processGiB, treeGiB: value.treeGiB }
}

export function withinMemoryBudget(request: MemoryBudget, ceiling: MemoryBudget): boolean {
  return request.processGiB <= ceiling.processGiB && request.treeGiB <= ceiling.treeGiB
}

/** 预估只做比较。申请以预估的提交峰值作为本次请求的两项上限。 */
export type MemoryBudgetCall =
  | { action: 'status' }
  | { action: 'estimate' | 'request'; processGiB: number; treeGiB: number; reason: string }
  | { action: 'decide'; childTaskId: string; requestId: string; approve: boolean }

export type MemoryBudgetResult = { ok: boolean; error?: string; [key: string]: unknown }

/** 内部申请凭据。以直系父子两次运行和随机申请号匹配，不能从建单入口写入。 */
export interface MemoryBudgetRequest {
  requestId: string
  runId: string
  parentTaskId: string
  parentRunId: string
  scopeVersion: string
  budget: MemoryBudget
  reason: string
  expiresAt: number
}

export function isMemoryBudgetRequest(value: unknown): value is MemoryBudgetRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const r = value as Partial<MemoryBudgetRequest>
  return [r.requestId, r.runId, r.parentTaskId, r.parentRunId].every(id =>
    typeof id === 'string' && id.length > 0 && id.length <= 200) &&
    typeof r.scopeVersion === 'string' && /^[0-9a-f]{64}$/.test(r.scopeVersion) &&
    typeof r.reason === 'string' && !!r.reason.trim() && r.reason.length <= 1000 &&
    isMemoryBudget(r.budget) && Number.isSafeInteger(r.expiresAt) &&
    Object.keys(r).every(k => ['requestId', 'runId', 'parentTaskId', 'parentRunId', 'scopeVersion', 'budget', 'reason', 'expiresAt'].includes(k))
}
