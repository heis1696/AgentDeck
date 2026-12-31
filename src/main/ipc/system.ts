import * as electron from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { createBillingReconciler } from '../billing'
import { openWebPreview } from '../web-preview'
import { showOpenDialog } from '../file-dialog'
import { buildAnalytics } from '../analytics'
import { parseAnalyticsRange, parseRuntimeSnapshotOpts, parseRuntimeInstallBackend, parseContent, parseId, parseNotification, parseSettingsPatch } from '../ipc-validation'
import { probeRuntimes, installRuntimeBackend, RUNTIME_INSTALL_SPECS } from '../runtime'
import { createRuntimeUpdateService } from '../runtime-updates'
import { zcodeDefaultPaths } from '../backends/zcode-config'
import { drainWorktreePool, inspectWorktrees, pruneWorktrees, uniquePathsByKey } from '../git'
import { cleanRepoWorktrees } from '../worktree-maintenance'
import type { WorktreeInspectKind, WorktreeInspectReport, WorktreePruneOptions } from '../../shared/contracts'
import type { RuntimeSnapshot } from '../../shared/types'
import type { IpcContext } from './context'

const { BrowserWindow, ipcMain, Notification } = electron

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
      const report = await cleanRepoWorktrees(
        { store: ctx.store, releaseWorktreeSessions: (workdir) => ctx.runner.releaseWorktreeSessions(workdir) },
        repoDir, pruneWorktrees, { keep: keepOptions, maxAgeMs }
      )
      results.push({
        scanned: report.scanned + drainedCount,
        removed: [...drainedRemoved, ...report.removed],
        retained: report.retained,
        failed: [...drainedFailed, ...report.failed]
      })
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
  const reconcileUsage = createBillingReconciler(ctx.store, undefined, ctx.userDataDir ?? electron.app?.getPath?.('userData'))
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
    const result = await showOpenDialog(window, { properties: ['openDirectory'] })
    const picked = result.canceled ? '' : result.filePaths[0] ?? ''
    if (picked) await ctx.rememberPickedWorkspace?.(picked)
    return picked
  })
  ipcMain.handle('dialog:pick-file', async () => {
    const window = ctx.getWindow()
    if (!window) return ''
    const result = await showOpenDialog(window, { properties: ['openFile'] })
    return result.canceled ? '' : result.filePaths[0] ?? ''
  })
  ipcMain.handle('web-preview:open', async (event, url: unknown, rawRootId?: unknown) => {
    const window = ctx.getWindow()
    const frame = event.senderFrame
    if (!window || window.isDestroyed() || event.sender !== window.webContents || !frame || frame !== event.sender.mainFrame) {
      throw new Error('主窗口不可用')
    }
    const rootId = rawRootId === undefined ? undefined : parseId(rawRootId, 'rootId')
    if (rootId !== undefined && !ctx.store.get(rootId)) throw new Error('任务不存在')
    await openWebPreview(window, url, rootId === undefined ? undefined : {
      rootId,
      isValid: () => ctx.getWindow() === window && !window.isDestroyed() && window.webContents.mainFrame === frame
        && !!ctx.store.get(rootId)
    })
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
