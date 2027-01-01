// 首条消息组装：标准提示，以及分叉任务的原生提示与上下文快照提示。
import type { CollabProtocol } from '../../../shared/dispatch-identity'
import type { Task } from '../../../shared/types'
import type { AgentBackend } from '../../backends/types'
import type { RunClaim } from '../../execution/identity'
import { runCondition } from '../../execution/identity'
import { buildForkSnapshotContext } from '../../fork'
import { relayBrief } from '../../relay-brief'
import { isContinuousRelayTask } from '../../handoff'
import { teamCollabRoleOf } from '../../prompts/team-collab'
import { continuousRelayCue, buildAgentPrompt, buildDelegationBlock, buildForkNativePrompt, buildForkSnapshotPrompt, buildHostFraming, buildFallbackMcpBrief, buildMcpDelegationBlock, buildFamilyNotesBlock, buildRelayOriginContextBlock, handoffNoteBlock, transferContextBlock, buildTransferReceiveCue, CONTINUE_BLOCK, buildMcpContinueBlock, MCP_HANDOFF_RECEIVE_CUE, HANDOFF_RECEIVE_CUE, HANDOFF_START_CONFIRMED_CUE } from '../../prompts'
import type { TurnHostContext } from '../turn-host'
import type { FirstRunPromptPorts } from './ports'

export interface FirstPromptInput {
  taskId: string
  task: Task
  backend: AgentBackend
  claim: RunClaim
  hostCtx: TurnHostContext
  familyMeta: { familyId: string; stageIndex: number; originTask: Task | null; previousStages: string[] }
  memoryBlock: string
  sessionCollabProtocol: CollabProtocol
}

