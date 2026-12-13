import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Clock, GitFork, Send, Zap } from 'lucide-react'
import type { PendingFollowUp, Task, TaskContextUsage, TaskUsage } from '../../../../shared/types'
import type { AgentInfo } from '../../../../shared/contracts'
import type { SkillMeta } from '../../../../shared/skills'
import { bridge } from '../../api'
import { taskService } from '../../task-service'
import { isComposingKey, ui } from '../../ui/interaction-center'
import { shouldPromptTriage } from '../../ui/triage-flow'
import { textareaWheelDelta } from '../../ui/textareaScroll'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { useFileReferenceMenu } from '../../hooks/useFileReferenceMenu'
import { usePromptHistory } from '../../hooks/usePromptHistory'
import { useTextareaAutosize } from '../../hooks/useTextareaAutosize'
import { taskDraftSlot, useTaskDraftField } from '../../hooks/taskDrafts'
import { FILE_MENU_LISTBOX_ID, WorkspaceFileMenu, fileMenuOptionId } from '../WorkspaceFileMenu'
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

export interface TaskComposerProps {
  rootId: string
  rootWorkdir: string
  rootStatus: Task['status']
  rootAgentId?: string
  rootThinking: Task['thinking']
  /** 根任务执行后端：dsh 不支持打断后立即续聊（立即发送门禁用） */
  rootBackend?: string
  /** 根任务会话 id：未初始化前不允许立即发送 */
  rootSessionId?: string
  /** 根任务待发送队列（任务隔离的数据面，入队/编辑/移除走 taskService） */
  rootPendingFollowUps: readonly PendingFollowUp[]
  rootHasPendingQuestion: boolean
  rootHasHandoff: boolean
  /** 根任务活跃会话上下文窗口快照（可选：缺省时胶囊显示「等待采样」柔和态） */
  rootContextUsage?: TaskContextUsage
  /** 根任务全会话累计用量（可选：仅用于详单里「会话累计消耗」参考项） */
  rootUsage?: TaskUsage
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

export const TaskComposer = memo(function TaskComposer({
  rootId,
  rootWorkdir,
  rootStatus,
  rootAgentId,
  rootThinking,
  rootBackend,
  rootSessionId,
  rootPendingFollowUps,
  rootHasPendingQuestion,
  rootHasHandoff,
  rootContextUsage,
  rootUsage,
  compacting = false,
  onCompactSession,
  onRelayFromContext,
  agents,
  skills,
  onSentFollowUp,
  onRefreshEvents,
  onOpenGoalCreate,
  onOpenMeeting,
  onOpenFork
}: TaskComposerProps) {
  const [prompt, setPrompt] = useTaskDraftField(rootId, 'prompt')
  const [busy, setBusy] = useTaskDraftField(rootId, 'busy')
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const followupRef = useRef<HTMLDivElement>(null)
  const promptHistory = usePromptHistory(rootId)
  const fileMenu = useFileReferenceMenu({ workdir: rootWorkdir, textareaRef: composerRef, containerRef: followupRef })

  const [skillAllowed, setSkillAllowed] = useState(false)
  const slashMatch = skillAllowed && prompt.startsWith('/') && !prompt.includes('\n') && !/\s/.test(prompt.slice(1))
  const slashQuery = slashMatch ? prompt.slice(1) : ''
  const menuItems = useMemo(
    () => (slashMatch ? buildMenuItems(skills, slashQuery, true) : []),
    [skills, slashMatch, slashQuery]
  )
  const skillOpen = slashMatch && menuItems.length > 0
  const [skillActive, setSkillActive] = useState(0)
  useEffect(() => { setSkillActive(0) }, [slashQuery])
  useEffect(() => { setSkillAllowed(false) }, [rootId])
  useInteractionLayer<HTMLDivElement>({
    open: skillOpen,
    onClose: () => { setSkillAllowed(false); setPrompt('') },
    kind: 'popover',
    name: 'skill-menu',
    closeOnOutside: true,
    autoFocus: false,
    restoreFocus: false,
    layerRef: followupRef
  })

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

  const sendFollowUp = useCallback(async (relay = false) => {
    const raw = prompt.trim()
    if (!raw || busy || rootStatus === 'running') return
    const submittedRevision = taskDraftSlot(rootId).promptRevision
    const parsed = parseSkillDirective(raw, skills)
    const content = parsed ? wrapSkillDirective(parsed.skill, parsed.rest) : raw
    const agent = agents.find((a) => a.id === rootAgentId) ?? null
    setBusy(true)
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
        if (outcome.action !== 'proceed') {
          setBusy(false)
          return
        }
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
        promptHistory.push(raw)
        if (taskDraftSlot(rootId).promptRevision === submittedRevision) {
          setPrompt('')
          promptHistory.exitBrowse()
        }
        fileMenu.clear()
        onSentFollowUp()
        if (relay) ui.toast.info('已发起接力请求，交接简报生成后将创建或启动下一阶段')
        void onRefreshEvents()
      } else {
        ui.toast.error(`发送失败：${res.error ?? '未知错误'}`)
      }
    } finally {
      setBusy(false)
    }
  }, [agents, busy, fileMenu, onRefreshEvents, onSentFollowUp, prompt, promptHistory, rootAgentId, rootId, rootStatus, rootThinking, rootWorkdir, setBusy, setPrompt, skills])

