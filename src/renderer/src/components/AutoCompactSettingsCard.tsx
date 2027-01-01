import { useState } from 'react'
import { ChevronDown, Minimize2, Save } from 'lucide-react'
import { BACKEND_IDS, type BackendId } from '../../../shared/backend-capabilities'
import { COMPACT_LIMITS, isAutoCompactRule, usesHostCompact, type AutoCompactSettings } from '../../../shared/auto-compact'
import { Menu } from '../ui/Menu'

const labels = {
  claude: ['Claude Code', '按窗口比例提前压缩。CLI 的安全上限仍然有效。'],
  codex: ['Codex', '百分比控制回合结束时的压缩。关闭后，回合内仍由 CLI 管理。'],
  opencode: ['OpenCode', '填写预留的 tokens，预留越多，压缩越早。外部服务器由其管理员配置。'],
  dsh: ['DeepSeek Harness', '须高于保留比例。CLI 还会为输出预留空间。'],
  agy: ['Agy', '可调整触发比例。当前 CLI 未提供可验证的关闭方式。'],
  zcode: ['ZCode'], pi: ['Pi'], workbuddy: ['WorkBuddy']
} as const

type Row = { mode: 'inherit' | 'on' | 'off'; threshold: string; limit: string }
type Props = { value?: AutoCompactSettings; save: (settings: AutoCompactSettings) => Promise<unknown> }

export function AutoCompactSettingsCard({ value = {}, save }: Props) {
  const [draft, setDraft] = useState<Partial<Record<BackendId, Row>>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const next = { ...value }
  let invalid = false

  function renderRow(id: BackendId) {
    const rule = value[id]
    const host = usesHostCompact(id)
    const [name, hint] = labels[id]
    const { min, max, initial, unit } = COMPACT_LIMITS[id]
    const row = draft[id] ?? {
      mode: rule?.mode ?? 'inherit',
      threshold: String(rule?.mode === 'on' ? rule.threshold : initial),
      limit: rule?.mode === 'on' && rule.tokenLimit ? String(rule.tokenLimit) : ''
    }
    const items = [
      { value: 'inherit', label: host ? '不额外压缩' : '跟随 CLI' },
      { value: 'on', label: host ? '续聊前压缩' : id === 'agy' ? '自定义阈值' : '开启' },
      ...(!host && id !== 'agy' ? [{ value: 'off', label: id === 'codex' ? '关闭回合末压缩' : '关闭' }] : [])
    ]
    const edit = (patch: Partial<Row>) => {
      setDraft(old => ({ ...old, [id]: { ...row, ...patch } }))
      setSaved(false)
      setError('')
    }
    const candidate = row.mode === 'on'
      ? { mode: row.mode, threshold: Number(row.threshold), ...(row.limit ? { tokenLimit: Number(row.limit) } : {}) }
      : { mode: row.mode }
    const bad = row.mode !== 'inherit' && !isAutoCompactRule(id, candidate)
    invalid ||= bad
    if (draft[id]) {
      if (row.mode === 'inherit') delete next[id]
      else if (isAutoCompactRule(id, candidate)) next[id] = candidate
    }
    const title = row.mode === 'off' && host ? '不额外压缩' : items.find(item => item.value === row.mode)?.label
    return (
      <div className="compact-policy" key={id} data-compact-policy={id}>
        <div className="compact-policy-desc">
          <strong>{name}</strong>
          {hint && <span className="hint">{hint}</span>}
        </div>
        <div className="compact-policy-controls">
          <Menu items={items} value={row.mode} onChange={mode => edit({ mode: mode as Row['mode'] })}
            trigger={(_, open) => (
              <button type="button" className="btn menu-trigger" aria-label={name + ' 自动压缩 ' + title}
                aria-haspopup="listbox" aria-expanded={open} disabled={saving}>
                <span className="menu-trigger-value">{title}</span><ChevronDown size={14} aria-hidden="true" />
              </button>
            )} />
          {row.mode === 'on' && (
            <label className="compact-policy-number">
              <span>{id === 'opencode' ? '预留' : id === 'codex' ? '回合末' : '占用达'}</span>
              <input type="number" aria-label={name + ' 自动压缩阈值'} min={min} max={max} step={1}
                disabled={saving} value={row.threshold} onChange={e => edit({ threshold: e.target.value })} />
              <span>{unit}</span>
            </label>
          )}
          {id === 'codex' && row.mode === 'on' && (
            <label className="compact-policy-number">
              <span>回合内</span>
              <input type="number" aria-label="Codex 回合内阈值" min={1} step={1} placeholder="跟随 CLI"
                disabled={saving} value={row.limit} onChange={e => edit({ limit: e.target.value })} />
              <span>tokens</span>
            </label>
          )}
        </div>
        {bad && <span className="field-error" role="alert">请输入 {min}–{max} 的整数{unit === '%' ? '百分比' : ''}。{id === 'codex' && '回合内阈值可留空，填写时须为正整数。'}</span>}
      </div>
    )
  }

  const nativeRows = BACKEND_IDS.filter(id => !usesHostCompact(id)).map(renderRow)
  const hostRows = BACKEND_IDS.filter(usesHostCompact).map(renderRow)
  const dirty = JSON.stringify(next) !== JSON.stringify(value) || invalid
  async function submit() {
    if (saving || invalid || !dirty) return
    setSaving(true)
    setError('')
    try {
      await save(next)
      setDraft({})
      setSaved(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }
  return (
    <section className="settings-card compact-settings">
      <h3><Minimize2 size={16} aria-hidden="true" />上下文自动压缩</h3>
      <p className="hint">原生设置在新建或重新连接的 CLI 会话中生效。选择「跟随 CLI」可撤销覆盖。</p>
      {nativeRows}
      <h4>续聊前压缩</h4>
      <p className="hint">以下后端由 AgentDeck 在下一次续聊前检查窗口占用。达到阈值时调用会话压缩，可能消耗额外 tokens。此开关不改变 CLI 自身的自动压缩。</p>
      {hostRows}
      <div className="row">
        <button type="button" className="btn primary" disabled={saving || invalid || !dirty} onClick={() => void submit()}>
          <Save size={14} />{saving ? '保存中…' : '保存压缩设置'}
        </button>
        {dirty && <button className="btn" type="button" disabled={saving} onClick={() => { setDraft({}); setError('') }}>放弃修改</button>}
        {saved && <span className="probe-ok" role="status">压缩设置已保存</span>}
        {error && <span className="field-error" role="alert">保存失败，已保留修改。{error}</span>}
      </div>
    </section>
  )
}
