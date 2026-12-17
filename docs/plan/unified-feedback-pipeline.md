# 统一回灌管线（Unified Feedback Pipeline）重构设计方案

> **状态**：设计已与 Astra大人 两轮对齐拍板（`consultId: cns_mxp7c0tg_49e2e2`）
> **目标**：把派单（`delegate`）、脑内会议（`council`）、1v1 专项咨询（`consult`）、只读调查（`investigate`）四条同 Run 回灌通道收敛到「单 Run 闭环调度器 + 统一回灌管线 + 四类业务适配器」，彻底根治长文硬截断复发、单向流水线孤儿单、审核裁决漏同步、取消后复活与等待策略分裂。

---

## 1. 背景与根因

当前 AgentDeck 的 `IssuePipeline`（`src/main/pipeline/issue-pipeline.ts`）只管理单个 Task 生命周期，不存在统一的「回灌管理类 / 回灌管线」。四条同 Run 回灌通道各自为政，导致派单通道上已经填平的工程坑在后建通道中反复重演：

1. **长上下文截断退化**：
   - `delegate.ts`（`L778-864, L1551-1625`）已演进为「≤2000 码点内联 + 超界不硬切而是 `.agentdeck-reports/<id>.md` + Issue 评论双落 + `agentdeck_read_report` 按需分页 + 可选 `summary` 总结轮」。
   - `consult-service.ts`（`L116-131`）退回暴力 `slice(0, 8000) + '…（已截断）'`，存储硬切 24000 字，无副本、无 `read_report` 入口、无批次总预算。
   - `inner-council.ts`（`L89-102`）退回每人每轮 `slice(0, 3500) + '…（已截断）'`，单人截断无全文入口，但 4 人 × 2 轮最高可一次性灌入 28,000 字撑爆父窗口。
   - `runner.ts#completeInvestigates`（`L2506-2513, L2561-2568`）及时返回无上限、迟到补送又硬切 12,000 字且无 `read_report` 入口，多单调查还走 `for...await` 串行等待。
2. **主链单向流水线导致孤儿任务**：
   - `runner.ts:2235-2357` 写死 `runDelegationLoop → council loop → completeInvestigates(仅1次) → completeConsults → finalizeDone`。
   - 领队先 `investigate` 再 `dispatch_worker`/`convene_council`，或 `solo` 先 `consult` 再 `convene_council`，或 Prompt 模式领队先 `<consult>` 再 `<delegate>`，工具返回 `accepted: true` 并已建单，但主任务直接 `finalizeDone`。
3. **高危正确性漏洞**：
   - `delegate.ts:1409-1422` 在 `resolvePendingCouncils`/`resolvePendingConsults` 返回后未调 `drainMcpRoundActions()` 更新 `reviewVerdicts`，在会议/咨询回灌回合提交的 `submit_review(fail)` 废弃单仍会被集成段误合并；且两处无 `try/catch`，`sendTurn` 失败穿透跳过前序 Git 集成。
   - `runner.ts:4542` 取消父任务时未联动取消 `innerCouncil`；若在召集当回合取消且已有 ≥2 成员完成第 1 轮，`inner-council.ts:664-755` 会继续发起第 2 轮 `followUpTask`。
   - `ipc/tasks.ts:238` / `index.ts:1258` 删除业务记录后，异步回调继续 `upsert` 旧对象可能将已删除记录复活。
   - `mcp-delegation-server.ts:1784-1799` 的 `rebindOrRegisterRun` 漏清 `existing.activeReports`；`submitReview`（`L1082`）含 `await`，期间可能发生 rebind。
