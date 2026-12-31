// 渲染层 API 封装：window.agentdeck 的类型 + 常用 hooks
import { useEffect, useState, useCallback, useRef, useMemo } from 'react'
import type { AgentDeckApi, AgentGroup, AgentInfo, AgentModelCatalog, FileDiffResult, InnerCouncilRecord, PresetInfo } from '../../shared/contracts'
import type { Task, TaskEvent, AppSettings, Issue, Run, Comment, Automation, RuntimeSnapshot, AnalyticsSummary, IssuePriority, IssueStatus, RunTrigger } from '../../shared/types'
import { DEFAULT_QUOTA_WIDGET_SHORTCUT, type QuotaWidgetState } from '../../shared/subscriptions'
import { connectRuntimeStatus, finishRuntimeRead, hydrateRuntimeStatus, removeRuntimeStatus } from './runtime-status-store'
import { createDeltaList } from './data-store'
import type { DeltaList } from './data-store'
import { useDeltaCatalog, type DeltaCatalogLifecycle, type DeltaCatalogSources } from './hooks/useDeltaCatalog'

/** 队员（agent 身份）——与主进程 agents.ts 的 Agent 对齐 */
export type { AgentGroup, AgentInfo, AgentModelCatalog, InnerCouncilRecord }
export type { PermissionDecision, PermissionReply, PublishedPermission } from '../../shared/contracts'

/** 锻造师（agent 生成器）草稿契约——与 src/shared/forge.ts 对齐 */
export type { AgentDraft, DraftResult, ImproveOutcome, ImproveResult, ImportResult, ExportResult, EvaluateVerdict, EvaluateOutcome, EvaluateResult } from '../../shared/forge'

/** 分诊师（动态思考强度评估）契约——与 src/shared/triage.ts 对齐 */
export type { TriageAssessInput, TriageAssessKind, TriageAssessResult, TriageDecision } from '../../shared/triage'

/** API 预设（连接档案）——与主进程 presets.ts 的 ApiPreset 对齐 */
export type ApiPresetInfo = PresetInfo

/** 模型目录（agents:models 返回）：zcode 有本地 catalog，其余平台 freeform */
export const bridge: AgentDeckApi = (window as unknown as { agentdeck: AgentDeckApi }).agentdeck

export function runtimeSnapshot(options?: { force?: boolean }): Promise<RuntimeSnapshot[]> {
  const fn = bridge?.runtimes?.snapshot
  return typeof fn === 'function' ? fn(options) : Promise.reject(new Error('当前运行环境不支持运行时检测'))
}
export function runtimeCheckUpdates(): Promise<import('../../shared/contracts').RuntimeUpdateInfo[]> {
  const fn = bridge?.runtimes?.checkUpdates
  return typeof fn === 'function' ? fn() : Promise.reject(new Error('当前运行环境不支持 CLI 更新检查'))
}
export function runtimeUpdate(backend: import('../../shared/types').BackendId): Promise<import('../../shared/contracts').RuntimeUpdateResult> {
  const fn = bridge?.runtimes?.update
  return typeof fn === 'function' ? fn(backend) : Promise.reject(new Error('当前运行环境不支持 CLI 更新'))
}

export function runtimeInstallSpecs(): Promise<import('../../shared/contracts').RuntimeInstallSpecInfo[]> {
  const fn = bridge?.runtimes?.installSpecs
  return typeof fn === 'function' ? fn() : Promise.resolve([])
}
export function runtimeInstall(backend: import('../../shared/types').BackendId): Promise<import('../../shared/contracts').RuntimeInstallResult> {
  const fn = bridge?.runtimes?.install
  return typeof fn === 'function' ? fn(backend) : Promise.resolve({ ok: false, backend, mode: 'command', output: '', error: '当前运行环境暂不支持快捷安装，请重启应用以加载新版组件' })
}


export type { WorktreeInspectItem, WorktreeInspectKind, WorktreeInspectReport, WorktreePruneOptions } from '../../shared/contracts'

export function worktreesInspect(): Promise<import('../../shared/contracts').WorktreeInspectReport> {
  const fn = bridge?.worktrees?.inspect
  if (typeof fn === 'function') return fn()
  return Promise.resolve({
    scannedAt: Date.now(),
    repoCount: 0,
    totalCount: 0,
    totalBytes: 0,
    sizeEstimated: false,
    countsByKind: { active: 0, pooled: 0, integrated: 0, retained: 0, corpse: 0, failed: 0, orphan: 0 },
    items: []
  })
}

export function worktreesPrune(options?: import('../../shared/contracts').WorktreePruneOptions): Promise<{ scanned: number; removed: string[]; retained: Array<{ name: string; reason: string }>; failed: Array<{ name: string; reason: string }> }> {
  const fn = bridge?.worktrees?.prune
  if (typeof fn === 'function') return fn(options)
  return Promise.resolve({ scanned: 0, removed: [], retained: [], failed: [] })
}

export const meetingPublicApi = {
  readTurns: (id: string, query?: import('../../shared/meeting').MeetingTurnReadQuery) => bridge.meetings.readTurns(id, query),
  getTurn: (id: string, turnId: string) => bridge.meetings.getTurn(id, turnId),
  memberExecutions: (id: string, agentId: string) => bridge.meetings.memberExecutions(id, agentId),
  retryMirrors: (id: string) => bridge.meetings.retryMirrors(id)
}

/** 编辑详情：单文件的 git 权威未提交 diff（工作区 + 暂存对 HEAD）；失败返回 ok:false + code，不抛。
 *  文件无改动时 ok:true 且 note:'clean'（回退事件里的 +/- 快照）。 */
