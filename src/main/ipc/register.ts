import type { IpcContext } from './context'
import { registerAgyAccountIpc } from './agy-account'
import { registerCatalogIpc } from './catalog'
import { registerExtensionsIpc } from './extensions'
import { registerFamilyNoteIpc } from './family-notes'
import { registerGoalIpc } from './goals'
import { registerGitUiIpc } from './git-ui'
import { registerMeetingIpc } from './meetings'
import { registerCouncilIpc } from './councils'
import { registerComposerPredictionIpc } from './composer-prediction'
import { registerCheckpointIpc } from './checkpoints'
import { registerPrivateBrowserIpc } from './private-browser'
import { registerPrivateTabsIpc } from './private-tabs'
import { registerRelayReviewIpc } from './relay-review'
import { registerConsultIpc } from './consults'
import { registerBorrowIpc } from './borrows'
import { registerIssueIpc } from './issues'
import { registerSkillsIpc } from './skills'
import { registerSubscriptionsIpc } from './subscriptions'
import { registerSystemIpc } from './system'
import { registerTaskIpc } from './tasks'
import { registerUpdatesIpc } from './updates'
import { registerWorkspaceIpc } from './workspace'

export type { CreateTaskInput } from './context'

export function registerIpcHandlers(ctx: IpcContext) {
  registerGoalIpc(ctx)
  registerGitUiIpc(ctx)
  registerMeetingIpc(ctx)
  registerCouncilIpc(ctx)
  registerConsultIpc(ctx)
  registerRelayReviewIpc(ctx)
  registerComposerPredictionIpc(ctx)
  registerCheckpointIpc(ctx)
  registerBorrowIpc(ctx)
  registerTaskIpc(ctx)
  registerIssueIpc(ctx)
  registerFamilyNoteIpc(ctx)
  registerCatalogIpc(ctx)
  registerSkillsIpc(ctx)
  registerExtensionsIpc(ctx)
  registerSubscriptionsIpc(ctx)
  registerAgyAccountIpc(ctx)
  registerSystemIpc(ctx)
  registerPrivateBrowserIpc(ctx)
  registerPrivateTabsIpc(ctx)
  registerUpdatesIpc(ctx)
  registerWorkspaceIpc(ctx)
}
