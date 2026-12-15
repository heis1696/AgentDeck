# 「自动化」与「扩展」清晰定位与重构方案

> 关联视觉基准原型：[`docs/plan/automation-and-extensions-prototype.html`](./automation-and-extensions-prototype.html)（严格对齐 `src/renderer/src/tokens.css` 暗/浅双主题令牌，可直接在浏览器中点击交互验证）。
>
> 本文档针对用户拍板的两项定位方向，给出与 AgentDeck 现有代码库（v0.41.0）无缝衔接的领域边界、数据结构、主进程引擎、UI 交互与分阶段施工验收方案。

---

## 一、全盘信息架构：三权分立，终结定位重叠

重构后，AgentDeck 左侧主导航各板块边界彻底清晰：

| 导航板块 | 一句话定位 | 管什么 | 绝不越界管什么 |
|---|---|---|---|
| **工作台 / 看板** | 任务执行与交付主舞台 | Issue、领队派单、团队会议、阶段接力、Goal 验收 | 不存通用模板定义或 CLI 配置 |
| **工作区** | 项目上下文与**规矩/记忆** | 本地目录、开发规则（Rules）、避坑记忆（Memory） | 不管定时触发与外部工具包 |
| **Git** | 代码检视与集成分支 | 差异、行级暂存、双引用对比、Blame、worktree 集成 | 可作为「一键剧本」快捷入口，但不自带调度器 |
| **Agent** | 角色**大脑**与团队编制 | 人设 Prompt、后端/模型、思考协议、API 预设、团队演化 | 二期仅**引用**扩展库中的 MCP/Skills ID，不重复编辑定义 |
| **自动化** | **任务剧本 + 智能值班** | ① 高频可复用一键剧本（Playbooks）<br>② 带门控/配额护栏/运行历史的后台值班（Patrols） | 不管底层 CLI 工具调用钩子（如 `PreToolUse` shell 命令） |
| **扩展** | **能力资产中心（手脚军火库）** | ① 技能（Skills）与 MCP 的统一资产库 + 全 6 后端同步/纳管 + 在线发现<br>② 独立顶层扩展源管理<br>③ CLI 高级（Hooks / 插件）诚实收拢 | 不管定时任务或 Agent 人设 |

---

## 二、板块一重构：自动化 →「任务剧本 + 智能值班」（Playbooks & Patrols）

### 2.1 必须彻底根除的 4 项现存硬伤（见 `src/main/index.ts:1003-1035`）

1. **彻底取消「待定」警告与空目录空跑**：新建/编辑强制绑定有效工作区（提供最近工作区下拉 + 浏览选择器；剧本支持「运行时取当前激活工作区」显式选项，绝不静默掉进 `os.tmpdir()`）。
2. **消灭 `run_only` 黑洞**：引入独立的持久化运行历史台账（`automations/runs/<id>.jsonl`），哪怕不建 Issue，每次运行的摘要、状态、耗时、跳过原因、关联日志/Task 都在自动化页清晰可查。
3. **补齐完整编辑与调度重算**：支持编辑名称/Prompt/变量/工作区/Agent/调度规则/门控/产出策略；修改日程或重新启用时立即重算 `nextRunAt`。
4. **解决“本地桌面端不敢开定时 AI”的信任死结**：引入 **Git 变动门控（零变动零 Token 消耗）** + **订阅配额低水位自动熔断** + **降噪产出（仅发现异常才建 Issue + 告警）**。

### 2.2 领域模型演进（向后兼容旧 `automations/index.json`）

在 `src/shared/types.ts` 中平滑扩展 `Automation`（老数据缺省 `kind` 自动归一化为 `'patrol'`，`schedule` 自动由 `scheduleMinutes` 回填，零破坏迁移）：

