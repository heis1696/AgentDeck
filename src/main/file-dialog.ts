// 系统文件对话框：记住上次用的目录。
// Electron 43 起不传 defaultPath 时固定打开「下载」目录，系统不再记忆上次位置，由这里补上。
import { app, dialog, type BrowserWindow, type OpenDialogOptions, type SaveDialogOptions } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

let lastDir: string | undefined

const stateFile = (): string => path.join(app.getPath('userData'), 'file-dialog.json')

function rememberedDir(): string | undefined {
  try {
    lastDir ??= (JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as { dir?: string }).dir
    return lastDir && fs.statSync(lastDir).isDirectory() ? lastDir : undefined
  } catch {
    return undefined
  }
}

function remember(picked: string | undefined): void {
  if (!picked) return
  const dir = path.dirname(picked)
  if (dir === lastDir) return
  lastDir = dir
  try { fs.writeFileSync(stateFile(), JSON.stringify({ dir })) } catch { /* 只影响下次的起始目录 */ }
}

export async function showOpenDialog(window: BrowserWindow | null, options: OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> {
  const next = { defaultPath: rememberedDir(), ...options }
  const result = window ? await dialog.showOpenDialog(window, next) : await dialog.showOpenDialog(next)
  if (!result.canceled) remember(result.filePaths?.[0])
  return result
}

/** defaultPath 只给文件名时放到上次的目录下 */
export async function showSaveDialog(window: BrowserWindow | null, options: SaveDialogOptions): Promise<Electron.SaveDialogReturnValue> {
  const dir = rememberedDir()
  const name = options.defaultPath
  const next = dir && name && path.basename(name) === name ? { ...options, defaultPath: path.join(dir, name) } : options
  const result = window ? await dialog.showSaveDialog(window, next) : await dialog.showSaveDialog(next)
  if (!result.canceled) remember(result.filePath)
  return result
}
