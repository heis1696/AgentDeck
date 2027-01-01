import { BACKEND_IDS, type BackendId } from './backend-capabilities'

/** Missing entry means inherit the CLI configuration without injecting any settings. */
export type AutoCompactRule = { mode: 'off' } | { mode: 'on'; threshold: number; tokenLimit?: number }
export type AutoCompactSettings = Partial<Record<BackendId, AutoCompactRule>>

const percent = { min: 1, max: 100, initial: 80, unit: '%' }
export const COMPACT_LIMITS = {
  zcode: percent, pi: percent, workbuddy: percent,
  claude: percent, codex: percent, agy: percent,
  dsh: { ...percent, min: 17, initial: 90 },
  opencode: { min: 1, max: 10_000_000, initial: 20_000, unit: 'tokens' }
} as const

export function usesHostCompact(backend: string): boolean {
  return backend === 'zcode' || backend === 'pi' || backend === 'workbuddy'
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isAutoCompactRule(id: BackendId, rule: unknown): rule is AutoCompactRule {
  if (!isObject(rule)) return false
  if (rule.mode === 'off') return id !== 'agy' && Object.keys(rule).length === 1
  const { min, max } = COMPACT_LIMITS[id]
  if (rule.mode !== 'on' || typeof rule.threshold !== 'number' || !Number.isInteger(rule.threshold)
    || rule.threshold < min || rule.threshold > max) return false
  return Object.keys(rule).every(key => key === 'mode' || key === 'threshold'
    || (key === 'tokenLimit' && id === 'codex' && typeof rule.tokenLimit === 'number'
      && Number.isSafeInteger(rule.tokenLimit) && rule.tokenLimit > 0))
}

/** Strict for IPC. A damaged settings file should only lose the invalid rows. */
export function parseAutoCompact(value: unknown, strict = true): AutoCompactSettings {
  const settings: AutoCompactSettings = {}
  if (isObject(value)) {
    for (const [key, rule] of Object.entries(value)) {
      const id = BACKEND_IDS.find(backend => backend === key)
      if (id && isAutoCompactRule(id, rule)) settings[id] = rule
      else if (strict) throw new Error('无效的自动压缩设置 · ' + key)
    }
  } else if (strict) throw new Error('自动压缩设置必须是对象')
  return settings
}

export function autoCompactFor(settings: AutoCompactSettings | undefined, backend: string): AutoCompactRule | undefined {
  const id = BACKEND_IDS.find(key => key === backend)
  return id && settings?.[id]
}
