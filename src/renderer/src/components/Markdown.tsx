// 轻量 Markdown 渲染（结果/最终回复用）
// 领队回复里的四族协议标记统一卡片化（与 delegate.ts 解析同规则）：
//   <delegate to reason>派单</delegate>、<continue start>硬切简报</continue>、
//   <round outcome reason/>自评、<review of verdict note/>审核
// 围栏代码块走内置高亮器（零依赖）+ 语言标签 + 一键复制卡片
import { Children, cloneElement, isValidElement, memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ChatImage, ChatLink, ChatText, InlineCode, SplitCode } from './ChatResources'
import { ui } from '../ui/interaction-center'
import { AlertTriangle, BrainCircuit, Check, CheckCircle2, ChevronRight, CornerDownRight, Copy, FastForward, FileEdit, Info, Lightbulb, Lock, MessageSquare, PauseCircle, RotateCcw, Search, ShieldAlert, ShieldCheck, Sparkles, StickyNote, Zap } from 'lucide-react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { RelayConclusionStatus } from '../../../shared/family'
import type { BorrowGrant, BorrowMode } from '../../../shared/borrow'
import { codeRangeAt, collectCodeRanges, type CodeRange } from '../utils/markdownCodeRanges'

const REMARK_PLUGINS = [remarkGfm]
const MAX_HIGHLIGHT_CHARS = 48_000
const MAX_HIGHLIGHT_LINES = 1500

// 协议标签统一识别（宽容版）：delegate / continue 成对，round / review 自闭合（漏写斜杠也认）。
// 只要文本里出现协议标签，就一定在进入 ReactMarkdown 前被消费成卡片/芯片——本项目未启用
// rehype-raw，原始 HTML 节点不被渲染，且 CommonMark 的 HTML block 会一路吞到下一个空行，
// 正文会整段消失。旧实现先按 DELEGATE_RE.split 再对普通片段二次扫描，两处都要求"完整匹配"，
// 未闭合 / 缺 to 的标记会原样漏进 ReactMarkdown；且非贪婪体会让未闭合的开标签认领后方真实
// 派的闭合标签（幻影吞单），把后面的卡片和正文一起吞掉。
const PROTOCOL_TAG_RE = /<(\/)?(delegate|continue)\b[^>]*>|<(round|review)\b[^>]*?\/?>/g
// MCP / 非协议正文禁扫卡片时的裸标签转义集：一并覆盖 consult / investigate，避免被 react-markdown 当原始 HTML 静默吞掉
const BARE_PROTOCOL_TAG_RE = /<(\/)?(delegate|continue|consult|investigate)\b[^>]*>|<(round|review)\b[^>]*?\/?>/g
// 同类标签查找：body 内若先撞到同类开标签，说明前一个标记未闭合，不能再认领后面的闭合标签
const FAMILY_RE: Record<string, RegExp> = {
  delegate: /<(\/)?delegate\b[^>]*>/g,
  continue: /<(\/)?continue\b[^>]*>/g
}
const DELEGATE_TO_RE = /\bto\s*=\s*"([^"]*)"/
const DELEGATE_REASON_RE = /\breason\s*=\s*"([^"]*)"/
// 无 to 的委派降级卡片 / 未闭合标记的提示文案
const TRUNCATED_HINT = '未闭合'
const CONTINUE_START_RE = /\bstart\s*=\s*"([^"]*)"/
const CONTINUE_MODE_RE = /\bmode\s*=\s*["']([^"']*)["']/
const ROUND_OUTCOME_RE = /\boutcome\s*=\s*"([^"]*)"/
const ROUND_REASON_RE = /\breason\s*=\s*"([^"]*)"/
const REVIEW_OF_RE = /\bof\s*=\s*"([^"]*)"/
const REVIEW_VERDICT_RE = /\bverdict\s*=\s*"([^"]*)"/
const REVIEW_NOTE_RE = /\bnote\s*=\s*"([^"]*)"/
const EXCERPT_MAX = 60

// 属性抓取（对整个开标签文本跑一次，取首引号值）
function tagAttr(source: string, re: RegExp): string | undefined {
  return re.exec(source)?.[1]
}

// 指令首行摘要：压缩空白后截约 60 字，超长补省略号
function excerptOf(prompt: string): string {
  const firstLine = (prompt.trim().split('\n')[0] ?? '').replace(/\s+/g, ' ').trim()
  return firstLine.length > EXCERPT_MAX ? `${firstLine.slice(0, EXCERPT_MAX)}…` : firstLine
}

// 委派卡片：头部展示目标队员与理由，指令体折叠展示（不跑 Markdown，保留换行）。
// truncated：标记未闭合（流式被截断）时展开正文并提示，避免被吞进来的内容藏在折叠区里看不到。
export function DelegateCard({ to, reason, prompt, truncated, status, onEnter, onSplit }: {
  to: string
  reason?: string
  prompt: string
  truncated?: boolean
  status?: string
  onEnter?: () => void
  onSplit?: () => void
}) {
  const body = prompt.trim()
  const excerpt = excerptOf(body)
  return (
    <div className="delegate-card">
      <div className="delegate-card-head">
        <span className="delegate-card-icon"><Zap size={12} aria-hidden="true" /></span>
        <span className="delegate-card-tag">委派</span>
        <span className="delegate-card-to" title={to}>{to}</span>
        <span className="delegate-card-arrow">→</span>
        {reason ? <span className="delegate-card-reason">· {reason}</span> : null}
        {truncated ? <span className="delegate-card-reason" title="协议标记未闭合，以下内容按原文展示">{`· ${TRUNCATED_HINT}`}</span> : null}
        {status && <span className={`proto-live-status status-${status}`}>{status === 'running' ? '执行中' : status === 'done' ? '已完成' : status === 'failed' ? '失败' : status === 'cancelled' ? '已取消' : '排队中'}</span>}
        {(onEnter || onSplit) && (
          <span className="proto-live-actions">
            {onEnter && <button type="button" className="council-card-open" onClick={onEnter}>进入查看</button>}
            {onSplit && <button type="button" className="council-card-open" onClick={onSplit}>分屏</button>}
          </span>
        )}
      </div>
      <details className="delegate-card-body" open={truncated ? true : undefined}>
        <summary>
          <ChevronRight size={12} className="protocol-card-caret" aria-hidden="true" />
          <span className="delegate-card-summary-label">子任务指令</span>
          {excerpt ? <span className="delegate-card-excerpt">{excerpt}</span> : null}
        </summary>
        <pre>{body}</pre>
      </details>
    </div>
  )
}