```ts
export type AutomationKind = 'playbook' | 'patrol'

/** 剧本变量定义（提示词中用 {{key}} 占位，一键运行时弹窗填充） */
export interface PlaybookVariable {
  key: string
  label: string
  defaultValue?: string
  placeholder?: string
  required?: boolean
}

/** 值班调度计划 */
export type PatrolSchedule =
  | { mode: 'interval'; minutes: number }
  | { mode: 'daily'; hour: number; minute: number }
  | { mode: 'weekdays'; hour: number; minute: number } // 周一至周五

/** 变动门控：无变更跳过，避免空转烧订阅额度 */
export type PatrolChangeGate = 'always' | 'git_new_commit' | 'git_dirty_or_commit'

/** 产出降噪策略 */
export type AutomationOutputMode =
  | 'always_issue'     // 每次执行均建 Issue（对应旧 'issue'）
  | 'issue_on_alert'   // 仅当结果命中告警/问题时建 Issue + 桌面通知；正常通过仅写巡检历史
  | 'log_only'         // 仅写入自动化运行历史（升级旧 'run_only'，界面完整可见）

export type AutomationRunStatus =
  | 'running'
  | 'ok'                 // 巡检通过 / 执行完成（无告警）
  | 'alert'              // 发现问题（已按策略建 Issue / 通知）
  | 'failed'
  | 'skipped_no_change'  // Git 变动门控命中：零 Token 消耗跳过
  | 'skipped_quota_low'  // 订阅配额熔断跳过

export interface AutomationRunRecord {
  id: string
  automationId: string
  startedAt: number
  finishedAt?: number
  status: AutomationRunStatus
  trigger: 'schedule' | 'manual'
  workdir: string
  taskId?: string
  issueId?: string
  /** 变动门控指纹（如 HEAD sha 或 dirty hash） */
  gitFingerprint?: string
  /** 简明结论（<= 400 字，直接在运行历史卡片展示） */
  summary: string
  error?: string
}

export interface Automation {
  id: string
  kind: AutomationKind
  name: string
  description?: string
  prompt: string
  /** Patrol 必填有效目录；Playbook 允许 '__active_workspace__' 表示运行时跟随当前工作区 */
  workdir: string
  agentId?: string
  thinking?: AgentThinking
  /** Playbook 专属：入参变量与收藏置顶 */
  variables?: PlaybookVariable[]
  pinned?: boolean
  /** Patrol 专属：调度、门控、配额护栏 */
  schedule?: PatrolSchedule
  /** 保留向后兼容旧版 smoke / 持久化读取 */
  scheduleMinutes: number
  missedPolicy?: 'skip' | 'run_once'
  changeGate?: PatrolChangeGate
  /** 订阅配额保护：命中对应档位（默认 'tier3' 告急）自动熔断跳过；'off' 关闭 */
  quotaGuard?: 'off' | 'tier2' | 'tier3'
  outputMode?: AutomationOutputMode
  /** 保留向后兼容字段 */
  output: 'issue' | 'run_only'
  enabled: boolean
  createdAt: number
  updatedAt?: number
  lastRunAt?: number
  nextRunAt?: number
  lastStatus?: AutomationRunStatus
  lastGitFingerprint?: string
}
```

### 2.3 主进程核心引擎机制

1. **Git 变动门控（`src/main/automation-engine.ts` 新建）**：
   - `git_new_commit`：执行轻量化 `git rev-parse HEAD`（<20ms），与 `automation.lastGitFingerprint` 比对一致则直接记一条 `skipped_no_change` 运行记录、推进 `nextRunAt`，**完全不拉起任何 CLI、零 Token 消耗**。
   - `git_dirty_or_commit`：比对 `HEAD` + `git status --porcelain` 短 SHA-256；仅在仓库确实发生新提交或文件改动时放行。
   - 手动点击「立即运行」默认绕过变动门控（但会在按钮旁提示“本次将忽略无变动跳过直接执行”）。
2. **订阅配额熔断**：
   - 查询当前 `SubscriptionManager` 快照（结合 `automation.agentId` 对应后端 provider），若命中 `quotaGuard`（默认 `tier3` 告急或账号过期），自动跳过本次值班、记录 `skipped_quota_low` 并推送温和 toast，绝不在余量告急时后台偷跑。
3. **「仅异常建 Issue」降噪协议（`issue_on_alert`）**：
   - 运行该模式时，自动在提示词尾部追加轻量结构化裁决尾注：要求 Agent 在回复末尾给出一行 `[PATROL_VERDICT: OK]` 或 `[PATROL_VERDICT: ALERT | 一句话摘要]`；
   - 执行结束在 `task-finalizer` 钩子中解析：
     - `OK`：仅回写 `AutomationRunRecord(status='ok')`，**不往看板塞垃圾 Issue**；
     - `ALERT`（或任务失败 / 未返回明确 `OK` 保守兜底）：自动升格为正式 Issue（标签 `automation`、`alert`）并发送桌面通知！
4. **运行历史落盘与清理**：
   - `automations/runs/<automationId>.jsonl` 采用追加写 + 超过 80 条自动压缩保留最新 50 条，不拖慢主 `index.json` 读写。
   - `Task` 可选挂载 `automationId` / `automationRunId`，看板筛选与运行历史双向直达。
5. **剧本联动入口**：
   - 自动化页「一键剧本」卡片、`Ctrl+K` 命令面板（输入剧本名直接触发）、以及 Git 工作台顶部快捷动作均可调用已收藏剧本。

### 2.4 页面结构（对齐原型）

