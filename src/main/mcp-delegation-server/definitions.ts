// tools/list 的工具定义：会话内保持静态稳定，保护 Prompt Cache。
import {
  FAMILY_NOTE_MAX_CHARS,
  RELAY_CONCLUSION_PHASE_MAX_CHARS,
  RELAY_CONCLUSION_PHASES_MAX,
  RELAY_CONCLUSION_SUMMARY_MAX_CHARS
} from '../../shared/family'
import { AGENT_THINKING_VALUES, THINKING_LEVELS, TODO_MAX_CONTENT, TODO_MAX_ITEMS } from '../../shared/types'
import {
  DISPATCH_ATTACHMENT_MAX_ITEMS, DISPATCH_DECISION_REASON_MAX_CHARS, DISPATCH_DECISIONS,
  DISPATCH_DELIVERY_ID_MAX_LENGTH, DISPATCH_TASK_TYPES
} from '../../shared/dispatch-identity'
import { WRITE_SCOPE_MAX_ITEMS } from '../../shared/write-scope'
import {
  EVOLUTION_NAME_MAX_CHARS,
  EVOLUTION_NOTE_MAX_CHARS,
  EVOLUTION_PROMPT_MAX_CHARS,
  EVOLUTION_REASON_MAX_CHARS,
  EVOLUTION_ROLE_MAX_CHARS
} from '../../shared/team-evolution'
import {
  AGENT_WRITABLE_MEMORY_CATEGORIES,
  MEMORY_CATEGORIES,
  WORKSPACE_MEMORY_MAX_CONTENT_CHARS,
  WORKSPACE_MEMORY_MAX_CREATES_PER_RUN,
  WORKSPACE_MEMORY_MAX_REFS,
  WORKSPACE_MEMORY_MAX_TITLE_CHARS
} from '../../shared/workspace-memory'
import {
  INNER_COUNCIL_CONTEXT_MAX_CHARS,
  INNER_COUNCIL_MAX_MEMBERS_MAX,
  INNER_COUNCIL_MAX_ROUNDS,
  INNER_COUNCIL_MEMBER_NAME_MAX_CHARS,
  INNER_COUNCIL_MEMBER_PROMPT_MAX_CHARS,
  INNER_COUNCIL_MIN_MEMBERS,
  INNER_COUNCIL_TOPIC_MAX_CHARS
} from '../../shared/inner-council'
import { BORROW_MODES, BORROW_PROMPT_MAX_CHARS, BORROW_REASON_MAX_CHARS } from '../../shared/borrow'
import { RELAY_PLAN_MAX_CHARS, RELAY_PLAN_NEXT_STEP_MAX_CHARS, RELAY_PLAN_REASON_MAX_CHARS } from '../relay-plan'
import { REPORT_INLINE_MAX } from '../prompts/delegation'
import { MANAGED_BRANCH_PREFIX } from '../git/paths'
import type { McpToolDefinition, ActiveRunEntry } from './types'
import { TUNE_WORKER_QUERY_MAX_CHARS } from '../worker-tune'
import { AGENTDECK_MCP_TOOLS, CONFIRM_DELIVERY_REASON_MAX_CHARS } from './tool-names'
import { MAX_REPORT_CHUNK_CHARS, DEFAULT_REPORT_CHUNK_CHARS, WRITE_SCOPE_ITEM_MAX_LENGTH } from './args'
import { TEAM_COLLAB_BLOCKER_MAX_CHARS, TEAM_COLLAB_EVIDENCE_MAX_CHARS } from '../team-collab/tools'
import { memoryBudgetDefinition, supportsMemoryBudget } from './tools/memory-budget'
import { browserToolDefinition } from './tools/browser'
import { deliveryToolDefinitions } from './tools/delivery'

