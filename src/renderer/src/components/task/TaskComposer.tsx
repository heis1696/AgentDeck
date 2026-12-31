import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ArrowUp, AtSign, Check, Clock, Copy, FolderOpen, GitFork, Slash, Zap } from 'lucide-react'
import type { PendingFollowUp, Task, TaskContextUsage, TaskUsage } from '../../../../shared/types'
import type { RelayMode } from '../../../../shared/relay-progress'
import type { AgentInfo, SendFollowUpNowInput } from '../../../../shared/contracts'
import type { SkillMeta } from '../../../../shared/skills'
import { isPredictionAgent, type ComposerPredictionApi, type PredictionMode, type PredictionRunModel, type PredictionSuggestion } from '../../../../shared/composer-prediction'
import { backendHas } from '../../../../shared/backend-capabilities'
import { bridge, useSettings } from '../../api'
import { taskService } from '../../task-service'
import { isComposingKey, ui } from '../../ui/interaction-center'
import { shouldPromptTriage } from '../../ui/triage-flow'
import { textareaWheelDelta } from '../../ui/textareaScroll'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { useComposerFilePicker } from '../../hooks/useComposerFilePicker'
import { useComposerPrediction } from '../../hooks/useComposerPrediction'
import { usePromptHistory } from '../../hooks/usePromptHistory'
import { useTextareaAutosize } from '../../hooks/useTextareaAutosize'
import { patchTaskDraft, taskDraftSlot, useTaskDraftField } from '../../hooks/taskDrafts'
import { FILE_MENU_LISTBOX_ID, WorkspaceFileMenu, fileMenuOptionId, type FileMenuItem } from '../WorkspaceFileMenu'
import {
  SKILL_MENU_LISTBOX_ID,
  SkillMenu,
  buildMenuItems,
  parseSkillDirective,
  skillMenuOptionId,
  wrapSkillDirective,
  type LocalCommandKey
} from './SkillMenu'
import { PendingFollowUpTray } from './PendingFollowUpTray'
import { ContextWindowTrigger } from './ContextWindowMonitor'
import { ComposerPredictionPolicy, useComposerPredictionPolicy, type RemotePredictionMode } from './ComposerPredictionPolicy'

export interface TaskComposerProps {
  rootId: string
  rootWorkdir: string
  rootStatus: Task['status']
  rootAgentId?: string
  rootThinking: Task['thinking']
  /** 根任务执行后端：按能力表判定是否支持打断后立即续聊（立即发送门禁用） */
  rootBackend?: string
  /** 根任务会话 id：未初始化前不允许立即发送 */
  rootSessionId?: string
  /** 根任务待发送队列（任务隔离的数据面，入队/编辑/移除走 taskService） */
  rootPendingFollowUps: readonly PendingFollowUp[]
  rootHasPendingQuestion: boolean
  rootHasPendingPermission?: boolean
  rootHasHandoff: boolean
  rootHandoffMode?: RelayMode
  /** 根任务活跃会话上下文窗口快照（可选：缺省时胶囊显示「等待采样」柔和态） */
  rootContextUsage?: TaskContextUsage
  /** 根任务全会话累计用量（可选：仅用于详单里「会话累计消耗」参考项） */
  rootUsage?: TaskUsage
  /** 根任务当前 runId：立即发送 / 停止并发送的 expected CAS 寻址（缺省 null，防陈旧草稿误送旧运行） */
  rootRunId?: string
  /** 根任务当前用户输入跨度标识：expected CAS 寻址（缺省 null） */
  rootRequestSpanId?: string
  /** 本轮可验证的预测绑定（可选，供模型绑定变化时重核策略） */
  rootPredictionRunModel?: PredictionRunModel
  /** 根任务当前是否有后台等待任务（可选，存在时不出现预测建议） */
  rootHasBackgroundWait?: boolean
  /** 根任务当前是否有在途 Git 操作（可选，存在时不出现预测建议） */
  rootHasGitOperation?: boolean
  /** 顶层需求版本：expected CAS 比对（缺省 1） */
  relayRequirementVersion?: number
  /** 上下文压缩进行中（宿主状态，禁用按钮并转圈） */
  compacting?: boolean
  onCompactSession?: () => Promise<void> | void
  onRelayFromContext?: () => Promise<void> | void
  agents: AgentInfo[]
  skills: SkillMeta[]
  onSentFollowUp: () => void
  onRefreshEvents: () => Promise<unknown> | void
  onOpenGoalCreate: () => void
  onOpenMeeting: () => void
  onOpenFork: () => void
}

/** 「完成后发送」的解析/提交与既有 followUp 同一套：/skill 指令、历史入栈、revision 保护 */
function resolveComposerContent(raw: string, skills: SkillMeta[]): string {
  const parsed = parseSkillDirective(raw, skills)
  return parsed ? wrapSkillDirective(parsed.skill, parsed.rest) : raw
}

