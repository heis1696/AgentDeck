import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { CONCURRENCY_MAX, CONCURRENCY_MIN, DEFAULT_SETTINGS, type AppSettings, type ChatPalette, type Skin } from '../../../shared/types'
import type { PredictionMode } from '../../../shared/composer-prediction'
import {
  DEFAULT_CONSULT_CONFIRM_SECONDS,
  DEFAULT_MAX_CONSULTS_PER_TASK,
  MAX_CONSULT_CONFIRM_SECONDS,
  MIN_CONSULT_CONFIRM_SECONDS,
  resolveConsultMode,
  type ConsultMode
} from '../../../shared/consult'
import {
  DEFAULT_INNER_COUNCIL_MAX_MEMBERS,
  INNER_COUNCIL_MAX_MEMBERS_MAX,
  INNER_COUNCIL_MAX_MEMBERS_MIN
} from '../../../shared/inner-council'
import { DEFAULT_MAX_BORROWS_PER_TASK, MAX_BORROWS_PER_TASK_LIMIT } from '../../../shared/borrow'
import { WORKSPACE_RULES_INJECT_CEILING_CHARS, WORKSPACE_RULES_INJECT_MAX_CHARS, WORKSPACE_RULES_INJECT_MIN_CHARS } from '../../../shared/workspace-rules'
import { bridge, useSettings, worktreesInspect, worktreesPrune, type WorktreeInspectReport } from '../api'
import { Palette, Play, Bell, Check, ChevronDown, ChevronUp, Timer, Network, ShieldCheck, FolderCog, FolderOpen, LoaderCircle, PlugZap, RefreshCw, Save, Settings, Search, X, Download, Terminal, SlidersHorizontal, Database } from 'lucide-react'
import { Menu, type MenuItem } from '../ui/Menu'
import { PageHeader } from '../ui/PageHeader'
import { EmptyState } from '../ui/EmptyState'
import { AutoCompactSettingsCard } from './AutoCompactSettingsCard'
import { BrowserAgentSettings } from './BrowserAgentSettings'
import { RuntimeView } from './RuntimeView'
import { UpdatePanel } from './UpdatePanel'
import { SettingsMemoryProtectionField } from './MemoryBudgetFields'
import { REVIEW_INTERVAL_OPTIONS, readReviewInterval, writeReviewInterval, type ReviewInterval } from './task/IssueReviewReminder'
import { ui, isComposingKey } from '../ui/interaction-center'

const describe = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/**
 * 下拉字段：标签与自定义按钮之间用显式关联（aria-labelledby），**不再用 <label> 包裹**。
 *
 * <label> 的激活行为会转发给内部第一个可标记元素（按钮也是），于是标签区——
 * 包括按钮上方那段留白——全部变成按钮的命中区：视觉边界 36px，实际可点 60px+。
 * 这里把标签降级为普通文本并显式关联，保证「可见边界 = 命中区」。
 */
function MenuField({ label, value, items, onChange, hint }: {
  label: string
  value: string
  items: MenuItem[]
  onChange: (value: string) => void
  hint?: ReactNode
}) {
  const labelId = useId()
  const valueId = useId()
  const current = items.find((item) => item.value === value)
  return (
    <div className="field">
      <span className="field-label" id={labelId}>{label}</span>
      <Menu
        items={items}
        value={value}
        onChange={onChange}
        trigger={(cur, open) => (
          <button
            className="btn menu-trigger"
            type="button"
            aria-labelledby={`${labelId} ${valueId}`}
            aria-haspopup="listbox"
            aria-expanded={open}
          >
            <span className="menu-trigger-value" id={valueId}>{cur?.label ?? current?.label ?? value}</span>
            <span className="menu-caret" aria-hidden="true">{open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}</span>
          </button>
        )}
      />
      {hint}
    </div>
  )
}

/** 滑杆字段：普通 label 只负责把焦点交给滑杆，点击标签不得改动当前值 */
function RangeField({ label, value, min, max, hint, onChange }: {
  label: string
  value: number
  min: number
  max: number
  hint?: string
  onChange: (value: number) => void
}) {
  const id = useId()
  const progress = min === max ? 0 : Math.round(((value - min) / (max - min)) * 100)
  return (
    <div className="field">
      <div className="field-label-row">
        <label className="field-label" htmlFor={id}>{label}</label>
        <span className="field-value mono" data-range-value>{value}</span>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={1}
        value={value}
        style={{ '--range-progress': `${progress}%` } as CSSProperties}
        aria-valuetext={`${value}（范围 ${min} 到 ${max}）`}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <div className="field-scale" aria-hidden="true"><span>{min}</span><span>{max}</span></div>
      {hint && <span className="hint">{hint}</span>}
    </div>
  )
}

/** 聊天渲染配色 4 方案（DOM 结构对齐视觉原型 docs/preview/chat-colorful-v1.html 的 .chat-palette-grid；
 *  色板与样式全部由 tokens.css / polish/chat-render.css 令牌驱动，这里零硬编码色值） */
const CHAT_PALETTE_OPTIONS: Array<{ value: ChatPalette; label: string; desc: string; tag?: string }> = [
  { value: 'prism', label: '棱镜语义彩绘', desc: '宝石系多色分层，长文护眼', tag: '默认' },
  { value: 'neon', label: '赛博霓虹高饱和', desc: '高饱和霓虹撞色与微光质感' },
  { value: 'pastel', label: '柔彩粉笔', desc: 'Catppuccin 糖果风，温和轻快' },
  { value: 'minimal', label: '素雅极简', desc: '克制单色编辑感，专注纯文本' }
]

/** 界面主题 5 套：预览卡自带 data-skin，直接用该主题的真实令牌渲染（样式见 polish/skin-effects.css） */
const SKIN_OPTIONS: Array<{ value: Skin; label: string; desc: string }> = [
  { value: 'obsidian', label: '曜石', desc: '冷灰分层，钴蓝主色' },
  { value: 'deck', label: '指挥甲板', desc: '石墨蓝绿，琥珀主色，小圆角' },
  { value: 'aurora', label: '极光玻璃', desc: '流动极光，半透明卡片' },
  { value: 'ink', label: '墨纸', desc: '黑白灰，无环境视效' },
  { value: 'ember', label: '余烬', desc: '深梅暖调，珊瑚主色' }
]

/** 设置分区（侧栏导航用）；队伍已提级为顶级 Agent tab，运行时页并入设置 */
type Section = 'general' | 'runtime' | 'advanced' | 'storage' | 'updates'

