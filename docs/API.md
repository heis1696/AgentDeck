# AgentDeck API 文档
> ✅ 校验于 `6b2f038` / v0.22.0-hot.19（2026-09-19 文档审计）

> 📡 **差异注记（2026-09-19 对照源码盘点，基线 `6b2f038` / v0.22.0-hot.19）**：本篇正文以 v0.13.x 为叙述基准、未重写；IPC 面已按 `src/preload/index.ts` 全量复核——**141 个调用点 / 20 个域**（与 docs/graph/INVENTORY.md 口径一致）。差异清单：
>
> **① 正文缺失、代码已存在（共 70 个调用点）**
>
> | 域 | 缺失内容 | 现处代码 |
> |---|---|---|
> | `meetings` | 整域：list / get / readTurns / getTurn / memberExecutions / retryMirrors / createRoom / getDoc / act / exportDoc / start / pause / resume / interject / cancel / delete + onUpdated / onDeleted（0.16.0 会议模式） | `src/preload/index.ts:130` |
> | `updates` | 整域 6 个：getState / check / apply / applyAll / rollback + onState（0.19.0 热更） | `src/preload/index.ts:207` |
> | `sidecar` | 整域 4 个：status / sync / reconnect + onStatus | `src/preload/index.ts:197` |
> | `mcp` / `hooks` / `plugins` / `marketplaces` / `sources` | 扩展模块五域共 31 个（0.15.0 Extensions Hub，设计见 EXTENSIONS-HUB.md） | `src/preload/index.ts:237-285` |
> | `goals` | 6 个：snapshots / decisions / approveEvolution / evolve / evolveStep / rollback（目标规格进化） | `src/preload/index.ts:106-111` |
> | `agents` | 5 个：draft / improve / evaluate / importMd / exportMd（锻造师，0.19–0.20） | `src/preload/index.ts:179-183` |
> | `skills` | 4 个：installFromUrl / searchOnline / installOnline / openExternal（skills.sh 在线安装） | `src/preload/index.ts:226-231` |
> | `tasks` | 1 个：fileDiff（0.22.0 编辑详情 git 权威 diff） | `src/preload/index.ts:51` |
> | `worktrees` | 1 个：prune | `src/preload/index.ts:30` |
>
> **② 正文有、代码已不存在（0.18.0 移除收件箱）**：§1.3 的 `notifications` / `markNotificationRead` 与 §2.3 的 `Notification` 类型均已删除。
>
> **③ 契约形状变化**：`PresetInfo` 增 `protocol?`（anthropic/openai 线协议）；`AppSettings` 增调优字段（turnIdleTimeoutMs / permissionTimeoutMs / maxRetryAttempts / retryBackoffMs / delegateMaxRounds / delegateMaxTotalRounds / delegateMaxDepth / doomLoopThreshold / worktreeMaxAgeDays）与 `updateFeedUrl?`；`Task` 增 `unavailableReason? / worktree? / backgroundRunning? / workVersion? / dedupeKey?`；`WorktreeInfo` 增 `replay?`（子单基线回放元数据 `{commitSha, files, at}`——子分支 tip 即回放提交、digest/集成基线指向它）；`TaskGitSnapshot` 增 `headSha?`（scope=integration 快照采集时点的分支 HEAD，finalizer 跨轮保留的观测依据）；`followUp` opts 增 `collectFinal? / wait?`；Goal 族增 GoalSpecSnapshot / GoalSpecDecision / GoalApprovalSnapshot；新增 Meeting（`src/shared/meeting.ts`）、锻造（`src/shared/forge.ts`）、扩展（`src/shared/extensions.ts`）与热更类型族。
>
> 精确签名以 `src/shared/contracts.ts` 与 `src/preload/index.ts` 为准。


> 对齐 v0.13.x。本文描述四层接口：渲染层 IPC 桥（`window.agentdeck`，契约定义在 `src/shared/contracts.ts`）、主进程内部模块、后端适配器接口（扩展点）、委派/目标协议。

---

## 1. 渲染层 IPC 桥（`window.agentdeck`）

> 产品层以 Issue/Run 为中心；Task API 保留给本地执行器和旧数据兼容。一个 Issue 可以拥有多个 Run，Run 结束后会生成报告评论。

preload 以 `contextBridge` 暴露，全部经 `ipcRenderer.invoke/on` 与主进程通信。TypeScript 契约：`src/shared/contracts.ts` 的 `AgentDeckApi` 接口；渲染层组件经 `src/renderer/src/task-service.ts`（任务操作单一入口）调用，不直接拼装 IPC payload。全部写入口在 main 侧接收 `unknown` 并经 `ipc-validation.ts` 校验。

> **启动就绪屏障（`app:ready`）**：主进程 `initMain`（`src/main/index.ts`）先建窗口再水合数据面（sidecar 握手、TaskStore/IssueStore 装载、启动对账、IPC 注册）。`app:ready` 是唯一先于 `createWindow` 注册的 handler；preload 的 invoke 封装层把**所有** invoke 排队在该屏障之后（30s 超时或屏障调用失败即放行，退化为直接调用的既有行为），渲染层组件无需感知启动时序。广播推送（`on*` 订阅）不受屏障影响。

### 1.1 任务 `bridge.tasks`

| 方法 | 签名 | 说明 |
|---|---|---|
| `list` | `() => Promise<Task[]>` | 全量任务，按创建时间倒序 |
| `get` | `(id) => Promise<Task \| null>` | 单个任务 |
| `events` | `(id, afterSeq = 0) => Promise<TaskEvent[]>` | 增量读执行日志（seq > afterSeq，上限 5000 条） |
| `create` | `(input: TaskCreateInput) => Promise<Task>` | 创建并按 `startNow` 决定是否立即入队。`input: { title, prompt, workdir, backend?, agentId?, handoff?, memoryBudget?, startNow?, trigger? }`。`agentId` 优先于 `backend`；领队身份由该 agent 的 `subordinates` 决定；`startNow: false` 落为 parked（等 `start` 手动拉起）。相同 `dedupeKey` / `requestId` / `idempotencyKey` 的重放复用原任务，不解除停放；启动已有任务需显式调用 `start` |
| `start` | `(id) => Promise<IpcResult>` | 启动 queued 任务（含 parked 和排队解卡）；接力任务记录本阶段人工启动确认并传入首回合，不代表工具权限或其他审批已获批准 |
| `cancel` | `(id, reason?) => Promise<IpcResult>` | 取消排队/运行中任务；**级联取消其运行中子任务**（级联属系统取消，不打标）。`reason` 回执契约：`undefined` = 系统取消不打标；string（含空串）= 用户主动打断——非空 trim 后 ≤500 字符记「用户打断：\<原因\>」，空记「用户打断（未填写原因）」；文案写入任务 `error` 字段并落时间线 status 事件，cancelled 子单经委派报告正文「状态 cancelled: \<error\>」回灌领队 |
| `followUp` | `(id, content, opts?: { relay?: boolean }) => Promise<IpcResult>` | 在已完成任务会话上追问（done/failed/cancelled 均可）；无活跃会话走 resume（dsh ACP 无跨进程 resume，重启后追问会新建会话）。`relay: true` 仅由「接力下一阶段」按钮传入；若已有非取消后继则复用，queued 后继按人工确认启动，不重复建单 |
| `delete` | `(id) => Promise<IpcResult>` | 删除任务及日志（连带子任务），回收名下委派 worktree，并连带清理任务与子单在主仓库根 `.agentdeck-reports/` 的报告副本；运行中拒绝 |
| `retry` | `(id) => Promise<IpcResult>` | 清空结果/会话/attempt 重置为 queued 重跑 |
| `move` | `(id, status) => Promise<IpcResult>` | 看板拖动的状态流转；`validateMove`（shared/taskflow）校验合法性，→ running 仅限 queued 且解除 parked |
| `rewind` | `(id, toSeq) => Promise<IpcResult>` | 兼容旧调用，提示升级并使用检查点，保留事件和用量 |
| `rename` | `(id, title) => Promise<Task \| null>` | 重命名（≤120 字符） |
| `pendingPermissions` | `(taskId) => Promise<PublishedPermission[]>` | 只读待审批快照；旧 preload 可无此方法，渲染层能力检测后使用 |
| `respondPermission` | `(reply: PermissionReply) => Promise<IpcResult>` | 仅接受单一对象，必须同时匹配 `brokerId`、`requestToken` 和原始选项能力。超时自动拒绝 |

> 待发送追问队列与立即发送（`enqueueFollowUp` / `updatePendingFollowUp` / `removePendingFollowUp` / `sendFollowUpNow`）、一键跳过后台等待（`completeBackgroundWait`），以及 `bridge.familyNotes` / `bridge.quotaWidget` / `bridge.onNavigate` 三个新增域，通道与语义详见 §10。

订阅类（返回取消函数）：

| 方法 | 回调参数 | 触发时机 |
|---|---|---|
| `onUpdated` | `(task: Task)` | 任务目录与生命周期变更。全量快照携带当前运行阶段 |
| `onRuntimeStatus?` | `({ taskId, status, runtimeStatus })` | `task:runtime-status` 仅更新运行中或排队任务的阶段。按任务与 run 归属校验，用 `runtimeStatus.revision` 比较主进程内的投递顺序，终态和删除清除缓存 |
| `onDeleted` | `(id: string)` | 任务删除 |
| `onEvent` | `(taskId, event: TaskEvent)` | 实时执行日志推送 |
| `onEventsInvalidated` | `(taskId: string)` | 本地事件缓存失效，需全量重拉 |
| `onFocusTask` | `(id: string)` | 系统通知点击 → 聚焦该任务 |
| `onPermission` | `(taskId, req: PublishedPermission)` | 请求及结束通知；`requestedAt` / `expiresAt` 为代理时钟，`requestToken` 标识本次请求，`resolution` 为 answered / expired / cancelled / invalidated 时撤下对应请求 |

权限选项按后端提供的标识、文案及范围展示。无拒绝选项时仍可明确拒绝；未知或矛盾的允许选项不能获得授权。渲染层保留提交失败的请求、恢复重新打开任务后的待审批快照，并在子任务侧栏提供相同的审批入口。每次发布都包含主进程生成的 `brokerId`、独立的 `requestToken` 和时间戳。界面以两者共同匹配快照与结束通知，原始请求号只在主进程内使用。

#### Windows 内存额度

「设置 → 常规 → 执行 → 内存保护」保存全局 `memoryBudget`，缺省或传 `null` 使用自动值。普通和快捷创建任务都可在「内存额度」里选择「仅本任务」。桌面 IPC 和 sidecar 的 `tasks.create`、`issues.create` 省略此字段时跟随全局，显式传 `null` 会被拒绝。

自定义值只接收 `{ processGiB, treeGiB }` 两个数字，单位为 GiB，允许小数。单进程至少 1 MiB，整树不得小于单进程，换算字节不能超过 `Number.MAX_SAFE_INTEGER`。提高上限会增加耗尽系统提交量的风险。任务覆盖保存在原 Task 上，幂等重放不改值，子单、接力、fork 和 Goal 阶段不继承。外部建单禁止传入内部申请凭据 `memoryBudgetRequest`。

### 1.2 队伍 `bridge.agents` 与预设 `bridge.presets`

| 方法 | 签名 | 说明 |
|---|---|---|
| `agents.list` | `() => Promise<AgentInfo[]>` | 全部队员 |
| `agents.save` | `(list: AgentInfo[]) => Promise<AgentInfo[]>` | 整表保存（校验 name 与 backend），落 `userData/agents.json` |
| `agents.listTuneProposals()` | `agents:tune-list` | 读取内存提案和各字段的前后值，类型见 `src/shared/worker-tune.ts` |
| `agents.onTuneProposalsChanged(cb)` | `agents:tune-changed` | 只通知主窗重新读取，无正文。返回取消订阅函数 |
| `agents.saveTuneProposal(id, baseVersion)` | `agents:tune-save` | 人工确认后按预览版本保存，成功返回修订号。过期返回 `stale: true` |
| `agents.discardTuneProposal(id)` | `agents:tune-discard` | 放弃提案，不写入名册或修订 |
| `agents.models` | `(backend) => Promise<AgentModelCatalog>` | 平台模型目录：`{ backend, source: 'catalog'\|'freeform', default?, models[] }` |
| `presets.list / save` | `PresetInfo[]` 读写 | API 预设（`{ id, name, baseURL, apiKey, note? }`，全局连接档案、不绑定平台），落 `userData/api-presets.json` |
| `presets.newId` | `() => Promise<string>` | 生成预设 id |
| `presets.models` | `(presetId) => Promise<AgentModelCatalog>` | 经预设连通探测拉模型目录 |

**队员调优**　领队通过 `agentdeck_tune_worker` 为自己名下未锁定、在当前工作区可用的派生队员提议修改。只接收 `worker`、`reason` 及五个可调字段 `name / role / systemPrompt / note / thinking`。未知键和安全键一律拒绝，包括 `sharedWorkspace: false`。参数校验一次列出错误，任一错误都不产生提案。成功回执含 `pending: true`，主进程内存最多保留 64 条，重启后清空。

用户在「Agent 管理 → 团队编制」查看差异，再确认保存。三个请求只接受主窗口主框架。保存时主进程在串行操作内复核提案、基准、当前配置、归属、权限及重名情况，只应用已预览的字段差异。冲突后放弃旧提案并重新提议。已保存的修订可以通过工作台原有历史回滚。

`AgentInfo`：`{ id, name, backend, model?, presetId?, thinking?, thinkingProtocol?, sharedWorkspace?, note?, color, role?, systemPrompt?, subordinates?: string[], consultants?: string[], derivedFrom?, ownerLeaderId?, workspaceKeys?: string[], locked?: boolean, mutedPrototypes?: string[], isPublic?: boolean, isLeader?: boolean }`

- `backend ∈ { zcode, claude, codex, opencode, dsh, agy }`
- `subordinates` 非空 → 领队（获得委派能力）；`model` 钉死模型覆盖；`presetId` 绑定 API 预设连接
- `consultants` 可咨询的专员 id 列表（1v1 专项讨论、共享只读查码获取设计建议）：不再依赖 `isCaptainLike` 隐式推断，任意非系统 Agent 均可配置；允许与 `subordinates` 重叠；保存时经 `normalizeAgents` 去重并剔除自引用、系统内置 Agent 与已删除 id（详见 §11）
- `sharedWorkspace` 只读共享工作区标记：`true` 时派发不建隔离 worktree，直接在当前工作区只读检查与汇报（常用于专职审码/调查队员）
- `isPublic` 公共队员标记：`true` 时自动进入每位队长（见 `isLeaderLikeAgent`）的有效队员名单——显式 `subordinates` ∪ 公共成员，由 `resolveSubordinateIds` 去重合并、**不写进各队长数组**，取消标记即从所有队长名单移除；普通单兵/专员不因此变成队长；停用成员与工作区作用域仍由 `isSubordinateActiveForLeader` 过滤；系统内置 Agent 强制剥离该标记（`src/shared/team-evolution.ts`）
- `isLeader` 是显式队长标记。名下已有队员或定位含队长/领队（含 `captain` / `leader`）时仍默认认定为队长。设为 `true` 后，普通定位且无专属队员的 Agent 也会被认定为队长，并自动纳入公共队员。系统内置 Agent 强制剥离该标记。
- `thinking` 思考强度档位（`auto | off | low | medium | high | xhigh | max`，空 = 平台默认）；`auto` 由系统内置分诊师（`ag_triage`）按任务难度动态定档（`opencode` 暂不支持，走其配置文件 variants）
- `thinkingProtocol` 思考协议（该模型/CLI 的思考档位词表，见 `src/shared/thinking.ts` 协议表）：空/`'auto'` = 按后端与模型名自动判断（CLI/注册表公布的档位 > 协议表模型名推断）；协议表 id（`glm-5.4` / `glm-5.2` / `glm-legacy` / `openai-gpt6` / `openai-gpt5` / `claude-effort` / `gemini` / `agy-effort` / `deepseek` / `kimi` / `openai-compatible`）；或 `'custom:low,high'` 自定义档位列表（逗号/斜杠/竖线分隔或 JSON 数组，从低到高）。档位下发前经通用换算器就近换算（只降不升；请求关而协议无关闭档时落到最低思考档）
- `bridge.triage`：动态思考强度评估域，含 `triage.assess(input: TriageAssessInput) => Promise<TriageAssessResult>` 与 `triage.cancel(requestId: string) => Promise<{ ok: boolean }>`（前端两道 2s 悬浮确认条在阶段 1 到期或点击「立即评估」后显式调用，阶段 1 严禁偷跑）
- `TaskCreateInput` / `IssueCreateInput` / `tasks.followUp(id, content, opts)` 支持透传 `thinking?: ThinkingLevel`、`thinkingSource?: ThinkingSource`、`thinkingReason?: string`、`skipTriage?: boolean`；`Task` 同步持久化这四个字段用于时间线留痕、徽章提示与重试/停滞升档安全网