  // 立即发送门禁：排队中不可打断；运行中 dsh 不支持打断续聊、会话未就绪也不允许；终态托盘暂停条目可手动直发
  const immediateGate = useMemo<{ ok: boolean; reason: string }>(() => {
    if (rootStatus === 'queued') return { ok: false, reason: '任务尚未开始执行，请先加入待发送队列' }
    if (rootStatus === 'running') {
      if (rootBackend === 'dsh') return { ok: false, reason: 'DeepSeek Harness 不支持打断后立即续聊，请加入待发送等待本轮完成' }
      if (!rootSessionId) return { ok: false, reason: '当前会话初始化中，请稍候或先加入待发送' }
    }
    return { ok: true, reason: '' }
  }, [rootBackend, rootSessionId, rootStatus])

  // 自动发送暂停原因：运行/排队中只在等用户选项时暂停；终态一律暂停保留（done 一般已被自动发送清空，兜底提示）
  const pausedReason = useMemo(() => {
    if (rootStatus === 'running' || rootStatus === 'queued') {
      return rootHasPendingQuestion ? '等待选项确认，待发送已暂停' : null
    }
    if (rootHasHandoff) return '已交接下一阶段，待发送已暂停'
    if (rootStatus === 'failed' || rootStatus === 'cancelled') return '任务未正常完成，待发送已暂停，可手动立即发送'
    return '任务已完成，待发送已暂停，可手动补发'
  }, [rootHasHandoff, rootHasPendingQuestion, rootStatus])

  /** 运行/排队中：完成后发送（加入待发送队列，完成后由主进程按 FIFO 自动发出） */
  const enqueuePending = useCallback(async () => {
    const raw = prompt.trim()
    if (!raw || busy) return
    const submittedRevision = taskDraftSlot(rootId).promptRevision
    const content = resolveComposerContent(raw, skills)
    setBusy(true)
    try {
      const res = await taskService.enqueueFollowUp(rootId, { content })
      if (res.ok) {
        promptHistory.push(raw)
        if (taskDraftSlot(rootId).promptRevision === submittedRevision) {
          setPrompt('')
          promptHistory.exitBrowse()
          fileMenu.clear()
        }
        // 提交瞬间任务恰好已可续聊：主进程直接发起追问而非排队
        if (res.dispatched) {
          onSentFollowUp()
          void onRefreshEvents()
        }
      } else {
        ui.toast.error(`加入待发送失败：${res.error ?? '未知错误'}`)
      }
    } finally {
      setBusy(false)
    }
  }, [busy, fileMenu, onRefreshEvents, onSentFollowUp, prompt, promptHistory, rootId, setBusy, setPrompt, skills])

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
  const sendNow = useCallback(async () => {
    const raw = prompt.trim()
    if (!raw || busy || !immediateGate.ok) return
    const submittedRevision = taskDraftSlot(rootId).promptRevision
    const content = resolveComposerContent(raw, skills)
    setBusy(true)
    try {
      const triage = rootStatus === 'running' ? null : await triageForImmediate(content)
      if (triage === 'cancel') return
      const res = await taskService.sendFollowUpNow(rootId, { content, ...triage })
      if (res.ok) {
        promptHistory.push(raw)
        if (taskDraftSlot(rootId).promptRevision === submittedRevision) {
          setPrompt('')
          promptHistory.exitBrowse()
          fileMenu.clear()
        }
        onSentFollowUp()
        if (res.interrupted) ui.toast.success('已中断当前回合，正在发送新追问')
        void onRefreshEvents()
      } else {
        ui.toast.error(`立即发送失败：${res.error ?? '未知错误'}`)
      }
    } finally {
      setBusy(false)
    }
  }, [busy, fileMenu, immediateGate.ok, onRefreshEvents, onSentFollowUp, prompt, promptHistory, rootId, rootStatus, setBusy, setPrompt, skills, triageForImmediate])

