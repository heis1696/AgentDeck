# 内置一站式 Git 工作台（Git Workbench）设计方案

> 文档日期：2026-12-14  
> 状态：**阶段 1 已落地（`3321433`）；根据实机试用反馈，阶段 2 合并修复全部体验硬伤并交付 SmartGit 主力能力（视觉基准见 `docs/preview/git-workbench-v2.html`）**  
> 适用基线：AgentDeck v0.36.0（Electron + React；主进程热更链路零运行时 npm 依赖）

---

## 1. 背景、目标与产品定位

### 1.1 核心诉求

AgentDeck 是本地多 Agent 协作软件工程平台，底层已深度依赖 Git（隔离 worktree、基线回放、`agentdeck/task-*` 集成分支、自动合入主线）。但用户在日常交付闭环中仍被迫频繁切换外部工具（SmartGit、TortoiseGit 或终端 CLI），存在三重痛点：

1. **体验割裂**：派 Agent 写完代码后，审查改动、暂存提交、清理主工作区（解 `fallback_dirty` 阻塞）、切分支、看历史、同步远端仍需离开 AgentDeck；
2. **外部工具不理解多 Agent 上下文**：SmartGit / 小乌龟无法把托管 worktree 与 `agentdeck/task-*` 集成分支关联到具体 Issue/Task，且多 worktree 需要手动逐一添加仓库；
3. **传统 Git GUI 笨重老旧**：菜单层级深、弹窗繁琐、冲突处理依赖笨重的手动三栏文本编辑，无法借助 Agent 能力提速。

### 1.2 产品定位与设计哲学

> **定位**：不是重造一个冗杂的传统 Git 客户端，而是打造 **「一个软件搞通 95% 日常 Git 操作 + 人与 Agent 双向协同提速」** 的现代化内置 Git 工作台。

设计取舍遵循三原则：

- **吸取 SmartGit 23.1 的高效布局骨架**：
  - 双核心视图：**Working Tree（变更与提交）** 与 **Log Graph（提交拓扑与历史）**；
  - 清晰分离 **已暂存（Index）** 与 **未暂存/未跟踪（Working Tree）** 两张文件表（对应 `separateWtIndex` 习惯）；
  - 顶部高频工具栏（`Fetch` / `Pull` / `Push` / `Stash` / `Branch`）+ 全宽 **左右分栏（Side-by-Side）/ 统一内联 Diff** + 底部可折叠 **Git Output 实时命令日志**。
- **以 Agent 能力实现降维超越（四大特色能力）**：
  1. **AI 一键生成 Commit Message**（读取当前暂存改动快速起草，人微调后一键提交）；
  2. **冲突一键「派 Agent 智能解决」**（替代手写重型三栏合并编辑器：提供冲突清单 + 快捷采用己方/对方 + 一键派 Agent 解冲突并跑校验）；
  3. **Worktree & 集成分支全景审查合入台**（按 Issue/Task 归属呈现全部隔离工作树与待合入分支，SHA 版本绑定一键合入）；
  4. **选中改动 / 提交一键让 Agent 审查、解释或拆提交**（复用原生 Issue/Task 流水线，结果直接回流看板）。
- **严守安全与复杂度边界（明确非目标）**：
  - 不手写三栏实时文本合并编辑器（用「快捷取舍 + 派 Agent 智能解冲突 + 外链系统编辑器」替代）；
  - 不引入任何原生 C++ npm 依赖（如 `libgit2` / `nodegit`），全链路复用本地 `git` CLI，保持纯热更发版能力；
  - 不开放托管 Worktree 与复用池的自由写操作，守住多 Agent 并行隔离不变量；
  - 不专门内置 Submodule / Git LFS 复杂配置面板，不做裸 `--force` 无确认强推。

---

## 2. 现有代码基线与前置隐患修复

### 2.1 可复用资产与关键约束核实

| 现有模块 | 当前能力 | 设计约束与结论 |
| --- | --- | --- |
| `src/main/git.ts`（4419 行） | `runGit`、`readOnlyGitEnv`（`GIT_OPTIONAL_LOCKS=0`）、`gitPerfArgs()`（Windows `fscache`/`longpaths`/`preloadindex`）、`index.lock` 退避、大仓自适应超时、`inspectWorktrees`、`branchDiffSummary` | 被 16+ 个 `smoke-*.mjs` 直连消费，**导出面冻结**；新能力一律独立建 `src/main/git-ui/`，不把 `git.ts` 继续撑大。 |
| `src/main/auto-merge.ts` | 委派 pass 自动合入、`fallback_dirty` / `fallback_conflict` 降级、`mergeTaskIntegrationToBase` | 审查台一键合入直接复用该链路，但需补齐 **SHA 版本绑定**。 |
| `src/renderer/src/ui/CodeViewer.tsx` | Shiki 双主题高亮单例、统一 Diff 行模型、搜索与绝对行号跳转 | 抽离共享 `src/renderer/src/ui/shiki.ts` 供代码预览与 Git Diff 共用；`parseUnifiedDiff` 仅作展示模型，阶段 2 Hunk 暂存另建原始补丁模型。 |
| `src/main/llm-client.ts` & `src/main/thinking-triage.ts` | 零依赖 HTTP `chatCompletion`（经 `systemFetch` 遵守系统代理）+ CLI 兜底双通路 | AI Commit Message 直接复用该双通路范式，零新依赖。 |
| `scripts/release-hot.mjs:214-217` | `payload` 热更包完整包含 `out/main/`、`out/preload/`、`out/renderer/` | 可正规新增显式、类型化、白名单 IPC 通道并通过普通 `MINOR` 热更推送，**无需换壳**。 |
| `src/renderer/src/tokens.css` | 已有暗/浅双主题 `--tok-diff-add-bg/fg`、`--tok-diff-del-bg/fg`、`--code-tone-diff` | 全部新增样式严格走令牌，阶段 2 在 `tokens.css` 增补 `--git-lane-0..7` 泳道色，过 `check:design -- --check-baseline`。 |

