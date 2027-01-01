import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, BookMarked, Crown, EyeOff, FolderOpen, Globe, Pencil, Pin, PinOff, Plus, Power, RefreshCw, ShieldCheck, Sparkles, Trash2, X } from 'lucide-react'
import {
  workspaceMemoryDelete,
  workspaceMemoryList,
  workspaceMemoryOpenDir,
  workspaceMemorySetPinned,
  workspaceMemoryUpsert,
  workspaceRulesDelete,
  workspaceRulesList,
  workspaceRulesOpenDir,
  workspaceRulesSetEnabled,
  workspaceRulesSetGlobalMuted,
  workspaceRulesUpsert,
  type MemoryCategory,
  type RuleScope,
  type RuleTarget,
  type WorkspaceMemoryEntryView,
  type WorkspaceRuleEntry,
  type WorkspaceRulePreset
} from '../api'
import {
  MEMORY_CATEGORIES,
  WORKSPACE_MEMORY_MAX_CONTENT_CHARS,
  WORKSPACE_MEMORY_MAX_CREATES_PER_RUN,
  WORKSPACE_MEMORY_MAX_ENTRIES,
  WORKSPACE_MEMORY_MAX_REFS,
  WORKSPACE_MEMORY_MAX_TITLE_CHARS
} from '../../../shared/workspace-memory'
import {
  RULE_TARGETS,
  WORKSPACE_RULE_CONTENT_REMIND_CHARS,
  WORKSPACE_RULE_MAX_TITLE_CHARS,
  WORKSPACE_RULE_PRESETS,
  WORKSPACE_RULES_INJECT_MAX_CHARS,
  WORKSPACE_RULES_MAX_GLOBAL,
  WORKSPACE_RULES_MAX_WORKSPACE,
  estimateRulesChars,
  isLeaderOnlyTarget,
  resolveEffectiveRules
} from '../../../shared/workspace-rules'
import { ui } from '../ui/interaction-center'
import { bridge } from '../api'

export type WorkspaceContextTab = 'rules' | 'memory'

const CATEGORY_LABEL: Record<MemoryCategory, string> = {
  pitfall: '避坑',
  decision: '决策',
  preference: '偏好',
  context: '背景'
}

const FRESHNESS_LABEL: Record<'fresh' | 'drifted' | 'broken', string> = {
  fresh: '正常',
  drifted: '已漂移',
  broken: '文件失效'
}

const TARGET_LABEL: Record<RuleTarget, string> = {
  all: '全员生效',
  leader: '仅队长注入',
  worker: '仅执行队员',
  solo: '仅单兵',
  council: '仅脑内会议'
}

interface MemoryDraft {
  mode: 'create' | 'edit'
  id: string
  category: MemoryCategory
  title: string
  content: string
  refsText: string
  pinned: boolean
}

type NonLeaderRuleTarget = Exclude<RuleTarget, 'leader'>

interface RuleDraft {
  mode: 'create' | 'edit'
  scope: RuleScope
  id: string
  title: string
  content: string
  target: RuleTarget
  previousTarget: NonLeaderRuleTarget
  enabled: boolean
}

function emptyMemoryDraft(): MemoryDraft {
  return {
    mode: 'create',
    id: '',
    category: 'pitfall',
    title: '',
    content: '',
    refsText: '',
    pinned: true
  }
}

