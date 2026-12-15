import { KeyRound, RefreshCw, X } from 'lucide-react'
import type { AgentInfo, ApiPresetInfo } from '../../api'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { isComposingKey } from '../../ui/interaction-center'
import { EmptyState } from '../../ui/EmptyState'
import type { PresetProbeStatus } from './constants'

export interface PresetsPanelProps {
  visible: boolean
  presets: ApiPresetInfo[]
  agents: AgentInfo[]
  loadState: 'loading' | 'ready' | 'error'
  error: string | null
  refreshing: boolean
  hasSnapshot: boolean
  canWritePresets: boolean
  canWriteAgents: boolean
  creatingPreset: boolean
  testingPresetId: string | null
  probeStats: Record<string, PresetProbeStatus>
  deletingPresetIds: ReadonlySet<string>
  onReload: () => void
  onAdd: () => void
  onEdit: (preset: ApiPresetInfo) => void
  onTest: (preset: ApiPresetInfo) => void
  onDelete: (id: string) => void
}

export function PresetsPanel({
  visible,
  presets,
  agents,
  loadState,
  error,
  refreshing,
  hasSnapshot,
  canWritePresets,
  canWriteAgents,
  creatingPreset,
  testingPresetId,
  probeStats,
  deletingPresetIds,
  onReload,
  onAdd,
  onEdit,
  onTest,
  onDelete
}: PresetsPanelProps) {
  return (
    <section className={`tm-section tm-presets-section ${visible ? '' : 'tm-tab-hidden'}`}>
      <div className="tm-subhead">
        <div className="tm-section-title">
          <h3><KeyRound size={14} className="tm-hicon" />API 预设</h3>
          <span className="tm-section-desc">
            全局连接档案（baseURL / 密钥），不绑定平台；Agent 选取后在它的会话里生效，不改全局配置。zcode / claude 支持注入执行。
          </span>
        </div>
        <div className="tm-section-actions">
          <button
            type="button"
            className="btn primary sm"
            onClick={onAdd}
            disabled={!canWritePresets || creatingPreset}
          >
            <KeyRound size={13} /> {creatingPreset ? '准备中…' : '新建 API 预设'}
          </button>
        </div>
      </div>

      <div className="tm-grid">
        {loadState === 'loading' && (
          <EmptyState compact icon={KeyRound} title="预设加载中" description="正在读取 API 预设。" />
        )}
        {loadState === 'error' && !hasSnapshot && (
          <EmptyState
            compact
            icon={KeyRound}
            title="预设加载失败"
            description={error ?? '无法读取 API 预设。'}
            action={
              <button className="btn" type="button" onClick={onReload}>
                <RefreshCw size={13} /> 重试
              </button>
            }
          />
        )}
        {error && hasSnapshot && (
          <div className="data-state-banner data-state-stale tm-full-span" role="status">
            <RefreshCw size={13} />
            <span>预设显示上次成功快照：{error}</span>
            <button className="btn" type="button" onClick={onReload} disabled={refreshing}>
              <RefreshCw size={12} className={refreshing ? 'spin' : ''} /> 重试
            </button>
          </div>
        )}

        {presets.map((p) => {
          const boundCount = agents.filter((a) => a.presetId === p.id).length
          const probe = probeStats[p.id]
          const isTesting = testingPresetId === p.id
          return (
            <div
              key={p.id}
              className="tm-card tm-preset-card"
              role="button"
              aria-disabled={!canWritePresets}
              tabIndex={canWritePresets ? 0 : -1}
              onClick={() => { if (canWritePresets) onEdit(p) }}
              onKeyDown={(e) => {
                if (isComposingKey(e.nativeEvent) || !canWritePresets) return
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onEdit(p)
                }
              }}
            >
              <div className="tm-card-top">
                <div className="agent-avatar tm-avatar-preset">
                  <KeyRound size={16} />
                </div>
                <div className="tm-id">
                  <div className="tm-name-row">
                    <span className="tm-name">{p.name}</span>
                    <span className="tm-role-tag is-proto">{p.protocol || 'auto'}</span>
                  </div>
                  <span className="tm-role tm-mono" title={p.baseURL}>
                    {p.baseURL} · ••••{p.apiKey.slice(-4)}
                  </span>
                </div>
                <div className="tm-acts" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="btn sm"
                    title="拉取模型列表测试连通性"
                    disabled={isTesting}
                    onClick={() => onTest(p)}
                  >
                    <RefreshCw size={12} className={isTesting ? 'spin' : undefined} />
                    {isTesting ? '拉取中…' : '测试拉取'}
                  </button>
                  <button
                    type="button"
                    className="tm-act tm-act-danger"
                    title="删除"
                    disabled={!canWriteAgents || !canWritePresets || deletingPresetIds.has(p.id)}
                    onClick={() => onDelete(p.id)}
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>

              {p.note && <p className="tm-preset-note">{p.note}</p>}

              <div className="tm-card-foot">
                <span>{boundCount > 0 ? `已被 ${boundCount} 个 Agent 绑定` : '暂未被 Agent 绑定'}</span>
                {probe ? (
                  probe.ok ? (
                    <span className="tm-probe-ok">● 连通正常 · {probe.modelCount ?? 0} 模型</span>
                  ) : (
                    <span className="tm-probe-err" title={probe.error}>● 拉取失败</span>
                  )
                ) : (
                  <span>点击编辑密钥与协议</span>
                )}
              </div>
            </div>
          )
        })}

        {loadState === 'ready' && presets.length === 0 && (
          <div className="tm-empty">
            <KeyRound size={20} />
            <span>还没有预设——新建一个，或留空让 Agent 走平台默认连接。</span>
          </div>
        )}
      </div>
    </section>
  )
}

