import { Cpu, GitBranch, Palette, ShieldCheck } from 'lucide-react'
import type { WelcomeProps } from './steps'
import './story.css'

export function Beacon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true">
      <circle cx="18" cy="13" r="6.8" stroke="var(--accent)" strokeWidth="3.2" />
      <circle cx="18" cy="13" r="1.9" fill="var(--text)" />
      <path d="M16.3 18.8H19.7V30H16.3V18.8Z" fill="var(--text)" />
      <path d="M16.8 19.6L8.2 26.5V28.6H10.5L18 22.4L25.5 28.6H27.8V26.5L19.2 19.6H16.8Z" fill="var(--text)" />
      <rect x="8.2" y="29.3" width="19.6" height="2.7" rx="0.9" fill="var(--text)" />
    </svg>
  )
}

const lanes = [
  { name: 'Codex · 疾风码手', status: '已过审', path: 'worktree/wt-main-1', output: 'sync-safety.ts +86 −14', tone: 'done' },
  { name: 'Antigravity · 工程师', status: '运行中', path: 'worktree/wt-ui-2', output: 'smoke:changed 验证中', tone: 'running' },
  { name: 'DeepSeek · 审码官', status: '只读共享', path: '0 文件写入 · 独立复核', output: '复核引用覆盖', tone: 'consult' },
]

export function Welcome({ onlineCount }: WelcomeProps) {
  const roadmap = [
    { Icon: Palette, title: '定制工作台皮肤与对话色板', detail: '5 套主题 × 4 套对话色板，切换时实时预览' },
    { Icon: Cpu, title: '探测本机引擎与默认领队', detail: onlineCount === null ? '本机可用引擎数量暂未知' : `已探测到 ${onlineCount} 个可用引擎` },
    { Icon: GitBranch, title: '绑定本地仓库并发出首个 Issue', detail: '支持任务、持续施工、目标模式与团队会议' },
  ]

  return (
    <>
      <div className="ob-pane-left ob-story-pane">
        <div className="ob-story-medallion"><Beacon size={34} /></div>
        <div className="step-eyebrow">
          <span className="step-eyebrow-line" aria-hidden="true" />LOCAL MULTI-AGENT COMMAND DECK
        </div>
        <h1 className="ob-story-hero">
          把复杂工程交给<br /><span>你的本地 AI 协作战队</span>
        </h1>
        <p className="step-lead ob-story-hero-lead">
          以 <strong>Issue</strong> 统领开发，由领队拆解目标、划分写入范围，让本机 CLI 引擎在独立的 <code>git worktree</code> 中并行交付。
          审核 Diff 后可按设置将改动应用到当前工作区。
        </p>
        <ol className="ob-story-roadmap">
          {roadmap.map(({ Icon, title, detail }, index) => (
            <li key={title}>
              <span className="ob-story-roadmap-icon"><Icon size={16} aria-hidden="true" /></span>
              <div>
                <strong>0{index + 1} · {title}</strong>
                <small aria-live={index === 1 ? 'polite' : undefined}>{detail}</small>
              </div>
            </li>
          ))}
        </ol>
      </div>

      <div className="ob-pane-right ob-story-pane ob-story-stage">
        <figure className="ob-story-blueprint">
          <figcaption className="ob-story-caption">领队派单与并行交付示意</figcaption>
          <div className="ob-story-issue">
            <div className="ob-story-row">
              <span className="ob-story-badge">YOU-142</span>
              <div>
                <strong>重构 Git 同步安全预检与冲突恢复抽屉</strong>
                <small>领队 Claude 拆解公共契约 · 派发 3 路并行子单</small>
              </div>
            </div>
            <span className="ob-story-badge">∞ 持续施工 2/3</span>
          </div>
          <svg className="ob-story-trace ob-story-fanout" viewBox="0 0 600 46" preserveAspectRatio="none" aria-hidden="true">
            <path d="M300,0 L300,18 L100,18 L100,46 M300,18 L300,46 M300,18 L500,18 L500,46" />
            <path className="ob-story-pulse" d="M300,0 L300,18 L100,18 L100,46" />
            <path className="ob-story-pulse" d="M300,0 L300,46" />
            <path className="ob-story-pulse" d="M300,0 L300,18 L500,18 L500,46" />
            <circle cx="300" cy="18" r="3" />
            <circle cx="100" cy="43" r="2.6" />
            <circle cx="300" cy="43" r="2.6" />
            <circle cx="500" cy="43" r="2.6" />
          </svg>
          <div className="ob-story-lanes">
            {lanes.map(({ name, status, path, output, tone }) => (
              <div key={name} className="ob-story-worker" data-tone={tone}>
                <div className="ob-story-row">
                  <strong>{name}</strong><span className="ob-story-status">{status}</span>
                </div>
                <code>{path}</code>
                <code className="ob-story-output">{output}</code>
              </div>
            ))}
          </div>
          <svg className="ob-story-trace ob-story-fanin" viewBox="0 0 600 36" preserveAspectRatio="none" aria-hidden="true">
            <path d="M100,0 L100,18 L300,18 L300,36 M300,0 L300,36 M500,0 L500,18 L300,18" />
            <path className="ob-story-pulse" d="M100,0 L100,18 L300,18 L300,36" />
          </svg>
          <div className="ob-story-gate">
            <ShieldCheck size={18} aria-hidden="true" />
            <div>
              <strong>领队审核 · 按设置回写当前工作区</strong>
              <small>回写后可查看未暂存的 Diff，再决定是否提交或推送</small>
            </div>
            <span className="ob-story-status" data-tone="done">+184 −32 就绪</span>
          </div>
          <div className="ob-story-trust">
            <span><Cpu size={14} aria-hidden="true" />本机 CLI 可插拔</span>
            <span><GitBranch size={14} aria-hidden="true" />Worktree 隔离并行</span>
            <span><ShieldCheck size={14} aria-hidden="true" />Diff 可审阅</span>
          </div>
        </figure>
      </div>
    </>
  )
}
