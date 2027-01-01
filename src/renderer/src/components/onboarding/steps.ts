import type { AppSettings, RuntimeSnapshot } from '../../../../shared/types'
import type { AgentInfo } from '../../api'

export interface WelcomeProps {
  onlineCount: number | null
}

export interface AppearanceProps {
  settings: AppSettings
  onChange: (patch: Partial<Pick<AppSettings, 'theme' | 'skin' | 'calmEffects' | 'uiFontSize' | 'chatPalette'>>) => void
}

export interface EnginesProps {
  snapshots: RuntimeSnapshot[]
  agents: AgentInfo[]
  candidates: AgentInfo[]
  leader?: AgentInfo
  loading: boolean
  error: string | null
  onSelect: (id: string) => void
  onRefresh: () => void
  onConfigure: (target: 'runtime' | 'agents') => void
}

/** 只在引导和新建弹窗之间传递，确认创建前不写任务。 */
export interface FirstIssueDraft {
  mode: 'task' | 'continuous' | 'goal' | 'meeting'
  prompt: string
  completion: string
  workdir: string
}

export interface FirstIssue extends FirstIssueDraft {
  agentId: string
  handoff?: string
  restoreAfterTriage?: (draft: FirstIssue) => void
}

export interface LaunchpadProps {
  draft: FirstIssueDraft
  onChange: (patch: Partial<FirstIssueDraft>) => void
  recentWorkspaces: string[]
  leader?: AgentInfo
  onChooseLeader: () => void
}
