import { sanitizeGitOutput } from '../../shared/git-ui'
import type { GitConflictKind, GitDirOwnership, GitSyncData, GitSyncInput, GitUiResult } from '../../shared/git-ui'
import type { WriteContext } from './commit'

type GitResult = Awaited<ReturnType<WriteContext['git']>>
type Failure = Extract<GitUiResult<never>, { ok: false }>

function cancelled(outputId?: string): Failure {
  return { ok: false, code: 'cancelled', error: '同步已取消', cancelled: true, ...(outputId ? { outputId } : {}) }
}

function commandFailure(result: GitResult, signal?: AbortSignal): Failure {
  if (result.cancelled || signal?.aborted) return cancelled(result.outputId)
  const text = sanitizeGitOutput(result.stderr.trim() || result.stdout.trim() || 'Git 同步失败')
  const authRequired = /authentication failed|authorization failed|access denied|permission denied \(publickey|could not read (?:username|password)|terminal prompts? disabled|(?:http|status|error|returned error)[^\r\n]*\b(?:401|403)\b|invalid (?:username|password|credentials)|repository not found.*authentication/i.test(text)
  if (authRequired) return { ok: false, code: 'auth-required', error: `远端认证失败，请检查凭据和仓库访问权限。\n${text}`, authRequired: true, ...(result.outputId ? { outputId: result.outputId } : {}) }
  return { ok: false, code: /\btimed?\s*out\b|\btimeout\b/i.test(text) ? 'timeout' : 'git-failed', error: text, ...(result.outputId ? { outputId: result.outputId } : {}) }
}

async function pushArgs(ctx: WriteContext, input: GitSyncInput, signal?: AbortSignal): Promise<string[] | Failure> {
  const upstream = await ctx.git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { signal })
  if (upstream.cancelled || signal?.aborted) return cancelled(upstream.outputId)
  if (upstream.truncated) return commandFailure(upstream, signal)
  if (upstream.ok && upstream.stdout.trim()) return ['push', '--progress', ...(input.setUpstream ? ['--set-upstream'] : [])]
  if (!upstream.ok && upstream.code !== 1 && upstream.code !== 128) return commandFailure(upstream, signal)

  const branch = await ctx.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal })
  if (branch.cancelled || signal?.aborted) return cancelled(branch.outputId)
  if (!branch.ok || branch.truncated || !branch.stdout.trim()) {
    return { ok: false, code: 'bad-request', error: '游离 HEAD 不能自动设置上游分支', ...(branch.outputId ? { outputId: branch.outputId } : {}) }
  }
  const branchName = branch.stdout.trim()
  const remotes = await ctx.git(['remote'], { signal })
  if (!remotes.ok || remotes.truncated || remotes.cancelled) return commandFailure(remotes, signal)
  const names = remotes.stdout.split(/\r?\n/).filter(Boolean)
  if (!names.length) return { ok: false, code: 'bad-request', error: '尚未配置远端仓库' }
  const configured = await ctx.git(['config', '--get', `branch.${branchName}.remote`], { signal })
  if (configured.cancelled || signal?.aborted) return cancelled(configured.outputId)
  if (configured.truncated || (!configured.ok && configured.code !== 1)) return commandFailure(configured, signal)
  const pushDefault = await ctx.git(['config', '--get', 'remote.pushDefault'], { signal })
  if (pushDefault.cancelled || signal?.aborted) return cancelled(pushDefault.outputId)
  if (pushDefault.truncated || (!pushDefault.ok && pushDefault.code !== 1)) return commandFailure(pushDefault, signal)
  const configuredName = configured.stdout.trim()
  const defaultName = pushDefault.stdout.trim()
  const remote = names.includes(configuredName) ? configuredName : names.includes(defaultName) ? defaultName : names.includes('origin') ? 'origin' : names.length === 1 ? names[0] : ''
  if (!remote) return { ok: false, code: 'bad-request', error: '存在多个远端，请先配置当前分支的上游远端' }
  return ['push', '--progress', '--set-upstream', '--', remote, `HEAD:refs/heads/${branchName}`]
}

