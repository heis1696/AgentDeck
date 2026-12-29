# Agent HUD 深度拆解与 AgentDeck 全维度对标报告（AGENT-HUD-TEARDOWN）

> 📦 **档案（2026-12-29 v2 联合深化版）**：外部项目源码拆解与 AgentDeck 架构/体验双轨对标档案，长期可查（**仅深化调研文档，不代表已立项施工**）。
> **写于** 2026-12-29 ｜ **协同方式**：4 路源码并行拆解（审码判官 / Claude三小姐 / H基米 / ZCode-flash编程）+ 双顾问深度交叉对标（Astra大人：底盘/后端/Windows/配额账本/可靠性/门禁；Claude大小姐：悬浮体验/可观测/前端性能/创新生态）+ N基米统筹核验。
> **审阅基线**：AgentDeck `4e08d12` × `jazzenchen/agent-hud-open` `0066779`（GitHub 2,218 Stars，Apache-2.0，本地副本 `teardown/repos/agent-hud-open`，已 `.gitignore`）。
> **路径缩写**：`H/` = `teardown/repos/agent-hud-open/src/`，`A/` = `H/crates/agents/src/`，`P/` = `H/crates/platform/src/`，`C/` = `H/crates/core/src/`，`M/` = `H/crates/messaging/src/`；`D/` = `src/main/`，`B/` = `src/main/backends/`，`R/` = `src/renderer/src/`。
> **证据边界**：全篇结论基于双方静态源码通读与交叉核对，未运行原生构建、CLI 实机并发实验或性能剖析；凡涉及多屏拔插/休眠/DPI、内存收益、IPC 实际占比等需实机验证的项，均显式标注 **【待实测】**。

---

## 0. 执行摘要、核心判断与勘误留痕

### 0.1 核心判断

1. **底盘主线**：Agent HUD 最值得学习的不是“重写为 Tauri/Rust”，而是**外部客户端兼容性工程、发送前持久化凭证、账户采集刷新纪律与跨端契约治理**；而 AgentDeck 在**受控执行身份、任务/Run 归属、跨 Run 恢复、`EventGate` 代际门禁与 worktree 交付闭环**上已经领先。最高 ROI 的方向是补齐两者交界处的可靠性缺口。
2. **体验主线**：最该学的是**注意力分发**（不漏审批、不抢焦点、防闪烁状态规则）与**数据刷新纪律**（窄通道推送、单飞合并、失效精准控制、倒计时前端驱动），而不是 Notch、Bot 形象或近万行的可编程 HUD 布局语言。
3. **三条贯穿主线**：
   - **每个副作用如何证明已发生**（发送前凭证、`not_sent / rejected / accepted / uncertain`、摘队持久化、分批回灌确认）；
   - **每次观测究竟属于哪个账户与会话**（凭据路径 ≠ 账户身份、窗口级观察时间、切号隔离、多任务独立 `brokerId`、`agy` 会话 ID 串单防护）；
   - **每个后端在当前版本与 OS 上实际能做什么**（版本/OS/动作统一能力裁决、Windows Shim 与独立传输排空统一）。

### 0.2 相比初版档案的 12 处源码复核勘误

经双顾问逐行复核双方源码，本版修正以下初版表述偏差：

| 原表述 | 源码复核真相 |
|---|---|
| `agy 1.5.17–1.5.23` 均已实证接管 | HUD 源码声明受影响范围为 `1.5.17–1.5.22`，实验仅列出 `1.5.18 / 1.5.21 / 1.5.22 / 1.5.24`（Linux ARM64 隔离容器 + mock API）；`1.5.23` 缺直接证据，Windows 无实机复现。 |
| HUD 在 `messaging.begin` 落盘 `Attempt` | 三段锁分离在 `M/deliver.rs`（释放全局锁在 `H/crates/host/src/messages.rs:215-245`）；**发送前持久化 `Attempt(Uncertain)` 在更底层的 `P/delivery/sending.rs:66-94,143-182` 与 `journal.rs:221-235`**。 |
| AgentDeck `dispatch-ledger.ts` 仅记录指纹 | 顶部注释仍为 P-1 口径，但 P-2 已在 `D/execution/child-spawner.ts:751-795` 与 `D/runner/dispatch-reconcile.ts:95-158` 真正用于 `requestKey` 对账、接管与复用旧子单。 |
| AgentDeck 缺少配额失败保留旧值 | `D/subscriptions/manager.ts:665-690` **已有**旧值保留、外部快照与 `checkedAt / lastCheckedAt`；真缺口是窗口级观察时间、并发单飞、OAuth 串行、硬冷却与切号隔离。 |
| AgentDeck 缺少 Windows stdout 排空防护 | `B/cli-common.ts:341-381` 已有 `close` 优先与 1s 有界等待；真缺口是 ZCode / DSH ACP / Pi RPC / Codex 探测 4 条独立传输未统一该原语。 |
| 建议首次引入逐文件体量基线 | AgentDeck **已有** `file-growth` 检查（`scripts/architecture-check.mjs:284-295` + `scripts/baselines/architecture-structure.baseline.json` 默认 1000 行 + 逐文件例外），应补防放宽与自动收缩提示。 |
| AgentDeck 每个 Run 必然更换 MCP Token | 常驻会话存在复用 Token 并受控重绑新 Run 的路径（`D/mcp-delegation-server/server.ts:164-177`、`D/runner.ts:2410-2415`）。 |
| HUD 指针采样「500ms 空闲」 | `500ms` 仅用于**窗口不可见**；可见且远离是 `32ms`，拖动或 64pt 近场是 `16ms`（`H/crates/host/src/hud/input.rs:249-267`）。 |
| HUD Windows 置顶自愈靠 `WM_DISPLAYCHANGE` | 实际靠 **3 秒轮询**（`H/crates/host/src/screens/windows.rs:1-6`、`coordinator/worker.rs:88-93`）；隐藏窗收到的 DWM/Display/Power 事件仅写 `hud-windows.log`。 |
| `SubagentTimeline` 叠加改动行；70%/90% 控制呼吸；动态工具每 15s 推 `list_changed` | 时间线叠加的是**新增 token 与费用**（`subagent-lanes.ts:122-128`）；70%/90% 仅管颜色，呼吸周期由活跃状态定（3s/7s，`HUDGlow.tsx:139`）；MCP 每 15s 轮询、**有差异才推 `list_changed`**（`H/apps/mcp/src/index.ts:262-271,319-328`）。 |
| 浏览器拾取生成「唯一」选择器；LAN `nearby` 拦配对 | `describe.js:75-101` 最多 5 层且**未校验唯一性**，也无通用 React 源码定位；开源 `lan` 中 `nearby` 仅算好传给扩展，配对路由**未做拦截**（`lan/src/server/connection.rs:35-38,102-125`）。 |
| 桌宠可作为草稿迁移目标；`FloatWindow` 为桌面窗 | AgentDeck 桌宠已在 v0.27.0 移除（`7bfb3c6`，`docs/README.md:30` 已滞后）；`R/ui/FloatWindow.tsx:9-17` 是详情页内浮窗而非桌面窗。 |

---

## 1. 一句话定位、代码体量与 Open-Core 切分真相

**一句话定位**：Agent HUD 是基于 **Rust 核心引擎 + Tauri 2 原生无焦点浮层 + React 前端** 的「多 Coding Agent 统一观测台、审批枢纽与点对点消息总线」——不接管任务看板或 Git worktree，而是自动发现本机正在运行的各类 CLI/IDE/桌面 Agent，把状态、配额/Token 账本、审批卡片与跨 Agent 消息收敛到屏幕边缘悬浮条与跨端工作台。

- **代码规模**：`1,339` `.rs` + `342` `.ts` + `296` `.tsx` + `41` `.mjs`；注册表声明 **38 个 Agent 描述符**（31 个声明日志/会话来源）。
- **Open-Core 切分边界**（锚点在 `H/crates/host/src/extension.rs:89-154` 的 `ProductExtension` trait）：

| 能力域 | 开源仓（`agent-hud-open`，Apache-2.0） | 闭源商业发行版（经 `ProductExtension` 注入） |
|---|---|---|
| 多 Agent 采集、SQLite 账本、配额与回本统计 | **全量包含**（`core / agents / platform / runtime`） | 共用 |
| 桌面三端原生悬浮 HUD、Bot 动画、JSON 布局草稿 | **全量包含**（`host / hud / packages/*`） | 共用 |
| 本地 Hook 审批/提问、MCP 点对点消息 | **全量包含**（`messaging / apps/mcp / apps/acp`） | 追加少量远程控制策略（如 `remote/control/late_steer.rs`，`docs/agent-messages.md:145`） |
| 浏览器视觉拾取扩展 & 跨平台安装器 | **全量包含**（`apps/browser-extension / apps/installer`） | 共用 |
| 局域网手机共享（`crates/share` + `crates/lan`） | **仅只读投影 4 类数据**：`device`、`readings`、`usage`（30 天 15 分钟桶）、`consumer`；挂载 `LanServer` 传空路由 `Ok(None)`（`share/worker.rs:105-246`），**不含对话与远程控制** | `shares_with_phones() == true` 时关闭开源 `PhoneShare`，经 `conversation_sink / exchanges` 共享完整 `session / turn`，并向 `LanServer` 挂载 `POST /v1/prompt`、远程审批与 Web 工作台 |
| 浏览器 Web 工作台（`Open workbench`） | 仅保留入口枚举 `WebRoute::{Local,Tailscale,Remote}` 与 `WebState`（`extension.rs:53-70`） | 注入本机 / Tailscale / Relay Web 工作台服务端 |
| Agent HUD Remote（iPhone / Watch 外网） | 不含 | 私有 iCloud 端到端加密同步（密钥存 iCloud Keychain）+ 公网 Relay + iOS APNs Live Activities（`docs/data.md:7-10`） |
| 自动更新客户端 | 仓根有 `updates/beta.{json,xml}` 工件，但开源壳**未依赖 `tauri-plugin-updater`** | 经 `ShowUpdate` 回调注入更新提醒（`extension.rs:40-49`） |

