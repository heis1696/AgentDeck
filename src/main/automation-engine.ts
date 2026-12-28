import crypto from 'node:crypto'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { readOnlyGitEnv } from './git/process'
import type {
  AgentThinking,
  Automation,
  AutomationDryRunResult,
  AutomationOutputMode,
  AutomationRunRecord,
  AutomationRunStatus,
  PatrolChangeGate,
  PatrolSchedule,
  PlaybookVariable,
  RunTrigger,
  Task,
  ThinkingLevel
} from '../shared/types'
import {
  DEFAULT_QUOTA_ALERT_TIERS,
  quotaWindowRemainingPercent,
  type QuotaAlertTiers,
  type SubscriptionAccountView,
  type SubscriptionProvider
} from '../shared/subscriptions'
import type { CreateTaskInput } from './task-service'

export interface AutomationStoreLike {
  get(id: string): Automation | undefined
  list(): Automation[]
  update(id: string, patch: Partial<Automation>): Automation | null | undefined
  markRun?(id: string, now?: number): Automation | null | undefined
  appendRun(record: AutomationRunRecord): AutomationRunRecord | void
  updateRun(automationId: string, runId: string, patch: Partial<AutomationRunRecord>): AutomationRunRecord | null
  listRuns(automationId?: string, limit?: number): AutomationRunRecord[]
}

export interface TaskStoreLike {
  get(id: string): Task | undefined
  list?(): Task[]
  update(id: string, patch: Partial<Task>): Task | undefined
}

export interface IssueStoreLike {
  get(id: string): { id: string; identifier?: string } | undefined
  issueForTask?(task: Task): { id: string; identifier?: string }
  addComment?(issueId: string, content: string, author?: { type: 'agent' | 'user'; id: string }): unknown
  syncTaskEventually?(task: Task, parent?: Task): void
}

export interface RunnerLike {
  enqueue(task: Task): void
}

export interface AgentRef {
  id: string
  name?: string
  backend: string
  thinking?: AgentThinking
}

export interface AutomationRunOutcome {
  ok: boolean
  error?: string
  task?: Task
  run?: AutomationRunRecord
}

export interface EscalationInput {
  automation: Automation
  run: AutomationRunRecord
  task?: Task
  summary: string
}

export interface EscalationResult {
  issueId?: string
  issueIdentifier?: string
  taskId?: string
}

export interface AutomationEngineOptions {
  automationStore: AutomationStoreLike
  store?: TaskStoreLike
  issueStore?: IssueStoreLike
  runner?: RunnerLike
  createTask: (input: CreateTaskInput, trigger?: RunTrigger) => Task
  getAgent?: (agentId: string) => AgentRef | undefined
  getAgents?: () => AgentRef[]
  getSubscriptionAccounts?: () => SubscriptionAccountView[] | undefined
  subscriptionAccounts?: SubscriptionAccountView[]
  getAlertTiers?: () => QuotaAlertTiers | undefined
  alertTiers?: QuotaAlertTiers
  now?: () => number
  randomId?: () => string
  gitFingerprint?: (workdir: string, gate: PatrolChangeGate) => GitFingerprintResult
  quotaCheck?: typeof checkQuotaGuard
  notify?: (input: { title: string; body: string; taskId?: string; run?: AutomationRunRecord }) => void
  notifyTaskChanged?: (task: Task) => void
  escalateIssue?: (input: EscalationInput) => EscalationResult | void
  log?: (message: string) => void
}

export interface GitFingerprintResult {
  fingerprint?: string
  note: string
  isGitRepo?: boolean
}

export interface QuotaGuardResult {
  blocked: boolean
  quotaNote: string
}

export interface PlaybookPromptResult {
  ok: boolean
  prompt: string
  missing: string[]
  error?: string
}

export type PatrolVerdict = 'OK' | 'ALERT' | 'UNKNOWN'

export interface PatrolVerdictResult {
  verdict: PatrolVerdict
  summary: string
}

const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'low', 'medium', 'high', 'xhigh', 'max']

const BACKEND_PROVIDER: Record<string, SubscriptionProvider> = {
  claude: 'claude',
  codex: 'codex',
  agy: 'antigravity',
  antigravity: 'antigravity',
  dsh: 'deepseek',
  deepseek: 'deepseek',
  kimi: 'kimi',
  glm: 'glm'
}

// ---------------------------------------------------------------------------
// 调度计算
// ---------------------------------------------------------------------------

