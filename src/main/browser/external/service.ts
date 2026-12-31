// 外部进程（无痕窗口、指纹环境）服务：把内核管理与会话管理接到一起，对 IPC 只暴露快照和动作。
import path from 'node:path'
import type {
  ManagedEngineStatus, ExternalBrowserSnapshot, FingerprintEnvironment, FingerprintEnvironmentInput, IncognitoLaunchInput,
  ExternalManagedEngineId, ExternalSession
} from '../../../shared/browser/external'
import { listSessionDirs } from './cleanup'
import { createExternalEngineManager, type ExternalEngineManager } from './engines'
import { createEnvironmentStore, newSeed, type EnvironmentStore } from './environments'
import { assertNoConflictingPolicy } from './policies'
import { createExternalSessionManager, type ExternalSessionManager } from './sessions'

/** 退出时等待清除收尾的上限，与会话收尾一致 */
const CLEARING_EXIT_MS = 7500
const UNSUPPORTED: ManagedEngineStatus = { supported: false, state: 'absent', version: '', downloadBytes: 0 }

export interface ExternalBrowserServiceOptions {
  /** 必须是本机非漫游目录，且不与其他 AgentDeck 实例共用：安装和清扫只在进程内排队 */
  baseDir: string
  platform?: NodeJS.Platform
  broadcast: (snapshot: ExternalBrowserSnapshot) => void
}

export class ExternalBrowserService {
  private readonly supported: boolean
  private readonly engines: ExternalEngineManager | null
  private readonly sessions: ExternalSessionManager | null
  /** 指纹环境的会话；目录与临时窗口分开，保留的数据不会被临时窗口的清扫碰到 */
  private readonly profiles: ExternalSessionManager | null
  private readonly environments: EnvironmentStore | null
  private readonly environmentsDir: string
  private readonly broadcast: (snapshot: ExternalBrowserSnapshot) => void
  private timer: NodeJS.Timeout | undefined
  private disposing: Promise<void> | undefined
  /** 正在清除数据的操作；退出时要等它们连同设置一起收尾 */
  private readonly clearing = new Set<Promise<void>>()

  constructor(options: ExternalBrowserServiceOptions) {
    this.supported = (options.platform ?? process.platform) === 'win32'
    this.broadcast = options.broadcast
    const onChange = () => this.schedule()
    this.engines = this.supported
      ? createExternalEngineManager({
        managedDir: path.join(options.baseDir, 'engines'), fingerprintDir: path.join(options.baseDir, 'fingerprint-engines'), onChange
      }) : null
    this.sessions = this.supported
      ? createExternalSessionManager({ rootDir: path.join(options.baseDir, 'sessions'), onChange }) : null
    this.environmentsDir = path.join(options.baseDir, 'environments')
    const environments = this.supported
      ? createEnvironmentStore(path.join(options.baseDir, 'environments.json'), this.environmentsDir, onChange) : null
    this.environments = environments
    this.profiles = environments && createExternalSessionManager({
      rootDir: this.environmentsDir, onChange,
      // 列表读不出来时一律保留
      retain: (id) => !!environments.error() || environments.list().some((item) => item.id === id && item.keepData)
    })
  }

  async snapshot(): Promise<ExternalBrowserSnapshot> {
    if (!this.engines || !this.sessions || !this.profiles || !this.environments) {
      return { supported: false, engines: [], sessions: [], environments: [], managed: UNSUPPORTED, fingerprint: UNSUPPORTED }
    }
    const stored = new Set((await listSessionDirs(this.environmentsDir).catch(() => [])).map((id) => id.toLowerCase()))
    const opened = this.profiles.list()
    const recoveries = [this.sessions.recovery(), this.profiles.recovery()].filter((item) => item !== undefined)
    return {
      supported: true,
      engines: await this.engines.list(),
      managed: this.engines.managed('ungoogled'),
      fingerprint: this.engines.managed('fingerprint'),
      environments: this.environments.list().map((item) => ({
        ...item, hasData: stored.has(item.id), session: opened.find((session) => session.id === item.id)
      })),
      environmentsError: this.environments.error(),
      sessions: this.sessions.list(),
      recovery: recoveries.length ? {
        removed: recoveries.reduce((sum, item) => sum + item.removed, 0),
        remaining: recoveries.reduce((sum, item) => sum + item.remaining, 0)
      } : undefined
    }
  }

  async launch(input: IncognitoLaunchInput): Promise<ExternalSession> {
    const { engines, sessions } = this.ready()
    await assertNoConflictingPolicy(input.engineId, input.proxy)
    const engine = await engines.resolve(input.engineId)
    this.ready()
    return sessions.launch(engine, input.proxy)
  }

