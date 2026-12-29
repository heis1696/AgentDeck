import type {
  AgentThinking,
  Automation,
  AutomationKind,
  AutomationDryRunResult,
  AutomationOutputMode,
  AutomationRunRecord,
  AutomationRunStatus,
  PatrolChangeGate,
  PatrolSchedule,
  PlaybookVariable
} from '../../../../shared/types'
import type { AgentInfo } from '../../api'

export interface AutomationFormDraft {
  editingId: string | null
  kind: AutomationKind
  name: string
  description: string
  prompt: string
  workdir: string
  agentId: string
  thinking: AgentThinking | ''
  scheduleMode: PatrolSchedule['mode']
  scheduleMinutes: number
  scheduleHour: number
  scheduleMinute: number
  missedPolicy: 'skip' | 'run_once'
  changeGate: PatrolChangeGate
  quotaGuard: 'off' | 'tier2' | 'tier3'
  outputSelect: 'issue' | 'issue_on_alert' | 'run_only'
  pinned: boolean
  variables: PlaybookVariable[]
  enabled: boolean
}

/** The preview and the submit payload must agree on normalized keys and the 20-variable cap. */
export function normalizePlaybookVariables(variables: PlaybookVariable[]): PlaybookVariable[] {
  const seen = new Set<string>()
  const out: NonNullable<Automation['variables']> = []
  for (const v of variables) {
    const key = v.key.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const label = v.label.trim() || key
    const defaultValue = v.defaultValue?.trim()
    const placeholder = v.placeholder?.trim()
    const options = v.options?.map((s) => s.trim()).filter(Boolean)
    out.push({
      key,
      label,
      ...(defaultValue ? { defaultValue } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(options?.length ? { options } : {}),
      ...(v.required === true ? { required: true } : {})
    })
    if (out.length >= 20) break
  }
  return out
}

export type SentencePart =
  | { kind: 'text'; text: string }
  | { kind: 'workdir' }
  | { kind: 'agent' }
  | { kind: 'output' }
  | { kind: 'var'; key: string; mono?: boolean }

/** 剧本快捷页签的标记种类：组件据此渲染图标，数据里不再带字符前缀 */
export type PlaybookFavMark = 'pinned' | 'plain'

export interface BuiltinPlaybookPreset {
  id: string
  favLabel: string
  favMark: PlaybookFavMark
  name: string
  description: string
  meta: string
  prompt: string
  variables: PlaybookVariable[]
  output: 'issue' | 'run_only'
  outputMode: AutomationOutputMode
  sentence: SentencePart[]
}

export const ACTIVE_WORKSPACE_TOKEN = '__active_workspace__'

export const BUILTIN_PLAYBOOKS: readonly BuiltinPlaybookPreset[] = [
  {
    id: 'builtin:ship-gate',
    favLabel: '发版全检',
    favMark: 'pinned',
    name: '发版前全量门禁与发布说明',
    description: '运行 typecheck、build、关键 smoke 门禁与设计/架构检查，生成发布说明',
    meta: '开箱剧本 · 发版门禁',
    prompt: '请对当前工作区的 {{branch}} 分支执行发版前全量门禁检查（typecheck、build、smoke:stage6、check:design 与 check:architecture），核验无阻断缺陷后产出{{deliverable}}。',
    variables: [
      {
        key: 'branch',
        label: '目标分支',
        defaultValue: 'main',
        options: ['main', 'HEAD~5..HEAD', 'release/next'],
        required: true
      },
      {
        key: 'deliverable',
        label: '产出形式',
        defaultValue: '发布说明 + 门禁报告',
        options: ['发布说明 + 门禁报告', '发版检查清单', '仅输出阻断项摘要']
      }
    ],
    output: 'issue',
    outputMode: 'issue_on_alert',
    sentence: [
      { kind: 'text', text: '核验' },
      { kind: 'workdir' },
      { kind: 'text', text: '的' },
      { kind: 'var', key: 'branch', mono: true },
      { kind: 'text', text: '分支，由' },
      { kind: 'agent' },
      { kind: 'text', text: '执行，产出' },
      { kind: 'var', key: 'deliverable' },
      { kind: 'text', text: ' · ' },
      { kind: 'output' }
    ]
  },
  {
    id: 'builtin:risk-audit',
    favLabel: '风险审计',
    favMark: 'plain',
    name: '近期代码改动风险深度审计',
    description: '排查竞态条件、密钥字面量、边界缺口与跨进程越界风险',
    meta: '开箱剧本 · 竞态与安全',
    prompt: '请审查当前工作区 {{range}} 的代码变更，重点排查异步竞态、未清理句柄、凭据字面量、边界异常与潜在回归，并产出{{deliverable}}。',
    variables: [
      {
        key: 'range',
        label: '审查范围',
        defaultValue: '最近 7 天提交',
        options: ['最近 7 天提交', 'origin/main..HEAD', '当前未提交改动'],
        required: true
      },
      {
        key: 'deliverable',
        label: '审计产出',
        defaultValue: '审计报告',
        options: ['审计报告', '逐文件风险矩阵', '仅列出高危缺陷']
      }
    ],
    output: 'issue',
    outputMode: 'issue_on_alert',
    sentence: [
      { kind: 'text', text: '审查' },
      { kind: 'workdir' },
      { kind: 'text', text: '中' },
      { kind: 'var', key: 'range' },
      { kind: 'text', text: '的变更，由' },
      { kind: 'agent' },
      { kind: 'text', text: '排查竞态/密钥/边界，生成' },
      { kind: 'var', key: 'deliverable' },
      { kind: 'text', text: ' · ' },
      { kind: 'output' }
    ]
  },
  {
    id: 'builtin:docs-drift',
    favLabel: '文档巡检',
    favMark: 'plain',
    name: '架构文档与实现漂移校准',
    description: '对照源码与核心文档逐项核查模块边界、IPC 契约与目录清单',
    meta: '开箱剧本 · 免手写长 Prompt',
    prompt: '请对照当前工作区的源码实现与 {{doc}}，核查接口契约、模块依赖与目录说明的漂移缺口，输出精确的修补清单。',
    variables: [
      {
        key: 'doc',
        label: '目标文档',
        defaultValue: 'docs/ARCHITECTURE.md',
        options: ['docs/ARCHITECTURE.md', 'docs/API.md', 'docs/graph/INVENTORY.md'],
        required: true
      }
    ],
    output: 'issue',
    outputMode: 'issue_on_alert',
    sentence: [
      { kind: 'text', text: '对照' },
      { kind: 'workdir' },
      { kind: 'text', text: '的源码与' },
      { kind: 'var', key: 'doc', mono: true },
      { kind: 'text', text: '，由' },
      { kind: 'agent' },
      { kind: 'text', text: '输出修补清单 · ' },
      { kind: 'output' }
    ]
  },
  {
    id: 'builtin:arch-council',
    favLabel: '架构会诊',
    favMark: 'plain',
    name: '重构前 3 视角脑内会诊',
    description: '多视角只读评估重构风险、不可打破契约与分阶段落地顺序',
    meta: '开箱剧本 · 只读多视角研判',
    prompt: '请针对当前工作区即将开展的架构重构，召唤 {{panel}} 三个视角进行 {{rounds}}，梳理冻结契约、潜在回归点与分阶段验收门。',
    variables: [
      {
        key: 'panel',
        label: '会诊视角',
        defaultValue: '架构师 + 红队 + 性能',
        options: ['架构师 + 红队 + 性能', 'UI 主美 + 产品 + 工程', '并发安全 + 持久化 + 测试']
      },
      {
        key: 'rounds',
        label: '质询轮次',
        defaultValue: '2 轮交叉质询',
        options: ['1 轮独立研判', '2 轮交叉质询']
      }
    ],
    output: 'issue',
    outputMode: 'log_only',
    sentence: [
      { kind: 'text', text: '针对' },
      { kind: 'workdir' },
      { kind: 'text', text: '召唤' },
      { kind: 'var', key: 'panel' },
      { kind: 'text', text: '做' },
      { kind: 'var', key: 'rounds' },
      { kind: 'text', text: '，由' },
      { kind: 'agent' },
      { kind: 'text', text: '主持 · ' },
      { kind: 'output' }
    ]
  }
]

export interface PatrolTemplatePreset {
  name: string
  prompt: string
  description: string
  scheduleMinutes: number
  changeGate: PatrolChangeGate
  quotaGuard: 'off' | 'tier2' | 'tier3'
  output: 'issue' | 'run_only'
  outputMode: AutomationOutputMode
}

export const PATROL_TEMPLATES: readonly PatrolTemplatePreset[] = [
  {
    name: 'Git 站会摘要',
    prompt: '回顾最近提交，总结重要变更。',
    description: '跟踪仓库新提交，自动整理站会变更摘要',
    scheduleMinutes: 60,
    changeGate: 'git_new_commit',
    quotaGuard: 'tier3',
    output: 'issue',
    outputMode: 'always_issue'
  },
  {
    name: '风险扫描',
    prompt: '检查最近的代码改动，识别高风险位置并给出修复建议。',
    description: '检测工作区或提交变动中的高危隐患',
    scheduleMinutes: 60,
    changeGate: 'git_dirty_or_commit',
    quotaGuard: 'tier3',
    output: 'issue',
    outputMode: 'issue_on_alert'
  },
  {
    name: '文档同步检查',
    prompt: '对照实现与文档，报告缺口。',
    description: '核查源码变更与文档之间的漂移缺口',
    scheduleMinutes: 1440,
    changeGate: 'git_new_commit',
    quotaGuard: 'tier3',
    output: 'issue',
    outputMode: 'issue_on_alert'
  },
  {
    name: '发布简报',
    prompt: '把近期的功能、修复与工程改进整理成发布说明。',
    description: '汇总近期可发布条目并静默归档到运行历史',
    scheduleMinutes: 1440,
    changeGate: 'git_new_commit',
    quotaGuard: 'tier3',
    output: 'run_only',
    outputMode: 'log_only'
  }
]

export type PlaybookItem =
  | {
    source: 'user'
    id: string
    name: string
    description: string
    meta: string
    favLabel: string
    favMark: PlaybookFavMark
    prompt: string
    workdir: string
    agentId?: string
    thinking?: AgentThinking
    variables: PlaybookVariable[]
    pinned: boolean
    output: 'issue' | 'run_only'
    outputMode: AutomationOutputMode
    raw: Automation
    sentence: SentencePart[]
  }
  | {
    source: 'builtin'
    id: string
    name: string
    description: string
    meta: string
    favLabel: string
    favMark: PlaybookFavMark
    prompt: string
    workdir: string
    agentId?: string
    thinking?: AgentThinking
    variables: PlaybookVariable[]
    pinned: boolean
    output: 'issue' | 'run_only'
    outputMode: AutomationOutputMode
    raw?: undefined
    sentence: SentencePart[]
  }

export function isPlaybook(item: Automation): boolean {
  return item.kind === 'playbook'
}

export function resolveOutputMode(item: Pick<Automation, 'outputMode' | 'output'>): AutomationOutputMode {
  if (item.outputMode === 'always_issue' || item.outputMode === 'issue_on_alert' || item.outputMode === 'log_only') {
    return item.outputMode
  }
  return item.output === 'run_only' ? 'log_only' : 'always_issue'
}

export function outputPairFromMode(mode: AutomationOutputMode): { output: 'issue' | 'run_only'; outputMode: AutomationOutputMode } {
  if (mode === 'log_only') return { output: 'run_only', outputMode: 'log_only' }
  if (mode === 'issue_on_alert') return { output: 'issue', outputMode: 'issue_on_alert' }
  return { output: 'issue', outputMode: 'always_issue' }
}

export function outputModeFromSelectValue(value: string): { output: 'issue' | 'run_only'; outputMode: AutomationOutputMode } {
  if (value === 'run_only' || value === 'log_only') return { output: 'run_only', outputMode: 'log_only' }
  if (value === 'issue_on_alert') return { output: 'issue', outputMode: 'issue_on_alert' }
  return { output: 'issue', outputMode: 'always_issue' }
}

export function selectValueFromOutput(item: Pick<Automation, 'outputMode' | 'output'>): 'issue' | 'issue_on_alert' | 'run_only' {
  const mode = resolveOutputMode(item)
  if (mode === 'log_only') return 'run_only'
  if (mode === 'issue_on_alert') return 'issue_on_alert'
  return 'issue'
}

export function extractPromptVariableKeys(prompt: string): string[] {
  const keys: string[] = []
  const seen = new Set<string>()
  const re = /\{\{([a-zA-Z0-9_-]{1,40})\}\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(prompt)) !== null) {
    if (!seen.has(m[1])) {
      seen.add(m[1])
      keys.push(m[1])
    }
  }
  return keys
}

