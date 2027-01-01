# AgentDeck 首次启动引导

> 原型基线版本：`v0.59.0`（`8d415f9`）
> 可交互原型：[onboarding-flow-prototype.html](./onboarding-flow-prototype.html)
> 审美基准：Linear（深邃层阶与精密发丝描边）、Raycast（全键盘节律与精加工键帽质感）、Cursor（双舱建筑级初始化单块与代码实时对照）、Conductor（多轨 Git worktree 并发编排可视化）
> 生产实现见 `src/renderer/src/components/OnboardingStage.tsx`。原型中的示例数据、调试台和播放控制只用于演示。以下按实际应用说明触发条件和交互。

---

## 一、谁会看到引导

主进程读取 `userData/settings.json`。文件不存在时，给本次默认设置加上 `onboarding: { version: 1, status: 'pending' }`。旧版已有设置、读取错误、损坏的记录都不会触发引导。进度结构与校验共用 `src/shared/onboarding.ts`，通过已有设置 IPC 保存，不在这里存放密钥、路径或任务正文。

桌面主窗口等开屏层摘除，且任务、Issue、会议目录均已成功加载后才判断。发现历史记录会静默结束引导。三个目录为空、仍停在看板且没有其他模态窗口时，自动打开欢迎页。用户已进入其他页面时不会被拉回。

## 二、首次使用路径

| 步骤 | 用户可操作的内容 | 结果 |
|---|---|---|
| 欢迎 | 查看 Issue 拆解、工作树隔离和交付审核示意 | 后台读取真实 Agent 和运行时快照，区分未知与零在线 |
| 外观 | 选择三种明暗模式、五种皮肤、四种聊天配色、字号和减少视效 | 立即保存到现有外观设置，跳过也保留更改 |
| 协作 | 切换流程节点、四种执行方式和快捷键示例 | 只展示示例，不触发派单 |
| 引擎 | 检测、刷新、选择默认执行者，或转到运行时设置和 Agent 管理 | 只推荐已启用、在线、可续聊的通用执行 Agent，按实际编制显示在线队员。安装、登录和 API 预设仍由原入口处理 |
| 首个 Issue | 选择最近目录、浏览本地目录或不绑定目录，选模板或手填描述 | 「去确认首单」打开快捷新建，保留任务、持续施工、目标条件或会议议题。需要再确认才会创建，目标需填写完成条件 |

引擎能力以 `src/shared/backend-capabilities.ts` 为准，包含已支持续聊的 DeepSeek。CLI 探测不保证账号已经登录。没有可用领队时可以先看界面、编辑模板或进入看板，尝试确认首单会回到引擎页。

## 三、退出、重开与草稿

- 点击底栏按钮，或在按钮聚焦时按 Enter 推进。左右方向键可切换步骤，编辑框、选项组、页签和输入法保留自己的键盘操作。Esc 跳过并记录进度。
- 跳过后不再自动弹窗。空看板上方的进度条可直达外观、协作、引擎和首单，也可永久收起。实际出现记录后才计入首单完成。
- 从空看板页头、设置 → 常规 → 重新打开新手引导，或 Ctrl+K 搜索「打开新手引导」重开。已完成的用户再次退出仍保留完成状态。
- 首单草稿与工作台原草稿隔离。分诊接手后关闭快捷新建，取消分诊时若用户没有切换页面或另开输入框，会恢复首单。退出引导不会持久化未提交的正文。

## 四、验证

`npm run smoke:ui-onboarding` 用临时设置目录和模拟桥接挂载真实 App，覆盖新旧安装、片头、主题、跳过与重启、离线避让、四种创建表单、分诊取消、确认创建、历史记录与重开。该脚本已加入 `smoke:all:serial`。IPC 非法进度在 `npm run smoke:ipc-validation` 中检查。

布局验收使用 1440×900 和 1280×800 的双栏视口，以及 980×560 的最小窗口。小窗口允许两栏分别纵向滚动，底部操作保持可见。视觉基准沿用 v3 原型，生产界面同时为窗口控制按钮留出空间。

---

<details>
<summary>附录 · v3 视觉原型及设计沿革（历史方案）</summary>

以下保留最初的设计细节，用于核对原型。触发条件、引擎能力、安装与首单确认均以上文和实际代码为准。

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

</details>
