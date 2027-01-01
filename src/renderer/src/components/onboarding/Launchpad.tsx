/**
 * 引导幕 05 · 首单启航（视觉基准 docs/plan/onboarding-flow-prototype.html · buildStageLaunchpad）。
 *
 * 职责边界（YOU-1468）：
 * - 四种执行模式（任务 / 持续施工 / 目标模式 / 团队会议）、提示词与目标完成条件编辑、
 *   目录选择（bridge.pickDir + 最近列表 + 纯对话无目录模式）与随模式联动的试飞模板。
 * - 草稿完全受控：所有编辑只回调 onChange(patch)，组件不持有草稿状态；
 *   模式切换、目录选择、模板联动都不清空已编辑内容（切走目标的完成条件字段也仅隐藏不清理）。
 * - 确认创建由宿主底栏送现有快捷新建流程，本组件不启动任务、不放占位按钮。
 * - 模板点击为显式「一键填入」：覆写提示词（含模板自带的完成条件），与原型行为一致。
 */
import { useId, useMemo, useState } from 'react'
import {
  CornerUpLeft,
  FolderOpen,
  GitBranch,
  Infinity as InfinityIcon,
  MessageSquare,
  ShieldCheck,
  Target,
  Users,
  Zap
} from 'lucide-react'
import { bridge } from '../../api'
import type { FirstIssueDraft, LaunchpadProps } from './steps'
import './setup.css'

interface StarterTemplate {
  tag: string
  label: string
  prompt: string
  completion?: string
}

/** 有工作区时按模式联动的高质量首单模板。 */
const REPO_TEMPLATES: Record<FirstIssueDraft['mode'], StarterTemplate[]> = {
  task: [
    {
      tag: '只读体检',
      label: '梳理仓库目录架构与 3 个优先改进切口',
      prompt: '梳理当前仓库的目录结构与核心入口模块，识别 3 个最值得优先收敛的架构改进点并给出依据。'
    },
    {
      tag: '施工拆解',
      label: '将复杂需求拆解为带验收门的阶段清单',
      prompt: '帮我把一项跨前后端的新特性拆解为 3 个可独立验证、写入边界互不重叠的施工阶段。'
    }
  ],
  continuous: [
    {
      tag: '持续接力',
      label: '按清单逐项推进，跨阶段自动接力',
      prompt: '按既定施工清单逐项推进：完成一项即自动接力下一项，并在每个阶段结束时给出简报与下一步计划。'
    },
    {
      tag: '常驻守卫',
      label: '盯住构建与测试，失败即修复',
      prompt: '持续关注当前分支的构建与测试状态，发现失败立即定位并修复，保持绿灯。'
    }
  ],
  goal: [
    {
      tag: '目标护栏',
      label: '补齐或刷新项目快速上手架构文档',
      prompt: '基于当前仓库真实源码结构，生成或更新一份面向新成员的架构导览与本地启动验证清单。',
      completion: '架构导览覆盖全部顶层目录与核心模块，本地启动验证清单每一步均可执行并通过。'
    },
    {
      tag: '缺口收敛',
      label: '清理高优先级 TODO 与已知缺陷',
      prompt: '盘点当前仓库中高优先级的 TODO 与已知缺陷，按影响面排序并逐项修复，直至目标达成。',
      completion: '清单内所有条目均已修复或附明确豁免理由，相关测试全绿。'
    }
  ],
  meeting: [
    {
      tag: '风险审计',
      label: '拉多位模型会诊近期改动的边界与竞态风险',
      prompt: '请各位围绕当前工作区近期核心改动，从并发安全、错误处理与跨平台路径兼容三个视角指出潜在隐患。'
    },
    {
      tag: '方案评审',
      label: '多模型评审一项技术选型的取舍',
      prompt: '请各位就「引入 X 方案」的收益、成本与迁移风险各抒己见，只议分歧，最后由主持人收敛结论。'
    }
  ]
}