export function fileDiff(taskId: string, file: string): Promise<FileDiffResult> {
  return bridge.tasks.fileDiff(taskId, file)
}

/** 工作区 git 概览（workspace:gitSummary）：分支/领先落后/未提交计数/最近提交；非仓库 ok:false 灰态 */
export type { WorkspaceGitSummary, WorkspaceEntriesResult, WorkspaceEntry } from '../../shared/contracts'
export function workspaceGitSummary(dir: string): Promise<import('../../shared/contracts').WorkspaceGitSummary> {
  return bridge.workspace.gitSummary(dir)
}

/** 工作区目录清单（workspace:listEntries）：@ 文件引用补全数据源；目录在前文件在后 */
export function workspaceListEntries(dir: string, subdir: string): Promise<import('../../shared/contracts').WorkspaceEntriesResult> {
  return bridge.workspace.listEntries(dir, subdir)
}

/** 工作区文件读取（workspace:readFile）：文件浏览 tab 内容通道；realpath 防逃逸、512KB 上限、二进制嗅探 */
export type { WorkspaceFileRead } from '../../shared/contracts'
export function workspaceReadFile(dir: string, file: string): Promise<import('../../shared/contracts').WorkspaceFileRead> {
  return bridge.workspace.readFile(dir, file)
}

export type {
  DevServerDetection,
  DevServerState,
  SandboxRegisterInput,
  SandboxRegisterResult,
  WorkspaceFileChangedEvent,
  WorkspacePreviewMeta,
  WorkspaceWatchResult
} from '../../shared/contracts'

export function workspacePreviewMeta(dir: string, file: string): Promise<import('../../shared/contracts').WorkspacePreviewMeta | null> {
  const fn = bridge?.workspace?.previewMeta
  return typeof fn === 'function' ? fn(dir, file) : Promise.resolve(null)
}

export function workspaceRegisterSandbox(input: import('../../shared/contracts').SandboxRegisterInput): Promise<import('../../shared/contracts').SandboxRegisterResult> {
  const fn = bridge?.workspace?.registerSandbox
  return typeof fn === 'function'
    ? fn(input)
    : Promise.resolve({ ok: false, error: '当前环境不支持沙箱预览（请重启加载新版 preload）' })
}

export function workspaceRevealFile(dir: string, file: string): Promise<import('../../shared/contracts').IpcResult> {
  const fn = bridge?.workspace?.revealFile
  return typeof fn === 'function' ? fn(dir, file) : Promise.resolve({ ok: false, error: '不支持定位文件' })
}

export function workspaceOpenExternalFile(dir: string, file: string): Promise<import('../../shared/contracts').IpcResult> {
  const fn = bridge?.workspace?.openExternalFile
  return typeof fn === 'function' ? fn(dir, file) : Promise.resolve({ ok: false, error: '不支持外部打开文件' })
}

export function workspacePreviewWatch(dir: string, file: string): Promise<import('../../shared/contracts').WorkspaceWatchResult> {
  const fn = bridge?.workspace?.previewWatch
  return typeof fn === 'function' ? fn(dir, file) : Promise.resolve({ ok: false })
}

export function workspacePreviewUnwatch(watchId: string): Promise<import('../../shared/contracts').IpcResult> {
  const fn = bridge?.workspace?.previewUnwatch
  return typeof fn === 'function' ? fn(watchId) : Promise.resolve({ ok: true })
}

export function onWorkspaceFileChanged(cb: (event: import('../../shared/contracts').WorkspaceFileChangedEvent) => void): () => void {
  const fn = bridge?.workspace?.onFileChanged
  return typeof fn === 'function' ? fn(cb) : () => {}
}

export function workspaceDevServerDetect(dir: string): Promise<import('../../shared/contracts').DevServerDetection> {
  const fn = bridge?.workspace?.devServerDetect
  return typeof fn === 'function'
    ? fn(dir)
    : Promise.resolve({ ok: false, hasPackageJson: false, packageManager: 'npm', scripts: [] })
}

export function workspaceDevServerStatus(dir: string): Promise<import('../../shared/contracts').DevServerState> {
  const fn = bridge?.workspace?.devServerStatus
  return typeof fn === 'function'
    ? fn(dir)
    : Promise.resolve({ workdir: dir, status: 'idle', logs: [] })
}

export function workspaceDevServerStart(dir: string, script: string): Promise<import('../../shared/contracts').DevServerState> {
  const fn = bridge?.workspace?.devServerStart
  if (typeof fn !== 'function') return Promise.reject(new Error('当前环境不支持启动预览服务'))
  return fn(dir, script)
}

export function workspaceDevServerStop(dir: string): Promise<import('../../shared/contracts').DevServerState> {
  const fn = bridge?.workspace?.devServerStop
  return typeof fn === 'function'
    ? fn(dir)
    : Promise.resolve({ workdir: dir, status: 'idle', logs: [] })
}

export function onWorkspaceDevServerUpdated(cb: (state: import('../../shared/contracts').DevServerState) => void): () => void {
  const fn = bridge?.workspace?.onDevServerUpdated
  return typeof fn === 'function' ? fn(cb) : () => {}
}

export type { IssueForkInput, IssueForkResult, TaskForkMode } from '../../shared/contracts'
export function issueFork(input: import('../../shared/contracts').IssueForkInput): Promise<import('../../shared/contracts').IssueForkResult> {
  const fn = bridge?.issues?.fork
  return typeof fn === 'function'
    ? fn(input)
    : Promise.resolve({ ok: false, error: '当前运行环境暂不支持会话 Fork（请重启以加载新版 preload）' })
}

