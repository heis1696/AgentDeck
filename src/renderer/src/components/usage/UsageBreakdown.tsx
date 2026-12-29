import { memo } from 'react'
import { Calculator, Coins, Gauge, Layers } from 'lucide-react'
import type { UsageAggregate } from '../../../../shared/types'
import type { ModelUsageRow, TokenBreakdown } from '../../../../shared/usage-breakdown'
import type { UsagePricing } from '../../../../shared/usage-pricing'
import { fmtTokens } from '../../api'
import { boardReturnMultiplier, formatPicoUsd } from './usageMoney'
import '../../polish/usage-breakdown.css'

/** 五类互斥 Token 的展示元数据：键、中文标签与语义色 class（色值映射在 polish/usage-breakdown.css） */
export interface UsageCategoryMeta {
  key: keyof TokenBreakdown
  label: string
  className: string
}

export const USAGE_CATEGORIES: readonly UsageCategoryMeta[] = [
  { key: 'freshInput', label: '新输入', className: 'ub-cat-fresh' },
  { key: 'cacheRead', label: '缓存读取', className: 'ub-cat-cache-read' },
  { key: 'cacheWrite', label: '缓存写入', className: 'ub-cat-cache-write' },
  { key: 'visibleOutput', label: '可见输出', className: 'ub-cat-output' },
  { key: 'reasoning', label: '推理', className: 'ub-cat-reasoning' }
]

/** 模型行数硬上限：只截断展示并注明余量，绝不溢出撑破面板 */
const MAX_MODEL_ROWS = 8