// 领队追问卡片：对已派子单的追加指令（复用 .delegate-card 基座，紫色徽标语义区分）
export function FollowUpCard({ to, reason, prompt, status, onEnter, onSplit }: {
  to: string
  reason?: string
  prompt: string
  status?: string
  onEnter?: () => void
  onSplit?: () => void
}) {
  const body = prompt.trim()
  const excerpt = excerptOf(body)
  return (
    <div className="delegate-card delegate-card-followup">
      <div className="delegate-card-head">
        <span className="delegate-card-icon"><CornerDownRight size={12} aria-hidden="true" /></span>
        <span className="delegate-card-tag">追问</span>
        <span className="delegate-card-to" title={to}>{to}</span>
        <span className="delegate-card-arrow">→</span>
        {reason ? <span className="delegate-card-reason">· {reason}</span> : null}
        {status && <span className={`proto-live-status status-${status}`}>{status === 'running' ? '执行中' : status === 'done' ? '已完成' : status === 'failed' ? '失败' : status === 'cancelled' ? '已取消' : '排队中'}</span>}
        {(onEnter || onSplit) && (
          <span className="proto-live-actions">
            {onEnter && <button type="button" className="council-card-open" onClick={onEnter}>进入查看</button>}
            {onSplit && <button type="button" className="council-card-open" onClick={onSplit}>分屏</button>}
          </span>
        )}
      </div>
      <details className="delegate-card-body">
        <summary>
          <ChevronRight size={12} className="protocol-card-caret" aria-hidden="true" />
          <span className="delegate-card-summary-label">追问指令</span>
          {excerpt ? <span className="delegate-card-excerpt">{excerpt}</span> : null}
        </summary>
        <pre>{body || '（无内容）'}</pre>
      </details>
    </div>
  )
}

// 属性解析失败（缺 to）时的降级卡片：不崩、不露原始标签，指令整段按纯文本展示
function DelegateFallbackCard({ prompt, truncated }: { prompt: string; truncated?: boolean }) {
  const body = prompt.trim()
  const excerpt = excerptOf(body)
  return (
    <div className="delegate-card">
      <div className="delegate-card-head">
        <span className="delegate-card-icon"><Zap size={12} aria-hidden="true" /></span>
        <span className="delegate-card-tag">委派</span>
        <span className="delegate-card-reason">未指明成员</span>
        {truncated ? <span className="delegate-card-reason" title="协议标记未闭合，以下内容按原文展示">{`· ${TRUNCATED_HINT}`}</span> : null}
      </div>
      <details className="delegate-card-body" open={truncated ? true : undefined}>
        <summary>
          <ChevronRight size={12} className="protocol-card-caret" aria-hidden="true" />
          <span className="delegate-card-summary-label">子任务指令</span>
          {excerpt ? <span className="delegate-card-excerpt">{excerpt}</span> : null}
        </summary>
        <pre>{body || '（无内容）'}</pre>
      </details>
    </div>
  )
}

// 硬切接力卡片：领队输出 <continue start [mode]> 时，本回合在此硬切新会话，简报是唯一携带物。
// 紫色系对齐看板上已有的「阶段接力」徽章（.badge-handoff）；mode="context" 时展示为同阶段续做。
export function ContinueCard({ start, mode, brief, truncated }: { start?: string; mode?: string; brief: string; truncated?: boolean }) {
  const body = brief.trim()
  const excerpt = excerptOf(body)
  const isContext = mode === 'context'
  return (
    <div className="continue-card">
      <div className="continue-card-head">
        <span className="continue-card-icon"><FastForward size={12} aria-hidden="true" /></span>
        <span className="continue-card-tag">{isContext ? '换会话' : '硬切'}</span>
        <span className="continue-card-title">{isContext ? '同阶段续做' : '阶段接力'}</span>
        <span className="continue-card-mode">{start === 'parked' ? '等你启动' : '自动开始'}</span>
        {truncated ? <span className="continue-card-mode" title="协议标记未闭合，以下内容按原文展示">{TRUNCATED_HINT}</span> : null}
      </div>
      <details className="continue-card-body" open={truncated ? true : undefined}>
        <summary>
          <ChevronRight size={12} className="protocol-card-caret" aria-hidden="true" />
          <span className="continue-card-summary-label">{isContext ? '续做简报' : '交接简报'}</span>
          {excerpt ? <span className="continue-card-excerpt">{excerpt}</span> : null}
        </summary>
        <pre>{body || '（无内容）'}</pre>
      </details>
    </div>
  )
}

// 回合自评：领队每轮回灌后输出的 <round outcome reason/>
const ROUND_LABEL: Record<string, string> = { action: '已行动', no_action: '无动作', failed: '受挫' }
export function RoundChip({ outcome, reason, inline }: { outcome?: string; reason?: string; inline?: boolean }) {
  const known = outcome ? ROUND_LABEL[outcome] : undefined
  return (
    <div className={`round-chip${inline ? ' inline' : ''}${outcome ? ` rc-${outcome}` : ''}`}>
      <span className="round-chip-dot" aria-hidden="true" />
      <span className="round-chip-tag">自评</span>
      <b className="round-chip-outcome">{known ?? outcome ?? '—'}</b>
      {reason ? <span className="round-chip-reason">· {reason}</span> : null}
    </div>
  )
}

// 委派单审核结论：领队对 done 子任务输出的 <review of verdict note/>
export function ReviewChip({ of, verdict, note, inline }: { of?: string; verdict?: string; note?: string; inline?: boolean }) {
  const pass = verdict === 'pass'
  const label = pass ? '通过' : verdict === 'fail' ? '退回' : verdict || '—'
  return (
    <div className={`review-chip${inline ? ' inline' : ''} ${pass ? 'rv-pass' : 'rv-fail'}`}>
      <span className="review-chip-icon" aria-hidden="true">{pass ? <Check size={11} /> : <RotateCcw size={11} />}</span>
      <span className="review-chip-tag">审核</span>
      <b className="review-chip-of">{of || '—'}</b>
      <span className="review-chip-verdict">{label}</span>
      {note ? <span className="review-chip-note">· {note}</span> : null}
    </div>
  )
}

// 跨队长咨询卡片：MCP agentdeck_consult_captain 登记时展示
export function ConsultCard({ to, reason, prompt, status, onEnter, onSplit }: {
  to: string
  reason?: string
  prompt: string
  status?: string
  onEnter?: () => void
  onSplit?: () => void
}) {
  const body = prompt.trim()
  const excerpt = excerptOf(body)
  return (
    <div className="delegate-card delegate-card-consult">
      <div className="delegate-card-head">
        <span className="delegate-card-icon"><MessageSquare size={12} aria-hidden="true" /></span>
        <span className="delegate-card-tag">咨询</span>
        <span className="delegate-card-to" title={to}>{to}</span>
        <span className="delegate-card-arrow">→</span>
        {reason ? <span className="delegate-card-reason">· {reason}</span> : null}
        {status && <span className={`proto-live-status status-${status}`}>{status === 'running' ? '咨询中' : status === 'done' ? '已回复' : status === 'failed' ? '失败' : '排队中'}</span>}
        {(onEnter || onSplit) && (
          <span className="proto-live-actions">
            {onEnter && <button type="button" className="council-card-open" onClick={onEnter}>进入</button>}
            {onSplit && <button type="button" className="council-card-open" onClick={onSplit}>分屏</button>}
          </span>
        )}
      </div>
      <details className="delegate-card-body">
        <summary>
          <ChevronRight size={12} className="protocol-card-caret" aria-hidden="true" />
          <span className="delegate-card-summary-label">咨询问题</span>
          {excerpt ? <span className="delegate-card-excerpt">{excerpt}</span> : null}
        </summary>
        <pre>{body || '（无内容）'}</pre>
      </details>
    </div>
  )
}

