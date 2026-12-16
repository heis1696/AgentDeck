# Monitor 差分基线（M0）

已覆盖场景在 off 与 shadow 两种模式下比较业务输出面；未覆盖的路径不在保证范围内（见文末「未覆盖项」）。

## 运行和更新

- `npm run smoke:monitor-baseline`（等价 `node scripts/smoke-monitor-baseline.mjs`）：同进程跑两遍，逐个场景逐面比较字符串，再比对清单中的 SHA-256。
- `node scripts/smoke-monitor-baseline.mjs --export <dir>`：导出首遍文本；清单不一致时也会导出。
- `node scripts/smoke-monitor-baseline.mjs --update-baseline --export <dir>`：经审查输出差异后更新清单；不能用来掩盖未审查的行为变化。
- `--mode shadow`: run off and shadow twice, compare every recorded business surface, and compare normal shadow trace hashes against `scripts/baselines/monitor-shadow.json`.
- `--mode shadow --faults sink-throw|ring-full|duplicate-signal`: exercise a throwing sink, a capacity-four ring with verified overflow, or duplicate delivery. Fault traces are exported but are not compared with the normal trace baseline.
- `--mode shadow --export <dir>` exports raw manager trace per scenario; S01/S02/S05 do not use the manager and have an empty trace. Review export before `--mode shadow --update-baseline`.

## 场景和输出面

- S01：入口 settled/inactive、等待后 settled/woken/capped、两次心跳；仅有 `result`，纯函数不创建其他输出面。
- S02：窗口内、超窗后 Promise 继续、异常身份；仅有 `result`，纯函数不创建其他输出面。
- S03：计时器/主动 expire、旧记录取消不删除新记录、toolId/toolCallId 重复 started、暂停恢复、shutdown 不裁决；仅有 `result`，这些直连场景没有任务存储或后端。
- S04-investigation-feedback / S04-late-investigation-feedback：真实 Runner、TaskService 与两个脚本回合，捕获领队八面及子单事件/快照；前者子单完成后回灌，后者等待上限后在下一条消息附带迟到调查报告。这是调查分支，不等同 `<delegate>` 委派回灌。
- S05-callback / stale-orphan / wait-cap / manual-complete / in-turn：真实 ZCode 适配器连接独立复制的 app-server；采 `events`、`result`（含等待快照）、`calls`、`cancellations`、`prompts`；适配器直连没有任务索引、快照或 Runner 队列。回调由控制文件在观察等待态后触发；in-turn 回合中登记任务后立即续聊，随后人工跳过等待。
- S04-done / S04-cancel-queued / S04-idle-retry / S04-sendnow-ok / S04-sendnow-rollback / S04-queue-autodrain / S04-queue-paused：真实 TaskRunner、TaskStore 和脚本化后端；采集 `events` 原始 UTF-8、`index`、`snapshot`、`result`、`calls`、`cancellations`、`prompts`、`queue` 八面。done 场景 usage 落盘后才发送 final；cancel 场景先入队再取消并验证队列保留；rollback 场景事件日志不存在，输出空字节；calls 只含本场景使用的方法，prompt 全文单独记录；零计数表明没有调用对应方法。

每项独立按 UTF-8 字节计算 SHA-256；清单没有的输出面为不适用或未覆盖，不代表其为空。S04 导出的 `events.json` 内容实际为原始 JSONL；S05 为适配器事件数组 JSON。

## 确定性与归一化

在加载任何构建 bundle 前设置手拨的 `Date.now()`、`performance.now()`；每轮重置起点与固定种子的 xorshift32。`Math.random`、`crypto.randomUUID` 和同步 `crypto.randomBytes(size)` 从同一 PRNG 派生。真实定时器只投递回调；等待窗口和内核预算通过参数设置，先移除继承的 `AGENTDECK_*`，再固定 `AGENTDECK_TURN_IDLE_MS=5000`、`AGENTDECK_TURN_CAP_MS=5000`、`AGENTDECK_RETRY_DELAY_MS=0`、`AGENTDECK_BG_WAIT_CAP_MS=1000`。S05 分场景覆盖 `AGENTDECK_BG_WAIT_CAP_MS` 和 `AGENTDECK_BG_STALE_CAP_MS` 为 250 或 5000、`AGENTDECK_BG_KEEPALIVE_MS=5000`。usage 逐事件轮询等待持久化，不使用固定睡眠猜落盘时机。构建输出和运行数据使用各自临时目录。

仅对 S04 存储文本和调查回灌 prompt 原文应用：
1. 把本场景数据临时目录的原样路径替换为 `<TEMP>`。
2. 把当前进程的 JSON 数值字段 `"pid":<当前 PID>` 替换为 `"pid":"<PID>"`。
3. 紧随上述 PID 字段的进程启动身份 `instance` 替换为 `<INSTANCE>`；Windows 上该值由系统进程启动时间产生，进程间不一致。

