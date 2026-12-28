// 子单回灌正文的组装：git 改动小节、写入范围核验、落盘失败标记。纯函数，无状态。
import type { ThinkingLevel } from '../../shared/types'
import { sparseScopeFailureNote, longResultOmittedNote, CHILD_SUMMARY_BODY_PREFIX, REPORT_INLINE_MAX } from '../prompts'
import type { WorktreeChangeDigest } from '../git'
import { countCodepoints, escapeProtocolLiterals } from '../execution/feedback-budget'

// ---- 回灌报告的 git 改动小节（修复「队员改了文件队长拿不到」：领队在反馈里直接看到改动面） ----

/** 体量界：整节 ≤2KB（按 UTF-8 字节计）、文件清单 ≤50 行（且 ≤800 字符），未跟踪文件名 ≤8 个；超限截断留标记 */
export const GIT_REPORT_SECTION_MAX_CHARS = 2048

export const GIT_REPORT_STAT_MAX_LINES = 50

export const GIT_REPORT_STAT_MAX_CHARS = 800

export const GIT_REPORT_UNTRACKED_MAX = 8

const REPORT_FENCE_OPEN = '```text'

const REPORT_FENCE_CLOSE = '```'

/** 把 worktreeChangeDigest 的原始摘录组装成回灌小节；无任何改动时返回 null（不留空小节） */
export function buildGitReportSection(digest: WorktreeChangeDigest): string | null {
  if (!digest.ok) return null
  if (!digest.stat.trim() && !digest.diff.trim() && !digest.untracked.length && !digest.nameStatus.trim()) return null
  const head = `【git 改动摘录】工作分支 \`${digest.branch || '（无元数据）'}\`（基线 ${digest.baseSha.slice(0, 8)}，对基线的全部改动）：`
  let statBlock = ''
  if (digest.stat.trim()) {
    const body = escapeProtocolLiterals(digest.stat.split('\n').map((line) => ` ${line}`).join('\n'))
    statBlock = `文件改动：\n${body}${digest.statTruncated ? '\n…（文件清单截断）' : ''}`
  }
  // B5 二进制可见性：--name-status 逐文件一行（A/M/D/R），diff 摘录被文本改动挤爆时
  // 二进制/删除/重命名仍凭这份清单可见
  let nameStatusBlock = ''
  if (digest.nameStatus.trim()) {
    const body = escapeProtocolLiterals(digest.nameStatus.split('\n').map((line) => ` ${line}`).join('\n'))
    nameStatusBlock = `文件状态（含二进制）：\n${body}${digest.nameStatusTruncated ? '\n…（状态清单截断）' : ''}`
  }
  // 未跟踪文件名逐项独立转义后再拼接：不靠对拼接结果的行级处理兜底（文件名可内嵌换行）
  const untrackedBlock = digest.untracked.length
    ? `未跟踪：${digest.untracked.map((name) => escapeProtocolLiterals(name)).join('、')}${digest.untrackedTruncated ? '…' : ''}`
    : ''
  // m2：「diff 摘要：」标题与 diff 块同生同死——没有可展示的 diff 就不留悬空标题
  const marker = '\n…（diff 截断）'
  const fixedBytes = (withDiffTitle: boolean) => Buffer.byteLength(
    [REPORT_FENCE_OPEN, head, statBlock, nameStatusBlock, untrackedBlock, ...(withDiffTitle ? ['diff 摘要：'] : []), REPORT_FENCE_CLOSE]
      .filter(Boolean).join('\n'), 'utf8')
  let diffBlock = ''
  if (digest.diff.trim()) {
    // m1：体量界按字节计——截断标记等中文字面量的 .length 远小于其实际字节数
    let budget = GIT_REPORT_SECTION_MAX_CHARS - fixedBytes(true) - Buffer.byteLength(marker, 'utf8')
    // 字面量破坏插入的反斜杠余量：命中数未知，统一留 32B，最终还有整节级的字节兜底
    budget -= 32
    if (budget > 0) {
      let text = digest.diff.replace(/\n$/, '')
      let truncated = digest.diffTruncated
      if (Buffer.byteLength(text, 'utf8') > budget) {
        truncated = true
        while (text.length > 0 && Buffer.byteLength(text, 'utf8') > budget) text = text.slice(0, Math.floor(text.length * 0.9))
        const boundary = text.lastIndexOf('\n')
        text = boundary > 0 ? text.slice(0, boundary) : text
      }
      diffBlock = text + (truncated ? marker : '')
    }
  }
  const content = [head, statBlock, nameStatusBlock, untrackedBlock, ...(diffBlock ? ['diff 摘要：', diffBlock] : [])]
    .filter(Boolean).join('\n')
  const fence = (inner: string) => {
    const escaped = escapeProtocolLiterals(inner).split('\n')
    // 首行是我们自己的小节标题（【git 改动摘录】…），不属于队员可控文本，不转义
    const headLine = inner.split('\n')[0]
    if (escaped[0] !== headLine) escaped[0] = headLine
    return `${REPORT_FENCE_OPEN}\n${escaped.join('\n')}\n${REPORT_FENCE_CLOSE}`
  }
  // 终保：极端多字节内容（长中文路径等）+ 破坏插入的字节超出体量界时按字节收缩并留标记
  if (Buffer.byteLength(fence(content), 'utf8') <= GIT_REPORT_SECTION_MAX_CHARS) return fence(content)
  const endMark = '\n…（截断）'
  let inner = content
  while (inner.length > 0 && Buffer.byteLength(fence(inner) + endMark, 'utf8') > GIT_REPORT_SECTION_MAX_CHARS) {
    inner = inner.slice(0, Math.floor(inner.length * 0.9))
  }
  return `${fence(inner)}${endMark}`
}

