# 新版咨询（Consult）重构与 Agent 设计工作台全面升级方案

> 状态：设计定稿待确认（配套单文件可交互视觉原型：`docs/plan/consult-redesign-and-agents-studio-prototype.html`）  
> 目标：把被默认关闭的旧版「黑盒跨队长静默咨询」重构为**透明可见、倒计时默许确认、结果清晰落账、支持同任务多轮讨论**的 1v1 专项咨询功能；将可咨询关系显式落入 Agent 配置（与可驱使队员并列）；同步将 Agent 管理主页与 Agent 编辑/设计界面全面升级为宽屏工作台。

---

## 1. 问题诊断与产品定位

### 1.1 旧版咨询被禁用的根本原因
1. **无具体界面、入口失灵**：旧版通过 `AgentSessionRegistry.followUp()` 复用全局隐藏办公室单（`office:v2:<agentId>`），不带 `parentTaskId`。`TurnTimeline.tsx` 用 `matchChildForAction(childTasks, ...)` 永远匹配不到子单，导致卡片状态、`进入`、`分屏` 按钮全部缺席。
2. **不知情静默触发、无法打断**：领队回合末在后台悄悄拉起办公室会话，主任务看起来像“卡死”，既无触发前感知，也不能单独中止。
3. **咨询结果不清楚**：对方答复仅作为内部系统消息喂回领队（`consultReplyFeedback`），时间线 `ConsultCard` 只展示提问不展示答复，用户难以复核专员给了什么意见。
4. **无工作区绑定与跨项目串味**：旧 `onConsult` 调用未传 `workdir`，多个仓库共享同一个持久办公室会话，既串味又无法准确读当前仓库代码。

### 1.2 协作能力边界（与脑内会议 / 会议室 / 委派分工）

| 能力 | 定位 | 参会对象 | 上下文与隔离 | 典型场景 |
|---|---|---|---|---|
| **新版咨询（Consult）** | **1v1 小型专项讨论**：拉某位真同事聊设计细节、拿第二意见 | 当前 Agent 显式配置的 `consultants`（**保留目标真实人设、角色、模型与预设**） | 任务下挂只读子单（`shared-readonly`，绑定当前 `workdir`），**同任务可续聊多轮**，跨任务绝对隔离 | 局部设计细节推敲、定向请教专项顾问、让另一主力模型复核方案 |
| **脑内会议（Inner Council）** | 多视角临时评审团辩论 | 领队现场捏 1~4 个正交虚拟角色（只借模型，不借人设） | 独立只读子单，1~2 轮并发+交叉质询 | 高不确定性架构拍板、红队挑刺 |
| **委派子单（Delegate）** | 派活干具体改动 | 当前 Agent 的 `subordinates` | 隔离 worktree（或 `sharedWorkspace`），支持审核与合入 | 并行开发、批量修改、代码审查 |
| **会议室（Meeting）** | 用户主持的多方正式议事（后续另期重构） | 用户选定的多位团队成员 | 会议成员独立会话 | 需求评审、多角色立项 |

---

## 2. 核心功能设计

### 2.1 数据模型与配置契约

#### A. `Agent` 新增 `consultants` 字段
文件：`src/main/agents.ts`、`src/shared/contracts.ts`（`AgentInfo`）、`src/main/delegate.ts`（`AgentLike`）

```ts
export interface Agent {
  // ...既有字段
  /** 可驱使的队员（agent id 列表）——派发子任务、独立 worktree 干活 */
  subordinates?: string[]
  /** 可咨询的专员（agent id 列表）——小型专项讨论、共享只读查码给设计建议 */
  consultants?: string[]
}
```

- **规范化规则（`normalizeAgent` / `normalizeAgents`）**：
  - 去重、剔除自引用（`id === self`）、剔除系统内置 Agent（锻造师 / 分诊师 / Git 助手）与已删除 Agent ID；
  - **允许与 `subordinates` 重叠**：同一 Agent 既可以是开发队员，也可以在只需聊设计不改代码时作为只读专员被咨询；UI 清晰标注「同为队员 / 同为专员」；
  - **不再依赖 `isCaptainLike` 隐式推断**，任意非系统 Agent 均可被分配为可咨询对象；
  - **向后兼容**：历史 `agents.json` 中缺失 `consultants` 时默认空数组，不会在用户不知情的情况下自动赋予咨询权。

