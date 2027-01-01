import fs from 'node:fs'
import path from 'node:path'
import type { WorktreeInfo } from '../../shared/types'
import type { ReclaimDeliveryTree } from '../delivery-archive-contract'
import { gitError, readOnlyGitEnv, runGit } from './exec'
import { acquireWorktreeDeleteLock, isWorktreeLockedForDelete, withWorktreePathLock } from './locks'
import { isWithin, managedRoot, metadataFile, sameWorktreePath, validWorktreeName } from './paths'
import { WORKTREE_POOL_OWNER, worktreeInPool } from './pool-state'
import { reclaimWorktreeUnlocked } from './reclaim'
import type { WorktreeCleanupResult } from './types'
import { readMetadataFile, updateMetadata, WORKTREE_GENERATION_FILE } from './worktree-metadata'

const oid = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const gitStateLocks = ['locked', 'index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START']

class RetainWorktree extends Error {
  constructor(reason: string, readonly code?: WorktreeCleanupResult['code']) {
    super(reason)
  }
}

function identityMismatch(reason: string): never {
  throw new RetainWorktree(reason, 'identity-mismatch')
}

function realDirectory(dir: string): void {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || !sameWorktreePath(fs.realpathSync.native(dir), dir)) {
    identityMismatch(`worktree control directory is missing or linked: ${dir}`)
  }
}

function plainFile(file: string): void {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    identityMismatch(`worktree control file is missing or linked: ${file}`)
  }
}

function controlValue(file: string): string {
  plainFile(file)
  return fs.readFileSync(file, 'utf8').trim()
}

function readCommonDir(repoDir: string): string {
  const dotGit = path.join(repoDir, '.git')
  if (fs.lstatSync(dotGit, { throwIfNoEntry: false })?.isDirectory()) {
    realDirectory(dotGit)
    return dotGit
  }
  const pointer = /^gitdir: (.+)$/.exec(controlValue(dotGit))
  const common = pointer && path.resolve(repoDir, pointer[1])
  if (!common || !sameWorktreePath(path.dirname(common), repoDir)) {
    return identityMismatch('repository Git directory is outside the task repository')
  }
  realDirectory(common)
  return common
}

