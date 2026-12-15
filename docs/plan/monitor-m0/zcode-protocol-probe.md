# ZCode app-server 协议实测：静默后台任务的状态推送与任务查询接口（M0 查清项 b）

日期：2026-12-16（实测窗口 2026-12-15T21:29Z 起，含 90 秒预演 + 720 秒全量各一轮）
执行：ZCode-flash（只读调查 + 一个探测脚本，未改 `src/**`）

## 0. 两个问题的直接答案

**Q1：静默运行的后台任务，app-server 是否周期性推送 `running` 状态？**
**否。整个静默期线级零推送。** 720 秒静默任务全程只有 3 次推送：起跑时同秒双推 `running`（登记 + pid/startedAt 补全）、721 秒时推一次 `completed`。相邻推送间隔实测为 1ms 与 720187ms——两次推送之间（约 12 分钟）该任务的 `session.updated` 数量为 **0**，也没有任何心跳/遥测。推送是纯事件驱动：内部事件（started/output/exit）经映射函数 default 分支转成 `session.updated`，没有输出就没有事件。

**Q2：是否存在可靠的任务查询接口？**
**同实例内：有——`v4/conversation/backgroundBashOutput {sessionId, workId}`**，在 `app-server --stdio` 连接上直接可用（v4 网关已初始化），返回 `{kind:"output", workId, status, output, truncated, outputPath}`（status: running/completed/failed/timed_out/cancelled/spawn_error）。**跨实例：没有**——resume 不回放在跑任务，新实例对同一 taskId 查询返回 `{kind:"unavailable"}`（查询走进程内 Map）。任务清单类方法（listBackgroundTasks 等）全部 `-32601 Method not found`。

## 1. 方法与环境

- 静态：对 `zcode.cjs` 做 latin1 全文扫描（1 字符=1 字节，偏移即字节偏移），正则枚举 `"a/b"` 形方法字面量、事件枚举、状态枚举、定时器常量；对命中处取 ±30~600 字符上下文定位 schema 定义与 dispatch 点。
- 动态：`scripts/probe-zcode-background.mjs` 起真实 `app-server --stdio`（复用 `src/main/backends/zcode.ts` 的逆向协议事实：requestRuntimePreferences 应答、setModel、subscribe、send），逐行记录全部线级 JSON（JSONL），对在跑任务逐个调用候选查询方法，并用第二个 app-server 实例 resume 同一会话。

| 项 | 值 |
|---|---|
| 安装包 | `C:\Users\admin\AppData\Local\Programs\ZCode\resources\glm\zcode.cjs` |
| bundle 大小 / mtime | 15,841,953 bytes / 2026-11-20 14:34 (本地时间) |
| ZCode 桌面端版本 | 3.19.1.10833（ZCode.exe VersionInfo；bundle 内未找到内嵌版本号字符串） |
| Node | v24.12.0（`C:\Program Files\nodejs\node.exe`，PATH 解析） |
| 模型 | zai-api/GLM-5.3-Flash（reasoningLevel=max，registry 解析） |
| 会话 / 任务 | `sess_4d54b7c4-e211-4db7-a673-ef3b73f40672` / `exec_7f975795-beff-42fb-90c4-7bd09f1846e3`（`sleep 720`） |

## 2. 静态枚举

### 2.1 session 家族方法（RPC 注册表 @918772，共 22 个）

`session/create, resume, list, subagents, requestRuntimePreferences, readReplyLanguage, read, messages, events, debug, subscribe, send, stop, cancelBackgroundTask, fork, compact, goal, close, releaseUnderDirectory, setModel, setThoughtLevel, setMode`。

**没有** `session/listBackgroundTasks`、`session/getBackgroundTask`、`session/backgroundTasks`、`session/tasks`、`session/get`、`session/info`（字符串不存在于 bundle，实测也全部 -32601）。唯一带 backgroundTask 字样的 session 方法是 `session/cancelBackgroundTask`（响应 schema rRs：`{cancelled, reason?, snapshot?: F2r, status, taskId}`）。

### 2.2 后台任务推送 schema（F2r @891664，strictObject）

