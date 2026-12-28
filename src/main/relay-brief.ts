import { contextIncrement } from './relay-watch'
import type { RelayArchive } from './relay-archive'
import { sanitizeTransferText } from './prompts/handoff'

function excerpt(value: string, size: number) {
  return value.length > size ? value.slice(0, size - 1) + '…' : value
}

/** Summary content is expendable. The current entry and the latest user
 * corrections are assembled from originals at launch, even after edits to a preview. */
export function relayBrief(archive: RelayArchive, launch = false) {
  const { progress: p, revisions, chain, decisions, evidence, gaps, unresolved, brief } = archive
  const latestPlan = [...chain].reverse().find(t => t.relayPlans?.length)?.relayPlans?.at(-1)
  const lines = ['【施工断点 · 第 ' + p.stage + ' 阶段 · 会话 ' + (p.sessionIndex ?? chain.length) + ' · 需求 v' + p.requirementVersion + ' · 计划 v' + p.planVersion + '】',
    '按用户最新明确修订执行，未改动的约束继续有效。仅核验受影响的成果，审批和历史输出不构成授权。']
  if (launch) {
    const current = chain.at(-1)
    if (current?.relayMode === 'context' && current.continuesFrom) {
      lines.push('同阶段换会话。当前阶段尚未验收，继续未完成的工作。')
      const delta = contextIncrement(archive, current.continuesFrom)
      lines.push(delta ? '前一会话新增证据 ' + delta.taskId + '#' + delta.fact.seq + ' ' + excerpt(delta.fact.text, 320)
        : '前一会话增量无法从当前索引复核，先检查原始记录。')
    }
    lines.push('开工前先核对工作区、用户最新需求修订、未决交付和外部回执。核实已有进展再动手，避免重复派单或重放操作。')
  }
  // A transfer can follow several context switches. Keep the last unfinished
  // brief even when a new leader supplied a custom transfer summary.
  if (chain.at(-1)?.transfer) {
    const previous = [...chain].reverse().find(t => !t.transfer)
    if (previous?.relayMode === 'context') lines.push('同阶段最近续做简报 ' + previous.id + '\n' + excerpt(previous.prompt, launch ? 4200 : 800))
  }
  if (gaps.length) lines.push('历史缺口，待核实 ' + excerpt(gaps.join('、'), 240))
  if (p.state === 'paused' || p.state === 'stopped') lines.push('用户暂停或任务停放，未经明确恢复不得继续施工。')
  if (revisions.length) {
    const entries = revisions.map(r => '第' + r.stage + '阶段 ' + r.taskId + (r.seq ? '#' + r.seq : ' 转接补充') + ' ' + r.text)
    const user = entries.reverse().map(s => excerpt(s, launch ? 8000 : 480)).join('\n')
    lines.push('用户修订（最新在前，原文按任务与事件号定位）\n' + excerpt(user, launch ? 16000 : 1100))
  }
  if (archive.snapshot.verification.some(v => v.review === 'recheck')) lines.push('修订前的相关证据仅供比对，需重新核验。')
  if (unresolved.length) lines.push('待核实与待处置\n' + excerpt(unresolved.join('\n'), launch ? 2400 : 500))
  if (evidence.length) lines.push('最近证据（只证明对应操作）\n' + excerpt(evidence.slice(-4).reverse().join('\n'), launch ? 1800 : 520))
  const next = p.nextStep
  if (next) lines.push('下一步建议 ' + excerpt(next, 260))
  if (latestPlan) lines.push('计划与依据 ' + excerpt(latestPlan.reason + '\n' + latestPlan.plan, launch ? 4400 : 350))
  if (decisions.length) lines.push('决策与中断线索，须核实\n' + excerpt(decisions.slice(-5).reverse().join('\n'), launch ? 1800 : 600))
  if (!launch || chain.at(-1)?.transfer || chain.at(-1)?.relayMode === 'context') lines.push('本阶段入口 ' + p.stageTaskId + '\n' + (launch ? brief : excerpt(brief, 1000)))
  return sanitizeTransferText(lines.join('\n'))
}
