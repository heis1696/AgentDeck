import { classifyGitAuthFailure, defaultGitPatUsername, detectGitCredentialProvider, looksLikeGitPat, normalizeGitCredentialHost, sanitizeGitOutput } from '../../shared/git-ui'
import type { GitConflictKind, GitCredentialProvider, GitDirOwnership, GitSyncData, GitSyncInput, GitSyncEphemeralCredential, GitUiResult } from '../../shared/git-ui'
import type { WriteContext } from './commit'
import { createHash } from 'node:crypto'
import { gitAuthHintMessage, isGcmBuiltinProvider } from './credentials'
import type { CredentialSession, GitCredentialVault } from './credentials'

type GitResult = Awaited<ReturnType<WriteContext['git']>>
type Failure = Extract<GitUiResult<never>, { ok: false }>

function cancelled(outputId?: string): Failure {
  return { ok: false, code: 'cancelled', error: '同步已取消', cancelled: true, ...(outputId ? { outputId } : {}) }
}

const OP_LABEL: Record<GitSyncInput['op'], string> = { fetch: '获取', pull: '拉取', push: '推送' }

function commandFailure(result: GitResult, signal?: AbortSignal, authHost?: string): Failure {
  if (result.cancelled || signal?.aborted) return cancelled(result.outputId)
  const text = sanitizeGitOutput(result.stderr.trim() || result.stdout.trim() || 'Git 同步失败')
  const classified = classifyGitAuthFailure(text)
  if (classified.authRequired) {
    const hint = classified.hint ?? 'invalid-credentials'
    const providerHint = classified.providerHint ?? (authHost ? detectGitCredentialProvider(authHost, text) : undefined)
    return {
      ok: false,
      code: 'auth-required',
      error: `${gitAuthHintMessage(hint)}\n${text}`,
      authRequired: true,
      authHint: hint,
      ...(providerHint && providerHint !== 'generic' ? { authProviderHint: providerHint } : {}),
      ...(authHost ? { authHost } : {}),
      ...(result.outputId ? { outputId: result.outputId } : {})
    }
  }
  if (/would be overwritten by merge/i.test(text)) {
    return { ok: false, code: 'git-failed', error: `拉取失败：本地有未提交改动与远端改动冲突，请先提交或点击「贮藏」暂存后再拉取。\n${text}`, ...(result.outputId ? { outputId: result.outputId } : {}) }
  }
  if (/not possible to fast-forward/i.test(text)) {
    return { ok: false, code: 'git-failed', error: `本地和远端各有新提交，无法仅快进。可在同步选项中选择「手动合并」后重新拉取。\n${text}`, ...(result.outputId ? { outputId: result.outputId } : {}) }
  }
  return { ok: false, code: /\btimed?\s*out\b|\btimeout\b/i.test(text) ? 'timeout' : 'git-failed', error: text, ...(result.outputId ? { outputId: result.outputId } : {}) }
}

/** 格式化为简洁单行中文摘要（完整多行输出始终保留在 GitOutput 命令日志） */
export function formatSyncSummary(op: GitSyncInput['op'], stdout: string, stderr: string): string {
  const label = OP_LABEL[op]
  const combined = sanitizeGitOutput([stdout, stderr].filter(Boolean).join('\n'))
  if (/already up[- ]to[- ]date/i.test(combined)) return `${label}完成 · 已是最新，无需更新`
  if (/everything up-to-date/i.test(combined)) return '推送完成 · 远端已是最新'
  const stat = /(\d+)\s+files?\s+changed(?:,\s*(\d+)\s+insertions?\(\+\))?(?:,\s*(\d+)\s+deletions?\(-\))?/i.exec(combined)
  if (stat) {
    const parts: string[] = []
    if (stat[2]) parts.push(`+${stat[2]}`)
    if (stat[3]) parts.push(`-${stat[3]}`)
    return `${label}完成 · 更新 ${stat[1]} 个文件${parts.length ? `（${parts.join(' / ')}）` : ''}`
  }
  const meaningful = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^(?:remote:|Enumerating|Counting|Compressing|Writing|Total |Receiving|Resolving|Unpacking|From |warning:)/i.test(line))
  if (op === 'fetch') return meaningful.length ? `获取完成 · ${meaningful[0].replace(/\s+/g, ' ').slice(0, 120)}` : '获取完成 · 远端分支已同步'
  if (op === 'push') {
    const refLine = meaningful.find((line) => line.includes('->')) || meaningful[0]
    return refLine ? `推送完成 · ${refLine.replace(/\s+/g, ' ').slice(0, 120)}` : '推送完成'
  }
  const picked = meaningful[0] || ''
  return picked ? `${label}完成 · ${picked.replace(/\s+/g, ' ').slice(0, 120)}` : `${label}完成`
}

