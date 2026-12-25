import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { resolveCli } from './backends/cli-locator'
import { RUNTIME_INSTALL_SPECS, probeRuntimes, acquireRuntimeMutation } from './runtime'
import type { BackendId, RuntimeSnapshot, Task } from '../shared/types'
import type { AgentBackend } from './backends/types'
import type { RuntimeUpdateInfo, RuntimeUpdateResult } from '../shared/contracts'

/** Strict SemVer precedence for registry versions. Build metadata does not affect order. */
export function compareRuntimeVersions(left: string, right: string): number | undefined {
  const parse = (value: string) => {
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value)
    if (!match) return undefined
    const prerelease = match[4]?.split('.')
    if (prerelease?.some((part) => /^\d+$/.test(part) && part.length > 1 && part[0] === '0')) return undefined
    return { core: [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])], prerelease }
  }
  const a = parse(left)
  const b = parse(right)
  if (!a || !b) return undefined
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1
  }
  if (!a.prerelease || !b.prerelease) return a.prerelease ? -1 : b.prerelease ? 1 : 0
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i]
    const y = b.prerelease[i]
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) return BigInt(x) < BigInt(y) ? -1 : 1
    if (xn !== yn) return xn ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

/** OpenCode's local server protocol is restricted to stable v1 releases. */
export function isEligibleRuntimeTarget(backend: string, version: string): boolean {
  if (compareRuntimeVersions(version, version) === undefined || version.split('+')[0].includes('-')) return false
  return backend !== 'opencode' || version.startsWith('1.')
}

const packages: Partial<Record<BackendId, { name: string; bins: string[] }>> = {
  codex: { name: '@openai/codex', bins: ['codex'] },
  claude: { name: '@anthropic-ai/claude-code', bins: ['claude'] },
  opencode: { name: 'opencode-ai', bins: ['opencode'] },
  pi: { name: '@earendil-works/pi-coding-agent', bins: ['pi'] },
  dsh: { name: '@deepseek-ai/dsh', bins: ['dsh'] },
  workbuddy: { name: '@tencent-ai/codebuddy-code', bins: ['codebuddy', 'workbuddy', 'cbc'] }
}

type Source = { version: string; root: string; npm: { command: string; prefixArgs: string[] }; snapshot: RuntimeSnapshot }
type UpdateDeps = {
  source: (backend: BackendId) => Promise<Source | string>
  versions: (backend: BackendId, packageName: string) => Promise<string[]>
  install: (source: Source, packageName: string, target: string) => Promise<void>
  busy: (backend: BackendId) => boolean
}

function exec(command: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => execFile(command, args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024, env: { ...process.env, ...(command === process.execPath && process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) } }, (error, stdout) => error ? reject(error) : resolve(stdout.trim())))
}

function isWithin(root: string, child: string): boolean {
  const relative = path.relative(root, child)
  return !!relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)
}

