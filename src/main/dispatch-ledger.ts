/**
 * 主进程侧派单账加密摘要助手（使用 node:crypto，仅供 src/main/** 与 smoke 消费）。
 * 与 src/shared/dispatch-identity.ts 解耦，保证共享契约零 Node 依赖。
 */
import { createHash } from 'node:crypto'

export const DISPATCH_REQUEST_KEY_VERSION = 1 as const
export const DISPATCH_PROMPT_DIGEST_HEX_LEN = 16

export interface DispatchRequestKeyInput {
  leaderTaskId: string
  requestSpanId: string
  segmentId: string
  /** 解析后的实际目标 agentId（未绑定具体 agent 时传规范化后的目标标识） */
  agentId: string
  prompt: string
}

/**
 * 计算 P-1 候选匹配键（requestKeyVersion = 1）：
 * `sha256(JSON.stringify([leaderTaskId, requestSpanId, segmentId, agentId, prompt]))`。
 *
 * 刻意不包含 `runId`：跨 Run 重发同一请求可命同键以记录 `shadowOf` 观测证据，
 * 但 P-1 仅作记录，不参与任何建单、复用或收编判定。
 */
export function computeDispatchRequestKey(input: DispatchRequestKeyInput): string {
  return createHash('sha256')
    .update(JSON.stringify([
      input.leaderTaskId,
      input.requestSpanId,
      input.segmentId,
      input.agentId,
      input.prompt
    ]))
    .digest('hex')
}

/** 计算派单正文摘要：sha256 前 16 位小写 hex */
export function computePromptDigest(prompt: string): string {
  return createHash('sha256')
    .update(prompt)
    .digest('hex')
    .slice(0, DISPATCH_PROMPT_DIGEST_HEX_LEN)
}
