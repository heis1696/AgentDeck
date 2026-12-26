/**
 * 前端工程 Dev Server 受管子进程管理器（纯 Node，零 npm 依赖）。
 *
 * 原则：
 * 1. 只允许执行工作区 package.json 中实际声明且名称合法的 npm/pnpm/yarn/bun 脚本（拒绝任意命令注入）；
 * 2. 绝不静默启动——仅由用户显式点击触发 IPC；
 * 3. 从 stdout/stderr 实时剥离 ANSI 并嗅探本地回环 URL（http://localhost:xxxx / 127.0.0.1:xxxx），
 *    推送 DevServerState 供渲染层自动挂载预览；
 * 4. 停止或应用退出时按整棵进程树彻底回收（Windows taskkill /T /F；POSIX 进程组 SIGTERM→SIGKILL）。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { DevServerDetection, DevServerScriptInfo, DevServerState } from '../shared/preview'

const MAX_LOG_LINES = 240
const SAFE_SCRIPT_NAME_RE = /^[a-zA-Z0-9:._-]+$/
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g
const LOCAL_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):(\d{2,5})(?:\/[^\s'"<>)\]]*)?/i

const SCRIPT_PRIORITY = ['dev', 'start', 'serve', 'preview', 'storybook']

function normalizeKey(dir: string): string {
  const resolved = path.resolve(dir)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function detectPackageManager(workdir: string): 'npm' | 'pnpm' | 'yarn' | 'bun' {
  if (fs.existsSync(path.join(workdir, 'pnpm-lock.yaml'))) return 'pnpm'
  if (fs.existsSync(path.join(workdir, 'yarn.lock'))) return 'yarn'
  if (fs.existsSync(path.join(workdir, 'bun.lock')) || fs.existsSync(path.join(workdir, 'bun.lockb'))) return 'bun'
  return 'npm'
}

function detectFramework(pkg: Record<string, unknown>): string | undefined {
  const deps = {
    ...(typeof pkg.dependencies === 'object' && pkg.dependencies ? pkg.dependencies as Record<string, unknown> : {}),
    ...(typeof pkg.devDependencies === 'object' && pkg.devDependencies ? pkg.devDependencies as Record<string, unknown> : {})
  }
  const has = (name: string) => Object.prototype.hasOwnProperty.call(deps, name)
  if (has('electron-vite')) return 'Electron Vite'
  if (has('next')) return 'Next.js'
  if (has('nuxt')) return 'Nuxt'
  if (has('astro')) return 'Astro'
  if (has('@sveltejs/kit')) return 'SvelteKit'
  if (has('vite')) return 'Vite'
  if (has('react-scripts')) return 'Create React App'
  if (has('@angular/cli')) return 'Angular'
  if (has('@vue/cli-service')) return 'Vue CLI'
  if (has('webpack-dev-server')) return 'Webpack'
  if (has('parcel')) return 'Parcel'
  return undefined
}

export function extractLocalDevUrl(rawLine: string): string | null {
  const clean = rawLine.replace(ANSI_RE, '')
  const match = LOCAL_URL_RE.exec(clean)
  if (!match) return null
  const normalized = match[0]
    .replace(/0\.0\.0\.0/i, '127.0.0.1')
    .replace(/\[::1\]/i, '127.0.0.1')
    .replace(/[.,;]+$/, '')
  try {
    const parsed = new URL(normalized)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.href
  } catch {
    return null
  }
}

export function detectProjectDevServer(workdir: string): DevServerDetection {
  const base = path.resolve(workdir)
  const packageManager = detectPackageManager(base)
  const pkgPath = path.join(base, 'package.json')
  if (!fs.existsSync(pkgPath)) {
    return { ok: true, hasPackageJson: false, packageManager, scripts: [] }
  }
  let pkg: Record<string, unknown>
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
  } catch (cause) {
    return {
      ok: false,
      hasPackageJson: true,
      packageManager,
      scripts: [],
      error: `无法解析 package.json：${cause instanceof Error ? cause.message : String(cause)}`
    }
  }
  const rawScripts = typeof pkg.scripts === 'object' && pkg.scripts && !Array.isArray(pkg.scripts)
    ? pkg.scripts as Record<string, unknown>
    : {}
  const framework = detectFramework(pkg)
  const candidates: DevServerScriptInfo[] = []
  for (const [name, cmd] of Object.entries(rawScripts)) {
    if (typeof cmd !== 'string' || !cmd.trim() || !SAFE_SCRIPT_NAME_RE.test(name)) continue
    const lower = name.toLowerCase()
    const isPriority = SCRIPT_PRIORITY.includes(lower)
    const isDevLike = /(?:^|:|-)(?:dev|serve|start|preview|web|web-dev|storybook)(?:$|:|-)/.test(lower)
    if (isPriority || isDevLike) {
      candidates.push({ name, command: cmd.trim() })
    }
  }
  candidates.sort((a, b) => {
    const ia = SCRIPT_PRIORITY.indexOf(a.name.toLowerCase())
    const ib = SCRIPT_PRIORITY.indexOf(b.name.toLowerCase())
    if (ia !== -1 && ib !== -1) return ia - ib
    if (ia !== -1) return -1
    if (ib !== -1) return 1
    return a.name.localeCompare(b.name)
  })
  if (candidates.length > 0) {
    const nonElectron = candidates.find((s) => !/electron-vite\s+dev/i.test(s.command))
    ;(nonElectron ?? candidates[0]).recommended = true
  }
  return { ok: true, hasPackageJson: true, framework, packageManager, scripts: candidates }
}

function killProcessTree(pid: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve()
  if (process.platform === 'win32') {
    return new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      })
      const timer = setTimeout(resolve, 4000)
      timer.unref?.()
      killer.once('error', () => { clearTimeout(timer); resolve() })
      killer.once('close', () => { clearTimeout(timer); resolve() })
    })
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try { process.kill(pid, 'SIGTERM') } catch { /* already dead */ }
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL') } catch {
        try { process.kill(pid, 'SIGKILL') } catch { /* already dead */ }
      }
      resolve()
    }, 1500)
    timer.unref?.()
  })
}