---

## 2. 真实依赖拓扑（全无环）

### 2.1 Rust Workspace（11 个 crate + 桌面入口 = 12 成员 + 独立 ACP workspace）

核对根 `Cargo.toml:1-32` 与各 `src/crates/*/Cargo.toml`，生产与测试依赖均无环：

```text
                       desktop/src-tauri
                              │
                             host
            ┌──────────┬──────┴──────┬──────────┐
            ▼          ▼             ▼          ▼
        messaging   runtime        share       hud
          │   │      │   │           │          │
          │   └──┬───┘   │           ▼          │
          │      ▼       ▼          lan         │
          │   platform  core ◄──────────────────┘
          └──────┴───┬───┘
                     ▼
                   agents ──▶ l10n
```

- **底层叶子**：`l10n`、`lan` 无内部依赖；`engine → runtime` 为独立 CLI/中继入口。
- **独立 ACP workspace**（`Cargo.toml:5`、`H/apps/acp/Cargo.toml:1-19`）：因 ACP SDK 会开启 `serde_json/preserve_order`，单独隔离 workspace 防止 Cargo feature unification 污染主程序全仓 JSON 键序。
- **文档滞后点**：`docs/platform-architecture.md:10-32` 省略了 `platform → core, agents`；第 69 行仍写 Windows 未实现 PID 存活检查，实际已在 `P/os/windows/process.rs:191-229` 落地（含创建时间防 PID 复用）。

### 2.2 TypeScript Packages（6 个共享包 + 4 个应用）

核对 `pnpm-workspace.yaml:1-5` 与各 `package.json`，依赖单向无环：
- `@agent-hud/protocol`（叶子：纯类型 + 被 Rust `include_str!` 的 `capabilities.json` / `hud-defaults.json`）→ `ui` / `engine-client` → `hud` → `app` → `apps/desktop`（dev 依赖 `vite-config → engine-client`）；
- `apps/mcp → engine-client, protocol`；`apps/browser-extension` 独立零构建 JS；`apps/installer` 排除在 pnpm workspace 外。

---

## 3. 核心数据引擎、订阅配额与本地账本对标

### 3.1 Agent HUD 数据引擎与统一状态机

- **增量日志摄取与断点**（`C/ingestion/scan.rs:102-275,357-428`、`C/ingestion/lines.rs:29-74`、`C/source_db/scan.rs:244-268`）：
  - 按 `(path, reads_as)` 去重覆盖 JSONL、压缩归档与 SQLite/cursor 源；JSONL 从持久化字节 `offset` seek，尾部半行不推进有效 offset，解析态写入 `ingestion_logs.payload/head` 与计量事件、会话映射**同 SQLite 事务提交**。
  - 文件变短、等长但 `mtime` 改变、解析器版本升级触发重读；Codex 明文转压缩归档自动迁移 checkpoint 与归属（`C/compressed.rs:116-186`）；Windows 遇独占锁按 `30s → 5min` 退避（`C/ingestion.rs:49-79`）。**缺陷**：同路径换入更大的新文件可能从旧 offset 续读；JSONL 入口未剥离 UTF-8 BOM，带 BOM 首行判无效 JSON（`lines.rs:29-60,104-107`）。
- **去重账本（SQLite WAL）**：Claude 按 `message_id → request_id → 行 offset`，Codex 按行 offset，经 64 位 FNV-1a 哈希为 `usage_meter_event(contribution, event_key)` 主键，同键修正走 upsert（`A/claude/usage.rs:104-113`、`A/codex/usage.rs:133-145`、`C/database/schema.rs:22-88`、`metering/writes.rs:174-192`）。SQLite **只存计量与 checkpoint，不存会话全文**（展示详情走 24 条 / 24 MiB LRU）。
- **统一会话状态机**（`A/transcript/session_state.rs:7-85`、`C/presentation.rs:195-214`、`A/claude/processes.rs:224-242`）：`running / waiting / idle / unverified` 四态；无回合开始证据 2 分钟静默，明确运行中/子 Agent/未答问题 30 分钟衰减；叠加 Hook/审批与 Claude `sessions/<pid>.json` 双向修正。
- **采集编排**（`P/file_changes.rs:12-155`、`P/accounts/{worker,schedule,http,settle}.rs`）：`notify` 只汇总脏路径+唤醒，失败 `5s → 300s` 重试并降级 3s stat-only 巡查 + 5min 全量对账；账户采集共用 `CollectionGate`，失败 60s 指数退避（普通上限 15min / 暂态 5min），严格遵守 `Retry-After`（秒数或 HTTP 日期，上限 1h，**手动刷新亦须等待**）。

### 3.2 订阅配额采集深度对标（P1：补齐协调、新鲜度与切号隔离）

**AgentDeck 现有基础**：`D/subscriptions/manager.ts:136-155,228-240,658-711` 已有外部快照、失败保留旧 quota、`checkedAt/lastCheckedAt` 与分窗口预警。
**真实缺口**：`D/ipc/subscriptions.ts:58-63,84` 的定时与手动刷新无账户级在途合并、无 OAuth 串行、无端点硬冷却，且 `D/automation-engine.ts:287-321` 会因任一同厂商账户异常熔断自动化。

#### 四层刷新治理（不照搬 HUD 的全局一把锁，保留跨厂商并发）
落点：`D/subscriptions/manager.ts`、`D/subscriptions/types.ts`、`src/shared/subscriptions.ts`、`D/ipc/subscriptions.ts`、`D/automation-engine.ts`（**P1 / M**）：
1. **单飞合并**：同一账户、同一凭据代际的并发刷新共享同一 Promise。
2. **OAuth refresh 串行**：防止并发刷新竞争旋转令牌。
3. **端点硬冷却 `retryAt`**：按厂商/端点/账户记录，手动刷新同样遵守 `Retry-After`（≤1h）。
4. **提交前校验与字段补齐**：提交前核验账户仍存在、凭据代际未变、观察时间未倒退；新增窗口级 `observedAt`、`lastAttemptAt`、`retryAt`、`staleReason`、`source`；同步收紧 `automation-engine.ts:287-321`，按目标账户与观测新鲜度判熔断而非同厂商一刀切。

#### 六厂商采集对照与改造路径

| 厂商 | AgentDeck 现状 | HUD 参考 | 优先级与改造建议 |
|---|---|---|---|
| **Claude** | `manager.ts:743-763` 直调 OAuth usage（固定客户端标识） | `A/claude/account.rs:1-14` 优先读 1 分钟内本地 usage record，否则起 `claude -p` 发 `control_request get_usage`（附 `disableAllHooks`，`engine_usage.rs:65-82`） | **P1 / M**：本地登录优先读原生记录或调自身引擎，核对账户身份，降低私有接口漂移风险 |
| **Codex** | `manager.ts:766-778` 直调 usage（固定 Mac 客户端标识，`constants.ts:27`） | `A/codex/account.rs:1-6,194-224` 经 `app-server` 同步读账户与 `rateLimits` | **P1 / M**：复用 Codex RPC 客户端增设原生配额 reader，保留托管账户独立采集 |
| **Antigravity** | `manager.ts:781-825` 先读套餐再遍历模型额度，401 刷新、429 停遍历 | `A/antigravity/account.rs:290-305` 区分本机服务与 `/usage`；`A/access.rs:107-119,151-166` 风险门控 | **P0 审计 + P1 / M-H**：收敛凭据来源与风险版本，原生命令服从 `agy` 启动协调器 |
| **GLM** | `manager.ts:828-848` 区分国内外、裸 Auth、处理 HTTP 200 业务失败 | `A/zcode/account/coding_plan.rs:19-21`、`A/coding_plans/mod.rs:84-87,146-166` | **P1 / S**：保留现有 HTTP reader，补身份、空结果与地域契约 |
| **DeepSeek** | `manager.ts:851-860` 只读余额，`quota-parsers.ts:300-322` 返 credits + 空 windows | `A/deepseek/balance.rs:1-24` 同查余额 + 平台账号来源 | **P1 / S**：余额与百分比窗口分型，避免空窗口被误判采集失败 |
| **Kimi** | `manager.ts:863-876` 顺序试两地域端点，仅 401/403 停 | `A/coding_plans/mod.rs:146-166,273-282` 绑定服务器/地域/计划归属 | **P1 / S**：绑定账户地域，429 立即入冷却，杜绝跨端点无效重试 |

