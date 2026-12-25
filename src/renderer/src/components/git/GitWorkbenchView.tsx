import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AlertTriangle, ArrowDownToLine, ArrowUpFromLine, ChevronDown, ChevronRight, GitBranch, GitCompareArrows, GitMerge, KeyRound, LayoutGrid, LoaderCircle, Lock, PanelLeftClose, PanelLeftOpen, RefreshCw, Terminal, X } from 'lucide-react'
import { isArchivedIntegrationItem, type GitAuthFailureHint, type GitCompareMode, type GitConflictKind, type GitCredentialProvider, type GitIndexLockInfo, type GitIntegrationWorktreeItem, type GitIntegrationsData, type GitOpProgress, type GitOpenTarget, type GitOutputEntry, type GitPullMode,
  GitRepoSummaryItem, GitSyncData, GitSyncEphemeralCredential, GitSyncInput, GitUiBridge, GitUiDiffData, GitUiDiffRequest, GitWorkbenchStatus } from '../../../../shared/git-ui'
import type { Task } from '../../../../shared/types'
import { isManagedWorktreePath, sharedPathKey } from '../../../../shared/path-key'
import { bridge, getGitUiBridge, gitUiUnsupported, subscribeAgentsUpdated, type AgentInfo } from '../../api'
import { ui } from '../../ui/interaction-center'
import { cancel, expectedRevision, Protection, sameRevision, showError, type GitActions, type GitFailure } from './controls'
import { ConflictBanner } from './ConflictBanner'
import { GitBlameView } from './GitBlameView'
import { GitComparePane } from './GitComparePane'
import { GitCredentialLoginDialog, GitCredentialVaultDialog } from './GitCredentialDialog'
import { GitDiffViewer } from './GitDiffViewer'
import { GitDismissDialog } from './GitDismissDialog'
import { GitMultiRepoPane } from './GitMultiRepoPane'
import { GitOutputDrawer } from './GitOutputDrawer'
import { GitRepoSidebar, reviewKey, useRepoRefs } from './GitRepoSidebar'
import { GitInputDialog } from './GitInputDialog'
import { GitTooltip } from './GitTooltip'
import { LogGraphPane } from './LogGraphPane'
import { useGitMenu } from './GitContextMenu'
import { useRepoCommands } from './useRepoCommands'
import { useGitFeedback, type GitErrorNotice } from './useGitFeedback'
import { copyGitText, summarizeGitMessage } from './gitFileActions'
import { useSplitSize } from './useSplitSizes'
import { IntegrationReviewPane } from './IntegrationReviewPane'
import { getDeliveryDiffRequest, getDeliveryGroup, isPendingIntegration, type DeliveryDiffMode } from './deliveryReview'
import { WorkingTreePane, type WorkingFile } from './WorkingTreePane'

interface Props {
  active?: boolean
  onAddWorkspace?: (dir: string) => void
  recentWorkspaces: string[]
  tasks: Task[]
  onOpenTask: (id: string) => void
}

interface ActiveOperation {
  label: string
  opId?: string
  startedAt: number
  progress?: GitOpProgress
  lastProgressAt: number
}

const WRITE_FORCE_CANCEL_STALL_SECONDS = 60

interface AuthPromptState {
  retry: GitSyncInput
  host: string
  authHint?: GitAuthFailureHint
  authProviderHint?: GitCredentialProvider
  authError?: string
}

interface SyncAuthOptions {
  allowInteractiveAuth?: boolean
  resetSystemCredential?: boolean
  authProviderHint?: GitCredentialProvider
  ephemeralCredential?: GitSyncEphemeralCredential
  saveCredentialOnSuccess?: boolean
}

function authBannerHint(authHint?: GitAuthFailureHint): string {
  switch (authHint) {
    case 'two-factor-required':
      return '远端已开启双重验证（2FA）或禁用密码登录 — 请点击「凭据登录」，使用「访问令牌 (PAT)」或「浏览器 / 系统登录」'
    case 'gcm-oauth-unconfigured':
      return '企业自建服务器未配置系统 GCM OAuth 应用 — 请点击「凭据登录」，改用「访问令牌 (PAT)」登录并加密保存'
    case 'token-scope':
      return '访问令牌已过期或权限不足 — 请点击「凭据登录」重新生成令牌（GitLab 需勾选 read_repository 与 write_repository）'
    case 'gcm-unavailable':
      return '本机未检测到可用系统凭据管理器（GCM） — 请点击「凭据登录」，使用「访问令牌 (PAT)」完成认证'
    case 'interactive-cancelled':
      return '上次浏览器 / 系统登录已取消 — 可点击「凭据登录」重新发起或改用「访问令牌 (PAT)」'
    default:
      return '凭据缺失或已失效 — 可点击「凭据登录」，使用「访问令牌 (PAT)」、「浏览器 / 系统登录」或账号密码完成认证'
  }
}

function buildSyncInput(base: GitSyncInput, options?: SyncAuthOptions): GitSyncInput {
  return {
    ...base,
    ...(options?.allowInteractiveAuth ? { allowInteractiveAuth: true } : {}),
    ...(options?.resetSystemCredential ? { resetSystemCredential: true } : {}),
    ...(options?.authProviderHint ? { authProviderHint: options.authProviderHint } : {}),
    ...(options?.ephemeralCredential ? { ephemeralCredential: options.ephemeralCredential } : {}),
    ...(options?.saveCredentialOnSuccess ? { saveCredentialOnSuccess: true } : {})
  }
}

function shouldOpenAuthPrompt(failed: GitFailure, allowInteractiveAuth?: boolean, targetHost?: string): boolean {
  if (failed.code !== 'auth-required' || !targetHost) return false
  if (!allowInteractiveAuth) return true
  return (
    failed.authHint === 'gcm-oauth-unconfigured'
    || failed.authHint === 'gcm-unavailable'
    || failed.authHint === 'two-factor-required'
  )
}

const targetSequence = () => ui.getState().gitTargetSeq
const selectedRepoKey = 'agentdeck:git-workbench:selected-repo'
const addedReposKey = 'agentdeck:git-workbench:added-repos'
const pullModeKey = 'agentdeck:git-workbench:pull-mode'
const autoResolveKey = 'agentdeck:git-workbench:auto-resolve-conflict'
const sidebarCollapsedKey = 'agentdeck:git-workbench:sidebar-collapsed'
const repoModes = new Map<string, NonNullable<GitOpenTarget['mode']>>()
let lastConsumedTargetSeq = 0

const PULL_STRATEGY_LABEL: Record<GitPullMode, string> = {
  merge: '智能合并',
  'manual-merge': '手动合并',
  rebase: '变基更新',
  'ff-only': '仅快进'
}

const PUSH_BEHIND_PATTERN = /non-fast-forward|fetch first|contains work that you do not have locally|tip of your current branch is behind|\[rejected\]/i

async function confirmPush(preview: GitSyncData, snapshot: GitWorkbenchStatus, current: () => GitWorkbenchStatus | undefined) {
  const key = preview.pushTargetKey && `agentdeck:git-workbench:push:${preview.pushTargetKey}`
  let previous: string | null = null
  try { if (key) previous = window.localStorage.getItem(key) } catch {}
  const risk = preview.pushWorkerKey
  const ask = !previous || (risk && previous !== risk)
  if (ask && !await ui.confirm({
    title: risk ? '检查 AgentDeck Worker 提交' : '首次推送到此目标？',
    body: `${preview.summary}\n确认后，向同一目标正常推送时不再询问。`,
    confirmText: risk ? '仍然推送' : '推送',
    danger: !!risk
  })) return false
  const latest = current()
  if (!latest || !sameRevision(snapshot, latest)) return false
  if (ask && key) {
    try { window.localStorage.setItem(key, risk || 'confirmed') } catch {}
  }
  return true
}

function readPullMode(): GitPullMode {
  try {
    const saved = window.localStorage.getItem(pullModeKey)
    if (saved === 'merge' || saved === 'manual-merge' || saved === 'rebase' || saved === 'ff-only') return saved
  } catch {}
  return 'merge'
}

function readAutoResolve(): boolean {
  try {
    return window.localStorage.getItem(autoResolveKey) === '1'
  } catch { return false }
}

function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(sidebarCollapsedKey) === '1'
  } catch { return false }
}

function readAddedRepos(): string[] {
  try {
    const dirs: unknown = JSON.parse(window.localStorage.getItem(addedReposKey) || '[]')
    return Array.isArray(dirs) ? dirs.filter(dir => typeof dir === 'string' && dir.trim()).slice(0, 200) : []
  } catch { return [] }
}

function restoreRepo(): GitOpenTarget | null {
  try {
    const dir = window.localStorage.getItem(selectedRepoKey)
    return dir?.trim() ? { dir } : null
  } catch { return null }
}

export function GitWorkbenchView(props: Props) {
  const sequence = useSyncExternalStore(ui.subscribe, targetSequence, targetSequence)
  const api = getGitUiBridge()
  if (!api) {
    const result = gitUiUnsupported()
    return <div className="gw-empty" role="status">{!result.ok && result.error}</div>
  }
  const target = ui.getState().gitTarget
  const freshTarget = sequence > 0 && sequence !== lastConsumedTargetSeq && target ? target : null
  return <Workbench key={sequence} {...props} api={api} target={freshTarget} sequence={sequence} />
}
export default GitWorkbenchView

