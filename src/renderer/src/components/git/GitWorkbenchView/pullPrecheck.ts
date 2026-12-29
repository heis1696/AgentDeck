// 拉取前冲突预检：调用只读 mergePreview 通道并生成确认对话框展示文案与按钮标签。
import type { GitPullMode, GitUiBridge } from '../../../../../shared/git-ui'
import { formatFileConfirmBody } from '../gitFileActions'

export interface PullPrecheckInput {
  dir: string
  /** @{upstream} 短名，如 'origin/main'；为空表示没有上游 */
  upstream?: string
  pullMode: GitPullMode
  /** 发起时的 HEAD；预检期间提交变了则结果不可信 */
  expectedHeadSha?: string
  ahead?: number
  behind?: number
}

export type PullPrecheckVerdict =
  | { kind: 'skipped'; reason: 'no-upstream' | 'no-incoming' | 'unavailable' }
  | { kind: 'conflict'; files: string[]; approximate: boolean }
  | { kind: 'clean'; fastForward: boolean }
  | { kind: 'nothing' }
  | { kind: 'unknown'; reason: string }

const DEFAULT_TITLE = '拉取远端改动？'
const CONFLICT_TITLE = '拉取会产生冲突？'
const DEFAULT_CONFIRM_LABEL = '拉取'
const FORCE_CONFIRM_LABEL = '仍然拉取'
const FOOTER_LINE = '预检基于本地已获取的远端记录，拉取时仍会先获取最新更新。'

/** 拉取前执行只读合并/变基预检；缺上游、无通道或本地记录远端无新提交时跳过。 */
export async function runPullPrecheck(
  api: Pick<GitUiBridge, 'mergePreview'>,
  input: PullPrecheckInput
): Promise<PullPrecheckVerdict> {
  const upstream = input.upstream?.trim()
  if (!upstream) return { kind: 'skipped', reason: 'no-upstream' }
  if (!api || typeof api.mergePreview !== 'function') return { kind: 'skipped', reason: 'unavailable' }

  const behind = input.behind ?? 0
  if (!Number.isFinite(behind) || behind <= 0) return { kind: 'skipped', reason: 'no-incoming' }

  const mode = input.pullMode === 'rebase' ? 'rebase' : 'merge'
  let result: Awaited<ReturnType<NonNullable<GitUiBridge['mergePreview']>>>
  try {
    result = await api.mergePreview({
      dir: input.dir,
      source: upstream,
      refKind: 'remote',
      mode
    })
  } catch {
    return { kind: 'unknown', reason: '无法获取预检结果' }
  }

  if (!result || !result.ok) {
    return { kind: 'unknown', reason: result?.error || '无法获取预检结果' }
  }

  const { data } = result
  if (input.expectedHeadSha && data.headSha !== input.expectedHeadSha) {
    return { kind: 'unknown', reason: '提交已变化，无法确认预检结果' }
  }

  switch (data.outcome) {
    case 'conflict':
      return {
        kind: 'conflict',
        files: Array.isArray(data.conflictFiles) ? [...data.conflictFiles] : [],
        approximate: mode === 'rebase'
      }
    case 'clean':
      return {
        kind: 'clean',
        fastForward: Boolean(data.headSha) && data.mergeBaseSha === data.headSha
      }
    case 'merged':
    case 'up-to-date':
      return { kind: 'nothing' }
    case 'unknown':
    default:
      return { kind: 'unknown', reason: data.reason || '无法可靠模拟' }
  }
}

/** 将预检结论转换为确认框附加文本行、确认按钮文案与弹窗标题。 */
export function describePullPrecheck(
  verdict: PullPrecheckVerdict,
  ctx: { pullMode: GitPullMode; ahead: number; behind: number }
): { lines: string[]; confirmLabel: string; title: string } {
  if (verdict.kind === 'skipped') {
    return {
      lines: [],
      confirmLabel: DEFAULT_CONFIRM_LABEL,
      title: DEFAULT_TITLE
    }
  }

  const lines: string[] = [
    ctx.ahead > 0
      ? `本地与远端分叉：本地领先 ${ctx.ahead}、落后 ${ctx.behind}。`
      : `远端有 ${ctx.behind} 个新提交。`
  ]

  let title = DEFAULT_TITLE
  let confirmLabel = DEFAULT_CONFIRM_LABEL

  switch (verdict.kind) {
    case 'conflict': {
      const header = verdict.approximate
        ? `预检：按分支净变更近似，拉取（变基）可能在 ${verdict.files.length} 个文件产生冲突`
        : `预检：拉取会在 ${verdict.files.length} 个文件产生冲突`
      lines.push(formatFileConfirmBody(header, verdict.files))
      lines.push('仍要拉取的话，冲突可以手工解决，也可以在冲突区派 Agent 处理。')
      if (verdict.approximate) {
        lines.push('逐个提交重放时才会知道确切位置。')
      }
      title = CONFLICT_TITLE
      confirmLabel = FORCE_CONFIRM_LABEL
      break
    }
    case 'clean':
      if (verdict.fastForward) {
        lines.push(`预检：可以快进，预计新增 ${ctx.behind} 个提交`)
      } else if (ctx.pullMode === 'rebase') {
        lines.push('预检：按分支净变更近似，未发现冲突')
      } else {
        lines.push(`预检：可以干净合并，预计新增 ${ctx.behind} 个提交`)
      }
      break
    case 'nothing':
      lines.push('预检：按本地记录，远端提交已全部包含在当前分支。')
      break
    case 'unknown':
      lines.push(`预检：${verdict.reason || '无法可靠模拟'}。将直接执行拉取，出现冲突时再处理。`)
      break
  }

  if (ctx.pullMode === 'ff-only' && (verdict.kind === 'conflict' || (verdict.kind === 'clean' && !verdict.fastForward))) {
    lines.push('本地与远端已分叉，「仅快进」会被 Git 拒绝，可改用合并或变基策略。')
    confirmLabel = FORCE_CONFIRM_LABEL
  }

  lines.push(FOOTER_LINE)
  return { lines, confirmLabel, title }
}
