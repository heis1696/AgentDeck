# 工作区避坑记忆（Workspace Memory）与团队自进化规划

> 文档日期：2026-11-30
> 状态：第一批（工作区记忆 + 同队员并行派单）、第二批（队长自主建队 + 评价调优 + 旧咨询开关）与第三批（脑内会议 / Inner Council）均已完工。

---

## 1. 背景与现状盘点

### 1.1 `.agentdeck` 现有体系的局限
目前代码库中与 `.agentdeck` 相关的目录有两类：
1. **全局共享目录 `~/.agentdeck/`**（由 `settings.sharedDir` 可配，默认 `path.join(home, '.agentdeck')`）：
   - 存放跨项目静态用户资产：`skills/`、`mcp/`、`hooks/`、`sources/` 与 `dsh-sessions/`。
   - **现状痛点**：它仅作为离线资产库与 CLI 配置同步中转站，Task 执行期间 Agent **不会动态读写它**。
2. **目标仓库内运行态目录 `.agentdeck-*`**（见 `src/main/git.ts` `SYSTEM_SIDECAR_DIRS`）：
   - `.agentdeck-worktrees/`（隔离工作树）与 `.agentdeck-reports/`（超长报告全文副本），均写入 `.git/info/exclude`，属于纯临时执行期脚手架，任务删除即清理。
   - **现状痛点**：平台没有面向工作区的跨任务长期记忆层。每次开新任务，领队和队员都重新摸索；各 CLI 后端（Claude / Codex / ZCode / AGY）自带记忆彼此割裂，且平台不可见、不可管。

### 1.2 核心使用前提（决定设计边界）
1. **只有我个人使用 AgentDeck，目标仓库存在其他协同开发者**：
   - 不能往公共仓库提交 `.agentdeck/` 目录或私改团队公共 `AGENTS.md` / `CLAUDE.md`；
   - 同事会持续向仓库推代码，本机经 `git pull` / rebase 同步后，外部改动**不经过 AgentDeck**——纯文本记忆如果缺少版本校验，极易腐烂并反向误导队长。
2. **目标极聚焦：让 Agent 在工作区干活时少踩重复坑**：
   - 不与 **CodeGraph**（机读代码结构/调用链）和 `git log` 抢活：代码「现在是什么（What）」永远以源码与 CodeGraph 为准，**严禁抄录函数签名/目录树/流水账进记忆**。
   - 记忆只沉淀**代码与 Git 读不出来的隐性知识**：踩坑与反模式、历史约束与设计红线、个人验收偏好、跨后端共享的局部关注点。

### 1.3 四层信息源分权
| 层级 | 载体 | 回答的问题 | 维护方式 |
| :--- | :--- | :--- | :--- |
| ① 当前代码事实 | 源码 / `rg` / CodeGraph | 现在是什么（What）、谁调用谁 | 代码即事实，机算实时检索 |
| ② 客观历史 | `git log` / AgentDeck Tasks·Issues·Meetings | 最近改过什么、讨论过什么 | 自动落盘，按需查阅 |
| ③ 团队显性规约 | 仓库 `AGENTS.md` / `docs/` | 团队共同遵守的约定 | 随 Git 版本演进 |
| ④ 个人工作区记忆 | `~/.agentdeck/memories/<workspace>/` | **为什么别这样改、踩过什么坑、个人规矩** | AgentDeck MCP 托管 + 双锚点鲜度自愈 |

---

## 2. 第一批：工作区避坑记忆 + 同队员并行派多单（本轮施工）

### 2.1 存储布局与工作区归一
- **位置**：`<sharedDir>/memories/<slug>-<hash8>/memories.json`（默认 `~/.agentdeck/memories/...`，对目标仓库零污染）。
- **工作区键归一**：
  - 经 `worktreeAvailability(workdir)` 解析主仓库根 `repoDir`（非 Git 仓库退回 `path.resolve(workdir)`），再通过 `sharedPathKey()` 规范化并取 `sha256` 前 8 位。
  - **效果**：主仓库、`.agentdeck-worktrees/<task>` 隔离工作树、队长办公室会话自动共享同一份工作区记忆。
