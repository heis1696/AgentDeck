// MCP 工具服务的门面：实现见 mcp-delegation-server/，外部只从这里导入。
export { readTextPage } from './mcp-delegation-server/args'
export { AGENTDECK_MCP_SERVER_NAME, AGENTDECK_MCP_TOOLS, isAgentDeckMcpToolName } from './mcp-delegation-server/tool-names'
export type { McpToolDefinition, McpToolCallOutcome, McpActiveReportEntry, McpTurnActionSnapshot, McpContextSnapshot, McpRunBinding } from './mcp-delegation-server/types'
export { McpDelegationServer } from './mcp-delegation-server/server'
