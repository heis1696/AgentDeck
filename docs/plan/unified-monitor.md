# 统一监测器（Monitor）：等待、超时与存活监测的统一方案

> 状态：**M0–M7 全 7 阶段完工收官（六轮红队与 Astra大人 R1–R3 终审全量闭环、全套 29 道离线验证门全绿）**。前序已提交里程碑：M0/M1（`2044dff`）、M2（`c3d5521`，六轮红队闭环 `ccl_mxpn66g2_abca55` / `ccl_mxpo79us_4c195f` / `ccl_mxppc47w_025bb4` / `cns_mxpqaikt_5bff7e` R1–R3）、M3（`6146282`，红队闭环 `ccl_mxpvuhnr_dbe7c7`）、M4（`cdc3856`，多轮红队闭环 `ccl_mxpy6b96_c7b03a` / `ccl_mxpzhnhn_82afa1` / `ccl_mxq0ohui_afedd1` / `cns_mxq22dkc_e6da71` R1–R2）、M5（`9262d14`，三轮会议红队 + Astra终审 `ccl_mxq5k1j5_d74f62` / `ccl_mxq7hlq7_957839` / `ccl_mxq97v1t_f3f4e6` / `cns_mxqap01u_dae297`）、M6（`83cd49a`，三轮会议红队 + Astra三轮终审 `ccl_mxqekgg6_6c9600` / `ccl_mxqgtve8_8889cf` / `ccl_mxqj6cik_e27d6b` / `cns_mxql4omh_a3058d` R1–R3）。**M7 资源层交权与全链审计（已完工）**：补齐纯策略 `worktreeBuildStrategy`（记录级每阶段高水位，零全局 Map 淘汰/泄漏）/ `worktreeBuildApplicableBudgets` / `externalProcessStrategy` 并在 Electron / Sidecar / `TaskRunner` 三组合根全 6 类运行期监测全部切至 `enforce`；纯 Node 驱动 `src/main/execution/worktree-build-monitor.ts` 接管 `src/main/git.ts` 建工作树与调用方；经三轮双视角红队会议（`ccl_mxqpwp61_232e0b`、`ccl_mxqrar4w_da9bc1`、`ccl_mxqsr63x_8f5214`）及 Astra大人 R1–R3 终审（`cns_mxqtk9bl_f1584f`，R3 0 Blocker / 2 High 有条件放行并全量收紧闭环），`scripts/smoke-monitor-invariants.mjs` 扩至 **86 组不变量断言 + 214 项真实源码变异红证**（含 M7 14 组 / 62 项，覆盖 I01–I16 运行路径直接回归），五模式差分基线零漂移、`schedules=0`，全套 29 道离线验证门全绿，同步收口 `ARCHITECTURE.md` / `API.md` / `INVENTORY.md` / `unified-monitor.md` 四文档（施工基线 `main @ 53c48c9` v0.41.0）。
> M1 内核经审码判官独立复核后按 §13「独立复核与处置」修正。复核的总体结论（**不能据此交出 M2 裁决权**）不变，M2 的前置条件同见 §13。
> M0 查清结论见 §19；契约定稿见 §5.5、§10、§11.4；不变量覆盖情况见 §14.5；M1 的范围决定见 §13。
> 决策：2026-12-16 与用户逐条确认（§2.1）。
> 设计把关：Astra大人（咨询 `cns_mxp5yo6m_51608e`，结论「有条件通过」，建议 M0、M1 先行）。
> 本稿中标注「已核实」的事实均由领队对照源码逐条确认过。

---

## 1. 为什么做

一天之内五次事故，全是同一个毛病的不同表现：

| 事故 | 表现 | 状态 |
|---|---|---|
| 只读调查 10 分钟上限 | 到期把超时文字当报告回灌，真结果丢失 | 已修，v0.41.0 已发 |
| 回合 30 分钟总时长上限 | 一直在出活的回合被从中间掐断 | 已改为按静默判停，v0.41.0 已发 |
| 后台静默 20 分钟上限 | 安静但活着的监视器被当残留进程取消，并按成功收场、不留痕迹 | 已修（M4，`background-task` 切 `enforce`，静默仅标 `quiet/stalled`、总上限 `capped` 不取消/不树杀/不重试） |
| 回合内干等后台任务 | 平台的回调等待不启动，界面无状态；回合被判「10 分钟无进展」且不落时间线；用户随后发消息被读成「手动打断」；重启后旧后台任务成孤儿 | 已修（M3 补回合内登记即观察与重启孤儿未知态对账；M4 补 post-turn 静默不误杀；M6 补回合层单裁决者、`releaseWaiter(superseded/user-stop)` 分因与 `kind:'monitor'` 落盘） |
| 建工作树 960 秒超时 | 领队盲等 16 分钟后才收到拒单 | 已修（M7，`worktree-build` 切 `enforce`，四阶段周期可见状态经 `kind:'monitor'` 落盘、单调进展在总上限内顺延且不缩短初始预算、Git 层独责树杀与 fail-closed 归属清理绝不误删非本人资源） |

根因五条：

1. 至少 12 处各自实现的计时器，散在适配器、执行内核、运行器、咨询服务、委派编排五层。
2. 用代理信号代替存活判断：「有输出」不等于活着，「跑了多久」不等于卡死，「台账里有」不等于存在。
3. 到期后怎么说没有规矩：有的算成功，有的算失败，有的把超时文字当结果，有的什么都不说。
4. 没有可观测性：界面没有统一的等待状态，时间线是零散文字，没有诊断入口。
5. 验证是「一个场景一条冒烟」，没有跨机制的不变量兜底。

---

## 2. 已定的决定

### 2.1 用户确认的方向

1. 一个监测器管理类，作为唯一入口和出口：接收所有创建监测的请求、管理监测器、负责正确回调。
2. 一个监测器基类，统一数据结构。
3. 多样性走策略模式：每种监测一个策略。
4. 存活裁决：确认活着只受总上限约束；确认死了用空转时限；状态未知按「活着但标记未知」处理并如实显示。
5. 第一步只记录、不改变行为，之后再逐类把裁决权交给管理器。
6. 新增一种结构化事件记录监测的开始、进展和结束。
7. 现有未提交改动（调查等待、回合静默判停）保留并已随 v0.41.0 发出。

### 2.2 本稿采纳的四条架构约束

来自设计把关，目的是不把分散的错误集中成一个更危险的单点：

| 约束 | 含义 |
|---|---|
| 统一的是监测与裁决，不是业务副作用 | 管理器可以决定「结束等待」，不能自行取消子单、杀进程、提交任务终态、确认报告送达 |
| 监测的是具体目标，不是笼统的任务 | 一个任务可以有多个运行、回合、后台任务。宿主活着不代表工具活着，工具活着不代表后台任务活着 |
| 结束等待、目标终态、报告送达是三件独立的事 | 等待超时不等于目标失败，更不等于已有回复可作为成功结果 |
| 同一监测对象只能有一个有副作用的裁决者 | 观察者可以多个，裁决者只能一个 |

### 2.3 对「一个全局管理器」的精确界定

一个执行宿主一个管理器。Electron 主进程一个，sidecar 一个（`src/main/sidecar-runtime.ts` 会创建独立的 `TaskRunner` 和 `TaskStore`）。
跨进程共享事实，不共享内存里的计时器。没有运行归属的宿主只能观察，不能裁决。管理器在组合根创建并注入，不做模块级静态单例。

---

## 3. 目标与非目标

**要统一的契约**：谁在等、等什么、凭什么认为还活着、为什么结束等待、目标最终怎么样、结果是否已经送达。

目标：

- 所有等待走同一个入口和出口，裁决口径一致。
- 活着的目标不被误杀，死了的目标不被傻等，结束原因如实可见。
- 事故类问题由不变量测试拦住，而不是靠人审。

非目标：

- 不重写任务状态机，不改造待发送队列的语义。
- 不改变模型的工具调用协议。管理器无法唤醒阻塞在工具调用里的模型，它解决的是可见性、误杀和最终对账。
- 不把协议竞态保护（stop 后等旧终态、完成宽限、排水窗、回合令牌）当普通超时删掉，它们仍归适配器。
- 不碰壳内信任链（`bootstrap.ts`、`hot/resolve.ts`、`hot/trust.ts`），不新增运行时 npm 依赖。

---

## 4. 总体结构

```
src/main/execution/monitor/
  monitor.ts            基类：身份、状态转换、证据、预算、一次性结束、不可变快照
  monitor-manager.ts    唯一入口和出口：创建、登记、调度、裁决、回调
  monitor-clock.ts      可注入时钟与调度
  monitor-signal.ts     信号类型与窄端口定义
  strategies/           纯策略，不读时钟、不碰计时器、不 import TaskStore / TaskRunner
  index.ts
```

依赖方向：`monitor/` 是整个 `execution/` 目录的依赖底层，比现有模块更严格，不反向引用 `runner.ts`、`delegate.ts`、`store.ts`。

```
组合根（index.ts / sidecar-runtime.ts）
  ├── MonitorManager（基类 + 时钟 + 策略）
  ├── TaskRunner（ExecutionKernel、TurnEvents、Delegate、ChildSpawner）
  ├── ConsultService / InnerCouncilService / AgentSessionRegistry
  └── Backend → BackendSessionEvents → bindTurn → SessionTurnRouter → TurnEvents → MonitorSignalPort
```

基类不是业务继承树。不做 `TurnMonitor extends ToolMonitor` 这种链，策略以组合方式注入。

---

## 5. 统一数据模型

### 5.1 身份

```
monitorId            这一次监测的唯一身份，不能用 taskId 代替
hostInstanceId       执行宿主
taskId / runId / turnId? / generation?
targetType / targetId / attempt?
ownerToken           内部校验用，不原样推给界面
```

### 5.2 三条互相独立的状态轴

```
生命周期：open → paused → open → ended
存活状态：alive / dead / unknown
进展状态：advancing / quiet / stalled
```

一个安静的后台监视器可以同时是 `open + alive + quiet`。进展是事件，不是生命周期状态。

### 5.3 五个时间戳不能合并

| 字段 | 含义 |
|---|---|
| `lastProgressAt` | 最近一次有效业务进展 |
| `lastEvidenceAt` | 最近一次目标存活证据 |
| `lastTransportAt` | 最近一次传输活动 |
| `lastReportedAt` | 最近一次向用户报告 |
| `startedAt` | 起算点 |

### 5.4 各类目标的存活证据

| 监测对象 | 相对可靠的证据 | 不能单独作为存活依据 |
|---|---|---|
| 子单 | 当前子单运行归属、终态提交、对应宿主进程身份 | 单独的 `running` 状态、旧租约时间 |
| 后台任务 | 精确任务 ID 的状态通知、结果通知、可验证的任务查询 | 整个 app-server 还活着、平台合成心跳 |
| 回合 | 有归属的协议消息、工具阶段变化、终态、关联请求状态 | 无关遥测、其他回合的收包 |
| 工具调用 | 精确工具 ID 的开始与结果 | 开始之后无限等待 |
| 建工作树 | Git 子进程身份、单调递增的检出进度、退出结果 | 重复的进度文本、目录已出现 |
| 外部进程 | PID 与进程实例一致、明确的退出通知 | PID 单独存在 |
| 派单回执 | 实际建单、拒单或执行承诺 | 快答窗口结束 |

两条硬约束：

- **执行租约不能当心跳。** 创建执行归属时会写入 30 秒的 `leaseExpiresAt`，但代码里没有按周期续约的链路。沿用 `persistence.ts` 的 `processOwnerState()` 三态判断和 `store.ts` 的 `recoverDeadRuns()` 条件提交。Windows 上的探测会同步启动 PowerShell，必须按进程实例合并、限频、缓存。
- **未知状态必须有兜底预算。** 允许长期 `unknown` 的等待都要有一个不可被自身心跳刷新的最终处置预算；终态已明确、连接明确退出、调用方归属失效时不再空等。否则握手彻底挂死会从 10 分钟变成 4 小时。
- **ZCode 后台任务的证据等级（协议实测，§19.2）。** `running` 推送只在登记瞬间出现一次，静默期零推送，不能当存活证据；每 60 秒的 `process/resourceSample` 只证明 app-server 活着，属 `transport`；同实例查询 `v4/conversation/backgroundBashOutput` 是可用的主动存活证据（`target-query`），但它是新增协议请求，只能由 enforce 模式的采样器发起，shadow 不发；跨实例没有查询，resume 不回放在跑任务。

### 5.5 定稿契约（M1 已落地，`src/main/execution/monitor/`）

**身份**：`monitorId`（不能用 taskId 代替）、`hostInstanceId`、`identity { taskId, runId?, turnId?, generation? }`、`target { type, id, attempt? }`、`ownerToken?`、`authority: 'owner' | 'observer'`、`waitsOn?`（因果等待链，指向被等待的 monitorId：回合 → 工具调用 → 后台任务；只记录与检索，**不传播存活**）。`attempt` 每次武装递增：同一运行内重新武装看门狗不得与上一次的观察记录相撞。
**可归因规则（R2 的落地口径）**：「不符」才无效，缺字段不当成不符；但只有 `taskId` 不足以定位一条记录——按身份投递 / 释放必须对得上一个区分键：定向 `monitorId`；目标带 `attempt` 时必须是同一个 `attempt`；否则 `runId` / `turnId` / `generation` 之一。`settleTarget` 按身份结算必须给出完整目标键 `{ identity, target }`（终态只属于一个目标）；只有 `findByIdentity` 是展示用的只读查询，允许模糊匹配。

三条轴与五个时间戳按 §5.2、§5.3；另有 `lastLeaseAt`（租约不能当心跳）。

**证据种类**（`evidenceKind`）：`target-status` / `target-result` / `target-query` / `attributed-message` / `tool-phase` / `process-identity` / `checkout-progress` / `exit` / `progress` / `transport` / `platform-heartbeat` / `lease` / `none`。后四种只计数或只刷新对应的传输、租约时间戳，不构成存活证据。

**信号分类**（`MonitorSignalKind`）：`progress`（有效业务进展，刷新 `lastProgressAt` 与 `lastEvidenceAt`）、`evidence`（只刷新 `lastEvidenceAt`）、`transport`（只刷新 `lastTransportAt`）、`heartbeat`（只计数）、`lease`（只刷新 `lastLeaseAt`）、`terminal`（目标终态）、`verdict`（旧路径的真实裁决，仅 shadow 采集）、`control`（`armed` / `pause` / `resume` / `release` / `owner-changed` / `wake`，由管理器直接处理，不经过策略）。

**结束记录**：`MonitorEnd = { exit, reasonCode, endedBy, liveness, progress, targetOutcome, elapsedMs, atWall, evidenceKind, detail? }`（`detail` 保留结束来源，如看门狗的 `timer` / `sweep`，只读快照不必回查 trace），`endedBy ∈ { target, caller, manager, ownership }`，`targetOutcome ∈ { unknown, running, succeeded, failed, lost }`（取值见 §11.4）。

**预算**：`totalMs`（绝对上限，起算于 `startedAt`；进展、心跳、证据都不能移动它。暂停期间冻结、恢复时顺延——2026-12-16 已由用户拍板确认，见 §13 M4）、`idleMs`（仅 liveness=dead 时生效）、`unknownMs`（仅 liveness=unknown 时生效，起算点 `max(startedAt, lastEvidenceAt)`，不可被 heartbeat / transport / 自身 trace 刷新）、`evidenceTtlMs`（alive → unknown 的衰减）、`quietMs` / `stallMs`（进展轴）、`heartbeatMs`（周期报告）。alive 的目标只受 `totalMs` 约束；空转截止只许后移。非有限值（`NaN` / `Infinity`）视为未配置，负数按 0 计（`normalizeBudgets`）。

**模式**：`off`（`open()` 返回 undefined，端口空操作，零记录零定时器）、`shadow`（建记录、写环形缓冲与 `TraceSink`；**零定时器、零业务回调**；按信号惰性建立 `authority: 'observer'` 的观察记录；`verdict` 信号结束观察记录）、`enforce`（调度并经唯一出口回调）。可按监测种类单独覆盖（`mode.kinds`）。**M1 不接线组合根，生产等价于 `off`。**

**端口**：内核、运行器、管理器统一用 `MonitorSignalPort { deliver(signal) }`（带 `deliver` 的对象）；`deliver` 永不抛，异常只进 `onError` 与 trace。内核的看门狗观察点经 `ExecutionKernelPorts.monitorSignal`，运行器经 `RunnerPorts.monitorSignal` 原样转交；适配器不持有管理器实例。

**基类与管理器硬性保证（策略不可覆盖）**：

- R1/I01 结束至多一次，结束回调至多投递一次。
- R2/I02 已结束、`monitorId` 不符、`ownerToken` 不符、`turnId` / `generation` 不符、旧 `revision` 的回调一律无效；按身份匹配时优先未结束的记录，且必须满足上面的可归因规则。
- R3/I03 进展只能把空转截止往后推；普通心跳不能刷新绝对上限。
- R4/I04 相同进展指纹不算新进展（每条监测保留最近 128 个指纹，`A → B → 重放 A` 同样不算）。
- R5/I05 heartbeat、lease、管理器自己的 trace 不作为目标证据或进展。这是内核硬约束、策略不可覆盖：heartbeat / transport / lease 种类的信号，以及自带非证据种类的信号，经策略解释后得到的进展、终态、存活证据一律剥掉，只保留租约时间戳。
- R6/I06 unknown / quiet 不会自行变成 dead 或成功；dead 只能来自终态（failed / lost）、exit 证据或采样分类；管理器裁决（`capped` / `idle-expired`）不写 succeeded / failed。采样得到的 dead 是推断，随后的真实终态照常写入并结束。
- R7/I07 H2 送达凭据闭环：仅 `enforce + owner` 在存在真实终态或迟到终态时签发 `MonitorDeliveryReceipt`（`claimDelivery` / `takeLateDelivery`）；同一记录并发领取互斥；发送失败调 `releaseDelivery` 释放后可重领重试；`confirmDelivery`（及收紧后的 `markDelivered`）必须凭当前有效凭据且对已绑定的 `targetRunId` 严格相等（`undefined`/消失/换代一律拒签），至多盖章一次。业务层先按子单与目标 `runId` 验身并领证，再组装发送正文（`followUp` 迟到回灌延后至实际调用后端 `send`/`start` 前同步复验、领证并组装，杜绝异步分诊/建连期间目标换代或删除仍发出旧正文），发送并核验成功后才盖 `delegateDeliveredAt` 与落「已回灌」留痕；单目标子单监测绑定首个实际子运行 `target.runId`（`bindTargetRunId`），仅明确继承关系的自动重试可按原 `runId` 换绑（`rebindTargetRunId`），独立换代运行或匿名（`undefined`）信号均不得补记或领证；明确区分「确无宿主 owner 监测记录（如跨重启或非 enforce 降级）」与「有 owner 记录但拒领」，后者禁止发送与盖章，shadow/observer 观察记录绝不阻断或介入业务回灌。
- R8/I08 结束后的迟到终态与在途路径共用策略与 R5/I05 证据门禁并严格核验已绑定的 `target.runId`（已绑定时拒绝 `undefined` 或不同 `runId`），按原监测身份记录；`takeLateDelivery` 返回可释放重试的凭据，确认送达后至多一次。
- R9/I12 `authority: 'observer'` 的记录在 enforce 下也不被管理器裁决结束、不回调、不可领发送达凭据，只记一条「本该裁决」的预测（`would-end`）并继续观察。
- R10/I13 `dispose` 后全部 released、零残留定时器、每个结束回调至多一次；`runEvaluation` 内置 `entry.evaluating` 重入守卫（回调内触发 `release` 零递归栈溢出）；在途 `enforce + owner` 记录因 `setMode` 降级到 `shadow`/`off` 时立即以 `released/disposed` 兑现 `handle.ended`（不调 `onEnded`），防止挂起等待漏槽；`child-wait` 在首次 `onWaiting(liveCount)` 调用前即登记归零责任，且局部 fallback 管理器绝不向宿主 `onOpened` 泄漏局部 ID。
- R11/I14 同一次求值的优先级：已结束 → 忽略；caller inactive → inactive；目标终态 → settled；wake → woken；总上限 → capped；空转 / 未知预算 → idle-expired；心跳 → heartbeat；调用方 release → released。信号按到达顺序处理。调度、预算、轮询（`pollMs`）与结束耗时共用单一单调时间域（`clock.monotonicNow()`），系统钟早醒按 `isDueAt` 重挂不提前到期；`deferInitialBudgets` 供 `dispatch-ack` 等零窗口契约走宏任务定时触发（保证已兑现/已拒绝 Promise 优先胜出）。暂停期间有效预算时间冻结在 `pausedAt`（暂停中结束不累计暂停时长，暂停中写入证据恢复后不飘到未来），终态与释放信号照常生效，失活在恢复后的检查发现。
- 句柄淘汰与 `isIdle()`（M2）：惰性淘汰已结束记录（零额外定时器），默认保留上限 `512`、保留时长 `30 分钟`；**业务桶（`enforce + owner`）与观察桶（`shadow`/`off`/`observer`）配额完全独立**，shadow 观察流量与模式降级淘汰永不挤掉业务记录；保护在途领取凭据（`deliveryClaimed`）及明确登记了送达义务（`deliveryObligation: true`）且未送达的全部终态/触顶/空转/迟到记录（含正常 `settled`），硬上限 `max(limit*4, limit+16)` 兜底（硬上限只驱逐非在途领取记录）；无送达义务的快答等记录正常淘汰不挤占调查记录。`activeOwnerCount()` 仅计 `enforce + owner + 未结束（open/paused）`，`isIdle() === (activeOwnerCount() === 0)`，已作为具名在途源 `monitors` 挂入 `TaskRunner.pipeline` 与 `describeBusyReasons()`。

**调度器**：一个逻辑调度器，任何时刻最多一个物理定时器，只为最近的下次检查时间设；每次重算 `revision++`；装定时器前复查 `revision`，同步重入时不覆盖已装上的定时器。求值与调度用同一份有效预算（策略按存活状态筛选），否则策略排出的截止到了却没有状态会变。**空转防护**：上次求值之后没有任何变化的记录，它已到期的截止再求值也不会有结果（观察记录记过预测的裁决即属此类），调度时跳过这些只看更晚的；求值改了状态才允许零延迟再求值一轮。调度异常只进 `onError`，不传回业务调用栈，也不吞已提交的结束（结束事实与回调先交付，再重排）。

**唯一裁决者**：enforce 下对同一身份与目标重复创建 owner 记录会抛错。比较按「可能是同一目标」失败即拒——两边都给出的字段不符才算不同目标，缺字段的记录不能靠省略字段绕过；创建与切模式共用同一规则。监测种类必须等于目标类型。**裁决权必须显式给出**：enforce 下 `open()` 省略 `authority` 即抛错（shadow 下缺省为观察者）。`control: owner-changed`（运行归属换手）按 `inactive / caller-inactive / ownership` 结束。跨宿主的归属校验由组合根提供（M2）。

**策略**（纯函数对象，集中在 `strategies/index.ts`）：M1 实现 `child-task`、`dispatch-ack`、`background-task`、`turn`、`tool-call` 五种；`worktree-build`、`external-process` 留给 M7。**结束定性不交给策略**：exit / reasonCode / targetOutcome 的组合规则写死在基类与管理器里，策略只回答「什么算证据、什么算进展、存活怎么分类、预算怎么取」。`dispatch-ack` 到期只会得到 `capped`，管理器没有任何取消能力。

**看门狗观察点**（唯一接管点）：武装 `control: armed`、续命 `transport`、工具阶段 `evidence: tool-phase`、到期 `verdict`（`detail` 区分 `timer` 真超时与 `sweep` 被取消 / 立即发送借道，并保留在结束记录的 `detail` 上）、解除 `control: release`（`disposed` 或 `shutdown`）。**端口缺省零开销**：不构造信号、不调用任何业务探针（信号正文在确认端口存在之后才构造）；观察异常一律不外传。`runId` 在武装时冻结（运行归属先于武装建立），通知时不重读当前归属。

---

## 6. 策略

