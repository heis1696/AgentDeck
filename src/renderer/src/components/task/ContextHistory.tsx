import { CONTEXT_CRITICAL_RATIO, CONTEXT_WARN_RATIO, formatContextPercent } from '../../../../shared/context-usage'
import type { Task } from '../../../../shared/types'

export function ContextHistory({ task }: { task: Pick<Task, 'runId' | 'contextHistory'> }) {
  const history = task.contextHistory
  if (!history || history.runId !== task.runId || !history.samples.length) return null

  const samples = history.samples.map(({ turnId, usedTokens, maxTokens }) => {
    const ratio = maxTokens && maxTokens > 0 ? usedTokens / maxTokens : null
    const tier = ratio === null ? 'unknown' : ratio >= CONTEXT_CRITICAL_RATIO ? 'critical' : ratio >= CONTEXT_WARN_RATIO ? 'warn' : 'normal'
    const tokens = `${usedTokens.toLocaleString('zh-CN')} tokens`
    const percent = formatContextPercent(ratio)
    return {
      turnId,
      ratio,
      tier,
      summary: ratio === null ? tokens : percent,
      description: ratio === null ? `${tokens}，窗口上限未知` : `${tokens} · ${percent}`
    }
  })

  return (
    <section className="ctx-drawer-block ctx-history" aria-label="逐轮上下文">
      <div className="ctx-drawer-top">
        <span className="ctx-drawer-title">逐轮上下文</span>
        <span className="ctx-history-count">最近 {samples.length} 个采样回合</span>
      </div>
      <div className="ctx-history-chart" aria-hidden="true">
        {samples.map(({ turnId, ratio, tier }) => (
          <div className="ctx-history-column" key={turnId}>
            <span className={`ctx-history-bar is-${tier}`} style={ratio === null ? undefined : { height: `${Math.min(1, ratio) * 100}%` }} />
          </div>
        ))}
      </div>
      <div className="ctx-drawer-meta ctx-history-axis">
        <span>较早</span>
        <span>最近采样 {samples.at(-1)?.summary}</span>
      </div>
      <details className="ctx-history-details">
        <summary>每轮最近一次上报的窗口占用</summary>
        <ol>
          {samples.map(({ turnId, description }) => <li key={turnId}>{description}</li>)}
        </ol>
      </details>
    </section>
  )
}