### 1.3 Issue / Run `bridge.issues`

| 方法 | 签名 | 说明 |
|---|---|---|
| `create` | `(input: IssueCreateInput) => Promise<Issue>` | `{ title, description, workdir, agentId?, backend?, handoff?, continuousRelay?, memoryBudget?, startNow?, trigger? }`；按 `startNow` 创建首个 assignment Run。旧客户端传入的 `titleAuto` 会被忽略 |
| `transferPreview` | `(sourceTaskId: string) => Promise<IssueTransferPreview>` | 只读预览。成功时返回 `previewRevision`、运行状态、子单数量和待答标记。若来源过期且最新执行唯一，返回 `ok: false` 和 `latestTaskId`，由用户选择切换并重取预览 |
| `transfer` | `(input: IssueTransferInput) => Promise<IssueTransferResult>` | 新建转接必须回传预览对应的 `sourceTaskId` 和 `previewRevision`。停止在途执行另需 `stopRunning` 确认。收到 `stalePreview` 时重新预览并清除停止确认。待答问卷和队列随事务转移，先处理问题再启动，手动停放仍需显式启动 |
| `list` / `get` | | 读取 Issue 工作队列 |
| `runs` / `comments` | `(issueId) => Promise<Run[] \| Comment[]>` | 读取执行历史与 Issue 时间线 |
| `update` | `(id, patch: { priority?, labels?, dueDate?, status? }) => Promise<Issue \| null>` | 更新工作流状态、优先级、标签或截止日期 |
| `addComment` | `(id, content) => Promise<Comment \| null>` | 留下评论；内容中的 `@agent` 会在同一 Issue 上创建 mention Run |
| `notifications` | `(unreadOnly = false) => Promise<Notification[]>` | 收件箱读取 |
| `markNotificationRead` | `(id) => Promise<{ ok }>` | 标记已读 |
| `onUpdated` 订阅 | `({ taskId, issueId, issue, run, revision?, commentsVersion? })` | `issues:updated` 直接提供 Issue 和本次 Run。按 `revision` 丢弃旧推送，按 Run ID 合并历史。`commentsVersion` 仅供判等，空评论为 `"0"`，版本变化时单独读评论 |

### 1.4 目标模式 Goal mode（`bridge.goals`）

Goal 是绑定**真实 Issue** 的持久长时程目标（v2 起不再创建独立「目标」或合成 Issue）。在 Issue 详情内开启目标模式后，agent 每轮结束自动续聊自省推进，直到完成条件全部达成或护栏触发；执行复用 TaskRunner、权限、workdir 边界与委派协议。

| 方法 | 说明 |
|---|---|
| `list` / `get` | 读取 `userData/goals/index.json` 中的目标 |
| `create(input)` | `GoalCreateInput = { text, issueId, completionConditions[], stopConditions[], maxRuns, maxDurationMs, workdir, agentId?, backend?, startNow? }`；`issueId` **必填**（空串报错）；创建后「收养」该 Issue 现有最新 Task 作为阶段任务（无 Task 则建首个并注入目标模式块） |
| `runs(id)` / `checkpoints(id)` | 读取轮次记录与每轮 checkpoint（状态脊柱） |
| `start` / `pause` / `continue` / `resume` / `cancel` | 共享目标状态机校验的生命周期命令；`continue` 对最新 Task 触发续轮（优先同会话续聊） |
| `checkpoint(id, input)` | 持久化人工 checkpoint：`{ summary, completedConditions[], incompleteConditions[], nextPlan, blockers[] }` |
| `delete(id)` | 清除目标模式：非终态先停任务，级联删除目标及其全部 runs/checkpoints，广播 `onDeleted`；任何状态（含已取消/已完成/失败）都可清，面板回到可重新开启的空态 |
| `onUpdated` / `onDeleted` 订阅 | 目标变更/删除广播（看板 🎯 徽标与面板即时摘除） |

自动推进语义：每轮 Task 终态（含失败/取消）→ 解析 checkpoint envelope 落盘（runId 幂等）→ 预算/停止条件/连续失败护栏决策 → 续轮**优先同会话续聊回灌**（`runner.followUp`，不重开上下文）；后端未注入续聊或 Task 无 `sessionId` 时**兜底新建 Task**（prompt 与首次推进同一构造器：目标 + 上次 checkpoint 简报 + 完成/停止条件 + 目标模式协议块——新会话看不到之前的上下文）。完成条件逐条对照原文全部达成 → goal completed、Issue 自动归档 done。重启恢复：active → `waiting_user`，需显式 continue，绝不静默续跑。

委派单审核（maker/checker）：委派结果回灌后，领队须对每个 done 单输出审核标记 `<review of="#单号" verdict="pass|fail" note="…"/>`——pass → 对应 Issue 看板自动归档 done；fail → 标 blocked 并由领队改派/修复；未出结论的单保持人工审核（不改状态）。匹配与剥离规则见 §5。

**协议标记一览**（委派/目标模式共用的协议标记）：

| 标记 | 用途 |
|---|---|
| `<delegate to="…" reason="…">…</delegate>` | 委派子任务（领队能力协议，详见 §5.1） |
| `<round outcome="action\|no_action\|failed" reason="…"/>` | 每轮收尾自评，运行时截获留痕并从展示文本剥除 |
| `<continue start="auto\|parked">…</continue>` | 阶段边界换新会话接力（简报自包含），一般推进不硬切会话 |
| `<review of="#单号" verdict="pass\|fail" note="…"/>` | 委派单审核结论：pass → 看板归档 done；fail → blocked（详见 §5.1） |

### 1.5 自动化 `bridge.automations`

| 方法 | 说明 |
|---|---|
| `list` | 全部定时自动化（`Automation`） |
| `create(input)` | `{ name, prompt, workdir, agentId?, scheduleMinutes, output: 'issue'\|'run_only', enabled }`；`run_only` 只留执行日志不建 Issue |
| `update(id, patch)` / `delete(id)` | 修改/删除（删除即时生效） |
| `runNow(id)` | 立即触发一次，返回 `{ ok, error?, task? }` |

调度在主进程：15s tick 扫描到期项，以 `autopilot` 触发创建任务并入队。

### 1.6 技能库 `bridge.skills`（共享目录）

技能资产存放在 AgentDeck 共享目录（默认 `~/.agentdeck`，`settings.sharedDir` 可改），以标准 `SKILL.md`（YAML frontmatter + Markdown 正文）为单元，目录内附加文件随安装一起拷贝。

| 方法 | 说明 |
|---|---|
| `list` | `{ root: string, skills: SkillMeta[] }`（root 为共享目录实际路径） |
| `get(name)` | `SkillDetail`（去 frontmatter 后正文 + 目录内全部文件） |
| `save(name, { description, body, originName? })` | 新建/重命名保存（重名自动 `-2` 后缀） |
| `delete(name)` | 删除技能目录 |
| `import(sourcePath)` | 从目录或单文件导入（目录须含 SKILL.md；无 frontmatter 也能导入） |
| `targets()` | 安装目标与同步状态：`{ targets: SkillTarget[], states: Record<targetId, Record<skillName, SyncState>> }`，`SyncState = 'in-sync'\|'outdated'\|'missing'` |
| `install(name, targetId)` / `uninstall` | 安装/卸载到目标目录（整目录拷贝，逐字节比较 CRLF 归一） |
| `openDir` | 在系统文件管理器打开共享目录 |

内置安装目标：`~/.claude/skills`、`~/.codex/skills`、`~/.zcode/skills`、跨工具共享位 `~/.agents/skills`。目录参数由主进程注入、`path.relative` 逃逸校验。

### 1.7 运行时与用量 `bridge.runtimes` / `bridge.analytics`

| 方法 | 说明 |
|---|---|
| `runtimes.snapshot()` | `RuntimeSnapshot[]`：每个注册后端的健康快照（`online/offline/degraded/unknown`、版本、activeTaskCount、checkedAt）；运行时与 agent 解耦，多个 agent 可共享一个运行时 |
| `analytics.summary(input?: { since?, until? })` | `AnalyticsSummary`：总量/按后端/按队员的 token、成本、时长、成败计数，以及失败分类聚合 |

用量明细遵循 `src/shared/usage-breakdown.ts`。`TaskUsage` 和各级汇总可携带互斥的 `freshInput / cacheRead / cacheWrite / visibleOutput / reasoning`。Codex 的输入已含缓存读，DSH 原始输入需要加回缓存读，OpenCode 的推理独立于输出。只报总量的记录不推算分项。全局缓存命中率按 `cacheRead / cacheInputTokens` 计算，分母只计有缓存读遥测的输入。费用覆盖率按 `tasksWithCost / runs` 计算，实报零美元也计入覆盖。分母不足时展示未知。Claude 先按模型和会话计算增量，`totals.modelUsage` 仅汇总可归属的模型明细。

价格投影见 `src/shared/usage-pricing.ts`。每美元等于 10¹² pico。支持的十进制费用可在事件聚合时用 `bigint` 差分、相加，落盘的 `TaskUsage.reportedCostPicoUsd` 和 IPC 中的 `pico` 都是非负十进制整数字符串。旧版 `costUsd` 保持兼容。来源若已转成浮点数，只能保留读到的数值精度，无法还原原始账单丢失的末位。无法精确表示时省略精确字段。

- `pricing.reportedCost` 只计客户端实报。`estimatedApiEquivalent` 只计模型、用量和单价均能核对的任务，另带 `pricingVersion`。两者各有 `currency: 'USD'`、`pico` 和 `coverage: { covered, total }`。未知省略，实报零保留。用量页分别展示，不相加。
- `boardReturnHundredths` 是主进程将看板内估算总额除以套餐价、乘 100 后向下取整的字符串。例如 `"624"` 显示「仅 AgentDeck 内，至少 6.24 倍」。要求完整匹配的账期、单账号、明确归属、完整定价覆盖和同币种正套餐价。零下限不展示。目录与归属只能由可信调用方提供给 `buildAnalytics`，现有生产 IPC 只接收时间范围，未接入价格目录或套餐，也不会触发切号。
- `endedByHour` 是任务结束活跃度，按本地周日 0 到周六 6、小时 0 到 23 返回非空桶。只统计有 `endedAt` 的成功、失败或取消任务，排除会议容器。`byDay/byHour` 仍把整份任务用量归入结束时间，缺失时依次取开始和创建时间。

主进程调用独立 Node 进程读取原生记录。Codex 与 Claude 的 JSONL 断点写入 `userData/billing-checkpoints/`，按任务、运行、回合、会话、来源和时间窗隔离。校验来源身份、解析版本、首段摘要、大小、修改时间及上个完整记录边界，只在换行处推进字节偏移。截断、替换或校验失败会重读。源文件只读，断点不保存消息正文。共享会话与重试任务使用事件兜底，异步对账提交前复核归属。

任务属性中的逐轮上下文仅保留当前运行最近 24 个有采样的回合，同轮取最后有效请求，未知上限只给 token 数。元数据更新、累计费用用量和标为 `aggregateFallback` 的整轮回填不生成采样点。从头重跑清空历史。

自动化表单的「草稿预演」仅从内存草稿生成配置摘要，不运行已保存任务的 `dryRun`，也不探测实时配额、目录或 Git。预演不能改写权限或熔断策略。草稿或工作区变更使预演失效，确认时复用原表单保存路径。

### 1.8 设置与工具

| 方法 | 说明 |
|---|---|
| `bridge.settings.get() / set(patch)` | `AppSettings` 读写，见 §2.6；`sharedDir` 变更即切换技能库根目录 |
| `bridge.settings.onUpdated(cb)` | 设置变更广播（主题跟随等） |
| `bridge.settings.probe()` | zcode 综合探测（含 node 运行时解析结果与搜索路径） |
| `bridge.pickDir()` | 系统目录选择框，取消返回 `''` |
| `bridge.workspace.gitSummary(dir)` | 目录 git 概览（`WorkspaceGitSummary`：分支/领先落后/暂存·未暂存·未跟踪计数/最近提交）；非仓库 `ok:false code:'not-a-repo'` 灰态，坏目录 `bad-dir`，git 失败 `git-failed`，一律不 reject。派单页与任务详情「当前工作区」状态卡的数据源 |
| `bridge.workspace.listEntries(dir, subdir)` | 目录清单（`WorkspaceEntriesResult`：@ 文件引用补全数据源）——subdir 必须相对且不越出 base（`..`/绝对路径/盘符差异全拒）；重目录名单跳过（node_modules/.git/dist/out 等）、单目录上限 500 截断；目录在前文件在后、不区分大小写字典序 |
| `bridge.workspace.readFile(dir, path)` | 只读工作区相对路径，校验 realpath。文本上限 512 KiB。按文件签名识别的 PNG、JPEG、GIF、WebP 上限 10 MiB，返回 `image: { mime, base64 }`。其他二进制返回 `ok:true code:'binary'`，超限返回 `too-large`。 |
| `bridge.workspace.resolveLinks(dir, paths, fresh?)` | 批量核实聊天里的文件引用（单次最多 200 条），返回与入参等长的 `WorkspaceFileLink \| null`。原路径存在直接返回，否则按文件索引做后缀唯一匹配；不存在、同名多份或越界返回 `null`。`dir` 为已删除的托管工作树时退回主仓库；指向已归池或移除的工作树的路径，改认主仓库同一位置的文件。`fresh` 为真时重建索引，用于点击与回合推进后的复核。 |
| `bridge.workspace.previewMeta(dir, path)` | 桌面级全类型文件预览元数据（`WorkspacePreviewMeta`）：校验 realpath 防越界，返回文件分类（`html`/`jsx`/`markdown`/`pdf`/`image`/`svg`/`video`/`audio`/`csv`/`json`/`docx`/`xlsx`/`code`/`binary`）、MIME、大小、修改时间、同目录图片列表，以及 `127.0.0.1` 随机端口预览静态服务直出 URL（支持 HTTP Range 206 流式与 HTML 控制台桥）。 |
| `bridge.workspace.registerSandbox(input)` | 注册单文件沙箱 HTML（含 HTML / SVG / 离线 React 18 JSX/TSX 编译产物）至主进程 `PreviewStaticServer` 隔离回环源（LRU 上限 32 项、4 MiB 上限），返回 `/s/<id>` 跨源沙箱 URL。 |
| `bridge.workspace.revealFile(dir, path)` / `openExternalFile(dir, path)` | 经 realpath 锁定在 `dir` 内，在系统文件管理器中定位或用系统默认应用打开（`openExternalFile` 拦截 `.exe`/`.bat`/`.cmd`/`.ps1`/`.sh` 等可执行程序与脚本）。 |
| `bridge.workspace.previewWatch(dir, path)` / `previewUnwatch(watchId)` / `onFileChanged(cb)` | 轻量监听预览中文件的磁盘修改（防抖 250ms 推送 `workspace:file-changed`，窗口销毁自动回收）。 |
| `bridge.workspace.devServerDetect(dir)` / `devServerStatus(dir)` / `devServerStart(dir, script)` / `devServerStop(dir)` / `onDevServerUpdated(cb)` | 探测工作区 `package.json` 的前端开发脚本（Vite / Next / Nuxt / Astro / CRA / Webpack 等），经用户显式确认后启动受管子进程，实时嗅探本地 `http://localhost:<port>` 地址与日志，停止或应用退出时按整棵进程树清理。 |
| `bridge.openWebPreview(url, rootId?)` | 主窗口主框架通过 `web-preview:open` 在独立窗口打开 HTTP(S) 网页。可绑定原任务的草稿槽。首次加载失败时 Promise 拒绝，窗口保留重试入口。 |
| `bridge.onWebPreviewMaterial(cb)` | 监听 `web-preview:material`，仅确认后发送 `{ rootId, prompt }`，返回取消订阅函数。用户切换任务不改变接收草稿。 |
| `bridge.openPath(target)` | 只放行 http(s) URL 与本地已存在路径 |
| `bridge.notify(title, body)` | 主进程系统通知（点击聚焦窗口并广播 `task:focus`） |

#### 网页选区材料

独立网页窗口的「选取元素」支持点选、拖框、方向键与 Enter，Esc 可取消。主进程在隔离世界移除遮罩，等待两帧，再从独立视图截图。选区包含敏感字段、嵌入内容或无法核查的控件时会拒绝截图。用户在本地工具栏预览裁剪结果、选择器、精简 HTML、可见文本和样式，可重选或补充说明。**图片和画布中的私人信息仍须人工检查**。

只有确认后才通过会议材料的图片写入函数在系统临时目录创建独立截图。网页资料和图片路径置于带随机标识的不可信边界内。绑定任务时追加到原任务未发送草稿，浏览历史时追加到浏览前的草稿。未绑定任务时由用户明确选择复制提示词。不会自动提交，预览静态服务器保持只读。

---

### 1.9 Git 工作台的交付历史 `bridge.gitUi`

