import { useEffect, useId, useMemo, useState, type FormEvent } from 'react'
import { Eye, EyeOff, KeyRound, ShieldCheck, ShieldAlert, Trash2 } from 'lucide-react'
import {
  normalizeGitCredentialHost,
  type GitCredentialEntry,
  type GitSyncEphemeralCredential,
  type GitSyncInput,
  type GitUiBridge
} from '../../../../shared/git-ui'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { ui } from '../../ui/interaction-center'

const OP_LABELS: Record<GitSyncInput['op'], string> = {
  fetch: '获取',
  pull: '拉取',
  push: '推送'
}

export interface GitCredentialLoginDialogProps {
  op: GitSyncInput['op']
  initialHost: string
  api: GitUiBridge
  onClose: () => void
  onRetrySaved: () => void
  onRetryEphemeral: (credential: GitSyncEphemeralCredential) => void
  onFallbackSystemAuth: () => void
}

/** 认证失败直弹登录窗：支持系统加密存入密码库并立即重试，或一次性登录 / 改用系统凭据管理器 */
export function GitCredentialLoginDialog({
  op,
  initialHost,
  api,
  onClose,
  onRetrySaved,
  onRetryEphemeral,
  onFallbackSystemAuth
}: GitCredentialLoginDialogProps) {
  const titleId = useId()
  const [host, setHost] = useState(initialHost)
  const [username, setUsername] = useState('')
  const [secret, setSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [remember, setRemember] = useState(typeof api.credentialSave === 'function')
  const [encryptionAvailable, setEncryptionAvailable] = useState(typeof api.credentialSave === 'function')
  const [hadSavedEntry, setHadSavedEntry] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const layerRef = useInteractionLayer<HTMLDivElement>({ open: true, onClose, kind: 'modal', name: 'git-cred-login', trap: true })

  const normalizedHost = useMemo(() => normalizeGitCredentialHost(host), [host])
  const opLabel = OP_LABELS[op]

  useEffect(() => {
    let valid = true
    if (typeof api.credentialList !== 'function') {
      setEncryptionAvailable(false)
      setRemember(false)
      return
    }
    void api.credentialList().then(result => {
      if (!valid || !result.ok) return
      const canSave = result.data.encryptionAvailable && typeof api.credentialSave === 'function'
      setEncryptionAvailable(canSave)
      setRemember(canSave)
      const target = normalizeGitCredentialHost(initialHost)
      const matched = target ? result.data.entries.find(entry => entry.host === target) : undefined
      if (matched) {
        setHadSavedEntry(true)
        setUsername(previous => previous || matched.username)
      }
    }).catch(() => {})
    return () => { valid = false }
  }, [api, initialHost])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return
    const targetHost = normalizedHost
    if (!targetHost) { setError('请输入合法的 http:// 或 https:// 远端服务器地址'); return }
    const user = username.trim()
    if (!user) { setError('请输入用户名'); return }
    if (!secret) { setError('请输入密码或访问令牌'); return }
    setError('')
    setSubmitting(true)
    try {
      if (remember && encryptionAvailable && typeof api.credentialSave === 'function') {
        const saved = await api.credentialSave({ host: targetHost, username: user, secret })
        if (!saved.ok) {
          setError(saved.error)
          setSubmitting(false)
          return
        }
        setSecret('')
        ui.toast.success(`已加密保存 ${targetHost} 的凭据`)
        onRetrySaved()
        return
      }
      const oneShot: GitSyncEphemeralCredential = { username: user, secret }
      setSecret('')
      onRetryEphemeral(oneShot)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setSubmitting(false)
    }
  }

  return (
    <div className="overlay" ref={layerRef} onClick={event => { if (event.target === event.currentTarget && !submitting) onClose() }}>
      <div className="dialog gw-modal gw-cred-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="gw-modal-head">
          <KeyRound size={16} aria-hidden="true" />
          <h2 id={titleId}>远端仓库认证登录</h2>
          <span className={`gw-pill ${encryptionAvailable ? 'gw-pill-ok' : 'gw-pill-warn'}`}>
            {encryptionAvailable ? '系统加密' : '仅本次有效'}
          </span>
        </div>
        <form className="gw-modal-form" onSubmit={event => void submit(event)}>
          <div className="gw-modal-body">
            <p className="gw-dim gw-modal-desc">
              {hadSavedEntry
                ? `已保存的凭据在执行「${opLabel}」时认证失败，请确认或更新账号密码。`
                : `执行「${opLabel}」需要远端服务器身份凭据，登录后将自动继续本次${opLabel}。`}
            </p>
            <label className="field">
              <span>远端服务器地址 *</span>
              <input
                className="gw-input"
                type="text"
                aria-label="远端服务器地址"
                placeholder="例如：http://192.168.70.253:9080"
                value={host}
                onChange={event => setHost(event.target.value)}
                required
              />
              {normalizedHost && normalizedHost !== host.trim() && (
                <span className="hint">将归档到服务器：{normalizedHost}</span>
              )}
            </label>
            <label className="field">
              <span>用户名 *</span>
              <input
                className="gw-input"
                type="text"
                aria-label="用户名"
                placeholder="输入 Git 账号或邮箱"
                value={username}
                onChange={event => setUsername(event.target.value)}
                autoFocus
                required
              />
            </label>
            <label className="field">
              <span>密码 / 访问令牌 (Personal Access Token) *</span>
              <div className="gw-secret-wrap">
                <input
                  className="gw-input"
                  type={showSecret ? 'text' : 'password'}
                  aria-label="密码或访问令牌"
                  placeholder="输入密码或访问令牌"
                  value={secret}
                  onChange={event => setSecret(event.target.value)}
                  required
                />
                <button
                  type="button"
                  className="gw-btn gw-btn-sm gw-btn-ghost"
                  aria-label={showSecret ? '隐藏密码' : '显示密码'}
                  onClick={() => setShowSecret(v => !v)}
                >
                  {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </label>
            <label className="row-field gw-input-dialog-option">
              <input
                type="checkbox"
                checked={remember}
                disabled={!encryptionAvailable}
                onChange={event => setRemember(event.target.checked)}
              />
              <span>
                {encryptionAvailable
                  ? '记住到 AgentDeck 密码库（使用操作系统加密存储，下次免密）'
                  : '当前系统不支持磁盘加密，本次凭据仅用于当前同步，不会落盘'}
              </span>
            </label>
            {error && <div className="gw-inline-err" role="alert">{error}</div>}
          </div>
          <div className="gw-modal-foot">
            <button
              type="button"
              className="gw-btn gw-btn-ghost gw-modal-foot-left"
              disabled={submitting}
              onClick={() => { setSecret(''); onFallbackSystemAuth() }}
            >
              改用系统凭据弹窗
            </button>
            <button type="button" className="gw-btn" disabled={submitting} onClick={() => { setSecret(''); onClose() }}>取消</button>
            <button type="submit" className="gw-btn gw-btn-primary" disabled={submitting || !normalizedHost || !username.trim() || !secret}>
              {submitting ? '正在保存…' : `登录并继续${opLabel}`}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export interface GitCredentialVaultDialogProps {
  defaultHost?: string
  api: GitUiBridge
  onClose: () => void
}

/** Git 凭据密码库管理弹窗：查看已加密保存的服务器账号、新增/更新或删除 */
export function GitCredentialVaultDialog({ defaultHost = '', api, onClose }: GitCredentialVaultDialogProps) {
  const titleId = useId()
  const [entries, setEntries] = useState<GitCredentialEntry[]>([])
  const [encryptionAvailable, setEncryptionAvailable] = useState(false)
  const [loading, setLoading] = useState(true)
  const [host, setHost] = useState(defaultHost)
  const [username, setUsername] = useState('')
  const [secret, setSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const layerRef = useInteractionLayer<HTMLDivElement>({ open: true, onClose, kind: 'modal', name: 'git-cred-vault', trap: true })

  const normalizedHost = useMemo(() => normalizeGitCredentialHost(host), [host])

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

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || typeof api.credentialSave !== 'function') return
    if (!normalizedHost) { setError('请输入合法的 http:// 或 https:// 服务器地址'); return }
    if (!username.trim() || !secret) { setError('请填写完整的用户名与密码/令牌'); return }
    setBusy(true)
    setError('')
    try {
      const result = await api.credentialSave({ host: normalizedHost, username: username.trim(), secret })
      if (!result.ok) {
        setError(result.error)
      } else {
        setSecret('')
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
        </div>
        <div className="gw-modal-body">
          <p className="gw-dim gw-modal-desc">
            账号密码经由操作系统加密（Windows DPAPI / 系统钥匙串）保存在本机，绝不以明文落盘，也不会进入命令日志。
          </p>
          <div className="gw-vault-list" aria-label="已保存的 Git 凭据">
            {loading ? <div className="gw-empty">正在读取凭据库…</div>
              : !entries.length ? <div className="gw-empty">尚未保存任何远端凭据</div>
                : entries.map(entry => (
                  <div className="gw-vault-item" key={entry.id}>
                    <div className="gw-vault-meta">
                      <div className="gw-vault-host gw-clip" title={entry.host}>{entry.host}</div>
                      <div className="gw-dim">账号：{entry.username} · 密码已加密保存</div>
                    </div>
                    <button
                      type="button"
                      className="gw-btn gw-btn-sm"
                      disabled={busy}
                      onClick={() => { setHost(entry.host); setUsername(entry.username); setSecret('') }}
                    >
                      更新
                    </button>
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
                ))}
          </div>
          <form className="gw-vault-form" onSubmit={event => void save(event)}>
            <strong className="gw-vault-form-title">新增或更新凭据</strong>
            <label className="field">
              <span>服务器地址（支持直接粘贴完整仓库 URL）</span>
              <input
                className="gw-input"
                type="text"
                aria-label="服务器地址"
                placeholder="例如：http://192.168.70.253:9080 或完整仓库链接"
                value={host}
                onChange={event => setHost(event.target.value)}
                required
              />
              {normalizedHost && normalizedHost !== host.trim() && (
                <span className="hint">将规范化保存为：{normalizedHost}</span>
              )}
            </label>
            <div className="gw-vault-grid">
              <label className="field">
                <span>用户名</span>
                <input
                  className="gw-input"
                  type="text"
                  aria-label="用户名"
                  placeholder="账号或邮箱"
                  value={username}
                  onChange={event => setUsername(event.target.value)}
                  required
                />
              </label>
              <label className="field">
                <span>密码 / 访问令牌</span>
                <div className="gw-secret-wrap">
                  <input
                    className="gw-input"
                    type={showSecret ? 'text' : 'password'}
                    aria-label="密码或访问令牌"
                    placeholder="密码或 PAT"
                    value={secret}
                    onChange={event => setSecret(event.target.value)}
                    required
                  />
                  <button
                    type="button"
                    className="gw-btn gw-btn-sm gw-btn-ghost"
                    aria-label={showSecret ? '隐藏密码' : '显示密码'}
                    onClick={() => setShowSecret(v => !v)}
                  >
                    {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              </label>
            </div>
            {error && <div className="gw-inline-err" role="alert">{error}</div>}
            <div className="gw-modal-foot gw-vault-foot">
              <button type="button" className="gw-btn" onClick={() => { setSecret(''); onClose() }}>关闭</button>
              <button
                type="submit"
                className="gw-btn gw-btn-primary"
                disabled={busy || !encryptionAvailable || !normalizedHost || !username.trim() || !secret}
              >
                {busy ? '保存中…' : '加密保存'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}