// 只读调查卡片：MCP agentdeck_investigate 登记时展示
export function InvestigateCard({ to, reason, prompt, status, onEnter, onSplit }: {
  to: string
  reason?: string
  prompt: string
  status?: string
  onEnter?: () => void
  onSplit?: () => void
}) {
  const body = prompt.trim()
  const excerpt = excerptOf(body)
  return (
    <div className="delegate-card delegate-card-investigate">
      <div className="delegate-card-head">
        <span className="delegate-card-icon"><Search size={12} aria-hidden="true" /></span>
        <span className="delegate-card-tag">调查</span>
        <span className="delegate-card-to" title={to}>{to}</span>
        <span className="delegate-card-arrow">→</span>
        {reason ? <span className="delegate-card-reason">· {reason}</span> : null}
        {status && <span className={`proto-live-status status-${status}`}>{status === 'running' ? '调查中' : status === 'done' ? '已完成' : status === 'failed' ? '失败' : '排队中'}</span>}
        {(onEnter || onSplit) && (
          <span className="proto-live-actions">
            {onEnter && <button type="button" className="council-card-open" onClick={onEnter}>进入</button>}
            {onSplit && <button type="button" className="council-card-open" onClick={onSplit}>分屏</button>}
          </span>
        )}
      </div>
      <details className="delegate-card-body">
        <summary>
          <ChevronRight size={12} className="protocol-card-caret" aria-hidden="true" />
          <span className="delegate-card-summary-label">调查指令</span>
          {excerpt ? <span className="delegate-card-excerpt">{excerpt}</span> : null}
        </summary>
        <pre>{body || '（无内容）'}</pre>
      </details>
    </div>
  )
}

// 编外借调卡片：MCP agentdeck_borrow_worker 申请与审批结果留痕
export function BorrowCard({ to, mode, reason, prompt, status, grant, onEnter, onSplit }: {
  to: string
  mode: BorrowMode
  reason?: string
  prompt: string
  status?: 'pending_approval' | 'approved' | 'rejected'
  grant?: BorrowGrant
  onEnter?: () => void
  onSplit?: () => void
}) {
  const body = prompt.trim()
  const excerpt = excerptOf(body)
  const isEdit = mode === 'edit'
  const isRejected = status === 'rejected'
  const statusLabel = status === 'rejected'
    ? '已拒绝'
    : status === 'approved'
      ? grant === 'add_subordinate'
        ? '已批准并加入队员'
        : grant === 'add_consultant'
          ? '已批准（临时队员 + 顾问）'
          : '已批准（本 Issue 临时队员）'
      : '待人工审批'
  return (
    <div className={`delegate-card delegate-card-borrow${isEdit ? ' is-edit' : ''}${isRejected ? ' is-rejected' : ''}`}>
      <div className="delegate-card-head">
        <span className="delegate-card-icon">
          {isEdit ? <FileEdit size={12} aria-hidden="true" /> : status === 'approved' ? <ShieldCheck size={12} aria-hidden="true" /> : <Lock size={12} aria-hidden="true" />}
        </span>
        <span className="delegate-card-tag">借调</span>
        <span className="delegate-card-to" title={to}>{to}</span>
        <span className="borrow-card-mode-pill">{isEdit ? '可改代码' : '只读'}</span>
        {reason ? <span className="delegate-card-reason">· {reason}</span> : null}
        <span className={`proto-live-status status-${isRejected ? 'failed' : status === 'approved' ? 'done' : 'queued'}`}>
          {statusLabel}
        </span>
        {(onEnter || onSplit) && (
          <span className="proto-live-actions">
            {onEnter && <button type="button" className="council-card-open" onClick={onEnter}>进入</button>}
            {onSplit && <button type="button" className="council-card-open" onClick={onSplit}>分屏</button>}
          </span>
        )}
      </div>
      <details className="delegate-card-body">
        <summary>
          <ChevronRight size={12} className="protocol-card-caret" aria-hidden="true" />
          <span className="delegate-card-summary-label">借调指令</span>
          {excerpt ? <span className="delegate-card-excerpt">{excerpt}</span> : null}
        </summary>
        <pre>{body || '（无内容）'}</pre>
      </details>
    </div>
  )
}

// 脑内会议卡片：MCP agentdeck_convene_council 登记时展示议题、参会者提示词与打开会议窗入口
export function CouncilCard({
  topic,
  rounds,
  members,
  onOpen
}: {
  topic: string
  rounds: 1 | 2
  members: Array<{ name: string; backend: string; rolePrompt: string; taskId?: string }>
  onOpen?: () => void
}) {
  return (
    <div className="delegate-card delegate-card-council">
      <div className="delegate-card-head">
        <span className="delegate-card-icon"><BrainCircuit size={12} aria-hidden="true" /></span>
        <span className="delegate-card-tag">脑内会议</span>
        <span className="delegate-card-to" title={topic}>{topic}</span>
        <span className="delegate-card-reason">· {rounds} 轮 · {members.length} 人</span>
        {onOpen && (
          <button type="button" className="council-card-open" onClick={onOpen}>
            打开会议窗口
          </button>
        )}
      </div>
      <div className="council-card-pills">
        {members.map((m) => (
          <span key={m.name} className="council-card-pill">
            <span>{m.name}</span>
            <span className="council-card-member-backend">{m.backend}</span>
          </span>
        ))}
      </div>
      <details className="delegate-card-body">
        <summary>
          <ChevronRight size={12} className="protocol-card-caret" aria-hidden="true" />
          <span className="delegate-card-summary-label">领队设计的参会角色提示词</span>
          <span className="delegate-card-excerpt">{members.map((m) => m.name).join('、')}</span>
        </summary>
        <div className="council-card-member-list">
          {members.map((m) => (
            <div key={m.name} className="council-card-member-item">
              <div className="council-card-member-title">
                <strong>{m.name}</strong>
                <span className="council-card-member-backend">{m.backend}</span>
              </div>
              <pre>{m.rolePrompt}</pre>
            </div>
          ))}
        </div>
      </details>
    </div>
  )
}

