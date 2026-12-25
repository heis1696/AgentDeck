import { BrowserWindow, dialog, ipcMain, Notification } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { createBillingReconciler } from '../billing'
import { openWebPreview } from '../web-preview'
import { buildAnalytics } from '../analytics'
import { parseAnalyticsRange, parseRuntimeSnapshotOpts, parseRuntimeInstallBackend, parseContent, parseNotification, parseSettingsPatch } from '../ipc-validation'
import { probeRuntimes, installRuntimeBackend, RUNTIME_INSTALL_SPECS } from '../runtime'
import { createRuntimeUpdateService } from '../runtime-updates'
import { zcodeDefaultPaths } from '../backends/zcode-config'
import { drainWorktreePool, inspectWorktrees, listWorktreeMetadata, pruneWorktrees, shouldKeepTaskWorktree, uniquePathsByKey, worktreePathKey } from '../git'
import type { WorktreeInspectKind, WorktreeInspectReport, WorktreePruneOptions } from '../../shared/contracts'
import type { RuntimeSnapshot, Task } from '../../shared/types'
import type { IpcContext } from './context'

function collectWorktreeRepoDirs(ctx: IpcContext): string[] {
  const candidates: Array<string | undefined> = ctx.store.list().map((task) => task.worktree?.repoDir || task.workdir)
  try {
    for (const goal of ctx.goalController?.list?.() ?? []) candidates.push(goal.workdir)
  } catch {}
  try {
    for (const auto of ctx.automationStore?.list?.() ?? []) candidates.push(auto.workdir)
  } catch {}
  return uniquePathsByKey(candidates)
}

