import {
  ArrowRight,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  Clock,
  FlaskConical,
  GitCompare,
  History,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  ShieldCheck,
  Trash2,
  TriangleAlert
} from 'lucide-react'
import {
  BACKEND_IDS,
  type Automation,
  type AutomationDryRunResult,
  type AutomationOutputMode,
  type AutomationRunRecord,
  type PatrolChangeGate,
  type PatrolSchedule
} from '../../../../shared/types'
import { isSystemAgent } from '../../../../shared/triage'
import type { AgentInfo } from '../../api'
import {
  basenameOfPath,
  formatAgentName,
  formatGateLabel,
  formatNextRunLabel,
  formatOutputModeLabel,
  formatQuotaLabel,
  formatScheduleLabel,
  outputPairFromMode,
  PATROL_TEMPLATES,
  projectPipelineState,
  resolveOutputMode,
  runStatusMeta,
  type PatrolTemplatePreset
} from './automationModel'
import { PipelineGlyphIcon, RunStatusIcon } from './automationIcons'
import type { PopoverSpec } from './InlinePopover'

export function PatrolPipeline({
  patrols,
  agents,
  runsById,
  allRuns,
  expandedId,
  onSelectExpand,
  replayRunIdByPatrol,
  onSelectReplay,
  dryRunByPatrol,
  onDryRun,
  onClearDryRun,
  onRunNow,
  onToggle,
  onEdit,
  onDelete,
  onInlineUpdate,
  onOpenPopover,
  onOpenTask,
  onOpenCreatePatrol,
  onUseTemplate,
  pendingIds
}: {
  patrols: Automation[]
  agents: AgentInfo[]
  runsById: Record<string, AutomationRunRecord[]>
  allRuns: AutomationRunRecord[]
  expandedId: string | null
  onSelectExpand: (id: string) => void
  replayRunIdByPatrol: Record<string, string | null>
  onSelectReplay: (patrolId: string, runId: string | null) => void
  dryRunByPatrol: Record<string, AutomationDryRunResult | null>
  onDryRun: (item: Automation) => void
  onClearDryRun: (patrolId: string) => void
  onRunNow: (item: Automation) => void
  onToggle: (item: Automation) => void
  onEdit: (item: Automation) => void
  onDelete: (item: Automation) => void
  onInlineUpdate: (id: string, patch: Partial<Automation>, toastMsg: string) => void
  onOpenPopover: (spec: PopoverSpec) => void
  onOpenTask?: (taskId: string) => void
  onOpenCreatePatrol: () => void
  onUseTemplate: (template: PatrolTemplatePreset) => void
  pendingIds: readonly string[]
}) {
  const enabledCount = patrols.filter((item) => item.enabled).length
  const zeroCostSkipsCount = allRuns.filter(
    (run) => run.status === 'skipped_no_change' || run.status === 'skipped_quota_low'
  ).length
  const alertCount = patrols.filter(
    (item) => item.lastStatus === 'alert' || item.lastStatus === 'failed'
  ).length

  const openSchedulePopover = (anchorEl: HTMLElement, item: Automation) => {
    const current = formatScheduleLabel(item.schedule, item.scheduleMinutes)
    const presets: Array<{ label: string; schedule: PatrolSchedule; minutes: number }> = [
      { label: '每 15 分钟', schedule: { mode: 'interval', minutes: 15 }, minutes: 15 },
      { label: '每 30 分钟', schedule: { mode: 'interval', minutes: 30 }, minutes: 30 },
      { label: '每小时', schedule: { mode: 'interval', minutes: 60 }, minutes: 60 },
      { label: '每日 09:30', schedule: { mode: 'daily', hour: 9, minute: 30 }, minutes: 1440 },
      { label: '工作日 09:30', schedule: { mode: 'weekdays', hour: 9, minute: 30 }, minutes: 1440 }
    ]
    onOpenPopover({
      id: `pnode-schedule-${item.id}`,
      anchorEl,
      title: '修改触发日程（立即重算下次时刻）',
      options: presets.map((p, idx) => ({
        id: `sched-${idx}`,
        label: p.label,
        active: current === p.label,
        onSelect: () => onInlineUpdate(
          item.id,
          { schedule: p.schedule, scheduleMinutes: p.minutes },
          `触发日程已更新为「${p.label}」`
        )
      })),
      customInput: {
        type: 'number',
        min: 1,
        placeholder: '自定义间隔（分钟）…',
        initialValue: String(item.scheduleMinutes || 60),
        applyLabel: '设间隔',
        onApply: (raw) => {
          const mins = Math.max(1, Math.min(525_600, Math.round(Number(raw) || 60)))
          onInlineUpdate(
            item.id,
            { schedule: { mode: 'interval', minutes: mins }, scheduleMinutes: mins },
            `触发日程已更新为「每 ${mins} 分钟」`
          )
        }
      }
    })
  }

  const openGatePopover = (anchorEl: HTMLElement, item: Automation) => {
    const current = item.changeGate ?? 'always'
    const options: Array<{ gate: PatrolChangeGate; label: string; hint: string }> = [
      { gate: 'git_new_commit', label: 'Git 新提交', hint: '推荐 · 零变动零消耗' },
      { gate: 'git_dirty_or_commit', label: 'HEAD 或工作区改动', hint: '含未提交脏改动' },
      { gate: 'always', label: '总是执行（无门控）', hint: '不检查 Git' }
    ]
    onOpenPopover({
      id: `pnode-gate-${item.id}`,
      anchorEl,
      title: '修改 Git 变动门控',
      options: options.map((o) => ({
        id: o.gate,
        label: o.label,
        hint: o.hint,
        active: current === o.gate,
        onSelect: () => onInlineUpdate(item.id, { changeGate: o.gate }, `变动门控已更新为「${o.label}」`)
      }))
    })
  }

  const openQuotaPopover = (anchorEl: HTMLElement, item: Automation) => {
    const current = item.quotaGuard ?? 'tier3'
    const options: Array<{ guard: 'tier3' | 'tier2' | 'off'; label: string; hint: string }> = [
      { guard: 'tier3', label: '≤三档告急熔断', hint: '默认 · 告急自动跳过' },
      { guard: 'tier2', label: '≤二档偏低熔断', hint: '偏保守护额' },
      { guard: 'off', label: '关闭熔断', hint: '始终放行' }
    ]
    onOpenPopover({
      id: `pnode-quota-${item.id}`,
      anchorEl,
      title: '修改订阅配额熔断保护',
      options: options.map((o) => ({
        id: o.guard,
        label: o.label,
        hint: o.hint,
        active: current === o.guard,
        onSelect: () => onInlineUpdate(item.id, { quotaGuard: o.guard }, `配额保护已更新为「${o.label}」`)
      }))
    })
  }

  const openAgentPopover = (anchorEl: HTMLElement, item: Automation) => {
    const assignable = BACKEND_IDS.flatMap((backend) =>
      agents.filter((agent) => agent.backend === backend && !isSystemAgent(agent))
    )
    onOpenPopover({
      id: `pnode-agent-${item.id}`,
      anchorEl,
      title: '切换值班执行 Agent',
      options: [
        {
          id: 'default-agent',
          label: '默认后端',
          hint: 'zcode',
          active: !item.agentId,
          onSelect: () => onInlineUpdate(item.id, { agentId: '' }, '执行者已切换为「默认后端」')
        },
        ...assignable.map((agent) => ({
          id: agent.id,
          label: agent.name,
          hint: agent.backend,
          active: item.agentId === agent.id,
          onSelect: () => onInlineUpdate(item.id, { agentId: agent.id }, `执行者已切换为「${agent.name}」`)
        }))
      ]
    })
  }

  const openOutputPopover = (anchorEl: HTMLElement, item: Automation) => {
    const current = resolveOutputMode(item)
    const options: Array<{ mode: AutomationOutputMode; label: string; hint: string }> = [
      { mode: 'issue_on_alert', label: '仅异常建 Issue', hint: '推荐 · 零垃圾卡片' },
      { mode: 'always_issue', label: '每次建 Issue', hint: '每次都建任务' },
      { mode: 'log_only', label: '仅写入历史', hint: '静默归档' }
    ]
    onOpenPopover({
      id: `pnode-output-${item.id}`,
      anchorEl,
      title: '修改产出降噪策略',
      options: options.map((o) => ({
        id: o.mode,
        label: o.label,
        hint: o.hint,
        active: current === o.mode,
        onSelect: () => onInlineUpdate(
          item.id,
          outputPairFromMode(o.mode),
          `产出策略已更新为「${o.label}」`
        )
      }))
    })
  }

  return (
    <section className="ad-section" aria-label="智能值班">
      <div className="ad-sec-bar">
        <div className="ad-sec-bar-left">
          <h2>智能值班</h2>
          <span className="ad-sec-summary">
            <span><b>{enabledCount}</b> 项启用中</span>
            <span className="ad-dot-sep" aria-hidden="true">·</span>
            <span className="ad-sum-ok"><b>{zeroCostSkipsCount}</b> 次零消耗跳过</span>
            <span className="ad-dot-sep" aria-hidden="true">·</span>
            <span className="ad-sum-warn"><b>{alertCount}</b> 项待处理告警</span>
          </span>
        </div>
        <span className="ad-sec-tip">点击任意管线节点就地改配置 · 点击历史刻度回放真实路径</span>
      </div>

      {patrols.length === 0 ? (
        <div className="ad-patrol-empty">
          <div>
            <strong>还没有后台智能值班</strong>
            <p>支持 Git 变动零消耗门控、订阅配额熔断保护与异常自动建 Issue 降噪。</p>
          </div>
          <button type="button" className="btn primary sm" onClick={onOpenCreatePatrol}>
            <Plus size={14} /> 新建智能值班
          </button>
        </div>
      ) : (
        <div className="ad-patrol-deck">
          {patrols.map((item) => {
            const pendingRow = pendingIds.includes(item.id)
            const isExpanded = item.id === expandedId
            const itemRuns = runsById[item.id] ?? []
            const agentLabel = formatAgentName(item.agentId, agents)

            if (!isExpanded) {
              const latestStatus = itemRuns[0]?.status ?? item.lastStatus
              const shortGit = latestStatus === 'skipped_no_change'
              const shortQuota = latestStatus === 'skipped_quota_low'
              const isAlert = latestStatus === 'alert' || latestStatus === 'failed'
              return (
                <article
                  key={item.id}
                  className={`ad-patrol-compact automation-row${item.enabled ? '' : ' paused'}`}
                  data-patrol-id={item.id}
                  onClick={() => onSelectExpand(item.id)}
                >
                  <div className="ad-pc-name">
                    <span
                      className={`ad-pc-dot ${!item.enabled ? 'is-off' : latestStatus === 'running' ? 'is-run' : isAlert ? 'is-warn' : 'is-on'}`}
                      aria-hidden="true"
                    />
                    <span className="ad-pc-title" title={item.name}>{item.name}</span>
                  </div>

                  <div className="ad-mini-pipe" aria-hidden="true">
                    <span className={`ad-mp-node ${item.enabled ? 'ok' : 'skip'}`}>
                      <Clock size={11} aria-hidden="true" />
                      {formatScheduleLabel(item.schedule, item.scheduleMinutes)}
                    </span>
                    <span className={`ad-mp-line ${item.enabled ? 'ok' : 'dead'}`} />
                    <span className={`ad-mp-node ${!item.enabled ? 'dead' : shortGit ? 'skip' : 'ok'}`}>
                      <GitCompare size={11} aria-hidden="true" />
                      {shortGit ? '未变跳过' : item.changeGate === 'always' ? '无门控' : '门控'}
                    </span>
                    <span className={`ad-mp-line ${!item.enabled || shortGit ? 'dead' : 'ok'}`} />
                    <span className={`ad-mp-node ${!item.enabled || shortGit ? 'dead' : shortQuota ? 'warn' : 'ok'}`}>
                      <ShieldCheck size={11} aria-hidden="true" />
                      {shortQuota ? '配额熔断' : '配额'}
                    </span>
                    <span className={`ad-mp-line ${!item.enabled || shortGit || shortQuota ? 'dead' : 'ok'}`} />
                    <span className={`ad-mp-node ${!item.enabled || shortGit || shortQuota ? 'dead' : isAlert ? 'warn' : 'ok'}`}>
                      <Bot size={11} aria-hidden="true" />
                      {agentLabel}
                    </span>
                  </div>

                  <span className="ad-pc-meta">
                    {shortQuota ? '配额熔断跳过' : isAlert ? (
                      <><TriangleAlert size={12} aria-hidden="true" />发现告警</>
                    ) : formatNextRunLabel(item)}
                  </span>

                  <div className="ad-pc-actions" onClick={(event) => event.stopPropagation()}>
                    <button
                      type="button"
                      className={`toggle-control compact ${item.enabled ? 'on' : ''}`}
                      disabled={pendingRow}
                      onClick={() => onToggle(item)}
                      aria-label={item.enabled ? '暂停自动化' : '启用自动化'}
                      title={item.enabled ? '暂停值班' : '启用值班'}
                    >
                      <span />
                    </button>
                    <button
                      type="button"
                      className="icon-btn danger-icon"
                      title="删除自动化"
                      aria-label="删除自动化"
                      disabled={pendingRow}
                      onClick={() => onDelete(item)}
                    >
                      <Trash2 size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => onSelectExpand(item.id)}
                      aria-label={`展开 ${item.name}`}
                    >
                      展开 <ChevronDown size={12} />
                    </button>
                  </div>
                </article>
              )
            }

            const replayId = replayRunIdByPatrol[item.id] ?? null
            const replayRun = replayId ? (itemRuns.find((r) => r.id === replayId) ?? null) : null
            const dryRun = dryRunByPatrol[item.id] ?? null
            const proj = projectPipelineState({
              patrol: item,
              agentLabel,
              runs: itemRuns,
              replayRun,
              dryRun
            })
            const ticks = itemRuns.slice(0, 20).reverse()
            const outputMode = resolveOutputMode(item)

            return (
              <article
                key={item.id}
                className={`ad-patrol-expanded automation-row${item.enabled ? '' : ' paused'}${proj.mode !== 'live' ? ' is-replay' : ''}`}
                data-patrol-id={item.id}
                data-pipeline-mode={proj.mode}
              >
                <div className="ad-pe-head">
                  <div className="ad-pe-head-left">
                    <strong>{item.name}</strong>
                    <span className={`ad-pill ${!item.enabled ? '' : proj.statusKind === 'run' ? 'run' : proj.statusKind === 'alert' ? 'warn' : proj.statusKind === 'failed' ? 'err' : 'ok'}`}>
                      {!item.enabled
                        ? '已暂停'
                        : proj.statusKind === 'run'
                          ? <><RunStatusIcon kind="dot" />执行中</>
                          : proj.statusKind === 'alert'
                            ? <><RunStatusIcon kind="alert" />异常告警</>
                            : proj.statusKind === 'failed'
                              ? <><RunStatusIcon kind="x" />执行失败</>
                              : <><RunStatusIcon kind="dot" />已启用</>}
                    </span>
                    {item.workdir ? (
                      <span className="ad-pe-workdir mono" title={item.workdir}>{basenameOfPath(item.workdir)}</span>
                    ) : (
                      <span className="ad-pill warn">未绑定工作目录</span>
                    )}
                    <span className="ad-pe-next">{formatNextRunLabel(item)}</span>
                  </div>

                  <div className="ad-pe-head-right">
                    <button
                      type="button"
                      className="btn xs"
                      disabled={pendingRow}
                      onClick={() => onDryRun(item)}
                      title="不启动 Agent，实时预检 Git 指纹与配额并推演管线落点"
                      data-dry-run-btn
                    >
                      <FlaskConical size={12} /> 预演下一次
                    </button>
                    <button
                      type="button"
                      className="btn xs primary"
                      disabled={pendingRow || !item.enabled}
                      onClick={() => onRunNow(item)}
                      title={item.enabled ? '手动立即触发（忽略无变动跳过）' : '请先启用此值班'}
                      data-run-now-btn
                    >
                      <Play size={12} /> 立即运行
                    </button>
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={pendingRow}
                      onClick={() => onEdit(item)}
                      data-edit-automation
                    >
                      <Pencil size={12} /> 编辑
                    </button>
                    <button
                      type="button"
                      className={`toggle-control compact ${item.enabled ? 'on' : ''}`}
                      disabled={pendingRow}
                      onClick={() => onToggle(item)}
                      aria-label={item.enabled ? '暂停自动化' : '启用自动化'}
                      title={item.enabled ? '暂停值班' : '启用值班'}
                    >
                      <span />
                    </button>
                    <button
                      type="button"
                      className="icon-btn danger-icon"
                      title="删除自动化"
                      aria-label="删除自动化"
                      disabled={pendingRow}
                      onClick={() => onDelete(item)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>

                {proj.mode === 'replay' && (
                  <div className="ad-replay-banner" role="status" data-replay-banner>
                    <span>
                      <History size={13} aria-hidden="true" />
                      正在回放历史执行：<b>{proj.timeLabel || '历史时刻'}</b> — 整条 5 节点管线已还原当次真实路径
                    </span>
                    <button type="button" className="btn xs" onClick={() => onSelectReplay(item.id, null)}>
                      <RotateCcw size={12} /> 返回当前实时态
                    </button>
                  </div>
                )}

                {proj.mode === 'dryrun' && dryRun && (
                  <div className="ad-replay-banner dryrun" role="status" data-dryrun-banner>
                    <span>
                      <FlaskConical size={13} aria-hidden="true" />
                      下一次运行预演结果（零消耗推演）：{dryRun.summary}
                    </span>
                    <button type="button" className="btn xs" onClick={() => onClearDryRun(item.id)}>
                      结束预演
                    </button>
                  </div>
                )}

                <div className="ad-pipeline-scroll">
                  <div className="ad-pipeline-stage">
                    <svg
                      className="ad-pipeline-svg"
                      viewBox="0 0 1000 96"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      <line
                        x1="125" y1="34" x2="256" y2="34"
                        className={`ad-pipe-line is-${proj.l12}`}
                        vectorEffect="non-scaling-stroke"
                      />
                      <line
                        x1="316" y1="34" x2="446" y2="34"
                        className={`ad-pipe-line is-${proj.l23}`}
                        vectorEffect="non-scaling-stroke"
                      />
                      <line
                        x1="506" y1="34" x2="637" y2="34"
                        className={`ad-pipe-line is-${proj.l34}`}
                        vectorEffect="non-scaling-stroke"
                      />
                      <path
                        d="M 697 34 L 748 34 L 748 22 L 785 22"
                        fill="none"
                        className={`ad-pipe-line is-${proj.l4ok}`}
                        vectorEffect="non-scaling-stroke"
                      />
                      <path
                        d="M 748 34 L 748 68 L 785 68"
                        fill="none"
                        className={`ad-pipe-line is-${proj.l4al}`}
                        vectorEffect="non-scaling-stroke"
                      />
                    </svg>

                    <div className="ad-pipeline-grid">
                      <button
                        type="button"
                        className={`ad-p-node ${proj.n1}`}
                        disabled={pendingRow}
                        data-pop-trigger
                        data-pnode="schedule"
                        onClick={(event) => {
                          event.stopPropagation()
                          openSchedulePopover(event.currentTarget, item)
                        }}
                      >
                        <span className="ad-p-glyph"><Clock size={16} aria-hidden="true" /></span>
                        <span className="ad-p-label">触发日程</span>
                        <span className="ad-p-val">{formatScheduleLabel(item.schedule, item.scheduleMinutes)}</span>
                        <span className="ad-p-sub">{proj.n1Sub}</span>
                      </button>

                      <button
                        type="button"
                        className={`ad-p-node ${proj.n2}`}
                        disabled={pendingRow}
                        data-pop-trigger
                        data-pnode="gate"
                        onClick={(event) => {
                          event.stopPropagation()
                          openGatePopover(event.currentTarget, item)
                        }}
                      >
                        <span className="ad-p-glyph"><PipelineGlyphIcon kind={proj.n2Glyph} /></span>
                        <span className="ad-p-label">变动门控</span>
                        <span className="ad-p-val">{formatGateLabel(item.changeGate)}</span>
                        <span className="ad-p-sub" title={proj.n2Sub}>{proj.n2Sub}</span>
                      </button>

                      <button
                        type="button"
                        className={`ad-p-node ${proj.n3}`}
                        disabled={pendingRow}
                        data-pop-trigger
                        data-pnode="quota"
                        onClick={(event) => {
                          event.stopPropagation()
                          openQuotaPopover(event.currentTarget, item)
                        }}
                      >
                        <span className="ad-p-glyph"><PipelineGlyphIcon kind={proj.n3Glyph} /></span>
                        <span className="ad-p-label">配额保护</span>
                        <span className="ad-p-val">{formatQuotaLabel(item.quotaGuard)}</span>
                        <span className="ad-p-sub" title={proj.n3Sub}>{proj.n3Sub}</span>
                      </button>

                      <button
                        type="button"
                        className={`ad-p-node ${proj.n4}`}
                        disabled={pendingRow}
                        data-pop-trigger
                        data-pnode="agent"
                        onClick={(event) => {
                          event.stopPropagation()
                          openAgentPopover(event.currentTarget, item)
                        }}
                      >
                        <span className="ad-p-glyph"><Bot size={16} aria-hidden="true" /></span>
                        <span className="ad-p-label">执行者</span>
                        <span className="ad-p-val">{agentLabel}</span>
                        <span className="ad-p-sub" title={proj.n4Sub}>{proj.n4Sub}</span>
                      </button>

                      <div className="ad-p-fork">
                        <button
                          type="button"
                          className={`ad-fork-branch ${proj.branch === 'ok' ? 'active-ok' : proj.shortCircuited ? 'dead' : ''}`}
                          disabled={pendingRow}
                          data-pop-trigger
                          data-pnode="output"
                          onClick={(event) => {
                            event.stopPropagation()
                            openOutputPopover(event.currentTarget, item)
                          }}
                        >
                          <span className="ad-f-dot"><Check size={12} aria-hidden="true" /></span>
                          <span>
                            <b>正常通过</b> · {outputMode === 'always_issue' ? '建 Issue' : '仅写入历史'}
                          </span>
                        </button>
                        <button
                          type="button"
                          className={`ad-fork-branch ${proj.branch === 'alert' ? 'active-alert' : proj.shortCircuited ? 'dead' : ''}`}
                          disabled={pendingRow}
                          data-pop-trigger
                          data-pnode="output"
                          onClick={(event) => {
                            event.stopPropagation()
                            if (proj.taskId && proj.branch === 'alert' && onOpenTask) {
                              onOpenTask(proj.taskId)
                            } else {
                              openOutputPopover(event.currentTarget, item)
                            }
                          }}
                        >
                          <span className="ad-f-dot"><TriangleAlert size={11} aria-hidden="true" /></span>
                          <span>
                            <b>发现异常</b> · {proj.issueIdentifier ? (
                              <>建 {proj.issueIdentifier} <ArrowUpRight className="ad-inline-icon" size={12} aria-hidden="true" /></>
                            ) : outputMode === 'log_only' ? '记入历史' : '自动建 Issue'}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="ad-replay-strip">
                  <div className="ad-tick-bar">
                    <span className="ad-tick-label">回放刻度</span>
                    {ticks.length === 0 ? (
                      <span className="ad-tick-empty">暂无历史刻度</span>
                    ) : (
                      ticks.map((tk) => {
                        const meta = runStatusMeta(tk.status)
                        const selected = replayRun?.id === tk.id
                        return (
                          <button
                            key={tk.id}
                            type="button"
                            className={`ad-r-tick ${meta.tickClass}${selected ? ' selected' : ''}`}
                            data-replay-tick={tk.id}
                            title={`${runStatusMeta(tk.status).label} · ${tk.summary}`}
                            onClick={() => onSelectReplay(item.id, selected ? null : tk.id)}
                          />
                        )
                      })
                    )}
                  </div>
                  <div className="ad-tick-summary">
                    <span title={proj.summary}>{proj.summary}</span>
                    {proj.taskId && onOpenTask && (
                      <button type="button" className="btn xs" onClick={() => onOpenTask(proj.taskId!)}>
                        查看 {proj.issueIdentifier || '任务'} <ArrowRight size={12} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      )}

      <div className="ad-quick-templates" aria-label="快速值班模板">
        <span className="ad-qt-label">快速值班模板</span>
        <div className="ad-qt-list">
          {PATROL_TEMPLATES.map((tpl) => (
            <div className="ad-qt-chip" key={tpl.name}>
              <span className="ad-qt-name" title={tpl.description}>{tpl.name}</span>
              <button type="button" className="btn xs ghost" onClick={() => onUseTemplate(tpl)}>
                使用模板
              </button>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