export type { IssueTransferInput, IssueTransferPreview, IssueTransferPreviewStats, IssueTransferResult } from '../../shared/contracts'
export function issueTransferPreview(sourceTaskId: string): Promise<import('../../shared/contracts').IssueTransferPreview> {
  const fn = bridge?.issues?.transferPreview
  return typeof fn === 'function'
    ? fn(sourceTaskId)
    : Promise.resolve({ ok: false, error: '当前运行环境暂不支持 Issue 队长转接（请重启以加载新版 preload）' })
}
export function issueTransfer(input: import('../../shared/contracts').IssueTransferInput): Promise<import('../../shared/contracts').IssueTransferResult> {
  const fn = bridge?.issues?.transfer
  return typeof fn === 'function'
    ? fn(input)
    : Promise.resolve({ ok: false, error: '当前运行环境暂不支持 Issue 队长转接（请重启以加载新版 preload）' })
}

/** 工作区避坑记忆（workspace:memory*）：列表、增改、删除、锁定、打开落盘目录 */
export type {
  MemoryCategory,
  WorkspaceMemoryEntryView,
  WorkspaceMemoryListResult,
  WorkspaceMemoryMutationResult,
  WorkspaceMemoryUpsertInput
} from '../../shared/contracts'
const MEMORY_UNSUPPORTED_ERROR = '当前运行环境暂不支持工作区记忆（请重启以加载新版 preload）'
export function workspaceMemoryList(dir: string): Promise<import('../../shared/contracts').WorkspaceMemoryListResult> {
  const fn = bridge?.workspace?.memoryList
  return typeof fn === 'function'
    ? fn(dir)
    : Promise.resolve({ ok: false, code: 'read-failed', error: MEMORY_UNSUPPORTED_ERROR, entries: [] })
}
export function workspaceMemoryUpsert(dir: string, input: import('../../shared/contracts').WorkspaceMemoryUpsertInput): Promise<import('../../shared/contracts').WorkspaceMemoryMutationResult> {
  const fn = bridge?.workspace?.memoryUpsert
  return typeof fn === 'function'
    ? fn(dir, input)
    : Promise.resolve({ ok: false, code: 'io-failed', error: MEMORY_UNSUPPORTED_ERROR })
}
export function workspaceMemoryDelete(dir: string, id: string): Promise<import('../../shared/contracts').WorkspaceMemoryMutationResult> {
  const fn = bridge?.workspace?.memoryDelete
  return typeof fn === 'function'
    ? fn(dir, id)
    : Promise.resolve({ ok: false, code: 'io-failed', error: MEMORY_UNSUPPORTED_ERROR })
}
export function workspaceMemorySetPinned(dir: string, id: string, pinned: boolean): Promise<import('../../shared/contracts').WorkspaceMemoryMutationResult> {
  const fn = bridge?.workspace?.memorySetPinned
  return typeof fn === 'function'
    ? fn(dir, id, pinned)
    : Promise.resolve({ ok: false, code: 'io-failed', error: MEMORY_UNSUPPORTED_ERROR })
}
export function workspaceMemoryOpenDir(dir: string): Promise<import('../../shared/contracts').IpcResult> {
  const fn = bridge?.workspace?.memoryOpenDir
  return typeof fn === 'function'
    ? fn(dir)
    : Promise.resolve({ ok: false, error: MEMORY_UNSUPPORTED_ERROR })
}

/** 家族临时备注（family-notes:*）：兼容旧版 preload */
export type {
  FamilyNote,
  FamilyNoteAddInput,
  FamilyNoteAuthorType,
  FamilyNoteDeleteInput,
  FamilyNoteMutationResult,
  FamilyNotesListResult,
  FamilyNotesSnapshot,
  FamilyNoteToggleLockInput,
  FamilyNoteUpdateInput,
  RelayConclusion,
  RelayConclusionStatus
} from '../../shared/contracts'
const FAMILY_NOTES_UNSUPPORTED_ERROR = '当前运行环境暂不支持家族临时备注（请重启以加载新版 preload）'
export function familyNotesList(familyId: string): Promise<import('../../shared/contracts').FamilyNotesListResult> {
  const fn = bridge?.familyNotes?.list
  return typeof fn === 'function'
    ? fn(familyId)
    : Promise.resolve({ ok: false, familyId, version: 0, notes: [], error: FAMILY_NOTES_UNSUPPORTED_ERROR })
}
export function familyNotesAdd(input: import('../../shared/contracts').FamilyNoteAddInput): Promise<import('../../shared/contracts').FamilyNoteMutationResult> {
  const fn = bridge?.familyNotes?.add
  return typeof fn === 'function'
    ? fn(input)
    : Promise.resolve({ ok: false, code: 'io-failed', error: FAMILY_NOTES_UNSUPPORTED_ERROR })
}
export function familyNotesUpdate(input: import('../../shared/contracts').FamilyNoteUpdateInput): Promise<import('../../shared/contracts').FamilyNoteMutationResult> {
  const fn = bridge?.familyNotes?.update
  return typeof fn === 'function'
    ? fn(input)
    : Promise.resolve({ ok: false, code: 'io-failed', error: FAMILY_NOTES_UNSUPPORTED_ERROR })
}
export function familyNotesDelete(input: import('../../shared/contracts').FamilyNoteDeleteInput): Promise<import('../../shared/contracts').FamilyNoteMutationResult> {
  const fn = bridge?.familyNotes?.delete
  return typeof fn === 'function'
    ? fn(input)
    : Promise.resolve({ ok: false, code: 'io-failed', error: FAMILY_NOTES_UNSUPPORTED_ERROR })
}
export function familyNotesToggleLock(input: import('../../shared/contracts').FamilyNoteToggleLockInput): Promise<import('../../shared/contracts').FamilyNoteMutationResult> {
  const fn = bridge?.familyNotes?.toggleLock
  return typeof fn === 'function'
    ? fn(input)
    : Promise.resolve({ ok: false, code: 'io-failed', error: FAMILY_NOTES_UNSUPPORTED_ERROR })
}
export function onFamilyNotesUpdated(cb: (snapshot: import('../../shared/contracts').FamilyNotesSnapshot) => void): () => void {
  const fn = bridge?.familyNotes?.onUpdated
  return typeof fn === 'function' ? fn(cb) : () => {}
}
export function onFamilyNotesDeleted(cb: (familyId: string) => void): () => void {
  const fn = bridge?.familyNotes?.onDeleted
  return typeof fn === 'function' ? fn(cb) : () => {}
}