4. **隐藏约束与等待/投递分裂**：
   - `agentdeck_read_report` 当前仅向带下属的领队暴露（`mcp-delegation-server.ts:370, 438`），`solo` 与会议宿主不可见。
   - `setActiveReports` 整表覆盖（`L1840`），非派单回灌会擦掉仍在审核窗口内的派单。
   - 调查（`child-spawner.ts:572`）与派单（`delegate.ts:2297`）双写 `roundsUsed` 会互相覆盖。
   - `startIsolatedTurn`（`runner.ts:2859`）调用 `prepareMcpEndpoint(..., 'new')` 重新 `registerRun`，同 Run 断链恢复会丢掉报告表与待处理动作。
   - `inner-council.ts` 与 `consult-service.ts` 自写 `Date.now()` + 10 分钟硬超时且不感知 `hasPendingRetry`（429 自动重试被误判失败）。
   - `runner.ts:3896` 外层 `SESSION_DEAD_RE` catch 覆盖了 `completeTurn`，内部回灌断链存在误重跑原始用户追问的风险；`sendTurn` 自身不做安全单次断链恢复。
   - `turnModel.ts:27` 的 `FEEDBACK_TURN_RE` 漏匹配提前失败回灌（`delegate.ts:1785`）与调查未完成回灌（`runner.ts:2520-2521`）；`host.ts:421-425` 的 `buildFamilyNotesDeltaBlock` 缺少 4,000 字上限。

---

## 2. 目标架构与模块边界

沿用 `docs/plan/runner-decomposition.md` 窄端口原则，在 `src/main/execution/` 新增 **4 个高内聚纯 Node 模块**，依赖方向严格单向：`runner → coordinator / pipeline → store / budget / 注入端口`，严禁 `execution/*` 反向运行时 import `runner.ts` / `delegate.ts` / 具体 Service。

```text
src/main/
├── runner.ts                        装配、RunClaim 归属、会话投递、RunFeedbackState 生命周期
├── delegate.ts                      派单状态对象（pendingChildren/reviewVerdicts/Git 集成）+ 兼容导出
├── consult-service.ts               咨询确认 Broker、执行、历史（复用 child-wait）
├── inner-council.ts                 成员编排、交叉质询、历史（复用 child-wait）
└── execution/
    ├── feedback-store.ts            FeedbackReport/Notice 类型、Run 级 Registry、全文外置端口
    ├── feedback-budget.ts           纯函数：差异化内联、三步预算分配、前400+后200预览、最终长度复核
    ├── feedback-pipeline.ts         组装、转义、锚点/备注封装、结构化边界事件、投递与送达确认
    ├── turn-coordinator.ts          单 Run 闭环调度、TurnActionInbox、优先级仲裁、全局预算单写、退出裁决
    └── child-wait.ts                既有统一等待原语（四通道共享）
```

### 核心不变量（终态验收标准）
1. **每一个 `accepted` 动作都有可追踪的终局处置**（杜绝孤儿单与静默丢单）。
2. **每一次回灌都可无损追溯完整原文**（杜绝硬切丢内容）。
3. **每一个 Run 只拥有一次最终业务收尾**（杜绝重复/过早/跳过 Git 集成）。

---

## 3. 关键设计契约

### 3.1 Run 级状态所有权（`RunFeedbackState`）
- 由 `TaskRunner` 按 `RunClaim` 持有：
  ```ts
  interface RunFeedbackState {
    registry: FeedbackRegistry
    actions: TurnActionInbox
    budget: RunFeedbackBudget
    controller: AbortController
    phase: 'active' | 'closing' | 'closed'
  }
  ```
- `McpDelegationServer` 只负责 HTTP/JSON-RPC、Bearer Token、静态工具定义，通过 `binding` 穿透读写当前 Run 的 `RunFeedbackState`。
- **5 个生命周期节点**：
  1. `claimRun` 成功之后、`registerRun` 之前创建；
  2. 同 Run 断链恢复（`startIsolatedTurn`）允许换 Token/物理会话，继续绑定同一 `RunFeedbackState`；
  3. 新 Run 续聊（`followUp` / `rebindOrRegisterRun`）永远新建独立 `RunFeedbackState`；
  4. 结束时先将 `phase` 置为 `'closing'` 关闭新增动作入口，再收编已受理工作、落未送达记录并执行一次 Git 集成，最后释放（`startIsolatedTurn` 的 `onFlowEnd` 不释放整个 Run 状态）；
  5. 清理使用 compare-and-delete（比对 claim 或状态对象引用），防止旧 Run `finally` 误删新 Run。
