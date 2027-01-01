import type { KeyboardEvent } from 'react'
import { ArrowUpRight, Cpu, GitBranch, MessageSquare, Monitor, Moon, Sun, Users, Zap } from 'lucide-react'
import type { ChatPalette, Skin, Theme } from '../../../../shared/types'
import type { AppearanceProps } from './steps'
import './appearance.css'

interface ThemeOption {
  id: Theme
  label: string
  Icon: typeof Moon
}

interface SkinOption {
  id: Skin
  short: string
  full: string
  note: string
}

interface PaletteOption {
  id: ChatPalette
  name: string
  desc: string
}

const THEME_OPTIONS: readonly ThemeOption[] = [
  { id: 'dark', label: '深色 Studio', Icon: Moon },
  { id: 'light', label: '浅色 Porcelain', Icon: Sun },
  { id: 'system', label: '跟随系统', Icon: Monitor }
]

const SKIN_OPTIONS: readonly SkinOption[] = [
  { id: 'obsidian', short: '曜石', full: '曜石 Obsidian', note: '冷灰四层表面 · 钴蓝电弧主色' },
  { id: 'deck', short: '甲板', full: '指挥甲板 Deck', note: '石墨蓝绿 · 琥珀信号格与硬朗小圆角' },
  { id: 'aurora', short: '极光', full: '极光玻璃 Aurora', note: '流光星云环境光 · 通透毛玻璃大圆角' },
  { id: 'ink', short: '墨纸', full: '墨纸 Ink', note: '纯粹黑白排版感 · 零环境光干扰' },
  { id: 'ember', short: '余烬', full: '余烬 Ember', note: '深梅暖调夜舱 · 珊瑚高对比焦点' }
]

const PALETTE_OPTIONS: readonly PaletteOption[] = [
  { id: 'prism', name: '棱镜 Prism', desc: '宝石分层 · 默认' },
  { id: 'neon', name: '霓虹 Neon', desc: '赛博高饱和撞色' },
  { id: 'pastel', name: '柔彩 Pastel', desc: 'Catppuccin 温和' },
  { id: 'minimal', name: '极简 Minimal', desc: '单色纯文本阅读' }
]

const FONT_SIZES = [12, 13, 14, 15, 16] as const

const LEADER_NAMES: Record<string, string> = {
  claude: 'Claude',
  ag_claude: 'Claude',
  codex: 'Codex',
  ag_codex: 'Codex',
  agy: 'Antigravity',
  ag_agy: 'Antigravity',
  zcode: 'ZetCode',
  ag_zcode: 'ZetCode',
  opencode: 'OpenCode',
  ag_opencode: 'OpenCode',
  pi: 'Pi',
  ag_pi: 'Pi',
  workbuddy: 'WorkBuddy',
  ag_workbuddy: 'WorkBuddy',
  dsh: 'DeepSeek',
  ag_dsh: 'DeepSeek'
}

function resolveLeaderName(preferredLeaderId: string | undefined): string {
  const trimmed = preferredLeaderId?.trim()
  if (!trimmed) return 'Claude'
  return LEADER_NAMES[trimmed] ?? trimmed
}

function BrandBeaconMark() {
  return (
    <svg width={14} height={14} viewBox="0 0 36 36" fill="none" aria-hidden="true">
      <circle cx="18" cy="13" r="6.8" stroke="var(--accent)" strokeWidth="3.2" />
      <circle cx="18" cy="13" r="1.9" fill="var(--text)" />
      <path d="M16.3 18.8H19.7V30H16.3V18.8Z" fill="var(--text)" />
      <path d="M16.8 19.6L8.2 26.5V28.6H10.5L18 22.4L25.5 28.6H27.8V26.5L19.2 19.6H16.8Z" fill="var(--text)" />
      <rect x="8.2" y="29.3" width="19.6" height="2.7" rx="0.9" fill="var(--text)" />
    </svg>
  )
}

