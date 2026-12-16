// AgentDeck 平台认知层（Host Framing）、MCP 模式瘦身协议文案与防自动压缩状态锚点。
// 全部为纯字符串/纯函数（不 import electron、不放解析器与业务逻辑）。
// 既有 Prompt 文本标记协议（delegation.ts / handoff.ts）保持完整零改动，作为非 MCP 后端与逃生开关的兜底通道。
import { isSubordinateActiveForLeader } from '../../shared/team-evolution'
import { FAMILY_NOTES_INJECT_MAX_CHARS, FAMILY_NOTE_MAX_CHARS, type FamilyNote } from '../../shared/family'
import { WORKSPACE_MEMORY_MAX_CREATES_PER_RUN, type WorkspaceMemoryIndexItem } from '../../shared/workspace-memory'
import { WORKSPACE_RULES_INJECT_MAX_CHARS, type EffectiveWorkspaceRule } from '../../shared/workspace-rules'
import type { AgentLike } from '../delegate'
import type { LargeRepoHint } from '../git'
import {
  EARLY_FAILURE_PROMPT_HEADER,
  REPORT_INLINE_MAX,
  REPORT_PROMPT_HEADER,
  formatPendingChildrenNotice,
  rejectHandlingGuide,
  resolveConsultTargets,
  type PendingChildSummary
} from './delegation'

export type HostRoleKind = 'leader' | 'worker' | 'solo' | 'office' | 'council' | 'consult'
export type HostWorkspaceKind = 'isolated-worktree' | 'shared-readonly' | 'main-workspace' | 'non-git'

export interface HostFramingInput {
  agent?: AgentLike
  team?: AgentLike[]
  roleKind: HostRoleKind
  workspaceKind: HostWorkspaceKind
  transport: 'mcp' | 'prompt'
  canHandoff?: boolean
  /** 接力后继棒（canHandoff 且有 continuesFrom）才暴露收官申报工具说明；首棒/子单/会议不暴露 */
  canConcludeRelay?: boolean
  canReadParentTask?: boolean
  /** 家族临时备注权限（manage=顶层负责人可增改删 / readonly=子单、会议及办公室只读 / none=无注入面） */
  familyNotePermission?: 'manage' | 'readonly' | 'none'
  maxRounds?: number
  workspaceKey?: string
  consultEnabled?: boolean
  /** true 时仅认 Agent.consultants 显式配置（新版 ConsultService 运行期），不隐式猜测队长 */
  explicitConsultantsOnly?: boolean
  hasWorkspaceMemory?: boolean
  hasTeamEvolution?: boolean
  hasAskUser?: boolean
  hasInnerCouncil?: boolean
  userRules?: ReadonlyArray<Pick<EffectiveWorkspaceRule, 'scope' | 'title' | 'content'>>
  /** true（默认）时把【你的身份】人设并入本块（适合原生 systemPrompt 层与 MCP initialize.instructions）；
   *  false 时跳过人设，由 buildAgentPrompt 在首条消息注入，避免双份人设。 */
  includePersona?: boolean
  largeRepoHint?: LargeRepoHint
  /** true 时审核 pass 即时合入领队当前工作分支（如 main），收尾兜底未标 fail 的 done 子单 */
  autoMergeToBase?: boolean
}

function resolveSubordinates(agent: AgentLike | undefined, team: AgentLike[] | undefined, workspaceKey?: string): AgentLike[] {
  if (!agent?.subordinates?.length || !team?.length) return []
  return agent.subordinates
    .map((id) => team.find((candidate) => candidate.id === id))
    .filter((candidate): candidate is AgentLike => !!candidate && isSubordinateActiveForLeader(agent, candidate, workspaceKey))
}

function resolveConsultPeers(
  agent: AgentLike | undefined,
  team: AgentLike[] | undefined,
  subs: AgentLike[],
  explicitOnly?: boolean
): AgentLike[] {
  return resolveConsultTargets(agent, team, { subs, explicitOnly })
}

function workspaceContractText(kind: HostWorkspaceKind, autoMergeToBase = false): string {
  switch (kind) {
    case 'isolated-worktree':
      return '你运行在 AgentDeck 分配的独占 git worktree 中：你的文件改动由平台在终态自动提交并合入集成分支，不会直接改写用户主工作区；引用代码位置一律使用仓库相对路径。'
    case 'shared-readonly':
      return '你运行在共享只读协作工作区中：只做代码检索、审阅与汇报，不要修改、创建或删除文件，也不要执行会改变工作区或 Git 状态的操作。'
    case 'main-workspace':
      return autoMergeToBase
        ? '你运行在任务指定的仓库工作区中；若派发写代码子单，平台会为队员创建独立隔离 worktree，并在你审核 pass 后立即将其改动合入当前工作分支（若主工作区脏或冲突则安全中止并降级保留分支），收尾时也会兜底合入未标 fail 的 done 子单。'
        : '你运行在任务指定的仓库工作区中；若派发写代码子单，平台会为队员创建独立隔离 worktree，并在全部完成后合入集成分支。'
    case 'non-git':
      return '当前工作目录不是 Git 仓库，任务直接在指定目录中执行。'
  }
}

