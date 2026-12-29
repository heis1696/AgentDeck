# AgentDeck 新用户首次启动引导流程设计方案（v2 · 沉浸式分屏视觉体系）

> 基线版本：`v0.59.0`（`8d415f9`）  
> 交互原型：[onboarding-flow-prototype.html](./onboarding-flow-prototype.html)  
> 审美对标：Linear（极简层阶与聚光灯呼吸感）、Raycast（精致光影与键盘优先）、Arc（沉浸全画布叙事）、Conductor（Git worktree 并行调度可视化）  
> 范围说明：本文为纯设计方案与交互式视觉原型（不修改 `src/` 生产代码，不触碰工作区既有未提交的 `git-ui` 改动）。

---

## 一、现状诊断与视觉升级方向

### 1.1 现状首启断点（已核查源码）

1. **片头后直接落入空看板，缺乏首次仪式感与指引**：`index.html` `#splash` 播放 2.8s 三维片头后，`splash.ts` `dismissSplash()` 淡出，落在 `interaction-center.ts` 默认 `'board'` 视图；5 列空看板均显示 `<EmptyState compact title="还没有 Issue" />`，而 `BoardEmptyBanner` 因 `!totalCards` 返回 `null`。
2. **首单默认选中离线引擎的冷启动陷阱**：`defaultAgents()`（`src/main/agents.ts`）将 `ZetCode`（`ag_zcode`）排在首位，`WorkspaceView.tsx` 默认选中 `available[0]`；而 `RUNTIME_INSTALL_SPECS.zcode` 为 `mode: 'manual'`，未装 ZCode 的新用户首单即报错。
3. **心智门槛与审美预期**：开发者工具的首启绝不应把「设置表单」直接堆在用户脸上，而应通过 **全画布空间感 + 左右分屏实时预览 + 单屏单一核心决策**，让用户在 45 秒内建立信任感与掌控感。

### 1.2 核心视觉与交互原则（v2 升级）

1. **全视口沉浸式舞台（Full-Stage Canvas）**：首次启动接管主窗口全画布（保留自定义极简顶栏），顶部微光聚光灯 + 渐隐技术网格背景，告别「框套框的旧式设置弹窗」。
2. **一屏一主焦点，左右分屏实时联动**：控制项居左（无多余边框嵌套、留白充沛），右侧以**高保真实时产品画布 / 拓扑动效舞台**作视觉锚点，每一次点击立即产生零延迟因果反馈。
3. **先迎宾、再定调、后连引擎、最后起飞**：采用 **「0 欢迎仪式 + 4 步轻配置」** 节奏：
   - **0 · 欢迎到达（Welcome）**：雕塑感金属/玻璃徽章 + 大字阶宣言 + 一键开启（`Enter ↵`）。
   - **1 · 选择界面气质（Atmosphere）**：明暗模式 + 5 套皮肤 + 聊天配色 + 字号，右侧同步渲染**实时缩放的 AgentDeck 真实工作台预览**。
   - **2 · 看懂协同机制（Workflow & Shortcuts）**：动态多 Agent `worktree` 并行拓扑图 + 三模式可点对比 + 立体键帽快捷键速览。
   - **3 · 连接执行引擎（Engines）**：向导开启即后台并行探测 8 大后端，离线 `ZetCode` 自动避让并推荐在线可续聊领队，内置一键安装与 API 预设面板。
   - **4 · 绑定工作区与首单起飞（Launchpad）**：选定项目目录（实时呈现 Git 分支/状态）或纯对话，点选起飞模板在右侧**实时 Composer 发射台**直接启动首个 Issue。
4. **严格继承产品令牌与老用户零打扰**：100% 驱动于 `tokens.css` / `skins.css` / `skin-effects.css`；`onboarding` 状态配合 `tasks.length === 0 && issues.length === 0` 门控，存量用户永不被弹窗打断；跳过后以紧凑悬浮胶囊清单驻留空看板，并支持 `Ctrl+K` 与「设置」随时重开。

---

## 二、触发条件、状态机与数据契约

### 2.1 四重门控（防老用户误弹）

同时满足以下条件才自动拉起首次引导：
1. `dismissSplash()` 完成淡出退场（延迟 ~120ms 挂载，避免与开屏视频抢层）。
2. `ready && issuesReady` 为真（首屏快照未完成前不提前渲染）。
3. `!settings.onboarding || settings.onboarding.status === 'pending'`。
4. `tasks.length === 0 && issues.length === 0`（本地存在历史记录时自动静默写入 `status: 'completed', checklistDismissed: true`）。

### 2.2 状态流转图

