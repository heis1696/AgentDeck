import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { jsonObject, jsonString, sameExecutablePath, type JsonObject } from '../cli-common'
import type { ResolvedCli } from '../cli-locator'
import type { NativePredictionResult, NativePredictionSink } from '../prompt-prediction'

type PredictionCapability = string[] | 'unavailable' | 'failed'

const HELP_TIMEOUT_MS = 1_800
const PROMPT_SUGGESTIONS_FLAG = '--prompt-suggestions'
const HELP_OPTION = /^[\t ]+(?:-\w,\s+)?--prompt-suggestions(?:[\t ]+(<[^>\r\n]+>|\[[^\]\r\n]+\]))?(?=[\t \r\n]|$)/m
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i

let helpCache: { key: string; retryAfter: number; result: Promise<PredictionCapability> } | undefined

export function probeClaudePrediction(cli: ResolvedCli): Promise<PredictionCapability> {
  let key: string
  try {
    key = JSON.stringify([cli.origin, cli.command, ...cli.prefixArgs].map((file) => {
      const { size, mtimeMs, ctimeMs } = statSync(file)
      return [file, size, mtimeMs, ctimeMs]
    }))
  } catch {
    return Promise.resolve('failed')
  }
  if (helpCache?.key === key && Date.now() < helpCache.retryAfter) return helpCache.result

  // The probe never receives print mode, model arguments or the user's prompt.
  const result = new Promise<PredictionCapability>((resolve) => {
    const env = { ...process.env }
    if (process.versions.electron && sameExecutablePath(cli.command, process.execPath)) env.ELECTRON_RUN_AS_NODE = '1'
    try {
      const child = execFile(cli.command, [...cli.prefixArgs, '--help'], {
        timeout: HELP_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        maxBuffer: 256 * 1024,
        windowsHide: true,
        env
      }, (error, stdout, stderr) => {
        if (error) { resolve('failed'); return }
        const help = `${stdout}\n${stderr}`
        const option = HELP_OPTION.exec(help)
        if (option) resolve(option[1] ? [PROMPT_SUGGESTIONS_FLAG, 'true'] : [PROMPT_SUGGESTIONS_FLAG])
        else resolve(/^(?:Usage|Options):/im.test(help) ? 'unavailable' : 'failed')
      })
      child.stdin?.end()
    } catch {
      resolve('failed')
    }
  })
  const entry = { key, retryAfter: Infinity, result }
  helpCache = entry
  void result.then((value) => {
    if (value === 'failed') entry.retryAfter = Date.now() + 15_000
  })
  return result
}

export function emitClaudePrediction(sink: NativePredictionSink, sessionId: string, result: NativePredictionResult): void {
  // The host may already have disposed this turn's receiver.
  try { sink(sessionId, result) } catch {}
}

export function createClaudePrediction(sink: NativePredictionSink, resumeSessionId?: string, forkSession?: boolean) {
  let sessionId = ''
  let candidate: string | undefined
  let sawResult = false
  let accepting = true
  let mainSucceeded = false
  let closed = false
  const seen = new Set<string>()

  const cancel = () => {
    closed = true
    candidate = undefined
    seen.clear()
  }
  const complete = (text: string | null) => {
    cancel()
    if (sessionId) emitClaudePrediction(sink, sessionId, { status: 'completed', text })
  }
  const publish = () => {
    if (!closed && mainSucceeded && candidate !== undefined) complete(candidate)
  }

  return {
    observeMain(frame: JsonObject, backgroundActive: boolean) {
      if (closed || (frame.parent_tool_use_id != null && frame.parent_tool_use_id !== '')) return
      const isInit = frame.type === 'system' && frame.subtype === 'init'
      const isResult = frame.type === 'result'
      const frameSession = jsonString(frame.session_id)
      if (!sessionId && (isInit || isResult) && frameSession && frameSession.trim() === frameSession) {
        const expected = !resumeSessionId || (forkSession ? frameSession !== resumeSessionId : frameSession === resumeSessionId)
        if (expected) sessionId = frameSession
      }
      if (!sessionId || (frame.session_id != null && frame.session_id !== sessionId)) return
      if (isResult) {
        // A candidate from an earlier result cannot carry over into a callback result.
        if (sawResult || backgroundActive) candidate = undefined
        sawResult = true
        accepting = !backgroundActive
      } else if (sawResult && (isInit || (frame.type === 'assistant' && Array.isArray(jsonObject(frame.message).content)))) {
        // After a provisional result, main-session callback activity permits a new pre-result suggestion.
        candidate = undefined
        sawResult = false
        accepting = true
      }
    },
    read(frame: JsonObject) {
      if (closed || !sessionId || frame.session_id !== sessionId) return
      if (frame.parent_tool_use_id != null && frame.parent_tool_use_id !== '') return
      const uuid = jsonString(frame.uuid).toLowerCase()
      const suggestion = jsonString(frame.suggestion).trim()
      if (!UUID.test(uuid) || !suggestion || seen.has(uuid)) return
      seen.add(uuid)
      if (accepting && candidate === undefined) candidate = suggestion
      publish()
    },
    finishMain(ok: boolean, settledSessionId: string) {
      mainSucceeded = ok && sawResult && accepting && (!settledSessionId || settledSessionId === sessionId)
      publish()
    },
    exit() { if (!closed) complete(null) },
    cancel
  }
}
