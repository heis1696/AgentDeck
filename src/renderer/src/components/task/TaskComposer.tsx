import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { GitFork, Send } from 'lucide-react'
import type { Task } from '../../../../shared/types'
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

export interface TaskComposerProps {
  rootId: string
  rootWorkdir: string
  rootStatus: Task['status']
  rootAgentId?: string
  rootThinking: Task['thinking']
  agents: AgentInfo[]
  skills: SkillMeta[]
  onSentFollowUp: () => void
  onRefreshEvents: () => Promise<unknown> | void
  onOpenGoalCreate: () => void
  onOpenMeeting: () => void
  onOpenFork: () => void
}

export const TaskComposer = memo(function TaskComposer({
  rootId,
  rootWorkdir,
  rootStatus,
  rootAgentId,
  rootThinking,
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

  useLayoutEffect(() => {
    const el = composerRef.current
    if (!el) return
    const scrollTop = el.scrollTop
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`
    el.scrollTop = scrollTop
  }, [prompt, rootId])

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
        if (relay) ui.toast.success('已发起下一阶段接力')
        void onRefreshEvents()
      } else {
        ui.toast.error(`发送失败：${res.error ?? '未知错误'}`)
      }
    } finally {
      setBusy(false)
    }
  }, [agents, busy, fileMenu, onRefreshEvents, onSentFollowUp, prompt, promptHistory, rootAgentId, rootId, rootStatus, rootThinking, rootWorkdir, setBusy, setPrompt, skills])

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
      void sendFollowUp(false)
    }
  }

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
        <div className="followup-row">
          <textarea
            ref={composerRef}
            rows={2}
            value={prompt}
            placeholder="继续追问领队…（Enter 发送 · Shift+Enter 换行 · / 调用技能或命令 · @ 引用文件）"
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
                <span className="is-live">执行中</span>
              ) : (
                <span>
                  <kbd>Enter</kbd> 发送 · <kbd>Shift+Enter</kbd> 换行 · <kbd>/</kbd> 技能 · <kbd>@</kbd> 文件
                </span>
              )}
            </div>
            <div className="followup-actions">
              <button
                type="button"
                className="btn ghost"
                onClick={onOpenFork}
                title="从当前会话横向分叉出一个独立的新 Issue"
              >
                <GitFork size={13} aria-hidden="true" /> Fork
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy || !prompt.trim() || rootStatus === 'running'}
                onClick={() => { void sendFollowUp(true) }}
                title="带上下文接力到新阶段任务"
              >
                接力下一阶段
              </button>
              <button
                type="button"
                className="btn primary followup-send"
                disabled={busy || !prompt.trim() || rootStatus === 'running'}
                onClick={() => { void sendFollowUp(false) }}
              >
                <Send size={13} aria-hidden="true" />
                <span>发送</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </footer>
  )
})
