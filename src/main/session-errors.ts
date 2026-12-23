/**
 * 会话失效错误判定（续聊与会议共用，纯函数零依赖）。
 *
 * 仅当错误文本明确表示远端会话/对话/线程「不存在、已销毁、已过期、谱系失效或格式无效」时判真；
 * 临时错误（503 无可用账号、429 限流、模型不存在 404、鉴权、配额、网络断连、超时、进程启动失败、
 * 中止/取消/本地关闭）一律判假——调用方绝不据此销毁 sessionId 重建会话（否则丢上下文）。
 *
 * 文案依据对 7 个后端（claude / codex / opencode / zcode / agy / pi / workbuddy）的实测：
 * - claude & workbuddy:  `No conversation found with session ID: <id>`
 * - codex:               `Error: thread/resume: ... no rollout found for thread id <id> (code -32600)`（另兼容 `thread not found`）
 * - opencode:            `OpenCode POST /session/<id>/prompt_async failed: HTTP 404` / `Session not found` /
 *                        `Resource not found: .../storage/session/...`
 * - zcode:               `project.session-lineage-invalid` / `Session not found: <id>` /
 *                        `v4 command session not found: <id>` / `Persisted child session not found: <id>`
 * - agy:                 `conversation "<id>" not found`
 * - pi:                  `No session found matching '<id>'` / `Session file is not a valid ... session: <path>`
 * - workbuddy:           `Invalid session ID format: "<id>"`
 * - 宿主内部:             `无会话可恢复`、`会话不存在`、`会话已失效/已过期/已销毁/已删除`
 */

/** 明确的会话级「不存在 / 已失效 / 格式无效」文案特征（不含 closed/disconnected 等本地连接关闭词） */
const SESSION_MISSING_RE = new RegExp(
  [
    'no\\s+(?:conversation|session|thread|rollout)\\s+found',
    '(?:session|conversation|thread)s?\\s+not\\s+found',
    '(?:session|conversation|thread)\\s+(?:["\u201c\u2018\'][^"\u201d\u2019\']*["\u201d\u2019\']|\\S+)\\s+not\\s+found',
    'session-lineage-invalid',
    'not\\s+a\\s+valid\\s+(?:[\\w-]+\\s+)?session',
    'session\\s+file\\s+is\\s+not\\s+valid',
    'invalid\\s+session(?:\\s+id)?(?:\\s+format)?',
    'session\\s+(?:id\\s+)?(?:expired|deleted|missing|gone|destroyed|invalid(?:ated)?)',
    '(?:session|conversation|thread)\\s+(?:does\\s+not\\s+exist|no\\s+longer\\s+exists|has\\s+been\\s+(?:deleted|destroyed|expired)|was\\s+(?:deleted|destroyed))',
    '无会话可恢复|会话不存在|会话已(?:失效|过期|销毁|删除)'
  ].join('|'),
  'i'
)

/** 会话路径语境：/session/<id>/…、/sessions/…、/conversations/…、/threads/…（兼容 Windows 反斜杠） */
const SESSION_PATH_RE = /[\\/](?:sessions?|conversations?|threads?)[\\/][^\s"“”]+/i

/** 会话 HTTP 语境：HTTP 404 / status code 404 后紧跟 session|conversation|thread */
const SESSION_HTTP_404_RE = /(?:HTTP\s*404|status(?:\s*code)?\s*[:=]?\s*404)\s*[:,-]?\s*(?:session|conversation|thread)\b/i

/** 明确的非会话 404（模型/提供方/端点/路由/工具/账号/文件/命令等 not found） */
const NON_SESSION_404_RE = /(?:model|provider|endpoint|route|tool|mcp|account|file|command|user|org|project|workspace|repo(?:sitory)?)[\s_-]+not[\s_-]+found/i

/** 判定错误文本是否表示远端会话已失效（不存在/已销毁/已过期/谱系失效/格式无效） */
export function isSessionInvalidError(error: string | undefined | null): boolean {
  if (!error) return false
  const text = String(error)
  if (SESSION_MISSING_RE.test(text)) return true
  if (SESSION_HTTP_404_RE.test(text)) return true
  // 404 必须带明确的会话路径或会话 HTTP 语境，且排除非会话 404（model/provider/tool not found 等）
  if (/resource\s+not\s+found/i.test(text) && SESSION_PATH_RE.test(text)) return true
  if (/\b404\b/.test(text) && SESSION_PATH_RE.test(text) && !NON_SESSION_404_RE.test(text)) return true
  return false
}
