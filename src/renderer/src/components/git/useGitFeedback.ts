import { useLayoutEffect, useMemo, useState } from 'react'
import { sanitizeGitOutput, type GitSyncInput, type GitUiBridge, type GitUiResult } from '../../../../shared/git-ui'
import type { GitFailure } from './controls'

export type GitErrorNotice = GitFailure & { operation: string; sync?: GitSyncInput }

export function useGitFeedback(bridge: GitUiBridge, dir?: string) {
  const [failure, setFailure] = useState<GitErrorNotice>()
  const scope = useMemo(() => {
    let generation = 0
    const reads = new Map<string, number>()
    async function observe<T>(operation: string, call: () => Promise<GitUiResult<T>>, background = false, sync?: GitSyncInput): Promise<GitUiResult<T>> {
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
      if (result.ok) {
        setFailure(previous => !background || previous?.operation === operation ? undefined : previous)
      } else if (result.code !== 'cancelled' && !result.cancelled) {
        setFailure({ ...result, operation, sync })
      }
      return result
    }

    const api: GitUiBridge = {
      ...bridge,
      repos: dirs => observe('列出仓库', () => bridge.repos(dirs), true),
      status: path => observe('读取仓库状态', () => bridge.status(path), true),
      integrations: path => observe('读取集成分支', () => bridge.integrations(path), true),
      outputList: path => observe('读取 Output', () => bridge.outputList(path), true),
      refs: path => observe('读取分支与标签', () => bridge.refs(path), true),
      log: input => observe('读取提交历史', () => bridge.log(input), true),
      commitDetail: input => observe('读取提交详情', () => bridge.commitDetail(input), true),
      diff: input => observe('读取差异', () => bridge.diff(input), true),
      mergeIntegration: input => observe('合入集成分支', () => bridge.mergeIntegration(input)),
      stage: input => observe('暂存', () => bridge.stage(input)),
      unstage: input => observe('取消暂存', () => bridge.unstage(input)),
      discard: input => observe('丢弃改动', () => bridge.discard(input)),
      commit: input => observe('提交', () => bridge.commit(input)),
      sync: input => observe({ fetch: 'Fetch', pull: 'Pull', push: 'Push' }[input.op], () => bridge.sync(input), false, input),
      conflictResolveSide: input => observe('采用冲突版本', () => bridge.conflictResolveSide(input)),
      conflictContinue: input => observe('继续冲突流程', () => bridge.conflictContinue(input)),
      conflictAbort: input => observe('中止冲突流程', () => bridge.conflictAbort(input)),
      aiCommitMsg: input => observe('起草提交说明', () => bridge.aiCommitMsg(input)),
      dispatchAgent: input => observe('派发 Agent', () => bridge.dispatchAgent(input)),
      openBackupsDir: path => observe('打开备份目录', () => bridge.openBackupsDir(path)),
      branchOp: input => observe(`分支 ${input.op}`, () => bridge.branchOp(input)),
      tagOp: input => observe(`标签 ${input.op}`, () => bridge.tagOp(input)),
      stashOp: input => observe(`贮藏 ${input.op}`, () => bridge.stashOp(input)),
      commitOp: input => observe(`提交 ${input.op}`, () => bridge.commitOp(input)),
      applyHunk: input => observe('应用差异块', () => bridge.applyHunk(input)),
      ignoreFile: input => observe('添加忽略规则', () => bridge.ignoreFile(input)),
      revealFile: input => observe(input.open ? '打开文件' : '定位文件', () => bridge.revealFile(input))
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
