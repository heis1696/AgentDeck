# 统一家族 ID（`familyId`）+ 阶段接力显式收官 + 家族临时备注库

> 实施方案。确认于 2026-12-13。

## 1. 背景与目标

解决多阶段长任务施工中的两大核心体验断点，并借机统一看板同源、执行拓扑与回收归属的底层身份模型：

1. **统一家族 ID（`familyId`）**
   - 定义：`familyId` = 创始顶层任务的根 `issueId`（历史数据零成本惰性回溯：沿 `parentTaskId` → `continuesFrom` 向上追溯到顶层创始任务，取 `familyId ?? issueId ?? 'iss_' + origin.id`）。
   - 继承规则：阶段接力（`continuesFrom`）、跨队长转接（`transfer`）、1~3 层委派子单（`parentTaskId`）、脑内会议成员（`council`）、只读调查子单、关联团队会议全部归属同一 `familyId`。
   - 横向分叉（`Fork`）创建独立新 Issue，拥有新的 `familyId`；弹窗提供勾选框「附带原 Issue 的临时备注」（默认不勾选），勾选后按快照拷贝到新家族，此后独立演进互不污染。
   - 物理回收：随家族内全部关联 Task/Issue 被手动删除（`tasks:delete`）或 30 天自动清理（`retention.ts`）清空后，连带物理销毁该 `familyId` 的备注库文件。

2. **阶段接力显式收官闭环**
   - **跨棒总盘子保真**：接力后继首条消息自动附带「原始总任务坐标」（第 1 棒标题与原文摘录 + 当前处于接力链第 K 棒），防多次传话丢失全貌；`CONTINUE_BLOCK` / `MCP_CONTINUE_BLOCK` 要求简报携带全局阶段进度（如 `阶段 3/4` 或最终阶段及剩余概览）。
   - **结构化显式收官信号**：
     - 仅对接力后继棒（`canHandoff && Boolean(task.continuesFrom)`，对普通单次任务零噪音）暴露 MCP 工具 `agentdeck_conclude_relay({ status: 'all_done' | 'paused' | 'blocked', summary, completedPhases?, remainingPhases? })`；Prompt 模式对称支持 `<relay-conclusion status="...">...</relay-conclusion>`（独立模块 `src/main/relay-conclusion.ts`，不改动混合行尾的 `delegate.ts`）。
     - 若同回合调用了 `agentdeck_handoff_phase` / 输出 `<continue>`，以继续接力为准，忽略冲突收官信号；若未接力且提交了收官信号，则落盘至 `Task.relayConclusion` 并写入结构化协议动作事件。
     - 若后继棒既未接力也未提交收官信号，系统不自动盲烧 LLM 轮次，而是由 UI 显性提示「未声明整单是否完工」，提供一键「核对剩余阶段并收尾」按钮（发 `RELAY_CHECK_REMAINING_CUE` 追问）。
   - **UI 对称呈现**：`TaskDetail` 顶栏显示接力进度胶囊（如 `第 3/3 棒`）；链尾已完成任务底部呈现对称收官卡（绿 `全部施工完成` + 一键「标记 Issue 完成」；琥珀 `施工暂止` + 一键「接力下一阶段」；中性警示 `未声明是否完工` + 一键「核对剩余阶段并收尾」）。

