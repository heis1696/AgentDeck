// 内置浏览器绑定处理器：实时校验运行归属、交付核对闸、接力闸、只读角色与设置总开关后转发 EmbeddedBrowserController。
import type {
  BrowserAgentCall,
  BrowserAgentCallerContext,
  BrowserAgentController,
  BrowserAgentPolicy,
  BrowserAgentResult
} from '../../../shared/browser/agent'
import { relayHold } from '../../relay-gate'
import type { RunFeedbackState } from '../../execution/feedback-store'
import type { TaskStore } from '../../store'
import type { RunClaim } from '../../execution/identity'
import type { McpBindingContext } from './context'

export interface BrowserBindingPorts {
  controller: BrowserAgentController
  store: Pick<TaskStore, 'list'>
  isCurrentRun(claim: RunClaim): boolean
  opts(): { browserAgentEnabled?: boolean; browserAgentAllowUserTabs?: boolean }
}

export interface BrowserBindingHandlers {
  browser: (call: BrowserAgentCall, connectionSignal?: AbortSignal) => Promise<BrowserAgentResult>
  verifyBrowserAccess: (tabId?: string) => boolean
  getBrowserAccessEpoch: () => number | undefined
}

function isReadOnlyLive(live: NonNullable<ReturnType<McpBindingContext['getLiveContext']>>): boolean {
  return Boolean(live.host.readOnlyWorkspace || live.host.roleKind === 'consult' || live.host.roleKind === 'council')
}

function buildCallerContext(
  taskId: string,
  runId: string,
  live: NonNullable<ReturnType<McpBindingContext['getLiveContext']>>,
  readOnly: boolean
): BrowserAgentCallerContext {
  return {
    taskId,
    runId,
    ...(live.host.framingAgent?.name ? { label: live.host.framingAgent.name } : {}),
    readOnly
  }
}

export function createBrowserHandler(
  ctx: McpBindingContext,
  ports: BrowserBindingPorts,
  feedbackState?: Pick<RunFeedbackState, 'deliveryCheckActive'>
): BrowserBindingHandlers {
  const { taskId, claim } = ctx
  const readPolicy = (connectionSignal?: AbortSignal): BrowserAgentPolicy => {
    const live = ctx.getLiveContext()
    if (
      connectionSignal?.aborted
      || !ports.isCurrentRun(claim)
      || !live
      || live.host.roleKind === 'office'
      || feedbackState?.deliveryCheckActive
      || Boolean(relayHold(ports.store.list(), taskId))
    ) {
      return { enabled: false, allowUserTabs: false, readOnly: true }
    }
    const opts = ports.opts()
    return {
      enabled: opts.browserAgentEnabled !== false,
      allowUserTabs: opts.browserAgentAllowUserTabs === true,
      readOnly: isReadOnlyLive(live)
    }
  }

  const verifyBrowserAccess = (tabId?: string): boolean => {
    const policy = readPolicy()
    if (!policy.enabled) return false
    const live = ctx.getLiveContext()
    if (!live) return false
    const caller = buildCallerContext(taskId, claim.runId, live, policy.readOnly === true)
    return ports.controller.isAccessAllowed?.(caller, () => readPolicy(), tabId) ?? policy.enabled
  }

  const browser = async (call: BrowserAgentCall, connectionSignal?: AbortSignal): Promise<BrowserAgentResult> => {
    const stale = '当前运行已失效或已中止，浏览器调用被拒绝'
    const live = ctx.getLiveContext()
    if (connectionSignal?.aborted || !ports.isCurrentRun(claim) || !live) return { ok: false, error: stale }
    if (feedbackState?.deliveryCheckActive) {
      return { ok: false, error: '当前处于交付核对回合，浏览器调用被拒绝' }
    }
    const hold = relayHold(ports.store.list(), taskId)
    if (hold) return { ok: false, error: hold }
    const policy = readPolicy(connectionSignal)
    if (!policy.enabled) return { ok: false, error: '内置浏览器 Agent 接口已在设置中关闭' }
    const latestLive = ctx.getLiveContext()
    if (!latestLive) return { ok: false, error: stale }
    const caller = buildCallerContext(taskId, claim.runId, latestLive, policy.readOnly === true)
    return ports.controller.execute(
      caller,
      call,
      () => readPolicy(connectionSignal),
      connectionSignal
    )
  }

  const getBrowserAccessEpoch = (): number | undefined => ports.controller.getAccessEpoch?.()

  return { browser, verifyBrowserAccess, getBrowserAccessEpoch }
}
