import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { isJsonObject, jsonObject, killProcessTree, sameExecutablePath, type JsonObject } from './cli-common'
import { resolveCli } from './cli-locator'
import type { CodexPredictionInput, NativePredictionResult } from './prompt-prediction'

const TIMEOUT_MS = 10_000
const CLEANUP_TIMEOUT_MS = 2_000
const MAX_FRAME_LENGTH = 32 * 1024 * 1024
const CLIENT_NAME = 'agentdeck_prediction'
const PREDICTION_REQUEST = 'thread/prediction/request'
const PREDICTION_UPDATED = 'thread/prediction/updated'

function isCurrent(input: CodexPredictionInput): boolean {
  try {
    return !input.signal.aborted && input.isCurrent() && !input.signal.aborted
  } catch {
    return false
  }
}

function finalMessage(turn: JsonObject): JsonObject | undefined {
  if (!Array.isArray(turn.items)) return undefined
  for (let i = turn.items.length - 1; i >= 0; i--) {
    const item = turn.items[i]
    if (isJsonObject(item) && item.type === 'agentMessage') return item
  }
  return undefined
}

function verifiedSourceTurn(result: JsonObject, input: CodexPredictionInput): string | undefined {
  const thread = jsonObject(result.thread)
  if (thread.id !== input.threadId || !Array.isArray(thread.turns)) return undefined
  const status = jsonObject(thread.status).type
  if (status !== 'idle' && status !== 'notLoaded') return undefined
  const latest = jsonObject(thread.turns.at(-1))
  if (latest.status !== 'completed' || typeof latest.id !== 'string' || !latest.id.trim()) return undefined
  if (latest.itemsView !== undefined && latest.itemsView !== 'full') return undefined
  if (input.sourceTurnId !== undefined && latest.id !== input.sourceTurnId) return undefined
  const final = finalMessage(latest)
  if (final?.text !== input.finalText) return undefined
  if (final.phase != null && final.phase !== 'final_answer') return undefined

  // A repeated terminal reply cannot identify the host turn without a provider turn ID.
  for (let i = 0; i < thread.turns.length - 1; i++) {
    const earlier = jsonObject(thread.turns[i])
    if (earlier.id === latest.id) return undefined
    if (input.sourceTurnId === undefined && finalMessage(earlier)?.text === input.finalText) return undefined
  }
  return latest.id
}

function upstreamLacksPrediction(userAgent: string): boolean {
  // Releases predating the endpoint degrade fast. Everything else is decided by the
  // real thread/prediction/request reply: builds of the same version may or may not
  // wire the declared method, so a version string alone cannot decide capability.
  const match = /^[^/\s]+\/0\.(\d+)\.(\d+)(?:\s|$)/.exec(userAgent)
  return !!match && Number(match[1]) < 180
}

function readPrediction(result: unknown): NativePredictionResult {
  if (!isJsonObject(result) || result.type !== 'completed') return { status: 'failed' }
  if (result.text === null) return { status: 'completed', text: null }
  if (typeof result.text !== 'string') return { status: 'failed' }
  return { status: 'completed', text: result.text.trim() ? result.text : null }
}

