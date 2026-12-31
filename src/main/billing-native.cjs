// Read native sources in a separate process. Shells up to Electron 33 embed a Node without SQLite and zstd.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createHash, randomUUID } = require('node:crypto')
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
const parserVersion = 1
const blockSize = 64 * 1024
const segmentSize = 4096
const cliHomes = {
  codex: path.resolve(process.env.CODEX_HOME || path.join(home, '.codex')),
  claude: path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'))
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const inWindow = (task, ts) => Number.isFinite(ts) && ts >= task.startedAt && ts <= task.endedAt
const valid = v => Number.isFinite(v) && v >= 0
function number(v) { return valid(v) ? v : 0 }
function values() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    reasoningTokens: 0, totalTokens: 0, cacheInputTokens: 0 }
}
const counters = Object.keys(values())
function accumulate(sum, v) { for (const key of counters) sum[key] += number(v[key]) }

// Resolve existing ancestors before creating a directory, including Windows junctions.
function realDirectory(dir) {
  if (fs.existsSync(dir)) return fs.realpathSync.native(dir)
  const parent = path.dirname(dir)
  if (parent === dir) throw Error('Missing root')
  return path.join(realDirectory(parent), path.basename(dir))
}
function checkpointFile(provider, sourcePath, window) {
  const userData = process.env.AGENTDECK_BILLING_USER_DATA_DIR
  if (!userData || !path.isAbsolute(userData)) return
  try {
    const dir = realDirectory(path.join(userData, 'billing-checkpoints'))
    for (const root of Object.values(cliHomes)) {
      const relative = path.relative(realDirectory(root), dir)
      if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) return
    }
    return path.join(dir, digest(JSON.stringify([provider, sourcePath, window])) + '.json')
  } catch { /* Unavailable profile: read the source without persistence. */ }
}
function saveCheckpoint(file, checkpoint) {
  if (!file) return
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const checksum = digest(JSON.stringify(checkpoint))
    fs.writeFileSync(temporary, JSON.stringify({ ...checkpoint, checksum }), { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, file)
  } catch {
    try { fs.unlinkSync(temporary) } catch { /* Nothing to clean up. */ }
  }
}
function sourceRevision(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}
function readBlock(fd, position, length) {
  const data = Buffer.allocUnsafe(Math.min(length, blockSize))
  const bytes = fs.readSync(fd, data, 0, data.length, position)
  if (!bytes) throw Error('Source truncated during scan')
  return data.subarray(0, bytes)
}
function readSegment(fd, start, end) {
  const bytes = Buffer.allocUnsafe(end - start)
  for (let index = 0; index < bytes.length;) {
    const n = fs.readSync(fd, bytes, index, bytes.length - index, start + index)
    if (!n) throw Error('Source truncated during verification')
    index += n
  }
  return bytes
}
function loadCheckpoint(file, fd, current) {
  if (!file) return
  try {
    const { checksum, ...saved } = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (checksum !== digest(JSON.stringify(saved)) || saved.parserVersion !== parserVersion ||
        saved.provider !== current.provider || saved.sourcePath !== current.sourcePath ||
        saved.sourceIdentity !== current.sourceIdentity || JSON.stringify(saved.window) !== JSON.stringify(current.window)) return
    const { size, offset, firstSegment, lastCompleteRecord } = saved
    if (!Number.isSafeInteger(size) || !Number.isSafeInteger(offset) || offset < 0 || offset > size ||
        size > current.size || !Number.isFinite(saved.mtime) || saved.mtime > current.mtime ||
        !saved.previousCumulativeUsage) return
    if (size === current.size && (saved.mtime !== current.mtime || saved.ctime !== current.ctime)) return
    // A short source can grow past the old prefix. Verify only the bytes that existed then.
    if (firstSegment.bytes !== Math.min(offset, segmentSize)) return
    const head = readSegment(fd, 0, firstSegment.bytes)
    if (firstSegment.digest !== digest(head)) return
    if (offset === 0) return lastCompleteRecord === null ? saved : undefined
    const last = lastCompleteRecord
    if (!Number.isSafeInteger(last.start) || last.start < 0 || last.start >= offset || last.end !== offset) return
    // Validate the boundary even when a large, non-usage record is the last complete line.
    const tail = offset > segmentSize ? readSegment(fd, offset - segmentSize, offset) : head
    if (offset > segmentSize && last.tailDigest !== digest(tail)) return
    const length = offset - last.start
    if (length <= tail.length && last.digest !== digest(tail.subarray(-length))) return
    return saved
  } catch { /* Missing, corrupt or unreadable checkpoint: rebuild from byte zero. */ }
}
function scanLines(fd, checkpoint, size, visit) {
  let parts = [], last
  for (let position = checkpoint.offset; position < size;) {
    const data = readBlock(fd, position, size - position)
    position += data.length
    let start = 0
    for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
      const part = data.subarray(start, end + 1)
      const bytes = parts.length ? Buffer.concat([...parts, part]) : part
      const line = bytes.toString('utf8').trim()
      if (line) visit(JSON.parse(line))
      last = { start: checkpoint.offset, bytes }
      checkpoint.offset += bytes.length
      start = end + 1
      parts = []
    }
    if (start < data.length) parts.push(data.subarray(start))
  }
  // Only a newline commits bytes. Any partial UTF-8 or CRLF is read again from offset.
  if (last) {
    const end = checkpoint.offset
    checkpoint.lastCompleteRecord = { start: last.start, end, digest: digest(last.bytes) }
    if (end > segmentSize) {
      const suffix = last.bytes.subarray(-segmentSize)
      const tail = suffix.length === segmentSize ? suffix : Buffer.concat([readSegment(fd, end - segmentSize, last.start), suffix])
      checkpoint.lastCompleteRecord.tailDigest = digest(tail)
    }
  }
}
function jsonl(t) {
  const codex = t.backend === 'codex'
  const root = path.join(cliHomes[t.backend], codex ? 'sessions' : 'projects')
  const matches = files(root, codex ? 3 : 1, name => codex
    ? name.endsWith('-' + t.sessionId + '.jsonl') : name === t.sessionId + '.jsonl')
  if (matches.length !== 1) return
  const sourcePath = matches[0]
  const window = {
    taskId: t.id, runId: t.runId, turnIds: t.turnIds, providerSessionId: t.sessionId,
    owner: typeof t.owner === 'string' && /^[a-f0-9]{64}$/.test(t.owner) ? t.owner : undefined,
    createdAt: t.createdAt, startedAt: t.startedAt, endedAt: t.endedAt
  }
  const file = checkpointFile(t.backend, sourcePath, window)
  const fd = fs.openSync(sourcePath, 'r')
  try {
    const stat = fs.fstatSync(fd, { bigint: true })
    const current = {
      provider: t.backend, sourcePath, window, parserVersion,
      sourceIdentity: [stat.dev, stat.ino, stat.birthtimeNs].join(':'),
      size: Number(stat.size), mtime: Number(stat.mtimeNs) / 1e6, ctime: String(stat.ctimeNs)
    }
    if (!stat.isFile() || !Number.isSafeInteger(current.size)) return
    const saved = loadCheckpoint(file, fd, current)
    const state = saved ?? {
      offset: 0, lastCompleteRecord: null,
      previousCumulativeUsage: codex ? values() : { costUsd: 0, models: [] },
      ...(codex ? { totals: values() } : { messages: {}, models: [] })
    }
    const changed = !saved || saved.size !== current.size
    if (changed) {
      scanLines(fd, state, current.size, event => {
        if (codex) codexRecord(t, state, event)
        else claudeRecord(t, state, event)
      })
      const bytes = Math.min(state.offset, segmentSize)
      if (bytes !== state.firstSegment?.bytes) state.firstSegment = { bytes, digest: digest(readSegment(fd, 0, bytes)) }
    }
    // A replacement or a concurrent write must not publish a mixed snapshot.
    const revision = sourceRevision(stat)
    if (sourceRevision(fs.statSync(sourcePath, { bigint: true })) !== revision) return
    if (changed) saveCheckpoint(file, { ...state, ...current })
    const row = codex ? (state.seen ? state.totals : undefined) : claudeResult(state)
    return row && { ...row, sourceFile: { path: sourcePath, revision } }
  } finally { fs.closeSync(fd) }
}
function sameSession(t, e) {
  const session = e.sessionId ?? e.session_id ?? e.providerSessionId ?? e.thread_id ??
    e.payload?.sessionId ?? e.payload?.session_id ?? e.payload?.thread_id ?? (e.type === 'session_meta' ? e.payload?.id : undefined)
  return !session || session === t.sessionId
}
function belongs(t, e) {
  const runId = e.execution?.runId ?? e.runId ?? e.run_id ?? e.payload?.runId
  // Provider turn_id values are independent of AgentDeck's execution stamps.
  const turn = e.execution?.turnId ?? e.turnId ?? e.payload?.turnId ?? (t.turnId ? e.turn_id ?? e.payload?.turn_id : undefined)
  const taskId = e.execution?.taskId ?? e.taskId
  return (!taskId || taskId === t.id) && (!runId || runId === t.runId) &&
    (!turn || !t.turnIds?.length || t.turnIds.includes(turn))
}
function timestamp(e) { return typeof e.timestamp === 'number' ? e.timestamp : Date.parse(e.timestamp) }
function delta(previous, current, hasCacheRead) {
  const diff = values()
  for (const key of counters) {
    if (key === 'cacheInputTokens' || !valid(current[key])) continue
    diff[key] = Math.max(0, current[key] - previous[key])
    previous[key] = Math.max(previous[key], current[key])
  }
  if (hasCacheRead) diff.cacheInputTokens = diff.inputTokens
  return diff
}
function codexRecord(t, state, e) {
  if (!sameSession(t, e)) {
    if (e.type === 'session_meta') throw Error('Mismatched session header')
    return
  }
  const u = e.type === 'event_msg' && e.payload?.type === 'token_count' && e.payload.info?.total_token_usage
  if (!u || ![u.input_tokens, u.output_tokens, u.total_tokens].some(valid)) return
  const diff = delta(state.previousCumulativeUsage, {
    inputTokens: u.input_tokens, outputTokens: u.output_tokens,
    totalTokens: u.total_tokens ?? (number(u.input_tokens) + number(u.output_tokens)),
    cacheReadTokens: u.cached_input_tokens, cacheWriteTokens: u.cache_write_input_tokens,
    reasoningTokens: u.reasoning_output_tokens
  }, valid(u.cached_input_tokens))
  if (belongs(t, e) && inWindow(t, timestamp(e))) {
    state.seen = true
    accumulate(state.totals, diff)
  }
}
function claudeTokens(u, previous) {
  const read = u.cacheReadInputTokens ?? u.cache_read_input_tokens ?? previous?.cacheReadTokens
  const write = u.cacheCreationInputTokens ?? u.cache_creation_input_tokens ?? u.cacheWriteInputTokens ?? previous?.cacheWriteTokens
  const priorFresh = previous ? previous.inputTokens - number(previous.cacheReadTokens) - number(previous.cacheWriteTokens) : 0
  const input = number(u.inputTokens ?? u.input_tokens ?? priorFresh) + number(read) + number(write)
  const output = number(u.outputTokens ?? u.output_tokens ?? previous?.outputTokens)
  return {
    inputTokens: input, outputTokens: output, totalTokens: input + output,
    cacheReadTokens: valid(read) ? read : undefined, cacheWriteTokens: valid(write) ? write : undefined,
    cacheInputTokens: valid(read) ? input : 0,
    reasoningTokens: number(u.thinkingTokens ?? u.reasoningTokens ?? u.thinking_tokens ??
      u.reasoning_output_tokens ?? u.reasoningOutputTokens ?? previous?.reasoningTokens)
  }
}
function modelCounter(rows, model) {
  let row = rows.find(entry => entry.model === model)
  if (!row) {
    row = { model, ...values() }
    rows.push(row)
  }
  return row
}
function costDelta(previous, cost) {
  const prior = previous.costUsd ?? 0
  previous.costUsd = Math.max(prior, cost)
  return previous.costUsd - prior
}
function claudeCost(state, event, owned) {
  const prior = state.previousCumulativeUsage
  if (valid(event.totalCostUSD)) {
    const amount = costDelta(prior, event.totalCostUSD)
    if (owned) state.costUsd = (state.costUsd ?? 0) + amount
  }
  const models = Object.entries(event.modelUsage ?? {})
  if (!models.every(([name, row]) => /^[\w./:\[\]-]{1,160}$/.test(name) && valid(row?.inputTokens) && valid(row.outputTokens))) return
  for (const [model, row] of models) {
    const previous = modelCounter(prior.models, model)
    const usage = delta(previous, claudeTokens(row, previous), valid(row.cacheReadInputTokens ?? row.cache_read_input_tokens))
    const cost = row.costUSD ?? row.costUsd
    const amount = valid(cost) ? costDelta(previous, cost) : undefined
    if (!owned) continue
    const scoped = modelCounter(state.models, model)
    accumulate(scoped, usage)
    if (amount !== undefined) scoped.costUsd = (scoped.costUsd ?? 0) + amount
  }
}
function claudeRecord(t, state, e) {
  if (!sameSession(t, e)) return
  const owned = belongs(t, e)
  if (e.timestamp !== undefined) state.lastInWindow = owned && inWindow(t, timestamp(e))
  const scoped = owned && state.lastInWindow
  if (e.type === 'cost-state') claudeCost(state, e, scoped)
  if (!scoped) return
  const version = typeof e.version === 'string' && /^\d+\.\d+\.\d+/.exec(e.version)
  if (version) state.version = version[0]
  const m = e.message
  if (e.type === 'assistant' && typeof m?.id === 'string' && m.id && m.usage) {
    const key = digest(m.id)
    state.messages[key] = claudeTokens(m.usage, state.messages[key])
  }
}
function claudeResult(state) {
  const hasModelTotals = state.models.length > 0
  const rows = hasModelTotals ? state.models : Object.values(state.messages)
  if (!rows.length && state.costUsd === undefined) return
  const sum = values()
  for (const row of rows) accumulate(sum, row)
  const result = { ...(rows.length ? sum : {}), costUsd: state.costUsd, version: state.version, hasModelTotals }
  if (hasModelTotals) result.modelUsage = state.models.map(row => ({
    model: row.model, freshInput: row.inputTokens - row.cacheReadTokens - row.cacheWriteTokens,
    cacheRead: row.cacheReadTokens, cacheWrite: row.cacheWriteTokens,
    visibleOutput: Math.max(0, row.outputTokens - row.reasoningTokens), reasoning: row.reasoningTokens,
    totalTokens: row.totalTokens, costUsd: row.costUsd
  }))
  return result
}
function sqliteSteps(t, open) {
  const file = open ? path.join(process.env.XDG_DATA_HOME || path.join(home,'.local','share'),'opencode','opencode.db') : path.join(home,'.zcode','cli','db','db.sqlite')
  const table = open ? 'part' : 'message'
  const predicate = open ? "json_extract(data,'$.type')='step-finish'" : "json_extract(data,'$.role')='assistant'"
  const rows = database(file).prepare(`SELECT json_extract(data,'$.tokens') AS tokens, json_extract(data,'$.cost') AS cost FROM ${table} WHERE session_id=? AND time_created BETWEEN ? AND ? AND ${predicate}`).all(t.sessionId,t.startedAt,t.endedAt)
  const sum = values(); let seen = false, cost
  for (const row of rows) {
    if (!row.tokens) continue
    const u = JSON.parse(row.tokens), read = number(u.cache?.read), write = number(u.cache?.write)
    const input = number(u.input) + (open ? read + write : 0)
    const total = u.total ?? input + number(u.output) + (open ? number(u.reasoning) : 0)
    if (!total && !open) continue // ZCode uses an all-zero placeholder before a provider response.
    seen = true
    accumulate(sum, { inputTokens: input, outputTokens: u.output, reasoningTokens: u.reasoning,
      cacheReadTokens: read, cacheWriteTokens: write, totalTokens: total, cacheInputTokens: valid(u.cache?.read) ? input : 0 })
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
    accumulate(sum, { inputTokens: input, outputTokens: u.outputTokens, totalTokens: input + number(u.outputTokens),
      cacheReadTokens: u.cacheReadTokens, reasoningTokens: u.reasoningTokens, cacheInputTokens: valid(u.cacheReadTokens) ? input : 0 })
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
    accumulate(sum, { inputTokens: input, outputTokens: output, totalTokens: input + output,
      cacheReadTokens: u.get(5), reasoningTokens: u.get(9), cacheInputTokens: u.has(5) ? input : 0 })
  }
  return seen ? sum : undefined
}
async function main() {
  const readers = { codex: jsonl, claude: jsonl, agy, dsh, zcode: t => sqliteSteps(t, false), opencode: t => sqliteSteps(t, true) }
  const result = Object.create(null)
  for (const task of JSON.parse(fs.readFileSync(0, 'utf8'))) {
    if (typeof task.sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(task.sessionId) ||
        !Object.hasOwn(readers, task.backend) || !valid(task.createdAt) || !valid(task.endedAt)) continue
    task.startedAt = Math.max(task.createdAt, task.startedAt ?? task.createdAt)
    if (!(task.startedAt <= task.endedAt)) continue
    if (task.turnId) task.turnIds = [task.turnId]
    try { result[task.id] = await readers[task.backend](task) } catch { /* Unavailable format / runtime: use recorded events. */ }
  }
  for (const db of databases.values()) db.close()
  process.stdout.write(JSON.stringify(result))
}
main().catch(()=>{process.exitCode=1})