function OperationProgressBar({ activeOp, onCancel, onOutput }: {
  activeOp: ActiveOperation
  onCancel?: () => void
  onOutput: () => void
}) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    const timer = window.setInterval(() => {
      setNow(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [activeOp.startedAt])
  const elapsed = Math.max(0, Math.floor((now - activeOp.startedAt) / 1000))
  const progress = activeOp.progress
  const rawPercent = progress?.percent
  const percent = typeof rawPercent === 'number' && Number.isFinite(rawPercent)
    ? Math.min(100, Math.max(0, Math.round(rawPercent)))
    : undefined
  const determinate = percent !== undefined
  const writeProtected = progress?.cancellable === false
  const stalledSec = Math.max(0, Math.floor((now - activeOp.lastProgressAt) / 1000))
  const canForceCancel = writeProtected && stalledSec >= WRITE_FORCE_CANCEL_STALL_SECONDS

  async function handleForceCancel() {
    if (!onCancel) return
    const confirmed = await ui.confirm({
      title: '强制中止本地写盘？',
      body: '当前 Git 正在写入工作区与 .git/index，已超过 60 秒无新进展。强制中止可能导致 .git/index.lock 死锁或部分文件写入不完整，之后需刷新并核对工作区状态。确认强制中止？',
      confirmText: '强制中止',
      danger: true
    })
    if (confirmed) onCancel()
  }

  return (
    <div
      className={`gw-progress-bar${writeProtected ? ' is-writing' : ''}${determinate ? ' is-determinate' : ''}`}
      role="status"
      aria-live="polite"
      data-stage={progress?.stage ?? 'default'}
      data-percent={determinate ? String(percent) : undefined}
    >
      <LoaderCircle size={14} className="gw-spin" aria-hidden="true" />
      <span className="gw-progress-title">{activeOp.label}</span>
      {progress?.label && <span className="gw-progress-stage">{progress.label}</span>}
      {determinate && !progress?.label?.includes(`${percent}%`) && <span className="gw-progress-pct">{percent}%</span>}
      <span className="gw-progress-meta">已耗时 {elapsed} 秒</span>
      <span className="gw-progress-lock">{writeProtected ? '本地写盘保护中 · 请勿强退' : '执行中已锁定其他写入操作'}</span>
      <div className="gw-spacer" />
      <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" onClick={onOutput}>查看命令日志</button>
      {onCancel && (
        writeProtected
          ? (canForceCancel
            ? <button type="button" className="gw-btn gw-btn-sm gw-btn-danger" title="写盘停滞超过 60 秒，可强制中止（可能遗留 .git/index.lock）" onClick={() => void handleForceCancel()}>强制中止</button>
            : <button type="button" className="gw-btn gw-btn-sm gw-btn-writing-guard" disabled title="强制中断本地写盘可能导致 .git/index.lock 死锁与文件残缺">正在写入工作区，请稍候…</button>)
          : <button type="button" className="gw-btn gw-btn-sm gw-btn-danger" onClick={onCancel}>取消操作</button>
      )}
      {determinate && (
        <div
          className="gw-progress-track"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-label={progress?.label || activeOp.label}
        >
          <div className="gw-progress-fill" style={{ width: `${percent}%` }} />
        </div>
      )}
    </div>
  )
}

function formatLockAgeLabel(ageMs: number): string {
  const sec = Math.max(0, Math.round(ageMs / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  if (min < 60) return rem > 0 ? `${min} 分 ${rem} 秒` : `${min} 分钟`
  const hrs = Math.floor(min / 60)
  return `超过 ${hrs} 小时`
}

function IndexLockBanner({ lock, canClear, busy, onClear, onRefresh }: {
  lock: GitIndexLockInfo
  canClear: boolean
  busy: boolean
  onClear: () => void
  onRefresh: () => void
}) {
  const ageText = formatLockAgeLabel(lock.ageMs)
  return <div className={`gw-lock-banner${lock.likelyStale ? ' is-stale' : ''}`} role="alert" data-stale={lock.likelyStale ? 'true' : 'false'}>
    <span className="gw-lock-banner-icon" aria-hidden="true">
      {lock.likelyStale ? <AlertTriangle size={14} /> : <Lock size={14} />}
    </span>
    <span className="gw-lock-banner-text">
      <strong>{lock.likelyStale ? '检测到疑似陈旧锁文件 .git/index.lock' : '检测到锁文件 .git/index.lock'}</strong>
      <span className="gw-lock-banner-detail">
        {lock.likelyStale
          ? `已残留约 ${ageText}（${lock.size} 字节），未检测到活跃占用进程，可能阻塞提交、拉取与分支操作。`
          : `已存在约 ${ageText}（${lock.size} 字节），可能有其他 Git 进程正在写入该仓库，请稍候刷新检查。`}
      </span>
    </span>
    <div className="gw-lock-banner-acts">
      {lock.likelyStale && canClear && <button type="button" className="gw-btn gw-btn-sm gw-btn-danger" disabled={busy} onClick={onClear}>清除死锁</button>}
      <button type="button" className="gw-btn gw-btn-sm" disabled={busy} onClick={onRefresh}>刷新状态</button>
    </div>
  </div>
}

function ErrorBanner({ failure, dismiss, onOutput, onAuthLogin, onRefresh, onStashUntracked }: {
  failure: GitErrorNotice
  dismiss: () => void
  onOutput?: () => void
  onAuthLogin?: (input: GitSyncInput) => void
  onRefresh?: () => void
  onStashUntracked?: () => void
}) {
  const { operation, code, error, sync, interruptedWrite, staleLockDetected, overwriteKind, interruptedPullDiagnosis, proxyDiagnosis } = failure
  const auth = code === 'auth-required'
  const isUntrackedOverwrite = overwriteKind === 'untracked'
    || /untracked working tree files?.*would be overwritten by (?:merge|checkout)/i.test(error)
  const [expanded, setExpanded] = useState(false)
  useEffect(() => { setExpanded(false) }, [failure])
  const lines = useMemo(() => error.split(/\r?\n/).filter(line => line.trim()), [error])
  const canExpand = lines.length > 1 || error.length > 100 || (auth && !!failure.authHint) || !!interruptedWrite || !!staleLockDetected || !!interruptedPullDiagnosis || !!proxyDiagnosis || code === 'timeout'
  const summary = useMemo(() => summarizeGitMessage(error, 120), [error])
  const diffPreview = interruptedPullDiagnosis?.differentFiles?.slice(0, 5) ?? []

  return <div className="gw-error-banner" role="alert">
    <div className="gw-error-banner-head">
      <span className="gw-error-pill">{interruptedWrite ? `⚠ ${operation}写入中断` : staleLockDetected ? `🔒 ${operation}遇死锁` : code === 'timeout' ? `⏱ ${operation}超时` : `✕ ${operation}失败`}</span>
      <span className="gw-error-banner-summary" title={summary}>{summary}</span>
      <div className="gw-error-banner-acts">
        {isUntrackedOverwrite && onStashUntracked && <button type="button" className="gw-btn gw-btn-sm gw-btn-primary" onClick={onStashUntracked}>贮藏全部（含未跟踪）</button>}
        {(interruptedWrite || staleLockDetected) && onRefresh && <button type="button" className="gw-btn gw-btn-sm gw-btn-primary" onClick={onRefresh}>刷新检查状态</button>}
        {canExpand && <button type="button" className="gw-btn gw-btn-sm" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
          {expanded ? <><ChevronDown size={13} /> 收起详情</> : <><ChevronRight size={13} /> 展开详情 ({lines.length} 行)</>}
        </button>}
        {auth && sync && <button type="button" className="gw-btn gw-btn-sm gw-btn-primary" disabled={!onAuthLogin} onClick={() => onAuthLogin?.(sync)}>🔑 凭据登录</button>}
        <button type="button" className="gw-btn gw-btn-sm" onClick={() => void copyGitText(`${code}\n${error}`, '报错')}>复制报错</button>
        {onOutput && <button type="button" className="gw-btn gw-btn-sm" onClick={onOutput}>命令日志</button>}
        <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="关闭错误" onClick={dismiss}>×</button>
      </div>
    </div>
    {interruptedWrite && <div className="gw-error-write-hint" role="note">
      本次中断发生在写入工作区或 .git/index 阶段，可能遗留 <code>.git/index.lock</code> 锁文件或半写入文件，建议先刷新并核对工作区状态后再重试。
    </div>}
    {staleLockDetected && !interruptedWrite && <div className="gw-error-write-hint" role="note">
      检测到陈旧锁文件 <code>.git/index.lock</code> 导致重试提前终止；请确认无外部 Git 进程后，点击刷新并在上方锁告警横幅中核实「清除死锁」。
    </div>}
    {proxyDiagnosis && <div className="gw-error-proxy" role="note">
      <div className="gw-error-proxy-head">
        <strong>内网代理诊断</strong>
        <span className="gw-error-proxy-badge">{proxyDiagnosis.proxyUrl}</span>
      </div>
      <span className="gw-error-proxy-summary">{proxyDiagnosis.summary}</span>
      <div className="gw-error-proxy-cmd-row">
        <code className="gw-error-proxy-cmd">{proxyDiagnosis.bypassCommand}</code>
        <button
          type="button"
          className="gw-btn gw-btn-sm gw-btn-primary"
          onClick={() => void copyGitText(proxyDiagnosis.bypassCommand, '跳过代理命令')}
        >
          复制跳过代理命令
        </button>
      </div>
    </div>}
    {code === 'timeout' && !interruptedWrite && !proxyDiagnosis && <div className="gw-error-timeout-hint" role="note">
      操作超时：请检查网络连接、VPN/代理配置或远端服务状态后重试；大仓拉取已下载的 Git 对象会保存在本地，重新拉取无需从头下载。
    </div>}
    {interruptedPullDiagnosis && <div className="gw-error-diagnosis" role="note">
      <span>{interruptedPullDiagnosis.summary}</span>
      {diffPreview.length > 0 && <span className="gw-error-diagnosis-files">
        差异文件：{diffPreview.join('、')}{interruptedPullDiagnosis.differentCount > diffPreview.length ? ` 等 ${interruptedPullDiagnosis.differentCount} 个` : ''}
      </span>}
    </div>}
    {expanded && <div className="gw-error-detail-box">
      <div className="gw-error-detail-meta">
        <span className="gw-error-code">{code}</span>
        {auth && <span className="gw-auth-hint">{authBannerHint(failure.authHint)}</span>}
      </div>
      <pre className="gw-error-banner-text">{error}</pre>
    </div>}
  </div>
}

function Workbench({ active = true, recentWorkspaces, tasks, onOpenTask, onAddWorkspace, api: rawApi, target, sequence }: Props & { api: GitUiBridge; target: GitOpenTarget | null; sequence: number }) {
  const [added, setAdded] = useState(readAddedRepos)
  const [selected, setSelected] = useState<GitOpenTarget | null>(() => target ?? restoreRepo())
  const automatic = useRef(!target)
  const [invalid, setInvalid] = useState<string[]>([])
  const [repos, setRepos] = useState<GitRepoSummaryItem[]>([])
  const candidates = useMemo(() => {
    const dirs = new Map<string, string>()
    for (const dir of [...added, ...recentWorkspaces, ...tasks.map(task => task.worktree?.repoDir || task.workdir)]) {
      if (!dir || isManagedWorktreePath(dir)) continue
      const key = sharedPathKey(dir)
      if (!dirs.has(key)) dirs.set(key, dir)
      if (dirs.size >= 200) break
    }
    return [...dirs.values()]
  }, [added, recentWorkspaces, tasks])
  // 先直接读取最可能的目录。若无效，只再探一个候选，其余交给后台列表筛选。
  const eligible = (dir: string) => !invalid.includes(sharedPathKey(dir))
  const candidate = !invalid.length && candidates.length ? candidates[0]
    : repos.find(repo => eligible(repo.repoDir))?.repoDir ?? (invalid.length < 2 ? candidates.find(eligible) : undefined)
  const location = selected ?? (candidate ? { dir: candidate } : null)
  const choose = (next: GitOpenTarget) => {
    automatic.current = false
    setSelected(next)
  }
  const onProbe = useCallback((dir: string, valid: boolean) => {
    if (valid) {
      automatic.current = false
      setSelected(previous => previous ?? { dir })
      try { window.localStorage.setItem(selectedRepoKey, dir) } catch {}
    } else if (automatic.current) {
      setInvalid(previous => [...previous, sharedPathKey(dir)])
      setSelected(null)
    }
  }, [])
  const { api, failure, dismiss } = useGitFeedback(rawApi, location?.dir)
  useLayoutEffect(() => {
    if (target) lastConsumedTargetSeq = sequence
  }, [target, sequence])
  useLayoutEffect(() => {
    if (added.length) {
      try { window.localStorage.setItem(addedReposKey, JSON.stringify(added)) } catch {}
    }
  }, [added])
  async function addRepo() {
    try {
      const picked = await bridge.pickDir()
      if (!picked) return
      onAddWorkspace?.(picked)
      setAdded(previous => [picked, ...previous.filter(dir => sharedPathKey(dir) !== sharedPathKey(picked))].slice(0, 200))
      choose({ dir: picked })
    } catch (reason) { showError(reason) }
  }
  const [listHint, setListHint] = useState('正在查找仓库…')
  const [reload, setReload] = useState(0)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agentId, setAgentId] = useState('')
  const listRequest = useRef<{ key: string; result: ReturnType<GitUiBridge['repos']>; applied?: boolean }>()
  const candidatesKey = JSON.stringify(candidates)

  useEffect(() => {
    if (!active) return
    const key = `${candidatesKey}::${reload}`
    if (listRequest.current?.key !== key) {
      listRequest.current = { key, result: Promise.resolve().then(() => api.repos(JSON.parse(candidatesKey))) }
    }
    const request = listRequest.current
    if (request.applied) return
    let valid = true
    void request.result.then(result => {
      if (!valid) return
      if (!result.ok) { listRequest.current = undefined; setListHint(result.error); return }
      request.applied = true
      const list = result.data.filter(repo => repo.isRepo)
      setRepos(list)
      setListHint('暂无 Git 仓库，请先点击「添加仓库」或在工作区选择项目')
    }).catch(error => { if (valid) { listRequest.current = undefined; setListHint(String(error)) } })
    return () => { valid = false }
  }, [active, api, candidatesKey, reload])
  useEffect(() => {
    let valid = true
    void bridge.agents?.list().then(list => { if (valid) setAgents(list) }).catch(showError)
    const unsubscribe = subscribeAgentsUpdated(list => { valid = false; setAgents(list) })
    return () => { valid = false; unsubscribe() }
  }, [])

  const refreshRepos = () => {
    setInvalid([])
    setReload(value => value + 1)
  }
  if (!location) return <div className="gw">
    {failure && <ErrorBanner failure={failure} dismiss={dismiss} />}
    <div className="gw-empty" role="status">{listHint} <button className="btn" onClick={addRepo}>+ 添加仓库</button> <button className="btn" onClick={refreshRepos}>刷新</button></div>
  </div>
  return <Repository key={location.dir} active={active} api={api} location={location} repos={repos} refreshRepos={refreshRepos} addRepo={addRepo}
    failure={failure} dismiss={dismiss}
    onProbe={onProbe} tasks={tasks} onRepo={(dir, mode) => choose({ dir, mode })} onOpenTask={onOpenTask}
    choice={{ agents, agentId: agents.some(agent => agent.id === agentId) ? agentId : '', onAgent: setAgentId }} />
}

function useOutput(api: GitUiBridge, repoDir: string) {
  const [entries, setEntries] = useState<GitOutputEntry[]>([])
  useEffect(() => {
    if (!repoDir) return
    let valid = true
    const append = (incoming: GitOutputEntry[]) => setEntries(previous => {
      const combined = new Map([...previous, ...incoming].map(entry => [entry.id, entry]))
      return [...combined.values()].sort((a, b) => b.ts - a.ts).slice(0, 200)
    })
    const unsubscribe = api.onOutput(entry => {
      if (sharedPathKey(entry.repoDir) === sharedPathKey(repoDir)) append([entry])
    })
    void api.outputList(repoDir).then(result => { if (valid && result.ok) append(result.data) }).catch(showError)
    return () => { valid = false; unsubscribe() }
  }, [api, repoDir])
  return entries
}

function Preview({ actions, request, revision, onOpenBlame }: {
  actions: GitActions
  request?: GitUiDiffRequest
  revision: GitWorkbenchStatus
  onOpenBlame?: (file: string, refSha?: string, refLabel?: string) => void
}) {
  const { api } = actions
  const [result, setResult] = useState<{ key: string; revision?: GitWorkbenchStatus; data?: GitUiDiffData; hint?: string }>()
  const sequence = useRef(0)
  const key = JSON.stringify(request || null)
  useEffect(() => {
    const id = ++sequence.current
    const input: GitUiDiffRequest | null = JSON.parse(key)
    if (!input) return
    if (input.file.endsWith('/')) {
      setResult({ key, hint: '未跟踪目录无法直接预览，暂存后可逐文件查看差异。' })
      return
    }
    void api.diff(input).then(value => {
      if (id === sequence.current) setResult(value.ok ? { key, revision, data: value.data } : { key, hint: value.error })
    }).catch(error => { if (id === sequence.current) setResult({ key, hint: String(error) }) })
    return () => { sequence.current++ }
  }, [api, key, revision])
  const current = result?.key === key && (!result.revision || result.revision === revision) ? result : undefined
  const hunkActionLabel = { stage: '正在暂存差异块…', unstage: '正在取消暂存差异块…', discard: '正在丢弃差异块…' } as const
  const lineActionLabel = { stage: '正在暂存选中行…', unstage: '正在取消暂存选中行…', discard: '正在丢弃选中行…' } as const
  const canApplyHunk = !!request && revision.ownership === 'writable-main' && !revision.conflictFiles.includes(request.file) && typeof api.applyHunk === 'function'
  const canApplyLines = canApplyHunk && typeof api.applyLines === 'function'
  const canBlame = !!request && typeof api.blame === 'function' && !!onOpenBlame && request.scope !== 'untracked'
  return <GitDiffViewer data={current?.data} hint={current?.hint || (request && !current ? '正在读取差异…' : undefined)}
    canApplyHunk={canApplyHunk} canApplyLines={canApplyLines}
    hunkBusy={actions.busy || current?.revision !== revision}
    canBlame={canBlame}
    onOpenBlame={canBlame ? () => {
      if (!request) return
      const refSha = request.scope === 'commit' ? request.baseRef : request.scope === 'range' ? request.targetRef : undefined
      onOpenBlame?.(request.file, refSha, refSha ? refSha.slice(0, 7) : undefined)
    } : undefined}
    onApplyHunk={async (action, hunkIndex, expectedHunkHeader, expectedHunkHash) => {
      if (!request) return
      const { dir, file, scope } = request
      if (scope !== 'staged' && scope !== 'unstaged') return
      if (action === 'discard' && !await actions.confirm('丢弃此改动块？', `${file}\n${expectedHunkHeader}\n仅恢复此改动块，操作无法撤销。`, '丢弃此块')) return
      await actions.run(() => api.applyHunk({ dir, file, scope, action, hunkIndex, expectedHunkHeader, expectedHunkHash, ...expectedRevision(revision) }), {
        refreshScope: 'index', label: hunkActionLabel[action]
      })
    }}
    onApplyLines={async (action, hunkIndex, lineIndices, expectedHunkHeader, expectedHunkHash) => {
      if (!request || typeof api.applyLines !== 'function' || !expectedHunkHash || !lineIndices.length) return
      const { dir, file, scope } = request
      if (scope !== 'staged' && scope !== 'unstaged') return
      if (action === 'discard' && !await actions.confirm('丢弃选中行？', `${file}\n${expectedHunkHeader}\n已勾选 ${lineIndices.length} 行改动，仅恢复这些行，操作无法撤销。`, `丢弃 (${lineIndices.length} 行)`)) return
      await actions.run(() => api.applyLines!({ dir, file, scope, action, hunkIndex, lineIndices, expectedHunkHeader, expectedHunkHash, ...expectedRevision(revision) }), {
        refreshScope: 'index', label: lineActionLabel[action]
      })
    }} />
}

interface RepositoryProps {
  active: boolean
  tasks: Task[]
  onProbe: (dir: string, valid: boolean) => void
  failure?: GitErrorNotice
  dismiss: () => void
  addRepo: () => void
  api: GitUiBridge
  location: GitOpenTarget
  repos: GitRepoSummaryItem[]
  choice: GitActions['choice']
  onRepo: (dir: string, mode?: GitOpenTarget['mode']) => void
  onOpenTask: (id: string) => void
  refreshRepos: () => void
}

function changeCount(status: GitWorkbenchStatus) {
  return status.staged.length + status.unstaged.length + status.untracked.length + status.conflictFiles.length
}

function inRepo(dir: string, repoDir: string) {
  const root = sharedPathKey(repoDir)
  const key = sharedPathKey(dir)
  return !!root && (key === root || key.startsWith(root) && (/[\\/]$/.test(root) || /[\\/]/.test(key[root.length])))
}

function SmartGuideBar({ status, mode, pendingIntegrationCount, busy, onGoWorkingTree, onGoIntegrations, onPush, onPull }: {
  status: GitWorkbenchStatus
  mode?: GitOpenTarget['mode']
  pendingIntegrationCount: number
  busy: boolean
  onGoWorkingTree: () => void
  onGoIntegrations: () => void
  onPush: () => void
  onPull: () => void
}) {
  if (status.ownership !== 'writable-main' || status.conflictKind || status.conflictFiles.length) return null
  const pendingCount = status.unstaged.length + status.untracked.length
  const stagedCount = status.staged.length
  const totalChanges = pendingCount + stagedCount
  const branchLabel = status.branch || status.headSha.slice(0, 8)
  let tone: 'info' | 'ok' = 'info'
  let headline = ''
  let detail = ''
  let primaryAction: { label: string; onClick: () => void; disabled?: boolean } | null = null

  if (stagedCount > 0) {
    headline = `已暂存 ${stagedCount} 个文件准备提交`
    detail = pendingCount > 0
      ? `另有 ${pendingCount} 个未暂存改动；在右侧写说明（或点「✨ AI 起草」）即可提交已暂存文件。`
      : '在右侧填写提交说明（或点「✨ AI 起草」）后点击提交即可。'
    if (mode !== 'working-tree') primaryAction = { label: '去工作区提交', onClick: onGoWorkingTree }
  } else if (pendingCount > 0) {
    headline = `当前有 ${pendingCount} 个文件改动未提交${status.ahead > 0 ? `（另有 ${status.ahead} 个本地提交待推送）` : ''}`
    detail = '无需手动暂存：在右侧写说明可直接一键提交全部；只想提交部分请先点文件旁「+」。'
    if (mode !== 'working-tree') primaryAction = { label: '去工作区查看', onClick: onGoWorkingTree }
    else if (status.ahead > 0 && !status.detached && !status.unborn) primaryAction = { label: `推送待上传 (${status.ahead})`, onClick: onPush, disabled: busy }
  } else if (status.behind > 0) {
    headline = `远端分支有 ${status.behind} 个新提交可更新到本地`
    detail = '工作区很干净，建议先拉取保持最新。'
    primaryAction = { label: `立即拉取 (↓${status.behind})`, onClick: onPull, disabled: busy }
  } else if (status.ahead > 0 && !status.detached && !status.unborn) {
    headline = `工作区干净，本地有 ${status.ahead} 个提交待推送到远端`
    detail = '点击右侧按钮即可上传到远端仓库。'
    primaryAction = { label: status.upstream ? `推送 ${status.ahead} 个提交` : '首次推送到远端', onClick: onPush, disabled: busy }
  } else if (pendingIntegrationCount > 0) {
    headline = `有 ${pendingIntegrationCount} 份任务交付待合入`
    detail = '可以查看改动并合入当前分支。'
    if (mode !== 'integrations') primaryAction = { label: '去查看交付', onClick: onGoIntegrations }
  } else {
    tone = 'ok'
    headline = `当前分支 ${branchLabel} 工作区干净${status.upstream ? '，已与远端同步' : ''}`
    detail = totalChanges === 0 ? '可在此浏览提交历史，或点击顶部分支胶囊切换/新建分支。' : ''
  }

  return <div className={`gw-guide-bar${tone === 'ok' ? ' is-ok' : ''}`} role="status">
    <span className="gw-guide-dot" aria-hidden="true" />
    <span className="gw-guide-text"><b>{headline}</b>{detail && <span className="gw-guide-sub">{detail}</span>}</span>
    <span className="gw-spacer" />
    {primaryAction && <button type="button" className="gw-btn gw-btn-sm gw-btn-primary" disabled={primaryAction.disabled} onClick={primaryAction.onClick}>{primaryAction.label}</button>}
  </div>
}

function Repository({ active, api, location, repos, choice, onRepo, onProbe, tasks, onOpenTask, refreshRepos, addRepo, failure, dismiss }: RepositoryProps) {
  const { dir } = location
  const dirKey = sharedPathKey(dir)
  const [status, setStatus] = useState<GitWorkbenchStatus>()
  const [reviews, setReviews] = useState<GitIntegrationsData>()
  const [error, setError] = useState('')
  const [reviewError, setReviewError] = useState('')
  const [checking, setChecking] = useState(true)
  const [checkingReviews, setCheckingReviews] = useState(true)
  const summaryRequested = useRef(false)
  const shell = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  const [navigation, setNavigation] = useState<boolean>()
  useLayoutEffect(() => {
    const root = shell.current
    if (!root || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setCompact(entry.contentRect.width < 960))
    observer.observe(root)
    return () => observer.disconnect()
  }, [])
  useEffect(() => setNavigation(undefined), [compact])
  const [mode, setMode] = useState(() => location.mode ?? repoModes.get(dirKey))
  const reviewing = mode === 'integrations'
  const reviewingRef = useRef(reviewing)
  useLayoutEffect(() => {
    if (mode) repoModes.set(dirKey, mode)
  }, [dirKey, mode])
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readSidebarCollapsed)
  const [pathFilter, setPathFilter] = useState<string>()
  const [focusCommitSha, setFocusCommitSha] = useState<string>()
  const [logFile, setLogFile] = useState<GitUiDiffRequest>()
  const [compareState, setCompareState] = useState<{ baseRef: string; targetRef: string; mode?: GitCompareMode } | null>(null)
  const [compareFile, setCompareFile] = useState<GitUiDiffRequest>()
  const [blameTarget, setBlameTarget] = useState<{ file: string; refSha?: string; refLabel?: string } | null>(null)
  const [multiRepoOpen, setMultiRepoOpen] = useState(false)
  const reviewVisible = reviewing && !compareState && !multiRepoOpen
  reviewingRef.current = active && reviewVisible
  const showNavigation = (navigation ?? (!compact && !sidebarCollapsed)) && !multiRepoOpen
  const [stashDiff, setStashDiff] = useState<GitUiDiffData>()
  const stashPreviewSeq = useRef(0)
  function invalidateStash() {
    setStashDiff(undefined)
    return ++stashPreviewSeq.current
  }
  const [reload, setReload] = useState(0)
  const refs = useRepoRefs(api, status, reload)
  const [mergeTarget, setMergeTarget] = useState<{ status: GitWorkbenchStatus; sources: Map<string, string | undefined> }>()
  const sidebar = useSplitSize('sidebar')
  const upper = useSplitSize('upper')
  const [activeOp, setActiveOp] = useState<ActiveOperation | null>(null)
  const busy = activeOp !== null
  const { open, menu } = useGitMenu(busy)
  const latestStatus = useRef(status)
  const activeRef = useRef(active)
  activeRef.current = active
  const [selected, setSelected] = useState<WorkingFile>()
  const [reviewId, setReviewId] = useState('')
  const [reviewFile, setReviewFile] = useState(location.focusFile)
  const [deliveryDiffMode, setDeliveryDiffMode] = useState<DeliveryDiffMode>('task')
  const [pullMode, setPullMode] = useState<GitPullMode>(readPullMode)
  const [autoResolveConflict, setAutoResolveConflict] = useState<boolean>(readAutoResolve)
  const [output, setOutput] = useState(false)
  const [authPrompt, setAuthPrompt] = useState<AuthPromptState | null>(null)
  const [vaultOpen, setVaultOpen] = useState(false)
  const [dismissTarget, setDismissTarget] = useState<{ item: GitIntegrationWorktreeItem; defaultCleanup: boolean } | null>(null)
  const running = useRef(false)
  const mounted = useRef(false)
  const sequence = useRef(0)
  const refreshing = useRef(false)
  const refreshQueued = useRef<'index' | 'full' | undefined>(undefined)
  const lastRefresh = useRef(0)
  const repoDir = status?.repoDir || dir
  const entries = useOutput(api, status?.repoDir ?? '')
  useEffect(() => {
    const opId = activeOp?.opId
    if (!opId) return
    return api.onOutput(entry => {
      if (entry.opId !== opId || !entry.progress) return
      const incoming = entry.progress
      setActiveOp(previous => {
        if (!previous || previous.opId !== opId) return previous
        const prev = previous.progress
        const changed = !prev
          || prev.phase !== incoming.phase
          || prev.label !== incoming.label
          || prev.percent !== incoming.percent
          || prev.cancellable !== incoming.cancellable
          || prev.stage !== incoming.stage
        if (!changed) return previous
        return { ...previous, progress: incoming, lastProgressAt: Date.now() }
      })
    })
  }, [api, activeOp?.opId])

  function toggleSidebar() {
    setMultiRepoOpen(false)
    if (compact) {
      setNavigation(!showNavigation)
      return
    }
    const nextVisible = !showNavigation
    setNavigation(undefined)
    setSidebarCollapsed(!nextVisible)
    try { window.localStorage.setItem(sidebarCollapsedKey, nextVisible ? '0' : '1') } catch {}
  }

  function updatePullMode(next: GitPullMode) {
    setPullMode(next)
    try { window.localStorage.setItem(pullModeKey, next) } catch {}
    ui.toast.info(`拉取方式已切换为：${PULL_STRATEGY_LABEL[next]}`)
  }

  function updateAutoResolve(next: boolean) {
    setAutoResolveConflict(next)
    try { window.localStorage.setItem(autoResolveKey, next ? '1' : '0') } catch {}
    ui.toast.info(next ? '已开启：遇合并冲突时自动派 Agent 智能解决' : '已关闭：遇冲突时改由手动确认或一键派发')
  }

  // 状态决定写入是否可用。集成审查可慢得多，独立返回且只接纳同代结果。
  const refresh = useCallback(async function readRepository(scope: 'index' | 'full' = 'full', onSuccess?: () => void) {
    const id = ++sequence.current
    const full = scope === 'full' || refreshQueued.current === 'full'
    refreshing.current = true
    refreshQueued.current = undefined
    setChecking(true)
    setCheckingReviews(true)
    setReviewError('')
    lastRefresh.current = Date.now()
    try {
      const statusRequest = api.status(dir)
      const readReviews = () => api.integrations(dir, reviewingRef.current ? undefined : 'summary')
        .catch(reason => ({ ok: false as const, error: String(reason) }))
      // 首次探测、写后复核先让 status 独占前台。已知仓库的普通刷新仍复用并发读探针。
      const reviewsRequest = full && latestStatus.current && !running.current && activeRef.current ? readReviews() : undefined
      summaryRequested.current = !reviewingRef.current
      const snapshot = await statusRequest
      if (id !== sequence.current) return
      setChecking(false)
      if (!snapshot.ok || snapshot.data.ownership === 'not-a-repo') {
        latestStatus.current = undefined
        setStatus(undefined); setReviews(undefined); setCheckingReviews(false)
        setError(snapshot.ok ? '此目录不是 Git 仓库' : snapshot.error)
        if (snapshot.ok || snapshot.code === 'not-a-repo' || snapshot.code === 'dir-not-allowed') onProbe(dir, false)
        return
      }
      const previous = latestStatus.current
      const next = snapshot.data
      if (!previous) onProbe(dir, true)
      latestStatus.current = next
      setError(''); setStatus(next)
      if (full || !previous || !sameRevision(previous, next) || previous.repoDir !== next.repoDir ||
        JSON.stringify(previous.branches) !== JSON.stringify(next.branches)) {
        setReload(value => value + 1)
      }
      setReviews(previous => previous && next.ownership !== 'readonly-managed' &&
        (previous.currentHeadSha !== next.headSha || previous.currentBranch !== next.branch) ? undefined : previous)
      setMode(previous => previous ?? (changeCount(next) ? 'working-tree' : 'log'))
      onSuccess?.()
      if (!reviewsRequest) summaryRequested.current = !reviewingRef.current
      void (reviewsRequest ?? readReviews()).then(list => {
        if (id !== sequence.current) return
        setCheckingReviews(false)
        if (list.ok && ((list.data.repoDir && sharedPathKey(list.data.repoDir) !== sharedPathKey(next.repoDir)) ||
          (next.ownership !== 'readonly-managed' &&
            ((list.data.currentHeadSha !== undefined && list.data.currentHeadSha !== next.headSha) ||
            (list.data.currentBranch !== undefined && list.data.currentBranch !== next.branch))))) {
          setReviews(undefined)
          setReviewError('读取期间目标分支或提交已变化，请刷新后重新审查。')
          return
        }
        setReviews(list.ok ? list.data : undefined)
        setReviewError(list.ok ? '' : list.error)
      })
    } catch (reason) {
      if (id === sequence.current) {
        latestStatus.current = undefined
        setError(String(reason)); setStatus(undefined); setReviews(undefined); setChecking(false); setCheckingReviews(false)
      }
    } finally {
      if (id === sequence.current) {
        refreshing.current = false
        if (refreshQueued.current && activeRef.current && !running.current) void readRepository(refreshQueued.current)
      }
    }
  }, [api, dir, onProbe])

  const scheduled = useRef(false)
  const queueRefresh = useCallback((scope: 'index' | 'full') => {
    if (!refreshQueued.current || scope === 'full') refreshQueued.current = scope
    if (scheduled.current || !activeRef.current || running.current || refreshing.current) return
    scheduled.current = true
    queueMicrotask(() => {
      scheduled.current = false
      if (mounted.current && activeRef.current && !running.current && !refreshing.current && refreshQueued.current) {
        void refresh(refreshQueued.current)
      }
    })
  }, [refresh])

  useLayoutEffect(() => {
    mounted.current = true
    queueRefresh('full')
    const focus = () => {
      if (activeRef.current && Date.now() - lastRefresh.current >= 3000) queueRefresh('full')
    }
    window.addEventListener('focus', focus)
    return () => { mounted.current = false; sequence.current++; stashPreviewSeq.current++; window.removeEventListener('focus', focus) }
  }, [refresh, queueRefresh])

  useEffect(() => {
    if (!active || busy || refreshing.current) return
    if (refreshQueued.current) queueRefresh(refreshQueued.current)
    else if (reviewVisible && status && summaryRequested.current) queueRefresh('index')
  }, [active, busy, reviewVisible, status, checking, queueRefresh])

  useEffect(() => api.onChanged(event => {
    if (sharedPathKey(event.repoDir) !== sharedPathKey(repoDir) &&
      !(event.reason === 'task-terminal' && inRepo(event.repoDir, repoDir))) return
    queueRefresh(['stage', 'unstage', 'apply-hunk', 'apply-lines'].includes(event.reason) ? 'index' : 'full')
  }), [api, repoDir, queueRefresh])

  // 任务流只提供失效信号。终态仍可能持有 gitOperation，绝不能按任务状态自行解除写锁。
  const taskKey = useMemo(() => JSON.stringify(tasks
    .filter(task => (task.gitOperation || task.status === 'running') && inRepo(task.worktree?.repoDir || task.workdir, repoDir))
    .map(task => [task.id, task.status, task.gitOperation?.token ?? !!task.gitOperation]).sort()), [tasks, repoDir])
  const previousTasks = useRef(taskKey)
  const previousMismatch = useRef('')
  const wasActive = useRef(active)
  useEffect(() => {
    const returning = active && !wasActive.current
    wasActive.current = active
    const changed = previousTasks.current !== taskKey
    previousTasks.current = taskKey
    // 初次快照也可能来自任务完成之前。对同一矛盾只补读一次，避免持续真锁触发轮询。
    const mismatch = status?.activeTasks.filter(badge => {
      const task = tasks.find(candidate => candidate.id === badge.taskId)
      const state = task?.status ?? badge.status
      return !task?.gitOperation && (state === 'done' || state === 'failed' || state === 'cancelled')
    }).map(badge => badge.taskId).sort().join(',') ?? ''
    const stale = mismatch && previousMismatch.current !== mismatch
    previousMismatch.current = mismatch
    if (changed || stale || (returning && status?.ownership === 'locked-by-task' && !refreshing.current)) {
      queueRefresh('index')
    }
  }, [active, status, tasks, taskKey, queueRefresh])

  // 终态通知可能先于工作树清理释放写锁。部分释放路径没有第二次任务广播。
  // 只在此窗口短暂复核占用；锁仍存在时不重读集成历史，也不自行放开写入。
  useEffect(() => {
    if (!active || busy || status?.ownership !== 'locked-by-task') return
    if (!status.activeTasks.some(task => task.gitOperation && ['done', 'failed', 'cancelled'].includes(task.status))) return
    let stopped = false
    let timer: number
    const delays = [450, 1000, 2000, 4000, 8000]
    const check = async () => {
      if (stopped || !activeRef.current || latestStatus.current !== status) return
      if (!running.current && !refreshing.current) {
        try {
          const next = await api.status(dir)
          if (stopped || !activeRef.current || latestStatus.current !== status) return
          if (next.ok && next.data.ownership !== 'locked-by-task') {
            queueRefresh('index')
            return
          }
        } catch { /* 保留已确认的锁，仍可手动刷新 */ }
      }
      if (!stopped && delays.length) timer = window.setTimeout(check, delays.shift())
    }
    timer = window.setTimeout(check, delays.shift())
    return () => { stopped = true; window.clearTimeout(timer) }
  }, [active, api, busy, dir, queueRefresh, status])

  function refreshAll() {
    if (refreshing.current || running.current) return
    void refresh('full', dismiss)
    refreshRepos()
  }

  const run: GitActions['run'] = async (call, { readOnly, refreshScope, label = '正在执行 Git 操作…', opId, expectedStatus, onFailure } = {}) => {
    const current = latestStatus.current
    const baseline = expectedStatus ?? status
    if (!mounted.current || running.current || !current || current.ownership === 'not-a-repo') return
    if (!readOnly && current.ownership !== 'writable-main') return
    if (!readOnly && (!baseline || !sameRevision(current, baseline))) { ui.toast.error('当前分支或提交已变化，请重新操作'); return }
    if (!readOnly) invalidateStash()
    const refreshAfter = !readOnly || !!refreshScope
    if (refreshAfter) {
      // 写前在途的快照不能覆盖写后结果，被打断的完整刷新不能降级成索引刷新。
      sequence.current++
      if (refreshing.current) refreshQueued.current = 'full'
      refreshing.current = false
    }
    running.current = true
    const startedAt = Date.now()
    setActiveOp({ label, opId, startedAt, lastProgressAt: startedAt })
    try {
      const result = await call()
      if (!mounted.current) return
      if (result.ok) return result.data
      onFailure?.(result)
      if (result.code === 'cancelled') ui.toast.info(result.interruptedWrite ? '写盘阶段已中止，请核对工作区状态' : '操作已取消')
      else if (result.code === 'stale-ref') ui.toast.info('仓库状态刚发生更新，已自动刷新，请确认后再重试')
    } catch (reason) { if (mounted.current) showError(reason) }
    finally {
      if (mounted.current && refreshAfter) await refresh(refreshScope)
      running.current = false
      if (mounted.current) {
        setActiveOp(null)
        if (refreshQueued.current && activeRef.current && !refreshing.current) void refresh(refreshQueued.current)
      }
    }
  }
  const dispatch: GitActions['dispatch'] = async input => {
    const readOnly = input.action === 'review-changes' || input.action === 'explain-commit' || input.action === 'summarize-compare'
    const task = await run(() => api.dispatchAgent({ ...input, dir, agentId: choice.agentId || undefined }), {
      readOnly,
      label: '正在派发 Agent 任务…'
    })
    if (task) { ui.toast.success(`已派发：${task.title}`); onOpenTask(task.taskId) }
  }
  const commands = useRepoCommands(status, api, run, latestStatus, invalidateStash, (id, data, error) => {
    if (!mounted.current || id !== stashPreviewSeq.current) return
    if (data?.diff) setStashDiff(data.diff)
    else if (data) ui.toast.info(data.summary || '暂无贮藏差异')
    else showError(error)
  })
  const actions: GitActions = { ...commands, api, busy, busyLabel: activeOp?.label, choice, run, dispatch, onOpenTask }

  function notifySyncSuccess(fallbackLabel: string, result: GitSyncData) {
    setAuthPrompt(null)
    ui.toast.success(summarizeGitMessage(result.summary, 140) || fallbackLabel)
    if (result.credentialSaved) {
      ui.toast.success('远端凭据验证通过，已加密保存到 AgentDeck 密码库')
    } else if (result.systemCredentialAdopted) {
      ui.toast.success('已切换为系统凭据管理器托管（支持 2FA）')
    }
  }

  async function pullAndMaybeResolve(
    options?: SyncAuthOptions & {
      retry?: GitSyncInput
      label?: string
      pushToken?: string
      expectedStatus?: GitWorkbenchStatus
      skipConfirm?: boolean
    }
  ): Promise<'ok' | 'failed' | 'pending'> {
    const strategy = options?.retry?.pullMode ?? pullMode
    if (!options?.retry && !options?.skipConfirm && !await commands.confirmIfActive('拉取远端改动？', `拉取（${PULL_STRATEGY_LABEL[strategy]}）将更新当前分支和工作区。`, '拉取')) {
      return 'failed'
    }
    const opId = crypto.randomUUID()
    const snapshot = options?.expectedStatus ?? latestStatus.current
    const writeGuard = !snapshot ? {} : {
      expectedHeadSha: snapshot.headSha,
      expectedBranch: snapshot.detached ? '' : snapshot.branch
    }
    const baseInput: GitSyncInput = options?.retry
      ? {
        dir: options.retry.dir,
        op: 'pull',
        opId,
        ...writeGuard,
        pullMode: strategy
      }
      : { dir, op: 'pull', opId, ...writeGuard, pullMode: strategy }
    const pullToken = options?.retry?.pushToken ?? options?.pushToken
    if (pullToken) baseInput.pushToken = pullToken
    const input = buildSyncInput(baseInput, options)
    let conflictFound: { files?: string[]; kind?: GitConflictKind } | undefined
    const result = await run(() => api.sync(input), {
      readOnly: false,
      label: options?.label ?? `正在拉取远端更新（${PULL_STRATEGY_LABEL[strategy]}）…`,
      opId,
      expectedStatus: options?.expectedStatus,
      onFailure: failed => {
        const targetHost = failed.authHost || latestStatus.current?.remoteOrigin || ''
        if (shouldOpenAuthPrompt(failed, options?.allowInteractiveAuth, targetHost)) {
          setAuthPrompt({
            retry: baseInput,
            host: targetHost,
            authHint: failed.authHint,
            authProviderHint: failed.authProviderHint,
            authError: failed.error
          })
        } else if (failed.code === 'conflict') {
          conflictFound = { files: failed.conflictFiles, kind: failed.conflictKind }
        }
      }
    })
    if (result) {
      notifySyncSuccess('拉取完成', result)
      if (result.mergePending) {
        if (mounted.current) workingTree()
        return 'pending'
      }
      return 'ok'
    }
    if (conflictFound && mounted.current) {
      workingTree()
      if (autoResolveConflict && strategy !== 'manual-merge') {
        const files = conflictFound.files?.length ? conflictFound.files : undefined
        ui.toast.info(`检测到合并冲突${files ? `（${files.length} 个文件）` : ''}，正在自动派发 Agent 智能解决…`)
        const latest = latestStatus.current
        if (latest && mounted.current) {
          const task = await run(() => api.dispatchAgent({
            dir,
            action: 'resolve-conflict',
            agentId: choice.agentId || undefined,
            files,
            conflictKind: conflictFound?.kind || 'merge'
          }), { label: '正在自动派发 Agent 智能解冲突…', expectedStatus: latest })
          if (task) { ui.toast.success(`已自动派发解冲突任务：${task.title}`); onOpenTask(task.taskId) }
        }
      }
    }
    return 'failed'
  }

  function readPushTarget() {
    const next = latestStatus.current
    if (!next || !mounted.current) return
    if (!status || next.branch !== status.branch || next.detached || next.unborn || next.conflictKind ||
      next.ownership !== 'writable-main' || next.upstream !== status.upstream || next.remoteOrigin !== status.remoteOrigin ||
      sharedPathKey(next.repoDir) !== sharedPathKey(status.repoDir)) {
      ui.toast.error('拉取后分支、远端或工作区状态已变化，已停止自动推送。请刷新后核对。')
      return
    }
    return next
  }

  async function sync(
    op: GitSyncInput['op'],
    retry?: GitSyncInput,
    options?: SyncAuthOptions & { allowAutoPull?: boolean; expectedStatus?: GitWorkbenchStatus }
  ) {
    if (retry && op !== 'fetch' && (retry.expectedHeadSha !== latestStatus.current?.headSha ||
      retry.expectedBranch !== expectedRevision(latestStatus.current).expectedBranch)) {
      ui.toast.error('登录期间分支或提交已变化，请核对后重新同步。')
      return
    }
    if (op === 'pull') {
      await pullAndMaybeResolve({
        retry,
        allowInteractiveAuth: options?.allowInteractiveAuth,
        resetSystemCredential: options?.resetSystemCredential,
        authProviderHint: options?.authProviderHint,
        ephemeralCredential: options?.ephemeralCredential,
        saveCredentialOnSuccess: options?.saveCredentialOnSuccess,
        expectedStatus: options?.expectedStatus
      })
      return
    }
    let allowAutoPull = options?.allowAutoPull !== false && !retry
    const snapshot = options?.expectedStatus ?? latestStatus.current
    let pushToken = retry?.pushToken
    if (op === 'push' && !pushToken) {
      if (!snapshot) return
      try {
        const preview = await api.sync({ dir, op, previewPush: true, ...expectedRevision(snapshot) })
        if (!preview.ok) return ui.toast.error(preview.error)
        if (!mounted.current || !preview.data.pushToken) return
        allowAutoPull = allowAutoPull && preview.data.canAutoPull === true
        if (!await confirmPush(preview.data, snapshot, () => mounted.current ? latestStatus.current : undefined)) return
        pushToken = preview.data.pushToken
      } catch (reason) { showError(reason); return }
    }
    // 傻瓜式推送：已知远端领先时直接先拉取合并再推送，无需用户手动点 Fetch / Pull
    if (op === 'push' && !retry && allowAutoPull && (latestStatus.current?.behind ?? 0) > 0) {
      ui.toast.info('检测到远端有新提交，正在拉取…')
      const pulled = await pullAndMaybeResolve({ label: '远端有新提交，正在自动拉取合并…', pushToken, expectedStatus: snapshot })
      if (pulled !== 'ok' || !mounted.current) return
      const fresh = await readPushTarget()
      if (fresh) await sync('push', undefined, { ...options, allowAutoPull: false, expectedStatus: fresh })
      return
    }
    const opId = crypto.randomUUID()
    const writeGuard = op === 'fetch' || !snapshot ? {} : {
      expectedHeadSha: snapshot.headSha,
      expectedBranch: snapshot.detached ? '' : snapshot.branch
    }
    const baseInput: GitSyncInput = retry
      ? {
        dir: retry.dir,
        op: retry.op,
        opId,
        ...writeGuard,
        ...(retry.setUpstream !== undefined ? { setUpstream: retry.setUpstream } : {})
      }
      : {
        dir,
        op,
        opId,
        ...writeGuard,
        ...(op === 'push' ? { setUpstream: !snapshot?.upstream } : {})
      }
    if (pushToken) baseInput.pushToken = pushToken
    const input = buildSyncInput(baseInput, options)
    const opLabel = op === 'fetch' ? '正在检查远端更新…' : '正在推送提交到远端…'
    let pushRejectedBehind = false
    const result = await run(() => api.sync(input), {
      readOnly: op === 'fetch', refreshScope: 'full',
      label: opLabel,
      opId,
      expectedStatus: options?.expectedStatus,
      onFailure: failed => {
        const targetHost = failed.authHost || latestStatus.current?.remoteOrigin || ''
        if (shouldOpenAuthPrompt(failed, options?.allowInteractiveAuth, targetHost)) {
          setAuthPrompt({
            retry: baseInput,
            host: targetHost,
            authHint: failed.authHint,
            authProviderHint: failed.authProviderHint,
            authError: failed.error
          })
        } else if (op === 'push' && allowAutoPull && failed.code === 'git-failed' && PUSH_BEHIND_PATTERN.test(failed.error)) {
          pushRejectedBehind = true
        }
      }
    })
    if (result) {
      notifySyncSuccess('同步完成', result)
      return
    }
    // 推送被远端拒绝（non-fast-forward / fetch first）时，自动拉取合并并重试推送一次
    if (pushRejectedBehind && mounted.current) {
      dismiss()
      ui.toast.info('远端有新提交，正在拉取…')
      const pulled = await pullAndMaybeResolve({
        label: '远端有新提交，正在自动拉取合并…',
        pushToken,
        expectedStatus: snapshot,
        allowInteractiveAuth: options?.allowInteractiveAuth,
        resetSystemCredential: options?.resetSystemCredential,
        authProviderHint: options?.authProviderHint,
        ephemeralCredential: options?.ephemeralCredential,
        saveCredentialOnSuccess: options?.saveCredentialOnSuccess
      })
      if (pulled !== 'ok' || !mounted.current) return
      const fresh = await readPushTarget()
      if (fresh) await sync('push', undefined, { ...options, allowAutoPull: false, expectedStatus: fresh })
    }
  }

  async function smartSyncAll() {
    const pulled = await pullAndMaybeResolve({ label: `一键同步：正在拉取更新（${PULL_STRATEGY_LABEL[pullMode]}）…` })
    if (pulled !== 'ok' || !mounted.current) return
    const fresh = await readPushTarget()
    if (fresh) await sync('push', undefined, { allowAutoPull: false, expectedStatus: fresh })
  }

  async function openBackups() {
    try {
      const result = await api.openBackupsDir(repoDir)
      if (!result.ok) ui.toast.error(summarizeGitMessage(result.error))
    } catch (reason) { showError(reason) }
  }

  const items = reviews?.items ?? []
  const activeItems = items.filter(item => !isArchivedIntegrationItem(item))
  const pending = items.filter(item => isPendingIntegration(item, status))
  const needItems = items.filter(item => getDeliveryGroup(item, status) === 'need')
  const overviewRepos = useMemo(() => repos.map(repo => reviews && sharedPathKey(repo.repoDir) === sharedPathKey(repoDir)
    ? { ...repo, pendingIntegrationCount: pending.length, pendingIntegrationUnknown: false } : repo), [repos, reviews, repoDir, pending.length])
  const review = reviews?.summaryOnly ? undefined : reviewId ? items.find(item => reviewKey(item) === reviewId)
    : location.focusTaskId || location.focusBranch ? (
      items.find(item => (!location.focusTaskId || item.taskId === location.focusTaskId) && (!location.focusBranch || item.branch === location.focusBranch))
      || (location.focusTaskId ? items.find(item => item.taskId === location.focusTaskId) : undefined)
      || (location.focusBranch ? items.find(item => item.branch === location.focusBranch) : undefined)
    ) : pending[0] || needItems[0] || activeItems[0]
  function selectReview(item: GitIntegrationWorktreeItem) {
    if (compact) setNavigation(false)
    invalidateStash()
    setCompareState(null); setCompareFile(undefined); setBlameTarget(null); setMultiRepoOpen(false)
    const nextKey = reviewKey(item)
    if (nextKey !== reviewId) setDeliveryDiffMode('task')
    setMode('integrations'); setReviewId(nextKey); setReviewFile(undefined)
  }
  function fileHistory(path: string) {
    invalidateStash()
    setCompareState(null); setCompareFile(undefined); setBlameTarget(null); setMultiRepoOpen(false); setFocusCommitSha(undefined)
    if (path !== pathFilter) setLogFile(undefined)
    setPathFilter(path)
    setMode('log')
  }
  function openCompare(base?: string, target?: string, comparison: GitCompareMode = 'three-dot') {
    invalidateStash()
    setBlameTarget(null)
    setMultiRepoOpen(false)
    const fallbackBase = status?.branch || status?.headSha || refs.localBranches[0]?.name || ''
    const fallbackTarget = refs.localBranches.find(branch => branch.name !== fallbackBase)?.name
      || refs.remoteBranches[0]?.name || status?.headSha || ''
    setCompareFile(undefined)
    setCompareState({ baseRef: base || fallbackBase, targetRef: target || fallbackTarget, mode: comparison })
  }
  function openBlame(filePath: string, refSha?: string, refLabel?: string) {
    invalidateStash()
    setMultiRepoOpen(false)
    setBlameTarget({ file: filePath, ...(refSha ? { refSha } : {}), ...(refLabel ? { refLabel } : {}) })
  }
  function jumpToCommit(sha: string) {
    invalidateStash()
    setBlameTarget(null)
    setCompareState(null)
    setCompareFile(undefined)
    setMultiRepoOpen(false)
    setPathFilter(undefined)
    setFocusCommitSha(sha)
    setMode('log')
  }
  function workingTree(file?: string) {
    invalidateStash()
    setCompareState(null); setCompareFile(undefined); setBlameTarget(null); setMultiRepoOpen(false)
    if (status?.ownership === 'readonly-managed' && !file) { onRepo(repoDir); return }
    setMode('working-tree'); setSelected(file ? { file, scope: 'unstaged' } : undefined)
  }
  const preferredFile = selected?.file ?? location.focusFile
  const workingFiles: WorkingFile[] = status ? [
    ...status.unstaged.map(entry => ({ file: entry.path, scope: 'unstaged' as const })),
    ...status.untracked.map(entry => ({ file: entry.path, scope: 'untracked' as const })),
    ...status.staged.map(entry => ({ file: entry.path, scope: 'staged' as const }))
  ] : []
  const working = selected && status?.conflictFiles.includes(selected.file) ? selected
    : workingFiles.find(entry => entry.file === preferredFile && entry.scope === selected?.scope)
    || workingFiles.find(entry => entry.file === preferredFile) || workingFiles[0]
  const reviewFiles = useMemo(() => {
    if (!review) return []
    if (review.delivery && review.delivery.files.length > 0) {
      return review.delivery.files.map(entry => entry.path)
    }
    return review.changedFiles.map(entry => entry.path)
  }, [review])
  const file = reviewFiles.find(entry => entry === reviewFile) || reviewFiles[0]
  const request: GitUiDiffRequest | undefined = compareState
    ? compareFile
    : reviewing
      ? (review && file ? getDeliveryDiffRequest(repoDir, review, file, deliveryDiffMode, status?.headSha) : undefined)
      : mode === 'log' ? logFile : working && { dir, ...working }
  const disabled = busy || status?.ownership !== 'writable-main'
  const toggle = () => setOutput(value => !value)
  const pendingIntegrationCount = pending.length
  const tabs = [
    ['log', '提交历史', undefined, '查看分支拓扑图、提交记录与历史文件差异'],
    ['working-tree', '工作区变更', status ? changeCount(status) : 0, '筛选待暂存与已暂存文件、编写说明并提交'],
    ['integrations', '任务交付', reviews ? pendingIntegrationCount : undefined, '查看任务交付的核对结论，合入改动或清理分支与工作树']
  ] as const

  async function handleDismissConfirm(cleanup: boolean) {
    const target = dismissTarget
    const snapshot = latestStatus.current
    if (!target || !snapshot || typeof api.dismissIntegration !== 'function') {
      setDismissTarget(null)
      return
    }
    const { item } = target
    const dismissedKey = reviewKey(item)
    setDismissTarget(null)
    const data = await run(
      () => api.dismissIntegration!({
        dir: snapshot.dir,
        taskId: item.taskId,
        ...(item.branch ? { branch: item.branch } : {}),
        ...(item.worktreePath ? { worktreePath: item.worktreePath } : {}),
        cleanup,
        ...expectedRevision(snapshot)
      }),
      {
        expectedStatus: snapshot,
        label: cleanup ? '正在清理分支与工作树…' : '正在标记任务交付已处理…'
      }
    )
    if (!data) return
    if (data.warnings?.length) ui.toast.warn(data.message)
    else ui.toast.success(data.message)
    if (reviewId === dismissedKey) {
      setReviewId('')
      setReviewFile(undefined)
    }
    refreshRepos()
  }

  async function handleClearStaleLock() {
    const snapshot = latestStatus.current
    if (!snapshot?.indexLock?.likelyStale || snapshot.ownership !== 'writable-main' || typeof api.clearStaleLock !== 'function') return
    const ageText = formatLockAgeLabel(snapshot.indexLock.ageMs)
    const confirmed = await ui.confirm({
      title: '清除疑似陈旧的 .git/index.lock？',
      body: `检测到 ${snapshot.indexLock.path} 已残留约 ${ageText}（${snapshot.indexLock.size} 字节），且未发现活跃占用进程。\n清除前请再次确认没有其他终端、IDE 或 Git 客户端正在操作此仓库；确认安全删除该锁文件？`,
      confirmText: '确认清除死锁',
      danger: true
    })
    if (!confirmed) return
    const cleared = await run(
      () => api.clearStaleLock!({ dir: snapshot.dir, ...expectedRevision(snapshot) }),
      { label: '正在安全清除陈旧锁文件…', expectedStatus: snapshot }
    )
    if (cleared) {
      dismiss()
      ui.toast.success(cleared.summary)
    }
  }

  async function checkoutLocalBranch(name: string) {
    if (disabled || !status) return
    if (!await commands.confirm('切换分支？', `切换到本地分支 ${name}。`, '切换')) return
    await run(() => api.branchOp({ dir: status.dir, ...expectedRevision(status), op: 'checkout', name }), {
      label: `正在切换到分支 ${name}…`
    })
  }

  function openBranchQuickMenu(event: Parameters<typeof open>[0]) {
    if (!status) return
    const regular = refs.localBranches.filter(branch => !branch.name.startsWith('agentdeck/'))
    const autoCount = refs.localBranches.length - regular.length
    const list = regular.length ? regular : refs.localBranches.slice(0, 12)
    const branchItems = list.map(branch => {
      const current = !status.detached && status.branch === branch.name
      const syncHint = branch.ahead || branch.behind ? ` (${branch.ahead ? `↑${branch.ahead}` : ''}${branch.ahead && branch.behind ? ' ' : ''}${branch.behind ? `↓${branch.behind}` : ''})` : ''
      const occupied = !!branch.checkedOutWorktree
      return {
        label: `${current ? '✓ ' : occupied ? '🔒 ' : ''}${branch.name}${syncHint}`,
        title: current ? '当前所在分支' : occupied ? `正被其他工作树占用 (${branch.checkedOutWorktree})，暂不可切换` : `切换到本地分支 ${branch.name}`,
        disabled: disabled || current || occupied,
        action: () => void checkoutLocalBranch(branch.name)
      }
    })
    open(event, [
      ...branchItems,
      ...(autoCount > 0 ? [{ label: `另有 ${autoCount} 个 Agent 自动分支（可在左侧边栏展开）`, disabled: true, action: () => {} }] : []),
      { divider: true },
      { label: '+ 新建分支…', title: '基于当前提交创建一个新的本地分支', disabled, action: () => commands.createBranch() }
    ])
  }

  return <div ref={shell} className="gw gw-shell" aria-label="Git 工作台" data-compact={compact}>
    <header className="gw-topbar">
      <div className="gw-group gw-repo-tools">
        <GitTooltip title={showNavigation ? '收起仓库侧栏' : '展开仓库侧栏'} desc="隐藏或显示左侧分支、标签与任务联动导航树">
          <button type="button" className="gw-btn gw-btn-ghost gw-icon-only" aria-label={showNavigation ? '收起仓库侧栏' : '展开仓库侧栏'} aria-expanded={showNavigation} aria-pressed={showNavigation} disabled={busy} onClick={toggleSidebar}>
            {showNavigation ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
          </button>
        </GitTooltip>
        <GitTooltip title="切换仓库" desc="选择要管理的本地 Git 项目目录">
          <select className="gw-select gw-repo-select" aria-label="选择仓库" title={dir} disabled={busy} value={dir} onChange={event => onRepo(event.target.value)}>
            {!repos.some(repo => repo.repoDir === dir) && <option value={dir}>{dir}</option>}
            {repos.map(repo => <option key={repo.repoDir} value={repo.repoDir} title={repo.repoDir}>{repo.name}{repos.some(other => other !== repo && other.name === repo.name) && ` · ${repo.repoDir}`}</option>)}
          </select>
        </GitTooltip>
        <GitTooltip title="添加本地仓库" desc="选择本机已有 Git 目录并常驻保存到列表">
          <button className="gw-btn gw-btn-ghost" aria-label="+ 添加仓库" disabled={busy} onClick={addRepo}>+<span className="gw-optional"> 添加仓库</span></button>
        </GitTooltip>
        <GitTooltip title="多仓库总览" desc="集中查看全部已知仓库的分支、改动、冲突与待合入状态，支持一键批量检查远端更新">
          <button type="button" className="gw-btn gw-btn-ghost" aria-pressed={multiRepoOpen} disabled={busy} onClick={() => setMultiRepoOpen(value => !value)}>
            <LayoutGrid size={14} /><span>多仓总览</span>
          </button>
        </GitTooltip>
      </div>
      {status && <GitTooltip title={`当前分支：${status.branch || status.headSha.slice(0, 8)}（点击切换）`} desc={`点击快速切换本地分支或新建分支 · 提交 ${status.headSha.slice(0, 8)} · ↑ 本地待推送 · ↓ 远端待拉取`}>
        <button type="button" className="gw-branch-pill gw-branch-btn" disabled={busy} onClick={openBranchQuickMenu}>
          <GitBranch size={14} />
          <span className="gw-clip">{status.branch || status.headSha.slice(0, 8)}</span>
          <span className="gw-sync-tag">
            <span className="gw-sync-up">↑{status.ahead}</span>
            <span className="gw-sync-down">↓{status.behind}</span>
          </span>
          <ChevronDown size={12} aria-hidden="true" />
        </button>
      </GitTooltip>}
      {!!pending.length && <GitTooltip title={`${pending.length} 份任务交付待合入`} desc={`有改动尚未完整合入 ${pending[0].targetBranch || '目标分支'}，点击核对文件并合入。`}>
        <button type="button" className="gw-btn gw-review-link" onClick={() => selectReview(pending[0])}>
          <GitMerge size={14} />{pending.length} 待合入<ChevronRight size={13} />
        </button>
      </GitTooltip>}
      <div className="gw-sep" />
      <div className="gw-segmented" role="group" aria-label="远端同步">
        <GitTooltip title="拉取最新代码" desc={pullMode === 'manual-merge' ? '手动合并 · 能快进时直接更新，分叉时由你处理冲突、检查并提交合并结果' : `一步拉取远端更新（当前策略：${PULL_STRATEGY_LABEL[pullMode]}）${autoResolveConflict ? ' · 已开启冲突自动派 Agent 解决' : ''}`}>
          <button className={`gw-btn${status && status.behind > 0 ? ' gw-btn-accent-soft' : ''}`} disabled={disabled || !!status?.conflictKind} onClick={() => void sync('pull')}>
            <ArrowDownToLine size={14} />{status && status.behind > 0 ? <>拉取<span className="gw-sync-badge">↓{status.behind}</span></> : '拉取'}
          </button>
        </GitTooltip>
        <GitTooltip title="推送到远端" desc={pullMode === 'manual-merge' ? '如需合并，推送会暂停。请手动提交合并结果后再推送。' : '把本地提交上传到远端；若远端有新提交，会自动先拉取合并再推送'}>
          <button className={`gw-btn${status && status.ahead > 0 ? ' gw-btn-accent-soft' : ''}`} disabled={disabled || !!status?.conflictKind || status?.detached || status?.unborn} onClick={() => void sync('push')}>
            <ArrowUpFromLine size={14} />{status && !status.upstream ? '首次推送' : status && status.ahead > 0 ? <>推送<span className="gw-sync-badge">↑{status.ahead}</span></> : '推送'}
          </button>
        </GitTooltip>
        <GitTooltip title="更多同步与冲突选项" desc="一键同步、仅检查远端更新（不改本地）、开关「遇冲突自动派 Agent 解决」及切换拉取方式">
          <button className="gw-btn gw-sync-more" aria-label="同步选项" disabled={busy || !status || status.ownership === 'not-a-repo'} onClick={event => open(event, [
            { label: '一键同步（先拉取再推送）', title: '一步拉取远端更新并推送本地提交', disabled: disabled || !!status?.conflictKind || status?.detached || status?.unborn, action: () => void smartSyncAll() },
            { label: '仅检查远端更新（不改本地代码）', title: '仅查询服务器有没有新提交并刷新 ↑↓ 计数，不改动你本地任何文件 (Fetch)', disabled: busy || !status || status.ownership === 'not-a-repo', action: () => void sync('fetch') },
            { divider: true },
            { label: pullMode === 'manual-merge' ? '手动合并期间暂停自动派 Agent' : `${autoResolveConflict ? '✓ ' : ''}遇冲突时自动派 Agent 智能解决`, disabled: pullMode === 'manual-merge', title: pullMode === 'manual-merge' ? '手动合并时可按需派发 Agent' : '开启后，拉取或推送合并发生冲突时会自动派发 Agent 智能处理', ai: true, action: () => updateAutoResolve(!autoResolveConflict) },
            { divider: true },
            { label: `${pullMode === 'merge' ? '● ' : '○ '}拉取方式：智能合并（自动提交）`, title: '能快进就快进，分叉且无冲突时自动创建合并提交', action: () => updatePullMode('merge') },
            { label: `${pullMode === 'manual-merge' ? '● ' : '○ '}拉取方式：手动合并（自己提交）`, title: '能快进就快进，分叉时暂存合并结果并预填提交说明，由你解决冲突并提交', action: () => updatePullMode('manual-merge') },
            { label: `${pullMode === 'rebase' ? '● ' : '○ '}拉取方式：变基更新（线性历史）`, title: '把本地提交逐个重放到远端最新提交之后，重放的提交会获得新的 ID', action: () => updatePullMode('rebase') },
            { label: `${pullMode === 'ff-only' ? '● ' : '○ '}拉取方式：仅快进（分叉时中止）`, title: '仅当本地未分叉时更新，分叉时报错中止 (ff-only)', action: () => updatePullMode('ff-only') }
          ])}>{autoResolveConflict && pullMode !== 'manual-merge' && <span className="gw-auto-resolve-badge" aria-label="已开启自动解冲突" />}<ChevronDown size={14} /></button>
        </GitTooltip>
      </div>
      <div className="gw-sep" />
      <div className="gw-group gw-branch-tools">
        <GitTooltip title="合并分支" desc="选择本地或远端跟踪分支，合并到当前分支">
          <button className="gw-btn gw-btn-ghost" disabled={disabled || !status?.branch || status.detached || !!status.conflictKind} onClick={() => {
            if (!status) return
            const sources = new Map<string, string | undefined>()
            for (const branch of refs.localBranches) if (branch.name !== status.branch && !/^agentdeck\//i.test(branch.name)) sources.set(`refs/heads/${branch.name}`, branch.sha)
            for (const branch of refs.remoteBranches) if (!/^agentdeck\//i.test(branch.shortName)) sources.set(`refs/remotes/${branch.name}`, branch.sha)
            setMergeTarget({ status, sources })
          }}><GitMerge size={14} />合并</button>
        </GitTooltip>
        <GitTooltip title="新建分支" desc="基于当前提交创建一个新的本地分支">
          <button className="gw-btn gw-btn-ghost" disabled={disabled} onClick={() => commands.createBranch()}>+ 新建分支</button>
        </GitTooltip>
        <GitTooltip title="贮藏 (Stash)" desc="把当前未提交的改动临时存起来，切分支或拉代码后再恢复">
          <button className="gw-btn gw-btn-ghost" disabled={disabled} onClick={event => open(event, [
            { label: '保存贮藏…', title: '将当前工作区与暂存区改动保存到贮藏栈', action: () => commands.open('stash') }, { divider: true },
            { label: '应用最新贮藏', title: '将最近一条贮藏应用回工作区并保留记录', disabled: !refs.stashes.length, action: () => void commands.stash('apply', 'stash@{0}', refs.stashes[0]?.sha) },
            { label: '弹出最新贮藏', title: '将最近一条贮藏应用回工作区并删除该记录', disabled: !refs.stashes.length, action: () => void commands.stash('pop', 'stash@{0}', refs.stashes[0]?.sha) }
          ])}>贮藏 ▾</button>
        </GitTooltip>
      </div>
      <div className="gw-spacer" />
      <div className="gw-group gw-utility-tools">
        <GitTooltip title="凭据密码库" desc="使用系统加密管理各 Git 服务器的账号与访问令牌，拉取/推送免重复输入">
          <button className="gw-btn gw-btn-ghost" disabled={busy} onClick={() => setVaultOpen(true)}><KeyRound size={14} />凭据</button>
        </GitTooltip>
        <GitTooltip title="刷新仓库状态" desc="重新扫描工作区文件变更、分支列表与提交历史">
          <button className="gw-btn gw-btn-ghost" disabled={busy} onClick={refreshAll}><RefreshCw size={14} />刷新</button>
        </GitTooltip>
        <GitTooltip title="命令日志 (Output)" desc="查看提交、拉取、推送等显式 Git 命令执行记录与输出（后台状态刷新默认静默）">
          <button className="gw-btn gw-btn-ghost" aria-expanded={output} onClick={toggle}>
            {entries[0]?.ok === false && <span className="gw-dot-err" aria-label="最近命令失败" />}<Terminal size={14} />命令日志
          </button>
        </GitTooltip>
      </div>
    </header>
    {activeOp && <OperationProgressBar activeOp={activeOp} onOutput={() => setOutput(true)}
      onCancel={activeOp.opId ? () => void cancel(api, activeOp.opId!) : undefined} />}
    {status?.indexLock && <IndexLockBanner
      lock={status.indexLock}
      canClear={status.ownership === 'writable-main' && typeof api.clearStaleLock === 'function'}
      busy={busy}
      onClear={() => void handleClearStaleLock()}
      onRefresh={refreshAll}
    />}
    {failure && <ErrorBanner failure={failure} dismiss={dismiss} onOutput={() => setOutput(true)}
      onRefresh={busy ? undefined : refreshAll}
      onStashUntracked={disabled || !status || !!status.conflictKind ? undefined : () => commands.open('stash', undefined, { includeUntracked: true })}
      onAuthLogin={busy || !status || !(failure.authHost || status.remoteOrigin) || (failure.sync?.op !== 'fetch' && disabled) ? undefined : input => {
        setAuthPrompt({
          retry: input,
          host: failure.authHost || status.remoteOrigin || '',
          authHint: failure.authHint,
          authProviderHint: failure.authProviderHint,
          authError: failure.error
        })
      }} />}
    {status && <Protection status={status} />}
    <div className="gw-body">
      {showNavigation && <>
        <GitRepoSidebar width={sidebar.size} status={status} items={items} active={reviewing && !compareState && !multiRepoOpen ? review : undefined}
          reviewing={reviewVisible}
          onReview={selectReview}
          onRequestDismiss={(item, defaultCleanup = false) => setDismissTarget({ item, defaultCleanup })}
          onBatchCleaned={cleanedKeys => {
            if (cleanedKeys.includes(reviewId)) {
              setReviewId('')
              setReviewFile(undefined)
            }
            refreshRepos()
          }}
          onCompareWithCurrent={targetRef => openCompare(status?.branch || status?.headSha, targetRef)}
          actions={actions} commands={commands} refs={refs} />
        <div {...sidebar.splitter} />
      </>}
      <main className="gw-workspace">
        <div className="gw-modebar">
          <div className="gw-tabs">
            {tabs.map(([key, title, count, desc]) => <GitTooltip key={key} title={title} desc={desc}>
              <button className={`gw-tab${!multiRepoOpen && !compareState && mode === key ? ' active' : ''}`}
                aria-pressed={!multiRepoOpen && !compareState && mode === key}
                onClick={() => { invalidateStash(); setCompareState(null); setCompareFile(undefined); setMultiRepoOpen(false); setBlameTarget(null); setMode(key) }}>{title}{count !== undefined && <span className={`badge${key === 'integrations' && count > 0 ? ' has-pending' : ''}`}>{count}</span>}</button>
            </GitTooltip>)}
          </div>
          <GitTooltip title="对比分支或提交" desc="任意对比两个分支、标签或提交哈希之间的全部文件改动，并可让 Agent 一键总结">
            <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" aria-pressed={!!compareState && !multiRepoOpen}
              disabled={busy || !status || status.unborn}
              onClick={() => {
                if (compareState && !multiRepoOpen) { setCompareState(null); setCompareFile(undefined); return }
                openCompare()
              }}><GitCompareArrows size={14} />对比分支/提交</button>
          </GitTooltip>
          <span className="gw-spacer" />
          {checking && <span role="status" className="gw-faint gw-clip">正在检查仓库…</span>}
          {!checking && status && <code className="gw-head-id gw-clip" title={`${dir} · ${status.headSha}`}>{status.detached ? '分离 HEAD' : 'HEAD'} {status.headSha.slice(0, 8)}</code>}
        </div>
        {reviewError && !multiRepoOpen && <div className="gw-notice" role="alert">{reviewError}<button disabled={busy} onClick={() => void refresh()}>重试审查</button></div>}
        {multiRepoOpen ? <GitMultiRepoPane
          repos={overviewRepos}
          currentDir={dir}
          api={api}
          busy={busy}
          onSelectRepo={targetDir => { setMultiRepoOpen(false); onRepo(targetDir) }}
          onReviewRepo={targetDir => {
            if (sharedPathKey(targetDir) !== sharedPathKey(dir)) { onRepo(targetDir, 'integrations'); return }
            if (pending.length) selectReview(pending[0])
            else { setMultiRepoOpen(false); setCompareState(null); setBlameTarget(null); invalidateStash(); setReviewId(''); setMode('integrations') }
            queueRefresh('index')
          }}
          onAddRepo={addRepo}
          onClose={() => setMultiRepoOpen(false)}
          onReposUpdated={() => { refreshRepos(); void refresh() }}
        /> : status ? <>
          <ConflictBanner status={status} actions={actions} onPreview={workingTree}
            autoResolveConflict={autoResolveConflict} onToggleAutoResolve={pullMode === 'manual-merge' ? undefined : updateAutoResolve} />
          {!compareState && mode !== 'integrations' && <SmartGuideBar
            status={status}
            mode={mode}
            pendingIntegrationCount={pendingIntegrationCount}
            busy={busy}
            onGoWorkingTree={() => workingTree()}
            onGoIntegrations={() => { invalidateStash(); setCompareState(null); setCompareFile(undefined); setMultiRepoOpen(false); setBlameTarget(null); setMode('integrations') }}
            onPush={() => void sync('push')}
            onPull={() => void sync('pull')}
          />}
          <div className="gw-content">
            <section className="gw-upper" style={{ height: `${upper.size}%` }}>
              {compareState ? <GitComparePane
                status={status}
                refs={refs}
                actions={actions}
                initialBaseRef={compareState.baseRef}
                initialTargetRef={compareState.targetRef}
                initialMode={compareState.mode}
                onClose={() => { setCompareState(null); setCompareFile(undefined); setBlameTarget(null) }}
                onPreview={next => { invalidateStash(); setBlameTarget(null); setCompareFile(next) }}
                onOpenBlame={(filePath, refSha) => openBlame(filePath, refSha, refSha ? refSha.slice(0, 7) : undefined)}
              /> : <>
                {mode === 'log' && <LogGraphPane active={active} status={status} actions={actions} branches={refs.localBranches}
                  pathFilter={pathFilter} focusCommitSha={focusCommitSha}
                  onFileHistory={fileHistory}
                  onCompareRefs={(base, target) => openCompare(base, target)}
                  onOpenBlame={(filePath, refSha) => openBlame(filePath, refSha, refSha ? refSha.slice(0, 7) : undefined)}
                  onClearPathFilter={() => { invalidateStash(); setPathFilter(undefined) }}
                  reload={reload} onSelect={() => { invalidateStash(); setBlameTarget(null) }}
                  onPreview={next => { setBlameTarget(null); setLogFile(next) }} />}
                <div className="gw-working" hidden={mode !== 'working-tree'}>
                  <WorkingTreePane status={status} actions={actions} selected={working}
                    onFileHistory={fileHistory}
                    onOpenBlame={filePath => openBlame(filePath)}
                    onSelect={input => { invalidateStash(); setBlameTarget(null); setSelected(input) }} />
                </div>
                {reviewing && <IntegrationReviewPane key={review && `${reviewKey(review)}:${review.delivery?.snapshotSha ?? review.sourceSha}:${review.targetSha}`}
                  status={status} actions={actions} item={review} mainDirty={!!reviews?.mainDirty} file={file}
                  diffMode={deliveryDiffMode} onChangeDiffMode={setDeliveryDiffMode}
                  sidebarHidden={!showNavigation}
                  items={items} checking={checkingReviews || !!reviews?.summaryOnly} failed={!!reviewError} onReview={selectReview}
                  onRequestDismiss={(item, defaultCleanup = false) => setDismissTarget({ item, defaultCleanup })}
                  onCompare={item => openCompare(item.targetSha, item.delivery?.snapshotSha || item.sourceSha, 'two-dot')}
                  onSelect={path => { invalidateStash(); setBlameTarget(null); setReviewFile(path) }} onWorkingTree={workingTree} />}
              </>}
            </section>
            <div {...upper.splitter} />
            {blameTarget ? <GitBlameView
              api={api}
              dir={dir}
              file={blameTarget.file}
              refSha={blameTarget.refSha}
              refLabel={blameTarget.refLabel}
              onClose={() => setBlameTarget(null)}
              onJumpCommit={jumpToCommit}
              onFileHistory={fileHistory}
            /> : stashDiff ? <div className="gw-stash-preview-wrap">
              <div className="gw-stash-preview-bar" role="status">
                <span>正在预览贮藏差异</span>
                <div className="gw-spacer" />
                <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" onClick={() => invalidateStash()}><X size={13} />退出贮藏预览</button>
              </div>
              <GitDiffViewer data={stashDiff} />
            </div> : <Preview actions={actions} request={request} revision={status} onOpenBlame={openBlame} />}
          </div>
        </> : <div className="gw-empty" role="status">{error || '正在读取仓库…'} {error && <button onClick={() => void refresh()}>重试</button>}</div>}
      </main>
    </div>
    <GitOutputDrawer entries={entries} open={output} onToggle={toggle} onBackups={() => void openBackups()} />
    {authPrompt && <GitCredentialLoginDialog
      op={authPrompt.retry.op}
      initialHost={authPrompt.host}
      authHint={authPrompt.authHint}
      authProviderHint={authPrompt.authProviderHint}
      authError={authPrompt.authError}
      api={api}
      onClose={() => setAuthPrompt(null)}
      onRetryCredential={({ credential, saveOnSuccess }) => {
        const retry = authPrompt.retry
        setAuthPrompt(null)
        void sync(retry.op, retry, {
          ephemeralCredential: credential,
          saveCredentialOnSuccess: saveOnSuccess
        })
      }}
      onFallbackSystemAuth={options => {
        const retry = authPrompt.retry
        setAuthPrompt(null)
        void sync(retry.op, retry, {
          allowInteractiveAuth: true,
          ...(options?.resetSystemCredential ? { resetSystemCredential: true } : {}),
          ...(options?.authProviderHint ? { authProviderHint: options.authProviderHint } : {})
        })
      }}
    />}
    {vaultOpen && <GitCredentialVaultDialog defaultHost={status?.remoteOrigin || ''} currentDir={dir} api={api} onClose={() => setVaultOpen(false)} />}
    {dismissTarget && <GitDismissDialog
      item={dismissTarget.item}
      status={status}
      defaultCleanup={dismissTarget.defaultCleanup}
      onClose={() => setDismissTarget(null)}
      onConfirm={cleanup => void handleDismissConfirm(cleanup)}
    />}
    {menu}{commands.dialog}
    {mergeTarget && <GitInputDialog kind="merge" destination={mergeTarget.status.branch} sources={[...mergeTarget.sources.keys()]} onClose={() => setMergeTarget(undefined)} onSubmit={({ name: source, message }) => {
      setMergeTarget(undefined)
      const refKind = source.startsWith('refs/heads/') ? 'local' : 'remote'
      const name = source.replace(/^refs\/(heads|remotes)\//, '')
      const target = mergeTarget.status
      void run(() => api.branchOp({ dir: target.dir, ...expectedRevision(target), op: 'merge', name, refKind, expectedSourceSha: mergeTarget.sources.get(source), noFf: message === 'no-ff', ffOnly: !message }), { label: `正在合并分支 ${name}…`, expectedStatus: target })
    }} />}
  </div>
}
