import type { AgentInfo } from '../../api'
import { THINKING_PROTOCOLS } from '../../../../shared/thinking'

/** v1 支持预设注入执行的后端面（Agent 表单的预设提示文案据此区分，非预设归属）：zcode（runtimeModel）/ claude（spawn env）/ pi（临时扩展 registerProvider） */
export const CONNECTION_BACKENDS = ['zcode', 'claude', 'pi']

/** 支持按会话零污染注入外部 MCP（Agent.attachedMcpServers）的后端面 */
export const SESSION_MCP_BACKENDS = ['claude', 'agy', 'codex', 'pi', 'workbuddy']

export interface BackendMeta {
  label: string
  sub: string
}

/** 8 大 CLI 平台卡片展示元数据（与 BACKEND_IDS 对齐） */
export const BACKEND_META: Record<string, BackendMeta> = {
  agy: { label: 'agy', sub: 'Antigravity' },
  codex: { label: 'codex', sub: 'OpenAI CLI' },
  claude: { label: 'claude', sub: 'Claude Code' },
  zcode: { label: 'zcode', sub: 'ZCode ACP' },
  opencode: { label: 'opencode', sub: 'OpenCode' },
  dsh: { label: 'dsh', sub: 'DeepSeek' },
  pi: { label: 'pi', sub: 'Pi Agent' },
  workbuddy: { label: 'workbuddy', sub: 'WorkBuddy' }
}

/** 思考强度档位（空 = 跟随平台默认；auto = 动态分诊师定档）；分段条用 shortLabel，提示用 label */
export const THINKING_OPTIONS: Array<{
  value: '' | 'auto' | 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  label: string
  shortLabel: string
}> = [
  { value: '', label: '跟随默认', shortLabel: '默认' },
  { value: 'auto', label: '动态（分诊师）', shortLabel: '动态' },
  { value: 'off', label: '关', shortLabel: '关' },
  { value: 'low', label: '低', shortLabel: '低' },
  { value: 'medium', label: '中', shortLabel: '中' },
  { value: 'high', label: '高', shortLabel: '高' },
  { value: 'xhigh', label: '超高', shortLabel: '超高' },
  { value: 'max', label: '极致', shortLabel: '极致' }
]

export const THINKING_LABELS: Record<string, string> = {
  auto: '动态',
  off: '关',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '极致'
}

/** 思考协议下拉：空 = 自动（按后端与模型名判断）；协议表各项；custom = 自定义档位列表 */
export const PROTOCOL_OPTIONS: Array<{ value: '' | 'custom' | string; label: string }> = [
  { value: '', label: '自动（按后端与模型名判断）' },
  ...THINKING_PROTOCOLS.map((p) => ({ value: p.id, label: `${p.label} · ${p.levels.join('/')}` })),
  { value: 'custom', label: '自定义档位…' }
]

export type AgentMainTab = 'team' | 'system' | 'presets' | 'builtin'
export type AgentRoleFilter = 'all' | 'leader' | 'consult' | 'readonly' | 'derived'
export type StudioRailTab = 'forge' | 'reviews' | 'revs'

export interface PresetProbeStatus {
  ok: boolean
  modelCount?: number
  error?: string
}

/** 长文本截断展示 */
export function briefText(s: string, max = 160): string {
  return s.length > max ? s.slice(0, max) + '…' : s
}

/** 数组内容相等（顺序敏感） */
function sameList(a?: string[], b?: string[]): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false
  }
  return true
}

/** 判断设计工作台草稿相对原始对象是否有未保存修改 */
export function isAgentDirty(draft: AgentInfo, original: AgentInfo | null): boolean {
  if (!original) return true
  return (
    draft.name !== original.name ||
    (draft.role ?? '') !== (original.role ?? '') ||
    (draft.note ?? '') !== (original.note ?? '') ||
    draft.color !== original.color ||
    draft.backend !== original.backend ||
    (draft.model ?? '') !== (original.model ?? '') ||
    (draft.presetId ?? '') !== (original.presetId ?? '') ||
    (draft.thinking ?? '') !== (original.thinking ?? '') ||
    (draft.thinkingProtocol ?? '') !== (original.thinkingProtocol ?? '') ||
      draft.maxConcurrentTasks !== original.maxConcurrentTasks ||
    Boolean(draft.sharedWorkspace) !== Boolean(original.sharedWorkspace) ||
    (draft.systemPrompt ?? '') !== (original.systemPrompt ?? '') ||
    (draft.groupId ?? '') !== (original.groupId ?? '') ||
    !sameList(draft.subordinates, original.subordinates) ||
    !sameList(draft.consultants, original.consultants) ||
    !sameList(draft.attachedMcpServers, original.attachedMcpServers)
  )
}