// ---- 单条回灌正文的结构化组装（C 保底：短文原文整段回灌；长文只回 git 小节 + 全文入口） ----
// 回灌界 REPORT_INLINE_MAX（≤ 此界原文整段进正文；超过则正文不放原文，只回 git 改动小节 + 全文入口指引，
// 领队可选派单时标 summary 走总结轮）定义在 prompts/delegation.ts，派发协议对领队讲的是同一个数。

export interface ChildReportBodyInput {
  status: string
  result?: string
  error?: string
  /** 整批预算降级标志：即使单条 ≤ REPORT_INLINE_MAX 也不内联原文，改放超界注记 + git 摘录 + 全文入口（绝不切原文） */
  omitOriginalBody?: boolean
  /** git 改动小节（buildGitReportSection 产物；自带围栏与转义） */
  gitSection?: string | null
  /** 全文入口指引行（原文；这里统一过转义防护） */
  pointers?: string[]
  /** 已采纳的队员总结（总结轮产出；原文，这里统一过转义防护）——采纳时正文以它为回灌体 */
  summary?: string
  /** 总结轮回退注记（系统文案原样进正文；如「总结轮未产出」「总结仍超长」） */
  summaryFallbackNote?: string
  /** 子单稀疏检出的生效范围（WorktreeInfo.sparseDirs）：failed 单的失败说明据此附
   *  「本单稀疏检出范围」扩圈提示（§7.2，sparseScopeFailureNote 单一发射点）；全量单不传 */
  sparseDirs?: string[]
  /** 终态落盘失败标记（commitLossReportNote 产物）：队员成果没能提交到工作分支的事实
   *  必须随报告可见——领队不能把该单当成「改动已在分支上」。模板是系统文案，但内嵌
   *  失败原因含队员可控的 Git stderr，回灌入口统一过转义后才进正文 */
  commitLossNote?: string
  /** 本单生效的思考强度（failed 单附注给领队，辅助改派时自然加码） */
  thinking?: ThinkingLevel
  /** 追问本轮增量 stat（追问轮：preFollowUpSha..HEAD 的 gitRangeStat 产物）；在 gitSection
   *  之后展示，与 error/pointers 同规过 escapeProtocolLiterals 转义（文件名是队员可控文本） */
  followUpDeltaStat?: string
  /** P-2 C v1 写入范围越界核验小节（formatWriteScopeReportSection 产物；回灌入口统一过转义） */
  writeScopeSection?: string
}

/** C v1 回灌越界清单展示上限（超限截断并附总计与省略计数） */
export const WRITE_SCOPE_OUT_OF_SCOPE_MAX_ITEMS = 20

