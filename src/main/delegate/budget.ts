// 委派预算上溯与子单分支推断。
import type { Task } from '../../shared/types'
import { currentGitChanges } from '../../shared/git-snapshot'
import type { DelegationContext } from './types'

/** 沿 parentTaskId 上溯，返回祖先已用轮数总和、深度、祖先标识集（防环用） */
export function ancestorBudget(store: DelegationContext['store'], taskId: string): { inherited: number; depth: number; ancestors: Set<string> } {
  let inherited = 0
  let depth = 0
  const ancestors = new Set<string>()
  let pid = store.get(taskId)?.parentTaskId
  while (pid && depth < 10) {
    const t = store.get(pid)
    if (!t) break
    depth++
    inherited += t.roundsUsed ?? 0
    // 防环标识：优先 agentId；无 agentId 的任务用 @backend 兜底
    ancestors.add(t.agentId ?? `@${t.backend}`)
    pid = t.parentTaskId
  }
  return { inherited, depth, ancestors }
}

/**
 * 子任务需要合入的分支：worktree 自己的分支优先；没有 worktree 元数据时，只有该
 * 子任务**本轮执行**留下了 available 快照，才按派生约定推断分支名。旧 gitStat
 * （上一轮/无来源/失败取消残留）不构成证据——照它推断会去合一个不存在的幻影分支。
 */
export function delegateChildBranch(
  child: Pick<Task, 'worktree' | 'runId' | 'phaseIndex' | 'startedAt' | 'gitSnapshot' | 'gitDiff' | 'gitStat'>,
  leaderTaskId: string,
  index: number
): string {
  if (child.worktree?.branch) return child.worktree.branch
  return currentGitChanges(child) ? `agentdeck/${leaderTaskId}_c${index}` : ''
}
