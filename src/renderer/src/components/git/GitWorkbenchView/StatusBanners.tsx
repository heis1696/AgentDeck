// 顶栏下方的提示区：操作进度、index.lock、错误与受保护仓库说明。
import type { GitUiBridge, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import { cancel, Protection } from '../controls'
import { ErrorBanner, IndexLockBanner, OperationProgressBar, type ActiveOperation } from '../GitBanners'
import type { GitErrorNotice } from '../useGitFeedback'
import type { useRepoCommands } from '../useRepoCommands'
import type { AuthPromptState } from './syncModel'

export function StatusBanners({ activeOp, setOutput, api, status, busy, handleClearStaleLock, refreshAll, failure, dismiss, disabled, commands, setAuthPrompt }: {
  activeOp: ActiveOperation | null
  setOutput: (open: boolean) => void
  api: GitUiBridge
  status?: GitWorkbenchStatus
  busy: boolean
  handleClearStaleLock: () => Promise<void>
  refreshAll: () => void
  failure?: GitErrorNotice
  dismiss: () => void
  disabled: boolean
  commands: Pick<ReturnType<typeof useRepoCommands>, 'open'>
  setAuthPrompt: (prompt: AuthPromptState) => void
}) {
  return <>
    {activeOp && <OperationProgressBar activeOp={activeOp} onOutput={() => setOutput(true)}
      onCancel={activeOp.opId ? () => void cancel(api, activeOp.opId!) : undefined} />}
    {status?.indexLock && <IndexLockBanner
      lock={status.indexLock}
      canClear={status.ownership === 'writable-main' && typeof api.clearStaleLock === 'function'}
      busy={busy}
      onClear={() => void handleClearStaleLock()}
      onRefresh={refreshAll}
    />}
    {failure && <ErrorBanner failure={failure} dismiss={dismiss} onOutput={() => setOutput(true)}
      onRefresh={busy ? undefined : refreshAll}
      onStashUntracked={disabled || !status || !!status.conflictKind ? undefined : () => commands.open('stash', undefined, { includeUntracked: true })}
      onAuthLogin={busy || !status || !(failure.authHost || status.remoteOrigin) || (failure.sync?.op !== 'fetch' && disabled) ? undefined : input => {
        setAuthPrompt({
          retry: input,
          host: failure.authHost || status.remoteOrigin || '',
          authHint: failure.authHint,
          authProviderHint: failure.authProviderHint,
          authError: failure.error
        })
      }} />}
    {status && <Protection status={status} />}
  </>
}
