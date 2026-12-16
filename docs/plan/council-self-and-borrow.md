# 脑内会议收紧（自己分身）与「编外借调审批」施工方案

> 基线分支：`origin/main`（`75c5ab3`，v0.43.0）→ 独立功能分支 `feat/council-self-and-borrow`（独立 worktree `C:\Projects\AgentDeck-council-borrow`）
> 视觉原型：`docs/plan/council-self-and-borrow-prototype.html`

## 一、目标与边界

1. **脑内会议（Inner Council）回归「自己精神分裂」**
   - 所有参会分身一律继承召集人自身的 `backend / model / presetId`；彻底移除 `members[].from`、`members[].backend` 参数，以及 `agentdeck_context.innerCouncil` 中的 `availableAgentRuntimes` / `availableBackends`。
   - 不限制最少人数：保留 `INNER_COUNCIL_MIN_MEMBERS = 1`（允许分裂 1 至上限位分身）。
   - 单场脑内会议最大分身人数上限移入设置：`AppSettings.maxCouncilMembers`（默认 `4`，可配范围 `1–10`）。
   - 保留 `INNER_COUNCIL_MAX_MEMBERS = 4` 等既有共享常量导出，满足 smoke 直连契约不破。
   - 顺带纠偏 `85f607d` 的 MCP 工具提示词：`agentdeck_investigate` 补回「代码审查」，`agentdeck_consult_captain` 补回「专业复核」，`agentdeck_convene_council` 明确「仅分裂自己、借编外人员请走 `agentdeck_borrow_worker`」。

2. **新增「编外借调审批」机制（`agentdeck_borrow_worker`）**
   - 顶层 `leader` / `solo`（非子单、非办公室、非会议/咨询、非 `dsh`）发现名下队员缺少某专长时，可调用独立 MCP 工具 `agentdeck_borrow_worker` 申请借用未分配给自己的团队成员。
   - **支持双模式**：
     - `readonly`（默认）：共享当前工作区只读查码/审码/复核，不建 worktree、不改文件、不参与 Git 合入；目标若配置 `sharedWorkspace: true`（如 `审码判官`）则强制仅允许 `readonly`。
     - `edit`：允许改代码，审批通过后走 `ChildSpawner` 隔离 Git worktree 建单（支持 `sparse`），对 `leader` 自动挂入 `DelegationSession` 走标准审核合入，对 `solo` 在 `BorrowStep` 完成提交/按配置合入并回灌报告 + diff 摘录。
   - **必须人工审批（绝不倒计时自动放行）**：
     - 右上角 `.floating-confirm-stack` 弹出 `BorrowConfirmBar`（与 `TriageBar`、`ConsultConfirmBar` 纵向堆叠），醒目标注权限级别（`只读 · 不改文件` 青蓝徽标 vs `可改代码 · 隔离 worktree` 琥珀警戒徽标 + 左侧警示边）。
     - 无 UI 客户端时严格 fail-closed 拒绝，绝不静默偷跑；父任务取消或应用重启自动收口 `cancelled`。
     - 审批效力支持三选一：**「仅本次批准」**（`once`）、**「批准并加为可咨询专员」**（`add_consultant`，限 `readonly` 且尚非顾问）、**「批准并加为名下队员」**（`add_subordinate`），以及 **「拒绝」**（`reject`，支持可选拒绝备注）。
     - 若选加入编制，通过 `TeamEvolutionService` 串行队列（或同一 `commitAgents` 出口）持久化 `agents.json` 并广播 `agents:updated`，同会话即刻生效（同步解除 `consultCaptain` 的静态 `to` 枚举锁）。

## 二、核心模块与文件清单

### 1. 共享契约（`src/shared/`，零 Electron/Node 依赖）
- `src/shared/inner-council.ts`：新增 `DEFAULT_INNER_COUNCIL_MAX_MEMBERS = 4`、`INNER_COUNCIL_MAX_MEMBERS_MIN = 1`、`INNER_COUNCIL_MAX_MEMBERS_MAX = 10`、`clampMaxCouncilMembers()`；`InnerCouncilMemberInput` 移除 `from` / `backend`。
- `src/shared/borrow.ts`（新增）：`BorrowMode`（`'readonly' | 'edit'`）、`BorrowGrant`（`'once' | 'add_subordinate' | 'add_consultant'`）、`BorrowStatus`、`BorrowRequestItem`、`BorrowRecord`、`PendingBorrowItem`、`PendingBorrowBatch`、`BorrowApprovalDecision`、`BorrowApprovalResolution`、`TaskBorrowMeta`、`isTaskBorrowMeta`、`sanitizeBorrowText` 及常量（`DEFAULT_MAX_BORROWS_PER_TASK = 3` 等）。
- `src/shared/types.ts`：`AppSettings` / `DEFAULT_SETTINGS` 新增 `maxCouncilMembers`、`borrowEnabled`、`maxBorrowsPerTask`；`Task` 新增 `borrow?: TaskBorrowMeta`；`ProtocolActionData` 新增 `kind: 'borrow'`；`FeedbackBoundaryChannel` 新增 `'borrow'`；`TaskWaitReason` 新增 `'borrowing'`。
- `src/shared/contracts.ts`：`AgentDeckBridge` 新增 `borrows` 命名空间。