export function mergePlaybookVariables(prompt: string, declared?: PlaybookVariable[]): PlaybookVariable[] {
  const base = Array.isArray(declared) ? declared.map((item) => ({ ...item })) : []
  const seen = new Set(base.map((item) => item.key))
  for (const key of extractPromptVariableKeys(prompt)) {
    if (seen.has(key)) continue
    seen.add(key)
    base.push({ key, label: key, defaultValue: '' })
  }
  return base
}

export function buildPlaybookSentence(name: string, prompt: string, variables: PlaybookVariable[]): SentencePart[] {
  const matchedPreset = BUILTIN_PLAYBOOKS.find((preset) => {
    if (preset.name !== name) return false
    const keys = new Set(variables.map((v) => v.key))
    return preset.variables.every((v) => keys.has(v.key))
  })
  if (matchedPreset) return matchedPreset.sentence

  const parts: SentencePart[] = [{ kind: 'text', text: '在' }, { kind: 'workdir' }]
  if (variables.length > 0) {
    parts.push({ kind: 'text', text: '按' })
    variables.forEach((variable, index) => {
      if (index > 0) parts.push({ kind: 'text', text: '、' })
      parts.push({ kind: 'text', text: `${variable.label}` })
      parts.push({ kind: 'var', key: variable.key })
    })
  }
  parts.push(
    { kind: 'text', text: '，由' },
    { kind: 'agent' },
    { kind: 'text', text: '执行 · ' },
    { kind: 'output' }
  )
  void prompt
  return parts
}