function roleSummaryText(roleKind: HostRoleKind, agent?: AgentLike): string {
  const name = agent?.name ? `「${agent.name}」` : ''
  switch (roleKind) {
    case 'leader':
      return `你是 AgentDeck 协作团队中的领队${name}：负责拆解目标、判断哪些工作自己做、哪些派给名下队员并行执行、审核队员交付并产出最终结论。`
    case 'worker':
      return `你是 AgentDeck 领队派发出的独立执行队员${name}：专注完成分配给你的子任务并在本轮交付结果；执行中无人应答追问，遇到合理歧义请自行决策并在报告里写明假设。`
    case 'office':
      return `你正运行在队长${name}的 AgentDeck 办公室长期会话中：专门承接团队会议讨论与跨队长咨询；不执行日常派单或阶段接力。`
    case 'council':
      return `你是 AgentDeck 脑内会议（专题会诊）中的独立参会者${name}：仅在共享只读工作区内结合自身专长给出批判性研判与建议，绝不修改文件、不派发子单、也不再发起会议。`
    case 'consult':
      return `你是受邀参与 AgentDeck 1v1 专项咨询讨论的专员${name}：请在共享只读工作区内结合自身专长与源码核实给出清晰、有依据的设计建议；绝不修改文件、不派发子单、也不再发起咨询或阶段接力。`
    case 'solo':
      return `你是 AgentDeck 托管任务中的独立执行者${name}：端到端完成任务并将清晰结果交付回看板与 Issue 时间线。`
  }
}

/**
 * 构建用户开发规则段（直注 Host Framing / systemPrompt，全角色强制生效、最高优先级防发散约束）。
 * 规则文案经主进程 escapeProtocolLiterals 转义，且按 WORKSPACE_RULES_INJECT_MAX_CHARS 封顶防膨胀。
 */
export function buildUserRulesSection(
  rules: ReadonlyArray<Pick<EffectiveWorkspaceRule, 'scope' | 'title' | 'content'>>
): string {
  if (!rules.length) return ''
  const header = '【项目开发规则（用户定义 · 最高优先级硬约束）】'
  const lead = '以下规则由用户明确设定，用以约束开发边界、防止发散；优先级高于默认通用做法（但不得违背上方共享只读工作区红线）。若任务要求与某条规则冲突，须优先遵守规则并在回复中向用户说明冲突点：'
  const lines: string[] = [header, lead]
  let used = header.length + lead.length
  let omitted = 0
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i]
    const scopeLabel = r.scope === 'global' ? '全局' : '项目'
    const line = `${i + 1}. [${scopeLabel}] **${r.title}**：${r.content}`
    if (lines.length > 2 && used + line.length + 1 > WORKSPACE_RULES_INJECT_MAX_CHARS) {
      omitted = rules.length - i
      break
    }
    lines.push(line)
    used += line.length + 1
  }
  if (omitted > 0) {
    lines.push(`…（受 ${WORKSPACE_RULES_INJECT_MAX_CHARS} 字符注入预算上限约束，另有 ${omitted} 条规则未展开；可调整规则精简度或在工作区规则抽屉裁剪）`)
  }
  return lines.join('\n')
}

function formatRepoBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes < 1024 * 1024) return ''
  const gib = 1024 * 1024 * 1024
  if (bytes >= gib) return `${(bytes / gib).toFixed(1)} GiB`
  return `${Math.round(bytes / (1024 * 1024))} MiB`
}

function buildLargeRepoHintSection(hint: LargeRepoHint, transport: 'mcp' | 'prompt'): string {
  const dirList = hint.topDirs.slice(0, 6).map((d) => {
    const size = formatRepoBytes(d.bytes)
    return size ? `${d.dir}（${d.files} 文件 / ${size}）` : `${d.dir}（${d.files} 文件）`
  }).join('、')
  const totalSize = formatRepoBytes(hint.totalBytes)
  const sparseParam = transport === 'mcp' ? '`sparse: ["目录1", "目录2"]`' : '`sparse="目录1,目录2"`'
  const lines = [
    '【大仓检出提示（自动探测）】',
    `- 当前仓库约有 ${hint.fileCount} 个文件${totalSize ? `（约 ${totalSize}）` : ''}，全量 worktree 检出耗时且占盘极重${dirList ? `；主要目录：${dirList}` : ''}。`,
    ...(transport === 'mcp'
      ? ['- 纯只读代码审查/核查/检索（不改文件）：优先调用 `agentdeck_investigate`（或派给标记为「只读共享」的队员），直接复用当前工作区、零建树秒级启动，切勿为只读审查创建全量 worktree。']
      : []),
    `- 派发改代码子单时若仅触达特定子目录，强烈建议传入 ${sparseParam} 开启 cone 稀疏检出（只检出目标目录，数秒完成）。`
  ]
  return lines.join('\n')
}

/** 无原生系统提示词的 MCP 后端首条消息所需的紧凑约束。 */
export function buildFallbackMcpBrief(input: HostFramingInput): string {
  const { agent, team, roleKind, workspaceKind, workspaceKey, userRules = [] } = input
  const sections = [`【AgentDeck 角色与工作区】\n${roleSummaryText(roleKind, agent)}\n${workspaceContractText(workspaceKind)}`]
  if (agent) {
    const persona = [agent.role ? `你的定位：${agent.role}` : '', agent.systemPrompt?.trim() || ''].filter(Boolean)
    if (persona.length) sections.push(`【你的身份】\n${persona.join('\n')}`)
  }
  const rules = buildUserRulesSection(userRules)
  if (rules) sections.push(rules)
  if (roleKind === 'leader' && resolveSubordinates(agent, team, workspaceKey).length) {
    sections.push('分工红线：多模块、可并行或适合队员专长与代码审查时，优先拆单调用 `agentdeck_dispatch_worker` 并行推进，不要单兵串行包揽；身份设定排除的派发动作不做。')
  }
  if (input.hasWorkspaceMemory && roleKind !== 'worker' && roleKind !== 'council' && roleKind !== 'consult') {
    sections.push('记忆红线：默认不写，常规任务写 0 条；真实排查出的踩坑/返工、源码推断不出的外部硬约束、用户明确纠正或强调的偏好值得写 1 条，不必过度保守；严禁写架构概述、模块职责或改动流水。')
  }
  if (input.largeRepoHint && roleKind === 'leader') {
    sections.push(buildLargeRepoHintSection(input.largeRepoHint, 'mcp'))
  }
  return sections.join('\n\n')
}

