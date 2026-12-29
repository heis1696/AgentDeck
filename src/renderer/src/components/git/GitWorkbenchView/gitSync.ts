// 获取、拉取、推送流程：凭据重试、冲突处理，以及远端领先时先拉后推。
import type { GitConflictKind, GitPullMode, GitSyncData, GitSyncInput, GitUiBridge, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import type { MutableRefObject } from 'react'
import { sharedPathKey } from '../../../../../shared/path-key'
import { ui } from '../../../ui/interaction-center'
import { expectedRevision, showError, type GitActions } from '../controls'
import { summarizeGitMessage } from '../gitFileActions'
import type { useRepoCommands } from '../useRepoCommands'
import { PULL_STRATEGY_LABEL } from './model'
import { buildSyncInput, confirmForcePush, confirmPush, PUSH_BEHIND_PATTERN, shouldOpenAuthPrompt, type AuthPromptState, type SyncAuthOptions } from './syncModel'

export function createGitSync({ api, dir, status, latestStatus, mounted, run, commands, pullMode, autoResolveConflict, setAuthPrompt, workingTree, choice, onOpenTask, dismiss }: {
  api: GitUiBridge
  dir: string
  status?: GitWorkbenchStatus
  latestStatus: MutableRefObject<GitWorkbenchStatus | undefined>
  mounted: MutableRefObject<boolean>
  run: GitActions['run']
  commands: ReturnType<typeof useRepoCommands>
  pullMode: GitPullMode
  autoResolveConflict: boolean
  setAuthPrompt: (prompt: AuthPromptState | null) => void
  workingTree: (file?: string) => void
  choice: GitActions['choice']
  onOpenTask: (id: string) => void
  dismiss: () => void
}) {
  function notifySyncSuccess(fallbackLabel: string, result: GitSyncData) {
    setAuthPrompt(null)
    ui.toast.success(summarizeGitMessage(result.summary, 140) || fallbackLabel)
    if (result.credentialSaved) {
      ui.toast.success('远端凭据验证通过，已加密保存到 AgentDeck 密码库')
    } else if (result.systemCredentialAdopted) {
      ui.toast.success('已切换为系统凭据管理器托管（支持 2FA）')
    }
  }

  async function pullAndMaybeResolve(
    options?: SyncAuthOptions & {
      retry?: GitSyncInput
      label?: string
      pushToken?: string
      expectedStatus?: GitWorkbenchStatus
      skipConfirm?: boolean
    }
  ): Promise<'ok' | 'failed' | 'pending'> {
    const strategy = options?.retry?.pullMode ?? pullMode
    if (!options?.retry && !options?.skipConfirm && !await commands.confirmIfActive('拉取远端改动？', `拉取（${PULL_STRATEGY_LABEL[strategy]}）将更新当前分支和工作区。`, '拉取')) {
      return 'failed'
    }
    const opId = crypto.randomUUID()
    const snapshot = options?.expectedStatus ?? latestStatus.current
    const writeGuard = !snapshot ? {} : {
      expectedHeadSha: snapshot.headSha,
      expectedBranch: snapshot.detached ? '' : snapshot.branch
    }
    const baseInput: GitSyncInput = options?.retry
      ? {
        dir: options.retry.dir,
        op: 'pull',
        opId,
        ...writeGuard,
        pullMode: strategy
      }
      : { dir, op: 'pull', opId, ...writeGuard, pullMode: strategy }
    const pullToken = options?.retry?.pushToken ?? options?.pushToken
    if (pullToken) baseInput.pushToken = pullToken
    const input = buildSyncInput(baseInput, options)
    let conflictFound: { files?: string[]; kind?: GitConflictKind } | undefined
    const result = await run(() => api.sync(input), {
      readOnly: false,
      label: options?.label ?? `正在拉取远端更新（${PULL_STRATEGY_LABEL[strategy]}）…`,
      opId,
      expectedStatus: options?.expectedStatus,
      onFailure: failed => {
        const targetHost = failed.authHost || latestStatus.current?.remoteOrigin || ''
        if (shouldOpenAuthPrompt(failed, options?.allowInteractiveAuth, targetHost)) {
          setAuthPrompt({
            retry: baseInput,
            host: targetHost,
            authHint: failed.authHint,
            authProviderHint: failed.authProviderHint,
            authError: failed.error
          })
        } else if (failed.code === 'conflict') {
          conflictFound = { files: failed.conflictFiles, kind: failed.conflictKind }
        }
      }
    })
    if (result) {
      notifySyncSuccess('拉取完成', result)
      if (result.mergePending) {
        if (mounted.current) workingTree()
        return 'pending'
      }
      return 'ok'
    }
    if (conflictFound && mounted.current) {
      workingTree()
      if (autoResolveConflict && strategy !== 'manual-merge') {
        const files = conflictFound.files?.length ? conflictFound.files : undefined
        ui.toast.info(`检测到合并冲突${files ? `（${files.length} 个文件）` : ''}，正在自动派发 Agent 智能解决…`)
        const latest = latestStatus.current
        if (latest && mounted.current) {
          const task = await run(() => api.dispatchAgent({
            dir,
            action: 'resolve-conflict',
            agentId: choice.agentId || undefined,
            files,
            conflictKind: conflictFound?.kind || 'merge'
          }), { label: '正在自动派发 Agent 智能解冲突…', expectedStatus: latest })
          if (task) { ui.toast.success(`已自动派发解冲突任务：${task.title}`); onOpenTask(task.taskId) }
        }
      }
    }
    return 'failed'
  }

  function readPushTarget() {
    const next = latestStatus.current
    if (!next || !mounted.current) return
    if (!status || next.branch !== status.branch || next.detached || next.unborn || next.conflictKind ||
      next.ownership !== 'writable-main' || next.upstream !== status.upstream || next.remoteOrigin !== status.remoteOrigin ||
      sharedPathKey(next.repoDir) !== sharedPathKey(status.repoDir)) {
      ui.toast.error('拉取后分支、远端或工作区状态已变化，已停止自动推送。请刷新后核对。')
      return
    }
    return next
  }

  async function sync(
    op: GitSyncInput['op'],
    retry?: GitSyncInput,
    options?: SyncAuthOptions & { allowAutoPull?: boolean; expectedStatus?: GitWorkbenchStatus; prune?: boolean; forceWithLease?: boolean }
  ) {
    if (retry && op !== 'fetch' && (retry.expectedHeadSha !== latestStatus.current?.headSha ||
      retry.expectedBranch !== expectedRevision(latestStatus.current).expectedBranch)) {
      ui.toast.error('登录期间分支或提交已变化，请核对后重新同步。')
      return
    }
    if (op === 'pull') {
      await pullAndMaybeResolve({
        retry,
        allowInteractiveAuth: options?.allowInteractiveAuth,
        resetSystemCredential: options?.resetSystemCredential,
        authProviderHint: options?.authProviderHint,
        ephemeralCredential: options?.ephemeralCredential,
        saveCredentialOnSuccess: options?.saveCredentialOnSuccess,
        expectedStatus: options?.expectedStatus
      })
      return
    }
    const force = op === 'push' && (retry?.forceWithLease ?? options?.forceWithLease) === true
    const prune = op === 'fetch' && (retry?.prune ?? options?.prune) === true
    let allowAutoPull = !force && options?.allowAutoPull !== false && !retry
    const snapshot = options?.expectedStatus ?? latestStatus.current
    let pushToken = retry?.pushToken
    if (op === 'push' && !pushToken) {
      if (!snapshot) return
      try {
        if (force && !await confirmForcePush()) return
        const preview = await api.sync({ dir, op, previewPush: true, ...expectedRevision(snapshot) })
        if (!preview.ok) return ui.toast.error(preview.error)
        if (!mounted.current || !preview.data.pushToken) return
        allowAutoPull = allowAutoPull && preview.data.canAutoPull === true
        if (!await confirmPush(preview.data, snapshot, () => mounted.current ? latestStatus.current : undefined)) return
        pushToken = preview.data.pushToken
      } catch (reason) { showError(reason); return }
    }
    // 傻瓜式推送：已知远端领先时直接先拉取合并再推送，无需用户手动点 Fetch / Pull
    if (op === 'push' && !retry && allowAutoPull && (latestStatus.current?.behind ?? 0) > 0) {
      ui.toast.info('检测到远端有新提交，正在拉取…')
      const pulled = await pullAndMaybeResolve({ label: '远端有新提交，正在自动拉取合并…', pushToken, expectedStatus: snapshot })
      if (pulled !== 'ok' || !mounted.current) return
      const fresh = await readPushTarget()
      if (fresh) await sync('push', undefined, { ...options, allowAutoPull: false, expectedStatus: fresh })
      return
    }
    const opId = crypto.randomUUID()
    const writeGuard = op === 'fetch' || !snapshot ? {} : {
      expectedHeadSha: snapshot.headSha,
      expectedBranch: snapshot.detached ? '' : snapshot.branch
    }
    const baseInput: GitSyncInput = retry
      ? {
        dir: retry.dir,
        op: retry.op,
        opId,
        ...writeGuard,
        ...(retry.setUpstream !== undefined ? { setUpstream: retry.setUpstream } : {})
      }
      : {
        dir,
        op,
        opId,
        ...writeGuard,
        ...(op === 'push' ? { setUpstream: !snapshot?.upstream } : {})
      }
    if (pushToken) baseInput.pushToken = pushToken
    if (force) baseInput.forceWithLease = true
    if (prune) baseInput.prune = true
    const input = buildSyncInput(baseInput, options)
    const opLabel = prune ? '正在检查并清理远端分支…' : force ? '正在带保护强制推送…' : op === 'fetch' ? '正在检查远端更新…' : '正在推送提交到远端…'
    let pushRejectedBehind = false
    let leaseRejected = false
    const result = await run(() => api.sync(input), {
      readOnly: op === 'fetch', refreshScope: 'full',
      label: opLabel,
      opId,
      expectedStatus: options?.expectedStatus,
      onFailure: failed => {
        const targetHost = failed.authHost || latestStatus.current?.remoteOrigin || ''
        if (shouldOpenAuthPrompt(failed, options?.allowInteractiveAuth, targetHost)) {
          setAuthPrompt({
            retry: baseInput,
            host: targetHost,
            authHint: failed.authHint,
            authProviderHint: failed.authProviderHint,
            authError: failed.error
          })
        } else if (force && failed.code === 'stale-ref') {
          leaseRejected = true
        } else if (op === 'push' && allowAutoPull && failed.code === 'git-failed' && PUSH_BEHIND_PATTERN.test(failed.error)) {
          pushRejectedBehind = true
        } else if ((force || prune) && failed.code !== 'cancelled' && failed.code !== 'stale-ref') {
          ui.toast.error(failed.error)
        }
      }
    })
    if (result) {
      notifySyncSuccess('同步完成', result)
      return
    }
    if (leaseRejected && mounted.current) ui.toast.error('远端分支已被他人更新，已拒绝覆盖；请先拉取')
    // 推送被远端拒绝（non-fast-forward / fetch first）时，自动拉取合并并重试推送一次
    if (pushRejectedBehind && mounted.current) {
      dismiss()
      ui.toast.info('远端有新提交，正在拉取…')
      const pulled = await pullAndMaybeResolve({
        label: '远端有新提交，正在自动拉取合并…',
        pushToken,
        expectedStatus: snapshot,
        allowInteractiveAuth: options?.allowInteractiveAuth,
        resetSystemCredential: options?.resetSystemCredential,
        authProviderHint: options?.authProviderHint,
        ephemeralCredential: options?.ephemeralCredential,
        saveCredentialOnSuccess: options?.saveCredentialOnSuccess
      })
      if (pulled !== 'ok' || !mounted.current) return
      const fresh = await readPushTarget()
      if (fresh) await sync('push', undefined, { ...options, allowAutoPull: false, expectedStatus: fresh })
    }
  }

  async function smartSyncAll() {
    const pulled = await pullAndMaybeResolve({ label: `一键同步：正在拉取更新（${PULL_STRATEGY_LABEL[pullMode]}）…` })
    if (pulled !== 'ok' || !mounted.current) return
    const fresh = await readPushTarget()
    if (fresh) await sync('push', undefined, { allowAutoPull: false, expectedStatus: fresh })
  }

  return { sync, smartSyncAll }
}
