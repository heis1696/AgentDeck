import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { PredictionPolicy } from '../../shared/composer-prediction'
import { sharedPathKey } from '../../shared/path-key'
import { isSubordinateActiveForLeader } from '../../shared/team-evolution'
import { isPredictionAgent } from '../../shared/composer-prediction'
import { predictionBinding } from './binding'
import type { Task } from '../../shared/types'
import type { IpcContext } from '../ipc/context'
import { atomicWriteJson } from '../persistence'
import { relayEligible } from '../relay-archive'
import { predictionEndpoint } from './model'

type Host = Pick<IpcContext, 'agents' | 'presets' | 'backends'>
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

export type PolicyMode = 'native' | 'model' | 'issue' | 'fallback'

function predictionSetupProblem(host: Host): string {
  const agent = host.agents.find(isPredictionAgent)
  const preset = host.presets.find(p => p.id === agent?.presetId)
  if (!agent?.model?.trim() || !preset || !preset.apiKey) return '请在系统引擎中为预测师配置 API 预设和模型'
  if (!predictionEndpoint(preset)) {
    if (/^http:\/\//i.test(preset.baseURL)) return '预测师仅允许本机回环地址使用 HTTP，请改用 HTTPS 预设'
    return '预测师 API 地址不可用，请检查协议、路径及地址中是否包含凭据或查询参数'
  }
  return '预测师模型名称、API 地址路径或密钥格式无效，请检查预设'
}

function recipientFor(host: Host, task: Task, mode: PolicyMode) {
  const dedicated = mode === 'model' || mode === 'fallback'
  const agent = dedicated ? host.agents.find(isPredictionAgent) : host.agents.find(a => a.id === task.agentId)
  const preset = host.presets.find(p => p.id === agent?.presetId)
  const model = agent?.model?.trim()
  const containsKey = (text: string) => host.presets.some(({ apiKey: key }) =>
    key && (text === key || (key.length >= 4 && text.includes(key))))
  const validName = (text: string) => /^[\w./:+-]{1,160}$/.test(text) && !text.includes('://') && !containsKey(text)
  if (mode === 'native') {
    const capability = host.backends?.get(task.backend)?.promptPrediction
    if ((task.backend === 'claude' && capability === 'push') || (task.backend === 'codex' && capability === 'request')) {
      if (task.agentId && (!agent || agent.backend !== task.backend)) return
      if (model && !validName(model)) return
      const override = task.backend === 'claude' && model && agent?.presetId
      const endpoint = override && preset ? predictionEndpoint(preset) : undefined
      if (override && (!endpoint || containsKey(endpoint.url))) return
      const label = [task.backend === 'claude' ? 'Claude Code' : 'Codex', endpoint?.base.origin ?? '当前 CLI 会话', model].filter(Boolean).join(' · ')
      return { kind: 'native' as const, agent, label, capability, preset: override ? preset : undefined, model }
    }
    return
  }
  if (!agent || !model || !validName(model) || !preset || !/^[\x21-\x7e]{1,2048}$/.test(preset.apiKey)) return
  const endpoint = predictionEndpoint(preset)
  if (!endpoint || containsKey(endpoint.url) || endpoint.base.pathname.split('/').some(part => part && !/^[a-z][\w.-]{0,23}$/i.test(part))) return
  const record = task.predictionRunModel
  if (!dedicated && (!record || !task.runId || record.runId !== task.runId ||
    record.agentId !== task.agentId || record.backend !== task.backend || record.backend !== agent.backend ||
    record.presetId !== preset.id || record.binding !== predictionBinding(agent, preset) || !validName(record.model))) return
  const actual = dedicated ? model : record!.model
  return { kind: 'api' as const, agent, preset, model: actual, endpoint,
    label: (dedicated ? '预测师' : 'Issue 主模型') + ' · ' + endpoint.url + ' · ' + actual }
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

export function observePredictionPolicy(host: Host, dir: string, task: Task | undefined, mode: PolicyMode) {
  const workspace = task?.worktree?.repoDir || task?.workdir || ''
  const recipient = task && recipientFor(host, task, mode)
  const base: Omit<PredictionPolicy, 'revision'> = { workspace, mode: mode === 'fallback' ? 'model' : mode,
    ...(recipient ? { recipient: recipient.label } : {}), outbound: false }
  const unavailable = (reason: string) => ({
    view: { ...base, unavailable: reason }, signature: predictionDigest([mode, base, reason, task?.runId]), scope: undefined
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
  const allowed = recipient && (!recipient.agent || isSubordinateActiveForLeader(undefined, recipient.agent, key))
  const dedicated = mode === 'model' || mode === 'fallback'
  const fileKey = predictionDigest(['prediction-v2', key, mode, ...(!dedicated ? [task.backend, task.agentId] : [])])
  const file = path.join(dir, 'composer-prediction-policy', fileKey + '.json')
  let saved: Grant | undefined
  try { saved = readGrant(file) } catch { return unavailable('无法核对本地工作区同意记录') }
  const context = allowed && physical ? [fileKey, physical, recipient.agent?.id, recipient.agent?.backend,
    recipient.agent?.workspaceKeys, recipient.preset, recipient.model, recipient.label, recipient.agent?.presetId,
    dedicated && recipient.agent?.systemPrompt, dedicated && recipient.agent?.thinking] : undefined
  const binding = (id: string) => context ? predictionDigest([id, context]) : undefined
  // A running Issue has no successful model binding yet. Lack of evidence cannot authorize
  // a request and must not erase another task's valid consent just by opening its panel.
  if (saved?.binding && saved.binding !== binding(saved.id) && !(mode === 'issue' && !task.predictionRunModel && physical)) {
    try {
      saved = { id: randomUUID() }
      atomicWriteJson(file, saved)
    } catch { return unavailable('无法核对本地工作区同意记录') }
  }
  const target = accessible && allowed ? recipient : undefined
  const reason = !accessible ? '工作区无法访问' : mode === 'native' ? '该后端无法提供可核实的原生预测'
    : mode === 'issue' ? '本轮没有可核验的主模型 API 连接，或模型配置已变更'
    : recipient ? '预测师在此工作区不可用' : predictionSetupProblem(host)
  const view: Omit<PredictionPolicy, 'revision'> = {
    ...base, outbound: !!saved?.binding && !!target && saved.binding === binding(saved.id),
    ...(!target ? { unavailable: reason } : {})
  }
  return { view, signature: predictionDigest([mode, task.id, task.runId, task.workVersion, workspace, executionDirectory, accessible, context, saved]),
    scope: { file, key, target, binding, grant: saved?.binding } }
}
