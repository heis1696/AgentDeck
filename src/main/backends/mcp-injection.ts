// 会话级 MCP 注入纯函数：从共享目录解析 Agent.attachedMcpServers，
// 并按 claude / agy / codex 各自无污染协议装配会话级覆盖配置（零 electron 依赖）。
import { validateHeaderName, validateHeaderValue } from 'node:http'
import path from 'node:path'
import type { ThinkingLevel } from '../../shared/types'
import { THINKING_ATOM_RANK, explicitThinkingLadder, normalizeAtom, resolveThinkingLevel } from '../../shared/thinking'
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

/** ACP `McpServer` 声明（dsh 只收 stdio 与 http；stdio 条目按协议不带 `type` 字段） */
export type DshAcpMcpServer =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: 'http'; name: string; url: string; headers: Array<{ name: string; value: string }> }

/**
 * 组装 dsh ACP `session/new` / `session/resume` 的 `mcpServers`（协议见 @deepseek-ai/dsh-acp/src/mcp.ts）：
 * - 先外部 `extraMcpServers`（跳过保留名与空白/重名）；stdio 的 command 必须是绝对路径
 *   （可经 `resolveCommand` 解析），sse 不支持，不合格条目进 `skipped`——整单声明里有一条
 *   非法，dsh 会拒绝整个建会话请求；
 * - 最后追加内置 `mcpEndpoint`。
 * ACP 没有 per-server cwd，stdio 服务统一以会话工作目录启动。
 */
export function buildDshAcpMcpServers(
  mcpEndpoint?: BackendMcpEndpoint,
  extraMcpServers?: readonly BackendExtraMcpServer[],
  resolveCommand?: (command: string) => string | null
): { servers: DshAcpMcpServer[]; skipped: Array<{ name: string; reason: string }> } {
  const servers: DshAcpMcpServer[] = []
  const skipped: Array<{ name: string; reason: string }> = []
  const seen = new Set<string>()
  const validateEnvEntries = (record: Record<string, string> | undefined): { ok: true; list: Array<{ name: string; value: string }> } | { ok: false; reason: string } => {
    const list: Array<{ name: string; value: string }> = []
    const names = new Set<string>()
    for (const [k, v] of Object.entries(record ?? {})) {
      if (!k || k.includes('=') || k.includes('\0') || typeof v !== 'string' || v.includes('\0')) {
        return { ok: false, reason: `存在非法环境变量名或值（${k || '<empty>'}）` }
      }
      if (names.has(k)) return { ok: false, reason: `环境变量名重复（${k}）` }
      names.add(k)
      list.push({ name: k, value: v })
    }
    return { ok: true, list }
  }
  const validateHeaderEntries = (record: Record<string, string> | undefined): { ok: true; list: Array<{ name: string; value: string }> } | { ok: false; reason: string } => {
    const list: Array<{ name: string; value: string }> = []
    const names = new Set<string>()
    for (const [k, v] of Object.entries(record ?? {})) {
      try {
        validateHeaderName(k)
        validateHeaderValue(k, v)
      } catch {
        return { ok: false, reason: `存在非法 HTTP header（${k || '<empty>'}）` }
      }
      const lower = k.toLowerCase()
      if (names.has(lower)) return { ok: false, reason: `HTTP header 名称大小写冲突（${k}）` }
      names.add(lower)
      list.push({ name: k, value: v })
    }
    return { ok: true, list }
  }

  for (const server of extraMcpServers ?? []) {
    const name = server.name.trim()
    if (isReservedMcpName(name, mcpEndpoint)) continue
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      skipped.push({ name, reason: 'MCP 名称包含非法控制字符' })
      continue
    }
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    const t = server.transport
    if (t.type === 'stdio') {
      let command = t.command
      if (!path.isAbsolute(command)) command = resolveCommand?.(command) ?? command
      if (!path.isAbsolute(command)) {
        skipped.push({ name, reason: `dsh ACP 要求 stdio command 为绝对路径，无法解析 ${t.command}` })
        continue
      }
      const envChecked = validateEnvEntries(t.env)
      if (!envChecked.ok) {
        skipped.push({ name, reason: envChecked.reason })
        continue
      }
      seen.add(key)
      servers.push({ name, command, args: t.args ?? [], env: envChecked.list })
    } else if (t.type === 'http') {
      let validUrl = false
      try {
        const parsed = new URL(t.url)
        validUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:'
      } catch {}
      if (!validUrl) {
        skipped.push({ name, reason: `dsh ACP 要求 http MCP 使用合法 HTTP(S) URL（${t.url}）` })
        continue
      }
      const headersChecked = validateHeaderEntries(t.headers)
      if (!headersChecked.ok) {
        skipped.push({ name, reason: headersChecked.reason })
        continue
      }
      seen.add(key)
      servers.push({ type: 'http', name, url: t.url, headers: headersChecked.list })
    } else {
      skipped.push({ name, reason: 'dsh ACP 暂不支持 sse 类型 MCP' })
    }
  }

  if (mcpEndpoint) {
    servers.push({
      type: 'http',
      name: mcpEndpoint.serverName,
      url: mcpEndpoint.url,
      headers: [{ name: 'Authorization', value: `Bearer ${mcpEndpoint.token}` }]
    })
  }

  return { servers, skipped }
}

