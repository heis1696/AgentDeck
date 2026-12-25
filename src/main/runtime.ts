import { spawn } from 'node:child_process'
import { findOnPath, resolveCli } from './backends/cli-locator'
import type { BackendId } from '../shared/types'
import type { RuntimeInstallResult, RuntimeInstallSpecInfo } from '../shared/contracts'
import type { AgentBackend } from './backends/types'
import type { RuntimeSnapshot, Task } from '../shared/types'

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Probe timed out')), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function probeRuntimes(backends: Iterable<AgentBackend>, tasks: Task[], timeoutMs = 20_000): Promise<RuntimeSnapshot[]> {
  const active = new Map<string, number>()
  for (const task of tasks) if (task.status === 'running') active.set(task.backend, (active.get(task.backend) ?? 0) + 1)
  const checkedAt = Date.now()
  return Promise.all([...backends].map(async (backend): Promise<RuntimeSnapshot> => {
    try {
      const result = await withTimeout(backend.probe(), timeoutMs)
      const version = result.detail.match(/\b(?:v|version\s*)?([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:[-+][\w.-]+)?)\b/i)?.[1]
      return { id: backend.id, label: backend.label, backend: backend.id, kind: 'local', health: result.ok ? 'online' : 'offline', detail: result.detail, ...(version ? { version } : {}), activeTaskCount: active.get(backend.id) ?? 0, checkedAt }
    } catch (error) {
      return { id: backend.id, label: backend.label, backend: backend.id, kind: 'local', health: 'offline', detail: error instanceof Error ? error.message : String(error), activeTaskCount: active.get(backend.id) ?? 0, checkedAt }
    }
  }))
}


const agyCommand = process.platform === 'win32'
  ? 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "irm https://antigravity.google/cli/install.ps1 | iex"'
  : 'sh -lc "curl -fsSL https://antigravity.google/cli/install.sh | bash"'

const piCommand = process.platform === 'win32'
  ? 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "irm https://pi.dev/install.ps1 | iex"'
  : 'sh -lc "curl -fsSL https://pi.dev/install.sh | sh"'

export const RUNTIME_INSTALL_SPECS: Readonly<Record<BackendId, RuntimeInstallSpecInfo>> = {
  claude: { backend: 'claude', mode: 'command', command: 'npm install -g @anthropic-ai/claude-code', docsUrl: 'https://docs.anthropic.com/en/docs/claude-code/overview', note: '需要 Node.js，安装后首次使用需在终端运行 claude 登录授权' },
  codex: { backend: 'codex', mode: 'command', command: 'npm install -g @openai/codex', docsUrl: 'https://github.com/openai/codex', note: '需要 Node.js，安装后需登录或配置 OpenAI 凭据' },
  opencode: { backend: 'opencode', mode: 'command', command: 'npm install -g opencode-ai@1', docsUrl: 'https://opencode.ai', note: '锁定 v1 主版本以兼容本地 Server 协议' },
  dsh: { backend: 'dsh', mode: 'command', command: 'npm install -g @deepseek-ai/dsh', docsUrl: 'https://github.com/deepseek-ai/deepseek-harness', note: '亦可从源码构建并在上方手动指定 dshPath' },
  agy: { backend: 'agy', mode: 'command', command: agyCommand, docsUrl: 'https://antigravity.google', note: '原生独立安装，无需 Node.js' },
  pi: { backend: 'pi', mode: 'command', command: piCommand, docsUrl: 'https://pi.dev', note: '官方安装脚本（含 Node 22.19+ 管理），亦可 npm install -g --ignore-scripts @earendil-works/pi-coding-agent；安装后在终端运行 pi /login 授权' },
  workbuddy: { backend: 'workbuddy', mode: 'command', command: 'npm install -g @tencent-ai/codebuddy-code', docsUrl: 'https://www.codebuddy.cn', note: '腾讯 WorkBuddy Code（原 CodeBuddy CLI，命令 codebuddy / cbc）；需要 Node.js 18.20+，安装后首次运行 codebuddy 登录' },
  zcode: { backend: 'zcode', mode: 'manual', docsUrl: 'https://zcode.z.ai', note: 'ZCode 为桌面端应用，请从官网下载安装并登录，或在上方手动指定 zcodePath' }
}
const npmPackages: Partial<Record<BackendId, string>> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  opencode: 'opencode-ai@1',
  dsh: '@deepseek-ai/dsh',
  workbuddy: '@tencent-ai/codebuddy-code'
}
const installs = new Map<BackendId, Promise<RuntimeInstallResult>>()
const mutations = new Map<BackendId, 'install' | 'update'>()
export function acquireRuntimeMutation(backend: BackendId, mode: 'install' | 'update' = 'update'): (() => void) | undefined {
  if (mutations.has(backend) || (mode === 'update' && mutations.size > 0) || [...mutations.values()].includes('update')) return undefined
  mutations.set(backend, mode)
  return () => { mutations.delete(backend) }
}