进入 **Git 工作台 → 任务交付 → 历史整理与恢复**。没有待合入项时也可以打开。工作树页列出可整理项和保留原因，默认不选中。选中后确认，结果按成功、跳过和失败分别统计。归档与记录页独立列出已验证的快照、保留记录和异常原因。选定一份归档并确认「恢复到新目录」后，界面会显示新目录的绝对路径。

方法返回 `Promise<GitUiResult<T>>`，完整字段见 `src/shared/git-ui/types-history.ts`。

| 方法 | 成功数据 | 约束 |
|---|---|---|
| `previewDeliveryHistory(dir)` | `DeliveryHistoryPreview` | 读取已知仓库。索引副本与临时对象写入隔离目录，预览不触发任务对账、归档、工作树释放或侧车清扫 |
| `organizeDeliveryHistory({ dir, expectedHeadSha, expectedBranch, versions, confirmed: true })` | `DeliveryHistoryResult` | 回传预览中的目标提交、分支和 1 至 100 个不重复的来源版本。检查每项的 `status`、`reason` 和 `detail`，一次成功调用仍可能有部分失败 |
| `restoreDeliveryArchive({ dir, taskId, version, confirmed: true })` | `{ path: string }` | 按任务持久记录重新验证归档，在系统临时目录新建 detached 工作树。调用方不能指定目标路径、分支或恢复引用 |

**交付与清理分开记录。** 工作区对账按来源基线（有领队回放时从回放提交起算）到交付快照逐路径检查。未提交时，`integration.workspaceApplied` 可使已应用来源退出待合入统计，`pendingBranches` 仍保留来源。撤销后重新核对，取消该次自动重试资格。提交后按目标历史核销。审核通过本身不代表已经合入。

运行中的领队可对本轮交付调用 `agentdeck_confirm_delivery`。先用 `applied` 触发实测。收到 `pending` 时按返回路径核对，带原版本重试。确实经过人工解决或替代时用 `resolved` 或 `superseded`，附精确版本和非空理由。人工决定写入时间线并保留来源。工具不执行合入或清理。

**历史整理只释放可证实安全的目录。** 工作树必须干净、任务已完成、归属明确，且交付在当前目标提交中逐文件一致或确实没有增量。仅在工作区落地、部分合入、仅行匹配、后续重写、在用、无主、人工保留、转接、仍有依赖和证据不全的来源均保留。仓库锁内逐项取得任务租约，重新核对世代、池租约、索引、磁盘及目标。先持久化并读回独立归档，再归池或移除目录，保留来源分支。只更新成功来源的待办。版本变化时重新预览，失败时按记录核查会话、归属或凭据，勿直接删除目录。

**恢复凭据** 保存在 `Task.deliveryCleanup[]`。每份归档使用 `refs/agentdeck/deliveries/<proofSha>` 与对应的 `-proof` 引用保存交付快照、收据、暂存树和原始文件树。它们独立于普通回收站的轮换。新交付的自动回收可归档完整可证的脏树，恢复时分别还原暂存和磁盘。稀疏索引、未知忽略文件、链接、过滤器或超过核验上限等情况会保留现场。归档校验失败时界面显示原因并禁止恢复。恢复后请及时保存需要长期留存的文件。

---

### 1.10 领队 MCP 快捷交付

开启自动合入的普通可写领队可按当前审核窗口的单号检查交付。只接受本次运行已送达的有效队员报告。转接、只读、联合攻坚和过期报告不走此入口。审核前可以预览。写入前先逐单审核通过，再重新预览取得当前版本。

| 操作 | 参数示例 |
|---|---|
| 检查一份交付的增量 | `agentdeck_inspect_delivery({"seq":1,"view":"diff","files":["src/main.ts"]})` |
| 按给定顺序模拟多单共同写入 | `agentdeck_inspect_delivery({"seqs":[1,2]})` |
| 整批安全应用 | `agentdeck_apply_delivery({"seqs":[1,2],"version":"<本次预览版本>","mode":"safe"})` |
| 仅应用安全路径 | `agentdeck_apply_delivery({"seqs":[1,2],"version":"<本次预览版本>","mode":"partial"})` |
| 只应用指定路径 | `agentdeck_apply_delivery({"seqs":[1,2],"version":"<本次预览版本>","mode":"files","files":["src/main.ts"]})` |

单号参数 `seq` 和 `seqs` 二选一，批量最多 20 单且不可重复。默认 `summary` 展示基线、来源提交、快照、目标提交、逐路径动作、关联单号与可定位的冲突行号。指定仓库相对路径 `files` 可读 `base`、`source`、`workspace`、`merged` 或 `diff`。同一文件的各单贡献分别列出，建议结果是整批模拟后的内容。二进制只显示类型和大小。使用上页的 `nextOffset` 作为 `offset` 并传回 `version`。摘要每页最多 100 条，详情按每份文本的 UTF-16 位置读取，每份最多 32000 个单位，合计上限 128000。查看部分文件不改变批次范围，限定写入范围须用 `mode: "files"`。

默认 `safe` 遇到冲突或受阻路径时整批停止。选定文件模式对选中集合执行相同检查。`partial` 跳过受阻路径，同一路径有多个贡献时整体保留或应用。真实写入前复核运行、审核、目标、索引、来源及磁盘版本。备份目录包含 `reverse.patch` 和 `restore.json`，仅修改工作区。若中途失败会尝试有条件回滚，检查 `residual` 和 `backupPath` 后再处理。

写后按来源核对 `confirmations`。看到 `pending` 时检查剩余路径，人工处理后按 §1.9 重新申报。这里的单来源确认版本与整批预演版本用途不同。自动合入回退时，`agentdeck_merge_reviewed` 会尝试附加 `deliveryCheck` 简报。超时或信息截断时用其 `inspect` 参数主动重查。

---

## 2. 数据模型（`src/shared/types.ts` + `contracts.ts` + `skills.ts`）

### 2.0 Task 索引 schema

`userData/tasks/tasks.json` 使用显式 envelope：

```json
{ "schemaVersion": 1, "gitDiffRefs": 1, "tasks": [] }
```

超过 4KB 的 `gitDiff` 在磁盘上写成 `gitDiffRef: { sha256, bytes }`，正文存在任务目录。`gitDiffRefs` 标记写入方认得引用；缺失时按任务目录找回，规则见 `ARCHITECTURE.md` §5.1。两个字段都只存在于磁盘，IPC 与内存中的 Task 只有 `gitDiff`。

启动时 `migrateTaskIndex` 只接受未版本化数组（版本 0）或已声明版本；旧 `mode`/`squad` 字段仅在版本 0 迁移为 `integration`，坏记录会被过滤，未来版本会明确拒绝。迁移通过临时文件 + rename 写回，并可重复执行而不重新生成时间戳。

Task 是本地执行兼容记录，不是用户工作单元。一个 Issue 可以关联多个 Run（重试、续聊、提及、接力或目标阶段），`executionRecordFromTask` 在 `src/shared/taskflow.ts` 中提供 Task 到内部 `ExecutionRecord` 的唯一映射。

### 2.1 Task

```ts
interface Task {
  id: string                    // t_<base36时间>_<随机>
  title: string; prompt: string
  workdir: string               // '' = 无绑定；领队集成成功后会指向集成分支的托管 worktree（续链基线）
  backend: string               // zcode | claude | codex | opencode | dsh
  agentId?: string              // 执行队员
  memoryBudget?: MemoryBudget   // 本任务专属进程树的覆盖值
  memoryBudgetRequest?: MemoryBudgetRequest  // 直属派单审批凭据，仅内部写入
  trigger?: RunTrigger          // assignment | mention | autopilot | manual | handoff
  issueId?: string              // 所属 Issue（iss_<taskId> 兼容派生）
  suppressIssue?: boolean       // run_only 自动化：不投影成 Issue
  runId?: string                // 执行实例（重试/续聊保留 Run 历史）
  executionOwner?: { pid, instance, token, leaseExpiresAt? } // 条件写入的执行归属；租约过期不是死亡证据
  gitOperation?: { token, owner, createdAt } // 异步 Git 集成占用；重试、启动、删除及清扫需等待释放
  goalId?: string; phaseIndex?: number   // 目标模式阶段标记
  failure?: FailureInfo         // 失败分类：code/title/hint/retryable（11 类稳定 code）
  parentTaskId?: string         // 委派/专项咨询产生的子任务指向父任务
  workerIndex?: number
  consult?: TaskConsultMeta     // 新版 1v1 专项咨询只读元数据（由 ConsultService 写入，不走公开建单白名单，详见 §11）
  integration?: { branch?, note? }  // 领队任务的 git 集成结果
  attempt?: number              // 自动重试计数（仅 retryable 失败 +1，上限 2）
  roundsUsed?: number           // 委派已用轮数（全链共享预算记账）
  handoff?: string              // 交接备注（创建时填写，注入 prompt）
  continuousRelay?: boolean     // 持续施工开关，独立于 Goal
  relayProgress?: RelayProgress // 当前施工阶段、计划版本、需求修订和最近证据
  relayPlans?: RelayPlanEntry[] // 当前执行登记的最近 50 版，原文随事件保存
  relayControl?: 'pause' | 'stop' | 'enable' | 'resume'
  relayIntent?: { runId, at, brief, start } // 已受理、尚未建单的接力
  deliveryHandoff?: DeliveryHandoff // 子单可转移的处置权
  deliveryTransferToTaskId?: string // 原负责人的处置权已经封存
  deliveryIntegrationNeedsReview?: boolean // 来源与目标需重新核对
  continuesFrom?: string        // <continue> 接力来源任务（同 Issue 串行链）
  parked?: boolean              // 暂不启动：停在队列外等手动开始
  status: 'queued'|'running'|'done'|'failed'|'cancelled'
  createdAt; startedAt?; endedAt?
  result?: string               // 最终回复（委派任务已剥除 delegate 标记）
  error?: string
  sessionId?: string            // 续聊用
  gitDiff?: string; gitStat?: string
  contextHistory?: { runId: string; samples: Array<{ turnId: string; usedTokens: number; maxTokens?: number }> }
  usage?: TaskUsage             // { inputTokens, outputTokens, totalTokens, costUsd, durationMs, turns }
  requestSpanId?: string        // 当前用户输入跨度（rsp_ 前缀）；用户普通输入新建，其余继承；只由服务端写入
  segmentId?: string            // 当前阶段（seg_<本阶段顶层任务 id>）；子单继承父单
  dispatchId?: string           // 仅子单：回指领队派单账里的受理记录（dsp_ 前缀）
  dispatchLedger?: DispatchLedger // 领队的旁路派单账（跨度与受理记录，见 src/shared/dispatch-identity.ts）；不参与任何运行判定
  eventCount: number
}
```

上面四个调度身份字段不接受外部输入：`tasks:create`、`issues:create` 以及 sidecar 的对应方法带这些字段会被拒绝。`kind: 'user'` 的事件在任务有身份时带 `data.requestSpan = { id, opened?, leaderCapable? }`。IPC 通道与方法没有增减。

#### 持续施工与转接

宿主按同一 Issue 内的 `continuesFrom` 链建档，以根任务区分独立需求。普通追问的 `requestSpanId` 可变化，施工阶段在换队长时保持不变。主进程和 sidecar 复用 TaskStore。用户开启、领队明确登记计划或首次有效阶段接力会建立索引。仅换队长不打开持续施工开关。暂停和停止不授予重启许可。

任务和事件日志是原始记录。`tasks/<rootTaskId>/relay.json` 是由宿主按事件位置增量维护的本地索引，缺失或结构损坏时可重建。`TaskStore.relayArchive(taskId)` 返回当前阶段入口、修订、决策、证据和未决事项。启动时从原文恢复，转接弹窗编辑的摘要不能覆盖用户修订。输入日志的 `data.relayOrigin` 区分首条输入、真实追问与宿主回灌，旧记录来源存疑时标注待核实。转接补充指令单独存入 `transfer.userInstruction`。

交付保留原父单、原始派单与运行标识。转接后仅当前负责人本次领取的运行能审核，已合入成果不会重放。自动直合须核对审核时的源提交、目标分支和提交。若分支漂移、交付内容改变或只应用了部分文件，保留原工作树并要求核对余项。存在未决转接交付时，普通接力不能带走处置权。

### 2.2 TaskEvent（执行日志，追加写 events.jsonl）

```ts
interface TaskEvent {
  seq: number                   // store 统一分配，重启后从文件尾恢复，单调递增
  ts: number
  v?: number                   // 事件 schema 版本；旧 JSONL 读侧归一化为 1
  version?: number             // v 的兼容别名
  id?: string; eventId?: string // at-least-once producer 幂等键
  type?: string                // provider 事件名（如 text.delta/tool.result）
  durability?: 'live'|'durable'
  durable?: boolean | { aggregate: string; aggregateId?: string; seq?: number; version: number }
  aggregate?: string | { aggregate?: string; id?: string; seq?: number; version?: number }
  kind: 'user'      // 用户输入（首条 prompt / 追问），对话视图按它分回合
      | 'status'    // 状态变化/请求状态
      | 'text'      // 流式文本增量
      | 'final'     // 回合最终回复
      | 'tool'      // 工具调用（data: {phase:'started'|'result', args?, ok?, durationMs?, preview?}）
      | 'usage'     // token 用量（各平台原生对象，适配器统一映射）
      | 'error'
      | 'raw'       // 其他协议事件
  text?: string
  data?: unknown
}
```

`text.delta`、`reasoning.delta`、`tool.input.delta` 和 `compaction.delta` 属于
live-only 事件：可以通过实时 IPC 推送，但不占用 durable `seq`、不进入
`tasks.events(afterSeq)` 回放，也不计入任务的 `eventCount`。旧版未带
durability/type 的 `kind: 'text'` 事件按 durable 处理，保证历史 JSONL 可读。
事件写入由 `EventLog` 统一完成 v1 归一化、幂等 append、批量 fsync、半行尾恢复、
`afterSeq` 读取和 replay 分歧检测；未知 kind 会保留原值到 `rawKind` 并按 `raw`
兼容处理，未来版本则 fail-closed。

### 2.3 Issue / Run / Comment / Notification

```ts
type IssueStatus = 'backlog'|'todo'|'in_progress'|'in_review'|'done'|'blocked'|'cancelled'
type IssuePriority = 'urgent'|'high'|'medium'|'low'|'none'
type RunStatus = 'running'|'completed'|'cancelled'|'error'
type RunTrigger = 'assignment'|'mention'|'autopilot'|'manual'|'handoff'

interface Issue {
  id; identifier; title; description
  status: IssueStatus
  statusOverride?: IssueStatus   // 人工/审核终态覆盖（不被执行投影翻回）
  priority; assignee?: { type: 'agent'|'user', id }
  parentIssueId?; projectId?; labels: string[]; dueDate?
  position; createdBy; createdAt; updatedAt
  taskId                         // 兼容链接到执行记录
}

interface Run {
  id; issueId; taskId; agentId?
  trigger: RunTrigger
  prompt: string
  status: RunStatus
  startedAt?; finishedAt?; durationMs?
  usage?: TaskUsage
  transcriptEventCount: number
  goalId?; phaseIndex?           // 目标阶段元数据（普通 Run 省略）
}

interface Comment {
  id; issueId; author: IssueAssignee; content
  reactions: string[]
  runId?                         // 产生该报告的执行
  createdAt
}

interface Notification {
  id; userId; issueId
  kind: 'reported'|'mentioned'|'status'|'assigned'
  runId?; read; createdAt
}
```

### 2.4 Goal / GoalRun / GoalCheckpoint

```ts
type GoalStatus = 'draft'|'active'|'waiting_user'|'completed'|'blocked'|'cancelled'|'failed'

interface Goal {
  id: string
  issueId: string               // 必绑真实 Issue，复用其执行历史
  text: string
  completionConditions: string[]; stopConditions: string[]
  maxRuns: number; maxDurationMs: number
  status: GoalStatus
  runCount: number; totalDurationMs: number
  failures?: number             // 连续非重试失败次数（≥2 → failed；续轮成功清零）
  currentRunId?; agentId?; backend?; workdir?; blockedReason?
  createdAt; updatedAt
}

interface GoalRun extends Run { goalId: string; phaseIndex: number }

interface GoalCheckpoint {
  id; goalId; runId; phaseIndex
  summary: string
  completedConditions: string[]; incompleteConditions: string[]
  nextPlan: string; blockers: string[]
  createdAt; durationMs?; usage?
}
```

### 2.5 Automation / RuntimeSnapshot / AnalyticsSummary

