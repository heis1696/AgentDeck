import { permissionKey } from '../../src/shared/permission'
import { usePermissions } from '../../src/renderer/src/hooks/usePermissions'
import { PermissionPrompt } from '../../src/renderer/src/components/task/PermissionPrompt'

export function PermissionHarness({ taskId }: { taskId: string }) {
  const state = usePermissions(taskId)
  return <div data-permission-count={state.permissionCount}>
    {state.permission && <PermissionPrompt key={permissionKey(state.permission)} permission={state.permission} busy={state.permissionBusy} onAnswer={(decision) => void state.answerPermission(decision)} />}
    {state.permissionError && <div role="alert" data-error>{state.permissionError}</div>}
    {state.permissionNotice && <div role="status" data-notice>{state.permissionNotice}</div>}
  </div>
}