async function conflictDetails(ctx: WriteContext): Promise<{ conflictKind?: GitConflictKind; conflictFiles?: string[] }> {
  const conflictKind = await ctx.conflictKind()
  if (!conflictKind) return {}
  const files = await ctx.git(['diff', '--name-only', '--diff-filter=U', '-z'])
  return { conflictKind, ...(files.ok && !files.truncated ? { conflictFiles: files.stdout.split('\0').filter(Boolean) } : {}) }
}

export async function sync(ctx: WriteContext, input: GitSyncInput, signal?: AbortSignal, ownership: GitDirOwnership = 'writable-main'): Promise<GitUiResult<GitSyncData>> {
  try {
    if (signal?.aborted) return cancelled()
    if (!input || !['fetch', 'pull', 'push'].includes(input.op)) return { ok: false, code: 'bad-request', error: '无效的同步操作' }
    if (input.pullMode && !['ff-only', 'merge', 'rebase'].includes(input.pullMode)) return { ok: false, code: 'bad-request', error: '无效的拉取模式' }
    let args: string[]
    if (input.op === 'fetch') {
      args = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', 'fetch', '--no-write-fetch-head', '--no-recurse-submodules', '--progress']
      if (ownership !== 'writable-main') {
        const config = await ctx.git(['config', '--get-regexp', '^remote\\..+\\.fetch$'], { signal })
        if (config.cancelled || signal?.aborted) return cancelled(config.outputId)
        const specs = config.stdout.split(/\r?\n/).filter(Boolean)
        const byRemote = new Map<string, string[]>()
        for (const line of specs) {
          const match = /^remote\.(.+)\.fetch (\+?[^:\s]+:refs\/remotes\/[^:\s]+)$/.exec(line)
          if (!match || match[2].includes('..')) return { ok: false, code: ownership, error: '受保护仓库仅允许更新远端跟踪引用，请检查 fetch 映射' }
          const list = byRemote.get(match[1]) ?? []
          list.push(match[2])
          byRemote.set(match[1], list)
        }
        if (!config.ok || config.truncated || !byRemote.size) {
          return { ok: false, code: ownership, error: '受保护仓库仅允许更新远端跟踪引用，请检查 fetch 映射' }
        }
        const branch = await ctx.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal })
        if (branch.cancelled || signal?.aborted) return cancelled(branch.outputId)
        const branchConfig = branch.ok && branch.stdout.trim()
          ? await ctx.git(['config', '--get', `branch.${branch.stdout.trim()}.remote`], { signal })
          : undefined
        if (branchConfig?.cancelled || signal?.aborted) return cancelled(branchConfig?.outputId)
        const branchRemote = branchConfig?.ok ? branchConfig.stdout.trim() : ''
        const remote = (branchRemote && byRemote.has(branchRemote)) ? branchRemote
          : byRemote.has('origin') ? 'origin'
          : byRemote.size === 1 ? [...byRemote.keys()][0] : ''
        if (!remote) return { ok: false, code: ownership, error: '受保护仓库存在多个远端，无法确定安全 fetch 目标' }
        args.push('--no-tags', '--no-prune-tags', '--', remote, ...byRemote.get(remote)!)
      }
    } else if (input.op === 'pull') args = ['pull', '--progress', input.pullMode === 'rebase' ? '--rebase' : input.pullMode === 'merge' ? '--no-rebase' : '--ff-only']
    else {
      const result = await pushArgs(ctx, input, signal)
      if (!Array.isArray(result)) return result
      args = result
    }
    const result = await ctx.git(args, { readOnly: false, signal, env: {
      GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: input.allowInteractiveAuth === true ? 'always' : 'never',
      GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true'
    } })
    if (result.ok && !result.cancelled) {
      return { ok: true, data: { op: input.op, summary: sanitizeGitOutput((result.stdout.trim() || result.stderr.trim() || '同步完成')) }, ...(result.outputId ? { outputId: result.outputId } : {}) }
    }
    const failed = commandFailure(result, signal)
    if (failed.code === 'cancelled') {
      try {
        return { ...failed, ...await conflictDetails(ctx) }
      } catch {
        return failed
      }
    }
    if (failed.code === 'auth-required') return failed
    const details = await conflictDetails(ctx)
    return details.conflictKind ? { ...failed, code: 'conflict', ...details } : failed
  } catch (error) {
    if (signal?.aborted) return cancelled()
    return { ok: false, code: 'git-failed', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
  }
}
