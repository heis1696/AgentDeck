# AgentDeck 新用户首次启动引导流程设计方案（v3 · 建筑级双舱交互与真令牌视觉体系）

> 基线版本：`v0.59.0`（`8d415f9`）  
> 可交互原型：[onboarding-flow-prototype.html](./onboarding-flow-prototype.html)  
> 审美基准：Linear（深邃层阶与精密发丝描边）、Raycast（全键盘节律与精加工键帽质感）、Cursor（双舱建筑级初始化单块与代码实时对照）、Conductor（多轨 Git worktree 并发编排可视化）  
> 范围说明：本文为纯设计方案与高保真单文件可交互原型（不修改 `src/` 生产代码，不触碰工作区既有未提交改动与其他任务的在途交付）。

---

## 一、现状断点与 v2 → v3 审美精修要点

### 1.1 源码级首启断点核查

1. **片头后直落空看板，缺乏首次到达仪式感与行动锚点**：`src/renderer/index.html` `#splash` 播放 2.8s 3D 路径追踪片头（`splash.mp4`）后，`splash.ts` `dismissSplash()` 淡出直落 `'board'` 视图；5 列空看板仅渲染 `<EmptyState compact title="还没有 Issue" />`，新用户无从感知多后端编排能力。
2. **首单默认离线引擎陷阱**：`defaultAgents()`（`src/main/agents.ts`）将 `ZetCode`（`ag_zcode`）排首位，而 `RUNTIME_INSTALL_SPECS.zcode` 为 `mode: 'manual'`；未安装 ZCode 的新用户若未显式切换 Agent，首单立即触发运行时错误。
3. **v2 原型的视觉与体验短板（已在 v3 彻底根治）**：
   - **品牌失真**：v2 使用了通用字母 `A` 替代 AgentDeck 真实品牌图标（`build/icon.png` 与 `scripts/splash/scene.html` 中的**光环信标 + 中心核 + 5 瓷白支座**），且首屏为单调的居中营销落地页模板，大面积黑底空洞。
   - **空间割裂与按钮跳位**：v2 左右两栏无统一建筑承载面，`下一步` 按钮在左栏与全宽底部之间来回跳位，违反费茨定律（Fitts's Law）。
   - **令牌表现力闲置**：v2 外观预览未引入 `polish/chat-render.css` 与 `polish/refine.css`，缺失 Markdown 多彩标题、行内代码、语法 Diff 块与工作流竖轨，切换 4 套对话色板几乎看不出变化；且混用了粗糙字符表情符号（违反 `docs/preview/art-refine-v3.html` 线性图标规范）及存在 Windows 反斜杠路径吞字瑕疵。

### 1.2 v3 核心美学与空间架构（Architectural Dual-Chamber Monolith）

1. **还原真实信标徽标与 3D 开屏衔接**：提取 `build/icon.png` 真实几何结构绘制高精度矢量信标，支持与真实 `src/renderer/public/splash.mp4` 无缝交叉淡化衔接。
2. **居中双舱建筑单块（`1200 × 668` Monolith Studio）+ 固定坐标底部动作坞**：
   - 外层 `--app-shell` 铺设顶部克制环境聚光与渐隐 36px 技术坐标网格（`ink` 主题自动归零）。
   - 居中单块顶缘带 `1px` 镜面高光棱线，内部采用 **左舱叙事控制（`432px`）+ 右舱实时交互舞台（`1fr`）** 分舱结构。
   - **底部固定动作坞（`58px`）**：左侧实时回显当前配置遥测胶囊（`曜石 · 深色 · 棱镜`、`领队：Claude`、`仓库名`），右侧 `上一步` 与主 CTA 在全部 5 幕保持**完全相同的屏幕坐标**，连续点击或按 `Enter` / `←` `→` 零跳动，且 `1440×900` 与 `1280×800` 双视口零内部滚动溢出。
3. **100% 真实产品样式层直连**：直接挂载 `tokens.css` + `skins.css` + `polish/skin-effects.css` + `polish/chat-render.css` + `polish/refine.css`，全站零表情符号（统一 Lucide `1.85px` 线性 SVG）、零硬编码业务色值，并启用 `document.startViewTransition` 主题交叉淡化。

---

## 二、触发条件、状态机与数据契约

### 2.1 四重安全门控（存量老用户零打扰）

仅当以下 4 项条件**同时满足**时才自动挂载引导舞台：
1. `dismissSplash()` 完成淡出（延后 `~120ms` 挂载，不与开屏视频争抢合成层）。
2. `ready && issuesReady` 为真（首屏快照就绪前不抢跑判断）。
3. `!settings.onboarding || settings.onboarding.status === 'pending'`。
4. `tasks.length === 0 && issues.length === 0`（若本地已有任意历史任务或 Issue，静默写盘 `status: 'completed', checklistDismissed: true`，老用户升级零弹窗）。

### 2.2 状态流转图