**两个隐性账户风险必须补防**：
1. **凭据路径 ≠ 账户身份**：`D/subscriptions/credentials.ts:51-62,74-85` 存在以本地凭据路径为账户 ID 种子，配合 `manager.ts:143-152` 恢复快照，同路径切号后可能错误继承旧额度/套餐。应加身份指纹与代际，切号即丢弃旧快照。
2. **HTTP 200 ≠ 配额有效**：`D/subscriptions/quota-parsers.ts:65,135,224,281` 可返回空窗口但 `manager.ts:671-682` 仍记 `ok`。应让 reader 返回 `valid / partial / empty / unavailable` 明确结果（余额模式单独成立）。

### 3.3 本地账本、五类 Token、整数计价与回本倍数对标

**AgentDeck 现有基础**：`D/billing.ts:33-78` 已有单飞、快照缓存、所有权计数、重试任务排除、旧结果保留；`D/billing-native.cjs:23-103` 已使用 `node:sqlite` 只读 WAL、Codex 累计差分、Claude 按 message ID 去重（**注：`:184-188` 尚未覆盖 Pi**）；`D/event-log.ts:96-153` 已有事件身份与半写入治理；`B/codex-session-reader.ts:213-250` 已有实时增量读取。

| 升级项 | 优先级/成本 | 具体设计与边界 |
|---|---|---|
| **原生账本增量化** | **P1 / M** | 在 `D/billing-native.cjs` 与 `D/billing.ts`（先覆盖 Codex/Claude）增加持久化 checkpoint：`{provider, sourcePath, sourceIdentity, parserVersion, offset, size, mtime, previousCumulativeUsage, lastCompleteRecord}`；**比 HUD 多一道文件身份 + 首段摘要校验**防同路径被更大新文件替换；保留事件聚合兜底与共用 session 保守排除，逐事件账本靠 `RunClaim + turnId + providerSessionId + 时间窗` 归属。 |
| **五类互斥 Token 投影** | **P1 / S** | `D/usage.ts:51-80` 已有缓存与推理字段，但 `D/analytics.ts:11-22` 仅聚 input/output/total/cost。统一投影 `freshInput / cacheRead / cacheWrite / visibleOutput / reasoning`。**口径红线**：`B/codex-session-reader.ts:4-6` 明确 Codex input 已含缓存，`B/dsh-session-reader.ts:4-6` 明确 DSH input 不含缓存读，**严禁跨 provider 无条件统一加减**。 |
| **双轨金额 + `bigint` pico** | **P2 / M** | 区分 `reportedCost`（客户端实报）与 `estimatedApiEquivalent`（目录估算）+ `currency / pricingVersion / coverage`。若用 pico 整数累加，内部必用 `bigint`、跨 JSON/IPC 传十进制字符串（JS `Number` 在 ~$9,007 以上丢失逐 pico 精度）。 |
| **独立进程 SQLite 账本** | **P2 / M-H** | 沿用 `D/billing.ts:10-22` 独立 Node 子进程 + `node:sqlite` 验证，不向 Electron 主进程引入原生 SQLite npm 依赖；标识沿用原始业务 ID / `node:crypto`，不用 FNV-1a 承载身份/安全判断。 |
| **套餐回本倍数** | **P2 / L** | AgentDeck 仅覆盖看板内任务（非全机扫描），结果必然偏低，展示时须注明 **「仅 AgentDeck 内，至少 X 倍」**；归属不清/多账号不给倍数；**暂不做自动升降档或自动切号**（HUD 升降档至少要求 2 个完整周期 + 95% 触顶 / 80% 容纳线，`C/plan_value/advice.rs:5-16,89-116`）。 |

---

## 4. Agent 契约、6 大重叠后端与 Windows 底层治理对标

### 4.1 声明式契约、`PerOs<Support<T>>` 与 `access`

- HUD 的 `A/agent.rs:12-89` 实际是**静态结构体 + 函数指针**（非文档前半写的 `dyn Trait`），三端必填 `PerOs<Support<T>>`（`Verified / Unverified / Unsupported(reason)`，`A/os.rs:25-74`），配合静态 `access::CLOSED` 规则表（`Terms / Unclear / Fault`，`A/access.rs:20-307`）。
- **必须避开的 HUD 反例**：HUD 自己出现文档与实现漂移——`A/os.rs:53-63` 的 `value()` 同时放行 `Verified` 和 `Unverified`，导致 `P/hooks/clients.rs:32-35,148-161` 对 `Unverified` 客户端也照装 Hook；`A/access/route.rs:49-54` 使 `AGY` 恒开，令 `CLOSED` 里的 Fault 规则名存实亡。
- **AgentDeck 演进建议（P1 / M）**：在 `B/types.ts:272-303` 渐进引入 `PlatformSupport<T> = Record<'win32' | 'darwin' | 'linux', Support<T>>`（`verified+evidence / unverified+reason / unsupported+reason`），把能力细分为启动、恢复、分叉、审批、提问、用量、外部发现、队列投递、撤回、进程治理；**调度器、设置页与实际执行点消费同一版本+OS+动作裁决函数**，先落地于 `agy`、Codex 审批与 Windows Shim。

### 4.2 【P0 专项】`agy` 并发会话接管风险审计

- **HUD 实验证据与边界**（`H/tooling/antigravity-takeover/{README.md:19-74,box.py:94-109}`、`A/antigravity/acp.rs:6-99,107-113`、`A/access.rs:151-166`）：
  - `box.py` 测试了 `stream-json`（与 AgentDeck 主路径高度相关）与 `-p` 两种模式；实验环境为 Linux ARM64 隔离容器 + mock API，未覆盖 Windows 真实登录态。
  - 结论：`1.5.17–1.5.22`（实测 `1.5.18 / 1.5.21 / 1.5.22`；`1.5.23` 缺直接证据）存在新启动 `agy` 接管同数据目录下另一运行中会话、触发额外模型请求的问题；`1.5.24` 普通 CLI 未复现但 server 模式仍受影响；`models` 与 `/usage` 亦为旧版本风险入口；同会话被多客户端打开还存在旧状态覆盖写入风险。
  - HUD 对 `agy acp` 采用独立 `--app-data-dir` + 目录级单实例锁 + 最低 1.5.22 + 下次启动最多取消 3 次残留 turn（`P/delivery/acp/left.rs:1-24`），但 ACP 降级回 headless 时仍共用 CLI 默认目录（`P/delivery/starts/clients.rs:259-280`），且三端 ACP 均标 `Unverified`。**不能把 `1.5.22` 当作 AgentDeck headless 模式的安全下限。**
- **AgentDeck 真实暴露面**：
  1. `B/agy/backend.ts:21-29` 已跑 `agy --version` 但仅用于展示，不参与调度决策；
  2. `B/agy/run-turn.ts:56-65` 与 `B/agy/overlay.ts:23-35` 仅隔离 `--add-dir`（MCP/规则），**未隔离 provider 应用数据目录**；并行队员（`D/scheduler.ts:82-105`）、模型发现 `agy models`（`B/agy/locator.ts:42-49`）与账号切换（`B/agy-account.ts:138-162,215-223`）共享同一数据目录；
  3. `B/agy/events.ts:6-20` 与 `settlement.ts:27-34` 的 `noteSessionId` 接受任意非空新值，发生串会话不会拦截；
  4. `D/billing-native.cjs:170-174` 硬编码 `antigravity-cli/conversations/<sid>.db`，`B/agy-transcript.ts:31-44` 默认读 `~/.gemini/antigravity-cli/brain`——若仅改启动 `--app-data-dir` 会导致账本、transcript 与运行时分家。
- **四步落地建议**：
  1. **P0（低成本）**：`B/agy/backend.ts` + `locator.ts` 将版本探测升级为结构化事实（缓存键含可执行路径+mtime），启动前识别风险版本。
  2. **P0（中成本）**：`B/agy/run-turn.ts` + `locator.ts` + `agy-account.ts` 建统一数据目录启动协调器——旧版本/未知版本限制并发，后台 `agy models` 主动避让（明确注明进程内锁挡不住用户手工终端）。
  3. **P0（低-中成本）**：`B/agy/events.ts` + `settlement.ts` 记录预期 vs 实际 `sessionId`，恢复回合 ID 不一致时隔离该回合、禁止覆写原会话映射。
  4. **P1（中-高成本）**：先用隔离回归矩阵（并发 stream-json / `models` 探测 / 同会话恢复 / 异常退出恢复，用假/隔离凭据）实测 headless `--app-data-dir`，验证通过后再联动 `run-turn.ts`、`agy-transcript.ts` 与 `billing-native.cjs` 建稳定分区映射（绑定 provider 会话与账户，**绝不可每次重试新建目录**）。