export function buildToolDefinitions(entry: ActiveRunEntry): McpToolDefinition[] {
  const snap = entry.binding.getContextSnapshot()
  const tools: McpToolDefinition[] = [
    {
      name: AGENTDECK_MCP_TOOLS.context,
      description: '只读查询角色、工作区和能力。压缩后或名单、预算、编号不确定时查一次。activeReports 给出本批审核资格，readableReports 列出可读报告。不要轮询进度。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    }
  ]
  if (entry.binding.todo) tools.push({
    name: AGENTDECK_MCP_TOOLS.todo,
    description: '读取或更新当前任务待办。{} 读取，todos 整表替换，空数组清空。',
    inputSchema: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          maxItems: TODO_MAX_ITEMS,
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', minLength: 1, maxLength: TODO_MAX_CONTENT },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] }
            },
            required: ['content', 'status'],
            additionalProperties: false
          }
        }
      },
      additionalProperties: false
    }
  })
  if (entry.binding.memoryBudget && supportsMemoryBudget(snap.roleKind)) {
    tools.push(memoryBudgetDefinition(snap.roleKind === 'leader'))
  }
  if ((snap.roleKind === 'worker' || snap.roleKind === 'leader' || snap.roleKind === 'solo') && entry.binding.readRelayMail) tools.push({
    name: AGENTDECK_MCP_TOOLS.readGuidance,
    description: '读取待处理的用户指导和当前需求版本。收到后用 ackIds 确认，优先处理更正，避免轮询。',
    inputSchema: { type: 'object', properties: { ackIds: { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 200 } } }, additionalProperties: false }
  })
  if (snap.canReadParentTask === true && entry.binding.readParentTask) tools.push({
    name: AGENTDECK_MCP_TOOLS.readParentTask,
    description: '子单缺少背景时分页查阅上级原文。仅供参考，以【子任务指令】为准。hasMore 为真时沿用 scope，将 nextOffset 传给 offset。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['parent', 'root'], description: '默认 parent（直属上级任务），root 为顶层原始任务' },
        offset: { type: 'integer', minimum: 0, description: '起始字符偏移，默认 0' },
        limit: { type: 'integer', minimum: 200, maximum: MAX_REPORT_CHUNK_CHARS, description: `本次读取字符数，默认 ${DEFAULT_REPORT_CHUNK_CHARS}，上限 ${MAX_REPORT_CHUNK_CHARS}` }
      },
      additionalProperties: false
    }
  })
  if (snap.canAskUser && entry.binding.askUser) tools.push({
    name: AGENTDECK_MCP_TOOLS.askUser,
    description: '关键决定需要用户拍板时弹出选项栏。相关问题合并为一次调用。受理后立即结束回复，等待答案回灌，不重复提问、不同时接力或收官。无头模式禁用 CLI 原生交互提问。',
    inputSchema: { type: 'object', properties: {
      title: { type: 'string', maxLength: 200, description: '简短的决策主题' },
      description: { type: 'string', maxLength: 2000, description: '用户做决定所需的背景和影响' },
      questions: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'object', properties: {
        question: { type: 'string', minLength: 1, maxLength: 200 }, options: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', properties: { label: { type: 'string', minLength: 1, maxLength: 200 }, description: { type: 'string', maxLength: 2000 }, recommended: { type: 'boolean' } }, required: ['label'], additionalProperties: false } },
        multiSelect: { type: 'boolean', description: '允许同时选多项，默认单选' },
        allowCustom: { type: 'boolean', description: '默认开启自定义补充，传 false 关闭' }
      }, required: ['question', 'options'], additionalProperties: false } }
    }, required: ['questions'], additionalProperties: false }
  })

  const dynamicRoster = entry.initialDynamicRoster
  const roster = entry.initialSubordinates
  const workerNames = roster.map((worker) => worker.name)
  const hasInvestigation = (snap.hasInvestigateTool ?? snap.canInvestigate) && roster.length > 0
  const workerTarget = dynamicRoster
    ? { type: 'string', description: `填队员名称。初始队员有${workerNames.join('、')}。调整编制或借调临时队员后查 agentdeck_context 的 delegation.subordinates` }
    : { type: 'string', enum: workerNames, description: '从名单选择队员名称' }
  if (snap.roleKind === 'leader' && roster.length > 0) {
    const rosterDesc = roster
      .map((s) => `${s.name}（${s.backend}${s.role ? '，' + s.role : ''}${s.sharedWorkspace ? '，只读共享不改文件' : ''}${s.note ? '，' + s.note : ''}）`)
      .join('；')
    const dispatchAfterClause = entry.collabProtocol === 'b1'
      ? '派完可继续不产生写入的只读工作，做完结束回复，不轮询。'
      : '本批派完结束回复，不轮询。'
    tools.push({
      name: AGENTDECK_MCP_TOOLS.dispatchWorker,
      description: `异步派单，同一队员可并行接收不同子单。各单写入范围避免重叠。${hasInvestigation ? '只读核查优先用 agentdeck_investigate。' : ''}${dynamicRoster ? '初始名单（变更后查 agentdeck_context）' : '可派队员'}有${rosterDesc}。pending：accepted=true 已受理，false 待核对，切勿当作失败重复派发。${dispatchAfterClause}失败单可能先回灌，其余仍在执行。`,
      inputSchema: {
        type: 'object',
        properties: {
          to: workerTarget,
          deliveryId: {
            type: 'string', minLength: 1, maxLength: DISPATCH_DELIVERY_ID_MAX_LENGTH,
            description: '重试沿用原编号和参数'
          },
          prompt: {
            type: 'string',
            description: '写目标、可改范围、约束和验收。用仓库相对路径。不再自动附带上级原文。'
          },
          background: { type: 'string', description: '补充必要背景' },
          attachments: {
            type: 'array', maxItems: DISPATCH_ATTACHMENT_MAX_ITEMS,
            description: '附件身份和版本',
            items: { type: 'object', properties: {
              id: { type: 'string' },
              version: { type: 'string' }
            }, required: ['id', 'version'] }
          },
          reason: {
            type: 'string',
            description: '派单理由，显示在时间线'
          },
          summary: {
            type: 'boolean',
            description: `报告超 ${REPORT_INLINE_MAX}字需总结时设 true。`
          },
          sparse: {
            type: 'array',
            items: { type: 'string' },
            description: '稀疏检出目录前缀。省略走全量。'
          },
          thinking: {
            type: 'string',
            enum: [...THINKING_LEVELS],
            description: '本单思考档位'
          },
          taskType: {
            type: 'string',
            enum: [...DISPATCH_TASK_TYPES],
            description: '可选：任务类型，仅用于统计'
          },
          writeScope: {
            type: 'array',
            items: { type: 'string', maxLength: WRITE_SCOPE_ITEM_MAX_LENGTH },
            maxItems: WRITE_SCOPE_MAX_ITEMS,
            description: '本单相对路径或尾/目录前缀（仅预警）'
          },
          leaderWriteScope: {
            type: 'array',
            items: { type: 'string', maxLength: WRITE_SCOPE_ITEM_MAX_LENGTH },
            maxItems: WRITE_SCOPE_MAX_ITEMS,
            description: '领队本批改动范围（格式同上）'
          }
        },
        required: ['to', 'prompt'],
        additionalProperties: false
      }
    })

    // submit_review 保持会话内静态暴露（schema 不嵌动态单号），避免跨轮改写前缀破坏 Prompt Cache；
    // 未产生报告前或单号无效时由 executeToolCall 返回明确 isError 说明。
    tools.push({
      name: AGENTDECK_MCP_TOOLS.submitReview,
      description: '审核本批 activeReports 中 reviewable=true 的委派单。只记录结论，收尾时合入。fail 不能撤销已合入的改动。调查和咨询无需审核。',
      inputSchema: {
        type: 'object',
        properties: {
          seq: { type: 'integer', minimum: 1, description: '子单号数字（例如单号 #1 传 1；见回灌消息或 agentdeck_context）' },
          verdict: { type: 'string', enum: ['pass', 'fail'], description: '审核结论：pass 或 fail' },
          note: { type: 'string', description: '可选：一句话说明通过理由或退回原因' }
        },
        required: ['seq', 'verdict'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.mergeReviewed,
      description: '立即合入已审核通过的交付并逐份返回结果。仅在需要基于合入后的代码验证或继续派单时调用，否则收尾时自动合入。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    })

    // agentdeck_confirm_delivery 仅供挂了核对端口的领队（TaskRunner 按权限装配）：
    // schema 保持静态（不嵌动态单号/分支），分支/版本合法性在 tools/call 运行时校验 + 绑定端核对。
    if (!snap.teamCollab && entry.binding.confirmDelivery) tools.push({
      name: AGENTDECK_MCP_TOOLS.confirmDelivery,
      description: `自动合入冲突人工处置后的对账申报：按交付来源分支与核对给出的版本核对或记录人工处置，不执行合入、不清理分支。disposition=applied 表示已按原样应用（可附 version 精确核对，禁止 reason）；resolved/superseded 表示人工解决/改写替代（必附 version 与去空 reason）。返回 pending 时按回传的 paths 与 version 人工应用，完成后用同一 branch 和该 version 先传 applied 核对，再按真实情况决定是否 resolved/superseded。`,
      inputSchema: {
        type: 'object',
        properties: {
          branch: {
            type: 'string', minLength: 1,
            description: `交付来源分支（${MANAGED_BRANCH_PREFIX} 开头，取自交付回执、回灌消息或 agentdeck_context）`
          },
          disposition: {
            type: 'string', enum: ['applied', 'resolved', 'superseded'],
            description: 'applied=已按原样应用到工作区（可选 version 核对，禁止 reason）；resolved=人工解决并保留现内容；superseded=改写替代原交付（两者必附 version 与 reason）'
          },
          version: {
            type: 'string', pattern: '^[0-9a-f]{64}$',
            description: '来源分支上次核对给出的版本（小写 64 位十六进制）；resolved/superseded 必填，applied 可选用于精确核对'
          },
          reason: {
            type: 'string', maxLength: CONFIRM_DELIVERY_REASON_MAX_CHARS,
            description: `仅 resolved/superseded 必填：人工改写或替代的理由（去空非空，最多 ${CONFIRM_DELIVERY_REASON_MAX_CHARS} 字符）；applied 禁止携带`
          }
        },
        required: ['branch', 'disposition'],
        additionalProperties: false
      }
    })

    // followup_worker 与 submit_review/read_report 同规：schema 不含动态单号/队员名/id，
    // 跨回合 tools/list 逐字节稳定（保护 Prompt Cache）；目标子单合法性在 tools/call 运行时校验，
    // 拒因附带 followableChildren 列表供当场纠偏。
    tools.push({
      name: AGENTDECK_MCP_TOOLS.followupWorker,
      description: '仅续办本次运行已派出的原单，如补改或复核。查 agentdeck_context 的 delegation.followableChildren，选 canFollowUp=true 的 childTaskId。调查单不可追问。独立工作用 agentdeck_dispatch_worker。同单合并为一条指令，受理后结束回复等回灌。',
      inputSchema: {
        type: 'object',
        properties: {
          childTaskId: { type: 'string', description: '复制回灌 [子单标识] 的 childTaskId，不填数字 seq 或 reportId' },
          prompt: { type: 'string', description: '本轮追问指令（在原单上下文上继续：目标、专属约束、验收要点；文件一律写仓库相对路径，不要重做首轮已完成的工作）' },
          reason: { type: 'string', description: '可选：一句话说明追问原因（展示在任务时间线，便于人理解调度）' },
          summary: { type: 'boolean', description: `预计报告超过 ${REPORT_INLINE_MAX} 字且需要压缩结论时设为 true` },
          thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '仅覆盖本次追问的思考强度' }
        },
        required: ['childTaskId', 'prompt'],
        additionalProperties: false
      }
    })
  }

  // agentdeck_read_report 向所有具备回灌能力的 leader / solo / 会议发言宿主静态暴露（会话注册时冻结，避免中途能力翻转破坏 Prompt Cache）
  if (entry.initialHasFeedbackCapability) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.readReport,
      description: '分页读完整报告。委派用数字 seq，咨询、会议、调查或借调用 reportId，二选一。编号来自回灌或 agentdeck_context 的 readableReports。hasMore 为真时沿用编号，将 nextOffset 传给 offset。',
      inputSchema: {
        type: 'object',
        properties: {
          seq: { type: 'integer', minimum: 1, description: '可选（与 reportId 二选一）：委派子单号数字（例如单号 #1 传 1）' },
          reportId: { type: 'string', description: '可选（与 seq 二选一）：回灌报告编号（如咨询 cns_1_r1、脑内会议 ccl_1_m1_r2、只读调查 inv_1、编外借调 brw_1）' },
          offset: { type: 'integer', minimum: 0, description: '可选：起始字符偏移，默认 0' },
          limit: { type: 'integer', minimum: 200, maximum: MAX_REPORT_CHUNK_CHARS, description: `可选：本次读取字符数，默认 ${DEFAULT_REPORT_CHUNK_CHARS}，上限 ${MAX_REPORT_CHUNK_CHARS}` }
        },
        additionalProperties: false
      }
    })
  }

  if (snap.roleKind === 'leader') {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.recordRound,
      description: '可选，在时间线记录领队评估。action 表示继续推进，no_action 表示结果已齐，failed 表示受阻。记录不会派单、审核或结束任务。',
      inputSchema: {
        type: 'object',
        properties: {
          outcome: { type: 'string', enum: ['action', 'no_action', 'failed'], description: '本轮评估结果' },
          reason: { type: 'string', description: '一句话说明本轮结果与下一步打算' },
          dispatchDecision: { type: 'string', enum: [...DISPATCH_DECISIONS], description: '可选：本次需求的分工决定' },
          dispatchReason: { type: 'string', maxLength: DISPATCH_DECISION_REASON_MAX_CHARS, description: '可选：一句业务原因，显示在时间线' }
        },
        required: ['outcome', 'reason'],
        additionalProperties: false
      }
    })
  }

  if (entry.initialCanConsultTool) {
    const peerNames = entry.initialConsultPeers.map((p) => p.name)
    const peerDesc = entry.initialConsultPeers.map((p) => `${p.name}（${p.backend}${p.role ? '，' + p.role : ''}）`).join('；')
    const dynamicConsult = entry.initialDynamicConsult
    tools.push({
      name: AGENTDECK_MCP_TOOLS.consultCaptain,
      description: `向指定专员发起 1v1 只读咨询或专业复核，只取意见。${dynamicConsult ? '初始对象' : '对象'}有${peerDesc}${dynamicConsult ? '（审批新增顾问后查 agentdeck_context.consult.peers）' : ''}。受理后结束回复等回灌，默认等确认，auto 模式直接执行。`,
      inputSchema: {
        type: 'object',
        properties: {
          to: dynamicConsult
            ? { type: 'string', description: `咨询对象名称（初始有${peerNames.join('、')}；新增顾问后查 agentdeck_context.consult.peers），续聊须与原对象一致` }
            : { type: 'string', enum: peerNames, description: '咨询对象名称，续聊须与原对象一致' },
          prompt: { type: 'string', description: '自包含的咨询问题或追问内容（背景 + 需要对方确认的设计细节）' },
          reason: { type: 'string', description: '可选：一句话说明讨论议题（展示在确认条与卡片头部）' },
          consultId: { type: 'string', description: '新议题省略。续聊从 agentdeck_context 的 consult.activeConsults 选同一对象且 canContinue=true 的 consultId。同一 ID 不并发，失效时可能另开咨询' },
          thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '仅覆盖本次咨询的思考强度' }
        },
        required: ['to', 'prompt'],
        additionalProperties: false
      }
    })
  }

  if (hasInvestigation) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.investigate,
      description: '向名下队员派发只读调查或代码审查，核查当前工作区及未提交改动。共享现场，不建 worktree、不改文件。调查单不审核、不可追问。办公室仅会议发言时可用。一次列全问题，提交完本批结束回复等回灌。',
      inputSchema: {
        type: 'object',
        properties: {
          to: workerTarget,
          prompt: { type: 'string', description: '写明待核实问题、范围和证据要求，如仓库相对路径与行号' },
          reason: { type: 'string', description: '可选：调查目的' },
          thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '仅覆盖本次调查的思考强度' }
        },
        required: ['to', 'prompt'],
        additionalProperties: false
      }
    })
  }

  // 施工计划登记：可接力的顶层领队（首棒/后继棒皆可）——领队自主分阶段施工的建档入口，受理即落盘
  if (snap.canHandoff) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.registerRelayPlan,
      description: '分阶段施工（或持续施工）开工前登记一次施工计划（阶段划分、每阶段任务与验收标准），宿主受理即建档并开启持续施工；计划因用户新要求或实际发现而调整时再次调用即更新（保留历史版本）。用户明确要求仅讨论、暂停或停止时不要调用。',
      inputSchema: {
        type: 'object',
        properties: {
          plan: { type: 'string', minLength: 1, maxLength: RELAY_PLAN_MAX_CHARS, description: `施工计划：阶段划分、每阶段任务与验收标准（多行纯文本，上限 ${RELAY_PLAN_MAX_CHARS} 字，超长拒登；详案落仓库文档后只登记路径与阶段清单）` },
          reason: { type: 'string', minLength: 1, maxLength: RELAY_PLAN_REASON_MAX_CHARS, description: '本次登记/更新的原因（如：接单时划分阶段 / 用户修改了需求）' },
          nextStep: { type: 'string', maxLength: RELAY_PLAN_NEXT_STEP_MAX_CHARS, description: '可选：当前下一步' }
        },
        required: ['plan', 'reason'],
        additionalProperties: false
      }
    })
  }

  if (snap.canHandoff) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.handoffPhase,
      description: '仅当前阶段完成且下一阶段明确时升阶。未完且上下文紧张用 mode:"context" 续做，不计完工。受理后结束回复。',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['phase', 'context'], description: '同阶段续做用 context' },
          start: { type: 'string', enum: ['auto', 'parked'], description: 'auto 自动启动，parked 等用户启动' },
          brief: { type: 'string', description: '自包含简报，写明目标、计划路径、验证增量、剩余事项、关键文件和约束' },
          thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '思考强度' }
        },
        required: ['start', 'brief'],
        additionalProperties: false
      }
    })
  }

  // 阶段接力收官申报：仅接力后继与持续施工首阶段注册；普通首棒/子单/会议零噪音
  if (snap.canConcludeRelay === true) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.concludeRelay,
      description: '停止接力时申报整体结果，并在回复中总结跨阶段交付。同回合已调用 agentdeck_handoff_phase 时以接力为准，收官会被忽略。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['all_done', 'paused', 'blocked'], description: '整体施工总状态：all_done=全部完工；paused=暂止待确认；blocked=受阻未完' },
          summary: { type: 'string', minLength: 1, maxLength: RELAY_CONCLUSION_SUMMARY_MAX_CHARS, description: '跨阶段交付、验证结果与未完成项' },
          completedPhases: { type: 'array', maxItems: RELAY_CONCLUSION_PHASES_MAX, items: { type: 'string', maxLength: RELAY_CONCLUSION_PHASE_MAX_CHARS }, description: '已完成阶段' },
          remainingPhases: { type: 'array', maxItems: RELAY_CONCLUSION_PHASES_MAX, items: { type: 'string', maxLength: RELAY_CONCLUSION_PHASE_MAX_CHARS }, description: '待完成阶段' }
        },
        required: ['status', 'summary'],
        additionalProperties: false
      }
    })
  }

  if (snap.familyNotePermission === 'manage' && entry.binding.familyNotes) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.familyNoteAdd,
      description: `仅为同一 Issue 家族追加跨阶段计划或跨派单约定。默认不写，已有同主题备注用 agentdeck_family_note_update。单条上限 ${FAMILY_NOTE_MAX_CHARS} 字，超长拒写。长方案记文档路径和阶段清单。`,
      inputSchema: {
        type: 'object',
        properties: {
          content: {
            type: 'string',
            maxLength: FAMILY_NOTE_MAX_CHARS,
            description: `备注正文（精简、可直接执行/遵守；单条上限 ${FAMILY_NOTE_MAX_CHARS} 字，超长将被拒写）`
          }
        },
        required: ['content'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.familyNoteUpdate,
      description: `按 noteId 替换整条家族备注，保留仍有效的约定。用户锁定不可改，超过 ${FAMILY_NOTE_MAX_CHARS} 字拒写。`,
      inputSchema: {
        type: 'object',
        properties: {
          noteId: { type: 'string', description: '要更新的备注 id（见首条消息的家族临时备注块）' },
          content: {
            type: 'string',
            maxLength: FAMILY_NOTE_MAX_CHARS,
            description: `新的备注正文（单条上限 ${FAMILY_NOTE_MAX_CHARS} 字，超长将被拒写）`
          }
        },
        required: ['noteId', 'content'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.familyNoteDelete,
      description: '按 noteId 删除本家族已失效的临时约定。用户锁定不可删。',
      inputSchema: {
        type: 'object',
        properties: {
          noteId: { type: 'string', description: '要删除的备注 id（见首条消息的家族临时备注块）' }
        },
        required: ['noteId'],
        additionalProperties: false
      }
    })
  }

  if (entry.binding.workspaceMemory) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.memoryRead,
      description: '已知 id 时批量读取工作区记忆及变动文件。drifted 或 broken 表示可能过时，先核对源码。',
      inputSchema: {
        type: 'object',
        properties: {
          ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 20,
            description: '要读取的记忆条目 id 列表'
          }
        },
        required: ['ids'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.memorySearch,
      description: '不知道 id 时按关键词或分类查工作区记忆，返回正文和鲜度。写入前可查同类条目，避免重复。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '可选：空格分隔关键词（同时匹配 id/标题/正文/关联路径）' },
          category: { type: 'string', enum: [...MEMORY_CATEGORIES], description: '可选：按分类过滤（pitfall/decision/preference/context）' }
        },
        additionalProperties: false
      }
    })
    if (snap.roleKind !== 'worker' && snap.roleKind !== 'council' && snap.roleKind !== 'consult') {
      tools.push({
        name: AGENTDECK_MCP_TOOLS.memoryUpsert,
        description: `跨任务保存工作区经验。默认不写，3 类值得写 1 条，不必过度保守。pitfall 记实证踩坑，decision 记源码看不出的硬约束，preference 记用户明确偏好。禁止写架构介绍或改动流水。优先按旧 id 更新，每次运行最多新建 ${WORKSPACE_MEMORY_MAX_CREATES_PER_RUN} 条。context 仅用户维护，pinned 不可覆盖。`,
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '可选：更新既有条目时填原 id；新建时可省略由系统生成 slug，或指定小写字母/数字/._- 组成的稳定 id' },
            category: { type: 'string', enum: [...AGENT_WRITABLE_MEMORY_CATEGORIES], description: '分类：pitfall=真实踩坑；decision=源码推断不出的硬约束；preference=用户明确纠正或强调的偏好；context 仅用户维护' },
            title: { type: 'string', maxLength: WORKSPACE_MEMORY_MAX_TITLE_CHARS, description: '一句话索引标题' },
            content: { type: 'string', maxLength: WORKSPACE_MEMORY_MAX_CONTENT_CHARS, description: '写明触发条件、根因或约束、正确做法' },
            refs: {
              type: 'array',
              items: { type: 'string' },
              maxItems: WORKSPACE_MEMORY_MAX_REFS,
              description: `推荐：最多 ${WORKSPACE_MEMORY_MAX_REFS} 个仓库相对路径（涉及具体源码文件时尽量填，用于自动锚定与检测代码漂移）`
            }
          },
          required: ['category', 'title', 'content'],
          additionalProperties: false
        }
      })
      tools.push({
        name: AGENTDECK_MCP_TOOLS.memoryDelete,
        description: '核实后删除已失效的工作区记忆。仍有参考价值时更新原条目。用户 pinned 条目不可删。',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '要删除的记忆条目 id' },
            reason: { type: 'string', description: '可选：一句话说明删除原因（用于任务时间线留痕）' }
          },
          required: ['id'],
          additionalProperties: false
        }
      })
    }
  }

  if (snap.roleKind === 'leader' && entry.binding.teamEvolution) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.workerReviews,
      description: '只读查询队员近期通过率和退回评语，供选人和调优参考。审核本批交付用 agentdeck_submit_review。',
      inputSchema: {
        type: 'object',
        properties: {
          worker: { type: 'string', description: '可选：按队员名或 id 筛选；省略返回名下全部队员战绩' },
          scope: { type: 'string', enum: ['workspace', 'all'], description: '可选：workspace=仅看当前工作区（默认），all=全部历史' }
        },
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.cloneWorker,
      description: '从现有队员派生专职分身，继承后端、模型和预设，同回合可派单。仅本项目使用选 workspace，跨项目复用选 global。',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: '源队员名称或 id（必须在你的可驱使名单里）' },
          name: { type: 'string', maxLength: EVOLUTION_NAME_MAX_CHARS, description: '新队员名称，用于派单' },
          role: { type: 'string', maxLength: EVOLUTION_ROLE_MAX_CHARS, description: '专长或岗位' },
          systemPrompt: { type: 'string', maxLength: EVOLUTION_PROMPT_MAX_CHARS, description: '长期职责、工作规范与约束，单次任务要求写入派单指令' },
          note: { type: 'string', maxLength: EVOLUTION_NOTE_MAX_CHARS, description: '供领队选人时参考的备注' },
          scope: { type: 'string', enum: ['global', 'workspace'], description: 'global=全局专职（所有项目可用）；workspace=仅当前工作区专属' },
          sharedWorkspace: { type: 'boolean', description: '可选：true 表示只读共享协作，不建隔离 worktree' },
          thinking: { type: 'string', enum: [...AGENT_THINKING_VALUES], description: '分身的默认思考强度' },
          reason: { type: 'string', description: '可选：一句话说明为何派生此专职队员（用于时间线留痕）' }
        },
        required: ['from', 'name', 'systemPrompt', 'scope'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.tuneWorker,
      description: '为名下未锁定的派生队员提交调优提案，用户在 Agent 管理确认保存后生效。',
      inputSchema: {
        type: 'object',
        properties: {
          worker: { type: 'string', minLength: 1, maxLength: TUNE_WORKER_QUERY_MAX_CHARS, description: '要调优的派生队员名称或 id' },
          name: { type: 'string', minLength: 1, maxLength: EVOLUTION_NAME_MAX_CHARS, description: '新名称' },
          role: { type: 'string', maxLength: EVOLUTION_ROLE_MAX_CHARS, description: '新专长或岗位' },
          systemPrompt: { type: 'string', minLength: 1, maxLength: EVOLUTION_PROMPT_MAX_CHARS, description: '修订后的完整系统提示词' },
          note: { type: 'string', maxLength: EVOLUTION_NOTE_MAX_CHARS, description: '修订后的选人备注' },
          thinking: { type: 'string', enum: [...AGENT_THINKING_VALUES], description: '可选：调整默认思考强度' },
          reason: { type: 'string', maxLength: EVOLUTION_REASON_MAX_CHARS, description: '可选：一句话说明本次调优依据（如针对近期审核退回问题）' }
        },
        required: ['worker'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.retireWorker,
      description: '删除名下未锁定的派生队员。删除最后一个全局替代者会自动恢复原型。仅隐藏原型用 agentdeck_toggle_prototype。',
      inputSchema: {
        type: 'object',
        properties: {
          worker: { type: 'string', description: '要退役的派生队员名称或 id' },
          reason: { type: 'string', description: '可选：退役原因' }
        },
        required: ['worker'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.togglePrototype,
      description: '在本队停用或恢复通用原型。停用须已有基于它的全局派生队员，仅有 workspace 分身不够。',
      inputSchema: {
        type: 'object',
        properties: {
          prototype: { type: 'string', description: '通用原型队员名称或 id' },
          active: { type: 'boolean', description: 'false=停用（隐藏），true=恢复启用' }
        },
        required: ['prototype', 'active'],
        additionalProperties: false
      }
    })
  }

  if (entry.initialCanBorrowTool) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.borrowWorker,
      description: '借用编外（未分配给你的）成员；首次须用户人工审批、不自动通过，批准后在本 Issue（含阶段接力）内成为临时队员，后续可直接派单/调查免重复审批。可借调名单与剩余次数查 agentdeck_context.borrow。默认 readonly 共享工作区只读；edit 建隔离 worktree 改代码（仅限非只读共享成员；已获只读资格再申请 edit 须一次权限升级审批）。受理后结束回复等待审批与结果回灌。',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: '要借调的编外成员名称或 id（从 agentdeck_context.borrow.availableAgents 中选择）' },
          mode: { type: 'string', enum: [...BORROW_MODES], description: 'readonly=共享工作区只读审码/调研（默认，不改文件）；edit=隔离 worktree 可改代码（仅限非只读共享成员，审批条将醒目标注高权限）' },
          prompt: { type: 'string', maxLength: BORROW_PROMPT_MAX_CHARS, description: '自包含的任务指令（目标、范围、约束与验收；文件用仓库相对路径）' },
          background: { type: 'string', description: '可选：补充必要背景，执行要求写入 prompt' },
          reason: { type: 'string', maxLength: BORROW_REASON_MAX_CHARS, description: '可选：一句话说明为何需要借调该成员（展示在人工审批条，便于用户拍板）' },
          sparse: { type: 'array', items: { type: 'string' }, description: '可选（仅 edit 模式有效）：大仓稀疏检出目录前缀列表' },
          summary: { type: 'boolean', description: `预计报告超过 ${REPORT_INLINE_MAX} 字且需要压缩结论时设为 true` },
          thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '仅覆盖本次借调的思考强度' }
        },
        required: ['to', 'prompt'],
        additionalProperties: false
      }
    })
  }

  if ((snap.roleKind === 'leader' || snap.roleKind === 'solo') && snap.canConveneCouncil && entry.binding.innerCouncil) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.conveneCouncil,
      description: '自己分裂为分身做自我红队/多视角研判，全部分身只读且继承自身后端与模型；人数上限与剩余次数查 agentdeck_context.innerCouncil，借编外成员改用 agentdeck_borrow_worker。分身看不到原任务，topic 与 context 须自包含；常规改动直接执行不必开会。同回合不派单，受理后结束回复等纪要。',
      inputSchema: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            maxLength: INNER_COUNCIL_TOPIC_MAX_CHARS,
            description: '待决问题及判断标准'
          },
          context: {
            type: 'string',
            maxLength: INNER_COUNCIL_CONTEXT_MAX_CHARS,
            description: '所有分身需要的背景、约束与关键文件路径'
          },
          rounds: {
            type: 'integer',
            minimum: 1,
            maximum: INNER_COUNCIL_MAX_ROUNDS,
            description: '讨论轮数：1=各自独立研判一轮（默认）；2=第1轮独立表态 + 第2轮看到彼此观点后交叉质询收敛（至少2人时生效）'
          },
          members: {
            type: 'array',
            minItems: INNER_COUNCIL_MIN_MEMBERS,
            maxItems: INNER_COUNCIL_MAX_MEMBERS_MAX,
            description: `分身列表（至少 ${INNER_COUNCIL_MIN_MEMBERS} 位，单场实际人数上限见 agentdeck_context.innerCouncil.maxMembersPerCouncil）；每位分身的 name 不可重复`,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', maxLength: INNER_COUNCIL_MEMBER_NAME_MAX_CHARS, description: '分身角色名称（如「架构审视」「严格红队」，代表你自己分裂出的独立立场）' },
                prompt: { type: 'string', maxLength: INNER_COUNCIL_MEMBER_PROMPT_MAX_CHARS, description: '分配给该分身的独立视角、核查重点和证据要求' },
                thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '该分身的思考强度' }
              },
              required: ['name', 'prompt'],
              additionalProperties: false
            }
          }
        },
        required: ['topic', 'members'],
        additionalProperties: false
      }
    })
  }

  // 浏览器工具在会话注册时冻结（initialHasBrowserTool / initialBrowserReadOnly），
  // rebind 与中途设置开关均不改写 tools/list（保护 Prompt Cache）；未挂接或角色不支持时不暴露。
  if (entry.initialHasBrowserTool) tools.push(browserToolDefinition(entry.initialBrowserReadOnly))

  tools.push(...deliveryToolDefinitions(entry, snap))
  const collabRole = entry.binding.teamCollab?.role
  if (snap.teamCollab) applyTeamCollabDescriptions(tools)
  if (collabRole === 'coordinator') tools.push(...teamCoordinatorDefinitions())
  if (collabRole === 'captain') tools.push(teamBlockDefinition())

  return tools
}