// 接力收官申报卡：MCP agentdeck_conclude_relay / Prompt 收官声明落盘后的结构化协议动作，
// 与 ContinueCard 对称——领队对「整单是否完工」的显式三态申报（全部完工 / 施工暂止 / 施工受阻）
const RELAY_CONCLUSION_META: Record<RelayConclusionStatus, { icon: ReactNode; label: string }> = {
  all_done: { icon: <CheckCircle2 size={12} aria-hidden="true" />, label: '收官申报 · 全部完工' },
  paused: { icon: <PauseCircle size={12} aria-hidden="true" />, label: '收官申报 · 施工暂止' },
  blocked: { icon: <AlertTriangle size={12} aria-hidden="true" />, label: '收官申报 · 施工受阻' }
}
export function RelayConclusionCard({ status, summary, completedPhases, remainingPhases }: {
  status: RelayConclusionStatus
  summary: string
  completedPhases?: string[]
  remainingPhases?: string[]
}) {
  const meta = RELAY_CONCLUSION_META[status] ?? RELAY_CONCLUSION_META.blocked
  const hasPhases = !!completedPhases?.length || !!remainingPhases?.length
  return (
    <div className={`relay-conclusion-card is-${status.replace('_', '-')}`}>
      <div className="relay-conclusion-card-head">
        <span className="relay-conclusion-card-icon">{meta.icon}</span>
        <span className="relay-conclusion-card-tag">{meta.label}</span>
      </div>
      <div className="relay-conclusion-card-body">
        <p className="relay-conclusion-card-summary">{summary}</p>
        {hasPhases && (
          <div className="relay-conclusion-card-phases">
            {!!completedPhases?.length && <>
              <span className="relay-conclusion-card-phase-label">已完成阶段：</span>
              {completedPhases.map((phase, index) => <span key={`done-${index}`} className="relay-phase-chip is-done">{phase}</span>)}
            </>}
            {!!remainingPhases?.length && <>
              <span className="relay-conclusion-card-phase-label">剩余阶段：</span>
              {remainingPhases.map((phase, index) => <span key={`rem-${index}`} className="relay-phase-chip is-rem">{phase}</span>)}
            </>}
          </div>
        )}
      </div>
    </div>
  )
}

// 家族临时备注协议芯片：领队/队员经 MCP agentdeck_family_note_* 写入家族备注时，
// 对话流内以紧凑单行芯片提示（与 RoundChip / ReviewChip 同级的轻量协议动作）
export function FamilyNoteChip({ op, noteId, content, authorName }: {
  op: 'add' | 'update' | 'delete'
  noteId?: string
  content?: string
  authorName?: string
}) {
  const label = op === 'add' ? '家族备注 · 追加' : op === 'update' ? '家族备注 · 更新' : '家族备注 · 删除'
  const excerpt = content ? excerptOf(content) : ''
  return (
    <div className="family-note-chip" title={content || noteId}>
      <span className="family-note-chip-icon"><StickyNote size={12} aria-hidden="true" /></span>
      <span className="family-note-chip-tag">{label}</span>
      {authorName ? <span className="family-note-chip-author">{authorName}</span> : null}
      {excerpt ? <span className="family-note-chip-text">{excerpt}</span> : null}
    </div>
  )
}

// 流式过程中的行内标记渲染：Prompt 模式下已完整闭合的协议标记即时卡片化，
// 未闭合的残余文本保持原样（闭合瞬间自动变身）；MCP 模式（parseProtocolTags=false）
// 所有协作动作走结构化事件，正文原样展示、绝不把误写/讨论中的 XML 标签渲染成胶囊。
// 配对规则复用最终扫描 pushMarkdown 的 nextFamilyMatch 与代码区判断：
// 只把确定闭合的标记转成胶囊，未闭合的开标签保留原文（否则非贪婪配对会幻影认领
// 后方真实派单的闭合标签，把中间正文一起吞掉；行内代码里的 </delegate> 也不提前闭合）。
export function renderStreamingMarkers(text: string, parseProtocolTags = true): ReactNode {
  if (!parseProtocolTags) return text
  const codeRanges = collectCodeRanges(text)
  const nodes: ReactNode[] = []
  let last = 0
  let m: RegExpExecArray | null
  PROTOCOL_TAG_RE.lastIndex = 0
  while ((m = PROTOCOL_TAG_RE.exec(text))) {
    const start = m.index
    if (start < last) { PROTOCOL_TAG_RE.lastIndex = last; continue }
    const inside = codeRangeAt(start, codeRanges)
    if (inside) { PROTOCOL_TAG_RE.lastIndex = inside.end; continue }
    if (start > last) nodes.push(text.slice(last, start))
    const name = m[2] ?? m[3]
    if (name === 'round' || name === 'review') {
      nodes.push(
        name === 'round' ? (
          <RoundChip key={nodes.length} inline outcome={tagAttr(m[0], ROUND_OUTCOME_RE)} reason={tagAttr(m[0], ROUND_REASON_RE)} />
        ) : (
          <ReviewChip key={nodes.length} inline of={tagAttr(m[0], REVIEW_OF_RE)} verdict={tagAttr(m[0], REVIEW_VERDICT_RE)} note={tagAttr(m[0], REVIEW_NOTE_RE)} />
        )
      )
      last = start + m[0].length
      PROTOCOL_TAG_RE.lastIndex = last
      continue
    }
    if (m[1] === '/') {
      // 游离闭合标签：保留原文（与旧流式行为一致，不吞可见文本）
      nodes.push(m[0])
      last = start + m[0].length
      PROTOCOL_TAG_RE.lastIndex = last
      continue
    }
    // 成对标记：向后找同类标签，必须是闭合标签才配对；先撞到同类开标签或找不到闭合
    // 说明当前标记未闭合（流式尚未吐完），开标签保留原文，等闭合瞬间下一次渲染再变身
    const same = nextFamilyMatch(FAMILY_RE[name], text, start + m[0].length, codeRanges)
    if (!same || same[1] !== '/') {
      nodes.push(m[0])
      last = start + m[0].length
      PROTOCOL_TAG_RE.lastIndex = last
      continue
    }
    last = same.index + same[0].length
    PROTOCOL_TAG_RE.lastIndex = last
    if (name === 'delegate') {
      nodes.push(<span key={nodes.length} className="stream-tag"><Zap size={11} aria-hidden="true" /> 委派 → {tagAttr(m[0], DELEGATE_TO_RE) ?? '…'}</span>)
    } else {
      const contMode = tagAttr(m[0], CONTINUE_MODE_RE)
      nodes.push(<span key={nodes.length} className="stream-tag stream-tag-violet"><FastForward size={11} aria-hidden="true" /> {contMode === 'context' ? '同阶段续做' : '阶段接力'}</span>)
    }
  }
  nodes.push(text.slice(last))
  return nodes
}

// ---------- 内置语法高亮（零依赖） ----------
// 每种语言是一组 [token 类型, 正则源] 规则，按顺序合成一条全局正则扫描；
// 规则源里只能用非捕获组（组序号用于反查 token 类型）。
type TokType = 'kw' | 'str' | 'num' | 'com' | 'fn' | 'type' | 'prop' | 'tag' | 'attr' | 'diff-add' | 'diff-del'
type Rule = [TokType, string]

const CLIKE_STR = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`
const CLIKE_COM = String.raw`//[^\n]*|/\*[\s\S]*?\*/`
const CLIKE_NUM = String.raw`\b0x[\da-fA-F]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b`
const CLIKE_FN = String.raw`\b[A-Za-z_$][\w$]*(?=\s*\()`