### 2.2 必须前置/同步修复的两条存量隐患

在开放内置 Git 界面之前（随阶段 1 底座同步交付），先清掉审码核实出的两条存量风险：

1. **修复 `realignCleanWorktreeToHead` 幻影暂存误判（`src/main/git.ts:4173-4201`）**
   - **现状风险**：`update-index --refresh` 仅刷新 stat 缓存，无法区分「`update-ref` 后陈旧 index（幻影暂存）」与「用户真实 `git add` 的暂存改动」；目前只要剩余脏仅在暂存列（`stagedOnly`），就会直接 `reset --hard HEAD`。
   - **修复方案**：为 `realignCleanWorktreeToHead(wtDir, expectedOldHeadSha?)` 增加可选 `expectedOldHeadSha` 参数（向后兼容旧签名）。在 `mergeIntoManagedWorktreeDetached` 执行 `update-ref` 之前记录旧 HEAD 的树对象 `oldHeadTree`；对齐前计算当前 index 的 `git write-tree`（参照 `git.ts:369-373` 的已有模式），**仅当 `indexTree === oldHeadTree`（确证 index 与旧提交完全一致，零额外真实暂存）时才允许 `reset --hard HEAD`**，否则 fail-closed 拒绝对齐并保留现场。
2. **加固 `mergeBranchIntoWorkdir` 的版本绑定与中止核验（`src/main/git.ts:4332-4419`）**
   - **现状风险**：仅校验目标分支名 `expectedBranch`，不校验用户审阅快照时的源/目标 SHA；且 `git merge --abort`（`git.ts:4395`）后未核验 `MERGE_HEAD` 是否已真正清除。
   - **修复方案**：扩展可选参数 `options?: { expectedBranch?: string; expectedSourceSha?: string; expectedTargetSha?: string; message?: string }`；合并前复核源/目标 OID，漂移即返回 `stale: true` 拒绝合入；`merge --abort` 后复查 `MERGE_HEAD` 与工作区状态，若中止失败显式返回 `abortFailed: true` 告警。

---

## 3. 核心安全模型与并发不变量

内置 Git 工作台与多 Agent 后台编排共用同一套本地仓库，**数据安全优先级高于一切便捷性**。以下 6 条不变量作为硬约束写死在主进程层（不靠前端按钮禁用兜底）：

### 3.1 目录所有权三态读写矩阵

主进程根据 `TaskStore` 与 `git worktree list --porcelain` 实时判定目标目录的归属类别：

| 目录类型 | 判定依据 | 引擎行为 | Git UI 权限策略 |
| --- | --- | --- | --- |
| **复用池 Worktree** | 命中 `worktreeInPool()` | 后台随时 `clean -ffd -x` 换主 | **完全隐藏**（不暴露给 UI） |
| **托管 Worktree** | 位于 `.agentdeck-worktrees/` 或绑定了未回收任务/集成分支 | 引擎全权控制 index（整仓提交、对齐、回收） | **严格只读**（可看文件状态/Diff/提交、触发引擎受控「合入主工作区」、一键派新任务/追问，**主进程硬拒绝所有手工 stage/commit/discard/checkout/reset**） |
| **非托管主检出（用户工作区）** | 已注册工作区或任务绑定的主仓库根 | 引擎不私自提交，仅在干净检查通过时执行 merge | **有条件可写**：仅当**无归属同目录的 `running` / `queued` / `gitOperation` 活跃任务**时放行写操作；存在活跃任务时自动切为保护态（提示正在运行的任务并拦截破坏性写入） |

### 3.2 仓库级统一写协调锁（`src/main/git-ui/lock.ts`）

- **锁键归一化**：所有写操作通过 `git rev-parse --git-common-dir` 解析到主仓库共享 `.git` 目录，再经 `sharedPathKey()` 归一化（Windows 大小写/分隔符无关）。同一仓库下的主检出与所有 worktree 共享 refs 与 packed-refs，写锁按仓库根维度串行排队。
- **与引擎共用锁**：`git-ui` 的全部写命令与 `auto-merge.ts` 的 `mergeTaskIntegrationToBase` 共同经由该仓库写锁串行化，彻底消除 UI 点击与后台合入并发撞 `index.lock` / ref 锁。

### 3.3 乐观并发前置校验（防审 A 合 B / 防并发覆盖）

- **受控合入**：审查面板锁定 `{ taskId, sourceBranch, sourceSha, targetBranch, targetSha }` 快照；点击「合入当前分支」时把双端 SHA 传给主进程，若源分支或目标分支已推进/改写，主进程直接拒绝并返回 `code: 'stale-ref'`，前端自动刷新审查视图。
- **主检出写入**：`commit / discard / applyHunk / checkout / reset` 携带页面加载时的 `expectedHeadSha`（文件级操作同时校验路径归属与非逃逸），漂移即拦截提示刷新。

### 3.4 破坏性操作安全网（可恢复丢弃）

- **Discard（放弃文件/Hunk 改动）与 Reset --hard**：
  - 执行前主进程自动把受影响改动打包生成补丁文件（未跟踪文件做内容备份），写入 `<userData>/git-backups/<repoKey>/<timestamp>-<op>.patch`（单文件 ≤ 2MB，单仓滚动保留最近 30 份，超限自动清理最旧份）；
  - 操作完成后在 Toast 与 Output 日志中展示备份路径，支持在 Output 面板一键「打开备份目录」或「重新应用备份补丁」，把不可逆误删降级为可恢复操作。

### 3.5 远端鉴权与流式执行防挂死（`src/main/git-ui/exec.ts`）

