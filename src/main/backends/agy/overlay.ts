import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BackendExtraMcpServer, BackendMcpEndpoint } from '../types'
import { buildAgyMcpConfig } from '../mcp-injection'

/** Antigravity 单条 rule 文件上限 24,000 字节；留出 frontmatter 余量确保不被静默截断 */
const AGY_RULE_BODY_MAX_BYTES = 20_000

function trimUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffix = '\n…（宿主指令已按 agy 单条规则字节上限截断，请调用 agentdeck_context 获取完整实时状态）'
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let end = Math.min(text.length, budget)
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > budget) {
    end -= Math.max(1, Math.ceil((Buffer.byteLength(text.slice(0, end), 'utf8') - budget) / 3))
  }
  return text.slice(0, end) + suffix
}

/**
 * 为 agy 会话构造稳定、独立的 overlay 目录（经 `--add-dir` 挂载，零污染用户工作区）：
 * - `.agents/mcp_config.json`：按会话注入 AgentDeck Streamable HTTP MCP 端点与 Bearer Token，
 *   只把本会话实际暴露给该角色的工具设 `eager: true`（免去额外按需加载，同时避免 solo/worker 过度暴露）；
 * - `.agents/rules/agentdeck-host.md`：`trigger: always_on` 规则，随系统规则层注入；
 * - 同一会话（及携带相同 taskId/resumeSessionId 的续聊/恢复）复用同一确定性目录路径，
 *   避免 `<RULE[...agentdeck-host.md]>` 路径每轮变化破坏 Prompt Cache；仅在 session.close()/启动失败时清理。
 */
export function resolveAgyOverlayDir(stableKey?: string): string {
  const trimmed = stableKey?.trim()
  if (trimmed) {
    const hash = createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 16)
    return path.join(os.tmpdir(), `agentdeck-agy-ctx-${hash}`)
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-agy-ctx-'))
}

export function syncAgyOverlayDir(
  dir: string,
  systemPrompt?: string,
  mcpEndpoint?: BackendMcpEndpoint,
  extraMcpServers?: readonly BackendExtraMcpServer[]
): void {
  const hasPrompt = !!systemPrompt?.trim()
  const mcpConfig = buildAgyMcpConfig(mcpEndpoint, extraMcpServers)
  const agentsDir = path.join(dir, '.agents')
  fs.mkdirSync(agentsDir, { recursive: true })
  if (mcpConfig) {
    fs.writeFileSync(
      path.join(agentsDir, 'mcp_config.json'),
      JSON.stringify(mcpConfig, null, 2),
      { encoding: 'utf8', mode: 0o600 }
    )
  }
  if (hasPrompt) {
    const rulesDir = path.join(agentsDir, 'rules')
    fs.mkdirSync(rulesDir, { recursive: true })
    const body = trimUtf8Bytes(systemPrompt!.trim(), AGY_RULE_BODY_MAX_BYTES)
    const content = [
      '---',
      'trigger: always_on',
      'description: "AgentDeck host platform framing, role boundaries, and collaboration contract"',
      '---',
      '',
      body,
      ''
    ].join('\n')
    fs.writeFileSync(path.join(rulesDir, 'agentdeck-host.md'), content, 'utf8')
  }
}