const SECTIONS: Array<{ group: string; items: Array<{ id: Section; label: string; desc: string }> }> = [
  { group: '基础', items: [{ id: 'general', label: '常规', desc: '外观、执行与通知' }, { id: 'updates', label: '更新', desc: '热更通道与版本' }] },
  { group: '执行', items: [{ id: 'runtime', label: '运行时', desc: '后端路径与健康状态' }, { id: 'advanced', label: '调优', desc: '看门狗、重试、委派预算与护栏' }] },
  { group: '数据', items: [{ id: 'storage', label: '存储', desc: '数据落盘位置说明' }] }
]

const SECTION_ICONS = { general: Settings, updates: Download, runtime: Terminal, advanced: SlidersHorizontal, storage: Database }
const SEARCH_ITEMS: Array<{ section: Section; label: string; keywords: string; target?: string }> = [
  { section: 'general', label: '主题与外观', keywords: '深色 浅色 系统 theme', target: '主题' },
  { section: 'general', label: '界面主题', keywords: '皮肤 曜石 甲板 极光 墨纸 余烬 skin', target: '界面主题' },
  { section: 'general', label: '减少视效', keywords: '动画 极光 流光 性能 effects', target: '减少视效（停用极光流动与运行中流光）' },
  { section: 'general', label: '界面字号', keywords: '字体 大小 font', target: '界面字号' },
  { section: 'general', label: '聊天渲染配色', keywords: '颜色 色彩 palette', target: '聊天渲染配色' },
  { section: 'general', label: '对话预测', keywords: '输入 追问 关闭 本地建议 默认 原生预测 推荐 独立预测 Agent 预测师 Issue 主模型 模型预测 外发 prediction', target: '对话预测' },
  { section: 'general', label: '并发任务数', keywords: '执行 concurrency', target: '并发任务数' },
  { section: 'general', label: '委派队员并发数', keywords: '执行 子任务 worker', target: '委派队员并发数' },
  { section: 'general', label: '权限模式', keywords: '执行 权限 mode', target: '权限模式' },
  { section: 'general', label: '内存保护', keywords: '执行 内存 上限 自动 自定义 进程树 提交量 GiB memory budget', target: '内存保护' },
  { section: 'general', label: '任务完成通知', keywords: '失败 系统提醒', target: '任务完成/失败时弹系统通知' },
  { section: 'general', label: 'Issue 审核提醒间隔', keywords: '通知 审核 review', target: 'Issue 审核提醒间隔' },
  { section: 'updates', label: '更新与版本', keywords: '升级 热更新 通道 feed update' },
  { section: 'runtime', label: '上下文自动压缩', keywords: '阈值 压缩 context compact claude codex opencode agy pi workbuddy', target: '上下文自动压缩' },
  { section: 'runtime', label: '执行后端路径', keywords: '运行时 zcode node dsh cli 检测', target: '执行后端 · ZCode / DeepSeek Harness 路径' },
  { section: 'runtime', label: '运行环境与 CLI', keywords: '后端 健康 状态 版本 更新 runtime' },
  { section: 'advanced', label: '看门狗与超时', keywords: '空转 权限 分诊 timeout', target: '看门狗与超时' },
  { section: 'advanced', label: '失败重试', keywords: '次数 退避 429 retry', target: '失败重试' },
  { section: 'advanced', label: '委派预算', keywords: '轮数 层级 分身 会议 借调 咨询 规则 注入 预算 rules budget', target: '委派预算' },
  { section: 'advanced', label: '护栏与回收', keywords: 'doom loop worktree 清理', target: '护栏与回收' },
  ...[
    '回合空转看门狗（分钟）', '权限请求自动拒绝（秒）', '分诊师评估超时上限（秒）',
    '自动重试次数上限', '限流（429）退避时长（秒）', '单领队委派轮数上限',
    '全链委派轮数预算', '委派层级上限（层）', '单领队全局专职分身上限',
    '单领队工作区专属分身上限', '单任务脑内会议次数上限', '单场脑内会议分身人数上限', '开发规则注入预算（字符）',
    '单任务编外借调次数上限', '咨询确认条倒计时（秒）', '单任务咨询次数上限',
    'doom-loop 审批阈值（次）', '委派 worktree 回收年龄（天）'
  ].map((label) => ({ section: 'advanced' as const, label, keywords: '调优 执行', target: label })),
  ...['zcode.cjs 路径（留空 = 自动探测）', 'Node 路径（留空 = 使用内置运行时）', 'DeepSeek Harness bin.js 路径（留空 = 自动扫描）']
    .map((label) => ({ section: 'runtime' as const, label, keywords: '运行时 后端 路径', target: label })),
  { section: 'storage', label: '共享目录', keywords: '路径 技能 skills 文件夹', target: '共享目录' },
  { section: 'storage', label: '存储', keywords: '数据 任务 userData', target: '存储' }
]