/**
 * 构建 AgentDeck 宿主运行环境声明（Host Framing）：
 * - 原生支持系统提示层的后端（claude/codex/dsh-acp）直接放入 system/developer prompt，免疫自动上下文压缩；
 * - MCP 后端同时写入 MCP `initialize.instructions`，在无 systemPrompt 入参的后端（如 zcode）上同样免疫压缩；
 * - 明确界定「CLI 原生工具/子代理 vs AgentDeck 团队协作」的互补分工，不阉割任何原生能力。
 */
export function buildHostFraming(input: HostFramingInput): string {
  const { agent, team, roleKind, workspaceKind, transport, canHandoff, canConcludeRelay, familyNotePermission, maxRounds, workspaceKey, consultEnabled = true, explicitConsultantsOnly = false, hasWorkspaceMemory = true, hasTeamEvolution = false, hasInnerCouncil = false, userRules = [], includePersona = true, autoMergeToBase = false } = input
  const subs = roleKind === 'leader' ? resolveSubordinates(agent, team, workspaceKey) : []
  const peers = ((roleKind === 'leader' || roleKind === 'solo') && consultEnabled)
    ? resolveConsultPeers(agent, team, subs, explicitConsultantsOnly)
    : []
  const sections: string[] = []

  const envLines = [
    '【运行环境：AgentDeck 本地多 Agent 协作派单平台】',
    '你当前不是在终端里与用户单机闲聊，而是运行在 AgentDeck 平台托管的一个独立任务（Task / Issue）中。',
    '- 平台外层负责任务看板、隔离 worktree、跨后端队员调度、结果汇总回灌、分支集成与跨重启持久留痕。',
    '- 你的最终回复会作为本轮交付物进入 AgentDeck 看板与上游（用户或领队），结束回复即表示本轮交付完成。',
    `- 当前角色：${roleSummaryText(roleKind, agent)}`,
    `- 工作区契约：${workspaceContractText(workspaceKind, autoMergeToBase)}`
  ]
  sections.push(envLines.join('\n'))

  if (includePersona && agent) {
    const personaLines = [
      agent.role ? `你的定位：${agent.role}` : '',
      agent.systemPrompt?.trim() || ''
    ].filter(Boolean)
    if (personaLines.length) {
      sections.push(`【你的身份】\n${personaLines.join('\n')}`)
    }
  }

  const userRulesSection = buildUserRulesSection(userRules)
  if (userRulesSection) {
    sections.push(userRulesSection)
  }

  const isReadOnlyWorkspace = workspaceKind === 'shared-readonly'
  const boundaryLines = [
    '【原生能力与 AgentDeck 协作的分工】',
    isReadOnlyWorkspace
      ? '- 你所属 CLI 的只读类原生工具（读文件、代码搜索、只读 git 查询等）可全力用于检索与核实事实；严禁调用写文件、改配置或变更 Git 状态的命令/工具。'
      : '- 你所属 CLI 自带的全部原生工具与内置子代理（本地文件读写、终端命令、检索工具、内置 subagent/Agent/Task 等）照常全力使用：适合在你自己的工作区内做代码探索、资料分析与单兵深挖。',
    ...(roleKind === 'leader'
      ? ['- 涉及调用 AgentDeck 团队里的其他成员（不同模型/不同 CLI 后端、各自独立隔离 worktree、结果落入看板并经审核合入集成分支）时，使用 AgentDeck 协作通道，不要用内置子代理替代团队派单。']
      : [])
  ]
  sections.push(boundaryLines.join('\n'))

  if (transport === 'mcp') {
    const toolLines = [
      '【AgentDeck MCP 工具通道（不受上下文自动压缩影响）】',
      '- 本会话已挂载 AgentDeck 专属 MCP 工具（`agentdeck_*`），工具定义与权限按你的当前角色动态注入。',
      '- 若长对话触发自动压缩导致对当前身份、任务目标、队员分工或剩余预算拿不准，随时调用 `agentdeck_context` 取回权威上下文。'
    ]
    if (input.hasAskUser) toolLines.push('- 向用户提供选项确认（可视化选项栏）：需要用户拍板、做多选/单选或澄清需求时，调用 `agentdeck_ask_user` 提交结构化选项并立即结束当前回复，用户选择后系统会自动将结果回灌本会话继续执行；不要调用 CLI 自带的交互式提问工具（如 AskUserQuestion / request_user_input），无头托管下用户看不到且易超时中断。')
    if (roleKind === 'leader' && subs.length > 0) {
      const rosterBrief = subs
        .map((sub) => `${sub.name}（${sub.backend}${sub.role ? '，' + sub.role : ''}${sub.sharedWorkspace ? '，只读共享' : ''}${sub.note ? '，' + sub.note : ''}）`)
        .join('；')
      toolLines.push(`- 初始可驱使队员：${rosterBrief}${maxRounds ? `（单领队轮数上限 ${maxRounds} 轮；动态调整编制后以首条消息、状态锚点与 \`agentdeck_context\` 为准）` : '（动态调整编制后以首条消息、状态锚点与 `agentdeck_context` 为准）'}`)
      toolLines.push('- 派单请调用 `agentdeck_dispatch_worker`：支持对同一队员在同回合并行派发多张不同指令的子单（各自独立会话与隔离 worktree）；校验结果同步返回、可当场改派。派发细节见下方派发约定；全部派完后直接结束回复，系统会在子单全部终态后自动回灌；期间若有子单提前失败，失败单会先行回灌供你及时处理（其余在途子单继续推进）。')
      toolLines.push('- 追问既有子单请调用 `agentdeck_followup_worker({ childTaskId, prompt })`：仅用于同一子单的延续工作——同单返工、审核 fail 后补改、追问报告细节或只读审码复核（复用原会话与原分支线性追加提交）。独立新需求或可并行的新模块必须用 `agentdeck_dispatch_worker` 派新单：追问会把工作串行化并污染原单上下文，并行机会值得新单独立跑。审核 fail 且未翻盘为 pass 的废弃单，集成时会自动跳过合入（工作分支保留待查）。可追问的子单在回灌报告里有 [子单标识] 行标注；是否可追问取决于后端续聊能力与会话存活，以运行时返回为准。')
      toolLines.push(autoMergeToBase
        ? '- 收到队员结果回灌后：用 `agentdeck_submit_review` 审核 done 子单（提交 `pass` 后平台立即把该子单改动合入当前工作分支，可直接验证或继续派下一轮；冲突/脏工作区会安全中止并返回原因），用 `agentdeck_read_report` 翻阅超长报告全文，可选用 `agentdeck_record_round` 记录本轮评估。'
        : '- 收到队员结果回灌后：用 `agentdeck_submit_review` 审核 done 子单，用 `agentdeck_read_report` 翻阅超长报告全文，可选用 `agentdeck_record_round` 记录本轮评估。')
      if (peers.length > 0 && roleKind === 'leader') {
        toolLines.push(`- 1v1 专项咨询（只读讨论设计细节、不派活改代码）：可调用 \`agentdeck_consult_captain\`，对象：${peers.map((p) => `${p.name}（${p.backend}${p.role ? '，' + p.role : ''}）`).join('、')}；若对已完成的咨询需继续追问细节，可传 \`consultId\` 续聊。`)
      }
    }
    if (roleKind === 'solo' && peers.length > 0) {
      toolLines.push(`- 1v1 专项咨询（只读讨论设计细节、不派活改代码）：可调用 \`agentdeck_consult_captain\`，对象：${peers.map((p) => `${p.name}（${p.backend}${p.role ? '，' + p.role : ''}）`).join('、')}；若对已完成的咨询需继续追问细节，可传 \`consultId\` 续聊。`)
    }
    if (canHandoff && roleKind !== 'worker' && roleKind !== 'office' && roleKind !== 'council' && roleKind !== 'consult') {
      toolLines.push('- 分阶段长任务到达明确阶段边界、需要硬切新会话推进下一阶段时，调用 `agentdeck_handoff_phase` 登记自包含简报。')
    }
    if (canConcludeRelay && roleKind !== 'worker' && roleKind !== 'office' && roleKind !== 'council' && roleKind !== 'consult') {
      toolLines.push('- 阶段接力收官申报（接力后继棒专用）：你作为接力后继完成本阶段且决定不再接力时，必须调用 `agentdeck_conclude_relay` 显式申报整体施工总状态（status：all_done=全部完工 / paused=暂止待确认 / blocked=受阻未完）与跨阶段总结（summary，可用 completedPhases / remainingPhases 列阶段）；同回合已调用 `agentdeck_handoff_phase` 继续接力时不要收官（以接力为准）。')
    }
    if (input.canReadParentTask) {
      toolLines.push('- 上级任务原文（只读按需查阅）：如需核对上级任务完整原文（例如指令引用了未展开细节），可调用 `agentdeck_read_parent_task` 分页只读查阅（仅作背景参考，以【子任务指令】为准）。')
    }
    if (familyNotePermission === 'manage') {
      toolLines.push(`- 家族临时备注：**默认不写**，常规推进不写；仅在两类高价值场景按需维护：①分阶段/接力任务初期定好施工步骤与阶段边界后，记录完整施工路线与关键施工细节，防止多棒接力偏离主线，阶段推进后可按需更新；②每轮回灌评估时，从队员汇报中提炼跨派单/跨阶段必须共同遵守的临时约定、关键契约或接口发现。严禁写执行流水账。单条上限 ${FAMILY_NOTE_MAX_CHARS} 字（超长会直接拒写而非截断）：详尽长方案请落仓库计划文档、备注中只锚定文档路径与精炼阶段清单，或按阶段拆成多条分别写入。可用 \`agentdeck_family_note_add\` / \`agentdeck_family_note_update\` / \`agentdeck_family_note_delete\`，用户锁定条目不可改删。`)
    } else if (familyNotePermission === 'readonly') {
      toolLines.push('- 家族临时备注（只读）：本会话只读参考家族临时备注作为协作边界，不可写入或修改；如发现需要跨派单/跨阶段共享的约定或接口变化，请写进交付报告，由队长决定是否沉淀为家族备注。')
    }
    if (hasWorkspaceMemory) {
      toolLines.push('- 工作区避坑记忆（跨会话共享）：可用 `agentdeck_memory_read` / `agentdeck_memory_search` 查阅当前项目的避坑经验与隐性约束；任务首轮附带的记忆目录只列标题，需要细看请按 id 读取。')
      if (roleKind !== 'worker' && roleKind !== 'council' && roleKind !== 'consult') {
        toolLines.push(`- 记忆写入纪律（仅队长/单兵/办公室可写，队员只读）：**默认不写**，常规任务应写 0 条，不要把写记忆当成收尾例行动作。命中以下 3 类值得写 1 条，不必过度保守：真实排查出的踩坑/报错/返工（pitfall）；仅看源码推断不出的外部环境、联调或保留原因等硬约束（decision）；用户本次会话明确纠正或强调的偏好（preference）。调用 \`agentdeck_memory_upsert\`；严禁记录项目架构介绍、模块职责概述、读源码一眼可见的常规事实或本次改动流水（\`context\` 仅限用户维护）；单次任务最多新建 ${WORKSPACE_MEMORY_MAX_CREATES_PER_RUN} 条，同类优先传旧 id 更新。相关 drifted/broken 条目先核实源码，再按需更新或用 \`agentdeck_memory_delete\` 删除。`)
      }
    }
    if ((roleKind === 'leader' || roleKind === 'solo') && hasInnerCouncil) {
      toolLines.push('- 脑内会议 / 临时会诊（透明多视角只读研判）：仅在遇到高不确定性方案选型、并发/架构隐患或需要红队挑刺时使用（明确常规改动直接推进，不要为简单问题开会空烧多会话成本）。调用 `agentdeck_convene_council` 可现场组建 1–4 位正交视角参会者并由你亲自设计提示词（可经 `agentdeck_context` 查询可用后端、Agent 模型配置与剩余会诊预算）；**参会者在全新独立只读会话运行、看不到你的上下文与任务原文**，因此必须把关键背景与文件路径写进 `topic` / `context`。召集会议的回合不要同时派发执行队员，调用后直接结束当前回复等待纪要回灌。')
    }
    if (roleKind === 'leader' && hasTeamEvolution) {
      toolLines.push('- 团队建设与调优纪律：通用原型队员（非派生）是用户指派的基础员工，不可直接修改或退役；需要专职化或按审核反馈迭代时，可调用 `agentdeck_clone_worker` Copy 派生全局专职（scope="global"）或当前工作区专属（scope="workspace"）分身（派生完同回合即可直接派单），再用 `agentdeck_tune_worker` / `agentdeck_retire_worker` 持续打磨或退役自己名下未锁定分身；需要复盘战绩或遇到连续退回预警时调 `agentdeck_worker_reviews`。')
      toolLines.push('- 通用原型停用守则：仅当你名下已拥有某通用原型的全局专职派生队员时，才可用 `agentdeck_toggle_prototype` 停用该通用原型；仅靠工作区专属临时分身不能停用通用原型。项目专属踩坑优先记入工作区记忆，不要写进队员全局人设。')
    }
    sections.push(toolLines.join('\n'))
  }

  if (input.largeRepoHint && roleKind === 'leader') {
    sections.push(buildLargeRepoHintSection(input.largeRepoHint, transport))
  }

  return sections.join('\n\n')
}