每个策略只回答四件事：怎么看目标是否活着、什么信号算进展、什么情况提前唤醒、结束怎么定性。

```
interface MonitorStrategy<T> {
  sample(target, now): { liveness, progress?, fingerprint? }   // 采样
  accepts(signal): boolean                                     // 哪些信号归我
  onSignal(signal, record): decision | undefined               // 提前唤醒等
  budgets(record): { idleMs?, totalMs?, heartbeatMs? }         // 预算，只读
  classify(record, trigger): Outcome                           // 结束定性
}
```

| 策略 | 监测对象 | 迁移来源 |
|---|---|---|
| `child-task` | 子任务运行 | `execution/child-wait.ts`（委派两处、调查）、`consult-service.ts` 的 `waitForChildTerminal`、`inner-council.ts` 首轮 |
| `dispatch-ack` | 派单建单回执 | `execution/dispatch-ack.ts` |
| `background-task` | CLI 后台任务 | `zcode.ts` 静默计时、`claude.ts` 的 `armStaleTimer`、`agy.ts` 的 `staleCapMs`、`zcode-background.ts` 台账 |
| `turn` | 提供方回合 | `execution-kernel.ts` 看门狗、`zcode.ts` 回合静默判停、`opencode-server.ts` 回合预算、`cli-common.ts` 无输出看门狗、`runner.ts` 总结回合预算 |
| `tool-call` | 单个工具调用 | `execution-kernel.ts` 的 `observeWatchdogTool` |
| `worktree-build` | 建工作树 | `git.ts` 的 `worktreeAddTimeoutFor` 与进度看门狗、`child-spawner.ts` 进度报告 |
| `external-process` | 外部进程 | `persistence.ts` 的 `processOwnerState`（只读探测，不新增轮询） |

落地的接口与上图略有出入（见 §5.5）：策略的 `sample` 与 `classify(record, trigger)` 不再由各策略自行实现——存活分类统一为 `classify(facts, snapshot)`（`facts` 由 `open().read()` 注入，策略不碰存储），结束定性收归基类与管理器，策略不能发明「成功」。

两类等待不要混：

- **回合内等待**：后台任务从登记那一刻起就被监测，界面可见「工具仍在执行，关联后台任务尚未完成」。
- **回合后等待**：平台的回调等待从提供方回合结束时才开始，才允许使用「跳过后台等待」。

咨询确认框超时、权限超时、用户交互时限、重试退避、协议排水宽限，可以共用调度基础，但用各自的预算策略，不套「活着就一直等」。

---

## 7. 信号入口

- 在 `BackendSessionEvents` 上增加可选的结构化信号回调 `onMonitorSignal?(signal, turn?)`，并补齐 `bindTurn`、`sessionChannel`、`createTurnEvents` 三处的转发和回合身份校验。
- 不把整个 `ExecutionKernelPorts` 交给适配器，适配器不持有管理器实例。
- 信号分类：输出、状态变化、心跳、租约。重复的 `running` 快照如果确实来自目标，可以刷新存活证据，但不能刷新业务进展。
- 后台任务的协议解析复用 `zcode-background.ts`，不另写一套。
- 投递按回合身份，不按「当前监测器」随手投递。旧回合、未知回合的信号不得归给最新回合（延续 `session-turn-router.ts` 的规则）。

**已核实的现存缺陷**：`zcode.ts:893` 发出的工具事件带的是 `toolCallId`，而 `execution-kernel.ts:531` 读的是 `data.toolId`。ZCode 的工具事件因此落入匿名计数路径，而不是按工具 ID 配对。它可能是「回合内干等被按 10 分钟判死」的原因之一，已作为独立缺陷提前修复（§17）。

---

## 8. 调度与时钟

- 一个逻辑调度器，只为最近一次检查设一个物理定时器。不做固定频率全表扫描，也不给每个监测器各建一个计时器。
- 每条记录算出自己的下次检查时间；每次重新安排递增 `revision`，旧回调发现版本不一致直接退出。
- 时钟必须注入：

```
interface MonitorClock {
  monotonicNow(): number    // 预算、空转时长、心跳间隔、暂停时长
  wallNow(): number         // 事件时间戳、持久化、展示
  schedule(delayMs, callback): CancelHandle
}
```

策略只接收采样好的 `now` 或 `elapsedMs`。单调时间不持久化为跨重启依据。

---

## 9. 三种运行模式

| 模式 | 调度 | 业务回调 | 正式事件 |
|---|---|---|---|
| `off` | 无 | 无 | 无 |
| `shadow` | 观察旧信号、计算预测 | 禁止 | 禁止 |
| `enforce` | 管理器裁决 | 唯一出口 | 按契约写入 |

**shadow 第一阶段不得向正式事件日志写任何新事件。** 原因是正式事件通道不是纯观察通道：每条已提交事件都会续命看门狗，同一条管道还会触发委派嗅探、工具观察和界面广播。监测器因为「没有进展」写了一条记录，这条记录又被当成进展，监测对象就永远不会超时。

shadow 的记录走有界内存环形缓冲区和独立的 `TraceSink`，按需导出。shadow 还禁止：新增进程探活或后端协议请求、为观察而大量读存储或磁盘、改动现有计时器的调度方式、把记录纳入 `isIdle()`、让观察异常传回业务调用栈。

最稳的第一步是只收集旧路径的输入和真实裁决，离线回放新策略；第二步才启用独立预测调度。

**如何证明不改变行为**：固定时间、固定随机 ID、固定输入流的双运行差分。比较 `events.jsonl` 原始字节、任务索引、任务快照、返回结果、后端调用顺序、取消次数、回灌正文、队列内容。另需人为让 shadow 的记录端抛异常、满容量、重复收信号，原输出仍须一致。可证明的目标是确定性环境下逐字节一致，真实环境下无新增业务副作用且时序扰动有上限。

**M1 的证据**（夹具 `scripts/smoke-monitor-baseline.mjs`，说明见 `scripts/monitor-baseline/README.md`）：业务汇总哈希 `8a86e5de…` 在 off、shadow 与三种故障注入（`sink-throw`、`ring-full`、`duplicate-signal`）下完全一致，且与仓库内基线清单一致；shadow 连跑三次 trace 哈希一致；shadow 的调度次数用「一调度就抛错」的时钟兜底为 0；看门狗相关场景的 trace 非空，证明接管点确实在观察。覆盖范围与未覆盖项见 §13 的 M0 完成情况。

---

## 10. 结构化事件

新增正式事件种类 `kind: 'monitor'`，事件外壳版本不变，监测载荷单独版本化（`data.schema: 1`）。

```
{
  kind: 'monitor',
  eventId: `monitor:${monitorId}:${transitionSeq}`,
  execution: { runId, turnId? },
  text: '等待后台任务达到总上限，结果尚未确认',
  data: { schema: 1, monitorId, monitorKind, phase: 'started' | 'changed' | 'ended',
          target, liveness, progress, evidenceKind, elapsedMs,
          exit?, reasonCode?, endedBy?, targetOutcome? }   // 后四项仅 phase:'ended' 带，取值见 §11.4
}
```

- 载荷字段是内核 `MonitorSnapshot` / `MonitorEnd` 的投影（§5.5），不另造一套词；没有的字段省略，不捏造。
- 没有回合身份的监测不捏造 `execution.turnId`。
- 不经 `BackendSessionEvents.onEvent` 伪装成提供方事件。走独立的宿主事件写入口：条件写入并推界面，不续命看门狗，不参与委派嗅探。
- 渲染层（`hooks/turnModel.ts:165`、`TurnTimeline.tsx:421`）必须明确处理：monitor 事件不开启新回合、不充当最终回复、不参与用量统计、不切断正在流式生成的文本、不参与工具计数和委派识别；同一监测的进展折叠展示；回合结束后的迟到对账不归入最新回合。会议面板的运行与回合隔离不得为此放松。
- 第一阶段沿用现有增量读取与实时推送接口，不新增整组接口。

| 事件 | 持久化 |
|---|---|
| 启动 | 持久 |
| 高频心跳 | 不持久，按需实时或走快照 |
| 真实阶段切换 | 持久，节流 |
| 存活状态改变 | 持久，去重 |
| 结束及原因 | 持久，稳定 `eventId` |
| 重启后的对账结果 | 持久，独立幂等身份 |

**已核实的现存缺陷**：`Task.backgroundWait` 有定义、有写入、界面有读取，但 `store.ts` 的 `TASK_INDEX_FIELDS` 白名单里没有它。不能把这个界面快照当成跨重启可靠的台账。新增持久化字段时必须同时处理白名单、读入清洗、序列化、大小限制和迁移。

---

## 11. 结束原因：谁结束了等待，为什么

### 11.1 用户动作与出口

不要把等待期间的所有用户输入都映射成「被取代」，只有明确替换当前执行的动作才算。

| 用户动作 | 现有入口 | 语义 |
|---|---|---|
| 任务执行中普通追问 | `enqueuePendingFollowUp()` | 排队，不结束任何监测 |
| 正常完成后消费队列 | `maybeSchedulePendingFollowUpDrain()` | 开新执行，不打断旧执行 |
| 立即发送 | `sendFollowUpNow()` | 旧执行记为 `superseded` |
| 主动停止 | `cancel()` | `interrupted`（用户停止） |
| 跳过后台等待 | `completeBackgroundWait()` | `woken`（人工完成） |
| 后端自然失败 | 提供方终态 | `settled`，目标结果为失败 |
| 空转裁决到期 | 监测器 | `idle-expired`，不复用 `inactive` |

`superseded` 只表示旧回合被替换，不代表它创建的后台进程已被取消。第一阶段保留现有「取消后续聊」的任务状态语义，只新增结束原因。

### 11.2 两处必须先拆开的耦合

**取消复用了看门狗的到期。** `runner.ts:4601` 的正常取消调用 `sweepTaskExecutionState(..., { watchdog: 'expire' })`，而 `expire()` 会换代、停止提供方并返回超时结果。这是借看门狗解除旧等待，不代表真的超时。新监测器如果直接监听 `expire()` 并记「回合超时」，所有取消、立即发送、部分终止路径都会产生虚假的超时事件。迁移前要拆成：

```
releaseWaiter(cause)       // 解除阻塞，原因由上游明确传入
expireByIdleBudget()       // 真正的空转裁决
```

**在途状态被当成最终报告送达。** `runner.ts:3646` 的恢复清单包含仍在运行的子单，`runner.ts:3732` 的 `acknowledgeRecovery()` 又会给清单里的子单盖送达标记；`delegate-ledger.ts:334` 同样以调用方名单为据。迟到调查回灌里的 `markChildReportDelivered(childId, runId)` 是更好的参照。处置见 §17。

### 11.3 兼容约定

`child-wait.ts` 现有的出口顺序 `inactive → settled → woken → capped` 和「入口即全部终态则不进入等待、不回调 `onWaiting(0)`」的契约，首批迁移必须保持。调用方需要更细的原因时通过 `reasonCode` 表达，不改原返回值。

### 11.4 结束原因码定稿（M1 已落地）

| exit | reasonCode | endedBy | 含义 | 目标结果 |
|---|---|---|---|---|
| `settled` | `all-terminal` | target | 目标到终态（succeeded / failed） | 终态 |
| `settled` | `target-lost` | target | 查无此单（兼容按 settled 计） | `lost` |
| `settled` | `target-dead` | target | 确认死亡且无结果（liveness=dead 时的 `lost`） | `lost` |
| `woken` | `wake-condition` | caller | 调用方的提前唤醒条件成立 | 保持原值 |
| `woken` | `manual-complete` | caller | 跳过后台等待 | 保持原值 |
| `capped` | `total-cap` | manager | 总上限到期 | 保持 `unknown` / `running`，不盖送达 |
| `idle-expired` | `idle-budget` | manager | liveness=dead，空转时限到期 | 同上 |
| `idle-expired` | `unknown-budget` | manager | liveness=unknown 的最终处置预算到期 | 同上 |
| `inactive` | `caller-inactive` | ownership | 调用方运行归属失效 | 保持原值 |
| `released` | `superseded` | caller | 立即发送替换旧回合 | 保持原值 |
| `released` | `user-stop` | caller | 主动停止 | 保持原值 |
| `released` | `shutdown` | caller | 关机 / 生命周期边界 | 保持原值 |
| `released` | `disposed` | caller | 等待句柄解除、任务被遗忘或终止协调 | 保持原值 |

管理器裁决只产生 `capped` 与 `idle-expired` 两种出口，二者都不携带目标成功结果，也不盖送达（R6、R7）。

---

## 12. 重启对账

推荐独立的轻量后台任务台账，任务记录只保留必要的界面投影，事件日志承担历史审计。不把计时器、Promise、闭包持久化。

最小记录：`schema, backgroundRecordId, backend, taskId, runId, turnId, providerSessionId?, providerInstanceId?, providerTaskId, toolCallId?, kind, label, startedAt, lastEvidenceAt?, lastProgressAt?, lastKnownStatus, outcome?, notificationState, revision`。

- `providerTaskId` 不假设跨 app-server 实例全局唯一。
- 标签截断清洗，不默认存完整命令和原始输出尾部。
- 在首次登记、状态迁移、终态、通知确认时落盘；高频进展合并刷新。
- 复用现有存储事务、条件更新与原子写设施。

恢复流程：

1. 先核实原执行宿主是否仍存活。
2. 仍有宿主持有该运行：只读观察，不接管。
3. 原宿主已死而目标没有终态：标为 `orphaned / unknown`。
4. 有可靠的提供方查询能力时才重新对账。
5. 能确定终态则补记；不能确定则如实显示未知，并提供人工处置入口。
6. 迟到的完成通知写入原记录，不投递给碰巧最新的回合。
7. 后续唤醒时通过独立、幂等的通知机制补送。

孤儿只表示失去管理关系，不表示目标已死，也不表示还活着。

**协议实测对这一节的影响（§19.2）**：ZCode 上第 4 步「有可靠的提供方查询能力时才重新对账」不成立——同实例查询走进程内 Map，重启后查不到，resume 也不回放在跑任务。重启后在跑的后台任务只能按第 3 步标 `orphaned / unknown`。可做的降级对账只有一条：台账里存下推送自带的 `outputPath`，重启后读文件尾判断「有没有新输出」——这是文件级线索，判不了进程死活，界面上要和「状态未知」分开显示。

---

## 13. 分阶段施工

| 阶段 | 内容 | 为什么这个顺序 |
|---|---|---|
| M0 | 固化旧行为、查清未决项、定字段与原因码契约 | 防止改造过程中丢掉原有保护 |
| M1 | 基类、管理器、时钟、纯策略、内存 shadow | 无正式行为变化 |
| M2 | 子单等待、调查等待、派单快答窗口 | 纯度高、已有统一入口 |
| M3 | 结构化事件、界面投影、后台任务登记即观察、重启台账 | 先解决黑盒，不急着交杀进程的权限 |
| M4 | ZCode、Claude、AGY 后台静默裁决与回调等待 | 优先消除静默误杀和错误成功 |
| M5 | 咨询、脑内会议、办公室等待；送达确认修正 | 清除业务层剩余的固定截止 |
| M6 | 回合看门狗、一次性 CLI、ZCode 回合静默判停 | 统一最复杂的多层裁决 |
| M7 | 建工作树监测与全链审计 | 资源层的清理安全边界留在资源层 |

### M0 固化与查清（不改运行行为）

- 差分基线夹具：固定时间、随机 ID、输入流，采集 §9 列出的全部输出面。
- 结束原因码与监测载荷字段契约（以本稿 §5、§10、§11 定稿）。
- 查清三件事：
  1. 「回合内干等被按 10 分钟判死」的真实触发链，含工具身份字段错位的影响。源码显示工具在途时预算是 30 分钟，与现场不符，需要复现。
  2. 静默运行中的后台任务是否周期性推送 `running` 状态，是否存在可靠的任务查询接口。协议实测。
  3. 验证门子命令退出 127 的来源。
- 产出事故不变量清单初版（§14）。

验收：差分夹具对未改动的代码能稳定重放并逐字节一致。

**完成情况（2026-12-16）**：夹具 `scripts/smoke-monitor-baseline.mjs`（`npm run smoke:monitor-baseline`，不进 `smoke:all`，作为各监测器阶段的专项门）。已覆盖：`child-wait` 五种出口与心跳节流、`dispatch-ack` 三种结果、`ExecutionKernel` 看门狗直连七种情形、`TaskRunner` 的完成 / 取消 / 空转重试 / 立即发送 / 队列自动消费与暂停守卫、只读调查的及时与迟到回灌、ZCode 适配器的回调 / 静默孤儿 / 等待上限 / 人工跳过 / 回合内登记。八项输出面在 `TaskRunner` 场景全采；直连纯函数与适配器的场景没有任务索引等面，如实标注。
未覆盖：真正的 `<delegate>` 委派回灌（需 worktree 与合并）、Claude / AGY 的静默成功收尾、运行中续聊失败并回滚。这些仍由现有专项冒烟各自把守，但不在差分清单里。
顺带固化的一个旧行为：立即发送期间，`cancelled` 通知那一刻可观察到 `runner.isIdle() === true`，新回合运行后恢复 `false`——与「全程不闪烁」的预期不符，和 I09 / I13 直接相关，未修。

### M1 内核（无行为变化）

- `monitor/` 模块、时钟、纯策略、内存环形缓冲与 `TraceSink`、`off / shadow / enforce` 开关。
- 新增 `scripts/smoke-monitor-invariants.mjs`，用假时钟覆盖纯内核的不变量；登记进 `package.json`、`smoke:all`，并在 `docs/graph/INVENTORY.md` 附录 A 补一条直连映射。

验收：`off` 与 `shadow` 下差分与基线逐字节一致；记录端抛异常、满容量、重复收信号不影响业务输出。

**完成情况与范围决定（2026-12-16）**：

- 已交付：`src/main/execution/monitor/`（时钟、信号、基类、管理器、五种策略、`createMonitorTap`）、`scripts/smoke-monitor-invariants.mjs`（34 组断言：32 组假时钟 + 2 组看门狗观察点；14 项真实源码变异红证，每项指定必须变红的测试；已登记 `smoke:monitor-invariants` 并挂进 `smoke:all`）、唯一的看门狗观察接管点（`ExecutionKernelPorts.monitorSignal`、`RunnerPorts.monitorSignal`）。契约见 §5.5。
- **不接线组合根**：M1 不在生产里创建管理器，生产等价于 `off`；shadow 只由夹具与冒烟驱动。生产环境的 shadow 接线应在五项验收门过后单独放行。
- **只实现五种策略**：`worktree-build`、`external-process` 随 M7 落地。
- §14.3 的九项变异里，纯内核能表达的六项先做，独立复核后扩到 14 项（清单见 §14.3）；`usage` 前关回合（归 M6 `turn-events`）、快答窗口超时改成取消执行（归 M2 `dispatch-ack`）、删除等待结束后的槽位恢复（归 M2 `child-wait`）三项明确延后，脚本输出里逐条打印归属，不假装覆盖。
- 验收证据见 §9「M1 的证据」。

**独立复核与处置（2026-12-16）**：审码判官以 `HEAD = 64ef0e5` 加领队未提交修正为对象做了只读复核，结论是**不建议当时的 M1 直接作为 M2 的 enforce 基线，不能交出 M2 裁决权**。领队逐条对照源码核实后处置如下（编号沿用判官的）：

| 编号 | 复核发现 | 处置 |
|---|---|---|
| B1 | 身份匹配把缺失字段当成相符；`settleTarget` 不筛目标，会把终态写给一次运行里的所有监测；看门狗通知时重读当前归属 | 已修：可归因规则、完整目标键、武装时冻结 `runId`（§5.5） |
| B2 | 唯一裁决者的两处检查口径不一，可被缺字段绕过；裁决权可靠默认值获得；`owner-changed` 没有处理分支 | 已修：统一「可能是同一目标」失败即拒、种类必须等于目标类型、enforce 必须显式 `authority`、`owner-changed` → `inactive` |
| B3 | 求值用原始预算、调度用策略预算，纯策略可让单定时器零延迟空转；非有限预算能进调度器；先重排再决议，重排异常会丢结束通知 | 已修：求值与调度同一份有效预算、预算归一化、空转防护、先交付结束再重排且重排异常隔离 |
| B4 | 端口缺省时仍多调一次业务探针 `toolGraceEnabled`，且在 `try` 之外；信号构造与端口读取也在 `try` 之外 | 已修（领队上一轮引入的回归）：去掉多余探针，信号正文在确认端口后才构造；冒烟比对有无端口时的探针调用次数 |
| H1 | 优先级没有覆盖所有出口；`open` 没有入口判定；采样得到的 dead 会拒绝随后的真实终态 | 内核部分已修（所有出口同一套优先级、入口判定、真实终态覆盖采样 dead）。`evaluate` 不采样 wake；`child-wait` 的入口快返与调用方槽位的 `finally` 收口归 M2 |
| H2 | 送达标记可绕过实际送达；迟到结果先取后发送失败无法再取 | **未修**，列为 M2 / M5 前置：业务层持有按目标运行核验的送达凭据，内核区分领取、发送成功确认与失败重试 |
| H3 | 模式切换、`dispose` 遇到回调重入时，结束原因与隔离可能失真 | 已修：裁决权在 trace 之后判定；读事实后复查关停与生命周期；`dispose` 先把全部记录落成 released 再逐条通知；装定时器前复查 `revision` |
| H4 | 证据等级不是内核硬约束，策略可把 heartbeat 转成进展 | 已修：只计数信号与非证据种类经策略解释后剥掉进展、终态与存活证据 |
| M1 | 观察记录会漏预测：被先到的裁决遮住；`totalMs: 0` 可能一次都不求值 | 已修：观察记录一轮记完所有到期裁决；空转防护替代按记录跳过 |
| M2 | 记录不淘汰；结束后仍持有回调与采样器；`isIdle()` 的口径不明确 | 部分修：结束后释放业务闭包。淘汰与 `isIdle()` 的消费者、口径归 M2 |
| M3 | `sweep` 只在 trace 里，`MonitorEnd` 丢失来源；`lost` 永远记成 `target-dead`，§11.4 的 `target-lost` 走不到 | 已修：`MonitorEnd.detail`；`target-lost` / `target-dead` 按 §11.4 区分 |
| M4 | 暂停顺延 `startedAt`，与「永不移动」不一致；指纹只比上一条 | 指纹已修（有界去重）。暂停口径已于 2026-12-16 由用户拍板确认：**暂停期间冻结、恢复时顺延**（保持现行实现） |
| 低 | 变异把任意异常算作红证；四组断言容易给出假信心 | 已修：每项变异指定必须变红的测试；`shadow-lazy-verdict` 的回调装到会结束的记录上；观察点隔离扩到端口缺省 / 正常 / 抛错 / 读取即抛并比对探针次数；补同一毫秒的四种排列与取消 → 旧终态 → 新记录 |

复核结论里仍然成立的部分：**M2 接手前必须完成的前置条件**——(1) H2 的送达凭据；(2) M2 的句柄淘汰与 `isIdle()` 口径；(3) M4 的暂停口径（已由用户拍板：暂停冻结、恢复顺延）；(4) 统一求值与 `child-wait` 契约逐条对齐（入口快返、`onWaiting(0)`、槽位 `finally`）；(5) 用干净包补齐每个出口恰好释放一次槽位。M2 放行后先补齐上述前置项，再完成 `child-wait` 与 `dispatch-ack` 交权。

### M2 子单等待交权

- `child-wait.ts` 的三处调用（`delegate.ts` 收编尾等与主循环等 + `runner.ts` `createInvestigateHandler`）改走 `MonitorManager`（`enforce`），保持返回契约与「入口快返零 `onWaiting`、进入等待后任意出口 `onWaiting(0)` 恰好一次」。
- `dispatch-ack.ts`（`runner.ts` `dispatchWorker` 与 `followupWorker` 两处）改走 `MonitorManager`（`enforce`）：到期只结束快答窗口，绝不取消仍在执行的建单工作；零窗口保持 Promise 微任务优先兼容。
- 组合根接线（`index.ts` Electron 主进程、`sidecar-runtime.ts` Sidecar）：按「一宿主一管理器」（§2.3）各建 `MonitorManager`，仅对 `child-task` 与 `dispatch-ack` 启用 `enforce`，其余未交权种类保持 `off`；`TaskRunner.pipeline` 挂入 `monitors` 在途源，`shutdown()` 统一 `dispose('shutdown')`。

