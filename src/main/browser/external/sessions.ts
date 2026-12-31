// 无痕会话生命周期：建目录 → 启动 → 等退出 → 核对残留进程 → 删目录 → 确认。
// error 只写固定中文文案，不带系统错误原文，避免泄露路径和代理地址。
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { FingerprintEnvironment, ExternalProxy, ExternalSession } from '../../../shared/browser/external'
import {
  countFiles, inspectRoot, killProcess, listSessionDirs, querySessionProcesses, removeSessionDir, sleep, type SessionProcess
} from './cleanup'
import type { ResolvedEngine } from './engines'
import { buildLaunchArgs, initialPreferences } from './launch'

export interface ExternalSessionManagerOptions {
  /** 会话专用根目录，每个会话占用 <rootDir>/<uuid> */
  rootDir: string
  onChange: () => void
  /** 返回 true 的目录不清扫：指纹环境保留的数据 */
  retain?: (id: string) => boolean
}

export interface ExternalSessionManager {
  list(): ExternalSession[]
  recovery(): { removed: number; remaining: number } | undefined
  /** 传入 environment 时使用固定目录 <rootDir>/<environment.id>，并按 keepData 决定关闭后是否删除 */
  launch(engine: ResolvedEngine, proxy: ExternalProxy, environment?: FingerprintEnvironment): Promise<ExternalSession>
  /** 正在打开、使用或收尾 */
  isActive(id: string): boolean
  /** 删除指纹环境的数据目录；仍在使用或无法确认时抛错，不会部分删除后当作成功 */
  purge(id: string): Promise<void>
  close(id: string): Promise<void>
  retryCleanup(id: string): Promise<void>
  /** 清扫上次异常退出的遗留；仍在使用的目录跳过并稍后重试 */
  sweep(): Promise<void>
  /** 应用退出：限时关闭全部会话并清理 */
  dispose(): Promise<void>
}

const TIMINGS = {
  /** 存活超过该时长视为启动成功 */
  startupMs: 1500,
  /** 超过该时长仍没有使用会话目录，视为目录被改掉 */
  profileMs: 10_000,
  /** 退出码 0 也算启动失败的时限：窗口还来不及出现，不可能是用户关的 */
  quickExitMs: 500,
  /** 非 0 退出码算启动失败的时限 */
  crashExitMs: 5000,
  graceMs: 5000,
  disposeGraceMs: 1500,
  forceMs: 3000,
  /** 主进程退出后，等子进程自行退出的时长，超过则按进程号结束 */
  residualMs: 5000,
  pollMs: 300,
  removeMs: 10_000,
  disposeMs: 7500,
  /** 比这更新的目录可能属于另一个刚启动的实例，清扫时跳过 */
  youngMs: 60_000,
  sweepMs: 30_000,
  sweepMaxMs: 300_000
}

const KEEP_ENDED = 20

/** 测试注入点；产品代码只走 createExternalSessionManager */
export interface SessionManagerDeps {
  timings: Partial<typeof TIMINGS>
  buildArgs: typeof buildLaunchArgs
  query: () => Promise<SessionProcess[] | null>
  kill: typeof killProcess
  remove: typeof removeSessionDir
  /** 浏览器是否真的在用本次会话目录 */
  usesProfile: (profileDir: string) => boolean
}

interface SessionRecord {
  session: ExternalSession
  environment?: FingerprintEnvironment
  child?: ChildProcess
  /** 当前浏览器主进程；退出后清空，避免误伤复用的进程号 */
  pid?: number
  closeRequested: boolean
  launchFailed?: string
  terminating?: Promise<void>
  /** 让 launch() 返回：已确认启动，或浏览器换进程后仍在运行 */
  ready?: () => void
  /** 从启动或重试开始，到进入终态为止 */
  done: Promise<void>
}

const isEnded = (record: SessionRecord): boolean => ['closed', 'clean', 'failed', 'residue'].includes(record.session.state)

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function createExternalSessionManager(options: ExternalSessionManagerOptions): ExternalSessionManager {
  return createSessionManager(options)
}