interface ManagedServer {
  workdir: string
  child: ChildProcess | null
  state: DevServerState
  stopping: boolean
  remainderOut: string
  remainderErr: string
}

export class DevServerManager {
  private readonly servers = new Map<string, ManagedServer>()
  private readonly onUpdate?: (state: DevServerState) => void

  constructor(opts?: { onUpdate?: (state: DevServerState) => void }) {
    this.onUpdate = opts?.onUpdate
  }

  detect(workdir: string): DevServerDetection {
    return detectProjectDevServer(workdir)
  }

  status(workdir: string): DevServerState {
    const key = normalizeKey(workdir)
    const managed = this.servers.get(key)
    if (!managed) {
      return { workdir: path.resolve(workdir), status: 'idle', logs: [] }
    }
    return this.snapshot(managed)
  }

  async start(workdir: string, scriptName: string): Promise<DevServerState> {
    const base = path.resolve(workdir)
    if (!SAFE_SCRIPT_NAME_RE.test(scriptName)) {
      throw new Error('非法的脚本名称')
    }
    const detection = detectProjectDevServer(base)
    if (!detection.ok || !detection.hasPackageJson) {
      throw new Error(detection.error ?? '当前工作区未找到 package.json')
    }
    const script = detection.scripts.find((s) => s.name === scriptName)
    if (!script) {
      throw new Error(`package.json 中未找到可运行的预览脚本 "${scriptName}"`)
    }
    await this.stop(base)

    const pm = detection.packageManager
    const args = pm === 'yarn' ? [script.name] : ['run', script.name]
    const fullCommand = `${pm} ${args.join(' ')}`
    const key = normalizeKey(base)
    const managed: ManagedServer = {
      workdir: base,
      child: null,
      stopping: false,
      remainderOut: '',
      remainderErr: '',
      state: {
        workdir: base,
        status: 'starting',
        script: script.name,
        command: fullCommand,
        framework: detection.framework,
        startedAt: Date.now(),
        exitCode: null,
        logs: [`$ ${fullCommand}`]
      }
    }
    this.servers.set(key, managed)
    this.emit(managed)

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BROWSER: 'none',
      FORCE_COLOR: '0',
      NO_COLOR: '1'
    }
    delete env.ELECTRON_RUN_AS_NODE