- **并发与可靠性**：
  - 按工作区文件路径做进程内串行写锁队列；
  - 采用同目录临时文件 + `fs.renameSync` 原子写入，杜绝并发覆盖与半截 JSON。

### 2.2 条目模型与防膨胀护栏
- **分类枚举（固定 4 类）**：
  - `pitfall`：踩坑与反模式（如平台兼容坑、构建陷阱、容易改坏的边界）
  - `decision`：代码里看不出的隐藏约束 / 为何保留特定实现
  - `preference`：用户本次会话明确指出的工作流/验收偏好（禁止自行臆测）
  - `context`：局部外部依赖或当前阶段背景（**仅限用户手动维护，Agent 不可写删改**；软上限 5 条）
- **硬性护栏**：
  - 单工作区上限 `30` 条；
  - 单次任务运行期最多新建 `2` 条（更新已有 `id` 不占额度，防小任务收尾顺手灌水）；
  - 标题 `≤ 120` 字符，正文 `≤ 1500` 字符，关联文件 `refs ≤ 5` 个（均为工作区内相对路径，防逃逸）；
  - 用户锁 `pinned: boolean`：人工锁定的条目，Agent 不可修改或删除。

### 2.3 双锚点鲜度检测（专治多人协作代码漂移）
每次写入或更新带 `refs` 的条目时，主进程自动采集两类锚点（不靠 Agent 手填）：
1. **文件内容指纹**：每个 `ref` 文件的 `sha256` 前 12 位；
2. **Git 基线提交**：当前 `HEAD` SHA（若为 Git 仓库）。

读取或注入目录时相对当前任务 `workdir` 实时评估鲜度：
- **`fresh`**：无 `refs`，或全部 `ref` 文件存在且内容 `sha256` 未变（纯 Node 文件校验，零 Git 子进程开销，**免疫同事 rebase / 切分支**）。
- **`drifted`**：至少一个 `ref` 内容发生变化；若存在 `anchoredCommit`，仅此时轻量调用一次 `git rev-list --count <anchoredCommit>..HEAD -- <changedRefs>` 计算 `driftCommits`。提示 Agent「引用前先读最新文件核实，核实后顺手更新或删除」。
- **`broken`**：至少一个 `ref` 文件已被删除或移走，提示 Agent 清理。

### 2.4 MCP 工具面与角色权限矩阵
复用现有本地环回 Per-Run MCP Server（`src/main/mcp-delegation-server.ts`），天然支持 `claude` / `codex` / `zcode` / `agy` 四大后端，且 `agentdeck_*` 工具自动免人工权限确认：

| 工具名 | 开放角色 | 职责与边界 |
| :--- | :--- | :--- |
| `agentdeck_memory_read` | **全员**（`leader` / `worker` / `solo` / `office`） | 按 `ids` 批量读取条目正文与实时鲜度详情 |
| `agentdeck_memory_search` | **全员** | 按关键词 / `category` 检索工作区记忆 |
| `agentdeck_memory_upsert` | **`leader` / `solo` / `office`**（`worker`/`council` 不可见且运行时拒绝） | 新建或更新条目（仅开放 `pitfall`/`decision`/`preference`，拒写 `context`；单次运行最多新建 2 条；自动重算双锚点；`pinned` 与用户 `context` 条目拒绝修改） |
| `agentdeck_memory_delete` | **`leader` / `solo` / `office`** | 删除过时/失效条目（`pinned` 与用户 `context` 条目拒绝删除） |

- `agentdeck_context` 返回值同步附带紧凑的 `workspaceMemory` 标题目录。
- `tools/list` 按会话角色静态稳定返回（不因条目变化增删工具），保护 Prompt Cache。

### 2.5 首轮可见性与 Prompt Cache 保护
- **不将动态记忆放进 `systemPrompt`**：避免每次修改记忆都击穿模型 Prompt Cache，也不把记忆内容强塞进 `initialize.instructions`（维持 native 后端精简指令 < 200 字契约）。
- **静态纪律写入 Host Framing**：在 `buildHostFraming` 中交代工具用法与三条写作红线（只记跨任务复用的隐性知识、禁记代码结构复述/单次流水账、遇 `drifted`/`broken` 先核实再修删）。
- **首轮用户消息末尾按需附目录**：仅当工作区存在记忆时，在 `runner.run()` 首条用户消息末尾追加紧凑索引（每条一行：`id | category | freshness | title [refs]`）；空库零注入。