export function createRuntimeUpdateService(options: { backends: () => Iterable<AgentBackend>; tasks: () => Task[]; dshPath: () => string }, overrides?: Partial<UpdateDeps>) {
  const dependencies: UpdateDeps = {
    busy: (backend) => options.tasks().some((task) => task.backend === backend && task.status === 'running'),
    async source(backend) {
      const spec = packages[backend]
      if (!spec) return '此后端由原生安装器或桌面应用管理，请前往官网按原安装方式更新。'
      if (backend === 'dsh' && options.dshPath().trim()) return 'DSH 使用了自定义路径，请按源码或原安装方式手动更新。'
      if (backend === 'opencode' && (process.env.AGENTDECK_OPENCODE_SERVER_URL || process.env.OPENCODE_SERVER_URL)) return 'OpenCode 使用外部服务，请在服务端按原安装方式更新。'
      const npm = resolveCli('npm')
      if (!npm) return '无法确认 npm 全局安装位置，请按原安装方式手动更新。'
      let root: string
      try { root = await exec(npm.command, [...npm.prefixArgs, 'root', '-g'], 15_000) } catch { return '无法读取 npm 全局安装位置，请按原安装方式手动更新。' }
      try {
        const packageDir = fs.realpathSync(path.join(root, ...spec.name.split('/')))
        const expectedDir = path.join(fs.realpathSync(root), ...spec.name.split('/'))
        if (path.relative(expectedDir, packageDir) !== '') throw new Error('linked package')
        const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as { name?: string; version?: string }
        if (manifest.name !== spec.name || !manifest.version || compareRuntimeVersions(manifest.version, manifest.version) === undefined) throw new Error('package mismatch')
        const resolved = spec.bins.map((name) => resolveCli(name)).find(Boolean)
        if (!resolved) throw new Error('missing executable')
        const target = fs.realpathSync(resolved.prefixArgs[0] || resolved.command)
        if (!isWithin(packageDir, target)) throw new Error('different executable')
        const backendInstance = [...options.backends()].find((item) => item.id === backend)
        if (!backendInstance) throw new Error('missing backend')
        const snapshot = (await probeRuntimes([backendInstance], options.tasks()))[0]
        if (snapshot.health !== 'online' || !snapshot.version || compareRuntimeVersions(snapshot.version, manifest.version) !== 0) throw new Error('probe mismatch')
        return { version: manifest.version, root, npm, snapshot }
      } catch { return '无法确认当前运行的 CLI 属于 npm 全局安装，或探测版本与包版本不一致；请按原安装方式手动更新。' }
    },
    async versions(backend, packageName) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 10_000)
      try {
        const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(packageName)}`, { signal: controller.signal, headers: { Accept: 'application/vnd.npm.install-v1+json' } })
        if (!response.ok) throw new Error(`npm registry HTTP ${response.status}`)
        const data = await response.json() as { versions?: Record<string, unknown>; 'dist-tags'?: Record<string, string> }
        if (backend !== 'opencode') return data['dist-tags']?.latest ? [data['dist-tags'].latest] : []
        return Object.keys(data.versions ?? {})
      } finally { clearTimeout(timer) }
    },
    async install(source, packageName, target) {
      const flags = packageName === packages.pi?.name ? ['--ignore-scripts'] : []
      await exec(source.npm.command, [...source.npm.prefixArgs, 'install', '-g', ...flags, `${packageName}@${target}`], 180_000)
    },
    ...overrides
  }
  const checked = new Map<BackendId, RuntimeUpdateInfo>()
  const checkOne = async (backend: BackendId): Promise<RuntimeUpdateInfo> => {
    const spec = packages[backend]
    const manual = (detail: string): RuntimeUpdateInfo => ({ backend, status: 'manual', detail, docsUrl: RUNTIME_INSTALL_SPECS[backend].docsUrl })
    if (!spec) return manual(backend === 'zcode' ? 'ZCode 由桌面端管理，请前往官网更新。' : '请按原安装方式在官网更新。')
    try {
      const source = await dependencies.source(backend)
      if (typeof source === 'string') return manual(source)
      const versions = await dependencies.versions(backend, spec.name)
      const target = versions.filter((v) => isEligibleRuntimeTarget(backend, v)).sort((a, b) => compareRuntimeVersions(b, a) ?? 0)[0]
      if (!target) throw new Error('没有可用的稳定版本')
      const comparison = compareRuntimeVersions(source.version, target)
      if (comparison === undefined) throw new Error('版本格式无法比较')
      if (comparison > 0) return { backend, status: 'manual', current: source.version, target, detail: '当前版本高于稳定目标，请按原安装方式确认。', docsUrl: RUNTIME_INSTALL_SPECS[backend].docsUrl }
      return { backend, status: comparison < 0 ? 'available' : 'latest', current: source.version, target, docsUrl: RUNTIME_INSTALL_SPECS[backend].docsUrl }
    } catch (error) { return { backend, status: 'error', detail: error instanceof Error ? error.message : String(error), docsUrl: RUNTIME_INSTALL_SPECS[backend].docsUrl } }
  }
  let checking: Promise<RuntimeUpdateInfo[]> | undefined
  async function checkAll() {
    checked.clear()
    const ids = Object.keys(RUNTIME_INSTALL_SPECS) as BackendId[]
    const results: RuntimeUpdateInfo[] = new Array(ids.length)
    let index = 0
    await Promise.all(Array.from({ length: Math.min(3, ids.length) }, async () => {
      while (index < ids.length) {
        const i = index++
        results[i] = await checkOne(ids[i])
      }
    }))
    for (const result of results) checked.set(result.backend, result)
    return results
  }
  return {
    checkUpdates(): Promise<RuntimeUpdateInfo[]> {
      // Reopening Settings while the registry request is pending must not start a second pool.
      checking ??= checkAll().finally(() => { checking = undefined })
      return checking
    },
    async update(backend: BackendId): Promise<RuntimeUpdateResult> {
      const failure = (error: string): RuntimeUpdateResult => ({ backend, ok: false, error })
      const previous = checked.get(backend)
      if (!previous || previous.status !== 'available' || !previous.target || !packages[backend]) return failure('请先检查更新并确认有可用版本。')
      const release = acquireRuntimeMutation(backend)
      if (!release) return failure('此后端正在安装或更新，请稍后重试。')
      try {
        if (dependencies.busy(backend)) return failure('此后端有运行中的任务，请等待任务结束后重试。')
        const source = await dependencies.source(backend)
        if (typeof source === 'string') return failure(source)
        if (source.version !== previous.current) return failure('当前版本已变化，请重新检查更新。')
        if (dependencies.busy(backend)) return failure('此后端有运行中的任务，请等待任务结束后重试。')
        checked.delete(backend)
        await dependencies.install(source, packages[backend]!.name, previous.target)
        const verified = await dependencies.source(backend)
        if (typeof verified === 'string' || compareRuntimeVersions(verified.version, previous.target) !== 0) return failure('更新命令已执行，但无法确认新版本生效，请检查安装来源并重新探测。')
        return { backend, ok: true, snapshot: verified.snapshot, version: verified.version }
      } catch (error) { return failure(error instanceof Error ? error.message : String(error)) }
      finally { release() }
    }
  }
}