    const child = process.platform === 'win32'
      ? spawn('cmd.exe', ['/d', '/s', '/c', fullCommand], {
          cwd: base,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        })
      : spawn(pm, args, {
          cwd: base,
          env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe']
        })
    managed.child = child
    managed.state.pid = child.pid
    this.emit(managed)

    const consume = (chunk: Buffer, stream: 'out' | 'err') => {
      const text = chunk.toString('utf8')
      const combined = (stream === 'out' ? managed.remainderOut : managed.remainderErr) + text
      const parts = combined.split(/\r\n|\n|\r/)
      const remainder = parts.pop() ?? ''
      if (stream === 'out') managed.remainderOut = remainder
      else managed.remainderErr = remainder
      let changed = false
      for (const rawLine of parts) {
        const clean = rawLine.replace(ANSI_RE, '').trimEnd()
        if (!clean) continue
        managed.state.logs.push(clean)
        if (managed.state.logs.length > MAX_LOG_LINES) {
          managed.state.logs.splice(0, managed.state.logs.length - MAX_LOG_LINES)
        }
        changed = true
        if (!managed.state.url) {
          const detectedUrl = extractLocalDevUrl(clean)
          if (detectedUrl) {
            managed.state.url = detectedUrl
            managed.state.status = 'running'
          }
        }
      }
      if (changed) this.emit(managed)
    }

    child.stdout?.on('data', (chunk: Buffer) => consume(chunk, 'out'))
    child.stderr?.on('data', (chunk: Buffer) => consume(chunk, 'err'))
    child.once('error', (error) => {
      if (managed.child !== child) return
      managed.child = null
      managed.state.status = 'error'
      // 停止/异常退出后清掉旧地址，界面不再挂一个打不开的网页，能看到错误并重新启动
      managed.state.url = undefined
      managed.state.error = error.message
      managed.state.logs.push(`[error] ${error.message}`)
      this.emit(managed)
    })
    child.once('close', (code) => {
      if (managed.child !== child) return
      managed.child = null
      managed.state.exitCode = code
      managed.state.url = undefined
      if (managed.stopping) {
        managed.state.status = 'stopped'
      } else {
        managed.state.status = code === 0 ? 'stopped' : 'error'
        if (code !== 0) managed.state.error = `预览服务已退出（code ${code ?? 'null'}）`
      }
      this.emit(managed)
    })

    return this.snapshot(managed)
  }

  async stop(workdir: string): Promise<DevServerState> {
    const key = normalizeKey(workdir)
    const managed = this.servers.get(key)
    if (!managed) {
      return { workdir: path.resolve(workdir), status: 'idle', logs: [] }
    }
    managed.stopping = true
    const child = managed.child
    managed.child = null
    if (child?.pid) {
      await killProcessTree(child.pid)
    }
    managed.state.status = 'stopped'
    managed.state.pid = undefined
    // 手动停止后旧地址已不可访问，一并清掉
    managed.state.url = undefined
    this.emit(managed)
    return this.snapshot(managed)
  }

  async dispose(): Promise<void> {
    const keys = [...this.servers.keys()]
    await Promise.all(keys.map(async (key) => {
      const managed = this.servers.get(key)
      if (!managed) return
      managed.stopping = true
      const pid = managed.child?.pid
      managed.child = null
      if (pid) await killProcessTree(pid)
    }))
    this.servers.clear()
  }

  private snapshot(managed: ManagedServer): DevServerState {
    return { ...managed.state, logs: [...managed.state.logs] }
  }

  private emit(managed: ManagedServer): void {
    this.onUpdate?.(this.snapshot(managed))
  }
}