function runInstaller(command: string, args: string[], windowsVerbatimArguments = false): Promise<{ output: string; error?: string }> {
  return new Promise((resolve) => {
    let output = ''
    let timedOut = false
    let finished = false
    const child = spawn(command, args, { windowsHide: true, windowsVerbatimArguments, detached: process.platform !== 'win32', env: { ...process.env, ...(command === process.execPath && process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) } })
    const append = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-4000) }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    const finish = (error?: string) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve({ output, ...(error ? { error } : {}) })
    }
    const timer = setTimeout(() => {
      timedOut = true
      if (child.pid) {
        if (process.platform === 'win32') {
          const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
          killer.on('error', () => child.kill('SIGKILL'))
          killer.unref()
        } else {
          try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
        }
      }
      finish('安装超时（3 分钟），已终止安装进程')
    }, 180_000)
    child.on('error', (error) => finish(error.message))
    child.on('close', (code) => finish(timedOut ? '安装超时（3 分钟）' : code === 0 ? undefined : `安装进程退出，状态码：${code ?? '未知'}`))
  })
}

export function installRuntimeBackend(backendId: BackendId, backends: Iterable<AgentBackend>, tasks: Task[]): Promise<RuntimeInstallResult> {
  const existing = installs.get(backendId)
  if (existing) return existing
  const spec = RUNTIME_INSTALL_SPECS[backendId]
  const release = acquireRuntimeMutation(backendId, 'install')
  if (!release) return Promise.resolve({ backend: backendId, mode: spec.mode, command: spec.command, output: '', ok: false, error: '此后端正在安装或更新，请稍后重试。' })
  const backendList = [...backends]
  const work = (async (): Promise<RuntimeInstallResult> => {
    const base = { backend: backendId, mode: spec.mode, command: spec.command, output: '' }
    if (spec.mode === 'manual') return { ...base, ok: false, error: spec.note }
    let command: string
    let args: string[]
    let verbatim = false
    if (backendId === 'agy') {
      command = process.platform === 'win32' ? 'powershell.exe' : 'sh'
      args = process.platform === 'win32' ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://antigravity.google/cli/install.ps1 | iex'] : ['-lc', 'curl -fsSL https://antigravity.google/cli/install.sh | bash']
    } else if (backendId === 'pi') {
      command = process.platform === 'win32' ? 'powershell.exe' : 'sh'
      args = process.platform === 'win32' ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://pi.dev/install.ps1 | iex'] : ['-lc', 'curl -fsSL https://pi.dev/install.sh | sh']
    } else {
      const npm = resolveCli('npm')
      const npmShim = process.platform === 'win32' ? findOnPath('npm') : null
      if (!npm && !npmShim) return { ...base, ok: false, error: '未检测到 npm，请先安装 Node.js 18+' }
      if (npm) { command = npm.command; args = [...npm.prefixArgs, 'install', '-g', npmPackages[backendId]!] }
      else { verbatim = true; command = process.env.ComSpec || 'cmd.exe'; args = ['/d', '/s', '/c', `""${npmShim}" install -g ${npmPackages[backendId]}"`] }
    }
    const result = await runInstaller(command, args, verbatim)
    const backend = backendList.find((item) => item.id === backendId)
    const snapshot = backend ? (await probeRuntimes([backend], tasks))[0] : undefined
    const error = result.error || (!snapshot ? '安装完成，但未找到对应后端进行检测' : snapshot.health !== 'online' ? `安装完成，但检测仍未通过：${snapshot.detail}` : undefined)
    return { ...base, output: result.output, ok: !error, ...(error ? { error } : {}), ...(snapshot ? { snapshot } : {}) }
  })().catch((error: unknown): RuntimeInstallResult => ({ backend: backendId, mode: spec.mode, command: spec.command, output: '', ok: false, error: error instanceof Error ? error.message : String(error) }))
  installs.set(backendId, work)
  void work.finally(() => { release(); if (installs.get(backendId) === work) installs.delete(backendId) })
  return work
}