/** 计算下一次触发时间（本地时区）。daily/weekdays 严格晚于 now，weekdays 跳过周六/周日。 */
export function computeNextRunAt(schedule: PatrolSchedule | undefined, scheduleMinutes: number, now: number): number {
  if (!schedule || schedule.mode === 'interval') {
    const minutes = Math.max(1, Math.round((schedule?.mode === 'interval' ? schedule.minutes : scheduleMinutes) || 60))
    return now + minutes * 60_000
  }
  const hour = Math.min(23, Math.max(0, Math.round(schedule.hour)))
  const minute = Math.min(59, Math.max(0, Math.round(schedule.minute)))
  const candidate = new Date(now)
  candidate.setHours(hour, minute, 0, 0)
  if (candidate.getTime() <= now) candidate.setDate(candidate.getDate() + 1)
  if (schedule.mode === 'weekdays') {
    while (candidate.getDay() === 0 || candidate.getDay() === 6) candidate.setDate(candidate.getDate() + 1)
  }
  return candidate.getTime()
}

// ---------------------------------------------------------------------------
// 剧本变量插值
// ---------------------------------------------------------------------------

export function interpolatePlaybookPrompt(
  prompt: string,
  variables: PlaybookVariable[] | undefined,
  values: Record<string, string> | undefined
): PlaybookPromptResult {
  const defs = Array.isArray(variables) ? variables : []
  const provided = values ?? {}
  const missing: string[] = []
  let resolved = typeof prompt === 'string' ? prompt : ''
  const declared = new Set<string>()
  for (const def of defs) {
    declared.add(def.key)
    const raw = provided[def.key]
    const given = typeof raw === 'string' ? raw.trim() : ''
    const fallback = typeof def.defaultValue === 'string' ? def.defaultValue : ''
    const value = given || fallback
    if (def.required && !value) {
      missing.push(def.key)
      continue
    }
    resolved = replaceToken(resolved, def.key, value)
  }
  for (const [key, value] of Object.entries(provided)) {
    if (declared.has(key) || typeof value !== 'string') continue
    resolved = replaceToken(resolved, key, value)
  }
  if (missing.length > 0) {
    const labels = missing.map((key) => defs.find((def) => def.key === key)?.label || key)
    return { ok: false, prompt: resolved, missing, error: `缺少必填变量：${labels.join('、')}` }
  }
  return { ok: true, prompt: resolved, missing: [] }
}

function replaceToken(text: string, key: string, value: string): string {
  return text.split(`{{${key}}}`).join(value)
}

// ---------------------------------------------------------------------------
// Git 变动门控
// ---------------------------------------------------------------------------

export function computeGitFingerprint(workdir: string, gate: PatrolChangeGate): GitFingerprintResult {
  const dir = (workdir ?? '').trim()
  if (gate === 'always') return { note: '变更门控为 always，无需 Git 指纹' }
  if (!dir) return { note: '未配置工作目录，无法读取 Git 指纹' }
  try {
    if (!fs.existsSync(dir)) return { note: `工作目录不存在：${dir}` }
    if (!fs.statSync(dir).isDirectory()) return { note: `工作目录不是目录：${dir}` }
  } catch (error) {
    return { note: `无法访问工作目录：${errorMessage(error)}` }
  }
  const head = runGit(['-C', dir, 'rev-parse', 'HEAD'])
  if (!head.ok) {
    return { note: `非 Git 仓库或无法读取 HEAD：${head.err || 'git rev-parse 失败'}` }
  }
  const headSha = head.out.split(/\r?\n/)[0]?.trim() ?? ''
  if (!headSha) return { note: '非 Git 仓库或尚无提交：HEAD 为空' }
  if (gate === 'git_new_commit') {
    return { fingerprint: headSha, note: `HEAD ${headSha.slice(0, 8)}`, isGitRepo: true }
  }
  const status = runGit(['-C', dir, 'status', '--porcelain'])
  if (!status.ok) {
    return {
      fingerprint: headSha,
      note: `HEAD ${headSha.slice(0, 8)}（git status 不可用：${status.err || '未知错误'}）`,
      isGitRepo: true
    }
  }
  const dirty = status.out.trim().length > 0
  const digest = crypto.createHash('sha256').update(`${headSha}\n${status.out}`).digest('hex')
  return {
    fingerprint: `${headSha}:${digest}`,
    note: `HEAD ${headSha.slice(0, 8)} · 工作区${dirty ? '有未提交变动' : '干净'}`,
    isGitRepo: true
  }
}

function runGit(args: string[]): { ok: boolean; out: string; err: string } {
  try {
    const result = spawnSync('git', args, {
      env: readOnlyGitEnv(),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 4 * 1024 * 1024
    })
    if (result.error) return { ok: false, out: '', err: result.error.message }
    return {
      ok: result.status === 0,
      out: typeof result.stdout === 'string' ? result.stdout.trim() : '',
      err: typeof result.stderr === 'string' ? result.stderr.trim() : ''
    }
  } catch (error) {
    return { ok: false, out: '', err: errorMessage(error) }
  }
}

// ---------------------------------------------------------------------------
// 订阅配额熔断
// ---------------------------------------------------------------------------

