export const ONBOARDING_STEPS = ['welcome', 'atmosphere', 'workflow', 'engines', 'launchpad'] as const
export type OnboardingStepId = typeof ONBOARDING_STEPS[number]

export interface OnboardingState {
  version: 1
  status: 'pending' | 'completed' | 'skipped'
  preferredLeaderId?: string
  completedSteps?: OnboardingStepId[]
  checklistDismissed?: boolean
  completedAt?: number
}

const keys = new Set(['version', 'status', 'preferredLeaderId', 'completedSteps', 'checklistDismissed', 'completedAt'])

/** 只保存进度和偏好，工作目录、草稿和连接配置各自沿用原存储。 */
export function isOnboardingState(value: unknown): value is OnboardingState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (Object.keys(value).some((key) => !keys.has(key))) return false
  const state = value as Partial<OnboardingState>
  if (state.version !== 1 || !['pending', 'completed', 'skipped'].includes(state.status ?? '')) return false
  const { preferredLeaderId: id, completedSteps: steps, checklistDismissed, completedAt } = state
  if (id !== undefined && (typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 256)) return false
  if (steps !== undefined && (!Array.isArray(steps) || steps.length > ONBOARDING_STEPS.length ||
    new Set(steps).size !== steps.length || !steps.every((step) => ONBOARDING_STEPS.includes(step)))) return false
  if (checklistDismissed !== undefined && typeof checklistDismissed !== 'boolean') return false
  return completedAt === undefined || (Number.isSafeInteger(completedAt) && completedAt >= 0)
}
