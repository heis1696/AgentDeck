// 无痕会话的进程核对与目录删除。删除只作用于 <rootDir>/<uuid>，任何链接都不进入。
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isSessionId = (name: string): boolean => UUID.test(name)
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** main = 浏览器主进程；child = 它的子进程；other = 命令行提到该会话的其他进程，只避让、不结束 */
export interface SessionProcess {
  pid: number
  sessionId: string
  kind: 'main' | 'child' | 'other'
}

/** 只用系统目录下的绝对路径，避免 PATH 里的同名程序；取不到就抛错，由调用方按失败处理 */
export function system32(...parts: string[]): string {
  const root = process.env.SystemRoot
  if (!root || !path.isAbsolute(root)) throw new Error('找不到 Windows 系统目录')
  return path.join(root, 'System32', ...parts)
}

// 只输出进程号、类型和 UUID，命令行原文不离开 PowerShell。末行 END 用来识别输出被截断。
const QUERY_SCRIPT = `
$ErrorActionPreference = 'Stop'
$id = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,CommandLine) {
  $c = $p.CommandLine
  if (-not $c) { continue }
  $own = [regex]::Match($c, "--user-data-dir=\`"?[^\`"]*?[\\\\/]($id)[\\\\/]profile", 'IgnoreCase').Groups[1].Value
  foreach ($v in ([regex]::Matches($c, $id, 'IgnoreCase') | ForEach-Object { $_.Value.ToLower() } | Select-Object -Unique)) {
    $k = 'other'
    if ($own -eq $v) { if ($c -match '--type=') { $k = 'child' } else { $k = 'main' } }
    [Console]::Out.WriteLine("$($p.ProcessId) $k $v")
  }
}
[Console]::Out.WriteLine('END')
`

/** 列出命令行含 UUID 的进程；查询失败返回 null，调用方必须按「可能仍在使用」处理 */
export function querySessionProcesses(timeoutMs = 5000): Promise<SessionProcess[] | null> {
  return new Promise((resolve) => {
    const encoded = Buffer.from(QUERY_SCRIPT, 'utf16le').toString('base64')
    execFile(
      system32('WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        const lines = String(stdout).trim().split(/\r?\n/)
        if (error || lines.pop() !== 'END') return resolve(null)
        const found: SessionProcess[] = []
        for (const line of lines) {
          const match = /^(\d+) (main|child|other) (\S+)$/.exec(line)
          // 有一行读不懂就整体按未知处理，不能当成没有进程
          if (!match) return resolve(null)
          found.push({ pid: Number(match[1]), kind: match[2] as SessionProcess['kind'], sessionId: match[3] })
        }
        resolve(found)
      }
    )
  })
}

/** 只按进程号结束进程，绝不按名称；不带 /T，它按父进程号连带，父进程号可能已被复用。返回是否成功送达 */
export function killProcess(pid: number, force: boolean): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    execFile(system32('taskkill.exe'), ['/PID', String(pid), ...(force ? ['/F'] : [])],
      { windowsHide: true, timeout: 3000 }, (error) => resolve(!error))
  }).catch(() => false)
}

/** 根目录必须是真实目录；不存在返回 missing */
export async function inspectRoot(rootDir: string): Promise<'ok' | 'missing' | 'unsafe'> {
  try {
    const stat = await fs.promises.lstat(rootDir)
    return stat.isDirectory() && !stat.isSymbolicLink() ? 'ok' : 'unsafe'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unsafe'
  }
}

/** rootDir 下名字合法且为真实目录的会话 */
export async function listSessionDirs(rootDir: string): Promise<string[]> {
  if (await inspectRoot(rootDir) !== 'ok') return []
  // readdir 会把所有重解析点报告为链接，比 lstat 更严（后者把卷挂载点当成普通目录）
  const entries = await fs.promises.readdir(rootDir, { withFileTypes: true })
  return entries.filter((entry) => isSessionId(entry.name) && entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
}

async function isGone(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/** 尽量删除，单项失败不影响其余；链接只摘除自身 */
async function removeTree(dir: string): Promise<void> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory() && !entry.isSymbolicLink()) await removeTree(full)
    else await fs.promises.unlink(full).catch(() => {})
  }
  await fs.promises.rmdir(dir).catch(() => {})
}

/** 删除一个会话目录，限时重试；返回 true 表示已确认目录不存在 */
export async function removeSessionDir(rootDir: string, id: string, limitMs: number): Promise<boolean> {
  if (!isSessionId(id)) return false
  const dir = path.join(rootDir, id)
  const deadline = Date.now() + limitMs
  for (let delay = 100; ; delay = Math.min(delay * 2, 1000)) {
    const root = await inspectRoot(rootDir)
    if (root === 'missing') return true
    if (root === 'unsafe') return false
    if (await isGone(dir)) return true
    if (!(await listSessionDirs(rootDir).catch(() => [] as string[])).includes(id)) return isGone(dir)
    await removeTree(dir)
    if (await isGone(dir)) return true
    if (Date.now() + delay > deadline) return false
    await sleep(delay)
  }
}

/** 剩余文件数，链接按一个计、不进入 */
export async function countFiles(dir: string): Promise<number> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])
  let total = 0
  for (const entry of entries) {
    total += entry.isDirectory() && !entry.isSymbolicLink() ? await countFiles(path.join(dir, entry.name)) : 1
  }
  return total
}