/** 纯对话（无目录）模式下的模板：不假设仓库上下文。 */
const CHAT_TEMPLATES: Record<FirstIssueDraft['mode'], StarterTemplate[]> = {
  task: [
    {
      tag: '方案梳理',
      label: '把一段模糊需求整理成可执行任务书',
      prompt: '请先问我希望解决什么问题，再帮我整理一份写明目标、范围和验收标准的任务描述。'
    },
    {
      tag: '认识流程',
      label: '模拟一次多人协作，了解如何分工与验收',
      prompt: '以开发一个本地待办清单为例，演示怎么拆分任务、分配工作和检查结果。只展示示例，不创建文件或派单。'
    },
    {
      tag: '方案对比',
      label: '比较两种本地数据存储方案',
      prompt: '为一个离线笔记工具比较 SQLite 和本地 Markdown 文件，说明各自的搜索、备份和迁移方式。'
    }
  ],
  continuous: [
    {
      tag: '清单推演',
      label: '把目标拆成清单并逐项推演',
      prompt: '把一个复杂目标拆解为有序清单，逐项推演执行方式与预期产出，直到清单全部覆盖。'
    }
  ],
  goal: [
    {
      tag: '目标推演',
      label: '产出一份可执行的阶段计划与验收清单',
      prompt: '在不触碰文件的前提下，围绕我的目标产出分阶段计划，每个阶段附明确产出物与验收标准。',
      completion: '给出分阶段计划，每阶段含明确产出物与可检验的验收标准，且阶段间依赖清晰。'
    }
  ],
  meeting: [
    {
      tag: '方案推演',
      label: '对比两种技术架构选型的取舍',
      prompt: '对比本地 SQLite 与 JSONL 事件日志在桌面端多进程场景下的读写吞吐、崩溃恢复与迁移成本。'
    }
  ]
}

const MODES: Array<{ id: FirstIssueDraft['mode']; icon: typeof Zap; label: string; tip: string }> = [
  { id: 'task', icon: Zap, label: '任务', tip: '标准单任务：一次性派发并验收' },
  { id: 'continuous', icon: InfinityIcon, label: '持续施工', tip: '跨阶段自动接力，持续推进清单' },
  { id: 'goal', icon: Target, label: '目标模式', tip: '围绕目标自主推进，验收护栏把关' },
  { id: 'meeting', icon: Users, label: '团队会议', tip: '多位模型同席研讨，只议分歧' }
]

function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const cut = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  return cut >= 0 ? trimmed.slice(cut + 1) : trimmed || path
}

