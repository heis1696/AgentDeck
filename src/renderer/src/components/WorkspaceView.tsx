import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { ArrowUpRight, BookMarked, ChevronDown, ChevronRight, Clock3, ListTodo, LoaderCircle, MessagesSquare, RefreshCw, ShieldCheck, Target, X, Zap } from 'lucide-react'
import { bridge, getTaskWhenReady, workspaceMemoryList, workspaceRulesList, type AgentInfo } from '../api'
import { isComposingKey, ui } from '../ui/interaction-center'
import { useInteractionSelector } from '../hooks/useInteraction'
import { captains } from './meeting/captains'
import { AgentPicker } from './AgentPicker'
import { WorkspaceGitCard } from './WorkspaceGitCard'
import { WorkspaceSwitcher } from './WorkspaceSwitcher'
import { resolveEffectiveRules } from '../../../shared/workspace-rules'
import { WorkspaceFileMenu, FILE_MENU_LISTBOX_ID, fileMenuOptionId } from './WorkspaceFileMenu'
import { useFileReferenceMenu } from '../hooks/useFileReferenceMenu'
import { useTextareaAutosize } from '../hooks/useTextareaAutosize'
import type { Task } from '../../../shared/types'
import { isSystemAgent } from '../../../shared/triage'
import { shouldPromptTriage } from '../ui/triage-flow'

/** 新建 Issue 的三种类型：普通任务 / 目标模式（自动推进）/ 团队会议（三队长研讨） */
type IssueKind = 'task' | 'goal' | 'meeting'

// 草稿存模块级：切去任务详情再回来不丢输入（会话内存活；类型与类型相关字段一并保留）
const draft = {
  kind: 'task' as IssueKind,
  prompt: '',
  workdir: '',
  agentId: '',
  handoff: '',
  completion: '',
  stop: '',
  maxRuns: 8,
  hours: 8,
  reporter: '',
  critic: '',
  designer: ''
}

/** 兼容保留：旧的「聚焦输入框」DOM 事件名已废弃——请求走 ui.focusComposer()（composerTick） */
export const FOCUS_WORKSPACE = 'agentdeck:focus-workspace'

