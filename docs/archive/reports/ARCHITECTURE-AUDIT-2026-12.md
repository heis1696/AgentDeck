# AgentDeck 架构审查合并档案（2026-12-27）

> 📦 **档案**：三轮只读审查的合并记录，按写作时点封存。
> **写于** 2026-12-27，基线 `05238bd`（v0.58.0）｜ **状态**：所列问题均未修复，待排期 ｜ **现状看** `docs/ARCHITECTURE.md` 与源码
> 行号以基线提交为准，施工时按符号名定位。

## 0. 范围与证据等级

| 轮次 | 主题 |
|---|---|
| 一 | 代码结构与架构性重构建议 |
| 二 | 耦合、职责重复、静态与分散管理 |
| 三 | 重复工作、流程未统一 |

- **已复现**：在系统临时目录打包真实源码并执行，未触碰用户数据。
- **源码确认**：读到了直接证据，但没有运行触发。
- **推断**：由代码路径推出，动手前需先补复现。

三轮均未跑 smoke 或 build，未修改 `src/`。

## 1. 待修问题清单

| 编号 | 问题 | 位置 | 证据 |
|---|---|---|---|
| A1 | 删除任务只处理直接子单，孙单残留；孙单运行中也会放行 | `src/main/ipc/tasks.ts` `tasks:delete` | 已复现 |
| A2 | 看板移回排队不清 `sessionId` / `attempt`，与「重新运行」不一致 | `src/main/ipc/tasks.ts` `tasks:move` / `tasks:retry` | 字段差异已复现；后果为推断 |
| A3 | 队员与 API 预设直接覆盖写，写坏后静默回退默认值或空列表 | `src/main/agents.ts:263`、`src/main/presets.ts:66` | 源码确认 |
| A4 | 协议标签清洗正则 4 份，`agent-exchange.ts:9` 漏 `investigate` | 另见 `agent-forge.ts:49`、`thinking-triage.ts:39`、`shared/team-evolution.ts:104` | 源码确认 |

### A1 复现

构造 领队 → 子单 → 孙单 三层，对领队调用真实的 `tasks:delete` 处理器：

| 孙单状态 | 返回 | 删除后剩余 |
|---|---|---|
| done | `{ ok: true }` | 孙单，父单已不存在 |
| running | `{ ok: true }` | 孙单，仍为 running |

运行中检查与删除集合都只取 `parentTaskId === taskId`。保留期清扫和会议删除走 `TaskService.deleteTerminalCascade`，会递归展开。委派允许 3 层（`delegate.ts` `MAX_DEPTH`），所以三层任务树是正常形态。子单已结束而孙单仍在运行的情况较少见。

修法：复用 `TaskService.taskCascade` 取集合。注意 `deleteTerminalCascade` 要求全部终态，而 `tasks:delete` 目前允许删除排队中的任务，不能直接替换。

### A2 说明

对同一个 `failed`、`sessionId=S1`、`attempt=2` 的任务：

| 入口 | sessionId | attempt | parked |
|---|---|---|---|
| `tasks:retry` | 清空 | 清空 | 不变 |
| `tasks:move` → queued | 保留 S1 | 保留 2 | true |

推断的后果：移回排队再启动时，`runner.run` 会恢复旧会话；若 `attempt >= 1` 且已有输出，发送的是「自动重试续跑」指令，而不是完整任务内容。需要先确认产品意图：移回排队是「重来」还是「接着跑」。

## 2. 第一轮：结构

分层方向正确：renderer / main / shared 无越界 import，后端适配器可插拔。

1. **`TaskRunner` 回涨。** 12-06 为 3071 行，12-17 为 7050 行，12-27 为 10135 行；215 个方法、76 个字段。`docs/plan/runner-decomposition.md` 批次 1–5 的模块都已存在，新功能仍加在门面里。
2. **启动与续聊重复。** `run` 647 行、`followUpInternal` 942 行，分别调用 90 和 113 种内部方法，71 种相同。
3. **MCP 逻辑成团。** `buildMcpRunBinding` 1105 行；`executeToolCall` 1410 行、26 个工具分支。
4. **双宿主装配不一致。** `index.ts` 向 runner 注入 17 项，`sidecar-runtime.ts` 注入 4 项，缺项默认为 `null`，编译期无提示。
5. **Git 两套执行底座。** `git.ts` 与 `git-ui/exec.ts` 各有进程启动、超时、树杀和锁重试；POSIX 下的树杀确认语义不同。`git-ui` 内 6 个文件构成运行时循环依赖。
6. **类型位置不当。** `AgentLike` 与 `*Call` 定义在 `delegate.ts`，是 18 文件类型环的重要原因；`shared/types.ts` 被 161 个文件引用。
7. **测试绑定内部实现。** 65 个脚本引用 runner，按名称匹配约 37 个私有成员被直接访问；部分变异测试按源码文本定位。
8. **渲染层与文档。** 样式约 3.4 万行，依赖导入顺序；`TaskDetail` 1820 行。`ARCHITECTURE.md` §3 未列 `execution/`、`git-ui/`。

## 3. 第二轮：耦合、重复、分散管理