export function toPlaybookItem(item: Automation): PlaybookItem {
  const variables = mergePlaybookVariables(item.prompt, item.variables)
  const outputMode = resolveOutputMode(item)
  return {
    source: 'user',
    id: item.id,
    name: item.name,
    description: item.description ?? '',
    meta: item.lastRunAt ? `最近运行 · ${formatRelativeShort(item.lastRunAt)}` : '自建剧本',
    favLabel: item.name,
    favMark: item.pinned ? 'pinned' : 'plain',
    prompt: item.prompt,
    workdir: item.workdir || ACTIVE_WORKSPACE_TOKEN,
    agentId: item.agentId,
    thinking: item.thinking,
    variables,
    pinned: Boolean(item.pinned),
    output: item.output,
    outputMode,
    raw: item,
    sentence: buildPlaybookSentence(item.name, item.prompt, variables)
  }
}

export function builtinToPlaybookItem(preset: BuiltinPlaybookPreset): PlaybookItem {
  return {
    source: 'builtin',
    id: preset.id,
    name: preset.name,
    description: preset.description,
    meta: preset.meta,
    favLabel: preset.favLabel,
    favMark: preset.favMark,
    prompt: preset.prompt,
    workdir: ACTIVE_WORKSPACE_TOKEN,
    variables: preset.variables.map((v) => ({ ...v })),
    pinned: true,
    output: preset.output,
    outputMode: preset.outputMode,
    sentence: preset.sentence
  }
}