export function SettingsView({ section, onSection, onOnboarding }: { onOnboarding?: () => void; section: string; onSection: (s: string) => void }) {
  const active = (SECTIONS.flatMap((g) => g.items).find((item) => item.id === section)?.id ?? 'general') as Section
  const current = SECTIONS.flatMap((g) => g.items).find((item) => item.id === active)!
  const [visited, setVisited] = useState<Section[]>([active])
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const [pending, setPending] = useState<typeof SEARCH_ITEMS[number] | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listId = useId()
  const results = query.trim() ? SEARCH_ITEMS.filter((item) => (item.label + ' ' + item.keywords).toLowerCase().includes(query.trim().toLowerCase())) : []
  useEffect(() => { setVisited((old) => old.includes(active) ? old : [...old, active]) }, [active])
  useEffect(() => {
    if (!pending || pending.section !== active) return
    let attempts = 0
    let timer = 0
    const locate = () => {
      const root = bodyRef.current?.querySelector<HTMLElement>(`[data-settings-section="${active}"]`)
      const node = pending.target && root ? [...root.querySelectorAll<HTMLElement>('.field-label, label > span:first-child, h3')].find((el) => el.textContent?.trim() === pending.target) : root
      if (node) {
        node.scrollIntoView?.({ block: 'center' })
        const focus = node.closest('.field')?.querySelector<HTMLElement>('input, button, select')
        focus?.focus()
        setPending(null)
      } else if (++attempts < 30) timer = window.setTimeout(locate, 100)
      else setPending(null)
    }
    timer = window.setTimeout(locate, 0)
    return () => window.clearTimeout(timer)
  }, [active, pending, visited])
  const choose = (item: typeof SEARCH_ITEMS[number]) => { setPending(item); setQuery(''); setSelected(0); onSection(item.section) }
  return (
    <div className="settings-page">
      {/* 页题在两栏之上：全页只有一个主标题，导航与内容都从属于它 */}
      <PageHeader title="设置" icon={<Settings size={16} />} />
      <div className="settings-layout">
        <aside className="settings-nav" aria-label="设置分区">
          <div className="settings-search">
            <Search size={16} aria-hidden="true" />
            <input ref={inputRef} value={query} placeholder="搜索设置" aria-label="搜索设置" role="combobox" aria-expanded={!!query.trim()} aria-controls={listId} aria-activedescendant={results[selected] ? `${listId}-${selected}` : undefined} onChange={(e) => { setQuery(e.target.value); setSelected(0) }} onKeyDown={(e) => { if (isComposingKey(e.nativeEvent)) return; if (e.key === 'ArrowDown' && results.length) { e.preventDefault(); setSelected((selected + 1) % results.length) } else if (e.key === 'ArrowUp' && results.length) { e.preventDefault(); setSelected((selected + results.length - 1) % results.length) } else if (e.key === 'Enter' && results[selected]) { e.preventDefault(); choose(results[selected]) } else if (e.key === 'Escape') { setQuery(''); setSelected(0) } }} />
            {query && <button type="button" aria-label="清空搜索" onClick={() => { setQuery(''); setSelected(0); inputRef.current?.focus() }}><X size={15} /></button>}
          </div>
          {query.trim() && <div className="settings-search-results" id={listId} role="listbox" aria-label="搜索结果">{results.length ? results.map((item, index) => <button type="button" role="option" aria-selected={index === selected} id={`${listId}-${index}`} key={item.section + item.label} onMouseEnter={() => setSelected(index)} onClick={() => choose(item)}><span>{item.label}</span><small>{SECTIONS.flatMap((g) => g.items).find((s) => s.id === item.section)?.label}</small></button>) : <div className="settings-search-empty" role="status">没有匹配的设置</div>}</div>}
          {SECTIONS.map((group) => (
            <div className="settings-nav-group" key={group.group}>
              <div className="settings-nav-group-label">{group.group}</div>
              {group.items.map((item) => { const Icon = SECTION_ICONS[item.id]; return (
                <button type="button" key={item.id} className={`settings-nav-item ${item.id === active ? 'active' : ''}`} aria-current={item.id === active ? 'page' : undefined} onClick={() => onSection(item.id)}>
                  <Icon size={17} aria-hidden="true" />
                  <span>{item.label}</span>
                  <small>{item.desc}</small>
                </button>
              ) })}
            </div>
          ))}
        </aside>
        <div className="settings-body" ref={bodyRef}>
          <div className="section-heading"><h2>{current.label}</h2><span>{current.desc}</span></div>
          {(visited.includes('general') || active === 'general') && <div data-settings-section="general" hidden={active !== 'general'}><GeneralSection onOnboarding={onOnboarding} /></div>}
          {(visited.includes('updates') || active === 'updates') && <div data-settings-section="updates" hidden={active !== 'updates'}><UpdatePanel /></div>}
          {(visited.includes('runtime') || active === 'runtime') && <div data-settings-section="runtime" hidden={active !== 'runtime'}><RuntimeSection /></div>}
          {(visited.includes('advanced') || active === 'advanced') && <div data-settings-section="advanced" hidden={active !== 'advanced'}><AdvancedSection /></div>}
          {(visited.includes('storage') || active === 'storage') && <div data-settings-section="storage" hidden={active !== 'storage'}><StorageSection /></div>}
        </div>
      </div>
    </div>
  )
}

/** 常规：外观 + 执行 + 通知 */
function SettingsState({ loading, error, onRetry }: { loading: boolean; error: string | null; onRetry: () => void }) {
  return (
    <EmptyState
      icon={loading ? LoaderCircle : Settings}
      title={loading ? '设置加载中' : '设置加载失败'}
      description={loading ? '正在读取本地设置。' : (error ?? '无法读取本地设置。')}
      action={!loading ? <button className="btn" type="button" onClick={onRetry}><RefreshCw size={14} /> 重试</button> : undefined}
    />
  )
}

