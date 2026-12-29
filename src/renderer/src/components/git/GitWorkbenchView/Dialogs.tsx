// 仓库视图自带的弹窗：凭据登录、凭据库与合并分支。
import type { GitSyncInput, GitUiBridge, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import { expectedRevision, type GitActions } from '../controls'
import { GitCredentialLoginDialog, GitCredentialVaultDialog } from '../GitCredentialDialog'
import { GitInputDialog } from '../GitInputDialog'
import type { AuthPromptState, SyncAuthOptions } from './syncModel'
import type { useBranchActions } from './useBranchActions'

export function CredentialDialogs({ authPrompt, setAuthPrompt, sync, api, vaultOpen, setVaultOpen, status, dir }: {
  authPrompt: AuthPromptState | null
  setAuthPrompt: (prompt: AuthPromptState | null) => void
  sync: (op: GitSyncInput['op'], retry?: GitSyncInput, options?: SyncAuthOptions) => Promise<unknown>
  api: GitUiBridge
  vaultOpen: boolean
  setVaultOpen: (open: boolean) => void
  status?: GitWorkbenchStatus
  dir: string
}) {
  return <>
    {authPrompt && <GitCredentialLoginDialog
      op={authPrompt.retry.op}
      initialHost={authPrompt.host}
      authHint={authPrompt.authHint}
      authProviderHint={authPrompt.authProviderHint}
      authError={authPrompt.authError}
      api={api}
      onClose={() => setAuthPrompt(null)}
      onRetryCredential={({ credential, saveOnSuccess }) => {
        const retry = authPrompt.retry
        setAuthPrompt(null)
        void sync(retry.op, retry, {
          ephemeralCredential: credential,
          saveCredentialOnSuccess: saveOnSuccess
        })
      }}
      onFallbackSystemAuth={options => {
        const retry = authPrompt.retry
        setAuthPrompt(null)
        void sync(retry.op, retry, {
          allowInteractiveAuth: true,
          ...(options?.resetSystemCredential ? { resetSystemCredential: true } : {}),
          ...(options?.authProviderHint ? { authProviderHint: options.authProviderHint } : {})
        })
      }}
    />}
    {vaultOpen && <GitCredentialVaultDialog defaultHost={status?.remoteOrigin || ''} currentDir={dir} api={api} onClose={() => setVaultOpen(false)} />}
  </>
}

export function MergeDialog({ mergeTarget, setMergeTarget, run, api }: Pick<ReturnType<typeof useBranchActions>, 'mergeTarget' | 'setMergeTarget'> & {
  run: GitActions['run']
  api: GitUiBridge
}) {
  return mergeTarget && <GitInputDialog kind="merge" dir={mergeTarget.status.dir} mergePreview={api.mergePreview} destination={mergeTarget.status.branch} sources={[...mergeTarget.sources.keys()]} onClose={() => setMergeTarget(undefined)} onSubmit={({ name: source, message }) => {
    setMergeTarget(undefined)
    const refKind = source.startsWith('refs/heads/') ? 'local' : 'remote'
    const name = source.replace(/^refs\/(heads|remotes)\//, '')
    const target = mergeTarget.status
    void run(() => api.branchOp({ dir: target.dir, ...expectedRevision(target), op: 'merge', name, refKind, expectedSourceSha: mergeTarget.sources.get(source), noFf: message === 'no-ff', ffOnly: !message }), { label: `正在合并分支 ${name}…`, expectedStatus: target })
  }} />
}