`taskId`（必填）+ `status: L2r`（必填，7 值枚举 `running|completed|failed|timed_out|cancelled|spawn_error|lost` @891617）+ 可选 `toolCallId, toolName, taskKind(bash|subagent), blocked, blockedReason, cancellable, cancelRequestedAt, command, description, pid, startedAt, completedAt, outputPath, stderrPersistedOutputPath, stdoutPersistedOutputPath, outputBytes, outputTruncated, outputTail, stderrBytes, stderrTail, stdoutBytes, stdoutTail, terminalId`。

推送生成链：内部事件枚举 `Je`（@1341634：`BackgroundTaskUpdated:"background_task_updated"`、`BackgroundTaskCompleted:"background_task_completed"`、`SubagentSpawned:"subagent_spawned"`、`SubagentStopped:"subagent_stopped"`、`DynamicWorkflowRunProgress:"dynamic_workflow_run_progress"`）→ `mapSessionEventForProtocol`（@15398300）**default 分支 → `session.updated`**。只有内部事件发生才有推送；bundle 中后台任务路径上**没有 setInterval/周期采样器**。

### 2.3 v4 查询面（关键发现）

- 方法注册表 @1289409：`backgroundBashOutput:"v4/conversation/backgroundBashOutput"`。
- dispatch @15661158：`case Kd.backgroundBashOutput: return await this.requireV4Gateway().backgroundBashOutput(t.params)`。
- `requireV4Gateway()` @15671104：`if(!this.context.v4Gateway) throw new Rl(-32603,"v4 gateway is not initialized")` —— 实测 stdio 连接上已初始化，**可用**。
- 网关实现 @15306406：`let{sessionId,workId}=Z8r.parse(t); return ppn.parse(await this.host.readBackgroundBashOutput(sessionId, workId))`。
- 执行适配器实现（@2305621 附近）：`readBackgroundBashOutput(t,n){let o=this.backgroundTasks.get(t); if(!o||o.sessionId!==n||!o.isBash||!o.outputPath) return {kind:"unavailable",workId:t}; …读 outputPath 尾部 ≤8192 字节}` —— **进程内 Map 查找 + 输出文件尾读取**，无 IPC、无持久索引；另一实例必然 `unavailable`。
- 结果 schema（ppn @841684）：`{kind:"output", workId, status: 6 值枚举（无 lost）, output≤8192, truncated, outputPath}` 或 `{kind:"unavailable"|"unsupported"|"read_failed", workId, code?}`。

### 2.4 排除项

- **MCP tasks 面**：bundle 里有完整 `tasks/get|tasks/list|tasks/result|tasks/cancel|notifications/tasks/status` zod schema（@4636422/@4653637，status 枚举 `working|input_required|completed|failed|cancelled`，带 `ttl/pollInterval` 字段）——这是 MCP 协议自带的 tasks 扩展 schema，**不是** ZCode 原生后台任务接口；实测 4 个方法全部 -32601。
- **定时器常量**：`obe=3e5`（5 分钟）只用于 `auto_on_timeout` 模式的前台转后台期限（`runBashWithBackgroundLifecycle` @2302184；Bash 工具调用点 @7719597：`run_in_background → {mode:"explicit"}`，**不装任何定时器**——`sleep 720` 不会被更短超时杀掉）。`WebRemoteControlV2Heartbeat`（intervalMs 默认 5e3）属于 web 远控，与后台任务无关。任务 ID 格式 `exec_${crypto.randomUUID()}`。

## 3. 动态实测（720 秒全量）

提示词（一轮）：起 `sleep 720`（run_in_background）→ 只回 STARTED；收到完成通知后只回 CALLBACK-DONE。实测模型照做，全程两个模型回合。

### 3.1 时间线（ms = 连接起点相对值）

| 事件 | ms | 证据 |
|---|---|---|
| session/send 派发 | ~2,400 | out 线 |
| 后台任务登记推送 #1 `running`（无 pid） | 5,656 | session.updated，keys 无 pid/startedAt |
| 后台任务推送 #2 `running`（+pid=1744,+startedAt） | 5,657 | 同秒双推，diff=[pid,startedAt] |
| 首回合终态（response+usage） | 7,074 | 回复 STARTED |
| 查询接口探测 18 项 | 7,000–8,800 | 见 §4 表 |
| 第二实例 resume + subscribe + 查询 | 8,700–33,900 | 见 §5 |
| **静默观测窗** | 34,000–725,000 | 见 §3.2 |
| 终态推送 #3 `completed`（F2r 全字段，outputBytes=0） | 725,844 | session.updated |
| 回调回合 `turn.started`（inputSource="background_task"，backgroundSource="bash"，turnNumber=1） | 725,850 | session/event |
| 回调回合流式 CALLBACK-DONE → `turn.completed`（response="CALLBACK-DONE"） | 727,639 | session/event |

