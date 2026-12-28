// 仓库内路径校验：拒绝符号链接、路径逃逸和 .git 目录。处于最底层，供各操作模块共用。
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { GitUiErrorCode } from '../../shared/git-ui'

export class RefError extends Error {
  constructor(
    message: string,
    readonly code: GitUiErrorCode = 'git-failed',
    readonly outputId?: string,
    readonly interruptedWrite?: boolean,
    readonly staleLockDetected?: boolean
  ) { super(message) }
}

function validatePath(file: string): void {
  if (typeof file !== 'string' || !file || /[\x00-\x1f\x7f\\:]/.test(file) || path.posix.isAbsolute(file) || path.win32.isAbsolute(file) || file.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git' || (process.platform === 'win32' && (/[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))) throw new RefError('不安全的文件路径', 'bad-request')
}

export async function safePath(root: string, file: string, allowMissing = false): Promise<string> {
  validatePath(file)
  const canonicalRoot = await realpath(root); let target = canonicalRoot
  const parts = file.split('/')
  for (let index = 0; index < parts.length; index++) {
    target = path.join(target, parts[index])
    let stat
    try { stat = await lstat(target) } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return path.join(target, ...parts.slice(index + 1))
      throw error
    }
    if (stat.isSymbolicLink()) throw new RefError('不允许符号链接', 'bad-request')
    if (allowMissing && index === parts.length - 1 && !stat.isFile()) throw new RefError('仅支持普通文件', 'bad-request')
    const canonical = await realpath(target); const relative = path.relative(canonicalRoot, canonical)
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || relative.split(path.sep).some(segment => segment.toLowerCase() === '.git')) throw new RefError('路径逃逸仓库', 'bad-request')
    if (index < parts.length - 1 && !stat.isDirectory()) throw new RefError('文件的父路径不是目录', 'bad-request')
  }
  return target
}