### 2.6 同队员同回合并行派多单补强
- **现状排查**：`ChildSpawner` 去重键为 `sha256(taskId, runId, to, prompt)`，且每张写代码子单都会获得独立会话与独立隔离 worktree，底层早已支持同一队员并发接多单；但现有提示词未明示这一点，导致领队受现实先验影响误以为「一个队员一次只能接一单」。
- **改进**：在 `src/main/prompts/host.ts`、`src/main/prompts/delegation.ts` 与 `agentdeck_dispatch_worker` 工具描述中明确告知：**同一队员支持同回合并行派发多张不同指令的子单，各自拥有独立会话与独立隔离 worktree，互不阻塞也不互相踩文件。**

### 2.7 渲染层人工管理与纠偏入口
- 在 `WorkspaceView.tsx` 当前工作区栏提供「项目记忆（N）」按钮（含漂移/失效提示点），点击打开 `WorkspaceMemoryDrawer` 抽屉：
  - 支持按分类筛选、查看绿/黄/红鲜度灯、关联文件与写入来源；
  - 支持人工新建（例如录入个人偏好）、编辑、**Pin 锁定**（防 Agent 误删改）、删除与打开磁盘存储目录。

---

## 3. 第二批：队长自主建队、评价沉淀与调优（本轮施工）

### 3.1 长期演进愿景与本批核心原则
AgentDeck 长期向「本地外包团队矩阵」演进：每位队长即独立团队的 Tech Lead，平台给队长分配通用基础原型（后端 / 模型 / API 预设），队长拥有**看战绩、招专职分身（Copy 派生）、持续打磨自己名下专职队员**的主动权。

1. **通用原型是用户指派的基础员工，严禁队长改写或删除**：队长不能通过 MCP 修改或退役通用原型，保护基础员工不被某个任务或某仓库过拟合。
2. **免审批自主 Copy 派生 + 可配置上限 + 锁定/回滚兜底**：
   - 派生即用即生（同回合派生、同回合即可派单），不靠人工弹窗审批卡住执行流；
   - 通过「设置页可调的派生名额上限（默认：单队长全局专职 ≤ 6、单工作区专属 ≤ 4）+ 改前 5 版修订快照一键回滚 + 用户 `locked` 锁定防篡改」三道机械护栏防止名册爆炸或改偏。
3. **全局专职 vs 工作区专属隔离**：
   - `workspaceKeys` 为空 = **全局专职**，随该队长出征所有项目；
   - `workspaceKeys` 非空 = **工作区专属**，复用第一批 `workspaceKey`（含隔离 worktree 归一到主仓库根），切到其他项目时自动从该队长可派名单隐藏，零跨项目污染。
4. **通用原型停用（弃用）与自动恢复不变量**：
   - 当队长对某通用原型已经培养出至少 1 个**全局专职**派生队员时，允许队长在本队名下停用（mute）该通用原型，避免冗余占位；
   - **仅凭工作区专属（临时拉起）的派生队员不得停用通用原型**（否则切去新仓库会失去底座）；
   - 当该通用原型在队长名下的最后一个全局替代者被退役/删除时，系统自动将该通用原型恢复启用（`normalizeAgents` 自动维护此不变量）。

### 3.2 数据模型与存储
- **`Agent` 扩展字段**（`src/main/agents.ts` / `src/shared/contracts.ts`）：
  - `derivedFrom?: string`：源通用原型 ID（强制归约到根原型，禁止递归套娃）；
  - `ownerLeaderId?: string`：归属哪位队长派生；
  - `workspaceKeys?: string[]`：工作区作用域键列表（空 = 全局）；
  - `locked?: boolean`：用户锁定（锁定后队长不可再修改/退役）；
  - `mutedPrototypes?: string[]`：该队长停用的通用原型 ID 列表。