- 含 `await` 的 MCP 工具（如 `submitReview`）捕获调用前的 `binding` / `runId` / `turnEpoch`，异步返回后复核归属再写回。
- 保留 `registerRun`、`drainTurnActions` 等既有公开兼容入口（`scripts/smoke-family-relay.mjs:344` 直连）。

### 3.2 统一长文外置、预算与 `agentdeck_read_report`
- **全文外置落盘**：在 `clampForStore` / `clampForFeedback` 之前捕获原始全文，复用 `git.ts#writeReportCopy` 落盘 `.agentdeck-reports/<realTaskId>[__tN].md`（天然兼容按 Task ID 判活的删除与启动 GC）；非 Git / 不可写 / 共享只读工作区降级落盘至 `userData` 托管报告目录，不写用户只读仓库。
- **预算与预览（码点口径，转义与模板拼装后最终复核）**：
  - 整批硬顶：单批报告正文 ≤ **8,000 码点**；单批平台附加注入总量（含标题、指引、拒单、状态锚点、家族备注增量 ≤ 4,000 字）≤ **12,000 码点**；若连最小元信息都放不下则拆批顺序投递。
  - 差异化单条内联界（`inlineMax`）：
    - `delegate`：2,000 码点（超界保持既有不切片契约：git 摘录 + 全文入口 + 可选 `summary` 轮）；
    - `consult`：4,000 码点（超界给 600 码点预览：前 400 + 后 200，标注「节选，非全文」+ 全文入口）；
    - `investigate`：3,500 码点（同上，及时与迟到口径一致）；
    - `council`（单人单轮）：2,000 码点（同上；2 轮优先展第 2 轮，保留第 1 轮入口）。
  - 三步分配：① 预留全部条目元信息/入口与必需协议块 → ② 公平分配纯文字预览额度 → ③ 剩余额度按覆盖最大化将符合条件的预览升级为全文。
- **`agentdeck_read_report` 泛化（可选 `reportId`）**：
  - schema 声明 `seq` 与 `reportId` 均为可选，运行时严格要求恰好提供其一：
    - 派单继续用 `seq: 1, 2, ...`（保护 `smoke-inner-council.mjs:285` 与既有派单契约）；
    - 非派单使用清晰短别名：`cns_1_r2`（第 1 个咨询第 2 轮）、`ccl_1_m2_r2`（第 1 场脑内会议第 2 成员第 2 轮）、`inv_1`（第 1 份调查）；`reportId` 仅为 Run 内索引键，绝不拼入文件路径；
  - 向所有具备回灌能力的 `leader` / `solo` / 会议发言宿主静态暴露 `agentdeck_read_report`（会话内逐字节稳定）；
  - `submit_review` 仍仅接受 `seq` 且校验 `kind === 'delegate'` + 当前审核窗口 + 子 Run 身份；已即时合入的版本拒绝再翻转为 `fail`。

### 3.3 外层闭环调度与动作优先级
- `P0` 取消 / 换 Run / 失归属立刻止损
- `P1` 每轮先采集 `review` 与 `round` note（同步 `reviewVerdicts`）
- `P2` 收编所有已受理工作（含 `dispatch` / `followup` 异步建单与已召集 `council`）
- `P3` `ask_user` 受理期互斥（有待执行工作拒提问，已提问拒新增异步动作；历史混合态先登记未送达回执再停靠）
- `P4` 提前失败 / 拒单 / 已就绪报告优先投递
- `P5` 咨询 / 调查（批次并发 + 批次级挂起租约）/ 脑内会议等待
- `P6` `handoff` / `concludeRelay` / 唯一一次 Git 集成与 `finalizeDone`
- **预算单写**：拆分 `delegateRounds`、`investigationCount`、`consultRounds`、`councilCount` 与全局 `feedbackTurns` 保险上限，统一单点写入 `Task.roundsUsed`。

