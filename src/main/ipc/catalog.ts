import { ipcMain, app, type IpcMainInvokeEvent } from 'electron'
import { showOpenDialog, showSaveDialog } from '../file-dialog'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { listZcodeModels } from '../backends/zcode-config'
import { listAgyModels } from '../backends/agy'
import { listPiModels } from '../backends/pi'
import { listWorkbuddyModels } from '../backends/workbuddy'
import { defaultAgents, newAgentId, saveAgents, type Agent } from '../agents'
import { newAgentGroupId, saveAgentGroups } from '../agent-groups'
import { draftAgent, improveAgent, evaluateDraft } from '../agent-forge'
import { parseAgentMarkdown, serializeAgentMarkdown } from '../agent-exchange'
import { mergeAgentBundle, parseAgentBundle, serializeAgentBundle, type AgentBundle } from '../agent-bundle'
import type { AgentBundleApplyResult, AgentBundleExportResult, AgentBundlePreviewResult } from '../../shared/agent-bundle'
import { isPredictionAgent } from '../../shared/composer-prediction'
import type { AgentDraft } from '../../shared/forge'
import { deriveWorkspaceKeySync } from '../../shared/team-evolution'
import { isSystemAgent } from '../../shared/triage'
import { TriageBroker } from '../thinking-triage'
import { fetchPresetModels, newPresetId, savePresets } from '../presets'
import { parseAgentGroups, parseAgents, parseAutomationCreate, parseAutomationUpdate, parseBackendId, parseId, parsePresets, parseTriageAssess } from '../ipc-validation'
import type { AgentThinking } from '../../shared/types'
import type { IpcContext } from './context'
import type { WorkerTuneDiscardResult, WorkerTuneListResult, WorkerTuneSaveResult } from '../../shared/worker-tune'

type PlaybookRunInput = { workdir?: string; variables?: Record<string, string>; agentId?: string; thinking?: AgentThinking }

function parsePlaybookRunInput(value: unknown): PlaybookRunInput | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('run-playbook 参数无效')
  const rec = value as Record<string, unknown>
  const result: PlaybookRunInput = {}
  if (rec.workdir !== undefined) {
    if (typeof rec.workdir !== 'string') throw new Error('workdir 必须是字符串')
    result.workdir = rec.workdir
  }
  if (rec.variables !== undefined) {
    if (!rec.variables || typeof rec.variables !== 'object' || Array.isArray(rec.variables)) throw new Error('variables 必须是对象')
    const variables: Record<string, string> = {}
    for (const [key, val] of Object.entries(rec.variables as Record<string, unknown>)) {
      if (typeof val !== 'string') throw new Error(`variables.${key} 必须是字符串`)
      variables[key] = val
    }
    result.variables = variables
  }
  if (rec.agentId !== undefined) {
    if (typeof rec.agentId !== 'string') throw new Error('agentId 必须是字符串')
    result.agentId = rec.agentId
  }
  if (rec.thinking !== undefined) {
    if (typeof rec.thinking !== 'string' || !['off', 'low', 'medium', 'high', 'xhigh', 'max', 'auto'].includes(rec.thinking)) throw new Error('thinking 无效')
    result.thinking = rec.thinking as AgentThinking
  }
  return result
}

/** 配置包大小上限：正常几百 KB，超出基本是选错文件 */
const MAX_BUNDLE_BYTES = 10 * 1024 * 1024

function fileStamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/**
 * 写名单备份文件并返回路径。独占创建（wx）+ 同名换序号重试：时间戳只精确到秒，同一秒内的第二次备份
 * 不得覆盖前一份——那可能是原名单唯一的副本。
 */
function writeBackupExclusive(dir: string, prefix: string, text: string): string {
  fs.mkdirSync(dir, { recursive: true })
  const stamp = fileStamp()
  for (let attempt = 0; ; attempt++) {
    const backupPath = path.join(dir, `${prefix}-${stamp}${attempt > 0 ? `-${attempt}` : ''}.json`)
    try {
      fs.writeFileSync(backupPath, text, { encoding: 'utf8', flag: 'wx' })
      return backupPath
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 99) throw err
    }
  }
}