### 3.2 静默窗流量构成（35s–725s，约 690 秒）

入站通知**只有两种**：`process/resourceSample` ×12（**精确 60 秒间隔**，intervalMs≈60012，载荷是 app 进程 CPU/RSS/heap，**无任何任务字段**）+ `process/mcpResourceSamples` ×2。`session.updated` ×0、`v4/telemetry/event` ×0、无心跳。90 秒预演（zcode-probe-fkRHtU）结果一致。

该任务 ID 的 `session.updated` 全程共 **3 次**：按 status 分组 running=2、completed=1；相邻间隔 min=1ms、median=1ms、max=720187ms；每次变化的字段：#1→#2 `[pid, startedAt]`，#2→#3 `[cancellable, status, completedAt, outputBytes, outputTruncated, stderrBytes, stdoutBytes]`（outputBytes 0→0，始终为 0——静默任务的字节计数全程不变，指纹字段实际只被 status 驱动）。

终态顺序：`session.updated(completed)` → `v4/telemetry turn.started` → `session/event turn.started`（input 以 `<task-notification><task-id>…<status>completed` 开头）→ 模型流 → `turn.completed(response="CALLBACK-DONE")`。

## 4. 查询接口探测（任务在跑时，@7–9s）

| 方法 | 参数 | 响应 |
|---|---|---|
| session/listBackgroundTasks | {sessionId} | **-32601** Method not found |
| session/getBackgroundTask | {sessionId, taskId} | **-32601** |
| session/backgroundTasks / session/tasks / task/list / session/get / session/info | {sessionId} | **-32601** |
| tasks/get, tasks/list, tasks/result, tasks/cancel | {taskId} | **-32601**（MCP schema 存在但 app-server 不暴露） |
| **v4/conversation/backgroundBashOutput** | {sessionId, workId} | **OK**：`{kind:"output", status:"running", output:"", truncated:false, outputPath:…}` |
| session/subagents | {sessionId} | OK：`{revision, childSessionIds:[], running:[], ended:{total:0}}`——只列子代理会话，不含 bash 任务 |
| session/read / session/messages | {sessionId} | OK：消息日志（含模型回合与工具部件），非实时任务状态 |
| session/events | {sessionId} | OK：会话事件日志（持久化事件流，可事后核对，非实时查询） |
| session/debug | {sessionId} | OK：模型请求轮次 usage 记录 |
| session/list | {} | OK：会话列表（status: idle/running），无任务明细 |

终态后再查询一次（@728s）：`{kind:"output", status:"completed", output:""}`——同实例下终态可查、输出可读。

## 5. 跨实例 resume（任务在跑时，@8.7–33.9s）

第二实例 `session/resume` 成功（响应是消息回放，含 model_change timeline），`session/subscribe` 后观察 25 秒：**15 条消息全部是** `startup/storageState`、`session/lifecycle/changed`、`v4/conversation/contextCompositionChanged`、`process/mcpTelemetry`——**没有任何后台任务快照/回放**（`taskVisibleInResume=false`）。第二实例对同一 `{sessionId, workId}` 调用 `v4/conversation/backgroundBashOutput` → **`{kind:"unavailable"}`**（查询是进程内 Map，见 §2.3）。

**重启对账结论：协议层无法对账。** 重启后既看不到在跑任务、也查不了它的状态；唯一线索是最后一次推送里持久化的 `outputPath/stdoutPersistedOutputPath`（F2r 字段），AgentDeck 可以直接读文件尾判断有没有新输出（文件级，不能判进程死活），以及 `session/events` 日志里的最后已知状态（历史，非实时）。

## 6. 对 unified-monitor.md 的直接影响