const VALID_PREDICTION_MODES = new Set<PredictionMode>(['off', 'local', 'native', 'model', 'issue'])

function normalizePredictionMode(value: unknown): PredictionMode {
  return typeof value === 'string' && VALID_PREDICTION_MODES.has(value as PredictionMode)
    ? (value as PredictionMode)
    : 'local'
}

function hasPredictionApi(api: unknown): api is ComposerPredictionApi {
  if (!api || typeof api !== 'object') return false
  const candidate = api as Partial<ComposerPredictionApi>
  return typeof candidate.request === 'function'
    && typeof candidate.cancel === 'function'
    && typeof candidate.policy === 'function'
    && typeof candidate.setPolicy === 'function'
}

function predictionSourceLabel(source: PredictionSuggestion['source']): string {
  switch (source) {
    case 'local': return '本地建议'
    case 'native': return '原生建议'
    case 'model': return '预测师建议'
    case 'issue': return '主模型建议'
  }
}

export const TaskComposer = memo(function TaskComposer(props: TaskComposerProps) {
  // Draft, history and busy live in the task slot. Menus and composition belong to this input session.
  if (hasPredictionApi(bridge?.composerPrediction) && typeof bridge?.settings?.get === 'function' && typeof bridge?.settings?.onUpdated === 'function') {
    return <PredictionEnabledComposer key={props.rootId} {...props} />
  }
  return <TaskComposerInput key={props.rootId} {...props} />
})

function PredictionEnabledComposer(props: TaskComposerProps) {
  const { settings } = useSettings()
  return <TaskComposerInput {...props} predictionMode={settings ? normalizePredictionMode(settings.composerPrediction) : 'off'} />
}