```mermaid
stateDiagram-v2
    [*] --> SplashVideo: 启动应用播放 splash.mp4
    SplashVideo --> GateCheck: dismissSplash() 退场且快照就绪

    GateCheck --> WorkbenchReady: 已有历史任务或已完成引导
    GateCheck --> Step01_Welcome: 全新首启（后台并发触发 runtimeSnapshot()）

    Step01_Welcome --> Step02_Atmosphere: 开始 45 秒初始化 (Enter)
    Step02_Atmosphere --> Step03_Workflow: 下一步 (Enter / →)
    Step03_Workflow --> Step04_Engines: 下一步 (Enter / →)
    Step04_Engines --> Step05_Launchpad: 下一步 (Enter / →)

    Step01_Welcome --> BoardWithCapsule: 直接进入工作台 / Esc
    Step02_Atmosphere --> BoardWithCapsule: 跳过引导 / Esc
    Step03_Workflow --> BoardWithCapsule: 跳过引导 / Esc
    Step04_Engines --> BoardWithCapsule: 跳过引导 / Esc
    Step05_Launchpad --> BoardWithCapsule: 先进入空看板浏览
    Step05_Launchpad --> FirstIssueLive: 创建首个 Issue 并出发

    BoardWithCapsule --> WorkbenchReady: 收起进度条或 4 项全达成
    FirstIssueLive --> WorkbenchReady: 首单实时执行闭环
    WorkbenchReady --> Step01_Welcome: Ctrl+K「打开新手引导」或看板/设置重开
```

### 2.3 `AppSettings.onboarding` 数据契约（落盘 `userData/settings.json`）

```ts
export type OnboardingStepId = 'welcome' | 'atmosphere' | 'workflow' | 'engines' | 'launchpad'

export interface OnboardingState {
  version: number
  status: 'pending' | 'completed' | 'skipped'
  /** Step 04 选定的默认首单领队后端/Agent ID；新建 Issue 时优先于硬编码 available[0] */
  preferredLeaderId?: string
  completedSteps?: OnboardingStepId[]
  checklistDismissed?: boolean
  completedAt?: number
}
```

---

## 三、五幕双舱引导舞台详设

### 3.1 幕 01 · 欢迎到达（Welcome · 品牌宣言与并行蓝图雕塑）

- **左舱（品牌宣言与 45 秒路线图）**：
  - 60×60 精加工玻璃徽章承载真实 AgentDeck 信标矢量图，配合大字阶主标题 **「把复杂工程交给你的本地 AI 协作战队」**。
  - 底部结构化列出 3 步初始化预期（定制皮肤色板 → 自动连接本机引擎（动态显示后台已探测到的在线数）→ 绑定仓库并发出首单）。
- **右舱（PCB 脉冲分派立体蓝图）**：
  - 呼应开机动画叙事：顶部 `YOU-142` Issue 卡片经带脉冲光点的正交刻线分派至 3 路并行节点（`Codex · worktree/wt-main-1`、`Antigravity · .fx-running 运行态流光`、`DeepSeek · readonly 0 写入审码`），最终汇入底部 **「领队审核门禁 · 安全回写当前工作分支」**，一眼建立核心产品心智。

### 3.2 幕 02 · 界面气质（Atmosphere · 5 套真令牌微缩桌面 + 博物馆级实时工作台）

- **左舱（精密外观控制台）**：
  - **明暗基调三段开关**：`深色 Studio` / `浅色 Porcelain` / `跟随系统`。
  - **5 套主题微缩桌面画廊**：5 枚微缩窗口各自携带独立 `data-skin="obsidian|deck|aurora|ink|ember"` 属性，由 `skins.css` 直接驱动渲染各自的真实侧栏、画布、卡片、主按钮渐变与圆角几何，下方联动展示当前主题的设计注解。
  - **2×2 对话渲染色板卡**：直接复用 `chat-render.css` 的 `--swatch-*` 五色宝石圆点展示 `棱镜 Prism`、`霓虹 Neon`、`柔彩 Pastel`、`极简 Minimal`。
  - **排版字号与视效底栏**：对齐 `SettingsView.tsx` 完整 `12–16px` 五档字号步进器 + `减少视效` 胶囊拨杆。
- **右舱（三栏微缩真机工作台预览）**：
  - 完整还原真实标题栏、左侧发光选中指示图标轨、主对话流（含用户消息气泡、`--chat-worklog-rail` 彩色工具芯片、`## 调度队列收敛与竞态修复` 多彩 Markdown 标题、行内代码胶囊、`+2 -1` 语法高亮 Diff 代码块、底部输入栏）以及右侧 **执行拓扑侧栏**（含 `.fx-running` 实时流光/甲板行进信号条对比）。左侧任一控件点击均在同帧内触发全量视觉蜕变。

### 3.3 幕 03 · 核心协同（Workflow · 交互式流水线、4 种模式模拟器与精加工键帽）

