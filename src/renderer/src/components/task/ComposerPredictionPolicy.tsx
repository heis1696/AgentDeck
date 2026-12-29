import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { ComposerPredictionApi, PredictionPolicy } from '../../../../shared/composer-prediction'
import { bridge } from '../../api'

export type RemotePredictionMode = 'native' | 'model' | 'issue'

const MODE_LABELS: Record<RemotePredictionMode, string> = {
  native: '原生预测',
  model: '独立预测 Agent',
  issue: 'Issue 主模型'
}

export function resolvePolicyModeLabel(mode: RemotePredictionMode): string {
  return MODE_LABELS[mode]
}

function sanitizeMismatchedPolicy(next: PredictionPolicy, expectedMode: RemotePredictionMode): PredictionPolicy {
  const actualLabel = next.mode && next.mode in MODE_LABELS ? MODE_LABELS[next.mode] : undefined
  return {
    workspace: next.workspace ?? '',
    revision: '',
    outbound: false,
    mode: next.mode,
    unavailable: next.unavailable
      ?? (actualLabel
        ? `工作区策略模式不一致（当前：${MODE_LABELS[expectedMode]}，返回：${actualLabel}），已禁止外发。`
        : '当前运行环境返回的工作区策略缺少模式标识，已禁止外发。')
  }
}

export function useComposerPredictionPolicy(
  api: ComposerPredictionApi | undefined,
  mode: RemotePredictionMode | undefined,
  taskId: string,
  workdir: string,
  sourceKey: string
) {
  const [policy, setPolicy] = useState<PredictionPolicy | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const generation = useRef(0)
  const writing = useRef(false)

  const refresh = useCallback(async () => {
    if (!api || !mode || typeof api.policy !== 'function' || writing.current) return
    const current = ++generation.current
    try {
      const next = await api.policy({ taskId })
      if (generation.current !== current) return
      setLoadError(false)
      if (next.mode !== mode) {
        setPolicy(sanitizeMismatchedPolicy(next, mode))
        return
      }
      setPolicy(next)
    } catch {
      if (generation.current === current) {
        setPolicy(null)
        setLoadError(true)
      }
    }
  }, [api, mode, taskId])

  useLayoutEffect(() => {
    setPolicy(null)
    setLoadError(false)
    setSaving(false)
    setMessage('')
    if (!api || !mode || typeof api.policy !== 'function') return
    void refresh()
    const onFocus = () => { void refresh() }
    window.addEventListener('focus', onFocus)
    const offAgents = typeof bridge?.agents?.onUpdated === 'function'
      ? bridge.agents.onUpdated(() => { void refresh() })
      : undefined
    return () => {
      ++generation.current
      writing.current = false
      window.removeEventListener('focus', onFocus)
      offAgents?.()
    }
  }, [api, mode, refresh, sourceKey, taskId, workdir])

  async function setOutbound(outbound: boolean, target?: 'fallback') {
    if (!api || !mode || typeof api.setPolicy !== 'function' || !policy || policy.mode !== mode || writing.current) return
    const fallback = target === 'fallback' ? policy.fallback : undefined
    if (target === 'fallback' && (mode !== 'native' || !fallback)) return
    const revision = target === 'fallback' ? fallback!.revision : policy.revision
    const currentRecipient = target === 'fallback' ? fallback!.recipient : policy.recipient
    const currentUnavailable = target === 'fallback' ? fallback!.unavailable : policy.unavailable
    if (!revision) return
    if (outbound && (!currentRecipient || currentUnavailable)) return

    const current = ++generation.current
    writing.current = true
    setSaving(true)
    setMessage('')
    try {
      const payload = target === 'fallback'
        ? { taskId, revision, outbound, target: 'fallback' as const }
        : { taskId, revision, outbound }
      const next = await api.setPolicy(payload)
      if (generation.current !== current) return
      setLoadError(false)
      if (next.mode !== mode) {
        setPolicy(sanitizeMismatchedPolicy(next, mode))
        setMessage('工作区策略模式已变化，未能更新外发设置，请重新核对。')
        return
      }
      setPolicy(next)
      if (target === 'fallback') {
        const nextFallback = next.fallback
        if (!nextFallback || nextFallback.outbound !== outbound || nextFallback.recipient !== currentRecipient) {
          setMessage(nextFallback?.unavailable
            ? `预测师兜底策略已变化，未能更新：${nextFallback.unavailable}`
            : '工作区策略已变化，未能更新预测师兜底，请核对接收方后再操作。')
        }
      } else if (next.outbound !== outbound || next.recipient !== currentRecipient) {
        setMessage(next.unavailable
          ? `工作区策略已变化，未能更新外发设置：${next.unavailable}`
          : '工作区策略已变化，未能更新外发设置，请核对接收方后再操作。')
      }
    } catch {
      if (generation.current !== current) return
      setPolicy(null)
      setMessage('未能更新外发设置，请核对当前策略后重试。')
      if (generation.current === current) {
        writing.current = false
        setSaving(false)
      }
      void refresh()
    } finally {
      if (generation.current === current) {
        writing.current = false
        setSaving(false)
      }
    }
  }

  return { policy, loadError, saving, message, refresh, setOutbound }
}

