import { backendHas } from '../../../../shared/backend-capabilities'
import { useRef, useState } from 'react'
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  History,
  ListChecks,
  Lock,
  Maximize2,
  Minimize2,
  Plug,
  Power,
  RefreshCw,
  RotateCcw,
  Sparkles,
  TriangleAlert,
  Type,
  Unlock,
  X,
  Zap
} from 'lucide-react'
import type {
  AgentGroup,
  AgentInfo,
  AgentModelCatalog,
  ApiPresetInfo,
  WorkerReviewSummary
} from '../../api'
import { BACKEND_IDS, CONCURRENCY_MAX } from '../../../../shared/types'
import { isPredictionAgent } from '../../../../shared/composer-prediction'
import type { McpMeta } from '../../../../shared/extensions'
import { AGENT_SWATCH_COLORS, isForgeAgent } from '../../../../shared/forge'
import { isGitAgent } from '../../../../shared/git-ui'
import { isSystemAgent, isTriageAgent } from '../../../../shared/triage'
import { THINKING_PROTOCOLS, parseThinkingLadder } from '../../../../shared/thinking'
import { resolveSubordinateIds } from '../../../../shared/team-evolution'
import {
  BACKEND_META,
  CONNECTION_BACKENDS,
  PROTOCOL_OPTIONS,
  THINKING_OPTIONS,
  isAgentDirty,
  type StudioRailTab
} from './constants'
import { RelationPicker } from './RelationPicker'
import { AgentTopologyRail } from './AgentTopologyRail'
import { ForgeAssistRail } from './ForgeAssistRail'

export interface AgentStudioProps {
  draft: AgentInfo
  original: AgentInfo | null
  isNew: boolean
  allAgents: AgentInfo[]
  groups?: AgentGroup[]
  presets: ApiPresetInfo[]
  mcpServers?: McpMeta[]
  catalog: AgentModelCatalog | null
  fetchingCatalog: boolean
  review?: WorkerReviewSummary
  activeWorkspaceDir: string
  canWriteAgents: boolean
  canManageGroups?: boolean
  saving: boolean
  railTab: StudioRailTab
  revisionsVersion: number
  onRailTabChange: (tab: StudioRailTab) => void
  onChange: (patch: Partial<AgentInfo>) => void
  onOpenGroupManager?: () => void
  onRefetchCatalog: () => void
  onBack: () => void
  onReset: () => void
  onSave: () => void
  onExportMd: (agent: AgentInfo) => void
  onToggleLock: (agent: AgentInfo) => void
  onToggleEnabled: (agent: AgentInfo, disabled: boolean) => void
  onRestorePrototype: (leaderId: string, protoId: string) => void
  onApplyPatchAndSave: (patch: Partial<AgentInfo>) => Promise<void>
  onConvertFailureToMemory: (workerName: string, note: string, childTitle: string) => Promise<void>
  onRollbackRevision: (agentId: string, revisionId: string) => Promise<boolean>
}

