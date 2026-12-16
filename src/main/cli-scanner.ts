// 本机 CLI 资产反向扫描 / 纳管 / 标准 MCP JSON 片段解析 / 脱敏连通性探测（扩展 v2 · 纯 Node）
// home 由参数注入（测试绝不碰真实用户目录）；坏文件/缺目录一律静默容错
import fs from 'node:fs'
import path from 'node:path'
import type {
  CliImportItemInput,
  CliImportResult,
  CliScanItem,
  CliScanMcpItem,
  CliScanResult,
  CliScanSkillItem,
  McpDef,
  McpProbeResult,
  McpTransport
} from '../shared/extensions'
import { claudeConfigFile, codexConfigFile, opencodeConfigFile, readCodexMcpBlock, zcodeConfigFile } from './config-editor'
import { assertMcpTransport, listMcp, saveMcp } from './mcp-store'
import { importSkill, isValidSkillName, parseFrontmatter, skillsDir } from './skills'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/** 宽松字符串表：只收集字符串值（坏值丢弃，不抛错） */
function looseStringRecord(value: unknown): Record<string, string> | undefined {
  const record = asRecord(value)
  if (!record) return undefined
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(record)) if (typeof item === 'string') out[key] = item
  return Object.keys(out).length > 0 ? out : undefined
}

/** 本地配置里的 MCP 定义 → canonical McpTransport；无法识别返回 null（容错跳过） */
function normalizeMcpTransport(raw: unknown): McpTransport | null {
  const record = asRecord(raw)
  if (!record) return null
  const type = record.type
  const commandRaw = record.command
  const urlRaw = record.url
  const isStdio =
    type === 'stdio' ||
    type === 'local' ||
    (type === undefined && (typeof commandRaw === 'string' || Array.isArray(commandRaw)))
  if (isStdio) {
    const commandParts: string[] = []
    let command = ''
    if (Array.isArray(commandRaw)) {
      if (!commandRaw.every((part) => typeof part === 'string')) return null
      if (commandRaw.length === 0) return null
      command = commandRaw[0]
      commandParts.push(...commandRaw.slice(1))
    } else if (typeof commandRaw === 'string') {
      command = commandRaw
    } else {
      return null
    }
    if (!command.trim()) return null
    const args = [...commandParts]
    if (record.args !== undefined) {
      if (!Array.isArray(record.args) || record.args.some((item) => typeof item !== 'string')) return null
      args.push(...(record.args as string[]))
    }
    const transport: McpTransport = args.length > 0 ? { type: 'stdio', command, args } : { type: 'stdio', command }
    const env = looseStringRecord(record.env ?? record.environment)
    if (env) transport.env = env
    if (typeof record.cwd === 'string' && record.cwd.trim()) transport.cwd = record.cwd
    return transport
  }
  const isRemote =
    type === 'http' ||
    type === 'sse' ||
    type === 'remote' ||
    (type === undefined && typeof urlRaw === 'string')
  if (isRemote) {
    if (typeof urlRaw !== 'string' || !urlRaw.trim()) return null
    const remoteType: 'http' | 'sse' = type === 'sse' ? 'sse' : 'http'
    const headers = looseStringRecord(record.headers)
    return headers
      ? { type: remoteType, url: urlRaw, headers }
      : { type: remoteType, url: urlRaw }
  }
  return null
}

/** 扫描单个 CLI 技能目录：只读，坏文件/缺目录静默跳过 */
function scanSkillDir(managedSkills: Set<string>, sourceCli: string, dir: string): CliScanSkillItem[] {
  const items: CliScanSkillItem[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return items
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const skillDir = path.join(dir, entry.name)
    let raw: string
    try {
      raw = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')
    } catch {
      continue
    }
    let description = ''
    try {
      description = parseFrontmatter(raw).data.description ?? ''
    } catch {
      // 坏 SKILL.md 仍列出，描述留空
    }
    items.push({
      kind: 'skill',
      name: entry.name,
      description,
      sourceCli,
      sourcePath: skillDir,
      alreadyManaged: managedSkills.has(entry.name)
    })
  }
  return items
}

