import type { TaskEvent } from '../../../../shared/types'
import { classifyTool } from '../../hooks/turnModel'
import type { DockEditMetadata } from '../../ui/interaction-center'

// Renderer display labels for the tools declared in main/mcp-delegation-server/tool-names.ts.
const agentDeckLabels = new Map(Object.entries({
  ask_user: '询问用户',
  browser: '内置浏览器',
  context: '读取上下文',
  todo: '更新待办清单',
  read_guidance: '读取执行指引',
  dispatch_worker: '派发子任务',
  followup_worker: '追问队员',
  submit_review: '提交审核',
  merge_reviewed: '合入已审核交付',
  read_report: '读取交付报告',
  read_parent_task: '读取上级任务',
  record_round: '记录迭代轮次',
  consult_captain: '咨询领队',
  investigate: '发起调查',
  borrow_worker: '借调队员',
  handoff_phase: '移交接力阶段',
  register_relay_plan: '登记接力计划',
  memory_read: '读取记忆',
  memory_search: '查找记忆',
  memory_upsert: '保存记忆',
  memory_delete: '删除记忆',
  worker_reviews: '查看队员评审',
  clone_worker: '复制队员',
  tune_worker: '调整队员',
  retire_worker: '退役队员',
  toggle_prototype: '切换原型状态',
  convene_council: '召集圆桌讨论',
  conclude_relay: '收尾接力',
  family_note_add: '添加家族备注',
  family_note_update: '更新家族备注',
  family_note_delete: '删除家族备注'
}))

const localLabels = new Map(Object.entries({
  read: '读取文件', read_file: '读取文件', readfile: '读取文件',
  grep: '搜索内容', glob: '匹配文件', ls: '列出目录',
  bash: '执行命令', shell: '执行命令', exec_command: '执行命令',
  edit: '编辑文件', write: '写入文件', apply_patch: '应用补丁', applypatch: '应用补丁'
}))

const readableName = (name: string) => name.replace(/[_-]+/g, ' ').trim() || name

export function describeTool(rawName = '') {
  const name = rawName.trim()
  const normalized = name.toLowerCase()
  const prefix = /^(?:mcp__agentdeck__|mcp_agentdeck_|agentdeck__|agentdeck:|agentdeck\/)/i.exec(name)
  const tool = prefix ? name.slice(prefix[0].length) : name
  const internalLabel = agentDeckLabels.get(tool.toLowerCase().replace(/^agentdeck_/, ''))
  if (prefix || (normalized.startsWith('agentdeck_') && internalLabel)) {
    return { rawName, label: internalLabel || readableName(tool), source: `AgentDeck · ${tool}`, kind: 'mcp' as const }
  }
  const external = /^mcp__(.+?)__(.+)$/i.exec(name)
  if (external) {
    const [, server, toolName] = external
    return { rawName, label: readableName(toolName), source: `${server} · ${toolName}`, kind: 'mcp' as const }
  }
  if (normalized === 'mcp') return { rawName, label: '调用工具', source: '', kind: 'mcp' as const }
  return { rawName, label: localLabels.get(normalized) || name || '工具', source: '', kind: classifyTool(name) }
}

export function toolLogData(event: TaskEvent) {
  return (event.data ?? {}) as {
    phase?: string
    toolId?: unknown
    args?: unknown
    preview?: unknown
    ok?: boolean
    durationMs?: number
    edit?: DockEditMetadata
  }
}

export function workToolKey(event: TaskEvent, toolId: unknown): string | undefined {
  if (typeof toolId !== 'string' || !toolId.trim()) return undefined
  return JSON.stringify([event.execution?.runId, event.execution?.turnId, toolId])
}

/** Claude can omit a result name. Only consider preceding starts in this worklog and execution. */
export function resolveWorkToolNames(work: readonly TaskEvent[]) {
  const starts = new Map<string, string | null>()
  const resolved = new Map<TaskEvent, string>()
  for (const event of work) {
    if (event.kind !== 'tool') continue
    const { phase, toolId } = toolLogData(event)
    const key = workToolKey(event, toolId)
    if (!key) continue
    const name = event.text?.trim() ? event.text : undefined
    const startedName = starts.get(key)
    if (phase === 'started' && name) {
      starts.set(key, startedName === undefined || startedName === name ? name : null)
    } else if (phase === 'result' && !name && startedName) {
      resolved.set(event, startedName)
    }
  }
  return resolved
}

export function toolSnapshotText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value == null) return ''
  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return ''
  }
}
