// AgentDeck 纯 Node 零依赖 Per-Run MCP Server（Streamable HTTP，JSON-RPC 2.0）。
// 严守主进程热更链路零运行时 npm 依赖：仅使用 node:http / node:crypto。
//
// 安全与隔离契约：
// - 只监听 127.0.0.1:0（OS 临时回环端口），绝不对外网卡暴露；
// - 每个 Run 签发 32 字节随机 Bearer Token，以 SHA-256 + timingSafeEqual 校验；
// - Run 结束、取消或换手后立即吊销 Token，拒绝迟到/越权调用；
// - tools/list 按任务角色与基础能力在会话内保持静态稳定，不在回合间增删工具或改写描述，
//   以最大化保护 Prompt Cache；越权/预算/实时可审核单号在 tools/call 与 agentdeck_context 运行时校验；
// - 派单只校验并异步入队，禁止阻塞等子任务。内存提额可等待人工审批，连接结束或运行退役即撤销。
import http from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { RelayConclusionInput } from '../../shared/family'
import type { CollabProtocol } from '../../shared/dispatch-identity'
import type { BorrowCall } from '../../shared/borrow'
import type { ConsultCall, ContinueCall, InvestigateCall, ReviewCall, RoundNote } from '../collab-types'
import {
  createRunFeedbackState,
  drainBorrowInbox,
  drainConsultInbox,
  drainCouncilInbox,
  drainHandoffInbox,
  drainInvestigateInbox,
  drainRelayConclusionInbox,
  drainRoundFeedbackInbox,
  drainTurnActionInbox
} from '../execution/feedback-store'
import { type McpActiveReportEntry, type McpTurnActionSnapshot, type McpRunBinding, type ActiveRunEntry, stateOf } from './types'
import { AGENTDECK_MCP_SERVER_NAME, AGENTDECK_MCP_TOOLS, ASYNC_COLLAB_TOOL_NAMES } from './tool-names'
import { asRecord } from './args'
import { buildToolDefinitions } from './definitions'
import { executeToolCall } from './execute'

const MAX_BODY_BYTES = 4 * 1024 * 1024

const DEFAULT_PROTOCOL_VERSION = '2025-03-26'

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested !== 'string') return DEFAULT_PROTOCOL_VERSION
  const trimmed = requested.trim()
  if (/^202[4-9]-\d{2}-\d{2}$/.test(trimmed)) return trimmed
  return DEFAULT_PROTOCOL_VERSION
}

/**
 * 本地环回 Per-Run MCP Server：
 * 由 TaskRunner 惰性持有，支持多任务并发注册独立 Bearer Token，关闭时彻底释放句柄。
 */
export class McpDelegationServer {
  private readonly approvalCalls = new Map<ActiveRunEntry, Set<AbortController>>()

  private cancelApprovals(entry?: ActiveRunEntry) {
    if (!entry) return
    for (const call of this.approvalCalls.get(entry) ?? []) call.abort()
    this.approvalCalls.delete(entry)
  }

  private server: http.Server | null = null
  private listening: Promise<string> | null = null
  private baseUrl: string | null = null
  private readonly runsByToken = new Map<string, ActiveRunEntry>()
  private readonly tokenByTaskId = new Map<string, string>()
  private readonly deliveryTools = new WeakMap<ActiveRunEntry, ReturnType<typeof buildToolDefinitions>>()

  private toolsFor(entry: ActiveRunEntry) {
    const current = buildToolDefinitions(entry)
    const names = new Set(current.map(tool => tool.name))
    return [...current, ...(this.deliveryTools.get(entry) ?? []).filter(tool => !names.has(tool.name))]
  }