#### B. `AppSettings` 咨询策略与兼容
文件：`src/shared/types.ts`、`src/main/ipc-validation.ts`、`src/main/store.ts`、`src/renderer/src/components/SettingsView.tsx`

```ts
export type ConsultMode = 'off' | 'confirm' | 'auto'

export interface AppSettings {
  // ...既有字段
  /** 咨询触发模式：off=关闭；confirm=发起前弹倒计时确认条（默认，超时默许）；auto=透明直跑无需确认 */
  consultMode?: ConsultMode
  /** 倒计时确认条默认秒数（2–30，默认 5） */
  consultConfirmSeconds?: number
  /** 单任务允许发起咨询的次数上限（0–10，默认 3；0 = 禁用） */
  maxConsultsPerTask?: number
  /** @deprecated 旧开关，向后兼容归一化：仅当 consultMode 缺省时，false→'off'，true→'confirm' */
  consultEnabled?: boolean
}
```

- **默认值**：`consultMode: 'confirm'`、`consultConfirmSeconds: 5`、`maxConsultsPerTask: 3`。
- **老配置与既有 smoke 兼容**：提供统一解析函数 `resolveConsultMode(opts)`：
  - 若显式传入 `consultMode`，以 `consultMode` 为准；
  - 否则若显式传入 `consultEnabled === false`，折算为 `'off'`（保证既有 `smoke-team-evolution.mjs` 等断言 `consultEnabled: false` 隐藏咨询工具的测试 100% 保持通过）；
  - 否则若显式传入 `consultEnabled === true`，折算为 `'confirm'`（或对旧设置迁移时默认 `'confirm'`）；
  - 均缺省时默认 `'confirm'`。
- **前端 `SettingsView`**：在「委派预算」卡片中将旧复选框升级为：
  1. 咨询触发模式三段选择器：`关闭` / `倒计时确认（默认）` / `自动直跑`；
  2. 倒计时秒数（仅 `confirm` 模式启用，默认 5 秒）；
  3. 单任务咨询次数上限（默认 3 次）。

#### C. 咨询领域实体与任务元数据
新增共享模块：`src/shared/consult.ts`

```ts
export type ConsultStatus =
  | 'pending_confirm'
  | 'running'
  | 'done'
  | 'rejected'
  | 'cancelled'
  | 'failed'

export interface ConsultRoundRecord {
  round: number
  question: string
  reason?: string
  answer?: string
  status: 'pending_confirm' | 'running' | 'done' | 'rejected' | 'cancelled' | 'failed'
  error?: string
  startedAt: number
  endedAt?: number
}

export interface ConsultRecord {
  id: string
  parentTaskId: string
  familyId?: string
  sourceAgentId?: string
  sourceAgentName: string
  targetAgentId: string
  targetAgentName: string
  targetBackend: string
  targetModel?: string
  targetColor: string
  reason?: string
  status: ConsultStatus
  /** 对应挂在 parentTaskId 下的只读咨询子任务 ID（批准后创建） */
  childTaskId?: string
  rounds: ConsultRoundRecord[]
  createdAt: number
  updatedAt: number
  endedAt?: number
  error?: string
}

export interface TaskConsultMeta {
  consultId: string
  targetAgentId: string
  targetName: string
  reason?: string
}
```

- `Task`（`src/shared/types.ts`）新增可选字段 `consult?: TaskConsultMeta`（与 `Task.council` 同构，不暴露给公开建单白名单）。
- `ProtocolActionData` 扩展 `kind: 'consult'`：
  ```ts
  | {
      kind: 'consult'
      consultId?: string
      childTaskId?: string
      targetAgentId?: string
      to: string
      reason?: string
      prompt: string
      continueConsultId?: string
      round?: number
    }
  ```
- 持久化：由 `ConsultService`（`src/main/consult-service.ts`）落盘 `userData/consults.json`（上限 200 条，随主任务删除联动回收，重启时自动将残留 `pending_confirm` / `running` 恢复标记为 `cancelled`）。

---

### 2.2 咨询执行引擎与同任务多轮讨论

#### A. `ConsultService`（`src/main/consult-service.ts`）
替代旧 `index.ts` 中 `runner.attachConsult` 调用 `agentSessions.followUp` 的黑盒路径（`AgentSessionRegistry` 保留不动，继续服务 `Meeting` 与历史兼容）。