```ts
interface Automation {
  id; name; prompt; workdir; agentId?
  scheduleMinutes: number
  output: 'issue' | 'run_only'
  enabled: boolean
  createdAt; lastRunAt?; nextRunAt?
}

type RuntimeHealth = 'online'|'offline'|'degraded'|'unknown'
interface RuntimeSnapshot {
  id; label; backend; kind: 'local'|'cloud'
  health: RuntimeHealth; detail; version?
  activeTaskCount; checkedAt
}

interface AnalyticsSummary {
  since?; until; generatedAt
  totals: UsageAggregate        // runs/completed/failed/cancelled + tokens/costUsd/durationMs
  pricing?: UsagePricing
  endedByHour?: Array<{ weekday: number; hour: number; runs: number }>
  byBackend: Array<UsageAggregate & { key, label }>
  byAgent:   Array<UsageAggregate & { key, label }>
  errors: Array<{ code, title, count, retryable, lastSeenAt? }>
}
```

### 2.6 AppSettings 与技能模型

```ts
interface AppSettings {
  theme: 'dark'|'light'|'system'
  memoryBudget?: MemoryBudget | null    // 新树全局默认值，null 恢复自动
  zcodePath; dshPath; nodePath          // CLI 路径（空 = 自动扫描/默认）
  concurrency: number                   // 普通任务并行上限（默认 1）
  workerConcurrency: number             // 委派子任务并行上限（默认 3，双通道独立）
  notifyOnDone: boolean
  mode: 'yolo'|'build'|'edit'|'plan'    // 权限模式，非 yolo 时交互确认
  sharedDir: string                     // 共享目录；空串 = 默认 ~/.agentdeck
  consultMode?: 'off'|'confirm'|'auto'  // 专项咨询触发模式（默认 'confirm'，见 §11）
  consultConfirmSeconds?: number        // 倒计时确认条秒数（2–30，默认 5）
  maxConsultsPerTask?: number           // 单任务咨询次数上限（0–10，默认 3；0 = 禁用）
  consultEnabled?: boolean              // @deprecated 旧开关，仅当 consultMode 缺省时归一（false→'off'，true→'confirm'）
  rulesInjectMaxChars?: number          // 开发规则注入系统提示词的总字符预算（默认 4000，1000–200000）
}

// shared/skills.ts
interface SkillMeta   { name; description; dir; files: string[]; updatedAt; bodyBytes }
interface SkillDetail { name; description; body /* 去 frontmatter */; files }
type SyncState = 'in-sync' | 'outdated' | 'missing'
interface SkillTarget { id; label; dir; hint }
```

后端的 `PermissionRequest` 携带原始请求号、连接身份及可选撤销信号。主进程绑定任务、运行和回合，按连接区分同号请求。连接断开、回合结束、任务变更或同一身份的请求被替换时，旧卡片失效。

`PermissionReply` 包含 `{ brokerId, requestToken, decision }`。`decision` 为 `shared/permission-protocol.ts` 中的判别联合，普通允许必须匹配一次性选项，拒绝可附理由。`always` 必须匹配后端明确建议的选项和作用域，`answer` 必须按问题 ID 逐项回答，`approve_plan` 校验计划摘要与版本，`leave` 仅在存在原生接管方时可用。后端必须显式提供相应能力。异步 `agentdeck_ask_user` 沿用独立流程。

存储布局（`userData/`）：

```
tasks/tasks.json                 # 任务索引（原子写：tmp+rename）
tasks/<taskId>/task.json         # 单任务快照
tasks/<taskId>/git-diff-<sha256>.patch  # 超过 4KB 的 gitDiff 正文，随任务目录删除
tasks/<taskId>/events.jsonl      # 执行日志流
issues/index.json                # Issue/Run/Comment/Notification
goals/index.json                 # Goal/GoalRun/GoalCheckpoint
automations/index.json           # 定时自动化
agents.json                      # 队伍
api-presets.json                 # API 预设
consults.json                    # 1v1 专项咨询记录（上限 200 条，随主任务删除回收）
settings.json                    # 设置
```

用户资产在独立共享目录（默认 `~/.agentdeck/`）：`README.md`（首次自动生成）+ `skills/<name>/SKILL.md`。

---

## 3. 主进程模块

### 3.1 TaskStore（`src/main/store.ts`）

- `create(input)` / `get(id)` / `list()` / `update(id, patch)` / `delete(id)`
- `appendEvent(id, e): TaskEvent | null` — 分配 seq 并追加落盘，返回完整事件（含 seq）供 UI 推送
- `readEvents(id, afterSeq=0, limit=5000)` — 增量读
- `truncateEvents(id, toSeq)` — 存储层截断接口，检查点不调用（EventLog offset 索引）
- `flushEvents(id)` / `flush()` — 结束写流 / 退出前全量落盘

存储布局见 §2.6；底层 `event-log.ts` 持有 seq 与字节偏移索引，重启后从文件尾恢复 seq。

### 3.2 IssueStore / GoalStore / AutomationStore

- `IssueStore`（`issue-store.ts`）：Issue/Run/Comment/Notification 持久化；`syncTask(task, parent)` 把 Task 投影为 Run 并派生 Issue 状态；`updateWorkflow` / `statusOverride` 写看板状态（审核得到的终态不被翻回）；`addComment` 解析 `@agent` 触发 mention Run。
- `GoalStore`（`goal-store.ts`）：Goal/GoalRun/GoalCheckpoint 版本化持久化，`delete(id)` 级联删 runs/checkpoints。
- `AutomationStore`（`automation-store.ts`）：定时自动化 CRUD 与 `markRun`。
- `GoalController`（`goal-controller.ts`）：生命周期（start/pause/resume/continue/cancel/remove）、`create` 收养 Issue、`onTaskChanged` 循环推进、`recover` 重启恢复、`subscribe` 广播。

### 3.3 TaskRunner（`src/main/runner.ts`）

- `enqueue(task)` → `pump()`：双通道取队（普通 / 子任务），领队编排不占槽，parked 跳过
- `run(taskId)` 状态机：`queued → running → done|failed|cancelled`
  1. 组装提示词：`buildAgentPrompt(agent) (+ buildDelegationBlock(领队))`
  2. `backend.start(...)` → 等 `onTurnEnd`
  3. 领队且非 dsh → `completeTurn` 由 `TurnCoordinator` 驱动委派会话，直到没有新派单
  4. `finalizeDone`：最终结果 + `snapshotGitAfter` 工作区 diff + 通知
- `followUp(id, content, opts?)`：done/failed/cancelled 均可续聊；`relay: true` 触发 handoff 接力
- `cancel`（级联）/ `resolvePermission` / `attachTeam` / `attachPresets` / `attachIssueOps`（`<review>` 审核回调）/ `attachContinue`（`<continue>` 接力）/ `maybeAutoRetry`（retryable 失败自动重入队，≤2 次）
- 启动句柄 `launchHandles`：一次性 CLI 在 session 返回前即可被取消

---

## 4. 后端适配器接口（扩展点，`src/main/backends/types.ts`）

新增平台 = 实现此接口 + 在 `src/main/index.ts` 的 `backends` Map 注册 + 队伍可选队员。

```ts
interface AgentBackend {
  id: string
  label: string
  probe(): Promise<{ ok: boolean; detail: string }>          // 可用性探测
  start(opts): Promise<BackendSession>
  // opts: {
  //   prompt, workdir, mode,
  //   codexControlled?: boolean   // 仅 Codex 受控任务显式启用
  //   model?: string              // agent 钉死的模型覆盖；空 = 平台默认
  //   connection?: { name, baseURL, apiKey }   // API 预设覆盖，按会话内存注入
  //   resumeSessionId?: string    // 提供时走 session/resume
  //   turn?: BackendTurnStamp     // 首回合身份；适配器必须原样回传给该回合的每个回调
  //   events: BackendSessionEvents
  // }
}

interface BackendSession {
  sessionId: string
  turnScoped?: boolean            // 声明会把 start/send 收到的回合身份回传到每个回调
  send(content, turn?): Promise<void>  // 续聊；回合结束经 events.onTurnEnd
  stop(): Promise<void>           // 中止当前回合
  detach?(): Promise<void>        // 仅断开本地传输，保留可 resume 的 provider session
  close(): Promise<void>          // 关闭并释放进程
}

interface BackendTurnStamp { seq: number; id: string }   // 不可变；id 唯一且永不复用

interface BackendSessionEvents {
  onEvent(e: Omit<TaskEvent,'seq'>, turn?)                     // 日志事件（ts 必填，seq 由 store 分配）
  onHeartbeat?(turn?)                                          // 连接上有任何消息即回调：
                                                               // 供空转看门狗续命，长思考/后台子代理不误判超时
  onTurnEnd(r: { response, ok, error?, tokenCount?, durationMs?, delegationText? }, turn?)
  onPermission?(req, turn?): Promise<PermissionDecision>   // 按适配器的原生能力应答
  onLaunch?(handle: { stop() })                                 // 可选；进程拉起即注册取消句柄（属于会话）
  onSessionId?(sessionId: string, turn?)                        // 可选；首轮失败前也立即持久化，供 retry resume
}

// 适配器只需在 start/send 入口调一次：把它收到的回合身份固定到本回合的所有回调上
const scoped = bindTurn(events, turn)
```

**回合身份（不可变，跨回合不复用）**：运行器给每个回合发一个 `BackendTurnStamp`，只按 `id`
严格关联回调——未知或已回收的 id 一律丢弃，绝不把"最近开始的回合"当成回调的归属。因此旧回合
迟到（stop/close 之后）的终态、事件、sessionId、权限请求和心跳都无法裁决、污染或续命新回合。
声明 `turnScoped: true` 的连接才允许在同一连接上连续跑多个回合；没有可靠标识的连接只承载
隔离的首回合，后续一律关掉连接、按 `sessionId` 重建（隔离连接 + 恢复），不根据时序猜归属。

**两种进程模型**：

| 模型 | 代表 | 会话 | 续聊实现 |
|---|---|---|---|
| 常驻服务 | zcode（app-server stdio 协议）；dsh（ACP，`dsh-acp.ts`） | zcode 由 Runner 按回合隔离连接并 resume；ACP 以 `session/prompt` 响应作为强回合边界 | zcode `session/resume`；dsh ACP 同进程 `session/prompt`（无跨进程 resume） |
| 一次性进程 | claude / codex / opencode；dsh（无 ACP 组件时的 headless 回退） | 每回合一个进程 | 重新 spawn + resume 参数（`--resume` / `exec resume` / `-s`；headless dsh 无 resume，`send` 直接抛错） |

公共基建：`cli-common.ts`（JSONL 行解析、10 分钟空闲超时、5MB 输出上限看门狗）；`cli-locator.ts`（Windows npm `.cmd` 垫片解析到原生 exe / node 脚本，绕开 EINVAL）。dsh ACP 的组合配置内嵌于 `dsh-acp.ts`，启动时写入 dsh 仓库 `examples/acp-agent/agentdeck.cordis.yml`（loader 以 config 目录为锚解析插件），会话落盘 `~/.agentdeck/dsh-sessions`。

### 后端能力与执行边界

`src/shared/platform-support.ts` 按系统、后端、版本、动作和当前连接的证据裁决。`RuntimeSnapshot.platform` 提供主进程所在系统，旧快照可缺省。设置页的在线状态只代表探测成功。只有本次动作通过核验才显示相应证据，其他动作不会继承该结论。

| 后端 | 执行约束 |
|---|---|
| Codex | 默认保留 `exec`、`resume`、`fork`。在设置中显式启用 `codexControlled` 后，新建或重新连接的任务通过 app-server 核验稳定版号、`on-request` 与只读沙箱，再发送正文。既有存活连接保持原模式。受控路径不支持分叉和 API 预设连接，核验失败不会退回跳过审批的 exec。命令、文件、权限和提问按连接、线程、回合及请求号隔离，`serverRequest/resolved` 和回合关闭会撤卡。模型列表和原生配额复用有界 RPC。仅匹配本机凭据快照与账户的外部订阅尝试原生读取，托管账户独立采集。 |
| Claude Code | 后台观测校验注册文件、PID 域、进程启动时间和会话归属。宿主存活不能单独证明后台任务完成或仍在运行。 |
| DSH | ACP 写出后未确认不得自动降级重发。仅明确未发或被拒且无副作用时允许安全回退。回调缺失拒绝授权，停止或结算撤回未决审批。 |
| ZCode | 保持常驻连接和 MCP 重挂。恢复及分叉重挂若返回其他会话 ID，发送正文前终止。丢弃串会话事件，连接关闭、停止及回合更替撤卡。 |
| Pi | 受控 RPC 将 `select`、`confirm`、`input` 映射到 `answer`。只发送原生 `value` 或 `confirmed`。不支持的对话、无回调或无效答案返回 `cancelled: true`，仅通知类无需应答。 |
| agy | 未知版、预发行版及 1.5.24 之前的普通 CLI 按数据目录串行。达到版本条件后仍须持有进程内目录租约，仅不同会话可并行。同 ID 互斥，探测避让，真实登录态并发仍待实测。 |

Windows 的 CLI 启动须先解析到原生程序或 Node 脚本。仅发现垫片或解析被拒绝时禁止执行。

---

## 5. 委派协议（`src/main/delegate.ts`）

领队任务提示末尾自动附加能力说明，运行时截获标记驱动多 agent 协同。

### 派单泳道

「属性 → 动态」的泳道按父子任务展示**最近一次执行**。创建到启动为排队，启动到结束为执行，子单结束到 `delegateDeliveredAt` 为等待交付。用量按任务累计，缺报显示未知。追问会覆盖开始时间并清除结束与送达时间。派单账仅保留最近四次尝试和首条记录，缺少逐次结束时间。通过已有运行记录或尝试计数识别到追问或重试时隐藏排队段，旧记录可能无法精确还原。

面板不遍读事件。仅展开单行时按该任务事件游标读取，取最近 240 条中的本次执行里程碑。切换或重试会隔离旧响应。

### 投递、重试和逐批送达

普通 MCP 派单在创建子单及工作树前先持久化受理凭证。`agentdeck_dispatch_worker` 可传 `deliveryId`（1–128 字符）与 `attachments: Array<{ id, version }>`（最多 32 个版本引用）。附件引用参与指纹计算，不传输文件。缺省由平台生成投递号。凭证含 `deliveryId`、`payloadFingerprint`、`attemptId` 和 `dispatchId`，其中 `requestKey` 仍用于语义匹配。重试必须保留投递号与原始有效参数。相同投递号和指纹返回已有凭证，参数或需求版本改变则拒绝复用。历史兼容路径可能返回 `deliveryGuaranteed: false`。

| 回执 | 调用方行为 |
|---|---|
| `pending: true, accepted: true` | 已受理，建单尚在进行。结束当前回复等回灌，勿重派。 |
| `pending: true, accepted: false` | 仍在核对原单归属。没有受理结论，勿重派。 |
| `ok: false, accepted: true` | 按原凭证核对 `deliveryState`，不要换号重发。 |
| `ok: false, accepted: false` 且无 pending | 本次未受理。检查错误及投递号冲突，保留已有派单。 |

`Task.feedbackDelivery` 按 `feedbackId`、`batchIndex`、`reportVersionDigest` 预写并确认每批。重启跳过已确认批次，只有明确未发送或明确拒收且无副作用时才允许重试。送达不明、报告换代、部分确认后分组不一致时停止自动补发并保留核对证据。全部批次确认后才提交子单送达戳与总确认，再推进家族备注和回灌预算。

### 5.1 标记语法

```
<delegate to="队员名" reason="为什么派给TA">完整子任务指令（相对路径，指令只写增量）</delegate>
```

- 可多个，本轮并行执行；每轮上限 `workerConcurrency`
- 领队最终输出不应再含标记；对外结果经 `stripDelegates` 剥离
- 子任务提示 = 可选只读约定 + 子任务指令 + 可选精简背景（仅供参考）。不自动附带领队原文；符合条件的 MCP 子单可用 `agentdeck_read_parent_task` 分页只读查阅直属上级或顶层任务。

委派单审核结论标记（maker/checker）：

```
<review of="#单号" verdict="pass|fail" note="一句话：通过理由或退回原因"/>
```

- 队员是 maker、领队是 checker：对回灌报告里每个状态为 done 的单给出一条结论
- pass → 对应 Issue 看板自动归档为已完成；fail → 标记受阻，由领队下一轮改派或自行修复；未出结论的单保留人工审核，不改状态
- `of` 按 `#序号` 精确匹配，兜底按队员名/标题子串；回灌报告带单号（`### 队员 X 的结果（done，单号 #1）`）
- 对外文本（`finalText`）剥除 review 标记（`stripReviews`）；`scanTexts` 不剥，供多源解析

每轮评估与阶段接力标记（目标模式/长任务共用）：

```
<round outcome="action|no_action|failed" reason="…"/>   // 每轮收尾自评，截获留痕后剥除（action=有新动作 / no_action=没有新动作 / failed=受阻）
<continue start="auto|parked" mode="phase">下一阶段简报</continue>
<continue start="auto|parked" mode="context">同阶段续做简报</continue>
```