/** 费用展示：固定两位小数千位分组（$3.42 / $1,234.56）；非有限值按 0 处理 */
export function fmtCostUsd(usd: number | undefined): string {
  const value = typeof usd === 'number' && Number.isFinite(usd) && usd > 0 ? usd : 0
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

const finiteNonNeg = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

const categoryOf = (source: Partial<TokenBreakdown>, key: keyof TokenBreakdown): number | undefined =>
  finiteNonNeg(source[key])

/** 已明确上报且大于 0 的类别分片（0 与缺失都不占条），供互斥堆叠条与模型行复用 */
interface CategorySlice { key: keyof TokenBreakdown; label: string; className: string; value: number }

function slicesOf(source: Partial<TokenBreakdown>): CategorySlice[] {
  return USAGE_CATEGORIES
    .map((meta) => ({ ...meta, value: categoryOf(source, meta.key) ?? -1 }))
    .filter((slice) => slice.value > 0)
}

/** 明确上报（含 0）的类别数：用于「按 N/5 类明细统计」的覆盖率说明 */
function knownCategoryCount(source: Partial<TokenBreakdown>): number {
  return USAGE_CATEGORIES.filter((meta) => categoryOf(source, meta.key) !== undefined).length
}

/** 占比文案：与失败率同口径（<1 显示 '<1'） */
const shareText = (part: number, whole: number): string => {
  if (whole <= 0) return '0'
  const pct = (part / whole) * 100
  return pct > 0 && pct < 1 ? '<1' : String(Math.round(pct))
}

/** 模型行总量：优先显式 totalTokens，缺失时回退五类分项之和；两者皆无视为无效行 */
function rowTotal(row: ModelUsageRow): number {
  const explicit = finiteNonNeg(row.totalTokens)
  if (explicit && explicit > 0) return explicit
  return USAGE_CATEGORIES.reduce((sum, meta) => sum + (categoryOf(row, meta.key) ?? 0), 0)
}

/** 估算卡口径（⑰ §3.3 双轨计价）：「已上报费用」（客户端实报）与「API 等价估算」（目录折算）是两条独立轨道，
 *  绝不互相替代或相加；估算缺可核验单价时按缺价说明（或整个缺省），绝不拿实报金额顶上。 */
interface EstimateView {
  figure: string
  sub?: string
  note?: string
}

function validCoverage(coverage?: { covered: number; total: number }): boolean {
  return !!coverage && Number.isSafeInteger(coverage.covered) && coverage.covered > 0 &&
    Number.isSafeInteger(coverage.total) && coverage.covered <= coverage.total
}

function estimateView(pricing: UsagePricing | undefined): EstimateView | undefined {
  if (pricing === null || typeof pricing !== 'object') return undefined
  const est = pricing.estimatedApiEquivalent
  const version = typeof est?.pricingVersion === 'string' && est.pricingVersion.trim().length > 0
    ? est.pricingVersion.trim()
    : undefined
  const figure = est ? formatPicoUsd(est.pico) : undefined
  if (!est || est.currency !== 'USD' || !version || figure === undefined || !validCoverage(est.coverage)) {
    // 缺估算或 pico 非契约形态：按缺价说明展示，绝不用实报金额顶替
    return { figure: '—', sub: '缺少可核验的模型单价' }
  }
  const { covered, total } = est.coverage
  const note = est.pico === '0' || covered !== total ? undefined : boardReturnMultiplier(pricing.boardReturnHundredths)
  return {
    figure,
    sub: `覆盖 ${covered} / ${total} 次运行 · 估算版本 ${version}`,
    // 「仅 AgentDeck 内，至少 X 倍」只在有有效估算与套餐花费时出现，不做套餐 / 账号建议
    note: note ? `仅 AgentDeck 内，至少 ${note} 倍` : undefined
  }
}

/** 用量构成面板（⑭ §7.2 / ⑰ §3.3）：费用实报覆盖率 / API 等价估算 / 缓存命中率 / 五类互斥 Token 堆叠 / 按模型分色堆叠。
 *  只消费 summary.totals 与 summary.pricing 上现成的可选字段：无明细、无费用、旧快照一律缺省展示，
 *  绝不编造数字，也绝不把「实报 $0」与「未知」混为一谈。 */
export const UsageBreakdown = memo(function UsageBreakdown({ totals, pricing }: { totals: UsageAggregate; pricing?: UsagePricing }) {
  const runs = Math.max(0, totals.runs ?? 0)
  if (runs === 0) return null
  const estimate = estimateView(pricing)
  const reported = pricing?.reportedCost
  const precise = reported?.currency === 'USD' && validCoverage(reported.coverage) && reported.coverage.total === runs
    ? formatPicoUsd(reported.pico) : undefined
  const tasksWithCost = precise !== undefined ? reported?.coverage.covered : finiteNonNeg(totals.tasksWithCost)
  const cacheRead = categoryOf(totals, 'cacheRead')
  const cacheInputTokens = finiteNonNeg(totals.cacheInputTokens)
  const slices = slicesOf(totals)
  const knownCategories = knownCategoryCount(totals)
  const breakdownTotal = slices.reduce((sum, slice) => sum + slice.value, 0)
  const models = (Array.isArray(totals.modelUsage) ? totals.modelUsage : []).filter(
    (row) => typeof row?.model === 'string' && row.model.trim().length > 0 && rowTotal(row) > 0
  )
  const modelMax = models.length ? Math.max(...models.map(rowTotal)) : 0
  const hasCostCoverage = tasksWithCost !== undefined
  const hasCacheRate = cacheRead !== undefined || cacheInputTokens !== undefined
  // 旧快照或毫无明细：整个面板不渲染，不占位也不编造（pricing 单独上报时也要留住面板）
  if (!hasCostCoverage && !hasCacheRate && !slices.length && !models.length && !estimate) return null

  const coverageNote = knownCategories >= 5 ? '按上报明细统计' : `按 ${knownCategories}/5 类明细统计`

  // 卡片仅在 tasksWithCost 明确上报时渲染：>0 展示金额（含实报 $0.00），为 0 展示「未知」
  const costFigure = precise ?? (tasksWithCost !== undefined && tasksWithCost > 0 ? fmtCostUsd(totals.costUsd) : '未知')
  const costSub = tasksWithCost !== undefined
    ? `覆盖 ${tasksWithCost} / ${runs} 次运行 · ${shareText(tasksWithCost, runs)}%${tasksWithCost === 0 ? ' · 暂无费用上报' : ''}`
    : ''

  let cacheFigure = '—'
  let cacheSub = '缓存明细未上报'
  let cacheKnown = false
  if (cacheInputTokens !== undefined) {
    if (cacheInputTokens > 0) {
      if (cacheRead !== undefined) {
        // 命中率只建立在「明确上报缓存读」的输入上；展示上限 100%，真实数字保留在副行
        const ratio = Math.min(1, cacheRead / cacheInputTokens)
        cacheFigure = `${(ratio * 100).toFixed(1)}%`
        cacheSub = `读取 ${fmtTokens(cacheRead)} / 可统计输入 ${fmtTokens(cacheInputTokens)}`
        cacheKnown = true
      } else {
        cacheSub = `可统计输入 ${fmtTokens(cacheInputTokens)} · 缓存读取未上报`
      }
    } else {
      cacheSub = '没有可统计输入的运行 · 命中率不适用'
    }
  } else if (cacheRead !== undefined) {
    cacheSub = '可统计输入未上报 · 命中率不适用'
  }

  const barAria = slices.length
    ? `${slices.map((slice) => `${slice.label} ${fmtTokens(slice.value)}`).join('、')}，共 ${fmtTokens(breakdownTotal)} tokens`
    : ''

  const rowsWithoutDetails = models.filter((row) => !slicesOf(row).length).length
  const hiddenModels = Math.max(0, models.length - MAX_MODEL_ROWS)

  return <section className="us-panel ub-panel" data-usage-breakdown>
    <div className="us-panel-head">
      <h3><Layers size={13} className="us-hicon" />消耗构成</h3>
      <span className="us-subtle">{coverageNote}</span>
    </div>
    <div className="ub-metrics">
      {hasCostCoverage ? (
        <div className="ub-metric" data-ub-cost>
          <span className="ub-metric-label"><Coins size={12} aria-hidden="true" />已上报费用</span>
          <span className={`ub-metric-figure${tasksWithCost > 0 ? '' : ' is-unknown'}`} title={costFigure} data-ub-cost-figure>{costFigure}</span>
          <span className="ub-metric-sub" data-ub-cost-sub>{costSub}</span>
        </div>
      ) : null}
      {estimate ? (
        <div className="ub-metric" data-ub-estimate>
          <span className="ub-metric-label"><Calculator size={12} aria-hidden="true" />API 等价估算</span>
          <span className={`ub-metric-figure${estimate.figure === '—' ? ' is-unknown' : ''}`} title={estimate.figure} data-ub-estimate-figure>{estimate.figure}</span>
          {estimate.sub ? <span className="ub-metric-sub" title={estimate.sub} data-ub-estimate-sub>{estimate.sub}</span> : null}
          {estimate.note ? <span className="ub-est-note" data-ub-estimate-note>{estimate.note}</span> : null}
        </div>
      ) : null}
      {hasCacheRate ? (
        <div className="ub-metric" data-ub-cache>
          <span className="ub-metric-label"><Gauge size={12} aria-hidden="true" />缓存命中率</span>
          <span className={`ub-metric-figure${cacheKnown ? '' : ' is-unknown'}`} data-ub-cache-figure>{cacheFigure}</span>
          <span className="ub-metric-sub" data-ub-cache-sub>{cacheSub}</span>
        </div>
      ) : null}
    </div>
    {slices.length ? (
      <>
        <div className="ub-bar" role="img" aria-label={barAria} data-ub-bar>
          {slices.map((slice) => (
            <i key={slice.key} className={slice.className} style={{ width: `${Math.max(2, (slice.value / breakdownTotal) * 100)}%` }} />
          ))}
        </div>
        <div className="ub-legend" data-ub-legend>
          {slices.map((slice) => (
            <span key={slice.key}>
              <i className={slice.className} aria-hidden="true" />
              {slice.label} <b>{fmtTokens(slice.value)}</b>
            </span>
          ))}
        </div>
      </>
    ) : null}
    {models.length ? (
      <div className="ub-models" data-ub-models>
        <div className="ub-models-head">
          <b>模型用量</b>
          <small>按上报明细统计</small>
        </div>
        {models.slice(0, MAX_MODEL_ROWS).map((row) => {
          const total = rowTotal(row)
          const rowSlices = slicesOf(row)
          const ariaDetails = rowSlices.length
            ? rowSlices.map((slice) => `${slice.label} ${fmtTokens(slice.value)}`).join('、')
            : '仅总量，无分类明细'
          const rowCost = finiteNonNeg(row.costUsd)
          return (
            <div
              className="ub-model-row"
              key={row.model}
              data-model={row.model}
              role="img"
              aria-label={`${row.model} ${fmtTokens(total)} tokens：${ariaDetails}${rowCost !== undefined ? `，${fmtCostUsd(rowCost)}` : ''}`}
            >
              <span className="ub-model-name" title={row.model}>{row.model}</span>
              <span className="ub-model-track" aria-hidden="true">
                <span className="ub-model-fill" style={{ width: `${Math.max(4, (total / modelMax) * 100)}%` }}>
                  {rowSlices.length
                    ? rowSlices.map((slice) => (
                      <i key={slice.key} className={slice.className} style={{ width: `${Math.max(2, (slice.value / total) * 100)}%` }} />
                    ))
                    : <i className="ub-cat-none" style={{ width: '100%' }} />}
                </span>
              </span>
              <b className="ub-model-total" title={`${row.model} 共 ${fmtTokens(total)} tokens${rowCost !== undefined ? ` · ${fmtCostUsd(rowCost)}` : ''}`}>
                {fmtTokens(total)}
                {rowCost !== undefined ? <small className="ub-model-cost"> {fmtCostUsd(rowCost)}</small> : null}
              </b>
            </div>
          )
        })}
        {rowsWithoutDetails > 0 || hiddenModels > 0 ? (
          <small className="ub-models-note" data-ub-models-note>
            {rowsWithoutDetails > 0 ? `${rowsWithoutDetails} 个模型仅上报总量` : ''}
            {rowsWithoutDetails > 0 && hiddenModels > 0 ? ' · ' : ''}
            {hiddenModels > 0 ? `其余 ${hiddenModels} 个模型未展示` : ''}
          </small>
        ) : null}
      </div>
    ) : null}
  </section>
})
