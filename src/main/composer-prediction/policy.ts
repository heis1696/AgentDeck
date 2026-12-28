import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { PredictionPolicy } from '../../shared/composer-prediction'
import { sharedPathKey } from '../../shared/path-key'
import { isSubordinateActiveForLeader } from '../../shared/team-evolution'
import { isTriageAgent } from '../../shared/triage'
import type { Task } from '../../shared/types'
import type { IpcContext } from '../ipc/context'
import { atomicWriteJson } from '../persistence'
import { relayEligible } from '../relay-archive'
import { predictionEndpoint } from './model'

type Host = Pick<IpcContext, 'agents' | 'presets'>
type Grant = { id: string; binding?: string }

export function predictionDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function localDirectory(dir: string) {
  if (!path.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) return
  try {
    const real = fs.realpathSync.native(dir)
    if (/^[\\/]{2}/.test(real)) return
    const stat = fs.statSync(real, { bigint: true })
    if (!stat.isDirectory()) return
    fs.accessSync(real, fs.constants.R_OK | fs.constants.X_OK)
    return { key: sharedPathKey(real), identity: [String(stat.dev), String(stat.ino), String(stat.birthtimeNs)] }
  } catch { return }
}

function modelRecipient(host: Host) {
  const agent = host.agents.find(isTriageAgent)
  const model = agent?.model?.trim()
  const preset = host.presets.find(value => value.id === agent?.presetId)
  if (!agent || !model || !/^[\w./:+-]{1,160}$/.test(model) || !preset || !/^[\x21-\x7e]{1,2048}$/.test(preset.apiKey)) return
  const endpoint = predictionEndpoint(preset)
  if (!endpoint || !/^\/(?:[a-z][\w.-]{0,23}\/?)*$/i.test(endpoint.base.pathname) ||
    host.presets.some(({ apiKey: key }) => key && [model, endpoint.url].some(value => value === key || (key.length >= 4 && value.includes(key))))) return
  return { agent, model, preset, endpoint, label: `分诊师 · ${endpoint.url} · ${model}` }
}

function readGrant(file: string): Grant | undefined {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > 1024) throw new Error()
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Grant
    if (typeof value?.id !== 'string' || !/^[\da-f-]{36}$/.test(value.id) ||
      (value.binding !== undefined && (typeof value.binding !== 'string' || !/^[\da-f]{64}$/.test(value.binding)))) throw new Error()
    return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error()
  }
}

export function observePredictionPolicy(host: Host, dir: string, task?: Task) {
  const workspace = task?.worktree?.repoDir || task?.workdir || ''
  const recipient = modelRecipient(host)
  const base = { workspace, ...(recipient ? { recipient: recipient.label } : {}), outbound: false }
  const unavailable = (reason: string) => ({
    view: { ...base, unavailable: reason }, signature: predictionDigest([base, reason, task?.runId]), scope: undefined
  })
  if (!task) return unavailable('任务已不可用')
  if (task.privateCwd) return unavailable('私有工作区禁止发送对话')
  if (!relayEligible(task)) return unavailable('当前任务无法发送对话')
  if (!path.isAbsolute(workspace) || /^[\\/]{2}/.test(workspace)) return unavailable('未绑定可用的本地工作区')
  const key = sharedPathKey(workspace)
  const physical = localDirectory(workspace)
  const worktree = task.worktree
  const executionDirectory = worktree ? localDirectory(task.workdir) : physical
  const accessible = !!physical && !!executionDirectory && (!worktree || (
    worktree.ownerTaskId === task.id && !!worktree.generationId && ['active', 'retained'].includes(worktree.cleanupStatus) &&
    executionDirectory.key === sharedPathKey(worktree.path)
  ))
  const allowed = recipient && isSubordinateActiveForLeader(undefined, recipient.agent, key)
  const file = path.join(dir, 'composer-prediction-policy', predictionDigest(key) + '.json')
  let saved: Grant | undefined
  try { saved = readGrant(file) } catch { return unavailable('无法核对本地工作区同意记录') }
  const context = allowed && physical ? [physical, recipient.agent.id, recipient.agent.workspaceKeys,
    recipient.preset, recipient.model, recipient.endpoint.url, recipient.endpoint.protocol] : undefined
  const binding = (id: string) => context ? predictionDigest([id, context]) : undefined

  // An observed change invalidates the old grant even if the configuration is restored later.
  if (saved?.binding && saved.binding !== binding(saved.id)) {
    try {
      saved = { id: randomUUID() }
      atomicWriteJson(file, saved)
    } catch { return unavailable('无法核对本地工作区同意记录') }
  }
  const target = accessible && allowed ? recipient : undefined
  const view: Omit<PredictionPolicy, 'revision'> = {
    ...base, outbound: !!saved?.binding && !!target,
    ...(!target ? { unavailable: !accessible ? '工作区无法访问' : recipient ? '分诊师在此工作区不可用' : '分诊师尚无可用的 API 预设和模型' } : {})
  }
  return { view, signature: predictionDigest([task.id, task.runId, task.workVersion, workspace, executionDirectory, accessible, context, saved]),
    scope: { file, key, target, binding } }
}
