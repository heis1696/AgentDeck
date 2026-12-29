# 对话预测升级与验收

以 0.59.0 的 a1209ca 为基线。任务只升级对话预测。持续施工是否强制执行 100 轮是机制咨询，保留现有接力逻辑。

## 设计依据

- [Claude Code 的输入建议](https://code.claude.com/docs/en/interactive-mode#prompt-suggestions) 采用主回复后的后台预测，可按 Tab 采纳，低把握允许留空。AgentDeck 在可交互的主会话结束后发起，手动输入优先。
- [Open WebUI v0.6.40 的追问模板](https://github.com/open-webui/open-webui/blob/v0.6.40/backend/open_webui/config.py) 提供用户视角、近期上下文、语言匹配与去重的参考。这里生成单条草稿，保留口语、短指令和更正。
- [Dify 1.9.1 的生成模板](https://github.com/langgenius/dify/blob/1.9.1/api/core/llm_generator/prompts.py) 将对话材料和输出格式分开。这里由宿主校验单行结果，拒绝多选、工具动作、越权确认及敏感文本。
- [Zed 的编辑预测](https://zed.dev/docs/ai/edit-prediction) 提供按需展示、冲突时让出快捷键及按上下文限制预测的交互参考。

## 原生预测优先方案（取代初版四模式设想）

常规设置提供五项，关闭 off、本地建议 local（默认）、原生预测 native、独立预测 Agent model、Issue 主模型 issue。预测师是独立内置系统 Agent，允许配置模型、预设、后端、思考强度及风格补充，不接受普通派单。Issue 主模型仅使用本轮可验证的实际绑定，不能将后来编辑的 Agent 当成过去执行时的模型。无安全的无工具调用能力时回到本地。各来源外发须按工作区及接收方分别同意，旧版分诊师和旁路同意均无效。

原生模式按实际后端选择推送或请求。Claude 2.1.357 的 --prompt-suggestions 由启动前开关控制，stdio 上的 prompt_suggestion 走一次性独立回调，在 result 之前或之后都可能到达。回合结束前捕获不可变身份，结束后不经已关闭的普通路由。Codex CLI 0.180.0 本机导出的 experimental schema 含 thread/prediction/request 和 thread/prediction/updated。主回合仍用 exec --json，只有用户允许后才发起独立 app-server 协议请求，不运行普通 turn/start。严格核验 threadId、sourceTurnId 与本轮最终回复，无证据拒绝猜测。不污染主任务、历史、权限、看门狗或收官记录。参考 [Claude CLI](https://code.claude.com/docs/en/cli-reference)、[Codex App Server](https://developers.openai.com/codex/app-server/)。

原生模型看到的是 CLI 自己的会话上下文，其范围可能大于应用筛选的对话，启用前提示费用与这一差异。原生没有建议、拒绝、超时、取消或建议不安全时不做第二次模型调用。仅明确不支持或不可用时可选择另行同意独立预测师兜底，未同意则本地。自定义模型请求独立、无工具、无主会话续写。

主进程预测及取消仍只收 taskId / sourceRunId / requestId。自定义模型只接收同一顶层任务最近的有限可见对话，剔除宿主指令、内部协议、工具、附件、凭据、路径与用户草稿。仅在主任务最终回复可交互时显示单条建议。已有后继、审批、问卷、待发、停止、组合输入、菜单和非空草稿优先。Tab 采纳为可编辑文本，Esc 忽略，始终由用户手动发送。迟到结果和跨运行、跨任务、跨工作区、旧来源数据失效。

视觉基准见 [单页预览](composer-prediction-preview.html)。按 AGENTS.md 验收，测试使用临时数据、模拟命令行与离线模型，不发付费请求。持续施工的轮次约束不在本次改动范围。

## 集成与验证记录 · 2026-12-29

本轮从 `a1209ca` 开始，接续时 AgentDeck 没有可审核报告。六个工作树均停留在独立回放基线，领队按各工作树相对 HEAD 的差异和新增文件提取了 41 个文件。每个被修改文件先与主区按字节核对，写入后复核。c8 是 Codex 请求与假进程，c9 是 Claude 推送与假进程，c10 是主任务模型证据，c11 是提示词与候选校验，c12 是内置预测师，c13 是设置与输入框。c11、c13 虽曾显示执行失败，实际可用的改动已核实、集成并复测。保留隔离工作树，无需重放。此前六棒已发布的交付未重复应用。

宿主按 TaskStore 注册预测接收器，在运行有效时捕获原回合。推送和请求均校验会话与运行。预测只存短期内存，回合结束不会被建议延迟，已关闭的执行路由不重开。CLI 原生推送可能在用户打字前已经启动，关闭面板或取消建议只丢弃其结果，不会中断主任务或退回已用额度。Claude 冷启动能力探测最多等 1.8 秒，探测后复核连接与同意。

Codex 保留 exec 主路径。仅按需启用 App Server 的实验协议并读取已完成回合，不使用普通 turn/start。最新回复不匹配、重复文本不能消歧或服务端请求客户端介入时拒绝结果。[官方 0.180.0 分发器](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/message_processor.rs) 对该方法返回未实现，适配器识别这种版本并降级。支持该协议的构建已用模拟帧覆盖，尚未取得真实模型建议。Issue 主模型通过 Claude、Pi、ZCode 的已确认模型和匹配的 API 预设直接发起独立请求。使用 CLI 自带账号而无可核验 API 预设的运行不能当成可直接请求的模型。预测师的后端选项记录其配置身份，发送走 API 预设协议，不启动有工具权限的普通 CLI。固定思考档位按协议映射，兼容性取决于接收方。

主区验证包括 `smoke:changed` 97 项、长测 15 项、构建、stage6 18 项、20 项专项、架构与设计检查，日志见 `out/pred-{changed,long,build,stage6,special}.log`。工作树生命周期并发首测等待 60 秒后观测到 0 个子单，原样单跑通过，首次日志见 `out/smoke-logs/smoke-worktree-lifecycle.pool.log`，未确认根因。后续补了探测期间撤权、接收端切换和原生不可用提示，复跑受影响专项通过。隔离 Electron 使用真实输入组件、构建样式和模拟桥，在 720 和 390 像素窗口核验授权区、建议行、Tab 采纳。未调用真实付费模型，未跑发版全量。同期其他任务提交了 `90f400b`、`5486092`，前者包含详情页三个可选预测属性的传递。
