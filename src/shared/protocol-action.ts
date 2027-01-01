import type { BorrowGrant, BorrowMode } from './borrow'
import type { DispatchDecision } from './dispatch-identity'
import type { RelayConclusionStatus } from './family'
import type { TodoItem } from './todo'
import type { ThinkingLevel } from './types'

/** MCP 结构化协作动作快照：主进程落盘于 `event.data.action`，渲染层按与 XML 相同的特殊卡片/芯片渲染 */
export type ProtocolActionData =
  | { kind: 'todo'; todos: TodoItem[] }
  | { kind: 'ask_user'; questionId: string; title?: string; description?: string; questions: Array<{ question: string; options: string[]; multiSelect?: boolean; allowCustom?: boolean }> }
  | {
      kind: 'delegate'
      to: string
      reason?: string
      prompt: string
      childId?: string
      thinking?: ThinkingLevel
      isolatedWorktree?: boolean
    }
  | {
      kind: 'followup'
      to: string
      childId: string
      reason?: string
      prompt: string
      thinking?: ThinkingLevel
      isolatedWorktree?: boolean
    }
  | {
      kind: 'continue'
      mode?: import('./relay-progress').RelayMode
      start: 'auto' | 'parked'
      brief: string
      thinking?: ThinkingLevel
    }
  | {
      kind: 'conclude_relay'
      status: RelayConclusionStatus
      summary: string
      completedPhases?: string[]
      remainingPhases?: string[]
    }
  | {
      kind: 'family_note'
      op: 'add' | 'update' | 'delete'
      noteId?: string
      content?: string
      authorName?: string
    }
  | {
      kind: 'round'
      outcome: 'action' | 'no_action' | 'failed'
      reason?: string
      dispatchDecision?: DispatchDecision
      dispatchReason?: string
    }
  | {
      kind: 'review'
      of: string
      verdict: 'pass' | 'fail'
      note?: string
      childId?: string
      /** 结论来自回复正文里的 <review>，正文已显示审核标记 */
      fromText?: true
    }
  | {
      kind: 'consult'
      consultId?: string
      childTaskId?: string
      targetAgentId?: string
      to: string
      reason?: string
      prompt: string
      continueConsultId?: string
      round?: number
    }
  | {
      kind: 'investigate'
      to: string
      reason?: string
      prompt: string
      thinking?: ThinkingLevel
    }
  | {
      kind: 'council'
      councilId: string
      topic: string
      rounds: 1 | 2
      members: Array<{ name: string; backend: string; rolePrompt: string; taskId?: string }>
    }
  | {
      kind: 'borrow'
      borrowId?: string
      to: string
      mode: BorrowMode
      prompt: string
      reason?: string
      sparse?: string
      thinking?: ThinkingLevel
      status?: 'pending_approval' | 'approved' | 'rejected'
      grant?: BorrowGrant
      childTaskId?: string
    }
