// 同步与凭据重试用到的类型、入参拼装、判定规则和首次推送确认。
import type { GitAuthFailureHint, GitCredentialProvider, GitSyncData, GitSyncEphemeralCredential, GitSyncInput, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import { ui } from '../../../ui/interaction-center'
import { sameRevision, type GitFailure } from '../controls'

export interface AuthPromptState {
  retry: GitSyncInput
  host: string
  authHint?: GitAuthFailureHint
  authProviderHint?: GitCredentialProvider
  authError?: string
}

export interface SyncAuthOptions {
  allowInteractiveAuth?: boolean
  resetSystemCredential?: boolean
  authProviderHint?: GitCredentialProvider
  ephemeralCredential?: GitSyncEphemeralCredential
  saveCredentialOnSuccess?: boolean
}

export function buildSyncInput(base: GitSyncInput, options?: SyncAuthOptions): GitSyncInput {
  return {
    ...base,
    ...(options?.allowInteractiveAuth ? { allowInteractiveAuth: true } : {}),
    ...(options?.resetSystemCredential ? { resetSystemCredential: true } : {}),
    ...(options?.authProviderHint ? { authProviderHint: options.authProviderHint } : {}),
    ...(options?.ephemeralCredential ? { ephemeralCredential: options.ephemeralCredential } : {}),
    ...(options?.saveCredentialOnSuccess ? { saveCredentialOnSuccess: true } : {})
  }
}

export function shouldOpenAuthPrompt(failed: GitFailure, allowInteractiveAuth?: boolean, targetHost?: string): boolean {
  if (failed.code !== 'auth-required' || !targetHost) return false
  if (!allowInteractiveAuth) return true
  return (
    failed.authHint === 'gcm-oauth-unconfigured'
    || failed.authHint === 'gcm-unavailable'
    || failed.authHint === 'two-factor-required'
  )
}

export const PUSH_BEHIND_PATTERN = /non-fast-forward|fetch first|contains work that you do not have locally|tip of your current branch is behind|\[rejected\]/i

export function confirmForcePush() {
  return ui.confirm({
    title: '强制推送到远端分支？',
    body: '这个分支的历史被改写过（提交做过修补或变基），普通推送会被拒绝。\n\n只有当远端分支仍停在本机上次看到的提交时才会覆盖。\n如果别人在这期间推送了新提交，会直接拒绝，不会丢任何提交。',
    confirmText: '仍然强制推送',
    danger: true
  })
}

export async function confirmPush(preview: GitSyncData, snapshot: GitWorkbenchStatus, current: () => GitWorkbenchStatus | undefined) {
  const key = preview.pushTargetKey && `agentdeck:git-workbench:push:${preview.pushTargetKey}`
  let previous: string | null = null
  try { if (key) previous = window.localStorage.getItem(key) } catch {}
  const risk = preview.pushWorkerKey
  const ask = !previous || (risk && previous !== risk)
  if (ask && !await ui.confirm({
    title: risk ? '检查 AgentDeck Worker 提交' : '首次推送到此目标？',
    body: `${preview.summary}\n确认后，向同一目标正常推送时不再询问。`,
    confirmText: risk ? '仍然推送' : '推送',
    danger: !!risk
  })) return false
  const latest = current()
  if (!latest || !sameRevision(snapshot, latest)) return false
  if (ask && key) {
    try { window.localStorage.setItem(key, risk || 'confirmed') } catch {}
  }
  return true
}