```mermaid
stateDiagram-v2
    [*] --> SplashPlaying: 启动应用
    SplashPlaying --> EvaluatingFirstRun: dismissSplash() 退场 & 数据 ready

    EvaluatingFirstRun --> AppReady: 老用户或已完成引导
    EvaluatingFirstRun --> Stage0_Welcome: 全新用户（后台同步触发 runtimeSnapshot()）

    Stage0_Welcome --> Stage1_Atmosphere: 开始配置 (Enter)
    Stage1_Atmosphere --> Stage2_Workflow: 下一步
    Stage2_Workflow --> Stage3_Engines: 下一步
    Stage3_Engines --> Stage4_Launchpad: 下一步

    Stage0_Welcome --> BoardWithPill: 跳过
    Stage1_Atmosphere --> BoardWithPill: 跳过
    Stage2_Workflow --> BoardWithPill: 跳过
    Stage3_Engines --> BoardWithPill: 跳过
    Stage4_Launchpad --> BoardWithPill: 先进入看板看看
    Stage4_Launchpad --> TaskDetailLive: 创建首个 Issue 并出发

    BoardWithPill --> AppReady: 收起胶囊 / 4 项完成
    TaskDetailLive --> AppReady: 进入实时工作台
    AppReady --> Stage0_Welcome: Ctrl+K「打开新手引导」/ 设置页重开
```

### 2.3 `AppSettings.onboarding` 契约规划（落盘 `userData/settings.json`）

```ts
export type OnboardingStepId = 'welcome' | 'atmosphere' | 'workflow' | 'engines' | 'launchpad'

export interface OnboardingState {
  version: number
  status: 'pending' | 'completed' | 'skipped'
  /** Step 3 选定的首选默认领队；WorkspaceView / QuickCreateModal 优先默认选中它而非硬编码 available[0] */
  preferredLeaderId?: string
  completedSteps?: OnboardingStepId[]
  checklistDismissed?: boolean
  completedAt?: number
}
```

---

## 三、五幕沉浸式引导流程详设

### 3.1 幕 0 · 欢迎到达（Welcome · 仪式感首屏）

- **视觉结构**：全视口居中排版，顶部微光聚光灯照亮悬浮的 AgentDeck 立体玻璃徽章（带微弱流光环与高光边缘）。
- **排印层次**：
  - 眉标：`AGENTDECK · 本地多 AGENT 指挥甲板`（等宽微字距 + 细描边胶囊）
  - 主标题（`36px`，字重 `700`，紧字距 `-0.03em`）：**把复杂工程交给你的本地 AI 团队**
  - 副标题（`15px`，`--text-dim`）：一个面向开发者的本地工作台。派发 Issue、调度多后端协同施工、在隔离 `git worktree` 里安全交付。
  - 三枚极简特性徽记（线性图标 + 短词，无重卡片）：`8 大本地后端` · `Worktree 隔离并行` · `数据本地零上传`
- **主动作**：`开始配置`（附 `<kbd>Enter</kbd>`）+ 次动作 `跳过，直接进工作台`。

### 3.2 幕 1 · 选择界面气质（Atmosphere · 实时大画布预览）

- **左栏（控制区 · 42% 宽）**：
  - 主题明暗分段开关：`浅色` / `深色` / `跟随系统`
  - 5 套皮肤清单卡（单行精简卡片：主题色点 + 皮肤名 + 气质短语 + 圆角指示，不再用廉价小方块）：`曜石 obsidian` / `指挥甲板 deck` / `极光玻璃 aurora` / `墨纸 ink` / `余烬 ember`
  - 聊天渲染配色 4 选 1（圆点色板条）：`棱镜` / `霓虹` / `柔彩` / `极简` + 字号三档（`13 / 14 / 15 px`）与「减少视效」开关。
- **右栏（实时预览舞台 · 58% 宽）**：
  - 渲染一座**真实比例的 AgentDeck 微缩工作台窗口**（含交通灯顶栏、极简图标轨、Issue 标题 `AD-104 重构会话并发调度`、用户消息气泡、带 `.fx-running` 签名流光描边的运行中 Agent 卡片、`edit · +48 -12` 工具芯片与 `worktree` 分支标签）。
  - 左侧每次点选明暗、皮肤、聊天配色、字号或减少视效，右侧整座应用工作台与当前背景舞台**同帧同步蜕变**。

### 3.3 幕 2 · 看懂协同机制（Workflow · 交互式拓扑与快捷键）

- **左栏（3 段叙事页签）**：
  1. **领队拆解 · 隔离并发**：讲清 `Issue → 领队拆单 → 隔离 worktree 并行 → 审核回写工作区`，强调「你的主工作副本不被自动提交或推送」。
  2. **三种模式 · 持续施工**：可交互切换对比 `任务 / ∞ 持续施工`、`目标模式`（验收条件自评）与 `团队会议`（多模型议分歧）。
  3. **效率快捷键 · 工作区记忆**：展示 `Ctrl+N` 新建、`Ctrl+K` 命令面板、`@` 文件引用、`Enter` 发送。
