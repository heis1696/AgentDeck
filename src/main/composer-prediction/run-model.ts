import type { PredictionRunModel } from '../../shared/composer-prediction'
import type { Task, ThinkingLevel } from '../../shared/types'
import type { BackendSession, BackendSessionEvents, BackendTurnStamp } from '../backends/types'
import type { AgentLike } from '../collab-types'
import type { RunClaim } from '../execution/identity'
import { inferPresetProtocol } from '../llm-client'
import type { ApiPreset } from '../presets'
import { relayEligible } from '../relay-archive'
import { predictionBinding } from './binding'

type Source = Pick<PredictionRunModel, 'agentId' | 'backend' | 'presetId' | 'binding'>

function compatiblePreset(backend: string, preset: ApiPreset): boolean {
  if (typeof preset.apiKey !== 'string' || typeof preset.baseURL !== 'string' || !preset.apiKey.trim() || !preset.baseURL.trim()) return false
  const protocol = inferPresetProtocol(preset)
  switch (backend) {
    case 'claude': return protocol === 'anthropic'
    case 'pi': return protocol === (preset.protocol ?? 'openai')
    case 'zcode': return protocol === (preset.protocol ?? (/openrouter\.ai|\/v1$/i.test(preset.baseURL.replace(/\/+$/, '')) ? 'openai' : 'anthropic'))
    default: return false
  }
}

const confirmationPrefixes: Readonly<Record<string, string>> = { claude: 'claude ', pi: 'pi ', zcode: '模型已设置: ' }

function confirmedModel(backend: string, status: string): string | undefined {
  // These are adapter-generated confirmations from Claude init, Pi get_state,
  // and ZCode's successful session/setModel. The caller admits only its own stamp.
  switch (backend) {
    case 'claude': return /^claude ([\w./:+-]{1,160})$/.exec(status)?.[1]
    case 'pi': return /^pi agentdeck-preset\/([\w./:+-]{1,160})$/.exec(status)?.[1]
    case 'zcode': return /^模型已设置: agentdeck-[\da-f]{8}\/([\w./:+-]{1,160})$/.exec(status)?.[1]
  }
}

function includesSecret(value: string, secret: string) {
  return value === secret || (secret.length >= 4 && value.includes(secret))
}

interface Observation {
  stamp: string
  claim: RunClaim
  source: Source
  thinking?: ThinkingLevel
  model?: string
  settled: boolean
  result?: PredictionRunModel
}

export class PredictionRunModels {
  private readonly sessions = new WeakMap<BackendSession, Observation>()

  observe(task: Task, agent: AgentLike | undefined, backend: string, model: string | undefined,
    preset: ApiPreset | undefined, thinking: ThinkingLevel | undefined, claim: RunClaim,
    stamp: BackendTurnStamp, events: BackendSessionEvents) {
    if (!agent || !model?.trim() || !preset || agent.id !== task.agentId || agent.backend !== backend ||
      task.backend !== backend || agent.model !== model || agent.presetId !== preset.id ||
      task.privateCwd || !relayEligible(task) || !compatiblePreset(backend, preset)) return
    if ([agent.id, backend, preset.id].some(id => !/^[\w.-]{1,160}$/.test(id) || includesSecret(id, preset.apiKey))) return

    const source = { agentId: agent.id, backend, presetId: preset.id, binding: predictionBinding(agent, preset) }
    const state: Observation = { stamp: stamp.id, claim, source, thinking, settled: false }
    const credential = preset.apiKey
    const requestedModel = model.trim()
    const confirmationPrefix = confirmationPrefixes[backend]
    const current = (turn: BackendTurnStamp | undefined) => turn?.id === state.stamp && !state.settled
    const observedEvents: BackendSessionEvents = {
      ...events,
      onEvent(event, turn) {
        if (event.kind === 'status' && event.text?.startsWith(confirmationPrefix) && current(turn)) {
          const confirmed = confirmedModel(backend, event.text)
          state.model = confirmed && !confirmed.includes('://') && !includesSecret(confirmed, credential) &&
            (backend !== 'pi' || confirmed === requestedModel) ? confirmed : undefined
        }
        events.onEvent(event, turn)
      },
      onTurnEnd(result, turn) {
        if (current(turn)) {
          state.settled = true
          if (result.ok && state.model) state.result = { runId: state.claim.runId, ...state.source, model: state.model }
        }
        events.onTurnEnd(result, turn)
      }
    }
    return { events: observedEvents, remember: (session: BackendSession) => this.sessions.set(session, state) }
  }

  beginSend(session: BackendSession, claim: RunClaim, stamp: BackendTurnStamp, thinking?: ThinkingLevel) {
    const state = this.sessions.get(session)
    if (!state) return
    // Claude executes a new CLI process and supplies a new init each turn. A ZCode
    // reasoning-level switch can repeat setModel without a model confirmation.
    if (state.source.backend === 'claude' || (state.source.backend === 'zcode' && thinking && thinking !== state.thinking)) {
      state.model = undefined
    }
    if (thinking) state.thinking = thinking
    state.stamp = stamp.id
    state.claim = claim
    state.settled = false
    state.result = undefined
  }

  forCompletion(task: Task, session: BackendSession | undefined, claim: RunClaim): PredictionRunModel | undefined {
    if (!session?.sessionId || task.sessionId !== session.sessionId || task.privateCwd || !relayEligible(task)) return
    const state = this.sessions.get(session)
    const result = state?.result
    if (state?.claim === claim && result?.agentId === task.agentId && result?.backend === task.backend) return result
  }
}