核心流程：
1. **权限与名单解析**：`runner.resolveHostContext` 读取当前 `me.consultants`（过滤仍存在且非系统的 Agent），生成 `consultPeers`；
2. **MCP 工具契约（`src/main/mcp-delegation-server.ts`）**：
   - 保持工具名 `agentdeck_consult_captain`（向下兼容已有提示词与 smoke 合同，工具描述更新为「向配置好的可咨询专员发起 1v1 专项讨论，只读查码获取设计建议，不派活改代码」）；
   - 参数：
     - `to: string`（动态 `enum` 为 `consultPeers` 名称列表）；
     - `prompt: string`（问题与上下文要点）；
     - `reason?: string`（一句话讨论议题，展示在确认条与卡片头部）；
     - `consultId?: string`（**同任务续聊**：传入本任务已有 `ConsultRecord.id` 时，复用对应只读子单继续追问讨论细节）；
     - `thinking?: ThinkingLevel`（可选思考强度覆盖）；
   - `agentdeck_context` 返回 `consultPeers`、剩余咨询次数 `remainingConsults` 及本任务已有可续聊咨询清单 `activeConsults`（含 `consultId` / `targetName` / `rounds` / `canContinue`）。
3. **只读子任务执行（`HostRoleKind = 'consult'`）**：
   - 新建子任务挂在 `parentTaskId` 下：`suppressIssue: true`、`workdir = parentTask.workdir`、`agentId = target.id`、`backend = target.backend`、`consult: { consultId, targetAgentId, targetName, reason }`；
   - **完整继承目标专员人设与引擎配置**：加载目标 Agent 的 `systemPrompt`、`role`、`model`、`presetId`、`thinking`、`thinkingProtocol`；
   - **严格只读沙盒**：`workspaceKind = 'shared-readonly'`（不建 worktree）；在 Host Framing 明确告知当前是「专项咨询讨论」角色——可只读查阅当前工作区源码并给出专业设计建议，严禁修改文件、严禁派单、严禁套娃咨询或阶段接力；MCP 仅开放 `agentdeck_context` 与只读工作区记忆（`agentdeck_memory_read/search`）；
   - **同任务多轮续聊**：当领队传入 `consultId` 且目标子单支持 `supportsResume` 且存在 `sessionId` 时，经 `runner.followUp(childTaskId, ...)` 在原会话线性追加一轮讨论，`ConsultRecord.rounds` 追加第 N 轮 Q&A；若后端不支持续聊，自动降级新开只读子单并附带前轮精简摘要。
4. **单次中止与主任务联动**：
   - 用户可在确认条点击「跳过」，或在运行中点击卡片/顶部芯片/分屏的「停止」按钮（调用 `consults:cancel`）；
   - 单次咨询被中止时，仅取消该只读子单，不杀死主任务——向领队回灌明确说明（`用户中止了本次咨询，请基于现有信息继续推进`）；
   - 主任务取消时，自动级联取消所有在途咨询确认与运行中咨询子单。

#### B. 倒计时默许确认机制（`ConsultConfirmBroker` + `ConsultConfirmBar`）
对标动态思考强度 `TriageBar`（`src/renderer/src/ui/TriageBar.tsx` + `triage-flow.ts`）的交互体验与状态机设计：

```
领队本回合调用 1~N 次咨询
        │
        ▼
ConsultConfirmBroker.requestBatch(parentTaskId, items, timeoutMs)
  ├─ consultMode === 'off' / 预算耗尽 ──▶ 拦截提示
  ├─ consultMode === 'auto' / 无窗口环境 ──▶ 直接全部批准
  └─ consultMode === 'confirm'
        │  ① 先创建 status='pending_confirm' 的 ConsultRecord + 推送 IPC consults:confirm-request
        │  ② 零偷跑：此时不启动任何子单、不消耗目标模型 token
        ▼
前端 ConsultConfirmBar（右上角悬浮，与 TriageBar 同族风格、避免重叠）
  ├─ 展示：发起领队 → 目标专员（支持批量多条独立勾选）+ 议题 + 问题摘要（可展开全文）
  ├─ 倒计时默认 5.0s + 底部平滑进度条
  ├─ 鼠标悬停 → 立即暂停倒计时（并通知主进程延长兜底超时，防误触发）
  ├─ 倒计时归零（未悬停） / 点「立即允许」 → resolve({ approvedIds, rejectedIds })
  └─ 点「全部跳过」 / 取消勾选某项 → 对应项标为 rejected，反馈给领队自行继续
```

