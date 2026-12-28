# 架构收敛施工计划

> 依据：[ARCHITECTURE-AUDIT-2026-12.md](../archive/reports/ARCHITECTURE-AUDIT-2026-12.md)。施工按符号名定位，不按行号。

## 原则

- 先统一规则，再搬代码；每批可单独回滚，对外行为不变，修缺陷除外。
- 状态只有一个负责模块。不把整个 runner 传给 helper，也不新建万能服务。
- 每批先有失败用例或等价对照，再改实现。变异测试的定位点随代码一起迁移。
- `check:architecture` 的结构基线只许缩小。

## 阶段

| 阶段 | 内容 | 状态 |
|---|---|---|
| 1 | 缺陷修复与唯一来源：`task-lifecycle.ts`（级联、重新排队）、`protocol-tags.ts`、`backend-capabilities.ts`、原子写与写锁合并、结构防回涨检查、反馈 smoke 接入 | 已实现 |
| 2 | 低耦合拆分：协作类型移到 `collab-types.ts`；咨询、脑内会议、借调共用 `collab-record-store.ts`；MCP 每个工具一个处理函数；委派标记解析与报告组装移到 `delegate/` | 已实现 |
| 3 | 流程收口：删除后清理 `task-cleanup.ts`，会议任务删除 `meeting-task-delete.ts`；工作树归还与回收审计 `worktree-return.ts`（归属判断用 `WorktreeCleanupResult.code`）；审核裁决 `child-review.ts`，正文匹配在 `delegate/review.ts`；工作树清扫 `worktree-maintenance.ts` | 已实现 |
| 4 | 运行级和任务级状态收进 `runner/scopes.ts` 的 `RunScope` / `TaskScope`，由 `endRun` 与 `forget` 统一释放；派单恢复移到 `runner/dispatch-recovery.ts` 等，写入范围预约移到 `runner/write-scope-reservations.ts` | 已实现 |
| 5 | `run`、`followUpInternal`、`startIsolatedTurn` 共用认领后准备、后端启动、会话绑定和失败收尾；跨度盖戳移到 `runner/request-span.ts`；两个宿主共用 `host-assembly.ts` | 已实现 |
| 6 | `git-ui` 运行时环已消除（`safe-path.ts`、`delivery-apply.ts`）；`git/exec.ts` 与 `git-ui/exec.ts` 共用零件移到 `git/process.ts`，两个入口各自保留 | 已实现 |
| L | 大文件职责拆分，见下节；与 2–6 穿插进行 | 已实现 |

## 大文件职责拆分（阶段 L）

约定：`X.ts` 保留为门面，只做转出口；实现放进同名目录 `X/`，按职责分文件。调用方和测试的导入路径不变。模块级可变状态只归一个文件所有。`X/` 内部不得反向导入门面。

纯搬迁用 `node scripts/check-split.mjs <文件>` 核对导出、声明和注释。变异测试经 `scripts/lib/source-mutation.mjs` 在 `X.ts` 与 `X/` 内定位，搬迁不需要改测试。

| 类型 | 文件 | 做法 |
|---|---|---|
| 一文件多职责，可直接搬 | `git.ts`、`shared/dispatch-identity.ts`、`shared/git-ui.ts`、`subscriptions.ts`、`SubscriptionPanel.tsx`、`GitCredentialDialog.tsx` | 已完成，纯搬迁 |
| 单个函数过大，边界清楚 | `mcp-delegation-server.ts` | 已完成 |
| 状态互相牵连 | `runner.ts`、`delegate.ts`、`meeting-controller.ts`、`index.ts` | 已完成。`runner.ts` 保留类本体、装配和会话、取消等编排；`index.ts` 保留窗口、托盘与 `initMain` 主干，两者状态互写太密，不再细拆 |
| 巨型组件 | `TaskDetail.tsx`、`AgentsView.tsx`、`BoardView.tsx`、`GitWorkbenchView.tsx` | 已完成，数据逻辑抽成 hook，视图按区域拆分 |
| 适配器闭包 | `zcode.ts`、`claude.ts`、`agy.ts`、`pi.ts` | 已完成，回合状态收成对象，每个对象归一个文件；四者协议不同，不抽公共层 |
| 行数多但职责单一 | `store.ts`、`issue-store.ts`、`execution-kernel.ts`、`background-task-store.ts` | 不拆，只防继续变大 |

## 已定规则

- 「移回排队」与「重新运行」都从头重跑，区别只是前者停放等待启动。自动重试续会话、办公室会话重新引导是另外两种语义，不合并。
- 删除任务包含全部后代；任何后代在运行就整笔拒绝。
- 删除入口各自把关准入条件，删除后的清理只走 `task-cleanup.ts`。家族归属要在删除前解析。
- 判断工作树归属只看回收结果的 `code`，不匹配 `reason` 文案。
- 子单审核只经 `decideChildReview`，两条通道规则相同。
- 以任务或运行为键的新状态加成 `RunScope` / `TaskScope` 的字段，不在 runner 上另开 Map。运行级由 `endRun` 按 runId 释放，任务级由 `forget` 释放；执行态仍归内核 `sweepTaskExecutionState`。
- 换会话只清随会话作废的状态，不动运行级和任务级状态。
- 恢复票据、污点、换需求前的旧派单跨运行保留；失败时先签发下一跳票据，再清本次收编结果。
- 认领后的准备只走 `openClaimedRun`，全程同步；启动失败走 `failLaunch`，回合失败走 `failTurn`。后台等待触顶时保留会话的判断只在 `releaseFailedSession`。
- 启动后端只走 `launchSession`，会话安装只走 `bindSession`。
- 首跑与续聊的有意差异：首跑重新采样协议快照、可自动重试、消费重试来源；续聊沿用快照、不自动重试、封口调查监测，用户续聊会关旧跨度开新跨度。
- 首跑收尾先排空事件再 `endRun`，`failTask` 落终态后再释放一次：收尾期间在途的派单会重新登记运行级状态。
- sidecar 不接的 `attach*` 必须写进 `SIDECAR_UNSUPPORTED_WIRING`；新增接线点时两个宿主都要表态。
- 起 git 子进程前的环境清理只用 `git/process.ts` 的 `repoProbeEnv` / `readOnlyGitEnv` / `dropEnvKeys`，不另写变量清单。`runGit` 与 `runGitStream` 的有意差异（POSIX 树杀、撞锁判断、配置与身份变量）写在该文件开头，由 `smoke-git-process` 核对。
- `runner/` 下的模块只收自己用到的端口，不传 `TaskRunner`；唯一例外是委派会话既有的 `runner` 字段。`attach*` 注入的服务在调用时读取。
- 首跑在 `runner/first-run/`，续聊在 `runner/follow-up/`，回合收尾在 `runner/turn-completion/`，MCP 绑定在 `runner/mcp-binding/`，调查、咨询、会议、借调在 `runner/collab/`。
- 协作回灌失败要带上 `endReason` 抛出，否则后台等待触顶时会误关会话。
- 后端能力只在 `backend-capabilities.ts` 登记，由 smoke 与真实适配器核对。

## 每批验收

`npm run smoke:changed`，加上改动触及的专项。阶段合入前跑 `npm run build` 与 `npm run smoke:stage6`；碰到 runner、委派、工作树时补跑 `smoke:monitor-invariants` 与 `smoke:delegate-mutation`。
