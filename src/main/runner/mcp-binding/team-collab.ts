// 联合攻坚 MCP 端口：只为总协调与协作队长的 Run 挂接，普通任务与队员不产生任何字段。
import type { McpRunBinding } from '../../mcp-delegation-server'
import { teamCollabRoleOf } from '../../prompts/team-collab'
import type { TaskStore } from '../../store'
import { createTeamCollabActions, type TeamCollabActionPorts } from '../../team-collab/tools'
import type { McpBindingContext } from './context'

export function createTeamCollabHandlers(
  ctx: McpBindingContext,
  store: Pick<TaskStore, 'get'>,
  guard: () => string | null | undefined,
  ports: () => TeamCollabActionPorts
): Pick<McpRunBinding, 'teamCollab'> {
  const { taskId, claim } = ctx
  const task = store.get(taskId)
  const role = task && teamCollabRoleOf(task)
  if (!role || role === 'worker') return {}
  // 宿主端口在调用时现取。
  const actions = () => createTeamCollabActions(ports(), { taskId, claim, role })
  const held = <T>(run: () => Promise<T>) => {
    const error = guard()
    return error ? Promise.resolve({ ok: false as const, error }) : run()
  }
  return {
    teamCollab: {
      role,
      plan: input => held(() => actions().plan(input)),
      block: input => held(() => actions().block(input)),
      verify: input => held(() => actions().verify(input))
    }
  }
}
