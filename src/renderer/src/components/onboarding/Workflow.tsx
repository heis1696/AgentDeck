import { useId, useRef, useState, type KeyboardEvent } from 'react'
import { Infinity as InfinityIcon, MessageSquare, ShieldCheck, Sparkles, Target, Users, Zap } from 'lucide-react'
import './story.css'

const chapters = [
  { title: '领队派单与 Worktree 隔离', detail: '并行派单、隔离写入、审核交付' },
  { title: '4 种执行形态 · ∞ 持续施工', detail: '普通任务、跨阶段接力、目标自评与团队会议' },
  { title: '键盘优先与工作区规则记忆', detail: '快捷键、文件引用、开发规则与避坑记忆' },
]

const nodes = [
  { label: '01 · ISSUE 入口', title: 'Issue 需求入口', action: '自然语言目标 + @ 文件上下文', detail: '描述目标、完成条件和范围，使用 @ 引用仓库文件，为领队补充上下文。' },
  { label: '02 · 领队统筹', title: '技术领队拆解调度', action: '定公共接口 · 划分写入边界', detail: '领队规划公共契约与写入范围，再按任务需要派给合适的队员；运行中可补充指导。' },
  { label: '03 · 隔离工作树并行层', title: 'Git Worktree 隔离', action: '写入队员使用独立工作树', detail: '写入队员可在各自的 Git worktree 中改码和验证，只读审码可共享工作区。交付时仍需核对 Diff 和冲突。' },
  { label: '04 · 审核门禁与回写', title: '领队审核与受控回写', action: '领队核验 Diff · 按设置应用至工作区', detail: '审核通过的交付可按设置应用到工作区，遇到冲突时可能需要处理。回写的改动以未暂存、未提交状态供你检查。' },
]

const workers = [
  { label: 'worktree-1', action: 'Codex 改后端', tone: 'done' },
  { label: 'worktree-2', action: 'ZetCode 改界面', tone: 'running' },
  { label: 'readonly 共享', action: 'DeepSeek 审码', tone: 'consult' },
]

const modes = [
  {
    label: '持续施工', Icon: InfinityIcon, title: '持续施工 · 多阶段接力', status: '阶段 2 / 3',
    detail: '适合跨模块的长线工程。先拆分阶段并定下验收条件，阶段收尾时记录交接简报，供下一阶段续跑。',
    rows: [
      ['已完成', '共享类型契约与设置持久化', 'done'],
      ['进行中', '引导组件接线与皮肤令牌对齐', 'running'],
      ['待接力', '多主题回归与收官总结', ''],
    ],
  },
  {
    label: '目标模式', Icon: Target, title: '目标模式 · 完成条件与护栏', status: '第 3 / 8 轮',
    detail: '先给出可核验的完成条件与异常停止条件。Agent 按轮次核对验收项，达标或满足停止条件时汇报结果。',
    rows: [
      ['已达标', '架构边界检查通过', 'done'],
      ['已达标', '设计令牌检查无新增例外', 'done'],
      ['核验中', '核对离线引擎的回退行为', 'running'],
    ],
  },
  {
    label: '团队会议', Icon: Users, title: '团队会议 · 多模型聚焦分歧', status: '3 位参会者',
    detail: '邀请不同模型讨论架构取舍或疑难问题，汇总各自的观点、分歧与待决事项，供你拍板。',
    rows: [
      ['Claude', '建议把默认领队写入引导设置', 'running'],
      ['Codex', '核对历史任务和 Issue 的升级门控', 'consult'],
      ['DeepSeek', '检查开屏退场与首屏快照的时序', 'accent'],
    ],
  },
  {
    label: '普通任务', Icon: Zap, title: '普通任务 · 单兵执行与按需派单', status: '日常开发',
    detail: '适合边界清楚的功能开发、修复与代码审查。领队可直接执行，也可按需拆分并派单。',
    rows: [
      ['指导', '运行中补充要求，帮助领队纠偏', 'accent'],
      ['查看', '跟进子单输出和 Diff', 'done'],
      ['续聊', '完成后回到原任务继续追问', 'consult'],
    ],
  },
]

const shortcuts = [
  { letter: 'N', modified: true, title: '全局快捷新建', detail: '打开快捷创建入口', preview: '可以选择执行模式，再填写目标和工作目录。' },
  { letter: 'K', modified: true, title: '打开命令面板', detail: '查找任务与工作台命令', preview: '在命令面板可搜索任务、切换皮肤并查找「打开新手引导」。' },
  { letter: '@', modified: false, title: '引用仓库文件', detail: '在输入框中搜索路径', preview: '输入 @run，选择匹配项后插入文件引用。' },
  { letter: 'Enter', modified: false, title: '发送指令', detail: 'Shift+Enter 插入多行', preview: '在任务对话输入框内，Enter 发送，Shift+Enter 换行。' },
]