/** 扫描 JSON 配置内的 MCP 容器（claude/zcode/opencode 共用） */
function scanJsonMcpConfig(
  file: string,
  getter: (config: Record<string, unknown>) => unknown,
  sourceCli: string,
  managedMcp: Set<string>
): CliScanMcpItem[] {
  const items: CliScanMcpItem[] = []
  let config: unknown
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return items
  }
  const root = asRecord(config)
  if (!root) return items
  const container = asRecord(getter(root))
  if (!container) return items
  for (const [name, raw] of Object.entries(container)) {
    const transport = normalizeMcpTransport(raw)
    if (!transport) continue
    items.push({
      kind: 'mcp',
      name,
      description: '',
      sourceCli,
      transport,
      alreadyManaged: managedMcp.has(name)
    })
  }
  return items
}

/** 从 codex config.toml 提取顶层 mcp_servers 名清单（跳过子表 .env 等，支持引号键） */
function listCodexMcpNames(text: string): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('[')) continue
    const match = /^\[+\s*([^\]]+?)\s*\]+$/.exec(trimmed.replace(/\s+#.*$/, ''))
    if (!match) continue
    const table = match[1].trim()
    if (!table.startsWith('mcp_servers.')) continue
    const inner = table.slice('mcp_servers.'.length)
    let name = ''
    if (inner.startsWith('"')) {
      let end = -1
      for (let i = 1; i < inner.length; i++) {
        if (inner[i] === '\\') {
          i++
          continue
        }
        if (inner[i] === '"') {
          end = i
          break
        }
      }
      if (end < 0) continue
      if (inner.slice(end + 1) !== '') continue
      try {
        name = JSON.parse(inner.slice(0, end + 1)) as string
      } catch {
        continue
      }
    } else {
      if (inner.includes('.')) continue
      if (!/^[A-Za-z0-9_-]+$/.test(inner)) continue
      name = inner
    }
    if (name && !seen.has(name)) {
      seen.add(name)
      names.push(name)
    }
  }
  return names
}

/** 扫描 codex config.toml 里的 MCP（复用 config-editor 的块解析） */
function scanCodexMcpConfig(home: string, managedMcp: Set<string>): CliScanMcpItem[] {
  const items: CliScanMcpItem[] = []
  let text: string
  try {
    text = fs.readFileSync(codexConfigFile(home), 'utf8')
  } catch {
    return items
  }
  for (const name of listCodexMcpNames(text)) {
    let block: Record<string, unknown> | null
    try {
      block = readCodexMcpBlock(home, name)
    } catch {
      block = null
    }
    if (!block) continue
    const command = typeof block.command === 'string' ? block.command : ''
    if (!command.trim()) continue
    const rawArgs = Array.isArray(block.args) ? block.args.filter((arg): arg is string => typeof arg === 'string') : []
    const transport: McpTransport = rawArgs.length > 0
      ? { type: 'stdio', command, args: rawArgs }
      : { type: 'stdio', command }
    const env = looseStringRecord(block.env)
    if (env) transport.env = env
    items.push({
      kind: 'mcp',
      name,
      description: '',
      sourceCli: 'codex',
      transport,
      alreadyManaged: managedMcp.has(name)
    })
  }
  return items
}

const SCANNED_SKILL_SOURCES: Array<{ cli: string; dir: (home: string) => string }> = [
  { cli: 'claude', dir: (home) => path.join(home, '.claude', 'skills') },
  { cli: 'codex', dir: (home) => path.join(home, '.codex', 'skills') },
  { cli: 'zcode', dir: (home) => path.join(home, '.zcode', 'skills') },
  { cli: 'agents', dir: (home) => path.join(home, '.agents', 'skills') },
  { cli: 'opencode', dir: (home) => path.join(home, '.config', 'opencode', 'skills') }
]

const SCANNED_CLIS = ['claude', 'codex', 'zcode', 'agents', 'opencode']

