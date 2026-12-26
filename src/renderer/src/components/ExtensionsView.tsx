/**
 * 扩展页（Capability Hub v2）：
 * 释放 100% 主画布给「可交互 6 后端能力装配矩阵」，
 * 整合双源在线发现（skills.sh + 我的扩展源）、本机 CLI 反向扫描纳管、
 * 独立扩展源抽屉、右侧滑出源码/配置抽屉（含 MCP 探测）与诚实收拢的 CLI 高级抽屉（Hooks / 插件）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRight,
  ChevronDown,
  FileCode2,
  FolderOpen,
  Globe,
  Layers,
  LoaderCircle,
  Plus,
  RefreshCw,
  ScanSearch,
  Search,
  Server,
  Sparkles,
  Upload,
  X
} from 'lucide-react'
import { bridge, subscribeAgentsUpdated, useSettings, type AgentInfo } from '../api'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import { EmptyState } from '../ui/EmptyState'
import { PageHeader } from '../ui/PageHeader'
import { ui } from '../ui/interaction-center'
import { StaleBanner } from './SkillsView'
import { AssetInspectorDrawer, type InspectorTarget } from './extensions/AssetInspectorDrawer'
import { CapabilityMatrix } from './extensions/CapabilityMatrix'
import { CliAdvancedDrawer } from './extensions/CliAdvancedDrawer'
import { CliScanDrawer } from './extensions/CliScanDrawer'
import { McpJsonModal, UrlInstallModal } from './extensions/McpJsonModal'
import { OnlineDiscoverPanel } from './extensions/OnlineDiscoverPanel'
import { SourcesDrawer } from './extensions/SourcesDrawer'
import {
  buildCapabilityRows,
  filterCapabilityRows,
  type CapabilityFilter,
  type CapabilityRow,
  type MatrixBackendDef,
  type MatrixCellInfo
} from './extensions/shared/capability-model'
import { CellStateIcon, errText, type TargetStates } from './extensions/shared/ui'
import type { CliScanResult, McpMeta, McpTarget } from '../../../shared/extensions'
import type { SkillMeta, SkillTarget } from '../../../shared/skills'
import { isSystemAgent } from '../../../shared/triage'

export function ExtensionsView() {
  const { settings, refresh: refreshSettings, loading: settingsLoading } = useSettings()

  const [root, setRoot] = useState('')
  const [skills, setSkills] = useState<SkillMeta[]>([])
  const [skillTargets, setSkillTargets] = useState<SkillTarget[]>([])
  const [skillStates, setSkillStates] = useState<TargetStates>({})
  const [skillsLoaded, setSkillsLoaded] = useState(false)
  const [skillsError, setSkillsError] = useState<string | null>(null)
  const [skillTargetsLoaded, setSkillTargetsLoaded] = useState(false)
  const [skillTargetsError, setSkillTargetsError] = useState<string | null>(null)

  const [servers, setServers] = useState<McpMeta[]>([])
  const [mcpTargets, setMcpTargets] = useState<McpTarget[]>([])
  const [mcpStates, setMcpStates] = useState<TargetStates>({})
  const [mcpLoaded, setMcpLoaded] = useState(false)
  const [mcpError, setMcpError] = useState<string | null>(null)
  const [mcpTargetsLoaded, setMcpTargetsLoaded] = useState(false)
  const [mcpTargetsError, setMcpTargetsError] = useState<string | null>(null)

  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [sourcesCount, setSourcesCount] = useState<number | null>(null)
  const [scanSummary, setScanSummary] = useState<CliScanResult | null>(null)

  const [reloading, setReloading] = useState(true)
  const [busy, setBusy] = useState(false)

  // 搜索 / 筛选 / 发现区展开态
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<CapabilityFilter>('all')
  const [discoverOpen, setDiscoverOpen] = useState(false)

  // 菜单 / 抽屉 / 弹窗
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const addMenuRef = useRef<HTMLDivElement>(null)
  const [inspector, setInspector] = useState<InspectorTarget | null>(null)
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [scanOpen, setScanOpen] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [mcpJsonOpen, setMcpJsonOpen] = useState(false)
  const [urlInstallOpen, setUrlInstallOpen] = useState(false)

  const requestRef = useRef(0)

  useInteractionLayer<HTMLDivElement>({
    open: addMenuOpen,
    onClose: () => setAddMenuOpen(false),
    kind: 'popover',
    name: 'add-capability-menu',
    closeOnOutside: true,
    autoFocus: false,
    layerRef: addMenuRef
  })

  const refreshScanBadge = useCallback(async () => {
    const fn = bridge?.sources?.scanLocal
    if (typeof fn !== 'function') return
    try {
      const res = await fn()
      setScanSummary(res)
    } catch {
      // 徽标预扫描失败不打扰主视图
    }
  }, [])

  const refreshAll = useCallback(async () => {
    const req = ++requestRef.current
    setReloading(true)
    const [
      skillsListRes,
      skillsTargetsRes,
      mcpListRes,
      mcpTargetsRes,
      agentsRes,
      sourcesRes
    ] = await Promise.allSettled([
      bridge.skills.list(),
      bridge.skills.targets(),
      bridge.mcp.list(),
      bridge.mcp.targets(),
      bridge.agents.list(),
      bridge.sources.list()
    ])
    if (req !== requestRef.current) return

    if (skillsListRes.status === 'fulfilled') {
      setRoot(skillsListRes.value.root)
      setSkills([...skillsListRes.value.skills])
      setSkillsLoaded(true)
      setSkillsError(null)
    } else {
      setSkillsError(errText(skillsListRes.reason))
    }

    if (skillsTargetsRes.status === 'fulfilled') {
      setSkillTargets([...skillsTargetsRes.value.targets])
      setSkillStates({ ...skillsTargetsRes.value.states })
      setSkillTargetsLoaded(true)
      setSkillTargetsError(null)
    } else {
      setSkillTargetsError(errText(skillsTargetsRes.reason))
    }

    if (mcpListRes.status === 'fulfilled') {
      setServers([...mcpListRes.value.servers])
      setMcpLoaded(true)
      setMcpError(null)
    } else {
      setMcpError(errText(mcpListRes.reason))
    }

    if (mcpTargetsRes.status === 'fulfilled') {
      setMcpTargets([...mcpTargetsRes.value.targets])
      setMcpStates({ ...mcpTargetsRes.value.states })
      setMcpTargetsLoaded(true)
      setMcpTargetsError(null)
    } else {
      setMcpTargetsError(errText(mcpTargetsRes.reason))
    }

    if (agentsRes.status === 'fulfilled') {
      setAgents([...agentsRes.value])
    }
    if (sourcesRes.status === 'fulfilled') {
      setSourcesCount(sourcesRes.value.sources.length)
    }

    setReloading(false)
    void refreshScanBadge()
  }, [refreshScanBadge])

  useEffect(() => { void refreshAll() }, [settings?.sharedDir, refreshAll])
  useEffect(() => subscribeAgentsUpdated((next) => setAgents(next)), [])
  useEffect(() => () => { requestRef.current++ }, [])

  const retryAll = () => {
    if (!settings) void refreshSettings()
    void refreshAll()
  }

  /** 共享目录已知且对应资产库至少成功读出过一次才放行写操作 */
  const dirKnown = Boolean(settings)
  const globalWritesBlocked = !dirKnown || (!skillsLoaded && !mcpLoaded)
  const skillWritesBlocked = !dirKnown || !skillsLoaded
  const mcpWritesBlocked = !dirKnown || !mcpLoaded

  const assignableAgents = useMemo(() => agents.filter((a) => !isSystemAgent(a)), [agents])
  const installedSkillNames = useMemo(() => new Set(skills.map((s) => s.name)), [skills])

  const allRows = useMemo(() => buildCapabilityRows({
    skills,
    servers,
    skillTargets,
    skillStates,
    skillTargetsLoaded,
    mcpTargets,
    mcpStates,
    mcpTargetsLoaded,
    agents
  }), [skills, servers, skillTargets, skillStates, skillTargetsLoaded, mcpTargets, mcpStates, mcpTargetsLoaded, agents])

  const visibleRows = useMemo(
    () => filterCapabilityRows(allRows, filter, query),
    [allRows, filter, query]
  )

  const counts = useMemo(() => ({
    all: allRows.length,
    skill: skills.length,
    mcp: servers.length,
    outdated: allRows.filter((r) => r.hasOutdated).length,
    attached: allRows.filter((r) => r.attachedAgents.length > 0).length
  }), [allRows, skills.length, servers.length])

  const unmanagedCount = useMemo(
    () => scanSummary?.items.filter((item) => !item.alreadyManaged).length ?? 0,
    [scanSummary]
  )

  const handleToggleCell = async (row: CapabilityRow, backend: MatrixBackendDef, cell: MatrixCellInfo) => {
    if (cell.visualState === 'session') {
      ui.toast.info('该后端通过 AgentDeck 会话级零污染注入，请在最右列「绑定 Agent」勾选！')
      return
    }
    if (cell.visualState === 'none' || !cell.targetId || busy) return
    if (row.kind === 'skill' && skillWritesBlocked) return
    if (row.kind === 'mcp' && mcpWritesBlocked) return

    setBusy(true)
    try {
      if (row.kind === 'skill') {
        if (cell.visualState === 'synced' || cell.visualState === 'shared') {
          await bridge.skills.uninstall(row.name, cell.targetId)
          ui.toast.success(
            cell.targetId === 'agents'
              ? `已从 ~/.agents/skills 共享位卸载「${row.name}」`
              : `已从 ${backend.label} 卸载「${row.name}」`
          )
        } else {
          await bridge.skills.install(row.name, cell.targetId)
          ui.toast.success(
            cell.targetId === 'agents'
              ? `已同步「${row.name}」到 ~/.agents/skills 共享位`
              : `已同步「${row.name}」到 ${backend.label}`
          )
        }
      } else {
        if (cell.visualState === 'synced') {
          await bridge.mcp.uninstall(row.name, cell.targetId)
          ui.toast.success(`已从 ${backend.label} 卸载「${row.name}」`)
        } else {
          const result = await bridge.mcp.install(row.name, cell.targetId)
          if (result.ok === false) ui.toast.info(result.error ?? '该目标不支持此服务器类型，已跳过')
          else ui.toast.success(`已同步「${row.name}」到 ${backend.label}（已保留 .agentdeck-bak）`)
        }
      }
      await refreshAll()
    } catch (e) {
      ui.toast.error('同步失败: ' + errText(e))
    } finally {
      setBusy(false)
    }
  }

  const handleBatchSyncBackend = async (backend: MatrixBackendDef) => {
    if (busy || globalWritesBlocked) return
    const tasks = new Map<string, { kind: 'skill' | 'mcp'; name: string; targetId: string }>()
    for (const row of allRows) {
      if (row.kind === 'skill' && skillWritesBlocked) continue
      if (row.kind === 'mcp' && mcpWritesBlocked) continue
      const cell = row.cells[backend.id]
      if (cell.visualState === 'outdated' && cell.targetId) {
        tasks.set(`${row.kind}:${row.name}:${cell.targetId}`, { kind: row.kind, name: row.name, targetId: cell.targetId })
      }
    }
    if (tasks.size === 0) {
      ui.toast.info(`${backend.short} 当前所有资产均已是最新同步态`)
      return
    }
    setBusy(true)
    let synced = 0
    try {
      for (const task of tasks.values()) {
        if (task.kind === 'skill') {
          await bridge.skills.install(task.name, task.targetId)
          synced++
        } else {
          const res = await bridge.mcp.install(task.name, task.targetId)
          if (res.ok !== false) synced++
        }
      }
      await refreshAll()
      ui.toast.success(`已为 ${backend.short} 批量重同步 ${synced} 项差异资产`)
    } catch (e) {
      ui.toast.error('批量重同步失败: ' + errText(e))
      await refreshAll()
    } finally {
      setBusy(false)
    }
  }

  const handleToggleSkillTarget = async (name: string, targetId: string) => {
    if (busy || skillWritesBlocked) return
    setBusy(true)
    try {
      const state = skillStates[name]?.[targetId] ?? 'missing'
      if (state === 'in-sync') await bridge.skills.uninstall(name, targetId)
      else await bridge.skills.install(name, targetId)
      await refreshAll()
    } catch (e) {
      ui.toast.error('同步失败: ' + errText(e))
    } finally {
      setBusy(false)
    }
  }

  const handleToggleMcpTarget = async (name: string, targetId: string) => {
    if (busy || mcpWritesBlocked) return
    setBusy(true)
    try {
      const state = mcpStates[name]?.[targetId] ?? 'missing'
      if (state === 'in-sync') await bridge.mcp.uninstall(name, targetId)
      else {
        const res = await bridge.mcp.install(name, targetId)
        if (res.ok === false) ui.toast.info(res.error ?? '该目标不支持此服务器类型，已跳过')
      }
      await refreshAll()
    } catch (e) {
      ui.toast.error('安装失败: ' + errText(e))
    } finally {
      setBusy(false)
    }
  }

  const handleToggleAgentAttach = async (mcpName: string, agentId: string) => {
    if (mcpWritesBlocked) return
    try {
      const current = await bridge.agents.list().catch(() => agents)
      const next = current.map((agent) => {
        if (agent.id !== agentId) return agent
        const prevList = agent.attachedMcpServers ?? []
        const has = prevList.includes(mcpName)
        const updatedList = has ? prevList.filter((item) => item !== mcpName) : [...prevList, mcpName]
        const clone: AgentInfo = { ...agent }
        if (updatedList.length > 0) clone.attachedMcpServers = updatedList
        else delete clone.attachedMcpServers
        return clone
      })
      const saved = await bridge.agents.save(next)
      setAgents([...saved])
      ui.toast.success(`已更新「${mcpName}」的会话级 Agent 挂载`)
    } catch (e) {
      ui.toast.error('更新 Agent 挂载失败: ' + errText(e))
    }
  }

  const handleImportSkillDir = async () => {
    if (skillWritesBlocked) {
      ui.toast.error('共享目录未知，暂时不能导入技能。')
      return
    }
    const dir = await bridge.pickDir()
    if (!dir) return
    try {
      const meta = await bridge.skills.import(dir)
      await refreshAll()
      setInspector({ kind: 'skill', name: meta.name })
      ui.toast.success(`已导入技能「${meta.name}」`)
    } catch (e) {
      ui.toast.error('导入失败: ' + errText(e))
    }
  }

  const handleInspect = (row: CapabilityRow) => {
    if (row.kind === 'skill') setInspector({ kind: 'skill', name: row.name })
    else setInspector({ kind: 'mcp', server: row.mcp ?? null })
  }

  // 当主列表刷新后，若抽屉里正在查看 MCP，同步更新其 McpMeta 引用
  useEffect(() => {
    if (!inspector || inspector.kind !== 'mcp' || !inspector.server) return
    const latest = servers.find((s) => s.name === inspector.server!.name)
    if (latest && latest !== inspector.server) {
      setInspector({ kind: 'mcp', server: latest })
    }
  }, [servers, inspector])

  const initialLoading = !skillsLoaded && !mcpLoaded && reloading
  const initialFailed = !skillsLoaded && !mcpLoaded && !reloading && (skillsError !== null || mcpError !== null)

  const headerNode = (
    <PageHeader
      title="扩展"
      icon={<Layers size={16} />}
      count={skillsLoaded || mcpLoaded ? allRows.length : undefined}
      metadata={
        <button
          type="button"
          className="skills-root-link ch-root-chip"
          onClick={() => void bridge.skills.openDir()}
          title="在文件管理器中打开共享目录"
        >
          <FolderOpen size={13} />
          <span>{root || settings?.sharedDir || '~/.agentdeck'}</span>
        </button>
      }
      actions={
        <div className="ch-header-actions">
          <button
            type="button"
            className="btn"
            onClick={() => setSourcesOpen(true)}
          >
            <Globe size={14} />
            <span>扩展源</span>
            {sourcesCount !== null && <span className="ch-btn-count">{sourcesCount}</span>}
          </button>
          <div className="ch-add-menu-wrap" ref={addMenuRef}>
            <button
              type="button"
              className="btn primary"
              aria-haspopup="menu"
              aria-expanded={addMenuOpen}
              disabled={globalWritesBlocked}
              onClick={() => setAddMenuOpen((prev) => !prev)}
            >
              <Plus size={14} />
              <span>添加能力</span>
              <ChevronDown size={13} />
            </button>
            {addMenuOpen && (
              <div className="ch-popover ch-add-menu" role="menu" aria-label="添加能力到共享库">
                <div className="ch-pop-head">
                  <span className="ch-pop-title">添加能力到共享库</span>
                </div>
                <button
                  type="button"
                  role="menuitem"
                  className="ch-pop-opt"
                  disabled={skillWritesBlocked}
                  onClick={() => { setAddMenuOpen(false); setInspector({ kind: 'skill', name: null }) }}
                >
                  <Sparkles size={13} className="ch-accent-icon" />
                  <span className="ch-pop-agent-name">新建技能（SKILL.md）</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ch-pop-opt"
                  disabled={mcpWritesBlocked}
                  onClick={() => { setAddMenuOpen(false); setInspector({ kind: 'mcp', server: null }) }}
                >
                  <Server size={13} className="ch-teal-icon" />
                  <span className="ch-pop-agent-name">新建 MCP 服务器</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ch-pop-opt"
                  disabled={mcpWritesBlocked}
                  onClick={() => { setAddMenuOpen(false); setMcpJsonOpen(true) }}
                >
                  <FileCode2 size={13} />
                  <span className="ch-pop-agent-name">粘贴 MCP JSON 片段导入</span>
                  <span className="ch-pop-backend">Claude/Cursor</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ch-pop-opt"
                  disabled={skillWritesBlocked}
                  onClick={() => { setAddMenuOpen(false); setUrlInstallOpen(true) }}
                >
                  <Globe size={13} />
                  <span className="ch-pop-agent-name">从 Git URL 一键安装技能</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ch-pop-opt"
                  disabled={skillWritesBlocked}
                  onClick={() => { setAddMenuOpen(false); void handleImportSkillDir() }}
                >
                  <Upload size={13} />
                  <span className="ch-pop-agent-name">从本地目录导入技能…</span>
                </button>
              </div>
            )}
          </div>
        </div>
      }
    />
  )

  return (
    <div className="skills-view page-surface ext-view ch-view">
      {headerNode}

      <div className="page-content market-content ext-content ch-scroll">
        <div className="ch-container">
          {initialLoading ? (
            <EmptyState
              icon={LoaderCircle}
              title="能力资产加载中"
              description="正在读取共享目录中的技能与 MCP 服务器定义。"
            />
          ) : initialFailed ? (
            <EmptyState
              icon={Layers}
              title="能力资产读取失败"
              description={`${skillsError ?? mcpError}；共享目录位置未知或结果不可信，因此新建、导入与同步暂时不可用。`}
              action={
                <button className="btn" type="button" onClick={retryAll}>
                  <RefreshCw size={14} /> 重试
                </button>
              }
            />
          ) : (
            <>
              {/* 顶部单行命令搜索 + 反向扫描纳管 */}
              <div className="ch-omni-row ext-tabs">
                <label className="ch-omni-search">
                  <Search size={15} className="ch-search-icon" aria-hidden="true" />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜索已安装能力，或输入关键词从 skills.sh / 扩展源在线发现…"
                    aria-label="搜索能力资产"
                  />
                  {query && (
                    <button
                      type="button"
                      className="btn ghost ch-btn-xs"
                      aria-label="清空搜索"
                      onClick={() => setQuery('')}
                    >
                      <X size={12} />
                    </button>
                  )}
                  <button
                    type="button"
                    className={`ch-inline-discover-btn ${discoverOpen ? 'active' : ''}`}
                    aria-expanded={discoverOpen}
                    onClick={() => setDiscoverOpen((prev) => !prev)}
                  >
                    <Sparkles size={13} />
                    <span>在线发现</span>
                  </button>
                </label>

                <button
                  type="button"
                  className="btn ch-scan-btn"
                  onClick={() => setScanOpen(true)}
                >
                  <ScanSearch size={14} />
                  <span>扫描本机 CLI 纳管</span>
                  {unmanagedCount > 0 && <span className="ch-pill accent">{unmanagedCount} 未纳管</span>}
                </button>
              </div>

              {/* 陈旧快照与共享目录未知提示 */}
              {skillsError && (
                <StaleBanner
                  marker="skills"
                  label={skillsLoaded ? '显示上次成功的技能库快照' : '技能库读取失败'}
                  error={skillsError}
                  onRetry={retryAll}
                  busy={reloading}
                />
              )}
              {skillTargetsError && (
                <StaleBanner
                  marker="skill-targets"
                  label={skillTargetsLoaded ? '显示上次成功的技能同步状态' : '技能同步状态读取失败'}
                  error={skillTargetsError}
                  onRetry={retryAll}
                  busy={reloading}
                />
              )}
              {mcpError && (
                <StaleBanner
                  marker="mcp"
                  label={mcpLoaded ? '显示上次成功的 MCP 快照' : 'MCP 列表读取失败'}
                  error={mcpError}
                  onRetry={retryAll}
                  busy={reloading}
                />
              )}
              {mcpTargetsError && (
                <StaleBanner
                  marker="mcp-targets"
                  label={mcpTargetsLoaded ? '显示上次成功的 MCP 同步状态' : 'MCP 同步状态读取失败'}
                  error={mcpTargetsError}
                  onRetry={retryAll}
                  busy={reloading}
                />
              )}
              {(globalWritesBlocked || skillWritesBlocked || mcpWritesBlocked) && !settingsLoading && (
                <div className="ch-writes-blocked" data-ext-writes-blocked role="status">
                  <span>
                    {!dirKnown
                      ? '共享目录未知：写操作（新建 / 导入 / 编辑 / 删除 / 同步 / Agent 挂载）已停用，重试读取设置成功后再操作。'
                      : skillWritesBlocked
                        ? '技能库位置未知或读取失败：技能写操作已停用，请重试读取。'
                        : 'MCP 列表读取失败：MCP 写操作已停用，请重试读取。'}
                  </span>
                  <button type="button" className="btn ch-btn-xs" onClick={retryAll}>
                    <RefreshCw size={12} /> 重试
                  </button>
                </div>
              )}

              {/* 筛选胶囊条 */}
              <div className="ch-filter-strip">
                <div className="ch-filter-pills" role="group" aria-label="能力筛选">
                  <button
                    type="button"
                    className={`ch-f-pill ${filter === 'all' ? 'active' : ''}`}
                    data-cap-filter="all"
                    onClick={() => setFilter('all')}
                  >
                    <span>全部</span>
                    <span className="ch-cnt">{counts.all}</span>
                  </button>
                  <button
                    type="button"
                    className={`ch-f-pill ${filter === 'skill' ? 'active' : ''}`}
                    data-cap-filter="skill"
                    onClick={() => setFilter('skill')}
                  >
                    <span>技能 Skills</span>
                    <span className="ch-cnt">{counts.skill}</span>
                  </button>
                  <button
                    type="button"
                    className={`ch-f-pill ${filter === 'mcp' ? 'active' : ''}`}
                    data-cap-filter="mcp"
                    onClick={() => setFilter('mcp')}
                  >
                    <span>工具 MCP</span>
                    <span className="ch-cnt">{counts.mcp}</span>
                  </button>
                  <span className="ch-f-sep" aria-hidden="true" />
                  <button
                    type="button"
                    className={`ch-f-pill ${filter === 'outdated' ? 'active' : ''}`}
                    data-cap-filter="outdated"
                    onClick={() => setFilter('outdated')}
                  >
                    <span>有差异需同步</span>
                    <span className={`ch-cnt ${counts.outdated > 0 ? 'is-warn' : ''}`}>{counts.outdated}</span>
                  </button>
                  <button
                    type="button"
                    className={`ch-f-pill ${filter === 'attached' ? 'active' : ''}`}
                    data-cap-filter="attached"
                    onClick={() => setFilter('attached')}
                  >
                    <span>已绑定 Agent</span>
                    <span className="ch-cnt">{counts.attached}</span>
                  </button>
                </div>
                <span className="ch-filter-hint">
                  点矩阵格同步/卸载 · 点能力名编辑源码 · 点最右列按 Agent 挂载
                </span>
              </div>

              {/* 按需展开的在线发现双源面板 */}
              {discoverOpen && (
                <OnlineDiscoverPanel
                  query={query}
                  installedSkillNames={installedSkillNames}
                  writesBlocked={skillWritesBlocked}
                  onImported={refreshAll}
                  onOpenSources={() => setSourcesOpen(true)}
                  onOpenUrlInstall={() => setUrlInstallOpen(true)}
                  onClose={() => setDiscoverOpen(false)}
                />
              )}

              {/* 主角：6 后端能力装配矩阵 */}
              <CapabilityMatrix
                allRows={allRows}
                visibleRows={visibleRows}
                totalSkillCount={skills.length}
                totalMcpCount={servers.length}
                assignableAgents={assignableAgents}
                busy={busy}
                skillWritesBlocked={skillWritesBlocked}
                mcpWritesBlocked={mcpWritesBlocked}
                globalWritesBlocked={globalWritesBlocked}
                onToggleCell={(row, backend, cell) => void handleToggleCell(row, backend, cell)}
                onBatchSyncBackend={(backend) => void handleBatchSyncBackend(backend)}
                onInspect={handleInspect}
                onToggleAgentAttach={handleToggleAgentAttach}
                onOpenDiscover={() => setDiscoverOpen(true)}
                onOpenScan={() => setScanOpen(true)}
                onCreateSkill={() => setInspector({ kind: 'skill', name: null })}
                onCreateMcp={() => setInspector({ kind: 'mcp', server: null })}
              />

              {/* 底部精简图例 + 诚实收拢的高级入口 */}
              <footer className="ch-matrix-footer">
                <div className="ch-legend" aria-label="矩阵状态符号图例">
                  <span><b className="st-synced" aria-hidden="true"><CellStateIcon state="synced" /></b> 已同步</span>
                  <span><b className="st-missing" aria-hidden="true"><CellStateIcon state="missing" /></b> 未安装</span>
                  <span><b className="st-outdated" aria-hidden="true"><CellStateIcon state="outdated" /></b> 有差异</span>
                  <span><b className="st-shared" aria-hidden="true"><CellStateIcon state="shared" /></b> 共享位生效</span>
                  <span><b className="st-session" aria-hidden="true"><CellStateIcon state="session" /></b> 仅会话注入</span>
                  <span><b className="st-none" aria-hidden="true"><CellStateIcon state="none" /></b> 不支持</span>
                </div>
                <button
                  type="button"
                  className="btn ch-advanced-entry"
                  onClick={() => setAdvancedOpen(true)}
                >
                  <span>CLI 高级管理 · Hooks / 插件</span>
                  <ArrowRight size={14} aria-hidden="true" />
                </button>
              </footer>
            </>
          )}
        </div>
      </div>

      {/* 滑出抽屉与模态弹窗 */}
      <AssetInspectorDrawer
        target={inspector}
        skillTargets={skillTargets}
        skillStates={skillStates}
        skillTargetsLoaded={skillTargetsLoaded}
        mcpTargets={mcpTargets}
        mcpStates={mcpStates}
        mcpTargetsLoaded={mcpTargetsLoaded}
        assignableAgents={assignableAgents}
        skillWritesBlocked={skillWritesBlocked}
        mcpWritesBlocked={mcpWritesBlocked}
        onClose={() => setInspector(null)}
        onChanged={refreshAll}
        onToggleSkillTarget={handleToggleSkillTarget}
        onToggleMcpTarget={handleToggleMcpTarget}
        onToggleAgentAttach={handleToggleAgentAttach}
      />

      <CliScanDrawer
        open={scanOpen}
        initialResult={scanSummary}
        writesBlocked={globalWritesBlocked}
        onClose={() => setScanOpen(false)}
        onImported={refreshAll}
      />

      <SourcesDrawer
        open={sourcesOpen}
        onClose={() => setSourcesOpen(false)}
        onChanged={() => void refreshAll()}
      />

      <CliAdvancedDrawer
        open={advancedOpen}
        onClose={() => setAdvancedOpen(false)}
      />

      <McpJsonModal
        open={mcpJsonOpen}
        writesBlocked={mcpWritesBlocked}
        onClose={() => setMcpJsonOpen(false)}
        onImported={refreshAll}
      />

      <UrlInstallModal
        open={urlInstallOpen}
        writesBlocked={skillWritesBlocked}
        onClose={() => setUrlInstallOpen(false)}
        onInstalled={refreshAll}
      />
    </div>
  )
}
