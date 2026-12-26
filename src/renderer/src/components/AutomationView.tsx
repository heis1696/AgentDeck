import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlarmClock, ArrowRight, ChevronDown, ExternalLink, FolderOpen, History, LoaderCircle, Plus, RefreshCw } from 'lucide-react'
import { bridge, type AgentInfo } from '../api'
import type {
  Automation,
  AutomationDryRunResult,
  AutomationKind,
  AutomationOutputMode,
  AutomationRunRecord,
  PatrolSchedule
} from '../../../shared/types'
import { ui } from '../ui/interaction-center'
import { PageHeader } from '../ui/PageHeader'
import { EmptyState } from '../ui/EmptyState'
import {
  ACTIVE_WORKSPACE_TOKEN,
  BUILTIN_PLAYBOOKS,
  builtinToPlaybookItem,
  collectWorkspaceOptions,
  formatShortClock,
  isPlaybook,
  outputModeFromSelectValue,
  outputPairFromMode,
  runStatusMeta,
  selectValueFromOutput,
  toPlaybookItem,
  type PatrolTemplatePreset,
  type PlaybookItem
} from './automation/automationModel'
import { RunStatusIcon } from './automation/automationIcons'
import { InlinePopover, type PopoverSpec } from './automation/InlinePopover'
import { PlaybookLaunchpad, type PlaybookLaunchOverrides } from './automation/PlaybookLaunchpad'
import { PatrolPipeline } from './automation/PatrolPipeline'
import { AutomationDialog, DEFAULT_FORM_DRAFT, type AutomationFormDraft } from './automation/AutomationDialog'
import { AutomationDrawers, type AutomationDrawerKind } from './automation/AutomationDrawers'

const describe = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

function pickDefaultExpandedPatrol(patrols: Automation[]): string | null {
  if (patrols.length === 0) return null
  const running = patrols.find((p) => p.enabled && p.lastStatus === 'running')
  if (running) return running.id
  const attention = patrols.find((p) => p.enabled && (p.lastStatus === 'alert' || p.lastStatus === 'failed'))
  if (attention) return attention.id
  const enabled = patrols.find((p) => p.enabled)
  if (enabled) return enabled.id
  return patrols[0].id
}

/**
 * 自动化（Automation Deck v2）：工程剧本启动台 + 智能值班 5 节点真实管线 + 运行历史抽屉。
 *
 * 可靠性契约：
 * - 四态分离（加载中 / 首探失败 / 空列表 / 陈旧快照保留 + 重试）
 * - 表单会话号 `formSeqRef` 隔离在途创建/保存，关闭或重开时迟到结果绝不越界
 * - 失败原样保留草稿并就地提示 `[data-automation-create-error]`
 * - 行内操作并发闸门 `pendingRef` + 删除先 `ui.confirm`（取消不触碰 IPC）
 */
