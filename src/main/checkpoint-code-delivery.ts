import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { Task, WorktreeInfo } from '../shared/types'
import type { CheckpointScope } from './checkpoint-scope'
import { deliveryVersion } from './delivery-handoff'
import { readOnlyGitEnv } from './git/process'
import { isIntegrationBranch } from './git/repo'
import { resolveManagedWorktree, verifyWorktreeGeneration } from './git/worktree-metadata'
import { checkpointDirectory, checkpointHash, checkpointPathKey, MAX_CHECKPOINT_FILE, safeCheckpointPath, type FileStamp } from './checkpoint-code-files'
import { readCheckpointDeliveryReceipt } from './checkpoint-code-receipt'

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const maxHistory = 128

function git(root: string, args: string[]) {
  return new Promise<{ ok: boolean; code: number | string | null; bytes: Buffer }>((resolve) => {
    execFile('git', ['--literal-pathspecs', '-c', 'core.fscache=false', '-c', 'core.fsmonitor=false', ...args], {
      cwd: root, encoding: 'buffer', timeout: 15_000, windowsHide: true, maxBuffer: 512 * 1024,
      env: { ...readOnlyGitEnv(), GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }
    }, (error, bytes) => resolve({ ok: !error, code: error?.code ?? null, bytes }))
  })
}

async function output(root: string, args: string[]) {
  const result = await git(root, args)
  const text = result.bytes.toString('utf8')
  if (!result.ok || !Buffer.from(text).equals(result.bytes)) throw new Error('无法读取 Git 证据')
  return text
}

export interface CheckpointRepository {
  root: string
  gitRoot: string
  branch: string
  head: string
  gitDir: string
  common: string
  managed: boolean
  sparse: boolean
}

