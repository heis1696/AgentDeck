/** Persisted question raised by a resumable root task. */
export const USER_QUESTION_MAX_ITEMS = 4
export const USER_QUESTION_MAX_OPTIONS = 8
export const USER_QUESTION_MAX_TITLE_LENGTH = 200
export const USER_QUESTION_MAX_DESCRIPTION_LENGTH = 2000
export const USER_QUESTION_MAX_OPTION_LENGTH = 200
export const USER_QUESTION_MAX_CUSTOM_LENGTH = 2000

export interface UserQuestionOption {
  label: string
  description?: string
  recommended?: boolean
}
export interface UserQuestionItem {
  question: string
  options: UserQuestionOption[]
  multiSelect?: boolean
  allowCustom?: boolean
}
export interface PendingUserQuestion {
  questionId: string
  status: 'pending' | 'answered' | 'cancelled'
  title?: string
  description?: string
  questions: UserQuestionItem[]
  createdAt: number
  answeredAt?: number
  answers?: UserQuestionAnswerItem[]
}
export interface UserQuestionAnswerItem {
  selected: string[]
  custom?: string
}
export interface UserQuestionSubmitInput {
  questionId: string
  action: 'submit' | 'cancel'
  answers?: UserQuestionAnswerItem[]
}
export type UserQuestionRequest = Pick<PendingUserQuestion, 'title' | 'description' | 'questions'>

function text(value: unknown, name: string, max: number, required = true): string | undefined {
  if (value === undefined && !required) return undefined
  if (typeof value !== 'string') throw new Error(`${name} must be a string`)
  const result = value.trim()
  if ((required && !result) || result.length > max) throw new Error(`${name} has invalid length`)
  return result || undefined
}
function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`)
  return value as Record<string, unknown>
}
function flag(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`${name} must be a boolean`)
  return value
}

/** Normalize untrusted MCP arguments before they are written to a task. */
export function normalizeUserQuestionRequest(value: unknown): UserQuestionRequest {
  const request = record(value, 'request')
  const title = text(request.title, 'title', USER_QUESTION_MAX_TITLE_LENGTH, false)
  const description = text(request.description, 'description', USER_QUESTION_MAX_DESCRIPTION_LENGTH, false)
  if (!Array.isArray(request.questions) || !request.questions.length || request.questions.length > USER_QUESTION_MAX_ITEMS) {
    throw new Error(`questions must contain 1–${USER_QUESTION_MAX_ITEMS} items`)
  }
  const questions = request.questions.map((raw, index): UserQuestionItem => {
    const item = record(raw, `questions[${index}]`)
    const question = text(item.question, 'question', USER_QUESTION_MAX_TITLE_LENGTH)!
    if (!Array.isArray(item.options) || !item.options.length || item.options.length > USER_QUESTION_MAX_OPTIONS) {
      throw new Error(`options must contain 1–${USER_QUESTION_MAX_OPTIONS} items`)
    }
    const options = item.options.map((rawOption): UserQuestionOption => {
      const option = record(rawOption, 'option')
      const label = text(option.label, 'label', USER_QUESTION_MAX_OPTION_LENGTH)!
      const description = text(option.description, 'option description', USER_QUESTION_MAX_DESCRIPTION_LENGTH, false)
      const recommended = flag(option.recommended, 'recommended')
      return { label, ...(description ? { description } : {}), ...(recommended !== undefined ? { recommended } : {}) }
    })
    if (new Set(options.map((option) => option.label)).size !== options.length) throw new Error('option labels must be unique')
    const multiSelect = flag(item.multiSelect, 'multiSelect')
    // 自定义补充缺省开启：不再依赖模型主动传 true，换模型也不会丢掉「选项都不合适」的兜底入口；显式 false 才关闭
    const allowCustom = flag(item.allowCustom, 'allowCustom') ?? true
    return { question, options, ...(multiSelect !== undefined ? { multiSelect } : {}), allowCustom }
  })
  return { ...(title ? { title } : {}), ...(description ? { description } : {}), questions }
}

/** Validate and format an answer against the persisted question, never against client-supplied options. */
export function formatUserQuestionAnswer(question: PendingUserQuestion, answers: UserQuestionAnswerItem[]): string {
  if (!Array.isArray(answers) || answers.length !== question.questions.length) throw new Error('answers must match questions')
  const lines = question.questions.map((item, index) => {
    const answer = record(answers[index], `answers[${index}]`)
    if (!Array.isArray(answer.selected) || answer.selected.some((value) => typeof value !== 'string')) throw new Error('selected must be a string array')
    const selected = answer.selected as string[]
    if (new Set(selected).size !== selected.length || selected.some((value) => !item.options.some((option) => option.label === value))) throw new Error('invalid selected option')
    if (!item.multiSelect && selected.length > 1) throw new Error('question only allows one option')
    const custom = text(answer.custom, 'custom', USER_QUESTION_MAX_CUSTOM_LENGTH, false)
    if (custom && !item.allowCustom) throw new Error('custom answer is not allowed')
    if (!selected.length && !custom) throw new Error('each question requires an answer')
    return `${index + 1}. ${item.question}\n${[...selected, ...(custom ? [`补充：${custom}`] : [])].join('、')}`
  })
  return `用户已回答选项栏${question.title ? `「${question.title}」` : ''}：\n${lines.join('\n')}`
}