- **右栏（动态可视化舞台）**：
  - 页签 1 呈现**暗房质感的多 Agent 拓扑图**：用户 Issue 节点通过流动信号虚线分发至 `Claude`（worktree-1）、`Codex`（worktree-2）、`DeepSeek`（只读分析），汇合至「领队审核 & Diff 核验」门禁，点击任意节点即高亮解读该环节。
  - 页签 2 呈现三模式实时卡片对照（含 Goal 验收进度条、Meeting 多角色发言条、Relay 阶段徽标）。
  - 页签 3 呈现立体物理键帽卡片与「试呼出 `Ctrl+K` 命令面板」真实验证按钮。

### 3.4 幕 3 · 连接执行引擎（Engines · 自检与默认领队）

- **后台静默预热**：进入幕 0 时即在后台并发调用 `runtimeSnapshot()`，到达本幕时秒出结果；顶部保留 `重新检测` 按钮。
- **智能默认领队推荐条**：
  - 若 `ZetCode` 在线：绿色低饱和光晕条提示 `默认领队「ZetCode」已就绪`。
  - 若 `ZetCode` 离线但有其他 `resumable: true` 后端在线（如 `Claude` / `Codex` / `Antigravity`）：琥珀柔和提示条提示**自动避让推荐**，一键设为默认领队（存入 `onboarding.preferredLeaderId`）。
  - 若 8 个引擎全离线：温和提示可「快捷安装 CLI」或「快速配置 API 预设」，不锁死下一步。
- **8 引擎精密矩阵**：严格对齐 `BACKEND_IDS` 与 `BACKEND_CAPABILITIES`，明确标注 `dsh`（DeepSeek）为「单轮/分析（不可作领队）」，支持离线卡一键安装 / 复制命令 / 展开「API 预设快速接入」抽屉（`Base URL + API Key` 绑定给 `claude / zcode`）。

### 3.5 幕 4 · 绑定工作区与首单起飞（Launchpad）

- **左栏（工作区与起飞示例）**：
  - 一键选择本地 Git 目录（`bridge.pickDir()`）或明确选用「不绑定工作区（纯对话 / 方案研讨）」。
  - 选中仓库即显示内嵌 Git 摘要（当前分支、未提交数、最近提交、已解锁的规则与避坑记忆能力）。
  - 根据是否绑定目录动态切换 3 个高质量起飞示例芯片（点击填入右侧发射台）。
- **右栏（真实感任务发射台）**：
  - 复刻 `TaskComposer` 质感的可编辑输入区：顶部显示 `默认领队` 与 `工作区` 徽章，底部实时预览 `⚡ 将唤醒 <Agent>（<目录或纯对话>）`。
  - **双出口**：`先进入看板看看`（进空看板 + 轻量悬浮新手胶囊条）或主 CTA **`创建首个 Issue 并出发 ↗`**（直接进入正在运行的 `TaskDetail` 实时流！）。

---

## 四、向导之后的轻量收尾（不挤占空看板）

跳过或选「先进入看板」后，若 `tasks.length === 0`，在看板顶部展示一条**单行紧凑型「新手上手进度胶囊条」**（而非高大笨重的 4 格广告栏）：
- 左侧：`新手进度 3/4` + 细进度条
- 中间 4 枚状态胶囊（点击未完成项直达对应步）：`✓ 选定外观` · `✓ 引擎就绪` · `✓ 绑定工作区` · `○ 发出第 1 个 Issue`
- 右侧：`重开向导` · `× 收起`（写入 `onboarding.checklistDismissed = true`）

---

## 五、后续正式代码施工切口

| 模块 | 拟改动文件 | 关键点 |
|---|---|---|
| 类型与设置 | `src/shared/types.ts`、`src/main/settings.ts`、`src/main/ipc-validation.ts` | 新增 `OnboardingState`、读盘归一化与 IPC 白名单校验 |
| 引导界面 | `src/renderer/src/components/OnboardingStage.tsx`（新）、`src/renderer/src/polish/onboarding.css`（新） | 5 幕全画布分屏向导（严格只用 `tokens.css` / `skins.css` 变量，零硬编码色值） |
| 交互与宿主 | `src/renderer/src/ui/interaction-center.ts`、`src/renderer/src/App.tsx`、`WorkspaceView.tsx`、`BoardView/boardView.tsx`、`SettingsView.tsx` | `dismissSplash` 后四重门控挂载、读取 `preferredLeaderId`、空态进度胶囊、`Ctrl+K` 与设置页重开入口 |
| 验证门 | `scripts/smoke-ui-onboarding.mjs`（新）+ `typecheck` + `build` + `smoke:stage6` + `smoke:skins` + `check:architecture` + `check:design -- --check-baseline` | 覆盖老用户静默放行、离线 `ZetCode` 自动避让、5 套皮肤切换、跳出与重开持久化 |
