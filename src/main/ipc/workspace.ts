// 工作区通道：派单前「看清目录现在长什么样」的只读探测。
// 权限边界与 dialog:pick-dir / shell:open 同级——目录都来自用户选择或任务绑定，不做任意遍历。
import fs from 'node:fs'
import { ipcMain, shell } from 'electron'
import { workspaceGitSummary } from '../git'
import { listWorkspaceEntries, readWorkspaceFile } from '../workspace-listing'
import {
  deleteWorkspaceMemory,
  ensureWorkspaceMemoryDir,
  listWorkspaceMemories,
  setWorkspaceMemoryPinned,
  upsertWorkspaceMemory
} from '../workspace-memory'
import type { IpcResult, WorkspaceEntriesResult, WorkspaceFileRead, WorkspaceGitSummary, WorkspaceMemoryListResult, WorkspaceMemoryMutationResult, WorkspaceMemoryUpsertInput } from '../../shared/contracts'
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

export function registerWorkspaceIpc(ctx: Pick<IpcContext, 'sharedDir'>) {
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
}