- **页头**：`自动化` + 分段导航 `一键剧本` | `智能值班` | `运行历史` + 右侧主按钮 `＋ 新建剧本` / `＋ 新建值班`（不再出现「待定」徽标与劝退提示）。
- **一键剧本 Tab**：内置精选高价值模板（发版前全检、近期改动风险审计、文档/契约漂移巡检、重构前多视角会诊）+ 用户自建剧本网格；每张卡片展示目标工作区、执行 Agent、变量胶囊、收藏星标、编辑与 **「立即运行」**（含变量则弹紧凑填参窗，无变量一步直跑）。
- **智能值班 Tab**：顶部紧凑健康条（启用中 N · 近期零消耗跳过 M · 待处理告警 K），每条值班行展示日程徽标、工作区、Git 门控徽标、配额护栏、降噪模式、**最近 7 次微缩状态点（绿/琥珀/红/灰）**、启停开关、立即运行、编辑、历史抽屉与删除。
- **运行历史 Tab**：跨自动化时间线（可按状态/名称筛选），每行直接显示结论摘要、耗时、跳过原因（如“HEAD 未变化 · 零 Token 消耗”），关联了 Issue/Task 的条目一键跳转详情。

---

## 三、板块二重构：扩展 →「能力资产中心」（Capability Hub）

### 3.1 解决现存四大核心痛点

1. **终结“源管理藏在插件页”的扭曲路径**：把 `SourceManager` 提升为扩展页头右上角的独立 **「扩展源管理」抽屉/弹窗**（附角标显示源数量与可同步数），技能发现与插件市场统一消费同一数据层。
2. **补齐全 6 后端能力映射，拒绝装聋作哑**：清晰呈现 `Claude Code / ZCode / Codex / Antigravity (agy) / OpenCode / DSH` 六个后端的真实适配能力，能同步的全接上，确实不支持的透明标示，不留黑盒。
3. **落地 `EXTENSIONS-HUB §8.8`（融合 `cc-switch` 顺手体验）**：
   - 技能 & MCP 列表行尾引入 **行内 CLI 矩阵开关组**（一键点亮/熄灭同步，outdated 显示琥珀刷新角标），高频操作零跳转；
   - 补齐 `skills:search-online` / `skills:install-online` / `skills:open-external` 主进程实现（preload 契约已冻结在 `src/preload/index.ts:431-435`），技能发现区支持 **「我的扩展源 | `skills.sh` 在线目录」** 双源卡片网格 + README 外链；
   - 新增 **「扫描本机 CLI 纳管（反向导入）」**：一键扫描各 CLI 已有技能目录与 MCP 配置，把用户原本配好的资产安全收入 `~/.agentdeck` 统一管控，不再要求手工重抄一遍！
   - MCP 新增 **「粘贴 JSON 片段导入」**（直接兼容 Claude/Cursor/MCP 官方文档里的 `mcpServers` JSON）与 **一键连通性探测**（脱敏不泄 env 密钥）。
4. **收拢弱项、诚实分级，并为二期 Agent 装配留好接口**：
   - Tab 从 4 个平级瘦身为 **「2 主 + 1 高级」**：`技能（Skills）` | `MCP 工具` | `CLI 高级（Hooks & 插件）`；
   - 在「CLI 高级」顶部明示适用范围（Hooks：Claude / ZCode；插件完整装卸：Claude，ZCode/Codex 为本地盘点），并为 Hooks 增加实用预设模板（如保存后格式化、提交前跑单测），消除空白门槛。

### 3.2 全 6 后端能力适配矩阵（精确到真实配置位）

| 后端 | Skills 同步目标 | MCP 同步目标 | Hooks / 插件 | 二期：会话级按需 MCP 注入（Agent/工作区挂载） |
|---|---|---|---|---|
| **Claude Code (`claude`)** | `~/.claude/skills/<name>` | `~/.claude.json` → `mcpServers` | Hooks ✅ · 插件装卸/启停 ✅ | ✅ 已有 `--mcp-config <tmp.json>` 管线（`claude.ts`） |
| **ZCode (`zcode`)** | `~/.zcode/skills/<name>` | `~/.zcode/cli/config.json` → `mcp.servers`（严格 canonical） | Hooks ✅ · 插件只读盘点 | ⚙️ 视 ZCode protocol 会话级 MCP 支持评估 |
| **Codex (`codex`)** | `~/.codex/skills/<name>` | `~/.codex/config.toml` → `[mcp_servers.<name>]` | 插件缓存盘点 | ✅ 已有 `-c mcp_servers.*` 注入管线（`codex.ts`） |
| **Antigravity (`agy`)** | 经 `~/.agents/skills` + 可选 `~/.gemini/antigravity/skills`（按本机实测核验） | 经 `.agents/mcp_config.json` overlay（会话级优先）或用户级 `mcp_config.json` | 不适用（透明标灰） | ✅ 已有 `.agents/mcp_config.json` overlay 管线（`agy.ts`） |
| **OpenCode (`opencode`)** | 经 `~/.agents/skills` / `~/.config/opencode/skills`（实测核验） | `~/.config/opencode/opencode.json` → `mcp`（适配其 schema） | 不适用（透明标灰） | ⚙️ 可按需经配置覆盖扩展 |
| **DSH (`dsh`)** | 经 `~/.agents/skills` | 暂不写入全局（视 dsh ACP 配置演进） | 不适用（透明标灰） | 暂不适用（透明标灰） |
| **跨工具中立位 (`agents`)** | `~/.agents/skills/<name>`（Open Standard，同时服务多个现代 CLI） | — | — | — |

