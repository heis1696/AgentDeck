/**
 * 工作区开发规则（Workspace Rules）共享契约与纯校验函数（主进程 / 渲染层 / 冒烟测试共用）。
 * 纯 TypeScript：严禁 import node:*、electron、main 或 renderer。
 *
 * 与避坑记忆（workspace-memory.ts）的核心差异：
 * - 100% 仅用户可编辑，不向 Agent 暴露写/删工具；
 * - 全量直注高优先级系统提示层（Host Framing），跨角色（领队/队员/单兵/脑内会议/办公室）强制生效且免疫上下文压缩；
 * - 支持「全局默认规则 + 当前工作区专属规则」双层叠加，并支持工作区级单条全局规则屏蔽。
 */

export const RULE_SCOPES = ['global', 'workspace'] as const
export type RuleScope = (typeof RULE_SCOPES)[number]

export const RULE_TARGETS = ['all', 'leader', 'worker', 'solo', 'council'] as const
export type RuleTarget = (typeof RULE_TARGETS)[number]

export const WORKSPACE_RULES_MAX_GLOBAL = 20 as const
export const WORKSPACE_RULES_MAX_WORKSPACE = 20 as const
export const WORKSPACE_RULE_MAX_TITLE_CHARS = 80 as const
/** 规则正文不再设硬上限；超过该字数仅在编辑器提示会挤占注入预算（真正的封顶是 WORKSPACE_RULES_INJECT_MAX_CHARS） */
export const WORKSPACE_RULE_CONTENT_REMIND_CHARS = 800 as const
/** 规则注入预算默认值（字符）；可在设置「调优」分区调整，合法区间见下方两个常量 */
export const WORKSPACE_RULES_INJECT_MAX_CHARS = 4000 as const
export const WORKSPACE_RULES_INJECT_MIN_CHARS = 1000 as const
export const WORKSPACE_RULES_INJECT_CEILING_CHARS = 200_000 as const
export const WORKSPACE_RULE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

export interface WorkspaceRuleEntry {
  id: string
  title: string
  content: string
  enabled: boolean
  target: RuleTarget
  createdAt: number
  updatedAt: number
}

export interface EffectiveWorkspaceRule extends WorkspaceRuleEntry {
  scope: RuleScope
}

export interface WorkspaceRuleUpsertInput {
  scope: RuleScope
  id?: string
  title: string
  content: string
  enabled?: boolean
  target?: RuleTarget
}

export interface WorkspaceRulesListResult {
  ok: boolean
  code?: 'bad-dir' | 'read-failed'
  error?: string
  workspaceRoot?: string
  storageDir?: string
  globalStorageDir?: string
  globalRules: WorkspaceRuleEntry[]
  workspaceRules: WorkspaceRuleEntry[]
  mutedGlobalIds: string[]
}

export interface WorkspaceRulesMutationResult {
  ok: boolean
  code?: 'bad-dir' | 'invalid-input' | 'limit-reached' | 'not-found' | 'io-failed'
  error?: string
  entry?: WorkspaceRuleEntry
}

export interface WorkspaceRulePreset {
  id: string
  title: string
  content: string
  target: RuleTarget
}

/** 6 条防发散预置规则模板（用户一键填入编辑器或直接添加） */
export const WORKSPACE_RULE_PRESETS: ReadonlyArray<WorkspaceRulePreset> = [
  {
    id: 'minimal-diff',
    title: '严禁顺手重构无关代码',
    content: '只修改当前任务明确涉及的文件与函数；禁止顺手重命名、格式化或重构未提及的旧代码，也不要替未来假设提前抽象兼容层。',
    target: 'all'
  },
  {
    id: 'no-new-deps',
    title: '禁止擅自新增外部依赖',
    content: '未经用户明确批准，不得安装或引入新的 npm/外部包（不改 package.json / lockfile）；优先复用仓库已有实现或语言标准库。',
    target: 'all'
  },
  {
    id: 'verify-before-done',
    title: '交付前必须实跑校验',
    content: '声明完成前必须亲自运行类型检查、构建及对应冒烟/单元测试，并只如实报告本次实际跑过的命令与结果，严禁凭推断报通过。',
    target: 'all'
  },
  {
    id: 'no-breaking-api',
    title: '禁止擅改公开接口与数据契约',
    content: '未在任务指令中明确要求时，严禁变更既有 IPC 通道签名、共享 DTO 字段名、持久化 Schema 或导出函数签名。',
    target: 'worker'
  },
  {
    id: 'ask-on-ambiguity',
    title: '需求歧义与重大取舍先对齐',
    content: '遇到需求存在多种等价解释、需要跨模块大改或改动既定架构边界时，先停下向用户确认关键取舍或发起脑内会议收敛，切勿擅自拍板大改。',
    target: 'leader'
  },
  {
    id: 'respect-boundaries',
    title: '严格遵守分层与模块边界',
    content: '严守仓库既有分层隔离：渲染层禁止直连主进程模块，纯领域模块禁止引入 Electron 运行时，共享契约保持零运行时依赖。',
    target: 'all'
  }
]