function GeneralSection({ onOnboarding }: { onOnboarding?: () => void }) {
  const { settings, update, refresh, error } = useSettings()
  const paletteLabelId = useId()
  const skinLabelId = useId()
  const [reviewInterval, setReviewInterval] = useState<ReviewInterval>(readReviewInterval)
  /**
   * 设置写盘统一兜错：失败必须看得见（toast + 调优项的 aria 反馈），
   * 绝不静默吞掉 rejection。各控件仍保持「本地草稿 + 即时提交」的既有模式。
   */
  const save = (patch: Partial<AppSettings>) => {
    update(patch).catch((cause) => ui.toast.error(`设置保存失败：${describe(cause)}`))
  }
  if (!settings && error) return <SettingsState loading={false} error={error} onRetry={() => { void refresh() }} />
  if (!settings) return <EmptyState title="设置加载中" />
  const predictionMode: PredictionMode = (['off', 'local', 'native', 'model', 'issue'].includes(settings.composerPrediction ?? '')
    ? settings.composerPrediction
    : 'local') as PredictionMode
  const predictionHint: Record<PredictionMode, string> = {
    off: '已关闭对话预测，不会生成本地建议或发起外部请求。',
    local: '本地建议只分析当前任务状态和可见回复。每个工作区需单独同意外发，切换为远程来源后可开启外发。',
    native: '使用 Claude Code 或 Codex 的原生接口，部分 CLI 版本尚未实现。请在输入框上方展开「原生预测」并授权。要在接口不可用时使用预测师，需另行允许预测师兜底。',
    model: '使用系统内置「预测师」独立预测 Agent 生成单条可编辑建议（不调用工具）。配置模型后，请在输入框上方展开「独立预测 Agent」，为当前工作区允许外发。',
    issue: '使用当前 Issue 主模型本轮可验证的实际绑定生成建议（不调用工具）。每个工作区需单独同意外发。模型不可用时只提供本地建议。'
  }
  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3><Palette size={16} aria-hidden="true" />外观</h3>
        <p className="hint">调整界面主题、字号和聊天配色。</p>
        <div className="field">
          <span className="field-label" id={skinLabelId}>界面主题</span>
          <div className="skin-grid" role="radiogroup" aria-labelledby={skinLabelId}>
            {SKIN_OPTIONS.map((item) => (
              <button
                key={item.value}
                type="button"
                role="radio"
                aria-checked={(settings.skin ?? 'obsidian') === item.value}
                className="skin-card"
                onClick={() => save({ skin: item.value })}
              >
                <span className="skin-preview" data-skin={item.value} aria-hidden="true"><i /><span><b /><em /></span></span>
                <span className="skin-card-name">{item.label}</span>
                <span className="skin-card-desc">{item.desc}</span>
              </button>
            ))}
          </div>
          <span className="hint">每套都有深色和浅色两版，由下方的「主题」切换。</span>
        </div>
        <label className="field row-field toggle-field">
          <input type="checkbox" checked={settings.calmEffects ?? false} onChange={(e) => save({ calmEffects: e.target.checked })} />
          <span>减少视效（停用极光流动与运行中流光）</span>
        </label>
        <MenuField
          label="主题"
          value={settings.theme ?? 'light'}
          items={[
            { value: 'dark', label: '深色' },
            { value: 'light', label: '浅色' },
            { value: 'system', label: '跟随系统' }
          ]}
          onChange={(v) => save({ theme: v as AppSettings['theme'] })}
        />
        <RangeField
          label="界面字号"
          min={12}
          max={16}
          value={settings.uiFontSize ?? 14}
          hint="界面文字整体缩放（12–16px）；只改字号，不缩放图标与间距。"
          onChange={(v) => save({ uiFontSize: v })}
        />
        <div className="field">
          <span className="field-label" id={paletteLabelId}>聊天渲染配色</span>
          <div className="chat-palette-grid" role="radiogroup" aria-labelledby={paletteLabelId}>
            {CHAT_PALETTE_OPTIONS.map((item) => {
              const active = (settings.chatPalette ?? 'prism') === item.value
              return (
                <button
                  key={item.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`chat-palette-card${active ? ' is-active' : ''}`}
                  data-palette={item.value}
                  onClick={() => save({ chatPalette: item.value })}
                >
                  <div className="chat-palette-card-head">
                    <span className="chat-palette-card-name">{item.label}</span>
                    {item.tag && <span className="chat-palette-card-tag">{item.tag}</span>}
                  </div>
                  <div className="chat-palette-card-desc">{item.desc}</div>
                  <div className="chat-palette-swatches" aria-hidden="true"><i /><i /><i /><i /><i /></div>
                </button>
              )
            })}
          </div>
          <span className="hint">即时生效，深浅主题各自独立调校对比度；也可用 Ctrl+K 快捷切换。</span>
        </div>
      </section>

      <section className="settings-card">
        <h3><Play size={16} aria-hidden="true" />执行</h3>
        <p className="hint">管理任务并发、权限和完成通知。</p>
        <MenuField
          label="对话预测"
          value={predictionMode}
          items={[
            { value: 'off', label: '关闭' },
            { value: 'local', label: '本地建议', hint: '默认' },
            { value: 'native', label: '原生预测', hint: '推荐' },
            { value: 'model', label: '独立预测 Agent' },
            { value: 'issue', label: 'Issue 主模型' }
          ]}
          onChange={(value) => save({ composerPrediction: value as PredictionMode })}
          hint={<span className="hint">{predictionHint[predictionMode]}</span>}
        />
        <RangeField
          label="并发任务数"
          min={CONCURRENCY_MIN}
          max={CONCURRENCY_MAX}
          value={settings.concurrency}
          hint="同时执行的顶层主任务数量（1–32）；调大立即唤醒排队任务。同仓库多主任务共享工作目录，并发修改需留意写冲突。"
          onChange={(v) => save({ concurrency: v })}
        />
        <RangeField
          label="委派队员并发数"
          min={CONCURRENCY_MIN}
          max={CONCURRENCY_MAX}
          value={settings.workerConcurrency ?? DEFAULT_SETTINGS.workerConcurrency}
          hint="同时执行的委派子单数量（默认 3，1–32），走隔离 worktree 独立计数；调大需留意 API 限流与本机资源。"
          onChange={(v) => save({ workerConcurrency: v })}
        />
        <MenuField
          label="权限模式"
          value={settings.mode}
          items={[
            { value: 'yolo', label: 'yolo', hint: '全自动，推荐' },
            { value: 'build', label: 'build', hint: '构建类操作自动放行' },
            { value: 'edit', label: 'edit', hint: '编辑需确认*' },
            { value: 'plan', label: 'plan', hint: '只读规划*' }
          ]}
          onChange={(v) => save({ mode: v as AppSettings['mode'] })}
          hint={<span className="hint">具体权限取决于后端。Codex 默认使用跳过审批的 exec 模式。</span>}
        />
        <label className="field row-field toggle-field">
          <input type="checkbox" checked={settings.codexControlled === true} onChange={(e) => save({ codexControlled: e.target.checked })} />
          <span>新建和恢复的 Codex 任务使用受控审批（实验性）</span>
        </label>
        <p className="hint">保留当前会话的原模式。受控模式要求 app-server 确认只读沙箱与逐次审批，无法核验时停止启动。暂不支持分叉或 API 预设。</p>
        <label className="field row-field toggle-field">
          <input type="checkbox" checked={settings.notifyOnDone} onChange={(e) => save({ notifyOnDone: e.target.checked })} />
          <span>任务完成/失败时弹系统通知</span>
        </label>
        <SettingsMemoryProtectionField
          persisted={settings.memoryBudget}
          onSave={async (memoryBudget) => { await update({ memoryBudget }) }}
        />
      </section>

      <section className="settings-card">
        <h3><Bell size={16} aria-hidden="true" />通知</h3>
        <p className="hint">设置任务完成后的审核提醒。</p>
        <MenuField
          label="Issue 审核提醒间隔"
          value={reviewInterval}
          items={REVIEW_INTERVAL_OPTIONS.map((item) => ({ value: item.value, label: item.label }))}
          onChange={(value) => {
            const next = value as ReviewInterval
            writeReviewInterval(next)
            setReviewInterval(next)
            ui.toast.success(next === 'off' ? '已关闭 Issue 审核提醒' : '已保存 Issue 审核提醒间隔')
          }}
          hint={<span className="hint">普通任务完成后若 Issue 处于待审查，超过该间隔再回看任务详情时会提醒确认结果（不自动审核）；仅保存在本机。</span>}
        />
      </section>
      {onOnboarding && <section className="settings-card">
        <h3>新手引导</h3>
        <button type="button" className="btn" onClick={onOnboarding}>重新打开新手引导</button>
      </section>}
    </div>
  )
}

/** 数字调优项：本地草稿 + 失焦/回车提交（避免每次击键写盘）；越界或非法输入回落当前生效值 */
export function validateTuningValue(raw: string, min: number, max: number): string | null {
  if (!raw.trim()) return '请输入数值。'
  const next = Number(raw)
  if (!Number.isFinite(next) || !Number.isInteger(next)) return '请输入整数。'
  if (next < min || next > max) return `请输入 ${min} 到 ${max} 之间的整数。`
  return null
}