接力标记放在回复末尾。文本的 start 缺失或写错时停放。MCP 工具 `agentdeck_handoff_phase` 要求明确填写 start。两种协议的 mode 都可省略，缺省按 phase 处理，非法值不建单。context 只适用于当前阶段未完、上下文达到紧张预警且本会话有可核验新进展的情形。后继沿用原阶段，先核对工作区、需求修订、未决交付和回执。

`Task.relayMode` 表示进入当前执行的方式。`relayProgress.stageTaskId` 标识阶段入口，`stage` 是阶段序号。`sessionIndex` 从 1 起，计入转接。`handoffCount` 从 0 起，统计阶段接力和同阶段换会话，仅供展示和诊断。转接只增加会话序号。持续施工首阶段可以直接申报收官，缺失有效交接或收官声明时同阶段最多自动核对一次。

提示词文案、注入顺序与「示例标记不可被复述解析」的约定见 [PROMPTS.md](PROMPTS.md)。

### 5.2 导出 API

| 导出 | 用途 |
|---|---|
| `parseDelegates(text) / parseDelegatesMerged(...texts)` | 提取 `{to, reason?, prompt}[]`（开标签必须带 to 属性才构成匹配，防裸标记卷单） |
| `stripDelegates(text)` | 剥除委派标记 |
| `parseReviews(text) / stripReviews(text)` | `<review>` 审核结论提取/剥除 |
| `parseRoundNotes(text) / stripRoundNotes(text)` | `<round>` 评估标记提取/剥除 |
| `parseContinue(text) / parseContinueMerged(...texts) / stripContinue(text)` | `<continue>` 接力简报提取/剥除 |
| `buildAgentPrompt(agent, userPrompt, team, opts?)` | 身份注入（人设+定位，人设优先于协议）；`structuredTask` 为真时不重复添加任务标头 |
| `buildDelegationBlock(agent, team)` | 领队能力说明（名单+协议，含"何时亲自做"三档） |
| `buildChildPrompt(instruction, opts?)` | `sharedWorkspace` 前置只读约定，`background` 非空时追加逐行引用的参考背景 |
| `sanitizeChildPrompt(prompt, repoDir)` | 子任务指令绝对路径→相对（防改错目录） |
| `createDelegationSession(taskId, session, expected, ctx)` | 建立单次运行的委派会话，由 `TurnCoordinator` 驱动收编、等待回灌与收尾；运行已失效时返回 `null` |

### 5.3 循环语义

```
首回合结束 → 解析 delegate 标记
  ├─ 无标记 → 结束（领队自己干完了）
  ├─ 有标记 → 逐个：解析队员（名字/平台 id，忽略大小写，限有效队员名单内：显式 subordinates ∪ 公共队员 isPublic）
  │           sanitizeChildPrompt → 建 worktree（仓库时；建树重试 3 次仍失败即具名拒单
  │             走既有回灌通道——文案含首次 git 错误与「worktree 建立失败，请稍后
  │             重派」，不降级共享工作区；仅 workdir 非 git 仓库时保留环境性共享降级）
  │           → 子单基线回放 → 建子任务入队
  │           （回放：领队未提交增量经私有 index 采集为回放提交（parent=子基线 sha），
  │             子 worktree cherry-pick --no-commit 应用后子分支 tip=回放提交，worktree
  │             元数据 baseSha 改写指向它——领队改动不算子产出、不进子 git 小节；
  │             全程不碰领队 index/工作区/refs；全部 git 调用注入 GIT_OPTIONAL_LOCKS=0
  │             且撞 index.lock/Another git process 时 400-900ms 抖动退避重试 2 次，
  │             耗尽才拒且文案指明「领队 git 并发写冲突，请稍后重派」；子侧应用段重试
  │             耗尽时子 worktree 的 index.lock mtime 距今超 5s 视为建树竞态残留（子
  │             worktree 刚建、agent 未启动、无并发写者），删锁后追加最后一次尝试，
  │             领队侧锁一律不删；无增量零开销
  │             跳过；体量闸 2000 文件/200MiB/软链（ls-files --others 配 lstat），
  │             未跟踪盘点（ls-files）超时即拒单；超限或采集/应用失败一律具名拒建单
  │             并把原因回灌给领队改派，不静默）
  ├─ 等本轮子任务全部终态 → 终态（含 failed）即对队员 worktree commitAll 落盘
  │     （nothing silently discarded，不等集成期；cancelled 例外）
  │     → 终态全文双落：完整 result → ① 领队主仓库根 .agentdeck-reports/<单号>.md
  │       （副本先行落盘=权威层；worktree 内写入经 git-common-dir 归位主仓库根，
  │       info/exclude 追加忽略零污染，文件头带 runId 防串轮）+ ② 领队 Issue 评论
  │       （64KB UTF-8 字节通道上限：码点级钳制、预留截断指引预算，截断评论持真实
  │       副本路径指引回权威层；addComment 返回 null = Issue 不存在，统一走
  │       issue-relay 降级出口：warn + 任务事件 + pushEvent，不静默丢弃）
  │     → 结果格式化回灌（C 保底、零截断：done 单 result（trim 后）≤4000 码点 → 原文
  │       整段回灌，任何路径不做切片、不留截断标记；超界 → 正文不放原文，只回 ≤2KB 的
  │       git 改动小节（工作分支/--name-status 文件状态清单（二进制可见）/文件 stat/diff
  │       摘要，对子分支基线（回放后=回放提交）的全部改动）+ 全文入口指引（报告副本
  │       相对路径（按领队 cwd 经 reportCopyRelPath 重算）+ Issue 评论，指引文本与小节
  │       同过转义防护）；派单标 summary 属性且结果超界时，全文双落后对子单会话追加
  │       一轮总结请求（≤1000 字结论/关键改动/风险，禁止复述全文；runner
  │       sendChildSummaryTurn 独立通路，不改子单终态），采纳的总结前置「以下是队员
  │       总结（非全文）」标注作为回灌体，失败/不支持续轮/总结仍超长按 C 行为回退并
  │       注明「总结轮未产出/总结仍超长」；队员可控文本围栏包裹且协议字面量做序列内部
  │       破坏：六类回合标记（delegate/review/consult/investigate/round/continue）开闭
  │       形态、行首三连井、【系统 前缀与 ``` 在末字符前插 \（原字面量子串不再连续
  │       出现——六个解析器是非锚定子串正则，行首前缀转义无效）；diff +/- 行与未跟踪
  │       文件名（逐项）一视同仁，超限留截断标记）
  ├─ 领队对报告里每个 done 单输出 <review> 审核结论
  │      pass → 看板归档 done / fail → blocked / 无结论 → 不动状态留人工审核
  └─ 领队继续输出 → 再解析（单领队最多 6 轮，全链共享 8 轮预算）
默认 → 审核 pass 与收尾交付应用到工作区，保留业务分支 HEAD 和用户暂存区，冲突保留来源
关闭 autoMergeToBase → 子任务分支 commitAll + 依序 merge 进 agentdeck/task-<领队id> 集成分支
       （只计集成分支 HEAD 真实前进，Already-up-to-date 不计入；本轮无净新增时省略
         证据键，上一轮 gitDiff/gitStat/gitSnapshot 保留——finalizer 跨轮保留同样直接
         观测集成分支 HEAD 与快照记录的采集时点 headSha 一致才重盖时间戳，部分失败
         轮（分支已前进但不写证据）的过期 diff 拒绝重盖为本轮证据）
       （领队 workdir 已是集成 worktree 的续链轮：就地 merge 三道工序——① merge 前先
         对托管 worktree commitAll，领队未提交交付先行落盘计入本轮净新增，roundBaseSha
         取 commitAll 后 HEAD（diff 证据不与领队交付混算）；② commitAll 后仍不干净或
         就地被拒（非冲突）退回临时 worktree 通道：--detach 检出分支当前提交 → merge →
         update-ref 回指，托管副本由 realignCleanWorktreeToHead 对齐（幻影暂存守卫：
         判脏先 update-index --refresh 重判，残余脏仅暂存列=index 陈旧照常 reset --hard，
         未跟踪/工作副本列=真脏 fail-closed，撞锁按退避重试）；③ 失败原因一律写集成
         说明（note 非空）+ 时间线事件，绝不静默 done。owner 归属前置校验保留）
       → 集成成功即回收 worktree + 删工作分支；branchDiffSummary 生成总 diff；
         子单带回放元数据时集成说明与时间线标注「含领队回放基线 N 文件」
       无实际合并时如实标注
首次集成成功 → createWorktreeAtBranch 新建托管 worktree 检出集成分支；切换前把领队
       留在原目录的未提交改动摘录收编进本轮证据；git operation 释放后立即落盘
       task.workdir 切换（此后追问/续聊/二次派单以集成为基线；会话绑定工作目录，
       followUp 强制走 resume 重建；用户工作区不动；无改动早退/集成失败不切换）
