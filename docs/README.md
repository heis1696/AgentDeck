# docs/ 文档索引

> 2026-09-30 首次清理，2027-01-02 再次清理：完工的施工计划、原型、截图和失效调研直接删除，需要时从 git 历史找回。
> 留下的只有三类：现行参考、源码或脚本仍引用的设计依据、还没实施或仍有交付待合入的方案。

## 现行参考

| 文档 | 内容 |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | 架构总览、模块地图、关键数据流、可靠性设计；§14 是 `check:design` / `check:architecture` 的规则。部分章节落后于代码，见文头注记 |
| [API.md](API.md) | IPC 桥、数据模型、后端适配器接口、委派协议。正文以 v0.13.x 为基准，差异见文头注记 |
| [PROMPTS.md](PROMPTS.md) | 提示词系统。改提示词以此为准 |
| [PERFORMANCE.md](PERFORMANCE.md) | 卡顿排查与优化记录 |
| [SIDECAR.md](SIDECAR.md) | Sidecar 进程、RPC 契约与生命周期 |
| [EXTENSIONS-HUB.md](EXTENSIONS-HUB.md) | Skills / MCP / Hooks / 插件与扩展源 |
| [DESIGN-SYSTEM-V2.md](DESIGN-SYSTEM-V2.md) | 视觉规范背景。现行令牌以 `src/renderer/src/tokens.css` 为准 |
| [UI-DETAIL-FEEDBACK.md](UI-DETAIL-FEEDBACK.md) | §B 是设置控件的现行契约，被样式和 smoke 引用 |
| [WORKTREE-LIFECYCLE.md](WORKTREE-LIFECYCLE.md) | 工作树保留、回收与 Windows 占用 |
| [WORKTREE-BIG-REPO-PERF.md](WORKTREE-BIG-REPO-PERF.md) | 大仓建树性能。§6–7 所写的下一阶段（稀疏检出）已上线 |
| [HOT-UPDATE-IMPL-DESIGN.md](HOT-UPDATE-IMPL-DESIGN.md) | 热更机制设计 |
| [HOT-FEED-DEPLOY.md](HOT-FEED-DEPLOY.md) | 热更 feed 部署与发版运维 |
| [graph/ARCHITECTURE-GRAPH.md](graph/ARCHITECTURE-GRAPH.md)、[graph/INVENTORY.md](graph/INVENTORY.md) | 架构主图，模块与 smoke 直连盘点 |
| [ZCODE-TEARDOWN.md](ZCODE-TEARDOWN.md) | ZCode 拆解，`smoke-turn-window.mjs` 引用其 §4.3 |

## 设计依据（`plan/`）

源码和 smoke 的注释仍指向这些文档，删除前先改引用。

| 文档 | 内容 |
|---|---|
| [runner-decomposition.md](plan/runner-decomposition.md) | TaskRunner 拆解与执行内核 |
| [unified-monitor.md](plan/unified-monitor.md) | 等待、超时与存活监测，实测证据在 `plan/monitor-m0/` |
| [unified-feedback-pipeline.md](plan/unified-feedback-pipeline.md) | 统一回灌管线 |
| [collab-visibility-and-safe-parallel.md](plan/collab-visibility-and-safe-parallel.md) | 协作可见性与安全并行 |
| [team-collab.md](plan/team-collab.md) | 多队长联合攻坚 |
| [meeting-v3.md](plan/meeting-v3.md)、[team-meeting-issue-v2.md](plan/team-meeting-issue-v2.md) | 团队会议现行规则，单一 Issue 会议与迁移 |
| [git-workbench.md](plan/git-workbench.md) | Git 工作台 |
| [private-browser.md](plan/private-browser.md) | 内置浏览器、无痕窗口与指纹环境 |
| [onboarding-flow.md](plan/onboarding-flow.md) | 首次启动引导 |
| [agentdeck-feature-iterations.md](plan/agentdeck-feature-iterations.md) | 持续施工、检查点与对话预测的迭代记录 |
| [工具主题重定.md](plan/工具主题重定.md) | 工具改名与看板形象，尚未实施 |

`plan/` 与 `preview/` 里的 HTML 是样式和组件注释引用的视觉基准，或仍有交付待合入的原型。

## 档案（`archive/`）

| 文档 | 保留原因 |
|---|---|
| [INSTALLER-FREE-HOT-UPDATE.md](archive/INSTALLER-FREE-HOT-UPDATE.md) | `src/main/hot/shell.ts` 引用 |
| [AGENT-HUD-TEARDOWN.md](archive/teardown/AGENT-HUD-TEARDOWN.md) | `src/main/usage-breakdown.ts` 引用 |

## 维护约定

1. 新文档在此登记。原型和截图只在施工期间保留。
2. 功能上线后删除对应的计划、原型和截图。源码需要引用的结论写进现行参考，不要让注释指向原型。
3. 删除前检查 `src/`、`scripts/`、`docs/`、根 `README.md` 的引用，以及未合入分支是否改过该文件。`CHANGELOG.md` 是历史日志，允许悬空。