export function resolveQuotaProvider(agentBackend: string | undefined): SubscriptionProvider | undefined {
  const key = (agentBackend ?? '').trim().toLowerCase()
  if (!key) return undefined
  if (key in BACKEND_PROVIDER) return BACKEND_PROVIDER[key]
  if (['claude', 'codex', 'antigravity', 'kimi', 'glm', 'deepseek'].includes(key)) return key as SubscriptionProvider
  return undefined
}

export function checkQuotaGuard(
  agentBackend: string | undefined,
  quotaGuard: Automation['quotaGuard'],
  subscriptionAccounts: SubscriptionAccountView[] | undefined,
  alertTiers: QuotaAlertTiers | undefined
): QuotaGuardResult {
  if (!quotaGuard || quotaGuard === 'off') return { blocked: false, quotaNote: '配额熔断已关闭' }
  const provider = resolveQuotaProvider(agentBackend)
  if (!provider) {
    return { blocked: false, quotaNote: `后端 ${agentBackend || '默认'} 无对应订阅配额账户，放行` }
  }
  const accounts = (subscriptionAccounts ?? []).filter((account) => account && account.provider === provider)
  if (accounts.length === 0) return { blocked: false, quotaNote: `未找到 ${provider} 订阅账号，放行` }
  const tiers = alertTiers ?? DEFAULT_QUOTA_ALERT_TIERS
  const threshold = quotaGuard === 'tier3'
    ? (tiers.tier3?.remainingPercent ?? DEFAULT_QUOTA_ALERT_TIERS.tier3.remainingPercent)
    : (tiers.tier2?.remainingPercent ?? DEFAULT_QUOTA_ALERT_TIERS.tier2.remainingPercent)
  const guardLabel = quotaGuard === 'tier3' ? 'tier3' : 'tier2'
  const abnormal: string[] = []
  let lowest = Number.POSITIVE_INFINITY
  let lowestAccount = ''
  let lowestWindow = ''
  for (const account of accounts) {
    const label = account.label || account.email || account.id || account.provider
    if (account.status === 'error' || account.status === 'expired') {
      abnormal.push(`${label}（${account.status}${account.error ? `：${account.error}` : ''}）`)
    }
    for (const window of account.quota?.windows ?? []) {
      const remaining = quotaWindowRemainingPercent(window)
      if (remaining === null || !Number.isFinite(remaining)) continue
      if (remaining < lowest) {
        lowest = remaining
        lowestAccount = label
        lowestWindow = window.label || window.id || ''
      }
    }
  }
  if (abnormal.length > 0) {
    return { blocked: true, quotaNote: `账号异常熔断：${abnormal.join('；')}` }
  }
  if (lowest !== Number.POSITIVE_INFINITY && lowest <= threshold) {
    const where = `${lowestAccount}${lowestWindow ? ` · ${lowestWindow}` : ''}`
    return { blocked: true, quotaNote: `${provider} 最低剩余 ${lowest}% ≤ ${guardLabel} 阈值 ${threshold}%（${where}），熔断跳过` }
  }
  const lowText = lowest === Number.POSITIVE_INFINITY ? '暂无配额窗口数据' : `最低剩余 ${lowest}% > 阈值 ${threshold}%`
  return { blocked: false, quotaNote: `${provider} 配额正常（${lowText}）` }
}

// ---------------------------------------------------------------------------
// PATROL_VERDICT 协议
// ---------------------------------------------------------------------------

export const PATROL_VERDICT_INSTRUCTION = [
  '',
  '',
  '---',
  '【值班裁决协议】请在回复最后一行单独输出裁决标记，格式必须是：',
  '[PATROL_VERDICT: OK | 一句话摘要] 或 [PATROL_VERDICT: ALERT | 一句话摘要]',
  '若巡检未发现异常、无需人工介入，使用 OK；若发现异常、风险或需要用户处理，使用 ALERT 并用一句话概括核心结论。'
].join('\n')

export function appendPatrolVerdictInstruction(prompt: string): string {
  if (prompt.includes('[PATROL_VERDICT:')) return prompt
  return `${prompt}${PATROL_VERDICT_INSTRUCTION}`
}

export function parsePatrolVerdict(text: string | undefined | null): PatrolVerdictResult {
  const raw = typeof text === 'string' ? text : ''
  const pattern = /\[PATROL_VERDICT:\s*(OK|ALERT)\s*\|\s*([^\]]*)\]/gi
  let match: RegExpExecArray | null
  let last: RegExpExecArray | null = null
  while ((match = pattern.exec(raw)) !== null) last = match
  if (!last) return { verdict: 'UNKNOWN', summary: '' }
  const verdict: PatrolVerdict = last[1]?.toUpperCase() === 'ALERT' ? 'ALERT' : 'OK'
  return { verdict, summary: (last[2] ?? '').trim() }
}