验收：调查、委派全家族冒烟全绿，加上 41 组不变量断言（含 16 项真实 Runner E2E 反例）与 31 项真实源码变异红证，以及组合根同构 shadow/off 故障差分（含 `endedRetentionLimit: 1` 混合模式淘汰压测）。

**首轮独立红队复核与处置（2026-12-16，`ccl_mxpn66g2_abca55`）**：审码判官对 M2 全部 13 个改动文件做只读复核，初判阻断并指出 9 项真实缺陷（B1–B2、H1–H3、M1–M4）。领队逐条核实并全部落地修正：

| 编号 | 复核发现 | 处置 |
|---|---|---|
| B1 | H2 只约束盖章 API 没约束发送；`followUp` 领证被拒仍可发送并直写送达戳；`confirmDelivery` 把目标消失 `undefined` 当免核验；失败发送前已写「已回灌」 | 已修：`confirmDelivery` 对已绑定 `targetRunId` 严格判等（fail-closed）；`completeInvestigates` 与 `followUp` 均先验身领证再组包，明确区分「无记录」与「有记录拒领」（后者禁发禁盖章），「已回灌」留痕移至 `sendTurn` 与核验确认成功后写入 |
| B2 | `wakeAt` 与冻结 `mono` 混用时间域导致短轮询饿死长轮询与自身上限；系统钟早醒被当到期 | 已修：彻底移除 `wakeAt`，调度/求值/`lastPollAt`/耗时统一用 `clock.monotonicNow()`；系统钟早醒按 `isDueAt` 跳过并 `Math.ceil` 重挂；差分夹具显式推进逻辑单调时钟（二轮确认闭环） |
| H1 | 调查 `claim` 在 `await spawnInvestigateChild` 后才取，父换代可被旧调用借壳挂起；`settled` 后重读 `store` 可能串新 `runId` | 已修：建单前冻结父 `claim` 并复查归属、`ownerToken` 绑定；`settled` 严格使用等待裁决瞬间冻结的同一子单快照；二轮移除 `sawPendingRetry` 改用 `pendingAutoRetryFromRun` 谱系换绑 |
| H2 | 迟到终态分支在证据门禁之前写入，可被 `platform-heartbeat` 伪造 `lateTargetOutcome` 并领证 | 已修：迟到路径与在途路径共用 `strategy.accepts` / `interpret` / `withoutCountedEvidence`（R5/I05）并严格核验已绑定 `target.runId`（门 2 二轮确认通过）；二轮补齐子运行绑定闭环 |
| H3 | 采样/心跳异常被管理器吞掉导致一直占槽到触顶；在途 `setMode→shadow` 停表且关机不兑现 `ended`；`onOpened` 在 `try/finally` 外 | 已修：`child-wait` 捕获 `read`/`onHeartbeat` 异常立刻 `release` 并重抛归槽、`onOpened` 纳入 `try/finally`；`setMode` 降级在途 `enforce+owner` 立即以 `released/disposed` 兑现 `handle.ended`（不调 `onEnded`）；二轮补齐防递归与首次 `onWaiting` 归槽 |
| M1 | `isProtectedEnded` 保护所有 `capped`（含无送达义务的快答），容量紧张时挤掉待回灌调查记录 | 已修：引入 `deliveryObligation?: boolean`（仅调查开启），二轮扩展保护至未送达的正常 `settled` 并分桶隔离业务与观察记录 |
| M2 | `pause()` 仅在 `resume()` 补偿，暂停中结束仍计暂停时长，暂停中写入证据恢复后飘到未来 | 已修：`Monitor.effectiveNow()` 在暂停期冻结在 `pausedAt`，暂停中结束 `elapsedMs` 不含暂停时长，暂停中写入证据恢复后对齐当前 `now`（二轮确认闭环） |
| M3 | `dispatch-ack` 零窗口（`windowMs=0`）在 `open()` 同步触顶，破坏已兑现/已拒绝 Promise 优先契约 | 已修：新增 `deferInitialBudgets` 让 `dispatch-ack` 零窗口经宏任务定时触发，且 `execution.then` 先于 `handle.ended.then` 注册（二轮确认闭环） |
| M4 | 缺少真实 Runner H2/H1 端到端闭环、`dispatch-ack-cancel` 变异未实际取消原工作、差分夹具未覆盖 M2 组合根接线 | 已修：`smoke-monitor-invariants` 补齐 `runner-h1-b1-e2e` 全链路测试，强化 `dispatch-ack-cancel` 变异为真正中止原工作；`smoke-monitor-baseline` 注入 M2 同构宿主管理器与故障注入（二轮补齐 B3/B4/H4/H5/H6 端到端回归与 2 项新变异） |

**二轮独立红队复核与处置（2026-12-16，`ccl_mxpo79us_4c195f`）**：审码判官确认 B2、M2、M3 已闭环、门 2（证据等级）通过，同时指出 5 项残留缺口（B3/B4/H4/H5/H6）。领队逐条落实修正并补齐专项端到端测试与真实源码变异红证：

| 编号 | 复核发现 | 处置 |
|---|---|---|
| B3 | 生产调查监测未绑定首个实际子运行 `runId`，原运行触顶后独立换代新运行可反填历史监测并领证送达；`sawPendingRetry` 无法区分自动重试与独立换代 | 已修：`Monitor` 新增 `bindTargetRunId` / `rebindTargetRunId`；单目标子单监测（`ids[0] === targetId`）在首次观察到子运行或 `runTask` 首启时冻结 `target.runId`（委派批量等待不绑定单子单，防单队员重试误触发 `superseded`）；`maybeAutoRetry` 经 `pendingAutoRetryFromRun` 仅对明确自动重试显式换绑；排队态取消封口未绑定 `capped` 监测；`recordLateOutcome`/`settleTarget` 对已绑定监测拒绝匿名（`undefined`）或异代 `runId`；`followUp` 严格比对已绑定 `boundRunId === latestChild.runId` 绝不反填历史监测；补齐独立换代拦截 + 合法自动重试 E2E |
| B4 | `followUp` 在异步分诊 / 建树 / 建连之前就组装并冻结迟到正文，若期间子单换代或删除仍会把旧正文发出 | 已修：提取同步函数 `prepareLateDeliveryAndOutbound()`，延后至真正调用 `sendTurn(...)`（live 路径）与 `backend.start(...)`（resume 路径）前零 `await` 同步复验存储、领取 H2 凭据并组装正文；回落与 `finally` 统一释放未确认凭据；补齐分诊异步换代拦截 E2E |
| H4 | `read()` 异常调用 `handle.release()` 会同步重入 `runEvaluation` 触发逾千次读取与 `RangeError`；首次 `onWaiting(1)` 部分生效后抛错漏调 `onWaiting(0)` | 已修：`MonitorManager.runEvaluation` 增加 `entry.evaluating` 重入守卫；`child-wait` 的 `read()` 入口检查 `hasCallbackError` 防重入，并在调用首次 `onWaiting(liveCount)` 之前即登记 `waitingNotified = true`（出错时 `finally` 保护原异常并归零退槽）；补齐零递归 + 首次 `onWaiting(1)` 抛错归零测试与 `release-reentry` 源码变异红证 |
| H5 | 混合模式下 shadow 观察记录与业务记录共用保留配额，容量紧张时 shadow 流量可淘汰待送达的业务调查记录（含正常 `settled`）；shadow 观察记录可干扰 `followUp` 迟到回灌查询 | 已修：`MonitorManager` 彻底分桶隔离 `business`（`enforce+owner`）与 `observer`（`shadow`/`off`/`observer`）淘汰配额，`setMode` 降级仅淘汰 `observer` 桶；`isProtectedEnded` 补齐对未送达正常 `settled`（`deliveryObligation: true`）的保护；`followUp` 仅在 `modeFor('child-task') === 'enforce'` 时认领 `authority === 'owner'` 记录；差分夹具 `ring-full` 下对混合模式 `hostManager` 启用 `endedRetentionLimit: 1` 压测；补齐 `off`/`shadow` 混合容量隔离测试、shadow 观察零阻断 E2E 与 `shadow-evicts-business` 源码变异红证 |
| H6 | 宿主管理器降级为 `off`/`shadow` 后，`child-wait` / `dispatch-ack` 走局部 fallback 却仍把局部 `monitorId` 回传给宿主 `onOpened`，导致 Runner 向宿主领证查无记录而吞掉正常回灌 | 已修：`child-wait` 仅在 `useExternal === true` 时回调 `onOpened`（`dispatch-ack` 仅在 `useExternal || !external` 时回调），绝不向宿主泄漏局部 fallback ID；补齐单测与降级后完整 Runner 调查回灌照常送达 E2E |

**三轮独立红队复核与处置（2026-12-16，`ccl_mxppc47w_025bb4`）**：审码判官确认 H1/H2/H3/H4/H6/M1 与门 2（证据等级）全部闭环，同时给出 6 个精准反例（在途匿名终态、无 `runId` 取消回执盖戳新运行、触顶前取消/看板移动重跑、`startIsolatedTurn` 异步间隙、发中降级拒签导致重发、切无关种类重挂快答定时器）。领队逐条落实并补齐对应端到端反例与 3 项新增源码变异红证（共 25 项）：

| 编号 | 三轮复核反例 | 处置 |
|---|---|---|
| 门 1 / 门 3 | 已绑定 `target.runId` 的在途监测收到匿名（无 `targetRunId`）终态信号时，`apply` 仍接受并补记为 `settled/succeeded` | 已修：`Monitor.apply()` 对已绑定 `target.runId` 的在途终态与 `recordLateOutcome` 同口径严格判等，拒绝 `undefined` 或异代 `runId`；`strategies/index.ts` 与 `MonitorManager`（`deliver` / `checkPriority` / `evaluate`）同步收紧；新增 `inflight-anon-terminal` 变异红证 |
| 门 4 | 子单未启动即取消形成无 `runId` 失败回执，发送期间人工重跑后，`confirmDelivery` 放行且 `markChildReportDelivered` 反取新 `runId` 盖戳 | 已修：`TaskExpectation` 新增 `endedAt`，`InvestigateReceipt` 与 `followUp` 迟到批次一律携带完整版本期望（`status`/`runId`/`executionOwner`/`attempt`/`endedAt`）；`claimDelivery` 与 `confirmDelivery` 对 `targetRunId` 双向严格判等（无 `runId` 拒绝新 `runId`，有 `runId` 拒绝 `undefined`）；`markChildReportDelivered` 全部改走条件 `updateIf`（绝不无条件写）；补齐端到端反例与 `confirm-undef-allows-run` 变异红证 |
| B3 | 触顶前取消并在下次轮询前人工重跑（含看板 `tasks:move` / `tasks:retry` / sidecar 重跑清零 `attempt`）绕过封口，人工运行被当首跑绑定 | 已修：引入 `pendingInitialInvestigationRun` 一次性登记与统一入口 `TaskRunner.sealInvestigationTask()`，撤销 `(task.attempt ?? 0) === 0` 猜测；`runner.cancel`、`enforceMeetingGuard`、`ipc/tasks.ts`（`tasks:move`/`tasks:retry`）、`ipc/issues.ts` 与 `sidecar-server.ts` 全部接入统一封口，触顶前取消立即封口在途与已触顶未绑定监测；补齐双通道端到端反例 |
| B4 | `sendTurn` 转入 `startIsolatedTurn` 时，在异步清理/建连后仍使用旧正文 | 已修：`sendTurn` / `startIsolatedTurn` 支持惰性同步组包函数 `() => string \| null`，`completeInvestigates` 与 `followUp` 均在 `startIsolatedTurn` 异步清理与 MCP 建连完成后、调用 `backend.start` 前零 `await` 同步复验领证组包；补齐 `startIsolatedTurn` 异步换代拦截 E2E |
| 门 5a | 已领证发出的报告在发送期间遭遇 `setMode` 降级，`confirmDelivery` 拒签并释放，后续追问重复发送 | 已修：`confirmDelivery` 对 `openedAuthoritative && authority === 'owner'` 的已签发在途凭据允许在降级后按实确认送达（降级后仍禁止新签发凭据）；补齐发中降级单测与 Runner E2E（验证仅送一次不重发） |
| 门 5b | 切换其他无关种类的 `off ↔ shadow` 触发 `reschedule()`，取消并重挂仍在 `enforce` 的快答定时器 | 已修：`setMode` 仅在存在实际进出 `enforce` 的在途条目时才重排定时器（`enforceAffected`），切换其他种类的 `off ↔ shadow` 对仍在 `enforce` 的定时器零取消、零重挂；补齐时钟零扰动断言与 `setmode-reschedules-unrelated` 变异红证 |

**四轮独立复裁与处置（2026-12-16，Astra大人 `cns_mxpqaikt_5bff7e`）**：Astra大人逐项确认三轮 6 个原始反例全部闭环，同时用内存探针给出 5 项新反例（B1/B2/H1/H2/H3）作为最小收口范围。领队逐条落实并补齐全部确定性回归与 3 项新增源码变异红证（共 28 项）：

| 编号 | 四轮复裁反例 | 处置 |
|---|---|---|
| B1 | `targetDiffers()` 未比较 `target.runId`，导致异代 `control:wake` / `control:release` / `control:owner-changed`、目标键 `release()` 及冲突参数的 `settleTarget()` 可越权结束当前监测 | 已修：`targetDiffers` 纳入 `differs(left.runId, right.runId)`；`deliver()` 在全部控制分支前统一拒收冲突的 `signal.targetRunId`；`settleTarget()` 拒绝 `value.target.runId` 与第三参数冲突；补齐 6 组异代控制反例与 `target-run-differs` 变异红证 |
| B2 | `followUp` 先对未送达候选做 `slice(0, 5)` 再核验领证，导致前 5 条异代拒领记录持续饿死第 6 条有效迟到报告 | 已修：遍历全部未送达候选，拒领/异代跳过且不计入 5 篇限额，仅对实际可发送的有效报告施加 5 篇上限并只读计数剩余合法条数作 `overflow`；补齐 5 拒领 + 1 有效 E2E 与 `runner.ts` 真源码变异红证 `late-batch-starvation` |
| H1 | 自动重试重新排队（`queued` + `runId: undefined`）尚未启动新运行即被取消，`cancel` 先删重试谱系且 `sealInvestigationTask` 跳过已绑定监测，导致父调查被误判 `superseded` 静默吞掉 | 已修：`cancel` 不再提前删 `pendingAutoRetryFromRun`；`sealInvestigationTask` 消费 `retryOriginRunId` 登记 `cancelledRetryLineage`（绑定原 `originRunId` + 取消快照版本期望）并以精确 `originRunId` 结算监测（`checkPriority` 协同不误判 `superseded`）；父任务收到如实取消回执并按版本条件盖戳，不放宽匿名终态规则、后续人工重跑不冒领；补齐完整 Runner E2E |
| H2 | 已绑定调查目标运行中从库中消失，监测记 `target-lost` + `settledTargetRunId`，但失败回执未带 `runId` 导致发送门禁拒领吞掉通知 | 已修：将「目标已从库消失的事实通知」与「原目标报告送达」明确拆离（不附 `childId`/`monitorId`、不回写送达戳），领队如实收到「调查任务已消失」通知，同时保留已删除子单旧报告禁发禁盖戳保护；补齐完整 Runner E2E |
| H3 | `shadow` 下创建的显式 `owner` 记录经 `setMode(enforce)` 升权后，`claimDelivery` 成功但 `confirmDelivery` 因 `!openedAuthoritative` 拒签，引发重复回灌 | 已修：新增 `MonitorManager.isAuthoritativeOwner()`，统一 `claimDelivery` / `takeLateDelivery` / `confirmDelivery` / `bindTargetRunId` / `rebindTargetRunId` / `bucketOf` / `isProtectedEnded` / `activeOwnerCount` 与 `TaskRunner` 候选筛选全部以 `openedAuthoritative` 为准，历史 shadow 记录升权后绝不追溯获得业务送达权也不阻断业务兜底（发中降级仍允许按实确认已签发凭据）；补齐单测、Runner E2E 与 `shadow-promotion-bypass` 变异红证 |

**五轮独立复裁与处置（2026-12-16，Astra大人 `cns_mxpqaikt_5bff7e` 第 2 轮）**：Astra大人确认 B1、B2、H2、H1 原反例、H3 已结束升权均已闭环，指出剩余两处内核边界（H1-R 与 H3-R）及 1 项变异断言精确度建议。领队逐条落实并新增 2 项源码变异红证（共 30 项）：

| 编号 | 五轮复裁反例 | 处置 |
|---|---|---|
| H1-R | `checkPriority()` 的 `verifiedTargetRunId` 补偿范围过宽，显式调用 `settleTarget(id, 'failed', 'r1')` 时若采样变为匿名 `{ status: 'done' }`，会把匿名成功归因为 `r1` 成功并可领证 | 已修：彻底撤除通用 `checkPriority()` 的匿名终态补偿参数；新增专用入口 `MonitorManager.settleCancelledRetry(id, expectedTargetRunId)`（仅 `sealInvestigationTask` 明确重试谱系取消调用），采样到匿名非 `failed` 终态或异代 `runId` 一律按 `released/superseded` 收口绝不产生成功凭据；补齐 `settleTarget` + `settleCancelledRetry` 双路径回归与 `retry-cancel-anon-success` 变异红证 |
| H3-R | 仍处于 `open` 的历史 `shadow` `owner` 记录在 `setMode(enforce)` 后虽 `isAuthoritativeOwner=false`/`isIdle=true`，仍占 owner 名额、启动定时器并触发 `read`/`onHeartbeat`/`onEnded` | 已修：`Entry` 冻结 `openedMode`，`shadow` 创建的记录不保留 `read`/`onEnded`/`onHeartbeat` 闭包并在 `setMode(enforce)` 时永久保持纯观察 `shadow`（零定时器、零回调、零 owner 占位、不抢走同目标真实 `enforce+owner` 的信号）；补齐 `open-shadow-owner-promotion` 回归与 `open-shadow-promotes` 变异红证 |
| 测试质量 | `late-batch-starvation` 变异原以捕获任意异常判红 | 已修：限定为精确命中「前 5 条拒领记录绝不得饿死第 6 条有效迟到报告」断言失败才算红证成立 |

**六轮独立复裁与最终闭环（2026-12-16，Astra大人 `cns_mxpqaikt_5bff7e` 第 3 轮）**：Astra大人确认 H1-R、H3-R 原始反例与变异断言精确度全部通过，且**门 1（身份）、门 2（证据等级）、门 3（结束原因）均已正式裁决通过**，仅余最后一处非定向迟到终态候选优先级边界（`monitor-manager.ts:195`：历史在途 Shadow 排在已触顶业务监测之前）。领队随即完成最小精准修正并补齐四组对照回归与第 31 项真实源码变异红证（`shadow-steals-late-terminal`）：

| 编号 | 六轮复裁唯一剩余反例 | 处置 |
|---|---|---|
| 门 4 / 门 5 | `deliver()` 非定向候选优先级中「任意在途记录（含历史 Shadow）」排在「已结束授权业务记录」之前，导致历史 Shadow 截胡已触顶业务监测的迟到终态 | 已修：`deliver()` 拆出 `pickCandidate()`——在 `modeFor(kind) === 'enforce'` 下严格按「在途授权业务 owner → 等待迟到终态的已结束授权业务 owner → 在途 enforce observer → 其余 enforce 记录」路由，历史 Shadow 绝不截胡真实业务迟到终态（显式 `monitorId` 定向投递与 `shadow` 模式原路径不变）；补齐 `shadow-does-not-steal-late-terminal` 四组对照回归与 `shadow-steals-late-terminal` 变异红证，五项强制验收门全部闭环 |

### M3 可见性

- `kind: 'monitor'` 事件、独立的宿主事件写入口、渲染层规则。
- 界面投影：先出 HTML 原型（项目规则），再施工。
- 后台任务从登记即被观察；`backgroundWait` 进白名单或改走台账。
- 后台任务台账持久化与重启恢复流程。

验收：回合内干等在界面可见且时间线有记录；重启后未确认的后台任务显示为未知，不伪造终态。

**完成情况（2026-12-16）**：

- **共享契约与独立台账**：`src/shared/types.ts` 新增 `kind: 'monitor'`、`MONITOR_EVENT_SCHEMA_VERSION`、`MonitorEvent*` / `extractMonitorEventData`、放宽 `TaskEvent.execution.turnId?`、扩展 `TaskBackgroundWait.phase`（`in-turn` / `post-turn` / `orphaned`）与 `BackgroundTaskItem`（`liveness` / `orphaned` / `outputPath` / `fileClue`）；`src/main/store.ts` 把 `backgroundWait` 纳入 `TASK_INDEX_FIELDS` 并在 `migrateTaskRecord` 中校验清洗（非运行态仅保留 `phase: 'orphaned'`）；新增零 Electron 依赖的 `src/main/background-task-store.ts`（`userData/background-tasks.json` + 独立 `.background-tasks.lock` 文件锁、`readBackgroundOutputClue`、`buildOrphanedBackgroundWait`、`reconcileBackgroundTasksOnStartup`）。
- **结构化事件、独立宿主写入口与后台观察（I05 / I10）**：新增 `src/main/execution/monitor-events.ts`（`buildMonitorTaskEvent`、`projectMonitorSnapshotToEvent`、`MonitorEventThrottle`）与 `src/main/execution/background-observer.ts`（`BackgroundTaskObserver`）；ZCode / Claude / AGY 三大适配器经可选 `onMonitorSignal` 上报 `registered` / `updated` / `terminal`（不改任何 M4 归属的静默取消/收尾裁决）；`TaskRunner.emitHostMonitorEvent` 提供独立宿主写入口（绝不经 `onEvent`、不续命看门狗、不触委派嗅探、不计工具）；`TaskRunner` + Electron（`src/main/index.ts`）+ Sidecar（`src/main/sidecar-runtime.ts`）双组合根接线；`completeBackgroundWait` 拒绝 `in-turn` 提前跳过、复用支持 `orphaned` 人工确认收起，并新增可选动作与运行/快照守卫 `CompleteBackgroundWaitOptions`（IPC/Preload/Sidecar 全链路前向兼容）。
- **界面投影与渲染层（§17.3 + 美术派单须知）**：先产出单文件 HTML 视觉原型，再落地 `turnModel.ts`（严守 §10 全部 7 条规则、`buildTurnTimeline` / `useTurnTimeline` 全量等价增量缓存）、`TurnTimeline.tsx`（折叠 `MonitorGroupRow` + 窗口安全 `DetachedMonitorStrip` + 文件尾线索独立区）、`BackgroundWaitBanner.tsx`（三态呈现：回合内无跳过按钮 / 回合后跳过 / 重启失管人工确认且文件线索与存活未知严格分离）、`TaskDetail.tsx`（受 `showTaskContext` 门禁约束）与 `WorkerPane.tsx`；会议隔离（`workerExecution.ts`）零放松，设计令牌检查 0 新增违例。
- **独立双视角红队复核与闭环（`ccl_mxpvuhnr_dbe7c7`，审码判官 + Astra大人）**：针对首轮复核指出的全部 Blocker/High/Medium 缺陷逐条修正并补齐确定性反例与 9 项 M3 真实源码变异红证：