- **左舱（3 大编号章节切换）**：`01 领队派单与 Worktree 隔离`、`02 4 种执行形态 · ∞ 持续施工`、`03 键盘优先与工作区规则记忆`。
- **右舱（高密度交互舞台）**：
  - **章节 01**：带正交连接刻线的 4 层可点击架构图（`01 Issue 入口` → `02 领队统筹` → `03 隔离工作树并行层` → `04 审核门禁与回写`），点击任一节点底部即时切换安全契约详解。
  - **章节 02**：`持续施工` / `目标模式` / `团队会议` / `普通任务` 四页签实时模拟器，直观呈现跨阶段自动接力清单、目标验收护栏自检与多模型只议分歧的会议纪要形态。
  - **章节 03**：4 枚带下沉回弹反馈的立体机械键帽（`Ctrl+N`、`Ctrl+K`、`@`、`Enter`）+ `@` 模糊检索路径补全示例条 + **「项目开发规则」与「跨会话避坑记忆（自动漂移检测）」** 双资产卡。

### 3.4 幕 04 · 执行引擎（Engines · 智能领队避让、自动编组预览与 8 引擎分层矩阵）

- **左舱（智能诊断、战队编组与 API 预设网关）**：
  - **智能默认领队诊断卡**：当 `ZetCode` 离线且本机存在其他 `resumable: true` 在线后端（如 `Claude`、`Antigravity`）时，自动完成避让推荐并清晰告知原因；同时展示 **「当前自动编组预览」**（默认领队 + 自动编入可派单池的在线协同队员）。
  - **API 预设网关直连卡**：支持免改本机全局配置文件，按会话内存注入 `Base URL + API Key` 激活 `Claude` 或 `ZetCode` 并一键设为领队。
- **右舱（在线优先排序的 8 引擎矩阵）**：
  - 在线引擎自动置顶高亮，离线引擎采用退后哑光表面避免视觉噪点；采用双字母专属徽标（`CL / CX / AG / ZC / OC / PI / WB / DS`）消除首字母撞车，明确区分 `DeepSeek` 为「单轮 / 审码（队员专属）」，离线项提供一键安装与命令复制反馈。

### 3.5 幕 05 · 首单启航（Launchpad · 本地 Git 仓库绑定与真实感 TaskComposer 驾驶舱）

- **左舱（工作区选择与试飞模板）**：
  - 支持从已探测列表一键切换本地 Git 仓库（展示分支徽章、未暂存状态、已载入规则/记忆数）、点击 `浏览本地目录…` 选择新仓库，或选用「纯对话 / 方案推演」模式。
  - 提供与当前模式联动的 3 组高质量首单试飞模板（`只读体检` / `目标护栏` / `风险审计`）。
- **右舱（TaskComposer 驾驶舱）**：
  - 顶部支持实时切换首单执行模式（`任务` / `持续施工` / `目标模式` / `团队会议`，切换至目标或会议时动态展开验收护栏或参会席位预览）。
  - 中部编辑区下方提供当前仓库高频文件 `@` 引用快捷插入芯片（如 `@package.json`、`@AGENTS.md`），底部集成默认领队状态灯、思考强度循环切换及「未经明确指示绝不自动 `git commit / push`」安全定心丸。

---

## 四、跳出后的空态衔接与重开入口

1. **空看板单行紧凑「新手上手进度胶囊条」**：跳过引导或点「先进入空看板浏览」后，在 5 列看板（`待规划 / 待办 / 进行中 / 待验收 / 已完成`）上方渲染单行进度条（`上手进度 3/4` + 渐变进度槽 + 4 枚可点击直达对应步骤的状态胶囊 + `继续引导` + `×` 收起），既不遮挡看板视野，又保留清晰续接路径。
2. **随时重开入口**：`Ctrl+K` 全局命令面板输入「打开新手引导」、空看板页头「新手引导」按钮、以及「设置 → 常规」页底部重开入口。

---

## 五、后续正式代码接入切口与验证门

| 模块 | 拟触及文件 | 核心施工要点 |
|---|---|---|
| 契约与持久化 | `src/shared/types.ts`、`src/main/settings.ts`、`src/main/ipc-validation.ts` | 扩展 `AppSettings.onboarding` 字段、读盘归一化默认值与 IPC patch 白名单校验 |
| 引导舞台组件 | `src/renderer/src/components/OnboardingStage.tsx`（新）、`src/renderer/src/polish/onboarding.css`（新） | 严格迁入原型验证通过的双舱布局与令牌引用（零硬编码色值与字号） |
| 宿主挂载与联动 | `src/renderer/src/App.tsx`、`src/renderer/src/ui/interaction-center.ts`、`WorkspaceView.tsx`、`QuickCreateModal.tsx`、`BoardView/boardView.tsx`、`SettingsView.tsx` | `dismissSplash` 后四重门控挂载、新建任务默认读取 `preferredLeaderId`、空看板进度胶囊条与 `Ctrl+K` 命令注册 |
| 自动化验证门 | `scripts/smoke-ui-onboarding.mjs`（新）+ `npm run build` + `npm run smoke:stage6` + `npm run smoke:skins` + `npm run check:architecture` + `npm run check:design -- --check-baseline` | 覆盖老用户历史记录静默放行、离线 `ZetCode` 自动避让、5 皮肤 × 明暗对比度与设计令牌门禁 |