function makeWorktreeLease(ctx: IpcContext, repoDir: string, owner: string, merge: boolean) {
  const claim = ctx.store.claimWorktreeCleanup(repoDir, owner, merge)
  if (claim) return { release: () => { try { ctx.store.releaseGitOperation(claim) } catch {} } }
  if (!merge) return undefined
  const rootKey = worktreePathKey(repoDir)
  const rootPrefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`
  const hasRepoTask = ctx.store.list().some((t) => [t.worktree?.repoDir, t.workdir].some((candidate) => {
    if (!candidate) return false
    const key = worktreePathKey(candidate)
    return key === rootKey || key.startsWith(rootPrefix)
  }))
  return hasRepoTask ? undefined : { release: () => {} }
}

export function registerSystemIpc(ctx: IpcContext) {
  ipcMain.handle('sidecar:status', () => {
    const snapshot = ctx.sidecar?.snapshot
    if (!snapshot) return null
    // The renderer needs lifecycle state, never the bearer token.
    const { token: _token, ...publicSnapshot } = snapshot
    return publicSnapshot
  })
  ipcMain.handle('sidecar:sync', async () => {
    if (ctx.sidecar) return ctx.sidecar.sync()
    return { tasks: ctx.store.list(), issues: ctx.issueStore.list(), goals: ctx.goalController.list(), generatedAt: Date.now() }
  })
  ipcMain.handle('sidecar:reconnect', async () => {
    if (!ctx.sidecar) return null
    const snapshot = await ctx.sidecar.reconnect()
    try { await ctx.sidecar.recoverOrphans() } catch {}
    const { token: _token, ...publicSnapshot } = snapshot
    return publicSnapshot
  })
  ipcMain.handle('worktrees:inspect', async (): Promise<WorktreeInspectReport> => {
    const dirs = collectWorktreeRepoDirs(ctx)
    const maxAgeMs = ctx.settings.worktreeMaxAgeDays * 24 * 60 * 60 * 1000
    const tasks = ctx.store.list()
    const countsByKind: Record<WorktreeInspectKind, number> = {
      active: 0, pooled: 0, integrated: 0, retained: 0, corpse: 0, failed: 0, orphan: 0
    }
    const items = []
    for (const repoDir of dirs) {
      const repoItems = await inspectWorktrees(repoDir, tasks, { maxAgeMs, recycleStaleMetadata: true })
      items.push(...repoItems)
    }
    let totalBytes = 0
    let sizeEstimated = false
    for (const item of items) {
      countsByKind[item.kind]++
      totalBytes += item.sizeBytes
      if (item.sizeEstimated) sizeEstimated = true
    }
    return {
      scannedAt: Date.now(),
      repoCount: dirs.length,
      totalCount: items.length,
      totalBytes,
      sizeEstimated,
      countsByKind,
      items
    }
  })
  ipcMain.handle('worktrees:prune', async (_e, rawOptions?: WorktreePruneOptions) => {
    const options: WorktreePruneOptions = rawOptions && typeof rawOptions === 'object' ? rawOptions : {}
    // 手动清扫目录集合与启动清扫同源折叠去重（uniquePathsByKey）：同一仓库的别名写法
    // 只扫一次，不并发重扫同一现场；保留首个写法做真实文件系统调用
    const dirs = collectWorktreeRepoDirs(ctx)
    const maxAgeMs = options.forceNow ? 0 : ctx.settings.worktreeMaxAgeDays * 24 * 60 * 60 * 1000
    const keepOptions = options.includeIntegrated ? { maxIntegratedIdleMs: 0 } : undefined
    const results: Array<{ scanned: number; removed: string[]; retained: Array<{ name: string; reason: string }>; failed: Array<{ name: string; reason: string }> }> = []
    for (const repoDir of dirs) {
      let drainedCount = 0
      const drainedRemoved: string[] = []
      const drainedFailed: Array<{ name: string; reason: string }> = []
      if (options.includePool) {
        const drained = await drainWorktreePool(repoDir)
        for (const p of drained.evicted) {
          drainedCount++
          drainedRemoved.push(path.basename(p))
        }
        for (const p of drained.failed) {
          drainedCount++
          drainedFailed.push({ name: path.basename(p), reason: 'failed to evict pooled worktree' })
        }
      }
      const allTasks = ctx.store.list()
      const report = await pruneWorktrees(repoDir, (owner, worktree) => shouldKeepTaskWorktree(allTasks, repoDir, owner, worktree, keepOptions), {
        maxAgeMs,
        beforeReclaim: (workdir) => ctx.runner.releaseWorktreeSessions(workdir),
        claimWorktree: (owner, merge) => makeWorktreeLease(ctx, repoDir, owner, merge)
      })
      results.push({
        scanned: report.scanned + drainedCount,
        removed: [...drainedRemoved, ...report.removed],
        retained: report.retained,
        failed: [...drainedFailed, ...report.failed]
      })
      // 清扫失败不再静默：owner 任务在册 → 时间线事件（目录名+原因），连续多轮失败可见
      for (const failure of report.failed) ctx.store.noteWorktreeCleanupFailure(repoDir, failure)
      const taskByWtKey = new Map<string, Task>()
      for (const item of allTasks) {
        if (item.worktree) taskByWtKey.set(worktreePathKey(item.worktree.path), item)
      }
      for (const metadata of listWorktreeMetadata(repoDir)) {
        // 任务-元数据配对按别名折叠判定（与 git.ts 路径键同源）：任务登记与 sidecar
        // 落盘写法不同（大小写/盘符别名）时，字面量 === 配不上对，清扫状态同步漏更新
        const task = taskByWtKey.get(worktreePathKey(metadata.path))
        if (task && task.worktree && (metadata.ownerTaskId === task.id || metadata.cleanupStatus !== 'pooled') && task.worktree.cleanupStatus !== metadata.cleanupStatus) {
          ctx.store.update(task.id, { worktree: metadata })
        }
      }
    }
    return {
      scanned: results.reduce((sum, item) => sum + item.scanned, 0),
      removed: results.flatMap((item) => item.removed),
      retained: results.flatMap((item) => item.retained),
      failed: results.flatMap((item) => item.failed)
    }
  })
  let runtimeSnapshotCache: { snapshots: RuntimeSnapshot[]; at: number } | null = null
  let runtimeSnapshotInFlight: Promise<RuntimeSnapshot[]> | null = null
  const RUNTIME_SNAPSHOT_TTL_MS = 15_000
  let runtimeGeneration = 0
  ipcMain.handle('runtime:snapshot', async (_e, input: unknown) => {
    const { force } = parseRuntimeSnapshotOpts(input)
    if (force) { runtimeGeneration++; runtimeSnapshotCache = null; runtimeSnapshotInFlight = null }
    const tasks = ctx.store.list()
    const now = Date.now()
    if (runtimeSnapshotCache && now - runtimeSnapshotCache.at < RUNTIME_SNAPSHOT_TTL_MS) {
      const active = new Map<string, number>()
      for (const task of tasks) if (task.status === 'running') active.set(task.backend, (active.get(task.backend) ?? 0) + 1)
      return runtimeSnapshotCache.snapshots.map((snap) => ({ ...snap, activeTaskCount: active.get(snap.backend) ?? 0 }))
    }
    if (!runtimeSnapshotInFlight) {
      const generation = runtimeGeneration
      const flight = probeRuntimes(ctx.backends.values(), tasks)
        .then((snapshots) => {
          if (generation === runtimeGeneration) runtimeSnapshotCache = { snapshots, at: Date.now() }
          return snapshots
        })
        .finally(() => { if (runtimeSnapshotInFlight === flight) runtimeSnapshotInFlight = null })
      runtimeSnapshotInFlight = flight
    }
    return runtimeSnapshotInFlight
  })
  const runtimeUpdates = createRuntimeUpdateService({ backends: () => ctx.backends.values(), tasks: () => ctx.store.list(), dshPath: () => ctx.settings.dshPath })
  ipcMain.handle('runtime:check-updates', () => runtimeUpdates.checkUpdates())
  ipcMain.handle('runtime:update', async (_e, input: unknown) => {
    const backend = parseRuntimeInstallBackend(input)
    try { return await runtimeUpdates.update(backend) }
    finally { runtimeGeneration++; runtimeSnapshotCache = null; runtimeSnapshotInFlight = null }
  })
  ipcMain.handle('runtime:install-specs', () => Object.values(RUNTIME_INSTALL_SPECS))
  ipcMain.handle('runtime:install', async (_e, input: unknown) => {
    const backend = parseRuntimeInstallBackend(input)
    try { return await installRuntimeBackend(backend, ctx.backends.values(), ctx.store.list()) }
    finally { runtimeGeneration++; runtimeSnapshotCache = null; runtimeSnapshotInFlight = null }
  })
  const reconcileUsage = createBillingReconciler(ctx.store)
  ipcMain.handle('analytics:summary', async (_e, input: unknown) => {
    const range = parseAnalyticsRange(input)
    await reconcileUsage()
    return buildAnalytics(ctx.store.list(), ctx.agents, range.since, range.until)
  })
  ipcMain.handle('settings:get', () => ctx.settings)
  ipcMain.handle('settings:set', (_e, patch: unknown) => {
    const prev = ctx.settings
    const saved = { ...ctx.settings, ...parseSettingsPatch(patch) }
    ctx.setSettings(saved)
    if (saved.concurrency !== prev.concurrency || saved.workerConcurrency !== prev.workerConcurrency) {
      ctx.runner?.pumpScheduler?.()
    }
    BrowserWindow.getAllWindows().forEach((window) => window.webContents.send('settings:updated', saved))
    return saved
  })
  ipcMain.handle('settings:probe', async () => ({ ...(await ctx.zcode.probe()), searched: zcodeDefaultPaths() }))
  ipcMain.handle('dialog:pick-dir', async () => {
    const window = ctx.getWindow()
    if (!window) return ''
    const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] })
    const picked = result.canceled ? '' : result.filePaths[0] ?? ''
    if (picked) await ctx.rememberPickedWorkspace?.(picked)
    return picked
  })
  ipcMain.handle('dialog:pick-file', async () => {
    const window = ctx.getWindow()
    if (!window) return ''
    const result = await dialog.showOpenDialog(window, { properties: ['openFile'] })
    return result.canceled ? '' : result.filePaths[0] ?? ''
  })
  ipcMain.handle('web-preview:open', async (event, url: unknown) => {
    const window = ctx.getWindow()
    if (!window || window.isDestroyed() || event.sender !== window.webContents) throw new Error('主窗口不可用')
    await openWebPreview(window, url)
  })
  ipcMain.handle('shell:open', async (_e, target: unknown) => {
    const value = parseContent(target, 'target')
    const { shell } = await import('electron')
    if (/^https?:\/\//i.test(value)) return shell.openExternal(value)
    if (fs.existsSync(value)) return shell.openPath(value)
    throw new Error('不允许的目标')
  })
  ipcMain.on('notify', (_e, value: unknown) => {
    const { title, body } = parseNotification(value)
    if (Notification.isSupported()) new Notification({ title, body }).show()
  })
}
