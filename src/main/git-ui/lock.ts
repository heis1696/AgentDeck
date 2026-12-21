import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { sharedPathKey } from '../../shared/path-key'

const repoWriteLocks = new Map<string, Promise<void>>()
const redirectEnvKeys = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT'
])

async function repoLockKey(dir: string): Promise<string> {
  if (!dir) throw new Error('repository directory is required')
  const workdir = path.resolve(dir)
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
  for (const key of Object.keys(env)) {
    if (redirectEnvKeys.has(key.toUpperCase())) delete env[key]
  }
  const commonDir = await new Promise<string>((resolve, reject) => {
    execFile('git', ['-C', workdir, 'rev-parse', '--git-common-dir'], {
      env, timeout: 15000, windowsHide: true
    }, (error, stdout) => {
      if (error) reject(error)
      else resolve(String(stdout).replace(/\r?\n$/, ''))
    })
  })
  if (!commonDir) throw new Error('could not determine Git common directory')
  return sharedPathKey(await realpath(path.resolve(workdir, commonDir)))
}

export function hasActiveRepoWriteLock(commonDir: string): boolean {
  if (!commonDir) return false
  return repoWriteLocks.has(sharedPathKey(path.resolve(commonDir)))
}

export async function withRepoWriteLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const key = await repoLockKey(dir)
  const previous = repoWriteLocks.get(key)
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  repoWriteLocks.set(key, current)
  if (previous) await previous
  try {
    return await fn()
  } finally {
    release()
    if (repoWriteLocks.get(key) === current) repoWriteLocks.delete(key)
  }
}
