import fs from 'node:fs'
import path from 'node:path'
import type { CliResolution } from './cli-locator'

const hosts = new Set([
  'node', 'nodejs', 'nodew', 'electron', 'cmd', 'command', 'powershell', 'powershell_ise', 'pwsh',
  'wsl', 'wslhost', 'bash', 'sh', 'dash', 'zsh', 'fish', 'ksh', 'csh', 'tcsh', 'busybox',
  'cscript', 'wscript', 'mshta', 'rundll32', 'regsvr32', 'msbuild', 'dotnet', 'java', 'javaw',
  'python', 'pythonw', 'py', 'pyw', 'pypy', 'perl', 'ruby', 'php', 'lua', 'bun', 'deno', 'npx',
  'env', 'msys2', 'git-bash', 'git-cmd', 'conhost', 'wt', 'osascript'
])

function isHost(file: string): boolean {
  const name = path.win32.basename(file).toLowerCase().replace(/[ .]+$/, '').replace(/\.(exe|com|cmd|bat|ps1|js|mjs|cjs)$/, '')
  return hosts.has(name) || /^(?:pythonw?|pypy|perl|ruby|php|lua)\d+(?:\.\d+)*$/.test(name)
}

export function realFile(file: string): string | null {
  try {
    return fs.statSync(file).isFile() ? fs.realpathSync.native(file) : null
  } catch {
    return null
  }
}

export function isRegularFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

export function scoopSidecar(file: string): string {
  return file.slice(0, -4) + '.shim'
}

function readShim(file: string): string | null {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > 64 * 1024) return null
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}

function isNodeScript(file: string): boolean {
  let fd: number | undefined
  try {
    fd = fs.openSync(file, 'r')
    const head = Buffer.alloc(512)
    const count = fs.readSync(fd, head, 0, head.length, 0)
    const line = head.toString('utf8', 0, count).split(/\r?\n/, 1)[0]
    if (count === head.length && !head.includes(10)) return false
    return /^#![ \t]*(?:(?:\/usr\/bin\/env[ \t]+)|(?:\/(?:usr\/(?:local\/)?)?bin\/))node[ \t]*$/.test(line)
  } catch {
    return false
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

function scoopTarget(sidecar: string): string | null {
  const content = readShim(sidecar)
  if (!content) return null
  let target: string | undefined
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line) || /^\s*args\s*=\s*(?:"")?\s*$/i.test(line)) continue
    const match = /^\s*path\s*=\s*(?:"([^"]+)"|([^"]+?))\s*$/i.exec(line)
    if (!match || target) return null
    target = match[1] ?? match[2]
  }
  if (!target || !/^[a-z]:[\\/]/i.test(target) || /["%!<>|?*\x00-\x1f:]/.test(target.slice(2))) return null
  return path.win32.normalize(target)
}

// npm.cmd 先声明本地入口，再尝试按全局前缀覆盖。只接受 npm 自己的固定回退路径。
function npmTarget(origin: string, lines: string[]): string | null {
  if (path.basename(origin).toLowerCase() !== 'npm.cmd') return null
  const header = lines.slice(0, -1).map(line => line.toLowerCase()).filter(line => line !== 'setlocal')
  const local = 'set "npm_cli_js=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"'
  const node = 'set "node_exe=%~dp0\\node.exe"'
  const standard = [
    node, 'if not exist "%node_exe%" (', 'set "node_exe=node"', ')',
    'set "npm_prefix_js=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"', local,
    'for /f "delims=" %%f in (\'call "%node_exe%" "%npm_prefix_js%"\') do (',
    'set "npm_prefix_npm_cli_js=%%f\\node_modules\\npm\\bin\\npm-cli.js"', ')',
    'if exist "%npm_prefix_npm_cli_js%" (', 'set "npm_cli_js=%npm_prefix_npm_cli_js%"', ')'
  ]
  if (header.join('\n') !== standard.join('\n') && header.join('\n') !== [node, local].join('\n')) return null
  return path.join(path.dirname(origin), 'node_modules', 'npm', 'bin', 'npm-cli.js')
}

function executionTarget(origin: string, command: string, programs: string[]): string | null {
  const match = /^(?:("[^"]+"|[^\s"]+)\s+)?"(?:%dp0%|%~dp0)[\\/]?([^"]+)"\s+%\*$/i.exec(command)
  if (!match) return null
  const [, host, relative] = match
  if (/[!%<>|?*:\x00-\x1f]/.test(relative) || /^[\\/]/.test(relative)) return null
  const target = path.resolve(path.dirname(origin), relative)
  if (!host) return target
  if (/\.exe$/i.test(target)) return null
  if (/^(?:node(?:\.exe)?|"node(?:\.exe)?"|"(?:%dp0%|%~dp0)[\\/]?node\.exe")$/i.test(host)) return target
  if (/^"%_prog%"$/i.test(host)) return programs.length ? target : null
  // 现有测试垫片会显式引用当前 Node 进程的绝对路径。
  if (/^"[^"]+"$/.test(host) && host.slice(1, -1).toLowerCase() === process.execPath.toLowerCase()) return target
  return null
}