| 编号 | 红队复核发现 | 处置 |
|---|---|---|
| 判官 Blocker-1 / Astra M3 | AGY 启发式弹出默认 `succeeded`、ZCode 无 status 的 `phase:stopped` 判成功、Claude 缺/未知 status 捏造成功/失败、观察器把 `lost` 判 `dead` | 已修：三适配器仅对明确终态状态映射 `outcome`，无确证保留 `undefined`/`unknown`；观察器对无确证终态不写伪造 `completed` 进台账，`lost` 与未知按 §11.4 统一投影 `liveness: 'unknown'`，`TurnTimeline` 区分「失联 · 存活未知」 |
| 判官 Blocker-2 / Astra H3 | `markOrphaned` 提交与事件落盘间崩溃后重启不再补写对账事件；`dismissOrphaned` 吞错并忽略 `markNotificationState` CAS 失败仍假收起 | 已修：既有孤儿分支按稳定 `eventId` 幂等补写缺失审计事件（容忍中间崩溃）；`dismissOrphaned` 不吞读错、仅对 CAS 成功提交的记录写确认事件，失败时按剩余记录重建 `backgroundWait` 并返回 `ok: false`（新增 `m3-dismiss-ignores-cas` 变异红证） |
| 判官 H1 | 锁内遇到未预热新 `executionOwner` 仍可能同步探活；旧记录缺 `executionOwner` 未核对 `runId` 直接借任务当前 owner | 已修：借用 `task.executionOwner` 严格要求 `task.runId === record.runId`；锁内改走纯缓存 `peekOwnerState`，遇未命中新 owner 退出事务锁外探活后重试（补锁内零探活反例测试） |
| 判官 H2 | ZCode `send()` 切回合后旧后台终态贴新 `turnId`；Claude `background_tasks_changed` 补 `outputPath` 未发 `updated`；post-turn 期间 `updated` 未即时合并横幅 | 已修：观察器记录 `registeredTurnId`，跨回合事件不贴新 `turnId`；Claude 快照比对前值在元数据/`outputPath` 变化时发 `updated`（补真实 Claude 适配器回归）；post-turn 期间 `updated` 即时调用 `mergeIntoPostTurnWait` |
| 判官 H3 | 后台台账共用 `.storage.lock` 在适配器回调栈可能被长锁阻塞；重复 `registered` 重复发 `started`；终态清 `transitionSeqs` 导致同 ID 重现撞车 | 已修：台账改用独立 `.background-tasks.lock`（热路径 150ms 短超时，不与 `TaskStore` 争锁）；重复 `registered` 按幂等更新处理；`transitionSeqs` 仅在 `clearRun`/`clearAll` 清空保单调 |
| Astra H1 / M2 | `useTurnTimeline` 仅比首尾引用与长度，`eventMerge` 同 seq 中间替换会返回旧模型；缺省去重模式追加结构化 action 时冻结前缀未翻转 | 已修：`useTurnTimeline` 改为逐项核对前缀引用一致并检测缺省去重下的 action 翻转（回退全量重建），补齐 5 组缓存等价回归与 `m3-turnmodel-cache-skips-interior` 变异红证 |
| Astra H2 / M1 | 旧孤儿横幅迟到点击「已知晓」仅传 `taskId`，新运行已进 post-turn 时会误触跳过/取消；`TaskDetail` `bgWait` 缺 `showTaskContext` 门禁 | 已修：IPC/Preload/Sidecar/Runner/UI 全链路透传可选 `CompleteBackgroundWaitOptions`（`action`/`runId`/`since`），`dismiss-orphaned` 严禁落入 post-turn 跳过（新增 `m3-stale-dismiss-triggers-skip` 变异红证）；`TaskDetail` `bgWait` 接入 `showTaskContext` 门禁 |
| 判官 M2 | Sidecar `takeoverRuns` 与 Electron 启动对账需独立验证 | 已修：新增真实 `SidecarRuntime.takeoverRuns()` 孤儿对账回归测试 |

### M4 后台静默裁决（已施工验收，多轮红队闭环）

- **唯一裁决与双组合根交权**：新增纯 Node 统一后台等待监测驱动 `src/main/execution/background-wait-monitor.ts`（`openBackgroundWaitMonitor` / `bgStaleCapMs` / `bgQuietMs` / `bgQueryPollMs`），`BackgroundTaskObserver.onBackgroundWaitStart` 与独立直跑适配器共用同一套 `MonitorManager('background-task')` 裁决逻辑；Electron（`src/main/index.ts`）、Sidecar（`src/main/sidecar-runtime.ts`）与 `TaskRunner` 默认组合根均将 `background-task` 切入 `enforce`（`turn` / `tool-call` / `worktree-build` 保持 `off`），ZCode / Claude / AGY 三大适配器彻底移除旧静默与总上限双定时器（§2.2）。
- **I06 / I07 / §19.2 语义纠偏**：
  - 静默仅沿 `advancing → quiet → stalled` 推进并按 TTL 衰减单任务 `liveness` 为 `unknown`，绝不自动发 `session/cancelBackgroundTask`、绝不按 `ok: true` 收尾；`MonitorEventThrottle` 对离散 `progress` / `liveness` 跃迁即时落盘，`BackgroundWaitBanner` 同步反映 `progress: 'quiet' | 'stalled'`（零布局/样式变更）。
  - 总上限（`totalMs`）到期输出 `exit: 'capped'` / `reasonCode: 'total-cap'` / `endedBy: 'manager'`，`targetOutcome` 严格由未过期且经同实例主动查询证实的 `runningTaskIds` 派生（`running` 或 `unknown`，绝不伪造成功/失败/死亡），保留用量、禁发伪造 `final`、写结构化 `kind: 'monitor'` 结束事件（目标列表已空时由观察器兜底等待级事件），台账保持 `running` 供重启对账（I15）。
  - 结构化退出原因 `BackendTurnEndReason = 'background-wait-capped' | 'background-wait-degraded'` 全链路穿透 `backends/types.ts`、`zcode.ts`、`claude.ts`、`agy.ts`、`turn-events.ts`（含批提交/落盘失败分支保真）、`delegate.ts`（四处回灌 catch 留痕后重抛，禁止回退旧回复落 `done`）与 `runner.ts`（跳过 `closeSession()` 保住 ZCode `app-server` 与在跑后台子进程树且 `runner.isIdle() === true`，`failTask` 直接落 `retryable: false` 跳过 `maybeAutoRetry`，不让展示文案参与分类）。
  - 同实例主动查询（ZCode `v4/conversation/backgroundBashOutput`）严格按 `enforce` 授权，校验回包 `workId === taskId` 与 `typeof output === 'string'`；传输层 `ZcodeConnection.request` 支持 `{ timeoutMs, signal }` 即时回收 `pending`；单任务 `livenessAt` 与 `runningVerifiedAt` 彻底解耦，终态查询立即撤销旧 `running` 缓存（不抢回调）。
  - 人工 `completeBackgroundWait`（`post-turn` 显式 `manual-complete`）完整保留。
- **独立双视角红队复核与闭环（审码判官 + Astra大人）**：

| 轮次 / 编号 | 发现与级别 | 闭环处置 |
|---|---|---|
| R1 `ccl_mxpy6b96_c7b03a` Blocker / High | ZCode 触顶走 `closeSession` 树杀子进程；标签含 `429` 触发自动重试；在途 `setMode` 降级泄漏运行槽；`off`/`shadow` 建局部 enforce 且发回调/查询；Claude/AGY 有未决任务进程提前退出假成功；Claude `[]→非空` 未撤 `drainTimer`；双向跨任务存活/running 传染；查询超时泄漏传输层 `pending`；ZCode 排水窗与 `capped` 竞速、AGY `pollTranscript` 重入 | 全部闭环：引入结构化 `endReason` 保活会话与禁重试；新增 `onReleased` 退场；严格拆分 `off`/`shadow`/`enforce`/独立四态；修正 Claude/AGY `runner.exited` 与 `drainGen`；拆分集合进展与单任务证据；传输层下沉 `timeoutMs`/`signal`；ZCode 排水交权与 AGY `bgWaitGen` 守卫 |
| R2 `ccl_mxpzhnhn_82afa1` Blocker / High / Medium | `turn-events.ts` 批提交失败丢 `endReason` 恢复树杀；`delegate.ts` 四处回灌 catch 吞掉 `endReason` 回退旧回复落 `done`；`opened` trace 同步 `dispose()` 反写死句柄与不响应 abort 查询残留 3s 定时器；同任务普通 `noteProgress` 无限续期 `running`；ZCode `tool.updated` 兜底登记遗漏重挂、排水重入重置完整 `totalMs`、Claude 空列表未释放 owner 与非终态 `task_notification` 提前发 `terminal` | 全部闭环：`turn-events.ts` 捕获 `bgWaitEndReason` 保真穿透；`delegate.ts` 4 处 catch 留痕后重抛；`notifyExternalRelease` 同步清观察器并微任务通知适配器、`runSingleQuery` 将 abort 接入 `Promise.race` 即时清 timer；拆 `livenessAt` / `runningVerifiedAt`；统一 ZCode 登记重挂与 Claude 空列表原子交权并扣减剩余 `totalMs`；Claude `task_notification` 前置区分非终态通知 |
| R3 `ccl_mxq0ohui_afedd1` + 复裁 `cns_mxq22dkc_e6da71`（2 轮） Blocker / High / Medium | `delegate.ts` 四处 catch 裸 `note()`/`addIssueComment()` 与 `active()`/`store.get(childId)` 读写 EIO 覆盖 `endReason` 恢复树杀与重试；Claude/AGY `onCapped`/`onReleased` 调 `runner.kill()`（Windows `taskkill /T /F`）树杀后台进程；`MonitorEnd` 与 `onCapped`/持久化事件在 `running→completed`、`running→unavailable`+普通进展、`Monitor.end→onEnded` TTL 跨界及当次 `read()` 验身异常复用旧 `lastReadEval` 时分裂且 `queued/pending/starting/started` 误判 `running`；`totalMs=0` 同步 `capped` 反插死句柄及重复 `onSettled` 误删同步重入新等待；重挂预算用墙钟 `Date.now()` 且 Claude 重复空列表重置排水锚点 | 全部闭环：`delegate.ts` 新增 `safeNote`/`safeAddIssueComment`/`checkActive` 并隔离 Issue 摘要 `store.get` 读异常确保原 `endReason` 绝不被读写 EIO 覆盖；`cli-common.ts` 新增 `detach()`/`isDetached()`（撤 `idleTimer`、空排管道防写满并 `unref` 子进程与 stdio、零 `kill`/`taskkill`），Claude/AGY `onCapped`/`onReleased` 全面切换 `runner.detach()` 且 `stop`/`close` 保护已脱离进程；`background-wait-monitor.ts` 严格收紧 `running` 为仅 `'running'`、`read()` 入口先置空旧 `lastReadEval` 再冻结当次 `lastReadEval` 供 `onEnded(capped)` 直接消费（异常缺省时严格对齐 `MonitorEnd` 保守投影）、`strategies/index.ts`+`monitor-manager.ts`+`monitor.ts` 同步 `authoritativeState`/`syncState`；`notifySettledOnce` 严格一次性且 `background-observer.ts` 按 `attempt` 身份隔离删除 `activeWaits`；`BackgroundWaitController` 暴露单调且暂停冻结的 `remainingTotalMs()`/`monotonicNow()` 且 Claude/ZCode 重复空列表排水交权幂等 |

验收：按 §14.4 三步纪律先补齐 I06/I07 运行路径回归与 31 项 M4 源码变异红证（全套 53 组不变量 + 71 项变异红证），再有意识更新 3 处旧断言与 2 项基线场景；全套验证门全绿。

### M5 业务层等待与送达确认

- 咨询、脑内会议、办公室发言的固定 10 分钟截止改走统一出口。
- 送达确认修正（§11.2）。

**完成情况（2026-12-16）**：

1. **业务层三处固定 10 分钟硬截止改走统一等待出口（§5.5 / §7 / §9 / §11.4 / I07 / I12 / I13 / I14）**：
   - `src/main/execution/child-wait.ts` 扩展 `signal` / `onMonitorEnd` 并新增 `waitForChildPromise<T>`（携带 `targetRunId` 透传 `settleTarget`/`read()`），并在 `emitMonitorEnd` 与 `captureSnapshot` 两处出口实时复验 `modeFor('child-task') === 'enforce'`，封死在途降级与微任务窗口泄漏。
   - **咨询（`src/main/consult-service.ts`）**：撤除 `DEFAULT_ROUND_TIMEOUT_MS = 10 * 60 * 1000`（保留 `BROKER_PAUSED_SAFETY_MS` 作 §6 人工确认兜底）；R1/R2 统一接入 `waitForChildTasks` / `waitForChildPromise` + `waitTotalCapMs()` + `MonitorManager('child-task')`；触顶零取消、零伪造成功并写 `kind:'monitor'`；新增确认期调用方失活轮询释放（`watchConfirmCallerActive`）、删除防复活、严格 `parentRunId` 相等取消过滤（未绑定记录不被指定运行误杀），以及在途子单续聊受理门禁（禁止追加轮次、消耗预算或调 `followUpTask`）。
   - **脑内会议（`src/main/inner-council.ts`）**：撤除 `DEFAULT_ROUND_TIMEOUT_MS = 10 * 60 * 1000`；R1、R2 与 `awaitCouncil`（独立等待目标 `council-await:${councilId}:${awaitSeq}`）统一接入 `child-wait` + `MonitorManager('child-task')`；保证单一终结者（`ownedByOrchestrate` 防止慢取消覆写终局纪要）、纳入退避成员取消、`deletedIds` + `persistExisting` 阻断删除复活、`orchestrate` 异常与 R2 聚合失败显式收口、`!isParentAlive()` 阻断失活后 R2 写库、外层未确认视图 `summaryText` 显式带原因，以及调用方失活只释等待绝不越权取消成员（I12）。
   - **办公室发言（`src/main/agent-sessions.ts`）**：撤除 `10 * 60 * 1000` 默认值改走 `waitTotalCapMs()` + `waitForChildTasks` + `AbortSignal` / `dispose()`；`needsBootstrap` 保护退避重试中 `failed` 单不被绕过重建；锁存 `observedRunId` 置于 `try/finally` 内（首读 EIO 必清理 `activeWaits` 与监听），触顶仅在 `liveTask.runId === observedRunId` 且 `enforce` 时落 `kind:'monitor'` 事件。
   - Electron 组合根 `src/main/index.ts` 向三服务注入 `monitorManager`、`hasPendingRetry` 与带 `enforce` 复验及 `expectedRunId` 守卫的 `emitMonitorEvent`，并在 `before-quit` 中于 `runner.shutdown()` 前统一 `shutdown()`/`dispose()`（Sidecar 不实例化此三项服务，无漏接）；`turn` / `tool-call` / `worktree-build` 继续保持 `off`。
2. **零新增持久化字段收紧 `delegateDeliveredAt` 与端到端版本一致（§11.2 / §17.2 / I07 / I08）**：
   - `src/main/store.ts` 启动迁移清理 `queued`/`running` 任务上非法的历史 `delegateDeliveredAt`。
   - `src/main/execution/delegate-ledger.ts` 接入 `hasPendingRetry`，`acknowledgeDelegateReceipts` 核验真正终局与 `TaskExpectation` 条件写。
   - `src/main/runner.ts` 恢复清单按终局状态取值（仅 `done` 读 `result`，杜绝旧成功污染失败/取消/在途追问），仅给本批已终局且版本匹配子单盖送达戳；`cancel()` 冻结初始 `claim`、归属门禁前绝不联动、排水后复验并在取消提交后按 `claim.runId` 精确联动咨询/会议。
   - `src/main/delegate.ts`、`src/main/mcp-delegation-server.ts`、`src/main/runner.ts` 与 `src/main/auto-merge.ts` 建立内存级 `TaskExpectation` 同版约束：全文、摘要、延迟发前正文构建器、MCP `read_report`/`submit_review`、预算收尾评论、回灌失败兜底摘录、送达盖章、即时审核合入（`mergeChildToBase` 加锁后预检 + Git 租约合并）及循环收尾兜底自动合入全链路版本一致，失配即替换/拒绝且不误盖戳。
3. **独立红队多轮复审与放行闭环**：

| 轮次 | 核心发现 | 处置与闭环 |
|---|---|---|
| R1 `ccl_mxq5k1j5_d74f62`（2 轮，审码判官 + Astra大人）High / Medium | 恢复清单带旧 `result` 给失败追问盖戳；`delegate` 缓存旧全文/摘要给新代盖戳；会议慢取消覆写纪要、删除复活、漏停退避成员、R2 聚合异常假 `done`；`runner.cancel` 先联动后验归属与 `awaitCouncil` 失活越权取消；降级微任务窗口泄漏回调/事件、确认期失活未释放、办公室绕过退避 | 全部闭环：按状态组装恢复正文、统一版本快照、单一终结者+删除守卫+退避取消+异常收口、冻结 `claim` 归属门禁与失活只解阻、双出口模式复验、`watchConfirmCallerActive` 与 `isBootstrapSettled` |
| R2 `ccl_mxq7hlq7_957839`（审码判官 + Astra大人）High / Medium | 发前复验只删期望未替换已组装正文与 MCP 全文、发中换代仍可读旧全文/写旧审核、预算尾声评论与回灌失败摘录旁路；`cancelForParent` 带 `parentRunId` 时放过未绑定记录；咨询续聊未在受理处拒绝在途子单；会议 R2 失活写库窗口与外层未确认视图缺原因；办公室触顶现读 `liveTask.runId` | 全部闭环：延迟发前构建器同步替换正文/MCP 并清旧期待、`readReport`/`submitReview`/文本审核与预算评论/兜底摘录同版校验；三处 `cancelForParent` 严格相等过滤；咨询受理闸拒绝在途子单；R2 写库加 `!isParentAlive()` 与外层 `summaryText` 前置原因；办公室锁存 `observedRunId` |
| R3 `ccl_mxq97v1t_f3f4e6` + 终审签核 `cns_mxqap01u_dae297`（审码判官 + Astra大人）High / Medium | 即时合入排队后与循环收尾兜底未携带 `expectedChild` 贯通到仓库锁与 Git 租约；`agent-sessions.ts` 首次 `store.get` 在 `try` 外抛 EIO 泄漏 `activeWaits` 与监听 | 全部闭环：`expectedChild` 贯穿 `delegate.ts`（`deliveredChildExpectations` + 收尾核验）、`runner.ts`（MCP/Prompt 透传）与 `auto-merge.ts`（加锁后预检 + 租约条件合并）；首次 `store.get` 移入 `try/finally`；补 4 项真实 Git / EIO 回归与源码变异红证，经 Astra大人终审无条件放行（**PASS**） |

验收：`scripts/smoke-monitor-invariants.mjs` 扩至 **61 组不变量断言（含 M5 8 组）+ 107 项真实源码变异红证（含 M5 36 项）**，五模式差分基线（`off`/`shadow`/三故障）业务哈希零漂移，全套 22 道验证门（含 `smoke:auto-merge`、`smoke:mcp-delegation`、`smoke:consult`、`smoke:inner-council`、`smoke:meeting-*`、`smoke:delegate*`、`smoke:lifecycle`、`smoke:sidecar`、`smoke:stage6`）全绿；`scripts/smoke-meeting-termination.mjs:611` 补 `parked: true` 与生产 `MeetingController.create` 对齐（已获红队确认）。

### M6 回合层

- 先拆 `releaseWaiter(cause)` 与 `expireByIdleBudget()`。
- 看门狗、一次性 CLI、ZCode 回合静默判停交权。保留 `idleSentinel()`、`touchWatchdog()`、`observeWatchdogTool()` 门面，背后接到管理器。
- 交权后原看门狗记录可以成为管理器的兼容投影，但不能保留两个独立裁决者。

**完成情况（2026-12-17）**：

1. **前置拆解（§11.2 / I09 / I13）**：
   - `src/main/execution/execution-kernel.ts` 将原 `idleSentinel` 耦合职责拆清为 `releaseWaiter(taskId, cause)`（仅解除调用方等待承诺，绝不调用 `onFire` 或产出虚假超时，支持 `superseded` / `user-stop` / `shutdown` / `disposed`）与 `expireByIdleBudget(taskId, source)`（真正的空转/总上限超时裁决：换代 → `onFire` → 停会话/启动句柄 → 以超时/触顶错误决议等待方并写 `kind:'monitor'`）；`runner.ts` 取消（`user-stop`）、立即发送（`superseded`）与 `termination.ts` 终止协调（`disposed`）全量切换 `releaseWaiter(cause)`，不再借道 `expire()`；`MonitorHandle.release` / `MonitorManager.release` 新增可选 `{ skipEvaluation?: boolean }`，供 `releaseWaiter` / `disarmWatchdog` / `shutdownExecutionState` 跳过释放前预算求值，封死事件循环卡过截止时用户取消被覆写成 `idle-expired`/`capped` 的同截止竞态。
2. **真单裁决者交权与三组合根切 `enforce`（§2.2 / §8 / §13 M6 / I03 / I05 / I11 / I13）**：
   - 新增纯 Node 回合静默驱动 `src/main/execution/turn-settle-monitor.ts`（`openTurnSettleMonitor` / `TurnSettleController`），供独立直跑适配器与 `sendChildSummaryTurn` 复用统一 `MonitorManager('turn')` 引擎（零手写 `setTimeout`）。
   - `ExecutionKernel.idleSentinel()`、`touchWatchdog()`、`observeWatchdogTool()`、`pauseWatchdog()`、`resumeWatchdog()` 全部公共门面保持向后兼容，背后直连 `MonitorManager('turn' / 'tool-call')`，原 `turnWatchdogs` 降为兼容投影（`timer` getter 委托管理器唯一物理句柄），严守多原因 `pauseReasons` 集合嵌套、暂停冻结 `totalMs`/恢复顺延、以及 `tool-phase` 证据清除旧 `idleDeadline` 棘轮以便动态工具宽限结束后回落 1×。
   - **托管回合严守单裁决者**：`TaskRunner` 托管回合下，`ExecutionKernel.idleSentinel` 持有唯一 `MonitorManager('turn')` owner；`runner.ts` `onTurnMonitorStart` 向适配器（`cli-common.ts`、`zcode.ts`、`opencode-server.ts`）返回非裁决托管代理（零第二个 `adapter:*` owner、零独立判停、零重复 `stop`/`killTree`/`interrupt`），只转交有归属活动、心跳与唯一原因暂停/恢复（并在 `finish()` 自动释放代理暂停）；`sendChildSummaryTurn` 同理经代理复用 `summaryMonitor` 唯一 owner；独立直跑适配器仍保留本地 `openTurnSettleMonitor` 兜底。
   - **证据门禁与适配器治理（I03/I05）**：`turn-events.ts` 将 `onHeartbeat` 改为只记 `heartbeatCount`（绝不刷新空转或总上限），新增 `onTurnActivity` 仅承接明确归属协议进展；撤除 `zcode.ts` `bgKeepaliveTimer` 与 `claude.ts`/`agy.ts` 等待心跳定时器改走 `pauseWatchdog('bg-wait')` + `runner.pauseIdle()`；`opencode-server.ts` 落地严格 `sessionID` 归属白名单（无 `sessionID` 的 `server.heartbeat` / 全局噪音仅计心跳绝不续命也不落 `raw`）与 `session.stop()` 代次+实例守卫（防延迟 `/abort` 误杀新回合）；`zcode.ts` 屏蔽通用 `server-*`、`session.titleUpdated` / `streamRecovery.updated` 与空 `state.updated` 噪音续命并修复 `startCallbackTurn` 同步回调 TDZ 与 `zcode-transport.ts` `stdin` EPIPE 未捕获异常；`claude.ts` 修复排水窗交权后主 `assistant`/`user` 到达对称调用 `exitBgWait('settled')`；`background-observer.ts` 补齐异常释放与按 attempt 隔离的暂停对称恢复；`runner.ts` 补齐零预算发前防 `stop→send` 守卫与关机排水期受理门禁。
   - Electron（`src/main/index.ts`）、Sidecar（`src/main/sidecar-runtime.ts`）与 `TaskRunner` 三组合根均切换 `turn: 'enforce', 'tool-call': 'enforce'`，**`worktree-build` 保持 `off`**（归 M7）；I11 用量先于 `final` 与终态四步顺序、`stop` 先注册 waiter 再发请求、以及 `INVENTORY.md` 附录 A 全部导出完好。
3. **独立三方脑内会议红队复核与首轮闭环（`ccl_mxqekgg6_6c9600`，2 轮，审码判官 + Astra大人 + Claude红队）**：

