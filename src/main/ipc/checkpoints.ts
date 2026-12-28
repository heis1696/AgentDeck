import { ipcMain } from 'electron'
import type { CheckpointApply } from '../../shared/checkpoints'
import { createCheckpoints } from '../checkpoints'
import type { IpcContext } from './context'
import { parseId } from '../ipc-validation'

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('无效的检查点请求')
}
export function registerCheckpointIpc(ctx: IpcContext) {
  const api = createCheckpoints(ctx)
  for (const method of ['list', 'preview', 'apply'] as const) {
    ipcMain.handle('checkpoints:' + method, (event, raw: unknown) => {
      check(event.sender === ctx.getWindow()?.webContents && event.senderFrame && event.senderFrame === event.sender.mainFrame)
      check(raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype)
      const input = raw as Record<string, unknown>
      const taskId = parseId(input.taskId)
      const count = Object.keys(input).length
      if (method === 'list') {
        check(count === 1)
        return api.list({ taskId })
      }
      const { checkpointId, revision, mode, fileIds } = input
      check(typeof checkpointId === 'string' && /^[\w.-]{1,640}$/.test(checkpointId))
      if (method === 'preview') {
        check(count === 2)
        return api.preview({ taskId, checkpointId })
      }
      check(typeof revision === 'string' && /^[\da-f-]{36}$/.test(revision))
      check(mode === 'session' || mode === 'fork' || mode === 'code')
      check(count === (mode === 'code' ? 5 : 4))
      if (mode === 'code') check(Array.isArray(fileIds) && fileIds.length > 0 && fileIds.length <= 256 &&
        fileIds.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)))
      return api.apply(input as unknown as CheckpointApply)
    })
  }
}