- **主进程兜底安全网**：主进程保底超时设 `max(timeoutMs + 60_000, 90_000)`，悬停时前端发送 `consults:confirm-ping(batchId, paused: true)` 续期；若渲染进程异常断连/无窗口（如无头 smoke 测试），立即按默许策略放行，绝不永久挂死任务。
- **批量合并**：领队同回合同时向 2 位专员咨询时，合并在同一张确认条里以列表形式展示，每项自带复选框（默认全选），可只放行其中 1 位、跳过另 1 位，绝不连环弹窗刷屏。

---

### 2.3 咨询前端透明化 UI

1. **右上角悬浮确认条 `ConsultConfirmBar`**（`src/renderer/src/ui/ConsultConfirmBar.tsx` + `src/renderer/src/polish/consult-bar.css`）
   - 复用 `TriageBar` 的定位层级（若 `TriageBar` 同时激活则纵向堆叠不重叠）、玻璃边框、平滑进度条、悬停暂停提示；
   - 专属天青语义色（`--chat-proto-consult-accent` / `--type-meeting`），一眼与蓝紫色的思考分诊条区分。
2. **时间线升级版 `ConsultCard`**（`src/renderer/src/components/task/ConsultCard.tsx`）
   - 通过 `consultId` 直接订阅对应 `ConsultRecord`（兼容旧历史事件无 `consultId` 时回落静态展示）；
   - **头部**：专员头像（色标）+ 名称 + 后端/模型小标 + 议题原因 + 实时状态胶囊（`待确认` / `讨论中 00:18` / `已回复 · 2 轮` / `已跳过` / `已中止` / `失败`）+ 快捷按钮（`查看过程`、`分屏`、运行中显示 `停止`）；
   - **问答主体**：
     - 单轮：折叠「提问」摘要 + **直接内联 Markdown 渲染「专员答复」**（默认展示清晰摘要/限高可展开全文，一眼看清结论）；
     - 多轮（续聊）：按 `第 1 轮` / `第 2 轮` 分段展示 Q&A 讨论记录，最新一轮默认展开。
3. **右侧分屏 `ConsultPane` & 任务顶部协作芯片**
   - `SideDock`（`src/renderer/src/ui/SideDock.tsx`）新增 `kind: 'consult'` 面板 `ConsultPane`：顶部展示讨论双方、状态与「停止」按钮，内置双标签切换：
     - **讨论纪要（Q&A）**：完整 Markdown 呈现每一轮提问与专员答复；
     - **过程实况**：直接挂载 `WorkerPane`（绑定 `consult.childTaskId`），实时围观专员读文件、搜索代码、思考与工具调用全过程；
   - `TaskDetail` 顶部协作节点栏与运行檐：咨询进行中直接亮出 `正在咨询 <专员名> · 00:18` 活跃芯片，点击即开分屏或进入主舞台。

---

## 3. Agent 管理主页 + Agent 设计工作台全面 UI 升级

> 所有视觉布局、色彩层级、留白、徽章规范以 `docs/plan/consult-redesign-and-agents-studio-prototype.html` 为唯一视觉基准，全部色值引用 `src/renderer/src/tokens.css`，确保 `npm run check:design -- --check-baseline` 零新增违规。

### 3.1 Agent 管理主页（`AgentsView` 重构）
将当前 1235 行单体 `AgentsView.tsx` 拆分为职责清晰的子组件目录 `src/renderer/src/components/agents/`：

- **顶部分段导航 Tab**：
  - `团队编制`（执行 Agent，含数量角标）
  - `系统引擎`（锻造师 / 分诊师 / Git 助手，专属系统引擎说明卡）
  - `API 预设`（独立连接档案管理，带连通性测试与绑定 Agent 计数）