- 现有 `git.ts:runGit` 走 `execFile` 有 Node 1MB `maxBuffer` 上限（超限会报 `git-failed`）。新通道统一使用 `runGitStream`：
  - 基于 `spawn('git', ['-C', cwd, ...args])` + `windowsHide: true` + UTF-8 解码器；
  - 支持 **字节上限早停**（如单文件 Diff 限 256KB，超限有序截断置 `truncated: true` 而非报错）；
  - 强制注入 `GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`（按需可配，默认防止无头挂死）与 `LC_ALL=C`（仅结构化解析命令使用，确保解析稳定）；
  - 支持 `AbortSignal` 实时取消（前端「取消操作」按钮立即走进程树击杀 `taskkill /T /F` 或 POSIX `-pid`）；
  - stdout / stderr 流式转发至 `Output` 环状缓冲区，并自动对 URL 中 `https://user:token@` 或鉴权头做脱敏。

### 3.6 大仓性能护栏（面向 8 万+ 文件大仓）

- 全部只读命令注入 `GIT_OPTIONAL_LOCKS=0` + `gitPerfArgs()`（Windows 下开启 `core.preloadindex=true`、`core.fscache=true`、`core.longpaths=true`）；
- `status --porcelain=v2 -z` 条目上限截断在 `2000` 条（返回 `truncatedCount` 提示），避免超大未忽略目录撑爆渲染进程；
- Diff 严格按选中单文件懒加载，绝不全仓预拉 diff；
- Log Graph 强制游标分页（默认 `200` 条/页）+ 前端手写定高虚拟列表（零新 npm 依赖）；
- **禁用 `fs.watch`**：仅在「本视图写操作完成 / 任务终态广播 / 窗口 `focus` 节流刷新（≥ 3s 间隔）/ 用户手动刷新」时触发轻量更新。

---

## 4. 模块架构与文件地图

严格遵守 `npm run check:architecture`（renderer 永不直连 main/preload，跨进程契约走 `src/shared/`）：

```text
src/
├── shared/
│   ├── git-ui.ts                        # 契约类型 + 纯解析函数（porcelain v2 / 分段 diff /
│   │                                    #   原始 hunk 补丁构造 / log 解析 / 冲突态解析 / 泳道计算）
│   └── contracts.ts                     # 暴露 WindowAgentDeck['gitUi'] 类型契约
├── main/
│   ├── git.ts                           # [冻结导出面] 仅增量修复 realign 幻影暂存判定与 merge SHA/abort 加固
│   ├── prompts/
│   │   ├── git.ts                       # [新增] AI Commit Message / 解冲突 / 审查 / 解释 / 拆提交 纯提示词模板
│   │   └── index.ts                     # 汇总导出 ./git
│   ├── git-ui/
│   │   ├── index.ts                     # GitWorkbenchService 门面（组合根注入 store/issueStore/runner/agents/presets）
│   │   ├── exec.ts                      # runGitStream（流式有界、可取消、进程树击杀、凭据脱敏）
│   │   ├── lock.ts                      # 仓库级写协调锁（--git-common-dir 归一串行队列）
│   │   ├── guard.ts                     # 路径白名单、所有权三态判定、活跃任务拦截、冲突中间态探测
│   │   ├── status.ts                    # Working Tree 状态（porcelain v2 -z）、冲突文件清单、仓库摘要
│   │   ├── diff.ts                      # 分段单文件 Diff（unstaged / staged / commit / branchRange / binary 检测）
│   │   ├── commit.ts                    # stage / unstage / commit / amend（用户 git config 身份）/ 安全 discard + 补丁备份
│   │   ├── patch.ts                     # [阶段2] 原始补丁解析与 hunk/行级 git apply --cached / -R 引擎
│   │   ├── integration.ts               # AgentDeck 托管 Worktree & 集成分支全景读模型 + SHA 绑定受控合入
│   │   ├── sync.ts                      # fetch / pull（ff-only/merge/rebase）/ push（自动 -u）/ 取消句柄
│   │   ├── refs.ts                      # [阶段2] 分支 / Tag / Stash CRUD 与安全校验
│   │   ├── log.ts                       # [阶段2] 分页 git log / 搜索过滤 / commit 详情 / checkout / cherry-pick / revert / reset
│   │   ├── ai.ts                        # AI Commit Message（llm-client 快通路 + CLI 兜底）+ 一键派 Agent 任务构造
│   │   └── output.ts                    # 单仓最近 200 条命令执行记录环状缓存 + 事件推送
│   └── ipc/
│       ├── git-ui.ts                    # 显式白名单 git-ui:* IPC 注册（全部过 ipc-validation.ts）
│       └── register.ts                  # 挂载 registerGitUiIpc(ctx)
├── preload/
│   └── index.ts                         # 暴露 window.agentdeck.gitUi（热更 payload 包含 preload）
└── renderer/src/
    ├── ui/
    │   ├── shiki.ts                     # [抽离] CodeViewer 与 Git Diff 共享的 Shiki 单例与语言表
    │   └── interaction-center.ts        # UI_VIEWS 新增 'git' + gitTarget 状态（支持从任务/工作区定向跳转）
    ├── components/git/
    │   ├── GitWorkbenchView.tsx         # 顶层 lazy 视图（工具栏 + 三栏主布局 + Output 抽屉）
    │   ├── GitRepoSidebar.tsx           # 左侧导航树：AgentDeck 集成分支/Worktree 置顶 + Branches/Tags/Stashes
    │   ├── WorkingTreePane.tsx          # 已暂存 / 未暂存双表 + Commit/Amend 面板 + AI 起草按钮
    │   ├── IntegrationReviewPane.tsx    # 集成分支/Worktree 审查视图（任务卡片 + SHA 绑定合入 + 冲突派 Agent）
    │   ├── GitDiffViewer.tsx            # 现代 Diff 视图（左右分栏 Side-by-Side / 统一内联切换 + Hunk 操作条）
    │   ├── ConflictBanner.tsx           # 冲突态横幅（文件清单 + 采用己方/对方 + 一键派 Agent 解冲突 + 继续/中止）
    │   ├── LogGraphPane.tsx             # [阶段2] 虚拟列表 + SVG 多轨泳道图 + 检索栏 + 右键操作菜单
    │   ├── GitOutputDrawer.tsx          # 可折叠实时命令输出抽屉 + 备份补丁快速入口
    │   └── gitSideBySide.ts             # 纯函数：unified diff → 左右对齐行模型（可独立 smoke）
    └── polish/
        └── git-workbench.css            # 全部样式严格引用 tokens.css 变量
```