export function resolveOutputMode(automation: Pick<Automation, 'outputMode' | 'output'> | undefined): AutomationOutputMode {
  const mode = automation?.outputMode
  if (mode === 'always_issue' || mode === 'issue_on_alert' || mode === 'log_only') return mode
  return automation?.output === 'run_only' ? 'log_only' : 'always_issue'
}

// ---------------------------------------------------------------------------
// 工作区校验
// ---------------------------------------------------------------------------

export function validatePatrolWorkdir(workdir: string | undefined): string | undefined {
  const dir = (workdir ?? '').trim()
  if (!dir) return '未配置工作目录'
  let stat: fs.Stats
  try { stat = fs.statSync(dir) } catch { return `工作目录不存在：${dir}` }
  if (!stat.isDirectory()) return `工作目录不是目录：${dir}`
  try {
    if (fs.readdirSync(dir).length === 0) return `工作目录为空目录：${dir}`
  } catch (error) {
    return `无法读取工作目录：${errorMessage(error)}`
  }
  return undefined
}

// ---------------------------------------------------------------------------
// 自动化引擎
// ---------------------------------------------------------------------------

export class AutomationEngine {
  private readonly options: AutomationEngineOptions
  private readonly activeTasks = new Map<string, string>()

  constructor(options: AutomationEngineOptions) {
    this.options = options
  }

  private now(): number { return this.options.now ? this.options.now() : Date.now() }

