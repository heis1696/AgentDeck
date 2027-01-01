export interface TodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

export const TODO_MAX_ITEMS = 50
export const TODO_MAX_CONTENT = 300

/** MCP 写入与历史回放共用。空数组表示清空，非法快照整体拒绝。 */
export function parseTodoItems(value: unknown): TodoItem[] | null {
  if (!Array.isArray(value) || value.length > TODO_MAX_ITEMS) return null
  const items: TodoItem[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const { content, status } = item
    if (typeof content !== 'string' || !content.trim() || content.length > TODO_MAX_CONTENT) return null
    if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') return null
    items.push({ content: content.trim(), status })
  }
  return items
}
