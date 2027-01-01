import type { BackendExtraMcpServer, BackendMcpEndpoint } from '../types'
import { buildPiMcpRegistrations } from '../mcp-injection'

export const PI_PRESET_PROVIDER = 'agentdeck-preset'
export const PI_PRESET_CONTEXT_WINDOW = 200000

export interface PiConnectionPreset {
  name: string
  baseURL: string
  apiKey: string
  protocol?: 'anthropic' | 'openai'
}

export interface PiExtensionBuildResult {
  source: string
  providerArg?: string
  modelArg?: string
}

/**
 * 为单次 Pi 会话生成临时 ESM `.mjs` 扩展脚本文本（per-run MCP 与 API 预设隔离，绝不改写全局配置）。
 */
export function buildPiExtensionSource(opts: {
  mcpEndpoint?: BackendMcpEndpoint
  extraMcpServers?: readonly BackendExtraMcpServer[]
  connection?: PiConnectionPreset
  model?: string
}): PiExtensionBuildResult | null {
  const rawModel = opts.model?.trim() || ''
  const mcpEntries = buildPiMcpRegistrations(opts.mcpEndpoint, opts.extraMcpServers)
  const hasMcp = mcpEntries.length > 0
  const hasProvider = !!opts.connection && !!rawModel
  if (!hasMcp && !hasProvider) return null

  const lines: string[] = ['export default function (pi) {']
  for (const entry of mcpEntries) {
    lines.push(`  pi.registerMcpServer(${JSON.stringify(entry.name)}, ${JSON.stringify(entry.config)});`)
  }
  if (hasProvider && opts.connection) {
    const providerConfig = {
      name: opts.connection.name || 'AgentDeck Preset',
      baseUrl: opts.connection.baseURL,
      apiKey: opts.connection.apiKey,
      api: opts.connection.protocol === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
      models: [
        {
          type: 'chat',
          id: rawModel,
          name: rawModel,
          reasoning: true,
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: PI_PRESET_CONTEXT_WINDOW,
          maxTokens: 16384
        }
      ]
    }
    lines.push(`  pi.registerProvider(${JSON.stringify(PI_PRESET_PROVIDER)}, ${JSON.stringify(providerConfig)});`)
  }
  lines.push('}', '')

  return {
    source: lines.join('\n'),
    ...(hasProvider ? { providerArg: PI_PRESET_PROVIDER, modelArg: rawModel } : {})
  }
}