  private newRunId(startedAt: number): string {
    if (this.options.randomId) return this.options.randomId()
    return `run_${startedAt.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  }

  private log(message: string): void {
    if (this.options.log) this.options.log(message)
    else console.warn(`[automation-engine] ${message}`)
  }

  private resolveAgent(agentId: string | undefined): AgentRef | undefined {
    if (!agentId) return undefined
    if (this.options.getAgent) return this.options.getAgent(agentId)
    return this.options.getAgents?.().find((agent) => agent.id === agentId)
  }

  private resolveThinking(thinking: AgentThinking | undefined): ThinkingLevel | undefined {
    if (!thinking || thinking === 'auto') return undefined
    return THINKING_LEVELS.includes(thinking as ThinkingLevel) ? (thinking as ThinkingLevel) : undefined
  }

  private subscriptionAccounts(): SubscriptionAccountView[] {
    const fromFn = this.options.getSubscriptionAccounts?.()
    if (Array.isArray(fromFn)) return fromFn
    return this.options.subscriptionAccounts ?? []
  }

  private alertTiers(): QuotaAlertTiers | undefined {
    return this.options.getAlertTiers?.() ?? this.options.alertTiers
  }

  private quotaGuardFor(automation: Automation): QuotaGuardResult {
    const agent = this.resolveAgent(automation.agentId)
    const backend = agent?.backend
    const check = this.options.quotaCheck ?? checkQuotaGuard
    return check(backend, automation.quotaGuard, this.subscriptionAccounts(), this.alertTiers())
  }

  private gitFingerprintFor(workdir: string, gate: PatrolChangeGate): GitFingerprintResult {
    const fn = this.options.gitFingerprint ?? computeGitFingerprint
    return fn(workdir, gate)
  }

  private describeAgent(agentId: string | undefined): string {
    if (!agentId) return '未指定队员，将使用默认后端'
    const agent = this.resolveAgent(agentId)
    if (!agent) return `未找到队员 ${agentId}，将回退默认后端`
    return `队员 ${agent.name || agent.id}（${agent.backend}）`
  }

  private isBusy(automationId: string): boolean {
    const activeId = this.activeTasks.get(automationId)
    if (activeId) {
      const active = this.options.store?.get(activeId)
      if (!active) {
        if (this.options.store) this.activeTasks.delete(automationId)
        else return true
      } else if (active.status === 'queued' || active.status === 'running') {
        return true
      } else {
        this.activeTasks.delete(automationId)
      }
    }
    const tasks = this.options.store?.list?.() ?? []
    return tasks.some((task) => task.automationId === automationId && (task.status === 'queued' || task.status === 'running'))
  }

  private advancePatrol(automation: Automation, patch: Partial<Automation>, at: number): void {
    const nextRunAt = computeNextRunAt(automation.schedule, automation.scheduleMinutes, at)
    this.options.automationStore.update(automation.id, {
      lastRunAt: at,
      nextRunAt,
      ...patch
    })
  }

  private failRun(
    automation: Automation,
    run: AutomationRunRecord,
    message: string,
    advance: boolean
  ): AutomationRunOutcome {
    const now = this.now()
    const patch: Partial<AutomationRunRecord> = {
      status: 'failed',
      finishedAt: now,
      summary: message,
      error: message
    }
    const updated = this.options.automationStore.updateRun(automation.id, run.id, patch) ?? { ...run, ...patch }
    if (advance) {
      this.advancePatrol(automation, { lastStatus: 'failed', lastSummary: message }, run.startedAt)
    } else {
      this.options.automationStore.update(automation.id, {
        lastRunAt: run.startedAt,
        lastStatus: 'failed',
        lastSummary: message
      })
    }
    return { ok: false, error: message, run: updated }
  }

  private recordSkipped(
    automation: Automation,
    run: AutomationRunRecord,
    status: AutomationRunStatus,
    summary: string,
    extra: Partial<AutomationRunRecord> = {}
  ): AutomationRunOutcome {
    const now = this.now()
    const patch: Partial<AutomationRunRecord> = {
      status,
      finishedAt: now,
      summary,
      ...extra
    }
    const updated = this.options.automationStore.updateRun(automation.id, run.id, patch) ?? { ...run, ...patch }
    this.advancePatrol(automation, {
      lastStatus: status,
      lastSummary: summary,
      ...(extra.gitFingerprint ? { lastGitFingerprint: extra.gitFingerprint } : {})
    }, run.startedAt)
    return { ok: true, run: updated }
  }

  private startTask(
    automation: Automation,
    run: AutomationRunRecord,
    prompt: string,
    workdir: string,
    agentRef: AgentRef | undefined,
    thinking: ThinkingLevel | undefined,
    suppressIssue: boolean,
    trigger: RunTrigger
  ): AutomationRunOutcome {
    let task: Task
    try {
      task = this.options.createTask({
        title: automation.name,
        prompt,
        workdir,
        ...(agentRef ? { backend: agentRef.backend, agentId: agentRef.id } : {}),
        ...(thinking ? { thinking } : {}),
        ...(suppressIssue ? { suppressIssue: true } : {})
      }, trigger)
    } catch (error) {
      return this.failRun(automation, run, `创建任务失败：${errorMessage(error)}`, run.trigger !== 'playbook')
    }
    let finalTask: Task
    if (this.options.store) {
      this.options.store.update(task.id, { automationId: automation.id, automationRunId: run.id })
      finalTask = this.options.store.get(task.id) ?? { ...task, automationId: automation.id, automationRunId: run.id }
    } else {
      finalTask = { ...task, automationId: automation.id, automationRunId: run.id }
    }
    this.activeTasks.set(automation.id, finalTask.id)
    const updatedRun = this.options.automationStore.updateRun(automation.id, run.id, {
      taskId: finalTask.id
    }) ?? { ...run, taskId: finalTask.id }
    try {
      this.options.runner?.enqueue(finalTask)
    } catch (error) {
      return this.failRun(automation, updatedRun, `任务入队失败：${errorMessage(error)}`, run.trigger !== 'playbook')
    }
    return { ok: true, task: finalTask, run: updatedRun }
  }

  runPatrol(id: string, trigger: 'schedule' | 'manual' = 'schedule'): AutomationRunOutcome {
    const automation = this.options.automationStore.get(id)
    if (!automation) return { ok: false, error: '自动化不存在' }
    if ((automation.kind ?? 'patrol') === 'playbook') return { ok: false, error: '任务剧本请使用 runPlaybook 运行' }
    if (!automation.enabled && trigger === 'manual') return { ok: false, error: '自动化已停用' }
    if (!automation.enabled) return { ok: false, error: 'Automation is disabled or incomplete' }
    if (!automation.prompt.trim()) return { ok: false, error: '提示词为空' }
    if (this.isBusy(automation.id)) return { ok: false, error: '上一次运行仍在排队或运行中' }

    const startedAt = this.now()
    const workdir = automation.workdir || ''
    const run: AutomationRunRecord = {
      id: this.newRunId(startedAt),
      automationId: automation.id,
      automationName: automation.name,
      startedAt,
      status: 'running',
      trigger,
      workdir,
      summary: '运行中'
    }

    const workdirError = validatePatrolWorkdir(workdir)
    if (workdirError) {
      run.status = 'failed'
      run.finishedAt = startedAt
      run.summary = workdirError
      run.error = workdirError
      this.options.automationStore.appendRun(run)
      this.advancePatrol(automation, { lastStatus: 'failed', lastSummary: workdirError }, startedAt)
      return { ok: false, error: workdirError, run }
    }

    // Git 变动门控：定时触发无变化零消耗跳过；手动触发绕过跳过但仍记录指纹。
    const gate: PatrolChangeGate = automation.changeGate ?? 'always'
    let gitFingerprint: string | undefined
    let gitNote = '变更门控为 always，不跳过'
    if (gate !== 'always') {
      const fp = this.gitFingerprintFor(workdir, gate)
      gitFingerprint = fp.fingerprint
      gitNote = fp.note
      if (trigger !== 'manual' && fp.fingerprint && automation.lastGitFingerprint && fp.fingerprint === automation.lastGitFingerprint) {
        run.gitFingerprint = fp.fingerprint
        run.gitNote = fp.note
        this.options.automationStore.appendRun(run)
        return this.recordSkipped(automation, run, 'skipped_no_change', `无新变动，跳过本次值班（${fp.note}）`, {
          gitFingerprint: fp.fingerprint,
          gitNote: fp.note
        })
      }
    } else if (trigger === 'manual') {
      gitNote = '手动触发跳过 Git 变动门控'
    }

    // 配额熔断：命中保护阈值直接零消耗跳过。
    const quota = this.quotaGuardFor(automation)
    if (quota.blocked) {
      run.quotaNote = quota.quotaNote
      run.gitFingerprint = gitFingerprint
      run.gitNote = gitNote
      this.options.automationStore.appendRun(run)
      return this.recordSkipped(automation, run, 'skipped_quota_low', `配额保护熔断，跳过本次值班（${quota.quotaNote}）`, {
        quotaNote: quota.quotaNote,
        ...(gitFingerprint ? { gitFingerprint } : {}),
        gitNote
      })
    }

    run.gitFingerprint = gitFingerprint
    run.gitNote = gitNote
    run.quotaNote = quota.quotaNote
    this.options.automationStore.appendRun(run)
    this.advancePatrol(automation, {
      lastStatus: 'running',
      lastSummary: '运行中',
      ...(gitFingerprint ? { lastGitFingerprint: gitFingerprint } : {})
    }, startedAt)

    const outputMode = resolveOutputMode(automation)
    const prompt = outputMode === 'issue_on_alert'
      ? appendPatrolVerdictInstruction(automation.prompt.trim())
      : automation.prompt.trim()
    const agent = this.resolveAgent(automation.agentId)
    const thinking = this.resolveThinking(automation.thinking)
    return this.startTask(
      automation,
      run,
      prompt,
      workdir,
      agent,
      thinking,
      outputMode !== 'always_issue',
      'autopilot'
    )
  }

  runPlaybook(
    id: string,
    input?: { workdir?: string; variables?: Record<string, string>; agentId?: string; thinking?: AgentThinking }
  ): AutomationRunOutcome {
    const automation = this.options.automationStore.get(id)
    if (!automation) return { ok: false, error: '自动化不存在' }
    if ((automation.kind ?? 'patrol') !== 'playbook') return { ok: false, error: '该自动化不是任务剧本' }
    if (this.isBusy(automation.id)) return { ok: false, error: '上一次运行仍在排队或运行中' }
    const startedAt = this.now()
    const workdir = (input?.workdir?.trim() || automation.workdir || '').trim()
    const run: AutomationRunRecord = {
      id: this.newRunId(startedAt),
      automationId: automation.id,
      automationName: automation.name,
      startedAt,
      status: 'running',
      trigger: 'playbook',
      workdir,
      summary: '运行中'
    }
    if (workdir) {
      try {
        if (!fs.existsSync(workdir)) {
          run.status = 'failed'; run.finishedAt = startedAt
          run.summary = `工作目录不存在：${workdir}`; run.error = run.summary
          this.options.automationStore.appendRun(run)
          this.options.automationStore.update(automation.id, { lastRunAt: startedAt, lastStatus: 'failed', lastSummary: run.summary })
          return { ok: false, error: run.summary, run }
        }
        if (!fs.statSync(workdir).isDirectory()) {
          run.status = 'failed'; run.finishedAt = startedAt
          run.summary = `工作目录不是目录：${workdir}`; run.error = run.summary
          this.options.automationStore.appendRun(run)
          this.options.automationStore.update(automation.id, { lastRunAt: startedAt, lastStatus: 'failed', lastSummary: run.summary })
          return { ok: false, error: run.summary, run }
        }
      } catch (error) {
        const message = `无法访问工作目录：${errorMessage(error)}`
        run.status = 'failed'; run.finishedAt = startedAt; run.summary = message; run.error = message
        this.options.automationStore.appendRun(run)
        this.options.automationStore.update(automation.id, { lastRunAt: startedAt, lastStatus: 'failed', lastSummary: message })
        return { ok: false, error: message, run }
      }
    }
    const interpolated = interpolatePlaybookPrompt(automation.prompt, automation.variables, input?.variables)
    if (!interpolated.ok) {
      const message = interpolated.error || '缺少必填变量'
      run.status = 'failed'; run.finishedAt = startedAt
      run.summary = message; run.error = message
      this.options.automationStore.appendRun(run)
      this.options.automationStore.update(automation.id, { lastRunAt: startedAt, lastStatus: 'failed', lastSummary: message })
      return { ok: false, error: message, run }
    }
    const prompt = interpolated.prompt.trim()
    if (!prompt) {
      const message = '提示词为空'
      run.status = 'failed'; run.finishedAt = startedAt; run.summary = message; run.error = message
      this.options.automationStore.appendRun(run)
      this.options.automationStore.update(automation.id, { lastRunAt: startedAt, lastStatus: 'failed', lastSummary: message })
      return { ok: false, error: message, run }
    }
    this.options.automationStore.appendRun(run)
    this.options.automationStore.update(automation.id, { lastRunAt: startedAt, lastStatus: 'running', lastSummary: '运行中' })
    const agent = this.resolveAgent(input?.agentId ?? automation.agentId)
    const thinking = this.resolveThinking(input?.thinking ?? automation.thinking)
    const outputMode = resolveOutputMode(automation)
    return this.startTask(
      automation,
      run,
      prompt,
      workdir,
      agent,
      thinking,
      outputMode !== 'always_issue',
      'manual'
    )
  }

  runNow(id: string): AutomationRunOutcome {
    const automation = this.options.automationStore.get(id)
    if (!automation) return { ok: false, error: '自动化不存在' }
    if ((automation.kind ?? 'patrol') === 'playbook') return this.runPlaybook(id, {})
    return this.runPatrol(id, 'manual')
  }

  dryRun(id: string): AutomationDryRunResult {
    const automation = this.options.automationStore.get(id)
    const base = {
      automationId: id,
      wouldRun: false,
      gitNote: '',
      quotaNote: '',
      agentNote: '',
      expectedOutput: 'always_issue' as AutomationOutputMode
    }
    if (!automation) {
      return { ok: false, ...base, stopAt: 'disabled', summary: '自动化不存在' }
    }
    const expectedOutput = resolveOutputMode(automation)
    const agentNote = this.describeAgent(automation.agentId)
    const gate: PatrolChangeGate = automation.changeGate ?? 'always'
    let gitFingerprint: string | undefined
    let gitNote = '变更门控为 always，跳过 Git 检查'
    if (gate !== 'always') {
      const fp = this.gitFingerprintFor(automation.workdir, gate)
      gitFingerprint = fp.fingerprint
      gitNote = fp.note
    }
    const quota = this.quotaGuardFor(automation)
    const quotaNote = quota.quotaNote
    const common = {
      ...base,
      expectedOutput,
      agentNote,
      gitNote,
      quotaNote,
      ...(gitFingerprint ? { gitFingerprint } : {})
    }
    if (!automation.enabled) {
      return { ok: false, ...common, stopAt: 'disabled', summary: '自动化已停用，不会运行' }
    }
    if (!automation.prompt.trim()) {
      return { ok: false, ...common, stopAt: 'disabled', summary: '提示词为空，无法运行' }
    }
    const isPatrol = (automation.kind ?? 'patrol') !== 'playbook'
    const workdirError = isPatrol
      ? validatePatrolWorkdir(automation.workdir)
      : (!automation.workdir.trim() ? undefined : validatePatrolWorkdir(automation.workdir))
    if (workdirError) {
      return { ok: false, ...common, stopAt: 'workdir', summary: workdirError }
    }
    if (isPatrol && gate !== 'always' && gitFingerprint && automation.lastGitFingerprint && gitFingerprint === automation.lastGitFingerprint) {
      return {
        ok: false,
        ...common,
        stopAt: 'git_gate',
        summary: `无新变动，定时触发将跳过（${gitNote}）`
      }
    }
    if (quota.blocked) {
      return {
        ok: false,
        ...common,
        stopAt: 'quota_guard',
        summary: `配额保护将熔断跳过（${quotaNote}）`
      }
    }
    return {
      ok: true,
      ...common,
      wouldRun: true,
      stopAt: 'none',
      summary: `预检通过：将运行并产出 ${outputModeLabel(expectedOutput)}`
    }
  }

  tick(): number {
    const now = this.now()
    let processed = 0
    for (const automation of this.options.automationStore.list()) {
      if (!automation.enabled) continue
      if ((automation.kind ?? 'patrol') !== 'patrol') continue
      const nextRunAt = automation.nextRunAt ?? 0
      if (nextRunAt > now) continue
      processed++
      try {
        this.runPatrol(automation.id, 'schedule')
      } catch (error) {
        this.log(`tick ${automation.id} 失败：${errorMessage(error)}`)
      }
    }
    return processed
  }

  onTaskChanged(task: Task | null | undefined): void {
    if (!task || !task.automationId) return
    if (task.status !== 'done' && task.status !== 'failed' && task.status !== 'cancelled') return
    const automationId = task.automationId
    const automation = this.options.automationStore.get(automationId)
    const runs = this.options.automationStore.listRuns(automationId, 50)
    const run = (task.automationRunId ? runs.find((item) => item.id === task.automationRunId) : undefined)
      ?? runs.find((item) => item.taskId === task.id)
    if (!run) return
    if (run.status !== 'running') return
    if (this.activeTasks.get(automationId) === task.id) this.activeTasks.delete(automationId)

    const outputMode = resolveOutputMode(automation)
    const now = this.now()
    let status: AutomationRunStatus
    let summary: string
    let error: string | undefined
    if (task.status === 'done') {
      if (outputMode === 'issue_on_alert') {
        const verdict = parsePatrolVerdict(task.result)
        if (verdict.verdict === 'OK') {
          status = 'ok'
          summary = verdict.summary || summarizeText(task.result) || '值班正常'
        } else if (verdict.verdict === 'ALERT') {
          status = 'alert'
          summary = verdict.summary || summarizeText(task.result) || '值班发现异常'
        } else {
          status = 'alert'
          summary = `未返回明确裁决：${summarizeText(task.result) || '无输出'}`
        }
      } else {
        status = 'ok'
        summary = summarizeText(task.result) || '任务完成'
      }
    } else {
      status = 'failed'
      error = task.error || (task.status === 'cancelled' ? '任务已取消' : '任务执行失败')
      summary = summarizeText(task.result) || error
    }

    const shouldEscalate = status === 'alert'
      || (status === 'failed' && outputMode === 'issue_on_alert' && task.status === 'failed')
    let issueId: string | undefined
    let issueIdentifier: string | undefined
    if (shouldEscalate && automation) {
      const escalation = this.escalateAlert(automation, { ...run, status, summary, ...(error ? { error } : {}) }, task)
      issueId = escalation.issueId
      issueIdentifier = escalation.issueIdentifier
    }

    const patch: Partial<AutomationRunRecord> = {
      status,
      finishedAt: now,
      summary,
      ...(error ? { error } : {}),
      ...(issueId ? { issueId } : {}),
      ...(issueIdentifier ? { issueIdentifier } : {})
    }
    const updatedRun = this.options.automationStore.updateRun(automationId, run.id, patch) ?? { ...run, ...patch }
    if (automation) {
      this.options.automationStore.update(automation.id, {
        lastStatus: status,
        lastSummary: summary
      })
    }
  }

  private escalateAlert(automation: Automation, run: AutomationRunRecord, task: Task): EscalationResult {
    const summary = run.summary || '值班告警'
    if (this.options.escalateIssue) {
      try {
        const result = this.options.escalateIssue({ automation, run, task, summary }) ?? {}
        this.options.notify?.({
          title: `值班告警：${automation.name}`,
          body: summary.slice(0, 200),
          taskId: result.taskId ?? task.id,
          run
        })
        return result
      } catch (error) {
        this.log(`升格建 Issue 失败：${errorMessage(error)}`)
      }
    }
    let issueTask: Task | undefined
    try {
      const agent = this.resolveAgent(automation.agentId)
      issueTask = this.options.createTask({
        title: `[值班告警] ${automation.name}`,
        prompt: [
          `自动化「${automation.name}」智能值班发现异常或执行失败（运行 ${run.id}）。`,
          `摘要：${summary}`,
          run.error ? `错误：${run.error}` : '',
          '请尽快查看并处理。'
        ].filter(Boolean).join('\n'),
        workdir: automation.workdir,
        ...(agent ? { backend: agent.backend, agentId: agent.id } : {}),
        ...(agent?.thinking && agent.thinking !== 'auto' ? { thinking: this.resolveThinking(agent.thinking) } : {}),
        parked: true,
        startNow: false
      }, 'autopilot')
    } catch (error) {
      this.log(`升格建 Issue 失败：${errorMessage(error)}`)
    }
    let issueId: string | undefined
    let issueIdentifier: string | undefined
    if (issueTask) {
      issueId = issueTask.issueId ?? `iss_${issueTask.id}`
      try {
        const issue = this.options.issueStore?.issueForTask?.(issueTask) ?? this.options.issueStore?.get?.(issueId)
        if (issue) {
          issueIdentifier = issue.identifier
          if (!issueId) issueId = issue.id
        }
      } catch { /* 投影暂不可用时仍返回确定性 issueId */ }
      if (issueId) {
        try { this.options.issueStore?.addComment?.(issueId, `[值班告警] ${summary}`, { type: 'agent', id: 'automation' }) } catch { /* 评论失败不阻断告警 */ }
      }
      try { this.options.notifyTaskChanged?.(issueTask) } catch { /* 推送失败不阻断告警 */ }
    }
    this.options.notify?.({
      title: `值班告警：${automation.name}`,
      body: summary.slice(0, 200),
      taskId: issueTask?.id ?? task.id,
      run
    })
    return {
      ...(issueId ? { issueId } : {}),
      ...(issueIdentifier ? { issueIdentifier } : {}),
      ...(issueTask ? { taskId: issueTask.id } : {})
    }
  }
}

function outputModeLabel(mode: AutomationOutputMode): string {
  if (mode === 'issue_on_alert') return 'Issue（仅告警时）'
  if (mode === 'log_only') return '仅运行日志'
  return 'Issue'
}

function summarizeText(text: string | undefined): string {
  if (!text) return ''
  const line = text.split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? ''
  return line.replace(/\[PATROL_VERDICT:[^\]]*\]/gi, '').trim().slice(0, 200)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
