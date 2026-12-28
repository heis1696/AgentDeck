// Git 凭据对话框共用 UI 小组件（认证模式标签页、主机与平台选择行、PAT 指引卡、密钥输入框）。

import { ExternalLink, Eye, EyeOff } from 'lucide-react'
import type { GitCredentialMode, GitCredentialProvider } from '../../../../../shared/git-ui'
import { PROVIDER_OPTIONS, openExternalUrl, renderPatGuideCopy } from './helpers'

export function AuthModeTabs({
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

export function HostProviderRow({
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

export function PatGuideCard({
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

export function SecretInput({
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