export function AutomationView(props: {
  workspaceDir?: string
  recentWorkspaces?: string[]
  onOpenTask?: (id: string) => void
} = {}) {
  const [items, setItems] = useState<Automation[]>([])
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [allRuns, setAllRuns] = useState<AutomationRunRecord[]>([])
  const [runsByPatrol, setRunsByPatrol] = useState<Record<string, AutomationRunRecord[]>>({})
  const [runsLoading, setRunsLoading] = useState(false)

  const [workspaceOverride, setWorkspaceOverride] = useState<string | null>(null)
  const prevPropWorkspaceRef = useRef(props.workspaceDir)
  useEffect(() => {
    if (prevPropWorkspaceRef.current !== props.workspaceDir) {
      prevPropWorkspaceRef.current = props.workspaceDir
      setWorkspaceOverride(null)
    }
  }, [props.workspaceDir])
  const activeWorkspace = workspaceOverride !== null ? workspaceOverride : (props.workspaceDir ?? '')

  const [activePlaybookId, setActivePlaybookId] = useState<string>(BUILTIN_PLAYBOOKS[0].id)
  const [overridesByPlaybook, setOverridesByPlaybook] = useState<Record<string, PlaybookLaunchOverrides>>({})
  const [launchingPlaybook, setLaunchingPlaybook] = useState(false)
  const [savingBuiltin, setSavingBuiltin] = useState(false)

  const [expandedPatrolId, setExpandedPatrolId] = useState<string | null>(null)
  const [replayRunIdByPatrol, setReplayRunIdByPatrol] = useState<Record<string, string | null>>({})
  const [dryRunByPatrol, setDryRunByPatrol] = useState<Record<string, AutomationDryRunResult | null>>({})

  const [drawer, setDrawer] = useState<AutomationDrawerKind>(null)
  const [popover, setPopover] = useState<PopoverSpec | null>(null)

  const [formOpen, setFormOpen] = useState(false)
  const [draft, setDraft] = useState<AutomationFormDraft>(() => ({ ...DEFAULT_FORM_DRAFT }))
  const [creating, setCreating] = useState(false)
  const [creatingSession, setCreatingSession] = useState(0)
  const [createError, setCreateError] = useState<string | null>(null)
  const [pendingIds, setPendingIds] = useState<readonly string[]>([])

  const creatingRef = useRef(false)
  const launchingRef = useRef(false)
  const pendingRef = useRef(new Set<string>())
  /** 表单会话号：每次打开/关闭 +1，用来识别「迟到的成功/失败」属于哪一次表单 */
  const formSeqRef = useRef(0)
  const requestRef = useRef(0)
  const runsRequestRef = useRef(0)

  const refreshRuns = useCallback(async (focusPatrolId?: string) => {
    const runsFn = bridge.automations.runs
    if (typeof runsFn !== 'function') return
    const req = ++runsRequestRef.current
    setRunsLoading(true)
    try {
      const [globalRuns, patrolRuns] = await Promise.all([
        runsFn(undefined, 80),
        focusPatrolId ? runsFn(focusPatrolId, 30) : Promise.resolve(null)
      ])
      if (req !== runsRequestRef.current) return
      const normalized = Array.isArray(globalRuns) ? globalRuns : []
      setAllRuns(normalized)
      const grouped: Record<string, AutomationRunRecord[]> = {}
      for (const run of normalized) {
        if (!grouped[run.automationId]) grouped[run.automationId] = []
        grouped[run.automationId].push(run)
      }
      if (focusPatrolId && Array.isArray(patrolRuns)) {
        grouped[focusPatrolId] = patrolRuns
      }
      setRunsByPatrol(grouped)
    } catch {
      // 运行历史读取失败不阻塞主视图操作
    } finally {
      if (req === runsRequestRef.current) setRunsLoading(false)
    }
  }, [])

  const refresh = useCallback(async () => {
    const request = ++requestRef.current
    setLoading(true)
    try {
      const next = await bridge.automations.list()
      if (request !== requestRef.current) return
      setItems(next)
      setLoaded(true)
      setError(null)
      void refreshRuns()
    } catch (cause) {
      if (request === requestRef.current) setError(describe(cause))
    } finally {
      if (request === requestRef.current) setLoading(false)
    }
  }, [refreshRuns])

  useEffect(() => {
    void refresh()
    void bridge.agents.list().then(setAgents).catch(() => setAgents([]))
    return () => {
      requestRef.current++
      runsRequestRef.current++
    }
  }, [refresh])

  const patrols = useMemo(() => items.filter((item) => !isPlaybook(item)), [items])
  const userPlaybooks = useMemo(() => items.filter((item) => isPlaybook(item)).map(toPlaybookItem), [items])
  const builtinPlaybooks = useMemo(() => BUILTIN_PLAYBOOKS.map(builtinToPlaybookItem), [])
  const launchpadPlaybooks = useMemo(() => {
    if (userPlaybooks.length === 0) return builtinPlaybooks
    return [...userPlaybooks].sort((a, b) => Number(b.pinned) - Number(a.pinned))
  }, [userPlaybooks, builtinPlaybooks])

  const itemsById = useMemo(() => {
    const map: Record<string, Automation> = {}
    for (const item of items) map[item.id] = item
    return map
  }, [items])

  const workspaceOptions = useMemo(
    () => collectWorkspaceOptions(activeWorkspace, props.recentWorkspaces, items),
    [activeWorkspace, props.recentWorkspaces, items]
  )

  // 自动收敛当前选中的剧本与默认展开的巡检项
  const resolvedActivePlaybookId = useMemo(() => {
    if (launchpadPlaybooks.some((p) => p.id === activePlaybookId)) return activePlaybookId
    return launchpadPlaybooks[0]?.id ?? BUILTIN_PLAYBOOKS[0].id
  }, [launchpadPlaybooks, activePlaybookId])

  const resolvedExpandedPatrolId = useMemo(() => {
    if (expandedPatrolId && patrols.some((p) => p.id === expandedPatrolId)) return expandedPatrolId
    return pickDefaultExpandedPatrol(patrols)
  }, [patrols, expandedPatrolId])

  useEffect(() => {
    if (!resolvedExpandedPatrolId) return
    if (runsByPatrol[resolvedExpandedPatrolId]) return
    void refreshRuns(resolvedExpandedPatrolId)
  }, [resolvedExpandedPatrolId, runsByPatrol, refreshRuns])

  const openCreate = (opts?: {
    kind?: AutomationKind
    template?: PatrolTemplatePreset
    promoteDraft?: {
      name: string
      description: string
      prompt: string
      workdir: string
      agentId?: string
      outputMode: AutomationOutputMode
    }
  }) => {
    formSeqRef.current += 1
    setCreateError(null)
    if (opts?.template) {
      const tpl = opts.template
      const outputSelect = tpl.output === 'run_only'
        ? 'run_only'
        : tpl.outputMode === 'issue_on_alert'
          ? 'issue_on_alert'
          : 'issue'
      setDraft({
        ...DEFAULT_FORM_DRAFT,
        kind: 'patrol',
        name: tpl.name,
        description: tpl.description,
        prompt: tpl.prompt,
        workdir: activeWorkspace,
        scheduleMinutes: tpl.scheduleMinutes,
        changeGate: tpl.changeGate,
        quotaGuard: tpl.quotaGuard,
        outputSelect
      })
    } else if (opts?.promoteDraft) {
      const p = opts.promoteDraft
      setDraft({
        ...DEFAULT_FORM_DRAFT,
        kind: 'patrol',
        name: p.name,
        description: p.description,
        prompt: p.prompt,
        workdir: p.workdir || activeWorkspace,
        agentId: p.agentId ?? '',
        outputSelect: p.outputMode === 'log_only'
          ? 'run_only'
          : p.outputMode === 'issue_on_alert'
            ? 'issue_on_alert'
            : 'issue',
        changeGate: 'git_new_commit',
        quotaGuard: 'tier3'
      })
    } else if (opts?.kind === 'playbook') {
      setDraft({
        ...DEFAULT_FORM_DRAFT,
        kind: 'playbook',
        workdir: activeWorkspace || ACTIVE_WORKSPACE_TOKEN,
        outputSelect: 'issue_on_alert'
      })
    } else {
      setDraft({
        ...DEFAULT_FORM_DRAFT,
        kind: 'patrol',
        workdir: activeWorkspace
      })
    }
    setFormOpen(true)
  }

  const openEdit = (item: Automation) => {
    formSeqRef.current += 1
    setCreateError(null)
    const schedule = item.schedule
    setDraft({
      editingId: item.id,
      kind: item.kind ?? 'patrol',
      name: item.name,
      description: item.description ?? '',
      prompt: item.prompt,
      workdir: item.workdir,
      agentId: item.agentId ?? '',
      thinking: item.thinking ?? '',
      scheduleMode: schedule?.mode ?? 'interval',
      scheduleMinutes: schedule?.mode === 'interval' ? schedule.minutes : (item.scheduleMinutes || 60),
      scheduleHour: schedule && schedule.mode !== 'interval' ? schedule.hour : 9,
      scheduleMinute: schedule && schedule.mode !== 'interval' ? schedule.minute : 30,
      missedPolicy: item.missedPolicy ?? 'skip',
      changeGate: item.changeGate ?? 'always',
      quotaGuard: item.quotaGuard ?? 'tier3',
      outputSelect: selectValueFromOutput(item),
      pinned: Boolean(item.pinned),
      variables: item.variables ? item.variables.map((v) => ({ ...v })) : [],
      enabled: item.enabled
    })
    setFormOpen(true)
  }

  /** 关闭表单（取消 / Escape / 点遮罩）：会话号前进，在途创建的成功不再收敛到这里 */
  const closeForm = () => {
    formSeqRef.current += 1
    setFormOpen(false)
  }

  const submitForm = async () => {
    if (creatingRef.current) return
    if (!draft.name.trim() || !draft.prompt.trim()) return
    const session = formSeqRef.current
    const isEdit = Boolean(draft.editingId)
    creatingRef.current = true
    setCreating(true)
    setCreatingSession(session)
    setCreateError(null)

    const { output, outputMode } = outputModeFromSelectValue(draft.outputSelect)
    const scheduleMinutes = draft.scheduleMode === 'interval'
      ? Math.max(1, Math.round(draft.scheduleMinutes || 60))
      : 60
    const schedule: PatrolSchedule | undefined = draft.kind === 'patrol'
      ? (draft.scheduleMode === 'interval'
        ? { mode: 'interval', minutes: scheduleMinutes }
        : { mode: draft.scheduleMode, hour: draft.scheduleHour, minute: draft.scheduleMinute })
      : undefined
    const cleanedVars = draft.kind === 'playbook'
      ? (() => {
        const seen = new Set<string>()
        const out: NonNullable<Automation['variables']> = []
        for (const v of draft.variables) {
          const key = v.key.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
          if (!key || seen.has(key)) continue
          seen.add(key)
          const label = v.label.trim() || key
          const defaultValue = v.defaultValue?.trim()
          const placeholder = v.placeholder?.trim()
          const options = v.options?.map((s) => s.trim()).filter(Boolean)
          out.push({
            key,
            label,
            ...(defaultValue ? { defaultValue } : {}),
            ...(placeholder ? { placeholder } : {}),
            ...(options?.length ? { options } : {}),
            ...(v.required === true ? { required: true } : {})
          })
          if (out.length >= 20) break
        }
        return out
      })()
      : undefined

    let succeeded = false
    try {
      if (isEdit && draft.editingId) {
        const updatePayload: Partial<Automation> = {
          kind: draft.kind,
          name: draft.name.trim(),
          description: draft.description.trim(),
          prompt: draft.prompt,
          workdir: draft.workdir,
          agentId: draft.agentId,
          ...(draft.thinking ? { thinking: draft.thinking } : {}),
          output,
          outputMode,
          ...(draft.kind === 'patrol'
            ? {
              schedule,
              scheduleMinutes,
              missedPolicy: draft.missedPolicy,
              changeGate: draft.changeGate,
              quotaGuard: draft.quotaGuard
            }
            : {
              pinned: draft.pinned,
              variables: cleanedVars
            })
        }
        await bridge.automations.update(draft.editingId, updatePayload)
      } else {
        const createPayload: Omit<Automation, 'id' | 'createdAt' | 'lastRunAt' | 'nextRunAt'> = {
          kind: draft.kind,
          name: draft.name.trim(),
          ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
          prompt: draft.prompt,
          workdir: draft.workdir,
          ...(draft.agentId ? { agentId: draft.agentId } : {}),
          ...(draft.thinking ? { thinking: draft.thinking } : {}),
          scheduleMinutes,
          output,
          outputMode,
          enabled: true,
          ...(draft.kind === 'patrol'
            ? {
              schedule,
              missedPolicy: draft.missedPolicy,
              changeGate: draft.changeGate,
              quotaGuard: draft.quotaGuard
            }
            : {
              pinned: draft.pinned,
              variables: cleanedVars
            })
        }
        const createdItem = await bridge.automations.create(createPayload)
        if (draft.kind === 'playbook' && createdItem?.id) {
          setActivePlaybookId(createdItem.id)
        }
      }
      succeeded = true
    } catch (cause) {
      const detail = describe(cause)
      if (formSeqRef.current === session) setCreateError(detail)
      ui.toast.error(`${isEdit ? '保存' : '创建'}自动化失败：${detail}`)
    } finally {
      creatingRef.current = false
      setCreating(false)
    }

    if (!succeeded) return
    if (formSeqRef.current === session) setFormOpen(false)
    ui.toast.success(isEdit ? '自动化已更新' : '自动化已创建')
    await refresh()
  }

  /** 行内操作闸门：同一行的请求在途时不再受理第二次点击 */
  const withRow = async (id: string, op: () => Promise<void>) => {
    if (pendingRef.current.has(id)) return
    pendingRef.current.add(id)
    setPendingIds([...pendingRef.current])
    try {
      await op()
    } catch (cause) {
      ui.toast.error(describe(cause))
    } finally {
      pendingRef.current.delete(id)
      setPendingIds([...pendingRef.current])
    }
  }

  const toggle = async (item: Automation) => {
    await withRow(item.id, async () => {
      await bridge.automations.update(item.id, { enabled: !item.enabled })
      await refresh()
    })
  }

  const mergeRunSnapshot = useCallback((run: AutomationRunRecord | undefined) => {
    if (!run) return
    setAllRuns((prev) => [run, ...prev.filter((item) => item.id !== run.id)])
    setRunsByPatrol((prev) => {
      const existing = prev[run.automationId] ?? []
      return {
        ...prev,
        [run.automationId]: [run, ...existing.filter((item) => item.id !== run.id)]
      }
    })
  }, [])

  const runNow = async (item: Automation) => {
    await withRow(item.id, async () => {
      setReplayRunIdByPatrol((prev) => ({ ...prev, [item.id]: null }))
      setDryRunByPatrol((prev) => ({ ...prev, [item.id]: null }))
      const result = await bridge.automations.runNow(item.id)
      if (!result.ok) ui.toast.error(result.error ?? '启动失败')
      else ui.toast.success('已开始运行')
      mergeRunSnapshot(result.run)
      await refresh()
      await refreshRuns(item.id)
    })
  }

  const dryRunPatrol = async (item: Automation) => {
    const fn = bridge.automations.dryRun
    if (typeof fn !== 'function') {
      ui.toast.info('当前运行环境暂不支持预演，请重启应用后使用')
      return
    }
    await withRow(item.id, async () => {
      setReplayRunIdByPatrol((prev) => ({ ...prev, [item.id]: null }))
      const result = await fn(item.id)
      setDryRunByPatrol((prev) => ({ ...prev, [item.id]: result }))
      if (result.wouldRun) ui.toast.success('预演完成：条件就绪，将在下次触发执行')
      else ui.toast.info(`预演完成：${result.summary}`)
    })
  }

  const inlineUpdatePatrol = async (id: string, patch: Partial<Automation>, toastMsg: string) => {
    await withRow(id, async () => {
      setDryRunByPatrol((prev) => ({ ...prev, [id]: null }))
      await bridge.automations.update(id, patch)
      await refresh()
      ui.toast.success(toastMsg)
    })
  }

  const remove = async (item: Automation) => {
    if (pendingRef.current.has(item.id)) return
    const confirmed = await ui.confirm({
      title: `删除自动化「${item.name}」？`,
      body: item.kind === 'playbook'
        ? '该工程剧本将被移除；此前运行已产生的 Issue 与记录不受影响。此操作不可撤销。'
        : `计划（每 ${item.scheduleMinutes} 分钟）会被移除；此前运行已产生的 Issue 与记录不受影响。此操作不可撤销。`,
      danger: true,
      confirmText: '删除'
    })
    if (!confirmed) return
    await withRow(item.id, async () => {
      await bridge.automations.delete(item.id)
      await refresh()
      ui.toast.success('自动化已删除')
    })
  }

  const saveBuiltinAsPlaybook = async (
    item: PlaybookItem,
    resolved?: { workdir: string; agentId?: string; outputMode: AutomationOutputMode; variables: Record<string, string> }
  ): Promise<Automation | null> => {
    setSavingBuiltin(true)
    try {
      const mode = resolved?.outputMode ?? item.outputMode
      const { output, outputMode } = outputPairFromMode(mode)
      const vars = item.variables.map((v) => ({
        ...v,
        defaultValue: resolved?.variables?.[v.key] ?? v.defaultValue
      }))
      const createdItem = await bridge.automations.create({
        kind: 'playbook',
        name: item.name,
        description: item.description,
        prompt: item.prompt,
        workdir: resolved?.workdir || ACTIVE_WORKSPACE_TOKEN,
        ...(resolved?.agentId ? { agentId: resolved.agentId } : {}),
        scheduleMinutes: 60,
        output,
        outputMode,
        enabled: true,
        pinned: true,
        variables: vars
      })
      if (createdItem?.id) setActivePlaybookId(createdItem.id)
      await refresh()
      ui.toast.success(`已保存剧本「${item.name}」`)
      return createdItem
    } catch (cause) {
      ui.toast.error(`保存剧本失败：${describe(cause)}`)
      return null
    } finally {
      setSavingBuiltin(false)
    }
  }

  const launchPlaybook = async (
    item: PlaybookItem,
    resolved: { workdir: string; agentId?: string; outputMode: AutomationOutputMode; variables: Record<string, string> }
  ) => {
    if (launchingRef.current) return
    launchingRef.current = true
    setLaunchingPlaybook(true)
    try {
      let targetId = item.id
      if (item.source === 'builtin') {
        const saved = await saveBuiltinAsPlaybook(item, resolved)
        if (!saved) return
        targetId = saved.id
      } else if (item.raw && resolved.outputMode !== item.outputMode) {
        const pair = outputPairFromMode(resolved.outputMode)
        await bridge.automations.update(item.id, pair)
      }

      const runFn = bridge.automations.runPlaybook
      const outcome = typeof runFn === 'function'
        ? await runFn(targetId, {
          workdir: resolved.workdir || undefined,
          variables: resolved.variables,
          agentId: resolved.agentId
        })
        : await bridge.automations.runNow(targetId)

      if (!outcome.ok) {
        ui.toast.error(outcome.error ?? '启动剧本失败')
      } else {
        ui.toast.success(`已按当前参数启动剧本「${item.name}」`)
      }
      mergeRunSnapshot(outcome.run)
      await refresh()
      await refreshRuns(targetId)
    } catch (cause) {
      ui.toast.error(`启动剧本失败：${describe(cause)}`)
    } finally {
      launchingRef.current = false
      setLaunchingPlaybook(false)
    }
  }

  const togglePinPlaybook = async (item: PlaybookItem) => {
    if (item.source !== 'user') return
    await withRow(item.id, async () => {
      await bridge.automations.update(item.id, { pinned: !item.pinned })
      await refresh()
      ui.toast.success(item.pinned ? '已从启动台取消固定' : '已固定到启动台')
    })
  }

  const openWorkspaceHeaderPopover = (anchorEl: HTMLElement) => {
    setPopover({
      id: 'header-workspace',
      anchorEl,
      title: '切换当前自动化工作区上下文',
      options: [
        ...workspaceOptions.map((dir, index) => ({
          id: `hdr-ws-${index}`,
          label: dir,
          active: activeWorkspace === dir,
          onSelect: () => setWorkspaceOverride(dir)
        })),
        {
          id: 'hdr-ws-pick',
          label: '浏览本地目录…',
          hint: '选择器',
          active: false,
          onSelect: () => {
            void bridge.pickDir().then((picked) => {
              if (picked) setWorkspaceOverride(picked)
            })
          }
        }
      ]
    })
  }

  const latestRun = allRuns[0]
  const latestRunMeta = latestRun ? runStatusMeta(latestRun.status) : null

  return (
    <div className="automation-view page-surface">
      <PageHeader
        title="自动化"
        icon={<AlarmClock size={16} />}
        count={loaded ? items.length : undefined}
        metadata={
          <button
            type="button"
            className="ad-ws-header-chip mono"
            data-pop-trigger
            onClick={(event) => {
              event.stopPropagation()
              openWorkspaceHeaderPopover(event.currentTarget)
            }}
            title={activeWorkspace || '选择工作区上下文'}
          >
            <FolderOpen size={13} aria-hidden="true" />
            <span>{activeWorkspace || '选择工作区'}</span>
            <ChevronDown className="ad-caret" size={13} aria-hidden="true" />
          </button>
        }
        actions={
          <>
            <button
              type="button"
              className="btn ghost"
              onClick={() => {
                setDrawer('runs')
                void refreshRuns()
              }}
              data-open-runs-drawer
            >
              <History size={14} /> 运行记录{allRuns.length > 0 ? ` (${allRuns.length})` : ''}
            </button>
            <button type="button" className="btn primary" onClick={() => openCreate({ kind: 'patrol' })}>
              <Plus size={14} /> 新建自动化
            </button>
          </>
        }
      />

      <div className="page-content automation-content ad-deck-scroll">
        {error && loaded && (
          <div className="data-state-banner data-state-stale" role="status">
            <RefreshCw size={13} />
            <span>显示上次成功的自动化快照：{error}</span>
            <button className="btn" type="button" onClick={() => void refresh()} disabled={loading}>
              <RefreshCw size={12} className={loading ? 'spin' : ''} /> 重试
            </button>
          </div>
        )}

        {!loaded && loading && (
          <EmptyState icon={LoaderCircle} title="自动化加载中" description="正在读取已配置的剧本与智能值班。" />
        )}

        {!loaded && !loading && error && (
          <EmptyState
            title="自动化加载失败"
            description={error}
            action={
              <button className="btn" type="button" onClick={() => void refresh()}>
                <RefreshCw size={14} /> 重试
              </button>
            }
          />
        )}

        {loaded && (
          <>
            <PlaybookLaunchpad
              playbooks={launchpadPlaybooks}
              totalPlaybooksCount={userPlaybooks.length + builtinPlaybooks.length}
              activeId={resolvedActivePlaybookId}
              onSelectActive={setActivePlaybookId}
              activeWorkspace={activeWorkspace}
              workspaceOptions={workspaceOptions}
              agents={agents}
              overridesById={overridesByPlaybook}
              onChangeOverride={(id, patch) => {
                setOverridesByPlaybook((prev) => ({
                  ...prev,
                  [id]: { ...(prev[id] ?? {}), ...patch }
                }))
              }}
              onOpenPopover={setPopover}
              onLaunch={(item, resolved) => void launchPlaybook(item, resolved)}
              launching={launchingPlaybook}
              onSaveBuiltin={(item, resolved) => void saveBuiltinAsPlaybook(item, resolved)}
              savingBuiltin={savingBuiltin}
              onEditPlaybook={(pb) => pb.raw && openEdit(pb.raw)}
              onTogglePin={(pb) => void togglePinPlaybook(pb)}
              onPromoteToPatrol={(promoteDraft) => openCreate({ promoteDraft })}
              onCreatePlaybook={() => openCreate({ kind: 'playbook' })}
              onOpenAllPlaybooks={() => setDrawer('playbooks')}
            />

            <PatrolPipeline
              patrols={patrols}
              agents={agents}
              runsById={runsByPatrol}
              allRuns={allRuns}
              expandedId={resolvedExpandedPatrolId}
              onSelectExpand={(id) => {
                setExpandedPatrolId(id)
                void refreshRuns(id)
              }}
              replayRunIdByPatrol={replayRunIdByPatrol}
              onSelectReplay={(patrolId, runId) => {
                setDryRunByPatrol((prev) => ({ ...prev, [patrolId]: null }))
                setReplayRunIdByPatrol((prev) => ({ ...prev, [patrolId]: runId }))
              }}
              dryRunByPatrol={dryRunByPatrol}
              onDryRun={(item) => void dryRunPatrol(item)}
              onClearDryRun={(patrolId) => setDryRunByPatrol((prev) => ({ ...prev, [patrolId]: null }))}
              onRunNow={(item) => void runNow(item)}
              onToggle={(item) => void toggle(item)}
              onEdit={(item) => openEdit(item)}
              onDelete={(item) => void remove(item)}
              onInlineUpdate={(id, patch, msg) => void inlineUpdatePatrol(id, patch, msg)}
              onOpenPopover={setPopover}
              onOpenTask={props.onOpenTask}
              onOpenCreatePatrol={() => openCreate({ kind: 'patrol' })}
              onUseTemplate={(template) => openCreate({ template })}
              pendingIds={pendingIds}
            />

            <section className="ad-activity-strip" aria-label="最新动态">
              {latestRun && latestRunMeta ? (
                <>
                  <div className="ad-activity-left">
                    <span className={`ad-pill ${latestRunMeta.pillClass}`}><RunStatusIcon kind={latestRunMeta.icon} />{latestRunMeta.label}</span>
                    <span className="ad-activity-time">{formatShortClock(latestRun.startedAt)}</span>
                    <span className="ad-activity-text">
                      <strong>{latestRun.automationName || itemsById[latestRun.automationId]?.name || '自动化'}</strong>
                      {' · '}
                      {latestRun.summary}
                    </span>
                  </div>
                  <div className="ad-activity-actions">
                    {latestRun.taskId && props.onOpenTask && (
                      <button type="button" className="btn xs" onClick={() => props.onOpenTask?.(latestRun.taskId!)}>
                        <ExternalLink size={12} /> 打开{latestRun.issueIdentifier ? ` ${latestRun.issueIdentifier}` : '任务'}
                      </button>
                    )}
                    <button type="button" className="btn xs ghost" onClick={() => setDrawer('runs')}>
                      全部记录 <ArrowRight size={12} aria-hidden="true" />
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="ad-activity-left">
                    <span className="ad-pill">就绪</span>
                    <span className="ad-activity-text">
                      发射剧本或执行智能值班后，最新执行摘要、零消耗拦截记录与 Issue 关联将实时呈现在此。
                    </span>
                  </div>
                  <button type="button" className="btn xs ghost" onClick={() => setDrawer('runs')}>
                    运行记录 <ArrowRight size={12} aria-hidden="true" />
                  </button>
                </>
              )}
            </section>
          </>
        )}
      </div>

      <InlinePopover spec={popover} onClose={() => setPopover(null)} />

      <AutomationDrawers
        drawer={drawer}
        onClose={() => setDrawer(null)}
        allRuns={allRuns}
        onRefreshRuns={() => void refreshRuns(resolvedExpandedPatrolId ?? undefined)}
        runsLoading={runsLoading}
        userPlaybooks={userPlaybooks}
        itemsById={itemsById}
        activeWorkspace={activeWorkspace}
        onSelectLaunchpadPlaybook={(id) => setActivePlaybookId(id)}
        onSaveBuiltinPlaybook={(pb) => void saveBuiltinAsPlaybook(pb)}
        onTogglePinPlaybook={(pb) => void togglePinPlaybook(pb)}
        onEditPlaybook={(pb) => pb.raw && openEdit(pb.raw)}
        onDeleteAutomation={(item) => void remove(item)}
        onCreatePlaybook={() => openCreate({ kind: 'playbook' })}
        onPromotePlaybookToPatrol={(promoteDraft) => openCreate({ promoteDraft })}
        onOpenTask={props.onOpenTask}
        pendingIds={pendingIds}
      />

      <AutomationDialog
        open={formOpen}
        draft={draft}
        onChange={setDraft}
        onClose={closeForm}
        onSubmit={() => void submitForm()}
        agents={agents}
        workspaceOptions={workspaceOptions}
        activeWorkspace={activeWorkspace}
        submitting={creating}
        isCurrentSubmitting={creating && creatingSession === formSeqRef.current}
        hasBackgroundSubmitting={creating && creatingSession !== formSeqRef.current}
        submitError={createError}
      />
    </div>
  )
}