| 编号 | 红队首轮收敛发现与级别 | 闭环处置与红证 |
|---|---|---|
| Blocker（Astra / 判官 R2） | 同一逻辑回合存在双裁决者（宿主 `turn` + 适配器 `adapter:*` 第二个 owner，ZCode 可抢先结算绕过宿主预算） | 已修：`runner.ts` `onTurnMonitorStart` 在宿主看门狗活跃时返回非裁决托管代理（零第二 owner、零独立判停），`sendChildSummaryTurn` 同构代理；独立直跑保留本地 `openTurnSettleMonitor` 兜底；补 `M6-RT-SingleAdjudicator` 回归与 `m6-rt-dual-adjudicator-adapter-owner` 变异红证，同步按 §14.4 更新 `smoke-zcode-inturn-bg-wait.mjs` R1/R1b |
| High（判官 H1 / Astra H3 / Claude R2） | 在途 `setMode` 降级 / `dispose('disposed')` 只清投影不兑现 `sentinel.timeout`，静默适配器永挂漏槽 | 已修：`execution-kernel.ts` `handle.ended.then` 对非关机且未交权 `background-task` 的外部释放经零延迟宏任务兑现 `turnReleasedResult(releaseCause)`（`shutdown` 仍维持不兑现裸 sentinel 的 S03 基线，且 `bg-wait` 暂停态交由 `background-task` `onReleased` + `runner.detach()` 优先收口不树杀后台子进程）；补内核与真实 `TaskRunner.sendTurn` 回归及 `m6-rt-downgrade-hangs-waiter` 变异红证 |
| High（Astra R2 #1） | `releaseWaiter` 调用 `handle.release` 先跑 `runEvaluation`，事件循环卡过 deadline 时用户取消被覆写成 `idle-expired`/`capped` | 已修：`MonitorHandle.release` 新增 `{ skipEvaluation?: boolean }`，`releaseWaiter`/`disarmWatchdog`/`shutdownExecutionState` 传 `skipEvaluation: true`（不影响 `child-task`/`background-task` R11 优先级）；补假时钟卡过截止不执行回调的同截止竞态回归与 `m6-rt-cancel-past-deadline-fake-timeout` 变异红证 |
| High（Astra H2 / 判官 M1 / Claude R2） | Claude 空 `background_tasks_changed([])` 切排水窗后主 `assistant` 到达仅 `clearDrainTimer()` 未 `exitBgWait()`，两层看门狗永久冻结；`background-observer` 异常释放未对称恢复 `'bg-wait'` | 已修：`claude.ts` 主 `assistant`/`user` 到达且 `bgWaiting && bgTasks.size === 0` 时对称调用 `exitBgWait('settled')`；`background-observer.ts` 按 `{ runId, attempt }` 追踪 `postTurn`，非 `superseded` 释放/`capped`/`manual-complete` 对称恢复且守卫活跃等待不被旧 `null` 提前解冻；补真实 Claude 回归、`BackgroundTaskObserver` 对称性回归及 `m6-rt-claude-drain-assistant-freezes` / `m6-rt-bg-observer-finish-leaks-pause` 变异红证 |
| High（判官 H2 / Claude R2） | 零预算同步超时后 `runner.ts:sendTurn` 仍无条件调用 `session.send`（`stop → send` 倒序） | 已修：`sendTurn`/`startIsolatedTurn`/`run`/`followUp` resume、`sendChildSummaryTurn` 均在调用 `send`/`start` 前核验看门狗仍活跃且未同步结算；补真实 `TaskRunner.sendTurn` 零预算回归与 `m6-rt-zero-budget-calls-send` 变异红证 |
| High（判官 H3 / Astra H4 / Claude R2） | `opencode-server.ts` 无 `sessionID` 帧（如 `server.heartbeat`）续命双层预算并发 `raw`、延迟 `/abort` 误杀新回合；`zcode.ts` 通用 `server-*`/标题噪音/空 `state.updated` 续命 | 已修：`opencode-server.ts` 严格 `sessionID` 白名单（无 sid 心跳仅计 `noteHeartbeat`/`onHeartbeat`，其余丢弃）与 `stop()` 代次+活跃回合实例守卫；`zcode.ts` 屏蔽上述噪音；补全套 OpenCode Server + ZCode 独立 `startCallbackTurn` 回归及 5 项变异红证 |
| High（判官 H5） | `runner.shutdown()` 置标志后异步排水期间 `followUp` / `sendFollowUpNow` 仍受理并提交新 Run | 已修：`enqueue` / `run` / `followUp` / `beginRun` / `sendFollowUpNow` / `sendTurn` / `startIsolatedTurn` / `answerUserQuestion` 入口即拒 `this.shuttingDown`；补阻塞排水期回归与 `m6-rt-shutdown-accepts-followup` 变异红证 |
| Medium（Astra M5/M6 / Claude M1/M3/L1 / 判官 L1） | 动态工具宽限开单后 `idleDeadline` 棘轮不回落、`shadow→off` 残留 open 观察记录、ZCode `startCallbackTurn` TDZ、多原因 pause 嵌套/匿名工具宽限缺直测、shadow/off 用例依赖被吞异常、方案文档未回写 | 已修：`Monitor.apply` 遇 `tool-phase` 清 `idleDeadline` 棘轮、`turn-settle-monitor.ts` 动态 `idleMs` 不跳过同 ms 且 `shadowHandle` 兜底幂等 `release`、`zcode.ts` 先声明变量消 TDZ、补多原因嵌套/匿名宽限/`shadow→off` 回归与 `m6-rt-tool-phase-ratchet-no-shrink` / `m6-rt-pause-single-reason-resumes` 变异红证、M6-6 改显式计数与真实日志断言、回写本方案 §13/§14 与 `INVENTORY.md` 附录 A |

| R2 `ccl_mxqgtve8_8889cf`（审码判官 + Astra大人）High / Medium | 分种单降 `turn`（`background-task` 仍 `enforce`）后后台正常完成进入静默回调永挂、50ms 墙钟交接猜测与 `shadow` 观察者误判（及单降兜底禁树杀、双降跨 50ms、旧 `attempt`/`runId` 干扰）；总结轮降级只兑现 Promise 残留 `router.openTurn` 阻工作树释放；首轮超时 `expireByIdleBudget` 与 `closeSession` 发两次 `session/stop`；Claude 空 `task_id` `task_started` 撤排水窗并空挂监测器、空台账 `onCapped` 静默返回；OpenCode 新回合未等在途 `/abort` 收口 | 全部闭环：`BackgroundTaskObserver.backgroundWaitHandoverState(taskId, runId)` 按 `taskId+runId+authoritative` 显式区分 `active`/`downgraded`/`none`（零墙钟猜测、`shadow` 恒返回 `none`），`ExecutionKernel` 对单降 `active` 登记 `degradedBgWaitWaiters` 并在同 `runId` `resumeWatchdog('bg-wait', runId)` 触发时武装有界无损兜底（`Executor.start` 经 `turnErrorWithReason` 保真穿透 `background-wait-degraded`）；`sendChildSummaryTurn` 对非超时释放同步 `abandonTurn`/`session.stop`/`router.retire`；`ExecutionKernel` 新增 `timeoutStoppedSessions` 共享同代 `session.stop()` Promise 保证单次 stop RPC；`claude.ts` 前置拒绝空 `task_id` 且空台账 `onCapped` 显式收口；补 `M6-10`（含真实孙进程保活、双降跨 50ms、旧 `attempt`/`runId` 干扰）与 6 项二轮红队变异红证 |
| R3 `ccl_mxqj6cik_e27d6b`（审码判官 + Astra大人）High | `detachActiveHandleForDegrade` 复用 `BackendSession.detach` 导致已安装 ZCode 会话走 `conn.kill()` 树杀且 Claude/AGY 续聊空操作；外部降级 `onSettled→onReleased` 时序致 `recentDowngradedWaits` 漏写及同回合 A 兜底窗口内再入权威后台等待 B 被 A 计时器截断；OpenCode 本地超时绕过 `pendingAbort`、并发双 `stop()` 单槽覆盖且 `await` 前提前切 `turnEvents`/`active` 致旧回合 `session.error` 与 `text+idle` 误结新回合 B | 已闭环：新增专用逻辑回合无损释放端口 `BackendSession.detachDegradedTurn`（与传输断开 `BackendSession.detach` 彻底解耦），ZCode/Claude/AGY 三适配器首轮（`onLaunch.detach`）与已安装会话续聊（`session.detachDegradedTurn`）全链走无损 detach 绝不树杀；`BackgroundTaskObserver` 引入 `removedSelf` + `waitEntry.superseded` 守卫让真实外部降级可靠写入 `recentDowngradedWaits` 且防旧 attempt 污染，`ExecutionKernel.pauseWatchdog('bg-wait')` 撤销 A 兜底计时器且触发点复检 `active` 护住同回合新等待 B；`opencode-server.ts` 统一 `inFlightAborts` 集合（`session.stop`/`onTimeout`/`onLaunch.stop` 全部纳入并循环排空，增 `stoppedGeneration` 守卫）且在排空期置空 `turnEvents`/`active` 隔离旧事件（本地代次守卫继续作为纵深防线保留）；补 `M6-11` 与 6 项三轮红队变异红证 |
| 终审 R1 `cns_mxql4omh_a3058d`（Astra大人）High ×2 | OpenCode `poll` 轮询跨越 `/abort` 隔离窗返回旧回复及续聊 1s 时间容差接纳旧回合消息被判 B 成功；`/abort` 请求超时/异常仍从 `inFlightAborts` 摘除并放行同会话新 `prompt`（底层中止仍在途未确认） | 已闭环：`opencode-server.ts` `poll` 发起前捕获 `(pollTurn, pollGen)` 并校验 `stillSameTurn()`，异步返回、逐条投递与合成 `session.idle` 前全量复检，累计 `priorAssistantMessageIds`/`lastTurnEndedAt` 且 `pollGen > 1` 禁用 1s 向后容差；`OpencodeServerClient.request` 挂接请求级 `AbortController`，`requestAbort()` 对任一 `/abort` 超时/失败/拒认永久毒化当前会话实例（`abortPoisonError`）；补 `M6-11` 5d/5e 与 2 项真实源码变异红证 |
| 终审 R2 `cns_mxql4omh_a3058d`（Astra大人）High ×2 | 立即发送 `detach → resumeSessionId` 跨实例重建后丢失闭包内 `abortPoisonError`/`inFlightAborts` 绕过毒化；恢复会话首轮重置代次与历史集合，重新开放 1s 容差在远端时钟略快（`completed > B.startedAt`）时把旧回复判成 B 成功 | 已闭环：`opencode-server.ts` 提升按规范化 `baseUrl::sessionId` 隔离的跨实例共享安全态 `remoteSessionGuards`（共享 `inFlightAborts`/`abortPoisonError`/`priorAssistantMessageIds`/`priorPartSignatures`/`lastTurnEndedAt`，确认 DELETE 后摘账），`start()` 与 `runTurn` 均对 `resumeSessionId` 强制核验并同步在 `opencode.ts` 经 `findUnconfirmedOpencodeAbort` 拦断 CLI fallback 绕过；区分全新会话首轮与恢复/续聊会话（`hasPriorHistory` 禁 1s 容差），且恢复会话首轮发 `prompt` 前经 `snapshotPriorMessages()` 预抓服务端已有消息 ID 与 part 指纹快照；补 `M6-11` 5f/5g 跨实例反例（含合法恢复新回复正向对照）与 2 项真实源码变异红证（`m6-r5-opencode-cross-instance-bypasses-poison` / `m6-r5-opencode-resumed-accepts-stale-history`） |
| 终审 R3 `cns_mxql4omh_a3058d`（Astra大人）High ×2 | 恢复快照 `snapshotPriorMessages()` 异步期间经 `onLaunch.stop` 取消未同步登记 `stoppedGeneration` 且快照返回后未重新排空新增 `inFlightAborts`，导致被取消的启动仍发出新 `prompt`；历史消息/分片快照仅约束 `poll` 而未覆盖公共 `handleEvent` SSE 入口，旧 SSE 重放加 `session.idle` 仍可伪造 B 成功 | 已闭环：`opencode-server.ts` 将 `rawEvents.onLaunch.stop` 升级为同步登记 `stoppedGeneration = Math.max(stoppedGeneration, Math.max(1, turnGeneration))` 并按代次/实例收口活跃回合，在 `runTurn` 抽取 `abortErrorForPrePrompt` 最终发送前门禁并于 `snapshotPriorMessages()` 返回后强制重新排空新增 `inFlightAborts`（无论 `/abort` 挂起、成功或超时均零 `prompt`）；将历史消息与分片归属过滤（`priorAssistantMessageIds` + `priorPartIds` + `priorPartSignatures`，含全回合 `finish()` 归档与快照收录）前移至公共 `handleEvent` 入口（覆及 `message.updated`/`message.part.updated`/`message.part`/`message.part.delta` 等全部 SSE 帧），在 `noteActivity`/`onTurnActivity`/文本累积/工具变更之前拦截；补 `M6-11` 5h/5i 反例（含合法 B SSE 正向对照）与 2 项真实源码变异红证（`m6-r6-opencode-snapshot-cancel-sends-prompt` / `m6-r6-opencode-sse-replays-stale-history`） |

验收：`scripts/smoke-monitor-invariants.mjs` 扩至 **72 组不变量断言（含 M6 11 组）+ 152 项真实源码变异红证（含 M6 45 项，正式清零 §14.3 `usage-before-close` 延后项）**，五模式差分基线（`off`/`shadow`/三故障）业务哈希与 shadow 轨迹哈希零漂移、调度计数为 0，全套 28 道离线验证门全绿。

### M7 资源层与审计（已完工：六轮红队与 Astra大人 R1–R3 终审全量闭环）

- **策略补全与全 6 类切 `enforce`**：
  - `src/main/execution/monitor/strategies/index.ts` 新增并注册纯策略 `worktreeBuildStrategy`（+ `worktreeBuildApplicableBudgets`）与只读观测 `externalProcessStrategy`（全 7 类 `MonitorKind` 全部注册进 `builtInStrategies`）：每阶段高水位存入 `Monitor.state.progressWatermarks`（随记录生命周期自然回收，零全局 Map 淘汰/泄漏，对非 `worktree-build` 记录零字段变动），单调检出进度（`checkout:<phase>:<percent>:<done>/<total>`）仅在 `total>0`、合法范围且严格推进时接受且绝不缩短基础预算（I03）、跨阶段回退/重复/`0/0` 帧一律拒收（I04）、`process-identity` 仅初始一次建立存活绝不重复续命、普通心跳绝不刷新绝对上限、暂停/恢复预算冻结顺延。
  - Electron（`src/main/index.ts`）、Sidecar（`src/main/sidecar-runtime.ts`）、`TaskRunner` 默认装配（`src/main/runner.ts`）与基线夹具（`scripts/monitor-baseline/{monitor-runtime,harness}.mjs`）全部将 `worktree-build` 切至 `enforce`，三组合根全 6 类运行期监测全部交权。
- **纯 Node 驱动、Git 层职责边界与两轮红队整改（`ccl_mxqpwp61_232e0b`、`ccl_mxqrar4w_da9bc1`）**：
  - 新增纯 Node 模块 `src/main/execution/worktree-build-monitor.ts`（零 Electron/`runner.ts`/`git.ts` 依赖），重构 `src/main/git.ts` 与调用方（`ChildSpawner` / `delegate.ts` / `runner.ts`）；`TurnTimeline.tsx` 已原生折叠 `'worktree-build'` 无需 UI 样式变更。
  - 全仓扫描 `src/main/**` 剩余 `setTimeout`/`setInterval` 全部归属合法非等待范畴（OS 强杀宽限、协议竞态/排水/RPC/HTTP 超时、UI 交互确认、事件批量落盘与周期运维），未发现残留业务等待定时器或双独立裁决者。