function handleRadioKeyDown<T>(
  event: KeyboardEvent<HTMLButtonElement>,
  options: readonly T[],
  currentIndex: number,
  onSelect: (value: T) => void
) {
  let nextIndex = -1
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    nextIndex = (currentIndex + 1) % options.length
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    nextIndex = (currentIndex - 1 + options.length) % options.length
  } else if (event.key === 'Home') {
    nextIndex = 0
  } else if (event.key === 'End') {
    nextIndex = options.length - 1
  }
  if (nextIndex < 0) return
  event.preventDefault()
  event.stopPropagation()
  onSelect(options[nextIndex])
  const group = event.currentTarget.parentElement
  const radios = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
  radios?.[nextIndex]?.focus()
}

export function Appearance({ settings, onChange }: AppearanceProps) {
  const theme: Theme = THEME_OPTIONS.some((opt) => opt.id === settings.theme) ? settings.theme : 'light'
  const skin: Skin = SKIN_OPTIONS.some((opt) => opt.id === settings.skin) ? settings.skin : 'obsidian'
  const chatPalette: ChatPalette = PALETTE_OPTIONS.some((opt) => opt.id === settings.chatPalette) ? settings.chatPalette : 'prism'
  const rawFont = Number.isFinite(settings.uiFontSize) ? Math.round(settings.uiFontSize) : 14
  const uiFontSize = Math.min(16, Math.max(12, rawFont))
  const calmEffects = Boolean(settings.calmEffects)

  const activeSkin = SKIN_OPTIONS.find((item) => item.id === skin) ?? SKIN_OPTIONS[0]
  const activePalette = PALETTE_OPTIONS.find((item) => item.id === chatPalette) ?? PALETTE_OPTIONS[0]
  const leaderName = resolveLeaderName(settings.onboarding?.preferredLeaderId)

  return (
    <>
      <div className="ob-pane-left ob-ap-left">
        <div className="step-eyebrow">
          <span className="step-eyebrow-line" aria-hidden="true" />
          <span>STEP 02 · APPEARANCE &amp; TOKENS</span>
        </div>
        <h2 className="step-heading">挑一套顺眼的工作台气质</h2>
        <p className="step-lead">
          每套皮肤均独立调校了表面层级、圆角几何与运行态光效，点击左侧任意项即可在右侧实时感受真机质感。
        </p>

        <div className="ctrl-label">
          <span>明暗基调</span>
          <span className="ob-ap-ctrl-meta">Theme</span>
        </div>
        <div className="ob-ap-theme-bar" role="radiogroup" aria-label="明暗模式">
          {THEME_OPTIONS.map((opt, idx) => {
            const active = theme === opt.id
            const Icon = opt.Icon
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`ob-ap-theme-btn${active ? ' is-active' : ''}`}
                data-pick-theme={opt.id}
                onClick={() => onChange({ theme: opt.id })}
                onKeyDown={(e) => handleRadioKeyDown(e, THEME_OPTIONS, idx, (next) => onChange({ theme: next.id }))}
              >
                <Icon size={13} strokeWidth={1.85} aria-hidden="true" />
                <span>{opt.label}</span>
              </button>
            )
          })}
        </div>

        <div className="ctrl-label">
          <span>界面主题（5 套真令牌微缩预览）</span>
          <span className="ob-ap-ctrl-meta is-accent">{activeSkin.id}</span>
        </div>
        <div className="ob-ap-skin-gallery" role="radiogroup" aria-label="界面皮肤">
          {SKIN_OPTIONS.map((sk, idx) => {
            const active = skin === sk.id
            return (
              <button
                key={sk.id}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={sk.full}
                className={`ob-ap-skin-tile${active ? ' is-active' : ''}`}
                data-pick-skin={sk.id}
                onClick={() => onChange({ skin: sk.id })}
                onKeyDown={(e) => handleRadioKeyDown(e, SKIN_OPTIONS, idx, (next) => onChange({ skin: next.id }))}
              >
                <span className="ob-ap-skin-thumb" data-skin={sk.id} aria-hidden="true">
                  <i />
                  <span>
                    <b />
                    <em />
                  </span>
                </span>
                <span className="ob-ap-skin-name">{sk.short}</span>
              </button>
            )
          })}
        </div>
        <div className="ob-ap-skin-caption" aria-live="polite">
          <strong>{activeSkin.full}</strong>
          <span>{activeSkin.note}</span>
        </div>

        <div className="ctrl-label">
          <span>对话与代码渲染色板</span>
          <span className="ob-ap-ctrl-meta">{activePalette.name}</span>
        </div>
        <div className="ob-ap-palette-grid" role="radiogroup" aria-label="聊天渲染配色">
          {PALETTE_OPTIONS.map((pal, idx) => {
            const active = chatPalette === pal.id
            return (
              <button
                key={pal.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`ob-ap-palette-btn chat-palette-card${active ? ' is-active' : ''}`}
                data-palette={pal.id}
                data-pick-palette={pal.id}
                onClick={() => onChange({ chatPalette: pal.id })}
                onKeyDown={(e) => handleRadioKeyDown(e, PALETTE_OPTIONS, idx, (next) => onChange({ chatPalette: next.id }))}
              >
                <div className="ob-ap-palette-copy">
                  <strong>{pal.name}</strong>
                  <small>{pal.desc}</small>
                </div>
                <div className="chat-palette-swatches" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                  <i />
                  <i />
                </div>
              </button>
            )
          })}
        </div>

        <div className="ob-ap-tweak-bar">
          <div className="ob-ap-font-wrap">
            <span className="ob-ap-font-label">界面字号</span>
            <div className="ob-ap-font-stepper" role="radiogroup" aria-label="界面字号">
              {FONT_SIZES.map((sz, idx) => {
                const active = uiFontSize === sz
                return (
                  <button
                    key={sz}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={`${sz}px`}
                    className={`ob-ap-font-btn${active ? ' is-active' : ''}`}
                    data-pick-font={sz}
                    onClick={() => onChange({ uiFontSize: sz })}
                    onKeyDown={(e) => handleRadioKeyDown(e, FONT_SIZES, idx, (next) => onChange({ uiFontSize: next }))}
                  >
                    {sz}
                  </button>
                )
              })}
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={calmEffects}
            className={`ob-ap-switch${calmEffects ? ' is-on' : ''}`}
            data-toggle-calm="true"
            onClick={() => onChange({ calmEffects: !calmEffects })}
          >
            <span>减少视效</span>
            <span className="ob-ap-switch-track" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="ob-pane-right ob-ap-right">
        <div
          className="ob-ap-workbench"
          aria-label="AgentDeck 工作台实时主题预览"
          data-preview-theme={theme}
          data-preview-skin={skin}
          data-preview-palette={chatPalette}
          data-preview-font-size={uiFontSize}
          data-preview-effects={calmEffects ? 'calm' : 'full'}
        >
          <div className="ob-ap-mw-titlebar">
            <div className="ob-ap-mw-brand">
              <BrandBeaconMark />
              <span>AgentDeck</span>
            </div>
            <div className="ob-ap-mw-search">
              <span>搜索任务或命令…</span>
              <span className="mono">Ctrl+K</span>
            </div>
            <div className="ob-ap-mw-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </div>
          </div>

          <div className="ob-ap-mw-shell">
            <div className="ob-ap-mw-rail" aria-hidden="true">
              <div className="ob-ap-mw-rail-plus">
                <Zap size={14} strokeWidth={1.85} />
              </div>
              <div className="ob-ap-mw-rail-ico is-active">
                <MessageSquare size={14} strokeWidth={1.85} />
              </div>
              <div className="ob-ap-mw-rail-ico">
                <GitBranch size={14} strokeWidth={1.85} />
              </div>
              <div className="ob-ap-mw-rail-ico">
                <Users size={14} strokeWidth={1.85} />
              </div>
              <div className="ob-ap-mw-rail-ico">
                <Cpu size={14} strokeWidth={1.85} />
              </div>
            </div>

            <div className="ob-ap-mw-stream">
              <div className="ob-ap-mw-issue-top">
                <div className="ob-ap-mw-issue-head">
                  <span className="mono ob-ap-mw-id-badge">AD-104</span>
                  <strong className="ob-ap-mw-issue-title">重构并发调度内核与回合事件排空</strong>
                </div>
                <span className="mono ob-ap-mw-status-pill">运行中</span>
              </div>

              <div className="ob-ap-mw-user-bubble">
                拆分调度内核重构，修复一次性 CLI 退出期的事件排空竞态，并保持既有 IPC 契约兼容。
              </div>

              <div className="ob-ap-mw-worklog">
                <span className="ob-ap-mw-tool is-read">read · execution-kernel.ts</span>
                <span className="ob-ap-mw-tool is-edit">edit · turn-events.ts +48 -12</span>
                <span className="ob-ap-mw-tool is-cmd">cmd · smoke:changed 1.4s</span>
              </div>

              <div className="ob-ap-mw-md md">
                <h2>调度队列收敛与竞态修复</h2>
                <p>
                  已在 <code>ExecutionKernel</code> 撤回句柄前先行等待 <code>drainEventPump()</code>，并将回归冒烟派发至隔离工作树并行核验：
                </p>
                <div className="ob-ap-mw-diff">
                  <div className="ob-ap-mw-diff-bar">
                    <span>src/main/execution/execution-kernel.ts</span>
                    <span>+2 -1</span>
                  </div>
                  <div className="ob-ap-mw-diff-del">-   this.finishTurnFlow(taskId)</div>
                  <div className="ob-ap-mw-diff-add">+   await this.eventPump.drain()</div>
                  <div className="ob-ap-mw-diff-add">+   this.finishTurnFlow(taskId)</div>
                </div>
              </div>

              <div className="ob-ap-mw-composer">
                <span>继续追问，或输入 @ 引用仓库文件…</span>
                <span className="ob-ap-mw-send" aria-hidden="true">
                  <ArrowUpRight size={12} strokeWidth={1.85} />
                </span>
              </div>
            </div>

            <aside className="ob-ap-mw-dock" aria-label="执行树侧栏预览">
              <div className="ob-ap-mw-dock-head">
                <span>执行拓扑</span>
                <span className="mono">3 节点</span>
              </div>
              <div className="ob-ap-mw-tree-card">
                <div className="ob-ap-mw-tree-head">
                  <strong>{leaderName}</strong>
                  <span className="mono ob-ap-mw-tree-tag-accent">领队</span>
                </div>
                <span className="ob-ap-mw-tree-desc">统筹接口与集成验收</span>
              </div>
              <div className="ob-ap-mw-tree-card">
                <div className="ob-ap-mw-tree-head">
                  <strong>Codex · #1</strong>
                  <span className="mono ob-ap-mw-tree-tag-done">已合入</span>
                </div>
                <span className="mono ob-ap-mw-tree-meta">wt-1 · +48 -12</span>
              </div>
              <div className="ob-ap-mw-tree-card fx-running">
                <div className="ob-ap-mw-tree-head">
                  <strong>Antigravity · #2</strong>
                  <span className="mono ob-ap-mw-tree-tag-running">运行中</span>
                </div>
                <span className="mono ob-ap-mw-tree-meta">wt-2 · 补充回归测试</span>
                {!calmEffects && (
                  <span className="fx-ring" aria-hidden="true">
                    <i />
                  </span>
                )}
              </div>
            </aside>
          </div>
        </div>
      </div>
    </>
  )
}
