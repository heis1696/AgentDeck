// 热更更新器（设计 §5.1）：renderer/payload 两通道共用状态机。
// staging → 验签 → 原子指针 → （载荷）relaunch；任一步失败删 staging、现网零触碰（P5）。
// 串行互斥：check/apply/rollback 全程单飞，两通道不同时跑（§5.3 互斥对策）。
import fs from 'node:fs'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import type { UpdateChannel, UpdateStateSnapshot } from '../../shared/contracts'
import type { AppSettings } from '../../shared/types'
import { DEFAULT_FEED_BASE } from './trust'
import { channelRoot, clearPointer, pointerFilePath, readPointer, writePointerAtomic, type HotChannel } from './pointer'
import { compareSemver, sha256File, verifyManifest, type HotManifestPayload, type ManifestGate } from './verifier'
import { resolveHotState, type HotResolution } from './resolve'
import { downloadArtifact, fetchManifest } from './feed'
import { extractZipStore } from './zip'
import { listAgedFiles, stageShellZip, walkRel } from './shell'
import { prepareSwapHelper, spawnShellRollback, spawnSwapHelper } from './shell-swap'

export interface UpdaterDeps {
  getWindow: () => BrowserWindow | null
  /** L1 apply 空闲门控（§7.4：runner.isIdle + automationTick 临界区重查由装配处叠加） */
  isMainIdle: () => boolean
  /** 空闲门控未通过时的阻塞原因诊断清单（用于 UI 展示与日志排障） */
  getBusyReasons?: () => string[]
  /** 指针翻转后的干净重启（§7.2 步 5：relaunch + 走既有 before-quit 停机链） */
  relaunchForUpdate: (version: string) => void
  settings: () => AppSettings
  getUserDataDir: () => string
  /** 壳版本（app.getVersion()；bootstrap 所在 asar 的元数据） */
  getShellVersion: () => string
  /** 应用目录（exe 所在）；null = 不适用壳通道（dev / 非目录式分发） */
  getAppDir: () => string | null
  /**
   * 壳通道专用退出（默认走 relaunchForUpdate 之外的纯 quit）：swap helper 在主进程退出后
   * 完成文件腾挪并负责拉起新壳，主进程此处不得再 relaunch（否则与 helper 双启动竞态）。
   */
  quitForShellUpdate?: () => void
  /** 壳替换执行器（默认调用 ./shell-swap；测试可注入） */
  performShellSwap?: (params: { appDir: string; stagedDir: string; version: string; userDataDir: string }) => void
}

const GC_KEEP_VERSIONS = 3

class StaleUpdateError extends Error {
  constructor(version: string, active: string) {
    super(`拒绝降级：${version} 不高于当前版本 ${active}`)
    this.name = 'StaleUpdateError'
  }
}

type StageOptions = { relaunch?: boolean; loadRenderer?: boolean }
type StageResult = 'applied' | 'staged' | 'noop'
type StagedHotChannel = { version: string; manifest: HotManifestPayload }
type StagedShellState = {
  version: string
  stagedDir: string
  /** 清单文件数；替换前核对 staging 没有缺文件 */
  fileCount: number
  pendingPayload?: StagedHotChannel
  pendingRenderer?: StagedHotChannel
}

/** 壳包落点校验：大小 + sha256 全对才算本地已有完整包（命中则跳过下载直接 staging） */
const hasVerifiedZip = (zipPath: string, artifact: { sha256: string; size: number }): boolean => {
  try {
    return fs.existsSync(zipPath)
      && fs.statSync(zipPath).size === artifact.size
      && sha256File(zipPath) === artifact.sha256
  } catch {
    return false
  }
}

/**
 * 壳下载目录清扫：只保留当前产物的 zip 与 .part（续传源），其余一律清掉——
 * 旧时间戳命名（.download-<ts>，2026-09-22 前的残件，本机曾积到 ~480MB）与换代后的旧产物。
 */
const sweepShellDownloads = (downloadDir: string, keepArtifactName: string): void => {
  const keep = new Set([keepArtifactName, `${keepArtifactName}.part`])
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(downloadDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (keep.has(entry.name)) continue
    if (/\.zip$/.test(entry.name) || /\.zip\.part$/.test(entry.name) || /^\.download-/.test(entry.name)) {
      try {
        fs.rmSync(path.join(downloadDir, entry.name), { force: true })
      } catch { /* 占用：下次再试 */ }
    }
  }
}

/** 版本目录名过滤：排除指针/留证/staging/隔离物 */
const isVersionDir = (name: string) =>
  !name.startsWith('.') && !name.includes('.quarantine-') && !name.startsWith('current.json')

export class HotUpdater {
  private snapshot: UpdateStateSnapshot = { phase: 'idle', channel: null, currentVersion: '' }
  private listeners = new Set<(snapshot: UpdateStateSnapshot) => void>()
  private busy = false
  /** 已下载就绪、因空闲门控挂起的载荷（§5.1 staged 语义；指针尚未翻转） */
  private staged: { version: string } | null = null
  /** 壳通道已 staging 就绪的状态（含随同新壳预先落盘的 L1/L2 待激活版本） */
  private stagedShell: StagedShellState | null = null
  /** 最近一次 check 拿到的各通道 feed 版本（驱动 available 快照与 applyAll 编排） */
  private feedVersions: Partial<Record<UpdateChannel, string>> = {}
  /** 本次重启/热切换刚生效的目标版本，以及随后自动复核的结论 */
  private justAppliedVersion: string | undefined
  private postUpdateStatus: UpdateStateSnapshot['postUpdateStatus']
  private initialCheckTimer: NodeJS.Timeout | undefined
  private checkTimer: NodeJS.Timeout | undefined

