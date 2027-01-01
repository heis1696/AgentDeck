// 联合攻坚主任务的计划与进度面板：只读投影 Task.teamCollab，唯一动作是手动应用已验证交付。
import type { Task } from '../../../../../shared/types'
import type { AgentInfo } from '../../../../../shared/contracts'
import type { TeamCollab, TeamCollabProgress } from '../../../../../shared/team-collab'
import { hasCurrentVerification } from './model'
import './team-collab-detail.css'

interface TeamCollabPanelProps {
  task: Task
  agents: AgentInfo[]
  canApply: boolean
  applying: boolean
  onApply: () => Promise<void>
}

const GROUP_STATUS: Record<TeamCollabProgress['status'], [label: string, tone: string]> = {
  pending: ['待派单', ''],
  running: ['进行中', ''],
  blocked: ['受阻', 'is-warn'],
  review: ['待审核', ''],
  integrated: ['已集成', 'is-ok'],
  failed: ['失败', 'is-err']
}

function deliveryLabel(task: Task, state: TeamCollab): [label: string, tone: string] {
  if (state.status === 'delivered') return [`已交付到 ${state.baseline?.targetBranch ?? '主区'} 工作区，未提交`, 'is-ok']
  if (state.status === 'needs_check') return ['结果待核对，不能视为已交付', 'is-warn']
  if (state.status === 'ready') {
    if (state.intents.some((intent) => intent.kind === 'deliver')) return ['交付结果待确认', 'is-warn']
    if (!hasCurrentVerification(task)) return ['需要重新验证，尚未交付', 'is-warn']
    return task.status === 'done' ? ['已验证，待交付到主区', 'is-warn'] : ['已验证，等待总协调结束', '']
  }
  return ['尚未交付', '']
}

export function TeamCollabPanel({ task, agents, canApply, applying, onApply }: TeamCollabPanelProps) {
  const state = task.teamCollab
  if (!state) return null
  const name = (id: string | undefined) => (id ? agents.find((agent) => agent.id === id)?.name ?? id : '未指定')
  const plan = state.plan
  const progressOf = new Map(state.groups.map((group) => [group.groupId, group]))
  const groupIds = [...new Set([...(plan?.groups.map((g) => g.captainId) ?? state.captainIds), ...progressOf.keys()])]
  const blocked = state.groups.filter((group) => group.status === 'blocked').length
  const integrated = state.groups.filter((group) => group.status === 'integrated').length
  const live = task.status === 'running' || task.status === 'queued'
  const stopped = (task.status === 'failed' || task.status === 'cancelled') && state.status !== 'delivered'
  const [delivery, deliveryTone] = deliveryLabel(task, state)
  const proof = state.verification
  const proofCurrent = hasCurrentVerification(task)
  const summaryBadge = (): [string, string] => {
    if (state.status === 'needs_check') return ['待核对', 'is-warn']
    if (state.status === 'delivered') return ['已交付', 'is-ok']
    if (blocked) return [`${blocked} 组受阻`, 'is-warn']
    if (state.status === 'blocked') return ['受阻', 'is-warn']
    if (stopped) return ['运行中断', 'is-warn']
    if (task.status === 'queued') return [task.parked ? '等待启动' : '排队中', '']
    if (state.status === 'ready') return proofCurrent ? ['已验证', 'is-ok'] : ['待验证', 'is-warn']
    if (!plan) return ['未出计划', '']
    if (state.status === 'verifying') return ['验证中', '']
    return [live ? '进行中' : '未完成', '']
  }
  const badge = summaryBadge()

  const statusOf = (id: string): [string, string] => {
    const status = progressOf.get(id)?.status
    if (!plan && !status) return ['未出计划', '']
    if (status === 'running' && !live) return ['运行中断', 'is-warn']
    return GROUP_STATUS[status ?? 'pending']
  }

  return (
    <details className="tc-panel" open>
      <summary className="tc-summary">
        <strong>联合攻坚</strong>
        <span className={`tc-badge ${badge[1]}`}>{badge[0]}</span>
        <span className="tc-meta">组集成 {integrated} / {groupIds.length}</span>
        <span className={`tc-delivery ${deliveryTone}`}>{delivery}</span>
      </summary>
      <div className="tc-body" role="region" aria-label="联合攻坚计划与进度" tabIndex={0}>
        <p className="tc-meta">
          总协调 {name(task.agentId)} · 协作队长 {state.captainIds.map(name).join('、')} · {state.mode === 'manual' ? '手动分工' : '协商计划'} · {plan ? `计划 v${state.planVersion}` : '尚未出计划'}
        </p>
        {canApply && (
          <button type="button" className="btn mini tc-apply" disabled={applying} onClick={() => void onApply()}>
            {applying ? '应用中…' : `应用到 ${state.baseline?.targetBranch} 工作区`}
          </button>
        )}
        {stopped && (
          <p className="tc-note is-warn">恢复中断：主任务运行{task.status === 'cancelled' ? '已取消' : '已失败或中断'}。计划与组进展已保留，可在对话中让总协调继续。</p>
        )}
        {(state.detail || state.status === 'needs_check') && (
          <p className={`tc-note${state.status === 'needs_check' || state.status === 'blocked' ? ' is-warn' : ''}`}>
            {state.detail || '缺少详情，请人工核对仓库与任务记录。'}
          </p>
        )}
        <progress className="tc-progress" aria-label="组集成进度" value={integrated} max={Math.max(groupIds.length, 1)} />
        <p className="tc-meta">组已集成只表示进入协作集成树，不代表已交付到主区。</p>
        <ul className="tc-groups">
          {groupIds.map((id) => {
            const group = plan?.groups.find((g) => g.captainId === id)
            const [label, tone] = statusOf(id)
            const blocker = progressOf.get(id)?.blocker
            return (
              <li className="tc-group" data-group={id} key={id}>
                <div className="tc-group-head">
                  <span>{name(id)}{group ? ` · ${group.responsibility}` : ''}</span>
                  <span className={`tc-badge ${tone}`}>{label}</span>
                </div>
                {group && group.dependsOn.length > 0 && (
                  <p className="tc-meta">前置组 {group.dependsOn.map((dep) => `${name(dep)} · ${statusOf(dep)[0]}`).join('、')}</p>
                )}
                {blocker && <p className="tc-note is-warn">阻塞原因：{blocker}</p>}
                {group && (
                  <details open={progressOf.get(id)?.status === 'blocked' || undefined}>
                    <summary>范围与验收</summary>
                    <code>{group.writeScope.join(' · ')}</code>
                    <ul>{group.acceptance.map((item, index) => <li key={index}>{item}</li>)}</ul>
                  </details>
                )}
              </li>
            )
          })}
        </ul>
        {plan && (
          <details>
            <summary>总协调范围与共享文件</summary>
            <p className="tc-meta">总协调范围 <code>{plan.coordinatorScope.join(' · ') || '无'}</code></p>
            <p className="tc-meta">共享文件 <code>{plan.sharedFiles.join(' · ') || '无'}</code></p>
          </details>
        )}
        <div className="tc-verify">
          <p className="tc-meta">
            {!proof ? '验证：尚无记录' : proofCurrent ? `验证：已记录 ${proof.sha.slice(0, 12)}` : `验证：记录已失效（${proof.sha.slice(0, 12)}）`}
          </p>
          {proof && <p className="tc-evidence">{proof.evidence}</p>}
        </div>
      </div>
    </details>
  )
}