---

## 5. IPC 契约设计（显式白名单，一律 fail-closed 不 reject）

所有通道统一返回 `{ ok: true, data: ... } | { ok: false, code: GitUiErrorCode, error: string, outputId?: string }`；路径入参必须通过 `guard.ts` 校验（只能命中用户最近工作区、任务绑定目录或其解析出的主仓库根/托管 worktree，拒绝任意磁盘路径遍历）。

### 5.1 阶段 1 通道清单

| Channel | 读写 | 核心入参 | 职责与安全要点 |
| --- | --- | --- | --- |
| `git-ui:repos` | 只读 | `recentDirs: string[]` | 聚合已注册工作区与任务仓库列表、归一化去重、返回各仓分支/脏计数/待合入数 |
| `git-ui:status` | 只读 | `{ dir }` | 返回所有权状态（`readonly-managed` / `writable-main` / `locked-by-task`）、HEAD SHA、分支、ahead/behind、冲突中间态（`merge`/`rebase`/`cherry-pick`/`revert`）、已暂存/未暂存/未跟踪清单、活跃冲突文件 |
| `git-ui:diff` | 只读 | `{ dir, file, scope, baseRef?, targetRef? }` | `scope`: `'unstaged' \| 'staged' \| 'untracked' \| 'commit' \| 'range'`；流式 256KB 截断 + 全量 numstat + 二进制检测 |
| `git-ui:integrations` | 只读 | `{ repoDir }` | 返回该仓全部 AgentDeck 托管 Worktree 与 `agentdeck/task-*` 集成分支（关联 `taskId`/`issueId`/状态/领先提交数/目标分支 SHA） |
| `git-ui:merge-integration` | 写 | `{ taskId, expectedSourceSha, expectedTargetSha, strategy? }` | 经仓库写锁校验双端 SHA 后调用加固版 `mergeTaskIntegrationToBase`；`strategy: 'abort-on-conflict' \| 'keep-conflict-for-agent'` |
| `git-ui:stage` / `git-ui:unstage` | 写 | `{ dir, files: string[], expectedHeadSha }` | 仅主检出无活跃任务时放行；校验相对路径防逃逸 |
| `git-ui:discard` | 写 | `{ dir, files: string[], includeUntracked?, expectedHeadSha }` | 先落盘补丁备份再恢复，返回 `backupPath` |
| `git-ui:commit` | 写 | `{ dir, message, amend?, expectedHeadSha }` | **走用户本机 git 身份**（未配置时明示引导而非静默填 Worker）；`amend` 拦截已推送/合并提交并二次确认 |
| `git-ui:conflict-resolve-side` | 写 | `{ dir, file, side: 'ours' \| 'theirs', markResolved?: boolean }` | 对单冲突文件执行 `checkout --ours/--theirs` + 可选 `git add` |
| `git-ui:conflict-continue` / `git-ui:conflict-abort` | 写 | `{ dir, kind }` | 继续完成或安全中止当前 `merge`/`rebase`/`cherry-pick`/`revert`，中止后核验中间态已清零 |
| `git-ui:sync` | 写 | `{ dir, op: 'fetch' \| 'pull' \| 'push', pullMode?, setUpstream?, opId }` | 流式推送进度至 Output；返回可取消句柄 `opId` |
| `git-ui:cancel-op` | 控制 | `{ opId }` | 中止正在运行的远端/长耗时命令并树杀子进程 |
| `git-ui:ai-commit-msg` | 只读 AI | `{ dir, agentId?, hint?, opId }` | 读取当前暂存（无暂存则取未暂存）截断摘要，双通路生成 Commit Message（支持取消） |
| `git-ui:dispatch-agent` | 写/编排 | `{ dir, action: 'resolve-conflict' \| 'review-changes' \| 'explain-commit' \| 'split-commits', context, agentId?, autoStart? }` | 构造高上下文结构化 Prompt 创建 AgentDeck Task（关联当前仓库）并返回 `{ taskId }` 供前端跳转/追踪 |
| `git-ui:output-list` & `git-ui:on-output` | 只读/推送 | `{ repoDir }` | 拉取/订阅实时脱敏命令日志 |
| `git-ui:on-changed` | 推送 | `{ repoDir, reason }` | 写操作或任务终态后推送轻量失效信号 |

### 5.2 阶段 2 / 3 增量通道清单

- **阶段 2**：`git-ui:log`（分页游标 + 过滤条件：`query`/`author`/`ref`/`path`）、`git-ui:commit-detail`（单次提交元数据 + 改动文件清单）、`git-ui:refs`（本地/远端分支 + Tags + Stashes）、`git-ui:branch-op`（create/checkout/rename/delete/merge/rebase）、`git-ui:tag-op`（create/delete）、`git-ui:stash-op`（save/apply/pop/drop/showDiff）、`git-ui:commit-op`（checkout/cherry-pick/revert/reset）、`git-ui:apply-hunk`（Hunk 级 stage/unstage/discard，全部基于原始补丁模型）。
- **阶段 3**：`git-ui:apply-lines`（行级暂存）、`git-ui:compare-refs`（任意双 ref/commit 文件差异与 Diff）、`git-ui:file-log`（单文件演进历史）、`git-ui:blame`（逐行 commit/作者/时间追溯）、`git-ui:fetch-all`（多仓库并发受控批量 Fetch）。