function summarizePolicyState(
  policy: PredictionPolicy | null,
  loadError: boolean,
  mode: RemotePredictionMode
): string {
  if (!policy) return loadError ? '策略不可用 · 预测暂停' : '核对策略中'
  if (policy.mode !== mode) return '模式未匹配 · 预测暂停'
  const fallbackReady = mode === 'native' && Boolean(policy.fallback?.outbound && policy.fallback.recipient && !policy.fallback.unavailable)
  if (policy.notice && (policy.outbound || fallbackReady)) return policy.notice
  if (mode === 'model' && policy.unavailable) return policy.unavailable
  if (policy.unavailable || (mode === 'native' && policy.nativeNotice)) {
    if (mode === 'native' && policy.fallback?.unavailable) return '原生不可用 · ' + policy.fallback.unavailable
    if (mode === 'native' && !fallbackReady && policy.fallback?.recipient && !policy.fallback.unavailable) {
      return '原生不可用 · 展开允许预测师兜底'
    }
    return fallbackReady ? '原生不可用 · 已降级为预测师兜底' : '已降级 · 仅本地建议'
  }
  if (policy.outbound) {
    if (mode === 'native' && policy.fallback?.unavailable) return '原生已允许 · 兜底不可用，展开查看'
    return '已允许外发'
  }
  return fallbackReady ? '主来源未允许 · 兜底已允许' : '未允许 · 仅本地建议 · 展开授权'
}

function primaryHintText(mode: RemotePredictionMode): string {
  if (mode === 'native') {
    return 'CLI 可使用自身会话上下文（范围可能大于应用可见对话），可能产生额外费用或额度消耗。Claude 允许后从下个适用回合起生效。仅在 CLI 不支持且你另行允许后才会请求预测师。'
  }
  if (mode === 'model') {
    return '独立预测 Agent（预测师）仅发送少量可见对话，不会调用工具，可能产生费用。预设失效或关闭外发时仅提供本地建议。'
  }
  return 'Issue 主模型仅使用本轮可验证的实际绑定，发送少量可见对话且不调用工具，可能产生费用。绑定失效、不可用或关闭外发时仅提供本地建议。'
}

function primaryActionLabel(mode: RemotePredictionMode, outbound: boolean): string {
  if (mode === 'native') return outbound ? '关闭原生预测' : '允许原生预测'
  return outbound ? '关闭外发' : '允许外发'
}