### 4.3 其余 5 大重叠后端能力差与改造建议

| 后端 | AgentDeck 现状优势与缺口 | Agent HUD 参考机制 | 改造建议与取舍 |
|---|---|---|---|
| **Codex** | `B/codex.ts:70-119` 已有 `app-server` 初始化与 `model/list`；正式任务走 `exec / exec resume / exec fork`（`--dangerously-bypass-approvals-and-sandbox`，`:184-200`）；`codex-session-reader.ts` 已有 rollout 增量读 | 发现 `session_index + sessions + archived`；`thread/queue/add` 投递（`P/delivery/codex/queue.rs:26-44`）；接管态原生 JSON-RPC 审批 4 类请求 + `serverRequest/resolved` 撤卡（`approvals.rs:7-143`）；Hook 侧 `reviewer_gate` 防抢自动审批（`P/hooks/reviewer.rs:9-102`）；`app-server-control.sock` 仅做 TUI 端口跳转 | **P1 / M-H**：从 `B/codex.ts` 抽出有界 JSON-RPC 客户端，先服务 `model/list` 与原生配额，再以可选受控模式支持原生审批（维护 reqId/threadId/turnId 拒迟到响应）；**保留现有 `exec` 模式**作为成熟路径 |
| **Claude Code** | `B/claude/run-turn.ts:128-138` 走 `-p` stream-json 跳权限，`backend.ts:18-24` 支持 resume/fork/compact；`events.ts:76-129` 与 `events-system.ts:68,233-264` 后台事件治理扎实 | 读 `sessions/<pid>.json`（含 `procStart` + `pidDomain` 防 PID 复用，`A/claude/processes.rs:1-20`、`registry_file.rs:40-71`）；Hook 超时 86400s，`leave` 零字节退还（`A/hooks/request/decision.rs:56-63`），IPC 显式 `agentHudNoAnswer` 区分主动退还与崩溃（`P/hooks/held.rs:11-32`） | **P1 / M**：在 `B/claude/background.ts` 与 `D/execution/background-observer.ts` 增可选 PID 注册表证据（仅在 PID 与会话归属均可信时采信）；`leave` 仅用于存在原生接管方的 Hook 场景 |
| **DSH** | `B/dsh.ts:142-207` 区分 ACP 与 headless；`B/dsh-acp.ts:458-599` 已实现权限/session/prompt/分片合并；**两处边界风险**：`:485-491` 无权限回调默认放行；`:430-438,621-628` 仅凭 `produced === 0` + 断桥错误即回落 headless | 往 `cordis.patch.yml` 注入拼接插件，用 `race()` 与原生审批/提问卡竞速（`P/deepseek_plugin/agent-hud.mjs:249-384`）；原生队列 + `steer` + `updateQueue remove` | **P1 / S-M**：区分显式 YOLO 与回调缺失（后者拒授权）；ACP 降级补“是否已写出首条 prompt / 是否收到明确拒绝”证据；**保留 `dshThinkingEnv` 的 `off\|high\|max` 钳制**（`:156-173`）；暂不向用户 DSH 目录注入插件 |
| **ZCode** | `B/zcode-transport.ts:25-38` 持有 `app-server --stdio` 双向常驻连接；`B/zcode/backend.ts:40-178` 支持恢复/分叉/重挂 MCP；`events.ts:115-162` 处理 `interaction/requestPermission` | 只读合并 `db.sqlite` + `tasks-index.sqlite`；AES-256-GCM 解密 `v2/credentials.json`；Windows Hook 用已验证 `Launch::Process`（argv 避开 shell 引号，`A/zcode/hooks.rs:10-58`）；投递仅 Limited `Stop` hook（最多 3 次 / 24,000 字符） | **P1 / S**：保留现有常驻双向协议优势（绝不用 HUD 的 Limited 轮末注入替代），将 Windows argv 启动、会话归属与未决请求撤销固化为门禁 |
| **Pi** | `B/pi/start.ts:31-41` 走 `--mode rpc --session`，`handshake.ts:6-24` 取真实会话 ID；当前 `B/pi/events.ts:44-48` 对扩展 UI 请求统一返 `cancelled: true` | `observer.ts` 扩展上报状态 + `wx` 独占 `.claim` 空闲调 `pi.sendUserMessage`；无审批通道 | **P1 / M**：利用现有受控 RPC，在 `B/pi/events.ts` 与 `rpc.ts` 补协议确认的选择/确认/输入请求映射（未知扩展继续取消防卡死） |
| **`apps/acp`** | — | 独立 Rust workspace，stdio 按行 JSON（`PROTOCOL=3`）桥接子进程 + ACP v2→v1 降级协商；**实际仅 Kimi 与 Antigravity 启用**（非 Pi/ZCode） | 仅作架构参考，不迁移已有专用通道的后端 |

### 4.4 Windows Shim 解析与进程/stdout 排空治理

#### ① Windows Shim 解析（P1 / 零运行时依赖，落点 `B/cli-locator.ts`、`B/cli-common.ts`）
- **AgentDeck 现状缺口**（`B/cli-locator.ts:8-29,64-112`）：`existsSync` 即算候选未校验普通文件类型；取末尾 `node_modules` 缺执行行结构约束；无扩展名遇 `#!` 即判 Node；缺 Scoop `.shim` 与宿主黑名单；部分 `execFile` 探测分支未复用 `cli-common.ts:184-197` 的 Electron Node 环境修正。
- **对照 `P/os/windows/shims.rs:14-233` 与 `engines.rs:156-171` 改造为四态解析器**：
  1. **已确认原生程序**：直接 spawn，保留 origin 与真实目标；
  2. **已确认 Node 入口**：只解真正传递 `%*` 的执行行及无额外 args 的绝对路径 Scoop `.shim`，统一 Electron fallback 环境；
  3. **仅发现**：`.ps1`、带复杂 args 的 shim、未确认批处理——仅展示诊断不执行；
  4. **拒绝**：20 类脚本宿主（`node / powershell / pwsh / cmd / wsl` 等）被误当客户端、目录伪装、未解批处理含 CR/LF 换行参数。
- **保留安全失败**：AgentDeck 对未知 `.cmd` 返回 `null` 比引入 `cmd.exe /c` 更安全，继续保留。

#### ② Windows stdout 排空与进程树回收（分层落地）
- **实查发现 5 条传输退出行为不一致**：
  - 通用 CLI（`B/cli-common.ts:341-381`）：`exit` 停空转监控，等 `close` + 1s 兜底（但 `:280-296` 把 JSON 解码错与事件处理器抛错混在同一 `try/catch`，`:298-304` `stdoutBytes` 用 UTF-8 解码后的字符串长度而非字节数）；
  - ZCode（`B/zcode-transport.ts:58-71`）：`exit` 直接 `finish` 拒绝 pending；
  - DSH ACP（`B/dsh-acp.ts:249-264`）：`exit` 直接兑现 exited；
  - Pi RPC（`B/pi/rpc.ts:80-98`）：等 stdout 结束或 50ms；
  - Codex 探测（`B/codex.ts:98-119`）：`exit` 直接 `finish(null)`。
- **第一层（P0/P1 · 零依赖 Node 统一排空原语）**：收敛上述 5 处传输——`exit` 停空转但继续让尾帧入解析器，`close`/流结束再拒未决 RPC，继承句柄卡住时有界超时并记录 `drainTimedOut`（超时后迟到帧禁入新回合），拆分 JSON 解析与回调异常，修正 `stdoutBytes` 按 `Buffer.byteLength` 计量。
- **第二层（P2 · 原生 Job Object 审慎评估）**：HUD 用 `KILL_ON_JOB_CLOSE` Job Object + `PeekNamedPipe`（`P/delivery/process/windows.rs:36-124`），而 AgentDeck 在 `scripts/fixtures/isolated-job.ps1:59-86` 已有创建期绑定 Job 的验证脚本（甚至消除了 HUD 先 spawn 后 assign 的逃逸窗口）。建议先用于测试验证；生产引入签名原生 helper 前必须处理 Electron 自身嵌套 Job 与 `D/hot/shell.ts:147-152` 热更 detached helper 需在主进程退出后存活的例外。

---

## 5. 投递幂等、审批经纪人与跨 Agent 通信对标

### 5.1 Agent HUD 的两层投递账、MCP 12+7 工具与护栏

1. **两层投递账（最核心架构亮点）**：
   - **编排层（`M/deliver.rs:1-13,206-231`、`H/crates/host/src/messages.rs:215-245`）**：`begin → 释全局锁 deliver（同目标会话由 under_way::flying 串行）→ finish`。
   - **传输层（`P/delivery/sending.rs:66-94,143-182`、`P/delivery/journal.rs:8-25,203-235`、`stdio.rs:308-319`）**：持目标会话锁 → 算请求 SHA-256 指纹查旧凭证（同 ID 异正文拒发）→ **发送前 `sync_all` 落盘 `Attempt(Uncertain)`**（仅存指纹不存正文，7 天窗口）→ 投递后按确认原子更新；除明确拒绝外，所有无法证明未送达的失败统一归 `AcceptanceUncertain` 绝不盲重发。
   - **局限**：`M/journal_file.rs:28-51` 会忽略部分历史日志写盘错误，因此“发送前凭证防重”与“历史消息可靠落盘”并不等价，仍非端到端 exactly-once。