/** 工作区开发规则（用户唯一可编辑 · 全局 + 工作区双层叠加）：均兼容旧版 preload */
export type {
  EffectiveWorkspaceRule,
  RuleScope,
  RuleTarget,
  WorkspaceRuleEntry,
  WorkspaceRulePreset,
  WorkspaceRuleUpsertInput,
  WorkspaceRulesListResult,
  WorkspaceRulesMutationResult
} from '../../shared/contracts'
const RULES_UNSUPPORTED_ERROR = '当前运行环境暂不支持开发规则（请重启以加载新版 preload）'
export function workspaceRulesList(dir?: string): Promise<import('../../shared/contracts').WorkspaceRulesListResult> {
  const fn = bridge?.workspace?.rulesList
  return typeof fn === 'function'
    ? fn(dir)
    : Promise.resolve({ ok: false, code: 'read-failed', error: RULES_UNSUPPORTED_ERROR, globalRules: [], workspaceRules: [], mutedGlobalIds: [] })
}
export function workspaceRulesUpsert(dir: string, input: import('../../shared/contracts').WorkspaceRuleUpsertInput): Promise<import('../../shared/contracts').WorkspaceRulesMutationResult> {
  const fn = bridge?.workspace?.rulesUpsert
  return typeof fn === 'function'
    ? fn(dir, input)
    : Promise.resolve({ ok: false, code: 'io-failed', error: RULES_UNSUPPORTED_ERROR })
}
export function workspaceRulesDelete(dir: string, scope: import('../../shared/contracts').RuleScope, id: string): Promise<import('../../shared/contracts').WorkspaceRulesMutationResult> {
  const fn = bridge?.workspace?.rulesDelete
  return typeof fn === 'function'
    ? fn(dir, scope, id)
    : Promise.resolve({ ok: false, code: 'io-failed', error: RULES_UNSUPPORTED_ERROR })
}
export function workspaceRulesSetEnabled(dir: string, scope: import('../../shared/contracts').RuleScope, id: string, enabled: boolean): Promise<import('../../shared/contracts').WorkspaceRulesMutationResult> {
  const fn = bridge?.workspace?.rulesSetEnabled
  return typeof fn === 'function'
    ? fn(dir, scope, id, enabled)
    : Promise.resolve({ ok: false, code: 'io-failed', error: RULES_UNSUPPORTED_ERROR })
}
export function workspaceRulesSetGlobalMuted(dir: string, globalRuleId: string, muted: boolean): Promise<{ ok: boolean; error?: string }> {
  const fn = bridge?.workspace?.rulesSetGlobalMuted
  return typeof fn === 'function'
    ? fn(dir, globalRuleId, muted)
    : Promise.resolve({ ok: false, error: RULES_UNSUPPORTED_ERROR })
}
export function workspaceRulesOpenDir(dir?: string, scope?: import('../../shared/contracts').RuleScope): Promise<import('../../shared/contracts').IpcResult> {
  const fn = bridge?.workspace?.rulesOpenDir
  return typeof fn === 'function'
    ? fn(dir, scope)
    : Promise.resolve({ ok: false, error: RULES_UNSUPPORTED_ERROR })
}

/** 团队自进化（审核战绩 / 修订快照 / 锁定 / 原型启停）：均兼容旧版 preload */
export type {
  AgentRevisionRecord,
  WorkerReviewRecord,
  WorkerReviewSummary
} from '../../shared/contracts'

export function subscribeAgentsUpdated(cb: (agents: AgentInfo[]) => void): () => void {
  const fn = bridge?.agents?.onUpdated
  return typeof fn === 'function' ? fn(cb) : () => {}
}

/** Agent 自定义分组（agents:groups-*）：兼容热更期旧 preload（缺失时降级为空且提示重启） */
export function agentGroupsSupported(): boolean {
  return typeof bridge?.agents?.groupsList === 'function' && typeof bridge?.agents?.groupsSave === 'function'
}
export function fetchAgentGroups(): Promise<AgentGroup[]> {
  const fn = bridge?.agents?.groupsList
  return typeof fn === 'function' ? fn() : Promise.resolve([])
}
export function saveAgentGroupsApi(list: AgentGroup[]): Promise<AgentGroup[]> {
  const fn = bridge?.agents?.groupsSave
  if (typeof fn !== 'function') {
    return Promise.reject(new Error('当前运行环境暂不支持自定义分组保存（请重启应用以加载新版 preload）'))
  }
  return fn(list)
}
export function newAgentGroupIdApi(): Promise<string> {
  const fn = bridge?.agents?.groupsNewId
  if (typeof fn === 'function') return fn()
  return Promise.resolve(`grp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`)
}
export function subscribeAgentGroupsUpdated(cb: (groups: AgentGroup[]) => void): () => void {
  const fn = bridge?.agents?.onGroupsUpdated
  return typeof fn === 'function' ? fn(cb) : () => {}
}