  constructor(private deps: UpdaterDeps) {}

  private stagedShellDisplayVersion(): string | undefined {
    if (!this.stagedShell) return undefined
    return this.stagedShell.pendingRenderer?.version ?? this.stagedShell.pendingPayload?.version ?? this.stagedShell.version
  }

  /** 空闲门控未通过时的阻塞原因：缺失/抛错/非字符串一律归一为空清单，不拖垮状态机 */
  private readBusyReasons(): string[] {
    try {
      const raw = this.deps.getBusyReasons?.()
      if (!Array.isArray(raw)) return []
      return raw
        .filter((reason): reason is string => typeof reason === 'string')
        .map((reason) => reason.trim())
        .filter((reason) => reason.length > 0)
    } catch {
      return []
    }
  }

  private hasAnyAvailable(hot = this.currentHotState()): boolean {
    return (['payload', 'renderer', 'shell'] as const).some((ch) => Boolean(this.availableFor(ch, hot)))
  }

  onState(cb: (snapshot: UpdateStateSnapshot) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  getState(): UpdateStateSnapshot {
    return this.computeSnapshot()
  }

  /** 轮询启动检查（§1.2 装配：延迟启动 + 6h 定时；失败静默不打扰） */
  startPeriodicCheck(initialDelayMs: number, intervalMs: number): void {
    const fire = () => {
      this.check().catch(() => {})
    }
    clearTimeout(this.initialCheckTimer)
    clearInterval(this.checkTimer)
    this.initialCheckTimer = setTimeout(() => {
      this.initialCheckTimer = undefined
      fire()
    }, initialDelayMs)
    this.checkTimer = setInterval(fire, intervalMs)
  }

  stop(): void {
    clearTimeout(this.initialCheckTimer)
    this.initialCheckTimer = undefined
    clearInterval(this.checkTimer)
    this.checkTimer = undefined
  }

  async check(): Promise<UpdateStateSnapshot> {
    if (this.busy) return this.getState()
    this.busy = true
    let checkedCount = 0
    try {
      this.emit({ phase: 'checking', channel: null, error: undefined })
      const hot = this.currentHotState()
      // 三通道串行各拉一次定点 manifest（验签失败按该通道无更新处理，不置 failed）
      for (const channel of ['payload', 'renderer', 'shell'] as const) {
        try {
          this.feedVersions[channel] = (await this.verifyFeedManifest(channel, hot)).version
          checkedCount++
        } catch {
          delete this.feedVersions[channel]
          /* 静默：check 失败不打扰（§1.2 启动静默检查语义） */
        }
      }
    } finally {
      // 先释放互斥锁再自动应用，否则 apply 会被 check 自己持有的 busy 门挡回（自锁）
      this.busy = false
    }
    // 测试通道：smoke 用（§6.2 壳演练）；风险面仅限"已验签的 staging 内容被自动应用"
    if (process.env.AGENTDECK_HOT_AUTO_APPLY_SHELL === '1') {
      await this.apply('shell').catch(() => {})
      await this.apply('shell').catch(() => {})
    }
    const hasAvailable = this.hasAnyAvailable()
    if (this.justAppliedVersion && this.postUpdateStatus === 'checking') {
      if (hasAvailable) this.postUpdateStatus = 'has-more'
      else if (checkedCount > 0) this.postUpdateStatus = 'complete'
      else this.postUpdateStatus = 'unverified'
    } else if (this.justAppliedVersion && hasAvailable) {
      // 后续周期检查又发现了新发版本：清掉之前的"已全部完成"标记，避免与新提示冲突
      this.justAppliedVersion = undefined
      this.postUpdateStatus = undefined
    }
    if (this.stagedShell) {
      return this.emit({ phase: 'staged', channel: 'shell', stagedVersion: this.stagedShellDisplayVersion(), error: undefined })
    }
    if (this.staged) {
      return this.emit({ phase: 'staged', channel: 'payload', stagedVersion: this.staged.version, error: undefined })
    }
    return this.emit({ phase: 'idle', channel: null, error: undefined })
  }

  async apply(channel: UpdateChannel): Promise<{ ok: boolean; error?: string }> {
    if (this.busy) return { ok: false, error: '更新操作进行中，请稍候' }
    this.busy = true
    try {
      return await this.applyChannel(channel)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      this.busy = false
    }
  }

  private async applyChannel(channel: UpdateChannel): Promise<{ ok: boolean; error?: string }> {
    if (channel === 'shell') {
      if (this.stagedShell) return this.commitStagedShell()
      await this.stageShell(false)
      return { ok: true }
    }
    await this.stageAndFlip(channel)
    return { ok: true }
  }

  /**
   * 一键更新（UI「开始更新」）：
   * - 若有 L0 壳更新（或已暂存壳）：在旧进程内一次把新壳 + 新壳之上的 L1/L2 增量全部下齐校验好；
   *   空闲态直接触发一次换壳重启即全部到位（不再先跑 L1 重启冲掉 stagedShell，也无需二次确认）；
   *   忙态仅做 staging 暂存，不写活动指针、不重启。
   * - 否则走 L1→L2 顺序应用，全部处理后最多重启一次（L1 有空闲门控，非空闲挂起为 staged）。
   */
  async applyAll(): Promise<{ ok: boolean; error?: string }> {
    if (this.busy) return { ok: false, error: '更新操作进行中，请稍候' }
    this.busy = true
    this.justAppliedVersion = undefined
    this.postUpdateStatus = undefined
    try {
      if (this.stagedShell || this.availableFor('shell')) {
        if (!this.stagedShell) {
          try {
            await this.stageShell(true)
          } catch (error) {
            if (!(error instanceof StaleUpdateError)) {
              return { ok: false, error: error instanceof Error ? error.message : String(error) }
            }
          }
        }
        if (this.stagedShell) {
          if (this.deps.isMainIdle()) return this.commitStagedShell()
          console.info('[HotUpdater] deferring shell update; busy:', this.readBusyReasons())
          this.emit({ phase: 'staged', channel: 'shell', stagedVersion: this.stagedShellDisplayVersion(), error: undefined })
          return { ok: true }
        }
      }

      let applied = 0
      let firstError: string | null = null
      let stagedPayload = false
      let l1Version: string | undefined
      let l2AppliedVersion: string | undefined

      // L1 must be effective before its dependent renderer manifest is checked again.
      if (this.availableFor('payload')) {
        try {
          const result = await this.stageAndFlip('payload', { relaunch: false })
          if (result === 'applied') {
            applied++
            l1Version = this.currentHotState().payload?.version
          } else if (result === 'staged') {
            stagedPayload = true
          }
        } catch (error) {
          if (!(error instanceof StaleUpdateError)) {
            firstError ??= error instanceof Error ? error.message : String(error)
          }
        }
      } else if (this.staged) {
        if (this.deps.isMainIdle()) {
          // 先前忙态已暂存过 L1、随后在空闲时再点「开始更新」（即使离线也能直接提交）
          const stagedVer = this.staged.version
          const userData = this.deps.getUserDataDir()
          const manifestPath = path.join(channelRoot(userData, 'payload'), stagedVer, 'manifest.json')
          const hot = this.currentHotState()
          const verdict = verifyManifest(manifestPath, 'payload', this.currentGates(hot))
          if (verdict.ok && verdict.manifest.version === stagedVer && this.assertUpgrade('payload', stagedVer, hot) === 1) {
            this.flipPointer('payload', stagedVer, verdict.manifest, { relaunch: false })
            applied++
            l1Version = this.currentHotState().payload?.version
          } else {
            this.staged = null
          }
        } else {
          // 仍有未提交的 staged L1：保持暂存并明确诊断，绝不能落入下方 L2 检查
          stagedPayload = true
          console.info('[HotUpdater] deferring staged payload; busy:', this.readBusyReasons())
          this.emit({ phase: 'staged', channel: 'payload', stagedVersion: this.staged.version, error: undefined })
        }
      }

      // A staged L1 is not effective yet; do not stage or load an L2 that needs it.
      if (!stagedPayload) {
        try {
          const l1Applied = l1Version !== undefined
          if (l1Applied || this.availableFor('renderer')) {
            const result = await this.stageAndFlip('renderer', {
              relaunch: false,
              loadRenderer: !l1Applied
            })
            if (result === 'applied') {
              applied++
              if (!l1Applied) l2AppliedVersion = this.currentHotState().rendererVersion
            }
          }
        } catch (error) {
          // A feed can disappear or roll back between check and apply. It must not
          // turn into a downgrade or prevent an already-applied L1 from restarting.
          if (!(error instanceof StaleUpdateError)) {
            firstError ??= error instanceof Error ? error.message : String(error)
          }
        }
      }

      // L1 is the only channel that requires a process restart. Keep it last and
      // invoke it once after both channel decisions are complete.
      if (l1Version) {
        this.deps.relaunchForUpdate(l1Version)
      } else if (l2AppliedVersion) {
        this.justAppliedVersion = l2AppliedVersion
        this.postUpdateStatus = this.hasAnyAvailable() ? 'has-more' : 'complete'
        this.emit({ phase: 'idle', channel: null, error: undefined })
      }
      if (firstError && applied === 0) return { ok: false, error: firstError }
      return { ok: true }
    } finally {
      this.busy = false
    }
  }

  /** feed 上有比本地当前更新的版本则返回该版本号（available 快照与 applyAll 编排共用） */
  private availableFor(channel: UpdateChannel, hot = this.currentHotState()): string | undefined {
    if (channel === 'shell' && !this.deps.getAppDir()) return undefined
    const feed = this.feedVersions[channel]
    if (!feed) return undefined
    const active = channel === 'shell' ? this.deps.getShellVersion() : this.activeVersionFor(channel, hot)
    if (feed === active) return undefined
    // 只把「严格高于当前」当可更新：壳通道版本串与基座不同但内容相同时不诱导 314MB 空下载；
    // 服务端 manifest 被回滚（降级）也不当更新报
    return compareSemver(feed, active) === 1 ? feed : undefined
  }

  private activeVersionFor(channel: 'renderer' | 'payload', hot = this.currentHotState()): string {
    const shellVersion = this.shellVersion()
    if (channel === 'payload') return hot.payload?.version ?? shellVersion
    // 独立 L2 生效时与 L2 比较；否则载荷自带界面随 L1 生效。
    return hot.rendererVersion ?? hot.payload?.version ?? shellVersion
  }

  async rollback(channel: UpdateChannel): Promise<{ ok: boolean; error?: string }> {
    if (this.busy) return { ok: false, error: '更新操作进行中，请稍候' }
    this.busy = true
    try {
      if (channel === 'shell') {
        const appDir = this.deps.getAppDir()
        if (!appDir) return { ok: false, error: '当前运行模式不支持壳回滚（dev / 非目录式分发）' }
        const userData = this.deps.getUserDataDir()
        if (!listAgedFiles(appDir).length) return { ok: false, error: '没有可回退的应用版本' }
        spawnShellRollback(prepareSwapHelper(appDir, userData), appDir, process.pid, userData)
        clearPointer(userData, 'payload', 'superseded')
        clearPointer(userData, 'renderer', 'superseded')
        if (this.deps.quitForShellUpdate) this.deps.quitForShellUpdate()
        else this.deps.relaunchForUpdate('rollback-shell')
        return { ok: true }
      }
      const userData = this.deps.getUserDataDir()
      const root = channelRoot(userData, channel)
      const current = (() => {
        try {
          return readPointer(userData, channel)?.version ?? null
        } catch {
          return null
        }
      })()
      const candidates = fs.existsSync(root)
        ? fs.readdirSync(root, { withFileTypes: true })
            .filter((e) => e.isDirectory() && isVersionDir(e.name) && e.name !== current)
            .map((e) => ({ name: e.name, mtime: fs.statSync(path.join(root, e.name)).mtimeMs }))
            .sort((a, b) => b.mtime - a.mtime)
        : []
      const target = candidates[0]
      if (!target) return { ok: false, error: '没有可回退的历史版本（保留窗口内无其他版本）' }
      const manifestPath = path.join(root, target.name, 'manifest.json')
      const hot = this.currentHotState()
      const verdict = verifyManifest(manifestPath, channel, this.currentGates(hot))
      if (!verdict.ok) return { ok: false, error: `历史版本校验失败：${verdict.reason}` }
      if (channel === 'renderer') this.assertRendererVersion(verdict.manifest, hot)
      if (channel === 'payload' && compareSemver(verdict.manifest.version, this.shellVersion()) !== 1) {
        return { ok: false, error: '历史载荷版本不高于当前壳版本，无法回退' }
      }
      this.flipPointer(channel, target.name, verdict.manifest)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      this.busy = false
    }
  }

  /** relaunch 后载荷入口上报（§7.2 步 11）：记录刚应用版本并进入复核期，通知渲染层 */
  notifyApplied(version: string): void {
    this.staged = null
    this.justAppliedVersion = version
    this.postUpdateStatus = 'checking'
    this.emit({ phase: 'idle', channel: null, error: undefined, stagedVersion: undefined })
  }

  /** 渲染层运行期自愈回退的上报（§4.3 did-fail-load / render-process-gone） */
  notifyRendererFallback(reason: string): void {
    this.emit({ phase: 'idle', channel: 'renderer', error: `渲染层已回退内置：${reason}` })
  }

  hasStagedPayload(): boolean {
    return this.staged !== null
  }

  /** 退出时补应用（§5.1 autoInstallOnAppQuit 语义；调用方挂在 before-quit 链） */
  async applyStagedOnQuit(): Promise<void> {
    if (!this.staged) return
    // 仅空闲时补应用：有任务在跑时退出本来就要停机会话（zcode 侧会看到"已停止"），
    // 再叠一次版本翻转+重启会让中断与换版互相纠缠（实测：重启闪断、双窗口）——
    // 宁可放弃本次挂起，留待下次空闲时用户再点一次「开始更新」
    if (!this.deps.isMainIdle()) {
      this.staged = null
      return
    }
    const version = this.staged.version
    this.staged = null
    const userData = this.deps.getUserDataDir()
    const manifestPath = path.join(channelRoot(userData, 'payload'), version, 'manifest.json')
    const hot = this.currentHotState()
    const verdict = verifyManifest(manifestPath, 'payload', this.currentGates(hot))
    if (!verdict.ok) return
    if (verdict.manifest.version !== version) return
    if (this.assertUpgrade('payload', verdict.manifest.version, hot) !== 1) return
    // flipPointer owns the single relaunch; before-quit continues its existing shutdown.
    this.flipPointer('payload', version, verdict.manifest)
  }

  // ---------- 内部 ----------

  private feedBase(): string {
    const custom = this.deps.settings().updateFeedUrl?.trim()
    return custom || DEFAULT_FEED_BASE
  }

  private currentHotState(): HotResolution {
    const shellVersion = this.shellVersion()
    return resolveHotState(this.deps.getUserDataDir(), shellVersion)
  }

  /** 生效主进程版本（载荷 manifest.version 优先，否则壳版本）——L2 门禁基准（§2.2 规则 6） */
  private currentGates(hot = this.currentHotState()): { mainVersion: string; shellVersion: string } {
    const shellVersion = this.shellVersion()
    return { mainVersion: hot.payload?.version ?? shellVersion, shellVersion }
  }

  private shellVersion(): string {
    return this.deps.getShellVersion()
  }

  private assertRendererVersion(manifest: HotManifestPayload, hot: HotResolution): void {
    const baseline = hot.payload?.version ?? this.shellVersion()
    if (typeof manifest.version !== 'string' || compareSemver(manifest.version, baseline) !== 1) {
      throw new Error('渲染层版本不高于当前主进程自带版本，无需单独应用')
    }
  }

  private assertUpgrade(channel: HotChannel, version: string, hot: HotResolution): number {
    const active = this.activeVersionFor(channel, hot)
    if (typeof version !== 'string') throw new Error('manifest version 必须为版本字符串')
    const order = compareSemver(version, active)
    if (order === null) throw new Error(`manifest version 无法比较：${version}`)
    return order
  }

  private async verifyFeedManifest(channel: UpdateChannel, hot = this.currentHotState()): Promise<HotManifestPayload> {
    const { manifestBytes } = await fetchManifest(this.feedBase(), channel)
    return this.verifyManifestBytes(channel, manifestBytes, this.currentGates(hot))
  }

  private verifyManifestBytes(channel: UpdateChannel, manifestBytes: Buffer, gate: ManifestGate): HotManifestPayload {
    const tmpDir = channel === 'shell' ? path.join(this.deps.getUserDataDir(), 'hot-shell') : channelRoot(this.deps.getUserDataDir(), channel)
    const tmp = path.join(tmpDir, `.latest-${channel}.json`)
    fs.mkdirSync(path.dirname(tmp), { recursive: true })
    fs.writeFileSync(tmp, manifestBytes)
    try {
      const verdict = verifyManifest(tmp, channel, gate)
      if (!verdict.ok) throw new Error(`feed manifest 校验失败：${verdict.reason}`)
      return verdict.manifest
    } finally {
      try {
        fs.unlinkSync(tmp)
      } catch { /* 临时文件清理失败无碍 */ }
    }
  }

  private channelEntryPath(channel: HotChannel, versionDir: string): string {
    return channel === 'payload'
      ? path.join(versionDir, 'out', 'main', 'index.js')
      : path.join(versionDir, 'out', 'renderer', 'index.html')
  }

  /** 检查磁盘上是否已有合法且严格高于 baselineVersion 的活动指针，返回版本号或 null */
  private validExistingPointerAbove(channel: HotChannel, baselineVersion: string, gate: ManifestGate): string | null {
    const userData = this.deps.getUserDataDir()
    try {
      const pointer = readPointer(userData, channel)
      if (!pointer) return null
      const versionDir = path.join(userData, pointer.dir)
      const manifestPath = path.join(versionDir, 'manifest.json')
      if (!fs.existsSync(manifestPath)) return null
      if (sha256File(manifestPath) !== pointer.manifestSha256) return null
      const verdict = verifyManifest(manifestPath, channel, gate)
      if (!verdict.ok) return null
      if (compareSemver(verdict.manifest.version, baselineVersion) !== 1) return null
      if (!fs.existsSync(this.channelEntryPath(channel, versionDir))) return null
      return verdict.manifest.version
    } catch {
      return null
    }
  }

  /** 通用通道下载、验签、解包落盘（只写版本目录，不翻指针） */
  private async installChannelPayload(
    channel: HotChannel,
    payload: HotManifestPayload,
    manifestBytes: Buffer,
    resolveGate: () => { gate: ManifestGate; checkStale?: (manifest: HotManifestPayload) => 'proceed' | 'noop' }
  ): Promise<'installed' | 'noop'> {
    const userData = this.deps.getUserDataDir()
    this.emit({ phase: 'downloading', channel, error: undefined })
    const artifact = payload.artifact
    if (!artifact || !artifact.name || !artifact.sha256) throw new Error('feed manifest 缺 artifact（zip 产物清单）')
    const staging = path.join(channelRoot(userData, channel), `.staging-${Date.now()}`)
    fs.mkdirSync(staging, { recursive: true })
    try {
      const zipPath = path.join(staging, 'artifact.zip')
      await downloadArtifact(this.feedBase(), channel, artifact.name, zipPath, (progress) => {
        this.emit({ phase: 'downloading', channel, progress })
      })
      this.emit({ phase: 'verifying', channel, progress: undefined })
      if (sha256File(zipPath) !== artifact.sha256) throw new Error('下载产物 sha256 与 manifest 不符')
      if (fs.statSync(zipPath).size !== artifact.size) throw new Error('下载产物大小与 manifest 不符')
      const extracted = path.join(staging, 'payload')
      const entries = extractZipStore(zipPath, extracted)
      const byPath = new Map(entries.map((e) => [e.path, e]))
      for (const file of payload.files ?? []) {
        const hit = byPath.get(file.path)
        const target = path.join(extracted, ...file.path.split('/'))
        if (!hit || !fs.existsSync(target)) throw new Error(`载荷缺文件：${file.path}`)
        if (fs.statSync(target).size !== file.size || sha256File(target) !== file.sha256) {
          throw new Error(`文件校验失败：${file.path}`)
        }
      }
      fs.writeFileSync(path.join(extracted, 'manifest.json'), manifestBytes)
      const { gate, checkStale } = resolveGate()
      const verdict = verifyManifest(path.join(extracted, 'manifest.json'), channel, gate)
      if (!verdict.ok) throw new Error(`staging manifest 校验失败：${verdict.reason}`)
      if (checkStale && checkStale(verdict.manifest) === 'noop') {
        fs.rmSync(staging, { recursive: true, force: true })
        return 'noop'
      }
      // rename 成版本目录（同卷原子；目标已存在且通过校验则复用，损坏则替换）
      const targetDir = path.join(channelRoot(userData, channel), payload.version)
      if (fs.existsSync(targetDir)) {
        const existingOk = verifyManifest(path.join(targetDir, 'manifest.json'), channel, gate).ok
          && fs.existsSync(this.channelEntryPath(channel, targetDir))
        if (!existingOk) {
          fs.rmSync(targetDir, { recursive: true, force: true })
          fs.renameSync(extracted, targetDir)
        }
        fs.rmSync(staging, { recursive: true, force: true })
      } else {
        fs.renameSync(extracted, targetDir)
        fs.rmSync(staging, { recursive: true, force: true })
      }
      return 'installed'
    } catch (error) {
      try {
        fs.rmSync(staging, { recursive: true, force: true })
      } catch { /* 清理失败不放大错误 */ }
      throw error
    }
  }

  /** staging 全流程 + 指针翻转（§5.1；下载中断/校验失败/目标已存在各分支均现网零触碰） */
  private async stageAndFlip(channel: HotChannel, options: StageOptions = {}): Promise<StageResult> {
    const hot = this.currentHotState()
    const { manifestBytes } = await fetchManifest(this.feedBase(), channel)
    const payload = this.verifyManifestBytes(channel, manifestBytes, this.currentGates(hot))
    this.feedVersions[channel] = payload.version
    const order = this.assertUpgrade(channel, payload.version, hot)
    if (order < 0) {
      const error = new StaleUpdateError(payload.version, this.activeVersionFor(channel, hot))
      this.emit({ phase: 'idle', channel: null, error: undefined })
      throw error
    }
    if (order === 0) {
      this.emit({ phase: 'idle', channel: null, error: undefined })
      return 'noop'
    }
    try {
      const installed = await this.installChannelPayload(channel, payload, manifestBytes, () => {
        const currentHot = this.currentHotState()
        return {
          gate: this.currentGates(currentHot),
          checkStale: (manifest) => {
            // Downloads can outlive a pointer change; recheck against the latest verified state.
            const currentOrder = this.assertUpgrade(channel, manifest.version, currentHot)
            if (currentOrder < 0) throw new StaleUpdateError(manifest.version, this.activeVersionFor(channel, currentHot))
            return currentOrder === 0 ? 'noop' : 'proceed'
          }
        }
      })
      if (installed === 'noop') {
        this.emit({ phase: 'idle', channel: null, error: undefined })
        return 'noop'
      }
      // L1 空闲门控（§7.2 步 3；staging 已装好，指针翻转推迟到空闲或退出时）
      if (channel === 'payload' && !this.deps.isMainIdle()) {
        this.staged = { version: payload.version }
        console.info('[HotUpdater] deferring payload update; busy:', this.readBusyReasons())
        this.emit({ phase: 'staged', channel, stagedVersion: payload.version })
        return 'staged'
      }
      this.flipPointer(channel, payload.version, payload, options)
      return 'applied'
    } catch (error) {
      this.emit(error instanceof StaleUpdateError
        ? { phase: 'idle', channel: null, error: undefined }
        : { phase: 'failed', channel, error: error instanceof Error ? error.message : String(error) })
      throw error
    }
  }

  /**
   * 随新壳预下载并校验高于新壳的 L1/L2 增量（只落版本目录，不提前写指针，
   * 避免在新壳重启前就让旧壳误读到新版本指针）。
   */
  private async stageChannelForTarget(
    channel: HotChannel,
    baselineVersion: string,
    gate: ManifestGate
  ): Promise<StagedHotChannel | null> {
    let manifestBytes: Buffer
    let payload: HotManifestPayload
    try {
      const fetched = await fetchManifest(this.feedBase(), channel)
      manifestBytes = fetched.manifestBytes
      payload = this.verifyManifestBytes(channel, manifestBytes, gate)
    } catch {
      return null
    }
    this.feedVersions[channel] = payload.version
    if (compareSemver(payload.version, baselineVersion) !== 1) return null
    const existing = this.validExistingPointerAbove(channel, baselineVersion, gate)
    if (existing && compareSemver(existing, payload.version) !== -1) return null
    await this.installChannelPayload(channel, payload, manifestBytes, () => ({ gate }))
    return { version: payload.version, manifest: payload }
  }

  /**
   * 壳通道 staging：下载+验签+解压新壳；includeFollowups=true 时一并把新壳之上的
   * L1/L2 增量预落盘（不写指针），供随后一次重启全部到位。
   */
  private async stageShell(includeFollowups: boolean): Promise<boolean> {
    const appDir = this.deps.getAppDir()
    if (!appDir) throw new Error('当前运行模式不支持壳更新（dev / 非目录式分发）')
    let staged: string | null = null
    try {
      const payload = await this.verifyFeedManifest('shell')
      this.feedVersions.shell = payload.version
      const shellOrder = compareSemver(payload.version, this.deps.getShellVersion())
      if (shellOrder === null) throw new Error(`manifest version 无法比较：${payload.version}`)
      if (shellOrder < 0) throw new StaleUpdateError(payload.version, this.deps.getShellVersion())
      if (!payload.artifact?.name) throw new Error('feed manifest 缺 artifact（壳 zip 清单）')
      if (shellOrder === 0) return false

      const parentDir = path.dirname(appDir)
      try {
        const probe = fs.mkdtempSync(path.join(parentDir, '.agentdeck-write-test-'))
        fs.rmSync(probe, { recursive: true, force: true })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === 'EACCES' || code === 'EPERM') {
          throw new Error(`壳更新暂存失败（应用目录父级无写权限：${parentDir}），请使用便携版或手动覆盖更新`)
        }
        throw error
      }

      this.emit({ phase: 'downloading', channel: 'shell', error: undefined })
      const downloadDir = path.join(this.deps.getUserDataDir(), 'hot-shell')
      fs.mkdirSync(downloadDir, { recursive: true })
      sweepShellDownloads(downloadDir, payload.artifact.name)
      // 产物名定点落盘：.part 跨 apply / 跨重启续传（feed.ts 断点续传语义），完整包命中则免下载
      const zipPath = path.join(downloadDir, payload.artifact.name)
      const haveZip = hasVerifiedZip(zipPath, payload.artifact)
      if (!haveZip) {
        await downloadArtifact(this.feedBase(), 'shell', payload.artifact.name, zipPath, (progress) => {
          this.emit({ phase: 'downloading', channel: 'shell', progress })
        })
      }
      this.emit({ phase: 'verifying', channel: 'shell', progress: undefined })
      if (!hasVerifiedZip(zipPath, payload.artifact)) {
        // 坏的完整包不留：留着会让后续 apply 在同一包上确定性失败（.part 已随 rename 进 dest，无从续传）
        try { fs.unlinkSync(zipPath) } catch { /* 删不掉维持现状 */ }
        throw new Error('壳下载产物 sha256 与 manifest 不符')
      }
      staged = stageShellZip(zipPath, appDir)
      for (const file of payload.files ?? []) {
        // Electron 的 fs-asar 拦截层会把 .asar 后缀路径当归档打开（readFileSync 抛 Invalid package），
        // 无法按字节读回；该条目的完整性已由 zip 整体 sha256 + 解压逐条 CRC 双重覆盖，磁盘级 sha 只对普通文件执行
        if (/\.asar$/i.test(file.path)) continue
        const target = path.join(staged, ...file.path.split('/'))
        if (!fs.existsSync(target) || fs.statSync(target).size !== file.size || sha256File(target) !== file.sha256) {
          throw new Error(`壳文件校验失败：${file.path}`)
        }
      }

      let pendingPayload: StagedHotChannel | undefined
      let pendingRenderer: StagedHotChannel | undefined
      if (includeFollowups) {
        const targetShell = payload.version
        const shellGate: ManifestGate = { mainVersion: targetShell, shellVersion: targetShell }
        pendingPayload = (await this.stageChannelForTarget('payload', targetShell, shellGate)) ?? undefined
        const keptPayload = pendingPayload ? undefined : (this.validExistingPointerAbove('payload', targetShell, shellGate) ?? undefined)
        const effectiveMain = pendingPayload?.version ?? keptPayload ?? targetShell
        const rendererGate: ManifestGate = { mainVersion: effectiveMain, shellVersion: targetShell }
        pendingRenderer = (await this.stageChannelForTarget('renderer', effectiveMain, rendererGate)) ?? undefined
      }

      this.stagedShell = { version: payload.version, stagedDir: staged, fileCount: payload.files?.length ?? 0, pendingPayload, pendingRenderer }
      this.emit({ phase: 'staged', channel: 'shell', stagedVersion: this.stagedShellDisplayVersion(), error: undefined })
      return true
    } catch (error) {
      if (staged) {
        try { fs.rmSync(staged, { recursive: true, force: true }) } catch { /* 清理失败不放大 */ }
      }
      this.emit(error instanceof StaleUpdateError
        ? { phase: 'idle', channel: null, error: undefined }
        : { phase: 'failed', channel: 'shell', error: error instanceof Error ? error.message : String(error) })
      throw error
    }
    // 完整 zip 留在下载目录：staging 失败重试 / 换代清扫前可免下载复用
  }

