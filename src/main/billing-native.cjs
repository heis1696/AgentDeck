// Runs in a read-only helper process: Electron 33's embedded Node lacks SQLite and zstd.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createInterface } = require('node:readline')
const home = os.homedir()
const listings = new Map()
const databases = new Map()
function list(dir) {
  if (!listings.has(dir)) listings.set(dir, fs.readdirSync(dir, { withFileTypes: true }))
  return listings.get(dir)
}
function files(dir, depth, accept) {
  const found = []
  for (const e of list(dir)) {
    const name = path.join(dir, e.name)
    if (e.isDirectory() && depth) found.push(...files(name, depth - 1, accept))
    if (e.isFile() && accept(e.name)) found.push(name)
  }
  return found
}
function database(file) {
  if (!databases.has(file)) {
    const { DatabaseSync } = require('node:sqlite')
    const url = pathToFileURL(file)
    // An immutable read is safe only for a checkpointed file. Never ignore a live WAL.
    if (!fs.existsSync(file + '-wal')) url.search = 'immutable=1'
    const db = new DatabaseSync(url.href, { readOnly: true })
    databases.set(file, db)
  }
  return databases.get(file)
}
const inWindow = (task, ts) => Number.isFinite(ts) && ts >= task.createdAt && ts <= task.endedAt
function number(v) { return Number.isFinite(v) && v >= 0 ? v : 0 }
function values() { return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 } }
function accumulate(sum, v) { for (const k of Object.keys(sum)) sum[k] += number(v[k]) }
async function lines(file, visit) {
  for await (const line of createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
    if (line.trim()) visit(JSON.parse(line))
  }
}
async function codex(t) {
  const root = path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'sessions')
  const file = files(root, 3, n => n.endsWith(`-${t.sessionId}.jsonl`))[0]
  if (!file) return
  const sum = values(); let previous = values(), seen = false
  await lines(file, e => {
    const u = e.type === 'event_msg' && e.payload?.type === 'token_count' && e.payload.info?.total_token_usage
    if (!u) return
    const current = { inputTokens: number(u.input_tokens), outputTokens: number(u.output_tokens), totalTokens: number(u.total_tokens ?? (u.input_tokens + u.output_tokens)), cacheReadTokens: number(u.cached_input_tokens), cacheWriteTokens: number(u.cache_write_input_tokens), reasoningTokens: number(u.reasoning_output_tokens) }
    if (inWindow(t, Date.parse(e.timestamp))) {
      for (const k of Object.keys(sum)) sum[k] += Math.max(0, current[k] - previous[k])
      seen = true
    }
    previous = current
  })
  return seen ? sum : undefined
}
function modelTokens(models) {
  const rows = Object.values(models ?? {})
  if (!rows.length || !rows.every(row => Number.isFinite(row.inputTokens) && Number.isFinite(row.outputTokens))) return
  const sum = values()
  for (const row of rows) {
    const input = row.inputTokens + number(row.cacheReadInputTokens) + number(row.cacheCreationInputTokens)
    accumulate(sum, { inputTokens: input, outputTokens: row.outputTokens, totalTokens: input + row.outputTokens,
      cacheReadTokens: row.cacheReadInputTokens, cacheWriteTokens: row.cacheCreationInputTokens, reasoningTokens: row.thinkingTokens })
  }
  return sum
}
async function claude(t) {
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects')
  const file = files(root, 1, n => n === `${t.sessionId}.jsonl`)[0]
  if (!file) return
  const messages = new Map(); let version, cost, prior = 0, timestamp, priorModels = values(), scopedModels
  await lines(file, e => {
    if (e.sessionId && e.sessionId !== t.sessionId) return
    if (e.timestamp) timestamp = Date.parse(e.timestamp)
    if (e.type === 'cost-state' && Number.isFinite(e.totalCostUSD)) {
      if (inWindow(t, timestamp)) cost = (cost ?? 0) + Math.max(0, e.totalCostUSD - prior)
      prior = Math.max(prior, e.totalCostUSD)
      const totals = modelTokens(e.modelUsage)
      if (totals) {
        if (inWindow(t, timestamp)) {
          scopedModels ??= values()
          for (const k of Object.keys(totals)) scopedModels[k] += Math.max(0, totals[k] - priorModels[k])
        }
        priorModels = totals
      }
    }
    if (!inWindow(t, timestamp)) return
    if (e.version) version = e.version
    const m = e.message
    if (e.type === 'assistant' && m?.id && m.usage) messages.set(m.id, m.usage)
  })
  if (!messages.size && cost === undefined) return
  const sum = values()
  for (const u of messages.values()) {
    const read = number(u.cache_read_input_tokens), write = number(u.cache_creation_input_tokens)
    const input = number(u.input_tokens) + read + write
    accumulate(sum, { inputTokens: input, outputTokens: u.output_tokens, totalTokens: input + number(u.output_tokens), cacheReadTokens: read, cacheWriteTokens: write })
  }
  return { ...(scopedModels ?? (messages.size ? sum : {})), costUsd: cost, version, hasModelTotals: !!scopedModels }
}
function sqliteSteps(t, open) {
  const file = open ? path.join(process.env.XDG_DATA_HOME || path.join(home,'.local','share'),'opencode','opencode.db') : path.join(home,'.zcode','cli','db','db.sqlite')
  const table = open ? 'part' : 'message'
  const predicate = open ? "json_extract(data,'$.type')='step-finish'" : "json_extract(data,'$.role')='assistant'"
  const rows = database(file).prepare(`SELECT json_extract(data,'$.tokens') AS tokens, json_extract(data,'$.cost') AS cost FROM ${table} WHERE session_id=? AND time_created BETWEEN ? AND ? AND ${predicate}`).all(t.sessionId,t.createdAt,t.endedAt)
  const sum = values(); let seen = false, cost
  for (const row of rows) {
    if (!row.tokens) continue
    const u = JSON.parse(row.tokens), read = number(u.cache?.read), write = number(u.cache?.write)
    const input = number(u.input) + (open ? read + write : 0)
    const total = u.total ?? input + number(u.output) + (open ? number(u.reasoning) : 0)
    if (!total && !open) continue // ZCode uses an all-zero placeholder before a provider response.
    seen = true
    accumulate(sum,{inputTokens:input,outputTokens:u.output,reasoningTokens:u.reasoning,cacheReadTokens:read,cacheWriteTokens:write,totalTokens:total})
    if (open && Number.isFinite(row.cost)) cost = (cost ?? 0) + row.cost
  }
  return seen ? { ...sum, costUsd: cost } : undefined
}
function dsh(t) {
  const root = process.env.AGENTDECK_DSH_SESSIONS_ROOT || path.join(home,'.agentdeck','dsh-sessions')
  const file = list(root).filter(e=>e.isDirectory()).map(e=>path.join(root,e.name,t.sessionId,'session.jsonl.zstd')).find(f=>fs.existsSync(f))
  if (!file) return
  const decompress = require('node:zlib').zstdDecompressSync
  let frames = fs.readFileSync(file), seen = false, tail = ''
  const sum = values(), seqs = new Set()
  function record(line) {
    if (!line.trim()) return
    const e = JSON.parse(line), u = e.data?.usage
    if (e.type !== 'assistant/message' || !u || !inWindow(t,e.time) || seqs.has(e.seq)) return
    seqs.add(e.seq); seen = true
    const input = number(u.inputTokens) + number(u.cacheReadTokens)
    accumulate(sum,{inputTokens:input, outputTokens:u.outputTokens, totalTokens:input + number(u.outputTokens), cacheReadTokens:u.cacheReadTokens, reasoningTokens:u.reasoningTokens})
  }
  while (frames.length) {
    const frame = decompress(frames,{info:true,maxOutputLength:64*1024*1024})
    if (!frame.engine.bytesWritten) throw Error('Invalid zstd frame')
    const entries = (tail + frame.buffer.toString('utf8')).split('\n')
    tail = entries.pop(); entries.forEach(record)
    frames = frames.subarray(frame.engine.bytesWritten)
  }
  record(tail)
  return seen ? sum : undefined
}
// Antigravity stores StepMetadata as protobuf. Read only its timestamp and usage fields.
function fields(bytes) {
  const result = new Map(); let pos = 0
  function varint() {
    let value = 0
    for (let shift=0; shift<70 && pos<bytes.length; shift+=7) {
      const b=bytes[pos++]; value+=(b&127)*2**shift
      if (!(b&128)) return value
    }
    throw Error('Invalid protobuf integer')
  }
  while (pos<bytes.length) {
    const tag=varint(), wire=tag%8, field=Math.floor(tag/8)
    if (wire===0) result.set(field,varint())
    else {
      const len=wire===2 ? varint() : wire===1 ? 8 : wire===5 ? 4 : -1
      if (len<0 || len>bytes.length-pos) throw Error('Unsupported protobuf field')
      result.set(field,bytes.subarray(pos,pos+len)); pos+=len
    }
  }
  return result
}
function agy(t) {
  const db = database(path.join(home,'.gemini','antigravity-cli','conversations',t.sessionId+'.db'))
  const sum = values(); let seen = false
  for (const {metadata} of db.prepare('SELECT metadata FROM steps WHERE step_type=15 AND step_format=0 ORDER BY idx').all()) {
    const step=fields(metadata)
    if (!step.has(1) || !step.has(9)) continue
    const time=fields(step.get(1)), u=fields(step.get(9))
    if (!inWindow(t,time.get(1)*1000+number(time.get(2))/1e6) || (!u.has(2) && !u.has(3))) continue
    const input=number(u.get(2)), output=number(u.get(3)); seen=true
    accumulate(sum,{inputTokens:input,outputTokens:output,totalTokens:input+output,cacheReadTokens:u.get(5),reasoningTokens:u.get(9)})
  }
  return seen ? sum : undefined
}
async function main() {
  const readers={codex,claude,agy,dsh,zcode:t=>sqliteSteps(t,false),opencode:t=>sqliteSteps(t,true)}
  const result={}
  for (const task of JSON.parse(fs.readFileSync(0,'utf8'))) {
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(task.sessionId) || !Object.hasOwn(readers,task.backend)) continue
    try { result[task.id]=await readers[task.backend](task) } catch { /* unavailable format / runtime: use recorded events */ }
  }
  for (const db of databases.values()) db.close()
  process.stdout.write(JSON.stringify(result))
}
main().catch(()=>{process.exitCode=1})