/** 只读扫描本机各 CLI 的已有 Skills 与 MCP，与共享库交叉标记 alreadyManaged */
export function scanLocalCliAssets(root: string, home: string): CliScanResult {
  const managedSkills = new Set<string>()
  try {
    for (const entry of fs.readdirSync(skillsDir(root), { withFileTypes: true })) {
      if (entry.isDirectory() && isValidSkillName(entry.name)) managedSkills.add(entry.name)
    }
  } catch {
    // 共享库缺失：全部标为未纳管
  }
  let managedMcp = new Set<string>()
  try {
    managedMcp = new Set(listMcp(root).map((item) => item.name))
  } catch {
    managedMcp = new Set()
  }

  const items: CliScanItem[] = []
  for (const source of SCANNED_SKILL_SOURCES) {
    items.push(...scanSkillDir(managedSkills, source.cli, source.dir(home)))
  }
  items.push(
    ...scanJsonMcpConfig(claudeConfigFile(home), (config) => config.mcpServers, 'claude', managedMcp),
    ...scanJsonMcpConfig(zcodeConfigFile(home), (config) => asRecord(config.mcp)?.servers, 'zcode', managedMcp),
    ...scanCodexMcpConfig(home, managedMcp),
    ...scanJsonMcpConfig(opencodeConfigFile(home), (config) => config.mcp, 'opencode', managedMcp)
  )
  items.sort((a, b) => a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind) || a.sourceCli.localeCompare(b.sourceCli))
  return { items, scannedClis: [...SCANNED_CLIS] }
}

/** 与 skills.ts 的 sanitizeSkillName 同款折叠（用于判定纳管重名） */
function foldSkillName(raw: string): string {
  const folded = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 128)
  return isValidSkillName(folded) ? folded : `skill-${folded}`.slice(0, 128)
}

