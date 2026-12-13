import { ipcMain } from 'electron'
import { parseFamilyNoteAdd, parseFamilyNoteDelete, parseFamilyNoteToggleLock, parseFamilyNoteUpdate, parseId } from '../ipc-validation'
import type { FamilyNoteActor } from '../../shared/family'
import type { IpcContext } from './context'

/** 用户侧 IPC actor 固定为「用户」本人：家族备注的完整增改删与锁定/解锁只属于用户 */
const userActor = (): FamilyNoteActor => ({ type: 'user', name: '用户' })

export function registerFamilyNoteIpc(ctx: IpcContext) {
  ipcMain.handle('family-notes:list', (_e, familyId: unknown) => {
    const id = parseId(familyId, 'familyId')
    const target = ctx.familyNoteStore
    if (!target) return { ok: false, familyId: id, version: 0, notes: [], error: '家族备注库未就绪' }
    const snapshot = target.snapshot(id)
    return { ok: true, familyId: id, version: snapshot.version, notes: snapshot.notes }
  })
  ipcMain.handle('family-notes:add', (_e, input: unknown) => {
    const target = ctx.familyNoteStore
    if (!target) return { ok: false, code: 'io-failed', error: '家族备注库未就绪' }
    const parsed = parseFamilyNoteAdd(input)
    return target.addWithOptions(parsed.familyId, parsed.content, userActor(), { locked: parsed.locked ?? true })
  })
  ipcMain.handle('family-notes:update', (_e, input: unknown) => {
    const target = ctx.familyNoteStore
    if (!target) return { ok: false, code: 'io-failed', error: '家族备注库未就绪' }
    const parsed = parseFamilyNoteUpdate(input)
    return target.update(parsed.familyId, parsed.noteId, parsed.content, userActor())
  })
  ipcMain.handle('family-notes:delete', (_e, input: unknown) => {
    const target = ctx.familyNoteStore
    if (!target) return { ok: false, code: 'io-failed', error: '家族备注库未就绪' }
    const parsed = parseFamilyNoteDelete(input)
    return target.remove(parsed.familyId, parsed.noteId, userActor())
  })
  ipcMain.handle('family-notes:toggle-lock', (_e, input: unknown) => {
    const target = ctx.familyNoteStore
    if (!target) return { ok: false, code: 'io-failed', error: '家族备注库未就绪' }
    const parsed = parseFamilyNoteToggleLock(input)
    return target.toggleLock(parsed.familyId, parsed.noteId, parsed.locked, userActor())
  })
}