- **两份轻账本（落 `userData/`）**：
  - `worker-reviews.json`：在 `reviewStatus` 处自动落账（无需队长额外调用），每队员环形保留最近 30 条审核记录，支持按全部/当前工作区聚合通过率与近 5 单退回 ≥ 3 次的高退回告警；
  - `agent-revisions.json`：队长调优或用户保存改写前自动压栈，每队员保留最近 5 版快照，支持在 `AgentsView` 一键回滚。
- **可调设置项**（`AppSettings` / `SettingsView`）：
  - `maxGlobalClonesPerLeader`（0–30，默认 6）；
  - `maxWorkspaceClonesPerLeader`（0–20，默认 4）；
  - `consultEnabled`（布尔，**默认 `false`**：保留底层代码，默认静音旧版黑盒跨队长静默咨询，为第三批「脑内会议」让路）。

### 3.3 MCP 工具面与「同回合即生即派」
仅对 `leader` 开放以下 5 个短平快 MCP 工具（自动免人工确认，绝不在 tool call 内阻塞调锻造师）：
- `agentdeck_worker_reviews`：按需查询名下队员近期审核战绩与退回评语（不硬塞首轮 prompt，防止偶发失败造成自证预言式拉黑）；
- `agentdeck_clone_worker`：从自己名下队员 Copy 派生全局或工作区专属分身（继承源队员的 `backend/model/presetId/color`，剥离协议标记防注入）；
- `agentdeck_tune_worker`：迭代调优自己名下未锁定的派生队员（改前自动写快照）；
- `agentdeck_retire_worker`：退役自己名下未锁定的派生队员（自动触发原型恢复检查）；
- `agentdeck_toggle_prototype`：停用或恢复本队名下的通用原型（严格校验必须存在全局替代者）。
- **同回合即生即派**：挂载 `teamEvolution` 时，`agentdeck_dispatch_worker.to` 的 JSON Schema 改为 `type: 'string'`（运行时动态核对最新 `subordinates`），既保持 `tools/list` 跨回合逐字节不变（保护 Prompt Cache），又支持同一回合内刚 Copy 出新分身紧接着派单干活。

---

## 4. 第三批：脑内会议 / 临时会诊（Inner Council · 已完工）

> 用于替代旧版黑盒「跨队长静默咨询（`consult`）」，实现 **全程透明可见 + 干净隔离只读 + 队长现场设计参会角色提示词 + 异构模型多视角会诊**。

1. **为什么重做**：旧 `consult` 塞在隐藏共享办公室会话（`office:v2:<id>`），用户既看不到对方推理与查码过程，不同工作区咨询还挤在同一上下文互相串味；第二批已通过 `consultEnabled: false` 默认禁用。
2. **核心流程与角色隔离**：
   - **MCP 工具入口**：对根任务（`leader` / `solo`，非 `dsh`）静态暴露 `agentdeck_convene_council`（`tools/list` 保持逐字节不变以保护 Prompt Cache，可用后端与 Agent 模型清单按需从 `agentdeck_context` 获取）。
   - **动态自编排参会提示词**：队长每次召集可配置 1–4 位参会角色、1–2 轮讨论（单人自动收敛为 1 轮），现场编写每位成员的专属 `name` 与 `prompt`，并可按需继承宿主配置、指定 `backend`、借用团队某位成员的 `from`（只借 `backend`/`model`/`presetId`，绝不继承原人设与派单权）或指定 `thinking`。
   - **干净只读沙盒（`HostRoleKind = 'council'`）**：每位参会者落为带 `Task.council` 元数据的独立子任务（`suppressIssue: true`、不写 `agentId`、不建 `worktree`），工作区契约强制为 `shared-readonly`；MCP 仅开放 `agentdeck_context` 与只读记忆工具（`agentdeck_memory_read`/`search`），禁止改文件、禁止派单/接力/嵌套开会。
   - **1–2 轮并发编排与协议转义**：`InnerCouncilService`（`src/main/inner-council.ts`，状态落盘 `userData/councils.json` 上限 200 条）并行运行第 1 轮独立研判；若设 2 轮且首轮有 ≥ 2 位产出，自动引用彼此首轮发言并经 `followUp` 发起第 2 轮交叉质询收敛（不支持续聊的后端自动跳过第 2 轮保留首轮观点）；最终统一经过 `escapeProtocolLiterals` 转义、包装为 `【系统·脑内会议纪要】` 回灌原领队会话继续执行（Leader 可接着在同任务内调 `agentdeck_dispatch_worker` 落地）。
   - **预算与恢复护栏**：设置页「委派预算」支持配置单任务脑内会议次数上限（`maxCouncilsPerTask`，0–10，默认 3；0 = 禁用）；任务取消/应用重启触发 `cancelCouncil` / `recoverRunning`，删单时联动 `deleteForTasks` 清理会议记录。