/** 订阅配额悬浮小窗（quota-widget:*）：全部兼容旧版 preload——热更期间旧桥没有这些字段时安全降级 */
export type { QuotaWidgetBounds, QuotaWidgetState } from '../../shared/subscriptions'
const QUOTA_WIDGET_CLOSED: QuotaWidgetState = { open: false, pinned: true, shortcut: DEFAULT_QUOTA_WIDGET_SHORTCUT, shortcutRegistered: false }

export function quotaWidgetSupported(): boolean {
  return typeof bridge?.quotaWidget?.getState === 'function'
}
export function quotaWidgetGetState(): Promise<QuotaWidgetState> {
  const fn = bridge?.quotaWidget?.getState
  return typeof fn === 'function' ? fn() : Promise.resolve(QUOTA_WIDGET_CLOSED)
}
export function quotaWidgetOpen(): Promise<QuotaWidgetState> {
  const fn = bridge?.quotaWidget?.open
  return typeof fn === 'function' ? fn() : Promise.resolve(QUOTA_WIDGET_CLOSED)
}
export function quotaWidgetClose(): Promise<QuotaWidgetState> {
  const fn = bridge?.quotaWidget?.close
  return typeof fn === 'function' ? fn() : Promise.resolve(QUOTA_WIDGET_CLOSED)
}
export function quotaWidgetToggle(): Promise<QuotaWidgetState> {
  const fn = bridge?.quotaWidget?.toggle
  return typeof fn === 'function' ? fn() : Promise.resolve(QUOTA_WIDGET_CLOSED)
}
export function quotaWidgetSetPinned(pinned: boolean): Promise<QuotaWidgetState> {
  const fn = bridge?.quotaWidget?.setPinned
  return typeof fn === 'function' ? fn(pinned) : Promise.resolve({ ...QUOTA_WIDGET_CLOSED, pinned })
}
export function quotaWidgetOpenUsageView(): Promise<void> {
  const fn = bridge?.quotaWidget?.openUsageView
  return typeof fn === 'function' ? fn() : Promise.resolve()
}
export function subscribeQuotaWidgetState(cb: (state: QuotaWidgetState) => void): () => void {
  const fn = bridge?.quotaWidget?.onState
  return typeof fn === 'function' ? fn(cb) : () => {}
}
/** 主进程导航广播（'app:navigate'，如小窗「查看完整用量」跳主窗口用量页）；旧 preload 无此通道时空订阅 */
export function subscribeAppNavigate(cb: (view: string) => void): () => void {
  const fn = bridge?.onNavigate
  return typeof fn === 'function' ? fn(cb) : () => {}
}
export function fetchAgentReviews(opts?: { workerId?: string; workspaceDir?: string }): Promise<{ ok: boolean; summaries: Record<string, import('../../shared/contracts').WorkerReviewSummary>; records?: import('../../shared/contracts').WorkerReviewRecord[]; error?: string }> {
  const fn = bridge?.agents?.reviews
  return typeof fn === 'function' ? fn(opts) : Promise.resolve({ ok: true, summaries: {} })
}
export function fetchAgentRevisions(agentId: string): Promise<{ ok: boolean; revisions: import('../../shared/contracts').AgentRevisionRecord[]; error?: string }> {
  const fn = bridge?.agents?.revisions
  return typeof fn === 'function' ? fn(agentId) : Promise.resolve({ ok: true, revisions: [] })
}
export function rollbackAgentRevision(agentId: string, revisionId: string): Promise<{ ok: boolean; agents?: AgentInfo[]; error?: string }> {
  const fn = bridge?.agents?.rollback
  return typeof fn === 'function' ? fn(agentId, revisionId) : Promise.resolve({ ok: false, error: '当前运行环境暂不支持回滚（请重启以加载新版 preload）' })
}
export function toggleAgentLock(agentId: string, locked: boolean): Promise<{ ok: boolean; agents?: AgentInfo[]; error?: string }> {
  const fn = bridge?.agents?.toggleLock
  return typeof fn === 'function' ? fn(agentId, locked) : Promise.resolve({ ok: false, error: '当前运行环境暂不支持锁定（请重启以加载新版 preload）' })
}
export function toggleAgentEnabled(agentId: string, disabled: boolean): Promise<{ ok: boolean; agents?: AgentInfo[]; error?: string }> {
  const fn = bridge?.agents?.toggleEnabled
  return typeof fn === 'function' ? fn(agentId, disabled) : Promise.resolve({ ok: false, error: '当前运行环境暂不支持启用开关（请重启以加载新版 preload）' })
}
export function toggleLeaderPrototype(leaderId: string, prototypeId: string, active: boolean): Promise<{ ok: boolean; agents?: AgentInfo[]; error?: string }> {
  const fn = bridge?.agents?.togglePrototype
  return typeof fn === 'function' ? fn(leaderId, prototypeId, active) : Promise.resolve({ ok: false, error: '当前运行环境暂不支持原型开关（请重启以加载新版 preload）' })
}