```

基线回放的已知取舍（文档化，不做自动去重）：集成分支会含回放提交，领队原工作区仍持同一份未提交改动——跨线合并是人/后续流程的事，集成证据与 UI 说明标注「含领队回放基线 N 文件」。`.gitignore` 排除的依赖目录（node_modules 等）不参与回放：回放只采集 `--exclude-standard` 视角内的增量，子单需要完整依赖时领队应先提交 lockfile——这是写明的边界而非缺陷。

约束：取消领队级联取消子任务；首轮集成前领队自己的改动留在主工作区不自动提交（仅摘录收编进证据），续链轮领队留在托管 worktree 的未提交交付由就地 merge 前置的 commitAll 落盘；dsh 不能当领队（runner 侧守卫保留——ACP 虽已支持 send，但委派链路未对 dsh 开放）；子任务未绑定 Issue 时审核结论只留痕、不写看板状态；二层委派时子领队的集成分支递归合入领队集成分支；续链集成 worktree 走既有回收渠道（owner metadata 登记 + 删任务连带回收）；保留判定只按 owner.integration.branch 认归属（不依赖 task.workdir 仍指向它），启动清扫一律不删集成分支——集成分支只有 tasks:delete 的显式回收路径可以带走；owner 任务在册且终态 cancelled 的子单 worktree 同样跳过清扫回收（终态即落盘对 cancelled 例外，现场原样保留，目录与分支都留，删任务的显式路径统一回收）。报告副本生命周期三挂线 GC：tasks:delete 显式回收（任务与子单的副本连带清理）、retention 级联随删、启动清扫孤儿副本（任务已不在册的副本删除，在册副本保留）——副本统一落主仓库根 `.agentdeck-reports/`，worktree 内外一致可达。

---

## 6. OpenCode server 适配器（适配器内部，供维护参考）

`createOpencodeBackend()` 优先使用 OpenCode HTTP server。设置
`AGENTDECK_OPENCODE_SERVER_URL`（或 `OPENCODE_SERVER_URL`）时连接既有服务；否则
首次使用时按需启动本地 `opencode serve --port <free> --hostname 127.0.0.1 --pure`。
服务器健康检查读取 `/global/health`，版本缺失或非 1.x 会 fail-loud。服务不可用时才
回退到历史 `opencode run --format json` CLI 适配器；设置
`AGENTDECK_OPENCODE_SERVER_REQUIRED=1` 可禁止回退，`AGENTDECK_OPENCODE_CLI_ONLY=1`
可显式选择 CLI。

server 会话映射如下：

| AgentBackend | OpenCode HTTP | 说明 |
|---|---|---|
| `start` | `POST /session` + `POST /session/:id/prompt_async` | 新建会话并发送首个 prompt；`resumeSessionId` 复用已有会话 |
| `send` | `POST /session/:id/prompt_async` | 同一会话续聊 |
| `stop` | `POST /session/:id/abort` | 兼容旧 `/interrupt` |
| `close` | `DELETE /session/:id` | 关闭会话并终止 SSE |
| permission | `POST /permission/:id/reply` | `allow` 映射 `once`，`deny` 映射 `reject`，仅精确匹配持续授权选项时回复 `always` |

事件通过 `GET /event?directory=...&after=<seq>` SSE 读取；断线后使用最近游标重连并按
provider event id 去重。`text.delta`、`reasoning.delta`、`tool.input.delta`、
`compaction.delta` 是 live-only，不占 durable seq；文本终态、工具结果、step-finish
usage、`session.error`、compaction/fork 状态是 durable 事件。若 server 构建不发送 SSE
消息，适配器会以只读 `GET /session/:id/message` 轮询补齐终态，仍走同一映射路径。

## 7. ZCode 协议要点（适配器内部，供维护参考）

- 传输：spawn `node zcode.cjs app-server --stdio`，换行分隔 JSON，信封 `{id, method, params}`（**无** `jsonrpc` 键）
- 前置：物化 `~/.zcode/cli/config.json`（`model.main = "zai/glm-5.3"`，apiKey 在 `provider.zai.options`，models 目录非空——resume 校验依赖）
- 握手：服务端先发 `session/requestRuntimePreferences`（string id），必须应答扁平对象，`session/create` 才返回
- 关键方法：`session/create {workspace, mode}` / `session/subscribe {sessionId, deliveryKind:"desktop-continuous"}` / `session/send {sessionId, content}` / `session/stop` / `session/resume {sessionId, workspace, runtimeModel}` / `session/close`
- resume 必须带 `runtimeModel`（模型注册表快照，从 cli config 构造：`{revision, generatedAt, model, provider}`，provider.apiKey 为 `{source:'inline', value}` 形状），否则后续 send 报 `ZCODE_RUNTIME_MODEL_UNAVAILABLE`
- 事件：`session/event`（`model.streaming` 的 `text_delta`/`tool_input_*`、`tool.updated` 的 `started/result`、带 `response+usage` 的回合终态——每回合两种终态取首个完整版）、`state.updated`（idle↔running）、`v4/telemetry/event`（备用终态）
- 防护：单回合文本 > 300KB 判定模型退化循环，强制 stop 并截断收尾

## 8. 会议执行归属与生命周期（阶段 1 源码增补）

本节描述会议改造阶段 1 的源码行为，不表示已安装版本已经更新。完整公开发言分页接口与独立会议页面分别在阶段 2、3 实施；当前 `meetings:create` 与 `meetings:start` 仍是分开的调用，默认创建即启动的交互将在页面阶段接入。

- 会议使用一个公开 Issue。新建且未执行过的泊靠任务可成为 `containerTaskId`，其状态由会议控制器镜像，不能进入普通 assignment 执行；附着到已有 Issue 的会议不取得整个 Issue 的独占删除权。
- 内部任务带可信的 `meetingId`、`meetingTaskRole`（`member` 或 `investigation`），并设置 `suppressIssue`。这些字段由宿主写入，公共任务创建 DTO 不接受调用方伪造；`parentTaskId` 继续表示委派/调查关系。
- `meetings:cancel` 异步等待整场会议的成员、调查、启动竞态与平台会话退出。返回 `ok: false` 表示退出尚未确认，会议保留 `stopState: failed` 和错误原因，任务与日志不删除；再次调用可重试。
- `meetings:delete` 先持久化删除意图，再完成停止屏障，最后回收所属任务、日志、工作树及带可信会议来源的评论。只有 `ownsIssue` 的会议才删除整个 Issue；失败保留诊断记录，重启恢复未完成删除。重复删除已不存在的会议返回成功。
- 普通任务 IPC 的启动/重试、取消、删除及续聊入口遇到会议容器时转交会议控制器；成员任务不能通过普通 IPC 单独重启或删除。会议 Issue 的评论不会额外触发普通 assignment。
- `sessionTaskId` 表示本会议内的成员会话；历史 `officeTaskId` 保持原语义，不能据此收养或清理独立咨询办公室。旧版会议批准过的行动项是独立 Issue，不属于会议内部删除范围；现行会议不再创建任务。

验证入口：`npm run smoke:meeting-lifecycle`、`npm run smoke:meeting-termination`、`npm run smoke:meeting-office`；既有会议、调查与咨询套件继续保留。

### 8.1 公开事实源与增量读取（阶段 2）

`AgentDeckApi.meetings` / `bridge.meetings` / `meetingPublicApi` 增加：

| IPC / preload 方法 | 输入 | 返回 |
| --- | --- | --- |
| `meetings:read-turns` / `readTurns` | meetingId, `{ afterSequence?, afterVersion?, limit?, cursor? }` | `{ meetingId, turns, latestVersion, hasMore, nextCursor? }` |
| `meetings:get-turn` / `getTurn` | meetingId, turnId | 完整 `MeetingTurnDetail` 或 null |
| `meetings:member-executions` / `memberExecutions` | meetingId, agentId | 本会议成员会话、逐发言 Run/执行 Turn 链接及其内部后代，非成员返回 null |
| `meetings:retry-mirrors` / `retryMirrors` | meetingId | 镜像重试结果，不触发普通 agent 执行 |

- 占位先落盘，随后更新同一稳定 ID；`sequence` 用于排序，`version` 为会议级变更水位，`publicVersion` 仅在正式正文或主席要求发布时推进。`meetings:updated` 只带轻量会议状态及 `turnVersion`/`publicVersion`，不广播正文。
- 页内按稳定序号排序，正文和完整 `delivery` 仅在详情/分页读取时附带；默认每页 200，IPC limit 范围 1–500。cursor 校验所属会议并固定该次读取的 `latestVersion`；读完全部页后再推进本地水位。
- 追加读取可以用 `afterSequence`；重连/状态更新必须独立用 `afterVersion`，不要再加旧序号下界，否则会排除较早气泡的完成/失败更新。分页期间变更到快照水位之外的记录由下一次 `afterVersion: latestVersion` 追回；客户端按 ID 覆盖合并，不追加重复气泡。
- `body` 是完整正式输出；旧记录正文不足时为 undefined，不用 summary 冒充；损坏或正文/索引事务不一致时返回 `bodyError`。旧记录版本/序号可缺省为 0，必须先全量分页初始化，再增量订阅。
- `speaker` 固定姓名/会议角色/平台快照；`sessionTaskId`、`runId`、`executionTurnId` 指向该次执行。`delivery` 留存输入公共版本、来源范围、主席要求、保护范围、逐来源压缩/省略长度和全部执行尝试。`prepared` 不等于派发，`dispatched` 不等于成功响应；`accepted` 才表示该次输入获得成功正文。重连后最后一次真实执行身份对应正文，失败尝试仍可审计。
- 发言元数据在 `meetings/index.json`（兼容 schema 1），正文/完整投递审计在 `meetings/bodies/<meetingId>/<turnId>.json`（独立 schema 1）。原子恢复日志先发布再替换详情，索引保存稳定 `bodyVersion` 提交标识；日志清理失败不会回滚已提交正文，损坏日志隔离留证而不阻断其他会议。
- 评论镜像有可信 `meetingId` + `sourceTurnId`；跨进程存储事务按来源去重，最多镜像 4000 字兼容摘要并注明完整正文入口。镜像写失败可独立重试，不影响事实源、不复活普通 assignment。

自动验证：`smoke:meeting-public-store`、`smoke:meeting-public`、`smoke:meeting-public-ipc`（均纳入 `smoke:all`）。真实联调显式运行 `npm run smoke:meeting-real -- --backend codex --run-real`（或 `claude`），默认仅探测，不纳入自动全量冒烟。Codex 仅向临时 `CODEX_HOME` 复制所选模型/提供方路由及必要认证，使用 read-only 沙箱、临时会话，禁用 shell/browser/plugins/MCP 等能力并拒绝观测到的非文本工具项；Claude 移除权限绕过和 resume，强制空工具/MCP、禁用 hooks/skills，并核验每次调用的工具目录为空。两者逐回合保留宿主完整公共输入，不伪装 provider 会话恢复；临时 workdir 不等于 OS 读权限沙箱，不访问生产会议、不更新安装程序。失败、预算耗尽与超时仍失败，未确认退出时保留夹具证据。

- 公共上下文没有宿主字符限额、软目标或自动摘录/省略；每次投递包含全部已完成公开发言的完整正文、用户插话、质疑、待确认稿和上一轮纪要。既有 `compression` 审计字段保留兼容，新投递的原始/保留长度相同，`compressions` 与 `omittedTurnIds` 为空；历史压缩记录仍可读取。模型自身窗口由真实后端约束，宿主不凭字符数预判失败；正文缺失仍明确报错，不用摘要伪造事实。

### 8.2 独立会议页面与执行日志（阶段 3）

会议概要轮次与权威发言轮次取较新值，避免概要暂落后而仍显示第一轮。会议侧栏的执行回合显示所选正式发言的会议轮次/阶段，不使用精确过滤后重新从 1 编号的局部执行序号；普通任务的执行回合编号不变。侧栏默认折叠关联审计与内部调查，执行记录至少保留 320px 高度并独立滚动，小窗口可滚动外层而不挤压正文。

- 公开页面使用 `meeting:<meetingId>` 稳定界面根；会议容器、专属 Issue、会议 ID 与旧容器别名汇入同一根。界面目录别名不改持久 Task 的父子关系、不创建执行任务，也不会把合成 ID 送入普通任务操作。`ownsIssue:false` 的附加会议只走显式会议入口，不取代普通 Issue。
- `MeetingTurnsController` 首次读取全量固定水位分页，全部页面成功后原子提交；随后仅按 `afterVersion` 增量读取，按稳定发言 ID 与版本合并。分页失败保留成功记录和水位，不降级解析兼容评论标题。
- 所选发言通过 `getTurn` 的 `sessionTaskId/officeTaskId`、`runId`、`executionTurnId` 定位。缺失任一执行身份或任务记录时明确显示缺失；不以成员当前 Task/Run 或时间范围推断替代。内部调查的所选 Run 来自 `memberExecutions`，只在该 Run 与任务快照精确匹配时使用任务状态、起止时间和错误；单个回合 `final` 不证明整个 Run 结束。
- `TaskEvent.execution?: { runId, turnId }` 是会议回调事件的宿主身份戳：`TaskRunner.makeTurnEvents` 捕获本次 Run/Turn，并覆盖提供方同名字段。会议只读 `WorkerPane` 仅显示精确范围内的事件；旧日志仅认可确切宿主 `agentdeck:batch:<Turn>:<数字>` 身份，未能验证的事件隐藏并提示，不按时间或最新任务信息兜底。Run-only 不接纳仅有 Turn 身份的旧事件。
- 会议目录失败不阻断普通任务拓扑及内部 focus 隔离；宿主显示可重试错误并保留尚未解析的会议入口。旧的 `suppressIssue:true + trigger:meeting` 调查在导航中隐藏，但不据此推断归属，也不一刀切屏蔽独立咨询办公室。
- 只读成员/调查分栏隐藏普通任务停止、完整任务导航、权限审批和回退；历史工具预览只读事件快照，不读取当前 worktree diff。固定/跟随状态按会议保存，关闭侧栏后广播和迟到响应不能重开。

自动页面回归：`smoke:meeting-ui-data`、`smoke:meeting-navigation`、`smoke:worker-meeting-execution`、`smoke:ui-meeting-detail` 已纳入 `smoke:ui`，随 `smoke:all` 执行。`smoke:ui-meeting-browser` 使用真实 renderer/CSS、人工 API 夹具与独立临时 Edge profile 做明暗和窄窗验证，不连接 Electron 或生产数据，不调用真实模型；该平台相关专项不纳入无浏览器环境的自动全量串。

### 8.3 团队会议 v3：点子会与评审会

规则与流程以 `docs/plan/meeting-v3.md` 为准，类型与两端共用的纯函数在 `src/shared/meeting-room.ts`。v2 的 `create` / `rule` / `adopt` / `approveAction` 已删除。

| 通道 / 方法 | 参数 | 返回 |
|---|---|---|
| `meetings:create-room` / `createRoom` | `MeetingRoomCreateInput`（`kind: 'idea' \| 'review'`，2～4 人，评审会必须带 `sources`） | 草稿会议；随后调 `start` |
| `meetings:get-doc` / `getDoc` | meetingId | 共用文档；`room.docRevision` 变化后重新读取 |
| `meetings:act` / `act` | meetingId, `MeetingUserAction` | 受理即返回，不等发言结束；非法时机返回可直接给用户看的原因 |
| `meetings:export-doc` / `exportDoc` | meetingId, `'file' \| 'project'` | 经系统保存框写出 Markdown；`project` 默认目录为工作区，没有工作区时报错 |
| `dialog:pick-file` / `pickFile` | 无 | 选中文件的绝对路径，取消为空串 |

- `Meeting.flow === 3` 时必有 `Meeting.room`（步骤、停下的原因、座位、进度统计），随 `meetings:updated` 广播；条目正文只在 `meetings/docs/<meetingId>.json`，评审材料快照与无工作区时的运行目录在 `meetings/scratch/<meetingId>/`。
- 条目状态只由 `resolveEntry` 按每人对当前版本的表态计算，不另存。
- `flow` 不为 3 的旧会议：读取、停止（`cancel`）、删除照常；`start` / `resume` / `interject` / `act` 一律拒绝。

## 订阅配额三档余量预警

窗口可带 `durationMs`。主进程只对成功刷新且身份代际仍有效的窗口采样，按账户、套餐、窗口与重置周期隔离。最多保留 64 个账户，每个账户 32 个窗口，每窗 48 个样本。原始历史留在主进程，公开视图可带 `trend { observedAt, validUntil, sampleCount, budgetPerHour, exhaustionAt? }`。每小时预算为剩余百分点除以距重置的小时数。样本跨度充分且余量下降时才按近期耗速估算耗尽时刻，只展示重置前的未来时刻。无有效窗口、刷新失败或读数过期时不预测，预测不触发告警或自动化。

- `subscriptions:refresh-quota` 与定时刷新合并同账户、同凭据代际的并发请求。每批完成后统一广播最终账户列表和新增告警。429 后立即停止该账户的端点尝试，手动刷新也遵守 `retryAt`，最长一小时。无有效 Retry-After 时等待 60 秒。
- 账户、配额和窗口可带 `observedAt`（成功观测时间）、`lastAttemptAt`、`retryAt`（均为毫秒时间戳）、`source` 与 `staleReason`。配额 `quality` 取 `valid`、`partial`、`empty` 或 `unavailable`。采集失败时保留旧读数及原观测时间。外部凭据被替换后不继承上个代际的快照和告警记录。
- 自动化与预演共用目标账户判断。预设按实际凭据匹配，默认连接优先唯一的本地 CLI 账户。候选不明确时放行并记录原因。配额阈值只使用最近 60 分钟内观测且尚未重置的有效窗口，局部失效的窗口单独排除。

- `subscriptions:alert-tiers-get` 返回当前三档剩余百分比预警配置 `{ tier1, tier2, tier3 }`（默认剩余 `50% / 25% / 5%` 全开）；`subscriptions:alert-tiers-set(tiers)` 保存三档开关与 1–99 严格递减整数阈值（`tier1 > tier2 > tier3`），同时对已知快照高于新阈值的窗口自动 re-arm。遗留 `subscriptions:threshold-get` / `subscriptions:threshold-set(number)`（50–100 整数，默认 80）保留兼容。
- `subscriptions:updated` 广播 `{ accounts, threshold, alertTiers, alerts }`；账号视图和告警不包含凭证。每条 `QuotaAlert` 携带 `level`（`tier1 | tier2 | tier3`）与 `thresholdRemainingPercent`；每次成功刷新按窗口去重并跨档合并（单次仅发最严重的新跨越档位），配额重置回升后自动重新武装（re-arm），配置与记账持久化。配置账号后主进程每 30 分钟刷新。
- `subscriptions:add-manual` 支持 `provider: 'glm' | 'deepseek'`（API Key）；GLM 可带 `region: 'cn' | 'intl'`（默认 `cn`）。DeepSeek 走 `GET https://api.deepseek.com/user/balance` 只读余额（Bearer Key；响应 `is_available` + `balance_infos[{ currency, total_balance, granted_balance, topped_up_balance }]`，金额为字符串，CNY/USD），投影为账号卡「账户余额」（总额 + 充值/赠金明细，`is_available:false` 时标注余额不足）；无滚动窗口、不参与危险线告警。`subscriptions:oauth-start` 支持 `antigravity`；`subscriptions:probe-preset` 对 `api.deepseek.com` 预设额外回填余额。

### agy CLI 账号快捷切换（agy-account:*）

- 面向本机 `agy` CLI（Antigravity）登录态的**手动**账号切换，走官方命令路线：`agy logout` → `agy login --no-browser` → 授权码经 stdin 写回。**每次切换需在浏览器完成一次 Google 授权；不读写 agy 凭据存储、不注入 token、不做自动轮换**（禁止按配额/429 自动切号）。
- `agy-account:status` 返回 `{ installed, email }`（`agy login --status` 解析；未安装 → `installed: false`）。`agy-account:changed` 广播同结构状态（切换完成/取消/失败后主进程推送）。
- `agy-account:switch-start(targetEmail?)` 启动一次切换：同一时间仅一个会话（新会话开始前自动取消旧会话）；已登录且就是目标账号（大小写不敏感）→ 直接返回 `done`，不执行 logout；否则已登录先 logout，再等 `agy login --no-browser` 打印授权 URL（15s 上限，超时 kill 并返回 `failed`）。到达 `awaiting_code` 时主进程用 `shell.openExternal` 代开带 `login_hint` 的授权页。会话闲置 10 分钟自动取消。
- `agy-account:switch-submit(sessionId, code)` 把授权码（或整条回调 URL）写入登录进程 stdin，等进程退出（60s 上限）后以 `agy login --status` 复查：已登录 → `done` 且填 `email`，否则 `failed`（error 取进程输出末尾）。
- `agy-account:switch-cancel(sessionId)` 手动取消（kill 进程、清会话）；会话不存在返回 `{ ok: false }`。
- 守卫：存在 backend 为 `agy` 的运行中任务（任务直连 agy，或其队员 backend 为 agy）时，`switch-start` 拒绝并提示「有 agy 任务正在运行，请等其结束后再切换」；应用退出前清理残留登录进程。`targetEmail` 校验：字符串或缺省、≤254、含 `@`。


## 9. 会议历史水位与迁移失败语义（阶段 4）

- 历史水位 0 是有效数据，不是尚未加载。首次读必须完成全量固定水位分页；afterVersion:0 是增量查询，不会返回缺省 version 的旧发言，不能用它代替初始化。后续增量不附旧 afterSequence 下界，稳定 ID/版本合并可接收旧发言的晚到更新。
- 历史 get-turn/read-turns 缺正文时保持 body 缺失；summary 只是摘要，缺容器/执行关联不推断普通任务、最新 Run 或平台会话。内部执行目录保留，旧 suppressIssue 调查仍走统一可见性判断，不据此迁移可信 meetingId。
- MeetingIndexSchemaError 表示不受支持的索引 schema；不会用旧备份覆盖。备份/迁移失败及失败 reload 的实例可读但全部写入口拒绝，正文事务也不得先落盘。排除文件故障并重新 reload 后才允许继续；现有备份不可静默覆盖。
- 升级前索引备份位于 meetings/index.pre-migration.json，区别于随已提交状态更新的 index.json.bak。完整数据回退须另备份 userData 并校验版本语义，不能把该索引备份或 schema 1 可解析当作任意旧版可安全部署。

## 10. 订阅小窗 / 视图导航 / 家族备注 / 待发送追问（0.34.0 文档补齐）

> 2026-12-13 文档审查增补：以下六组通道在主进程与 preload 均已上线，本篇正文长期缺记，现按 `src/preload/index.ts`、`src/main/ipc/` 与 `src/shared/contracts.ts` 实况补齐。通道名与入参以代码为准；全部写入口在 main 侧收 `unknown` 并经 `ipc-validation.ts` 白名单校验，非法入参直接抛错（invoke 侧 reject，不返回 `ok:false`）。

### 10.1 订阅配额悬浮小窗 `quota-widget:*`

| 通道 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `quota-widget:state` | — | `QuotaWidgetState` | 只读状态镜像 `{ open, pinned, shortcut, shortcutRegistered }`（是否已开、是否置顶、快捷键文案与是否注册成功） |
| `quota-widget:open` | — | `QuotaWidgetState` | 首次调用建窗并装载 `?window=quota-widget`（show/focus 延迟到 `ready-to-show`，杜绝白屏与指令重放）；已开则仅前置 |
| `quota-widget:close` | — | `QuotaWidgetState` | **只隐藏不销毁**（下次秒开）；`Alt+F4` 经 `preventDefault` 转发改走同一路径 |
| `quota-widget:toggle` | — | `QuotaWidgetState` | 托盘菜单与全局快捷键共用的开关 |
| `quota-widget:set-pinned` | `pinned: boolean` | `QuotaWidgetState` | 非布尔值抛错；Windows 用 `screen-saver`、macOS/Linux 用 `floating` 层级置顶（不抢焦点），带原生置顶态校验、失败复位重试与失焦/显示/系统事件自愈 |
| `quota-widget:open-usage` | — | `void` | 「查看完整用量」：聚焦主窗口（未建窗则先建、在 `did-finish-load` 后补发）并广播 `app:navigate('subscriptions')`，见 §10.2 |

- preload 域：`bridge.quotaWidget.{getState,open,close,toggle,setPinned,openUsageView,onState}`；在 `AgentDeckApi` 里是**可选域**（热更期间旧桥无此字段时渲染层须安全降级）。
- 推送事件 `quota-widget:state`：payload 同 `QuotaWidgetState`，开关/置顶/快捷键注册结果变化时由主进程向所有未销毁窗口广播（订阅侧 `onState` 返回取消函数）。
- 主进程控制器 `src/main/quota-widget.ts`：几何持久化 `userData/quota-widget.json`，恢复按显示器 workArea 钳制（可见重叠 <48px 视为离屏，落主屏右下角并留 16px 边距）；全局快捷键默认 `Alt+Shift+Q`，被占用时降级为不注册（`shortcutRegistered: false`），绝不崩溃。`ctx.quotaWidget` 缺省（测试/旧装配）时本组 handler 不注册。

