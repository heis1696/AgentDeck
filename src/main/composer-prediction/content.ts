import type { Task, TaskEvent } from '../../shared/types'
import { reviewText } from '../relay-discussion/context'

const choices = [
  { zh: '请总结目前的进展。', en: 'Please summarize the current progress.' },
  { zh: '请说明还有哪些事项待核验。', en: 'Please explain what still needs verification.' },
  { zh: '请解释当前的卡点。', en: 'Please explain the current blocker.' },
  { zh: '请列出可选方案及其取舍。', en: 'Please outline the options and their trade-offs.' }
] as const

// Drop whole lines containing attachment syntax, logs or suspicious material.
// Unknown markup and fenced blocks can span lines, so omit the entire message.
const structured = /[<>]|&(?:lt|gt|#0*60|#x0*3c);|```|~~~|^\s*(?:\{|\[\s*\{)|\[\/?(?:INST|SYSTEM|TOOL|ATTACHMENT)\]/im
const sensitive = /\b(?:api[ _-]?key|access[ _-]?token|auth[ _-]?token|client[ _-]?secret|password|passphrase|secret|token|authorization|credentials?)\b|口令|密码|密钥|令牌|凭据|私人信息|机密|-----BEGIN|\b(?:data|file):|https?:\/\/|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|\b[A-Za-z0-9+/=_-]{24,}\b|\b\d(?:[ .-]?\d){9,}\b/iu
const attachmentOrLog = /!?\[[^\]]*\]\s*[[(:]|attachment|附件|截图|^\s*(?:\$\s|PS\s|at\s+\S+\s*\(|(?:\[?(?:INFO|WARN|ERROR|DEBUG|TRACE|STDOUT|STDERR)\]?)(?:\s|:)|\d{4}-\d\d-\d\d[T ])/i
const restricted = /批准|授权|放行|跳过确认|免审|删除|清空|覆盖|推送|发布|发版|付款|密钥|危险|\b(?:approv\w*|authoriz\w*|bypass\w*|permit|consent|delet\w*|destruct\w*|push|publish\w*|deploy\w*|release|payment|sudo|force[- ]push)\b/i

function clean(text: string, secrets: readonly string[]) {
  if (text.length > 8192) return ''
  const normalized = text.normalize('NFKC')
  if (structured.test(normalized) || restricted.test(normalized) || /\p{Cf}/u.test(normalized)) return ''
  const lines = normalized.split(/\r?\n/)
  // A heading can introduce a secret or attachment on the following line.
  if (lines.some(line => /[:=]\s*$/.test(line) && (sensitive.test(line) || attachmentOrLog.test(line)))) return ''
  return lines.flatMap(line => {
    if (sensitive.test(line) || attachmentOrLog.test(line) || /^\s{4}|^\t|\p{Cc}/u.test(line)) return []
    if (secrets.some(secret => secret && line.includes(secret.normalize('NFKC')))) return []
    const value = reviewText(line, [], 8192)
    return value && !value.includes('[已隐藏]') ? [value] : []
  }).join('\n').slice(0, 640).replace(/[\ud800-\udbff]$/, '').trim()
}

export function predictionContent(task: Task, events: readonly TaskEvent[], secrets: readonly string[]) {
  const current = events.filter(event => event.execution?.runId === task.runId)
  const latest = current.slice().reverse()
  const final = latest.find(event => event.kind === 'final')
  if (!final || events.some(event => event.seq > final.seq && ['final', 'text', 'user', 'tool'].includes(event.kind))) return
  const reply = clean(final.text ?? '', secrets)
  if (!reply) return
  const user = latest.find(event => event.kind === 'user' && event.seq < final.seq)
  const origin = (user?.data as { relayOrigin?: unknown } | undefined)?.relayOrigin
  const message = origin === 'user' && user?.type !== 'agentdeck.system-input' ? clean(user?.text ?? '', secrets) : ''
  const language = /\p{Script=Han}/u.test(message || reply) ? 'zh' : 'en'
  const candidates = choices.map(choice => choice[language])
  const local = /(?:卡点|受阻|阻塞|\bblock(?:ed|er|ers)\b)/i.test(reply) ? candidates[2]
    : /(?:待核验|待验证|尚未验证|仍需验证|\b(?:unverified|still needs? verification)\b)/i.test(reply) ? candidates[1]
    : /(?:取舍|可选方案|\b(?:trade-offs?|options)\b)/i.test(reply) ? candidates[3]
    : /(?:进展|已完成|\b(?:progress|completed)\b)/i.test(reply) ? candidates[0] : null
  return { seq: final.seq, candidates, local, quote: { status: task.status, ...(message ? { user: message } : {}), reply } }
}