const SCOPE_SET = new Set<string>(RULE_SCOPES)
const TARGET_SET = new Set<string>(RULE_TARGETS)

export function isRuleScope(value: unknown): value is RuleScope {
  return typeof value === 'string' && SCOPE_SET.has(value)
}

export function isRuleTarget(value: unknown): value is RuleTarget {
  return typeof value === 'string' && TARGET_SET.has(value)
}

/** 校验并规范化规则条目 id：小写 trim 后匹配 ^[a-z0-9][a-z0-9._-]{0,63}$ */
export function normalizeRuleId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  return WORKSPACE_RULE_ID_PATTERN.test(normalized) ? normalized : null
}

/** 清理控制字符并按上限截断（singleLine=true 时将换行折叠为空格） */
export function sanitizeRuleText(text: unknown, maxChars?: number, singleLine = false): string {
  if (typeof text !== 'string') return ''
  let cleaned = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
  if (singleLine) cleaned = cleaned.replace(/[\r\n]+/g, ' ')
  cleaned = cleaned.trim()
  return maxChars !== undefined && cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned
}

export interface RuleMatchContext {
  /** 当前任务是否由队长身份执行顶层会话（涵盖角色为队长/领队但尚未配置下属的队长） */
  isCaptain?: boolean
}

export function isLeaderOnlyTarget(target: RuleTarget): boolean {
  return target === 'leader'
}

/** 判定条目的 target 是否命中当前 HostRoleKind */
export function ruleMatchesRole(
  target: RuleTarget,
  roleKind: 'leader' | 'worker' | 'solo' | 'office' | 'council' | 'consult',
  ctx?: RuleMatchContext
): boolean {
  if (target === 'all') return true
  if (roleKind === 'office' || roleKind === 'consult') return false
  if (target === 'leader' && roleKind === 'solo' && ctx?.isCaptain) return true
  return target === roleKind
}

/** 合成当前生效规则列表（全局规则中剔除 enabled=false 与工作区屏蔽项 + 工作区专属 enabled=true 规则；可选按角色过滤） */
export function resolveEffectiveRules(
  globalRules: ReadonlyArray<WorkspaceRuleEntry>,
  workspaceRules: ReadonlyArray<WorkspaceRuleEntry>,
  mutedGlobalIds: ReadonlyArray<string>,
  roleKind?: 'leader' | 'worker' | 'solo' | 'office' | 'council' | 'consult',
  ctx?: RuleMatchContext
): EffectiveWorkspaceRule[] {
  const muted = new Set(mutedGlobalIds)
  const effective: EffectiveWorkspaceRule[] = []
  for (const r of globalRules) {
    if (!r.enabled || muted.has(r.id)) continue
    if (roleKind && !ruleMatchesRole(r.target, roleKind, ctx)) continue
    effective.push({ ...r, scope: 'global' })
  }
  for (const r of workspaceRules) {
    if (!r.enabled) continue
    if (roleKind && !ruleMatchesRole(r.target, roleKind, ctx)) continue
    effective.push({ ...r, scope: 'workspace' })
  }
  return effective
}

/** 估算一组规则注入 Host Framing 后的大致字符数（供 UI 展示预算进度） */
export function estimateRulesChars(rules: ReadonlyArray<Pick<EffectiveWorkspaceRule, 'title' | 'content'>>): number {
  let total = 0
  for (const r of rules) {
    total += r.title.length + r.content.length + 18
  }
  return total
}