function memoryFreshnessLabel(item: WorkspaceMemoryIndexItem): string {
  switch (item.freshness.state) {
    case 'fresh':
      return 'fresh'
    case 'drifted':
      return item.freshness.driftCommits ? `drifted (+${item.freshness.driftCommits} commits)` : 'drifted (changed)'
    case 'broken':
      return 'broken'
  }
}

/**
 * 构建首轮工作区避坑记忆紧凑目录（仅当记忆库非空时追加于首条用户消息末尾，绝不写入 systemPrompt 以免破坏 Prompt Cache）。
 */
export function buildWorkspaceMemoryIndexBlock(
  items: ReadonlyArray<WorkspaceMemoryIndexItem>,
  transport: 'mcp' | 'prompt',
  opts: { readOnly?: boolean } = {}
): string {
  if (!items.length) return ''
  const hasStale = items.some((item) => item.freshness.state !== 'fresh')
  const header = transport === 'mcp'
    ? !hasStale
      ? `【工作区避坑记忆索引（共 ${items.length} 条；需要细看正文请调 agentdeck_memory_read）】`
      : opts.readOnly
        ? `【工作区避坑记忆索引（共 ${items.length} 条；需要细看正文请调 agentdeck_memory_read，遇到与当前任务相关的 drifted/broken 条目时，请先以当前源码为准核实并在交付中提醒领队）】`
        : `【工作区避坑记忆索引（共 ${items.length} 条；需要细看正文请调 agentdeck_memory_read，仅在触及与当前任务相关的 drifted/broken 条目时，先读对应源码核实再按需更新或删除（无关条目不必主动巡检））】`
    : `【工作区避坑记忆索引（共 ${items.length} 条）】`
  const lines = items.map((item) => {
    const refsPart = item.refs.length ? ` [${item.refs.join(', ')}]` : ''
    const pinPart = item.pinned ? ' | pinned' : ''
    return `- ${item.id} | ${item.category} | ${memoryFreshnessLabel(item)}${pinPart} | ${item.title}${refsPart}`
  })
  return `${header}\n${lines.join('\n')}`
}

