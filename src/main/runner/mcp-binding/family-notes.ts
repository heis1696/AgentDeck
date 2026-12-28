// 家族临时备注写工具。
import type { FamilyNoteActor, FamilyNoteMutationResult, FamilyNoteRunnerPort } from '../../../shared/family'
import type { ProtocolActionData } from '../../../shared/types'
import type { McpRunBinding } from '../../mcp-delegation-server'
import type { TaskExpectation } from '../../store'
import type { TaskScopes } from '../scopes'
import { stageLabelOf, type McpBindingContext, type StageLabelPorts } from './context'

export interface FamilyNotesPorts extends StageLabelPorts {
  readonly taskScopes: Pick<TaskScopes, 'of'>
  readonly familyNotesPort: FamilyNoteRunnerPort | null
  emitProtocolAction(taskId: string, action: ProtocolActionData, text: string, expected?: TaskExpectation): void
}

export function createFamilyNoteHandlers(ctx: McpBindingContext, ports: FamilyNotesPorts): Pick<McpRunBinding, 'familyNotes'> {
  const { taskId, expected, getLiveContext } = ctx
  // 家族备注写工具落地：组装 FamilyNoteActor → FamilyNoteStore 条件写 + 协议动作留痕；
  // 成功即推进已见版本，防刚写完立刻给自己回灌增量
  const runFamilyNoteMutation = (op: 'add' | 'update' | 'remove', noteId: string | undefined, content: string | undefined): FamilyNoteMutationResult => {
    const port = ports.familyNotesPort
    const live = getLiveContext()
    if (!port || !live) return { ok: false, code: 'io-failed', error: '当前任务未挂载家族临时备注端口' }
    const permission = live.host.familyNotePermission
    if (permission !== 'manage') {
      return { ok: false, code: 'forbidden', error: '当前角色对家族临时备注没有写权限（只读参考）' }
    }
    const stageLabel = stageLabelOf(ports, live.task)
    const actor: FamilyNoteActor = {
      type: 'leader',
      name: live.host.framingAgent?.name?.trim() || '队长',
      ...(live.host.framingAgent?.id ? { agentId: live.host.framingAgent.id } : {}),
      taskId,
      ...(live.task.issueId ? { issueId: live.task.issueId } : {}),
      ...(stageLabel ? { stageLabel } : {})
    }
    const res = op === 'add'
      ? port.add(live.family.familyId, content ?? '', actor)
      : op === 'update'
        ? port.update(live.family.familyId, noteId ?? '', content ?? '', actor)
        : port.remove(live.family.familyId, noteId ?? '', actor)
    if (res.ok) {
      if (res.snapshot) ports.taskScopes.of(taskId).familyNoteVersion = res.snapshot.version
      const savedContent = res.note?.content ?? content
      const preview = (savedContent ?? '').replace(/\s+/g, ' ').slice(0, 80)
      ports.emitProtocolAction(
        taskId,
        {
          kind: 'family_note',
          op: op === 'remove' ? 'delete' : op,
          ...(res.note?.id ? { noteId: res.note.id } : (noteId ? { noteId } : {})),
          ...(savedContent ? { content: savedContent } : {}),
          authorName: actor.name
        },
        op === 'add'
          ? `📝 家族备注新增：${preview}`
          : op === 'update'
            ? `✏️ 家族备注更新：${preview}`
            : `🗑️ 家族备注删除（${noteId ?? res.note?.id ?? ''}）`,
        expected
      )
    }
    return res
  }
  return {
    ...(ports.familyNotesPort ? {
      familyNotes: {
        add: (content) => runFamilyNoteMutation('add', undefined, content),
        update: (noteId, content) => runFamilyNoteMutation('update', noteId, content),
        remove: (noteId) => runFamilyNoteMutation('remove', noteId, undefined)
      }
    } : {})
  }
}