/** 从首条消息自动起标题：取首行、剥掉 markdown 记号、压缩空白，截 72 字 */
function deriveTitle(prompt: string): string {
  const firstLine = prompt.trim().split(/\r?\n/)[0] ?? ''
  const cleaned = firstLine.replace(/^#{1,6}\s*/, '').replace(/[*`~_>]+/g, '').replace(/\s+/g, ' ').trim()
  return (cleaned || firstLine.trim()).slice(0, 72)
}

/** 多行文本 → 非空行数组（目标模式的完成/停止条件，每行一条） */
function lines(text: string): string[] {
  return text.split('\n').map((line) => line.trim()).filter(Boolean)
}

// 快捷示例：点击填入输入框（不直接发送），按类型切换；未绑定工作区时换用通用示例
const SUGGESTIONS: Record<IssueKind, string[]> = {
  task: ['审查当前仓库的代码结构，给出重构建议', '给这个项目补一份 README', '找出现有的潜在 bug 并修复'],
  goal: ['把 docs/ 下的 API 文档全部对齐当前代码', '持续修复 CI 失败用例直到全绿', '把核心模块的测试覆盖率提到 80%'],
  meeting: ['评审本迭代的技术方案取舍', '复盘上一轮迭代的阻塞与流程问题', '评审搜索排序方案的技术选型']
}
const NO_WORKSPACE_TASK_SUGGESTIONS = [
  '梳理并对比某个技术方案的优缺点与取舍',
  '帮我起草一份需求规格或接口设计文档',
  '把下面这段零散想法整理成可执行的行动清单'
]

const COMPOSER_LABEL: Record<IssueKind, string> = {
  task: '描述目标、约束和验收标准',
  goal: '描述要持续推进的目标',
  meeting: '描述会议议题'
}

const PROMPT_PLACEHOLDER: Record<IssueKind, string> = {
  task: '要 agent 做什么…\n领队队员会自行判断要不要拆分并派给其他队员',
  goal: '要持续推进的目标是什么…\n完成条件在下方逐条填写（每行一条）',
  meeting: '这场会议要研讨什么…\n如：评审本迭代的技术方案取舍'
}

const KINDS: Array<{ key: IssueKind; label: string; icon: typeof ListTodo }> = [
  { key: 'task', label: '任务', icon: ListTodo },
  { key: 'goal', label: '目标模式', icon: Target },
  { key: 'meeting', label: '团队会议', icon: MessagesSquare }
]

export function WorkspaceView({
  onCreated,
  workspaceDir,
  recentWorkspaces = [],
  contextTick = 0,
  onPickWorkspace,
  onChooseWorkspace,
  onOpenWorkspaces,
  variant = 'page',
  onClose
}: {
  onCreated: (t: Task) => void
  workspaceDir: string
  recentWorkspaces?: string[]
  contextTick?: number
  onPickWorkspace: () => void
  onChooseWorkspace?: (dir: string) => void
  onOpenWorkspaces?: (tab?: 'rules' | 'memory') => void
  variant?: 'page' | 'modal'
  onClose?: () => void
}) {
  const [kind, setKind] = useState<IssueKind>(draft.kind)
  const [prompt, setPrompt] = useState(draft.prompt)
  const [workdir, setWorkdir] = useState(workspaceDir)
  const prevWorkspaceDirRef = useRef(workspaceDir)
  const [agentId, setAgentId] = useState(draft.agentId)
  const [handoff, setHandoff] = useState(draft.handoff)
  const [handoffOpen, setHandoffOpen] = useState(false)
  const [completion, setCompletion] = useState(draft.completion)
  const [stop, setStop] = useState(draft.stop)
  const [maxRuns, setMaxRuns] = useState(draft.maxRuns)
  const [hours, setHours] = useState(draft.hours)
  const [reporter, setReporter] = useState(draft.reporter)
  const [critic, setCritic] = useState(draft.critic)
  const [designer, setDesigner] = useState(draft.designer)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agentsLoading, setAgentsLoading] = useState(true)
  const [agentsError, setAgentsError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [memorySummary, setMemorySummary] = useState<{ total: number; stale: number } | null>(null)
  const [rulesSummary, setRulesSummary] = useState<{ active: number } | null>(null)
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const composerRef = useRef<HTMLDivElement>(null)
  // 高度随草稿自适应：草稿存模块级、重挂载不丢，高度必须在挂载时就按草稿重量（不能只在键入时设）
  useTextareaAutosize(promptRef, prompt, { maxHeight: () => (variant === 'modal' ? Math.min(240, window.innerHeight * 0.35) : window.innerHeight * 0.4) })
  const agentRequestRef = useRef(0)
  // @ 文件引用补全（吸收 ZCode 输入壳 mention 面板）：状态机抽在 useFileReferenceMenu，与追问框共用
  const fileRef = useFileReferenceMenu({ workdir, textareaRef: promptRef, containerRef: composerRef })
  const fileMenuOpen = fileRef.open
  const fileMenuItems = fileRef.items
  const fileMenuExpanded = fileMenuOpen && fileMenuItems.length > 0
  const [modalFileMenuStyle, setModalFileMenuStyle] = useState<CSSProperties | undefined>(undefined)

  useLayoutEffect(() => {
    if (variant !== 'modal' || !fileMenuExpanded) {
      setModalFileMenuStyle(undefined)
      return
    }
    const updateLayout = () => {
      const rect = promptRef.current?.getBoundingClientRect()
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setModalFileMenuStyle(undefined)
        return
      }
      const edge = 12
      const below = window.innerHeight - rect.bottom - edge
      const above = rect.top - edge
      const flipAbove = below < 180 && above > below
      setModalFileMenuStyle({
        position: 'fixed',
        left: rect.left,
        right: 'auto',
        width: rect.width,
        maxWidth: 'none',
        ...(flipAbove
          ? { bottom: window.innerHeight - rect.top + 6, top: 'auto' }
          : { top: rect.bottom + 6, bottom: 'auto' }),
        zIndex: 120
      })
    }
    updateLayout()
    window.addEventListener('resize', updateLayout)
    document.addEventListener('scroll', updateLayout, true)
    return () => {
      window.removeEventListener('resize', updateLayout)
      document.removeEventListener('scroll', updateLayout, true)
    }
  }, [variant, fileMenuExpanded, prompt])

  const loadAgents = useCallback(async () => {
    const request = ++agentRequestRef.current
    setAgentsLoading(true)
    setAgentsError(null)
    try {
      const list = await bridge.agents.list()
      if (request !== agentRequestRef.current) return
      setAgents(list)
      // 系统内置 Agent（锻造师/分诊师）不进入任务执行者或会议队长选择。
      const available = list.filter((agent) => !isSystemAgent(agent))
      const first = available.find((agent) => agent.id === draft.agentId) ?? available[0]
      draft.agentId = first?.id ?? ''
      setAgentId(first?.id ?? '')
    } catch (cause) {
      if (request === agentRequestRef.current) setAgentsError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (request === agentRequestRef.current) setAgentsLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAgents()
    return () => { agentRequestRef.current++ }
  }, [loadAgents])

  // 会议型三队长预填：取前三位合格队长（不足三位留空，由校验提示兜底）
  const availableAgents = useMemo(() => agents.filter((agent) => !isSystemAgent(agent)), [agents])
  const eligibleCaptains = useMemo(() => captains(availableAgents), [availableAgents])
  useEffect(() => {
    if (eligibleCaptains.length < 3) return
    setReporter((current) => { const next = current && eligibleCaptains.some((a) => a.id === current) ? current : eligibleCaptains[0].id; draft.reporter = next; return next })
    setCritic((current) => { const next = current && eligibleCaptains.some((a) => a.id === current) ? current : eligibleCaptains[1].id; draft.critic = next; return next })
    setDesigner((current) => { const next = current && eligibleCaptains.some((a) => a.id === current) ? current : eligibleCaptains[2].id; draft.designer = next; return next })
  }, [eligibleCaptains])

  const composerTick = useInteractionSelector((state) => state.composerTick)
  const handledTickRef = useRef(0)
  /**
   * 输入框聚焦：请求方是交互中心的 composerTick（Ctrl+N / 裸 c / 命令面板「新建任务」）。
   * 请求号存在中心里：组件没挂载时发出的请求不会丢，挂载后凭 tick 消费并立即聚焦。
   */
  useEffect(() => {
    handledTickRef.current = composerTick
    promptRef.current?.focus()
  }, [composerTick])

  // 草稿回写（保持模块级副本最新）
  useEffect(() => { draft.kind = kind }, [kind])
  useEffect(() => { draft.prompt = prompt }, [prompt])
  useEffect(() => { draft.workdir = workdir }, [workdir])
  useEffect(() => {
    if (prevWorkspaceDirRef.current !== workspaceDir) {
      prevWorkspaceDirRef.current = workspaceDir
      setWorkdir(workspaceDir)
    }
  }, [workspaceDir])
  useEffect(() => {
    const dir = workdir.trim()
    let alive = true
    workspaceRulesList(dir || undefined)
      .then((res) => {
        if (!alive) return
        if (!res.ok) { setRulesSummary(null); return }
        const active = resolveEffectiveRules(res.globalRules, res.workspaceRules, res.mutedGlobalIds).length
        setRulesSummary({ active })
      })
      .catch(() => { if (alive) setRulesSummary(null) })
    if (!dir) {
      setMemorySummary(null)
      return () => { alive = false }
    }
    workspaceMemoryList(dir)
      .then((res) => {
        if (!alive) return
        if (!res.ok) { setMemorySummary(null); return }
        const stale = res.entries.filter((entry) => entry.freshness.state !== 'fresh').length
        setMemorySummary({ total: res.entries.length, stale })
      })
      .catch(() => { if (alive) setMemorySummary(null) })
    return () => { alive = false }
  }, [workdir, contextTick])
  useEffect(() => { draft.agentId = agentId }, [agentId])
  useEffect(() => { draft.handoff = handoff }, [handoff])
  useEffect(() => { draft.completion = completion }, [completion])
  useEffect(() => { draft.stop = stop }, [stop])
  useEffect(() => { draft.maxRuns = maxRuns }, [maxRuns])
  useEffect(() => { draft.hours = hours }, [hours])
  useEffect(() => { draft.reporter = reporter }, [reporter])
  useEffect(() => { draft.critic = critic }, [critic])
  useEffect(() => { draft.designer = designer }, [designer])

  const completionConditions = lines(completion)
  const captainIds = [reporter, critic, designer]
  const captainsReady = eligibleCaptains.length >= 3 && captainIds.every(Boolean) && new Set(captainIds).size === 3
  const completionInvalid = kind === 'goal' && completionConditions.length === 0
  const captainsInvalid = kind === 'meeting' && !captainsReady
  /** 类型级校验：任务恒过；目标需 ≥1 条完成条件；会议需 ≥3 位合格队长且互不重复 */
  const directoryBlocked = agentsLoading || !!agentsError
  const kindValid = !directoryBlocked && (kind === 'task' || (kind === 'goal' ? !completionInvalid : !captainsInvalid))
  const submitHint = kind === 'goal'
    ? (completionConditions.length === 0 ? '目标模式至少需要一条完成条件（每行一条，逐条可验证）才能提交' : '')
    : kind === 'meeting'
      ? (eligibleCaptains.length < 3
        ? '合格队长不足三位——先在「Agent」页配置（角色匹配队长/领队或带队员）'
        : captainsReady ? '' : '请为汇报 / 质疑 / 答辩指定三位互不相同的队长')
      : ''

  const clearPrompt = () => {
    draft.prompt = ''
    setPrompt('')
    fileRef.clear()
    draft.handoff = ''
    setHandoff('')
    setHandoffOpen(false)
    if (promptRef.current) promptRef.current.style.height = 'auto'
  }

  const submit = async (startNow = true) => {
    if (!prompt.trim() || !kindValid || busy) return
    const selectedAgent = availableAgents.find((a) => a.id === agentId)
    setBusy(true)
    try {
      let triageFields: { thinking?: import('../../../shared/types').ThinkingLevel; thinkingSource?: import('../../../shared/types').ThinkingSource; thinkingReason?: string; skipTriage?: boolean } = {}
      const triageBridge = bridge.triage
      if (kind === 'task' && startNow && triageBridge && shouldPromptTriage({ agent: selectedAgent, kind: 'task' })) {
        const triage = await ui.triage.start({
          kind: 'task',
          prompt: prompt.trim(),
          handoff: handoff.trim() || undefined,
          agentId: selectedAgent?.id,
          agentName: selectedAgent?.name,
          workdir,
          assess: (input) => triageBridge.assess(input),
          cancel: (requestId) => triageBridge.cancel(requestId),
          onFallbackToast: (msg) => ui.toast.info(msg)
        })
        if (triage.action === 'cancelled') return
        triageFields = {
          ...(triage.thinking ? { thinking: triage.thinking } : {}),
          ...(triage.thinkingSource ? { thinkingSource: triage.thinkingSource } : {}),
          ...(triage.thinkingReason ? { thinkingReason: triage.thinkingReason } : {}),
          ...(triage.skipTriage ? { skipTriage: true } : {})
        }
      }
      // goal/meeting 的容器 Issue 一律不自动启动：执行由 goal 循环 / 会议调度接管，避免双跑
      const issue = await bridge.issues.create({
        title: deriveTitle(prompt),
        description: prompt.trim(),
        workdir,
        agentId,
        ...triageFields,
        handoff: handoff.trim() || undefined,
        startNow: kind === 'task' ? startNow : false,
        trigger: 'assignment'
      })
      if (kind === 'goal') {
        await bridge.goals.create({
          text: prompt.trim(),
          issueId: issue.id,
          completionConditions,
          stopConditions: lines(stop),
          maxRuns: Math.max(1, Math.floor(maxRuns) || 1),
          maxDurationMs: Math.max(1, Math.floor(hours * 3600_000) || 3600_000),
          workdir,
          agentId: agentId || undefined,
          backend: selectedAgent?.backend,
          startNow
        })
        ui.toast.success(startNow ? '目标模式已开启' : '目标已创建——在 Issue 详情侧栏可开始推进')
        // 完成/停止条件不留在草稿里，防止下次误用旧条件
        draft.completion = ''
        setCompletion('')
        draft.stop = ''
        setStop('')
      } else if (kind === 'meeting') {
        const meeting = await bridge.meetings.create({
          issueId: issue.id,
          topic: deriveTitle(prompt),
          participants: [
            { agentId: reporter, role: 'reporter' },
            { agentId: critic, role: 'critic' },
            { agentId: designer, role: 'designer' }
          ]
        })
        if (startNow) {
          // meetings.start 要等整场会议结束才返回：挂后台跑，创建成功即跳转，失败 toast
          void bridge.meetings.start(meeting.id)
            .then((result) => { if (!result.ok) ui.toast.error(result.error ?? '会议启动失败') })
            .catch((e) => ui.toast.error('会议启动失败: ' + (e instanceof Error ? e.message : String(e))))
          ui.toast.success('会议已创建，正在开始——在独立会议页跟进')
        } else {
          ui.toast.success('会议已创建为草稿——在独立会议页可开始')
        }
      } else if (!startNow) {
        ui.toast.info('已创建，暂不启动——在任务详情点「开始执行」')
      }
      // 执行记录注册与 Issue 落库之间可能有一瞬空档：有界重试取，不立刻判失败
      const t = await getTaskWhenReady(issue.taskId)
      if (!t) throw new Error('Issue 创建成功，但执行记录尚未可用')
      clearPrompt()
      onCreated(t)
    } catch (e) {
      ui.toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // @ 文件菜单开着时先服务菜单导航（↑↓/Enter/Tab/Esc），IME 组合中全部让路给输入法
    if (!isComposingKey(e.nativeEvent) && fileRef.handleKeyDown(e, prompt, ({ value, caret }) => {
      setPrompt(value)
      requestAnimationFrame(() => { const el = promptRef.current; if (el) { el.focus(); el.selectionStart = el.selectionEnd = caret } })
    })) return
    // 回车发送；Shift+Enter 换行；输入法组词的 Enter 不算（isComposingKey：isComposing 或 keyCode 229）
    if (e.key === 'Enter' && !e.shiftKey && !isComposingKey(e.nativeEvent)) {
      e.preventDefault()
      void submit()
    }
  }

  const canSubmit = !!prompt.trim() && kindValid && !busy
  const hasWorkdir = Boolean(workdir.trim())
  const activeSuggestions = kind === 'task' && !hasWorkdir ? NO_WORKSPACE_TASK_SUGGESTIONS : SUGGESTIONS[kind]
  const selectedAgent = availableAgents.find((a) => a.id === agentId)
  const isLeader = !!selectedAgent?.subordinates?.length && selectedAgent.backend !== 'dsh'
  /** 队长下拉排除另外两个角色已选的人，从源头杜绝重复 */
  const captainOptions = (self: string) => eligibleCaptains.filter((a) => a.id !== reporter && a.id !== critic && a.id !== designer || a.id === self)

  const agentFieldBlock = kind !== 'meeting' ? (
    agentsLoading ? (
      <div className="workspace-agent-loading" aria-live="polite"><LoaderCircle size={14} className="spin" /> 正在加载 Agent…</div>
    ) : agentsError ? (
      <div className="workspace-agent-loading workspace-agent-error" role="alert">
        <span>Agent 加载失败：{agentsError}</span>
        <button className="btn" type="button" onClick={() => void loadAgents()}><RefreshCw size={13} /> 重试</button>
      </div>
    ) : availableAgents.length > 0 ? (
      <AgentPicker agents={availableAgents} value={agentId} onChange={setAgentId} />
    ) : (
      <p className="hint">未配置可执行 Agent，默认用 zcode 执行；可在左侧「Agent」页添加。</p>
    )
  ) : null

  const goalFieldsBlock = kind === 'goal' ? (
    <div className={`workspace-mode-fields${variant === 'modal' ? ' qc-mode-panel' : ''}`}>
      <label className="field">
        <span>完成条件 *（每行一条，逐条可验证）</span>
        <textarea
          value={completion}
          aria-invalid={completionInvalid ? 'true' : undefined}
          aria-describedby={completionInvalid ? 'goal-completion-error' : undefined}
          rows={3}
          placeholder={'每条一行，如：\n所有示例可编译\n接口签名与 src 一致'}
          onChange={(e) => setCompletion(e.target.value)}
        />
        {completionInvalid && <span id="goal-completion-error" className="field-error" role="alert">至少填写一条完成条件，每行一条。</span>}
      </label>
      <label className="field">
        <span>停止条件（每行一条，命中即暂停等你决策）</span>
        <textarea
          value={stop}
          rows={2}
          placeholder={'如：\n需要删除用户数据\n需要付费 API 密钥'}
          onChange={(e) => setStop(e.target.value)}
        />
      </label>
      <div className="workspace-metric-row">
        <label className="field"><span>最大轮数</span><input type="number" min={1} value={maxRuns} onChange={(e) => setMaxRuns(Number(e.target.value))} /></label>
        <label className="field"><span>最长总时长（小时）</span><input type="number" min={0.5} step={0.5} value={hours} onChange={(e) => setHours(Number(e.target.value))} /></label>
      </div>
      <p className="hint workspace-mode-hint">开启后 agent 在此 Issue 内逐轮自评推进，直到完成条件全部达成或触发护栏。</p>
    </div>
  ) : null

  const meetingFieldsBlock = kind === 'meeting' ? (
    <>
      {agentsLoading && (
        <div className="workspace-agent-loading" aria-live="polite"><LoaderCircle size={14} className="spin" /> 正在加载队长列表…</div>
      )}
      {agentsError && (
        <div className="workspace-agent-loading workspace-agent-error" role="alert">
          <span>队长列表加载失败：{agentsError}</span>
          <button className="btn" type="button" onClick={() => void loadAgents()}><RefreshCw size={13} /> 重试</button>
        </div>
      )}
      <div className={`workspace-mode-fields${variant === 'modal' ? ' qc-mode-panel' : ''}`}>
        <div className="field">
          <span>三队长（汇报 / 质疑 / 答辩，不得重复）</span>
          <div className="meeting-selects">
            {captainsInvalid && <span id="meeting-captains-error" className="field-error" role="alert">{eligibleCaptains.length < 3 ? '至少需要三位可用队长。' : '请选择三位不同的队长。'}</span>}
            <label>汇报
              <select value={reporter} aria-invalid={captainsInvalid ? 'true' : undefined} aria-describedby={captainsInvalid ? 'meeting-captains-error' : undefined} onChange={(e) => setReporter(e.target.value)}>
                {captainOptions(reporter).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </label>
            <label>质疑
              <select value={critic} aria-invalid={captainsInvalid ? 'true' : undefined} aria-describedby={captainsInvalid ? 'meeting-captains-error' : undefined} onChange={(e) => setCritic(e.target.value)}>
                {captainOptions(critic).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </label>
            <label>答辩
              <select value={designer} aria-invalid={captainsInvalid ? 'true' : undefined} aria-describedby={captainsInvalid ? 'meeting-captains-error' : undefined} onChange={(e) => setDesigner(e.target.value)}>
                {captainOptions(designer).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </label>
          </div>
          <p className="hint workspace-mode-hint">会议不设单一执行者：三位队长按轮次「汇报 → 质疑 → 答辩」收敛结论；{eligibleCaptains.length < 3 ? '合格队长不足三位，先去「Agent」页配置。' : '创建后可暂停 / 继续 / 插话。'}</p>
        </div>
      </div>
    </>
  ) : null

  if (variant === 'modal') {
    return (
      <div className="qc-modal-form">
        <div className="qc-head">
          <div className="workspace-types" role="tablist" aria-label="Issue 类型">
            {KINDS.map(({ key, label, icon: Icon }) => (
              <button key={key} role="tab" aria-selected={kind === key} className={kind === key ? 'active' : ''} onClick={() => setKind(key)}>
                <Icon size={13} aria-hidden="true" /> {label}
              </button>
            ))}
          </div>
          <div className="qc-head-right">
            <kbd>Esc</kbd>
            {onClose && (
              <button type="button" className="icon-btn qc-close-btn" onClick={onClose} title="关闭（Esc）" aria-label="关闭新建弹窗">
                <X size={15} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        <div className="qc-body">
          <div className="workspace-composer qc-composer" ref={composerRef}>
            {fileMenuExpanded && (
              <WorkspaceFileMenu
                items={fileMenuItems}
                activeIndex={fileRef.active}
                onHover={fileRef.setActive}
                style={modalFileMenuStyle}
                onPick={(item) => {
                  const result = fileRef.pick(item, prompt)
                  if (!result) return
                  setPrompt(result.value)
                  requestAnimationFrame(() => { const el = promptRef.current; if (el) { el.focus(); el.selectionStart = el.selectionEnd = result.caret } })
                }}
              />
            )}
            <textarea
              ref={promptRef}
              className="workspace-prompt"
              value={prompt}
              rows={4}
              placeholder={PROMPT_PLACEHOLDER[kind]}
              role="combobox"
              aria-autocomplete="list"
              aria-haspopup="listbox"
              aria-expanded={fileMenuExpanded}
              aria-controls={fileMenuExpanded ? FILE_MENU_LISTBOX_ID : undefined}
              aria-activedescendant={fileMenuExpanded ? fileMenuOptionId(Math.min(fileRef.active, fileMenuItems.length - 1)) : undefined}
              onChange={(e) => {
                setPrompt(e.target.value)
                fileRef.onTextChange(e.target.value, e.target.selectionStart ?? e.target.value.length)
              }}
              onKeyDown={onKeyDown}
            />
            {fileMenuOpen && fileMenuItems.length === 0 && <div className="file-menu-empty hint" aria-hidden="true">工作区没有匹配的条目</div>}
            {!prompt.trim() && (
              <div className="suggest-row qc-suggest-row">
                {activeSuggestions.map((sg) => (
                  <button key={sg} type="button" className="suggest-chip" onClick={() => { setPrompt(sg); promptRef.current?.focus() }}>
                    {sg}
                  </button>
                ))}
              </div>
            )}
          </div>

          {kind === 'meeting' ? (
            <div className="qc-field">
              <span className="qc-field-label">工作区目录</span>
              <WorkspaceSwitcher
                dir={workdir}
                recent={recentWorkspaces}
                onChoose={(d) => {
                  setWorkdir(d)
                  onChooseWorkspace?.(d)
                }}
                onPick={onPickWorkspace}
              />
            </div>
          ) : (
            <div className="qc-config-grid">
              <div className="qc-field">
                <span className="qc-field-label">
                  <span>执行 Agent</span>
                  {isLeader && <span className="qc-leader-pill">领队可派工</span>}
                </span>
                {agentFieldBlock}
              </div>
              <div className="qc-field">
                <span className="qc-field-label">工作区目录</span>
                <WorkspaceSwitcher
                  dir={workdir}
                  recent={recentWorkspaces}
                  onChoose={(d) => {
                    setWorkdir(d)
                    onChooseWorkspace?.(d)
                  }}
                  onPick={onPickWorkspace}
                />
              </div>
            </div>
          )}

          {goalFieldsBlock}
          {meetingFieldsBlock}

          <div className="qc-context-strip">
            <WorkspaceGitCard dir={workdir.trim()} />
            <div className="qc-context-pills">
              <button
                type="button"
                className="qc-mini-pill"
                onClick={() => onOpenWorkspaces?.('rules')}
                title="前往左侧「工作区」页管理开发规则"
              >
                <ShieldCheck size={12} aria-hidden="true" />
                <span>规则{rulesSummary ? ` ${rulesSummary.active}` : ''}</span>
              </button>
              {workdir.trim() && (
                <button
                  type="button"
                  className="qc-mini-pill"
                  onClick={() => onOpenWorkspaces?.('memory')}
                  title="前往左侧「工作区」页查看或维护项目避坑记忆"
                >
                  <BookMarked size={12} aria-hidden="true" />
                  <span>记忆{memorySummary ? ` ${memorySummary.total}` : ''}</span>
                  {memorySummary && memorySummary.stale > 0 && (
                    <span className="workspace-memory-alert" title={`${memorySummary.stale} 条记忆关联文件已变化或缺失`} />
                  )}
                </button>
              )}
              <button type="button" className="qc-mini-pill" onClick={() => setHandoffOpen((o) => !o)}>
                {handoffOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                <span>交接备注{handoff.trim() ? ' · 已填' : ''}</span>
              </button>
            </div>
          </div>

          {handoffOpen && (
            <textarea
              className="handoff-input"
              value={handoff}
              rows={2}
              placeholder="本次执行的范围、顺序或重点（只对这一轮生效）…"
              onChange={(e) => setHandoff(e.target.value)}
            />
          )}

          {submitHint && <p className="hint workspace-mode-hint">{submitHint}</p>}
          {kind !== 'meeting' && selectedAgent && (
            <p className="qc-trigger-line" title="触发预览">
              <Zap size={12} aria-hidden="true" />
              <span>
                将唤醒 <b>{selectedAgent.name}</b>（{selectedAgent.role || selectedAgent.backend}
                {isLeader ? ` · 可派工 ${selectedAgent.subordinates?.length} 名队员` : ''}
                {selectedAgent.thinking === 'auto' && selectedAgent.backend !== 'opencode' ? ' · 动态思考' : ''}
                {!hasWorkdir ? ' · 不分配工作区' : ''}
                {handoff.trim() ? ' · 含交接备注' : ''}）
              </span>
            </p>
          )}
        </div>

        <div className="qc-foot">
          <div className="qc-foot-hint">
            <kbd>Enter</kbd><span>发送</span>
            <kbd>Shift+Enter</kbd><span>换行</span>
            {hasWorkdir && <><kbd>@</kbd><span>文件</span></>}
          </div>
          <div className="workspace-row workspace-actions qc-actions">
            <button
              type="button"
              className="btn"
              disabled={!canSubmit}
              title="创建任务但暂不启动；之后在任务详情点「开始执行」"
              onClick={() => void submit(false)}
            >
              <Clock3 size={13} aria-hidden="true" /> 稍后执行
            </button>
            <button type="button" className="btn primary qc-submit-btn" disabled={!canSubmit} onClick={() => void submit(true)} title="创建并立即开始执行">
              {busy ? <><LoaderCircle size={13} className="spin" aria-hidden="true" /> 创建中…</> : <><ArrowUpRight size={13} aria-hidden="true" /> 创建并开始执行</>}
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="workspace">
      <div className="workspace-card">
        {/* 创建表单的标题降为次级（主标题在 Issue 共享页头）；问候语与宣传式引导已移除 */}
        <div className="section-heading"><h3>新建 Issue</h3></div>
        <div className="workspace-types" role="tablist" aria-label="Issue 类型">
          {KINDS.map(({ key, label, icon: Icon }) => (
            <button key={key} role="tab" aria-selected={kind === key} className={kind === key ? 'active' : ''} onClick={() => setKind(key)}>
              <Icon size={13} aria-hidden="true" /> {label}
            </button>
          ))}
        </div>
        <div className="suggest-row">
          {activeSuggestions.map((sg) => (
            <button key={sg} className="suggest-chip" onClick={() => { setPrompt(sg); promptRef.current?.focus() }}>
              {sg}
            </button>
          ))}
        </div>
        {kind !== 'meeting' && (
          agentsLoading || agentsError || availableAgents.length === 0 ? agentFieldBlock : (
            <div className="field">
              <span>执行 Agent{isLeader ? '（领队可按需拆分任务）' : ''}</span>
              {agentFieldBlock}
            </div>
          )
        )}
        {goalFieldsBlock}
        {meetingFieldsBlock}
        <div className="workspace-composer" ref={composerRef}>
          <div className="composer-label">{COMPOSER_LABEL[kind]}</div>
          {fileMenuExpanded && (
            <WorkspaceFileMenu
              items={fileMenuItems}
              activeIndex={fileRef.active}
              onHover={fileRef.setActive}
              onPick={(item) => {
                const result = fileRef.pick(item, prompt)
                if (!result) return
                setPrompt(result.value)
                requestAnimationFrame(() => { const el = promptRef.current; if (el) { el.focus(); el.selectionStart = el.selectionEnd = result.caret } })
              }}
            />
          )}
          <textarea
            ref={promptRef}
            className="workspace-prompt"
            value={prompt}
            rows={3}
            placeholder={PROMPT_PLACEHOLDER[kind]}
            /* WAI-ARIA 1.2 组合框（与追问框 SkillMenu 同款契约）：焦点始终留在 textarea，
               @ 文件候选只通过 aria-activedescendant 指认 */
            role="combobox"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={fileMenuExpanded}
            aria-controls={fileMenuExpanded ? FILE_MENU_LISTBOX_ID : undefined}
            aria-activedescendant={fileMenuExpanded ? fileMenuOptionId(Math.min(fileRef.active, fileMenuItems.length - 1)) : undefined}
            onChange={(e) => {
              setPrompt(e.target.value)
              fileRef.onTextChange(e.target.value, e.target.selectionStart ?? e.target.value.length)
            }}
            onKeyDown={onKeyDown}
          />
          {fileMenuOpen && fileMenuItems.length === 0 && <div className="file-menu-empty hint" aria-hidden="true">工作区没有匹配的条目</div>}
        </div>
        <div className="workspace-context">
          <WorkspaceSwitcher
            dir={workdir}
            recent={recentWorkspaces}
            onChoose={(d) => {
              setWorkdir(d)
              onChooseWorkspace?.(d)
            }}
            onPick={onPickWorkspace}
          />
          <div className="workspace-context-actions">
            <button
              type="button"
              className="btn workspace-memory-btn"
              onClick={() => onOpenWorkspaces?.('rules')}
              title="前往左侧「工作区」页管理开发规则（防发散硬约束，仅用户可编辑）"
            >
              <ShieldCheck size={14} aria-hidden="true" />
              <span>规则{rulesSummary ? ` (${rulesSummary.active})` : ''}</span>
            </button>
            {workdir.trim() && (
              <button
                type="button"
                className="btn workspace-memory-btn"
                onClick={() => onOpenWorkspaces?.('memory')}
                title="前往左侧「工作区」页查看或维护项目避坑记忆"
              >
                <BookMarked size={14} aria-hidden="true" />
                <span>记忆{memorySummary ? ` (${memorySummary.total})` : ''}</span>
                {memorySummary && memorySummary.stale > 0 && (
                  <span className="workspace-memory-alert" title={`${memorySummary.stale} 条记忆关联文件已变化或缺失`} />
                )}
              </button>
            )}
          </div>
        </div>
        {/* 工作区做实：选定目录即显示 git 真实状态（分支/未提交/最近提交），派单前看清目录现状 */}
        <WorkspaceGitCard dir={workdir.trim()} />
        <div className="workspace-row workspace-actions">
          <button
            className="btn"
            disabled={!canSubmit}
            title="创建任务但暂不启动；之后在任务详情点「开始执行」"
            onClick={() => void submit(false)}
          >
            <Clock3 size={14} aria-hidden="true" /> 创建并稍后执行
          </button>
          <button className="btn primary" disabled={!canSubmit} onClick={() => void submit(true)} title="创建并立即开始执行">
            {busy ? <><LoaderCircle size={14} className="spin" aria-hidden="true" /> 创建中…</> : <><ArrowUpRight size={14} aria-hidden="true" /> 创建并开始执行</>}
          </button>
        </div>
        {submitHint && <p className="hint workspace-mode-hint">{submitHint}</p>}
        {kind !== 'meeting' && selectedAgent && (
          <p className="trigger-preview" title="触发预览">
            <Zap size={13} aria-hidden="true" /> 将唤醒：<b>{selectedAgent.name}</b>（{selectedAgent.role || selectedAgent.backend}
            {isLeader ? ` · 领队，可自行派工给 ${selectedAgent.subordinates?.length} 名队员` : ''}
            {selectedAgent.thinking === 'auto' && selectedAgent.backend !== 'opencode' ? ' · 动态思考' : ''}
            {!hasWorkdir ? ' · 不分配工作区' : ''}
            {handoff.trim() ? ' · 含交接备注' : ''}）
          </p>
        )}
        <div className="handoff-zone">
          <button className="link handoff-toggle" onClick={() => setHandoffOpen((o) => !o)}>
            {handoffOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />} 交接备注{handoff.trim() ? '（已填写）' : '（可选）'}
          </button>
          {handoffOpen && (
            <textarea
              className="handoff-input"
              value={handoff}
              rows={2}
              placeholder="本次执行的范围、顺序或重点（只对这一轮生效）…"
              onChange={(e) => setHandoff(e.target.value)}
            />
          )}
        </div>
        <p className="hint workspace-hint">
          Enter 发送 · Shift+Enter 换行 · 权限模式跟随设置
        </p>
      </div>
    </div>
  )
}
