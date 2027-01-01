# AgentDeck 仓库盘点（INVENTORY）

> 生成日期：2026-09-19。快照来源：worktree 分支 `agentdeck/t_mu86or8r_ynf8xs_c2`（检出自 `6b2f038`，即 main 侧最新提交）。
> 本文档为**只读盘点**产物：本轮未删除、未修改任何既有文件。
>
> **WIP 标注**：任务下达时提到"git status 里 7 个已修改文件与未跟踪的 `src/main/prompts/` 是活跃 WIP"。经核实，该状态存在于主检出（`D:\agentdeck`）工作区；本快照（独立 worktree，检自 `6b2f038`）git status 为 **clean**，且**不存在** `src/main/prompts/` 目录——协作提示词逻辑在本快照中内嵌于 `src/main/delegate.ts`（协议标记/提示词块构建）、`src/main/agent-forge.ts`（锻造 prompt 构建/解析）、`src/main/goal-controller.ts`、`src/main/meeting-controller.ts`（会议信封解析）等文件。本盘点基于 clean 快照，未触碰上述任何 WIP。
>
> 文件数勘误：任务书写"src/main 46 个顶层 .ts"，本快照实际为 **45 个**（+4 个子目录 `backends/`、`hot/`、`ipc/`、`sidecar/` 共 38 个子文件）。

## 0. 总览统计

| 指标 | 值 |
| --- | --- |
| 应用定位 | 本地任务看板：把任务派给本地 agent（Electron + React，零运行时 npm 依赖于主进程热更链路） |
| src 总量 | 136 个 .ts/.tsx，28,233 行 |
| src/main | 83 个文件（顶层 45 + backends 14 + hot 9 + ipc 11 + sidecar 4），顶层合计 12,741 行 |
| src/preload | 1 个文件 `src/preload/index.ts`（21KB，141 个 IPC 调用点） |
| src/renderer | 56 个文件（45 个 .tsx/.ts + 10 个 css + `index.html`） |
| src/shared | 7 个契约文件 |
| scripts/ | 65 个 .mjs + `fixtures/` 目录 |
| package.json 脚本 | 61 条直连 + 4 条聚合（`smoke:stage6/7/8/all`） |
| docs/ | 19 个顶层 .md + `docs/teardown/`(7) + `docs/reports/`(6) + `images/` |
| 构建入口 | `electron.vite.config.ts` 三个 rollup input：`src/main/index.ts`、`src/main/bootstrap.ts`、`src/main/sidecar-server.ts` |
| Electron 主入口 | `package.json` → `./out/main/bootstrap.js`（bootstrap 运行时 `require` 动态加载 `index.js`，因此静态 import 图中 index 无入边——**不是死文件**） |

---

## 1. 代码结构盘点

### 1.1 src/main 顶层 45 文件（按职责分组）

#### A. 入口与组合根（2）

| 文件 | 一句话职责 | 关键导出 |
| --- | --- | --- |
| `src/main/bootstrap.ts` | 免安装热更 bootstrap（asar 五步加载链 + 三类失败自愈），`package.json` main 指向其编译产物，运行时动态 `require` 内置 index 或热更载荷 | 无（副作用入口；`loadBuiltin`/`selfHeal`/`main` 均私有） |
| `src/main/index.ts` | 主进程组合根：窗口/托盘/生命周期，装配 Store/Runner/Stores/IPC/后端表/侧车/热更，自动化定时器 | 无（副作用入口；无静态入边，由 bootstrap 运行时 require） |

#### B. 编排与调度（16）

| 文件 | 一句话职责 | 关键导出 |
| --- | --- | --- |
| `src/main/runner.ts` | 任务运行器：队列 + 生命周期状态机（queued→running→done/failed/cancelled）+ 事件管道 + 委派循环编排 | `TaskRunner`、`RunnerPorts`、`MAX_CONSULT_ROUNDS` |
| `src/main/executor.ts` | 执行器：后端会话 start/stop 与晚到回调/清理 promise 的收尾（2s 上限的 settleWithin） | `Executor` |
| `src/main/pipeline/issue-pipeline.ts` | Issue 管线状态机：变体注册/横切准入/在途账本/统一终点 settle/流水账（isIdle 单点裁决，见 ARCHITECTURE §13） | `IssuePipeline`、`PipelineVariant`、`IssueOutcome`、`busySources` 等 |
| `src/main/pipeline/flow.ts` | 执行流引擎：实际运行 node 化（FlowNode 顺序执行、节点级在途账、协作中断、并发流可观测） | `FlowEngine`、`FlowNode`、`FlowContext`、`FlowResult` |
| `src/main/pipeline/nodes.ts` | 标准节点库：端口驱动的 Start/Running/Finalize 节点与 standardFlow 工厂 | `StartNode`、`RunningNode`、`FinalizeNode`、`standardFlow`、`ExecutionPorts` |
| `src/main/delegate.ts` | 委派协议：`<delegate>/<consult>/<investigate>/<continue>/<review>` 标记解析、子任务并行执行、worktree 分支合并回灌 | `createDelegationSession`、`parseDelegates(Merged)`、`buildAgentPrompt`、`buildDelegationBlock`、`MAX_DEPTH`、`MAX_TOTAL_ROUNDS`、`ancestorBudget` |
| `src/main/scheduler.ts` | 并发调度器：普通任务与委派 worker 双队列，不感知执行细节 | `Scheduler`、`SchedulerLimits` |
| `src/main/task-service.ts` | 任务创建领域服务：assignment/handoff/child 三类创建的统一入口与校验 | `TaskService`、`CreateTaskInput`、`TaskCreationService`（死别名，见 §4） |
| `src/main/task-finalizer.ts` | 任务终态收尾：git 快照、状态落库、UI 推送 | `TaskFinalizer` |
| `src/main/turn-lifecycle.ts` | 回合生命周期：EventGate 代际门禁（拦截 stop/close 之后晚到的后端回调） | `EventGate`、`TurnLifecycle`、`TurnHandle` |
| `src/main/retry-policy.ts` | 失败重试决策：是否重试/第几次/是否换新会话/退避时长 | `decideRetry`、`RetryDecision` |
| `src/main/failure.ts` | 失败分类：后端原始错误 → 稳定 code + 人话标题 + 处置提示（规则按序短路） | `classifyFailure` |
| `src/main/goal-controller.ts` | 目标自动驾驶状态机：阶段推进、预算护栏（block/no-progress/retry）、doom-loop 检测、验收调用 | `GoalController`、`detectDoomLoop`、`progressKeyForOutput`、阈值常量（`DEFAULT_BLOCK_CAP` 等被 smoke 消费） |
| `src/main/meeting-controller.ts` | 团队会议 v3 编排：段执行、在途发言、停止/恢复生命周期、用户操作（只讨论，不建任务） | `MeetingController` |
| `src/main/meeting-room-doc.ts` / `meeting-room-flow.ts` / `meeting-room-materials.ts` | 共用文档纯函数 / 流程判定纯函数 / 评审材料快照 | `applyMemberOps`、`afterSection`、`snapshotSources` |
| `src/main/agent-forge.ts` | 锻造师：队员草稿生成/按反馈改进/触发评测（唯一编排入口 runForgeTurn，ctx 注入依赖） | `draftAgent`、`improveAgent`、`evaluateDraft` |
| `src/main/agent-sessions.ts` | 后端会话登记表：跨任务复用的会话（领队/队员续聊）与办公送达跟进 | `AgentSessionRegistry`、`OfficeFollowUpResult` |
| `src/main/acceptance-verifier.ts` | 保守的主机侧验收：仅处理带机器前缀的验收判据，自然语言判据返回 null 走兼容路径 | `verifyAcceptance` |
| `src/main/retention.ts` | 过期 Issue 清扫定时任务（终态超龄归档） | `startIssueRetention`、`sweepExpiredIssues`（smoke 消费） |
| `src/main/permission-broker.ts` | 权限经纪：后端权限请求的挂起/超时/裁决（allow/deny）桥 | `PermissionBroker` |

#### C. 存储与状态（10）

| 文件 | 一句话职责 | 关键导出 |
| --- | --- | --- |
| `src/main/store.ts` | 任务存储：`userData/tasks.json` 索引 + `userData/tasks/<id>/events.jsonl` 事件流，schema 版本化迁移 | `TaskStore`、`TASK_INDEX_SCHEMA_VERSION`（smoke 消费）、`migrateTaskIndex`（smoke 消费） |
| `src/main/event-log.ts` | 事件日志：JSONL 读写、schema 迁移、重放一致性（ReplayDivergence 检测） | `EventLog`、`EventCountCache`（按文件身份缓存计数）、`migrateTaskEvent`（smoke 消费）、`UnsupportedTaskEventVersionError`（smoke 消费） |
| `src/main/task-index-io.ts` | 任务索引磁盘形态：diff 正文外置与还原、旧版抹掉引用后的找回、派生快照与目录删除队列 | `TaskIndexIO`、`DerivedTaskFiles`、`derivedWorkOf`、`hydrateRawTask`（smoke 消费）、`GIT_DIFF_INLINE_LIMIT` |
| `src/main/issue-store.ts` | Issue/Run/Comment 投影持久化（自增编号 iss_xxx） | `IssueStore` |
| `src/main/goal-store.ts` | Goal/GoalRun/Checkpoint/Spec 快照/决策持久化（版本化索引） | `GoalStore`、`GOAL_INDEX_SCHEMA_VERSION` |
| `src/main/meeting-store.ts` | 会议持久化（版本化索引） | `MeetingStore` |
| `src/main/settings.ts` | 应用设置读写：`userData/settings.json` | `loadSettings`、`saveSettings` |
| `src/main/agents.ts` | Agent 身份层持久化：名字 + 后端 + 模型/说明（"agent 即队友"） | `Agent`、`loadAgents`、`saveAgents`、`defaultAgents` |
| `src/main/presets.ts` | API 预设（连接档案：baseURL/apiKey）持久化 + 预设在线拉模型目录 | `ApiPreset`、`loadPresets`、`savePresets`、`fetchPresetModels` |
| `src/main/automation-store.ts` | 定时自动化规则持久化（`automations/index.json`） | `AutomationStore` |
| `src/main/usage.ts` | 用量归一：各后端键名不一的 usage 事件聚合为 TaskUsage | `aggregateUsage`、`fmtTokens` |

#### D. 观测与探测（2）

| 文件 | 一句话职责 | 关键导出 |
| --- | --- | --- |
| `src/main/analytics.ts` | 统计聚合：任务/运行/Token/费用/时长汇总为 AnalyticsSummary | `buildAnalytics` |
| `src/main/runtime.ts` | 运行时健康探测：各后端 CLI 可用性 → RuntimeSnapshot（带超时） | `probeRuntimes` |

#### E. Git 与 worktree（1）

| 文件 | 一句话职责 | 关键导出 |
| --- | --- | --- |
| `src/main/git.ts` | git 命令基座 + worktree 全生命周期（创建/认领/合并/清理/清扫）+ 单文件权威 diff | `runGit`、`createWorktree`、`sweepWorktrees`、`mergeBranchInto`、`fileDiff`、`branchDiffSummary`（`cleanupWorktree`/`pruneWorktree` 为死别名，见 §4） |

#### F. IPC（12：顶层 1 + `ipc/` 11）

