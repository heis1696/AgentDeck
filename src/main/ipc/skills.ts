// 技能库 IPC：共享目录 CRUD/导入 + 安装目标同步（渲染层先 dialog:pick-dir 选目录再 import）
import { ipcMain } from 'electron'
import os from 'node:os'
import { deleteSkill, ensureSharedDir, importSkill, listSkills, readSkill, saveSkill } from '../skills'
import { installSkill, resolveAllSkillTargets, skillSyncState, uninstallSkill } from '../skill-targets'
import { installOnlineSkill, searchOnlineSkills } from '../sources'
import { assertKeys, optionalRawString, parseContent, parseId, record } from '../ipc-validation'
import type { IpcContext } from './context'

function parseBoundedInt(value: unknown, label: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} 必须是 ${min}-${max} 的整数`)
  }
  return value
}

export function registerSkillsIpc(ctx: IpcContext) {
  ipcMain.handle('skills:list', () => {
    ensureSharedDir(ctx.sharedDir)
    return { root: ctx.sharedDir, skills: listSkills(ctx.sharedDir) }
  })
  ipcMain.handle('skills:get', (_e, name: unknown) => {
    ensureSharedDir(ctx.sharedDir)
    return readSkill(ctx.sharedDir, parseId(name, 'name'))
  })
  ipcMain.handle('skills:save', (_e, name: unknown, input: unknown) => {
    const body = record(input, '技能参数')
    assertKeys(body, ['description', 'body', 'originName'], '技能参数')
    const description = optionalRawString(body.description, 'description')
    const content = optionalRawString(body.body, 'body')
    if (description === undefined || content === undefined) throw new Error('description/body 不能缺省')
    return saveSkill(ctx.sharedDir, parseId(name, 'name'), {
      description,
      body: content,
      ...(body.originName !== undefined ? { originName: optionalRawString(body.originName, 'originName') } : {})
    })
  })
  ipcMain.handle('skills:delete', (_e, name: unknown) => {
    deleteSkill(ctx.sharedDir, parseId(name, 'name'))
    return { ok: true }
  })
  ipcMain.handle('skills:import', (_e, sourcePath: unknown) => {
    const source = parseContent(sourcePath, 'sourcePath')
    return importSkill(ctx.sharedDir, source)
  })
  ipcMain.handle('skills:search-online', (_e, query: unknown, limit: unknown, offset: unknown) => {
    const rawQuery = optionalRawString(query, 'query') ?? ''
    const parsedLimit = parseBoundedInt(limit, 'limit', 20, 1, 100)
    const parsedOffset = parseBoundedInt(offset, 'offset', 0, 0, 100_000)
    return searchOnlineSkills(rawQuery.trim().slice(0, 200), parsedLimit, parsedOffset)
  })
  ipcMain.handle('skills:install-online', (_e, entry: unknown) => {
    const body = record(entry, '在线技能条目')
    assertKeys(body, ['skillId', 'owner', 'repo'], '在线技能条目')
    return installOnlineSkill(ctx.sharedDir, {
      skillId: parseId(body.skillId, 'skillId'),
      owner: parseId(body.owner, 'owner'),
      repo: parseId(body.repo, 'repo')
    })
  })
  ipcMain.handle('skills:open-external', async (_e, url: unknown) => {
    const raw = parseContent(url, 'url')
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      throw new Error(`URL 非法: ${raw}`)
    }
    if (parsed.protocol !== 'https:') throw new Error('仅允许打开 https 链接')
    const { shell } = await import('electron')
    await shell.openExternal(parsed.toString())
  })
  ipcMain.handle('skills:targets', () => {
    ensureSharedDir(ctx.sharedDir)
    const targets = resolveAllSkillTargets(os.homedir())
    const states: Record<string, Record<string, string>> = {}
    for (const skill of listSkills(ctx.sharedDir)) {
      states[skill.name] = Object.fromEntries(
        targets.map((target) => [target.id, skillSyncState(skill.dir, target.dir, skill.name)])
      )
    }
    return { targets, states }
  })
  ipcMain.handle('skills:install', (_e, name: unknown, targetId: unknown) => {
    installSkill(ctx.sharedDir, parseId(targetId, 'targetId'), parseId(name, 'name'))
    return { ok: true }
  })
  ipcMain.handle('skills:uninstall', (_e, name: unknown, targetId: unknown) => {
    uninstallSkill(parseId(targetId, 'targetId'), parseId(name, 'name'), os.homedir())
    return { ok: true }
  })
  ipcMain.handle('skills:open-dir', async () => {
    ensureSharedDir(ctx.sharedDir)
    const { shell } = await import('electron')
    await shell.openPath(ctx.sharedDir)
  })
}