function TuningNumber({ label, value, min, max, unit, hint, disabled, onCommit }: {
  label: string
  value: number
  min: number
  max: number
  unit?: string
  hint?: string
  disabled?: boolean
  onCommit: (v: number) => void
}) {
  const [draft, setDraft] = useState(String(value))
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { setDraft(String(value)) }, [value])
  const commit = () => {
    const validation = validateTuningValue(draft, min, max)
    setError(validation)
    if (validation) return
    const next = Number(draft)
    if (next === value) return
    onCommit(next)
  }
  const fieldId = useId()
  return (
    <label className="field">
      <span>{label}{unit ? `（${unit}）` : ''}</span>
      <input
        id={fieldId}
        type="number" min={min} max={max} step={1} value={draft}
        disabled={disabled}
        aria-invalid={error ? 'true' : undefined}
        aria-describedby={error ? `${fieldId}-error` : hint ? `${fieldId}-hint` : undefined}
        onChange={(e) => {
          const next = e.target.value
          setDraft(next)
          setError(validateTuningValue(next, min, max))
        }}
        onBlur={commit}
        onKeyDown={(e) => { if (isComposingKey(e.nativeEvent)) return; if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur() } }}
      />
      {error && <span id={`${fieldId}-error`} className="field-error" role="alert">{error}</span>}
      {hint && <span id={`${fieldId}-hint`} className="hint">{hint}</span>}
    </label>
  )
}

function formatWorktreeBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / (1024 ** 3)).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / (1024 ** 2)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