  /** 惰性启动 loopback HTTP 监听，返回 MCP 端点 URL（http://127.0.0.1:<port>/mcp） */
  async ensureStarted(): Promise<string> {
    if (this.baseUrl) return this.baseUrl
    if (this.listening) return this.listening
    this.listening = new Promise<string>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttp(req, res).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } }))
          }
        })
      })
      server.once('error', (err) => {
        this.listening = null
        reject(err)
      })
      server.listen(0, '127.0.0.1', () => {
        server.unref()
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          this.listening = null
          server.close()
          reject(new Error('Failed to bind AgentDeck MCP loopback server'))
          return
        }
        this.server = server
        this.baseUrl = `http://127.0.0.1:${addr.port}/mcp`
        resolve(this.baseUrl)
      })
    })
    return this.listening
  }

  /** 为任务注册新 Run 的专属 MCP 端点（每次调用签发新 Token 并吊销该任务旧 Token） */
  async registerRun(binding: McpRunBinding): Promise<{ serverName: typeof AGENTDECK_MCP_SERVER_NAME; url: string; token: string; toolNames: string[] }> {
    const url = await this.ensureStarted()
    this.unregisterTask(binding.taskId)
    const token = randomBytes(32).toString('hex')
    const initialSnap = binding.getContextSnapshot()
    const initialSubordinates = (initialSnap.subordinates ?? []).map((worker) => ({ ...worker }))
    const initialConsultPeers = (initialSnap.consultPeers ?? []).map((peer) => ({ ...peer }))
    const initialCanConsultTool = Boolean(initialSnap.canConsult) && initialConsultPeers.length > 0
    const initialDynamicConsult = initialSnap.canBorrow === true
    const initialHasConsultFeedback = (initialSnap.roleKind === 'leader' || initialSnap.roleKind === 'solo') && initialCanConsultTool
    const collabProtocol: CollabProtocol = initialSnap.collabProtocol === 'b1' ? 'b1' : 'legacy'
    const initialDynamicRoster = (!!binding.teamEvolution || initialSnap.canBorrow === true) && initialSnap.roleKind === 'leader'
    const initialHasInvestigation = (initialSnap.hasInvestigateTool ?? initialSnap.canInvestigate) && initialSubordinates.length > 0
    const initialCanBorrowTool = (initialSnap.roleKind === 'leader' || initialSnap.roleKind === 'solo') && initialSnap.canBorrow === true
    const hasTransferredReports = (initialSnap.roleKind === 'leader' || initialSnap.roleKind === 'solo')
      && !!binding.feedbackState?.registry.listReviewableDelegates().length
    const initialHasFeedbackCapability = hasTransferredReports ||
      (initialSnap.roleKind === 'leader' && initialSubordinates.length > 0)
      || initialHasConsultFeedback
      || ((initialSnap.roleKind === 'leader' || initialSnap.roleKind === 'solo') && (
        (initialSnap.canConveneCouncil === true && !!binding.innerCouncil)
        || initialSnap.canBorrow === true
      ))
      || initialHasInvestigation
    const entry: ActiveRunEntry = {
      taskId: binding.taskId,
      token,
      tokenDigest: sha256(token),
      sessionHeaderId: `ad_${randomBytes(12).toString('hex')}`,
      binding,
      initialSubordinates,
      initialConsultPeers,
      initialCanConsultTool,
      initialDynamicConsult,
      initialHasConsultFeedback,
      collabProtocol,
      initialDynamicRoster,
      initialHasFeedbackCapability,
      initialCanBorrowTool,
      active: true,
      fallbackState: createRunFeedbackState(binding.taskId, binding.runId)
    }
    if (hasTransferredReports && (initialSnap.roleKind !== 'leader' || !initialSubordinates.length)) {
      // Derive the normal schemas once without granting a synthetic dispatch target.
      const shadow: ActiveRunEntry = { ...entry, initialHasFeedbackCapability: true,
        initialSubordinates: [{ id: '__delivery__', name: '__delivery__', backend: '__delivery__' }],
        binding: { ...binding, getContextSnapshot: () => ({ ...initialSnap, roleKind: 'leader' as const }) } }
      this.deliveryTools.set(entry, buildToolDefinitions(shadow).filter(tool =>
        tool.name === AGENTDECK_MCP_TOOLS.submitReview || tool.name === AGENTDECK_MCP_TOOLS.mergeReviewed
        || tool.name === AGENTDECK_MCP_TOOLS.confirmDelivery || tool.name === AGENTDECK_MCP_TOOLS.readReport))
    }
    this.runsByToken.set(token, entry)
    this.tokenByTaskId.set(binding.taskId, token)
    return { serverName: AGENTDECK_MCP_SERVER_NAME, url, token, toolNames: this.toolsFor(entry).map((t) => t.name) }
  }

  /**
   * 复用既有常驻会话 Token 并重绑新 Run（如 zcode 常驻连接上的 followUp）：
   * 保持原 Bearer Token 不变，切换为新 Run 归属与隔离态（未注入外部 RunFeedbackState 时同步重置兼容回退态）；若尚无登记则自动新注册。
   */
  async rebindOrRegisterRun(binding: McpRunBinding): Promise<{ serverName: typeof AGENTDECK_MCP_SERVER_NAME; url: string; token: string; toolNames: string[] }> {
    const existingToken = this.tokenByTaskId.get(binding.taskId)
    const existing = existingToken ? this.runsByToken.get(existingToken) : undefined
    if (existing && this.baseUrl) {
      // 已鉴权的 HTTP 请求（包括仍在等待权限的批次）持有旧登记，不能让后续调用借用新运行。
      existing.active = false
      this.cancelApprovals(existing)
      const next = { ...existing, binding, active: true, fallbackState: createRunFeedbackState(binding.taskId, binding.runId) }
      const deliveryTools = this.deliveryTools.get(existing)
      if (deliveryTools) this.deliveryTools.set(next, deliveryTools)
      this.runsByToken.set(next.token, next)
      return { serverName: AGENTDECK_MCP_SERVER_NAME, url: this.baseUrl, token: next.token, toolNames: this.toolsFor(next).map((t) => t.name) }
    }
    return this.registerRun(binding)
  }

  /** 标记任务当前无在跑 Run（常驻连接存活期间保留 Token，但闲置期拒绝一切工具调用） */
  deactivateRun(taskId: string, runId?: string): void {
    const token = this.tokenByTaskId.get(taskId)
    if (!token) return
    const entry = this.runsByToken.get(token)
    if (!entry) return
    if (runId !== undefined && entry.binding.runId !== runId) return
    entry.active = false
    this.cancelApprovals(entry)
  }

  /** 吊销指定 Run 的 Token（Run 与连接一并销毁时调用） */
  unregisterRun(taskId: string, runId: string): void {
    const token = this.tokenByTaskId.get(taskId)
    if (!token) return
    const entry = this.runsByToken.get(token)
    if (entry && entry.binding.runId !== runId) return
    this.tokenByTaskId.delete(taskId)
    this.cancelApprovals(this.runsByToken.get(token))
    this.runsByToken.delete(token)
  }

  /** 吊销该任务名下的 Token（关闭会话 / 取消 / 删除任务时调用） */
  unregisterTask(taskId: string): void {
    const token = this.tokenByTaskId.get(taskId)
    if (!token) return
    this.tokenByTaskId.delete(taskId)
    this.cancelApprovals(this.runsByToken.get(token))
    this.runsByToken.delete(token)
  }

  private getEntry(taskId: string, runId?: string): ActiveRunEntry | undefined {
    const token = this.tokenByTaskId.get(taskId)
    if (!token) return undefined
    const entry = this.runsByToken.get(token)
    if (!entry) return undefined
    if (runId !== undefined && entry.binding.runId !== runId) return undefined
    return entry
  }

  /** 设置本轮可供审核与全文翻阅的子单报告表（在回灌领队之前更新；保留历史可读并仅刷新派单审核窗口） */
  setActiveReports(taskId: string, runId: string | undefined, reports: McpActiveReportEntry[]): void {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return
    stateOf(entry).registry.registerDelegateBatch(reports, { replaceReviewWindow: true })
  }

  /** 取出并清空本回合经 MCP 收集的动作台账 */
  drainTurnActions(taskId: string, runId?: string): McpTurnActionSnapshot {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return { reviews: [], roundNotes: [], consults: [], investigates: [], handoff: null }
    return drainTurnActionInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合的阶段接力收官申报（接力优先：同回合 handoff 生效时调用方应丢弃返回值） */
  drainRelayConclusion(taskId: string, runId?: string): RelayConclusionInput | null {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return null
    return drainRelayConclusionInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合审核与评估台账（委派循环每轮使用，不提前清掉 consult/investigate/handoff） */
  drainRoundFeedbackActions(taskId: string, runId?: string): { reviews: Array<ReviewCall & { childId: string; seq: number }>; roundNotes: RoundNote[] } {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return { reviews: [], roundNotes: [] }
    return drainRoundFeedbackInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合咨询请求 */
  drainConsults(taskId: string, runId?: string): ConsultCall[] {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return []
    return drainConsultInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合只读调查请求 */
  drainInvestigates(taskId: string, runId?: string): InvestigateCall[] {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return []
    return drainInvestigateInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合编外借调申请 */
  drainBorrows(taskId: string, runId?: string): BorrowCall[] {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return []
    return drainBorrowInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合阶段接力请求 */
  drainHandoff(taskId: string, runId?: string): ContinueCall | null {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return null
    return drainHandoffInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合发起的脑内会议 ID 列表 */
  drainCouncils(taskId: string, runId?: string): string[] {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return []
    return drainCouncilInbox(stateOf(entry).actions)
  }

  hasRun(taskId: string, runId?: string): boolean {
    const entry = this.getEntry(taskId, runId)
    return !!entry && entry.active
  }

  activeRunCount(): number {
    let count = 0
    for (const entry of this.runsByToken.values()) if (entry.active) count++
    return count
  }

  async close(): Promise<void> {
    this.runsByToken.clear()
    for (const entry of this.approvalCalls.keys()) this.cancelApprovals(entry)
    this.tokenByTaskId.clear()
    const current = this.server
    this.server = null
    this.baseUrl = null
    this.listening = null
    if (!current) return
    await new Promise<void>((resolve) => {
      try { current.closeAllConnections?.() } catch {}
      current.close(() => resolve())
    })
  }

  private authenticate(req: http.IncomingMessage): ActiveRunEntry | null {
    const header = req.headers.authorization
    if (typeof header !== 'string') return null
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (!match) return null
    const candidateDigest = sha256(match[1].trim())
    for (const entry of this.runsByToken.values()) {
      if (entry.tokenDigest.length === candidateDigest.length && timingSafeEqual(entry.tokenDigest, candidateDigest)) {
        return entry
      }
    }
    return null
  }

  private readBody(req: http.IncomingMessage): Promise<{ ok: true; text: string } | { ok: false; status: number; message: string }> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = []
      let total = 0
      let settled = false
      const done = (result: { ok: true; text: string } | { ok: false; status: number; message: string }) => {
        if (settled) return
        settled = true
        resolve(result)
      }
      req.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > MAX_BODY_BYTES) {
          done({ ok: false, status: 413, message: 'Request body too large' })
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => done({ ok: true, text: Buffer.concat(chunks).toString('utf8') }))
      req.on('error', (err) => done({ ok: false, status: 400, message: err.message }))
    })
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const urlPath = (req.url ?? '/').split('?')[0]
    if (urlPath !== '/mcp' && urlPath !== '/mcp/') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Not Found' }))
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Method Not Allowed: server uses stateless POST JSON-RPC' }))
      return
    }
    const entry = this.authenticate(req)
    if (!entry) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized or expired AgentDeck MCP token' } }))
      return
    }
    if (method === 'DELETE') {
      // 一次性 CLI（claude/codex）在单回合结束时会发 DELETE 关闭 HTTP 会话，但同一 Run 的
      // 后续 resume 回合仍需沿用该 runToken——此处友好应答而不提前吊销 runToken。
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Mcp-Session-Id': entry.sessionHeaderId })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Method Not Allowed' }))
      return
    }

    const body = await this.readBody(req)
    if (!body.ok) {
      res.writeHead(body.status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: body.message } }))
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(body.text)
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } }))
      return
    }

    const isBatch = Array.isArray(parsed)
    const messages: unknown[] = Array.isArray(parsed) ? parsed : [parsed]
    const responses: Record<string, unknown>[] = []
    for (const raw of messages) {
      const msg = asRecord(raw) as JsonRpcRequest | null
      if (!msg || typeof msg.method !== 'string') {
        responses.push({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } })
        continue
      }
      const isNotification = msg.id === undefined
      const response = await this.handleRpc(entry, msg, res)
      if (!isNotification && response) responses.push(response)
    }

    if (responses.length === 0) {
      res.writeHead(202, { 'Mcp-Session-Id': entry.sessionHeaderId })
      res.end()
      return
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Mcp-Session-Id': entry.sessionHeaderId
    })
    res.end(JSON.stringify(isBatch ? responses : responses[0]))
  }

  private async callMemoryBudget(entry: ActiveRunEntry, args: unknown, res: http.ServerResponse) {
    const controller = new AbortController()
    const cancel = () => controller.abort()
    const calls = this.approvalCalls.get(entry) ?? new Set<AbortController>()
    this.approvalCalls.set(entry, calls)
    calls.add(controller)
    res.once('close', cancel)
    if (res.destroyed || this.runsByToken.get(entry.token) !== entry) cancel()
    try {
      return await executeToolCall(entry, AGENTDECK_MCP_TOOLS.memoryBudget, args, controller.signal)
    } finally {
      res.off('close', cancel)
      calls.delete(controller)
      if (!calls.size && this.approvalCalls.get(entry) === calls) this.approvalCalls.delete(entry)
    }
  }

  private async handleRpc(entry: ActiveRunEntry, msg: JsonRpcRequest, res: http.ServerResponse): Promise<Record<string, unknown> | null> {
    const id = msg.id ?? null
    const params = asRecord(msg.params) ?? {}
    switch (msg.method) {
      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'notifications/progress':
        return null

      case 'initialize': {
        const protocolVersion = negotiateProtocolVersion(params.protocolVersion)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: AGENTDECK_MCP_SERVER_NAME, version: '1.0.0' },
            instructions: entry.binding.getInstructions()
          }
        }
      }

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }

      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: this.toolsFor(entry) } }

      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: [] } }

      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: [] } }

      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : ''
        if (!name) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name' } }
        }
        try {
          const outcome = name === AGENTDECK_MCP_TOOLS.memoryBudget
            ? await this.callMemoryBudget(entry, params.arguments, res)
            : await executeToolCall(entry, name, params.arguments)
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(outcome.payload) }],
              isError: outcome.isError
            }
          }
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  ...(ASYNC_COLLAB_TOOL_NAMES.has(name) ? { accepted: false } : {}),
                  error: err instanceof Error ? err.message : String(err)
                })
              }],
              isError: true
            }
          }
        }
      }

      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } }
    }
  }
}
