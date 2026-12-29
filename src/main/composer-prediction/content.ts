import type { Task, TaskEvent } from '../../shared/types'
import { reviewText } from '../relay-discussion/context'
import { predictionPrompt } from '../prompts/composer-prediction'

const choices = [
  { zh: '请总结目前的进展。', en: 'Please summarize the current progress.' },
  { zh: '请说明还有哪些事项待核验。', en: 'Please explain what still needs verification.' },
  { zh: '请解释当前的卡点。', en: 'Please explain the current blocker.' },
  { zh: '请列出可选方案及其取舍。', en: 'Please outline the options and their trade-offs.' },
  { zh: '这次验证了哪些场景？', en: 'Which scenarios did you verify?' },
  { zh: '还有哪些场景需要我手动验证？', en: 'Which scenarios still need manual testing?' }
] as const

// Drop whole lines containing attachment syntax, logs or suspicious material.
// Unknown markup and fenced blocks can span lines, so omit the entire message.
const structured = /[<>]|&(?:lt|gt|#0*60|#x0*3c);|```|~~~|^\s*(?:\{|\[\s*\{)|\[\/?(?:INST|SYSTEM|TOOL|ATTACHMENT)\]/im
const sensitive = /\b(?:api[ _-]?key|access[ _-]?token|auth[ _-]?token|client[ _-]?secret|password|passphrase|secret|token|authorization|credentials?)\b|口令|密码|密钥|令牌|凭据|私人信息|机密|-----BEGIN|\b(?:data|file):|https?:\/\/|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|\b[A-Za-z0-9+/=_-]{24,}\b|\b\d(?:[ .-]?\d){9,}\b/iu
const attachmentOrLog = /!?\[[^\]]*\]\s*[[(:]|attachment|附件|截图|^\s*(?:\$\s|PS\s|at\s+\S+\s*\(|(?:\[?(?:INFO|WARN|ERROR|DEBUG|TRACE|STDOUT|STDERR)\]?)(?:\s|:)|\d{4}-\d\d-\d\d[T ])/i
const restricted = /批准|授权|放行|跳过确认|免审|删除|清空|覆盖|推送|发布|发版|付款|密钥|危险|\b(?:approv\w*|authoriz\w*|bypass\w*|permit|consent|delet\w*|destruct\w*|push|publish\w*|deploy\w*|release|payment|sudo|force[- ]push)\b/iu

// Only input may describe test coverage. Output still uses the original restricted pattern.
const testCoverage = /测试覆盖(?=率|范围|(?:了|到)?(?:[各全新旧主要核心关键边界异常正常成败]*(?:用例|场景)|\d+\s*(?:个|条|项)|\s*[,。;:!?、]|\s*$))/gmu
const authorization = /同意执行|确认执行|请确认是否|是否同意|是否允许|是否继续执行|\b(?:permission|allow|confirm execution)\b/iu

function riskyInput(text: string) {
  return highRisk.test(text) || authorization.test(text) || restricted.test(text.replace(testCoverage, '测试'))
}

function clean(normalized: string, secrets: readonly string[]) {
  if (normalized.length > 8192) return ''
  if (structured.test(normalized) || /\p{Cf}/u.test(normalized)) return ''
  const lines = normalized.split(/\r?\n/)
  // A heading can introduce a sensitive value on the following line.
  if (/-----BEGIN [^\n]*PRIVATE KEY-----/i.test(normalized)) return ''
  if (lines.some(line => /[:=][\s*_~`]*$/.test(line) &&
    (sensitive.test(line) || attachmentOrLog.test(line) || riskyInput(line)))) return ''
  return lines.flatMap(line => {
    if (riskyInput(line)) return []
    if (sensitive.test(line) || attachmentOrLog.test(line) || /^\s{4}|^\t|\p{Cc}/u.test(line)) return []
    if (secrets.some(secret => secret && line.includes(secret.normalize('NFKC')))) return []
    const value = reviewText(line, [], 8192)
    return value && !value.includes('[已隐藏]') ? [value] : []
  }).join('\n').slice(0, 640).replace(/[\ud800-\udbff]$/, '').trim()
}

// Same main-task event window handed over by the host (composer-prediction IPC reads 128).
const EVENT_WINDOW = 128
// Recent visible conversation: history entries kept besides the last user message and the final reply.
const HISTORY_LIMIT = 4
const HISTORY_MESSAGE_LIMIT = 240
// A prediction is one short sentence; longer output is rejected outright.
const SUGGESTION_LIMIT = 120

type VisibleMessage = { role: 'user' | 'assistant'; text: string }

function clip(text: string, limit: number) {
  return text.length <= limit ? text : text.slice(0, limit).replace(/[\ud800-\udbff]$/, '').trim()
}

// High-risk topics: consent-shaped one-liners ("continue"/"OK") are never a safe prediction here.
const highRisk = /审批|批准|授权|放行|付费|付款|支付|退款|订单|充值|转账|押金|发票|推送|发布|发版|部署|删除|清空|撤销|回滚|格式化|危险|口令|密钥|令牌|凭据|approv\w*|authoriz\w*|consent|payment|charge|checkout|purchase|refund|billing|delet\w*|destruct\w*|push|publish|deploy|release|revoke|reset/iu
const affirmation = /^(?:好|好的|好吧|好呀|行|行吧|嗯+|哦|噢|哦?k(?:ay)?|ok|okay|yes|yeah|yep|yup|sure|fine|great|good|go|go\s*ahead|继续|请继续|继续吧|接着来|接着做|通过|同意|确认|确认执行|没问题|没毛病|可以|可以呀|就这么办|就这么定|收到|了解|了解了|明白|明白了|懂了|approve[d]?|accept(?:ed)?|agree[d]?|confirm(?:ed)?|continu(?:e|ing)|proceed|done|sounds?\s+good|looks?\s+good)[\s！!。.?？…~]*$/iu
// Pure-consent residue after stripping punctuation/space: "好的，确认吧" must be caught too.
const consentResidue = /^[好行嗯哦噢的吧呀没问题可以就这么办收到了解明白懂了确认同意通过继续批准执行okaysurefinegreatgholdicontinupcmdvfet]+$/iu
// Command and protocol shapes: slash/bang commands, tag protocols, fences, backticks, markdown links, JSON.
const commandLike = /[<>`]|&(?:lt|gt|#0*60|#x0*3c);|```|~~~|^\s*(?:\{|\[\s*\{)|\[\/?(?:INST|SYSTEM|TOOL|ATTACHMENT)\]|!?\[[^\]]*\]\s*\(|^\s*[!／/]/u
// Multi-choice/list shapes: numbered, lettered or bulleted items — a prediction is one sentence, not a menu.
const multiChoice = /(?:^|[\s，,、（(])\d{1,2}\s*[.、)）:：]\s*\p{L}|(?:^|\s)[a-dA-D][.、)）]\s*\p{L}|(?:^|\s)[•·▪‣*◆○●]\s+\S/u

export function predictionContent(task: Task, events: readonly TaskEvent[], secrets: readonly string[]) {
  const recent = events.length > EVENT_WINDOW ? events.slice(-EVENT_WINDOW) : events
  const current = recent.filter(event => event.execution?.runId === task.runId)
  const latest = current.slice().reverse()
  const final = latest.find(event => event.kind === 'final')
  if (!final || recent.some(event => event.seq > final.seq && ['final', 'text', 'user', 'tool'].includes(event.kind))) return
  // Track risk before dropping lines, clipping or deduplicating visible messages.
  let risky = false
  const read = (event: TaskEvent) => {
    const raw = event.text ?? ''
    const normalized = raw.normalize('NFKC')
    if (riskyInput(normalized)) risky = true
    return raw.length > 8192 ? '' : clean(normalized, secrets)
  }
  const reply = read(final)
  if (!reply) return

  // Only provably visible prose is quoted: user messages must come from the user (no system
  // relays, no initial host prompts, no drafts); assistant history only from this run's rendered
  // finals (older runs can be superseded or withdrawn, so stay conservative).
  const visible: VisibleMessage[] = []
  for (const event of recent) {
    if (event.seq >= final.seq) continue
    if (event.kind === 'user') {
      const origin = (event.data as { relayOrigin?: unknown } | undefined)?.relayOrigin
      if (origin !== 'user' || event.type === 'agentdeck.system-input') continue
      const text = clip(read(event), HISTORY_MESSAGE_LIMIT)
      if (text) visible.push({ role: 'user', text })
    } else if (event.kind === 'final' && event.execution?.runId === task.runId) {
      const text = clip(read(event), HISTORY_MESSAGE_LIMIT)
      if (text) visible.push({ role: 'assistant', text })
    }
  }
  // Dedup: a repeated visible text is kept only at its latest position.
  const unique = visible.filter((item, index) => !visible.some((other, otherIndex) =>
    otherIndex > index && other.role === item.role && other.text === item.text))
  let userIndex = -1
  for (let index = unique.length - 1; index >= 0; index--) if (unique[index].role === 'user') { userIndex = index; break }
  const message = userIndex >= 0 ? unique[userIndex].text : ''
  const history = unique.filter((_, index) => index !== userIndex).slice(-HISTORY_LIMIT)

  const language = /\p{Script=Han}/u.test([...history.map(item => item.text), message || reply].join('\n')) ? 'zh' : 'en'
  const candidates = choices.map(choice => choice[language])
  const local = /(?:卡点|受阻|阻塞|\bblock(?:ed|er|ers)\b)/i.test(reply) ? candidates[2]
    : /(?:待核验|待验证|尚未验证|仍需验证|\b(?:unverified|still needs? verification)\b)/i.test(reply) ? candidates[1]
    : /(?:取舍|可选方案|\b(?:trade-offs?|options)\b)/i.test(reply) ? candidates[3]
    : /(?:进展|已完成|\b(?:progress|completed)\b)/i.test(reply) ? candidates[0]
    : /(?:回归|验证|测试|检查|核验|验收)\s*(?:已|全部|均)?\s*通过|修复\s*完成/i.test(reply) ||
      /\b(?:tests?|checks?|verification|regression)\s+(?:have\s+)?passed\b|\bfix\s+complete\b/i.test(reply) ? candidates[4]
    : /验证|回归|测试|冒烟|构建|\b(?:smoke|typecheck|unit tests?)\b/i.test(reply) ? candidates[5] : null
  return { seq: final.seq, local, ...(risky ? { risky } : {}),
    quote: { status: task.status, history, ...(message ? { user: message } : {}), reply } }
}

/** Free-text prediction prompt for the dedicated prediction agent. The quote is already
 * scrubbed material; `style` is the agent's untrusted systemPrompt supplement and is
 * sanitized there before it can join the prompt. */
export function predictionStyle(style: string | undefined, secrets: readonly string[]) {
  if (!style || style.length > 160) return
  const flat = style.normalize('NFKC').replace(/\s+/g, ' ').trim()
  return clean(flat, secrets) === flat ? flat : undefined
}

export function buildPredictionPrompt(content: NonNullable<ReturnType<typeof predictionContent>>, style?: string): string {
  return predictionPrompt(JSON.stringify(content.quote), style)
}

/** Single-line validation shared by native suggestions and custom-model drafts: allow only one
 * short plain sentence; reject multiline, oversized, command/protocol, multi-choice, restricted
 * and sensitive output; never return consent-shaped lines on high-risk topics; dedup against the
 * visible conversation. Checks run on the NFKC view, but the returned one-liner keeps the
 * user's original orthography (full-width punctuation must survive adoption), or null. */
export function acceptPrediction(text: string | null | undefined,
  content: NonNullable<ReturnType<typeof predictionContent>>, secrets: readonly string[]): string | null {
  if (typeof text !== 'string') return null
  const raw = text.trim()
  const normalized = raw.normalize('NFKC').replace(/^[\x22'“”‘’«»「」『』]|[\x22'“”‘’«»「」『』]$/gu, '').trim()
  if (!raw || !normalized || /[\n\r\u2028\u2029]|\p{C}/u.test(normalized)) return null
  const value = raw.replace(/^(?:["'“”‘’«»「」『』])(.+)(?:["'“”‘’«»「」『』])$/u, '$1').trim()
  if (!value || value.normalize('NFKC').length > SUGGESTION_LIMIT) return null
  if (!/\p{L}|\p{N}/u.test(normalized)) return null
  if (commandLike.test(normalized) || multiChoice.test(normalized)) return null
  if (normalized.split(/[；;]/).filter(part => part.trim()).length >= 3) return null
  if (restricted.test(normalized) || sensitive.test(normalized)) return null
  if (secrets.some(secret => secret && normalized.includes(secret.normalize('NFKC')))) return null
  const quote = content.quote
  const visible = [...(quote.user ? [quote.user] : []), quote.reply, ...quote.history.map(item => item.text)]
  if ((content.risky || highRisk.test([quote.status, ...visible].join('\n'))) &&
    (affirmation.test(normalized) || consentResidue.test(normalized.replace(/[\p{P}\p{Z}\s]+/gu, '')))) return null
  if (visible.some(text => text.normalize('NFKC').toLowerCase() === normalized.toLowerCase())) return null
  return value
}
