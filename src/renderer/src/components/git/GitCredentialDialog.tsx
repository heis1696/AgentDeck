import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { AlertTriangle, CheckCircle2, ExternalLink, Eye, EyeOff, Info, KeyRound, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react'
import {
  buildGitPatCreateUrl,
  defaultGitPatUsername,
  detectGitCredentialProvider,
  looksLikeGitPat,
  normalizeGitCredentialHost,
  type GitAuthFailureHint,
  type GitCredentialEntry,
  type GitCredentialMode,
  type GitCredentialProvider,
  type GitSyncEphemeralCredential,
  type GitSyncInput,
  type GitUiBridge
} from '../../../../shared/git-ui'
import { bridge } from '../../api'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { ui } from '../../ui/interaction-center'

const OP_LABELS: Record<GitSyncInput['op'], string> = {
  fetch: '获取',
  pull: '拉取',
  push: '推送'
}

const PROVIDER_OPTIONS: ReadonlyArray<{ value: GitCredentialProvider; label: string; shortLabel: string }> = [
  { value: 'gitlab', label: 'GitLab（含自建）', shortLabel: 'GitLab' },
  { value: 'github', label: 'GitHub', shortLabel: 'GitHub' },
  { value: 'gitea', label: 'Gitea / Forgejo', shortLabel: 'Gitea / Forgejo' },
  { value: 'gitee', label: 'Gitee', shortLabel: 'Gitee' },
  { value: 'bitbucket', label: 'Bitbucket', shortLabel: 'Bitbucket' },
  { value: 'azure', label: 'Azure DevOps', shortLabel: 'Azure DevOps' },
  { value: 'generic', label: '其他通用 Git', shortLabel: '通用 Git' }
]

interface DiagnosticBanner {
  tone: 'warn' | 'info'
  title: string
  detail: string
}

function getDiagnosticBanner(authHint?: GitAuthFailureHint): DiagnosticBanner | null {
  switch (authHint) {
    case 'two-factor-required':
      return {
        tone: 'warn',
        title: '检测到远端已开启双重验证（2FA）或禁用密码登录',
        detail: '请使用「访问令牌 (PAT)」或「浏览器 / 系统登录」，不要填写账号登录密码（若已填写令牌，请确认未过期且权限完整）。'
      }
    case 'gcm-oauth-unconfigured':
      return {
        tone: 'warn',
        title: '该企业自建服务器未配置系统 GCM OAuth 应用',
        detail: '已切换至「访问令牌 (PAT)」，点击下方按钮前往平台生成令牌并加密保存即可（完整支持 2FA）。'
      }
    case 'token-scope':
      return {
        tone: 'warn',
        title: '访问令牌已过期或权限不足',
        detail: '请重新生成令牌（GitLab 需勾选 read_repository 与 write_repository）。'
      }
    case 'gcm-unavailable':
      return {
        tone: 'warn',
        title: '本机未检测到可用系统凭据管理器（GCM）',
        detail: '请使用「访问令牌 (PAT)」完成登录。'
      }
    case 'interactive-cancelled':
      return {
        tone: 'info',
        title: '上次浏览器 / 系统登录已取消',
        detail: '可重新发起浏览器 / 系统登录，或改用访问令牌 (PAT)。'
      }
    default:
      return null
  }
}

function pickDefaultLoginTab(
  authHint: GitAuthFailureHint | undefined,
  matchedMode: GitCredentialMode | undefined,
  provider: GitCredentialProvider
): GitCredentialMode {
  if (
    authHint === 'gcm-oauth-unconfigured'
    || authHint === 'gcm-unavailable'
    || authHint === 'token-scope'
    || authHint === 'two-factor-required'
  ) {
    return 'pat'
  }
  if (matchedMode === 'system') return 'system'
  if (matchedMode === 'pat' || provider === 'gitlab' || provider === 'github') return 'pat'
  if (matchedMode === 'password') return 'password'
  return 'pat'
}

function openExternalUrl(url: string, onOpenExternal?: (url: string) => void) {
  if (onOpenExternal) {
    onOpenExternal(url)
    return
  }
  const hostBridge = (typeof window !== 'undefined'
    ? (window as unknown as { agentdeck?: { openPath?: (target: string) => unknown } }).agentdeck
    : undefined)
  const openFn = bridge?.openPath ?? hostBridge?.openPath
  if (typeof openFn === 'function') {
    Promise.resolve(openFn(url)).catch(() => {})
    return
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}

function renderPatGuideCopy(provider: GitCredentialProvider): ReactNode {
  switch (provider) {
    case 'gitlab':
      return <><strong>GitLab 2FA 推荐做法：</strong>创建 Personal Access Token 并勾选 <code>read_repository</code>、<code>write_repository</code>（旧版自建 GitLab 可在头像 → Preferences → Access Tokens 创建；用户名留空默认 <code>oauth2</code>）。</>
    case 'github':
      return <><strong>GitHub 2FA 推荐做法：</strong>创建 Fine-grained 或 Classic PAT 并勾选 <code>repo</code> 权限（用户名留空自动填 <code>x-access-token</code>）。</>
    case 'gitea':
      return <><strong>Gitea / Forgejo 2FA：</strong>在应用设置中生成访问令牌并勾选仓库读写权限（用户名留空默认 <code>token</code>）。</>
    case 'gitee':
      return <><strong>Gitee 2FA：</strong>生成私人令牌并勾选 <code>projects</code> 权限，用户名请填写你的 Gitee 账号或邮箱。</>
    case 'bitbucket':
      return <><strong>Bitbucket 2FA：</strong>请创建 App Password 并填写你的 Bitbucket 用户名。</>
    case 'azure':
      return <><strong>Azure DevOps：</strong>请生成 Code (Read &amp; write) 权限的 PAT（用户名留空默认 <code>azure</code>）。</>
    default:
      return <>请前往你的 Git 服务器个人设置中生成 Personal Access Token（个人访问令牌），用户名留空默认 <code>oauth2</code>。</>
  }
}

function AuthModeTabs({
  value,
  onChange,
  disabled,
  patTag
}: {
  value: GitCredentialMode
  onChange: (mode: GitCredentialMode) => void
  disabled?: boolean
  patTag: string
}) {
  return (
    <div className="gw-auth-tabs" role="tablist" aria-label="选择认证方式">
      <button
        type="button"
        role="tab"
        aria-selected={value === 'pat'}
        className={`gw-auth-tab${value === 'pat' ? ' active' : ''}`}
        disabled={disabled}
        onClick={() => onChange('pat')}
      >
        访问令牌 <span className="gw-auth-tab-tag">{patTag}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={value === 'system'}
        className={`gw-auth-tab${value === 'system' ? ' active' : ''}`}
        disabled={disabled}
        onClick={() => onChange('system')}
      >
        浏览器 / 系统登录
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={value === 'password'}
        className={`gw-auth-tab${value === 'password' ? ' active' : ''}`}
        disabled={disabled}
        onClick={() => onChange('password')}
      >
        账号密码
      </button>
    </div>
  )
}

function HostProviderRow({
  host,
  onHostChange,
  hostLabel,
  hostAriaLabel,
  hostPlaceholder,
  hostHint,
  provider,
  onProviderChange,
  disabled
}: {
  host: string
  onHostChange: (value: string) => void
  hostLabel: string
  hostAriaLabel: string
  hostPlaceholder: string
  hostHint?: string
  provider: GitCredentialProvider
  onProviderChange: (provider: GitCredentialProvider) => void
  disabled?: boolean
}) {
  return (
    <div className="gw-host-row">
      <label className="field">
        <span>{hostLabel}</span>
        <input
          className="gw-input gw-input-mono"
          type="text"
          aria-label={hostAriaLabel}
          placeholder={hostPlaceholder}
          value={host}
          disabled={disabled}
          onChange={event => onHostChange(event.target.value)}
          required
        />
        {hostHint && <span className="hint">{hostHint}</span>}
      </label>
      <label className="field">
        <span>平台类型</span>
        <select
          className="gw-select"
          aria-label="平台类型"
          value={provider}
          disabled={disabled}
          onChange={event => onProviderChange(event.target.value as GitCredentialProvider)}
        >
          {PROVIDER_OPTIONS.map(option => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </label>
    </div>
  )
}

function PatGuideCard({
  provider,
  createUrl,
  buttonLabel,
  onOpenExternal
}: {
  provider: GitCredentialProvider
  createUrl: string | null
  buttonLabel: string
  onOpenExternal?: (url: string) => void
}) {
  return (
    <div className="gw-pat-guide">
      <div className="gw-pat-guide-text">{renderPatGuideCopy(provider)}</div>
      {createUrl && (
        <button
          type="button"
          className="gw-btn gw-btn-sm"
          onClick={() => openExternalUrl(createUrl, onOpenExternal)}
        >
          {buttonLabel} <ExternalLink size={12} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

function SecretInput({
  value,
  onChange,
  show,
  onToggleShow,
  ariaLabel,
  placeholder,
  mono,
  disabled
}: {
  value: string
  onChange: (value: string) => void
  show: boolean
  onToggleShow: () => void
  ariaLabel: string
  placeholder: string
  mono?: boolean
  disabled?: boolean
}) {
  return (
    <div className="gw-secret-wrap">
      <input
        className={`gw-input${mono ? ' gw-input-mono' : ''}`}
        type={show ? 'text' : 'password'}
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        onChange={event => onChange(event.target.value)}
        required
      />
      <button
        type="button"
        className="gw-btn gw-btn-sm gw-btn-ghost"
        aria-label={show ? `隐藏${ariaLabel}` : `显示${ariaLabel}`}
        disabled={disabled}
        onClick={onToggleShow}
      >
        {show ? <EyeOff size={14} /> : <Eye size={14} />}
      </button>
    </div>
  )
}

function formatEntrySubtitle(entry: GitCredentialEntry): string {
  const providerMeta = entry.provider && entry.provider !== 'generic'
    ? PROVIDER_OPTIONS.find(option => option.value === entry.provider)
    : undefined
  const prefix = providerMeta ? `平台：${providerMeta.shortLabel} · ` : ''
  if (entry.mode === 'pat') {
    const account = entry.username || defaultGitPatUsername(entry.provider ?? 'generic') || 'oauth2'
    return `${prefix}账号：${account} · 访问令牌已加密保存`
  }
  if (entry.mode === 'system') {
    return `${prefix}${entry.username ? `账号：${entry.username} · ` : ''}由系统 GCM / 浏览器 2FA 托管（不覆盖系统凭据）`
  }
  return `${prefix}账号：${entry.username} · 密码已加密保存`
}

export interface GitCredentialLoginDialogProps {
  op: GitSyncInput['op']
  initialHost: string
  authHint?: GitAuthFailureHint
  authProviderHint?: GitCredentialProvider
  authError?: string
  api: GitUiBridge
  onClose: () => void
  onRetryCredential?: (payload: { credential: GitSyncEphemeralCredential; saveOnSuccess: boolean }) => void
  onRetrySaved?: () => void
  onRetryEphemeral?: (credential: GitSyncEphemeralCredential) => void
  onFallbackSystemAuth: (options?: { resetSystemCredential?: boolean; authProviderHint?: GitCredentialProvider }) => void
  onOpenExternal?: (url: string) => void
}

/** 认证失败直弹登录窗：支持 PAT 2FA、浏览器/系统 GCM 登录与账号密码三模式，严格先验再存 */
export function GitCredentialLoginDialog({
  op,
  initialHost,
  authHint,
  authProviderHint,
  authError,
  api,
  onClose,
  onRetryCredential,
  onRetrySaved,
  onRetryEphemeral,
  onFallbackSystemAuth,
  onOpenExternal
}: GitCredentialLoginDialogProps) {
  const titleId = useId()
  const initialProvider = authProviderHint ?? detectGitCredentialProvider(initialHost, authError)
  const [host, setHost] = useState(initialHost)
  const [provider, setProvider] = useState<GitCredentialProvider>(initialProvider)
  const [activeTab, setActiveTab] = useState<GitCredentialMode>(() => pickDefaultLoginTab(authHint, undefined, initialProvider))
  const [username, setUsername] = useState('')
  const [patSecret, setPatSecret] = useState('')
  const [passwordSecret, setPasswordSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [remember, setRemember] = useState(typeof api.credentialSave === 'function')
  const [encryptionAvailable, setEncryptionAvailable] = useState(typeof api.credentialSave === 'function')
  const [systemHelperAvailable, setSystemHelperAvailable] = useState<boolean | undefined>(undefined)
  const [systemHelperName, setSystemHelperName] = useState<string | undefined>(undefined)
  const [resetSystemCredential, setResetSystemCredential] = useState(false)
  const [hadSavedEntry, setHadSavedEntry] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const userPickedTabRef = useRef(false)
  const userPickedProviderRef = useRef(Boolean(authProviderHint))
  const userToggledRememberRef = useRef(false)

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open: true,
    onClose: () => { if (!submitting) onClose() },
    kind: 'modal',
    name: 'git-cred-login',
    trap: true
  })

  const normalizedHost = useMemo(() => normalizeGitCredentialHost(host), [host])
  const patCreateUrl = useMemo(() => buildGitPatCreateUrl(normalizedHost || host, provider), [normalizedHost, host, provider])
  const defaultPatUser = useMemo(() => defaultGitPatUsername(provider), [provider])
  const opLabel = OP_LABELS[op]
  const diagnostic = useMemo(() => getDiagnosticBanner(authHint), [authHint])

  useEffect(() => {
    let valid = true
    if (typeof api.credentialList !== 'function') {
      setEncryptionAvailable(false)
      if (!userToggledRememberRef.current) setRemember(false)
      return
    }
    void api.credentialList().then(result => {
      if (!valid || !result.ok) return
      const canSave = result.data.encryptionAvailable && typeof api.credentialSave === 'function'
      setEncryptionAvailable(canSave)
      if (!userToggledRememberRef.current) setRemember(canSave)
      setSystemHelperAvailable(result.data.systemHelperAvailable)
      setSystemHelperName(result.data.systemHelperName)

      const target = normalizeGitCredentialHost(initialHost)
      const matched = target ? result.data.entries.find(entry => entry.host === target) : undefined
      setHadSavedEntry(!!matched)
      if (matched?.username) {
        setUsername(previous => previous || matched.username)
      }
      const resolvedProvider = authProviderHint ?? matched?.provider ?? detectGitCredentialProvider(initialHost, authError)
      if (!userPickedProviderRef.current) {
        setProvider(resolvedProvider)
      }
      if (!userPickedTabRef.current) {
        setActiveTab(pickDefaultLoginTab(authHint, matched?.mode, resolvedProvider))
      }
    }).catch(() => {})
    return () => { valid = false }
  }, [api, initialHost, authHint, authProviderHint, authError])

  function selectTab(next: GitCredentialMode) {
    userPickedTabRef.current = true
    setActiveTab(next)
    setError('')
  }

  function handleHostChange(nextHost: string) {
    setHost(nextHost)
    if (!userPickedProviderRef.current) {
      setProvider(detectGitCredentialProvider(nextHost, authError))
    }
  }

  function handleProviderChange(nextProvider: GitCredentialProvider) {
    userPickedProviderRef.current = true
    setProvider(nextProvider)
    setError('')
  }

  function clearSecrets() {
    setPatSecret('')
    setPasswordSecret('')
  }

  async function deliverCredential(credential: GitSyncEphemeralCredential, saveOnSuccess: boolean) {
    if (onRetryCredential) {
      clearSecrets()
      onRetryCredential({ credential, saveOnSuccess })
      return
    }
    if (saveOnSuccess && typeof api.credentialSave === 'function' && normalizedHost) {
      const saved = await api.credentialSave({
        host: normalizedHost,
        username: credential.username,
        secret: credential.secret,
        mode: credential.mode,
        provider: credential.provider
      })
      if (!saved.ok) {
        setError(saved.error)
        setSubmitting(false)
        return
      }
      clearSecrets()
      ui.toast.success(`已加密保存 ${normalizedHost} 的凭据`)
      onRetrySaved?.()
      return
    }
    clearSecrets()
    onRetryEphemeral?.(credential)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return
    const targetHost = normalizedHost
    if (!targetHost) {
      setError('请输入合法的 http:// 或 https:// 远端服务器地址')
      return
    }

    if (activeTab === 'system') {
      setError('')
      clearSecrets()
      onFallbackSystemAuth({ resetSystemCredential, authProviderHint: provider })
      return
    }

    if (activeTab === 'pat') {
      const effectiveUser = username.trim() || defaultPatUser
      if (!effectiveUser) {
        setError('当前平台要求填写账号或邮箱')
        return
      }
      if (!patSecret) {
        setError('请输入个人访问令牌 (PAT)')
        return
      }
      setError('')
      setSubmitting(true)
      try {
        await deliverCredential(
          { username: effectiveUser, secret: patSecret, mode: 'pat', provider },
          remember && encryptionAvailable
        )
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason))
        setSubmitting(false)
      }
      return
    }

    const user = username.trim()
    if (!user) {
      setError('请输入用户名')
      return
    }
    if (!passwordSecret) {
      setError('请输入密码')
      return
    }
    setError('')
    setSubmitting(true)
    try {
      await deliverCredential(
        { username: user, secret: passwordSecret, mode: 'password', provider },
        remember && encryptionAvailable
      )
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setSubmitting(false)
    }
  }

  const headPillClass = activeTab === 'system'
    ? 'gw-pill gw-pill-run'
    : encryptionAvailable
      ? 'gw-pill gw-pill-ok'
      : 'gw-pill gw-pill-warn'
  const headPillText = activeTab === 'system'
    ? '系统 2FA 托管'
    : encryptionAvailable
      ? '系统加密'
      : '仅本次有效'

  const submitDisabled = submitting
    || !normalizedHost
    || (activeTab === 'pat' && (!patSecret || (!defaultPatUser && !username.trim())))
    || (activeTab === 'password' && (!passwordSecret || !username.trim()))

  const submitLabel = submitting
    ? '正在提交认证…'
    : activeTab === 'system'
      ? `启动浏览器 / 系统登录并继续${opLabel}`
      : activeTab === 'pat'
        ? `使用令牌登录并继续${opLabel}`
        : `登录并继续${opLabel}`

  return (
    <div className="overlay" ref={layerRef} onClick={event => { if (event.target === event.currentTarget && !submitting) onClose() }}>
      <div className="dialog gw-modal gw-cred-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="gw-modal-head">
          <KeyRound size={16} aria-hidden="true" />
          <h2 id={titleId}>远端仓库认证登录</h2>
          <span className={headPillClass}>{headPillText}</span>
        </div>
        <form className="gw-modal-form" onSubmit={event => void submit(event)}>
          <div className="gw-modal-body">
            <p className="gw-dim gw-modal-desc">
              {hadSavedEntry
                ? `已保存的凭据在执行「${opLabel}」时认证失败；仅在验证通过后才会更新密码库，避免错误凭据阻断后续登录。`
                : `执行「${opLabel}」需要远端服务器身份凭据；仅在认证验证通过后才会保存，避免错误凭据阻断后续登录。`}
            </p>

            {diagnostic && (
              <div className={`gw-auth-callout gw-auth-callout-${diagnostic.tone}`} role="status">
                {diagnostic.tone === 'warn'
                  ? <AlertTriangle size={15} aria-hidden="true" />
                  : <Info size={15} aria-hidden="true" />}
                <div className="gw-auth-callout-body">
                  <span className="gw-auth-callout-title">{diagnostic.title}</span>
                  <span className="gw-auth-callout-sub">{diagnostic.detail}</span>
                </div>
              </div>
            )}

            <AuthModeTabs value={activeTab} onChange={selectTab} disabled={submitting} patTag="2FA 推荐" />

            <HostProviderRow
              host={host}
              onHostChange={handleHostChange}
              hostLabel="远端服务器地址 *"
              hostAriaLabel="远端服务器地址"
              hostPlaceholder="例如：https://gitlab.company.com"
              hostHint={normalizedHost && normalizedHost !== host.trim() ? `将归档到服务器：${normalizedHost}` : undefined}
              provider={provider}
              onProviderChange={handleProviderChange}
              disabled={submitting}
            />

            {activeTab === 'pat' && (
              <div className="gw-tab-panel">
                <PatGuideCard
                  provider={provider}
                  createUrl={patCreateUrl}
                  buttonLabel="去平台生成令牌"
                  onOpenExternal={onOpenExternal}
                />
                <label className="field">
                  <span className="gw-field-head">
                    <span>个人访问令牌 (PAT) *</span>
                    <span className="hint">以 glpat- / ghp_ 等开头</span>
                  </span>
                  <SecretInput
                    value={patSecret}
                    onChange={setPatSecret}
                    show={showSecret}
                    onToggleShow={() => setShowSecret(v => !v)}
                    ariaLabel="个人访问令牌"
                    placeholder="粘贴 Personal Access Token"
                    mono
                    disabled={submitting}
                  />
                </label>
                <label className="field">
                  <span className="gw-field-head">
                    <span>{defaultPatUser ? '用户名（可选）' : '用户名 *'}</span>
                    <span className="hint">
                      {defaultPatUser ? `可选 · 留空自动使用 ${defaultPatUser}` : '该平台要求填写账号或邮箱'}
                    </span>
                  </span>
                  <input
                    className="gw-input"
                    type="text"
                    aria-label="用户名"
                    placeholder={defaultPatUser ? `留空自动填 ${defaultPatUser}，或填你的用户名` : '输入账号或邮箱'}
                    value={username}
                    disabled={submitting}
                    onChange={event => setUsername(event.target.value)}
                    required={!defaultPatUser}
                  />
                </label>
                <label className="row-field">
                  <input
                    type="checkbox"
                    checked={remember}
                    disabled={submitting || !encryptionAvailable}
                    onChange={event => {
                      userToggledRememberRef.current = true
                      setRemember(event.target.checked)
                    }}
                  />
                  <span>
                    {encryptionAvailable
                      ? '验证通过后再加密记住到 AgentDeck 密码库（失败不保存，下次免密）'
                      : '当前系统不支持磁盘加密，本次凭据仅用于当前同步，不会落盘'}
                  </span>
                </label>
              </div>
            )}

            {activeTab === 'system' && (
              <div className="gw-tab-panel">
                <div className="gw-sys-card">
                  <div className="gw-sys-status">
                    {systemHelperAvailable === false ? (
                      <>
                        <span className="gw-pill gw-pill-warn">
                          <AlertTriangle size={12} aria-hidden="true" /> 未检测到系统凭据管理器（GCM）
                        </span>
                        <button
                          type="button"
                          className="gw-btn gw-btn-sm"
                          onClick={() => selectTab('pat')}
                        >
                          切回访问令牌 (PAT)
                        </button>
                      </>
                    ) : systemHelperAvailable === true ? (
                      <span className="gw-pill gw-pill-ok">
                        <CheckCircle2 size={12} aria-hidden="true" /> 已检测到系统凭据助手：{systemHelperName || 'GCM'}
                      </span>
                    ) : (
                      <span className="gw-pill gw-pill-accent">
                        将尝试唤醒系统凭据管理器 (GCM)
                      </span>
                    )}
                  </div>
                  <ul className="gw-sys-list">
                    <li>将唤醒系统 Git Credential Manager 打开浏览器或系统窗口完成 <strong>2FA / SSO / OAuth</strong> 认证。</li>
                    <li>登录成功后自动将该服务器设为「系统托管」，并清理密码库中冲突的旧密码，避免下次被覆盖。</li>
                    <li>若企业自建服务器未配置 GCM OAuth 导致无法走浏览器登录，可直接切回「访问令牌 (PAT)」。</li>
                  </ul>
                </div>
                <label className="row-field">
                  <input
                    type="checkbox"
                    checked={resetSystemCredential}
                    disabled={submitting}
                    onChange={event => setResetSystemCredential(event.target.checked)}
                  />
                  <span>先清除系统旧凭据缓存再重新登录（切换账号、2FA 变更或旧令牌失效时勾选）</span>
                </label>
              </div>
            )}

            {activeTab === 'password' && (
              <div className="gw-tab-panel">
                <div className="gw-auth-callout gw-auth-callout-info">
                  <Info size={15} aria-hidden="true" />
                  <div className="gw-auth-callout-body">
                    <span className="gw-auth-callout-sub">
                      仅适用于未开 2FA 的普通内网 HTTP Git 仓库；若账号已开启双重验证，请切换到「访问令牌」或「浏览器 / 系统登录」。
                    </span>
                  </div>
                </div>
                <label className="field">
                  <span>用户名 *</span>
                  <input
                    className="gw-input"
                    type="text"
                    aria-label="用户名"
                    placeholder="输入 Git 账号或邮箱"
                    value={username}
                    disabled={submitting}
                    onChange={event => setUsername(event.target.value)}
                    required
                  />
                </label>
                <label className="field">
                  <span>登录密码 *</span>
                  <SecretInput
                    value={passwordSecret}
                    onChange={setPasswordSecret}
                    show={showSecret}
                    onToggleShow={() => setShowSecret(v => !v)}
                    ariaLabel="密码"
                    placeholder="输入密码"
                    disabled={submitting}
                  />
                  {looksLikeGitPat(passwordSecret) && (
                    <span className="hint">
                      检测到访问令牌格式，建议{' '}
                      <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" onClick={() => selectTab('pat')}>
                        切换至「访问令牌 (PAT)」
                      </button>
                    </span>
                  )}
                </label>
                <label className="row-field">
                  <input
                    type="checkbox"
                    checked={remember}
                    disabled={submitting || !encryptionAvailable}
                    onChange={event => {
                      userToggledRememberRef.current = true
                      setRemember(event.target.checked)
                    }}
                  />
                  <span>
                    {encryptionAvailable
                      ? '验证通过后再加密记住到 AgentDeck 密码库（失败不保存）'
                      : '当前系统不支持磁盘加密，本次凭据仅用于当前同步，不会落盘'}
                  </span>
                </label>
              </div>
            )}

            {error && <div className="gw-inline-err" role="alert">{error}</div>}
          </div>
          <div className="gw-modal-foot">
            <button
              type="button"
              className="gw-btn"
              disabled={submitting}
              onClick={() => { clearSecrets(); onClose() }}
            >
              取消
            </button>
            <button type="submit" className="gw-btn gw-btn-primary" disabled={submitDisabled}>
              {submitLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export interface GitCredentialVaultDialogProps {
  defaultHost?: string
  currentDir?: string
  api: GitUiBridge
  onClose: () => void
  onOpenExternal?: (url: string) => void
}

/** Git 凭据密码库管理弹窗：查看、新增/更新 PAT / 系统 2FA 托管 / 密码三态凭据或删除 */
export function GitCredentialVaultDialog({
  defaultHost = '',
  currentDir,
  api,
  onClose,
  onOpenExternal
}: GitCredentialVaultDialogProps) {
  const titleId = useId()
  const initialProvider = detectGitCredentialProvider(defaultHost)
  const [entries, setEntries] = useState<GitCredentialEntry[]>([])
  const [encryptionAvailable, setEncryptionAvailable] = useState(false)
  const [systemHelperAvailable, setSystemHelperAvailable] = useState<boolean | undefined>(undefined)
  const [systemHelperName, setSystemHelperName] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [vaultTab, setVaultTab] = useState<GitCredentialMode>('pat')
  const [host, setHost] = useState(defaultHost)
  const [provider, setProvider] = useState<GitCredentialProvider>(initialProvider)
  const [username, setUsername] = useState('')
  const [patSecret, setPatSecret] = useState('')
  const [passwordSecret, setPasswordSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [resetExisting, setResetExisting] = useState(true)
  const [systemOpId, setSystemOpId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [fallbackNotice, setFallbackNotice] = useState('')

  const userPickedProviderRef = useRef(false)

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open: true,
    onClose: () => { if (!busy) onClose() },
    kind: 'modal',
    name: 'git-cred-vault',
    trap: true
  })

  const normalizedHost = useMemo(() => normalizeGitCredentialHost(host), [host])
  const patCreateUrl = useMemo(() => buildGitPatCreateUrl(normalizedHost || host, provider), [normalizedHost, host, provider])
  const defaultPatUser = useMemo(() => defaultGitPatUsername(provider), [provider])

  async function reload() {
    if (typeof api.credentialList !== 'function') {
      setLoading(false)
      setError('当前客户端版本暂不支持内置密码库')
      return
    }
    setLoading(true)
    try {
      const result = await api.credentialList()
      if (result.ok) {
        setEntries(result.data.entries)
        setEncryptionAvailable(result.data.encryptionAvailable)
        setSystemHelperAvailable(result.data.systemHelperAvailable)
        setSystemHelperName(result.data.systemHelperName)
        setError('')
      } else {
        setError(result.error)
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void reload() }, [api])

  function selectVaultTab(next: GitCredentialMode) {
    setVaultTab(next)
    setError('')
    if (next !== 'pat') setFallbackNotice('')
  }

  function handleHostChange(nextHost: string) {
    setHost(nextHost)
    if (!userPickedProviderRef.current) {
      setProvider(detectGitCredentialProvider(nextHost))
    }
  }

  function handleProviderChange(nextProvider: GitCredentialProvider) {
    userPickedProviderRef.current = true
    setProvider(nextProvider)
    setError('')
  }

  function clearSecrets() {
    setPatSecret('')
    setPasswordSecret('')
  }

  async function runSystemLogin(targetHost: string, targetProvider: GitCredentialProvider, resetCache: boolean) {
    if (busy) return
    if (typeof api.credentialSystemLogin !== 'function') {
      setError('当前客户端版本暂不支持系统凭据 2FA 登录，请使用「访问令牌 (PAT)」')
      return
    }
    const opId = crypto.randomUUID()
    setBusy(true)
    setSystemOpId(opId)
    setError('')
    setFallbackNotice('')
    try {
      const result = await api.credentialSystemLogin({
        host: targetHost,
        ...(currentDir ? { dir: currentDir } : {}),
        provider: targetProvider,
        resetExisting: resetCache,
        opId
      })
      if (!result.ok) {
        if (result.code === 'cancelled' || result.cancelled) {
          setFallbackNotice('已取消浏览器 / 系统登录，可重新发起或改用「访问令牌 (PAT)」。')
          return
        }
        if (result.authHint === 'gcm-oauth-unconfigured') {
          setVaultTab('pat')
          setFallbackNotice('该企业自建服务器未配置系统 GCM OAuth 应用 — 已自动切换至「访问令牌 (PAT)」，请点击「去生成令牌 ↗」生成令牌并加密保存。')
          return
        }
        if (result.authHint === 'gcm-unavailable') {
          setVaultTab('pat')
          setFallbackNotice('本机未检测到可用系统凭据管理器（GCM） — 已自动切换至「访问令牌 (PAT)」。')
          return
        }
        setError(result.error)
        return
      }
      clearSecrets()
      ui.toast.success(result.data.summary || `已完成 ${result.data.entry.host} 的系统 2FA 授权`)
      await reload()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSystemOpId(null)
      setBusy(false)
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    if (!normalizedHost) {
      setError('请输入合法的 http:// 或 https:// 服务器地址')
      return
    }

    if (vaultTab === 'system') {
      await runSystemLogin(normalizedHost, provider, resetExisting)
      return
    }

    if (typeof api.credentialSave !== 'function') {
      setError('当前客户端版本暂不支持保存凭据')
      return
    }

    if (vaultTab === 'pat') {
      const effectiveUser = username.trim() || defaultPatUser
      if (!effectiveUser) {
        setError('当前平台要求填写用户名或邮箱')
        return
      }
      if (!patSecret) {
        setError('请填写个人访问令牌 (PAT)')
        return
      }
      setBusy(true)
      setError('')
      setFallbackNotice('')
      try {
        const result = await api.credentialSave({
          host: normalizedHost,
          username: effectiveUser,
          secret: patSecret,
          mode: 'pat',
          provider
        })
        if (!result.ok) {
          setError(result.error)
        } else {
          clearSecrets()
          ui.toast.success(`已加密保存 ${result.data.host} 的访问令牌`)
          await reload()
        }
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        setBusy(false)
      }
      return
    }

    if (!username.trim() || !passwordSecret) {
      setError('请填写完整的用户名与密码')
      return
    }
    setBusy(true)
    setError('')
    setFallbackNotice('')
    try {
      const result = await api.credentialSave({
        host: normalizedHost,
        username: username.trim(),
        secret: passwordSecret,
        mode: 'password',
        provider
      })
      if (!result.ok) {
        setError(result.error)
      } else {
        clearSecrets()
        ui.toast.success(`已加密保存 ${result.data.host} 的凭据`)
        await reload()
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  async function remove(entry: GitCredentialEntry) {
    if (busy || typeof api.credentialDelete !== 'function') return
    setBusy(true)
    setError('')
    try {
      const result = await api.credentialDelete({ id: entry.id })
      if (!result.ok) setError(result.error)
      else {
        ui.toast.success(`已移除 ${entry.host} 的凭据`)
        await reload()
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  function startEditEntry(entry: GitCredentialEntry) {
    const resolvedProvider = entry.provider ?? detectGitCredentialProvider(entry.host)
    userPickedProviderRef.current = Boolean(entry.provider)
    setHost(entry.host)
    setProvider(resolvedProvider)
    setUsername(entry.username || '')
    clearSecrets()
    setError('')
    setFallbackNotice('')
    setVaultTab(entry.mode === 'pat' ? 'pat' : entry.mode === 'system' ? 'system' : 'password')
  }

  function startReloginEntry(entry: GitCredentialEntry) {
    const resolvedProvider = entry.provider ?? detectGitCredentialProvider(entry.host)
    userPickedProviderRef.current = Boolean(entry.provider)
    setHost(entry.host)
    setProvider(resolvedProvider)
    setUsername(entry.username || '')
    setVaultTab('system')
    setResetExisting(true)
    void runSystemLogin(entry.host, resolvedProvider, true)
  }

  const submitDisabled = busy
    || !normalizedHost
    || (vaultTab === 'system' && typeof api.credentialSystemLogin !== 'function')
    || (vaultTab === 'pat' && (!encryptionAvailable || !patSecret || (!defaultPatUser && !username.trim())))
    || (vaultTab === 'password' && (!encryptionAvailable || !username.trim() || !passwordSecret))

  const submitLabel = vaultTab === 'system'
    ? (busy ? '正在启动系统登录…' : '立即启动浏览器 / 系统登录')
    : vaultTab === 'pat'
      ? (busy ? '保存中…' : '加密保存令牌')
      : (busy ? '保存中…' : '加密保存')

  return (
    <div className="overlay" ref={layerRef} onClick={event => { if (event.target === event.currentTarget && !busy) onClose() }}>
      <div className="dialog gw-modal gw-vault-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="gw-modal-head">
          <KeyRound size={16} aria-hidden="true" />
          <h2 id={titleId}>Git 凭据密码库</h2>
          <span className={`gw-pill ${encryptionAvailable ? 'gw-pill-ok' : 'gw-pill-warn'}`}>
            {encryptionAvailable
              ? <><ShieldCheck size={12} aria-hidden="true" /> 系统加密已启用</>
              : <><ShieldAlert size={12} aria-hidden="true" /> 系统加密不可用</>}
          </span>
          {systemHelperAvailable === true && (
            <span className="gw-pill gw-pill-run" title={systemHelperName || 'GCM'}>GCM 可用</span>
          )}
          {systemHelperAvailable === false && (
            <span className="gw-pill gw-pill-warn">GCM 未检测到</span>
          )}
        </div>
        <form className="gw-modal-form" onSubmit={event => void save(event)}>
          <div className="gw-modal-body">
            <p className="gw-dim gw-modal-desc">
              令牌与密码经由操作系统加密（Windows DPAPI / 系统钥匙串）保存；已开启 2FA 的服务器可保存 PAT 或设为「系统托管」，互不覆盖。
            </p>
            <div className="gw-vault-list" aria-label="已保存的 Git 凭据">
              {loading ? <div className="gw-empty">正在读取凭据库…</div>
                : !entries.length ? <div className="gw-empty">尚未保存任何远端凭据</div>
                  : entries.map(entry => {
                    const pillClass = entry.mode === 'pat'
                      ? 'gw-pill gw-pill-violet'
                      : entry.mode === 'system'
                        ? 'gw-pill gw-pill-run'
                        : 'gw-pill gw-pill-muted'
                    const pillText = entry.mode === 'pat'
                      ? 'PAT 令牌'
                      : entry.mode === 'system'
                        ? '系统托管 · 2FA'
                        : '账号密码'
                    return (
                      <div className="gw-vault-item" key={entry.id}>
                        <div className="gw-vault-meta">
                          <div className="gw-vault-host-row">
                            <span className="gw-vault-host gw-clip" title={entry.host}>{entry.host}</span>
                            <span className={pillClass}>{pillText}</span>
                          </div>
                          <div className="gw-vault-sub" title={formatEntrySubtitle(entry)}>
                            {formatEntrySubtitle(entry)}
                          </div>
                        </div>
                        {entry.mode === 'system' ? (
                          <button
                            type="button"
                            className="gw-btn gw-btn-sm"
                            disabled={busy}
                            onClick={() => startReloginEntry(entry)}
                          >
                            重登
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="gw-btn gw-btn-sm"
                            disabled={busy}
                            onClick={() => startEditEntry(entry)}
                          >
                            更新
                          </button>
                        )}
                        <button
                          type="button"
                          className="gw-btn gw-btn-sm gw-btn-danger"
                          aria-label={`删除 ${entry.host}`}
                          disabled={busy}
                          onClick={() => void remove(entry)}
                        >
                          <Trash2 size={13} /> 删除
                        </button>
                      </div>
                    )
                  })}
            </div>

            <div className="gw-vault-form">
              <strong className="gw-vault-form-title">新增或更新服务器凭据</strong>

              <AuthModeTabs value={vaultTab} onChange={selectVaultTab} disabled={busy} patTag="2FA" />

              {fallbackNotice && (
                <div className="gw-auth-callout gw-auth-callout-warn" role="status">
                  <AlertTriangle size={15} aria-hidden="true" />
                  <div className="gw-auth-callout-body">
                    <span className="gw-auth-callout-sub">{fallbackNotice}</span>
                  </div>
                </div>
              )}

              <HostProviderRow
                host={host}
                onHostChange={handleHostChange}
                hostLabel="服务器地址（可粘贴完整仓库链接）"
                hostAriaLabel="服务器地址"
                hostPlaceholder="例如：https://gitlab.com/team/project.git"
                hostHint={normalizedHost && normalizedHost !== host.trim() ? `将规范化保存为：${normalizedHost}` : undefined}
                provider={provider}
                onProviderChange={handleProviderChange}
                disabled={busy}
              />

              {vaultTab === 'pat' && (
                <div className="gw-tab-panel">
                  <PatGuideCard
                    provider={provider}
                    createUrl={patCreateUrl}
                    buttonLabel="去生成令牌"
                    onOpenExternal={onOpenExternal}
                  />
                  <div className="gw-vault-grid">
                    <label className="field">
                      <span>{defaultPatUser ? '用户名（可选）' : '用户名 *'}</span>
                      <input
                        className="gw-input"
                        type="text"
                        aria-label="用户名"
                        placeholder={defaultPatUser ? `留空默认 ${defaultPatUser}` : '账号或邮箱'}
                        value={username}
                        disabled={busy}
                        onChange={event => setUsername(event.target.value)}
                        required={!defaultPatUser}
                      />
                    </label>
                    <label className="field">
                      <span>个人访问令牌 (PAT) *</span>
                      <SecretInput
                        value={patSecret}
                        onChange={setPatSecret}
                        show={showSecret}
                        onToggleShow={() => setShowSecret(v => !v)}
                        ariaLabel="个人访问令牌"
                        placeholder="glpat-..."
                        mono
                        disabled={busy}
                      />
                    </label>
                  </div>
                </div>
              )}

              {vaultTab === 'system' && (
                <div className="gw-tab-panel">
                  <div className="gw-sys-card">
                    <div className="gw-sys-status">
                      {systemHelperAvailable === false ? (
                        <span className="gw-pill gw-pill-warn">
                          <AlertTriangle size={12} aria-hidden="true" /> 本机未检测到 GCM，仍可尝试或切回 PAT
                        </span>
                      ) : (
                        <span className="gw-pill gw-pill-ok">
                          <CheckCircle2 size={12} aria-hidden="true" /> 立即启动浏览器 / GCM 完成 2FA 授权
                        </span>
                      )}
                    </div>
                    <div className="hint">
                      认证完成后自动在密码库中标记为「系统托管 · 2FA」，后续拉取/推送直接复用系统凭据管理器，不再被本地密码覆盖。
                    </div>
                  </div>
                  <label className="row-field">
                    <input
                      type="checkbox"
                      checked={resetExisting}
                      disabled={busy}
                      onChange={event => setResetExisting(event.target.checked)}
                    />
                    <span>清除该服务器旧的系统缓存，强制弹出全新登录窗口</span>
                  </label>
                </div>
              )}

              {vaultTab === 'password' && (
                <div className="gw-vault-grid">
                  <label className="field">
                    <span>用户名 *</span>
                    <input
                      className="gw-input"
                      type="text"
                      aria-label="用户名"
                      placeholder="账号或邮箱"
                      value={username}
                      disabled={busy}
                      onChange={event => setUsername(event.target.value)}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>密码 *</span>
                    <SecretInput
                      value={passwordSecret}
                      onChange={setPasswordSecret}
                      show={showSecret}
                      onToggleShow={() => setShowSecret(v => !v)}
                      ariaLabel="密码"
                      placeholder="输入密码"
                      disabled={busy}
                    />
                  </label>
                </div>
              )}

              {error && <div className="gw-inline-err" role="alert">{error}</div>}
            </div>
          </div>

          <div className="gw-modal-foot">
            {systemOpId && typeof api.cancelOp === 'function' && (
              <button
                type="button"
                className="gw-btn gw-btn-danger gw-modal-foot-left"
                onClick={() => void api.cancelOp(systemOpId)}
              >
                取消登录
              </button>
            )}
            <button
              type="button"
              className="gw-btn"
              disabled={busy}
              onClick={() => { clearSecrets(); onClose() }}
            >
              关闭
            </button>
            <button type="submit" className="gw-btn gw-btn-primary" disabled={submitDisabled}>
              {submitLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
