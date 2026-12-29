// 主进程 Git UI 错误收口：统一将命令结果与内部异常映射为 GitUiErrorCode。
import {
  classifyGitStderr,
  GIT_UI_ERROR_CODES,
  sanitizeGitOutput,
  type GitUiErrorCode,
  type GitUiResult
} from '../../shared/git-ui'

const KNOWN_CODES = new Set<string>(GIT_UI_ERROR_CODES)

export interface GitFailureInput {
  stderr?: string
  timedOut?: boolean
}

/** 根据子进程结果判定错误码；保留 result.timedOut === true → 'timeout' 的既有语义 */
export function classifyFailure(result: GitFailureInput, fallback: GitUiErrorCode = 'git-failed'): GitUiErrorCode {
  if (result.timedOut === true) return 'timeout'
  return classifyGitStderr(result.stderr ?? '', fallback).code
}

/** 从内部异常（RefError / LogError / OperationError / RebaseError 等）提取合法 GitUiErrorCode，否则回退 fallback */
export function resolveErrorCode(error: unknown, fallback: GitUiErrorCode = 'git-failed'): GitUiErrorCode {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && KNOWN_CODES.has(code)) return code as GitUiErrorCode
  }
  return fallback
}

/** 将内部异常统一包装为脱敏后的 GitUiResult 失败分支（供 RefError / LogError 等 fail() 复用） */
export function toGitFailure(error: unknown, fallback: GitUiErrorCode = 'git-failed', maxErrorLength = 2000): Extract<GitUiResult<never>, { ok: false }> {
  const code = resolveErrorCode(error, fallback)
  const raw = error instanceof Error ? error.message : String(error)
  const extra = error && typeof error === 'object' ? (error as Record<string, unknown>) : undefined
  const outputId = typeof extra?.outputId === 'string' ? extra.outputId : undefined
  return {
    ok: false,
    code,
    error: sanitizeGitOutput(raw).slice(0, maxErrorLength),
    ...(outputId ? { outputId } : {}),
    ...(code === 'cancelled' ? { cancelled: true } : {}),
    ...(extra?.interruptedWrite === true ? { interruptedWrite: true } : {}),
    ...(extra?.staleLockDetected === true ? { staleLockDetected: true } : {})
  }
}