export interface GitRemoteTarget {
  remoteName: string
  /** 远端原始 URL（未规范化） */
  url: string
  /** 规范化 Origin（protocol://host[:port]，脱敏无凭据/路径） */
  origin: string
}

type RemoteGitFn = (args: string[], opts?: { signal?: AbortSignal; maxBytes?: number }) => Promise<Pick<GitResult, 'ok' | 'stdout' | 'truncated' | 'cancelled' | 'code'>>

/** 解析当前仓库的目标远端：既拿到 remoteName 又拿到原始 URL 与规范化 Origin（供凭据匹配与 ls-remote 验证使用） */
export async function resolveRemoteTarget(
  git: RemoteGitFn,
  options: { op?: GitSyncInput['op']; signal?: AbortSignal; preferredRemote?: string; currentBranch?: string } = {}
): Promise<GitRemoteTarget | undefined> {
  try {
    let remote = options.preferredRemote || ''
    if (!remote) {
      const remotes = await git(['remote'], { signal: options.signal, maxBytes: 16 * 1024 })
      if (!remotes.ok || remotes.truncated || remotes.cancelled) return undefined
      const names = remotes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      if (!names.length) return undefined
      let branchName = options.currentBranch
      if (branchName === undefined) {
        const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal: options.signal, maxBytes: 4096 })
        branchName = branch.ok && !branch.truncated ? branch.stdout.trim() : ''
      }
      let configured = ''
      if (branchName) {
        const cfg = await git(['config', '--get', `branch.${branchName}.remote`], { signal: options.signal, maxBytes: 4096 })
        if (cfg.ok && !cfg.truncated) configured = cfg.stdout.trim()
      }
      let pushDefault = ''
      if (options.op === 'push' && !configured) {
        const cfg = await git(['config', '--get', 'remote.pushDefault'], { signal: options.signal, maxBytes: 4096 })
        if (cfg.ok && !cfg.truncated) pushDefault = cfg.stdout.trim()
      }
      remote = names.includes(configured) ? configured
        : names.includes(pushDefault) ? pushDefault
        : names.includes('origin') ? 'origin'
        : names.length === 1 ? names[0] : ''
    }
    if (!remote) return undefined
    let url = ''
    if (options.op === 'push') {
      const pushUrl = await git(['config', '--get', `remote.${remote}.pushurl`], { signal: options.signal, maxBytes: 4096 })
      if (pushUrl.ok && !pushUrl.truncated) url = pushUrl.stdout.trim()
    }
    if (!url) {
      const fetchUrl = await git(['config', '--get', `remote.${remote}.url`], { signal: options.signal, maxBytes: 4096 })
      if (fetchUrl.ok && !fetchUrl.truncated) url = fetchUrl.stdout.trim()
    }
    const origin = normalizeGitCredentialHost(url)
    if (!origin) return undefined
    return { remoteName: remote, url, origin }
  } catch {
    return undefined
  }
}

export async function resolveRemoteOrigin(
  git: RemoteGitFn,
  options: Parameters<typeof resolveRemoteTarget>[1] = {}
): Promise<string | undefined> {
  return (await resolveRemoteTarget(git, options))?.origin
}