export async function checkpointRepository(current: Task, cwd: string): Promise<CheckpointRepository | undefined> {
  const root = await git(cwd, ['rev-parse', '--show-toplevel'])
  if (!root.ok) {
    let cursor = cwd
    for (;;) {
      if (fs.lstatSync(path.join(cursor, '.git'), { throwIfNoEntry: false })) throw new Error('无法核对工作区 Git 仓库')
      const parent = path.dirname(cursor)
      if (parent === cursor) return undefined
      cursor = parent
    }
  }
  const gitRoot = root.bytes.toString('utf8').trimEnd()
  const top = checkpointDirectory(gitRoot).path
  const [target, head, admin, common, sparse, operations] = await Promise.all([
    git(top, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    output(top, ['rev-parse', '--verify', 'HEAD']),
    output(top, ['rev-parse', '--absolute-git-dir']),
    output(top, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    git(top, ['config', '--bool', '--get', 'core.sparseCheckout']),
    git(top, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
  ])
  const branch = target.bytes.toString('utf8').trimEnd()
  const gitDir = checkpointDirectory(admin.trimEnd()).path
  const commonDir = checkpointDirectory(common.trimEnd()).path
  if (!target.ok || !branch || !oid.test(head.trim()) || operations.code !== 1
    || (!sparse.ok && sparse.code !== 1) || ['index.lock', 'rebase-apply', 'rebase-merge', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer']
      .some(name => fs.lstatSync(path.join(gitDir, name), { throwIfNoEntry: false }))) {
    throw new Error('Git 分支、索引或进行中的操作无法安全核验')
  }
  const managed = gitDir !== commonDir
  if (managed && (!current.worktree || !await ownsGeneration(current.worktree, top, branch))) {
    throw new Error('当前工作树代次或分支无法核验')
  }
  if (!managed && (current.worktree || isIntegrationBranch(branch))) throw new Error('任务绑定的工作树已变化')
  return { root: top, gitRoot, branch, head: head.trim(), gitDir, common: commonDir, managed, sparse: sparse.bytes.toString().trim() === 'true' }
}

async function ownsGeneration(tree: WorktreeInfo, directory: string, branch: string) {
  if (!tree.generationId || !tree.ownerTaskId || tree.branch !== branch || !['active', 'retained'].includes(tree.cleanupStatus)
    || checkpointDirectory(tree.path).path !== directory) return false
  const { metadata } = await resolveManagedWorktree(directory) ?? {}
  return !!metadata && metadata.ownerTaskId === tree.ownerTaskId && metadata.branch === branch
    && metadata.generationId === tree.generationId && metadata.baseSha === tree.baseSha
    && metadata.replay?.commitSha === tree.replay?.commitSha
    && !await verifyWorktreeGeneration(tree.repoDir, directory, tree.generationId, branch)
}

export function repositoryPath(repo: CheckpointRepository, cwd: string, name: string) {
  const relative = path.relative(repo.root, path.join(cwd, name)).split(path.sep).join('/')
  if (!safeCheckpointPath(relative)) throw new Error('路径越出 Git 工作区')
  return relative
}

export async function checkpointIndex(repo: CheckpointRepository | undefined, cwd: string, name: string) {
  if (!repo) return ''
  if (repo.sparse) throw new Error('稀疏检出下无法安全核对工作区文件')
  const file = repositoryPath(repo, cwd, name)
  const [entry, committed] = await Promise.all([
    output(repo.root, ['ls-files', '-v', '--stage', '-z', '--', file]),
    output(repo.root, ['ls-tree', '-z', repo.head, '--', file])
  ])
  if (!entry && !committed) return ''
  const index = /^H (100(?:644|755)) ([0-9a-f]+) 0\t([^\0]+)\0$/.exec(entry)
  if (!index || index[3] !== file || committed !== `${index[1]} blob ${index[2]}\t${file}\0`) {
    throw new Error('文件有暂存变化或索引状态无法核验')
  }
  return entry
}

export function checkpointIndexStamp(repo: CheckpointRepository | undefined) {
  if (!repo) return ''
  if (fs.lstatSync(path.join(repo.gitDir, 'index.lock'), { throwIfNoEntry: false })) throw new Error('Git 索引正在更新')
  const info = fs.lstatSync(path.join(repo.gitDir, 'index'), { bigint: true, throwIfNoEntry: false })
  if (!info) return ''
  if (!info.isFile() || info.nlink !== 1n) throw new Error('Git 索引路径无法安全核验')
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

interface Commit {
  sha: string
  parents: string[]
  snapshot: boolean
}

async function history(root: string, tip: string, boundary?: string) {
  const lines = (await output(root, ['log', '--no-show-signature', '--first-parent', `--max-count=${maxHistory + 1}`,
    '--format=%H%x09%P%x09%s', tip, ...(boundary ? [`^${boundary}`] : []), '--'])).trimEnd().split('\n').filter(Boolean)
  if (boundary && lines.length > maxHistory) throw new Error('交付历史超过可核验范围')
  const commits = lines.slice(0, maxHistory).map(line => {
    const [sha, parentList, subject] = line.split('\t')
    const parents = parentList.split(' ').filter(Boolean)
    if (!oid.test(sha) || parents.some(parent => !oid.test(parent))) throw new Error('交付历史不完整')
    return { sha, parents, snapshot: subject === 'agentdeck: workspace snapshot' && parents.length === 2 }
  })
  if (commits.some((commit, index) => index > 0 && commits[index - 1].parents[0] !== commit.sha)
    || (boundary && (commits.at(-1)?.parents[0] !== boundary || commits.some(commit => !commit.snapshot)))) {
    throw new Error('私有交付快照链已变化')
  }
  return commits
}

async function changes(root: string, before: string, after: string) {
  const raw = await output(root, ['diff-tree', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none',
    '-r', '-z', before, after, '--'])
  const records = raw.split('\0')
  if (records.pop() !== '' || records.length % 2 || records.length > 2_000) throw new Error('交付文件清单无法核验')
  const entries = new Map<string, { beforeMode: string; afterMode: string; beforeOid: string; afterOid: string }>()
  for (let index = 0; index < records.length; index += 2) {
    const meta = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [AMDT]$/.exec(records[index])
    if (!meta || !oid.test(meta[3]) || !oid.test(meta[4])) throw new Error('交付文件类型无法核验')
    entries.set(records[index + 1], { beforeMode: meta[1], afterMode: meta[2], beforeOid: meta[3], afterOid: meta[4] })
  }
  return entries
}

async function touched(root: string, commits: Commit[]) {
  const paths = new Set<string>()
  for (const commit of commits) {
    if (!commit.parents.length) throw new Error('交付历史缺失')
    for (const name of (await changes(root, commit.parents[0], commit.sha)).keys()) paths.add(checkpointPathKey(name))
  }
  return paths
}

function overlaps(paths: Set<string>, name: string) {
  const key = checkpointPathKey(name)
  return [...paths].some(other => other === key || other.startsWith(`${key}/`) || key.startsWith(`${other}/`))
}

async function blob(root: string, mode: string, object: string) {
  if (mode === '000000') return null
  const loaded = await git(root, ['cat-file', 'blob', object])
  if (!loaded.ok || loaded.bytes.length > MAX_CHECKPOINT_FILE) throw new Error('交付文件内容缺失或超过大小限制')
  return loaded.bytes
}

export interface WorkerCheckpointFile {
  name: string
  before?: Buffer | null
  beforeMode?: number
  after?: FileStamp | null
  parentKey?: string
  reason?: string
}

export async function workerCheckpointFiles(scope: CheckpointScope, worker: Task, repo: CheckpointRepository, cwd: string) {
  const { root, branch, head } = repo
  const leaders = new Map([...scope.sessions.map(session => session.task), scope.current].map(task => [task.id, task]))
  const tree = worker.worktree
  const handoff = worker.deliveryHandoff
  const leader = leaders.get(handoff?.ownerTaskId ?? worker.parentTaskId ?? '')
  if (!tree || !leader || worker.status !== 'done' || !worker.runId || !worker.parentTaskId || tree.ownerTaskId !== worker.id
    || leader.parentTaskId || !leader.issueId || leader.issueId !== scope.current.issueId
    || (worker.familyId && worker.familyId !== (leader.familyId ?? leader.issueId))
    || worker.deliveryIntegrationNeedsReview || worker.deliveryTransferToTaskId || worker.deliveryReview?.verdict === 'fail'
    || (handoff && (handoff.state !== 'merged' || handoff.childRunId !== worker.runId || handoff.targetBranch !== branch
      || handoff.childVersion !== deliveryVersion(worker)))
    || tree.mergedIntoBranch !== branch || !tree.mergedAt || !worker.endedAt || worker.gitOperation || leader.integration?.dismissedAt
    || ['failed', 'fallback_conflict', 'fallback_dirty', 'dismissed'].includes(leader.integration?.mode ?? '')
    || leader.integration?.pendingBranches?.includes(tree.branch) || leader.integration?.heldBranches?.some(item => item.branch === tree.branch)
    || checkpointDirectory(leader.workdir).path !== cwd) throw new Error('队员交付归属或处置无法核验')

  // Mirrors git/apply-delivery.ts. The ordinary workspace keeps the first-parent
  // chain in a private ref, while the managed integration branch advances HEAD.
  const targetId = leader.issueId || leader.id
  const ref = `refs/agentdeck/staging/${checkpointHash(JSON.stringify([repo.gitRoot, branch, head, targetId]))}`
  const tip = repo.managed ? head : (await output(root, ['rev-parse', '--verify', ref])).trim()
  if (!oid.test(tip)) throw new Error('交付快照缺失')
  const commits = await history(root, tip, repo.managed ? undefined : head)
  const rootKey = checkpointDirectory(root).key
  const matches = commits.flatMap(commit => {
    const receipt = commit.snapshot && readCheckpointDeliveryReceipt(repo.gitDir, commit.sha)
    return receipt && receipt.sourceTaskId === worker.id && receipt.sourceBranch === tree.branch
      && receipt.sourceGeneration === tree.generationId && receipt.rootKey === rootKey && receipt.branch === branch
      && receipt.targetTaskId === targetId && receipt.targetGeneration === scope.current.worktree?.generationId
      && receipt.observedAt >= worker.endedAt! && receipt.observedAt <= tree.mergedAt!
      && receipt.previous === commit.parents[0] && receipt.source === commit.parents[1] ? [{ commit, receipt }] : []
  })
  if (matches.length !== 1) throw new Error('私有交付快照缺少唯一的队员落盘证据')
  const { commit: snapshot, receipt } = matches[0]
  const source = receipt.source
  const base = tree.baseSha
  const liveHead = await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${tree.branch}`])
  if ((liveHead.ok && liveHead.bytes.toString().trim() !== source) || (!liveHead.ok && liveHead.code !== 1)
    || !oid.test(base) || receipt.base !== base || receipt.replay !== tree.replay?.commitSha
    || (handoff && handoff.sourceHead !== source) || (tree.replay && tree.replay.commitSha !== base) || source === base
    || !(await git(root, ['merge-base', '--is-ancestor', base, source])).ok) throw new Error('队员来源头或回放基线无法核验')
  if (!['pooled', 'removed'].includes(tree.cleanupStatus)) {
    const sourceDirectory = checkpointDirectory(tree.path).path
    if (!liveHead.ok || checkpointDirectory(worker.workdir).path !== sourceDirectory
      || !await ownsGeneration(tree, sourceDirectory, tree.branch)) throw new Error('队员来源工作树代次无法核验')
    const sourceCommon = await output(sourceDirectory, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    if (checkpointDirectory(sourceCommon.trimEnd()).path !== repo.common) throw new Error('队员来源仓库已变化')
  }
  const previous = snapshot.parents[0]
  if (handoff && handoff.targetHead !== (repo.managed ? previous : head)) throw new Error('交付目标头已变化')
  const [net, applied, later] = await Promise.all([
    changes(root, base, source), changes(root, previous, snapshot.sha), touched(root, commits.slice(0, commits.indexOf(snapshot)))
  ])
  if (!repo.managed) {
    const refs = (await output(root, ['for-each-ref', '--count=65', '--format=%(refname) %(objectname)', 'refs/agentdeck/staging/']))
      .trimEnd().split('\n').filter(Boolean)
    if (refs.length > 64) throw new Error('工作区私有交付过多，无法核验后续修改')
    for (const line of refs) {
      const [otherRef, otherTip] = line.split(' ')
      if (otherRef === ref || otherTip === tip) continue
      if (!oid.test(otherTip)) throw new Error('私有交付引用无效')
      // Only inspect chains with the current workspace's HEAD as an ancestor.
      const relevant = await git(root, ['merge-base', '--is-ancestor', head, otherTip])
      if (relevant.code === 1) continue
      if (!relevant.ok) throw new Error('无法核验其他私有交付记录')
      const other = await history(root, otherTip, head)
      for (const name of await touched(root, other)) later.add(name)
    }
  }

  const files: WorkerCheckpointFile[] = []
  const stamps = new Map(receipt.files.map(file => [file.name, file]))
  for (const [name, entry] of applied) {
    if (!safeCheckpointPath(name)) throw new Error('交付包含无法安全展示的路径')
    const relative = path.relative(cwd, path.join(root, name)).split(path.sep).join('/')
    if (!safeCheckpointPath(relative)) throw new Error('交付文件越出当前工作区')
    const own = net.get(name)
    if (!own || own.beforeOid !== entry.beforeOid || own.afterOid !== entry.afterOid
      || own.beforeMode !== entry.beforeMode || own.afterMode !== entry.afterMode) {
      files.push({ name: relative, reason: '交付与目标侧已有改动混合，无法证明文件的独立归属' })
    } else if (overlaps(later, name)) {
      files.push({ name: relative, reason: '交付后有其他快照修改此路径' })
    } else if (![entry.beforeMode, entry.afterMode].every(mode => /^(000000|100644|100755)$/.test(mode))) {
      files.push({ name: relative, reason: '交付涉及链接或特殊文件' })
    } else {
      try {
        const observed = stamps.get(name)
        if (!observed) throw new Error('缺少该路径的落盘观测')
        const [before, after] = await Promise.all([blob(root, entry.beforeMode, entry.beforeOid), blob(root, entry.afterMode, entry.afterOid)])
        if ((before ? checkpointHash(before) : null) !== (observed.before?.hash ?? null)
          || (after ? checkpointHash(after) : null) !== (observed.after?.hash ?? null)) throw new Error('Git 快照字节与实际落盘观测不符')
        files.push({ name: relative, before, beforeMode: observed.before?.mode, after: observed.after, parentKey: observed.parentKey })
      } catch (error) { files.push({ name: relative, reason: (error as Error).message }) }
    }
  }
  return { files, proof: [worker.id, worker.runId, worker.endedAt, source, base, snapshot.sha, previous, tip,
    tree.generationId, tree.mergedAt, tree.cleanupStatus] }
}
