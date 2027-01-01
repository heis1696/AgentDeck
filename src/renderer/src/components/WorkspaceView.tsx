import { backendHas } from '../../../shared/backend-capabilities'
import { sharedPathKey } from '../../../shared/path-key'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { ArrowUpRight, BookMarked, ChevronDown, ChevronRight, Clock3, Infinity as InfinityIcon, ListTodo, LoaderCircle, MessagesSquare, RefreshCw, ShieldCheck, Target, X, Zap } from 'lucide-react'
import { bridge, getTaskWhenReady, workspaceMemoryList, workspaceRulesList, type AgentInfo } from '../api'
import { isComposingKey, ui } from '../ui/interaction-center'
import { useInteractionSelector } from '../hooks/useInteraction'
import type { FirstIssue } from './onboarding/steps'
import { eligibleLeader } from './onboarding/model'
import { AgentPicker } from './AgentPicker'
import { WorkspaceGitCard } from './WorkspaceGitCard'
import { WorkspaceSwitcher } from './WorkspaceSwitcher'
import { resolveEffectiveRules } from '../../../shared/workspace-rules'
import { WorkspaceFileMenu, FILE_MENU_LISTBOX_ID, fileMenuOptionId } from './WorkspaceFileMenu'
import { useFileReferenceMenu } from '../hooks/useFileReferenceMenu'
import { useTextareaAutosize } from '../hooks/useTextareaAutosize'
import type { Task } from '../../../shared/types'
import { isSystemAgent } from '../../../shared/triage'
import { resolveSubordinateIds } from '../../../shared/team-evolution'
import { shouldPromptTriage } from '../ui/triage-flow'
import { MeetingCreate } from './meeting/MeetingCreate'
import { takeMeetingReviewRequest } from './meeting/meetingCreateDraft'
import { deriveMeetingTitle } from './meeting/meetingParticipants'
import { parseMemoryBudgetInputs, TaskMemoryBudgetFold, type TaskBudgetMode } from './MemoryBudgetFields'
import { TeamCollabCreate } from './team-collab/TeamCollabCreate'
import { EMPTY_PLAN_DRAFT, EMPTY_TEAM_COLLAB_DRAFT, teamCollabCaptains, validateTeamCollabDraft, type TeamCollabCreateDraft } from './team-collab/createDraft'

/** 新建 Issue 的三种类型：普通任务 / 目标模式（自动推进）/ 团队会议（多成员研讨） */
type IssueKind = 'task' | 'goal' | 'meeting'
type WorkspaceFirstIssue = FirstIssue & { teamCollabDraft?: TeamCollabCreateDraft }

// 草稿存模块级：切去任务详情再回来不丢输入（会话内存活；类型与类型相关字段一并保留）
const emptyDraft = {
  kind: 'task' as IssueKind,
  prompt: '',
  workdir: '',
  agentId: '',
  handoff: '',
  continuousRelay: false,
  teamCollab: EMPTY_TEAM_COLLAB_DRAFT,
  memoryMode: 'global' as TaskBudgetMode,
  memoryProcessGiB: '',
  memoryTreeGiB: '',
  completion: '',
  stop: '',
  maxRuns: 8,
  hours: 8
}

const workspaceDraft = { ...emptyDraft }
let workspaceDraftVersion = 0
let clearOpenQuickDraft: (() => void) | undefined
// 页内与快捷新建可能同时挂载。协作开关和名单共用当前草稿快照。
const teamDraftListeners = new Set<() => void>()
function subscribeTeamDraft(listener: () => void) {
  teamDraftListeners.add(listener)
  return () => { teamDraftListeners.delete(listener) }
}

/** 兼容保留：旧的「聚焦输入框」DOM 事件名已废弃——请求走 ui.focusComposer()（composerTick） */
export const FOCUS_WORKSPACE = 'agentdeck:focus-workspace'

/** 多行文本 → 非空行数组（目标模式的完成/停止条件，每行一条） */
function lines(text: string): string[] {
  return text.split('\n').map((line) => line.trim()).filter(Boolean)
}