---

## 6. 四大「Agent 赋能 Git」特色能力详细设计

### 6.1 AI 一键生成 Commit Message 与内置系统 Agent（`ag_git` · 阶段 1）

- **独立系统内置 Agent（`ag_git`「Git 助手」）**：与 `ag_forge`（锻造师）、`ag_triage`（分诊师）同级，统一由 `isSystemAgent` 识别（不进入常规任务/委派/会议/自动化执行名单，在「Agent 管理 → 系统内置」区域自由配置后端、API 预设、模型与思考强度，默认 `zcode` + `thinking: 'off'`）。
- **执行架构**（完全复用 `src/main/thinking-triage.ts` 双通路）：
  1. **快通路（优先，1–2 秒）**：读取 `ag_git`（或本次显式指定 Agent）配置，若已绑定 API 预设，直接调 `src/main/llm-client.ts` 的 `chatCompletion`（底层经 `systemFetch` 遵守系统代理）；
  2. **兜底通路（零额外配置）**：未绑预设时，走 `ag_git` 所配后端的单回合只读推理（`thinking: 'off'`，硬超时 30s，支持前端点击「停止」经 `AbortSignal` 取消）。
- **输入采集预算控制**：
  - 优先读取 `git diff --cached --stat` + `git diff --cached`；若暂存区为空则提示「当前无已暂存改动，已基于未暂存改动起草」；
  - 同时附带最近 5 条 `git log -5 --oneline` 让模型自动贴合当前仓库的提交风格（如 Conventional Commits 或中文简洁风）；
  - Diff 输入严格按字节裁剪至 `16 KB`（优先保留文件 stat 与前序 hunk，跳过 lockfile / 生成文件），避免浪费 Token 或打爆上下文。
- **提示词位置**：集中写在 `src/main/prompts/git.ts`（符合 `docs/PROMPTS.md` 与 `smoke:prompts` 规范）。
- **交互**：结果填入 Commit 输入框（高亮「AI 起草」角标），**绝不自动提交**，由用户微调确认后点击提交。

### 6.2 冲突一键「派 Agent 智能解决」（阶段 1）

这是替代 SmartGit 笨重三栏冲突编辑器的核心降维设计，覆盖**全部冲突场景**（集成分支合入、Pull、Merge、阶段 2 的 Rebase / Cherry-Pick）：

1. **冲突态识别与横幅（`ConflictBanner`）**：
   - `status.ts` 自动探测 `.git/MERGE_HEAD`、`REBASE_HEAD` / `rebase-merge` / `rebase-apply`、`CHERRY_PICK_HEAD`、`REVERT_HEAD` 与 `git diff --name-only --diff-filter=U` 冲突文件清单。
   - **针对集成分支合入冲突**：默认保持现有 fail-closed（先报告冲突文件清单并保持主线干净）；用户可点击 **「保留冲突现场并派 Agent 解冲突」**——此时以 `strategy: 'keep-conflict-for-agent'` 重新发起合并停留在冲突态，并立即自动派发解冲突任务。
2. **快捷处置三选一**：
   - 简单单文件冲突：单点 **「采用己方（Ours）」** / **「采用对方（Theirs）」** / **「在外部编辑器打开」**；
   - 复杂多文件逻辑冲突：一键点击 **「派 Agent 智能解冲突」**（可选执行 Agent，默认用当前仓库常用领队/工程师）：
     - 调用 `git-ui:dispatch-agent` 创建独立 Task（归属当前仓库），Prompt 由 `src/main/prompts/git.ts` 自动组装：包含冲突操作类型、源/目标分支与最近提交说明、完整冲突文件列表、硬约束（**逐一理解双方意图合并、严禁粗暴丢弃一侧逻辑、不得残留 `<<<<<<<` 标记、解决后按仓库 `AGENTS.md` 跑验证门，完成前只 `git add` 已解决文件、不要私自 push**）。
3. **闭环安全交接**：
   - 解冲突任务运行期间，该仓库 Git UI 顶部显示实时运行状态条，主检出写锁自动生效防人工误点；
   - 任务完成后，Git UI 自动刷新冲突清单与 Diff；用户快速核验最终变更后，一键点 **「完成合并（Continue / Commit）」** 即可收尾（若不满意也可一键 **「中止合并（Abort）」** 回到原状）。

### 6.3 Worktree & 集成分支全景审查合入台（阶段 1）

- **数据聚合（`integration.ts`）**：把 `inspectWorktrees(repoDir)`、`TaskStore` 中归属本仓的任务（含 `integration` 元数据）与 `IssueStore` 标题/标识联表，按状态分组展示：
  - **待合入集成分支**（`fallback_dirty` / `fallback_conflict` / 未合并集成结果）——醒目标签置顶；
  - **运行中 / 排队中隔离 Worktree**——显示执行中动效与只读锁徽章；
  - **已保留 / 已取消现场 Worktree**——支持查看改动或一键跳转任务详情清理。
- **核心操作闭环**：
  - 点击任一条目即进入 `IntegrationReviewPane`：顶部展示关联 Issue 编号、领队总结摘要、分支领先提交数、锁定双端 SHA；中部文件列表；底部全宽左右分栏 Diff；
  - 一键 **「合入当前分支（如 main）」**：
    - 若主工作区脏：内联提示「当前主分支有 N 处未提交改动」，点按钮直接跳到 Working Tree 提交或 Stash，清理完自动回到待合入提示；
    - 若发生冲突：直接展示冲突文件清单，提供「保留冲突并派 Agent 解决」；
    - 合入成功：自动更新任务集成状态、刷新主分支 HEAD 并给出提示。
  - 若审查发现改动有问题：提供 **「回到任务追问返工」** 一键直达该任务详情页。

