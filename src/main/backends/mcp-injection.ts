// 会话级 MCP 注入纯函数：从共享目录解析 Agent.attachedMcpServers，
// 并按 claude / agy / codex 各自无污染协议装配会话级覆盖配置（零 electron 依赖）。
import { readMcp } from '../mcp-store'
import { AGENTDECK_MCP_TOOLS } from '../mcp-delegation-server'
import type { BackendExtraMcpServer, BackendMcpEndpoint } from './types'

export const RESERVED_AGENTDECK_MCP_NAME = 'agentdeck'

function isReservedMcpName(name: string, mcpEndpoint?: BackendMcpEndpoint): boolean {
  const normalized = name.trim().toLowerCase()
  if (!normalized || normalized === RESERVED_AGENTDECK_MCP_NAME) return true
  if (mcpEndpoint && normalized === mcpEndpoint.serverName.trim().toLowerCase()) return true
  return false
}

/** TOML 键转义：bare-key 字符集（字母/数字/_/-）直写，其余字符用双引号字符串包裹 */
function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)
}

/**
 * 同步解析 Agent 挂载的共享目录 MCP 服务器清单（`<sharedDir>/mcp/<name>.mcp.json`）：
 * - 保持原序去重、忽略空白项；
 * - 任何大小写不敏感等于 `'agentdeck'` 的名称归入 `reserved` 且绝不放入 `servers`；
 * - `!sharedDir`、文件缺失或单条损坏/校验抛错统一归入 `missing`，防阻断任务启动。
 */
export function resolveAttachedMcpServers(
  sharedDir: string | undefined,
  names: readonly string[] | undefined
): { servers: BackendExtraMcpServer[]; missing: string[]; reserved: string[] } {
  const servers: BackendExtraMcpServer[] = []
  const missing: string[] = []
  const reserved: string[] = []
  if (!names?.length) return { servers, missing, reserved }

  const seen = new Set<string>()
  const resolvedNames = new Set<string>()
  const root = sharedDir?.trim()

  for (const raw of names) {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (!name || seen.has(name)) continue
    seen.add(name)

    if (name.toLowerCase() === RESERVED_AGENTDECK_MCP_NAME) {
      reserved.push(name)
      continue
    }

    if (!root) {
      missing.push(name)
      continue
    }

    let def: ReturnType<typeof readMcp> = null
    try {
      def = readMcp(root, name)
    } catch {
      def = null
    }
    if (!def) {
      missing.push(name)
      continue
    }
    if (def.name.trim().toLowerCase() === RESERVED_AGENTDECK_MCP_NAME) {
      reserved.push(name)
      continue
    }
    if (resolvedNames.has(def.name)) continue
    resolvedNames.add(def.name)
    servers.push({ name: def.name, transport: def.transport })
  }

  return { servers, missing, reserved }
}

/**
 * 组装 Claude Code `--mcp-config` 临时 JSON：
 * 先写入外部 `extraMcpServers`（跳过保留名），最后写入内置 `mcpEndpoint` 保证 `agentdeck` 恒定优先；
 * 没有任何条目时返回 `null`。
 */
export function buildClaudeMcpConfig(
  mcpEndpoint?: BackendMcpEndpoint,
  extraMcpServers?: readonly BackendExtraMcpServer[]
): { mcpServers: Record<string, Record<string, unknown>> } | null {
  const mcpServers: Record<string, Record<string, unknown>> = {}

  for (const server of extraMcpServers ?? []) {
    const name = server.name.trim()
    if (isReservedMcpName(name, mcpEndpoint)) continue
    const t = server.transport
    if (t.type === 'stdio') {
      mcpServers[name] = {
        type: 'stdio',
        command: t.command,
        ...(t.args ? { args: t.args } : {}),
        ...(t.env && Object.keys(t.env).length ? { env: t.env } : {}),
        ...(t.cwd ? { cwd: t.cwd } : {})
      }
    } else {
      mcpServers[name] = {
        type: t.type,
        url: t.url,
        ...(t.headers && Object.keys(t.headers).length ? { headers: t.headers } : {})
      }
    }
  }

  if (mcpEndpoint) {
    mcpServers[mcpEndpoint.serverName] = {
      type: 'http',
      url: mcpEndpoint.url,
      headers: { Authorization: `Bearer ${mcpEndpoint.token}` }
    }
  }

  return Object.keys(mcpServers).length > 0 ? { mcpServers } : null
}

/**
 * 组装 Antigravity (agy) overlay `.agents/mcp_config.json`：
 * 先写入外部 `extraMcpServers`（`stdio` 省 `type`，`http/sse` 用 `serverUrl`），
 * 最后写入内置 `mcpEndpoint` 并保留按需 `tools: eager` 标注；没有任何条目时返回 `null`。
 */
export function buildAgyMcpConfig(
  mcpEndpoint?: BackendMcpEndpoint,
  extraMcpServers?: readonly BackendExtraMcpServer[]
): { mcpServers: Record<string, Record<string, unknown>> } | null {
  const mcpServers: Record<string, Record<string, unknown>> = {}

  for (const server of extraMcpServers ?? []) {
    const name = server.name.trim()
    if (isReservedMcpName(name, mcpEndpoint)) continue
    const t = server.transport
    if (t.type === 'stdio') {
      mcpServers[name] = {
        command: t.command,
        ...(t.args ? { args: t.args } : {}),
        ...(t.env && Object.keys(t.env).length ? { env: t.env } : {}),
        ...(t.cwd ? { cwd: t.cwd } : {})
      }
    } else {
      mcpServers[name] = {
        serverUrl: t.url,
        ...(t.headers && Object.keys(t.headers).length ? { headers: t.headers } : {})
      }
    }
  }

  if (mcpEndpoint) {
    const eagerTools: Record<string, { eager: true }> = {}
    const exposedTools = mcpEndpoint.toolNames?.length
      ? mcpEndpoint.toolNames
      : Object.values(AGENTDECK_MCP_TOOLS)
    for (const toolName of exposedTools) {
      eagerTools[toolName] = { eager: true }
    }
    mcpServers[mcpEndpoint.serverName] = {
      serverUrl: mcpEndpoint.url,
      headers: { Authorization: `Bearer ${mcpEndpoint.token}` },
      tools: eagerTools
    }
  }

  return Object.keys(mcpServers).length > 0 ? { mcpServers } : null
}