function emptyRuleDraft(hasDir: boolean, preset?: WorkspaceRulePreset, defaultScope?: RuleScope): RuleDraft {
  const target: RuleTarget = preset?.target ?? 'all'
  return {
    mode: 'create',
    scope: defaultScope ?? (hasDir ? 'workspace' : 'global'),
    id: preset?.id ?? '',
    title: preset?.title ?? '',
    content: preset?.content ?? '',
    target,
    previousTarget: target !== 'leader' ? target : 'all',
    enabled: true
  }
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

/**
 * 工作区规则与避坑记忆双页签面板：
 * - mode='page'：嵌入左侧主导航「工作区」页面；
 * - mode='drawer'：作为右侧抽屉主体保留兼容导出。
 */
export function WorkspaceContextPanel({
  dir,
  tab,
  onTabChange,
  onChanged,
  onClose,
  mode = 'page',
  scopeMode = 'both',
  onManageGlobal,
  refreshKey,
  onGlobalCountChange
}: {
  dir: string
  tab: WorkspaceContextTab
  onTabChange: (tab: WorkspaceContextTab) => void
  onChanged?: () => void
  onClose?: () => void
  mode?: 'page' | 'drawer'
  scopeMode?: 'global' | 'workspace' | 'both'
  onManageGlobal?: () => void
  refreshKey?: number
  onGlobalCountChange?: (count: number) => void
}) {
  const hasDir = Boolean(dir.trim())
  const previousRefreshKey = useRef(refreshKey)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)

  // ---- 避坑记忆状态 ----
  const [memError, setMemError] = useState<string | null>(null)
  const [workspaceRoot, setWorkspaceRoot] = useState<string>('')
  const [entries, setEntries] = useState<WorkspaceMemoryEntryView[]>([])
  const [filter, setFilter] = useState<'all' | MemoryCategory>('all')
  const [memDraft, setMemDraft] = useState<MemoryDraft | null>(null)

  // ---- 开发规则状态 ----
  const [rulesLoaded, setRulesLoaded] = useState(false)
  const [rulesError, setRulesError] = useState<string | null>(null)
  const [globalRules, setGlobalRules] = useState<WorkspaceRuleEntry[]>([])
  const [workspaceRules, setWorkspaceRules] = useState<WorkspaceRuleEntry[]>([])
  const [mutedGlobalIds, setMutedGlobalIds] = useState<string[]>([])
  const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null)
  const [presetsOpen, setPresetsOpen] = useState(false)
  const activeTab = scopeMode === 'global' ? 'rules' : tab


  const loadAll = useCallback(async () => {
    setLoading(true)
    setRulesError(null)
    setMemError(null)
    try {
      const rulesPromise = workspaceRulesList(hasDir ? dir : undefined)
      const memPromise = hasDir ? workspaceMemoryList(dir) : Promise.resolve(null)
      const [rulesRes, memRes] = await Promise.all([rulesPromise, memPromise])

      if (!rulesRes.ok) {
        setRulesError(rulesRes.error ?? '读取开发规则失败')
        setGlobalRules(rulesRes.globalRules ?? [])
        setWorkspaceRules([])
        setMutedGlobalIds([])
      } else {
        if (rulesRes.workspaceRoot) setWorkspaceRoot(rulesRes.workspaceRoot)
        setRulesLoaded(true)
        setGlobalRules(rulesRes.globalRules)
        onGlobalCountChange?.(rulesRes.globalRules.filter((rule) => rule.enabled).length)
        setWorkspaceRules(rulesRes.workspaceRules)
        setMutedGlobalIds(rulesRes.mutedGlobalIds)
      }

      if (!hasDir) {
        setWorkspaceRoot('')
        setEntries([])
      } else if (memRes && !memRes.ok) {
        setMemError(memRes.error ?? '读取工作区记忆失败')
        setEntries([])
      } else if (memRes) {
        setWorkspaceRoot(memRes.workspaceRoot ?? dir)
        setEntries(memRes.entries)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setRulesError(msg)
      if (hasDir) setMemError(msg)
    } finally {
      setLoading(false)
    }
  }, [dir, hasDir, onGlobalCountChange])

  useEffect(() => {
    setMemDraft(null)
    setRuleDraft(null)
    setPresetsOpen(false)
    void loadAll()
  }, [loadAll])

  useEffect(() => {
    if (previousRefreshKey.current === refreshKey) return
    previousRefreshKey.current = refreshKey
    if (refreshKey === undefined) return
    let cancelled = false
    void workspaceRulesList(hasDir ? dir : undefined).then((result) => {
      if (cancelled || !result.ok) return
      setRulesLoaded(true)
      setGlobalRules(result.globalRules)
      setWorkspaceRules(result.workspaceRules)
      setMutedGlobalIds(result.mutedGlobalIds)
      onGlobalCountChange?.(result.globalRules.filter((rule) => rule.enabled).length)
    }).catch(() => {
      // Keep the current list if a background refresh fails.
    })
    return () => { cancelled = true }
  }, [refreshKey, dir, hasDir, onGlobalCountChange])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (ruleDraft) setRuleDraft(null)
      else if (memDraft) setMemDraft(null)
      else if (mode === 'drawer') onClose?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mode, ruleDraft, memDraft, onClose])

  const filtered = useMemo(
    () => (filter === 'all' ? entries : entries.filter((e) => e.category === filter)),
    [entries, filter]
  )

  const staleCount = useMemo(
    () => entries.filter((e) => e.freshness.state !== 'fresh').length,
    [entries]
  )

  const activeGlobalCount = useMemo(
    () => globalRules.filter((rule) => rule.enabled).length,
    [globalRules]
  )

  const mutedSet = useMemo(() => new Set(mutedGlobalIds), [mutedGlobalIds])

  const effectiveRules = useMemo(
    () => resolveEffectiveRules(globalRules, workspaceRules, mutedGlobalIds),
    [globalRules, workspaceRules, mutedGlobalIds]
  )

  const estimatedRuleChars = useMemo(
    () => estimateRulesChars(effectiveRules),
    [effectiveRules]
  )

  const leaderOnlyCount = useMemo(
    () => effectiveRules.filter((rule) => isLeaderOnlyTarget(rule.target)).length,
    [effectiveRules]
  )

  const defaultRuleScope: RuleScope = scopeMode === 'global' ? 'global' : (hasDir ? 'workspace' : 'global')

  const saveMemDraft = async () => {
    if (!memDraft || busy || !hasDir) return
    const title = memDraft.title.trim()
    const content = memDraft.content.trim()
    if (!title || !content) {
      ui.toast.error('标题与正文不能为空')
      return
    }
    const refs = memDraft.refsText
      .split(/[\n,]+/)
      .map((item) => item.trim())
      .filter(Boolean)
    if (refs.length > WORKSPACE_MEMORY_MAX_REFS) {
      ui.toast.error(`单条最多关联 ${WORKSPACE_MEMORY_MAX_REFS} 个文件`)
      return
    }
    setBusy(true)
    try {
      const res = await workspaceMemoryUpsert(dir, {
        ...(memDraft.id.trim() ? { id: memDraft.id.trim() } : {}),
        category: memDraft.category,
        title,
        content,
        refs,
        pinned: memDraft.pinned
      })
      if (!res.ok) {
        ui.toast.error(res.error ?? '保存记忆失败')
        return
      }
      if (res.warning) ui.toast.info(res.warning)
      else ui.toast.success(memDraft.mode === 'create' ? '已新增工作区记忆' : '已更新工作区记忆')
      setMemDraft(null)
      await loadAll()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const togglePin = async (entry: WorkspaceMemoryEntryView) => {
    if (busy || !hasDir) return
    setBusy(true)
    try {
      const res = await workspaceMemorySetPinned(dir, entry.id, !entry.pinned)
      if (!res.ok) {
        ui.toast.error(res.error ?? '切换锁定状态失败')
        return
      }
      ui.toast.success(!entry.pinned ? '已锁定（Agent 不可自动改写）' : '已解除锁定')
      await loadAll()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const removeMemEntry = async (entry: WorkspaceMemoryEntryView) => {
    if (busy || !hasDir) return
    const confirmed = await ui.confirm({
      title: `删除记忆「${entry.title}」？`,
      body: '删除后不可恢复，后续任务将不再读取该条避坑记忆。',
      danger: true,
      confirmText: '删除'
    })
    if (!confirmed) return
    setBusy(true)
    try {
      const res = await workspaceMemoryDelete(dir, entry.id)
      if (!res.ok) {
        ui.toast.error(res.error ?? '删除失败')
        return
      }
      ui.toast.success('已删除工作区记忆')
      await loadAll()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  // 规则注入预算跟随设置（调优分区可调）；设置未加载或桥接缺 settings 通道时用默认值
  const [injectBudget, setInjectBudget] = useState<number>(WORKSPACE_RULES_INJECT_MAX_CHARS)
  useEffect(() => {
    const channel = bridge?.settings
    if (!channel) return
    let alive = true
    // 广播比初始读取先到时，迟到的读取结果作废，避免把更新后的预算刷回旧值
    let superseded = false
    const apply = (next: { rulesInjectMaxChars?: number } | null | undefined) => {
      if (alive) setInjectBudget(next?.rulesInjectMaxChars ?? WORKSPACE_RULES_INJECT_MAX_CHARS)
    }
    void Promise.resolve(channel.get()).then((next) => { if (!superseded) apply(next) }, () => {})
    const off = channel.onUpdated((next) => { superseded = true; apply(next) })
    return () => { alive = false; off() }
  }, [])

  const saveRuleDraft = async () => {
    if (!ruleDraft || busy) return
    const title = ruleDraft.title.trim()
    const content = ruleDraft.content.trim()
    if (!title || !content) {
      ui.toast.error('规则标题与约束正文均不能为空')
      return
    }
    if (ruleDraft.scope === 'workspace' && !hasDir) {
      ui.toast.error('请先选择工作区后再创建项目专属规则')
      return
    }
    setBusy(true)
    try {
      const res = await workspaceRulesUpsert(hasDir ? dir : '', {
        scope: ruleDraft.scope,
        ...(ruleDraft.id.trim() ? { id: ruleDraft.id.trim() } : {}),
        title,
        content,
        target: ruleDraft.target,
        enabled: ruleDraft.enabled
      })
      if (!res.ok) {
        ui.toast.error(res.error ?? '保存开发规则失败')
        return
      }
      ui.toast.success(ruleDraft.mode === 'create' ? '已新增开发规则' : '已更新开发规则')
      setRuleDraft(null)
      await loadAll()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const addGlobalPreset = async (preset: WorkspaceRulePreset) => {
    if (busy || globalRules.some((rule) => rule.id === preset.id)) return
    setBusy(true)
    try {
      const res = await workspaceRulesUpsert('', {
        scope: 'global', id: preset.id, title: preset.title,
        content: preset.content, target: preset.target, enabled: true
      })
      if (!res.ok) {
        ui.toast.error(res.error ?? '添加全局规则失败')
        return
      }
      ui.toast.success('已添加全局默认规则')
      setPresetsOpen(false)
      await loadAll()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const toggleRuleEnabled = async (scope: RuleScope, rule: WorkspaceRuleEntry) => {
    if (busy) return
    setBusy(true)
    try {
      const res = await workspaceRulesSetEnabled(hasDir ? dir : '', scope, rule.id, !rule.enabled)
      if (!res.ok) {
        ui.toast.error(res.error ?? '切换规则状态失败')
        return
      }
      await loadAll()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const toggleRuleLeaderOnly = async (scope: RuleScope, rule: WorkspaceRuleEntry) => {
    if (busy) return
    const nextTarget: RuleTarget = isLeaderOnlyTarget(rule.target) ? 'all' : 'leader'
    setBusy(true)
    try {
      const res = await workspaceRulesUpsert(hasDir ? dir : '', {
        scope,
        id: rule.id,
        title: rule.title,
        content: rule.content,
        target: nextTarget,
        enabled: rule.enabled
      })
      if (!res.ok) {
        ui.toast.error(res.error ?? '切换限定队长注入状态失败')
        return
      }
      ui.toast.success(nextTarget === 'leader' ? '已设为「仅队长注入」' : '已取消「仅队长注入」，改为全员生效')
      setRuleDraft((curr) =>
        curr && curr.mode === 'edit' && curr.scope === scope && curr.id === rule.id
          ? {
              ...curr,
              target: nextTarget,
              previousTarget: nextTarget === 'leader' ? curr.previousTarget : nextTarget
            }
          : curr
      )
      await loadAll()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const toggleGlobalMuted = async (rule: WorkspaceRuleEntry) => {
    if (busy || !hasDir) return
    const nextMuted = !mutedSet.has(rule.id)
    setBusy(true)
    try {
      const res = await workspaceRulesSetGlobalMuted(dir, rule.id, nextMuted)
      if (!res.ok) {
        ui.toast.error(res.error ?? '设置单项目屏蔽失败')
        return
      }
      ui.toast.success(nextMuted ? `已在本工作区屏蔽「${rule.title}」` : `已在本工作区恢复「${rule.title}」`)
      await loadAll()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const removeRuleEntry = async (scope: RuleScope, rule: WorkspaceRuleEntry) => {
    if (busy) return
    const scopeText = scope === 'global' ? '全局默认规则' : '当前工作区规则'
    const confirmed = await ui.confirm({
      title: `删除${scopeText}「${rule.title}」？`,
      body: scope === 'global'
        ? '删除后所有工作区的新任务都将不再注入此规则。'
        : '删除后不可恢复，当前工作区的新任务将不再注入此规则。',
      danger: true,
      confirmText: '删除'
    })
    if (!confirmed) return
    setBusy(true)
    try {
      const res = await workspaceRulesDelete(hasDir ? dir : '', scope, rule.id)
      if (!res.ok) {
        ui.toast.error(res.error ?? '删除规则失败')
        return
      }
      ui.toast.success('已删除开发规则')
      await loadAll()
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const openStorageDir = async () => {
    if (activeTab === 'rules') {
      const res = await workspaceRulesOpenDir(hasDir ? dir : undefined, hasDir ? undefined : 'global')
      if (!res.ok) ui.toast.error(res.error ?? '无法打开规则目录')
      return
    }
    if (!hasDir) return
    const res = await workspaceMemoryOpenDir(dir)
    if (!res.ok) ui.toast.error(res.error ?? '无法打开存储目录')
  }

  const repoName = hasDir ? ((workspaceRoot || dir).split(/[\\/]/).pop() || dir) : '全局模式'

  const renderRuleCard = (scope: RuleScope, rule: WorkspaceRuleEntry) => {
    const isMutedHere = scope === 'global' && hasDir && mutedSet.has(rule.id)
    const isLeaderOnly = isLeaderOnlyTarget(rule.target)
    const cardCls = isMutedHere
      ? 'wm-card is-muted'
      : !rule.enabled
        ? 'wm-card is-disabled'
        : 'wm-card'
    return (
      <li key={`${scope}:${rule.id}`} className={cardCls}>
        <div className="wm-card-head">
          <span className={scope === 'global' ? 'wm-badge is-global' : 'wm-badge is-workspace'}>
            {scope === 'global' ? '全局' : '项目'}
          </span>
          <span className={isLeaderOnly ? 'wm-badge is-leader' : 'wm-badge is-target'}>
            {isLeaderOnly && <Crown size={11} aria-hidden="true" />}
            {TARGET_LABEL[rule.target]}
          </span>
          {!rule.enabled && <span className="wm-badge is-muted">已停用</span>}
          {isMutedHere && <span className="wm-badge is-muted">本项目已屏蔽</span>}
          <strong className="wm-card-title">{rule.title}</strong>
          <code className="wm-card-id">{rule.id}</code>
          <div className="wm-card-actions">
            {scope === 'global' && hasDir && (
              <button
                type="button"
                className={isMutedHere ? 'icon-btn is-pinned' : 'icon-btn'}
                onClick={() => void toggleGlobalMuted(rule)}
                title={isMutedHere ? '取消本项目屏蔽（恢复生效）' : '仅在当前工作区屏蔽此全局规则'}
                aria-label={isMutedHere ? '取消本项目屏蔽' : '在本项目屏蔽'}
              >
                <EyeOff size={13} aria-hidden="true" />
              </button>
            )}
            {(scopeMode !== 'workspace' || scope !== 'global') && <>
            <button
              type="button"
              className={isLeaderOnly ? 'wm-leader-toggle is-active' : 'wm-leader-toggle'}
              aria-pressed={isLeaderOnly}
              disabled={busy}
              onClick={() => void toggleRuleLeaderOnly(scope, rule)}
              title={isLeaderOnly ? '当前仅队长注入（点击改为全员生效）' : '点击设为仅队长注入（仅队长会话生效，不注入给队员与分身）'}
              aria-label={isLeaderOnly ? '取消仅队长注入' : '设为仅队长注入'}
            >
              <Crown size={12} aria-hidden="true" />
              <span>仅队长</span>
            </button>
            <button
              type="button"
              className={rule.enabled ? 'icon-btn is-pinned' : 'icon-btn'}
              onClick={() => void toggleRuleEnabled(scope, rule)}
              title={rule.enabled ? '点击停用' : '点击启用'}
              aria-label={rule.enabled ? '停用规则' : '启用规则'}
            >
              <Power size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                setPresetsOpen(false)
                setRuleDraft({
                  mode: 'edit',
                  scope,
                  id: rule.id,
                  title: rule.title,
                  content: rule.content,
                  target: rule.target,
                  previousTarget: rule.target !== 'leader' ? rule.target : 'all',
                  enabled: rule.enabled
                })
              }}
              title="编辑规则"
              aria-label="编辑规则"
            >
              <Pencil size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => void removeRuleEntry(scope, rule)}
              title="删除规则"
              aria-label="删除规则"
            >
              <Trash2 size={13} aria-hidden="true" />
            </button>
            </>}
          </div>
        </div>
        <p className="wm-card-content">{rule.content}</p>
        <div className="wm-card-meta">
          <span>{isLeaderOnly ? '仅队长会话注入 · 不下发给队员与分身' : '仅用户可编辑 · 直注系统提示'}</span>
          <span>更新：{formatTime(rule.updatedAt)}</span>
        </div>
      </li>
    )
  }

  return (
    <div className={mode === 'drawer' ? 'wm-drawer' : 'wm-panel'}>
      {mode === 'drawer' && (
        <header className="wm-head">
          <div className="wm-title-group">
            {tab === 'rules' ? <ShieldCheck size={16} aria-hidden="true" /> : <BookMarked size={16} aria-hidden="true" />}
            <div>
              <h3>工作区规则与记忆</h3>
              <p className="wm-subtitle" title={hasDir ? (workspaceRoot || dir) : '未选择工作区'}>
                {repoName} · 生效规则 {effectiveRules.length} 条 · 避坑记忆 {hasDir ? `${entries.length}/${WORKSPACE_MEMORY_MAX_ENTRIES}` : '0'} 条
                {staleCount > 0 ? ` · ${staleCount} 条待核实` : ''}
              </p>
            </div>
          </div>
          <div className="wm-head-actions">
            {activeTab === 'rules' ? (
              <button type="button" className="btn primary" onClick={() => setRuleDraft(emptyRuleDraft(hasDir, undefined, defaultRuleScope))} disabled={busy}>
                <Plus size={13} aria-hidden="true" /> 新建规则
              </button>
            ) : (
              <button type="button" className="btn primary" onClick={() => setMemDraft(emptyMemoryDraft())} disabled={!hasDir || busy || entries.length >= WORKSPACE_MEMORY_MAX_ENTRIES}>
                <Plus size={13} aria-hidden="true" /> 新建记忆
              </button>
            )}
            <button type="button" className="icon-btn" onClick={() => void loadAll()} title="刷新列表" aria-label="刷新工作区规则与记忆">
              <RefreshCw size={14} className={loading ? 'spin' : undefined} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => void openStorageDir()}
              title={activeTab === 'rules' ? (scopeMode === 'global' ? '打开全局规则目录' : '打开规则托管存储目录') : '打开记忆托管存储目录'}
              aria-label={scopeMode === 'global' ? '打开全局规则目录' : '打开托管存储目录'}
              disabled={activeTab === 'memory' && !hasDir}
            >
              <FolderOpen size={14} aria-hidden="true" />
            </button>
            {onClose && (
              <button type="button" className="icon-btn" onClick={onClose} title="关闭" aria-label="关闭面板">
                <X size={15} aria-hidden="true" />
              </button>
            )}
          </div>
        </header>
      )}

      <div
        className={scopeMode === 'global' ? 'wm-tabs is-global-header' : 'wm-tabs'}
        role={scopeMode === 'global' ? undefined : 'tablist'}
        aria-label={scopeMode === 'global' ? undefined : '工作区规则与记忆切换'}
      >
        {scopeMode === 'global' ? (
          <div className="wm-global-head">
            <div className="wm-global-title">
              <Globe size={15} aria-hidden="true" />
              <strong>全局默认规则</strong>
              {rulesLoaded && <span className="ws-hub-default-tag">{activeGlobalCount} 条生效</span>}
              {rulesLoaded && <span className="wm-tab-count">{globalRules.length}/{WORKSPACE_RULES_MAX_GLOBAL}</span>}
            </div>
            <p className="wm-global-desc">对所有工作区默认生效；单个项目若不需要某条规则，可在「项目工作区」中单独屏蔽。</p>
          </div>
        ) : <>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'rules'}
          className={tab === 'rules' ? 'wm-tab is-active' : 'wm-tab'}
          onClick={() => onTabChange('rules')}
        >
          <ShieldCheck size={13} aria-hidden="true" />
          <span>开发规则</span>
          <span className="wm-tab-count">{effectiveRules.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'memory'}
          className={tab === 'memory' ? 'wm-tab is-active' : 'wm-tab'}
          onClick={() => onTabChange('memory')}
        >
          <BookMarked size={13} aria-hidden="true" />
          <span>避坑记忆</span>
          <span className="wm-tab-count">{entries.length}</span>
          {staleCount > 0 && <span className="workspace-memory-alert" title={`${staleCount} 条记忆待核实`} />}
        </button>
        </>}
        {mode === 'page' && (
          <div className="wm-tabs-actions">
            {activeTab === 'rules' ? (
              <button type="button" className="btn primary" onClick={() => setRuleDraft(emptyRuleDraft(hasDir, undefined, defaultRuleScope))} disabled={busy}>
                <Plus size={13} aria-hidden="true" /> 新建规则
              </button>
            ) : (
              <button type="button" className="btn primary" onClick={() => setMemDraft(emptyMemoryDraft())} disabled={!hasDir || busy || entries.length >= WORKSPACE_MEMORY_MAX_ENTRIES}>
                <Plus size={13} aria-hidden="true" /> 新建记忆
              </button>
            )}
            <button type="button" className="icon-btn" onClick={() => void loadAll()} title="刷新列表" aria-label="刷新工作区规则与记忆">
              <RefreshCw size={14} className={loading ? 'spin' : undefined} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => void openStorageDir()}
              title={activeTab === 'rules' ? (scopeMode === 'global' ? '打开全局规则目录' : '打开规则托管存储目录') : '打开记忆托管存储目录'}
              aria-label={scopeMode === 'global' ? '打开全局规则目录' : '打开托管存储目录'}
              disabled={activeTab === 'memory' && !hasDir}
            >
              <FolderOpen size={14} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {activeTab === 'rules' ? (
        <>
          <div className="wm-rules-bar">
            <span className={estimatedRuleChars > injectBudget ? 'wm-budget is-warn' : 'wm-budget'}>
              注入预算 {estimatedRuleChars}/{injectBudget} 字（设置可调）
              {leaderOnlyCount > 0 ? ` · 含 ${leaderOnlyCount} 条仅队长注入` : ''}
              {' · '}系统层强约束（Agent 不可改）
            </span>
            <button
              type="button"
              className={presetsOpen ? 'wm-filter is-active' : 'wm-filter'}
              onClick={() => setPresetsOpen((v) => !v)}
            >
              <Sparkles size={12} aria-hidden="true" /> 防发散模板 ({WORKSPACE_RULE_PRESETS.length})
            </button>
          </div>

          {presetsOpen && (
            <div className="wm-presets" aria-label="防发散预设规则模板">
              {WORKSPACE_RULE_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="wm-preset-chip"
                  title={scopeMode === 'global' && globalRules.some((rule) => rule.id === preset.id) ? '已添加此模板' : preset.content}
                  disabled={busy || (scopeMode === 'global' && globalRules.some((rule) => rule.id === preset.id))}
                  onClick={() => {
                    if (scopeMode === 'global') {
                      void addGlobalPreset(preset)
                      return
                    }
                    setRuleDraft(emptyRuleDraft(hasDir, preset, defaultRuleScope))
                    setPresetsOpen(false)
                  }}
                >
                  <Plus size={12} aria-hidden="true" /> {preset.title}
                </button>
              ))}
            </div>
          )}

          {ruleDraft && (
            <section className="wm-editor" aria-label={ruleDraft.mode === 'create' ? '新建开发规则' : '编辑开发规则'}>
              <div className="wm-editor-row">
                <label className="field">
                  <span>作用域</span>
                  <select
                    value={ruleDraft.scope}
                    disabled={ruleDraft.mode === 'edit' || scopeMode !== 'both'}
                    onChange={(e) => setRuleDraft({ ...ruleDraft, scope: e.target.value as RuleScope })}
                  >
                    <option value="workspace" disabled={!hasDir}>当前工作区专属{!hasDir ? '（需先选工作区）' : ''}</option>
                    <option value="global">全局默认（跨所有项目）</option>
                  </select>
                </label>
                <label className="field">
                  <span>适用角色</span>
                  <select
                    value={ruleDraft.target}
                    onChange={(e) => {
                      const nextTarget = e.target.value as RuleTarget
                      setRuleDraft({
                        ...ruleDraft,
                        target: nextTarget,
                        previousTarget: nextTarget === 'leader' ? ruleDraft.previousTarget : nextTarget
                      })
                    }}
                  >
                    {RULE_TARGETS.map((t) => (
                      <option key={t} value={t}>{TARGET_LABEL[t]}</option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="wm-editor-row">
                <label className="field">
                  <span>规则标题 *（{ruleDraft.title.length}/{WORKSPACE_RULE_MAX_TITLE_CHARS}）</span>
                  <input
                    value={ruleDraft.title}
                    maxLength={WORKSPACE_RULE_MAX_TITLE_CHARS}
                    placeholder="如：严禁顺手重构无关代码"
                    onChange={(e) => setRuleDraft({ ...ruleDraft, title: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span>规则 ID（可选，小写字母/数字/._-）</span>
                  <input
                    value={ruleDraft.id}
                    readOnly={ruleDraft.mode === 'edit'}
                    placeholder="留空由系统自动生成"
                    onChange={(e) => setRuleDraft({ ...ruleDraft, id: e.target.value })}
                  />
                </label>
              </div>
              <label className="field">
                <span>硬约束正文 *（直接注入系统提示词 · {ruleDraft.content.length} 字）</span>
                <textarea
                  rows={3}
                  value={ruleDraft.content}
                  placeholder="用明确可执行的禁令或边界写清要求，如：只改动需求涉及的文件，不得擅自修改无关导出签名…"
                  onChange={(e) => setRuleDraft({ ...ruleDraft, content: e.target.value })}
                />
                {ruleDraft.content.length > WORKSPACE_RULE_CONTENT_REMIND_CHARS && (
                  <span className="wm-budget is-warn">
                    正文已超过 {WORKSPACE_RULE_CONTENT_REMIND_CHARS} 字（不限制保存），但会挤占 {injectBudget} 字的规则注入预算，过长时排在后面的规则可能被省略，建议精简
                  </span>
                )}
              </label>
              <div className="wm-editor-foot">
                <div className="wm-editor-toggles">
                  <label className="wm-pin-check">
                    <input
                      type="checkbox"
                      checked={ruleDraft.enabled}
                      onChange={(e) => setRuleDraft({ ...ruleDraft, enabled: e.target.checked })}
                    />
                    <span>立即启用规则</span>
                  </label>
                  <label
                    className={isLeaderOnlyTarget(ruleDraft.target) ? 'wm-pin-check is-leader-check is-active' : 'wm-pin-check is-leader-check'}
                    title="开启后仅注入给队长会话，不注入给执行队员、单兵与脑内会议"
                  >
                    <input
                      type="checkbox"
                      checked={isLeaderOnlyTarget(ruleDraft.target)}
                      onChange={(e) => setRuleDraft({
                        ...ruleDraft,
                        target: e.target.checked ? 'leader' : ruleDraft.previousTarget
                      })}
                    />
                    <Crown size={12} aria-hidden="true" />
                    <span>限定仅队长注入</span>
                  </label>
                </div>
                <div className="wm-editor-actions">
                  <button type="button" className="btn" onClick={() => setRuleDraft(null)} disabled={busy}>取消</button>
                  <button type="button" className="btn primary" onClick={() => void saveRuleDraft()} disabled={busy}>
                    {busy ? '保存中…' : '保存'}
                  </button>
                </div>
              </div>
            </section>
          )}

          <div className="wm-body">
            {rulesError && !globalRules.length && !workspaceRules.length ? (
              <div className="wm-empty is-error">{rulesError}</div>
            ) : (
              <div className="wm-sections">
                {hasDir && scopeMode !== 'global' ? (
                  <section className="wm-section">
                    <div className="wm-section-head">
                      <strong>当前工作区专属规则</strong>
                      <span>{workspaceRules.length}/{WORKSPACE_RULES_MAX_WORKSPACE} 条</span>
                    </div>
                    {workspaceRules.length === 0 ? (
                      <div className="wm-empty is-compact">暂无本项目专属规则，可点击上方「新建规则」或从「防发散模板」一键填入。</div>
                    ) : (
                      <ul className="wm-list">{workspaceRules.map((r) => renderRuleCard('workspace', r))}</ul>
                    )}
                  </section>
                ) : scopeMode === 'both' ? (
                  <div className="wm-empty is-compact">当前未选择工作区：以下「全局默认规则」对所有项目生效；在左侧添加并选中工作区后，可维护项目专属规则或屏蔽单条全局规则。</div>
                ) : null}

                {scopeMode === 'workspace' ? (
                  globalRules.length > 0 && <details className="wm-section ws-inherited-rules">
                    <summary>本项目继承的全局规则 · 可单独屏蔽（{globalRules.length} 条）</summary>
                    <ul className="wm-list">{globalRules.map((r) => renderRuleCard('global', r))}</ul>
                    <button type="button" className="btn" onClick={onManageGlobal}>前往「全局规则」页签管理 <ArrowRight size={13} aria-hidden="true" /></button>
                  </details>
                ) : <section className="wm-section">
                  {scopeMode !== 'global' && (
                    <div className="wm-section-head">
                      <strong>全局默认规则（跨项目生效）</strong>
                      <span>{globalRules.length}/{WORKSPACE_RULES_MAX_GLOBAL} 条</span>
                    </div>
                  )}
                  {globalRules.length === 0 ? (
                    <div className="wm-empty is-compact">暂无全局规则。可把「不准加依赖 / 不重构无关代码 / 必须跑测试」设成全局规则，避免每个项目重复录入。</div>
                  ) : (
                    <ul className="wm-list">{globalRules.map((r) => renderRuleCard('global', r))}</ul>
                  )}
                </section>}
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="wm-filters" role="tablist" aria-label="记忆分类筛选">
            <button type="button" className={filter === 'all' ? 'wm-filter is-active' : 'wm-filter'} onClick={() => setFilter('all')}>
              全部 ({entries.length})
            </button>
            {MEMORY_CATEGORIES.map((cat) => {
              const count = entries.filter((e) => e.category === cat).length
              return (
                <button
                  key={cat}
                  type="button"
                  className={filter === cat ? 'wm-filter is-active' : 'wm-filter'}
                  onClick={() => setFilter(cat)}
                >
                  {CATEGORY_LABEL[cat]} ({count})
                </button>
              )
            })}
          </div>

          {memDraft && (
            <section className="wm-editor" aria-label={memDraft.mode === 'create' ? '新建工作区记忆' : '编辑工作区记忆'}>
              <div className="wm-editor-row">
                <label className="field">
                  <span>分类</span>
                  <select
                    value={memDraft.category}
                    onChange={(e) => setMemDraft({ ...memDraft, category: e.target.value as MemoryCategory })}
                  >
                    {MEMORY_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat === 'context' ? `${CATEGORY_LABEL[cat]}（${cat} · 仅用户手动维护）` : `${CATEGORY_LABEL[cat]}（${cat}）`}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>条目 ID（可选，小写字母/数字/._-）</span>
                  <input
                    value={memDraft.id}
                    readOnly={memDraft.mode === 'edit'}
                    placeholder="留空由系统自动生成"
                    onChange={(e) => setMemDraft({ ...memDraft, id: e.target.value })}
                  />
                </label>
              </div>
              <label className="field">
                <span>一句话标题 *（{memDraft.title.length}/{WORKSPACE_MEMORY_MAX_TITLE_CHARS}）</span>
                <input
                  value={memDraft.title}
                  maxLength={WORKSPACE_MEMORY_MAX_TITLE_CHARS}
                  placeholder="如：Windows 下 spawn .cmd 必须先经 cli-locator 解析"
                  onChange={(e) => setMemDraft({ ...memDraft, title: e.target.value })}
                />
              </label>
              <label className="field">
                <span>关联文件相对路径（最多 {WORKSPACE_MEMORY_MAX_REFS} 个，逗号或换行分隔，用于自动检测过时）</span>
                <input
                  value={memDraft.refsText}
                  placeholder="如：src/main/backends/cli-locator.ts, src/main/runner.ts"
                  onChange={(e) => setMemDraft({ ...memDraft, refsText: e.target.value })}
                />
              </label>
              <label className="field">
                <span>正文 *（触发条件、原因与正确做法 · {memDraft.content.length}/{WORKSPACE_MEMORY_MAX_CONTENT_CHARS}）</span>
                <textarea
                  rows={4}
                  value={memDraft.content}
                  maxLength={WORKSPACE_MEMORY_MAX_CONTENT_CHARS}
                  placeholder="写清为什么会踩坑、正确做法或绝对不能破坏的约束…"
                  onChange={(e) => setMemDraft({ ...memDraft, content: e.target.value })}
                />
              </label>
              <div className="wm-editor-foot">
                <label className="wm-pin-check">
                  <input
                    type="checkbox"
                    checked={memDraft.pinned}
                    onChange={(e) => setMemDraft({ ...memDraft, pinned: e.target.checked })}
                  />
                  <span>锁定条目（pinned，防止 Agent 自动修改或删除）</span>
                </label>
                <div className="wm-editor-actions">
                  <button type="button" className="btn" onClick={() => setMemDraft(null)} disabled={busy}>取消</button>
                  <button type="button" className="btn primary" onClick={() => void saveMemDraft()} disabled={busy}>
                    {busy ? '保存中…' : '保存'}
                  </button>
                </div>
              </div>
            </section>
          )}

          <div className="wm-body">
            {!hasDir ? (
              <div className="wm-empty">请先在左侧选择或添加一个工作区目录，再查看或管理该项目的避坑记忆。</div>
            ) : memError ? (
              <div className="wm-empty is-error">{memError}</div>
            ) : loading && entries.length === 0 ? (
              <div className="wm-empty">正在加载并校验文件鲜度…</div>
            ) : filtered.length === 0 ? (
              <div className="wm-empty">
                {entries.length === 0
                  ? `当前工作区还没有记忆。队长或单兵仅在真实踩坑、发现隐性约束或收到纠正时按需沉淀（单次任务最多新建 ${WORKSPACE_MEMORY_MAX_CREATES_PER_RUN} 条，背景类仅用户手动维护），也可以点上方「新建记忆」手动录入；若要添加长期硬约束，建议切换到「开发规则」标签页。`
                  : '当前分类下没有条目。'}
              </div>
            ) : (
              <ul className="wm-list">
                {filtered.map((entry) => {
                  const state = entry.freshness.state
                  const freshnessDetail = state === 'drifted'
                    ? (entry.freshness.driftCommits
                        ? `关联文件已提交变更 +${entry.freshness.driftCommits} 次：${entry.freshness.changedRefs?.join(', ') ?? ''}`
                        : `关联文件内容已变动：${entry.freshness.changedRefs?.join(', ') ?? ''}`)
                    : state === 'broken'
                      ? `关联文件已缺失：${entry.freshness.missingRefs?.join(', ') ?? ''}`
                      : '关联文件未变动'
                  return (
                    <li key={entry.id} className="wm-card">
                      <div className="wm-card-head">
                        <span className={`wm-badge is-${entry.category}`}>{CATEGORY_LABEL[entry.category]}</span>
                        <span className={`wm-fresh is-${state}`} title={freshnessDetail}>
                          {FRESHNESS_LABEL[state]}
                          {state === 'drifted' && entry.freshness.driftCommits ? ` (+${entry.freshness.driftCommits})` : ''}
                        </span>
                        <strong className="wm-card-title">{entry.title}</strong>
                        <code className="wm-card-id">{entry.id}</code>
                        <div className="wm-card-actions">
                          <button
                            type="button"
                            className={entry.pinned ? 'icon-btn is-pinned' : 'icon-btn'}
                            onClick={() => void togglePin(entry)}
                            title={entry.pinned ? '已锁定（点此解锁）' : '未锁定（点此锁定防 Agent 改写）'}
                            aria-label={entry.pinned ? '解除锁定' : '锁定记忆'}
                          >
                            {entry.pinned ? <Pin size={13} aria-hidden="true" /> : <PinOff size={13} aria-hidden="true" />}
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            onClick={() => setMemDraft({
                              mode: 'edit',
                              id: entry.id,
                              category: entry.category,
                              title: entry.title,
                              content: entry.content,
                              refsText: entry.refs.join(', '),
                              pinned: entry.pinned
                            })}
                            title="编辑条目"
                            aria-label="编辑记忆"
                          >
                            <Pencil size={13} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            onClick={() => void removeMemEntry(entry)}
                            title="删除条目"
                            aria-label="删除记忆"
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                      <p className="wm-card-content">{entry.content}</p>
                      {entry.refs.length > 0 && (
                        <div className="wm-refs">
                          {entry.refs.map((ref) => {
                            const broken = entry.freshness.missingRefs?.includes(ref)
                            const changed = entry.freshness.changedRefs?.includes(ref)
                            return (
                              <span
                                key={ref}
                                className={broken ? 'wm-ref is-broken' : changed ? 'wm-ref is-changed' : 'wm-ref'}
                              >
                                {ref}
                              </span>
                            )
                          })}
                        </div>
                      )}
                      <div className="wm-card-meta">
                        <span>
                          来源：{entry.updatedBy.kind === 'user' ? '用户手动' : `Agent · ${entry.updatedBy.label}`}
                        </span>
                        <span>更新：{formatTime(entry.updatedAt)}</span>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  )
}