### 6.4 选中改动 / 提交一键让 Agent 审查、解释或拆提交（阶段 1 预留出口 → 阶段 2 完整铺开）

所有动作统一通过 `git-ui:dispatch-agent` 复用 AgentDeck 原生 Task/Issue 体系（支持弹窗选 Agent 与微调指令后启动，产出留痕可追问）：

| 触发入口 | 动作 | 自动注入的上下文与约束 |
| --- | --- | --- |
| Working Tree 选中文件/全部改动 | **让 Agent 审查改动（Code Review）** | 注入 `git status` + 选中文件/全量未提交 diff 摘要；要求按严重度（阻断/隐患/建议）给出审查意见，**默认只读不改文件** |
| Working Tree 有多处杂糅改动 | **让 Agent 按逻辑拆分成多个提交** | 注入全部未提交文件清单与 diff 摘要；约束**严禁修改业务代码逻辑**，仅按独立职责分组 `git add` + 规范提交，每次提交后核验 `git status` |
| Log Graph 选中某次 Commit | **让 Agent 解释此次提交** | 注入 `git show --stat` + 核心 diff + 父提交信息；输出「改动目的 / 影响模块 / 潜在风险」 |
| Log Graph 选中某次 Commit | **基于此提交继续修改 / 修复** | 携带 Commit SHA 与变更文件清单创建开发任务 |

---

## 7. UI 信息架构与交互规范

### 7.1 导航入口与定向直达

1. **左侧主导航新增独立「Git」项**（位于「工作区」旁，使用 `GitBranch` 图标），当当前默认工作区存在「待合入集成分支」或「冲突」时显示克制角标；
2. **多点直达携带上下文**：在 `interaction-center.ts` 增加 `ui.openGit({ dir, mode?, focusTaskId?, focusBranch?, focusFile? })`：
   - 点击 `WorkspaceGitCard` → 直达该工作区的 Working Tree；
   - 点击任务详情 `RightDrawer` / `GitSummary` 或 `fallback_dirty/conflict` 横幅 → 直达该任务的集成分支审查视图。

