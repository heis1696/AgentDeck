// 工作区通道：派单前「看清目录现在长什么样」的只读探测。
// 权限边界与 dialog:pick-dir / shell:open 同级——目录都来自用户选择或任务绑定，不做任意遍历。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ipcMain, shell } from 'electron'
import { workspaceGitSummary } from '../git'
import {
  isBlockedExternalExec,
  listWorkspaceEntries,
  readWorkspaceFile,
  resolveSafeWorkspaceFile,
  statWorkspaceFile
} from '../workspace-listing'
import { resolveWorkspaceLinks, WORKSPACE_LINK_BATCH } from '../workspace-links'
import {
  deleteWorkspaceMemory,
  ensureWorkspaceMemoryDir,
  listWorkspaceMemories,
  setWorkspaceMemoryPinned,
  upsertWorkspaceMemory
} from '../workspace-memory'
import {
  deleteWorkspaceRule,
  ensureWorkspaceRulesDir,
  listWorkspaceRules,
  setGlobalRuleMuted,
  setWorkspaceRuleEnabled,
  upsertWorkspaceRule
} from '../workspace-rules'
import type {
  DevServerDetection,
  DevServerState,
  IpcResult,
  RuleScope,
  SandboxRegisterInput,
  SandboxRegisterResult,
  WorkspaceEntriesResult,
  WorkspaceFileLink,
  WorkspaceFileRead,
  WorkspaceGitSummary,
  WorkspaceMemoryListResult,
  WorkspaceMemoryMutationResult,
  WorkspaceMemoryUpsertInput,
  WorkspacePreviewMeta,
  WorkspaceRuleUpsertInput,
  WorkspaceRulesListResult,
  WorkspaceRulesMutationResult,
  WorkspaceWatchResult
} from '../../shared/contracts'
import type { IpcContext } from './context'

function badDir(dir: unknown, reason: string): WorkspaceGitSummary {
  return { ok: false, code: 'bad-dir', error: `工作目录不可用：${reason}` }
}

/** 基目录校验（gitSummary / listEntries 共用）：非空字符串、无空字节、不超长、存在且是目录 */
function validBaseDir(dir: unknown): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof dir !== 'string' || !dir.trim()) return { ok: false, reason: '路径为空' }
  const target = dir.trim()
  if (target.includes('\0')) return { ok: false, reason: '路径含空字节' }
  if (target.length > 400) return { ok: false, reason: '路径超长' }
  let stat: fs.Stats
  try {
    stat = fs.statSync(target)
  } catch {
    return { ok: false, reason: '目录不存在或不可访问' }
  }
  if (!stat.isDirectory()) return { ok: false, reason: '不是目录' }
  return { ok: true, value: target }
}