export interface PresetEditorModalProps {
  preset: ApiPresetInfo | null
  isExisting: boolean
  canWrite: boolean
  onChange: (next: ApiPresetInfo) => void
  onClose: () => void
  onCommit: () => void
}

export function PresetEditorModal({
  preset,
  isExisting,
  canWrite,
  onChange,
  onClose,
  onCommit
}: PresetEditorModalProps) {
  const layerRef = useInteractionLayer<HTMLDivElement>({
    open: preset !== null,
    onClose,
    kind: 'modal',
    name: 'preset-editor',
    trap: true
  })

  if (!preset) return null

  return (
    <div
      className="overlay"
      ref={layerRef}
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="dialog">
        <h2>{isExisting ? '编辑 API 预设' : '新建 API 预设'}</h2>
        <label className="field">
          <span>名称 *</span>
          <input
            value={preset.name}
            onChange={(e) => onChange({ ...preset, name: e.target.value })}
            placeholder="如：智谱官方 / 某中转站"
            autoFocus
          />
        </label>
        <label className="field">
          <span>Base URL *</span>
          <input
            value={preset.baseURL}
            onChange={(e) => onChange({ ...preset, baseURL: e.target.value })}
            placeholder="https://api.z.ai/api/anthropic"
          />
        </label>
        <label className="field">
          <span>API Key *</span>
          <input
            type="password"
            value={preset.apiKey}
            onChange={(e) => onChange({ ...preset, apiKey: e.target.value })}
            placeholder="sk-…"
          />
        </label>
        <label className="field">
          <span>线协议</span>
          <select
            value={preset.protocol ?? ''}
            onChange={(e) => onChange({ ...preset, protocol: (e.target.value || undefined) as ApiPresetInfo['protocol'] })}
          >
            <option value="">自动（按 Base URL 推断）</option>
            <option value="anthropic">anthropic（/messages）</option>
            <option value="openai">openai（/chat/completions，OpenRouter 等）</option>
          </select>
        </label>
        <label className="field">
          <span>备注</span>
          <input
            value={preset.note ?? ''}
            onChange={(e) => onChange({ ...preset, note: e.target.value })}
            placeholder="如：主力高并发通道 / 备用中转"
          />
        </label>
        <div className="dialog-footer">
          <span className="hint">只存本机（userData/api-presets.json）；保存后可用「测试拉取」验证连通性</span>
          <div className="as-modal-acts">
            <button className="btn" type="button" onClick={onClose}>取消</button>
            <button
              className="btn primary"
              type="button"
              onClick={onCommit}
              disabled={!canWrite || !preset.name.trim() || !preset.baseURL.trim() || !preset.apiKey.trim()}
            >
              保存
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