| 红队轮次 / 级别 | 发现摘要 | 整改与验证闭环 |
|---|---|---|
| R1 `ccl_mxqpwp61_232e0b`（审码判官 + Astra大人）Blocker | `writeWorktreeGeneration`（`wx`）写失败（含 `EEXIST` 已有不同代际标记/无法解析注册/IO 错误）时 `createWorktreeUnlocked`/`createWorktreeAtBranch`/`addWorktreeAtExistingBranch`（及合并工作树）直接强删目录与分支并报 `owned`；稀疏骨架成功未登记代际凭据 | 已修：拆出 `writeWorktreeGenerationDetailed` + `safeVerifiedWorktreeRollback`，代际写失败全量 fail-closed 零强删（区分 `foreign`/`unverifiable`），分支删除单独核验未偏离新建基线；稀疏骨架 `add --no-checkout` 成功即落本人代际凭据，失败时凭核验清理本人资源、被替换则保留；补 `7a`/`7b` 及 2 项副作用变异红证 |
| R1 `ccl_mxqpwp61_232e0b` High ×4 | ① 稀疏 `set`/`disable` 与池复用 `clean`/`switch`/`reset` 脱离唯一父控制器、忽略 `reset` 中止且把取消当 pool miss 回落全量；② `killProcessTree` 不区分 `taskkill` 非零退出（含 128 父先退后代仍持锁）且父 `close` 可抢先结算、POSIX `escalate` 与 `deadline` 同延时；③ 宿主 `MonitorManager` 已 `disposed` 时空句柄仍发伪 `started` 并放行 Git spawn、同 tick `enforce→off→enforce` 往返旧记录复权、降级后 `ChildSpawner` 仍 3 次重试；④ `emitWorktreeCleanupVerificationEvent` 复用原 `monitorId` 追加第二条 `ended` 污染 `TurnTimeline`、缺 `changed` 且硬编码 `user-stop`、`runner.ts`/`delegate.ts` 回收漏报阶段 4、终端事件靠中文嗅探并丢 `executionOwner` | 全部闭环：① `createWorktreeUnlocked`/`createWorktreeAtBranch`/`reopenWorktreeForBranch` 全程共享唯一 `WorktreeBuildController`，取消/中止绝不当 pool miss 回落全量、显式检查 `resetRes`；② `killProcessTree` 返回有界 `confirmed`（Windows 仅 exit 0 为 confirmed，POSIX 升级宽限严格小于总 deadline）且 `runGitTreeKilled` 必等树杀结果再结算，未确认严禁逐出/清理/写回落；③ `MonitorManager.isDisposed()` + 空句柄硬拒绝（零伪 `started`/零 spawn）、永久撤权锁存 `revoked` 抵御同 tick 往返、`onAborted` 阻断 `ChildSpawner` 重试（明确在途降级为释放并安全中止资源执行）；④ 独立关联审计 ID（`${sourceMonitorId}:cleanup:${seq}`）严格按 `changed → ended` + 准确 `WorktreeCleanupAuditCause` 落盘，补齐 `runner.ts`/`delegate.ts` 回收审计、改用结构化 `WorktreeBuildMonitorEventMeta` 与保留 `executionOwner` 的 `runIdentity`；补 `7b`/`7c`/`7d`/`8a`/`8b`/`9a`/`9b` 及 10 项副作用变异红证 |
| R1 `ccl_mxqpwp61_232e0b` Medium / Low | 大仓门闩 `withRepoCheckoutGate` 排队不可取消且钩子在 `try/finally` 外可致死锁、暂停期停轮询 `isCallerActive`；策略与驱动进度门禁不一致（直投允许跨阶段回退、驱动接受 `0/0`、同包首帧跳过阶段 2）；两处稀疏 `add --no-checkout` 漏传 `gitPerfArgs(false)`；`INVENTORY.md` 混入间接导出 | 全部闭环：`withRepoCheckoutGate` 全包裹 `try/finally`、订阅 `controller.subscribeAbort` 排队退场并将释放链向前驱 `previous.finally(releaseOnce)` 保严格串行、暂停期保 `isCallerActive` 检查而不动预算；两层统一 `total>0` 范围校验与按阶段高水位、同包首帧先报阶段 2；两处稀疏 `add --no-checkout` 补全 `gitPerfArgs(false)`；收紧 `INVENTORY.md` 附录 A 为实际直连导出；补 `1d`/`4d`/`8c` 及 2 项变异红证 |
| R2 `ccl_mxqrar4w_da9bc1`（审码判官 + Astra大人）Blocker ×2 | ① 分支归属与删除窗口：`acquirePooledWorktree` `switch -c` 失败/中止凭 `branchExists` 推断创建权会误删同基线并发分支；`evict` 在目录代际拒收后仍继续删分支；`safeVerifiedWorktreeRollback` / `evict` 用非原子 `branchHead + branch -D` 存在读后删 TOCTOU；② 合并脚手架与启动清扫：`mergeBranchInto` / `mergeIntoManagedWorktreeDetached` `finally` 不重验代际/未确认树杀即强删且冲突分支发 `merge --abort`；`pruneWorktrees` / `inspectWorktrees` 读取无 sidecar 现场 `agentdeck-generation` 自证归属，导致 `EEXIST` 保留现场在下轮清扫被强收 | 全部闭环：① 新增 `deleteBranchAtExpectedSha`（先 `isBranchCheckedOut` 守卫 + `git update-ref -d refs/heads/<branch> <expectedSha>` 原子比较删除 + 仅锁错重试）；`acquirePooledWorktree` 仅凭 `verifyWorktreeGeneration(root, wtPath, generationId, branch)` 确认本树已切入该分支才认创建权；`evict` 遇 `!rec.ok` 立即停手绝不删分支；② 合并 `tmpName` 增随机后缀，跟踪 `mergeTreeKillUnconfirmed` 阻断 `merge --abort` 与 `finally` 删除，正常 `finally` 清理前重验本次 `generationId`；撤除 `pruneWorktrees`/`inspectWorktrees`/`reclaimWorktreeUnlocked` 无 sidecar 现场自证通道（强制独立 sidecar + 合并脚手架显式 `expectedOwnerTaskId`/`expectedGenerationId`），按 §14.4 同步 `smoke-worktree-{lifecycle,ownership}.mjs`；补 `10a`–`10d` 及 6 项副作用变异红证 |
| R2 `ccl_mxqrar4w_da9bc1` High ×5 | ① `runGitTreeKilled` `child.on('error')` 清空 `timedOut`/`aborted` 绕过 `killPromise` 屏障、`runGitWithLockRetry`/`removeWorktreeDir`/`prune` 未拦 `treeKillConfirmed===false`、`releaseWorktreeToPool` `switch --detach` 未走树杀通道且失败回落强删目录/分支；② 池复用二次 `status`、稀疏/常规收尾 `finalizeCreatedWorktree`、`createWorktreeAtBranch`、`addWorktreeAtExistingBranch` 与 `reopenWorktreeForBranch` Path 1/3 在异步返回后、`writeMetadata` 前缺撤权检查，且 `onAborted` 漏覆盖收尾撤权；③ `disposed` 宿主在 `off`/`shadow` 模式仍建局部管理器、公开入口在开监测前已启动 Git 探测与 `mkdirSync`、`reopenWorktreeForBranch` Path 0 绕过监测刷新元数据；④ `runner.ts:2129` 追问重开丢 `monitorId`、启动失败/失活吞回收结果漏阶段 4 审计；⑤ `completeBackgroundWait` 省略 `action` 时绕过 `runId`/`since` 乐观身份守卫并与 `API.md` 描述冲突 | 全部闭环：① `child.on('error')` 与 `close` 共用 `killPromise` 屏障；所有锁重试/删除/prune 重试遇 `treeKillConfirmed===false` 立即停写；`releaseWorktreeToPool` 改 `killTree=true` + `gitPerfArgs(false)` 并返回三态 `'pooled'\|'fallback'\|'unconfirmed-kill'`，`unconfirmed-kill` 严禁回落删目录/分支；② 全部异步核验与 `writeMetadata` 前增撤权拦截并安全回滚，锁存 `notifyIfAborted` 并在 `createWorktreeUnlocked` `finally` 保单次通知；③ `openWorktreeBuildMonitor` 在模式分流前硬拒绝 `external.isDisposed()`，`createWorktree`/`createWorktreeUnlocked`/`createWorktreeAtBranch`/`reopenWorktreeForBranch` 首行即硬拒绝（零 Git spawn），Path 0 `writeMetadata` 前增 `preflightMonitorRejectReason` 检查；④ `reopened` 保留 `monitorId`，追问启动失败/失活保留 `beforeReclaim` + `runIdentity(claim)` 并发射独立关联阶段 4 审计（新增 `cause:'followup-failed'`）；⑤ `completeBackgroundWait` 在省略 `action` 分支强制执行 `runId`/`since` 守卫（兼保 M3 跨运行变异红证）并同步收口 `docs/API.md` §10.6；补 `8a-ii`/`11a`–`11c`/`12a`–`12b` 及 6 项副作用变异红证 |
| R2 `ccl_mxqrar4w_da9bc1` Medium | `strategies/index.ts` 模块级 256 项 `worktreePhaseWatermarks` Map 在第 257 条淘汰活跃记录且释放/超时不清理；测试弱项（`7c` 墙钟阈值、`8a` 仅查 `worktree add`、`9b` 仅查 `ended` 漏查 `changed`、缺暂停轮询清理验证） | 全部闭环：移除模块级 Map，改为记录级 `Monitor.state.progressWatermarks`（纯策略、随记录生命周期回收、零非 worktree 快照字段变更）；`7c` 改用显式 `taskkillFinished` 完成信号，`8a` 断言三模式零任何 Git spawn/execFile、`9b` 同查 `changed===0 && ended===0`，新增 `1d`（260 并发活跃记录零淘汰）与 `2c`（暂停轮询 `resume`/撤权/`finish` 零残留零双触发） |
| R3 `ccl_mxqsr63x_8f5214`（审码判官 + Astra大人）Blocker ×2 | ① 分支删除生命周期未闭环：`child-spawner.ts:317/:429` 交接失败回滚走无条件 `branch -D` 可误删已推进分支；`pruneWorktrees` 旧 `cleanupStatus==='removed'` 审计侧车在目录与注册清空后仍调用 `deleteBranchWithRetry` 可删同名重建分支；② 无可靠 sidecar 的 `.agentdeck-merge-*` 仍可绕过拒收走 `isInitializingCorpse` 双 `--force` 强删或 `ownerlessEmpty` 删除（`inspectWorktrees` 同步标可回收） | 全部闭环：① `reclaimWorktree`/`reclaimWorktreeUnlocked` 新增可选 `expectedBranchTipSha` 走原子 `deleteBranchAtExpectedSha`（拒删记入 `residue`），`ChildSpawner` 交接失败/取消/回放拒单全传可信预期 SHA（回放应用后传 `replay.commitSha`，其余传 `wt.metadata.baseSha`），不改变正常成果分支回收；`pruneWorktrees`/`inspectWorktrees` 对 `cleanupStatus==='removed'` 且目录已消失的审计侧车一律保留同名分支绝不删枝；② `pruneWorktrees` 与 `inspectWorktrees` 在 `if (!metadata \|\| !reliableMetadata)` 最前先拒收无可靠 sidecar 的 `.agentdeck-merge-*`（先于 `isInitializingCorpse` 与 `ownerlessEmpty`）；补 `13a`/`13b` 及 3 项副作用变异红证 |
| R3 `ccl_mxqsr63x_8f5214` High ×4 + Medium + Low | ① `deleteBranchAtExpectedSha` 借 `runGitWithLockRetry` 内部两次重试绕过 `isBranchCheckedOut` 重验；② `acquirePooledWorktree` `switch -c` 失败/中止凭事后同树检出推断创建权（并发同树检出仍可误删）；③ `mergeBranchInto`/`mergeIntoManagedWorktree`/`mergeIntoManagedWorktreeDetached` 冲突 `merge --abort` 与 detached 回指 `update-ref` 前未复验本代归属，`mergeIntoManagedWorktree` 吞 `abort` 结果，detached `update-ref` 遇 `treeKillConfirmed===false` 未设 `mergeTreeKillUnconfirmed`；④ `WorktreeBuildController.aborted` 仅查宿主撤权、未同步复核 `isCallerActive`（存在两次轮询间交接间隙）；⑤ `completeBackgroundWait` 仅传匹配 `runId` 省略 `since` 且无 `backgroundWait` 快照时未按 `API.md` 拒绝；⑥ `11c-ii` 未独立断言零侧车交接写、`git.ts:4799` 过期 legacy 注释 | 全部闭环：① `deleteBranchAtExpectedSha` 改为显式 3 次循环每次尝试前直调 `isBranchCheckedOut` + `runGit`（零隐藏内重试）；② `acquirePooledWorktree` 仅在 `switch -c` 正常 exit 0 时设 `branchCreated=true`，失败/中止保守保留分支（`false`）；③ 三条合并入口冲突 `merge --abort` 前均重验本代归属、`mergeIntoManagedWorktree` 透传 `abort` 警告、detached 回指 `update-ref` 前复验代际且把 `moved.treeKillConfirmed===false` 传入 `mergeTreeKillUnconfirmed`；④ `WorktreeBuildController.aborted`/`abortDecision` 增 `checkCallerStillActiveSync()` 经唯一 `activeManager.port` 同步触发 `owner-changed`（零双裁决者）；⑤ `completeBackgroundWait` 在 `runId !== undefined \|\| since !== undefined` 且 `!wait` 时于 `skip` 与省略 `action` 分支一致拒绝；⑥ 强化 `10a`（同树并发检出）与 `11c-ii`（独立断言 sidecar 零交接写），修正 `git.ts` 过期注释；补 `13c`–`13f` 及 5 项副作用变异红证 |
| 终审 R1 `cns_mxqtk9bl_f1584f`（Astra大人）Blocker ×2 + High ×3 + Medium ×2 + Low | ① **B1**：`ChildSpawner.closeSpawnedChild`（绑定失败与绑定后领队失活 holding 撤销）漏传 `expectedBranchTipSha` 回落无条件 `branch -D` 可误删并发提交 B 且缺阶段 4 审计；② **B2**：死亡复用池启动清扫对已 `detach` 的 `pooledEntry` 仍设 `deleteBranch:true` 可删同名重建分支；③ **H1**：`WorktreePoolEntry` 未存入池 `generationId`/`poolProcess` 致原地换代后取池误清 G2，且失败 `switch -c` 走 `evict(false)` `force:true` 强删同树并发未提交哨兵；④ **H2**：`runGitWithLockRetry`（`merge --abort`/`update-ref`）与 `removeWorktreeDir` 外层 `[500,1500]ms` 重试退避期间换代未复验，`mergeIntoManagedWorktree` 对缺 `generationId` 的 legacy 元数据放行；⑤ **H3**：基线回放 `reset --soft` 与 `rollbackChildReplay` 无条件 `reset --hard childBaseSha` 可覆盖并发提交 B；⑥ **M1/M2/L1**：`inspectWorktrees` 对旧 `removed` 侧车残留注册标 `reclaimable:true`、`isCallerActive()` 抛异常吞为 `active=true`、`git.ts` 归池注释仍称删子分支；另查实全量 `worktree add` exit 0 后瞬时取消因先查 `aborted` 后写 `wx` 代际标致本人树未回收 | 全部闭环：① **B1**：统一 `ChildSpawner.reclaimHandoverWorktree` 覆盖全部 4 条交接失败入口（含 `closeSpawnedChild` 绑定失败与绑定后失活，保持 `smoke-delegate-mutation` 锚文不变），无条件要求可信 `expectedTipSha` 方允许原子删枝（缺 SHA 置 `deleteBranch:false`）并发出独立关联阶段 4 审计（新增 `cause:'bind-failed'`）；② **B2**：`pruneWorktrees` 改为 `deleteBranch: !pooledEntry && !isIntegrationBranch(metadata?.branch)`，同步扩展 `smoke-worktree-lifecycle.mjs` 死亡池夹具；③ **H1**：`WorktreePoolEntry` 锁定 `generationId`+`poolProcess`，抽取 `verifyPoolEntryForAcquisition` 覆盖全部池取用/重开/逐出入口（原地换代零 `clean`/零覆写 G2 sidecar），抽取 `probePoolSwitchFailurePreservation` 在失败切换且树已附着未证明分支或脏时脱池保留目录与未提交哨兵（零 `force` 逐出）；④ **H2**：`runGitWithLockRetry` 与 `removeWorktreeDir` 增 `beforeAttempt` 守卫（命中返回 `guardBlocked` 零后续 spawn）接入三条合并、`reclaimWorktreeUnlocked` 与 `safeVerifiedWorktreeRollback`，`mergeIntoManagedWorktree` 缺 `generationId` 直接 fail-closed；⑤ **H3**：`replayLeaderBaseline`/`rollbackChildReplay` 全面改用带期望旧值的 CAS `update-ref` + `read-tree --reset -u`（零分支 ref 覆盖），遇并发 B 返回 `scenePreserved:true` 由 `ChildSpawner` 保留分支与现场；⑥ **M1/M2/L1**：`inspectWorktrees` 移除 `&& !registration` 统一报 `failed/reclaimable:false`，`probeCallerActiveFailClosed` 使活性探针抛异常走唯一 manager `owner-changed` 撤权，修正归池注释与全量 add `wx`→`aborted` 顺序；补 `14a`–`14e` 及 9 项（含调用点）副作用变异红证（`smoke:delegate` + `smoke:delegate-mutation` 全 21 项红证全绿） |
| 终审 R2 `cns_mxqtk9bl_f1584f`（Astra大人）Blocker ×1 + High ×3 + Medium ×1 | ① **B1**：`replayLeaderBaseline` 从现场读取 `probeCurrentBranch` 作为预期分支且 `sparse-checkout set` 早于身份核验，外部同 SHA 切至异分支 Y 时可向非本人分支 Y 写入回放提交；② **H1**：`ChildSpawner` 回放返回 `scenePreserved:true` 与领队取消/失活同时发生时，`if (!active())` 提前走 `force:true` 回收绕过保留标记删掉目录与未提交哨兵；③ **H2**：`evictIdlePoolEntries`（TTL）与 `drainWorktreePool`（排空）未调用完整 `verifyPoolEntryForAcquisition` 且传 `force:true`，外部重新附着分支并写未提交文件后仍会被强删；④ **H3**：`switch -c` 执行期间原地换代 G1→G2 时，`retainUnverifiablePoolEntry` 用缓存的 G1 `poolMetadata` 直接 `updateMetadata` 覆写 G2 侧车；⑤ **M1**：`closeSpawnedChild` 提前返回路径发生在删除 `handoverAudits` 之前可致 Map 项滞留 | 全部闭环：① **B1**：`BaselineReplayOptions` 新增独立出生凭据 `expectedWorktree`（`repoDir/branch/generationId/ownerTaskId`）并由 `ChildSpawner` 必传（托管兼容调用亦按 sidecar 出生分支核验，缺任一字段 fail-closed），把 `verifyChildReplayIdentity` + `HEAD===childBaseSha` 前移至首个子侧写操作（含 `sparse-checkout set`）之前并贯通 `cherry-pick`/CAS `update-ref`/回滚与末次 `baseSha` 更新；② **H1**：`reclaimCancelledWorktree` 支持透传 `preserveSceneReason`，`if (!active())` 将 `replay.scenePreserved` 置于高于取消原因的保护优先级；③ **H2**：`evictIdlePoolEntries` 与 `drainWorktreePool` 统一走 `verifyPoolEntryForAcquisition`（含 `poolProcess`/`entry.generationId`/`detached HEAD`）+ `force:false` + `beforeRemoveAttempt` 每次尝试前维持该约束，已附着/变主时脱池保留零强删；④ **H3**：`retainUnverifiablePoolEntry` 落盘前重读磁盘最新 sidecar，仅在仍属原池 `WORKTREE_POOL_OWNER`、`pooled`、`generationId` 与 `poolProcess` 时才标 `failed`，换代为 G2 时逐字节保留 G2 侧车仅发外部审计；⑤ **M1**：`closeSpawnedChild` 入口即取出并删除 `handoverAudits` 项；补 `14f`–`14i` 四组回归及 5 项含调用点副作用变异红证 |
| 终审 R3 `cns_mxqtk9bl_f1584f`（Astra大人）0 Blocker / High ×2（有条件放行） | ① **H1**：`runChildApplyGit`（`cherry-pick --no-commit` 与 `rollbackChildReplay` `read-tree --reset -u`）调用 `runGitWithLockRetry` 未传 `beforeAttempt`，陈锁清除与追加尝试亦未复验出生身份，撞锁退避期间换代 G1→G2 可向 G2 写入或覆盖新现场；② **H2**：`replayLeaderBaseline` 末次身份核验失败仅跳过元数据更新仍返回 `applied`，且未校验最终 `HEAD === replaySha`（并发提交 B 后工作区干净时 `status --porcelain` 通过，仍以旧 `R` 作为交接基线） | 全部闭环：① **H1**：`runChildApplyGit` 接入 `beforeAttempt` 贯通 `runGitWithLockRetry` 每轮重试、陈锁清除前与追加尝试前（任一命中返回 `guardBlocked` 零后续写入），同时接入 `cherry-pick --no-commit`（`guardBlocked` 直接返回 `scenePreserved:true`，退出清理 `cherry-pick --quit` 前亦复验身份）与 `rollbackChildReplay` `read-tree --reset -u`（同验出生身份与 `HEAD === childBaseSha`）；② **H2**：末次交接闸门须同时通过 `verifyChildReplayIdentity() === null` 与 `rev-parse HEAD === replaySha`（写入元数据前复核侧车代际与归属），任一失配直接 `replayRefused(..., true)` 保留并发提交 B 与目录现场；补 `14j`/`14k` 两条回归及 2 项真实源码变异红证（`m7-r6-child-apply-retry-skips-identity-guard`、`m7-r6-replay-final-skips-head-check`） |

验收：`scripts/smoke-monitor-invariants.mjs` 扩至 **86 组不变量断言（含 M7 14 组）+ 214 项真实源码变异红证（含 M7 62 项，I01–I16 运行路径 16/16 全清零）**，五模式差分基线（`off` / `shadow` / `sink-throw` / `ring-full` / `duplicate-signal`）业务哈希（`a4f89689...`）与 shadow 轨迹哈希零漂移、`schedules=0`，全套 **29 道离线验证门**（`typecheck`、`build`、`check:architecture`、五模式基线、`smoke:monitor-invariants`、`smoke:worktrees` 七合一、`smoke`、`smoke:lifecycle`、`smoke:sidecar`、`smoke:delegate`、`smoke:delegate-mutation` 全 21 项红证、`smoke:mcp-delegation`、`smoke:delegate-followup`、`smoke:dispatch-ack`、`smoke:turn-model`、`smoke:ui-background-wait`、`smoke:long-running-timeout`、`smoke:zcode-background`、`smoke:backends-background`、`smoke:opencode-server`、`smoke:consult`、`smoke:inner-council`、`smoke:meeting-office`、`smoke:meeting-investigate` 及 `smoke:stage6` 含 `smoke:prompts`）全部一次通过。

### 第一次交出裁决权前的五项强制验收门

身份、证据等级、结束原因、送达语义、shadow 无副作用。五项全部通过才允许任何一处由 `shadow` 切到 `enforce`。

---

## 14. 不变量与测试

### 14.1 不变量

| 编号 | 不变量 | 防止的事故 |
|---|---|---|
| I01 | 同一监测最多结束一次，最多投递一次结束回调 | 重复终态、双重取消 |
| I02 | 结束后、身份失效后、旧版本的信号无效 | 旧回合污染重试 |
| I03 | 进展不能缩短预算；普通心跳不能无限刷新绝对上限 | 活跃任务被固定时长杀死、无限续命 |
| I04 | 相同进展指纹不算新进展 | 重复快照伪装推进 |
| I05 | 监测器自己的日志和界面心跳不能作为目标证据 | 自我续命 |
| I06 | 未知、静默不能自行变成死亡或成功 | 安静后台任务被误杀 |
| I07 | 等待超过上限不生成目标成功结果，也不确认报告送达 | 调查假报告 |
| I08 | 迟到结果按原目标运行送达，且只送一次 | 迟到报告丢失 |
| I09 | 正常排队不打断执行；立即发送与主动停止原因不同 | 用户输入被误解为停止 |
| I10 | 后台任务从登记即被观察，回合内也可见 | 工具阻塞黑盒 |
| I11 | 用量事件与最终事件按原终态顺序完整落盘 | 关门丢用量 |
| I12 | 多宿主时只有归属持有者可以执行破坏性裁决 | 双实例互相取消 |
| I13 | 等待退出必定释放相应挂起与并发槽，且只释放一次 | 调度槽泄漏 |
| I14 | 终态、截止、取消同时发生时，按明确优先级只裁决一次 | 边界竞态 |
| I15 | 重启后未确认的后台目标可见为未知，不伪造终态 | 孤儿静默丢失 |
| I16 | 建树无任何进度时也有周期性可见状态；取消后不清理非本人资源 | 16 分钟盲等与误清理 |

### 14.2 假时钟要覆盖的层

只给管理器注入时钟不够，至少还要覆盖：策略的输入采样时间、后台台账的登记与指纹变化时间、旧看门狗的最后活动时间、子单轮询与回调宽限与排水窗、咨询和会议的截止计算、Git 进度与停滞时间、取消与立即发送中的等待窗口、事件时间戳与用于差分的随机身份源。

真实 Git 进程不需要假时钟，但要把进程退出、状态推送、进度变化转换成可编排的输入；少量真实进程冒烟留作集成验证。

必须覆盖同一虚拟毫秒内的排列组合：

```
真实终态 → 截止        截止 → 真实终态        取消 → 旧终态 → 新回合启动
旧回合收尾 → 新看门狗已武装                 后台任务结束 → 回调回合启动
回调回合启动 → 后端台账清空                 归属换手 → 迟到进展
```

### 14.3 变异红证

至少证明以下错误实现会变红：删除身份比较、把未知改判为死亡、把静默到期改为成功、把平台心跳算作真实进展、把报告确认条件从终态放宽到运行中、在用量事件前关闭回合、把快答窗口超时改成取消执行、让旧计时器能删除新记录、删除等待结束后的槽位恢复。