export function registerWorkspaceIpc(
  ctx: Pick<IpcContext, 'sharedDir' | 'previewServer' | 'devServerManager'>
) {
  // 渲染契约：workspace:gitSummary(dir) —— 分支/领先落后/未提交计数（暂存/未暂存/未跟踪）/最近提交。
  //   非仓库 → ok:false code:'not-a-repo'（UI 灰态「非 git 仓库，可正常派单」，不报错）；
  //   目录不存在/不是目录/含空字节/超长 → bad-dir；git 探测失败 → git-failed。一律不 reject。
  ipcMain.handle('workspace:gitSummary', (_e, dir: unknown): Promise<WorkspaceGitSummary> => {
    const base = validBaseDir(dir)
    if (!base.ok) return Promise.resolve(badDir(dir, base.reason))
    return workspaceGitSummary(base.value)
  })

  // 渲染契约：workspace:listEntries(dir, subdir) —— @ 文件引用补全的目录清单。
  //   subdir 必须相对且不越出 base（.. / 绝对路径 / 盘符差异全拒）；重目录名单跳过、上限截断。
  //   失败一律 ok:false 带码，不 reject。
  ipcMain.handle('workspace:listEntries', (_e, dir: unknown, subdir: unknown): WorkspaceEntriesResult => {
    const base = validBaseDir(dir)
    if (!base.ok) return { ok: false, code: 'bad-dir', error: `工作目录不可用：${base.reason}`, entries: [] }
    return listWorkspaceEntries(base.value, typeof subdir === 'string' ? subdir : '')
  })

  // 渲染契约：workspace:readFile(dir, path) —— 文件浏览 tab 的内容通道。
  //   相对路径 + realpath 双向解析防符号链接逃逸；512KB 上限；NUL 嗅探判二进制（ok:true code:'binary'）。
  ipcMain.handle('workspace:readFile', (_e, dir: unknown, file: unknown): WorkspaceFileRead => {
    const base = validBaseDir(dir)
    if (!base.ok) return { ok: false, code: 'bad-dir', error: `工作目录不可用：${base.reason}`, path: String(file ?? '') }
    if (typeof file !== 'string') return { ok: false, code: 'bad-path', error: '文件路径必须是字符串', path: '' }
    return readWorkspaceFile(base.value, file)
  })

  // 渲染契约：workspace:resolveLinks(dir, paths) —— 聊天文件引用先核实再显示成链接。
  //   dir 可以是已删除的托管工作树（退回主仓库）；结果与入参等长，非法项与未命中一律 null，不 reject。
  ipcMain.handle('workspace:resolveLinks', async (_e, dir: unknown, files: unknown, fresh: unknown): Promise<Array<WorkspaceFileLink | null>> => {
    if (!Array.isArray(files)) return []
    const list = files.slice(0, WORKSPACE_LINK_BATCH).map((file) => typeof file === 'string' && file.length <= 1000 ? file : '')
    if (typeof dir !== 'string' || !dir.trim() || dir.includes('\0') || dir.length > 400) return list.map(() => null)
    return resolveWorkspaceLinks(dir.trim(), list, fresh === true)
  })

  ipcMain.handle('workspace:memoryList', (_e, dir: unknown): Promise<WorkspaceMemoryListResult> => {
    const base = validBaseDir(dir)
    if (!base.ok) return Promise.resolve({ ok: false, code: 'bad-dir', error: `工作目录不可用：${base.reason}`, entries: [] })
    return listWorkspaceMemories(ctx.sharedDir, base.value)
  })

  ipcMain.handle('workspace:memoryUpsert', (_e, dir: unknown, input: unknown): Promise<WorkspaceMemoryMutationResult> => {
    const base = validBaseDir(dir)
    if (!base.ok) return Promise.resolve({ ok: false, code: 'bad-dir', error: `工作目录不可用：${base.reason}` })
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return Promise.resolve({ ok: false, code: 'invalid-input', error: '记忆输入参数无效' })
    }
    return upsertWorkspaceMemory(ctx.sharedDir, base.value, input as WorkspaceMemoryUpsertInput, { kind: 'user', label: '用户' })
  })

  ipcMain.handle('workspace:memoryDelete', (_e, dir: unknown, id: unknown): Promise<WorkspaceMemoryMutationResult> => {
    const base = validBaseDir(dir)
    if (!base.ok) return Promise.resolve({ ok: false, code: 'bad-dir', error: `工作目录不可用：${base.reason}` })
    if (typeof id !== 'string') return Promise.resolve({ ok: false, code: 'invalid-input', error: '记忆条目 id 非法' })
    return deleteWorkspaceMemory(ctx.sharedDir, base.value, id, { kind: 'user', label: '用户' })
  })

  ipcMain.handle('workspace:memorySetPinned', (_e, dir: unknown, id: unknown, pinned: unknown): Promise<WorkspaceMemoryMutationResult> => {
    const base = validBaseDir(dir)
    if (!base.ok) return Promise.resolve({ ok: false, code: 'bad-dir', error: `工作目录不可用：${base.reason}` })
    if (typeof id !== 'string' || typeof pinned !== 'boolean') {
      return Promise.resolve({ ok: false, code: 'invalid-input', error: '记忆锁定参数非法' })
    }
    return setWorkspaceMemoryPinned(ctx.sharedDir, base.value, id, pinned)
  })

  ipcMain.handle('workspace:memoryOpenDir', async (_e, dir: unknown): Promise<IpcResult> => {
    const base = validBaseDir(dir)
    if (!base.ok) return { ok: false, error: `工作目录不可用：${base.reason}` }
    const storageDir = await ensureWorkspaceMemoryDir(ctx.sharedDir, base.value)
    if (!storageDir) return { ok: false, error: '无法解析工作区记忆存储目录' }
    const err = await shell.openPath(storageDir)
    return err ? { ok: false, error: err } : { ok: true }
  })

  ipcMain.handle('workspace:rulesList', (_e, dir?: unknown): Promise<WorkspaceRulesListResult> => {
    const trimmed = typeof dir === 'string' ? dir.trim() : ''
    if (!trimmed) return listWorkspaceRules(ctx.sharedDir)
    const base = validBaseDir(trimmed)
    if (!base.ok) {
      return Promise.resolve({
        ok: false,
        code: 'bad-dir',
        error: `工作目录不可用：${base.reason}`,
        globalRules: [],
        workspaceRules: [],
        mutedGlobalIds: []
      })
    }
    return listWorkspaceRules(ctx.sharedDir, base.value)
  })

  ipcMain.handle('workspace:rulesUpsert', (_e, dir: unknown, input: unknown): Promise<WorkspaceRulesMutationResult> => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return Promise.resolve({ ok: false, code: 'invalid-input', error: '规则输入参数无效' })
    }
    const candidate = input as WorkspaceRuleUpsertInput
    if (candidate.scope === 'workspace') {
      const base = validBaseDir(dir)
      if (!base.ok) return Promise.resolve({ ok: false, code: 'bad-dir', error: `工作目录不可用：${base.reason}` })
      return upsertWorkspaceRule(ctx.sharedDir, base.value, candidate)
    }
    return upsertWorkspaceRule(ctx.sharedDir, '', candidate)
  })

  ipcMain.handle('workspace:rulesDelete', (_e, dir: unknown, scope: unknown, id: unknown): Promise<WorkspaceRulesMutationResult> => {
    if (scope !== 'global' && scope !== 'workspace') {
      return Promise.resolve({ ok: false, code: 'invalid-input', error: '规则作用域非法' })
    }
    if (typeof id !== 'string') return Promise.resolve({ ok: false, code: 'invalid-input', error: '规则 ID 非法' })
    if (scope === 'workspace') {
      const base = validBaseDir(dir)
      if (!base.ok) return Promise.resolve({ ok: false, code: 'bad-dir', error: `工作目录不可用：${base.reason}` })
      return deleteWorkspaceRule(ctx.sharedDir, base.value, scope, id)
    }
    return deleteWorkspaceRule(ctx.sharedDir, '', scope, id)
  })

  ipcMain.handle('workspace:rulesSetEnabled', (_e, dir: unknown, scope: unknown, id: unknown, enabled: unknown): Promise<WorkspaceRulesMutationResult> => {
    if (scope !== 'global' && scope !== 'workspace') {
      return Promise.resolve({ ok: false, code: 'invalid-input', error: '规则作用域非法' })
    }
    if (typeof id !== 'string' || typeof enabled !== 'boolean') {
      return Promise.resolve({ ok: false, code: 'invalid-input', error: '规则开关参数非法' })
    }
    if (scope === 'workspace') {
      const base = validBaseDir(dir)
      if (!base.ok) return Promise.resolve({ ok: false, code: 'bad-dir', error: `工作目录不可用：${base.reason}` })
      return setWorkspaceRuleEnabled(ctx.sharedDir, base.value, scope, id, enabled)
    }
    return setWorkspaceRuleEnabled(ctx.sharedDir, '', scope, id, enabled)
  })

  ipcMain.handle('workspace:rulesSetGlobalMuted', (_e, dir: unknown, globalRuleId: unknown, muted: unknown): Promise<{ ok: boolean; error?: string }> => {
    const base = validBaseDir(dir)
    if (!base.ok) return Promise.resolve({ ok: false, error: `工作目录不可用：${base.reason}` })
    if (typeof globalRuleId !== 'string' || typeof muted !== 'boolean') {
      return Promise.resolve({ ok: false, error: '全局规则屏蔽参数非法' })
    }
    return setGlobalRuleMuted(ctx.sharedDir, base.value, globalRuleId, muted)
  })

  ipcMain.handle('workspace:rulesOpenDir', async (_e, dir?: unknown, scope?: unknown): Promise<IpcResult> => {
    const resolvedScope: RuleScope | undefined = scope === 'global' || scope === 'workspace' ? scope : undefined
    let targetDir = ''
    if (resolvedScope !== 'global' && typeof dir === 'string' && dir.trim()) {
      const base = validBaseDir(dir)
      if (!base.ok) return { ok: false, error: `工作目录不可用：${base.reason}` }
      targetDir = base.value
    }
    const storageDir = await ensureWorkspaceRulesDir(ctx.sharedDir, targetDir, resolvedScope)
    if (!storageDir) return { ok: false, error: '无法解析规则存储目录' }
    const err = await shell.openPath(storageDir)
    return err ? { ok: false, error: err } : { ok: true }
  })

  // ── 桌面级全类型文件预览通道 ──────────────────────────────────────────────

  ipcMain.handle('workspace:previewMeta', async (_e, dir: unknown, file: unknown): Promise<WorkspacePreviewMeta> => {
    const base = validBaseDir(dir)
    const fallback = typeof file === 'string' ? file : ''
    const fallbackName = fallback.split(/[\\/]/).pop() || fallback
    if (!base.ok) {
      return { ok: false, code: 'bad-dir', error: `工作目录不可用：${base.reason}`, path: fallback, name: fallbackName, ext: '' }
    }
    if (typeof file !== 'string') {
      return { ok: false, code: 'bad-path', error: '文件路径必须是字符串', path: '', name: '', ext: '' }
    }
    const meta = statWorkspaceFile(base.value, file)
    if (!meta.ok) return meta
    if (ctx.previewServer) {
      try {
        const urls = await ctx.previewServer.urlForFile(base.value, meta.path)
        meta.url = urls.url
        meta.baseUrl = urls.baseUrl
      } catch { /* 本地静态服务不可用时回退 IPC 读取 */ }
    }
    return meta
  })

  ipcMain.handle('workspace:registerSandbox', async (_e, input: unknown): Promise<SandboxRegisterResult> => {
    if (!ctx.previewServer) return { ok: false, error: '本地预览服务不可用' }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, error: '沙箱输入参数无效' }
    }
    const candidate = input as SandboxRegisterInput
    let safeWorkdir: string | undefined
    if (typeof candidate.workdir === 'string' && candidate.workdir.trim()) {
      const checked = validBaseDir(candidate.workdir)
      if (checked.ok) safeWorkdir = checked.value
    }
    return ctx.previewServer.registerSandbox({
      html: candidate.html,
      workdir: safeWorkdir,
      vendor: candidate.vendor
    })
  })

  ipcMain.handle('workspace:revealFile', (_e, dir: unknown, file: unknown): IpcResult => {
    const base = validBaseDir(dir)
    if (!base.ok) return { ok: false, error: `工作目录不可用：${base.reason}` }
    if (typeof file !== 'string') return { ok: false, error: '文件路径必须是字符串' }
    const resolved = resolveSafeWorkspaceFile(base.value, file)
    if (!resolved.ok) return { ok: false, error: resolved.error }
    shell.showItemInFolder(resolved.real)
    return { ok: true }
  })

  ipcMain.handle('workspace:openExternalFile', async (_e, dir: unknown, file: unknown): Promise<IpcResult> => {
    const base = validBaseDir(dir)
    if (!base.ok) return { ok: false, error: `工作目录不可用：${base.reason}` }
    if (typeof file !== 'string') return { ok: false, error: '文件路径必须是字符串' }
    const resolved = resolveSafeWorkspaceFile(base.value, file)
    if (!resolved.ok) return { ok: false, error: resolved.error }
    if (isBlockedExternalExec(resolved.rel)) {
      return { ok: false, error: '安全拦截：不允许直接执行可执行程序或脚本，请使用「在文件夹中定位」' }
    }
    const err = await shell.openPath(resolved.real)
    return err ? { ok: false, error: err } : { ok: true }
  })

  // ── 轻量文件变更监听（预览中文件被 Agent 修改时自动提示/刷新） ───────────
  const MAX_WATCHERS = 32
  const watchers = new Map<string, { close: () => void }>()
  ipcMain.handle('workspace:previewWatch', (event, dir: unknown, file: unknown): WorkspaceWatchResult => {
    const base = validBaseDir(dir)
    if (!base.ok) return { ok: false, error: `工作目录不可用：${base.reason}` }
    if (typeof file !== 'string') return { ok: false, error: '文件路径必须是字符串' }
    const resolved = resolveSafeWorkspaceFile(base.value, file)
    if (!resolved.ok) return { ok: false, error: resolved.error }
    if (watchers.size >= MAX_WATCHERS) {
      const oldestKey = watchers.keys().next().value
      if (oldestKey) {
        watchers.get(oldestKey)?.close()
        watchers.delete(oldestKey)
      }
    }
    const watchId = `pw_${crypto.randomBytes(8).toString('hex')}`
    const targetDir = path.dirname(resolved.real)
    const targetBase = path.basename(resolved.real)
    const sender = event.sender
    let timer: NodeJS.Timeout | undefined
    let missTimer: NodeJS.Timeout | undefined
    let lastMtime = resolved.stat.mtimeMs
    let closed = false
    /** stat 连续失败（原子替换的瞬间文件会短暂消失）：复查后仍不在才判删除，避免误报 */
    let missing = false
    let deletedNotified = false
    let watcher: fs.FSWatcher
    const cleanup = () => {
      if (closed) return
      closed = true
      if (timer) { clearTimeout(timer); timer = undefined }
      if (missTimer) { clearTimeout(missTimer); missTimer = undefined }
      try { watcher?.close() } catch { /* ignore */ }
      // 取消监听时移除 destroyed 钩子，反复打开预览不再累积监听器
      sender.removeListener('destroyed', cleanup)
      watchers.delete(watchId)
    }
    const notifyChange = (mtime: number) => {
      sender.send('workspace:file-changed', {
        watchId,
        workdir: base.value,
        path: resolved.rel,
        mtimeMs: mtime
      })
    }
    /** stat 一次：存在则照常比对 mtime；暂时消失先延迟复查（原子替换瞬间不误报），确认没了才通知 */
    const probe = () => {
      if (closed) return
      try {
        const st = fs.statSync(resolved.real)
        missing = false
        if (deletedNotified || st.mtimeMs !== lastMtime) {
          lastMtime = st.mtimeMs
          deletedNotified = false
          notifyChange(st.mtimeMs)
        }
      } catch {
        if (!missing) {
          missing = true
          missTimer = setTimeout(probe, 500)
          return
        }
        missing = false
        if (!deletedNotified) {
          deletedNotified = true
          // mtime 0 表示文件已被删除；界面照常提示「已变更」，刷新时自然看到不存在
          notifyChange(0)
        }
      }
    }
    try {
      watcher = fs.watch(targetDir, { persistent: false }, (_ev, changedName) => {
        if (closed) return
        if (changedName && (process.platform === 'win32'
          ? String(changedName).toLowerCase() !== targetBase.toLowerCase()
          : String(changedName) !== targetBase)) {
          return
        }
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = undefined
          if (closed || sender.isDestroyed()) { cleanup(); return }
          probe()
        }, 250)
      })
      watcher.on('error', cleanup)
      sender.once('destroyed', cleanup)
      watchers.set(watchId, { close: cleanup })
      return { ok: true, watchId }
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) }
    }
  })

  ipcMain.handle('workspace:previewUnwatch', (_e, watchId: unknown): IpcResult => {
    if (typeof watchId !== 'string' || !watchId) return { ok: true }
    watchers.get(watchId)?.close()
    watchers.delete(watchId)
    return { ok: true }
  })

  // ── 前端工程 Dev Server 受管通道（需用户显式点击确认启动） ───────────────
  ipcMain.handle('workspace:devServerDetect', (_e, dir: unknown): DevServerDetection => {
    const base = validBaseDir(dir)
    if (!base.ok) return { ok: false, hasPackageJson: false, packageManager: 'npm', scripts: [], error: `工作目录不可用：${base.reason}` }
    if (!ctx.devServerManager) return { ok: false, hasPackageJson: false, packageManager: 'npm', scripts: [], error: 'Dev Server 管理器不可用' }
    return ctx.devServerManager.detect(base.value)
  })

  ipcMain.handle('workspace:devServerStatus', (_e, dir: unknown): DevServerState => {
    const base = validBaseDir(dir)
    if (!base.ok) return { workdir: String(dir ?? ''), status: 'idle', logs: [] }
    if (!ctx.devServerManager) return { workdir: base.value, status: 'idle', logs: [] }
    return ctx.devServerManager.status(base.value)
  })

  ipcMain.handle('workspace:devServerStart', async (_e, dir: unknown, script: unknown): Promise<DevServerState> => {
    const base = validBaseDir(dir)
    if (!base.ok) throw new Error(`工作目录不可用：${base.reason}`)
    if (typeof script !== 'string' || !script.trim()) throw new Error('请指定要运行的脚本名称')
    if (!ctx.devServerManager) throw new Error('Dev Server 管理器不可用')
    return ctx.devServerManager.start(base.value, script.trim())
  })

  ipcMain.handle('workspace:devServerStop', async (_e, dir: unknown): Promise<DevServerState> => {
    const base = validBaseDir(dir)
    if (!base.ok) return { workdir: String(dir ?? ''), status: 'idle', logs: [] }
    if (!ctx.devServerManager) return { workdir: base.value, status: 'idle', logs: [] }
    return ctx.devServerManager.stop(base.value)
  })
}