### 3.4 统一等待、取消与防复活
- 统一终局判据：`status === 'done' || status === 'cancelled' || (status === 'failed' && !hasPendingRetry(id))`。
- `InnerCouncilService` 与 `ConsultService` 接入 `waitForChildTasks`（生产默认 `waitTotalCapMs()` = 4h，保留测试 `roundTimeoutMs` 覆写）。
- 统一 `cancelFeedbackForRun(taskId, runId)`：`Promise.allSettled` 并行取消咨询确认与子单、脑内会议（含第 1/2 轮成员）、调查子单、异步建单与自动重试退避中的子单，记录具体异常不静默吞掉。
- 删除防复活：`deleteForTasks` 同步标记 ID 已删并触发取消，所有异步 `upsert` / `saveAndEmit` 校验存在性与运行身份。

### 3.5 `sendTurn` 单次断链恢复 & `TurnTimeline` 结构化切分
- 收窄 `runner.ts:3896` 外层 `SESSION_DEAD_RE` catch，避免内部回灌断链重跑原始用户追问。
- 在单次逻辑投递内支持最多 1 次安全自动恢复（仅当 claim 有效、支持 resume、有 `resumeSessionId`、且在 `abandonTurn` 前捕获的事件证据表明未产生工具副作用或有效输出），复用原内容与 `feedbackId`，不重复切回合。
- 回灌状态事件附带结构化标记：
  ```ts
  { kind: 'status', text: '...', data: { type: 'agentdeck.feedback', feedbackId, channel, boundary: 'turn-start' } }
  ```
- `turnModel.ts` 优先识别 `isFeedbackBoundaryEvent(event)`，历史日志回落 `FEEDBACK_TURN_RE`（补入 `已先行回灌领队` / `调查尚未完成` / `调查未产出结果`），零迁移成本。

---

## 4. 三批实施与验证计划

### Batch 1：高危正确性止血（阶段 1/3）
- **改动范围**：
  1. `src/main/delegate.ts`：`resolvePendingCouncils` / `resolvePendingConsults` 补 `try/catch`（失败退出循环不跳过 Git 集成）+ 返回后与集成前同步 `drainMcpRoundActions()` 到 `reviewVerdicts`；发射结构化回灌边界事件；
  2. `src/main/runner.ts`：`submitReview` 拦截对已合入子单改判 `fail`；新增 `cancelFeedbackForRun` 联动取消 `innerCouncil` + `consultService`；传入 `isStillActive` 给 `consultService.executeBatch`；发射结构化回灌边界事件；
  3. `src/main/inner-council.ts`：接入 `waitForChildTasks` + `hasPendingRetry` 感知；新增 `cancelForParent`；第 2 轮启动前强校验父状态/取消/删除；新增删除防复活守卫；
  4. `src/main/consult-service.ts`：接入 `waitForChildTasks` + `hasPendingRetry` 感知；支持 `isStillActive` 确认后复检；新增删除防复活守卫；
  5. `src/main/index.ts`：向 `InnerCouncilService` 与 `ConsultService` 注入 `hasPendingRetry`；
  6. `src/main/mcp-delegation-server.ts`：`rebindOrRegisterRun` 清空 `activeReports`；`submitReview` 捕获 `runId` 防 `await` 期间重绑串写；
  7. `src/shared/types.ts` & `src/renderer/src/hooks/turnModel.ts`：新增 `FEEDBACK_BOUNDARY_EVENT_TYPE` / `isFeedbackBoundaryEvent`，兼容并补全 `FEEDBACK_TURN_RE` 与 `SYS_NOTE_RE`。