/** 数据面实例序号：useTasks 每个实例一个稳定 source，与 version 合成目录提交戳 */
let tasksPlaneSeq = 0

/** 任务列表 + 实时更新。
 *  广播自带完整 Task（task:updated）/id（task:deleted），直接增量落位——稳态零 list 拉取；
 *  全量快照只在首次装载与显式 refresh 发生（单调序号最新读获胜 + 读期间广播缓冲重放，
 *  先发后至的旧快照整份作废、显式刷新绝不排队等旧读；卸载/StrictMode 清理作废在途读，
 *  旧装载的响应修改不了新装载的状态）。增量插入与 createdAt 更新按主进程同一 createdAt
 *  降序落位（data-store compare）。
 *  兜底对账（微任务合并，稳态不触发）：①首份快照落地前，事件兼作重试触发器——增量目录
 *  不完整，不能一直卡在未就绪；②issues:create「稍后创建」只广播 issues:updated、不广播
 *  task:updated（waitForTaskListed 注释即此），目录缺失该 taskId 才补一次全量。
 *  对账让位：全量读在途时广播已进缓冲、快照落地即重放，不再逐条广播补发全量读。
 *  ready 标记目录是否拿到过第一份真实列表：false = 目录未加载，宿主不应把空目录喂给交互中心。
 *  version/source/latestVersion：目录提交戳（见函数内注释），供 App 给 ui.setTasks 排序。 */
export function useTasks() {
  // 任务快照提交戳：source 标识数据面实例，version 是该面内单调递增的快照序号。
  // version 必须与 tasks 在同一 React 状态里成对更新（effect 才能如实声明「这份目录
  // 来自哪份快照」）；latestVersionRef 供显式 refresh 的调用方在落地瞬间同步取号
  // （emit 自增与读 promise 解析之间只有微任务，无广播可插队）——两者合成
  // ui.setTasks 的提交戳，交互中心凭它拒收渲染层目录双写里的旧快照写回。
  const sourceRef = useRef(0)
  if (sourceRef.current === 0) sourceRef.current = ++tasksPlaneSeq
  const latestVersionRef = useRef(0)
  const [snapshot, setSnapshot] = useState<{ items: Task[]; version: number }>({ items: [], version: 0 })
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const storeRef = useRef<DeltaList<Task> | null>(null)
  const readySeenRef = useRef(false)
  if (storeRef.current === null) storeRef.current = createDeltaList<Task>((task) => task.id, (left, right) => right.createdAt - left.createdAt)
  const refresh = useCallback(async () => {
    try {
      const list = await storeRef.current!.read(() => bridge.tasks.list())
      if (list) {
        finishRuntimeRead(list)
        readySeenRef.current = true
        setReady(true)
        setError(null)
      }
      return list
    } catch (cause) {
      finishRuntimeRead()
      setError(cause instanceof Error ? cause.message : String(cause))
      return null
    }
  }, [])
  useEffect(() => {
    const store = storeRef.current!
    let disposed = false
    let reconciling = false
    let retryBeforeReady = false
    const missingTaskIds = new Set<string>()
    const reconcile = (retry = false) => {
      retryBeforeReady ||= retry
      if (reconciling || disposed) return
      reconciling = true
      queueMicrotask(() => {
        reconciling = false
        const retry = retryBeforeReady
        retryBeforeReady = false
        // 读在途时广播已缓冲、落地即重放——此时补全量读只会逐条广播打翻读序号（首载一条突发 = N 次全量）
        if (disposed || store.reading) return
        const missingTask = [...missingTaskIds].some((id) => !store.has(id))
        missingTaskIds.clear()
        if ((retry && !readySeenRef.current) || missingTask) void refresh()
      })
    }
    const unsubscribe = store.subscribe((items) => {
      if (disposed) return
      latestVersionRef.current += 1
      setSnapshot({ items, version: latestVersionRef.current })
      if (missingTaskIds.size) reconcile()
    })
    const offRuntime = connectRuntimeStatus(bridge.tasks.onRuntimeStatus, () => store.reading)
    const off1 = bridge.tasks.onUpdated((task) => {
      hydrateRuntimeStatus(task, store.reading)
      store.upsert(task)
      if (!readySeenRef.current) reconcile(true)
    })
    const off2 = bridge.tasks.onDeleted((id) => {
      removeRuntimeStatus(id, store.reading)
      store.remove(id)
      if (!readySeenRef.current) reconcile(true)
    })
    const offIssues = bridge.issues.onUpdated((payload) => {
      // 停泊建单（startNow=false）只有 issues 广播：目录缺失该任务才对账，同批合并为一次
      if (!payload.issue || store.has(payload.issue.taskId)) return
      missingTaskIds.add(payload.issue.taskId)
      reconcile()
    })
    void refresh()
    return () => {
      disposed = true
      unsubscribe()
      off1()
      off2()
      offIssues()
      offRuntime?.()
      // 卸载/StrictMode 清理：作废在途读，旧装载的响应整份返回 null，修改不了（新）状态
      store.invalidateReads()
    }
  }, [refresh])
  return { tasks: snapshot.items, version: snapshot.version, source: sourceRef.current, latestVersion: latestVersionRef, refresh, ready, error }
}

/** 轮询等待任务出现在桥接任务目录里（草稿创建后的导航前置条件：目录可见才进详情）。
 *  主进程 issues:create 同步注册任务，但「稍后」创建只广播 issues:updated、不广播
 *  task:updated——渲染层目录不会自己刷新，这里以有界重试吸收时序差。 */