function registrationMatches(token: string, wtDir: string): boolean {
  if (!token.startsWith('worktree ')) return false
  const registeredPath = token.slice('worktree '.length)
  if (!path.isAbsolute(registeredPath)) return false
  if (sameWorktreePath(registeredPath, wtDir)) return true
  try {
    return sameWorktreePath(fs.realpathSync.native(registeredPath), wtDir)
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 调用方提供业务守卫和归档凭据。这里只仲裁并释放仍属于该任务登记的现场。 */
export const reclaimDeliveryTree: ReclaimDeliveryTree = async (input) => {
  const tree = { ...input.tree }
  const { ownerTaskId, generationId, poolLeaseId, branch } = tree
  const invalid: WorktreeCleanupResult = {
    path: typeof tree.path === 'string' ? tree.path : '',
    ok: false, status: 'retained', code: 'identity-mismatch', reason: 'invalid delivery worktree identity'
  }
  if (typeof tree.repoDir !== 'string' || !path.isAbsolute(tree.repoDir) || typeof tree.path !== 'string' || !path.isAbsolute(tree.path)
    || typeof ownerTaskId !== 'string' || !ownerTaskId.trim() || ownerTaskId === WORKTREE_POOL_OWNER
    || typeof generationId !== 'string' || !generationId.trim()
    || (poolLeaseId !== undefined && (typeof poolLeaseId !== 'string' || !poolLeaseId.trim()))
    || typeof branch !== 'string' || !branch.trim() || typeof input.sourceSha !== 'string' || !oid.test(input.sourceSha)) return invalid
  const sourceSha = input.sourceSha.toLowerCase()
  const repoDir = path.resolve(tree.repoDir)
  const wtDir = path.resolve(tree.path)
  const worktrees = managedRoot(repoDir)
  const name = path.basename(wtDir)
  if (!sameWorktreePath(path.dirname(wtDir), worktrees) || !validWorktreeName(name)) return invalid
  const sidecar = metadataFile(repoDir, name)
  const target = { path: wtDir, branch }

  const assertGuard = () => {
    const blocked = input.guard()
    if (blocked !== null) throw new RetainWorktree(blocked || 'delivery guard blocked reclamation')
  }
  const assertOwner = (): WorktreeInfo => {
    realDirectory(repoDir)
    realDirectory(worktrees)
    realDirectory(path.dirname(sidecar))
    plainFile(sidecar)
    const live = readMetadataFile(sidecar)
    if (!live || !sameWorktreePath(live.path, wtDir) || !sameWorktreePath(live.repoDir, repoDir)
      || live.generationId !== generationId || live.poolLeaseId !== poolLeaseId) {
      return identityMismatch('delivery worktree metadata, generation or pool lease changed')
    }
    if (live.ownerTaskId !== ownerTaskId) throw new RetainWorktree('worktree ownership changed', 'owner-changed')
    if (live.branch !== branch) throw new RetainWorktree('worktree branch metadata changed', 'branch-drifted')
    if (tree.manualKeep || live.manualKeep) throw new RetainWorktree('manual keep requested')
    if (tree.cleanupStatus === 'pooled' || tree.cleanupStatus === 'removed' || live.cleanupStatus === 'pooled'
      || live.cleanupStatus === 'removed' || worktreeInPool(repoDir, wtDir)) {
      throw new RetainWorktree('worktree is already pooled or removed')
    }
    return live
  }
  const branchRef = `refs/heads/${branch}`
  const assertControl = (detached: boolean): WorktreeInfo => {
    const live = assertOwner()
    realDirectory(wtDir)
    const common = readCommonDir(repoDir)
    const registrations = path.join(common, 'worktrees')
    realDirectory(registrations)
    const match = /^gitdir: (.+)$/.exec(controlValue(path.join(wtDir, '.git')))
    if (!match) return identityMismatch('worktree .git pointer is invalid')
    const admin = path.resolve(wtDir, match[1])
    if (!sameWorktreePath(path.dirname(admin), registrations)) return identityMismatch('worktree .git pointer is outside its registration directory')
    realDirectory(admin)
    if (!sameWorktreePath(path.resolve(admin, controlValue(path.join(admin, 'commondir'))), common)
      || !sameWorktreePath(path.resolve(admin, controlValue(path.join(admin, 'gitdir'))), path.join(wtDir, '.git'))
      || controlValue(path.join(admin, WORKTREE_GENERATION_FILE)) !== generationId) {
      return identityMismatch('worktree Git registration or generation changed')
    }
    const head = controlValue(path.join(admin, 'HEAD'))
    if (head !== (detached ? sourceSha : `ref: ${branchRef}`)) {
      throw new RetainWorktree('worktree HEAD or branch changed', 'branch-drifted')
    }
    plainFile(path.join(admin, 'index'))
    const refLock = path.join(common, `${branchRef}.lock`)
    if (!isWithin(path.join(common, 'refs', 'heads'), refLock)) return identityMismatch('invalid delivery branch')
    const lockPaths = [...gitStateLocks.map(lock => path.join(admin, lock)), refLock, path.join(common, 'packed-refs.lock')]
    if (lockPaths.some(lock => fs.lstatSync(lock, { throwIfNoEntry: false }))) throw new RetainWorktree('Git worktree is locked or has a Git operation in progress')
    return live
  }
  const checkRegistration = async (detached = false): Promise<WorktreeInfo> => {
    assertGuard()
    assertControl(detached)
    const listing = await runGit(repoDir, ['worktree', 'list', '--porcelain', '-z'], 30000, readOnlyGitEnv(), true)
    if (!listing.ok) throw new Error(`could not verify Git worktree registration: ${gitError(listing)}`)
    const entries = listing.stdout.split('\0\0').map(entry => entry.split('\0'))
      .filter(([token]) => registrationMatches(token, wtDir))
    if (entries.length !== 1 || !sameWorktreePath(entries[0][0].slice('worktree '.length), wtDir)
      || entries[0].some(field => /^(locked|prunable)( |$)/.test(field))) {
      return identityMismatch('worktree has no unique, unlocked Git registration for the task path')
    }
    const entry = entries[0]
    if (!entry.includes(`HEAD ${sourceSha}`) || !entry.includes(detached ? 'detached' : `branch ${branchRef}`)) {
      throw new RetainWorktree('worktree branch or source SHA changed', 'branch-drifted')
    }
    if (detached) {
      const tip = await runGit(repoDir, ['show-ref', '--verify', '--hash', branchRef], 15000, readOnlyGitEnv())
      if (!tip.ok || tip.stdout.trim() !== sourceSha) throw new RetainWorktree('delivery branch source SHA changed', 'branch-drifted')
    }
    assertGuard()
    return assertControl(detached)
  }
  const readDirty = async () => {
    const result = await runGit(wtDir, ['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none'], 30000, readOnlyGitEnv(), true)
    if (!result.ok) throw new Error(`could not determine delivery worktree status: ${gitError(result)}`)
    return result.stdout.length > 0
  }
  const assertSidecarWritable = () => {
    if (fs.lstatSync(`${sidecar}.tmp`, { throwIfNoEntry: false })) {
      throw new RetainWorktree('worktree metadata temporary file already exists')
    }
  }

  try {
    return await withWorktreePathLock(wtDir, async (): Promise<WorktreeCleanupResult> => {
      await checkRegistration()
      if (isWorktreeLockedForDelete(wtDir)) throw new RetainWorktree('worktree already has a deletion lock')
      const releaseDeleteLock = acquireWorktreeDeleteLock(wtDir)
      try {
        if (!(await input.releaseSessions(wtDir))) throw new Error('backend session is still active or could not be released')
        await checkRegistration()
        const dirty = await readDirty()
        if (dirty && !input.allowDirty) throw new RetainWorktree('delivery worktree has uncommitted changes')
        const metadata = await checkRegistration()
        const archive = { ...(await input.prepare()) }
        if (archive.branch !== branch || archive.sourceSha !== sourceSha || archive.dirty !== dirty
          || (dirty && (!oid.test(archive.indexTreeSha) || !archive.rawTreeSha || !oid.test(archive.rawTreeSha)))) {
          throw new RetainWorktree('archive does not cover the delivery source and complete worktree state')
        }
        assertControl(false)
        let blockedCode: WorktreeCleanupResult['code']
        const blockReason = (error: unknown) => {
          if (error instanceof RetainWorktree) blockedCode = error.code
          return failureReason(error) || 'delivery verification failed'
        }
        const guarded = (verify: () => Promise<void>) => async () => {
          try {
            await verify()
            return null
          } catch (error) {
            return blockReason(error)
          }
        }
        const result = await reclaimWorktreeUnlocked(wtDir, { delivery: {
          metadata: { ...metadata, repoDir, path: wtDir },
          dirty,
          beforeRelease: guarded(async () => {
            assertGuard()
            assertControl(false)
            await input.verify(archive)
            assertControl(false)
            if (await readDirty() !== dirty) throw new RetainWorktree('worktree cleanliness changed after archive preparation')
            await checkRegistration()
          }),
          beforePoolRegistration: guarded(async () => {
            assertGuard()
            assertControl(true)
            if (await readDirty()) throw new RetainWorktree('worktree became dirty during detach')
            await checkRegistration(true)
          }),
          beforePoolWrite: () => {
            try {
              assertGuard()
              assertControl(true)
              assertSidecarWritable()
              return null
            } catch (error) {
              return blockReason(error)
            }
          },
          markRemoved: () => {
            try {
              assertGuard()
              const live = assertOwner()
              assertSidecarWritable()
              if (fs.lstatSync(wtDir, { throwIfNoEntry: false })) throw new RetainWorktree('worktree path reappeared after removal')
              updateMetadata({ ...live, repoDir, path: wtDir }, { cleanupStatus: 'removed', cleanedAt: Date.now(), cleanupReason: undefined })
              return null
            } catch (error) {
              return `worktree removal sidecar: ${failureReason(error)}`
            }
          }
        } })
        return blockedCode ? { ...result, code: blockedCode } : result
      } finally {
        releaseDeleteLock()
      }
    })
  } catch (error) {
    if (error instanceof RetainWorktree) {
      return { ...target, ok: false, status: 'retained', reason: error.message, ...(error.code ? { code: error.code } : {}) }
    }
    return { ...target, ok: false, status: 'failed', reason: failureReason(error) }
  }
}
