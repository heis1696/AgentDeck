import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { GitMergePreviewData, GitMergePreviewRequest, GitUiResult } from '../../shared/git-ui'
import { runGitStream, type GitStreamResult } from './exec'
import type { RepoContext } from './guard'

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const PREFLIGHT_TIMEOUT_MS = 5000
const PREFLIGHT_MAX_BYTES = 1024 * 1024
const preflightExec = promisify(execFile)
const fallbackReason = '无法可靠预检该合并'

type PreflightGit = (args: string[]) => Promise<GitStreamResult>
type MergeTreeResult =
  | { outcome: 'clean'; treeSha: string }
  | { outcome: 'conflict'; conflictFiles: string[] }
  | { outcome: 'unknown'; reason?: string; simulationFailure?: string }

/** Run merge-tree with a disposable object store and no repository or user merge drivers. */
export async function simulateMergeTree(
  git: PreflightGit, target: string, source: string, mergeBaseSha: string, explicitMergeBase = false
): Promise<MergeTreeResult> {
  const unknown = { outcome: 'unknown' } as const
  const files = await Promise.all([target, source, mergeBaseSha].map(ref => git(['ls-tree', '-r', '--name-only', '-z', ref])))
  if (files.some(result => result.stdout.split('\0').some(name => name === '.gitattributes' || name.endsWith('/.gitattributes')))) {
    return { ...unknown, reason: '仓库包含合并属性，无法安全模拟' }
  }
  if (files.some(result => !result.ok || result.truncated)) {
    return { ...unknown, reason: '仓库包含合并属性，无法安全模拟',
      simulationFailure: files.some(result => result.timedOut) ? '检查合并属性超时' : '无法可靠检查合并属性' }
  }
  const config = await git(['config', '--get-regexp', '^(merge\\.|core\\.attributesfile$)'])
  if (config.ok || config.code !== 1 || config.truncated) {
    return { ...unknown, reason: '合并配置需人工核对，无法可靠模拟',
      ...(config.timedOut ? { simulationFailure: '检查合并配置超时' } : {}) }
  }
  const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const commonDir = common.stdout.trim()
  if (!common.ok || common.truncated || !path.isAbsolute(commonDir)) return unknown
  if (await stat(path.join(commonDir, 'info', 'attributes')).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) {
    return { ...unknown, reason: '仓库包含本地合并属性，无法安全模拟' }
  }

  let temporary = ''
  try {
    temporary = await mkdtemp(path.join(os.tmpdir(), 'agentdeck-preflight-'))
    const emptyConfig = path.join(temporary, 'empty-config')
    await writeFile(emptyConfig, '')
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' })
    const run = (args: string[]) => preflightExec('git', args, {
      cwd: temporary, env, timeout: PREFLIGHT_TIMEOUT_MS, maxBuffer: PREFLIGHT_MAX_BYTES, windowsHide: true
    })
    const format = target.length === 64 ? ['--object-format=sha256'] : []
    await run(['init', '--bare', ...format, '.'])
    await mkdir(path.join(temporary, 'objects', 'info'), { recursive: true })
    await writeFile(path.join(temporary, 'objects', 'info', 'alternates'), path.join(commonDir, 'objects') + '\n')
    const base = explicitMergeBase ? [`--merge-base=${mergeBaseSha}`] : []
    try {
      const result = await run(['-c', `core.attributesFile=${emptyConfig}`, 'merge-tree', '--write-tree', '-z', ...base, target, source])
      const treeSha = result.stdout.split('\0')[0].trim()
      return OID.test(treeSha) ? { outcome: 'clean', treeSha } : unknown
    } catch (error) {
      const failure = error as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean }
      if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { ...unknown, simulationFailure: '合并模拟输出超出限制' }
      if (failure.killed) return { ...unknown, simulationFailure: '合并模拟超时' }
      if (failure.code === 129 && /\b(?:write-tree|merge-base)\b/.test(failure.stderr ?? '')) {
        return { ...unknown, simulationFailure: '当前 Git 版本不支持所需的合并模拟选项' }
      }
      if (failure.code !== 1 || typeof failure.stdout !== 'string') return unknown
      // A NUL-delimited tree ID and conflict stages precede the informational messages.
      const fields = failure.stdout.split('\0')
      if (!OID.test(fields[0] || '')) return unknown
      const conflicts = new Set<string>()
      for (const field of fields.slice(1)) {
        if (!field) break
        const match = /^[0-7]+ [0-9a-f]+ [123]\t([\s\S]+)$/i.exec(field)
        if (!match) return unknown
        conflicts.add(match[1])
      }
      return conflicts.size ? { outcome: 'conflict', conflictFiles: [...conflicts] } : unknown
    }
  } catch {
    return unknown
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => {})
  }
}

