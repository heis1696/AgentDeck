// 拉取方式与“冲突时自动派 Agent”两项本地偏好。
import { useState } from 'react'
import type { GitPullMode } from '../../../../../shared/git-ui'
import { ui } from '../../../ui/interaction-center'
import { PULL_STRATEGY_LABEL } from './model'
import { autoResolveKey, pullModeKey, readAutoResolve, readPullMode } from './storage'

export function usePullPreferences() {
  const [pullMode, setPullMode] = useState<GitPullMode>(readPullMode)
  const [autoResolveConflict, setAutoResolveConflict] = useState<boolean>(readAutoResolve)

  function updatePullMode(next: GitPullMode) {
    setPullMode(next)
    try { window.localStorage.setItem(pullModeKey, next) } catch {}
    ui.toast.info(`拉取方式已切换为：${PULL_STRATEGY_LABEL[next]}`)
  }

  function updateAutoResolve(next: boolean) {
    setAutoResolveConflict(next)
    try { window.localStorage.setItem(autoResolveKey, next ? '1' : '0') } catch {}
    ui.toast.info(next ? '已开启：遇合并冲突时自动派 Agent 智能解决' : '已关闭：遇冲突时改由手动确认或一键派发')
  }

  return { pullMode, updatePullMode, autoResolveConflict, updateAutoResolve }
}
