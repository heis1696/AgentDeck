import { app, ipcMain, type WebContents } from 'electron'
import type { RelayArtifactRef, RelayReviewApi } from '../../shared/relay-review'
import { assertKeys, record } from '../ipc-validation'
import { createRelayReview } from '../relay-review/service'
import type { IpcContext } from './context'

function text(value: unknown, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new Error('无效输入')
  return value.trim()
}
function requireConfirmation(value: unknown): true {
  if (value !== true) throw new Error('未确认')
  return true
}
function reference(obj: Record<string, unknown>): RelayArtifactRef {
  return { taskId: text(obj.taskId), stageTaskId: text(obj.stageTaskId),
    artifactId: text(obj.artifactId), version: text(obj.version) }
}

export function reviewRequest(api: RelayReviewApi, method: keyof RelayReviewApi, raw: unknown) {
  if (method === 'overview' || method === 'close') return api[method](text(raw))
  const obj = record(raw, '阶段审阅')
  const keys = (...fields: string[]) => assertKeys(obj, fields, '阶段审阅')
  const ref = ['taskId', 'stageTaskId', 'artifactId', 'version']
  switch (method) {
    case 'policy':
      keys('taskId', 'policyRevision', 'outbound')
      if (typeof obj.outbound !== 'boolean') throw new Error('无效外发设置')
      return api.policy({ taskId: text(obj.taskId), policyRevision: text(obj.policyRevision), outbound: obj.outbound })
    case 'preview':
      keys('taskId', 'stageTaskId', 'question', 'agentId', 'revision', 'previousId')
      return api.preview({ taskId: text(obj.taskId), stageTaskId: text(obj.stageTaskId), question: text(obj.question, 4000),
        agentId: text(obj.agentId), revision: text(obj.revision), previousId: obj.previousId === undefined ? undefined : text(obj.previousId) })
    case 'ask':
      keys('id', 'confirmed')
      return api.ask({ id: text(obj.id), confirmed: requireConfirmation(obj.confirmed) })
    case 'promote':
      keys('id', 'confirmed', 'instruction')
      return api.promote({ id: text(obj.id), confirmed: requireConfirmation(obj.confirmed), instruction: text(obj.instruction, 4000) })
    case 'artifacts':
      keys('taskId', 'stageTaskId')
      return api.artifacts({ taskId: text(obj.taskId), stageTaskId: text(obj.stageTaskId) })
    case 'detail':
      keys(...ref)
      return api.detail(reference(obj))
    case 'annotate':
      keys(...ref, 'id', 'text')
      return api.annotate({ ...reference(obj), id: text(obj.id), text: text(obj.text, 2000) })
  }
}

export function registerRelayReviewIpc(ctx: IpcContext) {
  const sessions = new WeakMap<WebContents, ReturnType<typeof createRelayReview>>()
  function forWindow(sender: WebContents) {
    const existing = sessions.get(sender)
    if (existing) return existing.api
    const review = createRelayReview(ctx, ctx.userDataDir ?? app.getPath('userData'))
    sessions.set(sender, review)
    const clear = () => {
      review.dispose()
      sessions.delete(sender)
      sender.off('destroyed', clear)
      sender.off('render-process-gone', clear)
      sender.off('did-navigate', clear)
    }
    sender.once('destroyed', clear)
    sender.once('render-process-gone', clear)
    sender.once('did-navigate', clear)
    return review.api
  }
  for (const method of ['overview', 'policy', 'preview', 'ask', 'close', 'promote', 'artifacts', 'detail', 'annotate'] as const) {
    ipcMain.handle('relay-review:' + method, async (event, input: unknown) => {
      if (event.sender !== ctx.getWindow()?.webContents || event.senderFrame !== event.sender.mainFrame) {
        return { ok: false, error: '阶段审阅仅在主窗口可用' }
      }
      try { return await reviewRequest(forWindow(event.sender), method, input) }
      catch { return { ok: false, error: '阶段审阅请求无效，请刷新后重试' } }
    })
  }
}
