import type { IpcContext } from './context'
import { registerCatalogIpc } from './catalog'
import { registerExtensionsIpc } from './extensions'
import { registerGoalIpc } from './goals'
import { registerMeetingIpc } from './meetings'
import { registerCouncilIpc } from './councils'
import { registerIssueIpc } from './issues'
import { registerPetIpc } from './pet'
import { registerSkillsIpc } from './skills'
import { registerSubscriptionsIpc } from './subscriptions'
import { registerSystemIpc } from './system'
import { registerTaskIpc } from './tasks'
import { registerUpdatesIpc } from './updates'
import { registerWorkspaceIpc } from './workspace'

export type { CreateTaskInput } from './context'

export function registerIpcHandlers(ctx: IpcContext) {
  registerGoalIpc(ctx)
  registerMeetingIpc(ctx)
  registerCouncilIpc(ctx)
  registerTaskIpc(ctx)
  registerIssueIpc(ctx)
  registerCatalogIpc(ctx)
  registerSkillsIpc(ctx)
  registerExtensionsIpc(ctx)
  registerPetIpc(ctx)
  registerSubscriptionsIpc(ctx)
  registerSystemIpc(ctx)
  registerUpdatesIpc(ctx)
  registerWorkspaceIpc(ctx)
}
