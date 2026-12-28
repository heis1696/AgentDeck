// 委派协议：领队 agent 的内置能力。
// 领队系统提示告知队员名单与 <delegate> 标记语法；运行时截获标记 → 并行执行子任务 →
// 结果回灌 → 领队继续。循环直到领队不再派发。任何支持续聊的后端都适用。
// 提示词文案集中在 src/main/prompts/delegation.ts；实现在 delegate/，本文件只做转出口。
export { parseThinkingAttr, parseSparseAttr, parseDelegates, findUnmatchedDelegateOpens, unmatchedDelegateOpenReason, stripDelegates, parseConsults, stripConsults, parseConsultsMerged, parseInvestigates, stripInvestigates, parseInvestigatesMerged, findUnmatchedConsultOpens, findUnmatchedInvestigateOpens, unmatchedConsultOpenReason, unmatchedInvestigateOpenReason, parseContinue, parseContinueMerged, stripContinue, parseDelegatesMerged, sanitizeChildPrompt, parseRoundNotes, stripRoundNotes, parseReviews, stripReviews } from './delegate/protocol'
export type { SparseParseResult } from './delegate/protocol'
export { GIT_REPORT_SECTION_MAX_CHARS, buildGitReportSection, WRITE_SCOPE_OUT_OF_SCOPE_MAX_ITEMS, formatWriteScopeReportSection, commitLossReportNote, buildChildReportBody } from './delegate/report'
export type { ChildReportBodyInput } from './delegate/report'
export { MAX_TOTAL_ROUNDS, MAX_DEPTH } from './delegate/limits'

// 协作类型定义在 collab-types.ts；此处转出口供旧导入路径沿用
export type { DelegateCall, ConsultCall, InvestigateCall, ContinueCall, AgentLike, RoundNote, ReviewCall } from './collab-types'

// 拒因摘录标记、回灌界与协议字面量转义由提示词/预算纯模块单源定义；此处转出口供 runner/smoke 沿用旧导入路径
export { DELEGATE_REJECT_EXCERPT_MARK, REPORT_INLINE_MAX } from './prompts'
export { escapeProtocolLiterals } from './execution/feedback-budget'

export type { IssueCommentLike, DelegationContext, DelegationOutcome, DelegationLoopState, DelegationAdoptResult, DelegationWaitResult, DelegationSession } from './delegate/types'
export { ancestorBudget, delegateChildBranch } from './delegate/budget'
export { createDelegationSession } from './delegate/session'
export { runDelegationLoop } from './delegate/loop'