M1–M7 已落地 **214 项真实源码变异红证**（`scripts/smoke-monitor-invariants.mjs`，86 组断言含 16 项 M2 真实 Runner E2E、4 组 M3 端到端/红队闭环、8 组 M4 端到端/红队闭环、8 组 M5 端到端/三轮红队闭环、11 组 M6 端到端/红队闭环与 14 组 M7 资源层 I16 端到端与六轮红队闭环；每项指定必须变红的精准目标断言，拒绝任意异常或无关断言代杀）：
- M1/M2（31 项）：删除身份比较、只有 taskId 就算可归因、把未知改判为死亡、把静默到期改为成功、把平台心跳算作真实进展、剥掉证据门禁、迟到终态绕过证据门禁（`late-evidence-gate`）、已绑定在途监测接受匿名终态（`inflight-anon-terminal`）、`targetDiffers` 漏比 `target.runId`（`target-run-differs`）、重试排队取消结算放行匿名成功采样（`retry-cancel-anon-success`）、采样 dead 拒绝真实终态、lost 一律记成 target-dead、观察记录被先到的裁决遮住、指纹只比上一条、dispose 不分两步、去掉入口判定、把报告确认条件从终态放宽到运行中、绕过送达凭据直接盖章（`delivery-bypass`）、忽略目标 runId 换代或消失核验（`delivery-run-mismatch`）、无 `runId` 凭据放行人工重跑新 `runId`（`confirm-undef-allows-run`）、发送失败释放后丢迟到结果（`late-retry-lost`）、删除等待结束后的槽位恢复（`slot-restore`）、去掉 `evaluate` 内 `release` 重入守卫（`release-reentry`）、撤掉业务与观察淘汰分桶隔离（`shadow-evicts-business`）、切换无关种类模式仍重排在途 `enforce` 定时器（`setmode-reschedules-unrelated`）、历史 shadow owner 升权绕过领证门禁（`shadow-promotion-bypass`）、在途历史 shadow 记录随 `setMode(enforce)` 升权执行业务定时器与回调（`open-shadow-promotes`）、非定向迟到终态被历史 shadow 截胡（`shadow-steals-late-terminal`）、迟到批次先截断前 5 条饿死有效报告（`late-batch-starvation`，真源码变异 `runner.ts` 并限定精确饥饿断言）、快答窗口超时取消原建单工作（`dispatch-ack-cancel`）、旧 revision 的回调仍生效。
- M3（9 项）：`onMonitorSignal` 违规调用 `touchWatchdog`（`m3-monitor-touches-watchdog`）、`buildBackgroundWaitSnapshot` 取消回合内 `canCompleteNow=false` 护栏（`m3-inturn-snapshot-can-complete`）、`completeBackgroundWait` 去掉回合内禁跳过护栏（`m3-inturn-allows-skip`）、`markOrphaned` 把重启孤儿伪造成 `dead/failed`（`m3-orphan-fabricates-dead`）、重启对账忽略原宿主存活只读保护（`m3-reconcile-ignores-live-host`）、`turnModel` 遇 `monitor` 事件切断流式文本（`m3-monitor-splits-text`）、`dismissOrphaned` 忽略台账 CAS 冲突（`m3-dismiss-ignores-cas`）、`completeBackgroundWait` 去掉旧 `dismiss-orphaned` 跨运行守卫（`m3-stale-dismiss-triggers-skip`）、`useTurnTimeline` 缓存退回仅比首尾引用漏判同 seq 中间替换（`m3-turnmodel-cache-skips-interior`）。
- M4（31 项）：ZCode 静默 `stalled` 违规取消（`m4-zcode-silent-cancels`）、ZCode 触顶伪造 `ok:true`（`m4-zcode-capped-ok-true`）、ZCode 触顶违规取消（`m4-zcode-capped-cancels`）、`runner.ts` 触顶恢复 `closeSession` 树杀真实子进程（`m4-zcode-capped-kills-session`）、`runner.ts` 触顶让含 `429` 标签文案触发自动重试（`m4-capped-retries-429-label`）、在途 `setMode` 降级不通知适配器泄漏运行槽（`m4-downgrade-leaks-slot`）、`shadow` 退回局部 enforce 发起调度/查询（`m4-shadow-runs-query`）、宿主显式 `off` 退回局部 enforce（`m4-off-allows-query`）、无输出变化 `target-query` 误刷 `progress` 掩盖 `stalled`（`m4-query-resets-progress`）、跨任务存活传染（`m4-liveness-leaks-across-tasks`）、无 `taskId` `noteProgress` 刷新全部剩余任务存活（`m4-noteprogress-contaminates-others`）、Claude 触顶伪造 `ok:true`（`m4-claude-capped-ok-true`）、Claude `[]→非空` 不撤 `drainTimer`（`m4-claude-drain-not-cleared`）、Claude 有未决任务进程提前退出伪造 `ok:true`（`m4-claude-exit-pending-ok`）、AGY 触顶伪造 `ok:true`（`m4-agy-capped-ok-true`）、`turn-events.ts` 批提交失败丢弃 `endReason` 恢复树杀（`m4-batcher-fail-drops-endreason`）、`delegate.ts` 回灌 catch 吞掉 `endReason` 回退落 `done`（`m4-delegate-swallows-capped`）、同任务普通进展给历史 `running` 续期（`m4-progress-renews-running`）、Claude 空列表不释放 owner 被 `totalMs` 抢跑（`m4-claude-empty-list-keeps-cap`）、ZCode `tool.updated/result` 兜底登记遗漏重挂监测器（`m4-zcode-fallback-misses-reattach`）、`delegate.ts` 裸 `note()` 写 EIO 覆盖 `endReason`（`m4-delegate-note-eio-clobbers-endreason`）、Claude 触顶退回 `runner.kill()` 树杀孙进程（`m4-claude-capped-kills-tree`）、AGY 触顶退回 `runner.kill()` 树杀孙进程（`m4-agy-capped-kills-tree`）、`MonitorManager`/`Monitor` 去掉权威态收敛导致 `MonitorEnd` 残留旧 `running`（`m4-monitor-end-stale-running`）、`queued` 状态被放宽认作 `running`（`m4-queued-counts-as-running`）、`totalMs=0` 同步 `capped` 反插死句柄进 `activeWaits`（`m4-sync-capped-leaks-activewait`）、ZCode 排水重挂重置满额 `bgWaitCapMs()` 而非扣减剩余单调预算（`m4-reattach-resets-budget`）、`delegate.ts` 兜底摘要 `store.get(childId)` 读 EIO 覆盖 `endReason`（`m4-delegate-read-eio-clobbers-endreason`）、`onEnded(capped)` 二次取时重算跨越 TTL 边界与 `MonitorEnd` 分裂（`m4-capped-recomputes-after-freeze`）、Claude 重复空列表重置排水锚点延长原截止点（`m4-claude-dup-empty-resets-drain`）、`read()` 验身异常复用历史 `lastReadEval` 与 `MonitorEnd` 分裂（`m4-read-throw-reuses-stale-eval`）。
- M5（36 项）：首轮 12 项覆盖咨询/脑内会议/办公室恢复 10 分钟硬截止（`m5-consult-10m-cutoff` / `m5-council-10m-cutoff` / `m5-office-10m-cutoff`）、咨询/脑内会议触顶取消或伪造 `done`（`m5-consult-capped-cancels` / `m5-consult-capped-fabricates-done` / `m5-council-capped-cancels` / `m5-council-capped-fabricates-done`）、办公室 shadow 漏发正式事件（`m5-office-shadow-emits-event`）、恢复清单/账本/迁移误标在途或发中换代 `delegateDeliveredAt`（`m5-recovery-stamps-inflight` / `m5-recovery-stamps-midturn` / `m5-ledger-stamps-running` / `m5-store-keeps-running-delivered`）；红队一审 10 项覆盖恢复旧成功正文（`m5-rt-recovery-old-result`）、委派旧摘要跨代（`m5-rt-delegate-stale-summary`）、会议慢取消覆写纪要/删除复活/漏停退避/R2 异常落 `done`（`m5-rt-council-slow-cancel-overwrite` / `m5-rt-council-delete-resurrect` / `m5-rt-council-cancel-misses-retry` / `m5-rt-council-r2-reject-done`）、`runner.cancel` 无归属门禁联动（`m5-rt-runner-cancel-no-owner-gate`）、`child-wait` 降级泄漏回调（`m5-rt-childwait-downgrade-leak`）、咨询确认期失活悬挂（`m5-rt-consult-confirm-hangs-inactive`）、办公室绕过退避重引导（`m5-rt-office-retry-bypass`）；红队二审 10 项覆盖发前旧正文/发中旧审核/MCP 读旧全文/预算尾声旧正文/失败兜底旧结果（`m5-r2-presend-keeps-old-body` / `m5-r2-midsend-review-applies` / `m5-r2-mcp-readreport-stale` / `m5-r2-tail-presend-old-body` / `m5-r2-fallback-excerpt-old-result`）、咨询与会议严格 `parentRunId` 过滤放过未绑定单（`m5-r2-strict-runid-unbound-consult` / `m5-r2-strict-runid-unbound-council`）、咨询受理闸放过在途子单（`m5-r2-consult-continue-live-child`）、会议 R2 失活后写库（`m5-r2-council-r2-inactive-write`）、办公室触顶事件错标新运行（`m5-r2-office-capped-wrong-runid`）；红队三审 4 项覆盖真实 Git `mergeChildToBase` 排队换代忽略 `expectedChild`（`m5-r3-automerge-ignores-expected`）、真实 `TaskRunner` MCP `submitReview` 丢失 `expectedChild` 透传（`m5-r3-runner-review-drops-expected`）、真实 Git 循环收尾兜底跳过已送达版本门禁（`m5-r3-loopend-skips-delivered-check`）及办公室首读 `store.get` 移出 `try` 泄漏清理（`m5-r3-office-init-read-outside-try`）。
- M6（45 项）：首轮 14 项覆盖取消借道 `expire`（`m6-cancel-borrows-expire`）、立即发送与主动停止同原因（`m6-sendnow-same-cause-as-stop`）、`onHeartbeat` 违规续命看门狗（`m6-heartbeat-touches-watchdog`）、ZCode `process/resourceSample` 续命回合（`m6-zcode-sample-renews-turn`）、post-turn 丢弃 `pauseWatchdog`（`m6-postturn-drops-pause-watchdog`）、**在用量事件前关闭回合——正式清零原清单唯一延后项 `usage-before-close`**（`m6-usage-before-close-turn-events` 重排终态四步与 `m6-usage-before-close-zcode` 颠倒 ZCode `usage` 与 `handleTurnEnd`）、看门狗泄漏 `tool-call` 子监测（`m6-kernel-leaks-tool-monitors`）、在途降级泄漏看门狗记录（`m6-kernel-downgrade-leaks-record`）、`turn-events` `onRevokeRegister` 泄漏适配器监测（`m6-turn-events-revoke-leaks-monitor`）、`cli-common` `detach()` 违规杀树（`m6-cli-detach-kills-child`）、`cli-common` `pauseIdle()` 不冻结（`m6-cli-pause-no-freeze`）、`sendChildSummaryTurn` 泄漏监测（`m6-summary-turn-leaks-monitor`）、旧 `sentinel.cancel()` 误拆新看门狗（`m6-old-cancel-disarms-new-watchdog`）；一轮红队闭环 13 项覆盖托管回合双裁决者（`m6-rt-dual-adjudicator-adapter-owner`）、在途降级悬挂等待者（`m6-rt-downgrade-hangs-waiter`）、逾期取消被覆写成超时（`m6-rt-cancel-past-deadline-fake-timeout`）、零预算 `stop→send` 倒序（`m6-rt-zero-budget-calls-send`）、关机排水期受理追问（`m6-rt-shutdown-accepts-followup`）、多原因 `pauseWatchdog` 单原因误恢复（`m6-rt-pause-single-reason-resumes`）、Claude 排水窗后主 `assistant` 永久冻结（`m6-rt-claude-drain-assistant-freezes`）、`BackgroundTaskObserver` 异常释放漏恢复暂停（`m6-rt-bg-observer-finish-leaks-pause`）、OpenCode 无归属 `server.heartbeat` 续命（`m6-rt-opencode-unattributed-renews`）、OpenCode 3× 工具宽限缺失（`m6-rt-opencode-tool-grace-removed`）、`Monitor.apply` `tool-phase` `idleDeadline` 棘轮不回落（`m6-rt-tool-phase-ratchet-no-shrink`）、ZCode 噪音帧续命回调回合（`m6-rt-zcode-noise-renews`）及 ZCode `startCallbackTurn` 撤掉回调监测（`m6-rt-zcode-callback-monitor-removed`）；二轮红队闭环 6 项覆盖分种单降 `turn` 回调静默挂死（`m6-r2-partial-downgrade-hangs`）、单降有界兜底违规树杀孙进程（`m6-r2-partial-downgrade-kills-tree`）、总结轮降级残留 `router.openTurn`（`m6-r2-summary-downgrade-leaks-router`）、超时与 `closeSession` 重复发 `session.stop()`（`m6-r2-timeout-double-stop`）、Claude 空 `task_id` 撤排水窗永久冻结（`m6-r2-claude-empty-taskid-cancels-drain`）及 OpenCode 新 `prompt` 抢跑在途 `/abort`（`m6-r2-opencode-prompt-races-abort`）；三轮红队与终审闭环 12 项覆盖 ZCode 已安装会话单降误走 `session.detach()` 树杀（`m6-r3-zcode-degrade-uses-session-detach`）、外部降级 `onSettled→onReleased` 漏写 `recentDowngradedWaits`（`m6-r3-bg-observer-onreleased-misses-downgraded`）、同回合权威后台等待 B 被 A 兜底计时器提前截断（`m6-r3-same-turn-bg-b-aborted-by-a-timer`）、OpenCode 双并发逆序 `stop()` 单槽覆盖（`m6-r3-opencode-dual-abort-overwrites-slot`）、OpenCode 在途 `/abort` 隔离窗泄漏旧回合 `session.error`/`text+idle`（`m6-r3-opencode-abort-window-leaks-events`）、OpenCode 本地超时 `/abort` 绕过追踪集合（`m6-r3-opencode-timeout-bypasses-abort-set`）、OpenCode 跨窗轮询与历史消息冒充新回合成功（`m6-r4-opencode-poll-cross-turn-contamination`）、OpenCode `/abort` 超时后未毒化仍复用同会话发 `prompt`（`m6-r4-opencode-abort-timeout-reuses-session`）、OpenCode 跨实例 `detach→resume` 绕过中止毒化（`m6-r5-opencode-cross-instance-bypasses-poison`）、OpenCode 恢复会话首轮误收快时钟历史旧回复（`m6-r5-opencode-resumed-accepts-stale-history`）、OpenCode 恢复快照异步期间经 `onLaunch.stop` 取消仍继续发 `prompt`（`m6-r6-opencode-snapshot-cancel-sends-prompt`）及 OpenCode 历史快照已知消息/分片经 SSE 重放伪造新回合成功（`m6-r6-opencode-sse-replays-stale-history`）。
- M7（62 项）：首轮 12 项覆盖单调进度缩短基础预算（`m7-strategy-progress-shortens-base`）、重复进度指纹违规续期（`m7-strategy-dup-progress-renews`）、重复 `process-identity` 无限续命（`m7-strategy-repeat-pid-renews`）、零进展期丢弃周期心跳可见状态（`m7-zero-progress-drops-heartbeat`）、周期心跳复用重复 `eventId` 致 `EventLog` 去重吞并（`m7-heartbeat-duplicate-eventid`）、`phase:'ended'` 先于阶段 4 清理核验发射（`m7-end-before-cleanup`）、`shadow` 模式泄漏正式 `kind:'monitor'` 事件（`m7-shadow-leaks-formal-events`）、在途模式降级继续漏发正式事件（`m7-downgrade-leaks-event`）、Git 层忽略既存非本人目录/分支且消耗复用池（`m7-git-ignores-preexisting-foreign`）、Git 层忽略建树中取消信号（`m7-git-midbuild-cancel-ignored`）、建树未核验归属超时违规删除目录（`m7-git-unverified-timeout-deletes-dir`）及 `ChildSpawner` 建树监测事件违规触碰看门狗（`m7-childspawner-monitor-touches-watchdog`）；一轮红队闭环 14 项副作用红证覆盖代际写失败强删目录与分支（`m7-rt-gen-write-fail-force-deletes`）、稀疏 `set` 脱离父控制器挂等（`m7-rt-sparse-set-drops-controller`）、稀疏骨架漏落代际凭据致本人资源漏清（`m7-rt-sparse-skeleton-no-gen-stamp`）、树杀未确认仍逐出复用池热树（`m7-rt-unconfirmed-kill-evicts-pool`）、父进程先 `close` 抢在树杀前结算（`m7-rt-parent-close-beats-treekill`）、池复用 `reset` 中止被后续干净 `status` 掩盖成成功（`m7-rt-pool-reset-abort-masked-by-status`）、宿主 `disposed` 仍放行 Git spawn（`m7-rt-disposed-manager-spawns-git`）、同 tick `enforce→off→enforce` 往返旧记录复权落盘（`m7-rt-fast-roundtrip-reauthorizes`）、门闩排队取消放后继越过前驱（`m7-rt-gate-cancel-leapfrogs-predecessor`）、策略直投允许跨阶段回退（`m7-rt-strategy-crossphase-regresses`）、交接后回收审计复用原建树 `monitorId` 覆写终态（`m7-rt-postcleanup-reuses-build-ended`）、终态/清理 `expected` 丢弃 `executionOwner` 致同 runId 换主串写（`m7-rt-terminal-expected-drops-owner`）、监测器中止后 `ChildSpawner` 继续重试（`m7-rt-childspawner-retries-after-abort`）及 Windows 稀疏 `add --no-checkout` 漏传 `gitPerfArgs(false)`（`m7-rt-sparse-add-drops-fscache-false`）；二轮红队闭环 12 项副作用红证覆盖同基线/同树并发建枝误删（`m7-r2-concurrent-branch-deleted-via-exists`）、池逐出归属拒收仍补删分支（`m7-r2-evict-ignores-ownership-refusal`）、回滚删分支非原子读后删误删新提交 B（`m7-r2-branch-delete-non-atomic`）、合并 `finally` 跳过代际重验强删换代树（`m7-r2-merge-finally-skips-gen-verify`）、合并树杀未确认仍发 `merge --abort`（`m7-r2-merge-unconfirmed-kill-deletes`）、启动清扫读取现场 `agentdeck-generation` 自证强删无 sidecar 目录（`m7-r2-sweep-self-attests-merge`）、击杀期间 `child.on('error')` 清标志绕过树杀屏障（`m7-r2-error-clears-kill-barrier`）、归池 `switch --detach` 树杀未确认仍回落删树（`m7-r2-repool-unconfirmed-falls-back`）、公开入口 `disposed` 仍发起 Git 子进程探测（`m7-r2-disposed-entry-spawns-git`）、重开 Path 1 二次 `status` 返回干净前撤权仍交接（`m7-r2-reopen-second-status-ignores-abort`）、追问启动失败丢阶段 4 关联审计（`m7-r2-followup-failed-drops-stage4-audit`）及 `completeBackgroundWait` 省略 `action` 绕过身份守卫（`m7-r2-bgwait-omitted-action-bypasses-guard`）；三轮红队闭环 8 项副作用红证覆盖交接回滚丢 `expectedBranchTipSha` 误删已推进分支（`m7-r3-handover-rollback-drops-expected-sha`）、旧 `removed` 侧车删同名重建分支（`m7-r3-removed-sidecar-deletes-recreated-branch`）、无 sidecar merge 跌入超龄 `initializing` 残尸强删（`m7-r3-sidecarless-merge-falls-to-init-corpse`）、条件删枝用内锁重试绕过检出复验（`m7-r3-cond-delete-uses-inner-lock-retry`）、合并冲突跳过 `merge --abort` 前代际核验（`m7-r3-merge-conflict-skips-preabort-gen`）、detached 合并回指 `update-ref` 未确认树杀仍进 `finally` 强删（`m7-r3-detached-updateref-unkill-deletes-dir`）、`aborted` getter 跳过同步 `isCallerActive` 检查致轮询间隙交接（`m7-r3-aborted-getter-skips-sync-caller-check`）及 `completeBackgroundWait` 无等待快照时放行匹配 `runId`（`m7-r3-bgwait-missing-snapshot-allows-runid`）；四轮红队（Astra终审 R1）闭环 9 项含调用点副作用红证覆盖 `ChildSpawner.closeSpawnedChild` 丢 `expectedBranchTipSha` 误删并发 B（`m7-r4-close-spawned-child-drops-expected-sha`）、死亡复用池清扫删同名重建分支（`m7-r4-dead-pool-sweep-deletes-recreated-branch`）、`inspectWorktrees` 旧 `removed` 残留注册标可回收（`m7-r4-inspect-removed-residual-reg-reclaimable`）、池条目信盘面 sidecar 误清原地换代 G2（`m7-r4-pool-entry-trusts-disk-gen-cleans-g2`）、失败 `switch -c` 强删同树未提交哨兵（`m7-r4-pool-failed-switch-force-evicts-sentinel`）、`runGitWithLockRetry` 重试跳过 `beforeAttempt` 代际复验（`m7-r4-lock-retry-skips-before-attempt-on-retry`）、`mergeIntoManagedWorktree` 放行缺 `generationId` legacy 元数据（`m7-r4-managed-merge-allows-legacy-missing-gen`）、`rollbackChildReplay` 无条件 `reset --hard` 覆盖并发 B（`m7-r4-replay-rollback-unconditional-hard-reset`）及 `probeCallerActiveFailClosed` 异常吞为 `true` 放行交接（`m7-r4-caller-active-throw-returns-true`）；五轮红队（Astra终审 R2）闭环 5 项含调用点副作用红证覆盖 `ChildSpawner` 回放漏传 `expectedWorktree`（`m7-r5-childspawner-replay-drops-expected-worktree`）、回放从现场分支反推预期分支向异分支 Y 写入提交（`m7-r5-replay-infers-branch-from-scene`）、回放后领队取消丢弃 `replay.scenePreserved` 强删并发现场（`m7-r5-cancel-after-replay-drops-scene-preserved`）、TTL/排空池绕过完整池身份与 detached 守卫强删附着树（`m7-r5-pool-drain-and-ttl-bypass-identity-guard`）及 `retainUnverifiablePoolEntry` 用缓存 G1 覆写 switch 期间换代的 G2 侧车（`m7-r5-retain-pool-entry-clobbers-g2-sidecar`）；六轮红队（Astra终审 R3）闭环 2 项副作用红证覆盖 `runChildApplyGit` 重试与陈锁清理跳过出生身份守卫（`m7-r6-child-apply-retry-skips-identity-guard`）及 `replayLeaderBaseline` 末次交接跳过 `HEAD === replaySha` 核验放行干净并发提交 B（`m7-r6-replay-final-skips-head-check`）。
原九项变异红证清单与 M1–M7 全部红线均已落地闭环，并通过全套 29 道离线验证门确认。

### 14.4 现有冒烟里锁定了旧行为的断言

施工时不能以「统一重构」为由直接删除：

- `scripts/smoke-zcode-background.mjs:397`（**M4 已按三步纪律有意识更新**）：旧版断言 `[6] bg-wait-cap` 与 `[12] bg-stale-orphan` 在静默/上限时发送 `session/cancelBackgroundTask` 并按 `ok=true` 收尾；M4 先在 `smoke-monitor-invariants.mjs` 补齐 I06/I07 运行路径回归与 31 项 M4 源码变异红证后，更新为断言静默仅推进 `progress: 'stalled'`（零取消）、总上限输出 `ok=false` + 未确认文案 + `endReason: 'background-wait-capped'` + 零 `final` + 零取消，并新增 `[16] bg-query-running-capped`。
- `scripts/smoke-backends-background.mjs:405`、`:642`（**M4 已按三步纪律有意识更新**）：旧版断言 Claude 3a 与 AGY 5d-2 静默超时按 `ok=true` + 首段回复收尾；M4 更新为断言静默先进入 `stalled` 提醒、总上限走 `runner.detach()` 保留后台进程存活且按 `ok=false` + 未确认错误 + 保留 `usage` + 零 `final` 收尾，AGY 5e 改由显式人工逃生舱 `completeBackgroundWait()` 收口。
- `scripts/baselines/monitor-baseline.json`（**M4 已按三步纪律有意识更新 2 项被废止旧行为场景**）：相较 `6146282`，仅 `S05-stale-orphan` 与 `S05-wait-cap` 两场景各更新 `events`、`result`、`calls`、`cancellations` 4 项哈希（`prompts` 与其余 28 项场景及 `scripts/baselines/monitor-shadow.json` 零变更），原因完全对应 I06/I07/§19.2 决策：撤除 `session/cancelBackgroundTask`（`calls`/`cancellations` 归零）、静默发 `stalled` 提醒且不发伪造 `final`（`events`）、总上限按 `ok:false` + `endReason:'background-wait-capped'` 收尾（`result`）。
- `scripts/smoke-lifecycle.mjs:272`（**M6 已核验并兼容保留，同步补强**）：原断言检查替换后的新看门狗记录仍在且存在 `timer` 句柄；M6 将 `turnWatchdogs` 降为兼容投影并用 `timer` getter 委托管理器唯一物理句柄，同时更新 `smoke-lifecycle.mjs` 兼容新 `releaseWaiter` 释放语义，零静默删断言。
- `scripts/smoke-runner.mjs:312`、`scripts/smoke-zcode-background.mjs:342`、`scripts/smoke-backends-background.mjs`、`scripts/smoke-zcode-inturn-bg-wait.mjs` R1/R1b/R2（**M6 已按三步纪律有意识更新**）：先在 `smoke-monitor-invariants.mjs` 补齐 I03/I05/I09/单裁决者端到端回归与 45 项 M6 源码变异红证，再有意识更新上述被废止的旧心跳续命与双裁决者断言：① `smoke-runner.mjs:312` 将纯 `onHeartbeat` 反转断言为按空转超时失败并新增归属活动对照组（`onTurnActivity` 正常完成）；② `smoke-zcode-background.mjs:342` 与 `smoke-backends-background.mjs:361` 收紧等待期伪造心跳计数为 `0`（改由 `pauseWatchdog('bg-wait')` + `runner.pauseIdle()` 冻结）；③ `smoke-zcode-inturn-bg-wait.mjs` R1/R1b 验证托管 ZCode 由宿主唯一裁决（`fired===1`、落 `kind:'monitor'`、不被 200ms 适配器 cap 抢跑、且超时与关会话共享单次 `session/stop` RPC，且 `process/resourceSample` 不续命，同时保留 R0 对 `3d57ff5` 旧硬上限的历史对照），R2 更新为断言 `releaseWaiter('superseded')` 零 `onFire`、无虚假超时并落 `superseded` 结构化事件。
- `scripts/baselines/monitor-baseline.json` 与 `scripts/baselines/monitor-shadow.json`（**M6 已按三步纪律更新基线组合根对齐与单次 stop 收口**）：相对 M5（`9262d14`），因 `harness.mjs` 与 `monitor-runtime.mjs` 同步切齐 `turn: 'enforce', 'tool-call': 'enforce'`（对齐三生产组合根与 `hostInstanceId`）、拆解 `releaseWaiter(cause)` / `expireByIdleBudget()`（多组 `S03`/`S04` 场景的 `events`/`index`/`snapshot`/shadow 轨迹随之更新），并在二轮红队收口 `ExecutionKernel` 超时与 `closeSession` 共享单次 `session.stop()`（相对 R2 整改前 M6 中间基线，仅 `S04-idle-retry` `calls`/`cancellations` 由 2 次超时共 4 次 `stop` 降为 2 次 `stop`），重新固化后五模式（`off` / `shadow` / `sink-throw` / `ring-full` / `duplicate-signal`）业务哈希与 shadow 轨迹哈希逐字节一致、`schedules=0`。
- `scripts/smoke-worktree-lifecycle.mjs:159`、`scripts/smoke-worktree-ownership.mjs:160`（**M7 已按三步纪律有意识更新**）：旧版夹具为 `.agentdeck-merge-*` 仅写现场 `agentdeck-generation` 而无独立 `.metadata/` sidecar，并断言清扫允许凭现场标记自证删除；M7 二轮红队确认该路径构成 I16 归属自证漏洞，先在 `smoke-monitor-invariants.mjs` 补齐 `10d` 反自证回归与 `m7-r2-sweep-self-attests-merge` 变异红证，随后将 `smoke-worktree-lifecycle.mjs` 更新为先断言无 sidecar 合并目录保留报 `failed`、补独立 sidecar 后带租约回收，并给 `smoke-worktree-ownership.mjs` 保护夹具补齐独立 sidecar（保留原租约保护、裸 `reclaimWorktree` 拒收与释放后清扫全部断言）。
- `scripts/smoke-meeting-investigate.mjs:146`：直接消费 `waitForChildTasks` 及其返回契约（M2 兼容保留）。

处理方式分三步：shadow 阶段原测试原样全绿；交权阶段保留旧策略兼容场景并增加新策略期望；正式切换后有意识地更新已被产品决策废止的旧断言，并保留变异红证。

### 14.5 现有冒烟覆盖情况（M0 初版 → M7 全量清零）

完整表格（逐条带文件行号与断言原文）在 `docs/plan/monitor-m0/invariant-coverage.md`。口径：**运行路径层**指会驱动真实 runner / 后端 / 适配器 / 存储 / Git 的断言；**内核层**指 `smoke-monitor-invariants.mjs` 的假时钟断言。两层分开算，不能互相顶替。

