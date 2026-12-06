# AGENTS.md

AgentDeck：本地任务看板——把任务派给本地 agent 执行（Electron + React；主进程热更链路零运行时 npm 依赖，五个 CLI 后端适配器可插拔）。

## 验证门（提交前至少过这三关）

```bash
npm run typecheck        # tsc --noEmit，strict 全开
npm run build            # electron-vite build（main/preload/renderer 三入口）
npm run smoke:stage6     # 类型 + 事件日志/任务流/回合模型/迁移/issues 关键冒烟
```

改到编排、委派、sidecar、worktree 时加跑对应专项：`npm run smoke`、`npm run smoke:lifecycle`、`npm run smoke:sidecar`、`npm run smoke:worktrees`；改到 `src/main/prompts/` 或拼装/解析提示词的调用点时跑 `npm run smoke:prompts`（约定见 `docs/PROMPTS.md`）；smoke 全量串见 `npm run smoke:all`。

改到 renderer 令牌/样式（`tokens.css`、`polish/`、组件内联样式）时加跑 `npm run check:design -- --check-baseline`；改到跨进程 import 边界（renderer/main/preload/shared）时加跑 `npm run check:architecture`（全量，2026-10-03 已还清至零、无基线）。design 检查只拦基线外新增（台账在 `scripts/baselines/design-tokens.baseline.json`，规则见 `docs/ARCHITECTURE.md` §14）；**修掉一条存量就从台账删一条**，基线是要还清的过渡态，不是永久豁免。

## 代码地图

- **入口：`docs/graph/README.md`** —— CodeGraph 语义索引 + `npm run graph:index` 刷新（tree-sitter 语义图：函数/类/导入/调用链；`ARCHITECTURE-GRAPH.md` 人读主图 6 张与 `INVENTORY.md` 原始盘点仍在同目录）。改动 `src/` 结构后跑 `npm run graph:index` 刷新索引。
- 设计决策与领域概念看 `docs/ARCHITECTURE.md`；IPC API 面参考看 `docs/API.md`。

## 铁律：smoke 测试面不是死代码

凡 `scripts/smoke-*.mjs`（约 40 个）经 esbuild `entryPoints` **直连消费**的 `src/**` 导出——函数、常量、类型——是**被测试固化的公共 API**，不是死代码。这类符号在 `src/` 内部零引用属正常状态，删除或降级前必须先查 `scripts/` 里的 esbuild 直连清单与 `docs/graph/INVENTORY.md` **附录 A**（smoke → src 逐条映射）。

## 版本号与发版规则

- **唯一版本号真相源：`package.json` 的 `version`（`MAJOR.MINOR.PATCH`）**：
  - `MAJOR`（`X.0.0`）：架构代际重构、不兼容数据格式变更或里程碑正式大版（如 `1.0.0`）。
  - `MINOR`（`0.Y.0`）：任何用户可见新功能、大块 UI/美术重构、新 CLI 后端或核心能力上线 → 必须升 `MINOR` 且 `PATCH` 归零（不再把大功能长期堆在 `-hot.N` 后缀里）。
  - `PATCH`（`0.Y.Z`）：Bug 修复、视觉/交互细节打磨、性能优化、提示词与稳定性修复 → 升 `PATCH`。
  - `-hot.N`：仅作同版号紧急兜底（显式 `--seq N`）；日常发版直接升 `PATCH` / `MINOR`（`seq=0`）。
- **「发版本」与「换壳（Shell）」解耦**：
  - 热更引擎（`payload` + `renderer`）支持跨 `MINOR`/`PATCH` 升级（只要客户端壳 `>= 0.18.2` 且新版本号严格大于当前版本），每次更新仅 ~15MB。
  - 日常功能/修复发版：`npm run ship -- --bump patch --note "..."` 或 `npm run ship -- --bump minor --note "..."`（默认 `channel=hot`，直接发布干净 SemVer 版本，不重打 331MB 壳包）。
  - **仅当改动触及以下范围时才加 `--with-shell` 重发三通道基座**：Electron / Node / Chromium 版本升级、原生依赖变更、`src/main/bootstrap.ts` / `src/main/hot/resolve.ts` / `src/main/hot/trust.ts`（壳内不可热更的启动/信任链），或每隔若干个 `MINOR` 版本需同步刷新 GitHub Release 安装包基座时。