### 10.1.1 全局待处理队列与独立边缘条

托盘显示待处理、运行及未读失败数量。点击计数定位首个待处理任务，无待处理时定位未读失败。用户从托盘单独打开屏幕边缘条，收起请求 304×40 DIP，展开请求 400×420 DIP，实际尺寸受系统窗口下限与显示器工作区约束，使用 `showInactive()`。显示器增删与工作区变化按 200 ms 防抖钳制两类小窗，隐藏时不主动显示。边缘条只读已有订阅快照，保留三档可配置色标，忽略已失效的配额。

| 可选桥 `bridge.attention` | IPC | 约束 |
|---|---|---|
| `snapshot()` | `attention:snapshot` | 主窗和边缘窗主框架可读，返回 `AttentionSnapshot` |
| `onSnapshot(cb)` | `attention:updated` | 向边缘条推送，返回取消函数。订阅后读取初始快照，忽略旧 `revision` |
| `setExpanded(boolean)` | `attention:set-expanded` | 仅边缘窗主框架可切换 |
| `openTask(taskId)` | `attention:open-task` | 仅定位仍在当前队列中的任务，需输入文字时回主窗 |
| `markSeen(key)` | `attention:mark-seen` | 用户明确已读后清除对应失败，旧标识不能清除新失败 |

`pending` 按权限、提问、计划排序，未读失败单列。`featuredKey` 在候选稳定 2 秒且距上次切换至少 6 秒后切换，30 秒内切换 4 次后间隔延长至 12 秒。过期、撤销和裁决立即移除请求。异步提问用 `tasks:answer-question` 和 `questionId`。阻塞审批只用 `tasks:permission-respond` 传 `PermissionReply`，包括提供方提问和计划。主进程核对工作版本、运行、回合与连接，跨窗口竞争只接受首个有效回复。

### 10.2 主进程→渲染层视图导航广播 `app:navigate`

| 通道 | payload | 方向 | 说明 |
|---|---|---|---|
| `app:navigate` | `view: string` | main → renderer | 主进程要求主窗口切视图；目前唯一取值 `'subscriptions'`（配额小窗「查看完整用量」与托盘入口跳订阅页） |

- preload：`bridge.onNavigate(cb: (view: string) => void) => () => void`（`AgentDeckApi.onNavigate` 可选；旧桥无此字段时渲染层空订阅）。
- 目标恒为主窗口（`mainWindow.webContents.send`）；主窗口未建时先建窗并在 `did-finish-load` 后补发，指令不丢。
- 导航广播不改变已收起的右侧分屏：展开由 `interaction-center` 的 `takeReveal(rootId)` 一次性消费（新 `dock.open` 才是展开请求），切页签/切视图不会把用户收起的抽屉顶开。

### 10.3 家族临时备注 `family-notes:*`

存储 `FamilyNoteStore`（`userData/family-notes/<familyId>.json`，原子写；坏 JSON 按空库处理，不拖垮任务运行）。用户侧 actor 固定为 `{ type: 'user', name: '用户' }`；用户新建条目默认锁定（队长默认不可改删，可在 UI 解锁）。

| 通道 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `family-notes:list` | `familyId: string` | `FamilyNotesListResult` | `{ ok, familyId, version, notes, error? }`；未知家族返回空快照（`version: 0`）且不落盘；备注库未就绪返回 `ok:false, version:0, notes:[]` |
| `family-notes:add` | `FamilyNoteAddInput` = `{ familyId, content, locked? }` | `FamilyNoteMutationResult` | 正文归一 `\r\n` 并修剪，空内容或超过 `FAMILY_NOTE_MAX_CHARS`=2000 字返回 `code:'invalid-input'` 拒写（附 `actualLength`/`maxLength`，绝不静默截断）；`locked` 缺省 `true`；超 `FAMILY_NOTES_MAX`=30 条返回 `code:'limit-reached'` |
| `family-notes:update` | `{ familyId, noteId, content }` | 同上 | 改正文；用户锁定条目对队长返回 `code:'locked'`，队员侧（MCP）一律 `'forbidden'` |
| `family-notes:delete` | `{ familyId, noteId }` | 同上 | 删除单条（不删家族库文件；家族回收走 store 层物理清理）；锁定/越权同上 |
| `family-notes:toggle-lock` | `{ familyId, noteId, locked: boolean }` | 同上 | 锁定/解锁 |

- 返回码：`FamilyNoteMutationErrorCode = 'invalid-input' | 'limit-reached' | 'not-found' | 'forbidden' | 'locked' | 'io-failed'`；成功为 `{ ok: true, note?, snapshot? }`。备注库未就绪时写入口返回 `{ ok:false, code:'io-failed' }`。
- 推送事件：`family-notes:updated`（payload `FamilyNotesSnapshot` = `{ familyId, version, updatedAt, notes }`）、`family-notes:deleted`（payload `familyId: string`）。preload 侧 `bridge.familyNotes.onUpdated/onDeleted` 返回取消函数。
- 注入侧上限 `FAMILY_NOTES_INJECT_MAX_CHARS`=8000（首条消息与运行中增量块共用进提示词的家族备注总长上限）。

### 10.4 待发送追问队列 `tasks:followup-queue-*`

任务执行中即可输入追问并排队，回合结束后按 FIFO 自动发送；也可立即发送、编辑或移除。容量 `MAX_PENDING_FOLLOWUPS`=20、单条正文上限 `MAX_PENDING_FOLLOWUP_CONTENT`=50000。

| 通道 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `tasks:followup-queue-add` | `id, input: PendingFollowUpAddInput` = `{ content, relay? }` | `PendingFollowUpAddResult` | `{ ok, item?, queued?, dispatched? }`；队列满返回 `ok:false` 带「队列已满」；`done` 快路径（队列空 + 无待答选项栏 + 无接力后继）不入队，直接续聊并返回 `dispatched:true` |
| `tasks:followup-queue-update` | `id, itemId, content` | `IpcResult` | 改正文、清该条 `lastError`、保留队位；条目已被发送返回 `ok:false` |
| `tasks:followup-queue-remove` | `id, itemId?` | `WithdrawalResult` | `withdrawal` 为 `removed` 时已移除未认领项，`accepted` 需走取消协议，`uncertain` 保留并待核对。省略 `itemId` 时原子清空，遇已受理或不明项整队保留，空队列幂等成功。 |

- preload：`bridge.tasks.{enqueueFollowUp,updatePendingFollowUp,removePendingFollowUp}`。
- 拒因：会议任务一律拒绝（提示改用会议插话）；子单、办公室会话、脑内会议成员不支持待发送追问（请在领队任务上操作）。

### 10.5 立即发送追问 `tasks:followup-send-now`

| 通道 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `tasks:followup-send-now` | `id, input: SendFollowUpNowInput` | `SendFollowUpNowResult` = `{ ok, error?, interrupted? }` | 执行中先安全中断当前回合（`preserveProviderSession`，保留会话上下文）再立即续聊；`interrupted:true` = 触发前中断了在跑回合，`false` = 任务当时已结束，直接续聊 |

- `SendFollowUpNowInput` = `{ content?, itemId?, relay?, thinking?, thinkingSource?, thinkingReason?, skipTriage? }`：`content`（输入框直发）与 `itemId`（从队列挑条目）**必须二选一**，同给或同缺均报错。`itemId` 路径下 `relay` 缺省沿用条目自身的 `relay`。
- preload：`bridge.tasks.sendFollowUpNow`。
- 守卫与竞态：`queued` 任务拒绝（请先加入待发送队列）；后端不支持 `resume` 或会话尚未建立时**绝不误杀**在跑回合，直接返回拒因；中断失败且任务仍处不可续聊态时，`itemId` 条目按原队位回滚并记 `lastError`；「前置检查 → cancel」之间原回合恰好自然结束（TOCTOU）不报错，直接落入续聊。

### 10.6 后台等待控制 `tasks:complete-bg-wait`

| 通道 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `tasks:complete-bg-wait` | `id: string, opts?: CompleteBackgroundWaitOptions` | `{ ok: boolean, error?: string }` | 后台等待态统一控制入口：支持显式跳过等待按已有回复收尾（`action:'skip'`）、显式人工确认收起重启后孤儿未知态（`action:'dismiss-orphaned'`），或兼容旧调用方省略 `action`（按当前阶段分派，仍受乐观身份守卫约束） |

- `CompleteBackgroundWaitOptions`（`src/shared/contracts.ts`，由 `parseCompleteBackgroundWaitOptions` 白名单校验）：`{ action?: 'skip' | 'dismiss-orphaned', runId?: string, since?: number }`。
  - **乐观身份守卫（全分支强制）**：无论 `action` 为 `'skip'`、`'dismiss-orphaned'` 还是省略，只要传入 `runId` / `since` 即校验当前 `task.runId` 与 `backgroundWait.since` 一致，不一致（或当前无 `backgroundWait`）直接拒绝，防止陈旧横幅误触新运行的跳过或收起；
  - **`action: 'dismiss-orphaned'`**：仅允许在 `backgroundWait.phase === 'orphaned'` 时收起孤儿横幅并经独立台账 `BackgroundTaskStore` CAS 确认（不触碰正在运行的 `in-turn`/`post-turn` 逃生舱）；
  - **`action: 'skip'`**：仅允许在 `post-turn` 阶段（`canCompleteNow === true`）按当前已有回复正常收尾本回合（任务**不判 cancelled**）并尝试取消残留后台任务；明确拒绝 `orphaned` 与 `in-turn` 回合内提前跳过（`canCompleteNow === false`）；
  - **省略 `action`（向后兼容）**：先执行上方乐观身份守卫，随后在 `orphaned` 阶段执行收起，在运行态 `post-turn` 阶段执行跳过（同样禁止 `in-turn` 跳过）。
- 拒因：`任务不存在` / `任务不在运行中` / `执行归属不在当前运行器` / `当前任务不在后台任务等待中，或该后端不支持跳过等待` / `后台等待状态已变更，请刷新后重试`（乐观守卫或 CAS 冲突）。
- 逃生舱按「会话 `completeBackgroundWait` → 启动句柄 `completeBackgroundWait`」顺序取用；目前由 `backends/{zcode,claude,agy}.ts` 注册（`codex` / `opencode-server` / `dsh` 无此能力）。
- 取消、失败落库、终态收口与新回合开工都会清掉非孤儿态 `backgroundWait`，等待横幅不会挂在前一回合的残留快照上。

---

## 11. 新版 1v1 专项咨询（Consult 2.0：`consults:*`）与 Agent 关系契约

> 2026-12-15 增补：替代旧版全局黑盒办公室咨询，将 1v1 专项咨询改为挂在主任务下的共享只读子单（绑定当前 `workdir`、保留目标专员真实人设与模型、支持同任务多轮续聊与倒计时默许确认、单次中止不杀主任务）。类型定义见 `src/shared/consult.ts`、`src/shared/contracts.ts` 与 `src/shared/types.ts`；主进程实现见 `src/main/consult-service.ts` 与 `src/main/ipc/consults.ts`。

### 11.1 `bridge.consults` IPC 通道（共 10 个：6 invoke + 4 广播事件）

| 通道 | preload 方法 | 方向 | 入参 / 返回 | 说明 |
|---|---|---|---|---|
| `consults:list` | `consults.list(parentTaskId?)` | renderer → main | `parentTaskId?: string` → `ConsultRecord[]` | 列出咨询记录（按创建时间倒序）；传 `parentTaskId` 时仅返回该主任务名下记录 |
| `consults:get` | `consults.get(consultId)` | renderer → main | `consultId: string` → `ConsultRecord \| null` | 获取单条咨询记录（含全部 `rounds` Q&A 历史） |
| `consults:cancel` | `consults.cancel(consultId)` | renderer → main | `consultId: string` → `IpcResult` | 中止 `pending_confirm` 或 `running` 的单次咨询：仅撤确认项或停其只读子单，**不杀主任务**，并向领队回灌中止提示 |
| `consults:confirm-pending` | `consults.listPending()` | renderer → main | — → `PendingConsultBatch[]` | 查询主进程当前在途的待确认咨询批次（用于窗口刷新/重开时水合倒计时确认条） |
| `consults:confirm-resolve` | `consults.resolveConfirm(resolution)` | renderer → main | `ConsultConfirmResolution` → `{ ok: boolean; error?: string }` | 提交确认条决议：`{ batchId, approvedItemIds, rejectedItemIds?, reason?: 'manual'\|'timeout'\|'reject_all' }`（白名单严格校验，id 列表最多 50 项） |
| `consults:confirm-pause` | `consults.pauseConfirm(batchId, paused)` | renderer → main | `{ batchId: string, paused: boolean }` → `{ ok: boolean }` | 前端鼠标悬停暂停/恢复倒计时时同步主进程，暂停期间延长主进程保底超时（至 10 分钟安全上限）防止误放行 |
| `consults:updated` | `consults.onUpdated(cb)` | main → renderer | `(record: ConsultRecord)` | 咨询记录创建、状态推进、轮次答复落盘或重启收口时实时推送 |
| `consults:deleted` | `consults.onDeleted(cb)` | main → renderer | `(consultId: string)` | 主任务删除联动清理咨询记录时推送 |
| `consults:confirm-request` | `consults.onConfirmRequest(cb)` | main → renderer | `(batch: PendingConsultBatch)` | 领队在 `consultMode='confirm'` 下发起咨询时推送合并批次（**零偷跑**：确认前不建子单不耗模型 token）；批次内单项被取消时原位重播剩余项 |
| `consults:confirm-closed` | `consults.onConfirmClosed(cb)` | main → renderer | `(batchId: string)` | 批次已决议、主任务取消或兜底结束时通知前端关闭确认条 |

### 11.2 领域类型（`src/shared/consult.ts` & `src/shared/types.ts`）

```ts
type ConsultMode = 'off' | 'confirm' | 'auto'
type ConsultStatus = 'pending_confirm' | 'running' | 'done' | 'rejected' | 'cancelled' | 'failed'

interface ConsultRoundRecord {
  round: number
  question: string
  reason?: string
  answer?: string
  status: ConsultStatus
  error?: string
  startedAt: number
  endedAt?: number
}

interface ConsultRecord {
  id: string; parentTaskId: string; familyId?: string
  sourceAgentId?: string; sourceAgentName: string
  targetAgentId: string; targetAgentName: string
  targetBackend: string; targetModel?: string; targetColor: string
  reason?: string; status: ConsultStatus
  childTaskId?: string                  // 批准后挂在 parentTaskId 下的只读咨询子任务 ID
  rounds: ConsultRoundRecord[]
  createdAt: number; updatedAt: number; endedAt?: number; error?: string
}

interface TaskConsultMeta {
  consultId: string; targetAgentId: string; targetName: string; reason?: string
}

interface PendingConsultBatch {
  batchId: string; parentTaskId: string; parentTaskTitle: string
  sourceAgentName: string; timeoutMs: number; createdAt: number
  items: PendingConsultItem[]           // 每项含 itemId/consultId/target*/reason/prompt/continueConsultId?/round
}
```

- `ProtocolActionData`（`kind: 'consult'`）：扩展字段 `consultId?`、`childTaskId?`、`targetAgentId?`、`continueConsultId?`、`round?`，供时间线 `ConsultCard` 直接绑定 `ConsultRecord` 与历史静态回落。
- `resolveConsultMode({ consultMode?, consultEnabled? })`：统一解析有效咨询模式——显式合法 `consultMode` 优先；否则 `consultEnabled === false → 'off'`、`true → 'confirm'`；均缺省返回 `'confirm'`。
- `settings:set` 校验：`consultMode ∈ {'off','confirm','auto'}`、`consultConfirmSeconds ∈ [2, 30]`、`maxConsultsPerTask ∈ [0, 10]`（0 = 禁用），并继续接受弃用字段 `consultEnabled: boolean`。
- `agents:save` 校验：`agent[i]` 白名单包含 `consultants?: string[]`、`sharedWorkspace?: boolean`、`isPublic?: boolean` 与 `isLeader?: boolean`（两个标记均仅透传 `true`）；落盘前规范化剔除自引用、系统 Agent 与已删除 ID，系统 Agent 自身不保留 `consultants`、`isPublic` 与 `isLeader`。
- `agents:export-all` / `agents:import-all-preview` / `agents:import-all-apply(token)`：全量配置包（`src/shared/agent-bundle.ts`，JSON，`kind: 'agentdeck-agents'`）。导出 Agent 与分组全字段，API 预设只带被引用项的名称，不含 Key 与 baseURL。导入先预览再凭一次性 `token` 确认，落盘前把当前配置备份到 `userData/agent-backups/`；同 ID 覆盖、新 ID 追加、本机独有的保留。预设先按 ID、再按唯一同名关联，找不到则清空并在预览里列出。