function readOid(result: GitStreamResult): string | undefined {
  const oid = result.stdout.trim()
  if (result.ok && !result.truncated && OID.test(oid)) return oid.toLowerCase()
}

async function resolveSource(git: PreflightGit, { source, refKind }: GitMergePreviewRequest): Promise<string | undefined> {
  const namespaces = refKind === 'local' ? ['heads'] : refKind === 'remote' ? ['remotes'] : ['heads', 'remotes']
  for (const namespace of namespaces) {
    const oid = readOid(await git(['show-ref', '--verify', '--hash', '--', `refs/${namespace}/${source}`]))
    if (oid) return readOid(await git(['rev-parse', '--verify', '--end-of-options', `${oid}^{commit}`]))
  }
  if (refKind || !OID.test(source)) return undefined
  const oid = readOid(await git(['rev-parse', '--verify', '--end-of-options', `${source}^{commit}`]))
  if (oid === source.toLowerCase()) return oid
}

export async function mergePreview(ctx: RepoContext, input: GitMergePreviewRequest): Promise<GitUiResult<GitMergePreviewData>> {
  const git: PreflightGit = args => runGitStream(ctx.dir, args, {
    timeoutMs: PREFLIGHT_TIMEOUT_MS, maxBytes: PREFLIGHT_MAX_BYTES, env: { GIT_NO_LAZY_FETCH: '1' }
  })
  const mode = input.mode ?? 'merge'
  const sourceSha = await resolveSource(git, input)
  if (!sourceSha) return { ok: false, code: 'not-found', error: '来源引用不存在' }
  if (mode === 'merge') {
    const branch = await git(['symbolic-ref', '--quiet', 'HEAD'])
    if (!branch.ok || branch.truncated || !branch.stdout.startsWith('refs/heads/')) {
      return { ok: false, code: 'bad-request', error: '请先切换到本地分支' }
    }
  }
  const headSha = readOid(await git(['rev-parse', '--verify', 'HEAD^{commit}']))
  if (!headSha) return { ok: false, code: 'not-found', error: '当前 HEAD 没有可预检的提交' }

  const revisions = { sourceSha, headSha, conflictFiles: [] }
  const result = await git(['merge-base', '--all', sourceSha, headSha])
  const bases = result.ok && !result.truncated ? result.stdout.trim().split(/\s+/) : []
  if (bases.length !== 1 || !OID.test(bases[0])) {
    const reason = result.timedOut ? '计算合并基点超时' : bases.length > 1 ? '存在多个合并基点，无法可靠模拟' : fallbackReason
    return { ok: true, data: { ...revisions, outcome: 'unknown', reason } }
  }

  const mergeBaseSha = bases[0].toLowerCase()
  const data = { ...revisions, mergeBaseSha }
  if (mergeBaseSha === sourceSha) return { ok: true, data: { ...data, outcome: mode === 'merge' ? 'merged' : 'up-to-date' } }
  if (mode === 'merge' && mergeBaseSha === headSha) return { ok: true, data: { ...data, outcome: 'clean', reason: '可以快进' } }

  const simulation = await simulateMergeTree(git, sourceSha, headSha, mergeBaseSha, mode === 'rebase')
  if (simulation.outcome === 'unknown') {
    return { ok: true, data: { ...data, outcome: 'unknown', reason: simulation.simulationFailure ?? simulation.reason ?? fallbackReason } }
  }
  if (simulation.outcome === 'conflict') {
    return { ok: true, data: { ...data, ...simulation, ...(mode === 'rebase' ? { reason: '按分支净变更近似' } : {}) } }
  }
  return { ok: true, data: { ...data, outcome: 'clean' } }
}