  /** 托盘单条立即发送（含终态暂停条目的手动补发） */
  const sendTrayItemNow = useCallback(async (itemId: string) => {
    if (busy) return
    setBusy(true)
    try {
      const res = await taskService.sendFollowUpNow(rootId, { itemId })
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
  }, [busy, rootId, onRefreshEvents, onSentFollowUp, setBusy])

  const updateTrayItem = useCallback(async (itemId: string, content: string) => {
    const res = await taskService.updatePendingFollowUp(rootId, itemId, content)
    if (!res.ok) ui.toast.error(`修改失败：${res.error ?? '未知错误'}`)
    return res.ok
  }, [rootId])

  const removeTrayItem = useCallback(async (itemId: string) => {
    const res = await taskService.removePendingFollowUp(rootId, itemId)
    if (!res.ok) ui.toast.error(`移除失败：${res.error ?? '未知错误'}`)
  }, [rootId])

  const clearTray = useCallback(async () => {
    const res = await taskService.removePendingFollowUp(rootId)
    if (!res.ok) ui.toast.error(`清空失败：${res.error ?? '未知错误'}`)
  }, [rootId])

  const onPickCommand = useCallback((key: LocalCommandKey) => {
    setSkillAllowed(false)
    setPrompt('')
    if (key === 'goal') onOpenGoalCreate()
    else if (key === 'meeting') onOpenMeeting()
  }, [onOpenGoalCreate, onOpenMeeting, setPrompt])

  const onPickSkill = useCallback((skill: SkillMeta) => {
    setSkillAllowed(false)
    setPrompt(`/${skill.name} `)
    requestAnimationFrame(() => composerRef.current?.focus())
  }, [setPrompt])

  const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingKey(event.nativeEvent)) return
    if (skillOpen) {
      if (event.key === 'ArrowDown') { event.preventDefault(); setSkillActive((i) => Math.min(menuItems.length - 1, i + 1)); return }
      if (event.key === 'ArrowUp') { event.preventDefault(); setSkillActive((i) => Math.max(0, i - 1)); return }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const picked = menuItems[Math.min(skillActive, menuItems.length - 1)]
        if (picked?.kind === 'command') onPickCommand(picked.key)
        else if (picked?.kind === 'skill') onPickSkill(picked.skill)
        return
      }
      if (event.key === 'Escape') { event.preventDefault(); setSkillAllowed(false); setPrompt(''); return }
    }
    if (fileMenu.handleKeyDown(event, prompt, (next) => {
      setPrompt(next.value)
      requestAnimationFrame(() => {
        const el = composerRef.current
        if (el) { el.focus(); el.setSelectionRange(next.caret, next.caret) }
      })
    })) return

    if (event.key === 'ArrowUp' && (event.currentTarget.selectionStart ?? 0) === 0 && !prompt.includes('\n')) {
      const prevVal = promptHistory.navigate(-1)
      if (prevVal !== null) { event.preventDefault(); setPrompt(prevVal) }
      return
    }
    if (event.key === 'ArrowDown' && promptHistory.index >= 0 && !prompt.includes('\n')) {
      const nextVal = promptHistory.navigate(1)
      if (nextVal !== null) { event.preventDefault(); setPrompt(nextVal) }
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (rootStatus === 'running') {
        // 安全默认：Enter 只入待发送队列，避免误打断；Ctrl/Cmd+Enter 才立即发送
        if (event.ctrlKey || event.metaKey) void sendNow()
        else void enqueuePending()
      } else if (rootStatus === 'queued') {
        void enqueuePending()
      } else {
        void sendFollowUp(false)
      }
    }
  }

  const composerPlaceholder = rootStatus === 'running'
    ? '执行中也可输入追问…（Enter 完成后发送 · Ctrl+Enter 立即发送 · Shift+Enter 换行 · / 技能 · @ 文件）'
    : rootStatus === 'queued'
      ? '排队中也可预先输入追问…（Enter 加入待发送 · Shift+Enter 换行）'
      : '继续追问领队…（Enter 发送 · Shift+Enter 换行 · / 调用技能或命令 · @ 引用文件）'

  return (
    <footer className="wb-stage-compose">
      <div className="followup" ref={followupRef}>
        {skillOpen && (
          <SkillMenu
            items={menuItems}
            activeIndex={Math.min(skillActive, menuItems.length - 1)}
            onHover={setSkillActive}
            onPickCommand={onPickCommand}
            onPickSkill={onPickSkill}
          />
        )}
        {fileMenu.open && (
          <WorkspaceFileMenu
            items={fileMenu.items}
            activeIndex={fileMenu.active}
            onHover={fileMenu.setActive}
            onPick={(item) => {
              const res = fileMenu.pick(item, prompt)
              if (res) {
                setPrompt(res.value)
                requestAnimationFrame(() => {
                  const el = composerRef.current
                  if (el) { el.focus(); el.setSelectionRange(res.caret, res.caret) }
                })
              }
            }}
          />
        )}
        {rootPendingFollowUps.length > 0 && (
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
          />
        )}
        <div className="followup-row">
          <textarea
            ref={composerRef}
            rows={2}
            value={prompt}
            placeholder={composerPlaceholder}
            role="combobox"
            aria-haspopup="listbox"
            aria-autocomplete="list"
            aria-expanded={skillOpen || fileMenu.open}
            aria-controls={skillOpen ? SKILL_MENU_LISTBOX_ID : fileMenu.open ? FILE_MENU_LISTBOX_ID : undefined}
            aria-activedescendant={
              skillOpen
                ? skillMenuOptionId(Math.min(skillActive, menuItems.length - 1))
                : fileMenu.open && fileMenu.items.length
                  ? fileMenuOptionId(Math.min(fileMenu.active, fileMenu.items.length - 1))
                  : undefined
            }
            onChange={(e) => {
              const val = e.target.value
              setSkillAllowed(val.startsWith('/'))
              setPrompt(val)
              promptHistory.exitBrowse()
              fileMenu.onTextChange(val, e.target.selectionStart ?? val.length)
            }}
            onWheel={(event) => {
              if (event.nativeEvent.defaultPrevented) {
                event.currentTarget.scrollTop += textareaWheelDelta(event.currentTarget, event.nativeEvent)
              }
            }}
            onKeyDown={onComposerKeyDown}
          />
          <div className="wb-compose-bar">
            <div className="followup-hint">
              {rootStatus === 'running' || busy ? (
                <>
                  <span className="is-live">执行中</span>
                  {/* 烟测断言 .is-live 文本必须精确为「执行中」：快捷键提示放兄弟节点，且只在真运行中显示 */}
                  {rootStatus === 'running' && (
                    <span className="wb-compose-running-tip">
                      <kbd>Enter</kbd> 完成后发送 · <kbd>Ctrl+Enter</kbd> 立即发送
                    </span>
                  )}
                </>
              ) : rootStatus === 'queued' ? (
                <span>
                  <kbd>Enter</kbd> 加入待发送 · <kbd>Shift+Enter</kbd> 换行
                </span>
              ) : (
                <span>
                  <kbd>Enter</kbd> 发送 · <kbd>Shift+Enter</kbd> 换行 · <kbd>/</kbd> 技能 · <kbd>@</kbd> 文件
                </span>
              )}
            </div>
            <div className="followup-actions">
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
                      <span>立即发送</span>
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
                    <Send size={13} aria-hidden="true" />
                    <span>发送</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </footer>
  )
})
