import type { TaskEvent } from '../../../shared/types'
import { jsonObject, jsonString, toolEvent, type JsonObject } from '../cli-common'
import { parseEditMeta } from '../edit-meta'
import type { BackendSessionEvents } from '../types'

const MAX_MESSAGE_BYTES = 2 * 1024 * 1024
const MAX_MESSAGE_ITEMS = 1024
const MAX_TOOL_ITEMS = 128
const MAX_TOOL_ARGS = 16_000

export class CodexTurnEvents {
  private readonly tools = new Map<string, { name: string; args: string }>()
  private readonly texts: string[] = []
  private size = 0

  constructor(private readonly events: Partial<Pick<BackendSessionEvents, 'onEvent' | 'onContextUsage'>>) {}

  get response(): string { return this.texts.at(-1) ?? '' }
  get delegationText(): string { return this.texts.join('\n') }

  emit(event: Omit<TaskEvent, 'seq' | 'ts'>): void {
    this.events.onEvent?.({ ...event, ts: Date.now() })
  }

  item(method: string, item: JsonObject): void {
    if (method !== 'item/started' && method !== 'item/completed') return
    const id = jsonString(item.id)
    const completed = method === 'item/completed'
    if (item.type === 'contextCompaction') {
      this.emit({ kind: 'status', text: completed ? '✦ Codex 已压缩会话上下文' : '✦ Codex 正在压缩会话上下文…' })
      if (completed) this.events.onContextUsage?.({ compactEvent: true })
      return
    }
    if (item.type === 'agentMessage' && completed) {
      const text = jsonString(item.text)
      if (!text) return
      this.size += Buffer.byteLength(text)
      if (this.size > MAX_MESSAGE_BYTES || this.texts.length >= MAX_MESSAGE_ITEMS) throw new Error('Codex 回合回复超过上限')
      this.texts.push(text)
      this.emit({ kind: 'text', text: this.texts.length > 1 ? '\n\n' + text : text })
      return
    }
    if (!id) return
    const tool = this.tools.get(id) ?? this.tool(item)
    if (!tool) return
    const { name, args } = tool
    const edit = parseEditMeta(name, args)
    if (!completed) {
      if (this.tools.size < MAX_TOOL_ITEMS) this.tools.set(id, tool)
      this.emit(toolEvent('started', name, { toolId: id, args: args.slice(0, 200) }, edit))
      return
    }
    this.tools.delete(id)
    const preview = jsonString(item.aggregatedOutput, jsonString(jsonObject(item.error).message))
    this.emit(toolEvent('result', name, { toolId: id, ok: item.status !== 'failed' && item.exitCode !== -1,
      preview: preview.slice(0, 300) }, edit))
  }

  private tool(item: JsonObject): { name: string; args: string } | undefined {
    switch (item.type) {
      case 'commandExecution':
        return { name: 'Bash', args: jsonString(item.command).slice(0, MAX_TOOL_ARGS) }
      case 'mcpToolCall':
        return { name: jsonString(item.tool, 'mcp'), args: JSON.stringify(item.arguments ?? null).slice(0, MAX_TOOL_ARGS) }
      case 'fileChange':
        return { name: 'FileChange', args: JSON.stringify(item.changes ?? null).slice(0, MAX_TOOL_ARGS) }
      default:
        return undefined
    }
  }
}
