// 服务名、工具名与工具分类。

/** 内部 MCP 工具名常量（单源定义，供 MCP Server、权限自动放行与冒烟测试共用） */
export const AGENTDECK_MCP_SERVER_NAME = 'agentdeck' as const

export const AGENTDECK_MCP_TOOLS = {
  askUser: 'agentdeck_ask_user',
  context: 'agentdeck_context',
  todo: 'agentdeck_todo',
  memoryBudget: 'agentdeck_memory_budget',
  readGuidance: 'agentdeck_read_guidance',
  dispatchWorker: 'agentdeck_dispatch_worker',
  followupWorker: 'agentdeck_followup_worker',
  submitReview: 'agentdeck_submit_review',
  mergeReviewed: 'agentdeck_merge_reviewed',
  confirmDelivery: 'agentdeck_confirm_delivery',
  inspectDelivery: 'agentdeck_inspect_delivery',
  applyDelivery: 'agentdeck_apply_delivery',
  readReport: 'agentdeck_read_report',
  readParentTask: 'agentdeck_read_parent_task',
  recordRound: 'agentdeck_record_round',
  consultCaptain: 'agentdeck_consult_captain',
  investigate: 'agentdeck_investigate',
  borrowWorker: 'agentdeck_borrow_worker',
  handoffPhase: 'agentdeck_handoff_phase',
  registerRelayPlan: 'agentdeck_register_relay_plan',
  memoryRead: 'agentdeck_memory_read',
  memorySearch: 'agentdeck_memory_search',
  memoryUpsert: 'agentdeck_memory_upsert',
  memoryDelete: 'agentdeck_memory_delete',
  workerReviews: 'agentdeck_worker_reviews',
  cloneWorker: 'agentdeck_clone_worker',
  tuneWorker: 'agentdeck_tune_worker',
  retireWorker: 'agentdeck_retire_worker',
  togglePrototype: 'agentdeck_toggle_prototype',
  conveneCouncil: 'agentdeck_convene_council',
  concludeRelay: 'agentdeck_conclude_relay',
  familyNoteAdd: 'agentdeck_family_note_add',
  familyNoteUpdate: 'agentdeck_family_note_update',
  familyNoteDelete: 'agentdeck_family_note_delete',
  teamPlan: 'agentdeck_team_plan',
  teamBlock: 'agentdeck_team_block',
  teamVerify: 'agentdeck_team_verify',
  browser: 'agentdeck_browser'
} as const

const INTERNAL_TOOL_NAMES = new Set<string>(Object.values(AGENTDECK_MCP_TOOLS))

/** agentdeck_confirm_delivery 人工处置理由上限（与工具 schema maxLength、运行时强校验同源；与 ConfirmDeliveryInput 契约一致） */
export const CONFIRM_DELIVERY_REASON_MAX_CHARS = 1000

/** 十个异步协作工具（统一回执最小集：成功 ok:true + accepted:true + nextStep，拒绝 ok:false + accepted:false + error） */
export const ASYNC_COLLAB_TOOL_NAMES = new Set<string>([
  AGENTDECK_MCP_TOOLS.dispatchWorker,
  AGENTDECK_MCP_TOOLS.followupWorker,
  AGENTDECK_MCP_TOOLS.investigate,
  AGENTDECK_MCP_TOOLS.consultCaptain,
  AGENTDECK_MCP_TOOLS.borrowWorker,
  AGENTDECK_MCP_TOOLS.conveneCouncil,
  AGENTDECK_MCP_TOOLS.askUser,
  AGENTDECK_MCP_TOOLS.handoffPhase,
  AGENTDECK_MCP_TOOLS.registerRelayPlan,
  AGENTDECK_MCP_TOOLS.concludeRelay
])

/** 识别 AgentDeck 内部协作 MCP 工具名（各 CLI 命名前缀差异：mcp__agentdeck__* / mcp_agentdeck_* / agentdeck:* / 裸名），
 *  供非 yolo 模式的权限桥自动放行，避免领队派单/审核弹人工权限确认。 */
export function isAgentDeckMcpToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase()
  if (!normalized) return false
  if (INTERNAL_TOOL_NAMES.has(normalized)) return true
  if (
    normalized.startsWith('mcp__agentdeck__')
    || normalized.startsWith('mcp_agentdeck_')
    || normalized.startsWith('agentdeck__')
    || normalized.startsWith('agentdeck:')
    || normalized.startsWith('agentdeck/')
  ) {
    return true
  }
  return false
}

/** 识别内置浏览器 MCP 工具名（含各 CLI 命名前缀），供事件落盘前统一脱敏，防网址/标题/密码/页面文本进任务日志。 */
export function isAgentDeckBrowserToolName(toolName: string | undefined): boolean {
  if (typeof toolName !== 'string') return false
  const normalized = toolName.trim().toLowerCase()
  if (!normalized) return false
  if (normalized === AGENTDECK_MCP_TOOLS.browser) return true
  const stripped = normalized.replace(/^(?:mcp__agentdeck__|mcp_agentdeck_|agentdeck__|agentdeck:|agentdeck\/)/, '')
  return stripped !== normalized && (stripped === AGENTDECK_MCP_TOOLS.browser || stripped === 'browser')
}