const RECIPES: Record<string, { flags?: string; rules: Rule[] }> = {
  js: {
    rules: [
      ['com', CLIKE_COM],
      ['str', String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|` + '`(?:\\\\.|[^`\\\\])*`'],
      ['kw', String.raw`\b(?:import|export|from|default|const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|super|this|typeof|instanceof|in|of|try|catch|finally|throw|async|await|yield|static|get|set|public|private|protected|readonly|interface|type|enum|implements|namespace|declare|abstract|as|satisfies|keyof|infer|is)\b`],
      ['num', String.raw`\b(?:true|false|null|undefined|NaN)\b`],
      ['num', CLIKE_NUM],
      ['fn', CLIKE_FN],
      ['type', String.raw`\b[A-Z][A-Za-z0-9_$]*\b`]
    ]
  },
  json: {
    rules: [
      ['prop', String.raw`"(?:\\.|[^"\\])*"(?=\s*:)`],
      ['str', String.raw`"(?:\\.|[^"\\])*"`],
      ['num', String.raw`\b(?:true|false|null)\b`],
      ['num', CLIKE_NUM]
    ]
  },
  bash: {
    rules: [
      ['com', String.raw`#[^\n]*`],
      ['str', String.raw`"[^"\n]*"|'[^'\n]*'`],
      ['prop', String.raw`\$\{[^}\n]*\}|\$[\w@*#?!$-]+`],
      ['kw', String.raw`\b(?:if|then|elif|else|fi|for|in|do|done|while|until|case|esac|function|return|exit|export|local|source|set|unset|shift|trap|alias)\b`],
      ['fn', String.raw`\b(?:npm|pnpm|yarn|npx|node|git|cd|ls|echo|cat|grep|sed|awk|curl|wget|mkdir|rmdir|rm|cp|mv|ln|chmod|chown|sudo|make|cargo|rustc|python3?|pip3?|docker|kubectl|ssh|scp|tar|zip|unzip|find|xargs|head|tail|sort|uniq|wc|which|env|kill|ps|du|df|touch|tee)\b`],
      ['prop', String.raw`(?:^|\s)--?[a-zA-Z][\w-]*`]
    ]
  },
  powershell: {
    // PS 语法大小写不敏感：注释（# 行注释 / <# 块注释 #>）、字符串（含 here-string 与反引号转义，
    // 用 \x60 表示反引号避免模板字面量转义地狱）、$变量、Verb-Noun cmdlet、关键字、-Param 开关
    flags: 'i',
    rules: [
      ['com', String.raw`<#[\s\S]*?#>|#[^\n]*`],
      ['str', String.raw`@'[\s\S]*?'@|@"[\s\S]*?"@|'(?:''|[^'\n])*'|"(?:\x60.|[^"\n])*"`],
      ['prop', String.raw`\$\{[^}\n]*\}|\$[\w:]+`],
      ['fn', String.raw`\b(?:Get|Set|New|Add|Remove|Clear|Copy|Move|Rename|Import|Export|Convert|ConvertTo|ConvertFrom|Invoke|Start|Stop|Restart|Suspend|Resume|Wait|Test|Show|Out|Read|Write|Push|Pop|Join|Select|Where|Sort|Group|Measure|Compare|ForEach|Format|Update|Save|Backup|Restore|Disable|Enable|Grant|Revoke|Register|Unregister|Connect|Disconnect|Enter|Exit|Send|Receive|Find|Resolve|Install|Uninstall|Repair|Reset|Sync|Unlock|Open|Close|Expand|Compress|Mount|Dismount|Protect|Unprotect)-[A-Za-z][\w]*\b`],
      ['kw', String.raw`\b(?:if|elseif|else|switch|foreach|for|while|do|until|return|function|filter|param|begin|process|end|try|catch|finally|throw|in|break|continue|class|enum|using|module|trap|data|exit|public|private|static)\b`],
      ['prop', String.raw`(?:^|\s)-[a-zA-Z][\w-]*`]
    ]
  },
  markdown: {
    // 轻量 Markdown 语法着色：标题/引用行整行、行内代码、加粗、链接、列表符号
    flags: 'm',
    rules: [
      ['kw', String.raw`^#{1,6}[^\n]*`],
      ['com', String.raw`^[ \t]*>[^\n]*`],
      ['str', String.raw`\x60[^\x60\n]*\x60`],
      ['type', String.raw`\*\*[^*\n]+\*\*|__[^_\n]+__`],
      ['fn', String.raw`\[[^\]\n]*\]\([^)\n]*\)`],
      ['attr', String.raw`^[ \t]*(?:[-*+]|\d+\.)[ \t]`]
    ]
  },
  py: {
    rules: [
      ['com', String.raw`#[^\n]*`],
      ['str', String.raw`[rbfu]{0,2}(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')`],
      ['attr', String.raw`@[\w.]+`],
      ['kw', String.raw`\b(?:def|class|import|from|as|return|if|elif|else|for|while|break|continue|pass|try|except|finally|raise|with|lambda|global|nonlocal|assert|yield|async|await|del|in|is|not|and|or)\b`],
      ['num', String.raw`\b(?:self|cls|None|True|False)\b`],
      ['fn', String.raw`\b[A-Za-z_]\w*(?=\s*\()`],
      ['num', CLIKE_NUM]
    ]
  },
  css: {
    rules: [
      ['com', String.raw`/\*[\s\S]*?\*/`],
      ['kw', String.raw`@[\w-]+`],
      ['str', CLIKE_STR],
      ['num', String.raw`#[0-9a-fA-F]{3,8}\b`],
      ['prop', String.raw`[-a-zA-Z]+(?=\s*:)`],
      ['num', String.raw`\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|vmin|vmax|s|ms|deg|fr)?\b`],
      ['type', String.raw`\.[\w-]+|#[\w-]+`]
    ]
  },
  html: {
    rules: [
      ['com', String.raw`<!--[\s\S]*?-->|<![^>]*>`],
      ['tag', String.raw`</?[A-Za-z][\w-]*|/?>`],
      ['attr', String.raw`[A-Za-z-][\w-]*(?==)`],
      ['str', CLIKE_STR]
    ]
  },
  sql: {
    flags: 'i',
    rules: [
      ['com', String.raw`--[^\n]*|/\*[\s\S]*?\*/`],
      ['str', String.raw`'(?:''|[^'\n])*'`],
      ['kw', String.raw`\b(?:select|from|where|insert|into|values|update|set|delete|create|table|drop|alter|add|column|join|left|right|inner|outer|full|cross|on|group|order|by|having|limit|offset|as|and|or|not|null|primary|key|foreign|references|distinct|count|sum|avg|min|max|between|like|in|exists|union|all|case|when|then|else|end|with|asc|desc|default|unique|index|view|if)\b`],
      ['num', CLIKE_NUM]
    ]
  },
  yaml: {
    flags: 'm',
    rules: [
      ['com', String.raw`#[^\n]*`],
      ['prop', String.raw`^[ \t]*(?:- )?[\w.\-/]+(?=\s*:)`],
      ['str', CLIKE_STR],
      ['num', String.raw`\b(?:true|false|null|yes|no|on|off)\b`],
      ['num', CLIKE_NUM]
    ]
  },
  diff: {
    flags: 'm',
    rules: [
      ['com', String.raw`^(?:\+\+\+|---|diff |index )[^\n]*`],
      ['kw', String.raw`^@@[^\n]*`],
      ['diff-add', String.raw`^\+[^\n]*`],
      ['diff-del', String.raw`^-[^\n]*`]
    ]
  },
  clike: {
    rules: [
      ['com', CLIKE_COM],
      ['str', String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`],
      ['kw', String.raw`\b(?:fn|func|let|mut|pub|struct|impl|enum|trait|use|mod|match|loop|while|for|in|if|else|return|break|continue|package|import|class|interface|extends|implements|new|this|self|static|final|const|var|void|public|private|protected|virtual|override|namespace|using|template|typename|switch|case|default|sizeof|go|defer|chan|select|type|map|range|unsafe|goto)\b`],
      ['num', CLIKE_NUM],
      ['fn', CLIKE_FN],
      ['type', String.raw`\b[A-Z]\w*\b`]
    ]
  }
}

const LANG_ALIAS: Record<string, string> = {
  javascript: 'js', js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', ts: 'js', tsx: 'js', typescript: 'js',
  json: 'json', json5: 'json', jsonc: 'json',
  bash: 'bash', sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash',
  powershell: 'powershell', ps1: 'powershell', pwsh: 'powershell',
  markdown: 'markdown', md: 'markdown', mdx: 'markdown',
  python: 'py', py: 'py', python3: 'py',
  css: 'css', scss: 'css', less: 'css',
  html: 'html', xml: 'html', svg: 'html', vue: 'html', svelte: 'html',
  sql: 'sql',
  yaml: 'yaml', yml: 'yaml', toml: 'yaml', ini: 'yaml',
  diff: 'diff', patch: 'diff',
  go: 'clike', golang: 'clike', rust: 'clike', java: 'clike', kotlin: 'clike', swift: 'clike',
  c: 'clike', cpp: 'clike', 'c++': 'clike', csharp: 'clike', 'c#': 'clike', cs: 'clike', php: 'clike'
}

// 代码卡片语言色标（对齐视觉原型 --code-tone-*：11 类语义色，data-lang-tone 驱动 CSS 变量）
const LANG_TONES: Record<string, string> = {
  ts: 'ts', tsx: 'ts', typescript: 'ts', mts: 'ts', cts: 'ts',
  js: 'js', jsx: 'js', javascript: 'js', mjs: 'js', cjs: 'js',
  py: 'py', python: 'py', python3: 'py',
  rs: 'rust', rust: 'rust', c: 'rust', cpp: 'rust', 'c++': 'rust',
  go: 'go', golang: 'go',
  bash: 'shell', sh: 'shell', shell: 'shell', zsh: 'shell', console: 'shell',
  ps1: 'shell', powershell: 'shell', pwsh: 'shell', cmd: 'shell', bat: 'shell',
  css: 'web', scss: 'web', less: 'web', html: 'web', xml: 'web', svg: 'web', vue: 'web', svelte: 'web',
  json: 'data', json5: 'data', jsonc: 'data', yaml: 'data', yml: 'data', toml: 'data', ini: 'data',
  md: 'data', markdown: 'data', mdx: 'data',
  sql: 'sql', java: 'sql', kotlin: 'sql', csharp: 'sql', 'c#': 'sql', cs: 'sql', swift: 'sql', php: 'sql',
  diff: 'diff', patch: 'diff'
}

function langToneOf(lang?: string): string {
  return lang ? LANG_TONES[lang.toLowerCase()] ?? 'plain' : 'plain'
}

// 合成正则按语言缓存（流式重渲染频繁，避免每次重编译）
const MASTER_CACHE = new Map<string, { re: RegExp; types: TokType[] }>()

function masterFor(lang: string): { re: RegExp; types: TokType[] } | null {
  const recipe = RECIPES[lang]
  if (!recipe) return null
  const cached = MASTER_CACHE.get(lang)
  if (cached) return cached
  const types = recipe.rules.map(([type]) => type)
  // g 必须带上（exec 推进 lastIndex），语言自定义的 m/i 追加在后
  const re = new RegExp(recipe.rules.map(([, source]) => `(${source})`).join('|'), `g${recipe.flags ?? ''}`)
  const built = { re, types }
  MASTER_CACHE.set(lang, built)
  return built
}

// 把代码切成 [类型, 文本] 序列（'plain' 为未命中段）
function tokenize(code: string, lang: string): [TokType | 'plain', string][] {
  const master = masterFor(lang)
  if (!master || !code) return [['plain', code]]
  const { re, types } = master
  re.lastIndex = 0
  const out: [TokType | 'plain', string][] = []
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(code))) {
    if (m[0].length === 0) { re.lastIndex++; continue }
    if (m.index > last) out.push(['plain', code.slice(last, m.index)])
    const groupIndex = m.findIndex((group, i) => i > 0 && group !== undefined)
    out.push([types[groupIndex - 1], m[0]])
    last = m.index + m[0].length
  }
  if (last < code.length) out.push(['plain', code.slice(last)])
  return out
}

function highlighted(code: string, lang?: string, lineCount?: number): ReactNode {
  const canonical = lang ? LANG_ALIAS[lang] : undefined
  if (!canonical) return code
  if (code.length > MAX_HIGHLIGHT_CHARS || (lineCount ?? 0) > MAX_HIGHLIGHT_LINES) return code
  return tokenize(code, canonical).map(([type, text], index) =>
    type === 'plain' ? text : <span key={index} className={`tok-${type}`}>{text}</span>
  )
}

// 代码卡片：头部语言标签 + 行数 + 一键复制，正文高亮
function CodeCard({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | undefined>(undefined)
  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
  }, [])
  const lineCount = useMemo(() => (code ? code.split('\n').length : 0), [code])
  const body = useMemo(() => highlighted(code, lang, lineCount), [code, lang, lineCount])
  const copy = () => {
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true)
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = undefined
        setCopied(false)
      }, 1400)
    }).catch(() => ui.toast.error('复制代码失败'))
  }
  return (
    <div className="md-code" data-lang-tone={langToneOf(lang)}>
      <div className="md-code-bar">
        <span className="md-code-meta">
          <span className="md-code-dot" aria-hidden="true" />
          <span className="md-code-lang">{lang || 'text'}</span>
          {lineCount > 1 && <span className="md-code-lines">{lineCount} 行</span>}
        </span>
        <SplitCode code={code} lang={lang} />
        <button type="button" className={copied ? 'md-code-copy ok' : 'md-code-copy'} onClick={copy}>
          {copied ? <><Check size={11} aria-hidden="true" /> 已复制</> : <><Copy size={11} aria-hidden="true" /> 复制</>}
        </button>
      </div>
      <pre><code>{body}</code></pre>
    </div>
  )
}

// react-markdown 的 pre 子节点（<code class="language-x">）里抠出语言与纯文本
function extractText(node: unknown): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (isValidElement(node)) return extractText((node.props as { children?: unknown }).children)
  return ''
}

function preOverride({ children }: { children?: ReactNode }) {
  const child = Array.isArray(children) ? children[0] : children
  let className = ''
  let code: string
  if (isValidElement(child)) {
    const props = child.props as { className?: string; children?: unknown }
    className = props.className ?? ''
    code = extractText(props.children)
  } else {
    code = extractText(children)
  }
  const lang = /language-([\w+#.-]+)/.exec(className)?.[1]?.toLowerCase()
  return <CodeCard code={code.replace(/\n$/, '')} lang={lang} />
}

// ---------- GitHub 风格五色 Callout（blockquote 升级，DOM 对齐 docs/preview/chat-colorful-v1.html） ----------
// 引用块首段以 [!NOTE]/[!TIP]/[!IMPORTANT]/[!WARNING]/[!CAUTION]（大小写不敏感）开头时渲染为彩色提示卡：
// 标记与紧随的空白/首个换行剥除，其余行内元素与段落原样保留；普通引用不受影响。
const CALLOUT_META: Record<string, { icon: ReactNode; label: string }> = {
  note: { icon: <Info size={13} aria-hidden="true" />, label: '说明 · NOTE' },
  tip: { icon: <Lightbulb size={13} aria-hidden="true" />, label: '技巧 · TIP' },
  important: { icon: <Sparkles size={13} aria-hidden="true" />, label: '重要 · IMPORTANT' },
  warning: { icon: <AlertTriangle size={13} aria-hidden="true" />, label: '注意 · WARNING' },
  caution: { icon: <ShieldAlert size={13} aria-hidden="true" />, label: '警告 · CAUTION' }
}
const CALLOUT_DETECT_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i
const CALLOUT_STRIP_RE = /^\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\n?/i

// 「无可见内容」：不含任何子元素节点且纯文本皆为空白。剩余子元素一律视为可见内容，
// 保证被剥空的段落可剔除而带图片等子元素的段落不误删。
function isCalloutBlank(node: ReactNode): boolean {
  if (node == null || typeof node === 'boolean' || node === '') return true
  if (typeof node === 'string') return node.trim() === ''
  if (typeof node === 'number') return false
  if (Array.isArray(node)) return node.every(isCalloutBlank)
  return false
}

// 提示卡标记判定：标记必须是首段开头首个文本节点里的字面文本。
// 行内代码（`[!TIP]`）、加粗等元素包裹的标记不是提示卡标记——引用里讨论这种
// 标记语法时不能误染成色卡。
function calloutKindOf(children: ReactNode): string | null {
  const firstPara = Array.isArray(children) ? children.find((child) => isValidElement(child)) : children
  if (!isValidElement(firstPara)) return null
  const inner = (firstPara.props as { children?: ReactNode }).children
  const firstText = Array.isArray(inner) ? inner[0] : inner
  if (typeof firstText !== 'string') return null
  const match = CALLOUT_DETECT_RE.exec(firstText)
  return match ? match[1].toLowerCase() : null
}

function calloutView(children: ReactNode): ReactNode | null {
  const kind = calloutKindOf(children)
  if (!kind) return null
  const meta = CALLOUT_META[kind]
  if (!meta) return null
  let stripped = false
  // 标记一定落在首个段落开头的首个文本节点里；递归剥除一次后其余子树原样返回（保留 key 与元素类型）。
  // 标记在本元素子树内被剥除且剥后整体无可见内容时，该元素整段丢弃——不留空 <p> 占位撑出段距。
  const walk = (node: ReactNode): ReactNode => {
    if (stripped) return node
    if (typeof node === 'string') {
      const rest = node.replace(CALLOUT_STRIP_RE, '')
      if (rest !== node) stripped = true
      return rest
    }
    if (Array.isArray(node)) return node.map(walk)
    if (isValidElement(node)) {
      const before = stripped
      const props = node.props as { children?: ReactNode }
      const walked = walk(props.children)
      if (stripped && !before && isCalloutBlank(walked)) return ''
      return cloneElement(node, undefined, walked)
    }
    return node
  }
  const body = walk(children)
  // 剥除标记后用 isCalloutBlank 判断：仅图片等无纯文本但含元素节点的正文不丢
  const hasBody = !isCalloutBlank(body)
  return (
    <div className={`md-callout md-callout-${kind}`}>
      <div className="md-callout-title">
        <span className="md-callout-icon" aria-hidden="true">{meta.icon}</span>
        <span>{meta.label}</span>
      </div>
      {hasBody && <div className="md-callout-body">{body}</div>}
    </div>
  )
}

function linkedText(children: ReactNode) {
  return Children.map(children, (child) => typeof child === 'string' ? <ChatText text={child} /> : child)
}

function resourceUrl(url: string) {
  return /^(?:file:\/\/\/|[a-z]:(?:[\\/]|%5c)|[^/:]+\.\w+:\d+(?::\d+)?$)/i.test(url) ? url : defaultUrlTransform(url)
}

// 标题/表头/单元格/行内强调里的裸文件路径同样走 linkedText 链接化；
// th/td 原样转发 style（表格对齐），其余原有属性一并保留；
// 链接文字内部由 ChatResources 的 InsideLink 上下文保证不再嵌套链接
const headingView = (Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') =>
  ({ node: _node, children, ...rest }: { node?: unknown; children?: ReactNode }) => <Tag {...rest}>{linkedText(children)}</Tag>
const cellView = (Tag: 'th' | 'td') =>
  ({ node: _node, children, ...rest }: { node?: unknown; children?: ReactNode; style?: CSSProperties }) => <Tag {...rest}>{linkedText(children)}</Tag>
const inlineView = (Tag: 'strong' | 'em' | 'del') =>
  ({ node: _node, children, ...rest }: { node?: unknown; children?: ReactNode }) => <Tag {...rest}>{linkedText(children)}</Tag>

const MD_COMPONENTS = {
  pre: preOverride,
  code: InlineCode,
  p: ({ children }: { children?: ReactNode }) => <p>{linkedText(children)}</p>,
  li: ({ children, className }: { children?: ReactNode; className?: string }) => <li className={className}>{linkedText(children)}</li>,
  h1: headingView('h1'),
  h2: headingView('h2'),
  h3: headingView('h3'),
  h4: headingView('h4'),
  h5: headingView('h5'),
  h6: headingView('h6'),
  th: cellView('th'),
  td: cellView('td'),
  strong: inlineView('strong'),
  em: inlineView('em'),
  del: inlineView('del'),
  blockquote: ({ children }: { children?: ReactNode }) => calloutView(children) ?? <blockquote>{children}</blockquote>,
  table: ({ children }: { children?: ReactNode }) => (
    <div className="md-table-wrap">
      <table>{children}</table>
    </div>
  ),
  a: ChatLink,
  img: ChatImage
}

// 未闭合标记的正文边界：到下一个协议标签或第一个空行为止（对齐 CommonMark HTML block 的终止条件），
// 避免一个残缺的开标签把整段回复都吞进卡片
function unclosedEnd(text: string, from: number, next: number): number {
  const blank = /\n[ \t]*\n/.exec(text.slice(from))
  const blankIndex = blank ? from + blank.index : text.length
  return Math.min(next, blankIndex)
}

// 下一个协议标签的起点（跳过代码跨度与围栏代码块）；未闭合标记用它来确定正文边界
function nextProtocolIndex(text: string, from: number, codeRanges: readonly CodeRange[]): number | undefined {
  PROTOCOL_TAG_RE.lastIndex = from
  let m: RegExpExecArray | null
  while ((m = PROTOCOL_TAG_RE.exec(text))) {
    const inside = codeRangeAt(m.index, codeRanges)
    if (inside) { PROTOCOL_TAG_RE.lastIndex = inside.end; continue }
    PROTOCOL_TAG_RE.lastIndex = 0
    return m.index
  }
  PROTOCOL_TAG_RE.lastIndex = 0
  return undefined
}

// 查找同类开/闭标签（跳过代码跨度与围栏代码块，避免正文里的 `</delegate>` 提前闭合卡片）
function nextFamilyMatch(family: RegExp, text: string, from: number, codeRanges: readonly CodeRange[]): RegExpExecArray | null {
  family.lastIndex = from
  let m: RegExpExecArray | null
  while ((m = family.exec(text))) {
    const inside = codeRangeAt(m.index, codeRanges)
    if (inside) { family.lastIndex = inside.end; continue }
    return m
  }
  return null
}

// 协议标记 → 卡片/芯片；truncated 表示标记未闭合（流式被截断），此时展开正文避免内容被折叠隐藏
function pushProtocolCard(name: string, openTag: string, body: string, truncated: boolean, nodes: ReactNode[]) {
  if (name === 'continue') {
    nodes.push(<ContinueCard key={nodes.length} start={tagAttr(openTag, CONTINUE_START_RE)} mode={tagAttr(openTag, CONTINUE_MODE_RE)} brief={body} truncated={truncated} />)
    return
  }
  const to = tagAttr(openTag, DELEGATE_TO_RE)
  const reason = tagAttr(openTag, DELEGATE_REASON_RE)
  nodes.push(
    to ? (
      <DelegateCard key={nodes.length} to={to} reason={reason} prompt={body} truncated={truncated} />
    ) : (
      <DelegateFallbackCard key={nodes.length} prompt={body} truncated={truncated} />
    )
  )
}

// 协议标记统一扫描：所有正文里的 delegate/continue/round/review 都在此被消费成卡片/芯片，
// 绝不原样进入 ReactMarkdown；围栏代码块与行内反引号内的提及保持原样代码展示。
// 未闭合的标记（流式断掉）只把正文算到下一个协议标签或第一个空行为止——不能去
// 认领后面真实派单的闭合标签，否则幻影配对会把后面的卡片和正文一起吞进当前卡片。
function pushMarkdown(mdText: string, nodes: ReactNode[]) {
  if (!mdText) return
  const text = mdText
  const codeRanges = collectCodeRanges(text)
  let last = 0
  let m: RegExpExecArray | null
  PROTOCOL_TAG_RE.lastIndex = 0
  while ((m = PROTOCOL_TAG_RE.exec(text))) {
    const start = m.index
    if (start < last) { PROTOCOL_TAG_RE.lastIndex = last; continue }
    const inside = codeRangeAt(start, codeRanges)
    if (inside) { PROTOCOL_TAG_RE.lastIndex = inside.end; continue }
    const before = last < start ? text.slice(last, start) : ''
    const name = m[2] ?? m[3]
    if (name === 'round' || name === 'review') {
      if (before) pushRawMarkdown(before, nodes)
      nodes.push(
        name === 'round' ? (
          <RoundChip key={nodes.length} outcome={tagAttr(m[0], ROUND_OUTCOME_RE)} reason={tagAttr(m[0], ROUND_REASON_RE)} />
        ) : (
          <ReviewChip
            key={nodes.length}
            of={tagAttr(m[0], REVIEW_OF_RE)}
            verdict={tagAttr(m[0], REVIEW_VERDICT_RE)}
            note={tagAttr(m[0], REVIEW_NOTE_RE)}
          />
        )
      )
      last = start + m[0].length
      PROTOCOL_TAG_RE.lastIndex = last
      continue
    }
    const openEnd = start + m[0].length
    if (m[1] === '/') {
      // 游离闭合标签：没有对应开标签，直接吞掉，不把协议残渣漏给 Markdown
      if (before) pushRawMarkdown(before, nodes)
      last = openEnd
      PROTOCOL_TAG_RE.lastIndex = last
      continue
    }
    // 成对标记：向后找同类闭合标签；中途先撞到同类开标签则判定当前未闭合
    const family = FAMILY_RE[name]
    const same = nextFamilyMatch(family, text, openEnd, codeRanges)
    let body: string
    let truncated: boolean
    if (same && same[1] === '/') {
      body = text.slice(openEnd, same.index)
      last = same.index + same[0].length
      truncated = false
    } else {
      const stop = unclosedEnd(text, openEnd, nextProtocolIndex(text, openEnd, codeRanges) ?? text.length)
      body = text.slice(openEnd, stop)
      last = stop
      truncated = true
    }
    if (before) pushRawMarkdown(before, nodes)
    pushProtocolCard(name, m[0], body, truncated, nodes)
    PROTOCOL_TAG_RE.lastIndex = last
  }
  const rest = text.slice(last)
  if (rest) pushRawMarkdown(rest, nodes)
}

function pushRawMarkdown(mdText: string, nodes: ReactNode[]) {
  if (!mdText) return
  nodes.push(
    <ReactMarkdown key={nodes.length} remarkPlugins={REMARK_PLUGINS} components={MD_COMPONENTS} urlTransform={resourceUrl}>
      {mdText}
    </ReactMarkdown>
  )
}

// MCP 通道 / 非协议正文（会议、评论、脑内会议、提示词等）禁用 XML 卡片解析时，
// 把代码块/行内代码之外的裸协议标签前补 CommonMark 反斜杠转义（\<...），避免 react-markdown
// 在未启用 rehype-raw 时把它当原始 HTML 块静默吞掉整段正文。
function escapeBareProtocolTags(text: string): string {
  if (!text) return text
  const codeRanges = collectCodeRanges(text)
  let out = ''
  let last = 0
  let m: RegExpExecArray | null
  BARE_PROTOCOL_TAG_RE.lastIndex = 0
  while ((m = BARE_PROTOCOL_TAG_RE.exec(text))) {
    const start = m.index
    const inside = codeRangeAt(start, codeRanges)
    if (inside) { BARE_PROTOCOL_TAG_RE.lastIndex = inside.end; continue }
    let slashes = 0
    for (let j = start - 1; j >= 0 && text[j] === '\\'; j--) slashes++
    if (slashes % 2 === 1) continue
    out += text.slice(last, start) + '\\' + m[0]
    last = start + m[0].length
  }
  BARE_PROTOCOL_TAG_RE.lastIndex = 0
  if (last === 0) return text
  return out + text.slice(last)
}

// 整段交给协议扫描（Prompt 模式）或纯 Markdown 渲染（MCP / 非协议正文）
function renderSegments(text: string, parseProtocolTags: boolean): ReactNode[] {
  const nodes: ReactNode[] = []
  if (parseProtocolTags) pushMarkdown(text, nodes)
  else pushRawMarkdown(escapeBareProtocolTags(text), nodes)
  return nodes
}

const MarkdownView = ({ text, parseProtocolTags = true }: { text: string; parseProtocolTags?: boolean }) => {
  const segments = useMemo(() => renderSegments(text, parseProtocolTags), [text, parseProtocolTags])
  return <div className="md">{segments}</div>
}

export const Markdown = memo(
  MarkdownView,
  (previous, next) => previous.text === next.text && (previous.parseProtocolTags ?? true) === (next.parseProtocolTags ?? true)
)