### 11.3 MCP 工具契约（`agentdeck_consult_captain` / `agentdeck_context`）

- `agentdeck_consult_captain`（保持工具名向下兼容）：参数 `{ to, prompt, reason?, consultId?, thinking? }`（`to` / `prompt` 必填；`to` 限当前 Agent 显式配置的 `consultants` 范围；传本任务既有 `consultId` 可复用原只读子单会话多轮续聊，不支持 `resume` 的后端自动降级新开只读子单并附前两轮精简摘要）。
- `agentdeck_context` 返回增补 `consult` 块：`{ enabled, peers: [{ name, backend, role }], usedConsults?, maxConsultsPerTask?, remainingConsults?, activeConsults?: [{ consultId, targetName, targetBackend, status, rounds, canContinue }] }`。

---

### 11.4 用户旁路与阶段审阅

桌面主窗口使用 `bridge.relayReview`。类型见 `src/shared/relay-review.ts`。旧版 preload 未提供该入口时请重启更新后的客户端。每个调用返回 `{ ok: true, value, warning? }` 或 `{ ok: false, error }`。既有领队咨询仍走 `consults:*`。

| 通道（均以 `relay-review:` 开头） | 范围与行为 |
| --- | --- |
| `overview` | 由顶层会话任务取得所属施工阶段、当前阶段入口、工作区外发开关、接收方和版本。转接和同阶段换会话保留阶段入口 |
| `policy` | 提交任务、所见策略版本及外发布尔值，仅修改该工作区的旁路设置，默认关闭。修改后清除进行中的讨论 |
| `preview` | 指定阶段、模型及版本和问题。可用同一讨论上一条已完成答复的 ID 续问。返回实际文本、接收方和一次性预览 ID，无网络请求 |
| `ask`、`close` | 仅 `confirmed: true` 且当前权限和版本仍有效才发送预览。关闭未完成的请求会中止它，关闭已完成的讨论清除整条会话。窗口刷新、销毁时释放内存 |
| `promote` | 仅完成的回答可经用户另行确认，提交编辑后的施工指令。主执行按原运行、请求跨度、需求、工作和计划版本复核。运行时发给当前队长，已完成或排队中的任务使用待发送队列。受理后仍需查看送达回执 |
| `artifacts` | 任务与阶段入口定位计划和证据，返回版本、原始出处、缺口及当前或过期的批注 |
| `detail`、`annotate` | 任务、阶段入口、成果 ID 及版本须完全匹配。原文从宿主记录按需读取，截图仅接受工作区内的栅格图片。保存批注另传去重 ID 与正文，旧反馈保留在原版本，不触发审批或发消息 |

工作区策略独立保存在 `userData/relay-discussion-policy/`，按规范化路径区分。批注保存在 `userData/tasks/<rootTaskId>/relay-notes.json`，随根任务目录删除。旁路最多四轮，只使用队长或其显式咨询名单中有权限并绑定 API 预设与模型的纯文本接收方。不会向模型提供工具、工作区浏览能力、主会话 ID 或审批接口。发送前请核对预览中的自由文本与接收方，取消无法收回已发送的请求。

### 11.5 桌面检查点

`bridge.checkpoints` 是可选能力。契约见 `src/shared/checkpoints.ts`。仅允许主窗口主框架向最新的普通 Issue 顶层会话请求，目标路径、原文和文件快照由主进程解析。旧版 `tasks:rewind` 返回错误并保留日志。

| 通道 | 输入及行为 |
| --- | --- |
| `checkpoints:list` | `{ taskId }`。列出回合、阶段和队员交付的稳定标识与证据缺口 |
| `checkpoints:preview` | `{ taskId, checkpointId }`。返回有界对话摘要、文件及冲突、可用的差异、单列外部回执、操作限制和五分钟一次性确认令牌 `revision` |
| `checkpoints:apply` | 在预览输入上追加 `revision` 与 `mode`。仅 `code` 另需非空且不重复的 `fileIds`。执行前重核任务、版本、交付和文件。部分失败也会报告已恢复的路径 |

`session` 在同一 Issue 建立停放的同阶段会话，保留需求修订、请求跨度和防空转状态，分配独立执行段。`fork` 建立独立停放的 Issue 和家族，只取检查点对话，不拉取原会话的最新内容或后端会话标识。两者均不触发发送、执行或审批。确认成功的外部操作仍有防重放记录，结果未知时先核实。

`code` 只恢复所选且有落盘证明的文件。主会话工具前后观测保存在任务私有目录的 `checkpoint-code` 下，队员交付证明保存在 Git 管理目录的 `agentdeck-checkpoint-deliveries` 下。归属不明、同一文件后来又被编辑、工作树换代或暂存冲突时拒绝覆盖。写入保留暂存区及其他路径，变更工作版本并作废旧 Git 快照。没有远程撤销功能。

### 11.6 桌面对话预测

`bridge.composerPrediction` 为可选能力，契约见 `src/shared/composer-prediction.ts`。设置 → 常规 → 执行 → 对话预测。旧版 `model` 选择映射为独立预测师，旧分诊师外发授权不迁移。

| 设置 | 实际来源 |
| --- | --- |
| `off` | 关闭，输入框不请求预测 |
| `local` | 默认，仅由本地规则建议追问 |
| `native` | Claude Code 使用启动时的输出流推送，Codex 使用单独的 App Server 请求。只有确认不支持且已单独允许兜底时才请求预测师 |
| `model` | 系统引擎中的预测师 `ag_prediction`，通过独立 API 预设请求。支持固定思考档位和可选的风格补充 |
| `issue` | 主任务本次运行记录的模型和可验证的 API 连接。无法确认的运行仅使用本地建议 |

| 通道 | 输入及行为 |
| --- | --- |
| `composer-prediction:request` | 仅 `{ taskId, sourceRunId, requestId }`。返回单条 `{ text, source }` 或 `null`。来源为 local、native、model 或 issue |
| `composer-prediction:cancel` | 相同三字段，精确取消原窗口的请求。不会终止主任务 |
| `composer-prediction:policy` | `{ taskId }`。返回工作区、模式、接收方、授权和短期确认版本。短期确认版本刷新时，scopeId 用于识别同一份策略，notice 可说明本轮未产生建议的原因。原生模式可另含 `fallback` 及本轮 `nativeNotice` |
| `composer-prediction:set-policy` | `{ taskId, revision, outbound }`。仅原生模式可追加 `target: 'fallback'`，须使用兜底自己的版本。返回完整策略 |

主窗口主框架才可调用。工作区同意保存在用户数据目录的 `composer-prediction-policy`，区分原生、独立预测师、兜底和 Issue 主模型。预设、模型、接收地址或风格补充变化后重新核对。CLI 原生预测可使用其自身的会话上下文，可能产生额外费用。Claude 必须在启动进程前允许，回合结束后可等待迟到推送。Codex 仅在核实最新已结束回合后请求预测，官方 0.180.0 未实现该方法，按不可用处理。无候选、取消、请求失败或建议校验不通过均不会触发另一个模型。

自定义模型的 API 预设需使用 HTTPS，仅本机回环地址允许 HTTP。以最近 128 条任务事件为读取上限，只选清洗过的可见文本。四条历史各最多 240 字符，最近用户输入最多 240 字符，最终回复最多 640 字符。请求独立、无工具、禁止重定向、响应上限 16 KiB、超时 15 秒。思考关闭时输出预算 48 token，显式思考时按协议使用额外预算。自由文本过滤不能保证识别所有秘密。撤销不能收回已经发出的内容。

建议不写入对话和施工档案。输入、运行切换、菜单、输入法组合及待处理交互有优先权。Tab 写入可编辑草稿，Esc 忽略，不会自动发送或审批。实现见 `src/main/prompts/composer-prediction.ts`。

## 12. 统一监测器结构化事件与等待控制契约（M0–M7）

> 2026-12-17 增补：统一监测器不新增独立 IPC 通道，复用既有任务事件流（`tasks:event` + `events.jsonl`）、任务投影（`Task.backgroundWait`）与 `tasks:complete-bg-wait` 控制入口。类型真相源位于 `src/shared/types.ts`、`src/shared/contracts.ts`、`src/main/backends/types.ts` 与 `src/main/execution/worktree-build-monitor.ts`。

### 12.1 结构化监测事件 `TaskEvent(kind: 'monitor')`

`TASK_EVENT_KINDS` 增补 `'monitor'`（`MONITOR_EVENT_SCHEMA_VERSION = 1`）。所有监测生命周期事件由主进程独立宿主写入口 `TaskRunner.emitHostMonitorEvent` 落盘并广播（绝不经过 `onEvent` / `touchWatchdog` / 协议嗅探，确保 I05 零自我续命），前端经 `extractMonitorEventData(event)` 严格解析后由 `buildTurnTimeline` 按 `monitorId` 折叠渲染，不切断流式文本或回合边界：

```ts
export const MONITOR_EVENT_SCHEMA_VERSION = 1 as const
export type MonitorEventKind =
  | 'child-task' | 'dispatch-ack' | 'background-task'
  | 'turn' | 'tool-call' | 'worktree-build' | 'external-process'
export type MonitorEventPhase = 'started' | 'changed' | 'ended'
export type MonitorEventLiveness = 'alive' | 'dead' | 'unknown'
export type MonitorEventProgress = 'advancing' | 'quiet' | 'stalled'
export type MonitorEventTargetOutcome = 'unknown' | 'running' | 'succeeded' | 'failed' | 'lost'
export type MonitorEventExit = 'settled' | 'woken' | 'capped' | 'inactive' | 'idle-expired' | 'released'
export type MonitorEventReasonCode =
  | 'all-terminal' | 'target-lost' | 'target-dead' | 'wake-condition' | 'manual-complete'
  | 'total-cap' | 'idle-budget' | 'unknown-budget' | 'caller-inactive'
  | 'superseded' | 'user-stop' | 'shutdown' | 'disposed'

export interface MonitorEventData {
  schema: 1
  monitorId: string
  monitorKind: MonitorEventKind
  phase: MonitorEventPhase
  target: {
    type: MonitorEventKind
    id: string
    attempt?: number
    runId?: string
    label?: string
    kind?: BackgroundTaskKind
  }
  liveness: MonitorEventLiveness
  progress: MonitorEventProgress
  evidenceKind: string
  elapsedMs: number
  // 以下仅在 phase === 'ended' 时允许返回（extractMonitorEventData 严格按 phase 过滤）
  exit?: MonitorEventExit
  reasonCode?: MonitorEventReasonCode
  endedBy?: 'target' | 'caller' | 'manager' | 'ownership'
  targetOutcome?: MonitorEventTargetOutcome
  reconciled?: boolean
  orphaned?: boolean
  fileClue?: {
    outputPath: string
    exists: boolean
    bytes?: number
    mtimeMs?: number
    tailPreview?: string
    hasNewOutput?: boolean
  }
}
```

### 12.2 后台等待投影 `Task.backgroundWait` 与三态语义

`TaskBackgroundWait`（`src/shared/types.ts`）随任务投影经 `tasks:updated` 推送至渲染层 `BackgroundWaitBanner`：

- `phase?: 'in-turn' | 'post-turn' | 'orphaned'`：
  - `'in-turn'`：回合内已登记后台任务运行中（`canCompleteNow: false`，仅可见提示、禁止提前跳过）；
  - `'post-turn'`：主回合正文已落、进入回调等待态（支持 `tasks:complete-bg-wait` 跳过）；
  - `'orphaned'`：Electron / Sidecar 重启对账发现原宿主失联且台账未终结的孤儿后台任务（`liveness: 'unknown'`、`orphaned: true`、支持 `action: 'dismiss-orphaned'` 人工收起，绝不伪造 `failed/dead`）。
- `progress?: 'advancing' | 'quiet' | 'stalled'`：由 `background-task` 监测器投影；静默仅推进 `quiet → stalled` 提醒，绝不自动取消或按成功收尾；总上限触发 `capped` 时保留后台子进程存活并按 `ok: false` 明确报未确认。
- `tasks[i]` 增补 `kind?: BackgroundTaskKind`、`liveness?: MonitorEventLiveness`、`orphaned?: boolean`、`outputPath?: string` 与只读 `fileClue?: MonitorEventFileClue`（文件尾线索与监测存活轴物理分离）。

### 12.3 建工作树四阶段可见状态契约（`worktree-build`）

`createWorktree` / `createWorktreeAtBranch` / `reopenWorktreeForBranch` 支持注入 `WorktreeBuildMonitorContext`（含宿主 `MonitorManager`、身份、取消 `AbortSignal`、`isCallerActive` 与独立写入口 `onMonitorEvent(event, meta?)`；`createWorktree` 另提供 `onAborted` 通知外层阻断重试）：

- 建树生命周期内全部四阶段复用同一 `monitorId` 经 `kind: 'monitor'`（`monitorKind: 'worktree-build'`）落时间线，`onMonitorEvent` 附带结构化第二参数 `WorktreeBuildMonitorEventMeta = { stage, phase, auditKind? }`（调用方严禁靠中文文案识别终态/清理，终态写入经 `runIdentity` 保留 `runId + executionOwner`）：
  1. `'initial-no-progress'`（`phase: 'started'` / 周期 `'changed'`）：建树已启动但尚未收到 git 进度帧时，按 `heartbeatMs`（默认 15s，环境变量 `AGENTDECK_WORKTREE_HEARTBEAT_MS` 可覆写）周期汇报耗时，消除盲等；
  2. `'checking-out'`（`phase: 'changed'`）：收到 git 检出阶段输出或首个合法进度帧前切入（同包首帧亦保证先于阶段 3 发射）；
  3. `'monotonic-progress'`（`phase: 'changed'`）：仅当 `total > 0`、`percent ∈ [0,100]`、`done ∈ [0,total]` 且按阶段高水位严格单调推进时接收并按 `progressThrottleMs`（默认 5s）节流汇报（跨阶段回退、重复与 `0/0` 帧一律拒收不续期）；
  4. `'cleanup-verification'`（`phase: 'changed'`，严格先于该建树唯一 `phase: 'ended'` 落盘）：由 Git 层汇报归属核验结果（`ownership: 'owned' | 'foreign' | 'unverifiable'`、`cleaned: boolean`、`residue: string[]`、`summary: string`）；代际写失败、归属不符或进程树未确认终止（`treeKillConfirmed === false`）时严格 fail-closed 保留现场不删。
- **建树前既存拒单与交接后回收审计**（`emitWorktreeCleanupVerificationEvent`）：始终签发独立关联审计 ID（`${sourceMonitorId}:cleanup:${seq}` 或 `worktree-cleanup:${targetId}:${seq}`），绝不向已终结建树 `monitorId` 追加第二条 `ended`；严格按 `changed → ended` 成对发射，并按显式 `cause: WorktreeCleanupAuditCause`（`'user-stop' | 'caller-inactive' | 'replay-refused' | 'bind-failed' | 'persist-failed' | 'followup-failed' | 'preexisting-foreign'`）准确映射 `exit` / `reasonCode` / `endedBy` / `targetOutcome`（覆盖 `ChildSpawner` 交接失败/绑定失败/holding 撤销回收及 `runner.ts` 追问重开后启动失败/失活回收）。
- **宿主关停与降级语义**：宿主 `MonitorManager` 已 `disposed` 时，不论模式为 `enforce` / `shadow` / `off`，公开入口与驱动器均直接硬拒绝（零任何 Git 子进程探测/spawn、零伪 `started`、零原地刷新落盘）；在途 `setMode('off'/'shadow')` 降级按释放并安全中止资源执行处理并永久撤权锁存（同事件循环 `enforce→off→enforce` 往返绝不复权落盘，每次异步核验返回后与 `writeMetadata` 前均复检撤权禁止交接成功）。

### 12.4 后端回合监测与无损降级端口（主进程内部契约）

`src/main/backends/types.ts` 统一主进程与适配器之间的监测协作接口（非 IPC 暴露）：

- `BackendSessionEvents` 增补：`onMonitorSignal`（后台任务回合内登记/进展/终态观测）、`onTurnActivity`（归属有效活动续命，取代旧 `onHeartbeat` 续命）、`onTurnMonitorStart`（托管回合直连宿主看门狗，确保零双裁决者）与 `onBackgroundWaitMonitor`（后台静默监测接入）。
- `BackendSession.detachDegradedTurn?: () => Promise<void> | void`：专用逻辑回合无损释放端口（与传输断连/树杀 `BackendSession.detach` 解耦），供托管回合在途降级与后台触顶释放等待而不杀死 ZCode / Claude / AGY 后台子进程。
- `BackendTurnEndReason`：`turnErrorWithReason` / `readTurnEndReason` 透传 `'background-wait-capped' | 'background-wait-degraded'`，确保编排与运行器不误判重试或覆盖终因。