2. **MCP 工具与跨形态投递**：`H/apps/mcp/src/index.ts:29-329` 暴露 12 个静态工具（5 HUD 布局/脱敏截图 + 7 快照/统计/偏好）与 7 个动态宿主工具（每 15s 轮询，有变更才推 `list_changed`：`list_sessions / list_models / send_message / start_session / list_sent_messages / get_replies / archive_sessions`）；IPC 走 `apps/mcp → engine --app-channel → local_tools(UDS 0600 / Named Pipe SDDL DACL) → ToolsChannel`；写调用 40s 超时后借 `call_result` 轮询至 100s，放弃入 `given_up(256)` 阻断迟到执行。
3. **5 类目标投递与 5 重护栏**：`Takes::Plugin`（文件信箱+8s steer）、`Takes::App`（Codex 队列）、`Takes::Observer`（Pi/OpenCode）、`Idle::Rewake`/KAP（Qoder/Kimi 退避唤醒）、`StopHook`（Limited 轮末注入，`Carry::most` 限 1–4 次）；配 `started-by.json`（30 天谱系）、`take_back` 撤回（抢建 `.claim` 或写 `.cancel` 等 5s）、`pick_up` 单向信箱（`Condvar` 等待 ≤20s）、传递链深度上限 `10`、30s 未领转人类气泡 `HeldStore(100)`、禁自发/子代理互发及伪造 `[Agent HUD · iPhone]` 前缀。

### 5.2 AgentDeck 现有幂等资产与 5 项可靠性加固

AgentDeck 已具备扎实基础：`D/dispatch-ledger.ts:19-35`、`D/execution/child-spawner.ts:696-795`、`D/runner/dispatch-reconcile.ts:95-158`、`D/execution/delegate-ledger.ts:151-166`、`D/execution/feedback-pipeline.ts:113-310`、`D/delegate/wait-step.ts:432-454`。对照 HUD 暴露的 5 个真实缺口如下：

| 优先级/成本 | 缺口与 AgentDeck 落点 | 具体改造方案 |
|---|---|---|
| **P0 / M** | **自动追问摘队崩溃窗口**（源码静态发现）：`D/runner/pending-follow-ups.ts:498-533`（及 `:364-380,435-447`）先事务摘除队头再调 `followUp`，失败靠 catch 插回；若期间进程崩溃，追问静默丢失 | 队列内改状态机 `queued → claimed → sending → accepted → completed`（异常转 `uncertain → reconciled / explicitly_retried`）；仅确认受理后移出；重启对 `sending` 对照 Run/事件/provider 凭证核对 |
| **P0 / M-H** | **「无输出即安全重发」空白窗口**：`D/runner.ts:2819-2820,2888-2903`（及 `B/dsh-acp.ts:430-438`）在字节已出但首帧未回期间重发可能重复执行副作用 | `B/types.ts` 传输结果引入 `not_sent / rejected / accepted / uncertain` 证据；`uncertain` 禁止自动重发，优先保护追问、执行工具、回灌与 ACP 降级（保留 `hadSideEffects` 强禁） |
| **P1 / M** | **派单缺少独立投递身份与全参数指纹**：`D/dispatch-ledger.ts:10-35` 五元组未涵盖任务类型、写范围、隔离策略、附件版本；`child-spawner.ts:805-817` `recordAccepted` 为旁路采集 | 保留 `requestKey` 做语义匹配，新增 `deliveryId + payloadFingerprint + attemptId + dispatchId`；同 ID 同指纹返已有凭证，异指纹拒复用，不跨新需求自动去重 |
| **P1 / M** | **回灌仅终态整体确认**：`D/execution/feedback-pipeline.ts:231-310` 全部批次成功后才确认 `feedbackId`（另含 `D/delegate/feedback-send.ts:109-117`、`wait-step.ts:439-454`） | 以 `feedbackId + batchIndex + reportVersionDigest` 逐批预写与确认，全部完成后推进 family notes 与任务送达态 |
| **P1 / M** | **撤回缺少三态语义**：`D/runner/pending-follow-ups.ts`、`D/execution/delegate-ledger.ts` | 区分「未认领已删除 / 已受理仅能协议取消 / 无法确认待核对」，杜绝“看板删掉但后台继续跑”的误判 |

### 5.3 审批经纪人（`permission-broker.ts`）升级（P1 / M）

AgentDeck 的 `D/permission-broker.ts:45-137` 已有工作版本失效、随机 `requestToken`、指纹复核、过期拒绝与选项校验，安全底座扎实。两项高价值升级：
1. **全局唯一 `brokerId` 消解多任务同号冲突**：当前 `:80-92` 以 `String(requestId)` 为全局键，DSH（`dsh_acp_${id}`）或 ZCode 多个独立连接产生同号请求时会保守拒绝双方。应由主进程生成全局唯一 `brokerId`，内部绑定 `(task, run, turn, connection, rawRequestId)`，renderer 仅持 `brokerId + requestToken`。
2. **类型化判别联合决策**（`B/types.ts:163,199`、`D/ipc/tasks.ts:164-165`）：扩展为 `allow` / `deny(+reason)` / `always(必精准命中 provider 建议并明示作用域)` / `answer(按问题 ID 验证，不转放行)` / `approve_plan(绑计划摘要与版本)` / `leave(仅存在原生接管方时开放)`。**注意**：继续保持 `D/mcp-delegation-server/tools/session.ts:17-37` 的异步 `agentdeck_ask_user` 独立流，不与阻塞式 provider 审批混为一谈。

### 5.4 AgentDeck 已领先、绝不能倒退的 6 大资产

| 资产 | AgentDeck 源码证据 | 为何优于 Agent HUD |
|---|---|---|
| **受控执行身份** | `D/mcp-delegation-server/server.ts:91-177,308-312`、`D/runner.ts:2410-2415` | 任务运行绑定的独立 Loopback Bearer 凭证（常驻会话支持受控重绑并续检权限），远比 HUD 靠 relay/PID/call-note 反查归因（`H/crates/host/src/tools/caller.rs:13-32`）稳健 |
| **静态冻结工具集** | `D/mcp-delegation-server/server.ts:113-157,431-443`、`definitions.ts:1` | 按角色静态冻结 `tools/list`，保护 LLM Prompt Cache；优于 HUD 动态工具变更 |
| **代际事件门禁** | `D/turn-lifecycle.ts:72-98,124-126`、`D/execution/execution-kernel.ts:435` | Run/turn 级归属防晚到回调污染下一回合 |
| **启动句柄精确清账** | `D/execution/execution-kernel.ts:239,326-353,414` | 业务执行句柄与 OS 进程回收双层并存 |
| **先排空事件再撤销** | `D/runner.ts:2578-2582` | 保证 `eventPump` 业务事件落账后再撤回合 |
| **跨 Run 接管与 worktree 交付** | `D/runner/dispatch-reconcile.ts:95-158`、`D/delegate/wait-step.ts:432-454` | HUD 无团队看板、工作版本门控与隔离 worktree 合入体系 |

---

## 6. 原生悬浮 HUD、多屏稳定性与注意力入口对标

### 6.1 Agent HUD 原生壳层真相（`tao` 补丁 + 无窗口规则层）

- **为何 fork `tao`**（根 `Cargo.toml:48`、`docs/tao-panel-patch.md:1-57`）：仅 3 个精准 commit——① macOS 创建期分配非激活 `TaoNonactivatingPanel`（`FullScreenAuxiliary` 全屏穿透 + `begin_text_focus` 键盘租约，避开 `object_setClass` 缺 ivar panic）；② Windows 与 ③ Linux 事件循环 runner/窗口集由 `Rc` 改 `Arc`，修跨线程查指针/显示器导致的 ~27 分钟堆损坏 `0xc0000374`。
- **实测机制纠偏**：指针采样不可见 `500ms` / 可见远离 `32ms` / 拖动或 64pt 近场 `16ms`（`host/src/hud/input.rs:249-267`）；Windows 置顶自愈靠 **3 秒轮询** `SetWindowPos(HWND_TOPMOST, SWP_NOACTIVATE|SWP_SHOWWINDOW)`（`screens/windows.rs:1-6`、`coordinator/worker.rs:88-93`），而非事件驱动；WebView2 崩溃监控分 renderer 重载（`0/5/30/120/600s` 退避，`recovery.rs:28-39`）与 browser/GPU 整窗重建（120s 冷却，`rebuild.rs:15-16`），诊断落 `hud-windows.log`（1 MiB 轮转）。
- **无窗口规则层 `crates/hud`**：`presentation/`（含测试 ~9,700 行）+ `bots.rs`（`MarkDirector`）+ `vendors.rs`。其中 `MarkDirector` 最值钱的是 **3 条注意力规则**：① 排序 `权限 > 提问 > 计划`（`bots/wants.rs:63-73`）；② 防闪烁滞回（新工作态持续 2s 且距上次切换 ≥6s 才换，高频抖动延至 12s，`bots/follow.rs:23-26,55-66`）；③ 失败徽标在用户看过后清除（`bots.rs:128-144`）。