export function createSessionManager(
  { rootDir, onChange, retain }: ExternalSessionManagerOptions,
  deps: Partial<SessionManagerDeps> = {}
): ExternalSessionManager {
  const t = { ...TIMINGS, ...deps.timings }
  const buildArgs = deps.buildArgs ?? buildLaunchArgs
  const kill = deps.kill ?? killProcess
  const remove = deps.remove ?? removeSessionDir
  const runQuery = deps.query ?? querySessionProcesses
  // Chromium 启动后会在数据目录里持有 lockfile；没有则说明目录被别处的设置改掉了
  const usesProfile = deps.usesProfile ?? ((profileDir) => fs.existsSync(path.join(profileDir, 'lockfile')))

  /** 新的在前 */
  let records: SessionRecord[] = []
  let recovered: { removed: number; remaining: number } | undefined
  let disposing: Promise<void> | undefined
  const purging = new Set<string>()
  let sweeping: Promise<void> | undefined
  let sweepTimer: NodeJS.Timeout | undefined
  let sweepDelay = t.sweepMs

  let activeQuery: Promise<unknown> | undefined
  let nextQuery: Promise<SessionProcess[] | null> | undefined
  /** 合并并发查询，但只加入尚未开始的那次，保证结果晚于调用时刻 */
  const query = (): Promise<SessionProcess[] | null> => {
    nextQuery ??= (async () => {
      await activeQuery
      const started = runQuery().catch(() => null)
      activeQuery = started
      nextQuery = undefined
      return started
    })()
    return nextQuery
  }

  const update = (record: SessionRecord, patch: Partial<ExternalSession>): void => {
    Object.assign(record.session, patch)
    onChange()
  }

  const finish = (record: SessionRecord, patch: Partial<ExternalSession>): void => {
    update(record, { endedAt: Date.now(), leftoverFiles: undefined, error: undefined, ...patch })
    // residue 不裁剪，否则用户无法再重试
    let kept = 0
    records = records.filter((item) => !['clean', 'failed'].includes(item.session.state) || ++kept <= KEEP_ENDED)
  }

  const finishResidue = async (record: SessionRecord, error: string): Promise<void> => {
    const leftoverFiles = await countFiles(path.join(rootDir, record.session.id))
    finish(record, { state: 'residue', leftoverFiles, error })
  }

  const removeDir = async (record: SessionRecord): Promise<void> => {
    if (record.environment?.keepData) {
      return finish(record, record.launchFailed ? { state: 'failed', error: record.launchFailed } : { state: 'closed' })
    }
    if (!await remove(rootDir, record.session.id, t.removeMs).catch(() => false)) {
      return finishResidue(record, '部分文件仍被占用，未能全部清除，请稍后重试')
    }
    finish(record, record.launchFailed ? { state: 'failed', error: record.launchFailed } : { state: 'clean' })
  }

  /** 等到没有残留进程。返回仍在运行的主进程号表示浏览器换了进程继续跑（如 Edge 自行重启） */
  const settleProcesses = async (record: SessionRecord, recheck: boolean): Promise<'clear' | 'busy' | 'unknown' | number> => {
    const started = Date.now()
    let failures = 0
    for (;;) {
      const all = await query()
      const elapsed = Date.now() - started
      if (!all) {
        if (++failures >= 3) return 'unknown'
      } else {
        const own = all.filter((item) => item.sessionId === record.session.id)
        if (!own.length) {
          if (!recheck) return 'clear'
          recheck = false
          await sleep(1000)
          continue
        }
        const main = own.find((item) => item.kind === 'main')
        if (main && !record.closeRequested) return main.pid
        if (elapsed > t.residualMs * 2) return 'busy'
        if (main || elapsed > t.residualMs) {
          for (const item of own) if (item.kind !== 'other') await kill(item.pid, true)
        }
      }
      await sleep(t.pollMs)
    }
  }

  /** 主进程退出后的统一收尾；浏览器换进程时继续守候 */
  const settleAndRemove = async (record: SessionRecord, recheck: boolean): Promise<void> => {
    for (;;) {
      const result = await settleProcesses(record, recheck)
      if (result === 'clear') {
        update(record, { state: 'cleaning' })
        return removeDir(record)
      }
      if (result === 'busy') return finishResidue(record, record.environment?.keepData ? '浏览器还没有完全退出，请稍后重试' : '仍有程序在使用本次会话，暂未清除，请稍后重试')
      if (result === 'unknown') return finishResidue(record, record.environment?.keepData ? '无法确认浏览器是否已完全退出，请稍后重试' : '无法确认浏览器是否已完全退出，暂未清除，请稍后重试')
      record.launchFailed = undefined
      record.pid = result
      update(record, { state: 'running', endedAt: undefined, leftoverFiles: undefined, error: undefined })
      record.ready?.()
      for (let ticks = 1; isAlive(result); ticks++) {
        await sleep(record.closeRequested ? 100 : 1000)
        // 进程号可能被复用，定期用命令行复核
        if (ticks % 30 === 0) {
          const all = await query()
          if (all && !all.some((item) => item.pid === result && item.sessionId === record.session.id)) break
        }
      }
      record.pid = undefined
      recheck = false
    }
  }

  const start = async (record: SessionRecord, engine: ResolvedEngine, proxy: ExternalProxy): Promise<void> => {
    const { environment } = record
    const sessionDir = path.join(rootDir, record.session.id)
    const profileDir = path.join(sessionDir, 'profile')
    try {
      // 目录名固定，清扫可能正在处理上次的遗留；记录已登记，之后的清扫会跳过它
      if (environment) await sweeping
      await fs.promises.mkdir(rootDir, { recursive: true })
      // 此时尚未创建任何内容，直接记失败
      if (await inspectRoot(rootDir) !== 'ok') return finish(record, { state: 'failed', error: '会话根目录异常，已拒绝启动' })
      if (environment && !environment.keepData && await inspectRoot(sessionDir) !== 'missing') {
        // 上次异常退出留下的数据不能带进这一次
        const processes = await query()
        if (!processes || processes.some((item) => item.sessionId === record.session.id)
          || !await remove(rootDir, record.session.id, t.removeMs).catch(() => false)) {
          return finishResidue(record, '上次的数据还没有清完，请稍后重试')
        }
      }
      await fs.promises.mkdir(path.join(profileDir, 'Default'), { recursive: true })
      if (environment && await inspectRoot(sessionDir) !== 'ok') return finish(record, { state: 'failed', error: '环境数据目录异常，已拒绝启动' })
      // 保留数据的环境只在第一次写入，之后以浏览器自己的设置为准
      await fs.promises.writeFile(path.join(profileDir, 'Default', 'Preferences'), initialPreferences(), { flag: environment?.keepData ? 'wx' : 'w' })
        .catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
    } catch {
      record.launchFailed = '无法创建会话目录，请检查磁盘空间和权限'
      return removeDir(record)
    }
    // 从这里到 spawn 之间没有 await，关闭或退出请求不会漏掉
    if (record.closeRequested) return removeDir(record)

    const startedAt = Date.now()
    const code = await new Promise<number | null | 'error'>((resolve) => {
      try {
        const child = spawn(engine.exePath, buildArgs(engine.id, profileDir, proxy, environment), {
          cwd: path.dirname(engine.exePath), stdio: 'ignore', shell: false
        })
        record.child = child
        record.pid = child.pid
        let timer: NodeJS.Timeout
        const confirm = (): void => {
          if (!record.closeRequested) {
            if (usesProfile(profileDir)) update(record, { state: 'running' })
            else if (Date.now() - startedAt < t.profileMs) {
              timer = setTimeout(confirm, 200)
              return
            } else {
              record.launchFailed = '浏览器没有使用本次会话目录，无法保证清除，已关闭'
              void closeRecord(record).catch(() => {})
            }
          }
          record.ready?.()
        }
        timer = setTimeout(confirm, t.startupMs)
        child.once('exit', (exitCode) => { clearTimeout(timer); resolve(exitCode) })
        child.on('error', () => {
          // 已启动的进程也可能因 kill 失败触发 error，此时继续等 exit
          if (child.pid === undefined) { clearTimeout(timer); resolve('error') }
        })
      } catch {
        resolve('error')
      }
    })
    record.pid = undefined
    if (code === 'error') {
      record.launchFailed = '浏览器启动失败，请确认它已正确安装'
      return removeDir(record)
    }
    const lived = Date.now() - startedAt
    if (!record.closeRequested && lived < (code === 0 ? t.quickExitMs : t.crashExitMs)) {
      record.launchFailed = '浏览器启动后立即退出，没有打开窗口'
    }
    update(record, { state: 'cleaning' })
    // 刚启动就正常退出，可能是浏览器正在换进程重启，多核对一次
    return settleAndRemove(record, code === 0 && !record.closeRequested && lived < t.crashExitMs)
  }

  const guard = (record: SessionRecord, work: Promise<void>): Promise<void> =>
    work.catch(() => finishResidue(record, '清除过程出现异常，请稍后重试'))

  /** 先温和关闭，限时未退再结束进程树 */
  const terminate = async (record: SessionRecord): Promise<void> => {
    const pid = record.pid
    if (pid === undefined) return
    const exited = (): boolean => record.pid !== pid
    const started = Date.now()
    let delivered = false
    let lastTry = 0
    while (!exited() && Date.now() - started < (disposing ? t.disposeGraceMs : t.graceMs)) {
      // 窗口尚未出现时会送达失败，需要补发；送达后不重复，以免干扰浏览器自己的确认框
      if (!delivered && Date.now() - lastTry >= 500) {
        lastTry = Date.now()
        void kill(pid, false).then((ok) => { delivered ||= ok })
      }
      await sleep(50)
    }
    if (exited()) return
    await kill(pid, true)
    if (!exited() && record.child?.pid === pid) record.child.kill('SIGKILL')
    const deadline = Date.now() + t.forceMs
    while (!exited() && Date.now() < deadline) await sleep(50)
    if (exited()) return
    record.closeRequested = false
    update(record, { state: 'running' })
    throw new Error('浏览器没有响应，请手动关闭窗口')
  }

  const closeRecord = async (record: SessionRecord): Promise<void> => {
    if (isEnded(record)) return
    record.closeRequested = true
    if (record.session.state !== 'cleaning') update(record, { state: 'cleaning' })
    record.terminating ??= terminate(record).finally(() => { record.terminating = undefined })
    await record.terminating
    await record.done
  }

  const find = (id: string): SessionRecord => {
    const record = records.find((item) => item.session.id === id)
    if (!record) throw new Error('找不到这个无痕会话')
    return record
  }

  const scheduleSweep = (): void => {
    clearTimeout(sweepTimer)
    if (disposing) return
    sweepTimer = setTimeout(() => { void runSweep() }, sweepDelay)
    sweepTimer.unref()
    sweepDelay = Math.min(sweepDelay * 2, t.sweepMaxMs)
  }

  const sweepOnce = async (): Promise<void> => {
    const root = await inspectRoot(rootDir)
    if (root !== 'ok') return
    const known = (id: string): boolean =>
      records.some((item) => item.session.id === id.toLowerCase()) || purging.has(id.toLowerCase()) || !!retain?.(id.toLowerCase())
    const candidates: string[] = []
    let young = 0
    for (const id of await listSessionDirs(rootDir)) {
      if (known(id)) continue
      const stat = await fs.promises.lstat(path.join(rootDir, id)).catch(() => null)
      if (!stat) continue
      // 取绝对值：系统时间回拨后，「未来」的目录不会被永远跳过
      if (Math.abs(Date.now() - Math.max(stat.birthtimeMs, stat.mtimeMs)) < t.youngMs) young++
      else candidates.push(id)
    }
    let removed = 0
    if (candidates.length) {
      const processes = await query()
      for (const id of candidates) {
        if (disposing) break
        if (!processes || known(id) || processes.some((item) => item.sessionId === id.toLowerCase())) continue
        if (await remove(rootDir, id, 2000).catch(() => false)) removed++
      }
    }
    const remaining = candidates.length - removed
    const total = (recovered?.removed ?? 0) + removed
    const next = total || remaining ? { removed: total, remaining } : undefined
    if (next?.removed !== recovered?.removed || next?.remaining !== recovered?.remaining) {
      recovered = next
      if (!disposing) onChange()
    }
    if (remaining || young) scheduleSweep()
  }

  const runSweep = (): Promise<void> => {
    if (disposing) return Promise.resolve()
    clearTimeout(sweepTimer)
    sweeping ??= sweepOnce().catch(() => scheduleSweep()).finally(() => { sweeping = undefined })
    return sweeping
  }

  return {
    list: () => records.map((item) => ({ ...item.session })),
    recovery: () => recovered && { ...recovered },

    async launch(engine, proxy, environment) {
      if (disposing) throw new Error('AgentDeck 正在退出')
      if (environment) {
        const { id } = environment
        if (purging.has(id)) throw new Error('正在清除这个环境的数据，请稍候')
        const previous = records.find((item) => item.session.id === id)
        if (previous && !isEnded(previous)) throw new Error('这个环境已经打开')
        if (previous?.session.state === 'residue') throw new Error('上次关闭还没有收尾，请先点「重试」')
        records = records.filter((item) => item !== previous)
      }
      const record: SessionRecord = {
        session: {
          id: environment?.id ?? randomUUID(), engineId: engine.id, engineName: engine.name, engineVersion: engine.version,
          proxyMode: proxy.mode, state: 'starting', startedAt: Date.now()
        },
        environment,
        closeRequested: false,
        done: Promise.resolve()
      }
      records.unshift(record)
      onChange()
      await new Promise<void>((ready) => {
        record.ready = ready
        record.done = guard(record, start(record, engine, proxy))
        void record.done.then(ready)
      })
      return { ...record.session }
    },

    isActive: (id) => purging.has(id) || records.some((item) => item.session.id === id && !isEnded(item)),

    async purge(id) {
      if (disposing) throw new Error('AgentDeck 正在退出')
      if (purging.has(id)) throw new Error('正在清除这个环境的数据，请稍候')
      if (records.some((item) => item.session.id === id && !isEnded(item))) throw new Error('请先关闭这个环境的窗口')
      purging.add(id)
      try {
        await sweeping
        const root = await inspectRoot(rootDir)
        if (root === 'unsafe') throw new Error('环境数据目录异常，已拒绝清除')
        if (root === 'ok' && await inspectRoot(path.join(rootDir, id)) !== 'missing') {
          const processes = await query()
          if (!processes || processes.some((item) => item.sessionId === id)) throw new Error('无法确认浏览器是否已完全退出，请稍后重试')
          if (!await remove(rootDir, id, t.removeMs).catch(() => false)) throw new Error('部分文件仍被占用，没能全部清除，请稍后重试')
        }
        records = records.filter((item) => item.session.id !== id)
      } finally {
        purging.delete(id)
        onChange()
      }
    },

    async close(id) { await closeRecord(find(id)) },

    async retryCleanup(id) {
      const record = find(id)
      if (disposing) throw new Error('AgentDeck 正在退出')
      if (purging.has(id)) throw new Error('正在清除这个环境的数据，请稍候')
      if (record.session.state === 'residue') {
        // 重试时不强关仍在使用的窗口：若主进程还在，会话恢复为运行中
        record.closeRequested = false
        update(record, { state: 'cleaning' })
        record.done = guard(record, settleAndRemove(record, false))
      } else if (record.session.state !== 'cleaning') return
      // 浏览器仍在运行时 done 要等用户关窗才结束，不能让调用方一直等
      while (record.session.state === 'cleaning') await Promise.race([record.done, sleep(100)])
    },

    sweep() {
      sweepDelay = t.sweepMs
      return runSweep()
    },

    dispose() {
      if (disposing) return disposing
      let resolveDisposing!: () => void
      disposing = new Promise((resolve) => { resolveDisposing = resolve })
      clearTimeout(sweepTimer)
      const timer = setTimeout(resolveDisposing, t.disposeMs)
      void Promise.allSettled([...records.map(closeRecord), sweeping]).then(() => {
        clearTimeout(timer)
        resolveDisposing()
      })
      return disposing
    }
  }
}
