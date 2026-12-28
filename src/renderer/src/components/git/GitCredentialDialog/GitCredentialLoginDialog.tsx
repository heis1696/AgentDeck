// Git 认证失败直弹登录对话框组件（支持 PAT、系统/浏览器登录与账号密码三模式）。

import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { AlertTriangle, CheckCircle2, Info, KeyRound } from 'lucide-react'
import { buildGitPatCreateUrl, defaultGitPatUsername, detectGitCredentialProvider, looksLikeGitPat, normalizeGitCredentialHost, type GitAuthFailureHint, type GitCredentialMode, type GitCredentialProvider, type GitSyncEphemeralCredential, type GitSyncInput, type GitUiBridge } from '../../../../../shared/git-ui'
import { useInteractionLayer } from '../../../hooks/useInteractionLayer'
import { ui } from '../../../ui/interaction-center'
import { OP_LABELS, getDiagnosticBanner, pickDefaultLoginTab } from './helpers'
import { AuthModeTabs, HostProviderRow, PatGuideCard, SecretInput } from './widgets'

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