function PredictionAgentSettings({ draft, presets, onChange }: Pick<AgentStudioProps, 'draft' | 'presets' | 'onChange'>) {
  return (
    <div className="as-main">
      <section className="as-card">
        <div className="as-card-head">
          <div className="as-card-title">
            <h2>对话预测</h2>
            <span>用于「独立预测 Agent」。每次通过 API 预设请求一条可编辑建议，不能调用工具。</span>
          </div>
        </div>
        <div className="as-form-grid-2">
          <label className="as-field">
            <span className="as-field-label">后端</span>
            <select className="as-select" value={draft.backend} onChange={(e) => onChange({ backend: e.target.value })}>
              {BACKEND_IDS.map((id) => <option key={id} value={id}>{BACKEND_META[id]?.label ?? id}</option>)}
            </select>
          </label>
          <label className="as-field">
            <span className="as-field-label">API 预设</span>
            <select className="as-select" value={draft.presetId ?? ''} onChange={(e) => onChange({ presetId: e.target.value })}>
              <option value="">未配置</option>
              {draft.presetId && !presets.some((preset) => preset.id === draft.presetId) && (
                <option value={draft.presetId} disabled>预设已不存在</option>
              )}
              {presets.map((preset) => <option key={preset.id} value={preset.id}>{preset.name}（{preset.baseURL}）</option>)}
            </select>
          </label>
          <label className="as-field">
            <span className="as-field-label">模型</span>
            <input className="as-input as-mono" value={draft.model ?? ''} onChange={(e) => onChange({ model: e.target.value })} />
          </label>
          <label className="as-field">
            <span className="as-field-label">思考强度</span>
            <select className="as-select" value={draft.thinking ?? 'off'} onChange={(e) => onChange({ thinking: e.target.value as AgentInfo['thinking'] })}>
              {THINKING_OPTIONS.filter((option) => option.value && option.value !== 'auto').map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </label>
        </div>
        <label className="as-field">
          <span className="as-field-label">预测提示词补充</span>
          <textarea
            className="as-textarea"
            rows={2}
            value={draft.systemPrompt ?? ''}
            onChange={(e) => onChange({ systemPrompt: e.target.value })}
            placeholder="例如，保留我常用的中英文混排，优先简短口语。"
            aria-describedby="prediction-style-hint"
          />
        </label>
        <span className="as-field-hint" id="prediction-style-hint">
          此补充仅用于表达风格，经工作区同意后随预测请求发送。请勿填写敏感信息。
        </span>
      </section>
    </div>
  )
}

export function AgentStudio({
  draft,
  original,
  isNew,
  allAgents,
  groups = [],
  presets,
  mcpServers = [],
  catalog,
  fetchingCatalog,
  review,
  activeWorkspaceDir,
  canWriteAgents,
  canManageGroups = false,
  saving,
  railTab,
  revisionsVersion,
  onRailTabChange,
  onChange,
  onOpenGroupManager,
  onRefetchCatalog,
  onBack,
  onReset,
  onSave,
  onExportMd,
  onToggleLock,
  onToggleEnabled,
  onRestorePrototype,
  onApplyPatchAndSave,
  onConvertFailureToMemory,
  onRollbackRevision
}: AgentStudioProps) {
  const [promptMono, setPromptMono] = useState(true)
  const [promptExpanded, setPromptExpanded] = useState(false)
  const [protocolOpen, setProtocolOpen] = useState(() => Boolean(draft.thinkingProtocol))
  const assistRailRef = useRef<HTMLDivElement>(null)

  const jumpToRailTab = (tab: StudioRailTab) => {
    onRailTabChange(tab)
    const el = assistRailRef.current
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }

  const isSys = isSystemAgent(draft)
  const isPrediction = isPredictionAgent(draft)
  const dirty = isAgentDirty(draft, original)
  const selectedPreset = draft.presetId ? presets.find((p) => p.id === draft.presetId) : undefined
  const sortedGroups = [...groups].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)
  const selectedGroup = !isSys && draft.groupId ? sortedGroups.find((g) => g.id === draft.groupId) : undefined
  const proto = draft.derivedFrom ? allAgents.find((p) => p.id === draft.derivedFrom) : undefined
  const promptText = draft.systemPrompt ?? ''
  const promptLines = promptText ? promptText.split('\n').length : 0

  const visibleThinkingOptions = THINKING_OPTIONS.filter(
    (o) => !((isTriageAgent(draft) || isGitAgent(draft)) && o.value === 'auto')
  )

  const thinkingHint =
    draft.backend === 'opencode'
      ? 'OpenCode 暂不支持思考强度与动态分诊，请用其配置文件 variants'
      : isTriageAgent(draft)
        ? '分诊师自身建议用「关」或「低」档搭配快模型，降低分诊耗时'
        : isGitAgent(draft)
          ? 'Git 助手建议用「关」或「低」档搭配快模型，提高 Commit Message 起草速度'
          : draft.thinking === 'auto' && !backendHas(draft.backend, 'perTurnThinking')
            ? '当前后端仅支持任务启动前分诊（不支持中途热切），追问沿用首轮档位'
            : draft.thinking === 'auto'
              ? '动态档：发送前弹出两道 2s 悬浮确认条，由「分诊师」按任务难度自动定档；领队派单 thinking 属性可直接覆写'
              : draft.backend === 'zcode'
                ? '按模型的思考协议梯子就近换算（只降不升），非推理模型自动忽略'
                : draft.backend === 'agy'
                  ? '模型名自带档位后缀（如 -high）时以模型为准；留空或填基名时生效'
                  : '选「动态」时由分诊师在发送前自动定档；留空则跟随平台默认'

  const byId = new Map(allAgents.map((a) => [a.id, a]))
  // 公共·自动成员：有效名单（显式 ∪ 公共）里去掉显式勾选的部分，选人器据此展示「公共·自动」芯片
  const autoSubordinateIds = resolveSubordinateIds(draft, allAgents).filter((id) => !(draft.subordinates ?? []).includes(id))
  const attachedMcp = draft.attachedMcpServers ?? []
  const knownMcpNames = new Set(mcpServers.map((m) => m.name))
  const missingAttachedMcp = attachedMcp.filter((name) => !knownMcpNames.has(name))
  const supportsSessionMcp = backendHas(draft.backend, 'sessionMcp')
  const toggleAttachedMcp = (name: string) => {
    const next = attachedMcp.includes(name)
      ? attachedMcp.filter((item) => item !== name)
      : [...attachedMcp, name]
    onChange({ attachedMcpServers: next.length > 0 ? next : undefined })
  }

  return (
    /* 保留 dialog 与 dialog-footer 语义类，确保全页工作台 100% 兼容 smoke-ui-reliability 提交防重测试 */
    <div
      className="as-studio dialog"
      role="region"
      aria-label={isNew ? '新建 Agent' : `编辑「${draft.name || '未命名 Agent'}」`}
    >
      {/* 顶部黏性面包屑与操作栏 */}
      <header className="as-topbar">
        <div className="as-crumb">
          <button className="btn sm" type="button" onClick={onBack}>
            <ArrowLeft size={13} /> 返回 Agent 列表
          </button>
          <span className="as-crumb-sep">/</span>
          <h1 className="as-topbar-title">
            {isNew
              ? `新建「${draft.name.trim() || '未命名 Agent'}」`
              : `编辑「${draft.name.trim() || '未命名 Agent'}」`}
          </h1>
          {isSys && <span className="tm-role-tag is-derived"><Sparkles size={11} aria-hidden="true" />系统内置引擎</span>}
          {dirty && <span className="as-dirty-dot">有未保存修改</span>}
        </div>

        <div className="as-topbar-actions dialog-footer">
          {!isNew && !isSys && (
            <button className="btn sm" type="button" onClick={() => onExportMd(draft)}>
              <Download size={13} /> 导出 .md
            </button>
          )}
          <button
            className="btn sm"
            type="button"
            disabled={!dirty || saving}
            onClick={onReset}
          >
            <RotateCcw size={13} /> 还原
          </button>
          <button
            className="btn primary sm"
            type="button"
            disabled={!canWriteAgents || !draft.name.trim() || saving}
            onClick={onSave}
          >
            {saving ? '保存中…' : '保存配置'}
          </button>
        </div>
      </header>

      {/* 双栏宽屏工作台内容区 */}
      <div className="as-body">
        <div className="as-layout">
          {isPrediction && <PredictionAgentSettings draft={draft} presets={presets} onChange={onChange} />}
          {/* 左侧：4 张结构化设计卡 */}
          {!isPrediction && <div className="as-main">
            {/* 01 身份与外观 */}
            <section className="as-card">
              <div className="as-card-head">
                <div className="as-card-title">
                  <span className="as-step-num">01</span>
                  <h2>身份与外观</h2>
                  <span>名称用于委派与咨询识别，重名保存时会自动加后缀</span>
                </div>
              </div>

              <div className="as-form-grid-2">
                <label className="as-field">
                  <span className="as-field-label">Agent 名称 *</span>
                  <input
                    className="as-input"
                    value={draft.name}
                    onChange={(e) => onChange({ name: e.target.value })}
                    placeholder="如：Antigravity / 审码判官"
                    autoFocus={isNew}
                  />
                </label>
                <label className="as-field">
                  <span className="as-field-label">定位 / 头衔</span>
                  <input
                    className="as-input"
                    value={draft.role ?? ''}
                    onChange={(e) => onChange({ role: e.target.value })}
                    placeholder="如：开发领队 · 架构与拆解"
                  />
                </label>
              </div>

              <label className="as-field">
                <span className="as-field-label">
                  列表简介 / 备注
                  <span className="as-field-hint">在选人器和列表卡片中展示</span>
                </span>
                <input
                  className="as-input"
                  value={draft.note ?? ''}
                  onChange={(e) => onChange({ note: e.target.value })}
                  placeholder="如：擅长需求拆解、方案规划与并行统筹，把控整体交付质量"
                />
              </label>

              {!isSys && (
                <div className="as-field">
                  <span className="as-field-label">
                    <span>自定义分组</span>
                    <span className="as-field-hint">
                      仅用于 Agent 管理页归类展示
                      {onOpenGroupManager && (
                        <>
                          {' · '}
                          <button
                            type="button"
                            className="as-link-btn"
                            disabled={!canManageGroups}
                            onClick={onOpenGroupManager}
                          >
                            管理分组
                          </button>
                        </>
                      )}
                    </span>
                  </span>
                  <select
                    className="as-select"
                    aria-label="自定义分组"
                    value={selectedGroup ? selectedGroup.id : ''}
                    onChange={(e) => onChange({ groupId: e.target.value || undefined })}
                  >
                    <option value="">未分组</option>
                    {sortedGroups.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="as-field">
                <span className="as-field-label">
                  主题色
                  <span className="as-field-hint as-mono">{draft.color}</span>
                </span>
                <div className="as-swatches">
                  {AGENT_SWATCH_COLORS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      className={`as-swatch ${draft.color.toLowerCase() === hex.toLowerCase() ? 'is-active' : ''}`}
                      style={{ background: hex }}
                      aria-label={`选择主题色 ${hex}`}
                      onClick={() => onChange({ color: hex })}
                    />
                  ))}
                  <label className="as-custom-color" title="自定义颜色">
                    <input
                      type="color"
                      value={draft.color}
                      onChange={(e) => onChange({ color: e.target.value })}
                    />
                    <span>自定义</span>
                  </label>
                </div>
              </div>

              {!isSys && !isNew && (
                <div className="as-toggle-row">
                  <div className="as-toggle-copy">
                    <div className="as-toggle-title">
                      <Power size={13} />
                      参与协作（启用后领队才能看到并派单给它）
                    </div>
                    <div className="as-toggle-desc">
                      关闭后保留它和领队之间的编制关系，但所有领队都看不到、派不到、借不到它，也不能向它咨询；重新开启即恢复。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={!draft.disabled}
                    aria-label="切换启用状态"
                    className={`as-switch ${draft.disabled ? '' : 'is-on'}`}
                    disabled={!canWriteAgents}
                    onClick={() => onToggleEnabled(draft, !draft.disabled)}
                  />
                </div>
              )}

              {!isSys && draft.derivedFrom && !isNew && (
                <div className="as-toggle-row">
                  <div className="as-toggle-copy">
                    <div className="as-toggle-title">
                      {draft.locked ? <Lock size={13} /> : <Unlock size={13} />}
                      锁定派生分身（{draft.workspaceKeys?.length ? '工作区专属' : '全局专职'}
                      {proto ? ` · 源自 ${proto.name}` : ''}）
                    </div>
                    <div className="as-toggle-desc">
                      开启锁定后，领队不可自动调优或退役该分身；你可以随时手动解锁。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(draft.locked)}
                    aria-label="切换锁定状态"
                    className={`as-switch ${draft.locked ? 'is-on' : ''}`}
                    disabled={!canWriteAgents}
                    onClick={() => onToggleLock(draft)}
                  />
                </div>
              )}
            </section>

            {/* 02 执行引擎与思考配置 */}
            <section className="as-card">
              <div className="as-card-head">
                <div className="as-card-title">
                  <span className="as-step-num">02</span>
                  <h2>执行引擎与思考配置</h2>
                  <span>平台、API 预设、模型、思考强度与工作区模式</span>
                </div>
              </div>

              <div className="as-field">
                <span className="as-field-label">CLI 执行平台 *</span>
                <div className="as-backend-grid" role="radiogroup" aria-label="选择执行平台">
                  {BACKEND_IDS.map((b) => {
                    const meta = BACKEND_META[b] ?? { label: b, sub: b }
                    const active = draft.backend === b
                    return (
                      <button
                        key={b}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`as-backend-opt ${active ? 'is-active' : ''}`}
                        onClick={() => onChange({ backend: b })}
                      >
                        <span className="as-b-name">{meta.label}</span>
                        <span className="as-b-sub">{meta.sub}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="as-form-grid-2">
                <label className="as-field">
                  <span className="as-field-label">
                    API 预设（可选连接覆盖）
                  </span>
                  <select
                    className="as-select"
                    value={draft.presetId ?? ''}
                    onChange={(e) => onChange({ presetId: e.target.value })}
                  >
                    <option value="">不使用（走平台默认连接）</option>
                    {presets.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}（{p.baseURL}）
                      </option>
                    ))}
                  </select>
                  <span className="as-field-hint">
                    {CONNECTION_BACKENDS.includes(draft.backend)
                      ? '会话级内存注入，不改全局配置；预设须搭配模型使用'
                      : '当前平台暂不支持预设注入，绑定会保留并在切回 zcode / claude / pi 后生效'}
                  </span>
                </label>

                <div className="as-field">
                  <label className="as-field-label" htmlFor="as-model-input">
                    <span>模型名称{selectedPreset ? '（从预设拉取）' : ''}</span>
                    <span className="as-field-hint">留空 = 平台默认</span>
                  </label>
                  <div className="as-model-row">
                    <input
                      id="as-model-input"
                      className="as-input as-mono"
                      value={draft.model ?? ''}
                      onChange={(e) => onChange({ model: e.target.value })}
                      placeholder={
                        catalog?.source === 'catalog'
                          ? catalog.default ?? '平台默认'
                          : '如 glm-5.3 / sonnet / gpt-5.4'
                      }
                    />
                    <button
                      type="button"
                      className="btn"
                      disabled={fetchingCatalog || (draft.backend === 'zcode' && !draft.presetId)}
                      onClick={onRefetchCatalog}
                    >
                      <RefreshCw size={12} className={fetchingCatalog ? 'spin' : undefined} />
                      {fetchingCatalog ? '拉取中…' : '拉取'}
                    </button>
                  </div>
                  {catalog?.source !== 'catalog' && draft.backend !== 'zcode' && !draft.presetId && (
                    <span className="as-field-hint">该平台无本地模型目录，可自由填写，或选 API 预设后在线拉取</span>
                  )}
                </div>
              </div>

              {catalog && catalog.models.length > 0 && (
                <div className="as-field">
                  <span className="as-field-label">可用模型快选（单击选中或取消）</span>
                  <div className="as-model-chips">
                    {catalog.models.map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`as-model-chip ${(draft.model ?? '') === m ? 'is-active' : ''}`}
                        onClick={() => onChange({ model: (draft.model ?? '') === m ? '' : m })}
                      >
                        {m}{catalog.default === m ? ' · 默认' : ''}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="as-field">
                <span className="as-field-label">
                  思考强度
                  <span className="as-field-hint">{thinkingHint}</span>
                </span>
                <div
                  className={`as-thinking-seg ${draft.backend === 'opencode' ? 'is-disabled' : ''}`}
                  role="radiogroup"
                  aria-label="选择思考强度"
                >
                  {visibleThinkingOptions.map((o) => {
                    const active = (draft.thinking ?? '') === o.value
                    return (
                      <button
                        key={o.value || 'default'}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={draft.backend === 'opencode'}
                        title={o.label}
                        className={`as-think-opt ${active ? 'is-active' : ''}`}
                        onClick={() => onChange({ thinking: (o.value || undefined) as AgentInfo['thinking'] })}
                      >
                        {o.shortLabel}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="as-toggle-row as-concurrency-row">
                <div className="as-toggle-copy">
                  <label className="as-toggle-title" htmlFor="agent-concurrency-limit">
                    <ListChecks size={16} aria-hidden="true" /> 并发上限
                  </label>
                  <div className="as-toggle-desc" id="agent-concurrency-hint">
                    同一 Agent 同时执行的任务数，超出后排队等待
                  </div>
                </div>
                <select
                  id="agent-concurrency-limit"
                  aria-describedby="agent-concurrency-hint"
                  className="as-select as-concurrency-select"
                  value={draft.maxConcurrentTasks ?? ''}
                  onChange={(e) => onChange({ maxConcurrentTasks: e.target.value ? Number(e.target.value) : undefined })}
                >
                  <option value="">跟随全局</option>
                  {Array.from({ length: CONCURRENCY_MAX }, (_, i) => i + 1).map((n) => (
                    <option key={n} value={n}>{n} 个任务</option>
                  ))}
                </select>
              </div>

              {/* 显式展示只读共享工作区开关（非系统角色直显，绝不藏进深层折叠） */}
              {!isSys && (
                <div className="as-toggle-row is-featured">
                  <div className="as-toggle-copy">
                    <div className="as-toggle-title">只读共享工作区（sharedWorkspace）</div>
                    <div className="as-toggle-desc">
                      开启后被派单时直接共享主仓库只读查码、不建隔离 worktree（零建树开销，适合审码员、架构/安全咨询专员）
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(draft.sharedWorkspace)}
                    aria-label="切换只读共享工作区"
                    className={`as-switch ${draft.sharedWorkspace ? 'is-on' : ''}`}
                    onClick={() => onChange({ sharedWorkspace: !draft.sharedWorkspace })}
                  />
                </div>
              )}

              {/* 会话级 MCP 装配（attachedMcpServers） */}
              {!isSys && (
                <div className="as-mcp-section">
                  <div className="as-mcp-head">
                    <span className="as-mcp-title">
                      <Plug size={13} />
                      <span>会话级 MCP 装配</span>
                      {attachedMcp.length > 0 && (
                        <span className="as-mcp-count">已挂载 {attachedMcp.length}</span>
                      )}
                    </span>
                    <span className="as-field-hint">
                      {supportsSessionMcp
                        ? '会话启动时零污染按需注入，不改写本机 CLI 全局配置'
                        : '当前平台暂不支持会话级注入，勾选会保留并在切回 claude / agy / codex / pi / workbuddy 后生效'}
                    </span>
                  </div>
                  {mcpServers.length > 0 || missingAttachedMcp.length > 0 ? (
                    <div className="as-mcp-chips" role="group" aria-label="会话级 MCP 工具选择">
                      {mcpServers.map((mcp) => {
                        const active = attachedMcp.includes(mcp.name)
                        return (
                          <button
                            key={mcp.name}
                            type="button"
                            aria-pressed={active}
                            title={mcp.description || `${mcp.name} (${mcp.transport.type})`}
                            className={`as-mcp-chip ${active ? 'is-active' : ''}`}
                            onClick={() => toggleAttachedMcp(mcp.name)}
                          >
                            <span className="as-mono">{mcp.name}</span>
                            <span className="as-mcp-transport">{mcp.transport.type}</span>
                          </button>
                        )
                      })}
                      {missingAttachedMcp.map((name) => (
                        <button
                          key={`missing:${name}`}
                          type="button"
                          aria-pressed={true}
                          title="该 MCP 在共享目录中已缺失，点击移除失效引用"
                          className="as-mcp-chip is-missing"
                          onClick={() => toggleAttachedMcp(name)}
                        >
                          <span className="as-mono">{name}</span>
                          <span className="as-mcp-transport">已缺失<X size={10} aria-hidden="true" /></span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="as-mcp-empty">
                      共享库暂无 MCP 工具，可前往「扩展」添加或扫描本机 CLI 导入后在此按需装配。
                    </div>
                  )}
                </div>
              )}

              {/* 可折叠：高级思考协议 */}
              <div className="as-disclosure">
                <button
                  type="button"
                  className="as-disclosure-trigger"
                  aria-expanded={protocolOpen}
                  onClick={() => setProtocolOpen((v) => !v)}
                >
                  {protocolOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <span>高级选项：思考协议词表</span>
                  <span className="as-field-hint">
                    {draft.thinkingProtocol ? `当前：${draft.thinkingProtocol}` : '自动（按后端与模型名判断）'}
                  </span>
                </button>
                {protocolOpen && (
                  <div className="as-disclosure-body">
                    <label className="as-field">
                      <span className="as-field-label">思考协议</span>
                      <select
                        className="as-select"
                        value={draft.thinkingProtocol?.startsWith('custom:') ? 'custom' : (draft.thinkingProtocol ?? '')}
                        disabled={draft.backend === 'opencode'}
                        onChange={(e) => {
                          const v = e.target.value
                          onChange({ thinkingProtocol: v === '' ? undefined : v === 'custom' ? 'custom:' : v })
                        }}
                      >
                        {PROTOCOL_OPTIONS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                      {draft.thinkingProtocol?.startsWith('custom:') ? (() => {
                        const raw = draft.thinkingProtocol.slice('custom:'.length)
                        const parsed = parseThinkingLadder(raw)
                        return (
                          <>
                            <input
                              className="as-input as-mono"
                              value={raw}
                              placeholder="如 low, medium, high / xhigh（从低到高）"
                              onChange={(e) => onChange({ thinkingProtocol: `custom:${e.target.value}` })}
                            />
                            <span className="as-field-hint">
                              {raw.trim() ? (
                                parsed ? (
                                  <span className="as-ladder-status">
                                    <Check size={12} aria-hidden="true" />
                                    档位：{parsed.join(' → ')}
                                  </span>
                                ) : (
                                  <span className="as-ladder-status is-warn">
                                    <TriangleAlert size={12} aria-hidden="true" />
                                    无法解析档位列表（例：low, medium, high）
                                  </span>
                                )
                              ) : (
                                '填写该模型支持的档位列表（从低到高）'
                              )}
                            </span>
                          </>
                        )
                      })() : draft.thinkingProtocol && draft.thinkingProtocol !== 'auto' ? (
                        <span className="as-field-hint">
                          {THINKING_PROTOCOLS.find((p) => p.id === draft.thinkingProtocol)?.note ??
                            `协议 ${draft.thinkingProtocol}`}
                        </span>
                      ) : (
                        <span className="as-field-hint">
                          自动：优先用 CLI/模型目录公布的档位，其次按模型名匹配协议表（GLM/GPT/Claude/Gemini/DeepSeek/Kimi…）
                        </span>
                      )}
                    </label>
                  </div>
                )}
              </div>
            </section>

            {/* 03 人设与系统提示词 */}
            <section className="as-card">
              <div className="as-card-head">
                <div className="as-card-title">
                  <span className="as-step-num">03</span>
                  <h2>{isSys ? '内置引擎说明' : '人设与系统提示词'}</h2>
                  {!isSys && (
                    <span>{promptText.length} 字 · {promptLines} 行</span>
                  )}
                </div>
                {!isSys && (
                  <div className="as-card-tools">
                    <button
                      type="button"
                      className="btn sm"
                      title={promptMono ? '切换为阅读字体' : '切换为等宽字体'}
                      onClick={() => setPromptMono((v) => !v)}
                    >
                      <Type size={12} /> {promptMono ? '等宽' : '阅读'}
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      title={promptExpanded ? '收起编辑器高度' : '展开更大编辑区'}
                      onClick={() => setPromptExpanded((v) => !v)}
                    >
                      {promptExpanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
                      {promptExpanded ? '收起' : '展开'}
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => jumpToRailTab('forge')}
                    >
                      <Sparkles size={12} /> 锻造师打磨
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => jumpToRailTab('revs')}
                    >
                      <History size={12} /> 历史版本
                    </button>
                  </div>
                )}
              </div>

              {isSys ? (
                <div className="as-system-callout">
                  {isForgeAgent(draft)
                    ? '锻造师专职生成与改进 Agent，无需手动编写系统提示词——元提示词由 agent-crafter 技能提供（共享目录 skills/agent-crafter/SKILL.md，可在「扩展」页编辑）。上方的平台 / 模型 / 预设即生成引擎配置。'
                    : isGitAgent(draft)
                      ? 'Git 助手专职为内置 Git 工作台起草 Commit Message 等轻量推理，无需手动编写系统提示词。绑定 API 预设与快模型可走 HTTP 直连（约 1 秒），未绑预设自动回退 CLI。'
                      : '分诊师专职评估任务难度并分配思考强度，无需手动编写系统提示词——评估标尺由 thinking-triage 技能提供（共享目录 skills/thinking-triage/SKILL.md，可在「扩展」页编辑）。绑定 API 预设与快模型可走 HTTP 直连（约 1 秒），未绑预设自动回退 CLI。'}
                </div>
              ) : (
                <label className="as-field">
                  <textarea
                    className={`as-textarea as-prompt-editor ${promptMono ? 'is-mono' : 'is-prose'} ${promptExpanded ? 'is-expanded' : ''}`}
                    rows={promptExpanded ? 26 : 14}
                    value={promptText}
                    onChange={(e) => onChange({ systemPrompt: e.target.value })}
                    placeholder="你是资深工程师，擅长拆解任务与把控交付质量。写代码前先读现有实现、与既有风格保持一致；遇到高不确定性的设计细节，优先向可咨询专员发起 1v1 讨论获取第二意见。"
                  />
                </label>
              )}
            </section>

            {/* 04 团队协作关系配置（非系统内置角色展示） */}
            {!isSys && (
              <section className="as-card">
                <div className="as-card-head">
                  <div className="as-card-title">
                    <span className="as-step-num">04</span>
                    <h2>团队协作关系配置</h2>
                    <span>清晰划分「派活改代码」与「1v1 专项讨论」权限，同一成员可同时入选</span>
                  </div>
                </div>

                {/* 标记为队长开关：显式 isLeader，无需分配队员或头衔即认定为队长并自动纳入公共队员；关闭时沿用默认规则 */}
                <div className="as-toggle-row is-leader-featured">
                  <div className="as-toggle-copy">
                    <div className="as-toggle-title is-leader-title">
                      <Zap size={13} aria-hidden="true" />
                      标记为队长（自动纳入所有公共队员）
                    </div>
                    <div className="as-toggle-desc">
                      开启后无需分配专属队员或填写队长头衔，也直接认定为队长并自动纳入所有公共队员；保持关闭时沿用默认规则（已分配队员或定位含队长/领队字样即为队长）。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(draft.isLeader)}
                    aria-label="切换队长标记"
                    className={`as-switch ${draft.isLeader ? 'is-on' : ''}`}
                    disabled={!canWriteAgents}
                    onClick={() => onChange({ isLeader: draft.isLeader ? undefined : true })}
                  />
                </div>

                {/* 公共队员开关：开启后自动并入每位队长的有效队员清单（显式 ∪ 公共，去重），取消即全部移除 */}
                <div className="as-toggle-row is-featured">
                  <div className="as-toggle-copy">
                    <div className="as-toggle-title">公共队员（自动加入所有队长的队员清单）</div>
                    <div className="as-toggle-desc">
                      开启后无需逐个队长添加：每位队长的可驱使名单都会自动包含它（已显式添加的队长不会重复出现）。取消公共即从所有队长名单移除；停用成员仍对所有队长不可见。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(draft.isPublic)}
                    aria-label="切换公共队员"
                    className={`as-switch ${draft.isPublic ? 'is-on' : ''}`}
                    disabled={!canWriteAgents}
                    onClick={() => onChange({ isPublic: draft.isPublic ? undefined : true })}
                  />
                </div>

                <RelationPicker
                  selfId={draft.id}
                  allAgents={allAgents}
                  subordinates={draft.subordinates ?? []}
                  consultants={draft.consultants ?? []}
                  autoSubordinateIds={autoSubordinateIds}
                  isMarkedLeader={Boolean(draft.isLeader)}
                  onChangeSubordinates={(next) => onChange({ subordinates: next })}
                  onChangeConsultants={(next) => onChange({ consultants: next })}
                />

                {!isNew && draft.mutedPrototypes && draft.mutedPrototypes.length > 0 && (
                  <div className="tm-muted-protos as-muted-strip">
                    <span>已停用的通用原型（点击恢复启用）：</span>
                    {draft.mutedPrototypes.map((pid) => {
                      const mp = byId.get(pid)
                      return (
                        <button
                          key={pid}
                          type="button"
                          className="tm-muted-chip"
                          onClick={() => onRestorePrototype(draft.id, pid)}
                        >
                          {mp?.name ?? pid} · 恢复
                        </button>
                      )
                    })}
                  </div>
                )}
              </section>
            )}
          </div>}

          {/* 右侧：368px 常驻预览 & AI 辅助栏 */}
          <aside className="as-rail">
            <AgentTopologyRail
              draft={draft}
              allAgents={allAgents}
              preset={selectedPreset}
              group={selectedGroup}
            />
            {!isSys && (
              <div ref={assistRailRef}>
                <ForgeAssistRail
                  agent={draft}
                  isNew={isNew}
                  activeTab={railTab}
                  onTabChange={onRailTabChange}
                  review={review}
                  activeWorkspaceDir={activeWorkspaceDir}
                  canWriteAgents={canWriteAgents}
                  revisionsVersion={revisionsVersion}
                  onApplyPatchToDraft={onChange}
                  onApplyPatchAndSave={onApplyPatchAndSave}
                  onConvertFailureToMemory={onConvertFailureToMemory}
                  onRollbackRevision={onRollbackRevision}
                />
              </div>
            )}
          </aside>
        </div>
      </div>
    </div>
  )
}
