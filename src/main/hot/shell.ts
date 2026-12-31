// L0 壳自替换（设计 docs/INSTALLER-FREE-HOT-UPDATE.md §5，Chromium 同款 rename dance）。
// 实测修正：完整 Electron 应用有多个子进程持有 exe/dll/asar，**目录级改名不可行**；
// 改用文件级替换（执行见 shell-swap.ts）：主进程退出后逐个替换，原文件改名 .old-<ts> 留作回滚源。
// OS 语义依据 E3：Windows 运行中 exe 可改名不可删除——清理必然延后到下次启动。
import fs from 'node:fs'
import path from 'node:path'
import { extractZipStore } from './zip'

export function walkRel(dir: string, base = dir, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walkRel(p, base, out)
    else if (e.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'))
  }
  return out
}

export interface ShellDirs {
  /** 应用目录（exe 所在，如 …\AgentDeck 便携目录） */
  appDir: string
  /** appDir 的父目录（staging 工作区所在，同卷保证 rename 原子） */
  parentDir: string
}

/** staging 工作区：<appDir>.staging-<ts>（新壳解压目录；与 appDir 同卷） */
export const stagingDirFor = (appDir: string, ts = Date.now()) => path.join(path.dirname(appDir), `${path.basename(appDir)}.staging-${ts}`)

/**
 * 壳 zip → staging 解压核对（§5.1 下载与校验；files 清单核对由调用方 updater 做）。
 * 返回 staging 目录（内容 = zip 根 = 应用目录内容）。
 */
export function stageShellZip(zipPath: string, appDir: string): string {
  const staging = stagingDirFor(appDir)
  fs.mkdirSync(staging, { recursive: true })
  try {
    extractZipStore(zipPath, staging)
    if (!fs.existsSync(path.join(staging, path.basename(process.execPath)))) {
      throw new Error(`壳 zip 内容异常：解压根未见 ${path.basename(process.execPath)}（zip 布局必须是应用目录内容而非外层再包一层）`)
    }
    return staging
  } catch (error) {
    try {
      fs.rmSync(staging, { recursive: true, force: true })
    } catch { /* 清理失败不放大错误 */ }
    throw error
  }
}

/** appDir 内（任意深度）的 .old-<ts> 让位文件，按时间戳分组：Map<ts, files[]>（新→旧） */
export function listAgedFiles(appDir: string): Array<{ ts: number; files: string[] }> {
  const groups = new Map<number, string[]>()
  const visit = (dir: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) visit(p)
      else if (e.isFile()) {
        const m = /\.old-(\d+)$/.exec(e.name)
        if (m) {
          const ts = Number(m[1]) || 0
          groups.set(ts, [...(groups.get(ts) ?? []), p])
        }
      }
    }
  }
  visit(appDir)
  return [...groups.entries()].map(([ts, files]) => ({ ts, files })).sort((a, b) => b.ts - a.ts)
}

/**
 * 下次启动残留清扫（§5.4）：staging 工作区整体删除 + appDir 内 .old-<ts> 让位文件删除
 * （保留最近一批作回滚源，更旧的清理；被占用则跳过下次再试）。后台执行，不阻塞启动。
 */
export function sweepOldShellDirs(appDir: string): void {
  const parent = path.dirname(appDir)
  const base = path.basename(appDir)
  const startedAt = Date.now() - process.uptime() * 1000
  if (fs.existsSync(parent)) {
    for (const name of fs.readdirSync(parent)) {
      // 本次启动之后才建的是正在进行的更新，不能当残留删掉
      if (name.startsWith(`${base}.staging-`) && Number(name.slice(base.length + 9)) < startedAt) {
        try {
          fs.rmSync(path.join(parent, name), { recursive: true, force: true })
        } catch { /* 占用：下次再试 */ }
      }
    }
  }
  const groups = listAgedFiles(appDir)
  groups.forEach((group, index) => {
    if (index < 1) return // 最新一批保留 = 壳回滚源
    for (const file of group.files) {
      try {
        fs.rmSync(file, { force: true })
      } catch { /* 句柄未释放：下次再试 */ }
    }
  })
}