### 6.2 三个【P0】现存体验与稳定性缺口（直接可修）

| 优先级/复杂度 | 实证缺口与 AgentDeck 证据 | 改法与取舍 |
|---|---|---|
| **P0 / S** | **权限审批无系统通知、切窗即漏审**：`ask_user` 发系统通知（`D/runner/mcp-binding/ask-user.ts:62`），但 `task:permission`（`D/runner.ts:675-677`）仅当前任务 `usePermissions.ts:28-30` 接收，默认 5 分钟自动拒绝（`src/shared/types.ts:1475`，影响非 yolo 用户） | 在 `D/runner.ts` + `D/index/system-notifications.ts:14-18` 发去重系统通知并复用 `task:focus` 点击回跳（通知正文不含完整入参）；后续建全局待处理队列（`permission-broker.ts` 扩展跨任务查询）+ `D/index.ts:437-462` 托盘动态提示 |
| **P0 / S** | **配额倒计时冻结**：主进程拉取时拼成相对字符串 `resetLabel`（`D/subscriptions/utils.ts:62-73`、`quota-parsers.ts:34`），渲染层优先展示（`subscriptionVisuals.tsx:106`），而自动刷新间隔 30 分钟（`D/ipc/subscriptions.ts:11`），且「即将重置」不触发 `resetExpired` | 有 `resetAt` 则在前端按当前时间实时计算，`resetLabel` 仅作兜底；小窗可见时每分钟刷新一次。同步更新 `scripts/smoke-ui-quota-widget.mjs:127,192`（保留 `:646` 无时间戳用例） |
| **P0 / S** | **配额小窗崩溃与加载失败不自愈**：`D/quota-widget.ts:181-193,379` 无 `render-process-gone` 监听，`open()` 仅判 `isDestroyed()` 复用坏窗口，加载失败复用分支也未重载 | 监听 `render-process-gone` 立即销毁置空，可见时有限次退避重建；加载失败清缓存重 load。顺带给主窗内置渲染层（`D/index.ts:390-396`）补有限次重载（保留热更回退） |

### 6.3 Electron 33 约束下的悬浮条演进与多屏稳定性

- **可吸收的体验（P1 / M）**：
  - 保留 AgentDeck 现有可配置 `50/25/5` 剩余配额色标（`src/shared/subscriptions.ts:95-99`，比 HUD 写死 70/90 更灵活）；
  - 新增**独立小尺寸不透明屏幕边缘条**（区别于现有最小 `310×300` 小窗 `quota-widget.ts:15`），只显最紧配额、运行数、待处理数；用 `showInactive()` 避免抢焦点（现有 `open()` 会抢焦点 `quota-widget.ts:192-193`）；点击展开后再复用 `PermissionPrompt.tsx` / `UserQuestionCard.tsx`（保持 `requestToken` 与过期校验），**需打字的回答跳回主窗**（Electron 无 Win32 `AttachThreadInput` 公开焦点归还 API）；
  - 吸收 `MarkDirector` 的 3 条注意力/防闪烁规则，**不做 Bot 形象、Notch、大透明画布全局指针轮询、WebGPU 光环**。
- **多屏与窗口稳定性（P1–P2 / S）**：
  - `quota-widget.ts:181-183` 几何钳制仅首次建窗执行，主进程缺 `screen` 显示器增删/参数变化监听 → 补防抖钳制；
  - 置顶丢失自愈（`quota-widget.ts:254-256` 变化后重设，隐藏窗保持隐藏）与贴右边/底边展开是否跳帧标记 **【待实测】**；
  - 先记 `child-process-gone` / 显示器 / 休眠恢复轻日志（不记用户内容，不盲目见 GPU 退出即重建全部窗口）。

---

## 7. 可观测工作台、前端性能与刷新纪律对标

### 7.1 派单泳道可视化（`SubagentTimeline` → `DispatchTimeline.tsx`，P1 / M）

- **对方精髓**（`H/packages/app/src/sessions/SubagentTimeline.tsx:19-35,233-348`、`subagent-lanes.ts:12-13,122-128,296-302`）：父子分行泳道、父行标派出/交回、单步 ≥15s 加深、父等子画虚线防误判慢、叠加新增 token 与费用、密集调用合并与拖选缩放。
- **AgentDeck 现状与最小落点**：`MissionTree` 偏归属/轮次，看不出并行度与等待审核（注：`WorkerOverview.tsx:74` 与 `summarizeCollabMetrics` 仅在 smoke 中引用，未接入渲染层）。建议在 `RightDrawer.tsx` 新增 `R/components/task/DispatchTimeline.tsx`：
  - 首版数据源：`createdAt / startedAt / endedAt`（排队/执行）、`endedAt → delegateDeliveredAt`（等待交付）、`Task.usage`（缺报显「未知」不当 0）；展开单行才懒读事件（禁止打开面板全量扫子单）；
  - **数据局限**：追问会覆盖 `startedAt` 并清 `endedAt` / `delegateDeliveredAt`（`D/runner/follow-up/claim.ts:29,43`），`DispatchRecord.attempts` 缺 `endedAt` 且近记录封顶 4 条（`src/shared/dispatch-identity/types.ts:205-214,296`）。首版明确标「最近一次执行」，画完整历史需先给 attempt 补 `endedAt`。

### 7.2 用量与订阅视图补缺顺序

| 能力 | AgentDeck 现状 | 建议与前置条件 |
|---|---|---|
| 费用展示 | `D/analytics.ts:16,20` 已聚合 `costUsd`，`UsageView.tsx` 未展示 | **P1 / S**：直接展示金额与统计覆盖率 |
| 缓存命中率 | 单任务已有（`ContextWindowMonitor.tsx:169`），`analytics.ts:11-23` 汇总丢弃 | **P1 / S**：透传缓存字段并算全局命中率 |
| 按模型堆叠 | Claude `modelUsage` 合并时丢掉模型名（`D/usage.ts:36-40`） | **P1 / M**：先保留分项再画堆叠图 |
| 配额历史与耗速预测 | 仅存最近快照，`QuotaWindow` 无窗口时长（`src/shared/subscriptions.ts:5-15`） | **P1 / M**：① 补可选窗口时长 → ② 成功拉取写 `{账号, 窗口, 时间, 剩余, 套餐}` 采样 → ③ 展示匀速预算与预计耗尽时刻（参考 `C/database/metering/metrics.rs:85-126`） |
| 活跃热力图 | 已有 `byDay / byHour`（`analytics.ts:89-90`），但整任务用量全归 `endedAt`（`:41,54-60`） | **P2 / S**：首版须标注「任务结束活跃度」；画真实 token 活跃度需先按事件时间分桶 |
| 逐轮上下文走势 | 已有占比与 65%/85% 预警（`context-usage.ts:80-81,204-213`） | **P2 / M**：参考 `ContextChart.tsx:7-14` |

### 7.3 IPC 与前端渲染性能审计（核心降耗抓手）

| 优先级/复杂度 | 实证性能开销（AgentDeck 源码） | 优化方案与落点 |
|---|---|---|
| **P1 / M** | 工具启停立即推、流式 600ms 推（`runtime-status.ts:20,906-912`），每次广播**整份 `Task`**（`runner.ts:292-295,998-1000`）触发 `App.tsx:72-98` 顶层目录更新 | 拆出 `task:runtime-status` 窄通道 + 独立 store（`runner.ts` / `preload/index.ts` / `api.ts`），预计多任务并行降耗最大 **【实测前后先打点】** |
| **P1 / S** | `UsageView.tsx:346-354` 对任何 `task:updated` 做 400ms 防抖后全量统计（`system.ts:156-160` 触发 `billing.ts:10-16` 对账，可能拉起 Node 子进程）；且**无最长等待**导致高频更新饿死，新请求又作废旧结果（`:337`） | 仅在终态、删除或 usage 变化时失效；采用 `use-core-query.ts:12-19,78-89` 规则（单请求在途 + 最小间隔 + 同参保留旧结果、落地后再补一轮） |
| **P1 / S** | `D/ipc/subscriptions.ts:65-70` 每刷一个账号广播一次，且每窗口各调一次 `manager.list()` 触发重复发现本机凭据（`manager.ts:136-160`） | 循环外算一次快照；整批刷新合并广播，告警单独累积 |
| **P1 / M** | `issues:updated` 已含 Issue 与 Run（`index.ts:193-198`），`useIssueDetails.ts:36,53-55` 仍重取三份 IPC，`refreshKey` 还会再拉一次 | 直接消费推送载荷，评论加版本号按需读取 |
| **P2 / M** | 主进程 100ms 批量落盘但仍逐条发 `task:event`（`turn-events.ts:197-199,254-262`），渲染层再 16ms 合批（`taskEventsController.ts:5-6`） | 增批量事件通道（保持 `seq` 序），再按打开任务订阅 |
| **P2 / S** | 小窗静态导入整个 `App` 与全部样式（`R/main.tsx:3-54`） | 按窗口参数动态导入（参考 `H/packages/app/src/App.tsx:39-60`），内存收益 **【待实测】** |
| **P2 / S** | `onEventsInvalidated` 仅 preload 监听（`src/preload/index.ts:135-138`），主进程无发送方 | 补齐发送方或清理悬空通道（改前核对 smoke 契约） |