3. **家族临时备注库（Family Notes）**
   - 存储位置：`userData/family-notes/<safeFamilyId>.json`（原子写 + 串行写锁，单家族上限 30 条，单条 ≤ 500 字，总注入上限 4000 字，附递增 `version`）。
   - 元信息：每条自动记录 `id`、`content`、`authorType`（`user | leader | worker`）、`authorName`、`authorAgentId`、`sourceTaskId`、`sourceIssueId`、`stageLabel`、`createdAt`、`updatedAt`、`updatedBy`、`locked`。
   - **权限矩阵（服务端强校验）**：
     - **用户本人（UI/IPC）**：完整增/改/删 + 锁定/解锁；用户亲手创建的条目默认 `locked: true`（受保护，队长默认不可删改，用户可在 UI 点锁解锁）。
     - **家族顶层负责人**（`!task.parentTaskId && !task.council && !isOfficeTask(task)`，涵盖首棒队长、接力后继队长、跨队长转接后新队长及顶层单兵）：可 `add`、`update`、`delete`（仅限非 `locked` 条目；改删用户锁定条目返回明确错误码 `locked`）。
     - **委派子单（队员 / 分身 / 子领队 / 只读调查）**（`Boolean(task.parentTaskId)`）：仅暴露 `agentdeck_family_note_add`（纯追加写入，不可改删）。
     - **脑内会议参会者（`council`）与办公室会话（`office`）**：严格只读，首条消息自动注入当前家族备注作为研判边界，不暴露任何写工具。
   - **注入与热更新（保护 Prompt Cache）**：
     - 首条用户消息末尾自动注入当前家族备注（为空时不注入，零开销），记录初始 `familyNoteVersion`。
     - 活跃会话续聊（`followUp`）或委派/脑内会议回灌（`sendTurn`）时，若 `snapshot.version > lastInjectedVersion`，自动在用户消息层附极简增量同步块 `【家族临时备注已更新】`，绝不修改 `systemPrompt`。

---

## 2. 分阶段执行计划

### 阶段 1：底座与后端全链路 + 专项冒烟
- **契约先行（领队完成）**：`src/shared/family.ts`、`src/shared/types.ts`、`src/shared/contracts.ts`。
- **子单 A（家族底座 & 存储 & IPC & Preload）**：
  - `src/main/family-notes.ts`、`src/main/store.ts`、`src/main/task-service.ts`、`src/main/transfer.ts`、`src/main/inner-council.ts`、`src/main/issue-store.ts`、`src/main/retention.ts`、`src/main/ipc-validation.ts`、`src/main/ipc/family-notes.ts`、`src/main/ipc/context.ts`、`src/main/ipc/register.ts`、`src/main/ipc/issues.ts`、`src/main/ipc/tasks.ts`、`src/main/index.ts`、`src/preload/index.ts`、`src/renderer/src/api.ts`。
- **子单 B（接力收官协议 & 家族备注注入 & MCP & Runner）**：
  - `src/main/relay-conclusion.ts`、`src/main/prompts/handoff.ts`、`src/main/prompts/host.ts`、`src/main/prompts/index.ts`、`src/main/mcp-delegation-server.ts`、`src/main/runner.ts`。
- **阶段 1 收尾粘合与验收**：
  - 领队合入两单，补接 `index.ts` / `sidecar-runtime.ts` 的 `runner.attachFamilyNotes(...)` 粘合线；
  - 新增 `scripts/smoke-family-relay.mjs` 并验证全链路；
  - 过关：`npm run typecheck`、`npm run build`、`npm run smoke:stage6`、`npm run smoke:prompts`、`npm run smoke:continue`、`npm run smoke:flow`、`node scripts/smoke-family-relay.mjs`。

### 阶段 2：视觉原型 + 前端 UI 集成 + 审查与全量验证
- 先制作单文件 HTML 视觉原型（严格遵守「美术派单须知」），具象化：
  1. `TaskDetail` 顶栏接力进度胶囊 + 链尾三态收官卡（绿/琥珀/中性警示）；
  2. `TaskDetail` 家族备注抽屉/面板（含来源角色徽章、时间、来源 Issue、锁定/解锁、快速新增、内联编辑、删除）；
  3. `ForkIssueModal` 附带原家族备注勾选项；
  4. `BoardView` 与 `TaskDetail` 统一改用 `resolveFamilyId` / `collectFamilyTaskIds` 驱动同源高亮与拓扑同步。
- 派发队员按视觉原型精准实现 + 补 CSS 令牌合规样式；
- 派 `审码判官` 做全量只读代码审查并修复问题；
- 过齐全部验证门：`npm run typecheck`、`npm run build`、`npm run smoke:stage6`、`npm run smoke:prompts`、`npm run check:design -- --check-baseline`、`npm run check:architecture`、专项冒烟。