### 2. 主进程（`src/main/`，纯 Node 模块零 Electron import）
- `src/main/settings.ts` & `src/main/ipc-validation.ts`：归一化与白名单校验 `maxCouncilMembers`（1–10）、`borrowEnabled`（bool）、`maxBorrowsPerTask`（0–10）。
- `src/main/inner-council.ts`：`startCouncil` 接受 `maxMembersPerCouncil`，拒绝非空 `from` / `backend`，一律继承召集人模型配置，不再写 `sourceAgentName`。
- `src/main/borrow-service.ts`（新增）：
  - `BorrowStore`（`userData/borrows.json`，原子写入，上限 200，`recoverRunning` / `deleteByParentTasks`）；
  - `BorrowApprovalBroker`（无倒计时、纯人工审批、无 UI 时 fail-closed、`cancelForParent` 联动关闭）；
  - `BorrowService`（校验可借调对象/权限模式/预算、批次提交人工审批、应用编制授权回调、并发执行只读子单并回收结果、把已批准 `edit` 项交还给调用方走 `ChildSpawner`）。
- `src/main/team-evolution.ts`：补充串行化编制授权方法 `grantRelation(leaderId, targetId, relation: 'subordinate' | 'consultant')`（复用 `serialize` + `commitAgents`，与 `clone/tune/retire` 无写竞态）。
- `src/main/execution/child-spawner.ts`：`spawnDelegateChild` 增加内部选项 `allowBorrowedTarget?: boolean` 与 `borrow?: TaskBorrowMeta`（正常派单恒为 `false`，仅经人工审批通过的 `edit` 借调显式传入 `true`）。
- `src/main/execution/feedback-store.ts` / `feedback-budget.ts` / `feedback-pipeline.ts` / `turn-coordinator.ts`：
  - `FeedbackReportKind` 扩展 `'borrow'`，`FeedbackRegistry.registerBorrowReport`（`brw_<n>`）；
  - `TurnActionInbox` 扩展 `borrows: BorrowCall[]`；
  - `TurnCoordinator` 在 P5 加入 `borrow` 通道（位于 `investigate` 与 `consult` 之间），支持 `recheck?: boolean` 让已批准 `edit` 借调无缝进入 `DelegationSession` 等待与审核合入。
- `src/main/mcp-delegation-server.ts` & `src/main/prompts/host.ts` & `src/main/prompts/council.ts` & `src/main/prompts/meeting.ts` & `src/main/prompts/delegation.ts`：
  - 注册 `agentdeck_borrow_worker`；
  - 更新 `agentdeck_convene_council`、`agentdeck_context`、`agentdeck_investigate`、`agentdeck_consult_captain`（解绑静态 `to` 枚举以支持运行时新增顾问）；
  - 会议禁调名单加入 `agentdeck_borrow_worker`。
- `src/main/runner.ts` / `src/main/index.ts` / `src/main/ipc/borrows.ts` / `src/main/ipc/register.ts` / `src/main/ipc/context.ts` / `src/main/ipc/tasks.ts` / `src/preload/index.ts`：
  - 全链路接线、审批事件推送 `borrows:approval-request` / `borrows:approval-closed` / `borrows:updated` / `borrows:deleted`，删父任务级联清理。

### 3. 渲染层 UI（`src/renderer/`，100% 令牌化）
- `src/renderer/src/ui/borrow-confirm-flow.ts`（新增纯 TS 状态机）+ `src/renderer/src/ui/BorrowConfirmBar.tsx`（新增）+ `src/renderer/src/polish/borrow-bar.css`（新增，挂入 `.floating-confirm-stack` 与 `main.tsx`）+ `src/renderer/src/App.tsx` 挂载。
- `src/renderer/src/components/SettingsView.tsx`：新增「单场脑内会议分身人数上限（1–10）」、「允许编外借调审批」开关与「单任务编外借调上限（0–10）」。
- `src/renderer/src/components/Markdown.tsx` & `src/renderer/src/components/task/TurnTimeline.tsx`：新增 `BorrowCard`（展示目标 Agent、只读/可改代码权限标签、理由与可折叠指令）。
- `src/renderer/src/components/task/CouncilPane.tsx`：仅对历史残留异源 `sourceAgentName` 展示「借用 XX」，自己分身不再显示冗余「借用」字样。

## 三、验证与验收门

1. 更新 `scripts/smoke-inner-council.mjs`（覆盖：`from`/`backend` 拒收、无 `availableAgentRuntimes` 暴露、1–N 自由分身、自定义 `maxCouncilMembers` 1–10 校验与 `parseSettingsPatch` 校验）。
2. 新增 `scripts/smoke-borrow.mjs`（覆盖：可借调名单过滤、`sharedWorkspace` 禁 `edit`、无 UI fail-closed 拒批、人工拒绝回灌、批准 `readonly` 执行与 `brw_1` 回灌、批准 `edit` 建隔离 worktree 并合入、批准并加为队员/顾问持久化与即时生效、父任务取消联动关闭审批、重启恢复与删单级联清理）。
3. 新增 `scripts/smoke-borrow-ui.mjs`（覆盖：`borrow-confirm-flow` 状态机、`BorrowConfirmBar` DOM 渲染只读/改代码双风险态、多条独立勾选与授权效力选择、Esc 拒绝全部、`SettingsView` 新增设置项、`BorrowCard` 渲染）。
4. 全量过门：`npm run typecheck`、`npm run build`、`npm run smoke:stage6`、`npm run smoke:prompts`、`npm run smoke:inner-council`、`npm run smoke:borrow`、`npm run smoke:borrow-ui`、`npm run smoke:consult`、`npm run smoke:consult-ui`、`npm run smoke:mcp-delegation`、`npm run smoke:delegate`、`npm run smoke:feedback-loop`、`npm run check:architecture`、`npm run check:design -- --check-baseline`。