  async close(id: string): Promise<void> { await this.owner(id).close(id) }
  async retryCleanup(id: string): Promise<void> { await this.owner(id).retryCleanup(id) }
  async sweep(): Promise<void> { await Promise.all([this.sessions?.sweep(), this.profiles?.sweep()]) }
  installEngine(id: ExternalManagedEngineId): void { this.ready().engines.install(id) }
  async cancelInstall(id: ExternalManagedEngineId): Promise<void> { await this.ready().engines.cancelInstall(id) }

  async removeEngine(id: ExternalManagedEngineId): Promise<void> {
    const { engines, sessions, profiles } = this.ready()
    if ([...sessions.list(), ...profiles.list()].some((item) => item.engineId === id && ['starting', 'running', 'cleaning'].includes(item.state))) {
      throw new Error('请先关闭正在使用该内核的窗口')
    }
    await engines.remove(id)
  }

  createEnvironment(input: FingerprintEnvironmentInput): FingerprintEnvironment { return this.ready().environments.create(input) }

  async updateEnvironment(id: string, input: FingerprintEnvironmentInput): Promise<void> {
    const { environments, profiles } = this.idle(id)
    if (environments.get(id).keepData === input.keepData) return environments.update(id, input)
    // 两个方向都先清数据再改设置：改为清除时不能留下旧数据，改为保留时不能把上次异常退出的残留当成要保留的数据
    await this.track(async () => {
      await profiles.purge(id)
      if (profiles.isActive(id)) throw new Error('这个环境正在使用，请先关闭它的窗口')
      environments.update(id, input)
    })
  }

  renewFingerprint(id: string): void { this.idle(id).environments.update(id, { seed: newSeed() }) }

  async clearEnvironment(id: string): Promise<void> {
    const { profiles } = this.idle(id)
    await this.track(() => profiles.purge(id))
  }

  async removeEnvironment(id: string): Promise<void> {
    const { environments, profiles } = this.idle(id)
    await this.track(async () => {
      await profiles.purge(id)
      if (profiles.isActive(id)) throw new Error('这个环境正在使用，请先关闭它的窗口')
      environments.remove(id)
    })
  }

  async launchEnvironment(id: string): Promise<ExternalSession> {
    const { engines, environments } = this.idle(id)
    const environment = environments.get(id)
    await assertNoConflictingPolicy('fingerprint', environment.proxy)
    const engine = await engines.resolve('fingerprint')
    // 等待期间设置可能被改，策略检查就不算数了；从这里到 launch 登记会话之间没有 await
    const { profiles } = this.idle(id)
    if (environments.get(id) !== environment) throw new Error('环境设置刚刚改过，请重新打开')
    environments.update(id, { lastOpenedAt: Date.now() })
    return profiles.launch(engine, environment.proxy, environment)
  }

  dispose(): Promise<void> {
    this.disposing ??= (async () => {
      clearTimeout(this.timer)
      let timer: NodeJS.Timeout | undefined
      await Promise.allSettled([
        this.sessions?.dispose(), this.profiles?.dispose(), this.engines?.dispose(),
        Promise.race([Promise.allSettled([...this.clearing]), new Promise((resolve) => { timer = setTimeout(resolve, CLEARING_EXIT_MS) })])
      ])
      clearTimeout(timer)
    })()
    return this.disposing
  }

  private async track(work: () => Promise<void>): Promise<void> {
    const running = work()
    this.clearing.add(running)
    try { await running } finally { this.clearing.delete(running) }
  }

  private owner(id: string): ExternalSessionManager {
    const { sessions, profiles } = this.ready()
    return profiles.list().some((item) => item.id === id) ? profiles : sessions
  }

  /** 环境存在且没有打开，才能修改、清除或启动 */
  private idle(id: string) {
    const ready = this.ready()
    ready.environments.get(id)
    if (ready.profiles.isActive(id)) throw new Error('这个环境正在使用，请先关闭它的窗口')
    return ready
  }

  private ready() {
    if (!this.engines || !this.sessions || !this.profiles || !this.environments) throw new Error('无痕浏览器目前只支持 Windows')
    if (this.disposing) throw new Error('AgentDeck 正在退出')
    return { engines: this.engines, sessions: this.sessions, profiles: this.profiles, environments: this.environments }
  }

  /** 下载进度等高频变化合并为每 150ms 最多一次广播 */
  private schedule(): void {
    if (this.timer || this.disposing) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.snapshot().then((value) => { if (!this.disposing) this.broadcast(value) }).catch(() => {})
    }, 150)
  }
}