**切忌直接照搬 HUD 的「隐藏窗口零推送」**（`H/crates/host/src/activity.rs:101-128`）：
1. AgentDeck 配额告警提示与系统通知当前由**主窗渲染层**发出（`R/App.tsx:131-147`），停推会丢提醒——必须先迁通知到主进程；
2. 部分流式文本片段只广播不落盘重放（`D/event-log.ts:118-121`），恢复显示时无法完整补回进行中输出。
正确顺序：**先做窄通道与合批 → 迁移告警至主进程 → 最后按需做可见性门控**。

### 7.4 Tauri 2 性能真相与分发机制

- HUD 实测（M1 Max，`docs/performance.md:112-118`）：单屏空闲 `6.9%` 单核 CPU / `308 MiB`（app `213–261 MiB` + WebKit 进程）/ `11mW`，双屏忙 `27.7%` / `589–645 MiB` / `282mW`。无同机 Electron 对照，只能作对方自身开销参考——其真正优势在低频调度与原生窗口语义，**每屏常驻 WebKit 并不省内存**。
- 安装分发（`H/apps/installer/lib/{main.mjs,install/*}`）：`npx @agenthud/install` 验 `SHA256SUMS` 与 Apple Team 签名（`4H8CWRAN3M`）后写固定路径（因应用启动时把各 Agent Hook 指向自身路径）。

---

## 8. 三大创新能力移植价值评估

### 8.1 视觉拾取：P1 / M，先做内置预览窗版本，暂不做浏览器扩展

- **Agent HUD 做法**：MV3 扩展（`pick.js / describe.js / background.js`）Shadow DOM 选区 → 卸遮罩等 2 帧截图裁剪 → 抽 5 层选择器（**未验证唯一性**）、Vue/Astro/code-inspector 源码属性（**无通用 React 定位**）、27 项样式 → Chrome Native Messaging（4 字节长度前缀）直连宿主（**Windows 注册表未实现**，`H/crates/host/src/inspect/hosts/windows.rs:1-10`）。
- **AgentDeck 更优路径**：AgentDeck 已有隔离 `WebContentsView`（`D/web-preview.ts:49-54`），直接利用主进程隔离世界脚本 + `capturePage()` 即可实现跨平台（含 Windows）零安装闭环：
  1. `web-preview.ts` 工具栏加「选取元素」→ 注入遮罩点选/框选/Esc → 卸遮罩等 2 帧截图 → 提取选择器/精简 HTML/文本/27 项样式 → 用户预览补充一句说明；
  2. 图片落盘复用会议侧 `D/meeting-room-materials.ts:136-140` 能力（普通任务当前缺图片附件通道），以路径注入提示词；
  3. **安全与边界**：页面文本属不可信外部输入，清理脚本/隐藏字段/敏感属性并用显式边界隔离；若后续再做浏览器扩展（用于拿用户真实登录态），走独立端口 + 一次性配对 + 来源校验，**严禁给只读的 `D/preview-server.ts:268-274` 开写接口**。

### 8.2 受控草稿闭环：P1 / M，迁移范式，不搬 HUD 布局语言

- **核心范式**：`全量原子校验（有错全拒并列清原因，draft.rs:39-41）+ 禁改安全键（PRESENCE，presentation.rs:54-69）+ 内存预览 + 脱敏截图自检（HUDPicture.tsx:48）+ 人工 Save 落盘（PanelDraftBar.tsx:16-17）+ 保存时比对基准版本防覆盖`。
- **AgentDeck 场景落点**：
  - **队员预设调优（P1 / M，最契合）**：锻造师已有草稿/评测/保存（`D/ipc/catalog.ts:149,264,286`），但 `tuneWorker` 当前直接生效（`D/runner/mcp-binding/team-evolution.ts:45-53`）。可增「先提案 → 差异预览 → 人工确认保存」模式并复用 `:722` 回滚；
  - **原型验收（P1 / M）**：结合内置预览拾取截图形成「修改 → 截图自检 → 用户验收」闭环；
  - **自动化工作流（P2 / M）**：预演后保存，配额熔断与权限模式列为禁改项；
  - **主题/配额条（P2 / S）**：仅开放少量枚举/数值，不接任意 CSS；**桌宠已移除，不做目标**。工具列表仍保持会话内静态。

### 8.3 局域网安全伴侣：P2 / L，先锁安全边界与证书前置难点

- **值得参考**：`H/crates/lan` 的 22B 短码（`16B secret + IPv4 + port`，`handoff.rs:4-15`）经 `HKDF-SHA256 + ChaCha20-Poly1305` 密封换取配对、5 分钟一次性邀请、32 台上限、白名单只读投影、Tailscale `100.64.0.0/10` 识别。
- **须修正的 HUD 安全隐患**：开源 `lan` 监听 `0.0.0.0`（`server.rs:117`），`nearby` 计算后**未在配对入口强制拦截**（`connection.rs:35-38,102-125`），设备撤销是全量清空（`share/worker.rs:179-183`）。
- **AgentDeck 架构前提与三阶段策略**：
  - **两个硬难点**：① 手机浏览器无法像原生 App 那样 Pin 自签证书，纯网页方案宜优先借 Tailscale HTTPS；② 不可导出 Windows CNG 私钥需原生模块，与零运行时依赖冲突，Electron `safeStorage` 解密后密钥仍会进内存。
  - **边界**：独立监听器默认关闭（不复用 loopback MCP/预览服务）；入口强制校验 `nearby` 与来源；支持**逐台撤销**；分三阶段：① 只读（标题可选隐藏，禁传提示词/路径/diff/凭据）→ ② 回答 `ask_user`（验 `questionId` 与待答态）→ ③ 低风险单次审批（沿用 `requestToken` + 过期 + 审计）；**代码合入、长期授权、高危命令永留桌面**。

---

## 9. 工程门禁升级、HUD 勘误与「明确不该抄」清单

### 9.1 AgentDeck 投入产出比最高的 5 项工程门禁

对照 HUD 的 `H/tooling/*`（`check-platform-boundary`、`check-package-boundary`、`check-clients`、`check-test-paths`、`check-file-size`、`parity-ledger` 1,217 项；核查基线 6 项默认通过，`check-clients --strict` 失败：匹配 2,523 处 / 基线 772），结合 AgentDeck 已有 `scripts/architecture-check.mjs`、`check-mutation-anchors.mjs`、`smoke:*`：

| 优先级/成本 | 门禁项 | 落点与核心断言 |
|---|---|---|
| **P0 / M** | **投递崩溃点与不确定状态回归** | `scripts/smoke-dispatch-ack.mjs`、`smoke-pending-followup.mjs`、feedback smoke（并登记进 `package.json:274` `smoke:all:serial`）：覆盖凭证落盘前失败、已落盘未发、已发无响应、收响应未写盘、重启同 ID 同/异指纹、多批回灌中途崩、子单完成与队长结束竞态 |
| **P0–P1 / S-M** | **Windows Shim 与独立传输尾帧矩阵** | `scripts/smoke-cli-errors.mjs` + `scripts/fixtures/isolated-job.ps1`：覆盖 npm/pnpm/Scoop/带 args `.shim`、空格中文括号路径、裸宿主/`.ps1`、多字节跨 chunk、孙进程占 stdout 排空超时；ZCode/DSH/Pi/通用 CLI 共用尾帧用例（冷启动先确认假 CLI 就绪再计时） |
| **P1 / M** | **真·双端消费黄金夹具** | 针对 `quota / usage / permission / delivery / IPC` 建共享 JSON 夹具由主进程与渲染层共同断言（弥补 HUD 按 `owner` 拆单端测试的局限）；同时将 `scripts/smoke-git-ui-core.mjs:150-154` 的 **48 个 invoke 硬编码计数**升级为显式契约集合比对 |
| **P1 / S-M** | **平台边界与测试路径 AST 增量门禁** | 扩展 `scripts/architecture-check.mjs:180-230`：`cmd.exe / PowerShell / taskkill` 与 Windows 路径收敛进平台层；协议解析层禁新增直调 OS；测试新增 Unix 根路径/真实 HOME 写入须显式标注（增量拦截，存量分批清） |
| **P2 / S** | **强化已有 `file-growth` 基线** | 对已有 `scripts/baselines/architecture-structure.baseline.json`（默认 1000 行）补两项：与基准分支比对阻断无说明抬高/新增例外；自动报告可收缩或已删文件台账（保留合理拆分自由，不盲抄 HUD 500 行一刀切） |

### 9.2 Agent HUD 自身「文档 vs 源码」勘误摘要