/** 调优：把散在主进程的运行参数暴露出来；保持默认 = 出厂行为，改小/改大用于调试 */
function AdvancedSection() {
  const { settings, update, refresh, error } = useSettings()
  const [wtReport, setWtReport] = useState<WorktreeInspectReport | null>(null)
  const [wtScanning, setWtScanning] = useState(false)
  const [wtPruning, setWtPruning] = useState<'normal' | 'deep' | null>(null)
  const consultModeLabelId = useId()
  if (!settings && error) return <SettingsState loading={false} error={error} onRetry={() => { void refresh() }} />
  if (!settings) return <EmptyState title="设置加载中" />
  const scanWorktrees = async () => {
    setWtScanning(true)
    try {
      const report = await worktreesInspect()
      setWtReport(report)
    } catch (e) {
      ui.toast.error(`扫描 worktree 失败：${describe(e)}`)
    } finally {
      setWtScanning(false)
    }
  }
  const cleanWorktrees = async (mode: 'normal' | 'deep') => {
    setWtPruning(mode)
    try {
      const res = await worktreesPrune(
        mode === 'deep'
          ? { forceNow: true, includePool: true, includeIntegrated: true }
          : { forceNow: true }
      )
      ui.toast.info(`worktree 清理完成：已回收 ${res.removed.length} 个，保留 ${res.retained.length} 个${res.failed.length ? `，失败 ${res.failed.length} 个` : ''}`)
      const fresh = await worktreesInspect().catch(() => null)
      if (fresh) setWtReport(fresh)
    } catch (e) {
      ui.toast.error(`清理 worktree 失败：${describe(e)}`)
    } finally {
      setWtPruning(null)
    }
  }
  const num = (v: number | undefined, d: number) => v ?? d
  const consultMode = resolveConsultMode(settings)
  const save = (patch: Partial<AppSettings>) => {
    update(patch).catch((e) => ui.toast.error(e instanceof Error ? e.message : String(e)))
  }
  const consultModeOptions: Array<{ value: ConsultMode; label: string; desc: string }> = [
    { value: 'off', label: '关闭', desc: '禁用 1v1 专项咨询工具' },
    { value: 'confirm', label: '倒计时确认（默认）', desc: '发起前右上角倒计时，悬停暂停，归零默许' },
    { value: 'auto', label: '自动直跑', desc: '跳过确认条，直接启动可见只读子单' }
  ]
  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3><Timer size={16} aria-hidden="true" />看门狗与超时</h3>
        <p className="hint">控制任务等待与超时处理。</p>
        <TuningNumber
          label="回合空转看门狗（分钟）" min={1} max={1440}
          value={Math.round(num(settings.turnIdleTimeoutMs, 600_000) / 60_000)}
          hint="回合等待终态期间「无任何事件」达此时长才判超时，有事件会自动续命；改小更快发现挂死，改大容忍长思考"
          onCommit={(v) => save({ turnIdleTimeoutMs: v * 60_000 })}
        />
        <TuningNumber
          label="权限请求自动拒绝（秒）" min={5} max={3600}
          value={Math.round(num(settings.permissionTimeoutMs, 300_000) / 1000)}
          hint="权限确认弹窗无响应超时后自动拒绝"
          onCommit={(v) => save({ permissionTimeoutMs: v * 1000 })}
        />
        <TuningNumber
          label="分诊师评估超时上限（秒）" min={5} max={3600}
          value={Math.round(num(settings.triageTimeoutMs, 300_000) / 1000)}
          hint="分诊师评估任务难度的兜底上限（默认 300 秒）；超时自动降级中档继续执行，评估期间也可在右上角浮窗随时点跳过"
          onCommit={(v) => save({ triageTimeoutMs: v * 1000 })}
        />
      </section>

      <section className="settings-card">
        <h3><RefreshCw size={16} aria-hidden="true" />失败重试</h3>
        <p className="hint">调整失败重试次数和限流退避时间。</p>
        <TuningNumber
          label="自动重试次数上限" min={0} max={10}
          value={num(settings.maxRetryAttempts, 2)}
          hint="仅对可重试的瞬态失败（限流/超时/进程崩溃/沙箱）生效；0 = 关闭自动重试"
          onCommit={(v) => save({ maxRetryAttempts: v })}
        />
        <TuningNumber
          label="限流（429）退避时长（秒）" min={0} max={3600}
          value={Math.round(num(settings.retryBackoffMs, 60_000) / 1000)}
          hint="命中限流后等待再重试的时长，立即重打只会继续 429"
          onCommit={(v) => save({ retryBackoffMs: v * 1000 })}
        />
      </section>

      <section className="settings-card">
        <h3><Network size={16} aria-hidden="true" />委派预算</h3>
        <p className="hint">限制委派、会议和咨询使用的资源。</p>
        <TuningNumber
          label="单领队委派轮数上限" min={1} max={50}
          value={num(settings.delegateMaxRounds, 6)}
          hint="领队在一轮执行里最多派发几批队员"
          onCommit={(v) => save({ delegateMaxRounds: v })}
        />
        <TuningNumber
          label="全链委派轮数预算" min={1} max={200}
          value={num(settings.delegateMaxTotalRounds, 8)}
          hint="二层委派时祖先已用轮数计入，防递归派发失控"
          onCommit={(v) => save({ delegateMaxTotalRounds: v })}
        />
        <TuningNumber
          label="委派层级上限（层）" min={1} max={10}
          value={num(settings.delegateMaxDepth, 3)}
          hint="领队→子领队→队员的最大委派深度"
          onCommit={(v) => save({ delegateMaxDepth: v })}
        />
        <TuningNumber
          label="单领队全局专职分身上限" min={0} max={30}
          value={num(settings.maxGlobalClonesPerLeader, 6)}
          hint="领队可基于通用原型 Copy 派生的全局专职分身数量上限（默认 6）"
          onCommit={(v) => save({ maxGlobalClonesPerLeader: v })}
        />
        <TuningNumber
          label="单领队工作区专属分身上限" min={0} max={20}
          value={num(settings.maxWorkspaceClonesPerLeader, 4)}
          hint="领队在单个工作区内可 Copy 派生的工作区专属分身数量上限（默认 4）"
          onCommit={(v) => save({ maxWorkspaceClonesPerLeader: v })}
        />
        <TuningNumber
          label="单任务脑内会议次数上限" min={0} max={10}
          value={num(settings.maxCouncilsPerTask, 3)}
          hint="单个任务内最多可发起几场自己分身脑内会议（0 = 禁用，默认 3）"
          onCommit={(v) => save({ maxCouncilsPerTask: v })}
        />
        <TuningNumber
          label="单场脑内会议分身人数上限"
          min={INNER_COUNCIL_MAX_MEMBERS_MIN}
          max={INNER_COUNCIL_MAX_MEMBERS_MAX}
          value={num(settings.maxCouncilMembers, DEFAULT_INNER_COUNCIL_MAX_MEMBERS)}
          hint={`单场脑内会议最多可分裂几位自己的分身参会（不限最少人数，默认 ${DEFAULT_INNER_COUNCIL_MAX_MEMBERS}，范围 ${INNER_COUNCIL_MAX_MEMBERS_MIN}–${INNER_COUNCIL_MAX_MEMBERS_MAX}）`}
          onCommit={(v) => save({ maxCouncilMembers: v })}
        />
        <TuningNumber
          label="开发规则注入预算（字符）"
          min={WORKSPACE_RULES_INJECT_MIN_CHARS}
          max={WORKSPACE_RULES_INJECT_CEILING_CHARS}
          value={num(settings.rulesInjectMaxChars, WORKSPACE_RULES_INJECT_MAX_CHARS)}
          hint={`全部生效的开发规则注入系统提示词的总字符预算（默认 ${WORKSPACE_RULES_INJECT_MAX_CHARS}）；超出的规则整条省略并标注条数，调大可放下更多或更长的规则，代价是每个会话常驻的提示词变长`}
          onCommit={(v) => save({ rulesInjectMaxChars: v })}
        />
        <label className="field row-field toggle-field">
          <input
            type="checkbox"
            checked={settings.borrowEnabled !== false}
            onChange={(e) => save({ borrowEnabled: e.target.checked })}
          />
          <span>允许领队申请借用编外队员（首次借调须人工审批放行，绝不自动通过；批准后在本 Issue 内成为临时队员免再审批，支持只读与隔离 worktree 改代码双模式）</span>
        </label>
        <TuningNumber
          label="单任务编外借调次数上限"
          min={0}
          max={MAX_BORROWS_PER_TASK_LIMIT}
          value={num(settings.maxBorrowsPerTask, DEFAULT_MAX_BORROWS_PER_TASK)}
          disabled={settings.borrowEnabled === false}
          hint={`单个任务内最多可提交几次新增编外借调审批（0 = 禁用，默认 ${DEFAULT_MAX_BORROWS_PER_TASK} 次；复用已批准的本 Issue 临时队员不扣次数）`}
          onCommit={(v) => save({ maxBorrowsPerTask: v })}
        />
        <label className="field row-field toggle-field">
          <input
            type="checkbox"
            checked={settings.autoMergeToBase !== false}
            onChange={(e) => save({ autoMergeToBase: e.target.checked })}
          />
          <span>任务收尾时自动把队员改动应用到工作区（未暂存、未提交），审核退回的除外。队长需要时可提前合入。关闭后仅保存在隔离集成分支。</span>
        </label>
        <div className="field">
          <span className="field-label" id={consultModeLabelId}>1v1 专项咨询触发模式</span>
          <div className="consult-mode-seg" role="radiogroup" aria-labelledby={consultModeLabelId}>
            {consultModeOptions.map((opt) => {
              const active = consultMode === opt.value
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`consult-mode-opt${active ? ' is-active' : ''}`}
                  data-consult-mode={opt.value}
                  onClick={() => save({ consultMode: opt.value, consultEnabled: opt.value !== 'off' })}
                >
                  <span className="consult-mode-opt-title">{opt.label}</span>
                  <span className="consult-mode-opt-desc">{opt.desc}</span>
                </button>
              )
            })}
          </div>
          <span className="hint">仅向 Agent 显式配置的「可咨询专员」发起共享只读讨论，不修改代码；支持同任务多轮续聊与单次中止。</span>
        </div>
        <TuningNumber
          label="咨询确认条倒计时（秒）"
          min={MIN_CONSULT_CONFIRM_SECONDS}
          max={MAX_CONSULT_CONFIRM_SECONDS}
          value={num(settings.consultConfirmSeconds, DEFAULT_CONSULT_CONFIRM_SECONDS)}
          disabled={consultMode !== 'confirm'}
          hint="仅「倒计时确认」模式生效（2–30 秒，默认 5 秒）；鼠标悬停在确认条上时自动暂停。"
          onCommit={(v) => save({ consultConfirmSeconds: v })}
        />
        <TuningNumber
          label="单任务咨询次数上限"
          min={0}
          max={10}
          value={num(settings.maxConsultsPerTask, DEFAULT_MAX_CONSULTS_PER_TASK)}
          hint="单个任务内领队最多可发起几次 1v1 专项咨询（含续聊轮次；0 = 禁用，默认 3 次）"
          onCommit={(v) => save({ maxConsultsPerTask: v })}
        />
        <BrowserAgentSettings settings={settings} onSave={save} />
      </section>

      <section className="settings-card">
        <h3><ShieldCheck size={16} aria-hidden="true" />护栏与回收</h3>
        <p className="hint">配置执行护栏与工作区回收。</p>
        <TuningNumber
          label="doom-loop 审批阈值（次）" min={2} max={100}
          value={num(settings.doomLoopThreshold, 3)}
          hint="同名同参工具连续调用 N 次触发人工确认"
          onCommit={(v) => save({ doomLoopThreshold: v })}
        />
        <TuningNumber
          label="委派 worktree 回收年龄（天）" min={1} max={365}
          value={num(settings.worktreeMaxAgeDays, 30)}
          hint="定期维护与手动清理时，超过该年龄的未合并/异常残留委派工作树会被回收"
          onCommit={(v) => save({ worktreeMaxAgeDays: v })}
        />
        <div className="field">
          <span className="field-label">worktree 存储占用与清理</span>
          <div className="row">
            <button className="btn" type="button" onClick={() => void scanWorktrees()} disabled={wtScanning || wtPruning !== null}>
              {wtScanning ? '扫描中…' : '扫描占用'}
            </button>
            <button className="btn" type="button" onClick={() => void cleanWorktrees('normal')} disabled={wtScanning || wtPruning !== null}>
              {wtPruning === 'normal' ? '清理中…' : '立即回收过期与残尸'}
            </button>
            <button className="btn" type="button" onClick={() => void cleanWorktrees('deep')} disabled={wtScanning || wtPruning !== null}>
              {wtPruning === 'deep' ? '清理中…' : '深度清理（含复用池与已完成集成目录）'}
            </button>
          </div>
          {wtReport ? (
            <span className="hint">
              已扫描 {wtReport.repoCount} 个仓库，共 {wtReport.totalCount} 个 worktree（{wtReport.sizeEstimated ? '约 ' : ''}{formatWorktreeBytes(wtReport.totalBytes)}）：
              运行中 {wtReport.countsByKind.active}、复用池 {wtReport.countsByKind.pooled}、已完成集成 {wtReport.countsByKind.integrated}、
              残尸 {wtReport.countsByKind.corpse}、保留 {wtReport.countsByKind.retained}、失败 {wtReport.countsByKind.failed}、孤立 {wtReport.countsByKind.orphan}
            </span>
          ) : (
            <span className="hint">应用启动后及每 30 分钟会自动维护清理；深度清理只删除工作树目录，集成分支与成果代码仍保留在分支上。</span>
          )}
        </div>
      </section>
    </div>
  )
}