async function pushArgs(ctx: WriteContext, signal?: AbortSignal) {
  const reject = (error: string): Failure => ({ ok: false, code: 'bad-request', error })
  const branch = await ctx.git(['symbolic-ref', '--quiet', 'HEAD'], { signal })
  if (branch.cancelled || signal?.aborted) return cancelled(branch.outputId)
  if (!branch.ok || branch.truncated || !branch.stdout.trim()) {
    return reject('游离 HEAD 不能推送')
  }
  const source = branch.stdout.trim()
  const branchName = source.slice('refs/heads/'.length)
  if (!source.startsWith('refs/heads/') || /^agentdeck\//i.test(branchName)) return reject('不能推送内部工作分支')
  const remotes = await ctx.git(['remote'], { signal })
  if (!remotes.ok || remotes.truncated || remotes.cancelled) return commandFailure(remotes, signal)
  const names = remotes.stdout.split(/\r?\n/).filter(Boolean)
  if (!names.length) return reject('尚未配置远端仓库')
  const configured = await ctx.git(['config', '--get', `branch.${branchName}.remote`], { signal })
  if (configured.cancelled || signal?.aborted) return cancelled(configured.outputId)
  if (configured.truncated || (!configured.ok && configured.code !== 1)) return commandFailure(configured, signal)
  const pushDefault = await ctx.git(['config', '--get', 'remote.pushDefault'], { signal })
  if (pushDefault.cancelled || signal?.aborted) return cancelled(pushDefault.outputId)
  if (pushDefault.truncated || (!pushDefault.ok && pushDefault.code !== 1)) return commandFailure(pushDefault, signal)
  const configuredName = configured.stdout.trim()
  const defaultName = pushDefault.stdout.trim()
  const override = await ctx.git(['config', '--get', `branch.${branchName}.pushRemote`], { signal })
  const merge = await ctx.git(['config', '--get-all', `branch.${branchName}.merge`], { signal })
  for (const result of [override, merge]) {
    if (result.cancelled || result.truncated || (!result.ok && result.code !== 1)) return commandFailure(result, signal)
  }
  const remote = override.stdout.trim() || defaultName || configuredName || (names.includes('origin') ? 'origin' : names.length === 1 ? names[0] : '')
  if (!names.includes(remote) || remote.startsWith('-')) return reject('请先配置有效的推送远端')
  const mirror = await ctx.git(['config', '--bool', '--get', `remote.${remote}.mirror`], { signal })
  if (mirror.cancelled || mirror.truncated || (!mirror.ok && mirror.code !== 1) || mirror.stdout.trim() === 'true') return reject('无法安全推送，请检查远端镜像配置')
  const urls = await ctx.git(['remote', 'get-url', '--push', '--all', remote], { signal })
  if (!urls.ok || urls.truncated || urls.cancelled || urls.stdout.trim().split(/\r?\n/).length !== 1 || !urls.stdout.trim()) return reject('推送远端必须只有一个有效地址')
  const target = (remote === configuredName && merge.stdout.trim()) || source
  const valid = await ctx.git(['check-ref-format', target], { signal })
  if (!valid.ok || !target.startsWith('refs/heads/') || /^refs\/heads\/agentdeck\//i.test(target)) return reject('目标必须是单个普通业务分支')
  const destination = `${remote}/${target.slice(11)}`
  const head = await ctx.git(['rev-parse', '--verify', source], { signal })
  if (!head.ok || head.truncated) return commandFailure(head, signal)
  const fetchUrl = await ctx.git(['remote', 'get-url', remote], { signal })
  const sameEndpoint = fetchUrl.ok && !fetchUrl.truncated && fetchUrl.stdout.trim() === urls.stdout.trim()
  const canAutoPull = sameEndpoint && configuredName === remote && merge.stdout.trim() === target
  const probe = sameEndpoint ? await ctx.git(['ls-remote', '--refs', '--', remote, target], {
    signal, timeoutMs: 12000, env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }
  }) : undefined
  if (signal?.aborted) return cancelled()
  const [remoteSha, remoteRef] = probe?.ok && !probe.truncated ? probe.stdout.trim().split('\t') : []
  const known = remoteRef === target && /^[a-f0-9]{40,64}$/.test(remoteSha)
    && (await ctx.git(['cat-file', '-e', `${remoteSha}^{commit}`], { signal })).ok
  const range = [...(known ? [`^${remoteSha}`] : []), head.stdout.trim(), '--']
  const count = await ctx.git(['rev-list', '--count', ...range], { signal })
  if (!count.ok || count.truncated || count.cancelled) return commandFailure(count, signal)
  const workers = new Set<string>()
  for (const field of ['author', 'committer']) {
    const matches = await ctx.git(['rev-list', `--${field}=AgentDeck Worker`, ...range], { signal })
    if (!matches.ok || matches.truncated || matches.cancelled) return commandFailure(matches, signal)
    for (const sha of matches.stdout.split(/\r?\n/)) if (sha) workers.add(sha)
  }
  const pushTargetKey = createHash('sha256').update(JSON.stringify([ctx.gitDir, source, remote, target, urls.stdout])).digest('hex')
  const pushWorkerKey = workers.size ? createHash('sha256').update(JSON.stringify([known, ...[...workers].sort()])).digest('hex') : undefined
  const scope = known ? `预计推送 ${count.stdout.trim()} 条提交。` : '暂时无法核实远端已有的提交。'
  const warning = !workers.size ? '' : known
    ? `待推送记录中包含 ${workers.size} 条 AgentDeck Worker 提交，可能泄露内部信息，建议取消并检查历史。`
    : `本地历史中有 ${workers.size} 条 AgentDeck Worker 提交，可能已在远端。请先检查是否会发布内部信息。`
  const summary = `${branchName} → ${destination}。${scope}${warning}`
  const pushToken = createHash('sha256').update(JSON.stringify([pushTargetKey, pushWorkerKey, head.stdout, remoteSha, canAutoPull, configuredName, merge.stdout, summary])).digest('hex')
  const setUpstream = !merge.stdout.trim() && (!configuredName || configuredName === remote)
  const args = ['push', '--progress', '--no-follow-tags', '--recurse-submodules=no', '--', remote, `${head.stdout.trim()}:${target}`]
  return { args, remote, target, summary, pushToken, pushTargetKey, pushWorkerKey, canAutoPull, url: urls.stdout.trim(), branchName, destination, setUpstream }
}

async function conflictDetails(ctx: WriteContext): Promise<{ conflictKind?: GitConflictKind; conflictFiles?: string[] }> {
  const conflictKind = await ctx.conflictKind()
  if (!conflictKind) return {}
  const files = await ctx.git(['diff', '--name-only', '--diff-filter=U', '-z'])
  return { conflictKind, ...(files.ok && !files.truncated ? { conflictFiles: files.stdout.split('\0').filter(Boolean) } : {}) }
}

export async function sync(
  ctx: WriteContext,
  input: GitSyncInput,
  signal?: AbortSignal,
  ownership: GitDirOwnership = 'writable-main',
  vault?: GitCredentialVault
): Promise<GitUiResult<GitSyncData>> {
  let credSession: CredentialSession | undefined
  try {
    if (signal?.aborted) return cancelled()
    if (!input || !['fetch', 'pull', 'push'].includes(input.op)) return { ok: false, code: 'bad-request', error: '无效的同步操作' }
    if (input.pullMode && !['ff-only', 'merge', 'manual-merge', 'rebase'].includes(input.pullMode)) return { ok: false, code: 'bad-request', error: '无效的拉取模式' }
    let args: string[]
    let push: Exclude<Awaited<ReturnType<typeof pushArgs>>, Failure> | undefined
    let preferredRemote: string | undefined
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
        preferredRemote = remote
        args.push('--no-tags', '--no-prune-tags', '--', remote, ...byRemote.get(remote)!)
      }
    } else if (input.op === 'pull' && input.pullMode === 'manual-merge') {
      const staged = await ctx.git(['diff', '--cached', '--quiet', '--'], { signal })
      if (staged.cancelled || signal?.aborted) return cancelled(staged.outputId)
      if (staged.code === 1) return { ok: false, code: 'dirty-worktree', error: '请先提交或贮藏已暂存的改动，避免混入合并提交。' }
      if (!staged.ok || staged.truncated) return commandFailure(staged, signal)
      args = ['pull', '--progress', '--no-rebase', '--ff', '--no-squash', '--no-commit', '--no-autostash']
    } else if (input.op === 'pull') args = input.pullMode === 'rebase'
      ? ['pull', '--progress', '--rebase', '--autostash']
      : input.pullMode === 'merge'
        ? ['pull', '--progress', '--no-rebase', '--autostash']
        : ['pull', '--progress', '--ff-only']
    else {
      const result = await pushArgs(ctx, signal)
      if ('ok' in result) return result
      if (input.previewPush) {
        const { summary, pushToken, pushTargetKey, pushWorkerKey, canAutoPull } = result
        return { ok: true, data: { op: 'push', summary, pushToken, pushTargetKey, pushWorkerKey, canAutoPull } }
      }
      if (input.pushToken !== result.pushToken) return { ok: false, code: 'stale-ref', error: '请重新确认推送目标和提交记录' }
      args = result.args
      push = result
      preferredRemote = result.remote
    }
    if (input.op === 'pull' && input.pushToken) {
      const confirmed = await pushArgs(ctx, signal)
      if ('ok' in confirmed) return confirmed
      if (!confirmed.canAutoPull || confirmed.pushToken !== input.pushToken) {
        return { ok: false, code: 'stale-ref', error: '推送目标或上游已变化，已停止自动拉取，请重新确认' }
      }
      args.push('--', confirmed.remote, confirmed.target)
      push = confirmed
    }
    const target = push ? { origin: normalizeGitCredentialHost(push.url) } : await resolveRemoteTarget(ctx.git, { op: input.op, signal, preferredRemote })
    const remoteOrigin = target?.origin ?? undefined
    if (signal?.aborted) return cancelled()
    let effectiveEphemeral: GitSyncEphemeralCredential | undefined
    let effectiveProvider: GitCredentialProvider | undefined
    let internalArgs: readonly string[] | undefined
    const interactive = !input.ephemeralCredential && input.allowInteractiveAuth === true
    if (input.ephemeralCredential && vault && remoteOrigin) {
      // 分支 1：仅本次使用的临时凭据（先验再存，失败绝不写密码库）
      const raw = input.ephemeralCredential
      const mode = raw.mode ?? (looksLikeGitPat(raw.secret) ? 'pat' : 'password')
      const provider = raw.provider ?? detectGitCredentialProvider(remoteOrigin)
      let username = raw.username.trim()
      if (mode === 'pat' && !username) username = defaultGitPatUsername(provider)
      if (!username || username.length > 512 || /[\x00-\x1f\x7f]/.test(username)) {
        return { ok: false, code: 'bad-request', error: '临时凭据缺少有效用户名，无法完成认证' }
      }
      effectiveEphemeral = { username, secret: raw.secret, mode, ...(provider ? { provider } : {}) }
      credSession = await vault.createSession(remoteOrigin, effectiveEphemeral)
    } else if (interactive) {
      // 分支 2：系统凭据管理器交互登录（浏览器 2FA / OAuth），绝不走密码库
      effectiveProvider = input.authProviderHint
        ?? (vault && remoteOrigin ? (await vault.getPolicy(remoteOrigin))?.provider : undefined)
      if (input.resetSystemCredential === true && vault && remoteOrigin) {
        await vault.rejectSystemCredential(remoteOrigin, {
          ...(effectiveProvider ? { provider: effectiveProvider } : {}),
          ...(signal ? { signal } : {})
        })
        if (signal?.aborted) return cancelled()
      }
      if (effectiveProvider && isGcmBuiltinProvider(effectiveProvider) && remoteOrigin) {
        internalArgs = ['-c', `credential.${remoteOrigin}.provider=${effectiveProvider}`]
      }
    } else if (vault && remoteOrigin) {
      // 分支 3：常规同步——密码库有合法密文则用 helper；mode='system' 交由系统 GCM 静默拉取
      const resolved = await vault.resolve(remoteOrigin)
      if (resolved) {
        credSession = await vault.createSession(remoteOrigin, resolved)
      } else {
        const policy = await vault.getPolicy(remoteOrigin)
        if (policy?.mode === 'system' && policy.provider && isGcmBuiltinProvider(policy.provider)) {
          internalArgs = ['-c', `credential.${remoteOrigin}.provider=${policy.provider}`]
        }
      }
    }
    if (signal?.aborted) return cancelled()
    if (push) {
      const mirror = await ctx.git(['config', '--bool', '--get', `remote.${push.remote}.mirror`], { signal })
      const url = await ctx.git(['remote', 'get-url', ...(input.op === 'push' ? ['--push'] : []), '--all', push.remote], { signal })
      if (mirror.truncated || (mirror.code !== 1 && (!mirror.ok || mirror.stdout.trim() !== 'false')) || !url.ok || url.truncated || url.stdout.trim() !== push.url) {
        return { ok: false, code: 'stale-ref', error: '推送地址或镜像设置已变化，请重新确认' }
      }
    }
    const result = await ctx.git(args, {
      readOnly: false,
      signal,
      ...(credSession?.internalArgs?.length
        ? { internalArgs: credSession.internalArgs }
        : internalArgs?.length ? { internalArgs } : {}),
      redactSecrets: credSession?.redactSecrets,
      env: {
        ...(credSession?.env ?? {}),
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: interactive ? 'always' : 'never',
        ...(interactive ? { GCM_GUI_PROMPT: 'true' } : {}),
        GIT_EDITOR: 'true',
        GIT_SEQUENCE_EDITOR: 'true'
      },
      ...(interactive ? { timeoutMs: 300_000 } : {})
    })
    if (result.ok && !result.cancelled) {
      const mergePending = input.op === 'pull' && await ctx.conflictKind() === 'merge'
      let upstreamWarning = ''
      if (input.op === 'push' && push?.setUpstream) {
        const existing = await ctx.git(['config', '--get', `branch.${push.branchName}.merge`])
        const linked = existing.code === 1 && await ctx.git(['branch', `--set-upstream-to=refs/remotes/${push.destination}`, '--', push.branchName], { readOnly: false })
        if (!linked || !linked.ok) upstreamWarning = ' 推送成功，请手动核对上游跟踪设置。'
      }
      let credentialSaved = false
      let systemCredentialAdopted = false
      // 仅本次认证真正成功后才把临时凭据加密写入密码库（失败绝不污染）
      if (input.saveCredentialOnSuccess && effectiveEphemeral && vault && remoteOrigin) {
        const saved = await vault.save({
          host: remoteOrigin,
          username: effectiveEphemeral.username,
          secret: effectiveEphemeral.secret,
          mode: effectiveEphemeral.mode,
          ...(effectiveEphemeral.provider ? { provider: effectiveEphemeral.provider } : {})
        })
        if (saved.ok) credentialSaved = true
      }
      // 交互式系统登录成功后：静默探测用户名并将该 host 标记为系统托管（确保下次不再被旧密码库记录屏蔽）
      if (interactive && vault && remoteOrigin) {
        const username = await vault.probeSystemUsername(remoteOrigin, {
          ...(effectiveProvider ? { provider: effectiveProvider } : {}),
          ...(signal ? { signal } : {})
        }).catch(() => undefined)
        const adopted = await vault.markSystemManaged(remoteOrigin, {
          ...(username ? { username } : {}),
          ...(effectiveProvider ? { provider: effectiveProvider } : {})
        })
        if (adopted.ok) systemCredentialAdopted = true
      }
      return {
        ok: true,
        data: {
          op: input.op,
          summary: mergePending ? '合并结果已暂存，请检查提交说明和改动后点击「提交合并」。' : formatSyncSummary(input.op, result.stdout, result.stderr) + upstreamWarning,
          ...(mergePending ? { mergePending: true } : {}),
          ...(credentialSaved ? { credentialSaved } : {}),
          ...(systemCredentialAdopted ? { systemCredentialAdopted } : {})
        },
        ...(result.outputId ? { outputId: result.outputId } : {})
      }
    }
    const failed = commandFailure(result, signal, remoteOrigin)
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
  } finally {
    await credSession?.dispose().catch(() => {})
  }
}