1. **任务状态写入分散。** 按类型检查统计，17 个主进程文件直接调用 `TaskStore` 的 `update` / `updateIf` / `claimRun`，其中 runner 62 处。（对话中曾报「16 个文件、runner 57 处」，那是文本匹配结果，以此处为准。）
2. **`dsh` 特判散落。** runner 内 13 处，会议、咨询、脑内会议和前端也有。应改为后端能力字段。
3. **三套协作记录存储。** 咨询、脑内会议、借调的加载、保存、裁剪、重启恢复结构基本相同。
4. **复制的工具函数。** 工作区记忆与规则的 `withWriteLock` / `writeFileAtomic` 逐字相同，且缺少 `persistence.ts` 的落盘确认与 Windows 占用重试；`getExtraSubordinates` 在 runner 内有两份。
5. **后端能力名单多份。** 「支持会话 MCP」除适配器外，前端另有 3 份；目前内容一致。
6. **配置来源分散。** runner 选项由两个宿主手工罗列（24 项对 14 项）；28 个文件直接读取 `AGENTDECK_*`；283 个 IPC 处理器两端手写通道名，目前未发现不一致。
7. **静态状态。** 模块级 `let` 65 个，其中 `index.ts` 42 个；初始为空的模块级 Map/Set 49 个，多数是合理缓存。
8. **待确认。** Git 写锁分布在 `git.ts` 与 `git-ui/lock.ts`，只在单进程内有效；未证实存在竞态。

## 4. 第三轮：重复工作与流程未统一

### 4.1 同一件事有多套流程

| 流程 | 现有入口 | 差异 |
|---|---|---|
| 删除任务 | `tasks:delete`、保留期清扫、会议删除 | 级联范围不同（A1）；咨询/会议/借调记录、家族备注、报告副本、工作树的清理步骤各自手写 |
| 重新排队 | 重新运行、移回排队、自动重试、sidecar 重试、办公室会话重启 | 5 份字段补丁；清理的字段不同（A2） |
| 重启恢复 | 桌面端 `reconcileStartupTasks`、sidecar `takeoverRuns` | 死亡运行在桌面端标记失败或完成，在 sidecar 重新排队 |
| 审核子单 | MCP `submitReview`、正文 `<review>` | 正文路径没有 `review_started` 屏障和「已合入不可改判 fail」检查，也不写结构化动作事件；且在 `delegate.ts` 中自身有两份 |
| 工作树清扫 | 启动与定时维护（`index.ts`）、手动清理（`ipc/system.ts`） | 租约函数和清理状态回写各写一份 |
| 工作树归还 | `reclaimWorktree({ repool: true })` 共 9 处 | 归属参数、结果回写各自拼装；3 处用英文文案 `ownership changed` 判断所有权转移 |

补充：

- sidecar 重试没有清 `relayConclusion` / `backgroundWait` / `suspended`，但下一次启动认领时会清，影响限于排队期间的显示。
- 仓库内除 smoke 外，没有找到 sidecar 任务创建、启动、重试命令的生产调用方。
- 会议删除不清理咨询、脑内会议、借调记录。会议会话当前不开放这些能力，未证实有残留。

### 4.2 重复执行的工作

1. **Issue 投影重复。** `runner.pushTask` 已触发投影，`ipc/tasks.ts` 多数命令随后再调用一次全量 `projectTasks()`。`IssueStore.sync` 有指纹短路，属于冗余；未测量耗时。
2. **发版验证重复。** `smoke:stage6` 的 16 项中有 14 项也在 `smoke:all` 里，发版要求两套都跑。
3. **测试脚手架重复。** `sleep` 在 45 个、`wait` 在 33 个 smoke 脚本中各自定义，`scripts/lib` 没有公共测试工具。

### 4.3 验证覆盖的缺口

215 个 smoke 脚本中有 33 个不在 `smoke:all` 和 `smoke:stage6` 内。部分是需要真实 CLI 或桌面环境的脚本，属于合理排除。以下 4 个连 npm 命令都没有：

- `smoke-feedback-budget.mjs`
- `smoke-feedback-loop.mjs`
- `smoke-feedback-pipeline.mjs`
- `smoke-feedback-store.mjs`

### 4.4 已经统一、应当保留的部分

- 任务创建基本都收敛到 `TaskService`。
- 三条自动合入路径共用 `mergeChildToBase`。
- 手动启动共用 `prepareManualTaskStart`。
- `TaskStore` 会拒绝把建单未完成的任务重新变为排队，入口漏检时有兜底。

## 5. 合并后的实施顺序

1. **修 A1–A4**，每项先补失败用例。A2 需先确认产品意图。
2. **统一任务生命周期命令。** 建 `TaskLifecycleService`，提供 `delete` / `requeue` / `recover`，桌面 IPC、sidecar、保留期清扫、会议删除都调用它。重新排队用显式模式区分「重来」「接着跑」「自动重试」。
3. **统一工作树归还与审核。** 抽 `returnChildWorktree()`，用结构化原因码代替文案匹配；两条审核通道共用一个 `applyReviewDecision()`。
4. **合并低风险重复。** 文件写入、写锁、文本裁剪、清扫租约；去掉重复的 Issue 投影。
5. **建立唯一来源与防回涨检查。** 后端能力表、runner 选项、环境变量、IPC 通道检查、循环依赖与大文件基线；把 4 个反馈 smoke 接入套件。
6. **解类型环，再按 `RunScope` 拆 runner。**
7. **统一双宿主装配，最后合并 Git 底座。**

## 6. 不建议做的事

- 不按行数切文件，也不把整个 `runner` 传给 helper。
- 不一次性重写 runner 或 git，很多分支对应真实事故。
- 不把咨询、脑内会议、借调合成一个服务，只共用存储与通用工具。
- 不合并 `delegateRejections` 的内存与持久两层。
- 现阶段不引入依赖注入框架、全局状态库或 monorepo。

## 7. 待用户决定

1. 「移回排队」应当从头重跑，还是接着旧会话继续？
2. sidecar 要与桌面端功能对等，还是只保留精简能力？
