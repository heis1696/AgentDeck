import fs from 'node:fs'
import path from 'node:path'
import type { Goal, Task } from '../shared/types'
import { currentGitChanges } from '../shared/git-snapshot'
import { worktreePathKey } from './git'
import type { GoalAcceptanceEvidence, GoalAcceptanceVerifierResult } from './goal-controller'

/** 路径键界内判定：目标键与根键等值，或落在根前缀之下。归属与 git.ts 的路径键同一套
 *  别名折叠（win32 大小写/盘符拼写差异）；盘符根（C:\）与文件系统根（/）的路径键自带
 *  分隔符，根前缀只在缺分隔符时补——无脑再拼第二个 sep 会把界内目标判到界外（c:\file
 *  不以 c:\\ 为前缀）。纯键逻辑，不触碰文件系统：验收器归属与冒烟的边界守卫直断共用。 */
export function isInsidePathKey(target: string, root: string): boolean {
  const targetKey = worktreePathKey(target)
  const rootKey = worktreePathKey(root)
  const rootPrefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`
  return targetKey === rootKey || targetKey.startsWith(rootPrefix)
}

/**
 * Conservative host-side acceptance checks. Criteria opt in with an explicit
 * machine prefix (`file exists:`, `path exists:`, `git diff contains:`);
 * natural-language criteria have no deterministic host rule and are omitted.
 * When a goal contains zero machine-prefixed criteria, `verifyAcceptance`
 * returns `null` so GoalController falls back to checkpoint matching instead
 * of failing closed forever and burning all rounds.
 *
 * `git diff contains:` trusts only a snapshot whose provenance matches the
 * execution being verified and whose state is `available`. A diff left behind
 * by another Run, another phase, or legacy data without provenance is stale
 * evidence and must not certify acceptance.
 */
export function verifyAcceptance(goal: Goal, task: Task): GoalAcceptanceVerifierResult {
  const criteria = goal.acceptanceCriteria ?? []
  const root = (task.workdir || goal.workdir || '').trim()
  const evidence: GoalAcceptanceEvidence[] = []
  for (const criterion of criteria) {
    const fileMatch = criterion.text.match(/^\s*(?:file|path)\s+exists\s*:\s*(.+?)\s*$/i)
    const diffMatch = criterion.text.match(/^\s*git\s+diff\s+contains\s*:\s*(.+?)\s*$/i)
    if (fileMatch) {
      if (!root) {
        evidence.push({ criterionId: criterion.id, passed: false, evidence: `no workspace configured for file check: ${fileMatch[1].trim()}` })
        continue
      }
      const target = path.resolve(root, fileMatch[1].trim())
      const inside = isInsidePathKey(target, root)
      const passed = inside && fs.existsSync(target)
      evidence.push({ criterionId: criterion.id, passed, evidence: passed ? `exists: ${path.relative(root, target)}` : `missing: ${fileMatch[1].trim()}` })
      continue
    }
    if (diffMatch) {
      const wanted = diffMatch[1].trim()
      const changes = currentGitChanges(task)
      const passed = !!wanted && !!changes && changes.diff.includes(wanted)
      evidence.push({
        criterionId: criterion.id,
        passed,
        evidence: changes
          ? `gitDiff ${passed ? 'contains' : 'does not contain'} ${JSON.stringify(wanted)}`
          : 'no available Git snapshot for the current run: diff rejected as evidence'
      })
      continue
    }
  }
  return evidence.length > 0 ? evidence : null
}
