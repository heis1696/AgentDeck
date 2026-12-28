import { useLayoutEffect, useRef, useState } from 'react'
import type { ComposerPredictionApi, PredictionPolicy } from '../../../../shared/composer-prediction'

export function useComposerPredictionPolicy(api: ComposerPredictionApi | undefined, taskId: string, workdir: string, runId?: string) {
  const [policy, setPolicy] = useState<PredictionPolicy | null>(null)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const generation = useRef(0)
  const writing = useRef(false)

  async function refresh() {
    if (!api || writing.current) return
    const current = ++generation.current
    try {
      const next = await api.policy({ taskId })
      if (generation.current === current) setPolicy(next)
    } catch {
      if (generation.current === current) setPolicy(null)
    }
  }

  useLayoutEffect(() => {
    setPolicy(null)
    setSaving(false)
    setMessage('')
    if (!api) return
    void refresh()
    const onFocus = () => { void refresh() }
    window.addEventListener('focus', onFocus)
    return () => {
      ++generation.current
      writing.current = false
      window.removeEventListener('focus', onFocus)
    }
  }, [api, taskId, workdir, runId])

  async function setOutbound(outbound: boolean) {
    if (!api || !policy?.revision || writing.current) return
    if (outbound && (!policy.recipient || policy.unavailable)) return
    const current = ++generation.current
    writing.current = true
    setSaving(true)
    setMessage('')
    try {
      const next = await api.setPolicy({ taskId, revision: policy.revision, outbound })
      if (generation.current !== current) return
      setPolicy(next)
      if (next.outbound !== outbound || next.recipient !== policy.recipient) {
        setMessage('工作区策略已变化，请核对接收方后再操作。')
      }
    } catch {
      if (generation.current !== current) return
      setPolicy(null)
      setMessage('未能更新外发设置，请核对当前策略后重试。')
    } finally {
      if (generation.current === current) {
        writing.current = false
        setSaving(false)
      }
    }
    if (generation.current === current) void refresh()
  }

  return { policy, saving, message, refresh, setOutbound }
}

export function ComposerPredictionPolicy({ controls }: { controls: ReturnType<typeof useComposerPredictionPolicy> }) {
  const { policy, message, saving, refresh, setOutbound } = controls
  return (
    <details className="composer-prediction-policy" onToggle={(event) => {
      if (event.currentTarget.open) void refresh()
    }}>
      <summary>模型预测 · 当前工作区</summary>
      <div className="composer-prediction-recipient">
        {policy?.workspace ?? '工作区策略暂不可用'}
        {policy?.recipient && <> → {policy.recipient}</>}
      </div>
      <small>模型预测会发送少量可见对话，可能产生费用。关闭外发时只提供本地建议。</small>
      {policy?.unavailable && <div className="composer-prediction-recipient">{policy.unavailable}</div>}
      {policy?.revision && (
        <button type="button" className="btn ghost" disabled={saving || (!policy.outbound && (!policy.recipient || Boolean(policy.unavailable)))}
          onClick={() => { void setOutbound(!policy.outbound) }}>
          {policy.outbound ? '关闭外发' : '允许外发'}
        </button>
      )}
      {message && <div role="status">{message}</div>}
    </details>
  )
}
