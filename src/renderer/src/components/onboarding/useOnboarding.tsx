import { useCallback, useEffect, useRef, useState } from 'react'
import '../../polish/onboarding.css'
import { X } from 'lucide-react'
import type { OnboardingState, OnboardingStepId } from '../../../../shared/onboarding'
import type { AppSettings } from '../../../../shared/types'
import { ui } from '../../ui/interaction-center'
import { interactionLayers } from '../../ui/interaction-layer'
import { clearMeetingDraft, emptyMeetingDraft, writeMeetingDraft } from '../meeting/meetingCreateDraft'
import { stepLabels } from './model'
import type { FirstIssue } from './steps'

interface Gate {
  settings: AppSettings | null
  update: (patch: Partial<AppSettings>) => Promise<AppSettings>
  ready: boolean
  empty: boolean
  quickCreateOpen: boolean
  chooseWorkspace: (dir: string) => void
}

export function useOnboarding({ settings, update, ready, empty, quickCreateOpen, chooseWorkspace }: Gate) {
  const [step, setStep] = useState<OnboardingStepId | null>(null)
  const [issue, setIssue] = useState<FirstIssue>()
  const checked = useRef(false)
  const progress = settings?.onboarding
  const open = useCallback((start: OnboardingStepId = 'welcome') => {
    checked.current = true
    setStep(start)
  }, [])
  useEffect(() => {
    if (!quickCreateOpen) {
      clearMeetingDraft('onboarding')
      setIssue(undefined)
    }
  }, [quickCreateOpen])
  // 快捷新建订阅的是外部 store。先提交首单参数，再通知它挂载，避免读到普通草稿。
  useEffect(() => {
    if (issue) ui.quickCreate.open()
  }, [issue])

  // 进入确认页仍可取消，只有目录中真正出现记录才算首单完成。
  useEffect(() => {
    if (!ready || empty || !progress || progress.status === 'pending' || progress.completedSteps?.includes('launchpad')) return
    void update({ onboarding: {
      ...progress, status: 'completed', completedAt: progress.completedAt ?? Date.now(),
      completedSteps: [...(progress.completedSteps ?? []), 'launchpad'], checklistDismissed: true
    } }).catch(() => ui.toast.warn('未能保存首单进度'))
  }, [ready, empty, progress, update])

  useEffect(() => {
    if (checked.current || !ready || progress?.status !== 'pending') return
    const check = () => {
      if (checked.current) return
      checked.current = true
      if (!empty) {
        void update({ onboarding: { version: 1, status: 'completed', completedSteps: ['launchpad'], checklistDismissed: true } })
          .catch(() => ui.toast.warn('无法保存引导状态'))
      } else if (!interactionLayers.topModal() && ui.getState().view === 'board') {
        open()
      }
    }
    if (!document.getElementById('splash')) check()
    else {
      window.addEventListener('agentdeck:splash-closed', check, { once: true })
      return () => window.removeEventListener('agentdeck:splash-closed', check)
    }
  }, [progress, ready, empty, update, open])

  const close = (first?: FirstIssue) => {
    setStep(null)
    if (!first) return
    if (first.mode === 'meeting') writeMeetingDraft('onboarding', { ...emptyMeetingDraft(), idea: first.prompt })
    setIssue(first)
    chooseWorkspace(first.workdir)
  }
  const header = ready && empty && settings && (
    <button type="button" className="btn ghost sm" onClick={() => open()}>新手引导</button>
  )
  const checklist = ready && empty && progress && progress.status !== 'pending' && !progress.checklistDismissed && (
    <Checklist progress={progress} open={open} dismiss={() => {
      void update({ onboarding: { ...progress, checklistDismissed: true } }).catch(() => ui.toast.warn('未能收起上手进度'))
    }} />
  )
  // 分诊期间若用户另开了输入框或切换了页面，不抢回当前焦点。
  const { composerTick, view } = ui.getState()
  const restoreAfterTriage = (draft: FirstIssue) => {
    const current = ui.getState()
    if (current.composerTick === composerTick && current.view === view && !interactionLayers.topModal()) {
      setIssue(draft)
    }
  }
  return { step, issue: issue && { ...issue, restoreAfterTriage }, open, close, header, checklist }
}

const milestones = ['atmosphere', 'workflow', 'engines', 'launchpad'] as const
function Checklist({ progress, open, dismiss }: {
  progress: OnboardingState
  open: (step: OnboardingStepId) => void
  dismiss: () => void
}) {
  const pending = milestones.filter((id) => !progress.completedSteps?.includes(id))
  if (!pending.length) return null
  return (
    <section className="ob-checklist" aria-label="新手上手进度">
      <strong>上手进度 {milestones.length - pending.length}/4</strong>
      <progress max={4} value={milestones.length - pending.length} aria-label="已完成步骤" />
      {milestones.map((id) => (
        <button className="btn ghost sm" key={id} onClick={() => open(id)}>
          {pending.includes(id) ? '' : '✓ '}{stepLabels[id]}
        </button>
      ))}
      <button className="btn sm" onClick={() => open(pending[0])}>继续引导</button>
      <button className="icon-btn" aria-label="收起上手进度" onClick={dismiss}><X size={14} /></button>
    </section>
  )
}
