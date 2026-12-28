// 首跑、续聊与后端启动共用的入参类型。
import type { Task, ThinkingLevel } from '../../shared/types'
import type { AgentBackend, BackendExtraMcpServer, BackendMcpEndpoint, BackendSessionEvents, BackendTurnResult } from '../backends/types'
import type { AgentLike } from '../collab-types'
import type { TurnRecord } from '../execution/identity'
import type { McpHostContext } from './mcp-binding/context'

/** 宿主认知上下文中首跑与续聊用到的字段 */
export interface TurnHostContext extends McpHostContext {
  isLeader: boolean
  isWorker: boolean
  consultEnabled: boolean
}

export interface SessionLaunch {
  task: Task
  me: AgentLike | undefined
  backend: AgentBackend
  prompt: string
  /** 用来解析启动目录的任务快照（可能已换基线）。没有工作目录时解析会建目录，须等归属复验通过后再做 */
  cwdTask: Task
  thinking: ThinkingLevel | undefined
  systemPrompt: string | undefined
  mcpEndpoint: BackendMcpEndpoint | undefined
  extraMcpServers: BackendExtraMcpServer[] | undefined
  resumeSessionId: string | undefined
  forkFromSessionId?: string
  turn: TurnRecord
  events: BackendSessionEvents
  timeout: Promise<BackendTurnResult>
}
