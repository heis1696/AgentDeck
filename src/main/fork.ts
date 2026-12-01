// 会话分叉（Fork）：纯 Node 辅助模块（派生标题、原生/快照模式判定、只读上下文快照提取）。
// 严禁 import electron，便于 runner / IPC / 冒烟测试共用。
import { backendSupportsNativeFork, type Issue, type Task, type TaskEvent, type TaskForkMode, type ToolEditMeta } from '../shared/types'
import type { AgentBackend } from './backends/types'

const SNAPSHOT_MAX_CHARS = 5_500
const ORIGIN_PROMPT_MAX_CHARS = 1_200
const TURNS_BUDGET_CHARS = 3_400
const TURN_REPLY_MAX_CHARS = 1_000
const TURN_USER_MAX_CHARS = 400
const MAX_TOUCHED_FILES = 20

function clipText(text: string, maxChars: number): string {
  const clean = text.trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`
}

/** 从新需求首行派生简洁标题（剥除常见 Markdown 标记，超 72 字截断） */
export function deriveForkTitle(prompt: string, sourceTitle?: string): string {
  const firstLine = prompt.trim().split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
  const cleaned = firstLine.replace(/^#{1,6}\s*/, '').replace(/[*`~_>]+/g, '').replace(/\s+/g, ' ').trim()
  const base = (cleaned || firstLine).slice(0, 72)
  if (base) return base
  const fallbackSource = sourceTitle?.trim()
  return fallbackSource ? `Fork: ${fallbackSource.slice(0, 64)}` : 'Fork 新任务'
}

/**
 * 判定 Fork 执行模式：
 * 仅当源任务已落盘 sessionId、目标与源使用同一后端、且该后端声明支持原生 Fork 时走 'native'，
 * 其余（无 sessionId、跨后端、agy/dsh 等）一律走 'snapshot'。
 */
export function resolveForkMode(
  sourceTask: Pick<Task, 'backend' | 'sessionId'>,
  targetBackend: string,
  backend?: Pick<AgentBackend, 'supportsFork'>
): TaskForkMode {
  if (!sourceTask.sessionId?.trim()) return 'snapshot'
  if (sourceTask.backend !== targetBackend) return 'snapshot'
  const supports = backend ? backend.supportsFork === true : backendSupportsNativeFork(targetBackend)
  return supports ? 'native' : 'snapshot'
}

interface ExtractedTurn {
  user?: string
  assistant: string
}

function collectTurns(events: readonly TaskEvent[], fallbackResult?: string): ExtractedTurn[] {
  const turns: ExtractedTurn[] = []
  let currentUser: string | undefined
  let streamed = ''
  let lastFinal = ''

  const flush = () => {
    const assistant = (lastFinal || streamed).trim()
    if (assistant || currentUser) {
      turns.push({ ...(currentUser ? { user: currentUser } : {}), assistant })
    }
    currentUser = undefined
    streamed = ''
    lastFinal = ''
  }

  for (const event of events) {
    if (event.kind === 'user') {
      if (currentUser !== undefined || lastFinal || streamed) flush()
      const txt = event.text?.trim()
      if (txt) currentUser = txt
    } else if (event.kind === 'text' && event.text) {
      streamed += event.text
    } else if (event.kind === 'final' && event.text?.trim()) {
      lastFinal = event.text.trim()
      flush()
    }
  }
  if (currentUser !== undefined || lastFinal || streamed) flush()

  if (turns.length === 0 && fallbackResult?.trim()) {
    turns.push({ assistant: fallbackResult.trim() })
  }
  return turns.filter((t) => t.assistant.trim().length > 0 || (t.user && t.user.trim().length > 0))
}

function collectTouchedFiles(events: readonly TaskEvent[], gitStat?: string): string[] {
  const files: string[] = []
  const seen = new Set<string>()
  const pushFile = (raw: string | undefined) => {
    const clean = raw?.trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    files.push(clean)
  }

  for (const event of events) {
    if (event.kind !== 'tool' || !event.data || typeof event.data !== 'object') continue
    const edit = (event.data as { edit?: Partial<ToolEditMeta> }).edit
    if (edit && typeof edit.file === 'string') {
      pushFile(edit.file)
    }
  }

  if (gitStat) {
    for (const line of gitStat.split(/\r?\n/)) {
      const bar = line.indexOf('|')
      if (bar <= 0) continue
      pushFile(line.slice(0, bar))
    }
  }

  return files.slice(0, MAX_TOUCHED_FILES)
}

/**
 * 只读从原任务持久化事件日志与 Git 改动统计提取结构化上下文快照（对原会话 0 污染）：
 * - 来源 Issue/任务标识与后端
 * - 原任务初始目标（截 ≤ 1200 字）
 * - 最近关键对话回合（倒序填充 ≤ 3400 字）
 * - 关联改动文件列表（最多 20 个）
 * 总长严格封顶 5500 字，防止大日志把新会话首轮塞爆。
 */
export function buildForkSnapshotContext(
  sourceTask: Pick<Task, 'id' | 'title' | 'prompt' | 'workdir' | 'backend' | 'result' | 'gitStat'> | undefined,
  sourceIssue: Pick<Issue, 'identifier' | 'title'> | undefined,
  events: readonly TaskEvent[]
): string {
  if (!sourceTask) {
    return sourceIssue ? `来源：${sourceIssue.identifier} · ${sourceIssue.title}` : ''
  }
  const sections: string[] = []
  const headLabel = sourceIssue
    ? `${sourceIssue.identifier} · ${sourceIssue.title}`
    : sourceTask.title
  sections.push(`来源：${headLabel}（原后端：${sourceTask.backend}${sourceTask.workdir ? `，目录：${sourceTask.workdir}` : ''}）`)

  if (sourceTask.prompt?.trim()) {
    sections.push(`原任务初始目标：\n${clipText(sourceTask.prompt, ORIGIN_PROMPT_MAX_CHARS)}`)
  }

  const turns = collectTurns(events, sourceTask.result)
  if (turns.length > 0) {
    const selected: string[] = []
    let used = 0
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i]
      const parts: string[] = []
      if (t.user) parts.push(`- 提问：${clipText(t.user, TURN_USER_MAX_CHARS)}`)
      if (t.assistant) parts.push(`- 结论：${clipText(t.assistant, TURN_REPLY_MAX_CHARS)}`)
      const block = parts.join('\n')
      if (!block) continue
      if (selected.length > 0 && used + block.length > TURNS_BUDGET_CHARS) break
      selected.unshift(block)
      used += block.length
    }
    if (selected.length > 0) {
      sections.push(`最近关键对话精华（按时间顺序）：\n${selected.join('\n\n')}`)
    }
  }

  const touched = collectTouchedFiles(events, sourceTask.gitStat)
  if (touched.length > 0) {
    sections.push(`涉及/改动文件（共 ${touched.length} 个）：\n${touched.map((file) => `- ${file}`).join('\n')}`)
  }

  return clipText(sections.join('\n\n'), SNAPSHOT_MAX_CHARS)
}