### 7.2 主工作台布局线框

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ [仓库切换器: AgentDeck ▾] [⎇ main ↑2 ↓0] | [Fetch] [Pull▾] [Push] [Stash▾]   │
│                                          | [刷新] [⚙ Output]                  │
├──────────────────────┬───────────────────────────────────────────────────────┤
│ 左侧导航树 (240px)    │ 模式标签: [工作区变更 (5)] [集成分支审查 (2)] [提交图谱] │
│                      ├───────────────────────────────────────────────────────┤
│ ▾ AGENTDECK 联动     │ ┌─ 未暂存 / 未跟踪 (3) ────┐ ┌─ Commit ────────────┐ │
│   ● #42 feat-git  待合│ │ M src/main/git-ui/... [+]│ │ [✨ AI 起草提交说明] │ │
│   ○ #39 fix-lock  运行│ │ ? docs/plan/git.md   [+]│ │ ┌──────────────────┐│ │
│                      │ ├─ 已暂存 (2) ─────────────┤ │ │ feat(git): ...   ││ │
│ ▾ 本地分支            │ │ M src/shared/git-ui.. [-]│ │ └──────────────────┘│ │
│   ★ main        ↑2   │ │                          │ │ [ ] Amend 上次提交  │ │
│     feat/ui          │ │ [全部暂存] [✨ AI 审查/拆] │ │ [  提交到 main   ]  │ │
│ ▾ 远端分支 (阶段2)    │ └──────────────────────────┘ └─────────────────────┘ │
│   origin/main        ├───────────────────────────────────────────────────────┤
│ ▾ Tags / Stashes     │ Changes: src/main/git-ui/exec.ts  [左右分栏 | 统一内联]│
│   (阶段2)            │ [查找 /] [上一改动 ↑] [下一改动 ↓] [Hunk 暂存(阶段2)]  │
│                      │   12 │ - const old = ...   │   12 │ + const next = ..│
│                      │   13 │   return ok         │   13 │   return ok      │
├──────────────────────┴───────────────────────────────────────────────────────┤
│ ▸ Git Output · git status --porcelain=v2 -z (18ms · ok)      [备份补丁] [展开]│
└──────────────────────────────────────────────────────────────────────────────┘
```

### 7.3 关键渲染器设计细节

1. **左右分栏 Diff（`gitSideBySide.ts` + `GitDiffViewer.tsx`）**：
   - 将连续删除块与紧随的新增块配对成同高左右行（短侧补空占位行），上下文行左右双侧同步展示，保持双侧滚动天然对齐（单滚动容器双列表格/Grid 布局，零双滚动条不同步抖动）；
   - 共用抽离后的 `src/renderer/src/ui/shiki.ts` 异步着色（先出纯文本再渐进贴上语法高亮，大文件 0 卡顿）。
2. **Log Graph SVG 多轨泳道（阶段 2，`LogGraphPane.tsx`）**：
   - 纯函数 `computeCommitLanes(commits)` 放 `src/shared/git-ui.ts`：单趟扫描按 `parents` 分配/复用/回收泳道列号，输出每行 `{ col, colorIndex, incomingEdges, outgoingEdges }`，支持分页增量追加而不闪烁；
   - 定高行（如 `28px`）手写虚拟滚动，仅渲染可视区 + 上下 15 行缓冲区的 DOM 与 SVG 路径；
   - 泳道色全部走 `tokens.css` 新增语义令牌 `--git-lane-0` ~ `--git-lane-7`（暗色与浅色主题分别校准对比度）。
3. **Hunk 原始补丁引擎（阶段 2，`src/main/git-ui/patch.ts`）**：
   - 不从展示组件反拼文本；直接从 `git diff --no-ext-diff --no-color -U3` 原始字节流解析完整 `fileHeader` + 每个 `hunk` 的原始行（完整保留 `\r\n` / `\n` 与 `\ No newline at end of file`）；
   - 构造最小合法单 Hunk 补丁，通过 `stdin` 喂给 `git apply --cached --unidiff-zero`（未暂存→暂存）或 `git apply --cached -R`（取消暂存）或先备份补丁再 `git apply -R`（丢弃 Hunk），严格覆盖 Windows CRLF / 中文路径 / 重命名文件单测。

---

## 8. 三阶段施工计划、验收标准与验证门

项目发版遵循 `AGENTS.md` 规范：每个阶段作为独立可发布的 `MINOR` 版本里程碑（热更发版即可，无需 `--with-shell`）。

### 阶段 1：底座加固 + 每日最高频闭环（核心 MVP）

- **范围**：
  1. **底座与存量加固**：修复 `realignCleanWorktreeToHead` 幻影暂存精确校验、`mergeBranchIntoWorkdir` SHA 绑定与 abort 核验；落地 `src/main/git-ui/`（`exec`、`lock`、`guard`、`status`、`diff`、`commit`、`integration`、`sync`、`ai`、`output`）与 `src/shared/git-ui.ts`、`src/main/prompts/git.ts`、`src/main/ipc/git-ui.ts`、preload 桥接；
  2. **独立「Git」视图与跳转**：左侧主导航入口 + 工作区/任务详情定向直达；
  3. **Working Tree 完整闭环**：分离「已暂存 / 未暂存·未跟踪」双表、文件级 Stage/Unstage、带自动补丁备份的 Discard、用户身份 Commit/Amend、**AI 一键起草 Commit Message**；
  4. **左右分栏 & 统一 Diff**：抽离 `ui/shiki.ts`，完成 `GitDiffViewer`；
  5. **AgentDeck 联动与同步**：托管 Worktree & 集成分支全景审查台（SHA 绑定一键合入）、冲突横幅 + **一键采用己方/对方/派 Agent 智能解冲突**、顶部 `Fetch`/`Pull`/`Push`（支持取消）+ 底部 `Output` 抽屉。
- **新增专项测试**：
  - `scripts/smoke-git-realign-guard.mjs`：覆盖真实暂存 vs 幻影暂存防误删、SHA 漂移拒合、`merge --abort` 核验；
  - `scripts/smoke-git-ui-core.mjs`：覆盖 porcelain v2 `-z`（含中文路径、重命名、空格）、流式超 1MB 截断、托管树只读拦截、活跃任务守卫、仓库写锁串行化、Discard 补丁备份与恢复、非交互凭据不挂死；
  - `scripts/smoke-git-ui-ai.mjs`：覆盖 AI Commit Message 提示词与双通路降级、解冲突任务 Prompt 组装；
  - `scripts/smoke-ui-git-workbench.mjs`：渲染层左右分栏对齐纯函数与视图交互冒烟。
- **必过验证门**：`npm run typecheck`、`npm run build`、`npm run smoke:stage6`、`npm run smoke:worktrees`、`npm run smoke:auto-merge`、`npm run smoke:prompts`、`npm run smoke:ui`、`npm run check:architecture`、`npm run check:design -- --check-baseline`。

### 阶段 2：体验硬伤彻底修复 + 全面替代外部 Git 工具主力（Log Graph + 分支/Tag/Stash + Hunk + 多选/右键/可调分栏）

> **视觉与交互基准原型**：[docs/preview/git-workbench-v2.html](../preview/git-workbench-v2.html)（所有渲染层布局、配色、密度、右键菜单与拖拽分割条均以此原型为视觉对齐基准）。

- **A. 阶段 1 实机试用硬伤根治（P0 优先，必须全部闭环）**：
  1. **彻底解除「按钮全灰 / 过度锁死」**：
     - 修正 `src/main/git-ui/guard.ts`：`queued`（含待办/停放任务）绝不锁主检出工作区；即使存在 `running` 普通任务，**所有只读操作（Fetch / 查看状态与 Diff / 查看 Log Graph / AI Commit Message / 让 Agent 审查或解释）永远可用不灰掉**；主检出仅在瞬时 `gitOperation` 租约持锁期硬互斥，其余存在 `running` 任务时展示**非阻断黄色状态条**（对 `Checkout / Reset / Discard` 等高危写入在前端做确认提示即可），**托管 Worktree（`.agentdeck-worktrees/*`）保持严格只读**。
  2. **彻底修通目录授权与「+ 添加仓库」**：
     - 对齐 `workspace:gitSummary` / `workspace:listEntries` / `workspace:readFile` 的可信目录模型：用户当前工作区、`recentWorkspaces`、任务绑定目录及工具栏新增 **「+ 添加仓库」（调 `dialog:pick-dir`）** 开箱即用，取消导致「直达目录即拒访/反复弹原生框」的阻塞式授权弹窗断层；仍坚守路径越界校验、屏蔽复用池 worktree、托管 worktree 只读。
  3. **彻底修好「丢弃（Discard）」并移除强行备份**：
     - 根因修复：`src/main/git-ui/commit.ts` 移除 `git diff --name-only` 过滤（Windows `core.autocrlf` 下 CRLF 差异导致 `restoredCount: 0` 丢弃失效）；
     - 取消强行生成 2MB 补丁备份与冗余备份路径提示（同步移掉 `2MB` 大小拒单限制）：已跟踪文件经清晰二次确认后直接 `git restore --worktree`（支持对已暂存文件「丢弃全部改动」走 `git restore --staged --worktree`），未跟踪文件优先走 Electron `shell.trashItem` 进系统回收站（可从系统回收站找回，失败降级删除）。
  4. **文件多选 + 右键上下文菜单**：
     - Working Tree 与 Commit Files 列表支持单击、`Ctrl/Cmd+Click` 多选、`Shift+Click` 连续区间多选、`Ctrl+A` 全选，批量 `Stage / Unstage / Discard`；
     - 统一自定义右键菜单（`GitContextMenu`）：文件右键支持 `暂存/取消暂存`、`丢弃改动`、`加入 .gitignore`、`复制相对路径`、`在资源管理器中定位`、`✨ 让 Agent 审查/解释`；分支/提交/Stash 右键提供全套高频操作。
  5. **可拖拽调整各分区大小并持久化（`localStorage`）**：
     - 左栏宽度、上下（主区 vs Diff）高度比例、Working Tree 文件表 vs Commit 栏宽度、Log Graph 图谱 vs 提交详情栏宽度、Output 抽屉高度全部支持拖动分割条调整 + 双击复位。
  6. **界面信息密度与直观度重构**：
     - 三模式标签按 `提交图谱 (Log Graph)` / `工作区变更 (N)` / `集成分支审查 (M)` 呈现，**工作区干净时默认展示「提交图谱」**，彻底告别打开一片空白；
     - 文件行按「着色状态字母 + 加粗文件名 + 暗色父目录 + 行级 `+/-` 统计 + 悬停快捷按钮」排布，信息一目了然；
     - 顶部工具栏补齐 `+ 添加仓库`、分支胶囊、同步组、`+ 新建分支`、`Stash ▾`、`刷新`、`Output`。

- **B. 阶段 2 核心 SmartGit 主力功能**：
  1. **Log Graph 提交拓扑图（`src/main/git-ui/log.ts` + `src/shared/git-ui.ts` + `LogGraphPane.tsx`）**：
     - 分页拉取 `git log --date-order`（按提交时间排序，各分支按时间交错且子先于父；`200` 条/页，支持「全部分支 / 仅当前分支」、按消息/作者/Hash/分支实时搜索过滤）；
     - 纯函数 `computeCommitLanes` 计算多轨泳道与连线，`tokens.css` 增补 `--git-lane-0..7`（暗/浅双主题）；手写定高虚拟滚动 + SVG 泳道连线 + Ref 胶囊（HEAD/本地分支/远端分支/Tag/集成分支）；右侧展示提交详情、改动文件表（含 `+/-` 统计）与点击预览左右分栏 Diff。
  2. **完整分支 / Tag / Stash 管理（`src/main/git-ui/refs.ts`）**：
     - 左侧折叠树展示本地分支、远端分支、Tags、Stashes 与 AgentDeck 联动；
     - 支持新建/切换/重命名/删除分支、Merge/Rebase 到当前分支（遇冲突自动进入阶段 1 `ConflictBanner` + 一键派 Agent 解冲突）、创建/删除 Tag、Stash 保存（含 `-u` 未跟踪选项）/预览 Diff/Apply/Pop/Drop，以及将选中文件快捷加入 `.gitignore`。
  3. **历史提交右键操作**：
     - `Checkout`、`基于此提交新建分支`、`打 Tag`、`Cherry-Pick`、`Revert`、`Reset (Soft / Mixed / Hard)`（Hard 强制危险确认）、`复制完整 Hash`、`✨ 让 Agent 解释此次提交`。
  4. **Hunk 块级 Stage / Unstage / Discard（`src/main/git-ui/patch.ts` + `GitDiffViewer.tsx`）**：
     - 独立原始补丁引擎解析 `git diff -U3` 原始行（保留 CRLF/LF 与无尾行标记），经 `stdin` 调用 `git apply --cached --unidiff-zero` / `git apply --cached -R` / `git apply -R`；
     - `GitDiffViewer` 每个 `@@` Hunk 头部内联提供「暂存此块」「取消暂存此块」「丢弃此块」按钮。
  5. **AI Commit Message 提示优化**：
     - 未配 API 预设且后端不支持零工具只读 CLI 时，提供一键跳转「Agent 管理 → Git 助手」配置提示，同时支持扩展至通用非破坏提示或用户自定义预设。

- **新增专项测试**：
  - `scripts/smoke-git-ui-log-graph.mjs`：分页泳道算法、分叉合并拓扑、按作者/消息/Ref 检索、分支/Tag/Stash 全套真实仓 CRUD、Checkout/Cherry-Pick/Revert/Reset 与冲突保留；
  - `scripts/smoke-git-ui-patch.mjs`：Windows CRLF/LF、中文路径、无末尾换行、首尾 Hunk 暂存/取消暂存/丢弃 + 修复后 Discard（含 CRLF-only 变更与无 2MB 备份阻断）真实临时仓回归；
  - 更新 `scripts/smoke-ui-git-workbench.mjs`：覆盖 Log Graph、多选、右键菜单、可调分栏、Hunk 按钮与非阻断运行态提醒条。

### 阶段 3：深度协同与体验打磨（超越传统客户端）

- **范围**：
  1. **行级暂存（Line-level Stage / Unstage）**；
  2. **任意双 Commit / 双分支对比（Compare Refs）**；
  3. **单文件演进历史（File Log）与轻量 Blame**；
  4. **多仓库总览与一键批量 Fetch**（侧栏统一显示所有常用工作区仓库的实时分支/脏态/领先落后徽标）。

---

## 9. 评审确认结论（2026-12-14 已拍板）

1. **三阶段切分**：已确认按阶段 1 → 阶段 2 → 阶段 3 推进；
2. **「托管 Worktree 严格只读，主检出开放完整可写」安全边界**：已确认；
3. **AI Commit Message 调用策略**：已确认新增独立系统内置 Agent `ag_git`（Git 助手），与锻造师/分诊师同级可在 Agent 管理页配置后端/预设/模型，并沿用 HTTP 直连优先 + CLI 兜底双通路。
