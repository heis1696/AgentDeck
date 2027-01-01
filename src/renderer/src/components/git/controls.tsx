import type { GitDispatchAgentInput, GitUiBridge, GitUiResult, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { isSystemAgent } from '../../../../shared/triage'
import { ui } from '../../ui/interaction-center'
import type { AgentInfo } from '../../api'

export type GitFailure = Extract<GitUiResult<never>, { ok: false }>
export interface AgentChoice {
  agents: AgentInfo[]
  agentId: string
  onAgent: (id: string) => void
}

export interface GitActions {
  api: GitUiBridge
  openDeliveryHistory?: () => void
  busy: boolean
  busyLabel?: string
  choice: AgentChoice
  run: <T>(call: () => Promise<GitUiResult<T>>, options?: { readOnly?: boolean; refreshScope?: 'index' | 'full'; label?: string; opId?: string; silentToast?: boolean; expectedStatus?: GitWorkbenchStatus; onFailure?: (result: GitFailure) => void }) => Promise<T | undefined>
  confirm: (title: string, body: string, confirmText: string) => Promise<boolean>
  confirmIfActive: GitActions['confirm']
  createBranch: (startPoint?: string) => void
  createTag: (target: string) => void
  reset: (commitSha: string) => void
  dispatch: (input: Omit<GitDispatchAgentInput, 'agentId' | 'dir'>) => Promise<void>
  onOpenTask: (id: string) => void
}

export function expectedRevision(status?: GitWorkbenchStatus) {
  return { expectedHeadSha: status?.headSha, expectedBranch: status?.detached ? '' : status?.branch }
}

export function sameRevision(current: GitWorkbenchStatus, status: GitWorkbenchStatus) {
  return current.headSha === status.headSha && current.branch === status.branch && current.detached === status.detached
}

export function AgentSelect({ choice, disabled, className }: { choice: AgentChoice; disabled: boolean; className?: string }) {
  const available = choice.agents.filter(agent => !isSystemAgent(agent))
  return <select aria-label="执行 Agent" className={className} disabled={disabled} value={choice.agentId} onChange={event => choice.onAgent(event.target.value)}>
    <option value="">默认执行 Agent</option>
    {available.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
  </select>
}

export function Protection({ status }: { status: GitWorkbenchStatus }) {
  if (status.ownership === 'writable-main') {
    if (!status.activeTasks.length) return null
    const names = status.activeTasks.map(task => `${task.issueIdentifier || task.issueId || task.taskId} ${task.title}`)
    const preview = names.length > 2 ? `${names.slice(0, 2).join('、')} 等 ${names.length} 个任务` : names.join('、')
    return <div className="gw-soft-banner" role="status" title={names.join('\n')}>
      <span className="gw-dot-live" />
      <span className="gw-clip">当前仓库有 {status.activeTasks.length} 个运行中任务（<b>{preview}</b>）· 浏览 / 获取 / AI 起草均可用；破坏性操作会二次确认</span>
    </div>
  }
  if (status.ownership === 'not-a-repo') return <div className="gw-notice">此目录不是 Git 仓库</div>
  const locked = status.ownership === 'locked-by-task'
  const holders = locked ? status.activeTasks.filter(task => task.gitOperation) : []
  const displayed = holders.length ? holders : status.activeTasks
  const finishing = holders.length > 0 && holders.every(task => ['done', 'failed', 'cancelled'].includes(task.status))
  return <div className="gw-notice" role="status">
    <strong>{locked ? 'Git 操作占用中 · 写入已锁定' : '托管工作树 · 只读'}</strong>
    {finishing ? '任务已结束，正在等待 Git 操作释放工作区。' : status.readOnlyReason} {status.managedTask?.title}
    {displayed.slice(0, 2).map(task => <span key={task.taskId}>{task.issueIdentifier} {task.title} · {task.status}</span>)}
    {displayed.length > 2 && <span>等 {displayed.length} 个任务</span>}
  </div>
}

export function showError(error: unknown) {
  const raw = error instanceof Error ? error.message : String(error)
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const first = (lines[0] || raw).replace(/\s+/g, ' ')
  const clipped = first.length > 140 ? `${first.slice(0, 139)}…` : first
  ui.toast.error(lines.length > 1 ? `${clipped}（共 ${lines.length} 行）` : clipped)
}

export async function cancel(api: GitUiBridge, opId: string) {
  try {
    if (!(await api.cancelOp(opId)).ok) ui.toast.info('操作已结束或无法取消')
  } catch (error) { showError(error) }
}