/**
 * 组装 Codex CLI `-c mcp_servers.*` 覆盖参数与子进程隔离环境变量：
 * - Bearer Authorization 剥离至 `AGENTDECK_EXTRA_MCP_TOKEN_<idx>`，绝不将密钥明文暴露进 argv；
 * - 内置 `mcpEndpoint` 恒定最后追加，固定使用 `AGENTDECK_MCP_TOKEN` 环境变量。
 */
export function buildCodexMcpOverrides(
  mcpEndpoint?: BackendMcpEndpoint,
  extraMcpServers?: readonly BackendExtraMcpServer[]
): { args: string[]; env: Record<string, string> } {
  const args: string[] = []
  const env: Record<string, string> = {}
  let extraTokenIdx = 0

  for (const server of extraMcpServers ?? []) {
    const name = server.name.trim()
    if (isReservedMcpName(name, mcpEndpoint)) continue
    const prefix = `mcp_servers.${tomlKey(name)}`
    const t = server.transport

    if (t.type === 'stdio') {
      args.push('-c', `${prefix}.command=${JSON.stringify(t.command)}`)
      if (t.args?.length) {
        args.push('-c', `${prefix}.args=${JSON.stringify(t.args)}`)
      }
      if (t.cwd) {
        args.push('-c', `${prefix}.cwd=${JSON.stringify(t.cwd)}`)
      }
      if (t.env) {
        for (const [envKey, envVal] of Object.entries(t.env)) {
          args.push('-c', `${prefix}.env.${tomlKey(envKey)}=${JSON.stringify(envVal)}`)
        }
      }
    } else {
      args.push('-c', `${prefix}.url=${JSON.stringify(t.url)}`)
      if (t.headers) {
        for (const [hKey, hVal] of Object.entries(t.headers)) {
          if (hKey.toLowerCase() === 'authorization') {
            const bearerMatch = /^Bearer\s+(.+)$/i.exec(hVal.trim())
            if (bearerMatch) {
              const envVar = `AGENTDECK_EXTRA_MCP_TOKEN_${extraTokenIdx++}`
              env[envVar] = bearerMatch[1]
              args.push('-c', `${prefix}.bearer_token_env_var=${JSON.stringify(envVar)}`)
              continue
            }
          }
          args.push('-c', `${prefix}.http_headers.${tomlKey(hKey)}=${JSON.stringify(hVal)}`)
        }
      }
    }
  }

  if (mcpEndpoint) {
    const prefix = `mcp_servers.${tomlKey(mcpEndpoint.serverName)}`
    args.push(
      '-c', `${prefix}.url=${JSON.stringify(mcpEndpoint.url)}`,
      '-c', `${prefix}.bearer_token_env_var="AGENTDECK_MCP_TOKEN"`
    )
    env.AGENTDECK_MCP_TOKEN = mcpEndpoint.token
  }

  return { args, env }
}

/**
 * 组装 Pi CLI 临时扩展 `pi.registerMcpServer(name, config)` 注册清单：
 * - 先写入外部 `extraMcpServers`（跳过保留名 `agentdeck`；按 Pi docs/mcp.md 规范跳过不支持的 legacy `sse`）；
 * - 最后写入内置 `mcpEndpoint`（`exposure: 'direct'`）保证 `agentdeck` 恒定优先；
 * - 没有任何条目时返回空数组。
 */
export function buildPiMcpRegistrations(
  mcpEndpoint?: BackendMcpEndpoint,
  extraMcpServers?: readonly BackendExtraMcpServer[]
): Array<{ name: string; config: Record<string, unknown> }> {
  const entries: Array<{ name: string; config: Record<string, unknown> }> = []
  const seen = new Set<string>()

  for (const server of extraMcpServers ?? []) {
    const name = server.name.trim()
    if (isReservedMcpName(name, mcpEndpoint)) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    const t = server.transport
    if (t.type === 'stdio') {
      seen.add(key)
      entries.push({
        name,
        config: {
          command: t.command,
          ...(t.args ? { args: t.args } : {}),
          ...(t.env && Object.keys(t.env).length ? { env: t.env } : {}),
          ...(t.cwd ? { cwd: t.cwd } : {}),
          exposure: 'direct'
        }
      })
    } else if (t.type === 'http') {
      seen.add(key)
      entries.push({
        name,
        config: {
          url: t.url,
          ...(t.headers && Object.keys(t.headers).length ? { headers: t.headers } : {}),
          exposure: 'direct'
        }
      })
    }
  }

  if (mcpEndpoint) {
    entries.push({
      name: mcpEndpoint.serverName,
      config: {
        url: mcpEndpoint.url,
        headers: { Authorization: `Bearer ${mcpEndpoint.token}` },
        exposure: 'direct'
      }
    })
  }

  return entries
}