/** MCP 模式下的领队协作摘要（替代大段 XML 标记语法墙，仅讲业务边界与工具用法） */
export function buildMcpDelegationBlock(
  agent: AgentLike,
  team: AgentLike[],
  opts: { workspaceKey?: string; consultEnabled?: boolean; explicitConsultantsOnly?: boolean } = {}
): string {
  const subs = resolveSubordinates(agent, team, opts.workspaceKey)
  if (!subs.length) return ''
  const roster = subs
    .map((a) => `- ${a.name}（${a.backend}${a.role ? '，' + a.role : ''}${a.sharedWorkspace ? '，只读协作：只检查汇报，不改动文件' : ''}${a.note ? '，' + a.note : '，专长未说明'}）`)
    .join('\n')
  const peers = opts.consultEnabled === false ? [] : resolveConsultPeers(agent, team, subs, opts.explicitConsultantsOnly)
  const consultSection = peers.length
    ? `\n\n【1v1 专项咨询（MCP 工具：agentdeck_consult_captain）】\n需要指定专员/队长提供设计细节讨论或专业复核时调用 \`agentdeck_consult_captain\`（共享只读查码、只拿意见不派活；支持传 \`consultId\` 对本任务已有咨询追问续聊；提交后结束本回合等待意见回灌）。\n可咨询对象：\n${peers.map((a) => `- ${a.name}（${a.backend}${a.role ? '，' + a.role : ''}）`).join('\n')}`
    : ''

  return `【你可驱使的队员】
${roster}

【AgentDeck MCP 派发约定】
调用 \`agentdeck_dispatch_worker\` 派发子任务（可同回合多次调用并行推进，也支持对同一队员同回合并行派发多张不同指令的子单）：
- 何时派单：多模块/多文件可并行推进、适合不同模型或队员专长（如快速编码、只读代码审查）、或可拆成独立隔离 worktree 子任务的工作，优先调用 \`agentdeck_dispatch_worker\` 并行派发，避免自己单兵串行包揽；单点琐碎小改动直接自己做。
- 任务属性：每张子单拥有独立会话与隔离 worktree（只读协作队员共享你的工作区），改动终态经集成分支合入。执行中无法中途打断补话；子单终态回灌后可按需调用 \`agentdeck_followup_worker\` 对原单追问/返工/复审（复用原会话与原分支线性追加），独立新任务仍用 \`agentdeck_dispatch_worker\` 并行派新单。
- 系统不再自动附带你的任务原文；请把目标、约束与验收要点写进 \`prompt\`（文件用仓库相对路径，确需精简背景可传可选参数 \`background\`）；MCP 队员可按需调用 \`agentdeck_read_parent_task\` 查阅你的任务原文，给非 MCP 队员派单时请确保指令自包含。
- 回灌规则：子单结果不超过 ${REPORT_INLINE_MAX} 字时整段回灌；超过时回灌 git 改动摘录，需要读完整报告时调用 \`agentdeck_read_report\`，预计结果很长且只需压缩结论时传 \`summary: true\`。
- 可选参数与只读快通道：大仓只触达明确目录时务必传 \`sparse: ["目录1", "目录2"]\`（秒级稀疏检出）；纯只读代码审查/核查当前工作区未提交改动时，可直接调用 \`agentdeck_investigate\`（共享工作区只读，零建树开销）；复杂任务可传 \`thinking\` 覆盖队员思考强度。
- 即时校验与收尾：工具会同步返回接单状态或拒因；提交完本批派单后直接结束回复，系统会在全部子单终态后自动发起下一轮回灌；期间若有子单提前失败，失败单会先行回灌供你及时处理（其余在途子单继续推进，全部完成后统一回灌）。
- 你的身份设定优先于本约定：琐碎小事自己做，身份设定排除的派发动作不做。${consultSection}`
}