- **团队编制页增强**：
  - **精简指标概览条**：领队数 / 通用原型 / 专职分身 / 已配咨询关系 Agent 数；
  - **多维筛选栏**：搜索框（名称/角色/模型/后端）+ 快捷过滤胶囊（全部 / 领队 / 通用原型 / 派生分身 / 配置了咨询）+ 后端过滤；
  - **升级版分层 Agent 卡片**：
    1. 头部：42px 彩色头像 + 名称 + 角色副标题 + 锁定状态 + 快捷操作按钮（编辑进工作台 / 锻造改进 / 修订历史 / 导出 / 锁定 / 删除）；
    2. 统一引擎条：紧凑单行展示 `后端 · 模型 · 思考档位 · 预设`（告别碎片 badge 乱堆换行）；
    3. **协作关系双行展示区**：
       - `⚡ 可驱使`：展示带色点成员胶囊（最多显 4 个 + `+N`）；
       - `💬 可咨询`：展示带色点专员胶囊（天青语义高亮，一眼区分派活与咨询）；
    4. 底部健康栏：来源标注（通用原型 / 全局专职 / 工作区专属 / 只读共享）+ 审核通过率迷你进度条（含高退回提醒）。

### 3.2 全页「Agent 设计工作台（`AgentStudio`）」
点击任意 Agent 卡片或「＋ 新建 Agent」直接切入全页双栏设计工作台（替代原窄 `.dialog` 弹窗，顶部提供面包屑返回 `Agent / 编辑「Antigravity」`、未保存变更提示、取消与保存按钮）：

- **左侧结构化编辑区（4 大分组卡片）**：
  1. **身份与外观**：实时大头像、名称、定位头衔、精选主题色盘 + 自定义颜色、列表备注、锁定开关（派生分身）；
  2. **引擎与思考配置**：
     - 平台卡片式选择器（6 大后端图标/标签一目了然）；
     - API 预设下拉 + 注入支持提示；
     - 模型输入框 + 「↻ 拉取目录」 + 可点击模型胶囊列表；
     - **思考强度可视化分段条**（跟随默认 / 动态 / 关 / 低 / 中 / 高 / 超高 / 极致，附后端适配说明）；
     - 可折叠「高级引擎选项」：思考协议（自动 / 协议表 / 自定义档位校验）+ **只读共享工作区开关（`sharedWorkspace`）**（方便直接配置专职审码/咨询专员，零 worktree 开销）；
  3. **人设与系统提示词**：
     - 宽敞大编辑区（默认 14 行、支持展开全高、实时字数/行数统计、等宽/阅读字体切换）；
     - 标题栏一键联动右侧「✦ 锻造师 AI 打磨」与「修订历史对比」；
  4. **团队协作关系（核心新增）**：
     - 并列/双区块清晰配置：**「⚡ 可驱使的队员（`subordinates`）」** 与 **「💬 可咨询的专员（`consultants`）」**；
     - 每区自带实时搜索、已选成员置顶胶囊（可一键 × 移除）、候选卡片网格（头像 + 名称 + 角色 + 模型）；
     - 支持同一成员同时被勾选，并在候选卡上自动标注 `已为队员` / `已为专员` 轻量提示，明确“派活改代码 vs 只读聊设计”的职责边界；
- **右侧常驻预览与辅助栏（360px Sticky Rail）**：
  - **实时名片预览**：改名字、头像色、模型、关系时毫秒级同步所见即所得；
  - **双向协作拓扑微图**：直观列出「上游谁能驱使/咨询我」与「我能驱使谁 / 我能咨询谁」；
  - **内嵌 AI 辅助 Tabs**（把原先割裂的多个小弹窗收拢进统一工作台）：
    - `✦ 锻造师打磨`：输入改进反馈 → 字段级 old→new diff 逐项勾选 → 直接回填表单或保存；
    - `审核战绩`：查看通过率与近 3 条退回评语，支持一键填入改进反馈或「转为工作区避坑记忆」；
    - `修订历史`：浏览最多 5 版快照，一键对比并回滚。

---

## 4. IPC 与接口契约增量

| 通道 | 方向 | 说明 |
|---|---|---|
| `consults:list` | renderer → main | 按 `parentTaskId`（可选）列出 `ConsultRecord[]` |
| `consults:get` | renderer → main | 按 `consultId` 获取单条 `ConsultRecord` |
| `consults:cancel` | renderer → main | 中止进行中或待确认的单次咨询 |
| `consults:confirm-resolve` | renderer → main | 提交倒计时确认条决议 `{ batchId, approvedIds, rejectedIds }` |
| `consults:confirm-pause` | renderer → main | 通知主进程前端悬停暂停/恢复倒计时 `{ batchId, paused }` |
| `consults:updated` | main → renderer | 实时推送 `ConsultRecord` 状态与轮次变更 |
| `consults:deleted` | main → renderer | 推送删除清理通知 |
| `consults:confirm-request` | main → renderer | 推送待确认咨询批次 `PendingConsultBatch` |
| `consults:confirm-closed` | main → renderer | 主任务取消或兜底结束时关闭确认条 `{ batchId }` |