3. **实时可视化界面**：
   - 任务时间线落盘 `agentdeck.action`（`kind: 'council'`），渲染为 `CouncilCard`（展示议题、参会者、折叠的领队设计提示词与「打开会议窗口」按钮）；
   - 任务详情页头与运行檐展示实时「脑内会议」芯片，点击打开 `SideDock` 内的 `CouncilPane`：支持在多个会议间切换、随时「停止会议」、浏览「会议纪要与提示词」或切换「成员实况日志」直接挂载 `WorkerPane` 实时围观每位参会者的代码检索与工具调用全过程。

---

## 5. 第四批：用户开发规则（Workspace Rules · 已完工）

> 面向用户的「防发散硬约束」机制，在数据权限、注入层级与作用域上与项目避坑记忆彻底解耦。

1. **为什么独立于项目记忆**：
   - **纯用户可编辑**：不暴露任何 MCP 写入/删除工具给 Agent，Agent 绝对只读；
   - **直注高优先级系统层**：通过 `buildUserRulesSection` 直接写入 `Host Framing`（原生 `systemPrompt` / MCP `initialize.instructions` / Fallback 前缀），不赌 Agent 主动去调工具查阅，且免疫长对话自动压缩；
   - **全角色生效**：按 `target`（`all` / `leader` / `worker` / `solo` / `council`）精准过滤注入给领队、子单队员、单兵与脑内会议参会者（同时经 `escapeProtocolLiterals` 转义防协议字面量误触）。
2. **双层存储与单项目屏蔽**：
   - 全局默认规则落盘 `sharedDir/rules/global-rules.json`（上限 20 条）；工作区专属规则与单仓屏蔽列表 `mutedGlobalIds` 落盘托管目录 `sharedDir/memories/<repo>-<hash8>/rules.json`（上限 20 条，复用 `resolveWorkspaceMemoryLocation` 把隔离 git worktree 自动归一到主仓库根，绝不污染目标仓库）；
   - 单仓可单独屏蔽某条全局默认规则而不影响其他项目；单条规则正文不设硬上限（超过 `WORKSPACE_RULE_CONTENT_REMIND_CHARS = 800` 字仅在编辑器提醒）；注入总预算默认 `WORKSPACE_RULES_INJECT_MAX_CHARS = 4000` 字，可由设置 `rulesInjectMaxChars`（1000–200000）调整，整段严格不超预算，装不下的规则整条省略并具名提示剩余未展开条数。
3. **侧栏「工作区」中心 Tab 与双页签界面**：
   - 将原左上角侧栏工作区切换器移除，合并开发规则（Rules）、避坑记忆（Memory）、工作区目录列表与 Git 状态为左侧主导航独立 Tab 页「工作区」（[WorkspacesView](../../src/renderer/src/components/WorkspacesView.tsx)）；
   - Issue 新建区保留内联 `<WorkspaceSwitcher />` 与 `规则 (N)` / `记忆 (M)` 快捷跳转按钮，可直达「工作区」页对应标签（未选工作区时也能直接管理全局规则）；
   - `WorkspaceContextPanel` 抽屉与页面共享同一套双页签实现，内置 6 条一键填入的「防发散预设模板」（`minimal-diff`、`no-new-deps`、`verify-before-done`、`no-breaking-api`、`ask-on-ambiguity`、`respect-boundaries`），支持单条启停、目标角色限定与预算实时估算。