除此之外不做清洗。`result` 等夹具自有数据用固定格式 JSON 序列化，不对事件流重排或忽略字段。

## 未覆盖项与后续接口

- S03 未覆盖回收中的实际 session/launch stop 调用差异的完整矩阵；尚无真实 Runner 的 shutdown 场景。
- S04 已记录立即发送期间任务变更回调内的 `isIdle()`：当前旧实现在 cancelled 通知时可见 true，随后运行中为 false；不能断言完全不闪烁。仍缺非回调窗口的连续观察；`<delegate>` 委派回灌及迟到委派回灌尚未驱动（已覆盖只读调查的及时与迟到报告）；真正委派路径还需把 worktree/合并及相应子单回灌接入脚本化同步夹具。
- S06 通过 S05-stale-orphan 覆盖 ZCode 背景取消，通过 S01/S03 间接覆盖 child-wait 和旧 watchdog 身份；未覆盖 Claude/AGY 成功收尾：其假 CLI 与 transcript 输入尚未移植为可控逐步注入的差分夹具。现有各专项 smoke 独立通过不等于这些行为进入差分清单。
- 对现有脚本化输入流，尚未完成所有异步状态机与真实 app-server 进程时间/随机源的隔离（复制夹具中其余未使用的旧分支保留真实时间；S05 所用四条限时退出依赖适配器现有真实定时器，回调改由文件握手触发）；尚未完成所有环境变量与随机/时间派生 ID 在各后端调用链的审计。工具不应被当成全场景 off/shadow 裁判。
- `harness.mjs` 导出 `createRunner(..., ports)`，原样透传 ports；shadow 为每个场景建一个管理器并注入它的 `port`。S03 直连内核的多个实例共用一个**对象形状**的桥接端口（`deliver` 时才取当前场景的端口）——内核、runner、管理器统一用 `MonitorSignalPort`（带 `deliver` 的对象），传成函数会被内核的 try/catch 静默吞掉、观察等于没接。管理器的调度次数必须为 0（运行时用的是「一调度就抛错」的时钟）。
- 两份基线清单按文本比对，读入时把 CRLF 统一成 LF：`core.autocrlf` 检出不会把换行差异误判成行为变化。
- `scripts/baselines/monitor-shadow.json` 在内核接管点变更（`target.attempt`、解除信号）后重生成。trace 里 `verdict` 的 detail 区分 `timer`（计时器到点，真超时）与 `sweep`（被取消/立即发送借道 `expire()`，不是超时）；每次武装是一条独立的观察记录，正常结束时以 `release/disposed` 关闭，关机边界以 `release/shutdown` 关闭。
- 新增或改动观察信号会让 trace 基线变化：先 `--mode shadow --export <dir>` 人工看过差异，再 `--mode shadow --update-baseline`；业务基线与 trace 基线分开审查。
- 管理器的可归因规则（方案 §5.5）：按身份投递的信号必须带区分键（定向 `monitorId`、同一个 `attempt`，或 `runId` / `turnId` / `generation` 之一）。看门狗观察信号始终带 `target.attempt`，夹具不经手；夹具自己往端口投信号时也要带。2026-12-16 审码判官复核后的内核修正没有改变两份基线：业务 `8a86e5de…`、shadow trace `59c79cee…`。
- M2 交权及复核修正（2026-12-16）：`createRunner` 现按组合根口径为 `TaskRunner` 注入宿主 `MonitorManager`（`off` 为 `{ default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce' } }`，`shadow` 为 `{ default: 'shadow', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce' } }` 并复用同套 `sink-throw` / `ring-full`（含 `endedRetentionLimit: 1` 混合模式淘汰压力） / `duplicate-signal` 故障注入与「无在途 enforce owner 时严禁调度」时钟守卫）；`S01`/`S02`/`S04-investigation-feedback` 改用单一单调时间域显式推进逻辑时钟。业务基线更新为 `098dc6a0…`（经审查仅 `S04-investigation-feedback.events` 与 `S04-late-investigation-feedback.events` 变化：B1 将「调查结果已回灌 / 调查尚未完成」留痕移至 `sendTurn` 与 H2 核验确认之后，杜绝失败发送留假留痕；其余 29 个场景全部面逐字节不变），shadow trace 基线更新为 `019d4168…`（仅上述两场景单调时间戳 `+1ms`）。
- S04-sendnow-rollback starts from a done task without a resumable session; no turn watchdog is started and the trace is empty. A rollback during an active turn remains uncovered.
- S04-sendnow-ok observes cancelled/true, cancelled/true, running/false in the synchronous task change callback (status / `isIdle()`). This old behavior is relevant to I09/I13.

Shadow trace 条目原样导出、不做清洗，不受业务面归一化规则影响。harness 把端口当成不透明接口使用，不检查信号字段。