- `agents:save` / `agents:list` 自动透传并校验新字段 `consultants?: string[]`。
- `settings:save` 自动校验 `consultMode`、`consultConfirmSeconds`、`maxConsultsPerTask` 并兼容 `consultEnabled`。

---

## 5. 分阶段施工路线与验证门

### 阶段 1：数据模型 + 咨询后端引擎 + 倒计时确认 Broker + MCP/Runner 接入
- **范围**：
  - `src/shared/consult.ts`、`src/shared/types.ts`、`src/shared/contracts.ts`
  - `src/main/agents.ts`（`consultants` 规范化与保存）、`src/main/ipc-validation.ts`、`src/main/store.ts`
  - `src/main/consult-service.ts`（`ConsultService` + `ConsultConfirmBroker`）
  - `src/main/runner.ts`（`HostRoleKind = 'consult'`、`resolveHostContext` 读 `me.consultants`、接入新咨询回调与续聊）、`src/main/mcp-delegation-server.ts`（`consultId` 续聊参数 + `activeConsults` 上下文）
  - `src/main/prompts/host.ts`、`src/main/prompts/delegation.ts`
  - `src/main/index.ts`、`src/preload/index.ts`、`src/renderer/src/api.ts`
  - 新增专项冒烟 `scripts/smoke-consult.mjs`（覆盖：`consultants` 权限隔离、倒计时确认放行/跳过/悬停续期、只读子单绑定 `workdir`、同任务续聊多轮、单次中止不杀主任务、旧 `consultEnabled: false` 兼容）。
- **验证门**：`npm run typecheck` + `npm run build` + `npm run smoke:stage6` + `npm run smoke:prompts` + `npm run smoke:consult` + `npm run smoke:team-evolution` + `npm run smoke:meeting-office`。

### 阶段 2：咨询全套前端透明界面
- **范围**：
  - `src/renderer/src/ui/consult-confirm-flow.ts` + `src/renderer/src/ui/ConsultConfirmBar.tsx` + `src/renderer/src/polish/consult-bar.css`（接入 `interaction-center.ts` 与 `App.tsx`）
  - `src/renderer/src/components/task/ConsultCard.tsx`（多轮问答卡 + 内联 Markdown 答复 + 进入/分屏/停止）
  - `src/renderer/src/components/task/ConsultPane.tsx` + `src/renderer/src/ui/SideDock.tsx`（`kind: 'consult'`：纪要/过程实况双视图）
  - `src/renderer/src/components/TaskDetail.tsx` & `TurnTimeline.tsx`（顶部活跃咨询芯片、时间线卡片绑定 `ConsultRecord`）
  - `src/renderer/src/components/SettingsView.tsx`（三档咨询模式 + 秒数 + 次数上限）
  - 严格对齐视觉原型 `docs/plan/consult-redesign-and-agents-studio-prototype.html`。
- **验证门**：`npm run typecheck` + `npm run build` + `npm run check:design -- --check-baseline` + `npm run check:architecture` + `npm run smoke:stage6`。

### 阶段 3：Agent 管理主页 + Agent 设计工作台全面 UI 升级
- **范围**：
  - 拆分重构 `src/renderer/src/components/AgentsView.tsx` 与 `src/renderer/src/components/agents/*`（`AgentListPanel`、`AgentCard`、`AgentStudio`、`RelationPicker`、`AgentTopologyRail`、`ForgeAssistRail`、`DraftWizardModal`、`PresetsPanel`）
  - 升级 `src/renderer/src/polish/team.css`（新增 `agent-studio.css` 并在 `main.tsx` 注册），零硬编码色值，亮/暗主题双调校
  - 完整暴露 `consultants` 分配、`sharedWorkspace` 开关、全页提示词大编辑区与内嵌锻造师/历史回滚。
- **验证门**：`npm run typecheck` + `npm run build` + `npm run check:design -- --check-baseline` + `npm run check:architecture` + `npm run smoke:stage6`。

### 阶段 4：全量回归与文档收口
- 跑 `npm run smoke:all`（含全量冒烟 + 提示词 + 团队自进化 + 会议兼容），同步更新 `docs/API.md`、`docs/ARCHITECTURE.md`、`docs/PROMPTS.md`。