> **工程红线（继承自 `docs/EXTENSIONS-HUB.md`）**：所有用户级配置文件写入前必须先生成 `.agentdeck-bak` 首次备份、走原子 tmp+rename、严格白名单字段校验不破坏其它无关键；`agy` / `opencode` 具体用户级路径在 Phase 1 施工前先用本机实机配置核实再落盘（不盲猜未验证路径）。

### 3.3 二期闭环：衔接 Agent Studio 与工作区（按需能力装配）

这是 AgentDeck 相比纯配置同步工具（如 `cc-switch`）的**核心护城河**：
- **问题**：把 15 个 MCP 服务器全写进 `~/.claude.json` 会让每次会话白白吃掉数万 Token 的工具 Schema 上下文！
- **解法**：
  1. 在 `Agent`（`src/main/agents.ts`）新增可选字段 `attachedMcpServers?: string[]`（引用 `~/.agentdeck/mcp/` 中的名称），以及工作区级可选默认能力包；
  2. 在 `AgentStudio` 侧栏新增「能力装配」卡片（勾选该角色需要哪些 MCP，并标明当前后端是否支持会话级注入：`claude / agy / codex` 原生零污染注入！）；
  3. 在 `runner.ts` 拼装后端会话参数时，除了内置的 `agentdeck` 委派 MCP 外，自动把 `agent.attachedMcpServers` 解析出的定义随会话临时注入（`claude.ts` 写入同一临时 `--mcp-config` JSON、`agy.ts` 写入同一 overlay `.agents/mcp_config.json`、`codex.ts` 追加 `-c mcp_servers.<name>.*`）；
  4. 在扩展页「MCP 工具」中，每个服务器卡片可直接看到 **「已按需装配给：前端工程师、QA 审查员」** 徽标，实现扩展库 ↔ Agent 团队的真正联动！

---

## 四、推荐分阶段施工路线与验证门

建议分 **3 个独立可验收里程碑** 推进（每个里程碑均可由领队拆分为主进程 + 渲染层并行子单交付）：

| 阶段 | 范围 | 核心交付与验收门 |
|---|---|---|
| **M0（立即 · 等你的视频）** | **开屏动画「极光指挥甲板」** | ① 接入你生成的 AI 视频（FFmpeg 压制 2–3.5MB）<br>② 落位 `index.html` + `splash.ts` + `App.tsx` + `SettingsView.tsx`（模式切换与预览）<br>③ 验证：`typecheck`、`build`、`perf-runtime`（确认 `splashRemoved=true` 零泄漏） |
| **M1（核心重构一）** | **自动化：任务剧本 + 智能值班** | ① `types.ts` + `automation-store.ts` + `automation-engine.ts`（编辑、日程、Git 变动门控、配额熔断、异常建 Issue、运行历史 jsonl）<br>② `AutomationView.tsx` 三段式重构 + 命令面板快捷运行剧本<br>③ 验证：`typecheck`、`build`、`smoke:stage6`、`smoke:automation`（扩写全场景）、`smoke:ui`、`check:design` |
| **M2（核心重构二）** | **扩展：能力资产中心（Phase 1 + 2）** | ① 落地 `skills.sh` 在线搜索/安装与外链 IPC + 反向扫描纳管本机 CLI 已有 Skills/MCP + 独立顶层源管理抽屉 + MCP JSON 粘贴与连通性探测<br>② 补齐 6 后端目标映射 + 行内 CLI 矩阵开关 + 收拢「CLI 高级（Hooks & 插件）」<br>③ Phase 2：打通 `Agent.attachedMcpServers` 在 `claude / agy / codex` 的会话级按需注入与 AgentStudio 勾选联动<br>④ 验证：`typecheck`、`build`、`smoke:skills`、`smoke:extensions`、`smoke:ui`、`check:design`、`check:architecture` |
