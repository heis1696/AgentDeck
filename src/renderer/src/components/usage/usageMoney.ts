/** pico 级双轨计价的展示工具（AGENT-HUD ⑰ §3.3 第四批）：
 *  - pico = 10^-12 USD，跨 JSON/IPC 只允许非负十进制整数字符串（见 shared/usage-pricing.ts 契约注释）；
 *  - 格式化全程 BigInt，绝不经过 Number：≈$9,007 以上会丢 pico 精度，小值会被舍入误报成 $0.00；
 *  - 非法输入一律返回 undefined，由调用方按「缺价 / 未知」口径处理，绝不编造金额。
 */

const PICO_RE = /^(0|[1-9][0-9]*)$/
const PICO_PER_UNIT = 1_000_000_000_000n // 10^12 pico = 1 USD
/** 严格校验pico 或百分之一倍字符串；非法（缺省、负数、小数、科学计数、非字符串）返回 undefined。 */
export function parsePicoUsd(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || value.length > 256 || !PICO_RE.test(value)) return undefined
  return BigInt(value)
}

/** 千位分组：纯字符串切片，位数不受 Number 安全整数限制 */
function groupDigits(digits: string): string {
  let out = ''
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ','
    out += digits[i]
  }
  return out
}

/** pico（非负十进制整数字符串）→ 展示用美元文本："$12.48"、"$3.00"、"$0.000000001234"。
 *  无损：至少保留两位小数，亚分级精度原样保留（只裁多余的尾零）；整数部分千位分组。
 *  非法输入返回 undefined。 */
export function formatPicoUsd(value: unknown): string | undefined {
  const pico = parsePicoUsd(value)
  if (pico === undefined) return undefined
  if (pico === 0n) return '$0.00'
  const whole = pico / PICO_PER_UNIT
  const frac12 = (pico % PICO_PER_UNIT).toString().padStart(12, '0')
  const frac = frac12.slice(0, 2) + frac12.slice(2).replace(/0+$/, '')
  return `$${groupDigits(whole.toString())}.${frac}`
}

/** The main process already floored the ratio to hundredths of a multiple. */
export function boardReturnMultiplier(hundredths: unknown): string | undefined {
  const scaled = parsePicoUsd(hundredths)
  if (!scaled) return undefined
  const whole = groupDigits((scaled / 100n).toString())
  const fraction = scaled % 100n
  return fraction ? whole + '.' + fraction.toString().padStart(2, '0') : whole
}
