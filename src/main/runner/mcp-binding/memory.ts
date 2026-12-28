// 工作区避坑记忆读写端口。
import { WORKSPACE_MEMORY_MAX_CREATES_PER_RUN } from '../../../shared/workspace-memory'
import type { RunClaim } from '../../execution/identity'
import type { McpRunBinding } from '../../mcp-delegation-server'
import type { TaskExpectation, TaskStore } from '../../store'
import { deleteWorkspaceMemory, getWorkspaceMemoryIndex, readWorkspaceMemories, searchWorkspaceMemories, upsertWorkspaceMemory } from '../../workspace-memory'
import type { RunScopes } from '../scopes'
import type { McpBindingContext } from './context'

export interface MemoryPorts {
  readonly store: Pick<TaskStore, 'get'>
  readonly runScopes: Pick<RunScopes, 'of'>
  readonly getSharedDir: (() => string) | null
  isCurrentRun(claim: RunClaim): boolean
  note(taskId: string, text: string, expected?: TaskExpectation): void
}

export function createMemoryHandlers(ctx: McpBindingContext, ports: MemoryPorts): Pick<McpRunBinding, 'workspaceMemory'> {
  const { taskId, claim, expected, getLiveContext } = ctx
  return {
    ...(ports.getSharedDir && Boolean(ports.store.get(taskId)?.workdir?.trim()) ? {
      workspaceMemory: {
        getIndex: async () => {
          const live = getLiveContext()
          const sharedDir = ports.getSharedDir?.() ?? ''
          const workdir = live?.task.workdir?.trim() ?? ''
          if (!sharedDir || !workdir) return []
          return getWorkspaceMemoryIndex(sharedDir, workdir)
        },
        read: async (ids) => {
          const live = getLiveContext()
          const sharedDir = ports.getSharedDir?.() ?? ''
          const workdir = live?.task.workdir?.trim() ?? ''
          if (!sharedDir || !workdir) return { ok: false, error: '当前任务未绑定工作区目录', entries: [], missingIds: [] }
          return readWorkspaceMemories(sharedDir, workdir, ids)
        },
        search: async (input) => {
          const live = getLiveContext()
          const sharedDir = ports.getSharedDir?.() ?? ''
          const workdir = live?.task.workdir?.trim() ?? ''
          if (!sharedDir || !workdir) return { ok: false, error: '当前任务未绑定工作区目录', entries: [] }
          return searchWorkspaceMemories(sharedDir, workdir, input)
        },
        upsert: async (input) => {
          if (!ports.isCurrentRun(claim)) return { ok: false, code: 'io-failed', error: '当前运行已失效' }
          const live = getLiveContext()
          const sharedDir = ports.getSharedDir?.() ?? ''
          const workdir = live?.task.workdir?.trim() ?? ''
          if (!sharedDir || !workdir) return { ok: false, code: 'bad-dir', error: '当前任务未绑定工作区目录' }
          const actorLabel = live?.host.me?.name ?? live?.task.backend ?? 'Agent'
          const run = ports.runScopes.of(taskId, claim.runId)
          const res = await upsertWorkspaceMemory(
            sharedDir,
            workdir,
            input,
            { kind: 'agent', label: actorLabel, taskId },
            {
              createBudget: {
                limit: WORKSPACE_MEMORY_MAX_CREATES_PER_RUN,
                used: () => run.memoryCreates,
                onCreate: () => { run.memoryCreates++ }
              }
            }
          )
          if (res.ok && res.entry) {
            ports.note(taskId, `📝 ${res.created === false ? '更新' : '记录'}工作区记忆：${res.entry.title}（${res.entry.id}）`, expected)
          }
          return res
        },
        delete: async (id, reason) => {
          if (!ports.isCurrentRun(claim)) return { ok: false, code: 'io-failed', error: '当前运行已失效' }
          const live = getLiveContext()
          const sharedDir = ports.getSharedDir?.() ?? ''
          const workdir = live?.task.workdir?.trim() ?? ''
          if (!sharedDir || !workdir) return { ok: false, code: 'bad-dir', error: '当前任务未绑定工作区目录' }
          const actorLabel = live?.host.me?.name ?? live?.task.backend ?? 'Agent'
          const res = await deleteWorkspaceMemory(sharedDir, workdir, id, { kind: 'agent', label: actorLabel, taskId })
          if (res.ok) {
            ports.note(taskId, `🗑️ 删除工作区记忆：${id}${reason ? `（${reason}）` : ''}`, expected)
          }
          return res
        }
      }
    } : {})
  }
}