/** 格式化 C v1 回灌写入范围越界核验小节（供常规/提前失败/预算收尾回灌共用；不动报告标题行） */
export function formatWriteScopeReportSection(input: {
  status: 'verified' | 'unverifiable'
  changedCount?: number
  outOfScopePaths?: readonly string[]
  unverifiableReason?: string
}): string {
  if (input.status === 'unverifiable') {
    const detail = input.unverifiableReason?.trim() ? `（${input.unverifiableReason.trim()}）` : ''
    return `【范围预警·越界核验】无法完整核验${detail}；声明范围未完成自动核对，请人工检查实际改动。`
  }
  const outOfScope = input.outOfScopePaths ?? []
  if (outOfScope.length === 0) {
    const total = input.changedCount ?? 0
    return total > 0
      ? `【范围核验】未发现越界文件（共改动 ${total} 个文件，均在声明写入范围内）。`
      : '【范围核验】未发现越界文件（相对基线无文件改动）。'
  }
  const shown = outOfScope.slice(0, WRITE_SCOPE_OUT_OF_SCOPE_MAX_ITEMS)
  const overflow = outOfScope.length - shown.length
  const head = overflow > 0
    ? `【范围预警·越界文件】共 ${outOfScope.length} 个文件超出声明写入范围（展示前 ${shown.length} 个，另 ${overflow} 个）：`
    : `【范围预警·越界文件】共 ${outOfScope.length} 个文件超出声明写入范围：`
  return `${head}\n${shown.map((p) => `- ${p}`).join('\n')}`
}

/** 终态落盘失败（commitAllDetailed failed）的报告标记文案：时间线注记之外的第二个可见面
 *  ——随回灌正文进领队视野，写明改动未提交、集成不会携带、现场保留。 */
export function commitLossReportNote(reason: string): string {
  return `⚠ 本单 worktree 改动落盘失败（${reason}）：改动未提交到工作分支，集成不会携带这些改动；现场已保留待人工处理`
}

/** 回灌正文：done 单 = 队员总结（已采纳时，前置非全文标注）或原文整段（≤回灌界，码点级）；
 *  原文超界且无可用总结时正文不放原文，只留注记（总结轮回退注记，或未走总结轮时的超界注记——
 *  说明原文为什么不在，领队不会误以为队员没交代）+ git 改动小节 + 全文入口指引。
 *  任何路径不做切片、不留截断标记——全文由双落通道（Issue 评论 + 报告副本）携带。
 *  队员可控文本统一过序列内破坏转义（与 git 小节同源），回灌体里不再有可解析的活标记。 */
export function buildChildReportBody(input: ChildReportBodyInput): string {
  const parts: string[] = []
  if (input.status === 'done') {
    const summary = (input.summary ?? '').trim()
    if (summary) {
      parts.push(`${CHILD_SUMMARY_BODY_PREFIX}\n${escapeProtocolLiterals(summary)}`)
    } else {
      const result = (input.result ?? '').trim()
      const chars = countCodepoints(result)
      if (result && !input.omitOriginalBody && chars <= REPORT_INLINE_MAX) parts.push(escapeProtocolLiterals(result))
      else if (result && !input.summaryFallbackNote) parts.push(longResultOmittedNote(chars))
    }
    if (input.summaryFallbackNote) parts.push(input.summaryFallbackNote)
  } else {
    // failed/error 路径与 result/总结同源转义：队员可控的 error 文本不得携带可解析的活标记
    parts.push(`状态 ${input.status}${input.error ? ': ' + escapeProtocolLiterals(input.error) : ''}`)
    if (input.status === 'failed' && input.thinking) {
      const labels: Record<ThinkingLevel, string> = { off: '关', low: '低', medium: '中', high: '高', xhigh: '超高', max: '极致' }
      parts.push(`本单思考强度：${labels[input.thinking]}（若因推理深度不足导致失败，改派时可显式提高 thinking 属性）`)
    }
    // 稀疏单失败附扩圈提示（§7.2）：仅 failed——cancelled/error 不是「缺文件」可自愈的失败形态
    if (input.status === 'failed' && input.sparseDirs?.length) parts.push(sparseScopeFailureNote(input.sparseDirs))
  }
  if (input.gitSection) parts.push(input.gitSection)
  // 追问增量小节：紧跟累计 git 小节之后，领队一眼区分「本单全部改动」与「本轮追问新增」
  if (input.followUpDeltaStat) parts.push(escapeProtocolLiterals(input.followUpDeltaStat))
  // C v1 写入范围越界核验小节：路径与 Git 错误属队员可控文本，统一过协议字面量转义
  if (input.writeScopeSection) parts.push(escapeProtocolLiterals(input.writeScopeSection))
  // 落盘失败标记：先于全文入口，领队读完状态就能看到。模板是系统文案，但内嵌的失败
  // 原因含 Git stderr（队员可控——文件名/路径/报错摘录都进得来），统一回灌入口对整条
  // 注记过序列内破坏转义（与 error/summary 同规）：失败原因里嵌的活协议标记不可解析
  if (input.commitLossNote) parts.push(escapeProtocolLiterals(input.commitLossNote))
  if (input.pointers?.length) parts.push(input.pointers.map((line) => escapeProtocolLiterals(line)).join('\n'))
  return parts.filter((part) => part !== '').join('\n\n')
}