/** 组装首回合提示（同步零 await）；快照提示以函数返回，供原生 Fork 失败时回退重建 */
export function prepareFirstPrompt(ports: FirstRunPromptPorts, input: FirstPromptInput) {
  const { taskId, task, backend, claim, hostCtx, familyMeta, memoryBlock, sessionCollabProtocol } = input
  const { me, team, isLeader, isWorker } = hostCtx
  const teamCollabRole = teamCollabRoleOf(task)
  const assembleStandardPrompt = (bodyText: string) => {
    const structuredTask = isWorker && (bodyText.startsWith('【只读协作约定】\n') || bodyText.startsWith('【子任务指令】\n'))
    const taskBody = structuredTask ? bodyText : `【任务】\n${bodyText}`
    let assembled: string
    if (hostCtx.sysMode === 'native') {
      assembled = taskBody
    } else if (hostCtx.transport === 'mcp') {
      const brief = buildFallbackMcpBrief({
        agent: hostCtx.framingAgent, team, roleKind: hostCtx.roleKind,
        workspaceKind: hostCtx.workspaceKind, transport: 'mcp', workspaceKey: hostCtx.workspaceKey,
        readOnlyWorkspace: hostCtx.readOnlyWorkspace,
        canReadParentTask: !!hostCtx.parents,
        hasWorkspaceMemory: !!ports.getSharedDir && !!task.workdir.trim(), userRules: hostCtx.activeRules,
        hasInvestigation: hostCtx.hasInvestigation,
        ...(hostCtx.extraSubs.length ? { extraSubordinates: hostCtx.extraSubs } : {}),
        autoMergeToBase: ports.opts().autoMergeToBase === true,
        rulesInjectMaxChars: ports.opts().rulesInjectMaxChars,
        largeRepoHint: ports.taskScopes.peek(taskId)?.largeRepoHint,
        collabProtocol: sessionCollabProtocol,
        teamCollabRole
      })
      assembled = `${brief}\n\n${taskBody}`
    } else {
      const fallbackFraming = buildHostFraming({
        agent: hostCtx.framingAgent,
        team,
        roleKind: hostCtx.roleKind,
        workspaceKind: hostCtx.workspaceKind,
        readOnlyWorkspace: hostCtx.readOnlyWorkspace,
        transport: 'prompt',
        canHandoff: hostCtx.canHandoff,
        canConcludeRelay: hostCtx.canConcludeRelay,
        canReadParentTask: !!hostCtx.parents,
        familyNotePermission: ports.familyNotesPort ? hostCtx.familyNotePermission : 'none',
        maxRounds: hostCtx.maxRounds,
        workspaceKey: hostCtx.workspaceKey,
        consultEnabled: hostCtx.consultEnabled,
        explicitConsultantsOnly: hostCtx.explicitConsultantsOnly,
        hasWorkspaceMemory: !!ports.getSharedDir && !!task.workdir.trim(),
        hasTeamEvolution: !!ports.teamEvolution,
        hasInnerCouncil: hostCtx.canConveneCouncil,
        hasBorrow: hostCtx.canBorrow,
        ...(hostCtx.extraSubs.length ? { extraSubordinates: hostCtx.extraSubs } : {}),
        userRules: hostCtx.activeRules,
        includePersona: false,
        largeRepoHint: ports.taskScopes.peek(taskId)?.largeRepoHint,
        autoMergeToBase: ports.opts().autoMergeToBase === true,
        rulesInjectMaxChars: ports.opts().rulesInjectMaxChars,
        collabProtocol: sessionCollabProtocol,
        teamCollabRole
      })
      assembled = hostCtx.framingAgent
        ? `${fallbackFraming}\n\n${buildAgentPrompt(hostCtx.framingAgent, bodyText, team, { structuredTask })}`
        : `${fallbackFraming}\n\n${taskBody}`
    }
    if (task.handoff) assembled = `${assembled}\n\n${task.transfer ? transferContextBlock(task.handoff) : handoffNoteBlock(task.handoff)}`
    if (isLeader && me && hostCtx.subs.length > 0) {
      const block = hostCtx.transport === 'mcp'
        ? buildMcpDelegationBlock(me, team, {
            workspaceKey: hostCtx.workspaceKey,
            consultEnabled: hostCtx.canConsult,
            explicitConsultantsOnly: hostCtx.explicitConsultantsOnly,
            hasInvestigation: hostCtx.hasInvestigation,
            ...(hostCtx.extraSubs.length ? { extraSubordinates: hostCtx.extraSubs } : {}),
            collabProtocol: sessionCollabProtocol
          })
        : buildDelegationBlock(me, team, { workspaceKey: hostCtx.workspaceKey, consultEnabled: hostCtx.consultEnabled, explicitConsultantsOnly: hostCtx.explicitConsultantsOnly, ...(hostCtx.extraSubs.length ? { extraSubordinates: hostCtx.extraSubs } : {}) })
      if (block) assembled = `${assembled}\n\n${block}`
    }
    // 阶段接力协议（仅支持接力的任务注入，即非子单、非办公室且关联了 Issue）
    if (hostCtx.canHandoff) {
      const protocol = hostCtx.transport === 'mcp'
        ? buildMcpContinueBlock(hostCtx.canConcludeRelay, !!ports.familyNotesPort && hostCtx.familyNotePermission === 'manage')
        : CONTINUE_BLOCK
      assembled = `${assembled}\n\n${protocol}`
      if (isContinuousRelayTask(task) && task.relayControl !== 'stop' && task.relayControl !== 'pause') assembled = `${assembled}\n\n${continuousRelayCue(hostCtx.transport)}`
    }
    if (!isWorker && !task.checkpointOrigin && (task.continuesFrom || (task.relayProgress && task.eventCount))) {
      const archive = ports.store.relayArchive?.(taskId)
      if (archive) assembled += '\n\n' + relayBrief(archive, true)
    }
    if (!isWorker && !task.checkpointOrigin && task.continuesFrom) {
      const receiveCue = hostCtx.transport === 'mcp' ? MCP_HANDOFF_RECEIVE_CUE : HANDOFF_RECEIVE_CUE
      assembled = `${assembled}\n\n${task.transfer ? buildTransferReceiveCue(task.transfer) : receiveCue}`
      if (task.manualStartConfirmedAt && Number.isFinite(task.manualStartConfirmedAt)) assembled = `${assembled}\n\n${HANDOFF_START_CONFIRMED_CUE}`
      // 原始总任务坐标（跨棒全盘保真）：链头存在才注入，防止多次传话丢失首棒全貌
      if (familyMeta.originTask) {
        assembled = `${assembled}\n\n${buildRelayOriginContextBlock({
          stageIndex: familyMeta.stageIndex,
          originTitle: familyMeta.originTask.title,
          originPromptExcerpt: familyMeta.originTask.prompt,
          ...(familyMeta.previousStages.length > 1 ? { previousStages: familyMeta.previousStages.slice(1) } : {})
        })}`
      }
    }
    if (memoryBlock) assembled = `${assembled}\n\n${memoryBlock}`
    // 家族临时备注首条注入（为空零开销）：无论是否有条目都记账当前版本——
    // 记 0 之后运行中从 0→1 的首条新增才能触发增量同步
    if (ports.familyNotesPort && familyMeta.familyId) {
      const snapshot = ports.familyNotesPort.snapshot(familyMeta.familyId)
      const block = buildFamilyNotesBlock(snapshot.notes, hostCtx.familyNotePermission)
      if (block) assembled = `${assembled}\n\n${block}`
      ports.taskScopes.of(taskId).familyNoteVersion = snapshot.version
    }
    return assembled
  }
  const sourceTask = task.forkedFromTaskId ? ports.store.get(task.forkedFromTaskId) : undefined
  const sourceLabel = sourceTask?.title || task.forkedFromIssueId || task.forkedFromTaskId || '原任务'
  const isFreshForkLaunch = !task.checkpointOrigin && !!task.forkedFromTaskId && !task.sessionId
  const wantNativeFork = isFreshForkLaunch && !!task.forkFromSessionId && backend.supportsFork === true
  const buildSnapshotTaskPrompt = () => {
    const sourceEvents = task.forkedFromTaskId ? ports.store.readEvents(task.forkedFromTaskId) : []
    const snapshotSummary = buildForkSnapshotContext(sourceTask, undefined, sourceEvents)
    return assembleStandardPrompt(buildForkSnapshotPrompt(snapshotSummary, task.prompt, sourceLabel))
  }
  let prompt: string
  if (wantNativeFork) {
    prompt = assembleStandardPrompt(buildForkNativePrompt(task.prompt, sourceLabel))
  } else if (isFreshForkLaunch) {
    prompt = buildSnapshotTaskPrompt()
    ports.note(taskId, `🔀 上下文快照派生模式（Fork 自「${sourceLabel}」，原会话未受影响）`, runCondition(claim))
  } else {
    prompt = assembleStandardPrompt(task.prompt)
  }
  return { prompt, sourceLabel, wantNativeFork, buildSnapshotTaskPrompt }
}