export async function waitForTaskListed(id: string, opts: { attempts?: number; delayMs?: number } = {}): Promise<boolean> {
  const attempts = opts.attempts ?? 20
  const delayMs = opts.delayMs ?? 50
  for (let attempt = 0; attempt < attempts; attempt++) {
    const list = await bridge.tasks.list().catch(() => [] as Task[])
    if (list.some((task) => task.id === id)) return true
    if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
  return false
}

/** 有界重试取单个任务：Issue 已建但执行记录注册略有延迟时不立刻判失败。 */
export async function getTaskWhenReady(id: string, opts: { attempts?: number; delayMs?: number } = {}): Promise<Task | null> {
  const attempts = opts.attempts ?? 10
  const delayMs = opts.delayMs ?? 50
  for (let attempt = 0; attempt < attempts; attempt++) {
    const task = await bridge.tasks.get(id).catch(() => null)
    if (task) return task
    if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
  return null
}

/** Issue is the durable user-facing unit; tasks remain an execution detail.
 *  广播自带完整 Issue（issue:null = 删除），按 updatedAt 降序增量落位；全量快照只在装载/显式 refresh。
 *  对账兜底：保留窗 GC 删除 Issue 不广播（主进程仅 deleteIssue 落盘），但 GC 会级联删
 *  任务并逐个广播 task:deleted——借此低频触发一次全量刷新，防止 GC 残影长期滞留。 */
export function useIssues() {
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 数据面收敛到 useDeltaCatalog（与 useMeetings / BoardView 共用同一编排）；
  // 广播是 payload 形态（issue 或 issueId），在此适配成 upsert/remove 两个端口。
  const sources = useMemo<DeltaCatalogSources<Issue>>(() => ({
    list: () => bridge.issues.list(),
    // 单次订阅、单次过滤：issues:updated 的 payload 自带整条 issue（null 表示删除）
    onChanged: (listener) => bridge.issues.onUpdated((payload) => {
      if (payload.issue) listener({ kind: 'upsert', item: payload.issue })
      else listener({ kind: 'remove', id: payload.issueId })
    }),
    // 对账兜底：GC 删 Issue 不广播，但会级联广播 task:deleted——借此全量刷新防残影
    onCascadeDeleted: (refresh) => bridge.tasks.onDeleted(() => refresh())
  }), [])
  const lifecycle = useMemo<DeltaCatalogLifecycle>(() => ({
    onReadSuccess: () => { setReady(true); setError(null) },
    onReadFailure: (cause) => { setError(cause instanceof Error ? cause.message : String(cause)) }
  }), [])
  const { items: issues, refresh } = useDeltaCatalog<Issue>(
    (issue) => issue.id,
    (left, right) => right.updatedAt - left.updatedAt,
    sources,
    lifecycle
  )
  return { issues, refresh, ready, error }
}

export function useSettings() {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const requestSeq = useRef(0)
  const refresh = useCallback(async () => {
    const seq = ++requestSeq.current
    setLoading(true)
    try {
      const next = await bridge.settings.get()
      if (seq !== requestSeq.current) return null
      setSettings(next)
      setError(null)
      return next
    } catch (cause) {
      if (seq === requestSeq.current) setError(cause instanceof Error ? cause.message : String(cause))
      return null
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [])
  useEffect(() => {
    void refresh()
    // 订阅广播：App 与设置页各持一份实例，任何一处更新都要同步到全部实例（主题切换等）
    const off = bridge.settings.onUpdated((next) => {
      ++requestSeq.current
      setSettings(next)
      setError(null)
      setLoading(false)
    })
    return () => {
      requestSeq.current++
      off()
    }
  }, [refresh])
  const update = useCallback(async (patch: Partial<AppSettings>) => {
    const seq = ++requestSeq.current
    try {
      const next = await bridge.settings.set(patch)
      if (seq === requestSeq.current) {
        setSettings(next)
        setError(null)
        setLoading(false)
      }
      return next
    } catch (cause) {
      if (seq === requestSeq.current) setError(cause instanceof Error ? cause.message : String(cause))
      throw cause
    }
  }, [])
  return { settings, update, refresh, loading, error }
}

export function fmtDuration(ms?: number): string {
  if (!ms || ms < 0 || !Number.isFinite(ms)) return ''
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${s % 60}s`
  return `${Math.floor(m / 60)}h${m % 60}m`
}

export function fmtTime(ts?: number): string {
  if (!ts || ts <= 0 || !Number.isFinite(ts)) return ''
  const d = new Date(ts)
  if (!Number.isFinite(d.getTime())) return ''
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

/** 本地时区时钟（HH:mm:ss）：执行记录行时间戳统一走这里，替代旧 UTC toISOString 展示 */
export function fmtClockTime(ts?: number): string {
  if (!ts || ts <= 0 || !Number.isFinite(ts)) return ''
  const d = new Date(ts)
  if (!Number.isFinite(d.getTime())) return ''
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

/** 本地完整时间（YYYY-MM-DD HH:mm:ss）：时间戳悬停 title 用，跨天记录也能看出真实日期 */
export function fmtFullTime(ts?: number): string {
  if (!ts || ts <= 0 || !Number.isFinite(ts)) return ''
  const d = new Date(ts)
  if (!Number.isFinite(d.getTime())) return ''
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`
}

/** token 数人类可读（1234567 → 1.23M） */
export function fmtTokens(n?: number): string {
  if (!n) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

export function answerUserQuestion(taskId: string, input: import('../../shared/user-question').UserQuestionSubmitInput): Promise<{ ok: boolean; error?: string }> {
  const fn = bridge?.tasks?.answerQuestion
  return typeof fn === 'function' ? fn(taskId, input) : Promise.resolve({ ok: false, error: '当前运行环境暂不支持提交选项，请重启应用以加载新版组件' })
}

/** 一键跳过后台任务等待或确认收起失管提示（tasks:complete-bg-wait）；兼容旧版 preload */
export function completeBackgroundWait(
  id: string,
  opts?: import('../../shared/contracts').CompleteBackgroundWaitOptions
): Promise<{ ok: boolean; error?: string }> {
  const fn = bridge?.tasks?.completeBackgroundWait
  return typeof fn === 'function'
    ? fn(id, opts)
    : Promise.resolve({ ok: false, error: '当前运行版本暂不支持跳过后台等待，请重启应用后重试' })
}

/** 触发支持原生压缩的后端会话压缩上下文（tasks:compact）；兼容旧版 preload */
export function compactTaskSession(id: string, instructions?: string): Promise<import('../../shared/types').ContextCompactResult> {
  const fn = bridge?.tasks?.compactSession
  return typeof fn === 'function'
    ? fn(id, instructions)
    : Promise.resolve({ ok: false, error: '当前运行版本暂不支持压缩上下文，请重启应用以加载新版组件' })
}

export type { TaskRuntimeDiagnostics, TaskRuntimeStatus } from '../../shared/types'

/** 按需拉取当前任务深度运行态与卡点诊断快照（兼容旧版 preload，缺失或抛错时降级返回 null） */
export function taskRuntimeDiagnostics(taskId: string): Promise<import('../../shared/types').TaskRuntimeDiagnostics | null> {
  const fn = bridge?.tasks?.runtimeDiagnostics
  if (typeof fn !== 'function') return Promise.resolve(null)
  return fn(taskId).catch(() => null)
}

const PENDING_FOLLOWUP_UNSUPPORTED_ERROR = '当前运行环境暂不支持待发送追问（请重启以加载新版 preload）'
export function relayCommand(input: import('../../shared/relay-live').RelayCommand): Promise<import('../../shared/contracts').IpcResult> {
  const fn = bridge?.tasks?.relayCommand
  return typeof fn === 'function' ? fn(input) : Promise.resolve({ ok: false, error: '当前环境不支持施工控制，请重启以加载新版 preload' })
}
export function enqueueTaskFollowUp(taskId: string, input: import('../../shared/contracts').PendingFollowUpAddInput): Promise<import('../../shared/contracts').PendingFollowUpAddResult> {
  const fn = bridge?.tasks?.enqueueFollowUp
  return typeof fn === 'function' ? fn(taskId, input) : Promise.resolve({ ok: false, error: PENDING_FOLLOWUP_UNSUPPORTED_ERROR })
}
export function updateTaskPendingFollowUp(taskId: string, itemId: string, content: string): Promise<import('../../shared/contracts').IpcResult> {
  const fn = bridge?.tasks?.updatePendingFollowUp
  return typeof fn === 'function' ? fn(taskId, itemId, content) : Promise.resolve({ ok: false, error: PENDING_FOLLOWUP_UNSUPPORTED_ERROR })
}
export function removeTaskPendingFollowUp(taskId: string, itemId?: string): Promise<import('../../shared/contracts').WithdrawalResult> {
  const fn = bridge?.tasks?.removePendingFollowUp
  return typeof fn === 'function' ? fn(taskId, itemId) : Promise.resolve({ ok: false, error: PENDING_FOLLOWUP_UNSUPPORTED_ERROR })
}
export function sendTaskFollowUpNow(taskId: string, input: import('../../shared/contracts').SendFollowUpNowInput): Promise<import('../../shared/contracts').SendFollowUpNowResult> {
  const fn = bridge?.tasks?.sendFollowUpNow
  return typeof fn === 'function' ? fn(taskId, input) : Promise.resolve({ ok: false, error: PENDING_FOLLOWUP_UNSUPPORTED_ERROR })
}

const GIT_UI_UNSUPPORTED_ERROR = '当前运行环境暂不支持内置 Git 工作台（请重启应用以加载新版 preload）'
export function getGitUiBridge(): import('../../shared/git-ui').GitUiBridge | null {
  return bridge?.gitUi ?? null
}
export function gitUiUnsupported<T>(): import('../../shared/git-ui').GitUiResult<T> {
  return { ok: false, code: 'unsupported', error: GIT_UI_UNSUPPORTED_ERROR }
}

/** 上次打开的 Issue（issues:last-open-*）：兼容热更期旧 preload 缺方法场景 */
export type { LastOpenIssueInput, LastOpenIssueKind, LastOpenIssueMutationInput, LastOpenIssueRecord } from '../../shared/contracts'
export function issueGetLastOpen(): Promise<import('../../shared/contracts').LastOpenIssueRecord[] | null> {
  const fn = bridge?.issues?.getLastOpen
  return typeof fn === 'function' ? fn() : Promise.resolve(null)
}
export function issueSetLastOpen(record: import('../../shared/contracts').LastOpenIssueMutationInput): Promise<import('../../shared/contracts').LastOpenIssueRecord[] | null> {
  const fn = bridge?.issues?.setLastOpen
  return typeof fn === 'function' ? fn(record) : Promise.resolve(null)
}
export function issueClearLastOpen(): Promise<{ ok: boolean }> {
  const fn = bridge?.issues?.clearLastOpen
  return typeof fn === 'function' ? fn() : Promise.resolve({ ok: false })
}