export function interpolatePromptPreview(
  prompt: string,
  variables: PlaybookVariable[],
  values: Record<string, string>
): string {
  let result = prompt
  for (const variable of variables) {
    const val = (values[variable.key] ?? variable.defaultValue ?? '').trim()
    if (val) result = result.split(`{{${variable.key}}}`).join(val)
  }
  for (const [key, val] of Object.entries(values)) {
    if (typeof val === 'string' && val.trim()) {
      result = result.split(`{{${key}}}`).join(val.trim())
    }
  }
  return result
}

export function pad2(num: number): string {
  return String(Math.max(0, Math.floor(num))).padStart(2, '0')
}

export function formatScheduleLabel(schedule: PatrolSchedule | undefined, scheduleMinutes: number): string {
  if (!schedule || schedule.mode === 'interval') {
    const mins = Math.max(1, Math.round(schedule?.mode === 'interval' ? schedule.minutes : scheduleMinutes || 60))
    if (mins === 60) return '每小时'
    if (mins === 1440) return '每 24 小时'
    if (mins % 60 === 0 && mins < 1440) return `每 ${mins / 60} 小时`
    return `每 ${mins} 分钟`
  }
  if (schedule.mode === 'daily') return `每日 ${pad2(schedule.hour)}:${pad2(schedule.minute)}`
  return `工作日 ${pad2(schedule.hour)}:${pad2(schedule.minute)}`
}