export function ComposerPredictionPolicy({
  controls,
  mode,
  pending
}: {
  controls: ReturnType<typeof useComposerPredictionPolicy>
  mode: RemotePredictionMode
  pending: boolean
}) {
  const { policy, loadError, message, saving, refresh, setOutbound } = controls
  const matched = Boolean(policy && policy.mode === mode)
  const fallback = mode === 'native' && matched ? policy?.fallback : undefined
  const fallbackReady = Boolean(fallback?.outbound && fallback.recipient && !fallback.unavailable)
  const modeLabel = MODE_LABELS[mode]
  const stateLabel = pending ? '正在预测…' : summarizePolicyState(policy, loadError, mode)
  const probing = Boolean(pending && mode === 'native' && policy?.outbound && !policy.unavailable &&
    fallback?.recipient && !fallback.unavailable && !fallback.outbound)

  return (
    <details className="composer-prediction-policy" onToggle={(event) => {
      if (event.currentTarget.open) void refresh()
    }}>
      <summary>
        <span>{modeLabel} · 当前工作区</span>
        <small className="composer-prediction-summary-state">{stateLabel}</small>
      </summary>
      <div className="composer-prediction-recipient">
        {policy?.workspace || '工作区策略暂不可用'}
        {policy?.recipient && <> → {policy.recipient}</>}
      </div>
      <small>{primaryHintText(mode)}</small>
      {policy && policy.mode !== mode && (
        <div className="composer-prediction-notice" role="status">
          {policy.unavailable || '工作区策略模式与当前设置不一致，已暂停预测。'}
        </div>
      )}
      {matched && mode === 'native' && policy?.nativeNotice && (
        <div className="composer-prediction-notice" role="status">
          {policy.nativeNotice}。{fallbackReady ? '已允许独立预测师兜底。' : '本轮仅使用本地建议。'}
        </div>
      )}
      {matched && policy?.unavailable && (
        <div className="composer-prediction-notice" role="status">
          {policy.unavailable}
          {fallbackReady ? '（已降级为独立预测师兜底）' : '（已降级：仅提供本地建议）'}
        </div>
      )}
      {!policy && loadError && (
        <div className="composer-prediction-notice" role="status">
          无法核对当前工作区外发策略，已暂停预测。
        </div>
      )}
      {(() => {
        if (matched && policy?.revision) {
          return (
            <div className="composer-prediction-actions">
              <button
                type="button"
                className="btn ghost"
                disabled={saving || (!policy.outbound && (!policy.recipient || Boolean(policy.unavailable)))}
                onClick={() => { void setOutbound(!policy.outbound) }}
              >
                {primaryActionLabel(mode, policy.outbound)}
              </button>
            </div>
          )
        }
        if ((!policy && loadError) || (policy && policy.mode !== mode)) {
          return (
            <div className="composer-prediction-actions">
              <button
                type="button"
                className="btn ghost"
                disabled={saving}
                onClick={() => { void refresh() }}
              >
                重新核对
              </button>
            </div>
          )
        }
        return null
      })()}
      {fallback && (
        <div className="composer-prediction-fallback">
          <div className="composer-prediction-fallback-title">原生能力不可用时</div>
          <small>
            {fallback.recipient ? `${fallback.recipient}，` : '独立预测师，'}
            将发送少量可见对话，可能产生费用。
          </small>
          {fallback.unavailable && (
            <div className="composer-prediction-notice" role="status">
              {fallback.unavailable}（兜底不可用，将仅提供本地建议）
            </div>
          )}
          {fallback.revision && (
            <div className="composer-prediction-actions">
              <button
                type="button"
                className="btn ghost"
                disabled={saving || probing || (!fallback.outbound && (!fallback.recipient || Boolean(fallback.unavailable)))}
                onClick={() => { void setOutbound(!fallback.outbound, 'fallback') }}
              >
                {fallback.outbound ? '关闭预测师兜底' : probing ? '正在等待原生预测…' : '允许预测师兜底'}
              </button>
            </div>
          )}
        </div>
      )}
      {message && <div className="composer-prediction-status" role="status">{message}</div>}
    </details>
  )
}