- **验收门**：`typecheck`、`build`、`smoke:stage6`、`smoke:delegate`、`smoke:auto-merge`、`smoke:mcp-delegation`、`smoke:consult`、`smoke:inner-council`、`smoke:retry`、`smoke:turn-model`。

### Batch 2：统一载体与防截断管线（阶段 2/3）
- **改动范围**：
  1. 新建 `src/main/execution/feedback-store.ts`、`feedback-budget.ts`、`feedback-pipeline.ts`；
  2. `TaskRunner` 引入 Run 级 `RunFeedbackState` 并与 `McpDelegationServer` 解耦；
  3. 泛化 `agentdeck_read_report`（支持 `seq` / `reportId` 二选一，向 `leader` / `solo` / 会议发言宿主静态暴露）；
  4. 四类回灌全部接入无损副本（Task ID + `__tN` + `userData` 只读兜底）、差异化 `inlineMax`、8k/12k 硬预算、600 码点前后预览、家族备注增量 4,000 字上限、统一 `buildTurnAnchor`；
  5. 新增专项回归：首轮咨询 >8,000 字无损落盘 + 预览回灌 + `agentdeck_read_report({ reportId })` 完整翻阅 + 追问续聊多轮版本隔离。
- **验收门**：`typecheck`、`build`、`smoke:stage6`、`smoke:delegate-followup`、`smoke:delegate-reject`、`smoke:meeting-investigate`、`smoke:prompts`、`smoke:family-relay`、`smoke:consult-ui`、`smoke:sidecar`、`smoke:worktrees` + 新增长文咨询/会议/调查回归。

### Batch 3：外层闭环调度与断链恢复（阶段 3/3）
- **改动范围**：
  1. 新建 `src/main/execution/turn-coordinator.ts` 并将 `delegate.ts` 派单循环拆为 Run 级状态对象（保留 `runDelegationLoop` 兼容门面）；
  2. 重构 `completeTurn` 为统一动作闭环（彻底消灭先调查/先咨询后再派单/开会变孤儿单）；实现 `ask_user` 受理互斥；
  3. 多单只读调查改为批次并发 + 批次级等待租约；统一 `roundsUsed` 单写与 `feedbackTurns` 全局保险上限；
  4. 收窄 `followUp` 外层 `SESSION_DEAD_RE` catch，在 `sendTurn` 实现带事件证据检查的单次 `startIsolatedTurn` 自动恢复；
  5. 新增 `scripts/smoke-feedback-loop.mjs` 锁定跨通道连续调用、混合 `fail` 审核、同 Run 断链恢复、跨 Run 隔离、预算压测、取消防复活、迟到补送去重。
- **验收门**：`typecheck`、`build`、`smoke:stage6`、`smoke:dispatch-ack`、`smoke:delegate-mutation`、`smoke:concurrency-suspend`、`smoke:lifecycle`、`smoke:resume`、`smoke:turn-identity`、`smoke:meeting-lifecycle`、`smoke:meeting-termination`、`smoke:feedback-loop`、`check:architecture`、`smoke:all`。

---

## 5. 工作区与兼容红线

- **严禁触碰既有 WIP**：主工作区当前存在 `pi` / `workbuddy` / `chat-studio` 未提交改动，各批施工严禁修改/回退无关文件，也不执行整仓 `git add -A` 提交。
- **行尾与编码保护**：`src/main/runner.ts` 与 `src/main/delegate.ts` 为 CRLF，其余新旧目标文件为 LF；改完后须核对 `git diff --numstat` 与 `git diff --numstat -w --ignore-cr-at-eol`。
- **smoke 测试面不是死代码**：保持 `runDelegationLoop`、`registerRun`、`drainTurnActions`、`REPORT_PROMPT_HEADER`、`EARLY_FAILURE_PROMPT_HEADER`、报告标题行 `### 队员 X 的结果（done，单号 #n）` 及 `smoke-prompts` 断言 100% 兼容。
