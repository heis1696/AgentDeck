// 订阅监控弹窗组：OAuth/手动接入弹窗、API 预设编辑弹窗与 agy CLI 切号弹窗。

import { AlertTriangle, CheckCircle2, Link2, LoaderCircle, Upload, X } from 'lucide-react'
import { bridge } from '../../../api'
import { useInteractionLayer } from '../../../hooks/useInteractionLayer'
import type { SubscriptionProvider } from '../../../../../shared/subscriptions'
import { API_KEY_PROVIDERS, PROVIDER_META } from '../subscriptionMeta'
import { ProviderIconBadge } from '../subscriptionVisuals'
import type { SubscriptionMonitorState } from './useSubscriptionMonitor'

export function SubscriptionModals({ state }: { state: SubscriptionMonitorState }) {
  const authLayerRef = useInteractionLayer<HTMLDivElement>({
    open: state.authModalOpen,
    onClose: state.closeAuthModal,
    kind: 'modal',
    name: 'subscription-auth',
    trap: true
  })
  const presetLayerRef = useInteractionLayer<HTMLDivElement>({
    open: state.editingPreset !== null,
    onClose: () => state.setEditingPreset(null),
    kind: 'modal',
    name: 'subscription-preset-editor',
    trap: true
  })
  const agyLayerRef = useInteractionLayer<HTMLDivElement>({
    open: state.agyModalOpen,
    onClose: state.closeAgySwitch,
    kind: 'modal',
    name: 'agy-switch',
    trap: true
  })

  if (!state.available) return null

  // agy 切换弹窗：展示完全由会话视图驱动（reject 已在 hook 里转成 failed 视图）
  const agyFailed = state.agySession?.state === 'failed' || state.agySession?.state === 'cancelled'
  const agyExchanging = state.agySubmitting && !!state.agySession?.sessionId

  return (
    <>
      {state.authModalOpen && (
        <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) state.closeAuthModal() }}>
          <div className="dialog us-sub-dialog" ref={authLayerRef} role="dialog" aria-modal="true" aria-label="接入订阅账号">
            <div className="dialog-head">
              <h2>接入订阅账号</h2>
              <button type="button" className="icon-btn" aria-label="关闭" onClick={state.closeAuthModal}><X size={15} /></button>
            </div>
            <div className="us-sub-modal-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={state.authModalTab === 'oauth'} className={state.authModalTab === 'oauth' ? 'active' : ''} onClick={() => state.setAuthModalTab('oauth')}>
                OAuth 登录
              </button>
              <button type="button" role="tab" aria-selected={state.authModalTab === 'manual'} className={state.authModalTab === 'manual' ? 'active' : ''} onClick={() => state.setAuthModalTab('manual')}>
                导入文件 / Token
              </button>
            </div>

            {state.authModalTab === 'oauth' ? (
              <div className="us-sub-modal-body">
                <p className="hint">使用与官方 CLI / CLIProxyAPI 相同的 OAuth PKCE 流程在浏览器中完成订阅登录，不会保存明文密码。</p>
                <div className="us-sub-oauth-btns">
                  {([['claude', 'Pro / Max 订阅'], ['codex', 'ChatGPT Plus / Pro 订阅'], ['antigravity', 'Google 账号']] as const).map(([provider, note]) => (
                    <button
                      key={provider}
                      type="button"
                      className="us-sub-oauth-pick"
                      style={{ '--hue': PROVIDER_META[provider].hue } as React.CSSProperties}
                      disabled={state.oauthSubmitting}
                      onClick={() => void state.startOAuth(provider)}
                    >
                      <ProviderIconBadge provider={provider} />
                      <span><strong>{PROVIDER_META[provider].label}</strong><small>{note}</small></span>
                      <Link2 size={14} aria-hidden="true" />
                    </button>
                  ))}
                </div>

                {state.oauthSession ? (
                  <div className="us-sub-oauth-step">
                    <div className="us-sub-oauth-status">
                      {state.oauthPending ? <LoaderCircle size={14} className="spin" /> : <CheckCircle2 size={14} />}
                      <span>
                        {state.oauthSession.mode === 'loopback'
                          ? `浏览器已打开授权页，正在监听 localhost:${state.oauthSession.provider === 'antigravity' ? '51121' : '1455'} 回调…（也可粘贴回调链接）`
                          : state.oauthSession.provider === 'claude' ? '浏览器已打开 Claude 授权页，请粘贴授权码（code#state）：' : '回调端口不可用，请粘贴浏览器中的回调链接或授权码：'}
                      </span>
                    </div>
                    {state.oauthSession.authUrl ? (
                      <div className="us-sub-oauth-link">
                        <input readOnly value={state.oauthSession.authUrl} aria-label="授权链接" onFocus={(e) => e.currentTarget.select()} />
                      </div>
                    ) : null}
                    <div className="us-sub-oauth-submit">
                      <input
                        value={state.oauthCodeInput}
                        onChange={(e) => state.setOauthCodeInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !state.oauthSubmitting && state.oauthCodeInput.trim()) {
                            e.preventDefault()
                            void state.submitOAuthCode()
                          }
                        }}
                        placeholder={state.oauthSession.provider === 'antigravity' ? '粘贴 localhost:51121 回调链接或授权码' : state.oauthSession.mode === 'loopback' ? '可选：粘贴 localhost:1455 回调链接' : '粘贴 code#state 或完整回调链接'}
                      />
                      <button type="button" className="btn primary" disabled={state.oauthSubmitting || !state.oauthCodeInput.trim()} onClick={() => void state.submitOAuthCode()}>
                        完成登录
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="us-sub-modal-body">
                <div className="us-sub-import-row">
                  <button type="button" className="btn" onClick={() => void state.importAuthFile()}>
                    <Upload size={14} /> 导入 CLIProxyAPI / CLI JSON 文件…
                  </button>
                  <span className="hint">支持 ~/.cli-proxy-api/*.json、.credentials.json、auth.json</span>
                </div>
                <div className="us-sub-divider" />
                <label className="field">
                  <span>服务商</span>
                  <select value={state.manualProvider} onChange={(e) => state.setManualProvider(e.target.value as SubscriptionProvider)}>
                    <option value="claude">Claude</option>
                    <option value="codex">Codex (ChatGPT)</option>
                    <option value="antigravity">Antigravity</option>
                    <option value="kimi">Kimi Code</option>
                    <option value="glm">GLM · 智谱 BigModel</option>
                    <option value="deepseek">DeepSeek（余额）</option>
                  </select>
                </label>
                {state.manualProvider === 'glm' && <label className="field">
                  <span>区域</span><select value={state.manualRegion} onChange={(e) => state.setManualRegion(e.target.value as 'cn' | 'intl')}>
                    <option value="cn">国内 BigModel</option><option value="intl">国际 Z.ai</option>
                  </select>
                </label>}
                <label className="field">
                  <span>备注名称</span>
                  <input value={state.manualLabel} onChange={(e) => state.setManualLabel(e.target.value)} placeholder="例如：主力订阅 / 工作账号" />
                </label>
                <label className="field">
                  <span>{API_KEY_PROVIDERS.has(state.manualProvider) ? 'API Key' : 'Access Token / API Key'}</span>
                  <input
                    type="password"
                    value={state.manualToken}
                    onChange={(e) => state.setManualToken(e.target.value)}
                    placeholder={state.manualProvider === 'glm' ? '粘贴 Coding Plan 的 API Key' : state.manualProvider === 'deepseek' ? '粘贴 DeepSeek 开放平台 API Key（sk-...）' : '粘贴 OAuth access_token'}
                  />
                </label>
                {state.manualProvider === 'deepseek' ? (
                  <p className="hint">通过 GET https://api.deepseek.com/user/balance 只读账户余额（充值余额 / 赠金），不发起模型调用、不消耗 Token。</p>
                ) : null}
                {state.manualProvider === 'codex' && (
                  <label className="field">
                    <span>ChatGPT Account ID（可选）</span>
                    <input value={state.manualAccountId} onChange={(e) => state.setManualAccountId(e.target.value)} placeholder="workspace / chatgpt_account_id" />
                  </label>
                )}
                <div className="dialog-footer">
                  <span className="hint">凭证仅保存在本机并优先经系统密钥库加密</span>
                  <button type="button" className="btn primary" disabled={state.manualSubmitting || !state.manualToken.trim()} onClick={() => void state.addManualToken()}>
                    添加账号
                  </button>
                </div>
              </div>
            )}

            {state.oauthError ? <div className="us-sub-err"><AlertTriangle size={12} /> <span>{state.oauthError}</span></div> : null}
          </div>
        </div>
      )}

      {state.editingPreset && (
        <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) state.setEditingPreset(null) }}>
          <div className="dialog" ref={presetLayerRef} role="dialog" aria-modal="true" aria-label="编辑 API 预设">
            <div className="dialog-head">
              <h2>API 预设</h2>
              <button type="button" className="icon-btn" aria-label="关闭" onClick={() => state.setEditingPreset(null)}><X size={15} /></button>
            </div>
            <label className="field">
              <span>名称</span>
              <input value={state.editingPreset.name} onChange={(e) => state.setEditingPreset({ ...state.editingPreset!, name: e.target.value })} placeholder="例如：OpenRouter / 公司网关" />
            </label>
            <label className="field">
              <span>协议</span>
              <select value={state.editingPreset.protocol ?? 'openai'} onChange={(e) => state.setEditingPreset({ ...state.editingPreset!, protocol: e.target.value as 'openai' | 'anthropic' })}>
                <option value="openai">OpenAI 兼容 (/v1)</option>
                <option value="anthropic">Anthropic (/v1/messages)</option>
              </select>
            </label>
            <label className="field">
              <span>Base URL</span>
              <input value={state.editingPreset.baseURL} onChange={(e) => state.setEditingPreset({ ...state.editingPreset!, baseURL: e.target.value })} placeholder="https://openrouter.ai/api/v1" />
            </label>
            <label className="field">
              <span>API Key</span>
              <input type="password" value={state.editingPreset.apiKey} onChange={(e) => state.setEditingPreset({ ...state.editingPreset!, apiKey: e.target.value })} placeholder="sk-..." />
            </label>
            <label className="field">
              <span>备注（可选）</span>
              <input value={state.editingPreset.note ?? ''} onChange={(e) => state.setEditingPreset({ ...state.editingPreset!, note: e.target.value })} placeholder="说明用途或套餐上限" />
            </label>
            <div className="dialog-footer">
              <span className="hint">与「Agent → API 预设」共用同一份配置</span>
              <button
                type="button"
                className="btn primary"
                disabled={!state.editingPreset.name.trim() || !state.editingPreset.baseURL.trim() || !state.editingPreset.apiKey.trim()}
                onClick={() => void state.savePreset()}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {state.agyModalOpen && (
        <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) state.closeAgySwitch() }}>
          <div className="dialog us-sub-dialog" ref={agyLayerRef} role="dialog" aria-modal="true" aria-label="切换 agy 账号">
            <div className="dialog-head">
              <h2>切换 agy 账号</h2>
              <button type="button" className="icon-btn" aria-label="关闭" onClick={state.closeAgySwitch}><X size={15} /></button>
            </div>
            {agyFailed ? (
              <div className="us-sub-modal-body">
                <div className="us-sub-oauth-status">
                  <AlertTriangle size={14} />
                  <span>切换失败：{state.agySession?.error ?? '未知原因'}</span>
                </div>
                <div className="dialog-footer">
                  <span className="hint">重试会重新发起切换并打开 Google 授权页</span>
                  <div className="us-agy-modal-btns">
                    <button type="button" className="btn" onClick={state.closeAgySwitch}>关闭</button>
                    <button type="button" className="btn primary" onClick={() => void state.retryAgySwitch()}>重试</button>
                  </div>
                </div>
              </div>
            ) : state.agySession?.state === 'done' ? (
              <div className="us-sub-modal-body">
                <div className="us-sub-oauth-status">
                  <CheckCircle2 size={14} />
                  <span>已切换到 {state.agySession.email ?? state.agySession.targetEmail ?? '目标账号'}</span>
                </div>
                <div className="dialog-footer">
                  <span className="hint">当前账号显示与订阅配额已刷新</span>
                  <button type="button" className="btn primary" onClick={state.closeAgySwitch}>关闭</button>
                </div>
              </div>
            ) : agyExchanging ? (
              <div className="us-sub-modal-body">
                <div className="us-sub-oauth-status">
                  <LoaderCircle size={14} className="spin" />
                  <span>正在完成登录…</span>
                </div>
              </div>
            ) : state.agySession?.state === 'awaiting_code' ? (
              <div className="us-sub-modal-body">
                <div className="us-sub-oauth-status">
                  <LoaderCircle size={14} className="spin" />
                  <span>已打开 Google 授权页，请登录 {state.agySession.targetEmail ?? '目标账号'} 并授权，然后把授权码粘贴到下面</span>
                </div>
                {state.agySession.authUrl ? (
                  <div className="us-agy-link">
                    <a
                      href={state.agySession.authUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(e) => {
                        // Electron 内 target=_blank 只会弹空白窗：与 QuotaWidgetApp 一致走主进程 shell.openPath 用系统浏览器打开
                        e.preventDefault()
                        if (state.agySession?.authUrl) void bridge.openPath(state.agySession.authUrl)
                      }}
                    >{state.agySession.authUrl}</a>
                  </div>
                ) : null}
                <div className="us-sub-oauth-submit">
                  <input
                    value={state.agyCodeInput}
                    onChange={(e) => state.setAgyCodeInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !state.agySubmitting && state.agyCodeInput.trim()) {
                        e.preventDefault()
                        void state.submitAgyCode()
                      }
                    }}
                    placeholder="粘贴授权码或完整回调 URL"
                  />
                  <button type="button" className="btn primary" disabled={state.agySubmitting || !state.agyCodeInput.trim()} onClick={() => void state.submitAgyCode()}>
                    完成切换
                  </button>
                  <button type="button" className="btn" onClick={state.closeAgySwitch}>取消</button>
                </div>
              </div>
            ) : (
              <div className="us-sub-modal-body">
                <div className="us-sub-oauth-status">
                  <LoaderCircle size={14} className="spin" />
                  <span>正在准备切换…</span>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