/**
 * 运行时：后端路径配置 + provider 健康（原独立 Runtimes 页并入）。
 *
 * 路径编辑契约（Batch B）：输入框是本地草稿，显式「保存路径」才写盘；
 * 脏值 / 保存中 / 保存失败三态都要看得见，失败时草稿原样保留；
 * 「检测路径可用性」先等这次保存落盘再探测——否则探测的是旧路径，反馈会骗人。
 *
 * 复核（Batch B follow-up）：
 * - 保存串行排队：保存期间继续输入的新内容不会被设置广播回写清掉；
 * - 探测结果绑定到「这次真正落盘的路径」，输入改动后结果标注为对应旧路径；
 * - 干净路径下连点检测不会重复发探测（ref 同步置位，早于 re-render）。
 */
type RuntimePaths = { zcode: string; node: string; dsh: string }

/** 路径三元组的比较键：空串与未配置等价 */
function pathsKey(paths: RuntimePaths): string {
  return `${paths.zcode}\u0000${paths.node}\u0000${paths.dsh}`
}

function RuntimeSection() {
  const { settings, update, refresh, error } = useSettings()
  const [probe, setProbe] = useState<{ ok: boolean; detail: string; paths: string } | null>(null)
  const [probing, setProbing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const [zcodePath, setZcodePath] = useState('')
  const [nodePath, setNodePath] = useState('')
  const [dshPath, setDshPath] = useState('')
  /** 上一版已落盘路径：决定设置广播能不能覆盖某个字段的草稿 */
  const persistedRef = useRef<RuntimePaths | null>(null)
  /** 最近一次真正写盘的路径：相同路径不重复 IPC */
  const writtenRef = useRef<RuntimePaths | null>(null)
  /** 串行保存队列：显式保存与「检测」前保存排队执行 */
  const saveQueue = useRef<Promise<boolean>>(Promise.resolve(true))
  const pendingSaves = useRef(0)
  const probingRef = useRef(false)

  useEffect(() => {
    if (!settings) return
    const next: RuntimePaths = { zcode: settings.zcodePath, node: settings.nodePath, dsh: settings.dshPath ?? '' }
    const previous = persistedRef.current
    persistedRef.current = next
    if (writtenRef.current === null) writtenRef.current = next
    // 广播只覆盖「没有本地改动」的字段：保存期间的新输入不被回写清掉
    setZcodePath((current) => (previous === null || current === previous.zcode ? next.zcode : current))
    setNodePath((current) => (previous === null || current === previous.node ? next.node : current))
    setDshPath((current) => (previous === null || current === previous.dsh ? next.dsh : current))
  }, [settings?.zcodePath, settings?.nodePath, settings?.dshPath])

  // 生效值（已落盘）与草稿比对；settings 还没到时不算脏，避免刚挂载就报未保存
  const dirty = !!settings && (
    zcodePath.trim() !== settings.zcodePath ||
    nodePath.trim() !== settings.nodePath ||
    dshPath.trim() !== (settings.dshPath ?? '')
  )
  const draftPaths: RuntimePaths = { zcode: zcodePath.trim(), node: nodePath.trim(), dsh: dshPath.trim() }

  const writePaths = async (target: RuntimePaths): Promise<boolean> => {
    if (writtenRef.current && pathsKey(writtenRef.current) === pathsKey(target)) return true
    try {
      await update({ zcodePath: target.zcode, nodePath: target.node, dshPath: target.dsh })
      writtenRef.current = target
      setSavedAt(Date.now())
      setSaveError(null)
      return true
    } catch (cause) {
      const detail = describe(cause)
      setSaveError(detail)
      ui.toast.error(`运行时路径保存失败：${detail}`)
      return false
    }
  }

  /** 保存提交的是调用那一刻的确切草稿；同一时刻只有一次写入在途 */
  const savePaths = (target: RuntimePaths): Promise<boolean> => {
    pendingSaves.current += 1
    setSaving(true)
    const run = async (): Promise<boolean> => {
      try {
        return await writePaths(target)
      } finally {
        pendingSaves.current -= 1
        if (pendingSaves.current === 0) setSaving(false)
      }
    }
    const next = saveQueue.current.then(run, run)
    saveQueue.current = next.then(() => true, () => false)
    return next
  }

  if (!settings && error) return <SettingsState loading={false} error={error} onRetry={() => { void refresh() }} />

  if (!settings) return <EmptyState title="设置加载中" />

  const doProbe = async () => {
    if (probingRef.current) return
    probingRef.current = true
    setProbing(true)
    try {
      // 检测必须基于已保存的路径：脏值先落盘（排队等待在途保存），保存失败就不检测
      if (dirty && !(await savePaths(draftPaths))) return
      const target = pathsKey(writtenRef.current ?? draftPaths)
      setProbe(null)
      const r = await bridge.settings.probe()
      setProbe({ ok: r.ok, detail: r.detail, paths: target })
    } catch (cause) {
      setProbe({ ok: false, detail: '检测失败: ' + describe(cause), paths: pathsKey(writtenRef.current ?? draftPaths) })
    } finally {
      probingRef.current = false
      setProbing(false)
    }
  }

  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3><Terminal size={16} aria-hidden="true" />执行后端 · ZCode / DeepSeek Harness 路径</h3>
        <p className="hint">
          执行后端 = 实际执行任务的 CLI 程序（zcode、claude、codex、opencode、dsh、agy、pi、workbuddy）。zcode
          不是标准 PATH 安装，需要在此指定路径；dsh 通过 npm install -g @deepseek-ai/dsh 安装后可自动发现（也支持在此手动指定源码版或自定义 bin.js 路径覆盖）；claude / codex / opencode / agy / pi / workbuddy 装在 PATH 或默认目录即可自动发现，无需配置，未安装也不影响其它后端使用。
        </p>
        <label className="field">
          <span>zcode.cjs 路径（留空 = 自动探测）</span>
          <input value={zcodePath} onChange={(e) => setZcodePath(e.target.value)} placeholder="D:\Program Files\ZCode\resources\glm\zcode.cjs" />
        </label>
        <label className="field">
          <span>Node 路径（留空 = 使用内置运行时）</span>
          <input value={nodePath} onChange={(e) => setNodePath(e.target.value)} placeholder="C:\Program Files\nodejs\node.exe" />
        </label>
        <label className="field">
          <span>DeepSeek Harness bin.js 路径（留空 = 自动扫描）</span>
          <input
            value={dshPath}
            onChange={(e) => setDshPath(e.target.value)}
            placeholder="留空自动发现全局 dsh；源码/自定义覆盖如 D:\Program files\deepseek-harness\apps\cli\lib\bin.js"
          />
        </label>
        <div className="row">
          <button className="btn primary" type="button" onClick={() => void savePaths(draftPaths)} disabled={!dirty || saving}>
            <Save size={14} /> {saving ? '保存中…' : '保存路径'}
          </button>
          <button className="btn" type="button" onClick={() => void doProbe()} disabled={probing || saving}>
            <PlugZap size={14} /> {probing ? '检测中…' : '检测路径可用性'}
          </button>
          {saving && <span className="hint">正在保存路径…</span>}
          {!saving && dirty && <span className="hint" data-paths-dirty>有未保存的修改；点「检测路径可用性」会先保存再探测。</span>}
          {!saving && !dirty && savedAt !== null && <span className="probe-ok" data-paths-saved>路径已保存，可检测。</span>}
          {probe && (
            <span
              className={probe.ok ? 'probe-ok' : 'probe-fail'}
              data-paths-probe
              data-paths-probe-stale={probe.paths === pathsKey(draftPaths) ? undefined : ''}
              title={probe.paths === pathsKey(draftPaths) ? undefined : '该结果对应上次保存的路径'}
            >
              {probe.ok ? <Check size={13} aria-hidden="true" /> : <X size={13} aria-hidden="true" />}{' '}
              {probe.detail}
              {probe.paths === pathsKey(draftPaths) ? '' : '（对应上次保存的路径；输入已改动，需重新检测）'}
            </span>
          )}
        </div>
        {saveError && (
          <p className="probe-fail" role="alert" data-paths-error>
            保存失败：{saveError}。改动仍保留在输入框，修正后可再次保存。
          </p>
        )}
      </section>
      <AutoCompactSettingsCard value={settings.autoCompact} save={autoCompact => update({ autoCompact })} />
      <RuntimeView embedded />
    </div>
  )
}

