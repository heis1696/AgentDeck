// 无痕浏览器服务：把内核管理与会话管理接到一起，对 IPC 只暴露快照和动作。
import path from 'node:path'
import type { PrivateBrowserSnapshot, PrivateLaunchInput, PrivateSession } from '../../shared/private-browser'
import { createPrivateEngineManager, type PrivateEngineManager } from './engines'
import { assertNoConflictingPolicy } from './policies'
import { createPrivateSessionManager, type PrivateSessionManager } from './sessions'

export interface PrivateBrowserServiceOptions {
  /** 必须是本机非漫游目录，且不与其他 AgentDeck 实例共用：安装和清扫只在进程内排队 */
  baseDir: string
  platform?: NodeJS.Platform
  broadcast: (snapshot: PrivateBrowserSnapshot) => void
}

export class PrivateBrowserService {
  private readonly supported: boolean
  private readonly engines: PrivateEngineManager | null
  private readonly sessions: PrivateSessionManager | null
  private readonly broadcast: (snapshot: PrivateBrowserSnapshot) => void
  private timer: NodeJS.Timeout | undefined
  private disposing: Promise<void> | undefined

  constructor(options: PrivateBrowserServiceOptions) {
    this.supported = (options.platform ?? process.platform) === 'win32'
    this.broadcast = options.broadcast
    const onChange = () => this.schedule()
    this.engines = this.supported
      ? createPrivateEngineManager({ managedDir: path.join(options.baseDir, 'engines'), onChange }) : null
    this.sessions = this.supported
      ? createPrivateSessionManager({ rootDir: path.join(options.baseDir, 'sessions'), onChange }) : null
  }

  async snapshot(): Promise<PrivateBrowserSnapshot> {
    if (!this.engines || !this.sessions) {
      return { supported: false, engines: [], sessions: [], managed: { supported: false, state: 'absent', version: '', downloadBytes: 0 } }
    }
    return {
      supported: true,
      engines: await this.engines.list(),
      managed: this.engines.managed(),
      sessions: this.sessions.list(),
      recovery: this.sessions.recovery()
    }
  }

  async launch(input: PrivateLaunchInput): Promise<PrivateSession> {
    const { engines, sessions } = this.ready()
    await assertNoConflictingPolicy(input.engineId, input.proxy)
    const engine = await engines.resolve(input.engineId)
    this.ready()
    return sessions.launch(engine, input.proxy)
  }

  async close(id: string): Promise<void> { await this.ready().sessions.close(id) }
  async retryCleanup(id: string): Promise<void> { await this.ready().sessions.retryCleanup(id) }
  async sweep(): Promise<void> { await this.sessions?.sweep() }
  installEngine(): void { this.ready().engines.install() }
  async cancelInstall(): Promise<void> { await this.ready().engines.cancelInstall() }

  async removeEngine(): Promise<void> {
    const { engines, sessions } = this.ready()
    if (sessions.list().some((item) => item.engineId === 'ungoogled' && ['starting', 'running', 'cleaning'].includes(item.state))) {
      throw new Error('请先关闭正在使用该内核的无痕窗口')
    }
    await engines.remove()
  }

  dispose(): Promise<void> {
    this.disposing ??= (async () => {
      clearTimeout(this.timer)
      await Promise.allSettled([this.sessions?.dispose(), this.engines?.dispose()])
    })()
    return this.disposing
  }

  private ready(): { engines: PrivateEngineManager; sessions: PrivateSessionManager } {
    if (!this.engines || !this.sessions) throw new Error('无痕浏览器目前只支持 Windows')
    if (this.disposing) throw new Error('AgentDeck 正在退出')
    return { engines: this.engines, sessions: this.sessions }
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