// 快捷示例：点击填入输入框（不直接发送），按类型切换；未绑定工作区时换用通用示例
const SUGGESTIONS: Record<Exclude<IssueKind, 'meeting'>, string[]> = {
  task: ['审查当前仓库的代码结构，给出重构建议', '给这个项目补一份 README', '找出现有的潜在 bug 并修复'],
  goal: ['把 docs/ 下的 API 文档全部对齐当前代码', '持续修复 CI 失败用例直到全绿', '把核心模块的测试覆盖率提到 80%']
}
const NO_WORKSPACE_TASK_SUGGESTIONS = [
  '梳理并对比某个技术方案的优缺点与取舍',
  '帮我起草一份需求规格或接口设计文档',
  '把下面这段零散想法整理成可执行的行动清单'
]

const COMPOSER_LABEL: Record<Exclude<IssueKind, 'meeting'>, string> = {
  task: '描述目标、约束和验收标准',
  goal: '描述要持续推进的目标'
}

const PROMPT_PLACEHOLDER: Record<Exclude<IssueKind, 'meeting'>, string> = {
  task: '要 agent 做什么…\n领队队员会自行判断要不要拆分并派给其他队员',
  goal: '要持续推进的目标是什么…\n完成条件在下方逐条填写（每行一条）'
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
  firstIssue,
  preferredLeaderId,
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
  firstIssue?: WorkspaceFirstIssue
  preferredLeaderId?: string
  variant?: 'page' | 'modal'
  onClose?: () => void
}) {
  // 引导确认使用独立草稿，取消时保留工作台原有的输入、目标条件和会议材料。
  const [draft] = useState<typeof emptyDraft>(() => firstIssue ? {
    ...emptyDraft,
    kind: firstIssue.mode === 'continuous' ? 'task' : firstIssue.mode,
    prompt: firstIssue.mode === 'meeting' ? '' : firstIssue.prompt,
    continuousRelay: firstIssue.mode === 'continuous',
    teamCollab: firstIssue.teamCollabDraft ?? EMPTY_TEAM_COLLAB_DRAFT,
    completion: firstIssue.mode === 'goal' ? firstIssue.completion : '',
    handoff: firstIssue.handoff ?? '',
    agentId: firstIssue.agentId
  } : workspaceDraft)
  const [kind, setKind] = useState<IssueKind>(draft.kind)
  const [prompt, setPrompt] = useState(draft.prompt)
  const [workdir, setWorkdir] = useState(workspaceDir)
  const prevWorkspaceDirRef = useRef(workspaceDir)
  const [agentId, setAgentId] = useState(draft.agentId)
  const [handoff, setHandoff] = useState(draft.handoff)
  const [handoffOpen, setHandoffOpen] = useState(false)
  const [continuousRelay, setContinuousRelay] = useState(draft.continuousRelay)
  const teamDraft = useSyncExternalStore(subscribeTeamDraft, () => draft.teamCollab)
  const [memoryMode, setMemoryMode] = useState<TaskBudgetMode>(draft.memoryMode)
  const [memoryOpen, setMemoryOpen] = useState(() => draft.memoryMode === 'task')
  const [memoryProcessGiB, setMemoryProcessGiB] = useState(draft.memoryProcessGiB)
  const [memoryTreeGiB, setMemoryTreeGiB] = useState(draft.memoryTreeGiB)
  const [completion, setCompletion] = useState(draft.completion)
  const [stop, setStop] = useState(draft.stop)
  const [maxRuns, setMaxRuns] = useState(draft.maxRuns)
  const [hours, setHours] = useState(draft.hours)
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
      // 系统内置 Agent（锻造师/分诊师）不进入任务执行者或会议成员选择。
      const available = list.filter((agent) => !isSystemAgent(agent))
      const first = available.find((agent) => agent.id === draft.agentId && !agent.disabled)
        ?? available.find((agent) => agent.id === preferredLeaderId && eligibleLeader(agent))
        ?? available.find((agent) => !agent.disabled)
      setAgentId(first?.id ?? '')
    } catch (cause) {
      if (request === agentRequestRef.current) setAgentsError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (request === agentRequestRef.current) setAgentsLoading(false)
    }
  }, [draft, preferredLeaderId])

  useEffect(() => {
    void loadAgents()
    return () => { agentRequestRef.current++ }
  }, [loadAgents])

  const availableAgents = useMemo(() => agents.filter((agent) => !isSystemAgent(agent)), [agents])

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

  // 会议页「拿这份开评审会」带过来的：直接切到团队会议
  useEffect(() => {
    if (firstIssue) return
    const request = takeMeetingReviewRequest()
    if (!request) return
    setKind('meeting')
    if (request.workdir) setWorkdir(request.workdir)
  }, [])

  function updateDraft<K extends keyof typeof draft>(field: K, value: (typeof draft)[K]) {
    if (draft[field] === value) return
    draft[field] = value
    if (draft === workspaceDraft) workspaceDraftVersion++
    if (field === 'teamCollab') teamDraftListeners.forEach((listener) => listener())
  }

  // 草稿回写（保持模块级副本最新）
  useLayoutEffect(() => { updateDraft('kind', kind) }, [kind])
  useLayoutEffect(() => { updateDraft('prompt', prompt) }, [prompt])
  useLayoutEffect(() => { updateDraft('workdir', workdir) }, [workdir])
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
  useLayoutEffect(() => { updateDraft('agentId', agentId) }, [agentId])
  useLayoutEffect(() => { updateDraft('handoff', handoff) }, [handoff])
  useLayoutEffect(() => { updateDraft('continuousRelay', continuousRelay) }, [continuousRelay])
  useLayoutEffect(() => { updateDraft('memoryMode', memoryMode) }, [memoryMode])
  useLayoutEffect(() => { updateDraft('memoryProcessGiB', memoryProcessGiB) }, [memoryProcessGiB])
  useLayoutEffect(() => { updateDraft('memoryTreeGiB', memoryTreeGiB) }, [memoryTreeGiB])
  useLayoutEffect(() => { updateDraft('completion', completion) }, [completion])
  useLayoutEffect(() => { updateDraft('stop', stop) }, [stop])
  useLayoutEffect(() => { updateDraft('maxRuns', maxRuns) }, [maxRuns])
  useLayoutEffect(() => { updateDraft('hours', hours) }, [hours])

  const completionConditions = lines(completion)
  const completionInvalid = kind === 'goal' && completionConditions.length === 0
  const parsedMemory = useMemo(
    () => parseMemoryBudgetInputs(memoryProcessGiB, memoryTreeGiB),
    [memoryProcessGiB, memoryTreeGiB]
  )
  const memoryInvalid = kind === 'task' && memoryMode === 'task' && !parsedMemory.budget
  /** 类型级校验：任务需有效内存额度（跟随全局恒过）；目标需 ≥1 条完成条件。团队会议是另一张表单（MeetingCreate） */
  const directoryBlocked = agentsLoading || !!agentsError
  const teamCollabEnabled = kind === 'task' && teamDraft.enabled
  // 名单资格可按原仓库归一，编辑中的计划仍按实际选中的目录和总协调保存。
  const teamContext = JSON.stringify([sharedPathKey(workdir.trim()), agentId])
  const teamPlan = teamDraft.plans[teamContext] ?? EMPTY_PLAN_DRAFT
  const eligibleCaptains = useMemo(() => teamCollabCaptains(agents, workdir), [agents, workdir])
  const { request: teamCollabRequest, error: teamCollabError } = useMemo(() => teamCollabEnabled && !directoryBlocked
    ? validateTeamCollabDraft({ plan: teamPlan, coordinatorId: agentId, eligible: eligibleCaptains, agents, workdir, continuousRelay, platform: bridge?.platform ?? '' })
    : {}, [teamCollabEnabled, directoryBlocked, teamPlan, agentId, eligibleCaptains, agents, workdir, continuousRelay])
  const kindValid = !directoryBlocked && ((kind === 'task' && !memoryInvalid && (!teamCollabEnabled || !!teamCollabRequest))
    || (kind === 'goal' && !completionInvalid))
  const submitHint = kind === 'goal' && completionConditions.length === 0
    ? '目标模式至少需要一条完成条件（每行一条，逐条可验证）才能提交'
    : memoryInvalid
      ? (parsedMemory.error ?? '内存额度无效，请检查单进程与整树上限（GiB）')
      : ''

  const continuousRelayToggle = kind === 'task' && (
    <button type="button" className="qc-mini-pill" aria-pressed={continuousRelay} disabled={teamCollabEnabled && !continuousRelay}
      title={teamCollabEnabled ? '关闭联合攻坚后可开启持续施工' : undefined} onClick={() => setContinuousRelay((on) => !on)}>
      <InfinityIcon size={12} aria-hidden="true" />
      <span>持续施工</span>
    </button>
  )
  const continuousRelayHint = kind === 'task' && continuousRelay && <p className="hint">完成一阶段后自动接力。遇到阻塞或需要确认时停下。</p>

  const resetMemoryOverride = () => {
    draft.memoryMode = 'global'
    setMemoryMode('global')
    draft.memoryProcessGiB = ''
    setMemoryProcessGiB('')
    draft.memoryTreeGiB = ''
    setMemoryTreeGiB('')
    setMemoryOpen(false)
  }

  const clearPrompt = (submittedTeamDraft = draft.teamCollab) => {
    draft.prompt = ''
    setPrompt('')
    fileRef.clear()
    draft.handoff = ''
    setHandoff('')
    setHandoffOpen(false)
    draft.continuousRelay = false
    setContinuousRelay(false)
    if (draft.teamCollab === submittedTeamDraft) updateDraft('teamCollab', EMPTY_TEAM_COLLAB_DRAFT)
    resetMemoryOverride()
    if (promptRef.current) promptRef.current.style.height = 'auto'
  }

  useLayoutEffect(() => {
    if (variant !== 'modal' || firstIssue) return
    clearOpenQuickDraft = clearPrompt
    return () => { clearOpenQuickDraft = undefined }
  }, [variant, firstIssue, clearPrompt])

  const submit = async (startNow = true) => {
    if (prompt.trim() && memoryInvalid) {
      setMemoryOpen(true)
      return
    }
    if (!prompt.trim() || !kindValid || busy) return
    const selectedAgent = availableAgents.find((a) => a.id === agentId)
    const submittedMemoryBudget = kind === 'task' && memoryMode === 'task' ? parsedMemory.budget : undefined
    // 分诊沿用本次渲染中的已校验请求，成功后只清理未被继续编辑的共享草稿。
    const collabVersion = teamCollabRequest && !firstIssue ? workspaceDraftVersion : undefined
    setBusy(true)
    let submittedVersion: number | undefined
    try {
      let triageFields: { thinking?: import('../../../shared/types').ThinkingLevel; thinkingSource?: import('../../../shared/types').ThinkingSource; thinkingReason?: string; skipTriage?: boolean } = {}
      const triageBridge = bridge.triage
      if (kind === 'task' && startNow && triageBridge && shouldPromptTriage({ agent: selectedAgent, kind: 'task' })) {
        const wasIdle = ui.getState().triage.stage === 'idle'
        const pendingTriage = ui.triage.start({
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
        const tookOver = variant === 'modal' && wasIdle && ui.getState().triage.stage !== 'idle'
        if (tookOver) {
          if (!firstIssue) submittedVersion = ++workspaceDraftVersion
          onClose?.()
        }
        const triage = await pendingTriage
        if (triage.action === 'cancelled') {
          if (tookOver && firstIssue) {
            const restored: WorkspaceFirstIssue = {
              mode: continuousRelay ? 'continuous' : 'task', prompt, workdir, completion, agentId, handoff,
              ...(teamDraft !== EMPTY_TEAM_COLLAB_DRAFT ? { teamCollabDraft: teamDraft } : {})
            }
            firstIssue.restoreAfterTriage?.(restored)
          }
          return
        }
        // 分诊确认后本次覆盖已快照到 submittedMemoryBudget，立即清理共享草稿中的覆盖值，
        // 避免创建在途时用户重开弹窗并另起新任务导致覆盖值泄漏到下一单。
        if (submittedVersion !== undefined && submittedVersion === workspaceDraftVersion) {
          Object.assign(draft, { memoryMode: 'global', memoryProcessGiB: '', memoryTreeGiB: '' })
        }
        triageFields = {
          ...(triage.thinking ? { thinking: triage.thinking } : {}),
          ...(triage.thinkingSource ? { thinkingSource: triage.thinkingSource } : {}),
          ...(triage.thinkingReason ? { thinkingReason: triage.thinkingReason } : {}),
          ...(triage.skipTriage ? { skipTriage: true } : {})
        }
      }
      // goal 的容器 Issue 不自动启动：执行由 goal 循环接管，避免双跑
      const issue = await bridge.issues.create({
        title: deriveMeetingTitle(prompt),
        description: prompt.trim(),
        workdir,
        agentId,
        ...triageFields,
        ...(kind === 'task' && submittedMemoryBudget ? { memoryBudget: submittedMemoryBudget } : {}),
        handoff: handoff.trim() || undefined,
        ...(kind === 'task' && continuousRelay ? { continuousRelay: true } : {}),
        ...(teamCollabRequest ? { teamCollab: teamCollabRequest } : {}),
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
      } else if (!startNow) {
        ui.toast.info('已创建，暂不启动——在任务详情点「开始执行」')
      }
      // 执行记录注册与 Issue 落库之间可能有一瞬空档：有界重试取，不立刻判失败
      const t = await getTaskWhenReady(issue.taskId)
      if (!t) throw new Error('Issue 创建成功，但执行记录尚未可用')
      if (submittedVersion === undefined) {
        if (collabVersion === undefined || collabVersion === workspaceDraftVersion) clearPrompt(teamDraft)
      } else if (submittedVersion === workspaceDraftVersion) {
        // 只清理提交后没有再次编辑的草稿。
        if (clearOpenQuickDraft) clearOpenQuickDraft()
        else {
          Object.assign(draft, { prompt: '', handoff: '', continuousRelay: false, memoryMode: 'global', memoryProcessGiB: '', memoryTreeGiB: '' })
          updateDraft('teamCollab', EMPTY_TEAM_COLLAB_DRAFT)
        }
      }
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
  const promptKind = kind === 'meeting' ? 'task' : kind
  const activeSuggestions = kind === 'task' && !hasWorkdir ? NO_WORKSPACE_TASK_SUGGESTIONS : SUGGESTIONS[promptKind]
  const selectedAgent = availableAgents.find((a) => a.id === agentId)
  const teamCollabBlock = kind === 'task' && (
    <TeamCollabCreate enabled={teamCollabEnabled} busy={busy} continuousRelay={continuousRelay} plan={teamPlan}
      coordinator={selectedAgent} captains={eligibleCaptains.filter(({ id }) => id !== agentId)} agents={agents}
      error={teamCollabError} onToggle={() => updateDraft('teamCollab', { ...teamDraft, enabled: !teamCollabEnabled })}
      onChange={(plan) => updateDraft('teamCollab', { ...teamDraft, plans: { ...teamDraft.plans, [teamContext]: plan } })} />
  )
  // 队员数按有效名单（显式 ∪ 公共，去重）计，与主进程派单口径一致
  const subCount = resolveSubordinateIds(selectedAgent, availableAgents).length
  const isLeader = !!selectedAgent && subCount > 0 && backendHas(selectedAgent.backend, 'resumable')

  const agentFieldBlock = (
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
  )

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

  const kindTabs = (
    <div className="workspace-types" role="tablist" aria-label="Issue 类型">
      {KINDS.map(({ key, label, icon: Icon }) => (
        <button key={key} type="button" role="tab" aria-selected={kind === key} className={kind === key ? 'active' : ''} onClick={() => setKind(key)}>
          <Icon size={13} aria-hidden="true" /> {label}
        </button>
      ))}
    </div>
  )
  const modalHeader = variant === 'modal' && (
    <div className="qc-head">
      <h2 id="quick-create-title">快捷新建</h2>
      {kindTabs}
      <div className="qc-head-right">
        <kbd>Esc</kbd>
        {onClose && (
          <button type="button" className="icon-btn qc-close-btn" onClick={onClose} title="关闭（Esc）" aria-label="关闭新建弹窗">
            <X size={15} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  )
  const meetingForm = (
    <MeetingCreate
      scope={firstIssue ? 'onboarding' : 'new'}
      header={variant === 'page' ? kindTabs : undefined}
      focusSignal={composerTick}
      workdir={workdir.trim()}
      footer={(
        <WorkspaceSwitcher
          dir={workdir}
          recent={recentWorkspaces}
          onChoose={(d) => {
            setWorkdir(d)
            onChooseWorkspace?.(d)
          }}
          onPick={onPickWorkspace}
        />
      )}
      onCreated={async (_meeting, issueTaskId) => {
        resetMemoryOverride()
        // 执行记录注册与 Issue 落库之间可能有一瞬空档：有界重试取
        const t = issueTaskId ? await getTaskWhenReady(issueTaskId) : null
        if (t) onCreated(t)
        else ui.toast.error('会议已创建，但会议页还打不开，请稍后从看板进入')
      }}
    />
  )

  if (kind === 'meeting') {
    if (variant === 'modal') {
      return (
        <div className="qc-modal-form">
          {modalHeader}
          <div className="qc-body">{meetingForm}</div>
        </div>
      )
    }
    return <div className="workspace is-meeting">{meetingForm}</div>
  }

  if (variant === 'modal') {
    return (
      <div className="qc-modal-form">
        {modalHeader}

        <div className="qc-body">
          <div className="workspace-composer qc-composer" ref={composerRef}>
            <label className="composer-label" htmlFor="quick-create-prompt">{COMPOSER_LABEL[promptKind]}</label>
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
              id="quick-create-prompt"
              className="workspace-prompt"
              value={prompt}
              rows={4}
              placeholder={PROMPT_PLACEHOLDER[promptKind]}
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

          {goalFieldsBlock}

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
              {continuousRelayToggle}
              <button type="button" className="qc-mini-pill qc-handoff-pill" aria-expanded={handoffOpen} onClick={() => setHandoffOpen((o) => !o)}>
                {handoffOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                <span>交接备注{handoff.trim() ? ' · 已填' : ''}</span>
              </button>
            </div>
          </div>

          {teamCollabBlock}
          {handoffOpen && (
            <textarea
              className="handoff-input"
              value={handoff}
              rows={2}
              placeholder="本次执行的范围、顺序或重点（只对这一轮生效）…"
              onChange={(e) => setHandoff(e.target.value)}
            />
          )}

          {kind === 'task' && (
            <TaskMemoryBudgetFold
              open={memoryOpen}
              onToggleOpen={setMemoryOpen}
              mode={memoryMode}
              onModeChange={setMemoryMode}
              processValue={memoryProcessGiB}
              treeValue={memoryTreeGiB}
              onProcessChange={setMemoryProcessGiB}
              onTreeChange={setMemoryTreeGiB}
              parsed={parsedMemory}
              disabled={busy}
            />
          )}

          {continuousRelayHint}
          {submitHint && <p className="hint workspace-mode-hint">{submitHint}</p>}
          {selectedAgent && (
            <p className="qc-trigger-line" title="触发预览">
              <Zap size={12} aria-hidden="true" />
              <span>
                将唤醒 <b>{selectedAgent.name}</b>（{selectedAgent.role || selectedAgent.backend}
                {isLeader ? ` · 可派工 ${subCount} 名队员` : ''}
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
            <button type="button" className="btn primary qc-submit-btn" disabled={!canSubmit} aria-busy={busy || undefined} onClick={() => void submit(true)} title="创建并立即开始执行">
              {busy ? <><LoaderCircle size={13} className="spin" aria-hidden="true" /> 创建中…</> : <><ArrowUpRight size={13} aria-hidden="true" /> 创建并开始执行</>}
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="workspace">
      <section className="workspace-card" aria-labelledby="issue-create-title">
        <header className="workspace-create-head">
          <h2 id="issue-create-title">新建 Issue</h2>
          {kindTabs}
        </header>
        <div className="suggest-row" role="group" aria-label="任务模板">
          {activeSuggestions.map((sg) => (
            <button key={sg} type="button" className="suggest-chip" aria-pressed={prompt === sg} onClick={() => { setPrompt(sg); promptRef.current?.focus() }}>
              {sg}
            </button>
          ))}
        </div>
        {agentsLoading || agentsError || availableAgents.length === 0 ? agentFieldBlock : (
          <div className="field">
            <span>执行 Agent{isLeader ? '（领队可按需拆分任务）' : ''}</span>
            {agentFieldBlock}
          </div>
        )}
        {goalFieldsBlock}
        <div className="workspace-composer" ref={composerRef}>
          <label className="composer-label" htmlFor="issue-create-prompt">{COMPOSER_LABEL[promptKind]}</label>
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
            id="issue-create-prompt"
            className="workspace-prompt"
            value={prompt}
            rows={3}
            placeholder={PROMPT_PLACEHOLDER[promptKind]}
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
        {teamCollabBlock}
        <div className="workspace-row workspace-actions">
          <button
            className="btn"
            disabled={!canSubmit}
            title="创建任务但暂不启动；之后在任务详情点「开始执行」"
            onClick={() => void submit(false)}
          >
            <Clock3 size={14} aria-hidden="true" /> 创建并稍后执行
          </button>
          <button className="btn primary" disabled={!canSubmit} aria-busy={busy || undefined} onClick={() => void submit(true)} title="创建并立即开始执行">
            {busy ? <><LoaderCircle size={14} className="spin" aria-hidden="true" /> 创建中…</> : <><ArrowUpRight size={14} aria-hidden="true" /> 创建并开始执行</>}
          </button>
        </div>
        {submitHint && <p className="hint workspace-mode-hint">{submitHint}</p>}
        {selectedAgent && (
          <p className="trigger-preview" title="触发预览">
            <Zap size={13} aria-hidden="true" /> <span>将唤醒：<b>{selectedAgent.name}</b>（{selectedAgent.role || selectedAgent.backend}
            {isLeader ? ` · 领队，可自行派工给 ${subCount} 名队员` : ''}
            {selectedAgent.thinking === 'auto' && selectedAgent.backend !== 'opencode' ? ' · 动态思考' : ''}
            {!hasWorkdir ? ' · 不分配工作区' : ''}
            {handoff.trim() ? ' · 含交接备注' : ''}）</span>
          </p>
        )}
        {kind === 'task' && <div className="handoff-zone">{continuousRelayToggle}{continuousRelayHint}</div>}
        <div className="handoff-zone">
          <button className="link handoff-toggle" aria-expanded={handoffOpen} onClick={() => setHandoffOpen((o) => !o)}>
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
        {kind === 'task' && (
          <div className="handoff-zone">
            <TaskMemoryBudgetFold
              open={memoryOpen}
              onToggleOpen={setMemoryOpen}
              mode={memoryMode}
              onModeChange={setMemoryMode}
              processValue={memoryProcessGiB}
              treeValue={memoryTreeGiB}
              onProcessChange={setMemoryProcessGiB}
              onTreeChange={setMemoryTreeGiB}
              parsed={parsedMemory}
              disabled={busy}
            />
          </div>
        )}
        <p className="hint workspace-hint">
          Enter 发送 · Shift+Enter 换行 · 权限模式跟随设置
        </p>
      </section>
    </div>
  )
}
