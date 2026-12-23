// Agent 全量配置包（一键导出 / 导入）的跨进程契约。
// 配置包只含 Agent 与自定义分组；API 预设的 Key 与 baseURL 一律不进包，仅带被引用预设的名称供换机后重新关联。

export const AGENT_BUNDLE_KIND = 'agentdeck-agents'
export const AGENT_BUNDLE_VERSION = 1

/** 导入前的影响预览（同 ID 覆盖、新 ID 新增、本机独有的保留） */
export interface AgentBundlePreview {
  fileName: string
  exportedAt?: number
  /** 将新增的 Agent 名称 */
  added: string[]
  /** 将被覆盖的 Agent 名称（以包内名称为准） */
  updated: string[]
  /** 与本机完全一致的数量 */
  unchanged: number
  /** 包内没有、原样保留的本机 Agent 数量 */
  kept: number
  groupsAdded: number
  groupsUpdated: number
  /** 本机找不到对应 API 预设、导入后需重新选择的 Agent 名称 */
  presetMissing: string[]
  /** 无法识别而跳过的条目数（缺字段、重复 ID 或本版本不支持的后端） */
  skipped: number
}

export type AgentBundleExportResult =
  | { ok: true; path: string; agentCount: number; groupCount: number }
  | { ok: false; error: string; cancelled?: boolean }

export type AgentBundlePreviewResult =
  | { ok: true; token: string; preview: AgentBundlePreview }
  | { ok: false; error: string; cancelled?: boolean }

export type AgentBundleApplyResult =
  | { ok: true; preview: AgentBundlePreview; backupPath: string }
  | { ok: false; error: string }