  /** 提交已 staging 的壳更新：按版本协调 L1/L2 指针（升级不倒退，新热更一次到位），再拉起换壳退出 */
  private commitStagedShell(): { ok: boolean; error?: string } {
    const appDir = this.deps.getAppDir()
    if (!appDir) return { ok: false, error: '当前运行模式不支持壳更新（dev / 非目录式分发）' }
    if (!this.stagedShell) return { ok: false, error: '没有已就绪的壳更新' }
    if (!this.deps.isMainIdle()) {
      const reasons = this.readBusyReasons()
      this.emit({ phase: 'staged', channel: 'shell', stagedVersion: this.stagedShellDisplayVersion(), error: undefined })
      return {
        ok: false,
        error: reasons.length
          ? `有任务在执行，请在空闲后再确认壳更新（${reasons.join('；')}）`
          : '有任务在执行，请在空闲后再确认壳更新'
      }
    }
    const { version, stagedDir, fileCount, pendingPayload, pendingRenderer } = this.stagedShell
    const finalVersion = pendingRenderer?.version ?? pendingPayload?.version ?? version
    this.emit({ phase: 'applying', channel: 'shell', error: undefined })
    const userData = this.deps.getUserDataDir()
    // §5.3：swap helper（分离进程）等本进程退出后替换全部文件并拉起新壳，失败则整体还原。
    // 主进程不再 relaunch，避免双启动竞态；存活期也不动应用目录，才能保证可还原
    if (this.deps.performShellSwap) {
      this.deps.performShellSwap({ appDir, stagedDir, version: finalVersion, userDataDir: userData })
    } else {
      try {
        if (walkRel(stagedDir).length !== fileCount) {
          this.stagedShell = null
          throw new Error('更新文件不完整，请重新下载')
        }
        spawnSwapHelper(prepareSwapHelper(appDir, userData), appDir, stagedDir, process.pid, finalVersion, userData)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.emit({ phase: 'failed', channel: 'shell', error: message })
        return { ok: false, error: message }
      }
    }
    // 协调 L1/L2 指针：有预落盘的更高热更则直接翻过去；已有更高于新壳的热更则保留防倒退；否则清指针由新壳内置接管
    const shellGate: ManifestGate = { mainVersion: version, shellVersion: version }
    let effectiveMain = version
    if (pendingPayload) {
      this.writeChannelPointer('payload', pendingPayload.version, version)
      this.gc('payload', pendingPayload.version)
      effectiveMain = pendingPayload.version
    } else {
      const keptPayload = this.validExistingPointerAbove('payload', version, shellGate)
      if (keptPayload) {
        effectiveMain = keptPayload
      } else {
        clearPointer(userData, 'payload', 'superseded')
      }
    }
    const rendererGate: ManifestGate = { mainVersion: effectiveMain, shellVersion: version }
    if (pendingRenderer) {
      this.writeChannelPointer('renderer', pendingRenderer.version, version)
      this.gc('renderer', pendingRenderer.version)
    } else if (!this.validExistingPointerAbove('renderer', effectiveMain, rendererGate)) {
      clearPointer(userData, 'renderer', 'superseded')
    }
    this.staged = null
    this.stagedShell = null
    if (this.deps.quitForShellUpdate) {
      this.deps.quitForShellUpdate()
    } else {
      this.deps.relaunchForUpdate(finalVersion)
    }
    return { ok: true }
  }

