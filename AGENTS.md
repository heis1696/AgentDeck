# AGENTS.md

AgentDeck：本地任务看板——把任务派给本地 agent 执行（Electron + React；主进程热更链路零运行时 npm 依赖，五个 CLI 后端适配器可插拔）。

## 验证门（按阶段跑，不要每改一点就跑全套）

| 时机 | 跑什么 |
|---|---|
| 开发中、队员交付前 | `npm run smoke:changed`（按未提交改动选测，已含 typecheck / 架构 / 设计检查；已提交的改动加 `-- --base main`） |
| 合入/提交前，由领队或单兵在汇合后的工作区跑一次 | `npm run build` + `npm run smoke:stage6`（并行，已含 typecheck，不必再单独跑）+ 下述触及范围的专项 |
| 发版前 | 上一行 + `npm run smoke:all`（并行，约 45 分钟，已含 `smoke:monitor-invariants`） |

- 队员只跑 `smoke:changed` 和派单点名的专项，不重复跑 stage6；领队审核时看结果，不逐单重跑。
- `smoke:changed` 只选离改动最近的一层 smoke；枢纽文件（`runner.ts`、`store.ts` 等）会收敛，单项超过一分钟的只点名不跑；输出里点名的项合入前要补跑，需要全选时加 `-- --deep`。只看清单加 `-- --list`。
- 套件成员仍在 `package.json` 的 `&&` 串里维护：stage6 改 `smoke:stage6:serial`，全量改 `smoke:all:serial`（这两条也是串行兜底）。新 smoke 要写进 `smoke:all:serial`，否则 `smoke:changed` 只提示、不自动跑。
- 输出「不稳定」表示并发下失败、单独重跑通过：先看首次日志（`out/smoke-logs/*.pool.log`）查原因，不要当作没发生。

以下专项在合入前跑一次即可。改到编排、委派、sidecar、worktree 时加跑对应专项：`npm run smoke`、`npm run smoke:lifecycle`、`npm run smoke:sidecar`、`npm run smoke:worktrees`；改到 `src/main/prompts/` 或拼装/解析提示词的调用点时跑 `npm run smoke:prompts`（约定见 `docs/PROMPTS.md`）；smoke 全量串见 `npm run smoke:all`。

改到 renderer 令牌/样式（`tokens.css`、`polish/`、组件内联样式）时加跑 `npm run check:design -- --check-baseline`；改到跨进程 import 边界（renderer/main/preload/shared）时加跑 `npm run check:architecture`（全量，2026-10-03 已还清至零、无基线）。design 检查只拦基线外新增（台账在 `scripts/baselines/design-tokens.baseline.json`，规则见 `docs/ARCHITECTURE.md` §14）；**修掉一条存量就从台账删一条**，基线是要还清的过渡态，不是永久豁免。

## 代码地图

- **入口：`docs/graph/ARCHITECTURE-GRAPH.md`** —— 人读架构主图 6 张；完整模块与 smoke 直连盘点见 `docs/graph/INVENTORY.md`。
- 设计决策与领域概念看 `docs/ARCHITECTURE.md`；IPC API 面参考看 `docs/API.md`。

## 铁律：smoke 测试面不是死代码

凡 `scripts/smoke-*.mjs`（约 40 个）经 esbuild `entryPoints` **直连消费**的 `src/**` 导出——函数、常量、类型——是**被测试固化的公共 API**，不是死代码。这类符号在 `src/` 内部零引用属正常状态，删除或降级前必须先查 `scripts/` 里的 esbuild 直连清单与 `docs/graph/INVENTORY.md` **附录 A**（smoke → src 逐条映射）。

## 铁律：凭据与 worktree 移除

- **内置 Google 凭据归用户决定**：`src/main/subscriptions/constants.ts` 的 `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` 会被 GitHub Push Protection 拦截。Agent 不得擅自放行、改动、删除，也不得在输出、日志或提交信息里打印明文；遇到拦截先问用户。
- **不要直接执行 `git worktree remove`**：Windows 上它会穿过目录联接，清空主仓的 `node_modules`（带不带 `--force` 都会）。代码里统一走 `src/main/git/worktree-remove.ts` 的 `removeWorktreeDir`；手动清理须先用 `fs.unlinkSync` 拆掉树内联接并确认主仓 `node_modules` 完好。

## 版本号与发版规则

- **唯一版本号真相源：`package.json` 的 `version`（`MAJOR.MINOR.PATCH`）**：
  - `MAJOR`（`X.0.0`）：架构代际重构、不兼容数据格式变更或里程碑正式大版（如 `1.0.0`）。
  - `MINOR`（`0.Y.0`）：任何用户可见新功能、大块 UI/美术重构、新 CLI 后端或核心能力上线 → 必须升 `MINOR` 且 `PATCH` 归零（不再把大功能长期堆在 `-hot.N` 后缀里）。
  - `PATCH`（`0.Y.Z`）：Bug 修复、视觉/交互细节打磨、性能优化、提示词与稳定性修复 → 升 `PATCH`。
  - `-hot.N`：仅作同版号紧急兜底（显式 `--seq N`）；日常发版直接升 `PATCH` / `MINOR`（`seq=0`）。
- **「发版本」与「换壳（Shell）」解耦**：
  - 热更引擎（`payload` + `renderer`）支持跨 `MINOR`/`PATCH` 升级（只要客户端壳 `>= 0.18.2` 且新版本号严格大于当前版本），每次更新仅 ~15MB。
  - 日常功能/修复发版：`npm run ship -- --bump patch --note "..."` 或 `npm run ship -- --bump minor --note "..."`（默认 `channel=hot`，直接发布干净 SemVer 版本，不重打 331MB 壳包）。
  - **标准发版全流程（SOP）**：`git pull` 同步最新 main → 跑验证门（三关 + 触及范围的专项冒烟/检查）→ CHANGELOG `[Unreleased]` 收口为版本号与日期 → `npm run ship -- --bump ...`。
  - **ship 内置 git 提交与推送**：流水线最后一步自动 `git add -A + commit + push origin main`（版本号、CHANGELOG、工作区改动一并进发布提交）。发版前确保工作区只有预期改动；ship 成功后**无需再手动 commit/push**，也不要重复提交。
  - **仅当改动触及以下范围时才加 `--with-shell` 重发三通道基座**：Electron / Node / Chromium 版本升级、原生依赖变更、`src/main/bootstrap.ts` / `src/main/hot/resolve.ts` / `src/main/hot/trust.ts`（壳内不可热更的启动/信任链），或每隔若干个 `MINOR` 版本需同步刷新 GitHub Release 安装包基座时。