1. `docs/agent-contract.md` 前半写 `dyn Trait`，实为静态结构体 + 函数指针；`PerOs` 宣称 `Unverified` 不写外部，实为 `launch.value().is_some()` 照装 Hook；宣称防护 BOM 与 WSL 独立源，实为 JSONL 未剥 BOM、WSL 未实现。
2. `docs/agent-messages.md:3,79` 宣称 Antigravity 双路线默认关，实为 `AGY` 与 Kimi KAP 恒开，仅 Language Server 走开关。
3. `docs/client-hooks.md:66` / `apps/mcp/README.md:23` / `docs/platform-architecture.md:69` 多处标 Windows Named Pipe 或 PID 存活未实现，实已落地。
4. `README.md` 标闲置 ~240MB，实测单屏空闲 308 MiB；`check-clients --strict` 债务失控（2,523 vs 772）。

### 9.3 明确不建议照搬的 16 条反向边界

| 不该抄的做法 | 源码证据与 AgentDeck 取舍理由 |
|---|---|
| 用全机外部会话扫描当任务真相源 | HUD `A/agent.rs:37-45`；AgentDeck 已有执行身份与事件日志（`D/execution/identity.ts`、`D/event-log.ts`），外部数据只做补证 |
| 全部厂商共享一把全局 `CollectionGate` | HUD `P/accounts/mod.rs:92`；AgentDeck 多账户刷新更适合按账户/厂商限流与单飞，保留跨厂商并行 |
| 整体弃用 headless/exec 迁往 ACP 或 `app-server` | HUD `A/antigravity/acp.rs:107-113` 自身三端 `Unverified`；AgentDeck 现有独立进程隔离成熟稳定 |
| 默认向所有外部客户端安装 Hook/插件 | HUD `P/hooks/clients.rs:148-161` 含 `Unverified` 写入偏差；AgentDeck 会话级 `--add-dir` overlay 更低污染可撤销 |
| 默认跨客户端复用他人凭据（如借 Pi 查 Codex） | HUD `A/coding_plans/mod.rs:1-4`；扩大凭据读取面需单独审计，应守住 `B/agy-account.ts` 显式账号边界 |
| 会话中途动态增删 MCP `tools/list` | HUD `H/apps/mcp/src/index.ts:262-328`；AgentDeck 静态冻结工具集更利于 Prompt Cache 与授权审计 |
| 仅靠内存互斥不做持久化投递凭证 | AgentDeck `delegate-ledger.ts:151-166` 已有内存互斥，下一步必须是崩溃可恢复的持久凭证 |
| 把 `leave` 当作审批超时通用结果 | HUD `P/hooks/held.rs:11-32` 有原客户端接管；AgentDeck 多数 headless 会话无原生交互窗，超时仍须安全拒绝 |
| 全局套用强杀 Job Object 替换全部 Windows 进程管理 | `D/hot/shell.ts:147-152` 热更 helper 必须脱离主进程存活，不可一刀切 |
| 把估算回本倍数当实际扣费或自动切号依据 | AgentDeck 仅覆盖本看板任务（`D/analytics.ts:37-81`），不代表账户全量消费 |
| 用大 `ProductExtension` 接口切分假想商业版 | HUD `H/crates/host/src/extension.rs:102-154` 混杂设置/消息/共享/会话；无第二真实实现前不预埋大抽象 |
| 机械照搬 11 crate + 6 package 拆包或 500 行红线 | AgentDeck 保持 `main / preload / renderer / shared` 清晰四层与架构门禁即可 |
| 建 ~9,700 行自定义 HUD 布局语言 | `H/crates/hud/src/presentation/` 维护成本极高；只开放少量受控预设与枚举字段 |
| 跨进程重复实现状态规则（Rust 抄 TS `bots.rs`） | 纯规则统一沉淀在 `src/shared`，主进程与渲染层共用 |
| 每块屏幕常驻一个 WebView 进程 / 15s 高频配额轮询 | HUD 双屏忙 589–645 MiB，`AgentQuotaPace.tsx:33-34` 15s 轮询自带限流风险；默认单屏按需建窗、低频+退避 |
| 直接照搬「隐藏窗口零推送」 | AgentDeck 告警在主窗渲染层触发、部分流式片段不落盘，须先迁告警与合批再评估可见性门控 |

---

## 10. 统一落地优先级路线图与待实测清单

### 10.1 合并底盘与体验的演进排序

| 阶段 | 优先级 | 项目（底盘 / 体验双轨） | 复杂度/成本 | 核心收益 |
|---|---|---|---|---|
| **第一批：止血与 P0 缺口** | **P0** | ① `agy` 版本结构化探测、数据目录启动协调器、会话 ID 串单隔离；② 自动追问摘队持久化状态机 + 收紧“无输出即重发”传输证据；③ 投递崩溃点与 Windows 独立 RPC 尾帧回归门禁 | M–H | 堵住串会话、追问静默丢失、重复执行副作用三大高危隐患 |
| **第一批：止血与 P0 缺口** | **P0** | ④ 权限审批补系统通知与点击回跳；⑤ 配额倒计时改前端按 `resetAt` 实时算；⑥ `quota-widget` 补 `render-process-gone` 销毁重建与加载失败重载 | S | 立刻消除漏审、倒计时冻结、小窗假死三大现存体验缺陷 |
| **第二批：刷新纪律与底盘加固** | **P1** | ⑦ IPC 减负：`task:runtime-status` 窄通道、`UsageView` 精准失效与单飞节流、订阅整批合并广播、`useIssueDetails` 直用推送载荷；⑧ 账户刷新四层治理（单飞 / OAuth 串行 / `retryAt` 硬冷却 / 切号隔离 / 自动化熔断联动） | S–M | 显著降低多任务并行 CPU/渲染抖动、消除限流扩散与误熔断 |
| **第二批：刷新纪律与底盘加固** | **P1** | ⑨ Windows 四态零依赖 Shim 解析器 + 5 处传输统一排空原语；⑩ `permission-broker` 全局 `brokerId` + 类型化决策；⑪ 派单独立 `deliveryId+指纹` + 分批回灌确认 + 撤回三态；⑫ 6 后端增量增强（Codex RPC、Claude PID 证据、DSH 降级/审批收紧、Pi RPC 交互、平台能力门控） | M–H | 全面提升 Windows 鲁棒性、并发审批安全与异常恢复确定性 |
| **第三批：可观测与高价值体验** | **P1** | ⑬ 全局待处理队列 → 托盘动态提示 → 小尺寸不透明边缘条 + 轻审批（含显示器钳制与 `MarkDirector` 防闪烁规则）；⑭ 原生账本增量 checkpoint + 五类互斥 Token + `UsageView` 展示费用/缓存命中/模型分项 + 配额采样预测；⑮ `DispatchTimeline` 派单泳道、内置 `web-preview` 元素拾取、`tuneWorker` 提案草稿闭环；⑯ 真·双端消费黄金夹具（消解 48 invoke 硬编码）+ 平台/测试路径 AST 门禁 | M | 把 AgentDeck 的多 Agent 编排优势转化为直观的可观测、高效率体验闭环 |
| **第四批：按需探索** | **P2** | ⑰ 原生 Job Object helper 评估、`bigint` pico 双轨计价、回本倍数（标明仅看板内）；⑱ 批量事件通道、小窗动态拆包、热力图事件分桶、逐轮上下文走势、自动化草稿预演；⑲ `file-growth` 基线自动收缩提示；⑳ 局域网安全伴侣（三阶段渐进）与可选浏览器扩展 | M–L | 长期可靠性、成本分析与跨端延伸 |

### 10.2 必须保留「待实测」标记的信息缺口

1. **Antigravity 实机并发矩阵**：`agy` 在 Windows 真实登录态下是否复现 `antigravity-cli#1884`、受影响精确版本上限、以及 headless `--app-data-dir` 与登录态/`billing-native.cjs` 的兼容性。
2. **Electron 33 Windows 多屏/悬浮表现**：拔插屏、休眠唤醒、混合 DPI 下 `setAlwaysOnTop` 是否丢置顶；边缘窗贴右边/底边展开是否出现旧画面跳帧；小窗动态拆包后的实际内存降幅。
3. **主进程与渲染层真实开销基线**：多任务并行时的 IPC 次数、单帧载荷大小与 React 提交耗时（须先打点再验证窄通道优化收益）。
4. **崩溃窗口动态复现**：`pending-follow-ups.ts` 摘队窗口、多批回灌中途崩溃、以及已有工作区记录「领队提前结束/回灌未继续」的并发收尾复现。
5. **工作区既有记忆对照注记**：本轮同步核实 `B/cli-common.ts:361-381`（通用排空仍在）、`D/execution/execution-kernel.ts:326-353` 与 `D/runner.ts:2580-2582`（句柄清账与先排空再撤销仍在）、`B/dsh-acp.ts:164-172`（推理档位映射仍在）、`scripts/smoke-git-ui-core.mjs:150-154`（硬编码计数为 48）、`scripts/check-mutation-anchors.mjs:2-12`（已有独立静态变异锚点检查），后续施工改造时须保持上述关键不变量不退化。