/** 存储说明 */
function StorageSection() {
  const { settings, update, refresh, error } = useSettings()
  const [sharedRoot, setSharedRoot] = useState('')
  const [sharedError, setSharedError] = useState<string | null>(null)

  // 渲染层只读展示解析后的实际路径（settings.sharedDir 为空 = 主进程默认 ~/.agentdeck）
  useEffect(() => {
    let alive = true
    bridge.skills.list()
      .then((r) => { if (alive) { setSharedRoot(r.root); setSharedError(null) } })
      .catch((cause) => { if (alive) setSharedError(describe(cause)) })
    return () => { alive = false }
  }, [settings?.sharedDir])

  if (!settings && error) return <SettingsState loading={false} error={error} onRetry={() => { void refresh() }} />
  if (!settings) return <EmptyState title="设置加载中" icon={LoaderCircle} />

  const changeSharedDir = async () => {
    try {
      const dir = await bridge.pickDir()
      if (!dir) return
      await update({ sharedDir: dir })
      ui.toast.success('共享目录已更新')
    } catch (cause) {
      ui.toast.error(`共享目录更新失败：${describe(cause)}`)
    }
  }

  const openSharedDir = () => {
    bridge.skills.openDir().catch((cause) => ui.toast.error(`打开共享目录失败：${describe(cause)}`))
  }

  return (
    <div className="settings-stack">
      <section className="settings-card">
        <h3><FolderCog size={16} aria-hidden="true" />共享目录</h3>
        <p className="hint">
          存放可手动编辑、可备份、可入库的用户资产（技能库 skills/ 等），与 Claude Code、Codex、ZCode 等工具的 SKILL.md 格式互通。
          应用状态（任务、设置、队伍）仍保存在 userData，两者互不混写。
        </p>
        <div className="mono storage-path">{sharedRoot || '…'}</div>
        {sharedError && <p className="probe-fail" role="alert">读取共享目录失败：{sharedError}</p>}
        <div className="row">
          <button className="btn" type="button" onClick={() => void changeSharedDir()}><FolderCog size={14} /> 更改…</button>
          <button className="btn" type="button" onClick={openSharedDir}><FolderOpen size={14} /> 打开目录</button>
        </div>
      </section>
      <section className="settings-card">
        <h3><Database size={16} aria-hidden="true" />存储</h3>
        <p className="hint">
          任务数据保存在系统 userData 目录（tasks.json + 每任务 events.jsonl）。
          <br />
          首次执行会从 ZCode 登录态（~/.zcode/v2/config.json）生成本工具所需的 ~/.zcode/cli/config.json。
        </p>
      </section>
    </div>
  )
}