/** 协作任务的派单、审核与合入语义与普通任务不同，只在协作会话改写说明。 */
function applyTeamCollabDescriptions(tools: McpToolDefinition[]): void {
  for (const tool of tools) {
    if (tool.name === AGENTDECK_MCP_TOOLS.submitReview) {
      tool.description = '审核本批 activeReports 中 reviewable=true 的委派单。只记录结论，通过后须调用 agentdeck_merge_reviewed 显式合入。调查和咨询无需审核。'
    } else if (tool.name === AGENTDECK_MCP_TOOLS.mergeReviewed) {
      tool.description = '合入已审核通过的交付并逐份返回结果。联合攻坚不论全局自动合入开关都须显式调用。'
    } else if (tool.name === AGENTDECK_MCP_TOOLS.dispatchWorker) {
      const properties = tool.inputSchema.properties as Record<string, Record<string, unknown>>
      properties.writeScope.description = '本单相对路径或尾/目录前缀（硬限制）。省略继承整组范围；空数组、非法或超范围项整单拒绝'
    }
  }
}

const planVersionSchema = { type: 'integer', minimum: 0, description: 'agentdeck_context.teamCollab.planVersion' }

function teamCoordinatorDefinitions(): McpToolDefinition[] {
  const paths = { type: 'array', items: { type: 'string' }, description: '仓库相对精确路径或尾/目录' }
  const text = { type: 'array', items: { type: 'string' } }
  return [
    {
      name: AGENTDECK_MCP_TOOLS.teamPlan,
      description: '总协调提交或改版联合攻坚计划。每位协作队长一组，依赖无环、写入范围互斥、共享文件唯一归属。改版撤销旧审核与验证；有在途、已集成或待核对时拒绝。',
      inputSchema: {
        type: 'object',
        properties: {
          expectedVersion: planVersionSchema,
          plan: {
            type: 'object',
            properties: {
              groups: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { captainId: { type: 'string' }, responsibility: { type: 'string' }, acceptance: text, dependsOn: text, writeScope: paths },
                  required: ['captainId', 'responsibility', 'acceptance', 'dependsOn', 'writeScope']
                }
              },
              coordinatorScope: paths,
              sharedFiles: paths
            },
            required: ['groups', 'coordinatorScope', 'sharedFiles']
          }
        },
        required: ['expectedVersion', 'plan'],
        additionalProperties: false
      }
    },
    {
      name: AGENTDECK_MCP_TOOLS.teamVerify,
      description: '总协调在全部组集成后记录最终验证。sha 须是托管集成树干净的当前 HEAD，evidence 写实际执行的命令与结果。有待处理派单或合入时拒绝。',
      inputSchema: {
        type: 'object',
        properties: {
          planVersion: planVersionSchema,
          sha: { type: 'string', description: '完整提交号' },
          evidence: { type: 'string', minLength: 1, maxLength: TEAM_COLLAB_EVIDENCE_MAX_CHARS }
        },
        required: ['planVersion', 'sha', 'evidence'],
        additionalProperties: false
      }
    }
  ]
}

function teamBlockDefinition(): McpToolDefinition {
  return {
    name: AGENTDECK_MCP_TOOLS.teamBlock,
    description: '协作队长登记本组阻塞，主 Issue 立即可见，其他组继续。不会中途向总协调汇报。',
    inputSchema: {
      type: 'object',
      properties: {
        planVersion: planVersionSchema,
        blocker: { type: 'string', minLength: 1, maxLength: TEAM_COLLAB_BLOCKER_MAX_CHARS, description: '阻塞原因与需要的协助' }
      },
      required: ['planVersion', 'blocker'],
      additionalProperties: false
    }
  }
}