async function stopAppServer(child: ChildProcessWithoutNullStreams, closed: Promise<void>): Promise<boolean> {
  if (process.platform === 'win32') return (await killProcessTree(child)).ok
  if (child.pid) {
    // The npm launcher can leave the native Codex process in its process group.
    try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false
    }
  }
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), CLEANUP_TIMEOUT_MS) })
  try {
    return await Promise.race([closed.then(() => true), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Uses the Codex session ID as a thread ID. Reads only durable source history. */
export async function requestCodexPrediction(input: CodexPredictionInput): Promise<NativePredictionResult> {
  if (!input.threadId.trim() || !input.finalText.trim() || !input.workdir.trim() || !isCurrent(input)) {
    return { status: 'failed' }
  }
  const cli = resolveCli('codex')
  if (!cli) return { status: 'unavailable' }

  let child: ChildProcessWithoutNullStreams
  try {
    const env = { ...process.env }
    if (process.versions.electron && sameExecutablePath(cli.command, process.execPath)) env.ELECTRON_RUN_AS_NODE = '1'
    child = spawn(cli.command, [
      ...cli.prefixArgs, 'app-server', '-c', 'features.prediction_preserve_parent_tools=false'
    ], { cwd: input.workdir, env, windowsHide: true, detached: process.platform !== 'win32', stdio: 'pipe' })
  } catch {
    return { status: 'failed' }
  }

  const closed = new Promise<void>(resolve => child.once('close', resolve))
  const result = await new Promise<NativePredictionResult>((resolve) => {
    let pendingId: number | undefined = 1
    let sourceTurnId: string | undefined
    let acknowledged = false
    let prediction: NativePredictionResult | undefined
    let settled = false
    let buffer = ''

    const finish = (result: NativePredictionResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal.removeEventListener('abort', fail)
      resolve(result)
    }
    const fail = () => finish({ status: 'failed' })
    const timer = setTimeout(fail, TIMEOUT_MS)
    const send = (frame: JsonObject) => {
      if (!settled) child.stdin.write(`${JSON.stringify(frame)}\n`)
    }
    const deliver = () => {
      if (acknowledged && prediction) finish(isCurrent(input) ? prediction : { status: 'failed' })
    }

    const receive = (frame: JsonObject) => {
      if (typeof frame.method === 'string') {
        // A server request would require client participation. Terminate without replying.
        if (Object.hasOwn(frame, 'id')) { fail(); return }
        const params = jsonObject(frame.params)
        if (params.threadId !== input.threadId) return
        if (frame.method === 'turn/started') { fail(); return }
        if (frame.method !== PREDICTION_UPDATED || !sourceTurnId || params.sourceTurnId !== sourceTurnId) return
        prediction ??= readPrediction(params.result)
        deliver()
        return
      }
      if (pendingId === undefined || frame.id !== pendingId) return
      if (Object.hasOwn(frame, 'error') || !isJsonObject(frame.result)) {
        // Only method-not-found (including the 0.180.0 stub) proves the
        // capability is unavailable and permits a separately authorized fallback.
        if (jsonObject(frame.error).code === -32601) finish({ status: 'unavailable' })
        else fail()
        return
      }

      if (pendingId === 1) {
        const { userAgent } = frame.result
        if (typeof userAgent !== 'string' || !userAgent.trim()) { fail(); return }
        if (upstreamLacksPrediction(userAgent)) { finish({ status: 'unavailable' }); return }
        pendingId = 2
        send({ method: 'initialized' })
        send({ id: pendingId, method: 'thread/read', params: { threadId: input.threadId, includeTurns: true } })
      } else if (pendingId === 2) {
        const verified = verifiedSourceTurn(frame.result, input)
        if (!verified || !isCurrent(input)) { fail(); return }
        // Cold resume may initialize MCP, prewarm a model, and start saved goals.
        // The request names the durable source directly, so leave the thread unloaded.
        sourceTurnId = verified
        pendingId = 3
        send({ id: pendingId, method: PREDICTION_REQUEST, params: { threadId: input.threadId, sourceTurnId } })
      } else {
        if (Object.keys(frame.result).length !== 0) { fail(); return }
        acknowledged = true
        pendingId = undefined
        deliver()
      }
    }

    const receiveLine = (line: string) => {
      if (line.length > MAX_FRAME_LENGTH) { fail(); return }
      let parsed: unknown
      try { parsed = JSON.parse(line) } catch { return }
      if (isJsonObject(parsed)) receive(parsed)
    }

    child.on('error', fail)
    child.once('close', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stderr.on('error', fail)
    child.stderr.resume()
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (settled) return
      buffer += chunk
      let index: number
      while (!settled && (index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        receiveLine(line)
      }
      if (buffer.length > MAX_FRAME_LENGTH) fail()
    })
    input.signal.addEventListener('abort', fail, { once: true })
    if (input.signal.aborted) { fail(); return }
    send({ id: pendingId, method: 'initialize', params: {
      clientInfo: { name: CLIENT_NAME, version: '1.0.0' }, capabilities: { experimentalApi: true }
    } })
  })

  if (!await stopAppServer(child, closed)) {
    try { child.kill('SIGKILL') } catch {}
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    child.unref()
    return { status: 'failed' }
  }
  return isCurrent(input) ? result : { status: 'failed' }
}