export function formatGateLabel(gate: PatrolChangeGate | undefined): string {
  if (gate === 'git_new_commit') return 'Git 新提交'
  if (gate === 'git_dirty_or_commit') return 'HEAD 或工作区改动'
  return '总是执行（无门控）'
}

export function formatGateShort(gate: PatrolChangeGate | undefined): string {
  if (gate === 'git_new_commit') return '新提交'
  if (gate === 'git_dirty_or_commit') return '脏/提交'
  return '无门控'
}

export function formatQuotaLabel(guard: Automation['quotaGuard']): string {
  if (guard === 'tier2') return '≤二档偏低熔断'
  if (guard === 'off') return '关闭熔断'
  return '≤三档告急熔断'
}

export function formatOutputModeLabel(mode: AutomationOutputMode): string {
  if (mode === 'issue_on_alert') return '仅异常建 Issue'
  if (mode === 'log_only') return '仅写入历史'
  return '每次建 Issue'
}

export function formatAgentName(agentId: string | undefined, agents: AgentInfo[]): string {
  if (!agentId) return '默认后端'
  const found = agents.find((a) => a.id === agentId)
  return found ? found.name : agentId
}

export function formatAgentFull(agentId: string | undefined, agents: AgentInfo[]): string {
  if (!agentId) return '默认（zcode）'
  const found = agents.find((a) => a.id === agentId)
  return found ? `${found.name} (${found.backend})` : agentId
}

export function formatRelativeShort(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const diff = Math.max(0, Date.now() - ts)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  return `${days} 天前`
}