**§5.4（存活证据）**：「精确任务 ID 的状态通知」作为存活证据要改成——**终态通知才算**；`running` 推送只在登记瞬间出现一次，之后永不出现，不能当作任何依据。静默期唯一的线级流量是 60 秒 `process/resourceSample`（app 进程级 CPU/RSS），它能证明 app-server 进程活着，恰好对应表中「不能单独作为存活依据：整个 app-server 还活着」——现在有了精确的周期（60s）与字段证据。同实例内 `v4/conversation/backgroundBashOutput` 是**新增的、此前方案未知的主动存活证据**：Map 查找 + 读 ≤8KB 文件尾，成本低、可周期轮询，返回 running+outputPath 可读即强存活；`unavailable/read_failed` 分别对应「任务不在本进程」「输出文件丢失」。

**§9（shadow 禁新增后端协议请求）**：如果 shadow 想用 backgroundBashOutput 轮询做存活观察，属于「新增后端协议请求」，按现约束只能等 enforce。两点缓解：① 它是只读查询；② 传输层上响应按 id 匹配 pending、不进 onMessage 事件管道（`zcode-transport.ts` dispatch 先摘 pending 再 return），不会续命现有看门狗——若自建探测连接则完全绕开事件面。建议 M0 契约里明确把「同实例任务查询」列为 enforce 专属采样器。

**§12（重启对账）**：实测坐实最坏分支——resume 不回放、跨实例查询 unavailable，步骤 4「有可靠的提供方查询能力时才重新对账」在 ZCode 上**不成立**（同实例查询能力随进程消失），重启后在跑任务只能按步骤 3 标 `orphaned / unknown`。可在台账里加存 `outputPath`（推送里就有），重启后用文件尾做**降级对账**（只判「有无新输出」，判不了死活），并在界面上如实区分「文件无新输出」与「状态未知」。

**M4（后台静默裁决）**：静默是**常态而非异常**——720 秒零信号、0 字节输出，任何「N 分钟无新输出」的启发式都推不出死活（本实验里任务好好的）。因此：① 取消「静默到期按成功收尾」是必须的（静默期无任何信号，误杀概率 100% 由预算决定）；② `quiet / stalled` 的区分不能靠推送指纹（指纹只被 status 驱动，静默期永不变化），只能靠主动查询 backgroundBashOutput（enforce 模式）；③ 总上限 `capped` 到期时若仍查询到 running，结论应写「仍在 running、被预算截断」，保留任务不取消（cancelBackgroundTask 有现成协议，响应含 snapshot）；④ 现有 `zcode-background.ts` 的指纹/`lastActivityAt` 机制在静默 bash 任务上等效于「startedAt 之后永不刷新」，其静默孤儿判定实际等价于总时长判定——设计 M4 预算时按「登记后无任何事件」计。

## 7. 证据文件与复现

- 探测脚本：`scripts/probe-zcode-background.mjs`（已提交；`node scripts/probe-zcode-background.mjs [--silent-seconds 720] [--out <dir>] [--skip-query] [--skip-resume]`，输出 summary.json + 逐行 wire-log.jsonl）。
- 原始线级消息（未提交，临时目录）：全量 `C:\Users\admin\AppData\Local\Temp\zcode-probe-BjVrkW\wire-log.jsonl`（276 行，含每条 in/out 的完整载荷与 ISO 时间戳）+ `summary.json`；90 秒预演 `C:\Users\admin\AppData\Local\Temp\zcode-probe-fkRHtU\`。临时目录可能被系统清理，报告内已摘录全部关键载荷。
- 静态扫描脚本与结果：`%TEMP%\zcode-probe\static-enum.mjs` / `static-enum.txt`（未提交；结论已全文录入本报告并附字节偏移）。

## 8. 未能验证的点

- bundle 内无内嵌版本号字符串；版本以 ZCode.exe 3.19.1.10833 + bundle size/mtime 代替。
- `lost` 状态的实际产生条件未实测（仅静态确认它在 F2r 枚举中、在 v4 查询枚举中缺席）。
- 子代理/工作流族后台任务（SubagentSpawned/DynamicWorkflowRunProgress）的推送节奏未实测——本任务只覆盖 bash 族（taskKind="bash"）；`session/subagents` 只列子代理会话，两族识别仍按 `zcode-background.ts` 现行四族逻辑。
- 第二实例在任务完成瞬间是否收到终态推送未测（第二实例只存活 25 秒，任务 12 分钟后才终态）。
- `session/events` 持久化日志是否包含后台任务事件全文，只确认到「响应很大、疑似含全量事件」，未逐条核对。
