import { visibleIntegration, workspaceDeliveryBranches } from '../../../../shared/workspace-delivery'
// 当前任务的 Git 改动与集成交付状态推导，以及复制结果 / PR 说明。
import type { Task } from '../../../../shared/types'
import { currentGitChanges, currentGitSnapshot } from '../../../../shared/git-snapshot'
import { bridge } from '../../api'
import { ui } from '../../ui/interaction-center'
import { previewDirectory } from '../../ui/openWorkspacePreview'
import { canApplyTeamCollab } from './team-collab/model'

export function deriveDelivery(focusedTask: Task, rootTask: Task) {
  const gitChanges = currentGitChanges(focusedTask)
  const hasInheritedIntegration = Boolean(
    focusedTask.continuesFrom
    && focusedTask.integration?.branch
    && focusedTask.worktree?.branch === focusedTask.integration.branch
  )
  const currentIntegration = visibleIntegration(focusedTask.integration && (
    currentGitSnapshot(focusedTask)?.scope === 'integration'
    || hasInheritedIntegration
    || (Boolean(focusedTask.integration.runId) && focusedTask.integration.runId === focusedTask.runId)
  ) ? focusedTask.integration : undefined)
  const fullyApplied = Boolean(workspaceDeliveryBranches(focusedTask.integration).length && !currentIntegration?.pendingBranches?.length)
  const hasMergeableBranch = !fullyApplied && Boolean(
    currentIntegration
    && currentIntegration.mode !== 'merged_to_base'
    && currentIntegration.mode !== 'dismissed'
    && (
      (currentIntegration.pendingBranches && currentIntegration.pendingBranches.length > 0)
      || (currentIntegration.branch && currentIntegration.branch.startsWith('agentdeck/task-'))
    )
  )
  // 联合攻坚只认可验证的根交付；子单与不合格根不得走普通分支的手动应用或 Git 工作台。
  const isTeamCollab = Boolean(focusedTask.teamCollab || focusedTask.teamCollabRef)
  const canMergeToBase = Boolean(
    (isTeamCollab ? canApplyTeamCollab(focusedTask) : hasMergeableBranch)
    && typeof bridge?.tasks?.mergeToBase === 'function'
    && focusedTask.status !== 'running'
    && focusedTask.status !== 'queued'
    && !focusedTask.gitOperation
  )
  const mergeTargetLabel = currentIntegration?.targetBranch && !currentIntegration.targetBranch.startsWith('agentdeck/task-')
    ? currentIntegration.targetBranch
    : '当前分支'
  const isIntegrationWarn = !fullyApplied && Boolean(
    currentIntegration?.note?.includes('未完成')
    || currentIntegration?.mode === 'fallback_dirty'
    || currentIntegration?.mode === 'fallback_conflict'
    || currentIntegration?.mode === 'failed'
  )
  const gitRepoDir = focusedTask.worktree?.repoDir || rootTask.worktree?.repoDir || rootTask.workdir || previewDirectory(focusedTask)
  const hasPendingDeliveryBranch = !fullyApplied && Boolean(
    currentIntegration
    && currentIntegration.mode !== 'merged_to_base'
    && currentIntegration.mode !== 'dismissed'
    && (
      hasMergeableBranch
      || (currentIntegration.pendingBranches && currentIntegration.pendingBranches.length > 0)
      || currentIntegration.mode === 'integration_branch'
      || Boolean(currentIntegration.branch && currentIntegration.branch.startsWith('agentdeck/'))
    )
  )
  const canOpenGitDelivery = Boolean(
    !isTeamCollab
    && gitRepoDir
    && currentIntegration
    && currentIntegration.mode !== 'dismissed'
    && (isIntegrationWarn || hasPendingDeliveryBranch || fullyApplied)
  )
  const fileStatMatch = gitChanges?.stat.match(/(\d+)\s+file/)
  const diffLinesCount = gitChanges?.stat ? gitChanges.stat.split(/\r?\n/).filter((l) => l.includes('|')).length : 0
  const diffTotal = fileStatMatch ? Number(fileStatMatch[1]) : (diffLinesCount || (gitChanges?.diff ? 1 : 0))

  return {
    gitChanges, currentIntegration, canMergeToBase, mergeTargetLabel, isIntegrationWarn,
    gitRepoDir, canOpenGitDelivery, diffTotal
  }
}

export function buildCopyActions(focusedTask: Task, rootTask: Task, delivery: ReturnType<typeof deriveDelivery>) {
  const { gitChanges, currentIntegration, diffTotal } = delivery

  const copyResultText = () => {
    const parts = [
      focusedTask.result ?? '',
      gitChanges?.stat ? `\n\n## Git 改动\n${gitChanges.stat}` : '',
      currentIntegration?.branch ? `\n分支: ${currentIntegration.branch}` : ''
    ].filter(Boolean)
    void navigator.clipboard?.writeText(parts.join(''))
    ui.toast.success('已复制执行结果')
  }

  const copyPrText = () => {
    const changeNote = diffTotal > 0 ? `${diffTotal} 个文件有改动` : '见提交记录'
    const parts = [
      `## ${rootTask.title}`,
      `变更概览：${changeNote}`,
      currentIntegration?.branch ? `集成分支：${currentIntegration.branch}` : '',
      gitChanges?.stat ? `\n\`\`\`diff\n${gitChanges.stat}\n\`\`\`` : '',
      focusedTask.result ? `\n${focusedTask.result}` : ''
    ].filter(Boolean)
    void navigator.clipboard?.writeText(parts.join('\n'))
    ui.toast.success('已复制 PR 说明')
  }

  return { copyResultText, copyPrText }
}