export function formatNextRunLabel(item: Pick<Automation, 'enabled' | 'nextRunAt'>): string {
  if (!item.enabled) return '已暂停'
  if (!item.nextRunAt) return '待调度'
  const d = new Date(item.nextRunAt)
  if (!Number.isFinite(d.getTime())) return '待调度'
  const now = new Date()
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (d.toDateString() === now.toDateString()) return `下次 ${hm}`
  return `下次 ${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

export function formatShortClock(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const d = new Date(ts)
  if (!Number.isFinite(d.getTime())) return ''
  const now = new Date()
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  return d.toDateString() === now.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

export function formatDurationCompact(start?: number, end?: number): string {
  if (!start || !end || end < start) return ''
  const s = Math.max(1, Math.round((end - start) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return `${m}m${s % 60}s`
}

export type RunStatusIconKind = 'dot' | 'check' | 'alert' | 'x' | 'ban' | 'pause'

export function runStatusMeta(status?: AutomationRunStatus): {
  label: string
  icon?: RunStatusIconKind
  pillClass: string
  tickClass: string
} {
  switch (status) {
    case 'running':
      return { label: '执行中', icon: 'dot', pillClass: 'run', tickClass: 't-run' }
    case 'ok':
      return { label: '通过', icon: 'check', pillClass: 'ok', tickClass: 't-ok' }
    case 'alert':
      return { label: '异常告警', icon: 'alert', pillClass: 'warn', tickClass: 't-alert' }
    case 'failed':
      return { label: '执行失败', icon: 'x', pillClass: 'err', tickClass: 't-fail' }
    case 'skipped_no_change':
      return { label: '零消耗跳过', icon: 'ban', pillClass: '', tickClass: 't-skip' }
    case 'skipped_quota_low':
      return { label: '配额熔断', icon: 'pause', pillClass: 'violet', tickClass: 't-quota' }
    default:
      return { label: '待触发', pillClass: '', tickClass: 't-skip' }
  }
}

export type PipelineNodeState = 'st-ok' | 'st-run' | 'st-stop' | 'st-warn' | 'st-err' | 'st-dead'
export type PipelineLineState = 'ok' | 'active' | 'warn' | 'muted' | 'dead'

export type PipelineGlyph = 'gate' | 'ban' | 'quota' | 'pause'

export interface PipelineProjection {
  mode: 'live' | 'replay' | 'dryrun'
  statusKind: 'run' | 'ok' | 'alert' | 'failed' | 'skip' | 'quota' | 'idle' | 'paused'
  n1: PipelineNodeState
  n2: PipelineNodeState
  n3: PipelineNodeState
  n4: PipelineNodeState
  n2Glyph: PipelineGlyph
  n3Glyph: PipelineGlyph
  n1Sub: string
  n2Sub: string
  n3Sub: string
  n4Sub: string
  l12: PipelineLineState
  l23: PipelineLineState
  l34: PipelineLineState
  l4ok: PipelineLineState
  l4al: PipelineLineState
  branch: 'ok' | 'alert' | 'none' | 'pending'
  shortCircuited: boolean
  summary: string
  issueIdentifier?: string
  taskId?: string
  timeLabel?: string
}

export function projectPipelineState(params: {
  patrol: Automation
  agentLabel: string
  runs: AutomationRunRecord[]
  replayRun: AutomationRunRecord | null
  dryRun: AutomationDryRunResult | null
}): PipelineProjection {
  const { patrol, agentLabel, runs, replayRun, dryRun } = params
  const outputMode = resolveOutputMode(patrol)

  if (dryRun) {
    const stop = dryRun.stopAt
    const shortCircuited = stop !== 'none'
    const n1: PipelineNodeState = stop === 'disabled' ? 'st-stop' : 'st-ok'
    const n2: PipelineNodeState = stop === 'disabled'
      ? 'st-dead'
      : stop === 'workdir' || stop === 'git_gate'
        ? 'st-stop'
        : 'st-ok'
    const n3: PipelineNodeState = (stop === 'disabled' || stop === 'workdir' || stop === 'git_gate')
      ? 'st-dead'
      : stop === 'quota_guard'
        ? 'st-warn'
        : 'st-ok'
    const n4: PipelineNodeState = shortCircuited ? 'st-dead' : 'st-ok'
    return {
      mode: 'dryrun',
      statusKind: stop === 'git_gate' ? 'skip' : stop === 'quota_guard' ? 'quota' : stop === 'none' ? 'ok' : 'paused',
      n1,
      n2,
      n3,
      n4,
      n2Glyph: stop === 'git_gate' || stop === 'workdir' ? 'ban' : 'gate',
      n3Glyph: stop === 'quota_guard' ? 'pause' : 'quota',
      n1Sub: patrol.enabled ? formatNextRunLabel(patrol) : '已暂停',
      n2Sub: dryRun.gitNote || formatGateLabel(patrol.changeGate),
      n3Sub: dryRun.quotaNote || formatQuotaLabel(patrol.quotaGuard),
      n4Sub: shortCircuited ? '预计零消耗跳过' : (dryRun.agentNote || agentLabel),
      l12: n1 === 'st-stop' ? 'dead' : 'ok',
      l23: n2 === 'st-stop' || n2 === 'st-dead' ? 'dead' : 'ok',
      l34: shortCircuited ? 'dead' : 'ok',
      l4ok: shortCircuited ? 'dead' : 'muted',
      l4al: shortCircuited ? 'dead' : 'muted',
      branch: 'none',
      shortCircuited,
      summary: dryRun.summary
    }
  }

  const targetRun = replayRun ?? runs[0]
  const mode: 'live' | 'replay' = replayRun ? 'replay' : 'live'

  if (!targetRun) {
    if (!patrol.enabled) {
      return {
        mode,
        statusKind: 'paused',
        n1: 'st-stop',
        n2: 'st-dead',
        n3: 'st-dead',
        n4: 'st-dead',
        n2Glyph: 'gate',
        n3Glyph: 'quota',
        n1Sub: '已暂停 · 点击启用',
        n2Sub: patrol.workdir ? '门控待命' : '待配置工作区',
        n3Sub: formatQuotaLabel(patrol.quotaGuard),
        n4Sub: '未启动',
        l12: 'dead',
        l23: 'dead',
        l34: 'dead',
        l4ok: 'dead',
        l4al: 'dead',
        branch: 'none',
        shortCircuited: true,
        summary: patrol.lastSummary || '值班已暂停，启用后按日程触发'
      }
    }
    const statusFromItem = patrol.lastStatus
    const isRunning = statusFromItem === 'running'
    const isAlert = statusFromItem === 'alert'
    const isFailed = statusFromItem === 'failed'
    const isSkip = statusFromItem === 'skipped_no_change'
    const isQuota = statusFromItem === 'skipped_quota_low'
    const shortCircuited = isSkip || isQuota
    return {
      mode,
      statusKind: isRunning ? 'run' : isAlert ? 'alert' : isFailed ? 'failed' : isSkip ? 'skip' : isQuota ? 'quota' : 'idle',
      n1: 'st-ok',
      n2: isSkip ? 'st-stop' : 'st-ok',
      n3: isSkip ? 'st-dead' : isQuota ? 'st-warn' : 'st-ok',
      n4: shortCircuited ? 'st-dead' : isRunning ? 'st-run' : isFailed ? 'st-err' : 'st-ok',
      n2Glyph: isSkip ? 'ban' : 'gate',
      n3Glyph: isQuota ? 'pause' : 'quota',
      n1Sub: formatNextRunLabel(patrol),
      n2Sub: patrol.workdir ? formatGateShort(patrol.changeGate) : '未绑定目录',
      n3Sub: formatQuotaLabel(patrol.quotaGuard),
      n4Sub: isRunning ? '正在执行…' : isFailed ? '上次执行失败' : '等待触发',
      l12: 'ok',
      l23: isSkip ? 'dead' : 'ok',
      l34: shortCircuited ? 'dead' : isRunning ? 'active' : 'ok',
      l4ok: shortCircuited ? 'dead' : statusFromItem === 'ok' ? 'ok' : 'muted',
      l4al: shortCircuited ? 'dead' : (isAlert || isFailed) ? 'warn' : 'muted',
      branch: statusFromItem === 'ok' ? 'ok' : (isAlert || isFailed) ? 'alert' : 'pending',
      shortCircuited,
      summary: patrol.lastSummary || `策略：${formatOutputModeLabel(outputMode)} · 暂无历史运行记录`
    }
  }

  const st = targetRun.status
  const isSkip = st === 'skipped_no_change'
  const isQuota = st === 'skipped_quota_low'
  const isRun = st === 'running'
  const isAlert = st === 'alert'
  const isFailed = st === 'failed'
  const shortCircuited = isSkip || isQuota
  const dur = formatDurationCompact(targetRun.startedAt, targetRun.finishedAt)
  const branch: PipelineProjection['branch'] = shortCircuited
    ? 'none'
    : (isAlert || (isFailed && Boolean(targetRun.issueId)))
      ? 'alert'
      : st === 'ok'
        ? 'ok'
        : isFailed
          ? 'alert'
          : 'pending'

  return {
    mode,
    statusKind: isRun ? 'run' : isAlert ? 'alert' : isFailed ? 'failed' : isSkip ? 'skip' : isQuota ? 'quota' : 'ok',
    n1: patrol.enabled || mode === 'replay' ? 'st-ok' : 'st-stop',
    n2: isSkip ? 'st-stop' : 'st-ok',
    n3: isSkip ? 'st-dead' : isQuota ? 'st-warn' : 'st-ok',
    n4: shortCircuited ? 'st-dead' : isRun ? 'st-run' : isFailed ? 'st-err' : 'st-ok',
    n2Glyph: isSkip ? 'ban' : 'gate',
    n3Glyph: isQuota ? 'pause' : 'quota',
    n1Sub: mode === 'replay' ? (formatShortClock(targetRun.startedAt) || '历史时刻') : formatNextRunLabel(patrol),
    n2Sub: targetRun.gitNote || (isSkip ? '未变化 · 零消耗跳过' : formatGateShort(patrol.changeGate)),
    n3Sub: isSkip ? '未检测' : (targetRun.quotaNote || formatQuotaLabel(patrol.quotaGuard)),
    n4Sub: shortCircuited ? '未启动' : isRun ? '正在执行…' : isFailed ? '执行失败' : dur ? `${agentLabel} · ${dur}` : agentLabel,
    l12: !patrol.enabled && mode === 'live' ? 'dead' : 'ok',
    l23: isSkip ? 'dead' : 'ok',
    l34: shortCircuited ? 'dead' : isRun ? 'active' : 'ok',
    l4ok: shortCircuited ? 'dead' : branch === 'ok' ? 'ok' : 'muted',
    l4al: shortCircuited ? 'dead' : branch === 'alert' ? 'warn' : 'muted',
    branch,
    shortCircuited,
    summary: targetRun.summary || (isRun ? '正在执行中…' : '已完成'),
    issueIdentifier: targetRun.issueIdentifier,
    taskId: targetRun.taskId,
    timeLabel: formatShortClock(targetRun.startedAt)
  }
}

export function basenameOfPath(dir: string): string {
  const clean = dir.replace(/[\\/]+$/, '')
  if (!clean) return dir
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || clean
}

export function collectWorkspaceOptions(
  currentWorkspace: string,
  recentWorkspaces: readonly string[] | undefined,
  items: readonly Automation[]
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (dir: string | undefined) => {
    const trimmed = (dir ?? '').trim()
    if (!trimmed || trimmed === ACTIVE_WORKSPACE_TOKEN) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(trimmed)
  }
  push(currentWorkspace)
  if (recentWorkspaces) {
    for (const dir of recentWorkspaces) push(dir)
  }
  for (const item of items) push(item.workdir)
  return out
}
