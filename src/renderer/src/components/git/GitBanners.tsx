import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, CircleX, Clock, KeyRound, LoaderCircle, Lock, X } from 'lucide-react'
import type { GitAuthFailureHint, GitIndexLockInfo, GitOpenTarget, GitOpProgress, GitSyncInput, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { copyGitText, summarizeGitMessage } from './gitFileActions'
import type { GitErrorNotice } from './useGitFeedback'

const WRITE_FORCE_CANCEL_STALL_SECONDS = 60

export interface ActiveOperation {
  label: string
  opId?: string
  startedAt: number
  progress?: GitOpProgress
  lastProgressAt: number
}

export function OperationProgressBar({ activeOp, onCancel, onOutput }: {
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

export function formatLockAgeLabel(ageMs: number): string {
  const sec = Math.max(0, Math.round(ageMs / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  if (min < 60) return rem > 0 ? `${min} 分 ${rem} 秒` : `${min} 分钟`
  const hrs = Math.floor(min / 60)
  return `超过 ${hrs} 小时`
}

export function IndexLockBanner({ lock, canClear, busy, onClear, onRefresh }: {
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

export function ErrorBanner({ failure, dismiss, onOutput, onAuthLogin, onRefresh, onStashUntracked }: {
  failure: GitErrorNotice
  dismiss: () => void
  onOutput?: () => void
  onAuthLogin?: (input: GitSyncInput) => void
  onRefresh?: () => void
  onStashUntracked?: () => void
}) {
  const { operation, code, error, sync, interruptedWrite, staleLockDetected, overwriteKind, interruptedPullDiagnosis, proxyDiagnosis } = failure
  const auth = code === 'auth-required'
  const PillIcon = interruptedWrite ? AlertTriangle : staleLockDetected ? Lock : code === 'timeout' ? Clock : CircleX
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
      <span className="gw-error-pill"><PillIcon size={13} aria-hidden="true" />{interruptedWrite ? `${operation}写入中断` : staleLockDetected ? `${operation}遇死锁` : code === 'timeout' ? `${operation}超时` : `${operation}失败`}</span>
      <span className="gw-error-banner-summary" title={summary}>{summary}</span>
      <div className="gw-error-banner-acts">
        {isUntrackedOverwrite && onStashUntracked && <button type="button" className="gw-btn gw-btn-sm gw-btn-primary" onClick={onStashUntracked}>贮藏全部（含未跟踪）</button>}
        {(interruptedWrite || staleLockDetected) && onRefresh && <button type="button" className="gw-btn gw-btn-sm gw-btn-primary" onClick={onRefresh}>刷新检查状态</button>}
        {canExpand && <button type="button" className="gw-btn gw-btn-sm" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
          {expanded ? <><ChevronDown size={13} /> 收起详情</> : <><ChevronRight size={13} /> 展开详情 ({lines.length} 行)</>}
        </button>}
        {auth && sync && <button type="button" className="gw-btn gw-btn-sm gw-btn-primary" disabled={!onAuthLogin} onClick={() => onAuthLogin?.(sync)}><KeyRound size={13} aria-hidden="true" />凭据登录</button>}
        <button type="button" className="gw-btn gw-btn-sm" onClick={() => void copyGitText(`${code}\n${error}`, '报错')}>复制报错</button>
        {onOutput && <button type="button" className="gw-btn gw-btn-sm" onClick={onOutput}>命令日志</button>}
        <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="关闭错误" onClick={dismiss}><X size={14} aria-hidden="true" /></button>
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

export function SmartGuideBar({ status, mode, pendingIntegrationCount, busy, onGoWorkingTree, onGoIntegrations, onPush, onPull }: {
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

  const where = mode === 'working-tree' ? '在右侧' : '到工作区'
  if (stagedCount > 0) {
    headline = `已暂存 ${stagedCount} 个文件准备提交`
    detail = pendingCount > 0
      ? `另有 ${pendingCount} 个未暂存改动；${where}写说明（或点「AI 起草」）即可提交已暂存文件。`
      : `${where}填写提交说明（或点「AI 起草」）后点击提交即可。`
    if (mode !== 'working-tree') primaryAction = { label: '去工作区提交', onClick: onGoWorkingTree }
  } else if (pendingCount > 0) {
    headline = `当前有 ${pendingCount} 个文件改动未提交${status.ahead > 0 ? `（另有 ${status.ahead} 个本地提交待推送）` : ''}`
    detail = `无需手动暂存：${where}写说明可直接一键提交全部；只想提交部分请先点文件旁「+」。`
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