// 两个分支必须完整转发同一个目标，不能从任意 IF 块里抽取一条命令。
function conditionalTarget(origin: string, lines: string[]): string | null {
  const block = lines[0]?.toLowerCase() === 'setlocal' ? lines.slice(1) : lines
  if (block.length !== 5 || !/^if exist "(?:%dp0%|%~dp0)[\\/]?node\.exe" \($/i.test(block[0])) return null
  if (!/^\) else \($/i.test(block[2]) || block[4] !== ')') return null
  if (!/^"(?:%dp0%|%~dp0)[\\/]?node\.exe"\s+/i.test(block[1]) || !/^node(?:\.exe)?\s+/i.test(block[3])) return null
  const first = executionTarget(origin, block[1], [])
  return first === executionTarget(origin, block[3], []) ? first : null
}

function batchTarget(origin: string): string | null {
  const content = readShim(origin)
  if (!content || /\0|\r(?!\n)|\^\r?\n/.test(content)) return null
  const lines = content.split(/\r?\n/).map(line => line.trim().replace(/^@\s*/, ''))
    .filter(line => line && !/^(?:rem(?:\s|$)|::|echo(?:\s|$))/i.test(line))
  const last = lines.at(-1)
  if (!last) return null
  if (last === ')') {
    if (path.basename(origin).toLowerCase() === 'pi.cmd') {
      const managed = '%~dp0pi-node\\current\\node.exe'
      const launcher = '"%~dp0pi-launcher.js" %*'
      const expected = ['if exist "' + managed + '" (', '"' + managed + '" ' + launcher,
        ') else (', '"%localappdata%\\pi-node\\current\\node.exe" ' + launcher, ')']
      if (lines.map(line => line.toLowerCase()).join('\n') === expected.join('\n')) {
        return path.join(path.dirname(origin), 'pi-launcher.js')
      }
    }
    return conditionalTarget(origin, lines)
  }
  if (lines.slice(0, -1).some(line => line.includes('%*'))) return null
  if (/^"%NODE_EXE%"\s+"%NPM_CLI_JS%"\s+%\*$/i.test(last)) return npmTarget(origin, lines)

  // 允许 cmd-shim 的 dp0 子程序和 Node 选择分支，排除跳转、重赋值及其他命令。
  const header = lines.slice(0, -1).map(line => line.toLowerCase())
  const subroutine = ['goto start', ':find_dp0', 'set dp0=%~dp0', 'exit /b', ':start', 'setlocal', 'call :find_dp0']
  if (header[0] === 'goto start') {
    if (!subroutine.every((line, index) => header[index] === line)) return null
    header.splice(0, subroutine.length)
  }
  const programs = header.filter(line => line.startsWith('set "_prog='))
  const allowed = [
    /^setlocal$/, /^set "?dp0=%~dp0"?$/, /^if exist "(?:%dp0%|%~dp0)[\\/]?node\.exe" \($/,
    /^\) else \($/, /^\)$/, /^set pathext=%pathext:;\.js;=;%$/,
    /^set "_prog=(?:(?:%dp0%|%~dp0)[\\/]?)?node(?:\.exe)?"$/
  ]
  if (!header.every(line => allowed.some(pattern => pattern.test(line)))) return null
  // cmd-shim 的 endLocal 链是唯一允许的复合执行行。
  const command = last.replace(/^endLocal\s+&\s+goto\s+#_undefined_#\s+2>NUL\s+\|\|\s+title\s+%COMSPEC%\s+&\s+/i, '')
  return executionTarget(origin, command, programs)
}

export function inspectWindowsCli(
  origin: string,
  args: readonly string[],
  findNode: () => string | null
): CliResolution {
  const reject = (reason: string): CliResolution => ({ kind: 'rejected', origin, reason })
  const extension = path.extname(origin).toLowerCase()
  const batch = extension === '.cmd' || extension === '.bat'
  const discover = (reason: string): CliResolution => {
    if (batch && args.some(arg => /[\r\n]/.test(arg))) return reject('未解析的批处理参数含 CR/LF 换行')
    return { kind: 'discovered', origin, reason }
  }
  if (isHost(origin)) return reject('脚本宿主不能作为 CLI 客户端')
  const realOrigin = realFile(origin)
  if (!realOrigin) return reject('CLI 路径不是普通文件')
  if (isHost(realOrigin)) return reject('CLI 指向脚本宿主')

  let target = origin
  if (batch) {
    const entry = batchTarget(origin)
    if (!entry) return discover('无法确认批处理执行行及 %* 参数转发')
    target = entry
  } else if (extension === '.exe' && fs.existsSync(scoopSidecar(origin))) {
    const entry = scoopTarget(scoopSidecar(origin))
    if (!entry) return discover('Scoop .shim 目标不明确或含额外参数')
    target = entry
  }

  if (isHost(target)) return reject('CLI 目标是脚本宿主')
  const real = target === origin ? realOrigin : realFile(target)
  if (!real) return reject('CLI 目标不存在或不是普通文件')
  if (isHost(real)) return reject('CLI 真实目标是脚本宿主')
  const ext = path.extname(target).toLowerCase()
  const realExt = path.extname(real).toLowerCase()
  if (ext === '.exe' && realExt === '.exe') {
    if ((target !== origin && fs.existsSync(scoopSidecar(target))) || fs.existsSync(scoopSidecar(real))) {
      return discover('目标包含嵌套 .shim')
    }
    return { kind: 'native', origin, command: target, prefixArgs: [] }
  }
  if (ext === '.ps1') return discover('PowerShell 脚本仅供发现')
  if ((['.js', '.cjs', '.mjs'].includes(ext) && ['.js', '.cjs', '.mjs'].includes(realExt)) || (!ext && !realExt && isNodeScript(target))) {
    return { kind: 'node', origin, command: findNode() ?? process.execPath, prefixArgs: [target] }
  }
  return discover('无法确认原生程序或 Node 入口')
}
