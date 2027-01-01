import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowLeft, ArrowRight, Check, Moon, Sun } from 'lucide-react'
import { ONBOARDING_STEPS, type OnboardingState, type OnboardingStepId } from '../../../shared/onboarding'
import type { AppSettings, RuntimeSnapshot } from '../../../shared/types'
import { bridge, runtimeSnapshot, type AgentInfo } from '../api'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import { isComposingKey, ui } from '../ui/interaction-center'
import { interactionLayers } from '../ui/interaction-layer'
import { onlineLeaders, stepLabels } from './onboarding/model'
import type { FirstIssue, FirstIssueDraft } from './onboarding/steps'
import { Appearance } from './onboarding/Appearance'
import { Engines } from './onboarding/Engines'
import { Launchpad } from './onboarding/Launchpad'
import { Beacon, Welcome } from './onboarding/Welcome'
import { Workflow } from './onboarding/Workflow'

interface Props {
  settings: AppSettings
  initialStep: OnboardingStepId
  workspaceDir: string
  recentWorkspaces: string[]
  onSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>
  onClose: (issue?: FirstIssue) => void
}

function useEngines() {
  const [refresh, setRefresh] = useState(0)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [snapshots, setSnapshots] = useState<RuntimeSnapshot[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    setLoading(true)
    setError(null)
    Promise.all([bridge.agents.list(), runtimeSnapshot({ force: refresh > 0 })])
      .then(([list, results]) => {
        if (!active) return
        setAgents(list)
        setSnapshots(results)
      })
      .catch((cause) => {
        if (!active) return
        setSnapshots([])
        setError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [refresh])
  return { agents, snapshots, loading, error, onRefresh: () => setRefresh((n) => n + 1) }
}

export function OnboardingStage({ settings, initialStep, workspaceDir, recentWorkspaces, onSettings, onClose }: Props) {
  const [id, setId] = useState(initialStep)
  const [done, setDone] = useState(settings.onboarding?.completedSteps ?? [])
  const [selected, setSelected] = useState(settings.onboarding?.preferredLeaderId)
  const [draft, setDraft] = useState<FirstIssueDraft>({ mode: 'task', prompt: '', completion: '', workdir: workspaceDir })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const engines = useEngines()
  const candidates = onlineLeaders(engines.agents, engines.snapshots)
  const leader = engines.loading ? undefined : candidates.find((agent) => agent.id === selected) ?? candidates[0]
  const index = ONBOARDING_STEPS.indexOf(id)
  const last = id === 'launchpad'
  const primary = useRef<HTMLButtonElement>(null)
  const closing = useRef(false)
  const layer = useInteractionLayer<HTMLDivElement>({
    open: true, kind: 'modal', name: 'onboarding', trap: true, initialFocusRef: primary,
    onClose: () => void finish('skip')
  })

  const go = (step: OnboardingStepId) => {
    if (saving || step === id) return
    setId(step)
    primary.current?.focus()
  }
  const finish = async (action: 'skip' | 'board' | 'create' | 'runtime' | 'agents') => {
    if (closing.current) return
    if (action === 'create' && !leader) return
    closing.current = true
    setSaving(true)
    const old = settings.onboarding
    const completed = action === 'board' || action === 'create' || old?.status === 'completed'
    const progress: OnboardingState = {
      version: 1, status: completed ? 'completed' : 'skipped',
      completedSteps: done, checklistDismissed: old?.checklistDismissed ?? false,
      preferredLeaderId: (id === 'engines' || last || done.includes('engines')) && leader ? leader.id : old?.preferredLeaderId,
      completedAt: completed ? old?.completedAt ?? Date.now() : undefined
    }
    try {
      await onSettings({ onboarding: progress })
    } catch (cause) {
      if (action !== 'skip') {
        setError('未能保存引导进度，请重试或跳过。')
        closing.current = false
        setSaving(false)
        return
      }
      ui.toast.warn('引导进度未保存，下次启动可能再次打开。')
    }
    onClose(action === 'create' && leader ? { ...draft, agentId: leader.id } : undefined)
    if (action === 'runtime') ui.openSettings('runtime')
    if (action === 'agents') ui.navigate('agents')
    if (action === 'board') ui.navigate('board')
  }
  const next = () => {
    if (saving) return
    if (!last) {
      if (id !== 'engines' || leader) setDone((steps) => steps.includes(id) ? steps : [...steps, id])
      go(ONBOARDING_STEPS[index + 1])
    } else if (!leader) go('engines')
    else if (!draft.prompt.trim()) layer.current?.querySelector<HTMLTextAreaElement>('.ob-cockpit-prompt')?.focus()
    else if (draft.mode === 'goal' && !draft.completion.trim()) layer.current?.querySelector<HTMLTextAreaElement>('.ob-cockpit-goal textarea')?.focus()
    else void finish('create')
  }
  const keys = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isComposingKey(event.nativeEvent) || event.ctrlKey || event.metaKey || event.altKey ||
      interactionLayers.topName() !== 'onboarding' || (event.target as HTMLElement).closest('input,textarea,select,[contenteditable=true],[role=radiogroup],[role=tablist]')) return
    if (event.key === 'ArrowLeft' && index > 0) go(ONBOARDING_STEPS[index - 1])
    else if (event.key === 'ArrowRight' && !last) next()
    else return
    event.preventDefault()
  }
  const change = (patch: Partial<AppSettings>) => {
    setError('')
    void onSettings(patch).catch(() => setError('外观保存失败，请重试。'))
  }
  const workspaceList = [...new Set([draft.workdir, workspaceDir, ...recentWorkspaces].filter(Boolean))]
  const count = engines.loading || engines.error ? null : engines.snapshots.filter((s) => s.health === 'online').length
  const isLight = settings.theme === 'light' || (settings.theme === 'system' && window.matchMedia('(prefers-color-scheme: light)').matches)
  const hint = last && !draft.prompt.trim() ? '先填写描述或选择模板'
    : last && draft.mode === 'goal' && !draft.completion.trim() ? '填写目标完成条件'
    : last ? '下一步可编辑并确认，不会自动执行' : '可随时从命令面板重开'
  return (
    <div ref={layer} className="ob-backdrop" role="dialog" aria-modal="true" aria-label="AgentDeck 新手引导" onKeyDown={keys}>
      <header className="ob-chrome-top">
        <div className="ob-brand-group"><span className="ob-brand-mark"><Beacon size={22} /></span>AgentDeck <span className="ob-brand-tag">SETUP</span></div>
        <nav className="ob-stepper" aria-label="引导步骤">
          {ONBOARDING_STEPS.map((step, i) => (
            <button key={step} type="button" aria-current={step === id ? 'step' : undefined}
              className={step === id ? 'is-active' : done.includes(step) ? 'is-done' : ''} onClick={() => go(step)}>
              <span>{done.includes(step) ? <Check size={12} /> : '0' + (i + 1)}</span>{stepLabels[step]}
            </button>
          ))}
        </nav>
        <div className="ob-chrome-actions">
          <button type="button" className="icon-btn" aria-label="切换深浅主题" onClick={() => change({ theme: isLight ? 'dark' : 'light' })}>
            {isLight ? <Moon size={15} /> : <Sun size={15} />}
          </button>
          <button type="button" className="btn ghost sm" onClick={() => void finish('skip')}>跳过引导 <kbd>Esc</kbd></button>
        </div>
      </header>
      <div className="ob-center-wrap">
        <div className="ob-monolith">
          <div key={id} className={'ob-chamber-grid ob-step-' + id}>
            {id === 'welcome' && <Welcome onlineCount={count} />}
            {id === 'atmosphere' && <Appearance settings={settings} onChange={change} />}
            {id === 'workflow' && <Workflow />}
            {id === 'engines' && <Engines {...engines} candidates={candidates} leader={leader} onSelect={setSelected} onConfigure={(target) => void finish(target)} />}
            {last && <Launchpad draft={draft} onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
              recentWorkspaces={workspaceList} leader={leader} onChooseLeader={() => go('engines')} />}
          </div>
          <footer className="ob-action-dock">
            <div className="ob-dock-status" aria-live="polite">
              <span className="ob-dock-dot" />{index + 1} / 5 · {stepLabels[id]}
              <span className="ob-dock-summary">{error || (leader ? '领队 · ' + leader.name : '尚未选择领队')}</span>
            </div>
            <div className="ob-dock-actions">
              {last && <button type="button" className="btn ghost" onClick={() => void finish('board')}>先进入看板</button>}
              <button type="button" className="btn ghost" onClick={() => go(ONBOARDING_STEPS[index - 1])} disabled={!index || saving}><ArrowLeft size={14} />上一步</button>
              <button ref={primary} type="button" className="btn primary" disabled={saving} onClick={next}>
                {last ? leader ? '去确认首单' : '选择领队' : index ? '下一步' : '开始设置'}<ArrowRight size={14} />
              </button>
            </div>
          </footer>
        </div>
      </div>
      <p className="ob-key-hint"><kbd>←</kbd> <kbd>→</kbd> 切换步骤 · <kbd>Esc</kbd> 跳过 · {hint}</p>
    </div>
  )
}