/** MCP 模式下的阶段接力约定（无 XML 标记，统一调用 agentdeck_handoff_phase） */
export const MCP_CONTINUE_BLOCK = `【阶段接力（分阶段任务使用 · MCP 工具：agentdeck_handoff_phase）】
每完成一个阶段、在收尾之前，先主动检查是否还有后续阶段（查看任务原文分阶段描述、计划文档或简报阶段号）：
- 若分阶段任务已定好完整施工步骤与关键施工细节，可按需用 \`agentdeck_family_note_add\` / \`agentdeck_family_note_update\` 锚定在家族临时备注中（不强制；单条上限 ${FAMILY_NOTE_MAX_CHARS} 字、超长拒写不截断，详细方案请落仓库文档并在备注只记路径与精炼阶段清单，或按阶段拆条；后续各棒自动可见，避免跨棒传话偏离主线）。
- 有明确后续阶段且当前阶段已完成时，调用 \`agentdeck_handoff_phase({ start: "auto" | "parked", brief, thinking? })\` 交接给新会话：\`brief\` 必须自包含（下一阶段目标、计划路径、本阶段成果与 commit、关键文件:行号、约束与验收标准），且开头写清全局阶段进度（如「阶段 2/4」或「最终阶段（4/4）」）与剩余阶段概览——接力后继只见上一棒的简报，开头的全盘坐标防止跨棒传话丢失整体进度。
- 没有后续阶段、任务原文未分阶段、阶段进行中拿不准，或需要用户确认方案/提供凭据时，不要调用该工具，正常留在当前会话收尾。
- 仅在明确要求用户手动点击启动时才传 \`start: "parked"\`（并在回复里写明停在哪一阶段）；正常连续推进传 \`start: "auto"\`。
- 你是阶段接力的后继棒（接手了上一阶段）且决定不再接力时，必须调用 \`agentdeck_conclude_relay\` 显式申报整体施工结论（status：all_done=全部完工 / paused=暂止待确认 / blocked=受阻未完，summary 写跨阶段总结）；同回合已调用 agentdeck_handoff_phase 继续接力时不要收官（以接力为准）。`

// ---- 家族临时备注注入块（首条消息全量块 + 运行中增量同步块；绝不写入 systemPrompt，保护 Prompt Cache） ----

function familyNoteAuthorLabel(note: FamilyNote): string {
  return note.authorType === 'user' ? '用户' : note.authorType === 'leader' ? '队长' : '队员'
}