/** 名单已落盘后的收尾动作（调度泵 / 广播）各自兜底：抛错只记日志，不能把已完成的保存报告成失败 */
function settleAfterSave(label: string, action: () => void): void {
  try {
    action()
  } catch (err) {
    console.error(`[Catalog IPC] ${label}失败（名单已保存）`, err)
  }
}

function registerTuneIpc(ctx: IpcContext): void {
  const service = ctx.teamEvolution
  const authorized = (event: IpcMainInvokeEvent) => {
    const sender = ctx.getWindow()?.webContents
    return sender && event.sender === sender && event.senderFrame && event.senderFrame === sender.mainFrame
  }
  const denied = { ok: false, error: '调优提案仅供主窗口主框架操作' } as const
  const invalid = { ok: false, error: '调优提案参数无效' } as const
  service?.onTuneChanged(() => {
    const sender = ctx.getWindow()?.webContents
    if (sender && !sender.isDestroyed()) sender.send('agents:tune-changed')
  })
  ipcMain.handle('agents:tune-list', (event, ...args: unknown[]): WorkerTuneListResult => {
    if (!authorized(event) || !service) return denied
    return args.length === 0 ? service.listTuneProposals() : invalid
  })
  ipcMain.handle('agents:tune-save', async (event, ...args: unknown[]): Promise<WorkerTuneSaveResult> => {
    if (!authorized(event) || !service) return denied
    const [id, baseVersion] = args
    if (args.length !== 2 || typeof id !== 'string' || !id || typeof baseVersion !== 'string' || !baseVersion) return invalid
    try {
      return await service.saveTuneProposal(id, baseVersion)
    } catch (err) {
      console.error('[Catalog IPC] 调优保存失败', err)
      return { ok: false, error: '调优保存失败，请核对当前名册' }
    }
  })
  ipcMain.handle('agents:tune-discard', (event, ...args: unknown[]): WorkerTuneDiscardResult | Promise<WorkerTuneDiscardResult> => {
    if (!authorized(event) || !service) return denied
    const [id] = args
    return args.length === 1 && typeof id === 'string' && id ? service.discardTuneProposal(id) : invalid
  })
}

