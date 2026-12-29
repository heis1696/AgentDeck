import { useLayoutEffect, useMemo, useState } from 'react'
import { sanitizeGitOutput, type GitSyncInput, type GitUiBridge, type GitUiResult } from '../../../../shared/git-ui'
import type { GitFailure } from './controls'

export type GitErrorNotice = GitFailure & { operation: string; sync?: GitSyncInput }

export function useGitFeedback(bridge: GitUiBridge, dir?: string) {
  const [failure, setFailure] = useState<GitErrorNotice>()
  const scope = useMemo(() => {
    let generation = 0
    const reads = new Map<string, number>()
    // silent：失败不弹横幅，由调用方自行决定如何呈现（如操作日志区在服务不可用时直接不渲染）
    async function observe<T>(operation: string, call: () => Promise<GitUiResult<T>>, background = false, sync?: GitSyncInput, silent = false): Promise<GitUiResult<T>> {
      const started = generation
      const request = (reads.get(operation) ?? 0) + 1
      if (background) reads.set(operation, request)
      let result: GitUiResult<T>
      try { result = await call() }
      catch (error) {
        result = { ok: false, code: 'git-failed', error: error instanceof Error ? error.message : String(error) }
      }
      if (!result.ok) result = { ...result, error: sanitizeGitOutput(result.error) }
      if (started !== generation || (background && reads.get(operation) !== request)) return result
      if (silent) return result
      if (result.ok) {
        setFailure(previous => !background || previous?.operation === operation ? undefined : previous)
      } else if (result.markerFiles?.length || result.emptyStep || result.overwriteFiles?.length) {
        setFailure(undefined) // 由对应的确认框处理
      } else if ((result.code !== 'cancelled' && !result.cancelled) || result.interruptedWrite) {
        setFailure({ ...result, operation, sync })
      }
      return result
    }

    const api: GitUiBridge = {
      ...bridge,
      repos: dirs => observe('列出仓库', () => bridge.repos(dirs), true),
      status: path => observe('读取仓库状态', () => bridge.status(path), true),
      integrations: (path, mode) => observe('读取任务交付', () => bridge.integrations(path, mode), true),
      outputList: path => observe('读取命令日志', () => bridge.outputList(path), true),
      refs: path => observe('读取分支与标签', () => bridge.refs(path), true),
      log: input => observe('读取提交历史', () => bridge.log(input), true),
      commitDetail: input => observe('读取提交详情', () => bridge.commitDetail(input), true),
      diff: input => observe('读取差异', () => bridge.diff(input), true),
      mergeIntegration: input => observe('合入任务交付', () => bridge.mergeIntegration(input)),
      dismissIntegration: input => observe('处理任务交付', () => bridge.dismissIntegration!(input)),
      stage: input => observe('暂存', () => bridge.stage(input)),
      unstage: input => observe('取消暂存', () => bridge.unstage(input)),
      discard: input => observe('丢弃改动', () => bridge.discard(input)),
      commit: input => observe('提交', () => bridge.commit(input)),
      sync: input => observe({ fetch: '获取', pull: '拉取', push: '推送' }[input.op], () => bridge.sync(input), false, input),
      conflictResolveSide: input => observe('采用冲突版本', () => bridge.conflictResolveSide(input)),
      conflictContinue: input => observe('继续冲突流程', () => bridge.conflictContinue(input)),
      conflictAbort: input => observe('中止冲突流程', () => bridge.conflictAbort(input)),
      aiCommitMsg: input => observe('起草提交说明', () => bridge.aiCommitMsg(input)),
      dispatchAgent: input => observe('派发 Agent', () => bridge.dispatchAgent(input)),
      openBackupsDir: path => observe('打开备份目录', () => bridge.openBackupsDir(path)),
      branchOp: input => observe({ create: '新建分支', checkout: '切换分支', rename: '重命名分支', delete: '删除分支', merge: '合并分支', rebase: '变基分支' }[input.op] || '分支操作', () => bridge.branchOp(input)),
      tagOp: input => observe(input.op === 'create' ? '创建标签' : '删除标签', () => bridge.tagOp(input)),
      stashOp: input => observe({ save: '保存贮藏', apply: '应用贮藏', pop: '弹出贮藏', drop: '删除贮藏', 'show-diff': '读取贮藏差异' }[input.op] || '贮藏操作', () => bridge.stashOp(input), input.op === 'show-diff'),
      commitOp: input => observe({ checkout: '检出提交', 'checkout-file': '还原历史文件', 'cherry-pick': '拣选提交', revert: '撤销提交', reset: '重置分支', fixup: '创建修补提交', 'rebase-interactive': '交互式变基' }[input.op] || '提交操作', () => bridge.commitOp(input)),
      rebasePlan: input => observe('读取变基计划', () => bridge.rebasePlan!(input), true),
      mergePreview: input => observe('检查合并冲突', () => bridge.mergePreview!(input), true),
      opLog: path => observe('读取操作日志', () => bridge.opLog!(path), true, undefined, true),
      opUndo: input => observe('撤销操作', () => bridge.opUndo!(input)),
      restackPlan: input => observe('检查 Restack', () => bridge.restackPlan!(input), true),
      restack: input => observe('Restack', () => bridge.restack!(input)),
      worktrees: path => observe('读取工作树', () => bridge.worktrees!(path), true, undefined, true),
      worktreeOp: input => observe({ add: '添加工作树', remove: '移除工作树', prune: '清理工作树', reveal: '定位工作树', open: '打开工作树' }[input.op], () => bridge.worktreeOp!(input)),
      applyHunk: input => observe('应用差异块', () => bridge.applyHunk(input)),
      applyLines: input => observe('应用选中行', () => bridge.applyLines!(input)),
      compareRefs: input => observe('对比分支或提交', () => bridge.compareRefs!(input), true),
      blame: input => observe('逐行追溯', () => bridge.blame!(input), true),
      fetchAll: input => observe('批量检查更新', () => bridge.fetchAll!(input)),
      ignoreFile: input => observe('添加忽略规则', () => bridge.ignoreFile(input)),
      revealFile: input => observe(input.open ? '打开文件' : '定位文件', () => bridge.revealFile(input)),
      clearStaleLock: input => observe('清除死锁', () => bridge.clearStaleLock!(input))
    }
    for (const key of Object.keys(api) as (keyof GitUiBridge)[]) {
      if (typeof bridge[key] !== 'function') Reflect.deleteProperty(api, key)
    }
    return { api, invalidate: () => { generation++; reads.clear() } }
  }, [bridge])

  useLayoutEffect(() => {
    setFailure(undefined)
    return scope.invalidate
  }, [scope, dir])
  return { api: scope.api, failure, dismiss: () => setFailure(current => current === failure ? undefined : current) }
}
