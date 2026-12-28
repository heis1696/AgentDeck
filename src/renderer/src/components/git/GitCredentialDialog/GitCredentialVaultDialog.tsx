// Git 凭据密码库管理对话框组件（查看、新增/更新与删除已保存凭据）。

import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { AlertTriangle, CheckCircle2, KeyRound, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react'
import { buildGitPatCreateUrl, defaultGitPatUsername, detectGitCredentialProvider, normalizeGitCredentialHost, type GitCredentialEntry, type GitCredentialMode, type GitCredentialProvider, type GitUiBridge } from '../../../../../shared/git-ui'
import { useInteractionLayer } from '../../../hooks/useInteractionLayer'
import { ui } from '../../../ui/interaction-center'
import { formatEntrySubtitle } from './helpers'
import { AuthModeTabs, HostProviderRow, PatGuideCard, SecretInput } from './widgets'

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