  private writeChannelPointer(channel: HotChannel, version: string, appliedByShell = this.shellVersion()): void {
    const userData = this.deps.getUserDataDir()
    writePointerAtomic(pointerFilePath(userData, channel), {
      schemaVersion: 1,
      channel,
      version,
      dir: `${channel === 'payload' ? 'hot-app' : 'hot-renderer'}/${version}`,
      manifestSha256: sha256File(path.join(channelRoot(userData, channel), version, 'manifest.json')),
      appliedAt: Date.now(),
      appliedByShell
    })
  }

  /** 指针翻转 + 通道专属后动作（renderer=loadFile 新路径； payload=清 L2 指针+relaunch，P6） */
  private flipPointer(channel: HotChannel, version: string, manifest: HotManifestPayload, options: StageOptions = {}): void {
    const userData = this.deps.getUserDataDir()
    this.emit({ phase: 'applying', channel, stagedVersion: undefined })
    this.writeChannelPointer(channel, version)
    if (channel === 'renderer') {
      const indexHtml = path.join(channelRoot(userData, channel), version, 'out', 'renderer', 'index.html')
      if (options.loadRenderer !== false) this.deps.getWindow()?.loadFile(indexHtml)
      this.gc(channel, version)
      if (options.loadRenderer !== false) this.emit({ phase: 'idle', channel: null, error: undefined })
    } else {
      // 全量 > 增量（P6）：载荷自带渲染层接管，重置 L2 指针后干净重启
      this.staged = null
      clearPointer(userData, 'renderer', 'superseded')
      this.gc(channel, version)
      if (options.relaunch !== false) this.deps.relaunchForUpdate(manifest.version)
    }
  }