| 口径 | 编号 |
|---|---|
| 运行路径层直接覆盖（基线 `53c48c9` 8 条 → **M7 后 16/16 全量直接覆盖**） | I01、I02、I03、I04、I05、I06、I07、I08、I09、I10、I11、I12、I13、I14、I15、I16 |
| 运行路径层部分覆盖（基线 6 条 → **M7 已全部清零**） | 基线 I03、I06、I10、I11、I14、I16 → M3 补齐 I10、M4 补齐 I06、M6 补齐 I03（回合层）/I11/I14、**M7 补齐 I16（含资源层 I03/I04/I05）**，零剩余 |
| 运行路径层完全未覆盖（基线 2 条 → **M3 已全部清零**） | 基线 I05、I15 → M3 已全部补齐运行路径层直接覆盖与源码变异红证（M6/M7 进一步闭环回合层与建工作树资源层 I05） |
| M0 新增补到的部分 | I10：`smoke-zcode-inturn-bg-wait.mjs:91`、`:92` 在原回合仍阻塞时检查「后台任务已启动」落盘与台账登记 |
| M3 新增补到的部分（运行路径层） | I05（`smoke-monitor-invariants.mjs` `m3-i05`：真实 `TaskRunner` 看门狗不续命/委派不嗅探/高频心跳节流）、I10（`m3-i10` + `m3-redteam-counterexamples` + `smoke-ui-background-wait.mjs`：回合内登记即观察、等待横幅三相投影与禁提前跳过、真实 Claude 适配器观测信号）、I15（`m3-i15` + `m3-redteam-counterexamples`：Electron `reconcileStartupTasks` 与 Sidecar `takeoverRuns` 重启孤儿未知态对账、崩溃补写审计、锁内零探活、ZCode 文件尾线索分离、人工确认 CAS 与跨运行守卫） |
| M4 新增补到的部分（运行路径层） | **I06 / I07 / §8 / §9 / §16 / §19.2**（`smoke-monitor-invariants.mjs` 8 组 M4 端到端回归 + 31 项源码变异红证，`smoke-zcode-background.mjs`，`smoke-backends-background.mjs`，`smoke-ui-background-wait.mjs`）：真实 `TaskRunner` + ZCode/Claude/AGY 静默仅标 `quiet/stalled`、零 `cancelBackgroundTask`、三适配器触顶与降级均不树杀真实后台子进程（ZCode 跳 `closeSession` 含批提交失败与委派回灌+读写 EIO 联合路径；Claude/AGY 走 `runner.detach()` 保孙进程存活）、含 `429` 标签零自动重试、在途 `setMode` 降级与同步 `dispose`/`totalMs=0` 同步 `capped`（含严格一次性 `onSettled` 与同 `runId` 同步重入）零死句柄释放运行槽、真实 `off` vs `shadow`（+三故障）全字段事件与等待快照零差分、`MonitorEnd`/`onCapped`/持久化 `kind:'monitor'` 共享同一份 `read()` 冻结快照（含 TTL 跨界竞态与验身 EIO 失效保守投影）与严格 `running` 枚举（`queued` 不算 `running`）、单任务 `livenessAt` 与 `runningVerifiedAt` 隔离、`ZcodeConnection` 超时与 `AbortSignal` 零 `pending` 泄漏、ZCode/Claude 幂等排水交权（含重复空列表）与单调+暂停冻结+墙钟跳变免疫的剩余总预算重挂、以及 `capped` → 重启 → I15 孤儿对账 → `dismiss-orphaned` 全链路 |
| M5 新增补到的部分（运行路径层） | **I07 / I08 / I12 / I13 / I14 / §5.5 / §11.2 / §11.4 / §17.2**（`smoke-monitor-invariants.mjs` 8 组 M5 端到端与红队闭环回归 + 36 项源码变异红证，联动 `smoke:auto-merge`/`smoke:consult`/`smoke:inner-council`/`smoke:meeting-*`/`smoke:delegate*`/`smoke:mcp-delegation`）：咨询/脑内会议/办公室均突破旧 10 分钟硬截止改走统一等待出口、触顶零取消零假成功且真实单槽 `TaskRunner` 挂起与槽位仅释放一次、双出口在途降级零事件泄漏；会议单一终结者/删除防复活/退避取消/失活不越权取消与 R2 写库门禁；咨询确认期失活释放、在途续聊受理拒接、严格 `parentRunId` 取消隔离；办公室退避不重引导、触顶按锁存 `observedRunId` 守卫与首读 EIO 清理；零新增字段收紧 `delegateDeliveredAt`（迁移清在途戳、恢复清单按状态取正文、账本终局核验、发前延迟构建与 MCP 读/审同版、真实 Git 仓库即时合入排队换代与循环收尾换代双层阻断） |
| M6 新增补到的部分（运行路径层） | **I03 / I05 / I09 / I11 / I13 / I14 / §11.2 / §13 M6 / §15**（`smoke-monitor-invariants.mjs` 11 组 M6 端到端与红队闭环回归 + 45 项源码变异红证，联动 `smoke:opencode-server`/`smoke:long-running-timeout`/`smoke:zcode-inturn-bg-wait`/`smoke:zcode-protocol`/`smoke:zcode-background`/`smoke:backends-background`/`smoke:runner`/`smoke:lifecycle`/`smoke:sidecar`/`smoke:stage6`）：`releaseWaiter(cause)` 与 `expireByIdleBudget()` 拆解（取消 `user-stop` / 立即发送 `superseded` / 关机 `shutdown` / 终止 `disposed` 零 `onFire` 零虚假超时，同截止逾期取消不覆写成超时）；托管回合真单裁决者与单次 `session.stop()`（零 `adapter:*` 第二 owner，ZCode/CLI/OpenCode 代理直连唯一宿主看门狗，超时与 `closeSession` 共享单次 `stop()` Promise，独立直跑保留本地兜底）；平台心跳、ZCode `process/resourceSample`/`server-*`/标题噪音/空 `state.updated` 与 OpenCode 无 `sessionID` `server.heartbeat` 绝不续命也不发 `raw`，持续进展受 `totalMs` 绝对上限约束（多原因 `pauseWatchdog` 冻结、`resumeWatchdog` 顺延）；I11 `usage` 先于 `final` 与终态四步顺序（`turn-events` + 真实 ZCode）；在途非关机降级（含全降、仅降 `turn` 分种单降后回调静默兜底与 `shadow` 观察者隔离、`bg-wait` 双降交 `background-task` `runner.detach()` 优先收口不杀后台子进程、总结轮降级清理 `router.openTurn` 与退役连接，以及关机保 S03 基线）、零预算防 `stop→send`、关机排水期拒接新追问、Claude 排水窗后主 `assistant` 对称恢复看门狗与空 `task_id` 畸形帧防护、`BackgroundTaskObserver` 暂停对称性与显式交接探针、OpenCode 在途 `/abort` 串行收口+本地代次守卫与 3× 工具宽限/回落零棘轮、ZCode 独立 `startCallbackTurn` 静默判停与迟到不双发、I14 运行路径同毫秒四排列、以及 `shadow`/`off` 零调度零正式事件 |
| M7 新增补到的部分（运行路径层） | **I16（兼资源层 I03 / I04 / I05 / 单裁决者 / 组合根全量审计）**（`smoke-monitor-invariants.mjs` 14 组 M7 端到端与六轮红队闭环回归 + 62 项真实源码变异红证，联动 `smoke:worktrees` / `smoke:worktree-sessions` / `smoke:auto-merge` / `smoke:delegate` / `smoke:delegate-mutation`）：纯策略 `worktreeBuildStrategy`（记录级 `progressWatermarks` 260 并发活跃零淘汰）+ `worktreeBuildApplicableBudgets`、暂停轮询零泄漏；四阶段可见状态经 `kind:'monitor'` 落盘；全三模式 `disposed` 入口零 Git spawn 硬拒绝、同 tick 降级往返永久撤权、落盘前同步复核 `isCallerActive`（含探针抛异常 fail-closed 撤权）与全路径异步撤权禁交接；真实 Git 仓库同基线/同树并发建枝不误删且失败切换保留热树未提交哨兵、复用池内存凭据与 `retainUnverifiablePoolEntry` 落盘前重读防原地/switch 期间换代覆写 G2、TTL 逐出与手动排空完整池身份及 detached 守卫、`evict` 归属拒收即停、统一 `ChildSpawner.reclaimHandoverWorktree`（含 `closeSpawnedChild` 绑定失败与绑定后失活 holding 撤销及 `handoverAudits` 入口即摘除）按可信 `expectedBranchTipSha` 原子条件删枝（缺 SHA 禁删枝）、基线回放首写前锁定独立出生凭据 `expectedWorktree`（绝不向同 SHA 异分支 Y 写入）+ `runChildApplyGit` 每次锁重试与陈锁清理前复验出生身份 + CAS `update-ref` / `read-tree --reset -u` 与末次身份+`HEAD === replaySha` 交接闸门防并发推进覆盖 B（含干净工作区）且 `scenePreserved` 高于取消优先级、每次尝试前重验 `isBranchCheckedOut` 的原子 `update-ref -d`、死亡复用池清扫不删重建分支、旧 `removed` 审计侧车不删重建枝且 `inspectWorktrees` 残留注册口径统一、无 sidecar merge 优先拒收（阻断现场自证/超龄 `initializing`/空目录例外）、合并冲突 `merge --abort` / detached `update-ref` / `removeWorktreeDir` 全重试链 `beforeAttempt` 代际复验与 legacy 缺 `generationId` 拒写、`child.on('error')` 与归池三态停写屏障、`ChildSpawner` 与 `runner.ts` 追问失败阶段 4 关联审计（换主 `changed`/`ended` 零泄漏）、`completeBackgroundWait` 参数矩阵与缺快照拒收；三组合根全部 6 类运行期策略均为 `enforce` |
| 内核层已覆盖（`smoke-monitor-invariants.mjs`） | I01–I08、I12、I14；复核后另补同一毫秒排列、指纹重放、证据门禁、采样 dead 之后的真实终态 |
| 内核层无对应断言（均已在运行路径层 100% 闭环） | I09、I11、I13、I15、I16（已全部在运行路径层直接覆盖，零剩余缺口） |

需要留意的三点：

- **旧心跳续命断言（M6 已按三步纪律全部收口）**：`smoke-runner.mjs:312`、`smoke-zcode-background.mjs:342`、`smoke-zcode-inturn-bg-wait.mjs` R1/R1b/R2 与 `smoke-lifecycle.mjs:272` 已在先补齐 45 项 M6 源码变异红证后按 §14.4 有意识更新或兼容核验。
- **静默到期按成功收尾（M4 已按三步纪律全部收口）**：三处旧断言（§14.4）已于 M4 先补 31 项变异红证后完成有意识更新。
- **全 16 条不变量已全部实现运行路径直接覆盖并完成 M0–M7 全链收官**：I05/I10/I15（M3）、I06（M4）、I03/I11/I14（M6）与唯一余项 I16（M7，含六轮红队与 Astra大人 R1–R3 终审闭环 14 组回归 + 62 项副作用变异红证）均已在运行路径层直接覆盖并通过全套 29 道离线验证门。

口径说明：初版把 M0 新增的 `smoke-zcode-inturn-bg-wait.mjs` 也算进了「直接覆盖」，I10 因此被记成直接；审码判官以 `53c48c9` 为基线复核后，I10 在基线上是部分覆盖（基线只钉住进入回调等待态之后的快照），上表按基线口径列出，M0 新增的部分单列。I16 同理：取消侧有直测，缺的是零进度周期可见。

§14.4 的五处行号经两次独立核实（大D老师、审码判官）全部未漂移。两点补充：`smoke-backends-background.mjs:642` 的布尔条件只锁「恰好一次 `ok=true` 且保留已有回复」，断言文案提到的清理进程并没有被条件检查；`smoke-meeting-investigate.mjs:146` 是直接消费导出而不是断言，返回契约从 `:171` 起验证。

---

## 15. 施工前必读

| 优先级 | 位置 | 必须弄懂的内容 |
|---|---|---|
| P0 | `execution/execution-kernel.ts:452` | 看门狗不只负责超时，还负责换代、解除等待、停止执行 |
| P0 | `execution/turn-events.ts:117` | 归属门禁、事件提交、心跳续命、终态投递 |
| P0 | `execution/session-turn-router.ts` | 回合身份、迟到事件、旧版隔离 |
| P0 | `runner.ts:4573` | 取消先排空、再条件提交、再清扫的顺序 |
| P0 | `backends/zcode.ts:606`、`:966`、`:1241` | 静默自动清理与回调等待状态机；后台任务登记与迟到回调；新旧回合串行化 |
| P1 | `runner.ts:3646`、`:4247` | 恢复清单与送达确认；立即发送与队列回滚 |
| P1 | `execution/child-wait.ts` | 已统一的等待契约与出口优先级 |
| P1 | `persistence.ts:89`、`store.ts:34`、`event-log.ts:47` | 宿主进程身份三态探测；持久化白名单；事件迁移与幂等 |
| P1 | `git.ts:178` | 资源层超时、进程树清理、进度延期 |

必须保留的执行不变量：用量事件必须在对回合收尾之前发出；终态四步顺序（已接受事件持久提交 → 关闭回合路由 → 向调用方投递终态 → 完成等待者）不能被破坏；stop 后「先注册等待者再发停止请求」的次序不能动。

---

## 16. 未决项与风险

三个最危险的风险，按优先级：

1. **把局部存活提升为全局存活。** 宿主、会话、回合、工具、后台任务的证据混用，系统会在误杀和永久挂死之间来回摆动。
2. **把解阻操作误认为超时裁决。** 取消本身会调用看门狗的 `expire()`（§11.2）。
3. **监测器产生的事件反过来给监测对象续命。** 在现有事件管道下最容易引入，也最难从表面发现。

原待实测或复现才能定论的三件事，M0 已查清（结论与证据见 §19）：

- 静默后台任务的状态推送频率、查询接口：**已实测**。静默期零推送；同实例有查询，跨实例没有。M4 据此定预算（§19.2）。
- 「回合内干等被判死」的真实触发链：**已复现**。是 v0.40.0 的硬上限先判死，不是发送引发中断，也与工具身份字段错位无关（§19.1）。
- 验证门子命令退出 127 的来源：**未查明**，线索已尽，改进清单见 §19.3。

---

## 17. 已拍板（2026-12-16）

1. **工具身份字段错位作为独立缺陷提前修。** 已修并单独提交：`execution-kernel.ts` 的 `observeWatchdogTool` 同时识别 `toolId` 与 `toolCallId`；回归挂在 `smoke:long-running-timeout`（此前没有脚本入口，现登记为 `smoke:long-running-timeout` 并进 `smoke:all`）。M6 不再包含这一项。
2. **送达确认不新增字段**，只收紧现有 `delegateDeliveredAt` 的使用规则：永远只给确实送出终局结果的子单运行盖章。随 M5 落地。
3. **M3 的界面范围**：只在时间线里显示等待记录，并复用现有后台等待栏，不做新面板。时间线展示方式仍按项目规则先出 HTML 原型。
4. **首批只做 M0、M1。** 五项验收门通过后再逐段放行。
5. **施工方式**：交接给新会话，按本稿从 M0 开始。

### 17.1 「回合内干等被判死」的触发链（M0 已查清，结论见 §19.1）

> 以下第一段是施工前基于**当前源码**做的推测，M0 已证明它不是这次事故的原因，保留作对照。

任务运行中在输入框直接发送，走的是 `TaskComposer` 的 `sendNow`：先中断当前回合再立即续聊。中断经由 `sendFollowUpNow` → `cancel()` → `sweepTaskExecutionState(..., { watchdog: 'expire' })`，而 `expire()` 给旧回合的结果就是「回合超时（N 分钟无进展，已停止本回合）」。

**修正（2026-12-16）**：这条链路在源码里真实存在，复现脚本也跑得出来，但它会留下「⚡ 已中断当前回合，立即发送新追问」的持久化留痕，而事故现场没有。事发时线上是 v0.40.0，zcode 适配器有一条「`send` 后 30 分钟、不续命」的硬上限；出事的回灌回合 20:17:49.72 发出，20:47:49.7 到期，用户的「继续」20:51:07 才到，是发给一个已经失败的任务的普通续聊。当初「没有任何一条时钟能在用户发消息之前到期」是按当前源码得出的，对当时的版本不成立。证据链见 §19.1。

无论结论如何，§11.2 的拆分（`releaseWaiter(cause)` 与 `expireByIdleBudget()`）都要做：复现确认取消借道 `expire()` 时 `onFire` 同样会被调用，这个回调不能当作「真超时」的证据。

另：修复字段错位后，单次工具调用的宽限不受影响（匿名计数对成对事件同样生效）；错位实际影响的是重复 started、乱序、缺 result 时宽限退不掉或提前丢失。

---

## 18. 每阶段都要过的验证门

`npm run typecheck`、`npm run build`、`npm run smoke:stage6`；改到编排、委派、sidecar、worktree 时加跑对应专项；改到提示词拼装点时跑 `smoke:prompts`；改到界面样式时跑 `check:design -- --check-baseline`；改到跨进程边界时跑 `check:architecture`；M1 起新增 `smoke:monitor-invariants`。
新增被冒烟直连消费的导出，都要在 `docs/graph/INVENTORY.md` 附录 A 登记。

M0 / M1 新增的专项门：`npm run smoke:monitor-invariants`（已进 `smoke:all`）、`npm run smoke:monitor-baseline`（off；加 `--mode shadow` 跑差分，再加 `--faults sink-throw|ring-full|duplicate-signal` 跑故障注入）、`npm run smoke:zcode-inturn-bg-wait`（依赖 git 历史里的 `3d57ff5`；旧版源码经 git 临时索引检出到临时目录，不依赖系统 tar；stdout 因 R0 采样与 `session/stop` 的先后竞态不能逐字节复现，断言不看先后）。`npm run probe:zcode-background` 是真机协议探测，需本机 ZCode 已登录，不是门。跑 `smoke:prompts`（以及包含它的 `smoke:stage6`）前设 `ELECTRON_OVERRIDE_DIST_PATH` 指向只含空 `electron.exe` 的目录。

---

## 19. M0 查清结论（2026-12-16）

三份原始报告在 `docs/plan/monitor-m0/`：`inturn-bg-wait-repro.md`、`zcode-protocol-probe.md`、`invariant-coverage.md`。

### 19.1 「回合内干等被判死」：平台先判死

**结论**：是平台先判死，不是发送引发中断。凶手是 v0.40.0 zcode 适配器的硬上限（`turnSettleCapMs`，`send` 之后 30 分钟、不因线级消息续命）。内核的 10 分钟空转看门狗没有参与，工具身份字段错位也与此无关。

现场证据（`t_mxogs5ca_f553974ff451/events.jsonl`，本地时间）：

| 时刻 | 事实 |
|---|---|
| 20:17:49.711 | 「调查结果已回灌，等待继续」，12 毫秒后 `session:running`——回灌回合在此 `send` |
| 20:46:28.850 | 「后台任务已启动」——台账登记 |
| 20:47:03.086 | `TaskOutput(block=true, timeout=600000)` started，此后该回合再无事件 |
| **20:47:49.7** | v0.40.0 硬上限到期：`send` + 30 分钟，不续命 |
| 20:51:07.781 | 用户「继续」落盘，**之前没有「⚡ 已中断当前回合」留痕** |
| 20:51:08.680 | `starting app-server`——普通续聊重启进程并 resume |
| 之后 | 旧回合在时间线上没有任何终态 / 错误事件；首批后台任务再无「已完成」通知 |

判别依据：内核看门狗最早 20:57:03 才到期（工具在途时宽限到 30 分钟）；立即发送路径在同一天 03:53 的一次真实操作里留下了中断留痕，而这次没有，说明「继续」是发给已失败任务的普通 followUp；同版本在 18:14 的另一次硬上限事故签名完全一致（无终态事件 → 用户消息 → `starting app-server`）。

复现（`npm run smoke:zcode-inturn-bg-wait`，六场景特征矩阵见报告）：

| 场景 | 旧回合终态 | 中断留痕 | 任务 error |
|---|---|---|---|
| R0 真实 v0.40.0 适配器 + 采样持续 | 无 | 无 | `等待回合结束超时（…）` |
| R1 当前代码、完全无帧 | 无 | 无 | `等待回合结束超时（… 无事件）` |
| R1b 当前代码 + 60 秒采样 | 正常收尾 | 无 | 无 |
| R2 立即发送 | 无 | **有 ⚡** | 取消瞬间为 ⚡ 原文 |
| R3 主动停止 | 无 | 无 | 无 |
| R4 内核空转看门狗 | 无 | 无 | `回合超时（… 分钟无进展，已停止本回合）` |

只有 R0 与现场吻合。

**当前代码在同样输入下**：任何线级消息都会同时续命适配器上限与内核看门狗，而真实 app-server 即使任务静默也每 60 秒推一条采样（§19.2）。所以只要 app-server 还在线，v0.41.0 之后同样的输入不会再被这两条时钟判死；若从最后一帧起完全无帧且 `TaskOutput` 一直在途，两者都在约 30 分钟后到期。

仍然成立的问题：回合被判死不落时间线；旧后台任务成孤儿、完成通知被静默丢弃；取消借道 `expire()` 时 `onFire` 同样被调用。

### 19.2 ZCode 协议：静默期零推送；同实例可查，跨实例不可查

方法与原始数据见 `zcode-protocol-probe.md`（静态枚举带字节偏移；720 秒真实 app-server 实测；第二实例 resume）。ZCode 3.19.1.10833，`zcode.cjs` 15,841,953 字节。

- **静默后台任务不周期性推送 `running`。** 720 秒 `sleep` 全程只有 3 次 `session.updated`：起跑同秒双推 `running`，721 秒后一次 `completed`。静默期该任务推送数为 0；线路上只有每 60 秒一条 `process/resourceSample`（进程 CPU/RSS，不含任务字段）。推送是纯事件驱动，没有周期采样器。
- **同实例有查询**：`v4/conversation/backgroundBashOutput { sessionId, workId }` 返回 `{ kind: "output", status, output, truncated, outputPath }`，实现是进程内 Map 加读输出文件尾。清单类方法全部 `-32601`。
- **跨实例没有**：第二实例 resume 同一会话不回放在跑任务，对同一任务查询返回 `{ kind: "unavailable" }`。

对后续阶段的约束：

- M4：静默是常态，`quiet / stalled` 只能靠主动查询区分，不能靠推送指纹；同实例查询属新增协议请求，只能由 enforce 模式的采样器发起；总上限到期时若查到仍在 `running`，结论写「仍在运行、被预算截断」，不取消任务。
- §12：重启后协议层无法对账，只能标 `orphaned / unknown`。
- 未实测：`lost` 状态的产生条件；子代理与工作流族的推送节奏；第二实例能否收到终态推送。

### 19.3 验证门退出 127：未查明

已确认的事实（2026-12-15 20:46 那批验证门）：

- `smoke_stage6.log` 共 134 行，最后一行是 `SMOKE PERSISTENCE: all checks passed`；下一条 `npm run smoke:run-ownership` 连 npm 横幅都没打出来。
- 外层 `timeout 1500 bash -c "npm run smoke:stage6"` 返回 127，耗时 71 秒；同一命令在 20:51 的重跑里 226 秒通过。
- Windows 的 Application / System / Resource-Exhaustion 日志在 20:46–20:49 没有任何记录。
- npm 调试日志只剩最近 11 份，全是次日凌晨的，事发那份已被轮掉。
- 那批验证门所在的 ZCode 后台任务 `exec_b2bbfede` 输出文件为 0 字节、mtime 停在 20:46:28，且始终没有完成通知——app-server 在 20:51 被重启后它成了孤儿。
- 链上这几个冒烟脚本里没有任何显式的 127、`process.exit` 或 `taskkill`。

推断与边界：127 可能来自链上某个 node / npm / cmd 进程的静默退出，也可能是壳层；现有证据不足以区分，也无法排除一次性环境因素。

以后能留下线索的改进点：

1. 跑门的脚本在每条命令结束后立即记录退出码、起止时间与 PID，非零退出单独落一份 stderr 与 `set -x` 轨迹。当时只取了 `$?` 和日志最后一行。
2. 开发机把 npm 调试日志保留数调高（默认 `logs-max=10`）。
3. AgentDeck 的工具事件里 `args` 被 `compactArgs` 截断，后台命令的完整入参（是否后台、沙箱选项）事后无法核对，至少完整保留这些开关。
4. 验证门入口改成结构化执行：逐门记录 exit code、signal、耗时、日志路径，不再靠 shell 链 `&&` 加 `tail -1` 汇总。
5. 后台任务台账落盘（M3）时一并记录输出文件路径与归属，app-server 重启后不再成无人认领的孤儿。
6. 任何结束等待的裁决都写结构化事件（M3），回合被判死不再不落时间线。