| 文件 | 一句话职责 | 关键导出 |
| --- | --- | --- |
| `src/main/ipc-validation.ts` | 入参校验纯函数族（parseId/parseTaskCreate/parseGoalEvolve…，白名单集合驱动） | `parseId`、`parseTaskCreate`、`parseIssueCreate`、`parseGoalCreate`、`parseAgents` 等 22 个 parse* |
| `src/main/ipc/register.ts` | IPC 总装：按域装配 9 个 register* 模块 | `registerIpcHandlers` |
| `src/main/ipc/context.ts` | `IpcContext` 服务容器接口：IPC 层依赖倒置中枢（被所有 ipc/* 与 agent-forge 以 type-only 引用） | `IpcContext`（type） |
| `src/main/ipc/tasks.ts` | `tasks:*` handlers：CRUD/移动/rewind/followUp/权限应答/fileDiff/usage | `registerTaskIpc` |
| `src/main/ipc/issues.ts` | `issues:*` handlers + `issues:updated` 事件广播 | `registerIssueIpc` |
| `src/main/ipc/goals.ts` | `goals:*` handlers：创建/演化/回滚/检查点/启停 | `registerGoalIpc` |
| `src/main/ipc/meetings.ts` | `meetings:*` handlers：创建/启停/插话/用户操作/导出 | `registerMeetingIpc` |
| `src/main/ipc/catalog.ts` | `agents:*`/`presets:*`/`automations:*` handlers + 锻造师 draft/improve/evaluate + Markdown 导入导出 + 模型目录 | `registerCatalogIpc` |
| `src/main/ipc/extensions.ts` | 扩展资产 IPC：skills/mcp/hooks 的安装同步、plugins 盘点启停、marketplaces、sources 源仓库 | `registerExtensionsIpc` |
| `src/main/ipc/skills.ts` | `skills:*` handlers：共享目录技能 CRUD/导入/目标安装 | `registerSkillsIpc` |
| `src/main/ipc/system.ts` | 系统域：settings 读写探测、runtime 快照、analytics、dialog/shell/notify、worktrees:prune | `registerSystemIpc` |
| `src/main/ipc/updates.ts` | 热更 IPC：updates 四 handler + `updates:state` 推送（只增不改约定） | `registerUpdatesIpc` |

#### G. 后端适配 `backends/`（14）

| 文件 | 一句话职责 | 关键导出 |
| --- | --- | --- |
| `src/main/backends/types.ts` | `AgentBackend` 适配器接口 + 会话/事件契约（新后端实现此接口注册即可） | `AgentBackend`、`BackendSession`、`BackendTurnResult` |
| `src/main/backends/cli-common.ts` | 一次性 CLI 进程公共基座：spawn + JSONL 行解析 + 看门狗 + 清理 | `runCliJsonl`、`killProcessTree`、`JsonValue` |
| `src/main/backends/cli-locator.ts` | Windows CLI 查找：.cmd 垫片解析（Node 18+ 禁 spawn .cmd 的坑） | `findOnPath`、`resolveCli`、`probeCli`、`findSystemNode` |
| `src/main/backends/edit-meta.ts` | 工具调用编辑元数据归一（渲染层 `file +N -M` 角标契约） | `parseEditMeta`、`countEditLines`（smoke 消费） |
| `src/main/backends/zcode.ts` | ZCode 适配器：spawn `zcode app-server --stdio`，讲逆向得到的 ZCode Protocol（NDJSON JSON-RPC） | `createZcodeBackend` |
| `src/main/backends/zcode-protocol.ts` | ZCode 协议纯函数解析（record/string 等容错取值） | `zcodeRecord`、`zcodeString` |
| `src/main/backends/zcode-transport.ts` | ZCode 线格式与传输层（消息帧/JSON 容错） | `ZcodeConnection`、`ZcodeWireMessage` |
| `src/main/backends/zcode-config.ts` | zcode.cjs 定位（多盘扫描）+ 模型目录在线拉取 | `zcodeDefaultPaths`、`listZcodeModels` |
| `src/main/backends/claude.ts` | Claude Code 适配器：`claude -p --output-format stream-json`（一次性进程，--resume 续聊） | `createClaudeBackend` |
| `src/main/backends/codex.ts` | Codex 适配器：`codex exec --json`（bypass 沙箱，resume 续聊） | `createCodexBackend` |
| `src/main/backends/opencode.ts` | OpenCode 适配器：`opencode run --format json`（-s 续聊） | `createOpencodeBackend` |
| `src/main/backends/opencode-server.ts` | OpenCode server 常驻接入（HTTP + delta 流式事件） | `createOpencodeServerBackend`、`validateOpencodeVersion` |
| `src/main/backends/dsh.ts` | DeepSeek Harness 适配器：ACP 常驻优先，headless 一次性纯文本回退（含 `DSH_TURN_BUDGET_MS` 预算常量，被 runner 引用） | `createDshBackend`、`DSH_TURN_BUDGET_MS` |
| `src/main/backends/dsh-acp.ts` | DSH 的 ACP 接入：NDJSON JSON-RPC over stdio（session/update 流式、权限确认桥接） | `startDshAcpSession`、`findDshAcpBin`、`AcpBootError` |

#### H. 侧车 sidecar（顶层 3 + 子目录 4）

| 文件 | 一句话职责 | 关键导出 |
| --- | --- | --- |
| `src/main/sidecar.ts` | `SidecarManager`：业务侧车管理器——spawn loopback HTTP 子进程（`out/main/sidecar-server.js`）、RPC 调用、状态落盘、失联重生 | `SidecarManager`、`SIDECAR_PROTOCOL_VERSION`、`SidecarSnapshot` |
| `src/main/sidecar-server.ts` | 侧车 HTTP 服务（**被 spawn 的子进程入口，独立构建入口**）：HTTP RPC → SidecarRuntime，事件经 EventLog 回放推送 | `startSidecarServer` |
| `src/main/sidecar-runtime.ts` | 侧车内执行栈自举：复用 Store/IssueStore/GoalStore/GoalController/TaskService/Runner + 五后端表（与主进程同构的迷你组合根） | `SidecarRuntime` |
| `src/main/sidecar/index.ts` | 公共导出桶（预留 RPC 方法拆分；当前**无任何引用方**，见 §4.B） | `export * from …` |
| `src/main/sidecar/protocol.ts` | 侧车 RPC 协议：握手/请求响应/版本断言/错误构造 | `SIDECAR_PROTOCOL`、`makeSidecarRequest`、`assertSidecarVersion` |
| `src/main/sidecar/manager.ts` | 再导出垫片（`../sidecar` 的别名桶；**无引用方**，见 §4.B） | — |
| `src/main/sidecar/server.ts` | 再导出垫片（`../sidecar-server` 的别名桶；**无引用方**，见 §4.B） | — |

> 命名陷阱提示：真正的管理器是 `src/main/sidecar.ts`（导出 SidecarManager），真正的服务入口是 `src/main/sidecar-server.ts`；`src/main/sidecar/manager.ts` 与 `src/main/sidecar/server.ts` 只是垫片。

#### I. 热更 hot（9）

| 文件 | 一句话职责 | 关键导出 |
| --- | --- | --- |
| `src/main/hot/canonical.ts` | 规范化 JSON 序列化（发布脚本与 verifier 同字节保证；键按 UTF-8 序排序） | `canonicalJson` |
| `src/main/hot/feed.ts` | feed 拉取：manifest 定点下载 + artifact 下载（20s 超时 + 1/2/4s 退避重试） | `fetchManifest`、`downloadArtifact`、`setReadStallGuardForTest`、`setIdleAbortTimeoutForTest` |
| `src/main/hot/pointer.ts` | 热更指针：读侧校验规则 1-3、tmp+rename 原子写、清除=改名留证 | `readPointer`、`writePointerAtomic`、`clearPointer`、`HotChannel` |
| `src/main/hot/resolve.ts` | 指针全链解析（规则 4-6 校验），bootstrap（L1）与 index（L2）共用，只读不写 | `resolveHotState`、`HotResolution` |
| `src/main/hot/shell.ts` | L0 壳自替换：Windows 运行中 exe 的文件级 rename dance（stageShellZip/placeUnlockedFiles/spawnSwapHelper）+ 过期目录清扫 | `sweepOldShellDirs`、`stagingDirFor`、`rollbackShell` |
| `src/main/hot/trust.ts` | 信任锚：内置 Ed25519 raw 公钥（keyId 支持轮换），私钥不进仓库 | `TRUST_KEYS`（`scripts/gen-hot-key.mjs` 消费） |
| `src/main/hot/verifier.ts` | manifest 校验：sha256（`sha256File`）+ Ed25519 签名 + 通道门禁（规则 5/6） | `verifyManifest`、`ed25519PublicKeyFromRawHex`、`ManifestVerdict` |
| `src/main/hot/updater.ts` | `HotUpdater` 双通道状态机：staging→验签→原子指针→（载荷）relaunch；全程单飞互斥 | `HotUpdater` |
| `src/main/hot/zip.ts` | store-only zip 读写（零 npm 依赖、CRC 校验、zip-slip 防护；发布与解压共用） | `createZipStore`（release 脚本消费）、`extractZipStore` |

#### J. 提示词、协作协议与扩展生态（10）

> 任务分组中的"提示词 prompts"：本快照无独立目录；提示词构建/解析逻辑落在 `src/main/delegate.ts`、`src/main/agent-forge.ts`、`src/main/goal-controller.ts`、`src/main/meeting-controller.ts`（见 B 组），以及本组的 `src/main/agent-exchange.ts`。本组其余为共享资产与外部 CLI 配置生态。

| 文件 | 一句话职责 | 关键导出 |
| --- | --- | --- |
| `src/main/agent-bundle.ts` | Agent 与分组全量配置包的序列化、解析与合并（纯函数；不含 API Key） | `serializeAgentBundle`、`parseAgentBundle`、`mergeAgentBundle` |
| `src/main/agent-exchange.ts` | 队员定义 ↔ Claude Code subagent Markdown 互换（纯函数；导入内容剥离派发协议标记） | `serializeAgentMarkdown`、`parseAgentMarkdown` |
| `src/main/skills.ts` | 共享目录技能库：SKILL.md 解析/CRUD/导入（纯 Node，路径参数注入便于 smoke） | `listSkills`、`readSkill`、`saveSkill`、`importSkill`、`parseFrontmatter`、`isValidSkillName` |
| `src/main/skill-targets.ts` | 技能安装目标注册表（三大 CLI 用户目录 + 中立共享位）与同步状态 | `resolveSkillTargets`、`installSkill`、`uninstallSkill`、`skillSyncState` |
| `src/main/mcp-store.ts` | 共享目录 MCP 服务器库 CRUD（`mcp/<name>.mcp.json`） | `listMcp`、`saveMcp`、`deleteMcp` |
| `src/main/hook-store.ts` | 共享目录 Hook 库 CRUD（HOOK.md + hook.json 事件定义） | `listHooks`、`saveHook`、`deleteHook`、`assertHookEvents` |
| `src/main/sources.ts` | 扩展源仓库：git clone 注册表、浏览发现资产、技能导入、marketplace 资产读取 | `addSource`、`syncSource`、`browseSource`、`installSkillsFromUrl`、`registerMarketplaceAsset` |
| `src/main/extension-catalog.ts` | 内置精选扩展源目录（随应用发布的"常用仓库"清单） | `EXTENSION_CATALOG` |
| `src/main/config-editor.ts` | 用户配置安全合并器：MCP/Hook/插件装/卸到各 CLI 用户级配置（先备份 .agentdeck-bak、只动自己的键、codex TOML 块级文本操作） | `installMcpTo*`、`installHookTo*`、`registerMarketplaceTo*`、`setClaudePluginEnabled`、`mcpState` |
| `src/main/plugin-cli.ts` | 插件装卸（v1 仅 claude）：借官方 CLI `plugin install/uninstall` 子命令，60s 超时强杀 | `installClaudePlugin`、`uninstallClaudePlugin` |
| `src/main/plugin-inventory.ts` | 插件/市场只读盘点（claude/zcode/codex 三 CLI，全容错） | `pluginInventory`、`marketplaceStatus`、`registeredMarketplaces` |

### 1.2 preload：IPC API 面（`src/preload/index.ts`）

单一文件经 `contextBridge.exposeInMainWorld('agentdeck', api)` 暴露类型安全桥；共 **141 个调用点 = 126 invoke + 14 事件订阅（on）+ 1 send**。类型全部来自 `src/shared/*`（`contracts.ts` 为 API 面契约）。按域归类：

| 域 | 方法（invoke） | 事件（on/send） | 主进程 handler 落点 |
| --- | --- | --- | --- |
| `tasks` | list/get/events/create/cancel/followUp/delete/retry/move/start/rewind/rename/fileDiff/respondPermission | task:events-invalidated、task:updated、task:deleted、task:focus、task:event、task:permission | `src/main/ipc/tasks.ts` |
| `issues` | list/get/create/runs/comments/update/addComment | issues:updated | `src/main/ipc/issues.ts` |
| `goals` | list/get/create/runs/checkpoints/snapshots/decisions/approveEvolution/evolve/evolveStep/rollback/start/pause/resume/cancel/continue/checkpoint/delete | goals:updated、goals:deleted | `src/main/ipc/goals.ts` |
| `meetings` | list/get/createRoom/getDoc/act/exportDoc/start/pause/resume/interject/cancel/delete | meetings:updated、meetings:deleted | `src/main/ipc/meetings.ts` |
| `automations` | list/create/update/delete/runNow | — | `src/main/ipc/catalog.ts` |
| `agents` | list/save/models/draft/improve/evaluate/importMd/exportMd | — | `src/main/ipc/catalog.ts` |
| `presets` | list/save/newId/models | — | `src/main/ipc/catalog.ts` |
| `settings` | get/set/probe | settings:updated | `src/main/ipc/system.ts` |
| `runtimes` | snapshot | — | `src/main/ipc/system.ts` |
| `analytics` | summary | — | `src/main/ipc/system.ts` |
| `sidecar` | status/sync/reconnect | sidecar:status | `src/main/ipc/system.ts`（handler）；事件由 `src/main/index.ts:296` 直推 |
| `updates` | getState/check/apply/applyAll/rollback | updates:state | `src/main/ipc/updates.ts` |
| `skills` | list/get/save/delete/import/installFromUrl/searchOnline/installOnline/openExternal/targets/install/uninstall/openDir | — | `src/main/ipc/skills.ts` |
| `mcp` | list/save/delete/targets/install/uninstall | — | `src/main/ipc/extensions.ts` |
| `hooks` | list/get/save/delete/targets/install/uninstall | — | `src/main/ipc/extensions.ts` |
| `plugins` | inventory/setEnabled/openDir/install/uninstall | — | `src/main/ipc/extensions.ts` |
| `marketplaces` | status/register/listPlugins/listRegistered | — | `src/main/ipc/extensions.ts` |
| `sources` | catalog/list/add/quickAdd/remove/sync/browse/listSkills/importSkill | — | `src/main/ipc/extensions.ts` |
| `worktrees` | prune | — | `src/main/ipc/system.ts` |
| 顶层 | `pickDir`（dialog:pick-dir）、`openPath`（shell:open）、`notify`（send） | — | `src/main/ipc/system.ts` |

### 1.3 renderer 结构简述（45 个 .tsx/.ts）

- 入口链：`src/renderer/index.html` → `src/renderer/src/main.tsx`（挂载 + 引入 10 个 css）→ `src/renderer/src/App.tsx`（视图路由 `board/issues/detail/usage/settings/automation/skills/agents` 8 视图 + TabBar + 命令面板 + 最近工作区）。
- API 层：`src/renderer/src/api.ts` —— `window.agentdeck` 的类型封装 + `useTasks`/`useSettings` 等 hooks（注意其中的 `useSidecar` 尚无消费方，见 §4）。
- 领域服务：`src/renderer/src/task-service.ts`（渲染层任务命令封装，组件只传领域值不碰 IPC payload）、`src/renderer/src/labels.ts`（状态中文标签）、`src/renderer/src/components/meeting/captains.ts`（队长资格判定）。
- 视图组件（`components/`）：`BoardView`（看板）、`IssuesView`、`TaskDetail`、`WorkspaceView`、`AgentsView`、`SkillsView`、`ExtensionsView`、`AutomationView`、`SubscriptionsView`、`UsageView`、`RuntimeView`、`SettingsView`、`UpdatePanel`、`DiffView`、`Markdown`、`TabBar`；子目录 `task/`（WorkerPane、TurnTimeline、ActivityTimeline、GitSummary、PermissionPrompt、SkillMenu）、`goal/`（GoalPanel、GoalCreateDialog）、`meeting/`（MeetingPanel、MeetingCard）、`usage/`（SubscriptionPanel、SubscriptionOverview、QuotaWidgetApp、subscriptionMeta）。
- 通用 UI（`ui/`）：`SideDock`（右侧停靠 + 详情面板，**渲染层循环依赖一环**）、`CodeViewer`（shiki 高亮）、`Palette`（命令面板）、`Toasts`、`Confirm`、`Menu`、`FloatWindow`、`EmptyState`、`IssueIdChip`。
- hooks（`hooks/`）：`useTaskEvents`（持久化+实时事件合并）、`eventMerge`、`turnModel`（回合模型构建，被 `scripts/smoke-turn-model.mjs` 直接消费）、`useIssueDetails`、`usePromptHistory`。
- 样式：`styles.css`/`tokens.css` + `polish/` 8 个分区样式。

### 1.4 shared 契约层（7 个文件）

| 文件 | 内容 |
| --- | --- |
| `src/shared/types.ts` | Task/TaskEvent/Issue/Run/Goal/Automation/AppSettings 等核心领域类型 + 事件 schema 常量 |
| `src/shared/contracts.ts` | 渲染层↔主进程 API 面契约（AgentDeckApi、各 Input/Snapshot） |
| `src/shared/taskflow.ts` | 任务/目标状态机纯函数（状态转移、终态集合、canRetry） |
| `src/shared/meeting.ts` | 会议域类型 + 状态常量 |
| `src/shared/forge.ts` | 锻造师草稿/评测契约 |
| `src/shared/skills.ts` | 技能元数据/详情/安装目标契约 |
| `src/shared/extensions.ts` | MCP/Hook/插件/市场/源仓库契约 |

---

## 2. 核心依赖链（邻接表）

以下为"谁 import 谁"的文本邻接表（仅列 `src/` 内相对导入；`→` 为静态 import，`(type)` 标注 type-only 导入即编译期擦除）。

### 2.1 主干一：任务执行 runner → executor → delegate

```text
src/main/index.ts        → runner, task-service, store, issue-store, goal-store, goal-controller,
                           meeting-controller, agent-sessions, automation-store, retention,
                           acceptance-verifier, settings, agents, presets, sidecar,
                           backends/{claude,codex,dsh,opencode,zcode,types}, git, skills,
                           event-log, ipc/register, hot/{pointer,resolve,shell,updater}
src/main/runner.ts       → executor, delegate, backends/dsh(仅 DSH_TURN_BUDGET_MS 常量), backends/types,
                           failure, git, permission-broker, retry-policy, scheduler, store,
                           task-finalizer, turn-lifecycle, shared/taskflow, shared/types
src/main/executor.ts     → backends/types            （执行面只依赖适配器接口，具体后端由组合根注入）
src/main/delegate.ts     → runner(type), backends/types, git, store, shared/types
src/main/task-service.ts → store, issue-store, shared/types
src/main/task-finalizer.ts → git, store, usage, shared/taskflow, shared/types
src/main/turn-lifecycle.ts → backends/types, shared/taskflow, shared/types
src/main/scheduler.ts    → shared/types
```

要点：`runner → executor` 是"编排 → 执行"，`executor` 只认 `backends/types` 接口；`runner → delegate` 是"编排 → 委派循环"，delegate 反向只在类型层引用 `TaskRunner`（见 §2.6 循环依赖）。五个后端适配器由 `index.ts` / `sidecar-runtime.ts` 在组合根创建后注入 `Map<string, AgentBackend>`，`runner.ts` 对 `backends/dsh` 的唯一依赖是一个预算常量。

### 2.2 主干二：goal-controller

```text
src/main/goal-controller.ts → goal-store, shared/contracts, shared/taskflow, shared/types
被谁引用（入边）： acceptance-verifier、index.ts、ipc/context(type)、sidecar-runtime、scripts/smoke-goal*.mjs(esbuild 直连)
src/main/goal-store.ts      → event-log, shared/taskflow, shared/types
src/main/acceptance-verifier.ts → goal-controller, shared/types
```

### 2.3 主干三：meeting-controller

```text
src/main/meeting-controller.ts → agent-sessions(值), meeting-store, meeting-context, meeting-room-doc/flow/materials, delegate(type), shared/meeting(-room)
被谁引用（入边）： index.ts、ipc/context(type)
src/main/agent-sessions.ts  → delegate, store, task-service, shared/types
src/main/meeting-store.ts   → shared/meeting
```

### 2.4 主干四：agent-forge

```text
src/main/agent-forge.ts  → agents, skills, backends/types, ipc/context(type), shared/forge
被谁引用（入边）： ipc/catalog（agents:draft/improve/evaluate 的唯一 IPC 出口）
src/main/agents.ts       → shared/forge, shared/types
src/main/agent-exchange.ts → agents, skills, shared/forge
```

### 2.5 主干五：sidecar

```text
src/main/index.ts            → sidecar.ts（SidecarManager）
src/main/ipc/context.ts      → sidecar.ts(type)
src/main/sidecar.ts          → （无 src 内静态依赖；运行时 spawn out/main/sidecar-server.js）
src/main/sidecar-server.ts   → sidecar.ts(协议版本常量), sidecar/protocol, event-log, sidecar-runtime, shared/types
src/main/sidecar-runtime.ts  → runner, goal-controller, goal-store, issue-store, store, task-service,
                               backends/{claude,codex,dsh,opencode,zcode,types}, shared/types
src/main/sidecar/protocol.ts → sidecar.ts(type-only 重导出面)
src/main/sidecar/index.ts    → sidecar, sidecar-server, sidecar-runtime, sidecar/protocol （桶，无出边入边）
```

要点：这是**进程级**两条腿——主进程内 `SidecarManager` 通过 spawn 拥有子进程；子进程 `sidecar-server`（独立构建入口）内 `SidecarRuntime` 自举出与主进程同构的执行栈。两侧经 `sidecar/protocol` 约定的 HTTP RPC 通信。

### 2.6 循环依赖判定（Tarjan SCC 全量扫描）

> 2026-09-20 更正：下表是原始基线快照。UI 统一改造已解开第 2 项渲染层三角环，`TurnTimeline` 现改依赖 `ui/interaction-center.ts`；当前边以 `deps.json` 为准（该机读图 2026-09 已随 dependency-cruiser 管线退役，现行以 CodeGraph 语义索引为准）。`smoke-ui-interaction-center.mjs` 直接消费中心/层栈及兼容导出，`smoke-ui-focus.mjs` 经 `fixtures/ui-focus-harness.tsx` 消费 `useInteractionLayer`、Confirm/Menu/Palette/SideDock；这些新增测试入口同样受附录 A 的公共 API 保护规则约束。

| # | 环 | 性质 | 风险与解耦点 |
| --- | --- | --- | --- |
| 1 | `src/main/delegate.ts` ↔ `src/main/runner.ts` | **类型级环**：delegate→runner 仅为 `import type { TaskRunner }`（`src/main/delegate.ts:6`，编译期擦除）；runner→delegate 为真实值导入（`src/main/runner.ts:7`） | 运行时无环，低风险。若想消除类型环：把 `TaskRunner` 的委派端口收窄成接口移入 `delegate.ts`（`RunnerPorts` 已有雏形） |
| 2 | `src/renderer/src/ui/SideDock.tsx` → `components/task/WorkerPane.tsx` → `components/task/TurnTimeline.tsx` → `ui/SideDock.tsx` | **真值导入三角环**（`SideDock.tsx:16`、`WorkerPane.tsx:15`、`TurnTimeline.tsx:9`） | 运行时依赖 ESM/CJS 提升才成立，重构风险点。解耦建议：`TurnTimeline` 需要的 `openDockItem` 抽到独立模块（如 `ui/dock-bus.ts`） |
| — | 其余全部 src 模块 | 无环（SCC 扫描仅上述两处多节点强连通分量；`ipc/context` 虽被 `agent-forge` 引用但全部为 type-only，且 context 不反向依赖 forge） | — |

### 2.7 全量邻接表（src/main，知识图谱直接可用）

```text
# 格式：源 -> 目标[, 目标…]（仅 src/ 内相对导入；含 type-only）
src/main/acceptance-verifier -> src/main/goal-controller, src/shared/types
src/main/agent-exchange -> src/main/agents, src/main/skills, src/shared/forge
src/main/agent-forge -> src/main/agents, src/main/backends/types, src/main/ipc/context, src/main/skills, src/shared/forge
src/main/agent-sessions -> src/main/delegate, src/main/store, src/main/task-service, src/shared/types
src/main/agents -> src/shared/forge, src/shared/types
src/main/analytics -> src/main/agents, src/shared/types
src/main/automation-store -> src/shared/types
src/main/backends/claude -> src/main/backends/cli-common, src/main/backends/cli-locator, src/main/backends/edit-meta, src/main/backends/types, src/shared/types
src/main/backends/cli-common -> src/shared/types
src/main/backends/cli-locator -> (none)
src/main/backends/codex -> src/main/backends/cli-common, src/main/backends/cli-locator, src/main/backends/edit-meta, src/main/backends/types, src/shared/types
src/main/backends/dsh -> src/main/backends/cli-common, src/main/backends/cli-locator, src/main/backends/dsh-acp, src/main/backends/types
src/main/backends/dsh-acp -> src/main/backends/cli-common, src/main/backends/cli-locator, src/main/backends/types, src/shared/contracts, src/shared/types
src/main/backends/edit-meta -> src/shared/types
src/main/backends/opencode -> src/main/backends/cli-common, src/main/backends/cli-locator, src/main/backends/edit-meta, src/main/backends/opencode-server, src/main/backends/types, src/shared/types
src/main/backends/opencode-server -> src/main/backends/edit-meta, src/main/backends/types, src/shared/contracts, src/shared/types
src/main/backends/types -> src/shared/contracts, src/shared/types
src/main/backends/zcode -> src/main/backends/cli-common, src/main/backends/edit-meta, src/main/backends/types, src/main/backends/zcode-config, src/main/backends/zcode-protocol, src/main/backends/zcode-transport, src/shared/types
src/main/backends/zcode-config -> src/main/backends/cli-common
src/main/backends/zcode-protocol -> src/main/backends/cli-common, src/main/backends/zcode-transport
src/main/backends/zcode-transport -> src/main/backends/cli-common
src/main/bootstrap -> src/main/hot/pointer, src/main/hot/resolve
src/main/config-editor -> src/shared/extensions, src/shared/skills
src/main/delegate -> src/main/backends/types, src/main/git, src/main/runner(type), src/main/store, src/shared/types
src/main/event-log -> src/shared/types
src/main/executor -> src/main/backends/types
src/main/extension-catalog -> src/shared/extensions
src/main/failure -> src/shared/types
src/main/git -> src/shared/contracts, src/shared/types
src/main/goal-controller -> src/main/goal-store, src/shared/contracts, src/shared/taskflow, src/shared/types
src/main/goal-store -> src/main/event-log, src/shared/taskflow, src/shared/types
src/main/hook-store -> src/main/skills, src/shared/extensions
src/main/hot/canonical -> (none)
src/main/hot/feed -> src/main/hot/verifier
src/main/hot/pointer -> (none)
src/main/hot/resolve -> src/main/hot/pointer, src/main/hot/verifier
src/main/hot/shell -> src/main/hot/zip
src/main/hot/trust -> (none)
src/main/hot/updater -> src/main/hot/feed, src/main/hot/pointer, src/main/hot/resolve, src/main/hot/shell, src/main/hot/trust, src/main/hot/verifier, src/main/hot/zip, src/shared/contracts, src/shared/types
src/main/hot/verifier -> src/main/hot/canonical, src/main/hot/trust
src/main/hot/zip -> (none)
src/main/index -> src/main/acceptance-verifier, src/main/agent-sessions, src/main/agents, src/main/automation-store, src/main/backends/{claude,codex,dsh,opencode,types,zcode}, src/main/event-log, src/main/git, src/main/goal-controller, src/main/goal-store, src/main/hot/{pointer,resolve,shell,updater}, src/main/ipc/register, src/main/issue-store, src/main/meeting-controller, src/main/meeting-store, src/main/presets, src/main/retention, src/main/runner, src/main/settings, src/main/sidecar, src/main/skills, src/main/store, src/main/task-service, src/shared/types
src/main/ipc-validation -> src/main/agents, src/main/presets, src/shared/contracts, src/shared/types
src/main/ipc/catalog -> src/main/agent-exchange, src/main/agent-forge, src/main/agents, src/main/backends/zcode-config, src/main/ipc-validation, src/main/ipc/context, src/main/presets, src/shared/forge
src/main/ipc/context -> src/main/agents, src/main/automation-store, src/main/backends/types, src/main/goal-controller, src/main/hot/updater, src/main/issue-store, src/main/meeting-controller, src/main/presets, src/main/runner, src/main/sidecar, src/main/store, src/main/task-service, src/shared/types （注：本文件大量为 type-only）
src/main/ipc/extensions -> src/main/config-editor, src/main/extension-catalog, src/main/hook-store, src/main/ipc-validation, src/main/ipc/context, src/main/mcp-store, src/main/plugin-cli, src/main/plugin-inventory, src/main/skills, src/main/sources, src/shared/extensions
src/main/ipc/goals -> src/main/ipc-validation, src/main/ipc/context
src/main/ipc/issues -> src/main/ipc-validation, src/main/ipc/context, src/shared/types
src/main/ipc/meetings -> src/main/ipc-validation, src/main/ipc/context, src/shared/meeting, src/shared/meeting-room
src/main/ipc/register -> src/main/ipc/{catalog,context,extensions,goals,issues,meetings,skills,system,tasks,updates}
src/main/ipc/skills -> src/main/ipc-validation, src/main/ipc/context, src/main/skill-targets, src/main/skills
src/main/ipc/system -> src/main/analytics, src/main/backends/zcode-config, src/main/git, src/main/ipc-validation, src/main/ipc/context, src/main/runtime
src/main/ipc/tasks -> src/main/git, src/main/ipc-validation, src/main/ipc/context, src/main/usage, src/shared/taskflow, src/shared/types
src/main/ipc/updates -> src/main/ipc/context, src/shared/contracts
src/main/issue-store -> src/main/store, src/main/task-index-io, src/shared/taskflow, src/shared/types
src/main/mcp-store -> src/main/skills, src/shared/extensions
src/main/meeting-controller -> src/main/agent-sessions, src/main/delegate(type), src/main/meeting-context, src/main/meeting-room-{doc,flow,materials}, src/main/meeting-store, src/main/prompts/meeting, src/shared/meeting, src/shared/meeting-room
src/main/meeting-store -> src/shared/meeting
src/main/permission-broker -> src/shared/contracts
src/main/plugin-cli -> src/main/backends/cli-common, src/main/backends/cli-locator, src/shared/extensions
src/main/plugin-inventory -> src/main/config-editor, src/main/sources, src/shared/extensions
src/main/presets -> src/shared/types
src/main/retention -> src/main/event-log, src/main/issue-store, src/main/store, src/main/task-service, src/shared/types
src/main/retry-policy -> src/shared/types
src/main/runner -> src/main/backends/dsh, src/main/backends/types, src/main/delegate, src/main/executor, src/main/failure, src/main/git, src/main/permission-broker, src/main/retry-policy, src/main/scheduler, src/main/store, src/main/task-finalizer, src/main/turn-lifecycle, src/shared/taskflow, src/shared/types
src/main/runtime -> src/main/backends/types, src/shared/types
src/main/scheduler -> src/shared/types
src/main/settings -> src/shared/types
src/main/sidecar -> (none)
src/main/sidecar-runtime -> src/main/backends/{claude,codex,dsh,opencode,types,zcode}, src/main/goal-controller, src/main/goal-store, src/main/issue-store, src/main/runner, src/main/store, src/main/task-service, src/shared/types
src/main/sidecar-server -> src/main/event-log, src/main/sidecar, src/main/sidecar-runtime, src/main/sidecar/protocol, src/main/task-index-io, src/shared/types
src/main/sidecar/index -> src/main/sidecar, src/main/sidecar-runtime, src/main/sidecar-server, src/main/sidecar/protocol
src/main/sidecar/manager -> src/main/sidecar
src/main/sidecar/protocol -> src/main/sidecar
src/main/sidecar/server -> src/main/sidecar-server
src/main/skill-targets -> src/main/skills, src/shared/skills
src/main/skills -> src/shared/skills
src/main/sources -> src/main/config-editor, src/main/skills, src/shared/extensions
src/main/store -> src/main/event-log, src/main/task-index-io, src/shared/types
src/main/task-finalizer -> src/main/git, src/main/store, src/main/usage, src/shared/taskflow, src/shared/types
src/main/task-service -> src/main/issue-store, src/main/store, src/shared/types
src/main/turn-lifecycle -> src/main/backends/types, src/shared/taskflow, src/shared/types
src/main/usage -> src/shared/types
```

---

## 3. 清理清单

### 3.1 根目录八项核查

核查方法：`git ls-files`（跟踪状态）× 主检出磁盘（`D:\agentdeck`，本快照不含这些未跟踪内容）× 全仓 `git grep` 引用扫描。

| 对象 | git 跟踪 | 磁盘状态（主检出） | 仓库内引用点 | 建议 | 理由 |
| --- | --- | --- | --- | --- | --- |
| `gui-forge-test/` | 0 个文件（未跟踪、未忽略） | 存在，**空目录**（4KB，无内容） | 仅 `CHANGELOG.md` 历史条目提及 | **删** | 空目录无任何内容与代码引用；实验脉络已由 CHANGELOG 留痕 |
| `teardown/` | 0 个文件；其中 `teardown/repos/` 被 `.gitignore:29` 显式忽略 | 存在，1.2GB，内容仅 `repos/`（竞品学习用 git clone） | `.gitignore` 注释指向 `docs/LOOP-ENGINEERING.md`；配套笔记在被跟踪的 `docs/teardown/*.md` | **留**（或把 `repos/` 移到仓库外的学习目录） | clone 是本地学习资料，已正确忽略，不影响仓库；真正有价值的拆解结论已入库（`docs/teardown/` 7 篇）。若追求目录清爽，移出仓库根即可，不必删 |
| `agentdeck-task-branches-backup.bundle` | 0 个文件；被 `.gitignore:32` 显式忽略 | 存在，1.4MB git bundle | 仅 `.gitignore` | **移入 backups/**（仓库外统一备份目录） | 分支历史备份，与代码库无关；集中到仓库外 `backups/` 后可从 .gitignore 移除该行（后续轮次再做） |
| `agentdeck-worktree-backups/` | 0 个文件；被 `.gitignore:33` 忽略 | 存在，12MB，约 87 项 | 仅 `.gitignore` | **移入 backups/** 或留 | worktree 快照备份，性质同上 |
| `.sessions/` | 0 个文件；被 `.gitignore:18` 忽略 | 存在，140KB | 无（注意：`src/main/backends/dsh-acp.ts:73` 的 `'./.sessions'` 是 dsh headless 模式在**其运行 cwd** 的持久化根默认值，与仓库根此目录同名不同物） | **留** | 应用本地会话数据，运行时产物 |
| `.agentdeck-worktrees/` | 0 个文件；被 `.gitignore:38` 忽略 | 存在，16MB | `.gitignore` 注释："worktrees are registered per-machine" | **留** | 工具（本 agent 会话）的 worktree 停放区，**当前会话就运行在其中**，绝不可动 |
| `docs/teardown/` | **7 个文件已跟踪**（CC/DEER-FLOW/LEARN-CLAUDE-CODE/MULTI-AGENT-MEETING/OPENCODE/OUROBOROS/RUFLO 拆解笔记） | 与仓库一致 | `.gitignore:29` 注释经 `docs/LOOP-ENGINEERING.md` 关联 | **留** | 竞品拆解知识资产，是后续知识图谱/设计的原始素材 |
| `docs/reports/` | **6 个文件已跟踪**（ANALYSIS/ARCHITECTURE-REVIEW/CONCURRENCY-HOTFIX/MULTICA-PROMPTS/MULTICA-TEARDOWN/ZCODE-UI-STUDY） | 与仓库一致 | 被 `README.md`、`docs/CONSTRUCTION-PLAN.md`、`docs/HOT-UPDATE-COMPARISON.md`、`docs/LOOP-ENGINEERING.md`、`docs/ORCHESTRATION-GOAL-CONSTRUCTION.md` 引用；`scripts/stress-codex.mjs` 又被 `docs/reports/CONCURRENCY-HOTFIX-REPORT.md` 引用 | **留** | 架构评审与热修报告，被多条文档交叉引用，删除会断链 |

小结：八项中**无一被 git 跟踪于根目录堆放**（根目录的六项全部未跟踪且基本已忽略，两项 docs 已跟踪且被引用）。真正能"清爽"的动作只有：删空目录 `gui-forge-test/`、把两个备份对象移到仓库外 `backups/`——均属后续轮次（本轮只读）。

### 3.2 scripts/ 与 package.json 对齐（65 个 .mjs + fixtures/）

package.json：61 条直连脚本 + 4 条聚合（`smoke:stage6`、`smoke:stage7`、`smoke:stage8`、`smoke:all`）。57 个 `smoke-*.mjs` 中 56 个已挂 npm script，8 个非 smoke 工具脚本全部挂载或被调用。

**孤儿脚本（package.json、其他脚本、文档三处均无引用）——3 个：**

| 脚本 | 性质 | 建议 |
| --- | --- | --- |
| `scripts/cdp-walk.mjs` | CDP 调试走查脚本 | 移入 `scripts/archive/`（或删）；先和作者确认非在用调试工具 |
| `scripts/make-icon.mjs` | 图标生成一次性工具（产物已在 `build/`） | 保留价值低，移入 `scripts/archive/` |
| `scripts/smoke-queue-recovery.mjs` | smoke 脚本（内含 esbuild 构建 src/main） | 已挂 `smoke:queue-recovery` 并纳入验收单（2026-09-28 第六轮起），勿再当孤儿 |

**非孤儿但未挂 npm script 的 2 个：**

| 脚本 | 被谁引用 | 建议 |
| --- | --- | --- |
| `scripts/gen-hot-key.mjs` | `scripts/ship.mjs`（发布链内调用，生成热更密钥对） | 留（发布工具链一部分） |
| `scripts/stress-codex.mjs` | `docs/reports/CONCURRENCY-HOTFIX-REPORT.md`（并发热修的复现压测） | 留（报告的可复现附件），或随报告归档 |

**未纳入 `smoke:all` 全量串的直连脚本（非孤儿，按设计单独跑）：** `smoke:zcode`、`smoke:cli-adapters`（别名 `smoke:clis`）、`smoke:opencode-real`、`smoke:opencode-cli-real`、`smoke:dsh-acp-real`（以上多为依赖本机真实 CLI 安装的 `-real` 类）、`smoke:markdown`、`smoke:hot-pointer`、`smoke:hot-payload`、`smoke:hot-shell`（热更专项，`smoke:stage8` 只取 sidecar+build）。

**npm 名与文件名不一致的映射（知识图谱建边时注意）：** `smoke`→`smoke-runner.mjs`、`smoke:clis`→`smoke-cli-adapters.mjs`、`smoke:worktrees`→`smoke-worktree-lifecycle.mjs`（链上还有 `smoke:worktree-ownership`/`smoke:worktree-timeout`）、`e2e:delegate`→`e2e-delegate-real.mjs`、`release:hot`→`release-hot.mjs`、`deploy:hot`→`deploy-feed.mjs`。

**脚本与 src 的另一条边（esbuild 直连）**：约 40 个 smoke 脚本用 esbuild 把 `src/**` 单文件打成 CJS 直接调用导出函数（如 `smoke-goal-guards.mjs` → `src/main/goal-controller.ts`），因此**大量 export 是测试面契约，不是死代码**——详见 §4。

---

## 4. 死代码候选

判定方法：全量解析 `src/**` 的导出符号，交叉扫描 (a) src 内其他文件的整词引用、(b) `scripts/*.mjs` 的引用（smoke 会 esbuild 直连消费）、(c) 符号在**定义文件内部**的使用（排除 export 行）、(d) 构建入口与运行时入口豁免。按置信度分三档：

### 4.A 高置信：完全死（导出后无任何调用方，连定义文件内部也不用）——11 个符号 + 3 个文件

| 位置 | 符号 | 性质 | 建议 |
| --- | --- | --- | --- |
| `src/main/git.ts:665` | `cleanupWorktree` | `= reclaimWorktree` 的旧名兼容别名 | 删（连先更新 CHANGELOG 口径） |
| `src/main/git.ts:666` | `pruneWorktree` | `= pruneWorktrees` 旧名别名 | 删 |
| `src/main/goal-controller.ts:44-48` | `computeGoalProgressKey` / `stableProgressKey` / `computeProgressKey` | 三个均为 `progressKeyForOutput` 的历史迭代别名 | 删 |
| `src/main/task-service.ts:279` | `TaskCreationService` | `= TaskService` 别名 | 删 |
| `src/main/event-log.ts:513` | `isDurableEvent` | 定义后从未被调用 | 删或补调用 |
| `src/main/hot/pointer.ts:36` | `channelDirName` | 定义后从未被调用 | 删 |
| `src/main/hot/shell.ts:33` | `shellDirs` | 定义后从未被调用（sweepOldShellDirs 另行拼路径） | 删 |
| `src/main/ipc-validation.ts:416` | `parseOptionalBoolean` | 定义后从未被调用 | 删 |
| `src/renderer/src/api.ts:26` | `useSidecar` | hook 定义后无组件消费（侧车 UI 尚未接） | 留待侧车 UI 接入，或删（接入时重写） |
| `src/main/sidecar/manager.ts` | 整文件 | 纯再导出垫片，无引用方、非构建入口 | 删（真身是 `src/main/sidecar.ts`） |
| `src/main/sidecar/server.ts` | 整文件 | 纯再导出垫片，无引用方、非构建入口 | 删（真身是 `src/main/sidecar-server.ts`） |
| `src/main/sidecar/index.ts` | 整文件 | 公共桶（注释称"为未来 RPC 拆分预留"），当前无引用方、非构建入口 | 二选一：删；或让 `ipc/context` 等改从桶导入使其成为唯一公共面（推荐后者，注释意图如此） |

### 4.B 中置信：冗余导出（仅定义文件内部使用，export 是无人消费的"准公共面"）

共约 150 个符号（src/main 顶层 92、子目录 31、renderer 17、shared 21——已剔除被 smoke 脚本消费的约 40 个"测试面"符号）。典型代表：

| 文件 | 代表符号（完整清单见附录 B） |
| --- | --- |
| `src/main/agent-forge.ts` | `ensureForgeSkill`、`buildDraftPrompt`、`parseDraftResponse` 等 8 个纯函数（内部被 draftAgent/improveAgent 组合） |
| `src/main/config-editor.ts` | `codexConfigFile`、`writeJsonWithBackup`、`readCodexMcpBlock`、`BACKUP_SUFFIX` 等 5 个 |
| `src/main/delegate.ts` | `ContinueCall`、`RoundNote`、`ReviewCall`、`DelegationContext`、`DelegationOutcome`（类型契约） |
| `src/main/meeting-controller.ts` | `stripMeetingTags`（旧会议发言镜像） |
| `src/main/runner.ts` | `RunnerPorts`、`TaskCreator`、`ConsultHandler` 等 7 个类型 |
| `src/main/turn-lifecycle.ts` | `EventGateState`、`TurnHandle` 等 5 个类型 |
| `src/main/backends/*`、`src/main/hot/*` | 主要是类型/选项契约导出 |
| `src/shared/*` | `Theme`、`TaskEventKind`、`IpcResult` 等 21 个类型（**契约文档面，建议保留**） |

处置建议：**不要批量删**。其中类型导出是"契约即文档"；函数/常量类可按文件顺手降级为模块私有（去 `export`），无行为风险（typecheck 即可验证）。优先级低于 §4.A。

### 4.C 已排除的误报（smoke 测试面，勿当死代码）

以下符号在 src 内无消费方，但被 `scripts/*.mjs` esbuild 直连调用，属于**被测试固化的公共 API**：`DEFAULT_BLOCK_CAP`/`DOOM_LOOP_THRESHOLD`/`MAX_PHASE_EXECUTIONS`/`detectDoomLoop`/`explainGoalBudget`/`progressKeyForOutput`（smoke-goal-guards）、`TASK_INDEX_SCHEMA_VERSION`/`migrateTaskIndex`（smoke-migration）、`migrateTaskEvent`/`UnsupportedTaskEventVersionError`（smoke-event-log）、`FILE_DIFF_MAX_CHARS`/`normalizeRepoFilePath`（smoke-file-diff）、`createZipStore`（release-hot + smoke-hot-shell）、`TRUST_KEYS`（gen-hot-key）、BoardView 日期函数族（smoke-board-retention）、`parseConsults`/`parseInvestigates`/`parseReviews`/`parseRoundNotes`/`strip*`（smoke-delegate/round/meeting-*）、`buildTurns`（smoke-turn-model）、`canRetry`/`taskStatusToRunStatus`（smoke-taskflow）、`sweepExpiredIssues`（smoke-board-retention）、`setWorktreeManualKeep`/`worktreeAvailability`（smoke-worktree-lifecycle）、`worktreeAddTimeoutFor`/`estimateWorktreeFileCount`/`clearWorktreeFileCountCache`/`gitPerfArgs`/`WORKTREE_ADD_BASE_TIMEOUT_MS`/`WORKTREE_ADD_TIMEOUT_PER_10K_FILES_MS`/`WORKTREE_ADD_TIMEOUT_PER_GIB_MS`/`WORKTREE_ADD_MAX_TIMEOUT_MS`/`WORKTREE_ADD_PROGRESS_STALL_MS`/`WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS`/`WORKTREE_LARGE_REPO_BYTES_THRESHOLD`/`WORKTREE_FILE_COUNT_TTL_MS`（smoke-worktree-timeout）、`countEditLines`（smoke-edit-meta）、`parseDiff`（smoke-diff）。

---

## 5. 知识图谱生成素材约定

本文档可直接机械转换为图，建议节点/边类型：

- **节点**：`file`（本文所有表格行，id 用仓库相对路径）；`symbol`（表格"关键导出"列，id 形如 `src/main/runner.ts#TaskRunner`）；`ipc-domain`（§1.2 的 20 个域）；`npm-script`（§3.2 的 65 个脚本）；`doc`（docs/ 32 篇 md）。
- **边**：
  - `file --imports--> file`（§2.7 全量邻接表，一行一边；`(type)` 标注可作边属性 `kind: type-only`）；
  - `file --exports--> symbol`（§1.1 各表"关键导出"列）；
  - `ipc-domain --handled-by--> file`（§1.2 末列）；`ipc-domain --exposed-by--> src/preload/index.ts`；
  - `npm-script --runs--> file(scripts/)`（§3.2，注意 4 条改名映射）；
  - `file(scripts/) --bundles--> file(src)`（§3.2 末段的 esbuild 直连边，这是区分死代码与测试面的关键边）；
  - `file --spawns--> src/main/sidecar-server.ts`（进程边：`src/main/sidecar.ts` 运行时 spawn 编译产物）；
  - `cycle-member` 标记（§2.6 的 2 个环）。
- **特殊节点**：`src/main/bootstrap.ts` 与 `src/main/index.ts` 是"入口"节点（index 无静态入边是动态 require 所致）；`out/main/sidecar-server.js` 是 `src/main/sidecar-server.ts` 的构建产物入口。

## 附录 A：smoke 脚本 → src 直连清单（esbuild entryPoints）

> 2026-12-23 增补：`smoke:stage6`、`smoke:all` 改由 `scripts/run-smokes.mjs` 并行执行（成员清单在对应的 `:serial` 脚本）；`smoke-delegate` 场景 F–U 拆到 `smoke-delegate-scenarios`（直连 `runner` / `store` / `delegate` / `git`），共用帮手在 `scripts/fixtures/delegate-smoke.mjs`；`smoke:resume` 为真机测试，已移出全量；`smoke:changed` 用 `scripts/lib/smoke-graph.mjs` 实时推导 smoke → src 触达关系来选测，不读本附录。

> 2026-10-02 会议反馈修订：`smoke-meeting-public`、`smoke-meeting-history` 直连 `main/meeting-context.ts` 的 `assembleMeetingContext`、`publicTurns`、`publicVersion`、`chairTurnIds`，这些导出继续受公共 API 保护；按用户明确要求撤销宿主字符限额/自动摘录，相关限制常量与错误类型退出契约，回归改为验证全部正文完整投递、旧投递审计兼容、千条历史单次序列化。不是按“src 内部零引用”删除测试导出。

> 2026-10-01 增补：`smoke-hot-transaction` 直连消费 `runner.ts` 的 `TaskRunner`（`isIdle` / `sessionCount` / 任务与停机入口）和 `store.ts` 的 `TaskStore`，覆盖已完成缓存会话、追问回合与更新门禁，以及完成任务后的真实 Electron 停机重启；这些导出同样受本附录公共 API 保护规则约束。

> 2026-10-01 性能回归增补：`smoke-renderer-data` 直连 `renderer/src/data-store.ts` 的 `createDeltaList`，并通过夹具渲染 `api.ts` 的 `useTasks` / `useIssues` 与 `BoardView`；`smoke-renderer-events` 直连 `hooks/taskEventsController.ts` 的 `TaskEventsController` / `TASK_EVENT_BATCH_MAX_ITEMS` 及 `Markdown.tsx` 的 `Markdown`；`smoke-store-performance` 的 esbuild stdin 入口直连 `main/store.ts` 的 `TaskStore` 、`main/event-log.ts` 的 `EventLog` 与 `main/issue-store.ts` 的 `IssueStore`；`smoke-issue-performance` 直连 `main/issue-store.ts` 的 `IssueStore`。这些导出受本附录公共 API 保护规则约束，汇总入口为 `npm run smoke:performance`。

> 2026-10-01 增补：`smoke-hot-updater` 直连消费 `hot/zip.ts` 的 `createZipStore` / `extractZipStore`，覆盖反斜杠路径逃逸拒绝、正常条目解压与端到端更新失败回退；这些导出同样受本附录公共 API 保护规则约束。

`smoke-automation`→`automation-store`；`smoke-cli-errors`→`backends/cli-common`；`smoke-continue`→`sidecar-runtime`；`smoke-diff`→`renderer/DiffView`；`smoke-git-process`→`git/exec`,`git-ui/exec`,`git-ui/lock`,`automation-engine`；`smoke-dsh-acp(-real)`→`backends/dsh-acp`；`smoke-dsh-budget`→`runner`+`store`；`smoke-edit-meta`→`backends/edit-meta`；`smoke-event-log`→`store`+`event-log`；`smoke-persistence`→`store`+`issue-store`+`task-service`+`persistence`+`task-index-io`；`smoke-execution-services`→`executor`+`retry-policy`；`smoke-extensions`→`src/main`（多文件）；`smoke-failure`→`failure`+`runner`+`store`；`smoke-file-diff`→`git`；`smoke-final-dedup`/`smoke-resume`/`smoke-zcode(-protocol)`→`backends/zcode`；`smoke-flow`/`smoke-retry`/`smoke-model`/`smoke-lifecycle`→`runner` 族（模板化多文件）；`smoke-queue-recovery`→`runner`+`store`+`persistence`+`git`（`setWorktreeOwner`+`reclaimWorktree`）+`handoff`（`reconcileStartupTasks`）；`smoke-git-errors`/`smoke-worktree-lifecycle`→`git`；`smoke-worktree-timeout`→`git`+`store`；`smoke-goal(-guards)`→`goal-controller`+`goal-store`(+`ipc-validation`)；`smoke-hot-*`→`hot/canonical`(+`hot/zip`)；`smoke-ipc-validation`→`ipc-validation`；`smoke-issue-persistence`→`issue-store`+`issue-relay`；`smoke-issues`→`issue-store`；`smoke-markdown`→`renderer/Markdown`；`smoke-migration`→`store`；`smoke-opencode-server`→`backends/opencode-server`；`smoke-opencode(-real|-cli-real)`→`backends/opencode`；`smoke-permission`→`permission-broker`；`smoke-pet-behavior`→`shared/pet`；`smoke-pet-life`→`shared/pet-life`；`smoke-pet-store`→`pet/pet-store`+`pet/packs`；`smoke-pet-brain`→`pet/pet-brain`+`pet/pet-llm`+`shared/pet-lines`；`smoke-pet-pack`→`shared/pet`+`pet/packs`（直连反校验 `scripts/pet-pack.mjs` 产物）；`smoke-retitle-cap`→`runner`+`store`；`smoke-round`→`delegate`；`smoke-runner`→`runner`+`store`；`smoke-runtime-analytics`→`analytics`+`runtime`；`smoke-sidecar`→`sidecar-server`+`sidecar`；`smoke-skills`→`skills`+`skill-targets`；`smoke-sparse-worktree`→`git`+`delegate`+`runner`+`store`；`smoke-taskflow`→`shared/taskflow`；`smoke-turn-lifecycle`→`turn-lifecycle`；`smoke-turn-model`→`renderer/hooks/turnModel`+`eventMerge`；`e2e-delegate-real`→`src/main`（端到端）。

> 2026-09-24 增补：`src/main/issue-relay.ts` 为新增模块（Issue 评论统一中继：64KB 通道钳制 + 未送达统一降级出口），被 `smoke-issue-persistence` 直连消费；`git.ts` 新增导出 `mergeIntoManagedWorktreeDetached` / `realignCleanWorktreeToHead` / `reportCopyRelPath` / `sweepReportCopies` / `deleteReportCopies` / `resolveRepositoryRoot` 被 `smoke-delegate` 与 `smoke-worktree-ownership` 直连消费，同样受本附录公共 API 保护规则约束。

> 2026-09-26 增补：`smoke-worktree-lifecycle` 直连消费 `git.ts` 的 `worktreePoolEntriesForTest` / `WORKTREE_POOL_MAX_PER_REPO` / `createWorktreeAtBranch`，覆盖并发归池容量、满池回收和失败后复用；这些导出同样受本附录公共 API 保护规则约束。`smoke-delegate-reject` 直连消费 `runner` / `store` / `delegate`，覆盖拒单派单身份、回灌及重启恢复。

> 2026-09-28 增补：`smoke-delegate` 直连消费 `delegate.ts` 的 `REPORT_INLINE_MAX` / `buildChildReportBody`（回灌 C 保底与 summary 总结轮断言）及 `runner.ts` 的 `sendChildSummaryTurn`（总结轮独立通路，经 `DelegationContext.sendChildSummaryTurn` 接线），同样受本附录公共 API 保护规则约束；原直连符号 `REPORT_CONCLUSION_CHARS` / `REPORT_BODY_HARD_CAP` 已随回灌去截断改造移除，无残留消费。

> 2026-09-28 增补（第五轮）：`runner.ts` 新增公共诊断面 `sniffBufferChars` / `suspendDelegateSpawns`，被 `smoke-delegate-reject`（场景 SN 嗅探缓冲压缩）与 `smoke-delegate-mutation`（变异红测）直连消费；新建 `scripts/smoke-delegate-mutation.mjs`（npm `smoke:delegate-mutation`）经临时源码树变异直连 `runner` + `scheduler` + `delegate`，为建单门禁 / cancelled 零合入 / 嗅探暂停清缓冲三项修复提供「旧代码下断言必红」的红证，同样受本附录公共 API 保护规则约束。
> 2026-09-28 增补（第六轮）：`handoff.ts` 的 `reconcileStartupTasks` 改为 async 并新增可选依赖 `bindWorktreeOwner`（生产接线 `git.setWorktreeOwner`），被 `smoke-run-ownership-repair` 与 `smoke-queue-recovery` 直连消费（后者 queued/holding 收场段自本轮起直接调用真实实现，不再内联镜像）；`smoke-delegate-reject` 新增场景 J3C 直连消费 `store.updateIf` 实例覆写契约与 `closeSpawnedChild` 收口语义（撤销落空让位零回收）；`smoke-delegate-mutation` 直连范围扩为 `runner` + `store` + `handoff`（新增红5 收口条件撤销 / 红6 holding 收场两枚红证）。以上同样受本附录公共 API 保护规则约束。
> 2026-09-28 增补（第七轮）：`git.setWorktreeOwner` 第三参改为任务侧证据对象 `WorktreeOwnerExpectation`（世代/出生 owner/出生分支，全部取自任务登记、磁盘不做自证），`smoke-queue-recovery` 直连面新增 `git.reclaimWorktree`（池化复用防旧世代认领复现）并继续直连 `setWorktreeOwner`；`smoke-delegate-mutation` 直连范围再扩为 `runner` + `store` + `handoff` + `git`（红7/红10/红11）+ `persistence`（红9 死执行身份夹具）+ `index`（仅编译产物文本断言总兜底，红9），红9 扩展覆盖转投异常按单捕获与 index 总兜底、新增红10 任务侧世代证据 / 红11 改绑完备条件 / 红12 残缺登记不免检三枚红证。以上同样受本附录公共 API 保护规则约束。
> 2026-09-28 增补（第八轮·路径键专项）：`git.ts` 新增 `worktreePathKey`（与 `sameWorktreePath` 同源的路径键规范化：resolve + Windows 大小写折叠）与测试探针出口 `setWorktreePathLockProbeForTest`（类型 `WorktreePathLockProbe`），`WORKTREE_POOL_OWNER` 常量新增直连消费方；`smoke-worktree-lifecycle` 直连面扩为 `git`（+`setWorktreeOwner`/`setWorktreePathLockProbeForTest`/`WORKTREE_POOL_OWNER`），新增大小写别名并发专项（别名写法同锁同池登记、池复用临界区与核验+写入互斥的计数探针、池成员检查别名命中）；`smoke-delegate-mutation` 红9 拆为核实异常按单捕获/转投异常按单捕获/index 总兜底三枚、红11 拆为世代/owner/分支/可绑定四枚单守卫红证，红证判定收紧为「exit 3 且命中具名 RED: 断言」。以上同样受本附录公共 API 保护规则约束。
> 2026-09-28 增补（第九轮·全库路径别名收口）：`git.ts` 的 `worktreePathKey` / `sameWorktreePath` 改为导出（全库唯一实现），`store.ts` 新增 `./git` 依赖边（`claimWorktreeCleanup` 仓库归属与清理租约按路径键折叠，别名写法的在跑任务必须被租约覆盖）、`delegate.ts` / `runner.ts` / `ipc/system.ts` 改用同源折叠判定（共享目录/子单树归属、会话重建换基线判定、清扫状态同步配对），`git.ts` 内部另收口清扫元数据配对、merge 脚手架保留与原位合并根目录判定、文件数缓存键、报告副本 GC 仓库集合去重、托管目录标记段切分与 Git 注册表查找、清扫遍历按路径键去重；`smoke-worktree-lifecycle` 新增夹具 D（全路径别名：仓库前缀+托管目录标记段+树名段三段全变体，锁/池/池成员检查/清扫命中全链路），`smoke-worktree-ownership` 新增别名租约覆盖与清扫状态同步别名配对两案，`smoke-worktree-timeout` 新增缓存键别名命中案，`smoke-delegate` 新增 M2 别名 workdir 不重建会话案；`smoke-delegate-mutation` 红9① 拆为内层核实 catch / 外层兜底 catch 两枚单守卫红证（新增 RED9_HOLD_WRITE 场景）、红11④ 拆为 pooled 状态守卫 / 进程内池登记守卫两枚（新增 RED11_POOL_STATUS / RED11_POOL_REGISTRY 场景），红证判定收紧为「exit 3 且命中本红证预期断言标识」（各案新增 `expectedRed` 字段，前置/无关断言误红不再计红）。以上同样受本附录公共 API 保护规则约束。
> 2026-09-28 增补（第十轮·别名收口扫尾五项）：`git.ts` 新增导出 `uniquePathsByKey`（路径集合按 `worktreePathKey` 折叠去重、保留首个解析写法，`deleteReportCopies` 的内联去重同轮收编为唯一实现），启动清扫（`index.ts`）与手动清扫（`ipc/system.ts`）的仓库集合改用之（别名写法同库只扫一次、不并发重扫）；`pruneWorktrees` 的登记查找改复用 `registeredWorktreeForPath`（与 `verifyWorktreeGeneration` 同一折叠语义，磁盘目录名与 Git 注册表键仅大小写不同仍取得到登记与分支）；`runner.ts` 的 `gitUsableCache` 缓存键改 `worktreePathKey`（别名写法命中同一份探测缓存，不重复探测）；`acceptance-verifier.ts` 新增 `./git` 依赖边（`file/path exists` 根目录归属判定按路径键折叠，界内前缀与目录边界同一套折叠语义）；`smoke-worktree-lifecycle` 夹具 D3 断言收紧（扫描数按「磁盘+sidecar+Git 注册表三源并集折叠」预言机断言别名条目只扫一次，removed/failed/审计记录比对全改路径键折叠——由此暴露并钉死旧字面量断言对别名拼写落盘 sidecar 形同虚设的虚检，按「折叠后恰好一份 removed 审计记录」的审计语义重写）并新增清扫仓库集合折叠去重案；`smoke-goal-spec` 新增验收器别名归属两案（判据按别名写法指向仓库内文件仍判界内、前缀陷阱兄弟目录不误包含）。以上同样受本附录公共 API 保护规则约束。
> 2026-09-29 增补（第十一轮·树名标记与路径等价收口六项）：`git.ts` 新增内部判定 `hasMergeScaffoldMarker`（树名标记 `.agentdeck-merge-*` / `.agentdeck-merge-detach-*` 按平台路径语义识别，win32 折叠、posix 精确），`verifyWorktreeGeneration` 的 detach 守卫与 `reclaimWorktreeUnlocked` / `pruneWorktrees` 的脚手架豁免（synthetic 元数据、crashLeftover、claimWorktree 租约）全部换用——重挂分支的 detach 脚手架按别名树名回收同样被拒；`acceptance-verifier.ts` 界内前缀在根键自带分隔符（盘符根 `C:\` / POSIX 根 `/`）时不再拼第二个 sep；`ipc/tasks.ts` 新增导出 `collectWorktreeReclaims`（删单回收清单按路径键折叠去重，保留首个原始写法与对应 owner，`tasks:delete` 改用之）；`backends/cli-common.ts` 新增导出 `sameExecutablePath`（可执行路径等值按平台折叠，`runCliJsonl` 与 `zcode-transport` 的 ELECTRON_RUN_AS_NODE 兜底共用）；新增 `src/shared/path-key.ts`（`sharedPathKey` 与主进程路径键同语义的纯字符串规范化 + `pushRecentWorkspace` / `extendRecentWorkspaces` 最近工作区去重助手，渲染层无 node:path 可用），`WorkspaceSwitcher` 自 `App.tsx` 抽出为 `components/WorkspaceSwitcher.tsx`（当前项判定按路径键折叠）；`runner.ts` 新增测试探针出口 `setGitRepositoryProbeCacheProbeForTest`（类型 `GitRepositoryProbeCacheEvent`）与 `TaskRunner#gitRepositoryProbeForTest`（探测缓存命中/未命中直证）。测试面：`smoke-worktree-lifecycle` 新增别名写法拒绝回收（小写拒绝/大写别名同样拒绝/目录存活）、D3b「Git 注册路径与磁盘目录大小写不同」折叠查找夹具、启动清扫（`sweepWorktrees`）别名仓库根直断；`smoke-worktree-ownership` 新增 `collectWorktreeReclaims` 双别名只回收一次单测与端到端（tasks:delete）、手动清扫（`worktrees:prune` 处理器）别名仓库只扫一次直断；`smoke-goal-spec` 新增盘符根界内 true/界外 false 两案；`smoke-cli-errors` 新增 `sameExecutablePath` 两形态用例（win32 折叠 / 大小写敏感平台精确，经 `process.platform` 临时改写）；`smoke-delegate` 新增探测缓存别名命中探针（miss→hit 事件序）；新建 `scripts/smoke-ui-workspace-path.mjs`（接入 `smoke:ui` 链）直连 `components/WorkspaceSwitcher` 与 `shared/path-key`（含与主进程 `worktreePathKey` 的键对拍）；`smoke-delegate-mutation` 新增红13（detach 守卫字面量回退）/红14（根前缀无脑拼 sep 回退）/红15（回收清单字面量 Map 键回退）/红16（可执行路径不分平台精确比较回退）四枚红证。以上同样受本附录公共 API 保护规则约束。
> 2026-09-29 增补（第十二轮·渲染层平台感知与根键收口六项）：`shared/path-key.ts` 平台分支不再读渲染页 process——新增导出 `setSharedPathKeyPlatform`（preload 白名单通道注入主进程平台字面量，空值重置回退宿主 process 分支），`contracts.ts` 的 `AgentDeckApi` 新增可选 `platform` 字段（preload 只交平台字面量，不暴露 process），渲染层入口 `main.tsx` 首次渲染前落位注入；`sharedPathKey` 修 UNC 根键——`\\server\share` 形态键补尾分隔符（与主进程 `path.resolve` 派生键末尾分隔符规则一致：键恰为根才自带分隔符）；`store.ts` `claimWorktreeCleanup` 租约仓库归属修根键前缀——盘符根/文件系统根的根键自带分隔符时不再拼第二个 sep（与 `acceptance-verifier` 根前缀规则同一套），根下在跑任务不再漏出租约覆盖面；`acceptance-verifier.ts` 归属判定抽出为导出函数 `isInsidePathKey`（纯键逻辑不触碰文件系统，`verifyAcceptance` 与冒烟边界守卫直断共用）；`git.ts` detach 守卫的树名改取 `path.basename(path.resolve(wtPath))`（同树别名写法 `x\..` 片段折叠到真实目录名后再判标记）。测试面：`smoke-ui-workspace-path` 新增平台注入双分支用例（win32 折叠/posix 精确不依赖宿主平台）与「渲染层真实环境等价」段（platform:'browser' 打包进 jsdom 无 process 上下文 + preload 白名单静态证据 + 注入通道键与主进程 `worktreePathKey` 对拍 + UNC 根/盘符根对拍电池按宿主平台分列）；`smoke-worktree-ownership` 新增根键租约覆盖案（根下在跑任务拒发/终态后恢复发放对照）与端到端回收调用恰好一次计数（`removeWorktree` 经计数插件包装，globalThis 跨 bundle 直数）；`smoke-goal-spec` 界外判定改可观测夹具（`isInsidePathKey` 判定函数输出直断，不依赖第二块盘；恰有第二块真实盘时才补端到端案；win32 折叠/posix 精确两分支各有对应用例）；`smoke-cli-errors` 别名构造修 POSIX 空-首段抛错（`/usr/...` 首段为空，自根分隔符后第一个非空段翻起）；`smoke-delegate-mutation` 红13 场景改同树别名形态（大小写别名在 POSIX 上是另一棵树，`x<sep>..` 形态两平台通用）并随守卫源码同步锚点，红14 场景界外断言改 `isInsidePathKey` 直断（盘符根变异对其无感，红证仍由界内断言承担），红15/红16 新增 `platforms` 限定与显式 SKIP（平台不适配不计入 expectedRed，附理由）。以上同样受本附录公共 API 保护规则约束。
> 2026-09-29 增补（第十三轮·链式并入 1faeee3 消解 + hot-feed 读守卫直证）：链式并入第十二轮提交 `1faeee3`（merge `af3f7aa`），三处内容冲突消解后两轮修复全部共存——`shared/path-key.ts` 平台注入（`setSharedPathKeyPlatform` + `isWin32Platform` 回退）、UNC 根尾分隔符与 UNC `..` 弹出根下界三者共存，尾分隔符条件取 `segments.length === 2`（经 `path.win32.resolve` 对拍逐字节同键；share 缺位长度 0/1 形态 resolve 落 CWD 盘符路径本就脱契约）；`git.ts` 登记查找前置规范化 + `verifyWorktreeGeneration` 入口规范化（`59a5b23` 两道防线）与 detach 守卫树名 `path.basename(path.resolve(wtPath))`（`1faeee3`）共存，入口已 resolve 后后者幂等；`smoke-ui-workspace-path` 与 `smoke-delegate-mutation` 冲突案全取并集/超集（红13 取 `59a5b23` 超集场景，红16 取 `1faeee3` 平台门控，红17/18 保留）。`src/main/hot/feed.ts` 新增测试钩子导出 `setReadStallGuardForTest`（缩短/复位 45s 读守卫时限，生产不得调用），`smoke-hot-feed` 新增场景 E「挂起 read 兜底」：mock `fetch` 提供确定性永挂起的 `read()`（abort 传播失灵竞态的必现模拟），直证三重试全部由读守卫以 `abort 传播失灵兜底` 签名拒绝、每次守卫都 cancel 响应流、总耗时被守卫钉死（缩钩后 ~3.8s，不挂 undici bodyTimeout 300s）；场景 D 的 `.part` 精确字节预言机改区间（abort 路径 `destroy` 丢弃写流缓冲尾块属残件语义允许，续传断言改从磁盘实况 `bytes=${partSize}-` 出发，消除 RST/destroy 竞态下的时序抖动）。以上同样受本附录公共 API 保护规则约束。

> 2026-09-29 增补（第十四轮·红证时序与平台门控收口三项）：`feed.ts` 新增测试钩子导出 `setIdleAbortTimeoutForTest`（缩短/复位 30s 空闲中止时限，生产不得调用），`smoke-hot-feed` 场景 E 重排为因果链直证——空闲中止先发生（mock `fetch` 挂 abort 监听只记录不生效，连接层各观测到一次「30 秒无数据」abort）→ 确认 `read()` 仍待决（pull 恰一次且零完成，尝试未被空闲中止终结）→ 守卫是唯一出口（拒绝签名 `abort 传播失灵兜底`、每次 cancel 响应流、空闲中止时刻早于守卫拒绝时刻逐尝试断言）；生产 30s/45s 时限与守卫逻辑不动。`smoke-delegate-mutation` 三处：红5 场景断言前先确定性等待子单终态（轮询收场，非固定 sleep——领队收口与子单终态是两条异步链，杜绝无关断言抢先误红），红证锚点「误导拒单」不放宽；红13 场景大小写别名物理同树前置/断言全部 win32 门控（POSIX 大小写敏感即另一棵树），`..` 段别名形态保持跨平台、POSIX 红证由它承担（expectedRed 按平台取锚）；红18 弃用 `RED18 = RED13` 整场景复用，拆独立夹具（`树名<sep>r18-probe<sep>..` 段别名形态两平台同树，字符串拼接保住 `..` 段写法不被 `path.join` 消解），自此跨平台成立；红17 登记表项加 `platforms: ['win32']` 显式 SKIP（UNC 共享根仅 win32 路径语义存在，非 win32 不计红，场景内平台门仅双保险）。以上同样受本附录公共 API 保护规则约束。
> 2026-09-29 增补（第十五轮·其一：事件批刷新崩溃窗收口）：`event-batcher.ts` 正常路径（`retryAttempt === 0`）凡**使批次集合增长的接受**在 `add()` 内同步调 `onPending` 建立恢复边界——批次定时器到期前硬崩溃不再丢失已接受事件（原先该保护只在 flush 失败后生效，接受与首次落盘之间有最长 `maxDelayMs` 纯内存崩溃窗）；合并进的流式片段不逐条落盘（其权威文本由不可合并的 final 事件承载，final 走逐接受保护），此为与高频 IO 的平衡点（接受时同步 fsync 快照若上每 token 热路径即回到设计明确避开的逐 token 持久化）；保护写入失败按 best-effort 不拒收，双写失败的具名终态文案契约仍归 flush 路径。`runner.ts` 配套：`stagePending` 暂存批身份改用常量前缀 `STAGED_BATCH_ID_PREFIX`（`agentdeck:batch:`），新增判定 `hasStagedBatchIdentity`，`canMerge` 把暂存批身份放行为可合并（稳定身份要求除外）——否则合并组领导在接受时被派 id 后合并链即终结，IPC 每 token 一包；`smoke-event-pipeline` 新增崩溃窗复现两案（定时器永不到期的批次硬崩溃后重启零丢失 + 管线级「恢复副本先于 events.jsonl 出现 + 接受时身份使补投/回放按身份幂等」），合并组文本随后续非合并接受一并刷新进恢复副本断言。以上同样受本附录公共 API 保护规则约束。
> 2026-09-29 增补（第十五轮·其二：同键并发双建互斥）：`runner.ts` 新增 `spawnCreatesInFlight`（dedupeKey → 在途执行的内存互斥登记），`spawnDelegateChild` 改为互斥包装（同键并发调用共享同一次执行：第二个调用等待复用同一子单/同一次具名拒单，拒单留痕也只发生一次），互斥体拆为 `spawnDelegateChildExclusive`——既有去重是「落盘后查册」（`alreadyCreated` 查 store），两条并发调用在双方都未落盘时互相看不见，各自 `reserveWorkerIndex` 建子单建树；执行完成后登记即撤，后续调用走既有落盘查册短路，恢复路径（dispatchHold 三步）的并发让位语义由共享执行自然覆盖。无 expectedRunId 时互斥键退化为 `taskId\nto\nprompt` 原串。`smoke-delegate-reject` 新增同键并发双调用场景（对齐「现有测试只覆盖不同派单」缺口）：六断言——返回同一子单、带派单键登记、只建一个子单、只建一棵树、只预留一个 workerIndex、不残留第二分支。以上同样受本附录公共 API 保护规则约束。
> 2026-09-29 增补（第十五轮·其三：池损坏条目脱池留痕）：`git.ts` 新增内部通道 `retainUnverifiablePoolEntry`，`acquirePooledWorktree` 代际校验失败（含元数据缺世代）不再静默出池——sidecar 元数据改挂 `failed` + 待人工处置原因（重启清扫按既有 pooled-owner 流程识别，failed 清单附「处置记录」上报），目录与注册一律不动（fail-closed 保留现场，绝不代人工强删）；时间线出口复用 `WorktreeCreateOptions.onCleanupResidue`（runner 接 `store.noteWorktreeCleanupFailure`），通知对象为触发复用的请求方任务（损坏发生在它的派单路径上）；`pruneWorktrees` 代际失败清单对 `failed` 记录附处置记录。`smoke-worktree-lifecycle` 新增损坏条目场景六断言（.git 指针注入损坏后派单不被阻塞回落全量 add、目录保留现场、元数据 failed+待人工处置、时间线通知、重启清扫按处置记录识别、清扫仍不强删）。以上同样受本附录公共 API 保护规则约束。
> 2026-09-29 增补（第十五轮·其四：缺目录分支补清）：`git.ts` 两处——`reclaimWorktreeUnlocked` 的盘面代际核验只对「目录还在的树」做（核验依赖目录内 .git 指针/admin 标记，目录被外力清掉必败，托管分支因此永久滞留、重派撞 already exists），目录不在时归属证据前置检查（元数据 repoDir/path 严格一致 + expectedOwnerTaskId/expectedGenerationId 匹配 + 池活跃拒收）照旧把门，走既有受检 prune + 调用方决策的托管分支删除（集成/非托管分支不动、脏判定按目录存在性豁免、残留清单与 removed 审计照旧）；`pruneWorktrees` 的代际失败拦载改 `generationMismatch && fs.existsSync(wtPath)`——目录消失的条目放行到下游（removed 状态既有收场流程 / reclaim 补清通道）。`smoke-worktree-lifecycle` 新增缺目录补清场景八断言（目录消失分支滞留前置、清扫回收、托管分支删除、removed 审计、集成分支绝不由清扫带走、集成树注册侧照清）。以上同样受本附录公共 API 保护规则约束。
> 2026-09-29 增补（第十五轮·其五：池复用清旧报告目录）：`git.ts` 新增 `managedAssetPathspecExcludes`（复用清理的 pathspec 豁免只保托管资产 `.agentdeck-worktrees` 嵌套托管树），`acquirePooledWorktree` 的 clean 改用之——`.agentdeck-reports` 不再豁免，上一任务的报告内容随 `clean -ffd -x` 离场，目录本身清后重建保约定（rm+mkdir，失败非阻塞：clean 已兜底带走旧内容、报告写入侧按需建目录），旧任务文件不得泄入新子单目录。`smoke-worktree-lifecycle` 原「system sidecars survive ignored-file cleanup」断言随豁免取消翻转为两案：旧任务报告文件不进复用树 + 报告目录本身保留为空供新任务使用。以上同样受本附录公共 API 保护规则约束。
> 2026-09-29 增补（第十五轮·其六：sidecar 末条错误补记）：`sidecar.ts` 两处——启动终败（50 次探测耗尽）的原因此前只进抛出异常，挂死不退出的子进程连 exit 诊断都没有，重启后无据可查：终态点补记 `boot_failed` 诊断（message 随内存快照转发给 UI，文件按既有契约只落 code 元数据，token 同款折叠脱敏）；probe 吞错返回 null 的末次原因新增 `lastProbeError` 捕获进 detail（ECONNREFUSED 等连接层失败此前永远为空）。崩溃 exit 备注改在 close 收口并折入末条 stderr（内存转发，token 已由捕获侧 clamp 脱敏，总长钳 200）；文件格式与「不存 stderr/message」契约不动。`smoke-sidecar` 新增三断言（exit 备注折入末条 stderr+退出证据、boot_failed 诊断在环+在文件、挂死无退出子进程仍有 boot_failed 记录）。以上同样受本附录公共 API 保护规则约束。
> 2026-09-29 增补（第十五轮·其七：consult/investigate 镜像加固）：`delegate.ts` 为两个解析器补齐与 delegate 同构的三件套——体部哨兵化（`CONSULT_RE`/`INVESTIGATE_RE` 正文绝不跨过同族开标记，残缺标记的匹配在自己身上失败，不再吞掉其后真实标记的闭合标签——案情一同形态：引用示例忘写闭合，非贪婪体吃到真实单闭合整体消失）、同源剥离（`stripConsults`/`stripInvestigates` 改用同一份正则源，残缺标记文本保留展示）、残缺具名回执（新增导出 `findUnmatchedConsultOpens`/`findUnmatchedInvestigateOpens`/`unmatchedConsultOpenReason`/`unmatchedInvestigateOpenReason`，保守事实性文案只陈述「本单未应答+其后完整标记按字面独立受理」不断言内嵌已应答）；`runner.ts` 的 `completeConsults`/`completeInvestigates` 接线逐条具名回执（多源 excerpt 去重恰一次、回灌回合新见补痕、status 事件留任务时间线）。测试面：`smoke-meeting-consult`/`smoke-meeting-investigate` 各新增吞标记回归电池五断言（哨兵化不吞后方真实单、同源剥离保留残缺文本、embedded 检出、截断/纯残缺两态文案）与管线级具名回执两断言（有效单照常应答、残缺单恰一次留痕且不断言已应答）。以上同样受本附录公共 API 保护规则约束。
> 2026-09-29 增补（第十五轮·其八：无主空树残骸回收与缺目录补清证据门槛）：`pruneWorktrees` 对三方归属证据全空（无 sidecar 元数据、无 Git 注册）且目录为空的条目识别为建树中断残骸回收（`rmdir` 只接受空目录，天然不误删有内容的树；有注册/元数据错位等任何证据的现场照旧 failed 清单保留）；`smoke-worktree-lifecycle` 新增空树回收两断言（空目录回收+有内容无主树 fail-closed 保留）。同轮收紧其四的证据门槛：`reclaimWorktreeUnlocked` 缺目录补清以 **Git 注册仍在案**为界（新增 `managedWorktreeRegistrationPresent`，与 `verifyWorktreeGeneration` 同一折叠查找语义）——注册已被此前 prune 移除的旧记录 sidecar 独证不可核验（同名分支可能是外置资产），保留分支并按 failed 持续报告（原因文案保持「注册不在案; branch X retained」既有形态，`smoke-worktree-timeout` ④ 的固化语义不回退）；`smoke-worktree-lifecycle` 的 vanished 夹具（目录消失、注册在案）仍走受检补清。同轮收口 `smoke-hot-feed` 场景 E 第 3 次尝试因果链断言的环境漂移抖动：原断言用跨定时器墙钟差（名义余量 150ms，Windows 定时器合并下空闲中止晚到 ~10ms 即破，第 3 尝试以 rejectedAt 为锚零余量必先破；未改动的 625e03e 基线同样失败=既有问题非本轮引入），改全单起点区间度量（空闲中止落在守卫窗口内且早于守卫 cancel + 尝试终点不早于守卫全时长），语义不变、连跑 3 次稳定。以上同样受本附录公共 API 保护规则约束。
> 2026-09-30 增补（第十六轮·其一：稀疏 commitAll 丢成果 P0 修复）：`git.ts` 新增导出 `commitAllDetailed`（返回 `CommitAllResult`：committed/failed/reason 三态，把「git 操作层失败」从「无改动」里分离出来）；`commitAll` 布尔形态原样保留（smoke 直连契约冻结，`smoke-worktree-ownership` 消费）。稀疏树的 `add -A` 改 `add -A --sparse`（git 2.49 实测：不带旗标时 cone 外路径使整个 add 以 exit 1 拒收——范围内改动一起进不了提交，调用方再无视返回值即「队员写出 scope 外文件 → 成果全丢」；`--sparse` 全收且不扩 cone，非稀疏树不加旗标行为零变化）。`delegate.ts` 三处成员成果落盘点（主循环终态/预算收尾/集成期兜底）全部改为检查 `commitAllDetailed` 返回值：失败落具名时间线注记 + 回灌报告标记（新增导出 `commitLossReportNote` 单一发射点，`ChildReportBodyInput.commitLossNote` 进正文），集成期失败本单不合并、现场保留、后续集成停止（与冲突路径同规）。`smoke-sparse-worktree` 新增 ⑧ 直连消费 `commitAllDetailed`（稀疏全收 + cone 不扩 + 全量对照）与 ⑥ 管线级断言（范围外成果进集成分支）；`smoke-delegate-mutation` 新增红19（add 旗标回退变异下「范围外成果已进集成分支」必红，带 originalPass 前提）。以上同样受本附录公共 API 保护规则约束。
> 2026-09-30 增补：上表补录 `smoke-sparse-worktree` 直连清单（`git`+`delegate`+`runner`+`store` 四模块）——该脚本随稀疏检出第一批入库时只散见于各轮增补的间接描述，主表漏录；按 AGENTS.md 铁律（smoke esbuild entryPoints 直连消费的 src 导出是被测试固化的公共 API）补齐在案。直连符号：`git.ts` 的 `createWorktree`/`reclaimWorktree`/`clearWorktreePool`/`clearWorktreeFileCountCache`/`worktreePoolEntriesForTest`/`replayLeaderBaseline`/`commitAllDetailed`，`delegate.ts` 的 `parseSparseAttr`/`parseDelegates`，`runner.ts` 的 `TaskRunner`，`store.ts` 的 `TaskStore`。以上同样受本附录公共 API 保护规则约束。
> 2026-09-30 增补（第十六轮·其二：归池时机前移）：`delegate.ts` 归池时机从「全部轮次结束的集成段」前移到「子单终态（commitAll 成功 + 全文双落之后）即 reclaimWorktree(repool)」——同会话下一轮派单换基线秒级复用，多轮派单不再逐单付全量建树全款（大仓每单 13 分钟的直接根因）。沿用既有归池条件语义零放宽（世代有效/非 force/托管分支/容量/clean），cancelled 不归池（现场保留契约不变），集成仍按分支合并（归池只 detach 不删分支），崩溃恢复走同一 releaseWorktreeToPool 通道与现状一致。集成段三处接驳：树在池（新导出 `git.worktreeInPool`，以池登记为准——store 的 cleanupStatus 可能带崩溃窗滞后）或已在终态提前回收（目录不在 + store 登记 removed）→ 跳过树回收、只剩分支删除；树被后续派单复用（reclaim 报 ownership changed）→ 按已处置放行不拖垮集成。可观测性：归池成败与原因、取池命中（runner `↘ 取池命中`）、取池 miss 具名原因（`WorktreeCreateOptions` 新出口 `onPoolMiss`，runner `↘ 池未命中（…）`）全部入时间线。`smoke-worktree-lifecycle` 新增管线级归池前移段八断言（第二轮子单复用第一轮树——同目录异分支、两轮成果都按分支进集成分支、归池/命中/miss 注记全部可见），直连面新增 `runner`+`store` bundle。以上同样受本附录公共 API 保护规则约束。
> 2026-09-30 增补（第十六轮·其三：稀疏感知池化二期）：`git.ts` 归池/取池两侧稀疏范围感知——`releaseWorktreeToPool` 对范围在案的稀疏树（元数据 `sparseDirs`）照常入池并把范围随条目落盘，范围未知仍拒入池（一期护栏保留为兜底）；`acquirePooledWorktree` 新增 `requestedSparseDirs` 参数：同范围条目秒级 `switch -c` 换基线（cone 原样生效），换基线后 `sparse-checkout list` 对表请求范围、漂移/异范围一律 `sparse-checkout set` 重设+增量物化（新内部助手 `sameSparseDirs`/`sparseCheckoutList`），稀疏↔全量双向永不混用（全量条目不交稀疏单、稀疏条目不交全量单、范围未知逐出）；`createWorktreeUnlocked` 稀疏请求（校验通过）先试池再走 add --no-checkout 三步新建，池复用结果自带 `sparse=applied` 与元数据 `sparseDirs`（回灌扩圈提示/回放并集链路无差别）；任何复用失败照旧逐出回落全量建树（正确性地板不变）。`smoke-sparse-worktree` ⑤ 重写为池化范围矩阵（⑤a 范围在案入池/⑤a2 范围未知兜底/⑤d 同范围换基线复用/⑤e 异范围重设/⑤b+⑤c 双向隔离/⑤f 复用失败回落全量），一期「稀疏树不入池」「稀疏派单不进池」断言随二期语义翻转。以上同样受本附录公共 API 保护规则约束。
> 2026-09-30 增补（第十六轮·其四：归池前移×集成期交互两修复与 gate 场景重指向）：其一，`git.ts` 新增导出 `worktreeOwnerTaskId`（sidecar 登记的 owner 任务 id）——归池前移后子单的 workdir 可能已指向被后续派单经池复用的树，`delegate.ts` 集成期兜底落盘（`commitAllDetailed`）前以它核验树仍归属本单，绝不把新子单写在复用树上的未提交现场代为提交（smoke-delegate-reject M3 钉死：cancelled 半成品现场保留契约）；其二，集成段回收点对「树在池/已在终态回收/已被复用（ownership changed）」三类形态让位（其三段接驳），只剩分支级动作。测试面两处随调用面同步：`smoke-worktree-ownership` 的 git 门闩场景从「终态/集成期 commitAll+reclaimWorktree」重指向「集成期 mergeBranchInto+deleteBranch」（池化后终态落盘/归池发生在 operation 认领之前，集成期对已归池子单不再有这两类调用；「Git 工作持有 operation 认领」不变量改由集成期仍发生的合并与分支删除承载，终态即落盘语义由 smoke-delegate M1 断言继续钉死）；门闩插件包装面扩为 `commitAll`/`commitAllDetailed`/`reclaimWorktree`/`mergeBranchInto`/`deleteBranch` 五导出。以上同样受本附录公共 API 保护规则约束。
> 2026-09-30 增补（第十七轮·四项：逐出不丢成果/失败原因注入封死/三态彻底化/定序论证固化）：其一，`git.ts` `acquirePooledWorktree` 的 `evict` 回收通道去掉 `deleteBranch: true`——池条目逐出（稀疏×全量互斥、非 Git 树、复用失败、状态不自洽、元数据写失败等全部调用点）只回收目录与 Git 注册，绝不按池元数据删「上一任务的成果分支」（终态已归池、待集成分支合并，删了即丢工作；「分支确认无主待集成」的判定不存在，托管分支随 `tasks:delete` 回收契约兜底）；本次复用尝试刚建的请求分支（零独有提交）照旧补删防重派撞 already exists。其二，`delegate.ts` `buildChildReportBody` 对 `commitLossNote` 过 `escapeProtocolLiterals`——注记模板是系统文案但内嵌失败原因含 Git stderr（队员可控），失败原因嵌活协议标记进正文后六个回合解析器零命中。其三，`commitAllDetailed` 的 status 盘点从吞错返空串的 `git()` 改为可检查退出状态的 `runGit` 结果通道——盘点失败归入 failed 三态带原因上报，绝不冒充「无可提交改动」。其四，owner 核验×兜底落盘的检查-动作窗口经论证不可达（复用同树唯一通道是池，窗口内非池树不可被取、终态归池在集成段前同步完成），`smoke-worktree-ownership` 新增块五以「窗口内真实派单取不到本树+观测面不动+本单落盘只收本单成果+入池/被复用两态核验让位」固化该时序论证。测试面与直连清单：`smoke-sparse-worktree` 新增 ⑤g（旧单有独有提交→异类型派单触发逐出→分支保留、集成照常取得全部成果），直连面新增 `branchExists`/`mergeBranchInto`；`smoke-worktree-ownership` 块五直连 `worktreeInPool`/`worktreeOwnerTaskId`/`clearWorktreePool`/`worktreePoolEntriesForTest`/`WORKTREE_POOL_OWNER`；`smoke-delegate-mutation` 新增红20（evict deleteBranch 回退变异下「逐出后旧成果分支保留」必红，带 originalPass 前提，直连面新增 `git` 独立 bundle 消费 `branchExists`/`mergeBranchInto`/`commitAllDetailed`）与红21（commitLossNote 转义回退变异下「失败原因嵌活协议标记解析器零命中」必红，带 originalPass 前提，直连面新增 `delegate` 独立 bundle 消费 `commitLossReportNote`/`buildChildReportBody`/`parseDelegates`/`parseRoundNotes`/`parseReviews`/`parseConsults`/`parseInvestigates`），红证总数 27。以上同样受本附录公共 API 保护规则约束。


> 2026-12-16 增补（脑内会议自身分身收紧 + 编外借调人工审批机制）：新增共享契约 `src/shared/borrow.ts`（含 `IssueBorrowedMember`）、主进程编排与纯人工审批服务 `src/main/borrow-service.ts`（`resolveBorrowableAgents` / `mergeIssueBorrowedSubordinates` / `BorrowStore` / `BorrowApprovalBroker` / `BorrowService`，一次批准后持久化为当前 Issue 家族临时队员免重复审批，只读权限上限防越权）、IPC 域 `src/main/ipc/borrows.ts`（`borrows:*`）、渲染层审批流 `src/renderer/src/ui/borrow-confirm-flow.ts`（`createBorrowConfirmFlow`）与 `src/renderer/src/ui/BorrowConfirmBar.tsx` + `src/renderer/src/polish/borrow-bar.css`；`src/shared/inner-council.ts` 保留既有导出 `INNER_COUNCIL_MAX_MEMBERS` 并新增 `DEFAULT_INNER_COUNCIL_MAX_MEMBERS` / `INNER_COUNCIL_MAX_MEMBERS_MIN` / `INNER_COUNCIL_MAX_MEMBERS_MAX` / `clampMaxCouncilMembers`，移除 `from` / `backend` 跨模型借用；`src/main/team-evolution.ts` 新增 `TeamEvolutionService#grantRelation`。测试面：新建 `scripts/smoke-borrow.mjs`（`npm run smoke:borrow`，esbuild 直连 `src/main/runner.ts` + `src/main/store.ts` + `src/main/borrow-service.ts` + `src/main/consult-service.ts` + `src/main/team-evolution.ts` + `src/main/ipc-validation.ts`）与 `scripts/smoke-borrow-ui.mjs`（`npm run smoke:borrow-ui`，esbuild 直连 `src/renderer/src/ui/borrow-confirm-flow.ts` + `src/shared/types.ts` + `src/renderer/src/labels.ts`），同步更新 `scripts/smoke-inner-council.mjs`；以上导出同样受本附录公共 API 保护规则约束。


## 附录 B：§4.B 冗余导出完整清单（每文件一行）

```text
src/main/agent-forge: ensureForgeSkill resolveForgeSkillBody buildDraftPrompt buildImprovePrompt parseDraftResponse parseImproveResponse buildEvaluatePrompt parseEvaluateResponse
src/main/agent-sessions(type): OfficeFollowUpResult OfficeDeliveryResult OfficeRunner AgentSessionRegistryOptions
src/main/agents: normalizeAgent normalizeAgents dedupeAgentNames
src/main/backends/cli-common(type): JsonPrimitive CliJsonlRunner
src/main/backends/dsh-acp(type): DshAcpBin DshAcpSessionOptions
src/main/backends/dsh: findDshBin
src/main/backends/edit-meta: EDIT_FIELD_LIMIT（countEditLines 被 smoke 消费，见 §4.C）
src/main/backends/opencode-server: validateOpencodeVersion (type)OpencodeServerClientOptions (type)OpencodeServerBackendOptions
src/main/backends/opencode(type): OpencodeBackendOptions
src/main/config-editor: codexConfigFile writeJsonWithBackup mcpJsonState readCodexMcpBlock BACKUP_SUFFIX (type)ZcodeMarketplaceMeta
src/main/delegate(type): ContinueCall RoundNote ReviewCall DelegationContext DelegationOutcome
src/main/event-log: ReplayDivergence(type) ReplayResult(type)（migrateTaskEvent/UnsupportedTaskEventVersionError 被 smoke 消费）
src/main/git(type): GitCommandResult WorktreeCreateResult WorktreeCleanupResult WorktreePruneResult
src/main/goal-controller: AMBIGUITY_THRESHOLD computeGoalProgressKey stableProgressKey computeProgressKey (type)GoalToolCall (type)GoalBudgetExplanation (type)GoalTaskInput (type)GoalAcceptanceVerifier (type)GoalControllerOptions (type)GoalDecision
src/main/goal-store: GOAL_INDEX_SCHEMA_VERSION (type)GoalIndexDocument (type)GoalCheckpointRecord
src/main/hook-store: hooksDir
src/main/hot/feed: FeedError (type)FetchedManifest (type)DownloadProgress
src/main/hot/pointer: channelDirName
src/main/hot/resolve(type): HotPayloadInfo HotResolution ResolveHotOptions
src/main/hot/shell: shellDirs listAgedFiles stagingDirFor (type)ShellDirs
src/main/hot/verifier: ed25519PublicKeyFromRawHex (type)HotManifestArtifact (type)HotManifestFile (type)ManifestVerdict
src/main/hot/zip(type): ZipEntryInput ExtractedEntry
src/main/ipc-validation: parseOptionalBoolean (type)AutomationCreateInput (type)AutomationUpdateInput
src/main/issue-store: priorityForIssue
src/main/mcp-store: mcpDir
src/main/meeting-controller: stripMeetingTags (type)MeetingControllerOptions (type)MeetingResult
src/main/meeting-store: MEETING_INDEX_SCHEMA_VERSION
src/main/permission-broker(type): WorkVersion
src/main/presets: normalizePreset normalizePresets
src/main/retention(type): RetentionDeps RetentionReport（sweepExpiredIssues 被 smoke 消费）
src/main/retry-policy(type): RetryDecision
src/main/runner: MAX_CONSULT_ROUNDS (type)ContinueHandler (type)ConsultHandler (type)InvestigateHandler (type)ChildTaskCreator (type)TaskCreationRequest (type)TaskCreator (type)RunnerPorts
src/main/scheduler(type): SchedulerLimits
src/main/sidecar-server(type): SidecarServer
src/main/skills: SKILL_NAME_PATTERN
src/main/sources: sourcesDir (type)MarketplaceAssetInfo
src/main/store: migrateTaskRecord (type)TaskIndexDocument
src/main/task-service(type): TaskAgentRef ChildTaskCreateInput HandoffTaskCreateInput TaskServiceOptions
src/main/turn-lifecycle(type): EventGateState EventGateToken EventGateAcceptOptions TurnLifecycleOptions TurnHandle
src/renderer/src/api: useSidecar（已列 §4.A）
src/renderer/src/components/BoardView: boardDayKey relativeBoardTime BOARD_EMPTY_DAY_HINT (type)BoardNode（其余日期函数被 smoke 消费）
src/renderer/src/components/goal/GoalCreateDialog(type): GoalPrefill
src/renderer/src/components/goal/GoalPanel: goalActions
src/renderer/src/components/Markdown: DelegateCard
src/renderer/src/components/task/WorkerPane(type): WorkerPaneProps
src/renderer/src/hooks/turnModel: cleanUsage (type)TurnItem（buildTurns 被 smoke 消费）
src/renderer/src/ui/CodeViewer: parseUnifiedDiff (type)CodeViewerProps
src/renderer/src/ui/SideDock: closeDockItem (type)DockFileDiff (type)DockItem
src/renderer/src/ui/Toasts(type): ToastKind
src/shared/contracts(type): IpcResult UpdatePhase
src/shared/extensions(type): HookEntry DiscoveredKind
src/shared/meeting: TERMINAL_MEETING_STATUSES (type)MeetingCurrentTurn
src/shared/taskflow: canTransitionGoal TERMINAL_TASK_STATUSES TERMINAL_GOAL_STATUSES（canRetry/taskStatusToRunStatus 被 smoke 消费）
src/shared/types: taskEventType TASK_EVENT_KINDS TASK_EVENT_MANIFEST (type)AcceptanceCriterionStatus (type)GoalPatchAction (type)IssueAssignee (type)RuntimeHealth (type)TaskEventKind (type)TaskEventDurability (type)TaskEventDurableMetadata (type)TaskEventAggregateMetadata (type)Theme
```

---

*盘点方法备注：import 图/循环依赖/导出符号/死代码均由一次性脚本静态解析（相对 import 正则 + Tarjan SCC + 符号整词交叉扫描），未运行任何会改动文件的命令；清理对象的磁盘状态取自主检出只读 `ls`/`du`/`git check-ignore`。*

> 2026-10-03 增补：`src/main/pipeline/issue-pipeline.ts` 为新增模块（Issue 管线状态机：runner 的 isIdle/会议准入/终态收口单点化），被 `smoke-issue-pipeline` 直连消费（单元电池 + runner 集成，`npm run smoke:pipeline`，已接入 stage6 与 smoke:all）；同 smoke 亦直连 `runner.ts` 的 `TaskRunner`（`pipeline` 探针、`attachMeetingGuard`、`terminateTask`、`isIdle`）、`store.ts` 的 `TaskStore` 与 `task-service.ts` 的 `TaskService`。这些导出同样受本附录公共 API 保护规则约束。

> 2026-10-03 增补（执行层）：`src/main/pipeline/flow.ts`（`FlowEngine`/`FlowNode`/`FlowContext`/`FlowResult`）与 `src/main/pipeline/nodes.ts`（`StartNode`/`RunningNode`/`FinalizeNode`/`standardFlow`/`ExecutionPorts`）为新增执行层模块（实际运行 node 化），被 `smoke-issue-pipeline` 直连消费（流引擎单元电池 + 标准节点库 + 隔离回合集成）；`runner.ts` 新增 `flowEngine` 公共出口与 `delegate-child` 变体注册。这些导出同样受本附录公共 API 保护规则约束。

> 2026-12-13 增补：`src/main/backends/agy-account.ts` 为新增模块（agy CLI 账号快捷切换，官方 `logout` → `login --no-browser` 路线：`parseAgyLoginStatus` / `extractAgyAuthUrl` / `withLoginHint` / `AgyAccountManager`），`src/main/ipc/agy-account.ts` 导出 `parseAgyTargetEmail` / `findRunningAgyTask` / `broadcastAgyAccountStatus`，两者被 `smoke-agy-account` 直连消费（`npm run smoke:agy-account`，已接入 smoke:all）。这些导出同样受本附录公共 API 保护规则约束。

> 2026-12-13 增补：`src/main/window-state.ts` 为新增模块（主窗口几何记忆：普通态 bounds + 最大化开关落 `userData/window-state.json`，位置失效回主屏居中、尺寸夹到屏幕与最小尺寸之间），被 `smoke-window-state` 直连消费（`npm run smoke:window-state`，已接入 smoke:all）；`normalizeWindowState` / `loadWindowState` / `saveWindowState` / `windowStateFile` 及 `WINDOW_MIN_WIDTH` / `WINDOW_MIN_HEIGHT` / `WINDOW_DEFAULT_WIDTH` / `WINDOW_DEFAULT_HEIGHT` 同样受本附录公共 API 保护规则约束。

> 2026-12-13 增补：`smoke-family-relay`（`npm run smoke:family-relay`，已接入 smoke:all，家族身份 / 接力显式收官 / 家族临时备注全链路专项冒烟）经 esbuild 直连打包消费 `src/shared/family.ts`（resolveFamilyId / collectFamilyTaskIds / normalizeRelayConclusion / normalizeFamilyNote 等统一家族与收官契约）、`src/main/family-notes.ts`、`src/main/relay-conclusion.ts`、`src/main/prompts/handoff.ts` 与 `src/main/prompts/host.ts`（经 `prompts/index.ts` 聚合入口进 bundle）、`src/main/mcp-delegation-server.ts`、`src/main/store.ts` 与 `src/main/runner.ts`。这些导出同样受本附录公共 API 保护规则约束。

> 2026-12-13 增补（全后端后台任务回调治理）：新增纯 Node 共享辅助模块 `src/main/backends/background-tasks.ts`（`bgKeepaliveMs` / `bgWaitCapMs` / `bgStaleCapMs` / `bgCallbackGraceMs` / `bgDrainGraceMs` / `formatBgDuration` / `buildBackgroundWaitSnapshot`）与渲染层等待横幅组件 `src/renderer/src/components/task/BackgroundWaitBanner.tsx`；`smoke-zcode-background` 继续直连 `src/main/backends/zcode-background.ts` 与 `src/main/backends/zcode.ts`；新增 `scripts/smoke-backends-background.mjs`（`npm run smoke:backends-background`，已接入 `smoke:all`）直连 `src/main/backends/{claude,agy,codex,opencode-server}.ts`；新增 `scripts/smoke-ui-background-wait.mjs`（`npm run smoke:ui-background-wait`，已接入 `smoke:ui` 与 `smoke:all`）直连 `BackgroundWaitBanner`、`WorkerPane`、`TaskDetail` 与 `task-service.ts`。以上导出同样受本附录公共 API 保护规则约束。

> 2026-12-13 增补：聊天追问「待发送队列 + 执行中立即发送」新增冒烟 `scripts/smoke-pending-followup.mjs`（`npm run smoke:pending-followup`，已接入 smoke:all），直连消费 `src/main/runner.ts`（`TaskRunner.enqueuePendingFollowUp` / `updatePendingFollowUp` / `removePendingFollowUp` / `sendFollowUpNow`）、`src/main/store.ts`（`TaskStore` / `migrateTaskRecord`）、`src/main/ipc-validation.ts`（`parsePendingFollowUpAdd` / `parsePendingFollowUpUpdate` / `parsePendingFollowUpRemove` / `parseSendFollowUpNow`）与 `src/shared/types.ts`（`PendingFollowUp` / `MAX_PENDING_FOLLOWUPS` / `MAX_PENDING_FOLLOWUP_CONTENT`），受本附录公共 API 保护规则约束。

> 2026-12-13 增补：`src/main/quota-widget.ts` 为新增模块（订阅配额悬浮小窗主进程控制器：close 只藏不销毁 + `preventDefault` 转发拦截 Alt+F4、ready-to-show 状态收敛替代指令队列杜绝 open→close→open 重放过期 hide、几何持久化与显示器 workArea 钳制、全局快捷键占用降级），被 `smoke-quota-widget` 直连消费（`npm run smoke:quota-widget`，已接入 smoke:all），直连符号 `WIDGET_DEFAULT_SIZE` / `WIDGET_MIN_SIZE` / `WIDGET_MAX_SIZE` / `WIDGET_MARGIN` / `widgetThemeColor` / `clampWidgetBounds` / `buildWidgetUrl` / `QuotaWidgetWindow`(type) / `QuotaWidgetWindowInit`(type) / `QuotaWidgetTimers`(type) / `QuotaWidgetDeps`(type) / `QuotaWidgetController` / `ElectronQuotaWidgetOptions`(type) / `createElectronQuotaWidget`。渲染层小窗独立渲染树 `src/renderer/src/components/usage/QuotaWidgetApp.tsx`（?window=quota-widget 分流挂载，绝不挂载主 App、绝不发桌面通知）、独立订阅视图 `src/renderer/src/components/SubscriptionsView.tsx`（含 `SubscriptionPanel` 按服务商分组折叠与持久化、组头可扩展 CLI 控制槽）及主窗入口接线（App 极窄轨「订阅」一级 Tab / 小窗按钮 / 命令面板 / `app:navigate('subscriptions')`、`src/renderer/src/components/usage/subscriptionMeta.ts` 展示口径与分组纯函数）分别被 `smoke-ui-quota-widget` 与 `smoke-ui-batch-d` 直连消费（均已接入 `smoke:ui`）。这些导出同样受本附录公共 API 保护规则约束。

> 2026-12-13 增补（领队追问子单）：新增 scripts/smoke-delegate-followup.mjs（npm run smoke:delegate-followup，已接入 smoke:all），直连消费 src/main/store.ts（TaskStore）、src/main/runner.ts（TaskRunner / setDispatchAckWindowForTest）、src/main/prompts/index.ts（buildChildFollowUpPrompt / childReportEntry / buildMcpDelegationBlock / buildMcpReportFeedback / buildHostFraming）、src/main/git.ts（writeReportCopy / deleteReportCopies / sweepReportCopies）、src/main/team-evolution.ts（WorkerReviewStore）、src/shared/types.ts（extractProtocolAction）与 src/main/execution/delegate-ledger.ts（DelegateLedger）。以上导出同样受本附录公共 API 保护规则约束。

> 2026-12-13 增补（Markdown 协议标签隔离）：新增零依赖纯函数模块 `src/renderer/src/utils/markdownCodeRanges.ts`（`collectCodeRanges` / `codeRangeAt` / `CodeRange`），供 `Markdown.tsx` 与 `turnModel.ts` 共用并被 `smoke-markdown` / `smoke-turn-model` 覆盖，受本附录公共 API 保护规则约束。

> 2026-12-15 增补（统一子任务等待）：新增纯 Node 模块 `src/main/execution/child-wait.ts`（`waitForChildTasks` / `CHILD_WAIT_POLL_MS` / `CHILD_WAIT_HEARTBEAT_MS`，类型 `ChildWaitExit` / `ChildWaitSpec` / `ChildWaitTuning`）与 `src/main/execution/wait-policy.ts`（`waitTotalCapMs`；`backends/background-tasks.ts` 的 `bgWaitCapMs` 自此指向它）。`smoke-meeting-investigate` 直连消费这两个模块，并新增对生产调查处理器的直接覆盖（`runner.ts` 的 `createInvestigateHandler` / 类型 `InvestigateReceipt`、`prompts/meeting.ts` 的 `investigationNoticeFeedback` / `lateInvestigationNotice`、调查子单的 `investigation` 标记与迟到回灌）；`smoke-zcode-protocol` 新增「持续吐事件的长回合」场景（仿真服务端 `long-active-turn`，钉住 `turnSettleCapMs` 按静默判停）。以上导出同样受本附录公共 API 保护规则约束。

> 2026-12-16 增补（工具身份字段）：`scripts/smoke-long-running-timeout.mjs` 自 12-11 起直连消费 `src/main/execution/execution-kernel.ts`（`ExecutionKernel` 的 `idleSentinel` / `observeWatchdogTool` / `touchWatchdog` / `pauseWatchdog` / `resumeWatchdog` 与 `toolIdleBudgetMs`）和 `src/main/backends/cli-common.ts`（`runCliJsonl`），但此前既没有 npm 脚本也没登记在本附录；现补登记为 `smoke:long-running-timeout` 并挂进 `smoke:all`，新增 ZCode 形状（`toolCallId`）的工具事件回归：同一工具重复 started 只配到一个 result 时不得留下退不掉的宽限，并行工具完成一个后另一个仍保留宽限。以上导出同样受本附录公共 API 保护规则约束。

> 2026-12-16 增补（统一监测器 M0/M1/M2/M3/M4/M5/M6/M7）：
> - M0/M1/M2：`scripts/smoke-monitor-invariants.mjs` 直连消费 `src/main/execution/monitor/index.ts`（`MonitorManager` / `Monitor` / `createManualMonitorClock` / `createMonitorTap` / `turnStrategy` / `MonitorDeliveryReceipt`）、`src/main/execution/child-wait.ts`（`waitForChildTasks`）、`src/main/execution/dispatch-ack.ts`（`raceDispatchAck`）、`src/main/execution/execution-kernel.ts`（`ExecutionKernel` 的 `idleSentinel` / `observeWatchdogTool` / `touchWatchdog` / `sweepTaskExecutionState` 及可选观察端口 `monitorSignal`）以及端到端闭环所需的 `src/main/runner.ts`（`TaskRunner`）、`src/main/store.ts`（`TaskStore`）、`src/main/task-service.ts`（`TaskService`），已登记 `smoke:monitor-invariants` 并挂进 `smoke:all`。`scripts/smoke-zcode-inturn-bg-wait.mjs` 直连消费 `src/main/runner.ts` 的 `TaskRunner`、`src/main/store.ts` 的 `TaskStore`、`src/main/backends/zcode.ts` 的 `createZcodeBackend`（并把 git 历史里 `3d57ff5` 的旧版同一适配器检出到临时目录做对照），登记为 `smoke:zcode-inturn-bg-wait`（依赖 git 历史里的 `3d57ff5`，不依赖系统 tar，不进 `smoke:all`）。`scripts/probe-zcode-background.mjs` 直连 `src/main/backends/zcode.ts` / `zcode-background.ts` / `zcode-config.ts`，是真机协议探测（需本机 ZCode 已登录），登记为 `probe:zcode-background`（不进 `smoke:all`）。
> - M3 可见性、后台台账与重启对账：`scripts/smoke-monitor-invariants.mjs`、`scripts/smoke-turn-model.mjs` 与 `scripts/smoke-ui-background-wait.mjs` 新增直连消费 `src/shared/types.ts`（`MONITOR_EVENT_SCHEMA_VERSION` / `extractMonitorEventData` / `isMonitorEventLiveness` / `isBackgroundTaskKind` 及 `MonitorEvent*` 类型）、`src/shared/contracts.ts`（`CompleteBackgroundWaitOptions`）、`src/main/ipc-validation.ts`（`parseCompleteBackgroundWaitOptions`）、`src/main/store.ts`（`normalizeTaskBackgroundWait`）、`src/main/background-task-store.ts`（`BackgroundTaskStore` / `BACKGROUND_TASK_LEDGER_SCHEMA_VERSION` / `sanitizeBackgroundLabel` / `sanitizeOutputPath` / `backgroundRecordKey` / `readBackgroundOutputClue` / `buildOrphanedBackgroundWait` / `reconcileBackgroundTasksOnStartup`）、`src/main/handoff.ts`（`reconcileStartupTasks` 的后台台账参数扩展）、`src/main/execution/monitor-events.ts`（`DEFAULT_MONITOR_CHANGE_THROTTLE_MS` / `buildMonitorTaskEvent` / `projectMonitorSnapshotToEvent` / `MonitorEventThrottle`）、`src/main/execution/background-observer.ts`（`BackgroundTaskObserver`）、`src/main/runner.ts`（`TaskRunner.emitHostMonitorEvent` / `TaskRunner.backgroundTaskStore` / `TaskRunner.completeBackgroundWait` 可选身份守卫）、`src/main/sidecar-runtime.ts`（`SidecarRuntime` / `backgroundTaskStore` / `takeoverRuns`）、`src/main/backends/claude.ts`（`createClaudeBackend` 的 `onMonitorSignal`）、`src/renderer/src/hooks/turnModel.ts`（`buildTurnTimeline` / `useTurnTimeline`）及 `src/renderer/src/components/task/BackgroundWaitBanner.tsx`（`BackgroundFileClue` / `formatMonitorBytes`）。
> - M4 后台静默裁决：`scripts/smoke-monitor-invariants.mjs`（扩至 53 组不变量断言 + 71 项真实源码变异红证）、`scripts/smoke-zcode-background.mjs`、`scripts/smoke-backends-background.mjs` 与 `scripts/smoke-ui-background-wait.mjs` 新增直连消费纯 Node 统一驱动 `src/main/execution/background-wait-monitor.ts`（`openBackgroundWaitMonitor` / `bgStaleCapMs` / `bgQuietMs` / `bgQueryPollMs` 及 `OpenBackgroundWaitMonitorOptions`）、`src/main/backends/cli-common.ts`（`CliJsonlRunner.detach` / `isDetached`）、`src/main/backends/background-tasks.ts`（`attachBackgroundWaitMonitor` / `bgQuietMs` / `bgQueryPollMs`）、`src/main/backends/zcode-background.ts`（`bgQuietMs` / `bgQueryPollMs` / `toZcodeBackgroundWait` 进度与逐任务存活投影）、`src/main/backends/zcode-transport.ts`（`ZcodeConnection.request` 的 `{ timeoutMs, signal }` 与 `pendingCount`）、`src/main/backends/types.ts`（`BackendTurnEndReason` / `BackendTurnError` / `turnErrorWithReason` / `readTurnEndReason` / `BackgroundTaskQueryResult` / `BackgroundWaitStateUpdate` / `BackgroundWaitCappedDecision` / `BackgroundWaitMonitorRequest` / `BackgroundWaitController` 含 `remainingTotalMs` / `monotonicNow`）、`src/main/backends/zcode.ts`（`createZcodeBackend`）与 `src/main/backends/agy.ts`（`createAgyBackend`）。
> - M5 业务层等待与送达确认：`scripts/smoke-monitor-invariants.mjs`（扩至 61 组不变量断言 + 107 项真实源码变异红证，含 M5 8 组 / 36 项）新增直连消费 `src/main/execution/child-wait.ts`（`waitForChildPromise`、`ChildPromiseWaitSpec`、`ChildPromiseWaitResult` 及 `waitForChildTasks` 的 `signal`/`onMonitorEnd` 选项）、`src/main/consult-service.ts`（`ConsultService` / `ConsultStore` / `ConsultConfirmBroker`）、`src/main/inner-council.ts`（`InnerCouncilService` / `InnerCouncilStore`）、`src/main/agent-sessions.ts`（`AgentSessionRegistry` / `officeTaskKeyCandidates`）、`src/main/execution/delegate-ledger.ts`（`DelegateLedger`）与 `src/main/auto-merge.ts`（`RunBaseMergeTracker` / `mergeChildToBase` 含内存级 `expectedChild` 参数）。
> - M6 回合层交权：`scripts/smoke-monitor-invariants.mjs`（扩至 72 组不变量断言 + 152 项真实源码变异红证，含 M6 11 组 / 45 项）新增直连消费纯 Node 统一回合驱动 `src/main/execution/turn-settle-monitor.ts`（`openTurnSettleMonitor` / `TurnMonitorReleaseReason` / `TurnSettleTimeoutEnd` / `TurnSettleMonitorRequest` / `TurnSettleController` / `OpenTurnSettleMonitorOptions`）、`src/main/execution/execution-kernel.ts`（`WatchdogReleaseCause` / `turnReleasedResult` / `turnTotalCapError` / `ExecutionKernel.releaseWaiter` / `expireByIdleBudget` / `recordWatchdogHeartbeat` / `hasActiveWatchdog` / `watchdogMonitorId`）、`src/main/execution/background-observer.ts`（`BackgroundTaskObserver.backgroundWaitHandoverState`）、`src/main/execution/monitor/monitor-manager.ts`（`MonitorReleaseOptions` / `MonitorManager.activeTimerHandle`）、`src/main/execution/turn-events.ts`（`createTurnEvents` 含 `onWatchdogHeartbeat` / `onTurnMonitorStart`）、`src/main/execution/event-pump.ts`（`EventPump`）、`src/main/execution/session-turn-router.ts`（`SessionTurnRouter`）、`src/main/backends/types.ts`（`TurnMonitorRequest` / `TurnMonitorController`、`onTurnActivity` / `onTurnMonitorStart`、`onLaunch.detach` 与 `BackendSession.detachDegradedTurn`）、`src/main/backends/cli-common.ts`（`CliJsonlRunner.pauseIdle` / `resumeIdle`）、`src/main/backends/agy.ts`（`createAgyBackend`）与 `src/main/backends/opencode-server.ts`（`createOpencodeServerBackend` / `findUnconfirmedOpencodeAbort`）。
> - M7 资源层交权与全链审计：`scripts/smoke-monitor-invariants.mjs`（扩至 86 组不变量断言 + 214 项真实源码变异红证，含 M7 14 组 / 62 项，覆盖 I01–I16 运行路径直接回归）新增独立 esbuild 入口直接消费：① `src/main/execution/monitor/index.ts`（`MonitorManager` 含 `isDisposed`、`builtInStrategies` 含 `'worktree-build'` 与 `'external-process'`、`worktreeBuildApplicableBudgets`、`createManualMonitorClock`、`createSystemMonitorClock`，以及记录级每阶段水位 `WorktreePhaseWatermark` / `MonitorState.progressWatermarks`）；② 纯 Node 建工作树监测驱动 `src/main/execution/worktree-build-monitor.ts`（`openWorktreeBuildMonitor`、`emitWorktreeCleanupVerificationEvent`、`isMonotonicCheckoutProgress`、`WorktreeBuildMonitorEventMeta`、`WorktreeCleanupAuditCause` 含 `'bind-failed'` / `'followup-failed'`）；③ `src/main/git.ts`（`createWorktree`、`createWorktreeAtBranch`、`reopenWorktreeForBranch`、`replayLeaderBaseline`、`runGit`、`reclaimWorktree`、`mergeBranchInto`、`mergeIntoManagedWorktree`、`mergeIntoManagedWorktreeDetached`、`pruneWorktrees`、`inspectWorktrees`、`evictIdlePoolEntries`、`drainWorktreePool`、`branchExists`、`setWorktreeOwner`、`worktreeInPool`、`clearWorktreePool`、`worktreePoolEntriesForTest`、`clearWorktreeFileCountCache`，含 `monitor`/`onAborted`/`repoolTimeoutMs`/`expectedBranchTipSha`/`expectedWorktree`/`aborted`/`abortReason`/`treeKillConfirmed`/`guardBlocked`/`scenePreserved`/`monitorId` 扩展）；④ 已直连入口 `src/main/runner.ts`（`TaskRunner` 实例上的 `monitorManager`、`spawnDelegateChild`、`completeBackgroundWait` 与受测闭环调用的内部方法 `buildMcpRunBinding` / `emitHostMonitorEvent`）。以上直连公共导出同样受本附录公共 API 保护规则约束。

> 2026-12-15 增补（新版 1v1 专项咨询 Consult 2.0 与 AgentStudio 工作台）：
> - 新增咨询核心模块：`src/shared/consult.ts`（`CONSULT_MODES` / `DEFAULT_CONSULT_MODE` / `DEFAULT_CONSULT_CONFIRM_SECONDS` / `MIN_CONSULT_CONFIRM_SECONDS` / `MAX_CONSULT_CONFIRM_SECONDS` / `DEFAULT_MAX_CONSULTS_PER_TASK` / `CONSULT_STORED_CAP` / `resolveConsultMode` / `isTaskConsultMeta` / `sanitizeConsultText` 及 `ConsultRecord` / `ConsultRoundRecord` / `PendingConsultBatch` / `ConsultConfirmResolution` / `TaskConsultMeta` 等契约）、`src/main/consult-service.ts`（`ConsultStore` / `ConsultConfirmBroker` / `ConsultService`）、`src/main/ipc/consults.ts`（`registerConsultIpc`，注册 `consults:*` 6 invoke + 4 推送事件）；渲染层新增 `src/renderer/src/ui/consult-confirm-flow.ts`（`createConsultConfirmFlow` / `DEFAULT_CONSULT_CONFIRM_MS`）、`src/renderer/src/ui/ConsultConfirmBar.tsx`、`src/renderer/src/components/task/ConsultCard.tsx`、`src/renderer/src/components/task/ConsultPane.tsx`、`src/renderer/src/polish/consult-bar.css`、`src/renderer/src/polish/consult.css`，并在 `SideDock.tsx` 新增 `kind: 'consult'` 面板路由、`tokens.css` 新增亮/暗 `--consult-*` 语义令牌。
> - 新增 Agent 管理主页与全页工作台模块：`src/shared/forge.ts` 新增导出 `DEFAULT_AGENT_COLOR` / `AGENT_SWATCH_COLORS`；`src/renderer/src/components/AgentsView.tsx` 拆分为 `src/renderer/src/components/agents/` 9 个子模块（`constants.ts` / `AgentListPanel.tsx` / `AgentCard.tsx` / `AgentStudio.tsx` / `RelationPicker.tsx` / `AgentTopologyRail.tsx` / `ForgeAssistRail.tsx` / `DraftWizardModal.tsx` / `PresetsPanel.tsx`）及 `src/renderer/src/polish/agent-studio.css`，继续保留 `AgentsView` / `canPersistList` / `ListLoadState` 公共导出（受 `smoke-ui-reliability` 约束）。
> - 新增三套专项冒烟（均已纳入 `smoke:all`）：`scripts/smoke-consult.mjs`（`npm run smoke:consult`，直连 `shared/consult` + `main/agents` + `main/ipc-validation` + `main/consult-service` + `main/store` + `main/task-service` + `main/runner`）、`scripts/smoke-consult-ui.mjs`（`npm run smoke:consult-ui`，纳入 `smoke:ui`，直连 `renderer/ui/consult-confirm-flow` + `renderer/ui/interaction-center` + `renderer/ui/interaction-layer` + `renderer/components/task/missionTreeModel`）、`scripts/smoke-ui-agent-studio.mjs`（`npm run smoke:agent-studio`，纳入 `smoke:ui`，直连 `renderer/components/AgentsView` + `renderer/ui/Confirm` + `scripts/fixtures/ui-visual-bridge`）。以上新增导出均受本附录公共 API 保护规则约束。

> 2026-12-16 增补（桌面级全类型文件预览与编译运行）：新增共享模块 `src/shared/preview.ts`（`classifyPreviewFile` / `extOfPath` / `isImageExtension` / `previewCategoryLabel` / `formatFileSize` / `snippetKindFor` / `canPreviewSnippet` 及 `WorkspacePreviewMeta` / `DevServerDetection` / `DevServerState` 等契约）、主进程零依赖模块 `src/main/preview-server.ts`（`PreviewStaticServer` / `mimeForExt`）与 `src/main/dev-server-manager.ts`（`DevServerManager` / `detectProjectDevServer` / `extractLocalDevUrl`），`src/main/workspace-listing.ts` 增补 `resolveSafeWorkspaceFile` / `statWorkspaceFile` / `isBlockedExternalExec`；渲染层新增 `src/renderer/src/ui/preview/` 子模块集（`PreviewHeader` / `WebPreviewPane` / `ImageLightbox` / `MarkdownPreviewPane` / `MediaPreviewPane` / `DataPreviewPane` / `OfficePreviewPane` / `BinaryInfoPane` / `SnippetPreview` / `EmbeddedWebPane` / `sandboxCompiler` / `htmlSanitizer` / `csvParser`）。新增两套专项冒烟 `scripts/smoke-preview-server.mjs`（`npm run smoke:preview-server`）与 `scripts/smoke-desktop-preview-ui.mjs`（`npm run smoke:desktop-preview-ui`），均已纳入 `smoke:chat`。以上导出同样受本附录公共 API 保护规则约束。

> 2026-12-21 增补（协作调度可见性 P-0）：`smoke-prompts` 新增直连消费 `src/main/prompts/host.ts` 的 `buildFollowUpDispatchAnchor` 与类型 `FollowUpDispatchAnchorInput`（经 `prompts/index.ts` 重导出），覆盖续聊重评锚点各情形文案；`smoke-goal` 新增经 esbuild 直连 `src/main/runner.ts`（`TaskRunner`）与 `src/main/store.ts`（`TaskStore`），覆盖 Goal 自动续轮不注入锚点；`smoke-runner`、`smoke-pending-followup`、`smoke-sidecar`、`smoke-delegate-followup` 在既有直连入口上新增 `TaskRunner.followUp` 的 `origin` 来源断言；`smoke-mcp-delegation` 在既有 `McpDelegationServer` 直连入口上新增工具列表体积计量与硬预算。这些导出同样受本附录公共 API 保护规则约束。

> 2026-12-21 增补（协作调度可见性 P-1）：新增共享模块 `src/shared/dispatch-identity.ts`（调度身份类型、标识生成、派单账纯归约函数 `openRequestSpan` / `closeRequestSpan` / `recordDispatchAccepted` / `recordDispatchLinked` / `recordDispatchBuildFailed` / `recordDispatchAbandoned` / `recordDispatchRejection` / `recordDispatchInvestigation` / `recordDispatchDecision` / `recordDispatchAttempt` / `recordDispatchDedupHit` / `markSpanDegraded`、`pruneDispatchLedger`、`normalizeDispatchLedger`、`summarizeDispatchSpan`、`extractRequestSpanStamp` 及各常量与守卫，main 与 renderer 共用）与主进程模块 `src/main/dispatch-ledger.ts`（`computeDispatchRequestKey` / `computePromptDigest`）；`src/main/store.ts` 新增 `TaskStore.mutateDispatchLedger` / `tryMutateDispatchLedger`。新建三个冒烟：`scripts/smoke-dispatch-identity.mjs`（npm `smoke:dispatch-identity`，直连 `shared/dispatch-identity` + `shared/types` + `main/dispatch-ledger` + `main/store` + `main/task-service` + `main/ipc-validation` + `main/sidecar-server` + `main/issue-store`）、`scripts/smoke-dispatch-runtime.mjs`（npm `smoke:dispatch-runtime`，直连 `main/runner` + `main/store` + `main/task-service` + `main/ipc/tasks` + `main/sidecar-server` + `main/issue-store` + `shared/dispatch-identity` + `shared/types`，覆盖盖戳、跨度开闭、受理采集、批次、执行尝试与审核身份透传）、`scripts/smoke-ui-dispatch-fact.mjs`（接入 `smoke:ui`，直连 `renderer/components/task/DispatchFactStrip`（`DispatchFactStrip` / `DISPATCH_FACT_STRIP_PREF_KEY`）、`renderer/components/task/TurnTimeline`、`renderer/hooks/turnModel`（`buildTurnTimeline`）与 `shared/dispatch-identity`（`summarizeDispatchSpan`））。既有脚本新增直连面：`smoke-mcp-delegation`、`smoke-persistence-lock` 直连 `shared/dispatch-identity`；`smoke-team-evolution` 直连 `main/team-evolution` 的 `recordWorkerReviewSafely` 与 `WorkerReviewStore` 构造函数的可选 `writeJson` 注入；`smoke-turn-model` 断言 `Turn` 的 `requestSpanId` / `requestSpanLeaderCapable` / `isRequestSpanLastTurn`；`smoke-delegate-reject`、`smoke-dispatch-ack`、`smoke-issue-transfer`、`smoke-migration`、`smoke-task-service`、`smoke-sidecar` 在既有直连入口上新增派单账与身份断言；`TaskRunner.applyChildReview` 新增可选第四参（审核所针对的子单版本期望）。以上导出同样受本附录公共 API 保护规则约束。

> 2026-12-22 增补（协作调度可见性 P-2）：新增共享模块 `src/shared/write-scope.ts`（`normalizeWriteScope` / `normalizeWriteScopeEntry` / `writeScopeEntriesOverlap` / `findWriteScopeOverlaps` / `writeScopesOverlap` / `isPathWithinWriteScope` / `findOutOfScopePaths` / `areWriteScopesEqual` / `writeScopeCompareKey` / `isWriteScopeCaseFolded` / `isWriteScopeDir` / `defaultWriteScopePlatform` / `WRITE_SCOPE_MAX_ITEMS`）与主进程模块 `src/main/collab-protocol.ts`（`resolveCollabProtocol` / `resolveB1ReadonlyCollab` / `B1_READONLY_COLLAB_ENV`）。`src/shared/dispatch-identity.ts` 增补 `adoptDispatchRecord` / `isolateDispatchRecord` / `recordDispatchBarrier` / `isDispatchExecutionProtected` / `effectiveDelegateOwner` / `effectiveDispatchRecordOwner` / `summarizeCollabMetrics` 与相关常量、守卫（`DISPATCH_ADOPTION_CAP`、`DISPATCH_RECOVERY_MODES`、`RECOVERY_HANDOFF_TICKET_STATES`、`DISPATCH_CORRUPTED_RECOVERY_REASON`、`isCollabProtocol` 等）。其他新增导出：`src/main/runner.ts` 的 `RECONCILE_OLD_SPAWN_TIMEOUT_MS` / `setReconcileOldSpawnTimeoutForTest`；`src/main/execution/child-spawner.ts` 的 `computeSpawnMutexKey`；`src/main/git.ts` 的 `diffNameOnlyBetween`；`src/main/delegate.ts` 的 `formatWriteScopeReportSection` / `WRITE_SCOPE_OUT_OF_SCOPE_MAX_ITEMS`；`src/main/prompts/delegation.ts` 的 `delegateRecoveryNotice` 增第二个可选参数。新建四个冒烟（均已接入 `smoke:all`）：`scripts/smoke-write-scope.mjs`（直连 `shared/write-scope` + `main/collab-protocol`）、`scripts/smoke-write-scope-runtime.mjs`（直连 `main/runner` + `main/store` + `main/task-service` + `main/git` + `main/delegate`）、`scripts/smoke-dispatch-ownership.mjs`（直连 `main/runner` + `main/store` + `main/task-service` + `main/persistence` + `main/issue-store` + `main/team-evolution` + `main/auto-merge` + `main/execution/feedback-store` + `main/prompts/delegation` + `shared/dispatch-identity`）、`scripts/smoke-p2-integration.mjs`（直连 `main/runner` + `main/store` + `main/task-service` + `main/prompts/host` + `main/prompts/delegation`）。以上导出同样受本附录公共 API 保护规则约束。

> 2026-12-23 增补（团队会议 v2 阶段 A 后端、试开前收尾与真实试开修复）：新增纯 Node 协议模块 `src/main/meeting-protocol.ts`（`OPENING_PARSE_FAILED_BLOCKING` / `extractStructuredJson` / `parseOpeningOutput` / `parseTriageOutput` / `parseRebuttalOutput` / `parseVerdictOutput` / `collectOpeningLedger` / `reconcileTriageResult` / `reconcileTriageDisputes` / `reconcileBlockingConfirmations` / `formatRuledDecision` / `mergeRuledDecisions` / `buildRuledHeadline` / `reconcileRebuttalResponses` / `reconcileChairResponses` / `mergeUniqueStrings` / `selectHostSuggestions` / `recommendationDefersToChair` / `sanitizeUserFacingText` / `sanitizeDisputeForUser` / `sanitizeMinutesForUser` / `normalizeMeetingParticipants`）与纯函数会话失效判定模块 `src/main/session-errors.ts`（`isSessionInvalidError`，`runner.ts` 与 `meeting-controller.ts` 共用，并由 `scripts/smoke-meeting-runner.mjs` 直连）；`src/shared/meeting.ts` 增补 `MEETING_FLOW_VERSION` / `MEETING_MIN_PARTICIPANTS` / `MEETING_MAX_PARTICIPANTS` / `MEETING_FOCUS_MAX_CHARS` / `MEETING_DURATION_EXTENSION_MS` 及 `MeetingStage` / `MeetingBlockingResolution`（含可选 `confirmation`） / `MeetingRuling` / `MeetingRulingInput` / `MeetingDispute`（含可选 `needsChair`） / `MeetingTurnDelivery.chairLabels` / `MeetingChairResponse` / `MeetingUsageSummary` 与 `Meeting.v2StartRound` / `Meeting.pendingMinutesPublish` 等契约；`src/main/meeting-context.ts` 保留既有 `assembleMeetingContext` / `publicTurns` / `publicVersion` / `chairTurnIds` 并新增 `captureMeetingSnapshot` / `assembleV2MeetingContext`；`src/main/ipc/meetings.ts` 新增导出 `parseMeetingRuling`；`src/main/prompts/meeting.ts` 将会议发言提示替换为 v2 导出（`rebuttalPrompt` 支持可选 `confirmations`）并扩展 `actionItemTaskPrompt` 可选上下文参数 `ActionItemTaskPromptContext`（办公室会话与只读调查文案不动）；`src/main/meeting-controller.ts` 移除旧版 `parseStance` / `parseObjections` / `parseEnvelope`（保留 `stripMeetingTags`、`MeetingController` 与类型，支持 `releaseRecheckTimeoutMs`/`releaseRecheckIntervalMs`）；`src/main/runner.ts` 新增 `TaskRunner.detachTaskSession`、`src/main/execution/execution-kernel.ts` 新增 `ExecutionKernel.detachTaskSession`（含二次调用对释放台账条目的续等/重试） / `adoptIdleSessionClaim`、`src/main/agent-sessions.ts` 新增 `AgentSessionRegistry.invalidateSession` 与 `OfficeFollowUpResult.sessionInvalid`；`src/renderer/src/components/meeting/meetingViewState.ts` 新增 `meetingResultTag` / `blockingResolutionLabel`（`MeetingDetail`、`MeetingCard` 与 `smoke-meeting-ui-data` 共用）。新建冒烟 `scripts/smoke-meeting-flow.mjs`（`npm run smoke:meeting-flow`，已接入 `smoke:all`，经 esbuild 直连 `main/meeting-controller` + `main/meeting-store` + `main/meeting-protocol` + `main/meeting-context` + `main/prompts/meeting` + `main/issue-store` + `main/ipc/issues` + `shared/meeting`）与 `scripts/smoke-meeting-runner.mjs`（`npm run smoke:meeting-runner`，已接入 `smoke:all`，经 esbuild 直连 `main/runner` + `main/session-errors` + `main/store` + `main/task-service` + `main/meeting-controller` + `main/meeting-store` + `main/agent-sessions`）；`smoke-prompts` 新增直连 `main/meeting-protocol`；`smoke-meeting-public-ipc` 新增直连 `parseMeetingRuling`。以上导出同样受本附录公共 API 保护规则约束。

> 2026-12-24 增补（团队会议 v3）：按用户确认的 `docs/plan/meeting-v3.md` 用点子会/评审会取代 v2 流程。删除 `src/main/meeting-protocol.ts` 全部导出、`meeting-context.ts` 的 `assembleMeetingContext` / `captureMeetingSnapshot` / `assembleV2MeetingContext`、`prompts/meeting.ts` 的四阶段提示与 `actionItemTaskPrompt` / `renderChairRequirements`、`ipc/meetings.ts` 的 `parseMeetingCreate` / `parseMeetingRuling`、控制器的 `create` / `rule` / `adopt` / `approveAction` 与 `TERMINAL`；`scripts/smoke-meeting-flow.mjs` 随之删除，不变量断言并入 `smoke-meeting-room` / `smoke-meeting` / `smoke-meeting-runner` / `smoke-meeting-termination`。新增直连面：`main/meeting-controller`、`main/meeting-store`（`smoke-meeting-room` 经 `scripts/fixtures/meeting-room-kit.mjs`）、`main/meeting-room-doc`（`splitOriginal` / `parseSpeechData`，`smoke-meeting-room` / `smoke-prompts`）、`main/meeting-room-flow`（`findMention`）、`main/meeting-context`（`assembleRoomHistory` / `publicTurns` / `publicVersion` / `chairTurnIds`）、`main/ipc/meetings`（`parseMeetingRoomCreate` / `parseMeetingAction` / `parseMeetingExportTarget` / `parseMeetingTurnQuery`）、`main/ipc/issues` 与 `main/ipc/tasks`（`smoke-meeting`）、`prompts/meeting`（`roomSpeechPrompt` / `MEETING_DATA_SKELETON` / `QUESTION_DATA_SKELETON`）、`shared/meeting-room`（`resolveEntry` / `entryOptions`）。以上导出同样受本附录公共 API 保护规则约束。

> 2026-12-28 增补（大文件拆分）：以下入口的导出名与 smoke 直连路径不变，实现移到同名目录，新增内部模块不作为公共 API。
> - `runner.ts`：`runner/first-run/`（首跑）、`follow-up/`（续聊）、`turn-completion/`（回合收尾、接力、持续施工核对）、`mcp-binding/`（MCP 工具绑定）、`collab/`（调查、咨询、脑内会议、借调），以及 `host-context`、`dispatch-telemetry`、`pending-follow-ups`、`integration-baseline`。
> - `delegate.ts`：`delegate/` 的 `session`、`adopt`、`wait-step`、`budget-tail`、`finalize*`、`loop` 等。
> - `meeting-controller.ts`：`meeting-controller/` 按发言、流程、生命周期、停止、释放、建会、恢复分文件，每份可变状态只归一个文件。
> - `index.ts`：`index/` 的成段装配。`backends/{claude,agy,zcode,pi}.ts`：各自同名目录。
> - 变异测试经 `scripts/lib/source-mutation.mjs` 在入口与同名目录内定位；`smoke-meeting-room`、`smoke-meeting-real`、`smoke-worktree-ownership`、`smoke-zcode-inturn-bg-wait` 按路径读取或拦截源码，搬动对应文件时要同步。

> 2026-12-29 增补（Git 模块完善·阶段 1）：新建 `scripts/smoke-git-ui-diff.mjs`（`npm run smoke:git-ui-diff`，esbuild 直连 `main/git-ui/diff` 的 `getDiff`、`main/git-ui/exec` 的 `runGitStream`、`shared/git-ui` 门面的 `computeWordDiff` / `computeUnifiedWordDiff` / `buildSideBySideDiff`）、`scripts/smoke-git-sync-safety.mjs`（`npm run smoke:git-sync-safety`，直连 `main/git-ui/{sync,sync-safety,exec,output,index}` 全导出，含 `forceWithLeaseArg` / `isLeaseRejected` / `LEASE_REJECTED_MESSAGE` / `readLeaseSha` / `checkPruneMappings` / `readTrackingRefs`）、`scripts/smoke-git-write-binding.mjs`（`npm run smoke:git-write-binding`，直连 `main/git-ui/{index,guard,log,refs}` 与 `shared/git-ui`，含 `overwriteListToken`）；三条脚本挂入 `smoke:git-workbench` 串并经嵌套进入 `smoke:all:serial`。既有 `smoke-git-ui-log-graph` 新增提交图稳定配色与血缘高亮断言（`shared/git-ui/log-parse` 的 `computeCommitLanes` / `traceCommitLineage`），`smoke-git-conflict` 与 `smoke-ui-git-conflict` 新增硬重置 `overwriteToken` 绑定断言。以上导出同样受本附录公共 API 保护规则约束。

> 2026-12-29 增补（Git 模块完善·阶段 2）：新建 `scripts/smoke-git-rebase.mjs`（`npm run smoke:git-rebase`，stdin 汇出 `main/git-ui/{index,guard,log,refs}` 与 `shared/git-ui` 全导出，经 `GitWorkbenchService` 驱动 `rebasePlan` / `commitOp` 的 fixup 与 rebase-interactive、`status` 的 `conflictProgress`、`conflictAbort`、`outputList`，覆盖 `rebase-plan.ts` 的捕获即中止与 todo 注入）、`scripts/smoke-git-merge-preview.mjs`（`npm run smoke:git-merge-preview`，直连 `main/git-ui/index`，经 `GitWorkbenchService.mergePreview` 覆盖 `merge-preview.ts` 的 `simulateMergeTree` 四类结论）、`scripts/smoke-git-pull-precheck.mjs`（`npm run smoke:git-pull-precheck`，直连 `renderer/src/components/git/GitWorkbenchView/pullPrecheck` 的 `runPullPrecheck` / `describePullPrecheck`）；三条脚本挂入 `smoke:git-workbench` 串并经嵌套进入 `smoke:all:serial`。既有 `smoke-git-sync-safety`（直连 `main/git-ui/{sync,sync-safety,exec,output,index}` 全导出，经 `sync` 间接覆盖新增的 `sync-pull.ts`）新增快进才附带租约、固定 URL 推送、空租约建分支、按 OID 恢复贮藏与日志脱敏断言，`smoke-git-conflict` 新增私有引用拉取与 FETCH_HEAD 干扰项断言，`smoke-git-ui-core` 的 preload `git-ui:*` invoke 数钉为 42（含 `rebase-plan` / `merge-preview`）。以上导出同样受本附录公共 API 保护规则约束。

> 2026-12-29 增补（Git 模块完善·阶段 3）：新建 `scripts/smoke-git-op-log.mjs`（`npm run smoke:git-op-log`，stdin 汇出 `main/git-ui/{index,op-log,exec}` 与 `shared/git-ui` 全导出，直连 `GitWorkbenchService`（经 `write()` 漏斗挂钩驱动 `opLog` / `opUndo`，间接触发 `op-log.ts` 的 `capture` / `finish` / `runUndoEntry`）、`GitOpLog`（持久化与 200 条上限）、`applyRefTransaction`（`update-ref --stdin` 事务原子性）、`runGitStream`；覆盖 commit / 删分支 / reset / 变基 / 游离 HEAD / 同提交切分支的前后值、stale-ref 整体拒绝、脏工作区只恢复引用、撤销普通提交保留改动（含首个提交）、未跟踪碰撞不 reset、盘上条目被篡改时拒绝、撤销自身快照引用与重做、日志无凭据、SHA-256 仓库），挂入 `smoke:git-workbench` 串并经嵌套进入 `smoke:all:serial`。`log.ts` 的 `findHardResetOverwrites` 改为导出供 `op-log.ts` 复用。既有 `smoke-ui-git-workbench` 新增 Output 抽屉「操作记录」区（`GitOutputDrawer`）、`GitUndoDialog` 与 `useOpLog` 的 opLog / opUndo 桩用例；`smoke-git-ui-core` 的 preload `git-ui:*` invoke 数钉为 44（含 `op-log` / `op-undo`）。以上导出同样受本附录公共 API 保护规则约束。
> 2026-12-29 增补（Git 模块完善·阶段 4）：新建 `scripts/smoke-git-restack.mjs`（`npm run smoke:git-restack`，esbuild 直连 `main/git-ui/{restack,branch-health,refs}` 与 `shared/git-ui`，覆盖 `detectBaseBranch` 五级来源、`getRefs` 体检字段 upstreamGone / mergedInto / behindBase、`planRestack` 与 `restack` 的重放计数 / 分支栈 --onto / 冲突现场保留 / stale-ref / --update-refs）、`scripts/smoke-git-log-search.mjs`（`npm run smoke:git-log-search`，直连 `main/git-ui/log.ts` 的 `getLog`：message 模式 --grep ∪ --author 双 walk 合并分页、content 模式 -S 与 --pickaxe-regex、committer、since / until、Hash 前缀、非法正则 bad-request、以 - 开头的 query）、`scripts/smoke-git-worktrees.mjs`（`npm run smoke:git-worktrees`，直连 `main/git-ui/worktrees.ts` 的 `listWorktrees` / `worktreeOp` / `worktreeReveal`：列表探测、add 三形态与拒绝路径、remove 脏树 dirty-worktree + force、prune、仅限已登记路径的 reveal / open）、`scripts/smoke-git-ui-errors.mjs`（`npm run smoke:git-ui-errors`，直连 `shared/git-ui/errors.ts`、`main/git-ui/git-errors.ts`、`renderer/.../gitErrorText.ts` 与 `ErrorBanner` 的 JSDOM 渲染）、`scripts/smoke-ui-git-restack.mjs`（`npm run smoke:ui-git-restack`，JSDOM 渲染 `GitRepoSidebar` 体检徽标与 `GitRestackDialog` 四态）、`scripts/smoke-ui-git-history-search.mjs`（`npm run smoke:ui-git-history-search`，渲染 `LogGraphPane` 搜索模式 / `GitHistorySearchOptions` 弹层 / 生效芯片）、`scripts/smoke-ui-git-worktrees.mjs`（`npm run smoke:ui-git-worktrees`，渲染 `GitWorktreeDialog` 与 `TopBar` 入口）；全部挂入 `smoke:git-workbench` 串并经嵌套进入 `smoke:all:serial`。`smoke-git-ui-log-graph` 的 query 断言改为「提交说明 ∪ 作者」语义（不再按 Ref 名命中），`smoke-ui-git-workbench` 的 auth 横幅断言改为分类标题「操作名 · 凭据失效」。新增 IPC 通道 `git-ui:restack-plan` / `git-ui:restack` / `git-ui:worktrees` / `git-ui:worktree-op`（`smoke-git-ui-core` invoke 计数 48）。

> 2026-12-30 增补（委派旧循环清理）：
> - 删除 `src/main/delegate/loop.ts`（`runDelegationLoop`）及只服务它的字段，正式流程只剩 `runner/turn-completion/complete-turn.ts` → `TurnCoordinator` → `createDelegationSession`。
> - `smoke-monitor-invariants` 与 `smoke-worktree-ownership` 改经 `src/main/runner.ts` 的 `TaskRunner` 驱动，不再直连 `delegate.ts` / `mcp-delegation-server.ts`；`smoke-run-ownership-repair` 另直连 `delegate.ts` 的 `createDelegationSession`。
> - `smoke-merge-queue` 新增直连 `delivery-merge.ts`（`mergeDeliveries` / `readReviewSources` / `childSources`）、`delivery-handoff.ts`（`deliveryVersion`）、`auto-merge.ts`（`retryPendingIntegrationBranchToBase`）、`git-ui/lock.ts`（`withRepoWriteLock`）与 `git-ui/integration.ts`（`dismissIntegration`）；`smoke-issue-transfer` 新增直连 `delivery-merge.ts` 与 `merge-queue.ts`（`MergeQueue`）。