// ── dsh ACP 会话级注入：系统提示与 session configOptions（经 dsh-acp.ts 再导出）────────

/** 拆开 `{{`：dsh-system-prompt 对 persona 做严格 `{{var}}` 插值，未知变量会报错 */
export function sanitizeDshSystemPrompt(text: string): string {
  return text.replace(/\{(?=\{)/g, '{\u200B')
}

type AcpConfigOption = Record<string, unknown>

export function findAcpConfigOption(configOptions: unknown, match: (option: AcpConfigOption) => boolean): AcpConfigOption | undefined {
  if (!Array.isArray(configOptions)) return undefined
  return configOptions.find((o): o is AcpConfigOption => !!o && typeof o === 'object' && match(o as AcpConfigOption))
}

/** ACP select 选项既可能扁平也可能分组：统一摊平为 { value, group } */
function flattenAcpChoices(options: unknown, group?: string): Array<{ value: string; group?: string }> {
  if (!Array.isArray(options)) return []
  return options.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const record = item as Record<string, unknown>
    if (Array.isArray(record.options)) return flattenAcpChoices(record.options, typeof record.group === 'string' ? record.group : undefined)
    return typeof record.value === 'string' ? [{ value: record.value, group }] : []
  })
}

export const isDshModelOption = (o: AcpConfigOption) => o.id === 'model'
export const isDshReasoningOption = (o: AcpConfigOption) => o.id === 'reasoning_effort' || o.category === 'thought_level'

/** 请求模型（`provider/model` 或裸 model）→ 服务端公布的 opaque 选项值；找不到返回 null */
export function resolveDshAcpModelOption(configOptions: unknown, requestedModel?: string): string | null {
  const requested = requestedModel?.trim()
  if (!requested) return null
  const choices = flattenAcpChoices(findAcpConfigOption(configOptions, isDshModelOption)?.options).map(({ value, group }) => {
    try {
      const route = JSON.parse(value) as unknown
      if (Array.isArray(route) && typeof route[0] === 'string' && typeof route[1] === 'string') {
        return { value, provider: route[0], model: route[1] }
      }
    } catch {}
    return { value, provider: group, model: value }
  })
  const exact = choices.find((c) => c.value === requested || `${c.provider}/${c.model}` === requested)
  if (exact) return exact.value
  const sameModel = choices.filter((c) => c.model === requested)
  return (sameModel.find((c) => c.provider === 'deepseek-official') ?? sameModel[0])?.value ?? null
}

/** 请求思考强度 → 服务端公布的合法 reasoning_effort 值；未请求或服务端没有该项返回 null */
export function resolveDshAcpReasoningEffort(
  thinking: ThinkingLevel | undefined,
  configOptions: unknown,
  thinkingProtocol?: string
): string | null {
  if (!thinking) return null
  // 空串是「provider 默认」占位，不是档位
  const published = flattenAcpChoices(findAcpConfigOption(configOptions, isDshReasoningOption)?.options)
    .map((c) => c.value)
    .filter(Boolean)
  if (!published.length) return null
  const explicit = explicitThinkingLadder(thinkingProtocol)
  const wanted = resolveThinkingLevel(explicit?.length ? explicit : published, thinking, { canDisable: true }).value
  if (published.includes(wanted)) return wanted
  const atom = normalizeAtom(wanted)
  const level = THINKING_ATOM_RANK[atom] !== undefined ? atom as ThinkingLevel : thinking
  return resolveThinkingLevel(published, level).value
}

/** dsh ACP 组合的合法档位面（schema 只认这三个 effort 值，填错不在启动期报错而是桥被静默销毁） */
const DSH_EFFORT_LADDER = ['high', 'max']

/**
 * 思考强度 → 组合模板读的两个 env，档位经通用换算器换算。默认梯子 [high,max] + canDisable
 * （off → thinking=disabled + effort=off；low/medium/xhigh 就近落 high；high/max 精确命中），
 * 与旧映射表结果逐档一致。agent 显式设了思考协议/自定义梯子时用它换算，但结果必须钳回
 * dsh schema（off|high|max）——填 schema 外的值桥会被静默销毁。未设 = 不注入，走模板默认 enabled/max。
 */
export function dshThinkingEnv(thinking?: ThinkingLevel, thinkingProtocol?: string): Record<string, string> {
  if (!thinking) return {}
  const explicit = explicitThinkingLadder(thinkingProtocol)
  const ladder = explicit?.length ? explicit : DSH_EFFORT_LADDER
  const value = resolveThinkingLevel(ladder, thinking, { canDisable: true }).value
  // 关请求落到关闭语义（梯子关闭类原子或 canDisable 的字面 off）→ thinking=disabled 且 effort=off
  if (thinking === 'off' && normalizeAtom(value) === 'off') return { AGENTDECK_DSH_THINKING: 'disabled', AGENTDECK_DSH_EFFORT: 'off' }
  const effort = value === 'high' || value === 'max' ? value : 'high'
  return { AGENTDECK_DSH_THINKING: 'enabled', AGENTDECK_DSH_EFFORT: effort }
}