export function Launchpad({ draft, onChange, recentWorkspaces, leader, onChooseLeader }: LaunchpadProps) {
  const promptId = useId()
  const completionId = useId()
  const [picking, setPicking] = useState(false)
  const [pickError, setPickError] = useState('')
  const hasDir = draft.workdir.trim().length > 0

  const templates = useMemo(() => (hasDir ? REPO_TEMPLATES : CHAT_TEMPLATES)[draft.mode], [hasDir, draft.mode])

  async function browse() {
    if (picking) return
    setPickError('')
    setPicking(true)
    try {
      const dir = await bridge.pickDir()
      // 取消选择返回空串：不改动当前草稿
      if (dir) onChange({ workdir: dir })
    } catch (error) {
      setPickError(error instanceof Error ? error.message : String(error))
    } finally {
      setPicking(false)
    }
  }

  function applyTemplate(template: StarterTemplate) {
    onChange(template.completion === undefined ? { prompt: template.prompt } : { prompt: template.prompt, completion: template.completion })
  }

  return (
    <>
      <div className="ob-pane-left">
        <div className="step-eyebrow">
          <span className="step-eyebrow-line" />
          <span>STEP 05 · WORKSPACE &amp; FIRST ISSUE</span>
        </div>
        <h2 className="step-heading">绑定项目，发出第 1 个 Issue</h2>
        <p className="step-lead">
          关联本地 Git 仓库即可解锁分支状态卡、隔离 Worktree 派单与项目记忆；也可先以纯对话模式启航。
        </p>

        {pickError && <p role="alert">{pickError}</p>}
        <div className="ctrl-label">
          <span>选择工作区</span>
          <button type="button" className="btn ghost" onClick={() => void browse()} disabled={picking}>
            <FolderOpen size={13} />
            <span>{picking ? '等待选择…' : '浏览本地目录…'}</span>
          </button>
        </div>

        <div className="ob-ws-list" role="radiogroup" aria-label="选择工作区目录">
          <button type="button" role="radio" aria-checked={!hasDir} className={`ob-ws-card ${hasDir ? '' : 'is-active'}`} onClick={() => onChange({ workdir: '' })}>
            <div className="ob-ws-meta">
              <strong>
                <MessageSquare size={13} />
                <span className="ob-ws-name">纯对话 · 不绑定目录</span>
              </strong>
              <span className="ob-ws-path">适合讨论方案。需要只读时，请在任务中明确说明。</span>
            </div>
          </button>
          {recentWorkspaces.map((path) => {
            const active = path === draft.workdir
            return (
              <button
                key={path}
                type="button"
                role="radio"
                aria-checked={active}
                className={`ob-ws-card ${active ? 'is-active' : ''}`}
                onClick={() => onChange({ workdir: path })}
                title={path}
              >
                <div className="ob-ws-meta">
                  <strong>
                    <GitBranch size={13} />
                    <span className="ob-ws-name">{baseName(path)}</span>
                  </strong>
                  <span className="ob-ws-path">{path}</span>
                </div>
              </button>
            )
          })}
          {recentWorkspaces.length === 0 && (
            <p className="ob-ws-empty">暂无最近工作区，点击「浏览本地目录…」选择一个本地 Git 仓库。</p>
          )}
        </div>

        <div className="ctrl-label">
          <span>一键填入首单试飞模板</span>
          <span className="ob-tpl-hint">随模式联动 · Starter</span>
        </div>
        <div className="ob-tpl-stack">
          {templates.map((template) => (
            <button
              key={template.tag}
              type="button"
              className={`ob-tpl-btn ${draft.prompt === template.prompt ? 'is-active' : ''}`}
              onClick={() => applyTemplate(template)}
              title={template.prompt}
            >
              <span className="ob-tpl-tag">{template.tag}</span>
              <span className="ob-tpl-label">{template.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="ob-pane-right">
        <section className="ob-cockpit" aria-label="首单任务发射台">
          <div className="ob-cockpit-modebar">
            <div className="ob-cockpit-modes" role="radiogroup" aria-label="首单执行模式">
              {MODES.map((mode) => {
                const Icon = mode.icon
                const active = draft.mode === mode.id
                return (
                  <button
                    key={mode.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`ob-cockpit-pill ${active ? 'is-active' : ''}`}
                    title={mode.tip}
                    onClick={() => onChange({ mode: mode.id })}
                  >
                    <Icon size={12} />
                    <span>{mode.label}</span>
                  </button>
                )
              })}
            </div>
            <span className="ob-cockpit-scope" title={hasDir ? draft.workdir : undefined}>
              {hasDir ? draft.workdir : '未绑定项目目录'}
            </span>
          </div>

          {draft.mode === 'goal' && (
            <div className="ob-cockpit-goal">
              <label className="ctrl-label ob-cockpit-goal-label" htmlFor={completionId}>
                <span>
                  <Target size={12} />
                  目标完成条件（验收护栏）
                </span>
              </label>
              <textarea
                id={completionId}
                className="ob-cockpit-input"
                value={draft.completion}
                onChange={(event) => onChange({ completion: event.target.value })}
                placeholder="定义可检验的完成标准，例如：架构导览覆盖全部顶层目录，启动清单可逐步执行通过。"
              />
            </div>
          )}

          {draft.mode === 'meeting' && (
            <div className="ob-cockpit-meeting">
              <Users size={13} />
              <span>
                <strong>参会席位：</strong>
                在下一步选择参会成员并确认议题
              </span>
            </div>
          )}

          <textarea
            id={promptId}
            className="ob-cockpit-input ob-cockpit-prompt"
            aria-label="首个 Issue 描述"
            value={draft.prompt}
            onChange={(event) => onChange({ prompt: event.target.value })}
            placeholder="描述你想交给团队完成的目标、范围或待排查问题…"
          />

          <div className="ob-cockpit-footer">
            <div className="ob-cockpit-chips">
              <span className={`ob-leader-chip ${leader ? '' : 'is-missing'}`} role="status">
                <span className="ob-leader-dot" aria-hidden="true" />
                <span>
                  领队：<strong>{leader ? leader.name : '未选定'}</strong>
                </span>
              </span>
            </div>
            <button type="button" className="btn ghost" onClick={onChooseLeader}>
              <CornerUpLeft size={13} />
              <span>{leader ? '更换领队' : '去选领队'}</span>
            </button>
          </div>
        </section>

        <div className="ob-safety">
          <ShieldCheck size={14} />
          <span>
            下一步会打开快捷新建。请核对目录、执行权限和任务要求，再确认是否启动。
          </span>
        </div>
      </div>
    </>
  )
}