export function registerCatalogIpc(ctx: IpcContext) {
  registerTuneIpc(ctx)
  /** 用户侧覆盖既有 Agent 前留一份修订快照，供历史回滚 */
  const recordUserRevisions = (nextAgents: readonly Agent[], reason: string) => {
    if (!ctx.agentRevisionStore) return
    const prevById = new Map(ctx.agents.map((a) => [a.id, a]))
    for (const nextAgent of nextAgents) {
      const prev = prevById.get(nextAgent.id)
      if (!prev) continue
      const changed = prev.name !== nextAgent.name
        || (prev.role ?? '') !== (nextAgent.role ?? '')
        || (prev.systemPrompt ?? '') !== (nextAgent.systemPrompt ?? '')
        || (prev.note ?? '') !== (nextAgent.note ?? '')
        || (prev.thinking ?? '') !== (nextAgent.thinking ?? '')
        || Boolean(prev.sharedWorkspace) !== Boolean(nextAgent.sharedWorkspace)
      if (changed) ctx.agentRevisionStore.record(prev, { kind: 'user', label: '用户' }, reason)
    }
  }

  ipcMain.handle('automations:list', () => ctx.automationStore.list())
  ipcMain.handle('automations:create', (_e, input: unknown) => ctx.automationStore.create(parseAutomationCreate(input)))
  ipcMain.handle('automations:update', (_e, id: unknown, patch: unknown) => ctx.automationStore.update(parseId(id, 'automationId'), parseAutomationUpdate(patch)))
  ipcMain.handle('automations:delete', (_e, id: unknown) => ({ ok: ctx.automationStore.remove(parseId(id, 'automationId')) }))
  ipcMain.handle('automations:run-now', (_e, id: unknown) => {
    const automationId = parseId(id, 'automationId')
    const automation = ctx.automationStore.get(automationId)
    if (automation?.kind === 'playbook' && ctx.runPlaybook) return ctx.runPlaybook(automationId, {})
    const task = ctx.runAutomation(automationId)
    const runs = ctx.listAutomationRuns?.(automationId, 10) ?? []
    if (task) {
      const run = runs.find((item) => item.taskId === task.id) ?? runs[0]
      return run ? { ok: true, task, run } : { ok: true, task }
    }
    const latest = runs[0]
    return latest
      ? { ok: false, error: latest.summary || 'Automation is disabled or incomplete', run: latest }
      : { ok: false, error: 'Automation is disabled or incomplete' }
  })
  ipcMain.handle('automations:runs', (_e, automationId: unknown, limit: unknown) => {
    const id = automationId === undefined || automationId === null
      ? undefined
      : parseId(automationId, 'automationId')
    const parsedLimit = typeof limit === 'number' && Number.isFinite(limit)
      ? Math.max(1, Math.min(500, Math.round(limit)))
      : 50
    return ctx.listAutomationRuns ? ctx.listAutomationRuns(id, parsedLimit) : ctx.automationStore.listRuns(id, parsedLimit)
  })
  ipcMain.handle('automations:dry-run', async (_e, id: unknown) => {
    const automationId = parseId(id, 'automationId')
    if (!ctx.dryRunAutomation) throw new Error('自动化引擎未就绪')
    return ctx.dryRunAutomation(automationId)
  })
  ipcMain.handle('automations:run-playbook', async (_e, id: unknown, input: unknown) => {
    const automationId = parseId(id, 'automationId')
    if (!ctx.runPlaybook) throw new Error('自动化引擎未就绪')
    return ctx.runPlaybook(automationId, parsePlaybookRunInput(input))
  })

  ipcMain.handle('agents:list', () => ctx.agents)
  ipcMain.handle('agents:save', (_e, list: unknown) => {
    let parsed = parseAgents(list).filter((agent) => ctx.backends.has(agent.backend))
    const prediction = ctx.agents.find(isPredictionAgent)
    if (prediction && !parsed.some(isPredictionAgent)) parsed.push(prediction)
    // 分组能力启用时清理指向已删分组的 groupId（引用一致性；纯 groupId 变动不计入修订记录——changed 判断不含 groupId）
    if (ctx.agentGroups !== undefined) {
      const validGroupIds = new Set(ctx.agentGroups.map((group) => group.id))
      parsed = parsed.map((agent) => {
        if (!agent.groupId || validGroupIds.has(agent.groupId)) return agent
        const next = { ...agent }
        delete next.groupId
        return next
      })
    }
    recordUserRevisions(parsed, '用户手动编辑保存')
    ctx.agents = saveAgents(parsed)
    ctx.runner?.pumpScheduler?.()
    ctx.broadcastAgents?.(ctx.agents)
    return ctx.agents
  })
  ipcMain.handle('agents:reviews', (_e, rawOpts: unknown) => {
    if (!ctx.workerReviewStore) return { ok: true, summaries: {}, records: [] }
    const opts = rawOpts && typeof rawOpts === 'object' && !Array.isArray(rawOpts) ? (rawOpts as Record<string, unknown>) : {}
    const workerId = typeof opts.workerId === 'string' && opts.workerId.trim() ? opts.workerId.trim() : undefined
    const workspaceDir = typeof opts.workspaceDir === 'string' && opts.workspaceDir.trim() ? opts.workspaceDir.trim() : undefined
    const workspaceKey = workspaceDir ? deriveWorkspaceKeySync(workspaceDir) : undefined
    const summaries = ctx.workerReviewStore.summarizeAll(ctx.agents.map((a) => a.id), workspaceKey || undefined)
    const records = workerId ? ctx.workerReviewStore.listRecent(workerId, workspaceKey || undefined, 20) : undefined
    return { ok: true, summaries, ...(records ? { records } : {}) }
  })
  ipcMain.handle('agents:revisions', (_e, agentId: unknown) => {
    const id = parseId(agentId, 'agentId')
    return { ok: true, revisions: ctx.agentRevisionStore?.list(id) ?? [] }
  })
  ipcMain.handle('agents:rollback', (_e, agentId: unknown, revisionId: unknown) => {
    if (!ctx.teamEvolution) return { ok: false, error: '团队自进化服务未初始化' }
    return ctx.teamEvolution.rollbackAgent(parseId(agentId, 'agentId'), parseId(revisionId, 'revisionId'))
  })
  ipcMain.handle('agents:toggle-lock', (_e, agentId: unknown, locked: unknown) => {
    if (!ctx.teamEvolution) return { ok: false, error: '团队自进化服务未初始化' }
    if (typeof locked !== 'boolean') return { ok: false, error: 'locked 必须是布尔值' }
    return ctx.teamEvolution.toggleLock(parseId(agentId, 'agentId'), locked)
  })
  ipcMain.handle('agents:toggle-enabled', (_e, agentId: unknown, disabled: unknown) => {
    const id = parseId(agentId, 'agentId')
    if (typeof disabled !== 'boolean') return { ok: false, error: 'disabled 必须是布尔值' }
    const target = ctx.agents.find((agent) => agent.id === id)
    if (!target) return { ok: false, error: '目标 Agent 不存在' }
    // 停用只影响领队侧可见性：保留编制关系（subordinates/consultants 不动），启用即恢复
    ctx.agents = saveAgents(ctx.agents.map((agent) => {
      if (agent.id !== id) return agent
      const next = { ...agent }
      if (disabled) next.disabled = true
      else delete next.disabled
      return next
    }))
    ctx.broadcastAgents?.(ctx.agents)
    return { ok: true, agents: ctx.agents }
  })
  ipcMain.handle('agents:toggle-prototype', (_e, leaderId: unknown, prototypeId: unknown, active: unknown) => {
    if (!ctx.teamEvolution) return { ok: false, error: '团队自进化服务未初始化' }
    if (typeof active !== 'boolean') return { ok: false, error: 'active 必须是布尔值' }
    return ctx.teamEvolution.togglePrototype(parseId(leaderId, 'leaderId'), parseId(prototypeId, 'prototypeId'), active)
  })
  ipcMain.handle('agents:new-id', () => newAgentId())
  // Agent 自定义分组（agents:groups-*）：列表 / 新 id / 整体保存（保存后级联清理失效归属并广播）
  ipcMain.handle('agents:groups-list', () => ctx.agentGroups ?? [])
  ipcMain.handle('agents:groups-new-id', () => newAgentGroupId())
  ipcMain.handle('agents:groups-save', (_e, list: unknown) => {
    const saved = saveAgentGroups(parseAgentGroups(list))
    ctx.agentGroups = saved
    // 级联清理一致性：删除分组后，隶属该分组的 Agent.groupId 自动清空（成员保留，渲染层归入「未分组」）
    const validIds = new Set(saved.map((group) => group.id))
    if (ctx.agents.some((agent) => agent.groupId && !validIds.has(agent.groupId))) {
      ctx.agents = saveAgents(ctx.agents.map((agent) => {
        if (!agent.groupId || validIds.has(agent.groupId)) return agent
        const next = { ...agent }
        delete next.groupId
        return next
      }))
      ctx.broadcastAgents?.(ctx.agents)
    }
    ctx.broadcastAgentGroups?.(saved)
    return saved
  })
  ipcMain.handle('agents:models', async (_e, backendId: unknown) => {
    const id = parseBackendId(backendId)
    if (id === 'zcode') {
      const catalog = listZcodeModels(ctx.settings.zcodePath || undefined)
      if (catalog.models.length) return { backend: id, source: 'catalog', default: catalog.defaultModel, models: catalog.models }
    }
    if (id === 'agy') {
      const catalog = await listAgyModels()
      if (catalog.models.length) return { backend: id, source: 'catalog', models: catalog.models }
    }
    if (id === 'pi') {
      const catalog = await listPiModels()
      if (catalog.models.length) return { backend: id, source: 'catalog', models: catalog.models }
    }
    if (id === 'workbuddy') {
      const catalog = await listWorkbuddyModels()
      if (catalog.models.length) return { backend: id, source: 'catalog', models: catalog.models }
    }
    const common: Record<string, string[]> = {
      claude: ['sonnet', 'opus', 'haiku'],
      codex: ['gpt-5.5', 'gpt-5.2-codex'],
      opencode: [],
      dsh: [],
      agy: [],
      pi: [],
      workbuddy: ['default-model', 'fast-model', 'balanced-model', 'primary-model', 'deep-model']
    }
    return { backend: id, source: 'freeform', models: common[id] ?? [] }
  })
  // 锻造师·生成：一句描述 → 草稿或澄清问题（answers 提供即强制出稿；失败走 {ok:false,error}，不抛异常）
  ipcMain.handle('agents:draft', (_e, description: unknown, answers: unknown) => {
    if (typeof description !== 'string' || !description.trim()) return { ok: false, error: '描述不能为空' }
    const text = description.trim()
    if (text.length > 2000) return { ok: false, error: '描述过长（最多 2000 字符）' }
    let parsedAnswers: string[] | undefined
    if (answers !== null && answers !== undefined) {
      if (!Array.isArray(answers) || answers.length > 5 || answers.some((a) => typeof a !== 'string' || a.length > 1000)) {
        return { ok: false, error: '澄清回答格式非法（最多 5 条，每条 ≤1000 字符）' }
      }
      parsedAnswers = (answers as string[]).map((a) => a.trim())
    }
    return draftAgent(ctx, text, parsedAnswers)
  })
  // 锻造师·改进：既有 agent + 反馈 → 最小改动修订（字段级 diff 由渲染层确认）
  ipcMain.handle('agents:improve', (_e, agentId: unknown, feedback: unknown) => {
    if (typeof agentId !== 'string' || !agentId.trim()) return { ok: false, error: 'agentId 非法' }
    if (typeof feedback !== 'string' || !feedback.trim()) return { ok: false, error: '反馈不能为空' }
    const text = feedback.trim()
    if (text.length > 2000) return { ok: false, error: '反馈过长（最多 2000 字符）' }
    return improveAgent(ctx, agentId.trim(), text)
  })
  // 锻造师·评测：草稿 → should/should-not 触发命中体检（passRate 应用侧复算，不信任自报）
  ipcMain.handle('agents:evaluate', (_e, draft: unknown) => {
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) return { ok: false, error: 'draft 非法' }
    const raw = draft as Record<string, unknown>
    if (typeof raw.name !== 'string' || !raw.name.trim() || typeof raw.systemPrompt !== 'string' || !raw.systemPrompt.trim()) {
      return { ok: false, error: 'draft 缺少 name/systemPrompt' }
    }
    const clean: AgentDraft = {
      name: raw.name.trim().slice(0, 32),
      systemPrompt: raw.systemPrompt.trim().slice(0, 4000),
      color: typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color) ? raw.color : '#4f8cff',
      ...(typeof raw.role === 'string' && raw.role.trim() ? { role: raw.role.trim().slice(0, 40) } : {}),
      ...(typeof raw.note === 'string' && raw.note.trim() ? { note: raw.note.trim().slice(0, 200) } : {}),
      ...(typeof raw.model === 'string' && raw.model.trim() ? { model: raw.model.trim().slice(0, 64) } : {})
    }
    return evaluateDraft(ctx, clean)
  })
  // subagent Markdown 导入：系统选文件 → 草稿（渲染层复用生成确认视图；用户取消也走 {ok:false}）
  ipcMain.handle('agents:import-md', async () => {
    const picked = await showOpenDialog(null, { properties: ['openFile'], filters: [{ name: 'Markdown / Claude subagent', extensions: ['md'] }] })
    const file = picked.filePaths?.[0]
    if (!file) return { ok: false, error: '已取消导入' }
    try {
      return parseAgentMarkdown(fs.readFileSync(file, 'utf8'))
    } catch (err) {
      return { ok: false, error: `读取失败：${err instanceof Error ? err.message : String(err)}` }
    }
  })
  // subagent Markdown 导出：另存对话框 → 写盘（系统内置 Agent 不参与导出）
  ipcMain.handle('agents:export-md', async (_e, agentId: unknown) => {
    const id = typeof agentId === 'string' ? agentId.trim() : ''
    const agent = ctx.agents.find((a) => a.id === id)
    if (!agent) return { ok: false, error: '目标 Agent 不存在' }
    if (isSystemAgent(agent)) return { ok: false, error: '系统内置 Agent 不支持导出为 Markdown' }
    const safeName = agent.name.replace(/[\\/:*?"<>|]/g, '_')
    const picked = await showSaveDialog(null, { defaultPath: `${safeName}.md`, filters: [{ name: 'Markdown', extensions: ['md'] }] })
    if (picked.canceled || !picked.filePath) return { ok: false, error: '已取消导出' }
    try {
      fs.writeFileSync(picked.filePath, serializeAgentMarkdown(agent), 'utf8')
      return { ok: true, path: picked.filePath }
    } catch (err) {
      return { ok: false, error: `写入失败：${err instanceof Error ? err.message : String(err)}` }
    }
  })

  // 全量配置包：一键导出（Agent + 分组，不含任何 API Key）/ 选文件预览 / 确认后合并
  const bundleText = () => serializeAgentBundle(ctx.agents, ctx.agentGroups ?? [], ctx.presets, app.getVersion())
  let pendingImport: { token: string; fileName: string; bundle: AgentBundle } | null = null
  const mergePending = (bundle: AgentBundle) => mergeAgentBundle(
    bundle,
    { agents: ctx.agents, groups: ctx.agentGroups ?? [], presets: ctx.presets },
    (backend) => ctx.backends.has(backend)
  )
  ipcMain.handle('agents:export-all', async (): Promise<AgentBundleExportResult> => {
    const picked = await showSaveDialog(null, {
      defaultPath: `agentdeck-agents-${fileStamp()}.json`,
      filters: [{ name: 'AgentDeck Agent 配置包', extensions: ['json'] }]
    })
    if (picked.canceled || !picked.filePath) return { ok: false, error: '已取消导出', cancelled: true }
    try {
      fs.writeFileSync(picked.filePath, bundleText(), 'utf8')
      return { ok: true, path: picked.filePath, agentCount: ctx.agents.filter((agent) => !isPredictionAgent(agent)).length, groupCount: ctx.agentGroups?.length ?? 0 }
    } catch (err) {
      return { ok: false, error: `写入失败：${err instanceof Error ? err.message : String(err)}` }
    }
  })
  ipcMain.handle('agents:import-all-preview', async (): Promise<AgentBundlePreviewResult> => {
    pendingImport = null
    const picked = await showOpenDialog(null, { properties: ['openFile'], filters: [{ name: 'AgentDeck Agent 配置包', extensions: ['json'] }] })
    const file = picked.filePaths?.[0]
    if (!file) return { ok: false, error: '已取消导入', cancelled: true }
    try {
      if (fs.statSync(file).size > MAX_BUNDLE_BYTES) return { ok: false, error: '文件过大，不是 Agent 配置包' }
      const parsed = parseAgentBundle(fs.readFileSync(file, 'utf8'))
      if (!parsed.ok) return parsed
      const merged = mergePending(parsed.bundle)
      if (!merged.ok) return merged
      const fileName = path.basename(file)
      pendingImport = { token: randomUUID(), fileName, bundle: parsed.bundle }
      return { ok: true, token: pendingImport.token, preview: { fileName, ...merged.merge.preview } }
    } catch (err) {
      return { ok: false, error: `读取失败：${err instanceof Error ? err.message : String(err)}` }
    }
  })
  ipcMain.handle('agents:import-all-apply', (_e, token: unknown): AgentBundleApplyResult => {
    const pending = pendingImport
    if (!pending || pending.token !== token) return { ok: false, error: '导入已失效，请重新选择文件' }
    // 按确认时刻的最新名册重算，避免覆盖预览期间的改动
    const merged = mergePending(pending.bundle)
    if (!merged.ok) return merged
    try {
      const backupPath = writeBackupExclusive(path.join(app.getPath('userData'), 'agent-backups'), 'before-import', bundleText())
      recordUserRevisions(merged.merge.agents, '导入 Agent 配置包覆盖')
      // 先落分组再落 Agent：中途失败时不会留下指向不存在分组的归属
      ctx.agentGroups = saveAgentGroups(merged.merge.groups)
      ctx.broadcastAgentGroups?.(ctx.agentGroups)
      ctx.agents = saveAgents(merged.merge.agents)
      ctx.runner?.pumpScheduler?.()
      ctx.broadcastAgents?.(ctx.agents)
      pendingImport = null
      return { ok: true, preview: { fileName: pending.fileName, ...merged.merge.preview }, backupPath }
    } catch (err) {
      return { ok: false, error: `导入失败：${err instanceof Error ? err.message : String(err)}` }
    }
  })

  // 预置队员影子存档：代码内置的默认队伍（只读、随版本更新）。启动时不再自动补缺，
  // 被删除的预置队员由用户在预置库里按需添加
  ipcMain.handle('agents:defaults', () => defaultAgents())
  // 整队重置：名单整体换回默认队伍。先备份当前名单（与「导入」同目录，可用导入找回），备份失败则不动名单。
  // expectedIds 是确认框展示影响范围时的名单 id 快照：确认期间名单若有变化（如领队后台派生队员），
  // 拒绝执行并让用户重新确认，避免实际移除的队员与用户确认过的范围不一致
  ipcMain.handle('agents:reset-defaults', (_e, expectedIds: unknown): { ok: boolean; agents?: Agent[]; backupPath?: string; error?: string } => {
    if (expectedIds !== undefined && expectedIds !== null && !Array.isArray(expectedIds)) {
      return { ok: false, error: '重置失败：名单快照参数无效' }
    }
    if (Array.isArray(expectedIds)) {
      const current = ctx.agents.map((a) => a.id).sort()
      const expected = [...new Set(expectedIds.filter((id): id is string => typeof id === 'string'))].sort()
      const unchanged = current.length === expected.length && current.every((id, index) => id === expected[index])
      if (!unchanged) return { ok: false, error: '名单在确认期间发生了变化，未执行重置。请重新点击「重置为默认队伍」并确认。' }
    }
    let backupPath: string
    try {
      backupPath = writeBackupExclusive(path.join(app.getPath('userData'), 'agent-backups'), 'before-reset', bundleText())
      const prediction = ctx.agents.find(isPredictionAgent)
      const defaults = defaultAgents().map((agent) => prediction && isPredictionAgent(agent) ? prediction : agent)
      recordUserRevisions(defaults, '重置为默认队伍')
      ctx.agents = saveAgents(defaults)
    } catch (err) {
      return { ok: false, error: `重置失败：${err instanceof Error ? err.message : String(err)}` }
    }
    settleAfterSave('重置为默认队伍后泵调度', () => ctx.runner?.pumpScheduler?.())
    settleAfterSave('重置为默认队伍后广播名单', () => ctx.broadcastAgents?.(ctx.agents))
    return { ok: true, agents: ctx.agents, backupPath }
  })

  // 动态思考强度分诊：前端两道 2s 确认条在第 1 道到期/点击「立即评估」后显式触发，绝不在确认窗内偷跑
  const triageBroker = ctx.triageBroker ?? new TriageBroker()
  ipcMain.handle('triage:assess', (_e, input: unknown) => triageBroker.assess({
    agents: ctx.agents,
    presets: ctx.presets,
    backends: ctx.backends,
    mode: ctx.settings.mode,
    sharedDir: ctx.sharedDir,
    homedir: app.getPath('home'),
    timeoutMs: ctx.settings.triageTimeoutMs
  }, parseTriageAssess(input)))
  ipcMain.handle('triage:cancel', (_e, requestId: unknown) => ({ ok: triageBroker.cancel(parseId(requestId, 'requestId')) }))

  ipcMain.handle('presets:list', () => ctx.presets)
  ipcMain.handle('presets:save', (_e, list: unknown) => { ctx.presets = savePresets(parsePresets(list)); return ctx.presets })
  ipcMain.handle('presets:new-id', () => newPresetId())
  ipcMain.handle('presets:models', async (_e, id: unknown) => {
    const preset = ctx.presets.find((item) => item.id === parseId(id, 'presetId'))
    if (!preset) throw new Error('预设不存在')
    return { source: 'catalog', models: await fetchPresetModels(preset) } as const
  })
}
