import { createHash } from 'node:crypto'
import type { Agent } from '../agents'
import type { ApiPreset } from '../presets'

export function predictionBinding(agent: Pick<Agent, 'id' | 'backend' | 'model' | 'presetId'>, preset: ApiPreset): string {
  return createHash('sha256').update(JSON.stringify([
    'agentdeck:prediction-binding:v1', agent.id, agent.backend, agent.model, agent.presetId,
    preset.id, preset.name, preset.baseURL, preset.protocol, preset.apiKey, preset.createdAt
  ])).digest('hex')
}