function TaskComposerInput({
  rootId,
  rootWorkdir,
  rootStatus,
  rootAgentId,
  rootThinking,
  rootBackend,
  rootSessionId,
  rootPendingFollowUps,
  rootHasPendingQuestion,
  rootHasPendingPermission,
  rootHasHandoff,
  rootHandoffMode,
  rootContextUsage,
  rootUsage,
  rootRunId,
  rootRequestSpanId,
  rootPredictionRunModel,
  rootHasBackgroundWait = false,
  rootHasGitOperation = false,
  relayRequirementVersion,
  compacting = false,
  onCompactSession,
  onRelayFromContext,
  agents,
  skills,
  onSentFollowUp,
  onRefreshEvents,
  onOpenGoalCreate,
  onOpenMeeting,
  onOpenFork,
  predictionMode = 'off'
}: TaskComposerProps & { predictionMode?: PredictionMode }) {
  const [prompt, setPrompt] = useTaskDraftField(rootId, 'prompt')
  const [busy, setBusy] = useTaskDraftField(rootId, 'busy')
  const [promptRevision] = useTaskDraftField(rootId, 'promptRevision')
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const followupRef = useRef<HTMLDivElement>(null)
  const promptHistory = usePromptHistory(rootId)
  const helpId = useId()
  const predictionId = useId()
  const composing = useRef(false)
  const [imeActive, setImeActive] = useState(false)
  const fileMenu = useComposerFilePicker(rootWorkdir)
  const [skillMode, setSkillMode] = useState<'text' | 'button' | null>(null)
  const [skillActive, setSkillActive] = useState(0)
  const slashQuery = skillMode === 'text' ? prompt.slice(1) : ''
  const menuItems = useMemo(
    () => skillMode ? buildMenuItems(skills, slashQuery, true) : [],
    [skills, skillMode, slashQuery]
  )
  const skillOpen = menuItems.length > 0
  const activeSkill = Math.min(skillActive, menuItems.length - 1)
  const activeFile = Math.min(fileMenu.active, fileMenu.items.length - 1)

  function closePickers() {
    setSkillMode(null)
    fileMenu.close()
  }

  useInteractionLayer<HTMLDivElement>({
    open: skillOpen || fileMenu.open,
    onClose: closePickers,
    kind: 'popover',
    name: 'composer-picker',
    closeOnOutside: true,
    autoFocus: false,
    restoreFocus: false,
    layerRef: followupRef
  })

  function updatePickers(value: string, caret: number) {
    const slash = /^\/[^\s]*$/.test(value)
    setSkillMode(slash ? 'text' : null)
    setSkillActive(0)
    if (slash) fileMenu.close()
    else fileMenu.updateText(value, caret)
  }

  function applyEdit(value: string, caret: number) {
    setPrompt(value)
    promptHistory.exitBrowse()
    const revision = taskDraftSlot(rootId).promptRevision
    const input = composerRef.current
    input?.focus()
    requestAnimationFrame(() => {
      if (input && composerRef.current === input && document.activeElement === input
        && taskDraftSlot(rootId).promptRevision === revision) input.setSelectionRange(caret, caret)
    })
  }

  useTextareaAutosize(composerRef, prompt, { maxHeight: 240 })

  useEffect(() => {
    const el = composerRef.current
    if (!el) return
    // React's delegated wheel listener is passive, so cancel the native scroll here.
    const preventNativeScroll = (event: WheelEvent) => {
      if (textareaWheelDelta(el, event)) event.preventDefault()
    }
    el.addEventListener('wheel', preventNativeScroll, { passive: false })
    return () => el.removeEventListener('wheel', preventNativeScroll)
  }, [])

  const acceptSubmission = (raw: string, revision: number) => {
    const current = taskDraftSlot(rootId)
    const canClear = current.promptRevision === revision
    const browsing = canClear ? undefined : current.history[current.historyIndex]
    promptHistory.push(raw)
    if (canClear) {
      setPrompt('')
      if (composerRef.current) closePickers()
    } else if (browsing !== undefined) {
      // A late response can reorder history while the user is browsing it.
      patchTaskDraft(rootId, {
        historyIndex: taskDraftSlot(rootId).history.indexOf(browsing),
        browseDraft: current.browseDraft
      })
    }
  }

  function beginSubmission() {
    const draft = taskDraftSlot(rootId)
    const raw = draft.prompt.trim()
    if (!raw || draft.busy || composing.current) return null
    setBusy(true)
    return { raw, revision: draft.promptRevision, content: resolveComposerContent(raw, skills) }
  }

  async function sendFollowUp(relay = false) {
    if (rootStatus === 'running' || rootStatus === 'queued') {
      // 点击瞬间状态已切运行/排队（按钮闭包还是旧态）：不再静默丢弃，转入待发送队列
      ui.toast.info('任务已在执行，该追问已加入待发送队列')
      void enqueuePending(relay)
      return
    }
    const submission = beginSubmission()
    if (!submission) return
    const { raw, revision, content } = submission
    const agent = agents.find((a) => a.id === rootAgentId) ?? null
    try {
      // wait:false：IPC 在回合开跑即返回，发送后立即清空输入框且 busy 不锁整轮追问
      let opts: { relay?: boolean; wait?: boolean; thinking?: Task['thinking']; thinkingSource?: Task['thinkingSource']; thinkingReason?: string; skipTriage?: boolean } = { relay, wait: false }
      if (!relay && bridge.triage && shouldPromptTriage({ agent, kind: 'followup' })) {
        const outcome = await ui.triage.start({
          kind: 'followup',
          prompt: content,
          agentId: agent?.id,
          agentName: agent?.name,
          workdir: rootWorkdir,
          currentThinking: rootThinking,
          assess: bridge.triage.assess,
          cancel: bridge.triage.cancel,
          onFallbackToast: (msg) => ui.toast.info(msg)
        })
        if (outcome.action !== 'proceed') return
        opts = {
          ...opts,
          thinking: outcome.thinking,
          thinkingSource: outcome.thinkingSource,
          thinkingReason: outcome.thinkingReason,
          skipTriage: outcome.skipTriage
        }
      }
      const res = await taskService.followUp(rootId, content, opts)
      if (res.ok) {
        acceptSubmission(raw, revision)
        onSentFollowUp()
        if (res.warning) ui.toast.info(res.warning)
        else if (relay) ui.toast.info('已发起接力请求，交接简报生成后将创建或启动新会话')
        void onRefreshEvents()
      } else if (res.code === 'task_busy') {
        // 点击瞬间任务恰好已被拉起为运行/排队（主进程权威判定）：顺势入队，内容不丢也不重复发送
        ui.toast.info('任务已在执行，该追问已加入待发送队列')
        const enq = await taskService.enqueueFollowUp(rootId, { content, ...(relay ? { relay: true } : {}) })
        if (enq.ok) {
          acceptSubmission(raw, revision)
          if (enq.dispatched) {
            onSentFollowUp()
            void onRefreshEvents()
          }
        } else {
          ui.toast.error(`加入待发送失败：${enq.error ?? '未知错误'}`)
        }
      } else {
        ui.toast.error(`发送失败：${res.error ?? '未知错误'}`)
      }
    } catch (error) {
      ui.toast.error(`发送失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusy(false)
    }
  }

  // 立即发送门禁：排队中不可打断；运行中不支持打断续聊的后端与未就绪会话均不允许；终态托盘暂停条目可手动直发
  const immediateGate = useMemo<{ ok: boolean; reason: string }>(() => {
    if (rootStatus === 'queued') return { ok: false, reason: '任务尚未开始执行，请先加入待发送队列' }
    if (rootStatus === 'running') {
      if (rootBackend && !backendHas(rootBackend, 'resumable')) return { ok: false, reason: '当前后端不支持打断后立即续聊，请加入待发送等待本轮完成' }
      if (!rootSessionId) return { ok: false, reason: '当前会话初始化中，请稍候或先加入待发送' }
    }
    return { ok: true, reason: '' }
  }, [rootBackend, rootSessionId, rootStatus])

  // 自动发送暂停原因：运行/排队中只在等用户选项时暂停；终态一律暂停保留（done 一般已被自动发送清空，兜底提示）
  const pausedReason = useMemo(() => {
    if (rootStatus === 'running' || rootStatus === 'queued') {
      return rootHasPendingQuestion ? '等待选项确认，待发送已暂停' : null
    }
    if (rootHasHandoff) return rootHandoffMode === 'context' ? '已同阶段换会话续做，待发送已暂停' : '已交接下一阶段，待发送已暂停'
    if (rootStatus === 'failed' || rootStatus === 'cancelled') return '任务未正常完成，待发送已暂停，可手动立即发送'
    return '任务已完成，待发送已暂停，可手动补发'
  }, [rootHandoffMode, rootHasHandoff, rootHasPendingQuestion, rootStatus])

  // 立即发送 / 停止并发送的防陈旧快照：宿主按 expected 做 CAS 比对，运行或需求已换代时拒绝误送
  // （顶层 Target 口径：runId / requestSpanId 缺省 null；需求版本缺省 1，与 relay-live 契约一致）
  const relayExpected = useMemo<SendFollowUpNowInput['expected']>(() => ({
    taskId: rootId,
    runId: rootRunId ?? null,
    requestSpanId: rootRequestSpanId ?? null,
    requirementVersion: relayRequirementVersion ?? 1
  }), [rootId, rootRequestSpanId, rootRunId, relayRequirementVersion])

  /** 运行/排队中：完成后发送（加入待发送队列，完成后由主进程按 FIFO 自动发出） */
  async function enqueuePending(relay = false) {
    const submission = beginSubmission()
    if (!submission) return
    const { raw, revision, content } = submission
    try {
      const res = await taskService.enqueueFollowUp(rootId, { content, ...(relay ? { relay: true } : {}) })
      if (res.ok) {
        acceptSubmission(raw, revision)
        // 提交瞬间任务恰好已可续聊：主进程直接发起追问而非排队
        if (res.dispatched) {
          onSentFollowUp()
          void onRefreshEvents()
        }
      } else {
        ui.toast.error(`加入待发送失败：${res.error ?? '未知错误'}`)
      }
    } catch (error) {
      ui.toast.error(`加入待发送失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusy(false)
    }
  }

  /** 立即发送前的分诊（与既有 followUp 同一套评估流） */
  const triageForImmediate = useCallback(async (content: string) => {
    const agent = agents.find((a) => a.id === rootAgentId) ?? null
    if (!bridge.triage || !shouldPromptTriage({ agent, kind: 'followup' })) return null
    const outcome = await ui.triage.start({
      kind: 'followup',
      prompt: content,
      agentId: agent?.id,
      agentName: agent?.name,
      workdir: rootWorkdir,
      currentThinking: rootThinking,
      assess: bridge.triage.assess,
      cancel: bridge.triage.cancel,
      onFallbackToast: (msg) => ui.toast.info(msg)
    })
    if (outcome.action !== 'proceed') return 'cancel'
    return {
      thinking: outcome.thinking,
      thinkingSource: outcome.thinkingSource,
      thinkingReason: outcome.thinkingReason,
      skipTriage: outcome.skipTriage
    }
  }, [agents, rootAgentId, rootThinking, rootWorkdir])

  /** 输入框直发：运行中直接中断并立即续聊（不弹阻塞分诊窗，由主进程后台静默分诊）；终态可走分诊 */
  async function sendNow() {
    if (!immediateGate.ok) return
    const submission = beginSubmission()
    if (!submission) return
    const { raw, revision, content } = submission
    try {
      const triage = rootStatus === 'running' ? null : await triageForImmediate(content)
      if (triage === 'cancel') return
      const res = await taskService.sendFollowUpNow(rootId, { content, ...triage, expected: relayExpected })
      if (res.ok) {
        acceptSubmission(raw, revision)
        onSentFollowUp()
        if (res.interrupted) ui.toast.success('已中断当前回合，正在发送新追问')
        void onRefreshEvents()
      } else {
        ui.toast.error(`立即发送失败：${res.error ?? '未知错误'}`)
      }
    } catch (error) {
      ui.toast.error(`立即发送失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusy(false)
    }
  }

  /** 托盘单条立即发送（含终态暂停条目的手动补发；同样携带 expected 防陈旧误送） */
  const sendTrayItemNow = useCallback(async (itemId: string) => {
    if (taskDraftSlot(rootId).busy) return
    setBusy(true)
    try {
      const res = await taskService.sendFollowUpNow(rootId, { itemId, expected: relayExpected })
      if (res.ok) {
        onSentFollowUp()
        if (res.interrupted) ui.toast.success('已中断当前回合，正在发送新追问')
        void onRefreshEvents()
      } else {
        ui.toast.error(`发送失败：${res.error ?? '未知错误'}`)
      }
    } finally {
      setBusy(false)
    }
  }, [rootId, onRefreshEvents, onSentFollowUp, relayExpected, setBusy])

  const updateTrayItem = useCallback(async (itemId: string, content: string) => {
    const res = await taskService.updatePendingFollowUp(rootId, itemId, content)
    if (!res.ok) ui.toast.error(`修改失败：${res.error ?? '未知错误'}`)
    return res.ok
  }, [rootId])

  // 托盘内联编辑进行中时即使队列瞬时清空（该条被自动发出）也要保持挂载：
  // 否则「编辑内容放回输入框」的恢复逻辑会随组件一起卸载，编辑内容就此丢失
  const [trayEditing, setTrayEditing] = useState(false)
  const onTrayEditingActive = useCallback((editing: boolean) => setTrayEditing(editing), [])
  const predictionApi = hasPredictionApi(bridge?.composerPrediction) ? bridge.composerPrediction : undefined
  const remotePolicyMode: RemotePredictionMode | undefined =
    predictionMode === 'native' || predictionMode === 'model' || predictionMode === 'issue'
      ? predictionMode
      : undefined
  const policyApi = remotePolicyMode ? predictionApi : undefined
  const predictionAgent = agents.find(isPredictionAgent)
  const issueAgent = rootAgentId ? agents.find((agent) => agent.id === rootAgentId) : undefined
  const policySourceKey = useMemo(() => JSON.stringify([
    rootRunId ?? '',
    rootRequestSpanId ?? '',
    rootAgentId ?? '',
    rootBackend ?? '',
    rootSessionId ?? '',
    predictionAgent ? [
      predictionAgent.id,
      predictionAgent.backend,
      predictionAgent.model,
      predictionAgent.presetId,
      predictionAgent.thinking,
      predictionAgent.disabled,
      predictionAgent.workspaceKeys
    ] : null,
    issueAgent ? [
      issueAgent.id,
      issueAgent.backend,
      issueAgent.model,
      issueAgent.presetId,
      issueAgent.thinking,
      issueAgent.disabled,
      issueAgent.workspaceKeys
    ] : null,
    rootPredictionRunModel ? [
      rootPredictionRunModel.runId,
      rootPredictionRunModel.agentId,
      rootPredictionRunModel.backend,
      rootPredictionRunModel.model,
      rootPredictionRunModel.presetId,
      rootPredictionRunModel.binding
    ] : null
  ]), [rootRunId, rootRequestSpanId, rootAgentId, rootBackend, rootSessionId, predictionAgent, issueAgent, rootPredictionRunModel])
  const predictionPolicy = useComposerPredictionPolicy(policyApi, remotePolicyMode, rootId, rootWorkdir, policySourceKey)
  const activePolicy = remotePolicyMode && predictionPolicy.policy?.mode === remotePolicyMode
    ? predictionPolicy.policy
    : undefined
  const primaryAllowed = Boolean(activePolicy?.outbound && activePolicy.recipient && !activePolicy.unavailable)
  const fallbackPolicy = remotePolicyMode === 'native' ? activePolicy?.fallback : undefined
  const fallbackAllowed = Boolean(fallbackPolicy?.outbound && fallbackPolicy.recipient && !fallbackPolicy.unavailable)
  const prediction = useComposerPrediction({
    api: predictionApi,
    refreshPolicy: predictionPolicy.refresh,
    mode: predictionMode,
    taskId: rootId,
    sourceRunId: rootRunId,
    requestSpanId: rootRequestSpanId,
    promptRevision,
    eligible: prompt === '' && rootStatus === 'done' && !rootHasHandoff
      && !rootHasPendingQuestion && !rootHasPendingPermission && !rootPendingFollowUps.length
      && !rootHasBackgroundWait && !rootHasGitOperation
      && !busy && !imeActive && !skillOpen && !fileMenu.open && !trayEditing && !compacting && !predictionPolicy.saving,
    policyMode: activePolicy?.mode,
    policyRevision: activePolicy?.scopeId ?? activePolicy?.revision,
    policyRecipient: activePolicy?.recipient,
    primaryAllowed,
    fallbackRevision: fallbackPolicy?.scopeId ?? fallbackPolicy?.revision,
    fallbackRecipient: fallbackPolicy?.recipient,
    fallbackAllowed
  })

  const removeTrayItem = useCallback(async (itemId: string) => {
    const res = await taskService.removePendingFollowUp(rootId, itemId)
    if (!res.ok) {
      // 主进程错误码区分「已自动发出」与「不存在」：前者不是失败，别让用户以为丢了消息
      ui.toast.error(res.withdrawal === 'accepted' || res.code === 'pending_followup_already_sent'
        ? '消息已受理。如需停止执行，请取消对应任务。'
        : `移除失败：${res.error ?? '未知错误'}`)
    }
  }, [rootId])

  const clearTray = useCallback(async () => {
    const res = await taskService.removePendingFollowUp(rootId)
    if (!res.ok) ui.toast.error(`清空失败：${res.error ?? '未知错误'}`)
  }, [rootId])

  // 当前工作区只读条：显示实际发送目标（rootWorkdir），可选中、悬浮看全、一键复制带反馈
  const [workdirCopied, setWorkdirCopied] = useState(false)
  const copyWorkdir = () => {
    const target = rootWorkdir.trim()
    if (!target) return
    const clipboard = navigator.clipboard
    if (!clipboard) {
      ui.toast.error('复制失败，请手动选中路径复制')
      return
    }
    void clipboard.writeText(target).then(() => {
      setWorkdirCopied(true)
      ui.toast.success('已复制工作区路径')
      window.setTimeout(() => setWorkdirCopied(false), 1400)
    }).catch(() => {
      ui.toast.error('复制失败，请手动选中路径复制')
    })
  }

  function toggleFiles() {
    if (composing.current) return
    setSkillMode(null)
    if (fileMenu.open) fileMenu.close()
    else fileMenu.openButton(composerRef.current?.selectionEnd ?? prompt.length)
    composerRef.current?.focus()
  }

  function toggleSkills() {
    if (composing.current) return
    fileMenu.close()
    setSkillActive(0)
    setSkillMode(skillOpen ? null : 'button')
    composerRef.current?.focus()
  }

  function onPickCommand(key: LocalCommandKey) {
    setSkillMode(null)
    if (skillMode === 'text') {
      setPrompt('')
      promptHistory.exitBrowse()
    }
    if (key === 'goal') onOpenGoalCreate()
    else if (key === 'meeting') onOpenMeeting()
  }

  function onPickSkill(skill: SkillMeta) {
    setSkillMode(null)
    const prefix = `/${skill.name} `
    if (skillMode === 'button' && parseSkillDirective(prompt.trim(), skills)?.skill === skill) return
    const draft = skillMode === 'button' ? prompt : ''
    const caret = skillMode === 'button' ? composerRef.current?.selectionEnd ?? draft.length : 0
    applyEdit(prefix + draft, prefix.length + caret)
  }

  function onPickFile(item: FileMenuItem) {
    const edit = fileMenu.pick(item, prompt, composerRef.current?.selectionStart ?? prompt.length)
    if (edit) applyEdit(edit.value, edit.caret)
  }

  const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.defaultPrevented || composing.current || isComposingKey(event.nativeEvent)) return
    const { key, ctrlKey, metaKey, altKey, shiftKey, repeat } = event
    const modified = ctrlKey || metaKey || altKey || shiftKey
    if (key === 'Enter' && repeat && !shiftKey) {
      event.preventDefault()
      return
    }
    if (skillOpen || fileMenu.open) {
      const count = skillOpen ? menuItems.length : fileMenu.items.length
      const setActive = skillOpen ? setSkillActive : fileMenu.setActive
      if (!modified && count && (key === 'ArrowDown' || key === 'ArrowUp')) {
        event.preventDefault()
        setActive((index) => Math.max(0, Math.min(count - 1, index + (key === 'ArrowDown' ? 1 : -1))))
        return
      }
      if ((key === 'Enter' && !shiftKey) || (key === 'Tab' && !modified && count > 0)) {
        event.preventDefault()
        if (modified) return
        if (skillOpen) {
          const picked = menuItems[activeSkill]
          if (picked?.kind === 'command') onPickCommand(picked.key)
          else if (picked?.kind === 'skill') onPickSkill(picked.skill)
        } else if (activeFile >= 0) onPickFile(fileMenu.items[activeFile])
      } else if (key === 'Tab') closePickers()
      return
    }

    if (!modified && !repeat && (key === 'Tab' || key === 'Escape')) {
      const text = prediction.take(key)
      if (text !== null) {
        event.preventDefault()
        if (key === 'Tab') applyEdit(text, text.length)
        return
      }
    }

    const { selectionStart, selectionEnd } = event.currentTarget
    if (!modified && selectionStart === selectionEnd) {
      const older = key === 'ArrowUp' && selectionStart === 0 && !prompt.includes('\n')
      const newer = key === 'ArrowDown' && promptHistory.index >= 0 && !prompt.slice(selectionEnd).includes('\n')
      if (older || newer) {
        const { history, historyIndex, browseDraft } = taskDraftSlot(rootId)
        const index = older ? Math.min(history.length - 1, historyIndex + 1) : historyIndex - 1
        if (index !== historyIndex) {
          event.preventDefault()
          patchTaskDraft(rootId, {
            historyIndex: index,
            browseDraft: historyIndex < 0 ? prompt : browseDraft,
            prompt: index < 0 ? browseDraft : history[index]
          })
        }
        return
      }
    }
    if (key !== 'Enter' || shiftKey || altKey) return
    event.preventDefault()
    if (ctrlKey || metaKey) {
      if (rootStatus === 'running' && ctrlKey !== metaKey) void sendNow()
    } else if (rootStatus === 'running' || rootStatus === 'queued') void enqueuePending()
    else void sendFollowUp()
  }

  const composerPlaceholder = rootStatus === 'running'
    ? immediateGate.ok ? '执行中也可输入追问…（Ctrl+Enter 停止并发送）' : '执行中也可输入追问…'
    : rootStatus === 'queued'
      ? '排队中也可预先输入追问…'
      : '继续对话，或用 @ 引用工作区文件…'
  const activeMenuId = skillOpen ? SKILL_MENU_LISTBOX_ID : fileMenu.open ? FILE_MENU_LISTBOX_ID : undefined

  return (
    <footer className={`wb-stage-compose chat-composer${rootStatus === 'running' ? ' is-running' : ''}`}>
      <div className="followup" ref={followupRef}>
        {skillOpen && (
          <SkillMenu
            items={menuItems}
            activeIndex={activeSkill}
            onHover={setSkillActive}
            onPickCommand={onPickCommand}
            onPickSkill={onPickSkill}
          />
        )}
        {fileMenu.open && (fileMenu.items.length > 0 ? (
          <WorkspaceFileMenu
            items={fileMenu.items}
            activeIndex={activeFile}
            onHover={fileMenu.setActive}
            onPick={onPickFile}
          />
        ) : (
          <div className="skill-menu file-menu">
            <div id={FILE_MENU_LISTBOX_ID} role="listbox" aria-label="文件引用候选" />
            <div className="skill-menu-head" role="status">{fileMenu.status}</div>
          </div>
        ))}
        {(rootPendingFollowUps.length > 0 || trayEditing) && (
          <PendingFollowUpTray
            taskId={rootId}
            items={rootPendingFollowUps}
            taskStatus={rootStatus}
            pausedReason={pausedReason}
            busy={busy}
            canImmediateSend={immediateGate.ok}
            immediateDisabledReason={immediateGate.reason}
            onSendNow={sendTrayItemNow}
            onUpdate={updateTrayItem}
            onRemove={removeTrayItem}
            onClearAll={clearTray}
            onEditingActive={onTrayEditingActive}
          />
        )}
        <div className={`followup-row${rootStatus === 'running' ? ' fx-running' : ''}`}>
          {policyApi && remotePolicyMode && <ComposerPredictionPolicy controls={predictionPolicy} mode={remotePolicyMode} pending={prediction.pending} />}
          <textarea
            ref={composerRef}
            rows={2}
            value={prompt}
            placeholder={composerPlaceholder}
            role="combobox"
            aria-label="追问内容"
            aria-describedby={prediction.suggestion ? `${helpId} ${predictionId}` : helpId}
            aria-haspopup="listbox"
            aria-autocomplete="list"
            aria-expanded={Boolean(activeMenuId)}
            aria-controls={activeMenuId}
            aria-activedescendant={skillOpen ? skillMenuOptionId(activeSkill) : activeFile >= 0 ? fileMenuOptionId(activeFile) : undefined}
            onChange={(event) => {
              const input = event.currentTarget
              setPrompt(input.value)
              promptHistory.exitBrowse()
              if (!composing.current) updatePickers(input.value, input.selectionStart)
            }}
            onCompositionStart={() => {
              composing.current = true
              setImeActive(true)
              const current = taskDraftSlot(rootId)
              // A reply can resolve before the IME produces its first input event.
              if (current.busy) setPrompt(current.prompt)
            }}
            onCompositionEnd={(event) => {
              composing.current = false
              setImeActive(false)
              updatePickers(event.currentTarget.value, event.currentTarget.selectionStart)
            }}
            onBlur={(event) => {
              composing.current = false
              setImeActive(false)
              if (!followupRef.current?.contains(event.relatedTarget)) closePickers()
            }}
            onWheel={(event) => {
              if (event.nativeEvent.defaultPrevented) {
                event.currentTarget.scrollTop += textareaWheelDelta(event.currentTarget, event.nativeEvent)
              }
            }}
            onKeyDown={onComposerKeyDown}
          />
          {prediction.suggestion && (
            <div id={predictionId} className="composer-prediction-suggestion" role="status">
              <small>{predictionSourceLabel(prediction.suggestion.source)}</small>
              <span>{prediction.suggestion.text}</span>
              <small><kbd>Tab</kbd> 采纳　<kbd>Esc</kbd> 忽略</small>
            </div>
          )}
          <div className="wb-compose-bar">
            <div className="chat-composer-tools" role="group" aria-label="输入工具">
              <button
                type="button"
                className="btn ghost"
                onClick={toggleFiles}
                disabled={!rootWorkdir.trim()}
                title={rootWorkdir.trim() ? '插入工作区文件引用' : '此任务未分配工作区，无法引用本地文件'}
                aria-haspopup="listbox"
                aria-expanded={fileMenu.open}
                aria-controls={fileMenu.open ? FILE_MENU_LISTBOX_ID : undefined}
              >
                <AtSign size={13} aria-hidden="true" /> 文件
              </button>
              <button
                type="button"
                className="btn ghost"
                onClick={toggleSkills}
                title="选择技能或命令"
                aria-haspopup="listbox"
                aria-expanded={skillOpen}
                aria-controls={skillOpen ? SKILL_MENU_LISTBOX_ID : undefined}
              >
                <Slash size={13} aria-hidden="true" /> 技能
              </button>
            </div>
            <div className="followup-actions" role="group" aria-label="上下文、分叉和发送">
              <ContextWindowTrigger
                contextUsage={rootContextUsage}
                cumulativeUsage={rootUsage}
                backend={rootBackend}
                status={rootStatus}
                hasSession={Boolean(rootSessionId)}
                hasHandoff={rootHasHandoff}
                compacting={compacting}
                onCompact={onCompactSession}
                onRelay={onRelayFromContext}
              />
              <button
                type="button"
                className="btn ghost"
                onClick={onOpenFork}
                title="从当前会话横向分叉出一个独立的新 Issue"
              >
                <GitFork size={13} aria-hidden="true" /> Fork
              </button>
              {rootStatus === 'running' || rootStatus === 'queued' ? (
                <>
                  {rootStatus === 'running' && (
                    <button
                      type="button"
                      className="btn followup-immediate"
                      disabled={busy || !prompt.trim() || !immediateGate.ok}
                      onClick={() => { void sendNow() }}
                      title={
                        busy
                          ? '操作进行中，请稍候'
                          : immediateGate.ok
                            ? '中断当前回合并立即发送输入框里的追问'
                            : immediateGate.reason
                      }
                    >
                      <Zap size={13} aria-hidden="true" />
                      <span>停止并发送</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn primary followup-send"
                    disabled={busy || !prompt.trim()}
                    onClick={() => { void enqueuePending() }}
                    title="加入待发送队列，当前回合完成后自动发出"
                  >
                    <Clock size={13} aria-hidden="true" />
                    <span>完成后发送</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy || !prompt.trim()}
                    onClick={() => { void sendFollowUp(true) }}
                    title="带上下文接力到新阶段任务"
                  >
                    接力下一阶段
                  </button>
                  <button
                    type="button"
                    className="btn primary followup-send"
                    disabled={busy || !prompt.trim()}
                    onClick={() => { void sendFollowUp(false) }}
                  >
                    <ArrowUp size={13} aria-hidden="true" />
                    <span>发送</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
        <div className="followup-hint" id={helpId}>
          {(rootStatus === 'running' || busy) && <span className="is-live">执行中</span>}
          {rootStatus === 'running' ? (
            <>
              <span><kbd>Enter</kbd> 完成后发送</span>
              {immediateGate.ok && <span className="wb-compose-running-tip"><kbd>Ctrl</kbd> / <kbd>⌘</kbd> + <kbd>Enter</kbd> 停止并发送</span>}
            </>
          ) : (
            <span><kbd>Enter</kbd> {rootStatus === 'queued' ? '加入待发送' : '发送'}</span>
          )}
          <span className="composer-newline-tip"><kbd>Shift</kbd> + <kbd>Enter</kbd> 换行</span>
          <div className="composer-workdir-bar" role="group" aria-label="当前工作区（实际发送目标）">
            <FolderOpen size={12} aria-hidden="true" />
            <span
              className={`composer-workdir-path mono${rootWorkdir.trim() ? '' : ' is-empty'}`}
              title={rootWorkdir.trim() || '此任务未分配工作区，无法引用或复制路径'}
              tabIndex={rootWorkdir.trim() ? 0 : undefined}
              onKeyDown={(event) => {
                if (event.key === 'Enter') copyWorkdir()
              }}
            >
              {rootWorkdir.trim() || '未分配工作区'}
            </span>
            <button
              type="button"
              className="composer-workdir-copy"
              disabled={!rootWorkdir.trim()}
              aria-label={workdirCopied ? '已复制工作区路径' : '复制工作区路径'}
              title={rootWorkdir.trim() ? '复制工作区路径' : '此任务未分配工作区'}
              onClick={copyWorkdir}
            >
              {workdirCopied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
              {workdirCopied && <span role="status">已复制</span>}
            </button>
          </div>
        </div>
      </div>
    </footer>
  )
}