  /** 版本目录 GC：保留最近 3 版（当前指向版永不回收） */
  private gc(channel: HotChannel, keepVersion: string): void {
    try {
      const root = channelRoot(this.deps.getUserDataDir(), channel)
      if (!fs.existsSync(root)) return
      const dirs = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && isVersionDir(e.name))
        .map((e) => ({ name: e.name, mtime: fs.statSync(path.join(root, e.name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
      for (const dir of dirs.slice(GC_KEEP_VERSIONS)) {
        if (dir.name === keepVersion) continue
        fs.rmSync(path.join(root, dir.name), { recursive: true, force: true })
      }
    } catch { /* GC 失败不影响更新主流程 */ }
  }

  private computeSnapshot(): UpdateStateSnapshot {
    const shellVersion = this.shellVersion()
    const hot = this.currentHotState()
    const activeRendererVersion = hot.rendererVersion
    const available: { renderer?: string; payload?: string; shell?: string } = {}
    for (const channel of ['renderer', 'payload', 'shell'] as const) {
      const v = this.availableFor(channel, hot)
      if (v) available[channel] = v
    }
    // 阻塞原因只在「已暂存待应用且主进程仍忙」时实时透传；空闲/其他阶段一律清空，
    // 保证任务一结束 getState() 立刻不再展示过期阻塞提示。
    let busyReasons: string[] | undefined
    if (this.snapshot.phase === 'staged' && (this.staged !== null || this.stagedShell !== null) && !this.deps.isMainIdle()) {
      const reasons = this.readBusyReasons()
      if (reasons.length) busyReasons = reasons
    }
    return {
      ...this.snapshot,
      currentVersion: hot.payload?.version ?? shellVersion,
      shellVersion,
      activeRendererVersion,
      available,
      busyReasons,
      justAppliedVersion: this.justAppliedVersion,
      postUpdateStatus: this.postUpdateStatus
    }
  }

  private emit(patch: Partial<UpdateStateSnapshot>): UpdateStateSnapshot {
    this.snapshot = { ...this.snapshot, ...patch }
    const next = this.computeSnapshot()
    // 观测通道：env 指定日志文件时逐行追加状态流（smoke/现场排障用；默认零开销）
    const debugLog = process.env.AGENTDECK_HOT_DEBUG_LOG
    if (debugLog) {
      try {
        fs.appendFileSync(debugLog, `${new Date().toISOString()} ${next.phase}${next.channel ? ':' + next.channel : ''}${next.error ? ' !' + next.error : ''}\n`)
      } catch { /* 日志失败不影响主流程 */ }
    }
    for (const listener of this.listeners) listener(next)
    this.deps.getWindow()?.webContents.send('updates:state', next)
    return next
  }
}