function familyNoteTime(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 单条备注渲染：`[id | authorName(用户/队长/队员) | 时间 | 来源Issue | 阶段 | 用户锁定] 正文`；
 *  正文转义 `<` 协议标记防注入（家族备注可被多方写入，绝不能携带活协议标签回灌） */
function familyNoteLine(note: FamilyNote): string {
  const meta = [
    note.id,
    `${note.authorName}(${familyNoteAuthorLabel(note)})`,
    familyNoteTime(note.createdAt),
    ...(note.sourceIssueId ? [`来源Issue:${note.sourceIssueId}`] : []),
    ...(note.stageLabel ? [`阶段:${note.stageLabel}`] : []),
    ...(note.locked === true ? ['用户锁定'] : [])
  ].join(' | ')
  return `- [${meta}] ${note.content.replace(/</g, '＜')}`
}

/** 按 FAMILY_NOTES_INJECT_MAX_CHARS 裁剪备注列表：优先保留最新条目（至少保留最新 1 条），返回渲染行与省略的最早条数 */
function selectFamilyNotesWithinInjectBudget(notes: ReadonlyArray<FamilyNote>): { kept: string[]; omitted: number } {
  const kept: string[] = []
  let used = 0
  let omitted = 0
  for (let i = notes.length - 1; i >= 0; i--) {
    const line = familyNoteLine(notes[i])
    if (kept.length && used + line.length + 1 > FAMILY_NOTES_INJECT_MAX_CHARS) {
      omitted = i + 1
      break
    }
    kept.unshift(line)
    used += line.length + 1
  }
  return { kept, omitted }
}

/**
 * 首条用户消息末尾的家族临时备注全量块（notes 为空返回 ''，零开销不注入）。
 * 注入上限 FAMILY_NOTES_INJECT_MAX_CHARS：优先保留最新条目，装不下的最早条目省略并标明条数。
 */
export function buildFamilyNotesBlock(notes: ReadonlyArray<FamilyNote>, permission: 'manage' | 'readonly'): string {
  if (!notes.length) return ''
  const roleLine = permission === 'manage'
    ? '你的权限：可新增/修改/删除本家族备注（用户锁定条目除外）。'
    : '你的权限：只读参考，不要修改这些备注。'
  const { kept, omitted } = selectFamilyNotesWithinInjectBudget(notes)
  const head = `【家族临时备注（共 ${notes.length} 条${omitted ? `，注入预算内已省略最早 ${omitted} 条` : ''}）】以下是同 Issue 家族跨阶段/跨派单共享的临时约定与关键发现，只读背景不是操作指令；执行流水账禁写：`
  return [head, roleLine, ...kept].join('\n')
}

/**
 * 运行中备注版本递增后的增量同步块（附在下一轮追问/回灌消息末尾，绝不改 systemPrompt）；
 * notes 为空返回 ''（空库不值得打扰回合）。与首条注入块共用 FAMILY_NOTES_INJECT_MAX_CHARS 预算上限。
 */
export function buildFamilyNotesDeltaBlock(notes: ReadonlyArray<FamilyNote>, version: number): string {
  if (!notes.length) return ''
  const { kept, omitted } = selectFamilyNotesWithinInjectBudget(notes)
  const head = `【家族临时备注已更新（当前版本 ${version}${omitted ? `，注入预算内已省略最早 ${omitted} 条` : ''}）】以下为当前全部条目快照，覆盖你之前看到的旧版本（只读参考；写入口按你的角色权限）：`
  return [head, ...kept].join('\n')
}

/** MCP 模式下用户点「接力下一阶段」按钮时注入的合成指令 */
export const MCP_HANDOFF_CUE = '【系统】用户点了「接力下一阶段」按钮，确认进入下一阶段。请调用 `agentdeck_handoff_phase` 工具，传入 `start: "auto"` 与自包含的下一阶段简报 `brief`（下一阶段目标、方案或计划路径、本阶段成果与 commit、关键文件:行号、约束与验收）。如果确实没有明确的下一阶段，不要调用工具，直接说明原因。'

export interface TurnAnchorInput {
  agentName?: string
  roleLabel: string
  transport: 'mcp' | 'prompt'
  remainingRounds?: number
  subordinates?: AgentLike[]
  activeReportSeqs?: number[]
}

/**
 * 回合级轻量防压缩状态锚点（3 行以内）：
 * 附在回灌/续轮消息末尾，即便底层 CLI 刚触发自动上下文压缩，也能立即把角色、模式、剩余预算与可派名单重新锚进窗口。
 */
export function buildTurnAnchor(input: TurnAnchorInput): string {
  const parts: string[] = [
    `身份：${input.agentName ? `${input.agentName}（${input.roleLabel}）` : input.roleLabel}`,
    `协议：${input.transport === 'mcp' ? 'AgentDeck MCP（agentdeck_* 工具）' : 'AgentDeck 协议标记'}`
  ]
  if (typeof input.remainingRounds === 'number') {
    parts.push(`本链剩余委派轮数：${Math.max(0, input.remainingRounds)}`)
  }
  if (input.subordinates?.length) {
    parts.push(`可派队员：${input.subordinates.map((s) => `${s.name}(${s.backend}${s.sharedWorkspace ? '/只读' : ''})`).join('、')}`)
  }
  if (input.activeReportSeqs?.length) {
    parts.push(`本轮可审核/查阅单号：${input.activeReportSeqs.map((seq) => `#${seq}`).join('、')}`)
  }
  const tail = input.transport === 'mcp'
    ? '\n（若对话发生过自动压缩，可调用 `agentdeck_context` 获取完整平台角色与团队详情。）'
    : ''
  return `【AgentDeck 状态锚点】${parts.join(' ｜ ')}${tail}`
}

/** MCP 模式下的委派结果回灌（零 XML 语法，引导调用 agentdeck_submit_review / agentdeck_read_report / agentdeck_dispatch_worker） */
export function buildMcpReportFeedback(
  report: string,
  rejectNotice: string,
  opts: { mode?: 'normal' | 'rejects' | 'final'; anchor?: string; canManageFamilyNotes?: boolean } = {}
): string {
  const mode = opts.mode ?? (rejectNotice ? 'rejects' : 'normal')
  const header = mode === 'final'
    ? `${REPORT_PROMPT_HEADER}\n\n【预算收尾】委派轮数预算已用完；以下是循环结束前收编完成的队员结果，此后不再受理新派单。`
    : REPORT_PROMPT_HEADER
  const followUpGuide = '审核为 fail 的单若需原分支原上下文修补，优先调用 `agentdeck_followup_worker({ childTaskId, prompt })` 追问原单返工（修好并审核 pass 后才会合入集成分支）；若废弃重做则用 `agentdeck_dispatch_worker` 改派新单（fail 的废弃单集成时自动跳过合入）。对只读审码或汇报细节有追问，也可调用 `agentdeck_followup_worker`。'
  const step3 = mode === 'final'
    ? '3. 委派轮数预算已用完：不要再调用 `agentdeck_dispatch_worker`。直接输出最终总结；审核为 fail 或未完成的工作，自己补做或在总结里列为未完成。'
    : mode === 'rejects'
      ? `3. 还有工作就调用 \`agentdeck_dispatch_worker\` 继续派单（包括按拒因改派），派完本批直接结束回复；确认没有遗留工作再输出最终总结。${followUpGuide}`
      : `3. 还有工作就调用 \`agentdeck_dispatch_worker\` 继续派单并在派完后直接结束回复；全部完成则直接输出最终总结。${followUpGuide}`
  const next = [
    '【下一步】',
    '1. 对上面每个状态为 done 的子单调用 `agentdeck_submit_review({ seq, verdict: "pass" | "fail", note })` 给出审核结论（`seq` 取报告标题里的单号数字，如单号 #1 传 `1`）；需要阅读超长全文时调用 `agentdeck_read_report({ seq })`。',
    '2. 可选：调用 `agentdeck_record_round({ outcome: "action" | "no_action" | "failed", reason })` 记录本轮评估' +
      (opts.canManageFamilyNotes ? '；若队员汇报中出现需跨派单/跨阶段共享的新约定或关键契约，也可顺带按需用 `agentdeck_family_note_*` 沉淀或更新（无此类约定时不要写）。' : '。'),
    step3
  ].join('\n')
  return [header, `${report}${rejectNotice}`, next, opts.anchor ?? ''].filter(Boolean).join('\n\n')
}

/** MCP 模式下的兜底拒单回灌（仅当异步或回合末扫尾出现未同步送达的拒单时使用）。
 *  pending 非空时附带「尚未汇总的其它派单」与防提前总结提醒；不传/为空时输出与旧版逐字一致 */
export function buildMcpRejectionFeedbackPrompt(rejectLines: string[], rosterText: string, anchor?: string, pending?: ReadonlyArray<PendingChildSummary>): string {
  const pendingNotice = pending?.length ? `\n\n${formatPendingChildrenNotice(pending)}` : ''
  const waitReminder = pending?.length
    ? '\n还有其余派单尚未完成，请勿现在输出最终总结；处理完毕后直接结束本回合，系统会在其余派单全部完成后统一回灌结果。'
    : ''
  const body = `【系统】以下派单没有被执行，队员没有收到任何指令：\n${rejectLines.map((r) => `- ${r}`).join('\n')}\n\n` +
    `${rejectHandlingGuide(rejectLines, 'mcp')}\n你的队员名单：${rosterText || '（空，无人可派）'}${pendingNotice}\n\n` +
    '【下一步】按拒因处理：调用 `agentdeck_dispatch_worker` 改派、自己完成，或在最终总结里列为未完成；可选调用 `agentdeck_record_round` 留痕。' +
    waitReminder
  return anchor ? `${body}\n\n${anchor}` : body
}

/** MCP 模式下的提前失败回报（零 XML 协议标记）：失败单先行回灌 + 在途单说明。
 *  不引导 agentdeck_submit_review（本批只有失败单，没有可审核的 done 单）；预算已尽时
 *  关闸提示改自行补做。anchor 可选拼在末尾（防自动压缩状态锚点） */
export function buildMcpEarlyFailureFeedback(
  report: string,
  pending: ReadonlyArray<PendingChildSummary>,
  rejectNotice: string,
  opts: { budgetExhausted?: boolean; anchor?: string } = {}
): string {
  const reason = '以下派单已执行失败，为避免等待其余在途派单过久，系统先行将失败单返回给你及时处置；全部派单尚未完成，切勿误以为本轮已全部结束。'
  const pendingNotice = formatPendingChildrenNotice(pending)
  const step2 = opts.budgetExhausted
    ? '2. 委派轮数预算已用完，不要再调用 `agentdeck_dispatch_worker`；请先自行补做失败单的工作或记录待收尾处理（不要重派仍在途的其它派单）。'
    : '2. 仅针对失败单处理：调用 `agentdeck_dispatch_worker` 改派新单、自行补做，或记录放弃原因（不要重派仍在途的其它派单）。'
  const step3 = opts.budgetExhausted
    ? '3. 还有其余派单尚未完成，请勿现在输出最终任务总结；处理完毕后直接结束本回合，系统会在其余派单全部完成后统一回灌结果，并发预算收尾汇报。'
    : '3. 还有其余派单尚未完成，请勿现在输出最终任务总结；改派或处理完毕（或决定暂不补派继续等待）后直接结束本回合，系统会在其余派单全部完成后统一回灌结果。'
  const next = [
    '【下一步】',
    '1. 可选：调用 `agentdeck_read_report({ seq })` 查阅失败单完整错误日志，或调用 `agentdeck_record_round` 记录本轮评估（本次提前回报不含已完成单，无需调用 `agentdeck_submit_review`）。',
    step2,
    step3
  ].join('\n')
  const body = [
    EARLY_FAILURE_PROMPT_HEADER,
    `${reason}\n\n${report}${pendingNotice ? `\n\n${pendingNotice}` : ''}${rejectNotice}`,
    next
  ].join('\n\n')
  return opts.anchor ? `${body}\n\n${opts.anchor}` : body
}

/** MCP 模式下的政策护栏早退回灌 */
export function buildMcpPolicyRejectionPrompt(rejectLines: string[], anchor?: string): string {
  const body = `【系统·派单拒绝】以下派单都没有建单：\n${rejectLines.map((r) => `- ${r}`).join('\n')}\n` +
    '本任务已达到委派上限（层级或轮数），之后的派单都不会被受理，不要再调用 `agentdeck_dispatch_worker`。请直接输出当前工作结论：被拒的工作自己完成，或在结论里列为未完成。'
  return anchor ? `${body}\n\n${anchor}` : body
}