/** 批量纳管扫描到的本机资产：技能复用 importSkill、MCP 复用 saveMcp；重名跳过记入 skipped，坏项记入 errors */
export function importLocalCliAssets(root: string, items: CliImportItemInput[]): CliImportResult {
  const result: CliImportResult = { imported: [], skipped: [], errors: [] }
  if (!Array.isArray(items)) {
    result.errors.push('items 必须是数组')
    return result
  }
  const existingSkills = new Set<string>()
  try {
    for (const entry of fs.readdirSync(skillsDir(root), { withFileTypes: true })) {
      if (entry.isDirectory() && isValidSkillName(entry.name)) existingSkills.add(entry.name)
    }
  } catch {
    // 共享库缺失：无重名
  }
  const existingMcp = new Set<string>()
  try {
    for (const item of listMcp(root)) existingMcp.add(item.name)
  } catch {
    // 共享库缺失：无重名
  }
  for (const [index, rawItem] of items.entries()) {
    const label = asRecord(rawItem) && typeof rawItem.name === 'string' && rawItem.name.trim()
      ? rawItem.name.trim()
      : `#${index + 1}`
    try {
      const item = asRecord(rawItem)
      if (!item) {
        result.errors.push(`${label}: 条目必须是对象`)
        continue
      }
      const kind = item.kind
      if (kind === 'skill') {
        const sourcePath = typeof item.sourcePath === 'string' ? item.sourcePath.trim() : ''
        if (!sourcePath) {
          result.errors.push(`${label}: 缺少 sourcePath`)
          continue
        }
        const name = typeof item.name === 'string' ? item.name.trim() : ''
        const folded = foldSkillName(path.basename(sourcePath))
        if ((name && existingSkills.has(name)) || existingSkills.has(folded)) {
          result.skipped.push(label)
          continue
        }
        const meta = importSkill(root, sourcePath)
        existingSkills.add(meta.name)
        result.imported.push({ kind: 'skill', name: meta.name })
      } else if (kind === 'mcp') {
        const name = typeof item.name === 'string' ? item.name.trim() : ''
        if (!name || !isValidSkillName(name)) {
          result.errors.push(`${label}: MCP 服务器名非法`)
          continue
        }
        if (existingMcp.has(name)) {
          result.skipped.push(name)
          continue
        }
        const transport = assertMcpTransport(item.transport)
        saveMcp(root, {
          name,
          description: typeof item.description === 'string' ? item.description : '',
          transport
        })
        existingMcp.add(name)
        result.imported.push({ kind: 'mcp', name })
      } else {
        result.errors.push(`${label}: 未知类型 ${String(kind)}`)
      }
    } catch (error) {
      result.errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return result
}

/** 解析标准 MCP JSON 片段：mcpServers / mcp.servers / 扁平 <name> 对象 → McpDef[]；坏项进 errors */
export function parseMcpJsonSnippet(rawJson: string): { defs: McpDef[]; errors: string[] } {
  const defs: McpDef[] = []
  const errors: string[] = []
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    errors.push('JSON 片段不能为空')
    return { defs, errors }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (error) {
    errors.push(`JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`)
    return { defs, errors }
  }
  const root = asRecord(parsed)
  if (!root) {
    errors.push('JSON 顶层必须是对象')
    return { defs, errors }
  }
  let entries: Array<[string, unknown]>
  const mcpServers = asRecord(root.mcpServers)
  const nestedServers = asRecord(asRecord(root.mcp)?.servers)
  if (mcpServers) entries = Object.entries(mcpServers)
  else if (nestedServers) entries = Object.entries(nestedServers)
  else entries = Object.entries(root)

  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim()
    if (!isValidSkillName(name)) {
      errors.push(`MCP 服务器名非法: ${rawName}`)
      continue
    }
    const value = asRecord(rawValue)
    if (!value) {
      errors.push(`${name}: 定义必须是对象`)
      continue
    }
    const description = typeof value.description === 'string' ? value.description : ''
    const source = asRecord(value.transport) ?? value
    const rawType = source.type === 'local' ? 'stdio' : source.type === 'remote' ? 'http' : source.type
    const commandRaw = source.command
    const urlRaw = source.url
    const hasCommand = typeof commandRaw === 'string' || Array.isArray(commandRaw)
    const hasUrl = typeof urlRaw === 'string'
    let type: 'stdio' | 'http' | 'sse' | null = null
    if (rawType === undefined || rawType === null) {
      if (hasCommand) type = 'stdio'
      else if (hasUrl) type = 'http'
      else {
        errors.push(`${name}: 缺少 type/command/url`)
        continue
      }
    } else if (rawType === 'stdio' || rawType === 'http' || rawType === 'sse') {
      type = rawType
    } else {
      errors.push(`${name}: 不支持的 transport 类型 ${String(rawType)}`)
      continue
    }
    if (type === 'stdio') {
      if (!hasCommand) {
        errors.push(`${name}: stdio 缺少 command`)
        continue
      }
      let command = ''
      const args: string[] = []
      if (Array.isArray(commandRaw)) {
        if (!commandRaw.every((part) => typeof part === 'string') || commandRaw.length === 0) {
          errors.push(`${name}: command 数组必须是非空字符串数组`)
          continue
        }
        command = commandRaw[0]
        args.push(...commandRaw.slice(1))
      } else {
        command = (commandRaw as string).trim()
      }
      if (!command) {
        errors.push(`${name}: stdio command 不能为空`)
        continue
      }
      if (source.args !== undefined) {
        if (!Array.isArray(source.args) || source.args.some((item) => typeof item !== 'string')) {
          errors.push(`${name}: args 必须是字符串数组`)
          continue
        }
        args.push(...(source.args as string[]))
      }
      let env: Record<string, string> | undefined
      const rawEnv = source.env ?? source.environment
      if (rawEnv !== undefined) {
        const envRecord = asRecord(rawEnv)
        if (!envRecord || Object.values(envRecord).some((item) => typeof item !== 'string')) {
          errors.push(`${name}: env 必须是字符串表`)
          continue
        }
        env = { ...(envRecord as Record<string, string>) }
      }
      const transport: McpTransport = { type: 'stdio', command }
      if (args.length > 0) transport.args = args
      if (env !== undefined) transport.env = env
      if (typeof source.cwd === 'string' && source.cwd.trim()) transport.cwd = source.cwd
      try {
        defs.push({ name, description, transport: assertMcpTransport(transport) })
      } catch (error) {
        errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
      continue
    }
    if (typeof urlRaw !== 'string' || !urlRaw.trim()) {
      errors.push(`${name}: ${type} 缺少 url`)
      continue
    }
    let headers: Record<string, string> | undefined
    if (source.headers !== undefined) {
      const headersRecord = asRecord(source.headers)
      if (!headersRecord || Object.values(headersRecord).some((item) => typeof item !== 'string')) {
        errors.push(`${name}: headers 必须是字符串表`)
        continue
      }
      headers = { ...(headersRecord as Record<string, string>) }
    }
    const transport: McpTransport = headers
      ? { type, url: urlRaw.trim(), headers }
      : { type, url: urlRaw.trim() }
    try {
      defs.push({ name, description, transport: assertMcpTransport(transport) })
    } catch (error) {
      errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { defs, errors }
}

const PROBE_TIMEOUT_MS = 5000

/** 收集定义里的密钥值（env/headers），用于探测结果 detail 脱敏 */
function collectSecrets(transport: McpTransport): string[] {
  const values: string[] = []
  if (transport.type === 'stdio') {
    if (transport.env) values.push(...Object.values(transport.env))
  } else if (transport.headers) {
    values.push(...Object.values(transport.headers))
  }
  return values.filter((value) => typeof value === 'string' && value.length > 0).sort((a, b) => b.length - a.length)
}

function redactSecrets(text: string, secrets: string[]): string {
  let out = text
  for (const secret of secrets) out = out.split(secret).join('***')
  return out
}

function isExecutableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findExecutableOnPath(command: string): string | null {
  const pathEnv = process.env.PATH ?? process.env.Path ?? ''
  const dirs = pathEnv.split(path.delimiter).filter(Boolean)
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  const hasExt = process.platform === 'win32' && path.extname(command) !== ''
  for (const dir of dirs) {
    const names = process.platform === 'win32'
      ? hasExt ? [command] : extensions.map((ext) => `${command}${ext}`)
      : [command]
    for (const candidateName of names) {
      const candidate = path.join(dir, candidateName)
      if (isExecutableFile(candidate)) return candidate
    }
  }
  return null
}

/** MCP 连通性快速探测（脱敏）：http/sse 5s 超时 HEAD（405 亦视端点可达）；stdio 验证命令在 PATH/绝对路径可执行 */
export async function probeMcpServer(def: McpDef, fetchImpl: typeof fetch = globalThis.fetch): Promise<McpProbeResult> {
  const start = Date.now()
  const transport = def && typeof def === 'object' ? def.transport : undefined
  if (!transport || typeof transport !== 'object') {
    return { ok: false, latencyMs: Date.now() - start, detail: 'MCP 定义缺少 transport' }
  }
  const secrets = collectSecrets(transport)
  if (transport.type === 'stdio') {
    const command = transport.command
    if (typeof command !== 'string' || !command.trim()) {
      return { ok: false, latencyMs: Date.now() - start, detail: 'stdio command 不能为空' }
    }
    const looksLikePath = path.isAbsolute(command) || command.includes('/') || command.includes('\\')
    if (looksLikePath) {
      if (!isExecutableFile(command)) {
        return { ok: false, latencyMs: Date.now() - start, detail: redactSecrets(`可执行文件不存在或不可执行: ${command}`, secrets) }
      }
      return { ok: true, latencyMs: Date.now() - start, detail: redactSecrets(`可执行文件存在: ${command}`, secrets) }
    }
    const found = findExecutableOnPath(command)
    if (!found) {
      return { ok: false, latencyMs: Date.now() - start, detail: redactSecrets(`在 PATH 中未找到可执行文件: ${command}`, secrets) }
    }
    return { ok: true, latencyMs: Date.now() - start, detail: redactSecrets(`在 PATH 中找到可执行文件: ${found}`, secrets) }
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, latencyMs: Date.now() - start, detail: 'fetch 不可用' }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  timer.unref?.()
  try {
    const headers: Record<string, string> = { ...(transport.headers ?? {}) }
    const response = await fetchImpl(transport.url, { method: 'HEAD', signal: controller.signal, headers })
    const rawStatus = (response as { status?: unknown })?.status
    const status = typeof rawStatus === 'number' ? rawStatus : response?.ok ? 200 : 0
    const ok = status >= 200 && status < 500
    const detail = ok ? `端点可达（HTTP ${status}）` : `端点返回错误（HTTP ${status}）`
    return { ok, latencyMs: Date.now() - start, detail: redactSecrets(detail, secrets) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const timedOut = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')
    const detail = timedOut ? `探测超时（${PROBE_TIMEOUT_MS}ms）` : `连接失败: ${message}`
    return { ok: false, latencyMs: Date.now() - start, detail: redactSecrets(detail, secrets) }
  } finally {
    clearTimeout(timer)
  }
}