function handleTabKeys(event: KeyboardEvent<HTMLDivElement>, index: number, vertical = false) {
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  const previous = vertical ? 'ArrowUp' : 'ArrowLeft'
  const next = vertical ? 'ArrowDown' : 'ArrowRight'
  let target: number
  switch (event.key) {
    case previous: target = (index + tabs.length - 1) % tabs.length; break
    case next: target = (index + 1) % tabs.length; break
    case 'Home': target = 0; break
    case 'End': target = tabs.length - 1; break
    default: return
  }
  event.preventDefault()
  event.stopPropagation()
  tabs[target]?.focus()
  tabs[target]?.click()
}

function keepButtonKeys(event: KeyboardEvent<HTMLDivElement>) {
  if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof HTMLButtonElement) {
    event.stopPropagation()
  }
}

export function Workflow() {
  const id = useId()
  const stage = useRef<HTMLDivElement>(null)
  const [chapter, setChapter] = useState(0)
  const [node, setNode] = useState(0)
  const [mode, setMode] = useState(0)
  const [shortcut, setShortcut] = useState<number | null>(null)
  const modifier = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl'
  const chapterId = (index: number) => `${id}-chapter-${index}`
  const modeId = (index: number) => `${id}-mode-${index}`
  const nodeDetailsId = `${id}-node-details`
  const shortcutDetailsId = `${id}-shortcut-details`

  function pickChapter(index: number) {
    if (index === chapter) return
    setChapter(index)
    if (stage.current) stage.current.scrollTop = 0
  }

  return (
    <>
      <div className="ob-pane-left ob-story-pane" onKeyDown={keepButtonKeys}>
        <div className="step-eyebrow">
          <span className="step-eyebrow-line" aria-hidden="true" />STEP 03 · ORCHESTRATION MODEL
        </div>
        <h2 className="step-heading">掌握多 Agent 核心协同</h2>
        <p className="step-lead">由领队拆解 Issue，队员在各自的工作树中并行交付，再按验收条件核对改动。</p>
        <div className="ob-story-chapters" role="tablist" aria-label="核心协同章节" aria-orientation="vertical"
          onKeyDown={(event) => handleTabKeys(event, chapter, true)}>
          {chapters.map(({ title, detail }, index) => (
            <button key={title} type="button" className="ob-story-chapter" role="tab"
              id={chapterId(index)} aria-controls={`${chapterId(index)}-panel`}
              aria-selected={chapter === index} tabIndex={chapter === index ? 0 : -1}
              onClick={() => pickChapter(index)}>
              <span className="ob-story-badge">0{index + 1}</span>
              <span><strong>{title}</strong><small>{detail}</small></span>
            </button>
          ))}
        </div>
        <p className="ob-story-tip">进入工作台后，按 <kbd>{modifier}+K</kbd> 搜索「打开新手引导」可回顾本页。</p>
      </div>

      <div ref={stage} className="ob-pane-right ob-story-pane ob-story-stage" onKeyDown={keepButtonKeys}>
        <section className="ob-story-panel" role="tabpanel" tabIndex={0} hidden={chapter !== 0}
          id={`${chapterId(0)}-panel`} aria-labelledby={chapterId(0)}>
          <div className="ob-story-panel-head">
            <div><h3>领队拆解 · Worktree 隔离交付</h3><small>流程示意 · 选择节点查看职责与边界</small></div>
            <span className="ob-story-badge">节点 {node + 1} / {nodes.length}</span>
          </div>
          <div className="ob-story-topology">
            <div className="ob-story-cols">
              {[MessageSquare, Zap].map((Icon, index) => (
                <button key={nodes[index].label} type="button" className="ob-story-node"
                  aria-pressed={node === index} aria-controls={nodeDetailsId} onClick={() => setNode(index)}>
                  <span className="ob-story-row">
                    <span className="ob-story-node-label">{nodes[index].label}</span><Icon size={15} aria-hidden="true" />
                  </span>
                  <strong>{nodes[index].action}</strong>
                </button>
              ))}
            </div>
            <svg className="ob-story-trace ob-story-topo-join" viewBox="0 0 600 22" preserveAspectRatio="none" aria-hidden="true">
              <path d="M150,0 L150,11 L450,11 L450,0 M300,11 L300,22" /><circle cx="300" cy="11" r="2.6" />
            </svg>
            <div className="ob-story-worker-layer" role="group" aria-label={nodes[2].label}>
              <div className="ob-story-panel-head"><span>{nodes[2].label}</span><span>独立工作树 / 只读复核</span></div>
              <div className="ob-story-lanes">
                {workers.map(({ label, action, tone }) => (
                  <button key={label} type="button" className="ob-story-node" data-tone={tone}
                    aria-pressed={node === 2} aria-controls={nodeDetailsId} onClick={() => setNode(2)}>
                    <span className="ob-story-node-label">{label}</span><strong>{action}</strong>
                  </button>
                ))}
              </div>
            </div>
            <svg className="ob-story-trace ob-story-topo-link" viewBox="0 0 600 18" preserveAspectRatio="none" aria-hidden="true">
              <path d="M300,0 L300,18" /><circle cx="300" cy="14" r="2.6" />
            </svg>
            <button type="button" className="ob-story-node ob-story-row" data-tone="done"
              aria-pressed={node === 3} aria-controls={nodeDetailsId} onClick={() => setNode(3)}>
              <span><span className="ob-story-node-label">{nodes[3].label}</span><strong>{nodes[3].action}</strong></span>
              <ShieldCheck size={17} aria-hidden="true" />
            </button>
          </div>
          <div className="ob-story-explain" id={nodeDetailsId} role="status" aria-atomic="true">
            <Sparkles size={16} aria-hidden="true" />
            <div><strong>{nodes[node].title}</strong><p>{nodes[node].detail}</p></div>
          </div>
        </section>

        <section className="ob-story-panel" role="tabpanel" tabIndex={0} hidden={chapter !== 1}
          id={`${chapterId(1)}-panel`} aria-labelledby={chapterId(1)}>
          <div><h3>按工程跨度选择执行形态</h3><small>模式示意 · 新建任务时可选择对应模式</small></div>
          <div className="ob-story-mode-tabs" role="tablist" aria-label="协作模式"
            onKeyDown={(event) => handleTabKeys(event, mode)}>
            {modes.map(({ label, Icon }, index) => (
              <button key={label} type="button" className="ob-story-mode-tab" role="tab"
                id={modeId(index)} aria-controls={`${modeId(index)}-panel`}
                aria-selected={mode === index} tabIndex={mode === index ? 0 : -1} onClick={() => setMode(index)}>
                <Icon size={15} aria-hidden="true" /><span>{label}</span>
              </button>
            ))}
          </div>
          {modes.map(({ title, status, detail, rows }, index) => (
            <div key={title} className="ob-story-mode-card" role="tabpanel" tabIndex={0} hidden={mode !== index}
              id={`${modeId(index)}-panel`} aria-labelledby={modeId(index)}>
              <div className="ob-story-panel-head"><strong>{title}</strong><span className="ob-story-badge">{status}</span></div>
              <p>{detail}</p>
              <ul className="ob-story-mode-rows">
                {rows.map(([badge, description, tone]) => (
                  <li key={description}><span className="ob-story-badge" data-tone={tone}>{badge}</span><span>{description}</span></li>
                ))}
              </ul>
              <div className="ob-story-mode-foot"><kbd>{modifier}+N</kbd> 在工作台打开快捷创建</div>
            </div>
          ))}
        </section>

        <section className="ob-story-panel" role="tabpanel" tabIndex={0} hidden={chapter !== 2}
          id={`${chapterId(2)}-panel`} aria-labelledby={chapterId(2)}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
              event.preventDefault()
              event.stopPropagation()
              setShortcut(1)
            }
          }}>
          <div className="ob-story-panel-head">
            <div><h3>键盘操作与工作区记忆</h3><small>快捷键示意 · 选择键帽预览对应操作</small></div>
            <button type="button" className="ob-story-try" onClick={() => setShortcut(1)}
              aria-controls={shortcutDetailsId}>试用 {modifier}+K</button>
          </div>
          <div className="ob-story-cols">
            {shortcuts.map(({ letter, modified, title, detail }, index) => (
              <button key={letter} type="button" className="ob-story-key" aria-pressed={shortcut === index}
                aria-controls={shortcutDetailsId} onClick={() => setShortcut(index)}>
                <span><strong>{title}</strong><small>{detail}</small></span>
                <span className="ob-story-keycaps">{modified && <kbd>{modifier}</kbd>}<kbd>{letter}</kbd></span>
              </button>
            ))}
          </div>
          <div className="ob-story-search" id={shortcutDetailsId} role="status" aria-atomic="true">
            <div>
              <span className="ob-story-badge">@ 检索示例</span>{' '}
              输入 <code>@run</code> → <code>src/main/runner.ts</code>
            </div>
            {shortcut !== null && (
              <p><strong>{shortcuts[shortcut].title} · </strong>{shortcuts[shortcut].preview}</p>
            )}
          </div>
          <div className="ob-story-cols ob-story-assets">
            <article>
              <h4><ShieldCheck size={15} aria-hidden="true" />项目开发规则</h4>
              <p>全局或仓库规则可写明验证命令与改动范围，供领队和队员执行时参照。</p>
            </article>
            <article>
              <h4><Sparkles size={15} aria-hidden="true" />跨会话避坑记忆</h4>
              <p>在同一工作区复用经验。关联源码变更时，记忆可标记为已漂移，方便重新核对。</p>
            </article>
          </div>
        </section>
      </div>
    </>
  )
}
