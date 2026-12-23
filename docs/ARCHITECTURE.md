# AgentDeck 架构文档
> ✅ 校验于 `6b2f038` / v0.22.0-hot.19（2026-09-19 文档审计）

> 🧭 **差异注记（2026-09-19，基线 `6b2f038` / v0.22.0-hot.19）**：总览、Issue-first 工作模型、关键数据流与可靠性设计仍准确；差异如下——
> **模块地图（§3）未收录** 0.14 以来新增的主进程模块：`src/main/hot/`（9 文件，热更）、`bootstrap.ts`、`retention.ts`（终态 Issue 30 天清理，0.22.0）、`meeting-controller.ts` / `meeting-store.ts` / `agent-sessions.ts` / `agent-exchange.ts` / `agent-forge.ts` / `acceptance-verifier.ts` / `task-service.ts` / `turn-lifecycle.ts`、`sidecar.ts` / `sidecar-runtime.ts` / `sidecar-server.ts`，以及 `ipc/meetings.ts`、`ipc/updates.ts`。
> **导航与视图（§1/§7）过时**：全局「会议 / 目标」导航页已删除（0.18.0），两种模式收敛进 Issue（0.22.0 起为浮窗 + header 进度芯片）；应用默认落地看板；详情页常驻右侧栏已移除、改 SideDock 行布局分栏（0.22.0）。渲染层新组件：`ui/SideDock.tsx`、`ui/FloatWindow.tsx`、`CodeViewer`、设置页 UpdatePanel。
> **测试基线（§8）**：`smoke:all` 已从 25 套件扩至 **46 套件**（新增 meeting×4、goal-guards / goal-spec、orchestration-matrix、worktrees、lifecycle / turn-lifecycle、task-service、sidecar、opencode-server、board-retention、edit-meta、file-diff、dsh-acp / dsh-budget、delegate-reject、retitle-cap 等）。


> 对齐 v0.13.x。本地多 agent 协作台：五个 agent CLI 平台（zcode/claude/codex/opencode/dsh）同队，Issue-first 工作流，委派内置、领队自主拆解派工，目标模式在 Issue 内自动推进，全程本地运行。

---

## 1. 总览

```
┌────────────────────────────────────────────────────────────────┐
│ Electron 主进程（Node）                                          │
│                                                                │
│  index.ts ── 依赖装配 ──► ipc/（按领域注册 channel，入参全量校验）    │
│      │                                                         │
│  TaskRunner ── Scheduler/Executor ──► backends（5 个适配器）       │
│      │   ▲                    │        │        │        │      │
│      │   └── attachTeam       zcode   claude   codex  opencode  │
│      │       (agents.json)   (常驻)   (一次性×3)        dsh      │
│      │                                                         │
│  delegate.ts ◄──委派循环（领队回合后驱动）                          │
│  goal-controller.ts ◄──目标模式循环（每轮 Task 终态后驱动）          │
│  automation-store + 15s tick ◄──定时触发                          │
│      │                                                         │
│  TaskStore / IssueStore / GoalStore（文件存储）                    │
│  git.ts（worktree 创建/回收/合并/快照）                            │
└──────────────┬─────────────────────────────────────────────────┘
               │ preload（contextBridge → window.agentdeck）
┌──────────────┴─────────────────────────────────────────────────┐
│ 渲染进程（React）                                                 │
│  App → 侧栏导航：Issue（队列/详情）/ 看板 / Agent / 会议 /        │
│         目标 / 自动化 / 技能 / 用量 / 设置                         │
│  TaskDetail（日志/结果/Git/子任务/权限/GoalPanel 侧栏）             │
└────────────────────────────────────────────────────────────────┘
```

无云端、无服务进程、无数据库——应用状态全部在 `userData/` 的 JSON/JSONL 文件里；用户资产（技能库）在独立共享目录（默认 `~/.agentdeck`，可配置），两者互不混写。

## 1.1 产品级工作模型（Issue-first）

AgentDeck 的用户工作单元是 **Issue**，不是无限增长的聊天会话：

```
Issue（目标、状态、负责人、评论时间线）
  └─ Run × N（每次指派、提及、自动化、目标阶段或手动执行）
       └─ Task（本地 CLI 执行兼容记录）
            └─ Goal 阶段（goalId + phaseIndex 标记，可选）
```

每个 Run 都保留独立的状态、触发来源、执行日志和用量。成功/失败结束后，IssueStore 将结果写成带 `runId` 的 Agent 报告评论；用户可以在同一 Issue 的评论中 `@agent`，触发新的 Run，而不会创建新的 Issue。Task 仍负责进程、事件流、会话恢复和 git 快照，作为本地执行层兼容契约。Goal 是叠加在 `Issue -> Run -> Task` 之上的持久化状态脊柱（§7.1），不替代该模型。

---

## 2. 核心概念

### 2.1 Agent（队员）

`{ id, name, backend, model?, presetId?, role?, systemPrompt?, subordinates?, note?, color }`

- **身份**：定位 + 系统提示词，注入该队员的每个任务（`buildAgentPrompt`）
- **能力**：`subordinates` 非空即领队——任务提示自动附加委派协议，对话中可派工
- **模型/连接**：可钉死模型（`model`）或绑定 API 预设（`presetId`——预设是全局连接档案，不绑定平台；baseURL/apiKey 按会话内存注入，不写全局配置，注入执行目前仅 zcode / claude 支持）；平台模型目录经 `agents:models` 拉取
- **动态思考强度（`thinking: 'auto'`）与内置分诊师（`ag_triage`）**：系统内置两名系统 Agent（`ag_forge` 锻造师、`ag_triage` 分诊师，由 `src/shared/triage.ts` 的 `isSystemAgent` 统一过滤，不进任务/委派/会议/目标/自动化执行名单）。配置 `thinking: 'auto'` 的 Agent 在用户发起任务或追问（`claude`/`codex`/`zcode`/`agy` 支持回合级热切，`dsh` 仅启动前分诊，`opencode` 不支持）时，由前端两道严格串行、零偷跑的 2s 悬浮确认条（`src/renderer/src/ui/triage-flow.ts` + `TriageBar.tsx`）先确认是否跳过分诊、再展示分诊建议供 2s 确认或改档；分诊引擎（`src/main/thinking-triage.ts`）优先走绑预设 HTTP 直连，未绑预设回退 CLI 单回合（默认 5 分钟兜底上限，可在「设置 → 调优」调整），超时/畸形回复 Fail-open 降级 `medium`，追问启用 1 档降档迟滞保 Prompt Cache。后台无人值守任务经 `FlowEngine` 的 `RouteThinkingNode` 静默分诊；领队 `<delegate>`/`<investigate>`/`<continue>` 的 `thinking` 属性无条件覆写目标队员配置并跳过分诊；隐藏辅助回合强制降档（重命名 `off` / 子单总结 `low`），瞬态二次重试、Goal 停滞与 Doom Loop 放行具备确定性自动升档安全网。
- 同一平台可建多个队员（如"Claude 审查员"），身份互不相同
- 预置五名：ZetCode（领队，GLM）、Claude、Codex、OpenCode、DeepSeek

### 2.2 Task（任务）与委派

默认开启的 `autoMergeToBase` 将审核通过和收尾兜底的成果写入当前工作区，用户自行暂存、提交和推送。`tasks:merge-to-base` 手动重试遵守同一规则。兼容字段 `merged_to_base`、`mergedIntoBranch` 表示交付已应用，不能据此推断业务分支包含来源提交。关闭此选项时仍使用下文的隔离集成分支与续链机制。

每次应用用 `merge-tree --write-tree` 生成结果，私有 `GIT_INDEX_FILE` 和二进制增量补丁负责校验和写入。`refs/agentdeck/staging/` 按工作树、目标分支、HEAD 和 Issue（无 Issue 时按任务）保存本地恢复快照。已暂存、额外修改、引用漂移或冲突会阻止自动应用。用户显式要求派发冲突处理时只写入可表示为文本标记的冲突，不开启 Git 合并。内部快照沿用 Git 配置身份，消息不读取任务标题和提示词。正在使用、等待处理和隔离模式下的 `agentdeck/*` 工作分支仍是本地分支，推送时应指定业务分支，避免 `push --all` 或 `--mirror`。

业务工作区的补丁先在独立目录中验证。写入期间，Git 管理目录下的 `agentdeck-recovery-*` 保存文件清单和原件。若写入失败且无法完整恢复，请先检查报错中的恢复目录和原始分支。文件系统需要支持同卷硬链接。遇到子模块指针、符号链接等无法安全交付的文件类型，系统保留来源供手动处理。托管集成工作树经过归属与代际检查后，可以更新自身的 `agentdeck/task-*` 引用。清扫会保护仍在等待交付的子单。隐藏快照至少保留 30 天，清扫仅回收文件树与当前分支最近 256 个第一父链提交之一完全一致的交付快照。

Git 工作台的分支合并使用选择时的源提交，并检查目标分支与 HEAD。拉取方式「手动合并」允许快进，遇分叉时用 `--no-commit` 保留合并现场，暂停自动解冲突和后续推送。工作区根据 `MERGE_HEAD` 预填可编辑的合并说明，用户提交时复核分支、HEAD 和 MERGE_HEAD，只提交暂存区内容。已有暂存改动时需先提交或贮藏。

普通推送按仓库、源分支、远端名称与实际地址、目标分支在本机记住首次确认。每次推送都重新预览并校验源提交、目标与扫描结果，只发送该提交到单一目标分支。无法核实远端基线时，检查全部可达历史。检测到 Worker 提交时按扫描范围和命中的提交集合去重提醒。自动拉取要求上游与推送目标一致，拉取完成后重新预览。

子任务通过 `parentTaskId` 挂在领队下（侧栏缩进展示）；领队集成结果记 `Task.integration {branch, note}`。支持二层委派：队员带 subordinates 即为子领队，可继续下派——防环（祖先链检测）+ 层级上限 3 层 + 全链共享 8 轮预算；派工可带 reason 留痕；集成递归合入子领队的集成分支；worktree 一律归位主仓库根。**worktree 建立失败 fail-closed**：建树重试 3 次仍失败即具名拒单走既有回灌通道（文案含首次 git 错误与「worktree 建立失败，请稍后重派」），不再降级共享工作区——降级会让队员在旧基线上白写、并行队员互相踩，隔离破了等于白派单；仅 workdir 非 git 仓库的环境性共享降级保留。

回灌增厚（C 保底，零截断）：每轮结果汇报为**结构化条目**——条目标题即单号+状态，done 单正文按回灌体量界裁决：result（trim 后）≤2000 码点 → **原文整段回灌**（无任何标记）；超界 → 正文不放原文，只回「**git 改动小节**（工作分支名、`--name-status` 文件状态清单、文件 stat、有界 diff 摘要；整节 ≤2KB 按 UTF-8 字节计、文件清单 ≤50 行，超限按字节收缩留标记）+ **全文入口指引**（报告副本相对路径 + Issue 评论）」；任何路径不做切片、不留截断标记。**summary 层**：派单标 `summary` 布尔属性（领队自评该单回灌需要压缩结论时才加）且结果超界时，全文双落完成后对子单会话追加一轮总结请求（提示词纯函数 `childSummaryPrompt`：≤1000 字结论/关键改动/风险，禁止复述全文；`runner.sendChildSummaryTurn` 独立通路——不落事件、不改子单终态、不扩序列化边界，commitAll 与双落保持在其之前，领队反馈等总结回合完成才发出）：产出 ≤ 回灌界才采纳，前置「以下是队员总结（非全文）」标注作为回灌体；失败/后端不支持续轮 → 按 C 行为回退并注明「总结轮未产出」，总结仍超长不再循环、回退并注明「总结仍超长」。摘要之外是**全文双落**（multica「nothing silently discarded」）：队员到达终态（含 failed）即把完整 result 同时落到 ① 领队**主仓库根** `.agentdeck-reports/<单号>.md`（**副本先行落盘=权威层**；worktree 内写入经 `git-common-dir` 归位主仓库根——领队续链切到托管 worktree 后副本不再散落在随时可回收的目录里；目录自建，`.git/info/exclude` 追加忽略，不改 tracked 文件零污染；文件头带 runId 防串轮；指引按领队 cwd 用 `reportCopyRelPath` 重算相对路径）与 ② 领队 Issue 评论（**64KB UTF-8 字节通道上限**：码点级钳制、预留截断指引字节预算，截断评论持真实副本路径指引回权威层；`addComment` 因 Issue 不存在返回 null 时必须降级留痕——统一走 `src/main/issue-relay.ts` 的降级出口：console.warn + 任务事件 + pushEvent，重启续报/审核备注/停放通知（主进程×3 + sidecar×1）全部接线，绝不静默丢弃）。副本生命周期三挂线 GC：`tasks:delete` 显式回收、retention 级联随删、启动清扫孤儿副本（清孤儿、留在册）。指引文本与 git 小节同源（队员可控文本），整体用围栏包裹，协议字面量再做**序列内部破坏**：六类回合标记（delegate/review/consult/investigate/round/continue）的开闭形态、行首三连井、`【系统` 前缀与 ``` 围栏字面量，在末字符前插 `\`（如标记字样呈 `<delegat\e` 形）——六个回合解析器全是非锚定子串正则（行中同样命中），行首加前缀转义拦不住，必须让原字面量子串不再连续出现；diff `+/-` 行与未跟踪文件名（逐项独立转义）一视同仁，人读几乎无损。队员改的文件里不能伪造领队协议；无 diff 可展示时不留悬空的「diff 摘要：」标题。

子单基线回放（multica「工作区即状态」不变量）：worktree 隔离曾导致队员看不见领队的未提交改动——派单等于让队员在旧基线上白写。现在 `spawnDelegateChild` 在建好 worktree 之后、子 agent 拿到 cwd 之前，把领队工作区的未提交增量（已跟踪改动 + 未跟踪未忽略文件）**只读采集**回放进子单：`GIT_INDEX_FILE` 指向私有临时 index（从领队 index 副本播种，失败退 `read-tree` 重建——兜底保留）→ `add -A`（排除 `.agentdeck-worktrees`/`.agentdeck-reports` 系统目录）→ `write-tree` → `commit-tree`（parent=子基线 sha）得回放提交 → 子 worktree `cherry-pick --no-commit` 应用 → `reset --soft` 推进子分支到回放提交。reset --soft 失败、后续 status 失败或状态非空，均执行 `reset --hard` 回到子基线，并核验子分支 HEAD、index tree 与 status；无法核验时明确报告回滚未验证。**硬约束：采集过程不修改领队工作区与用户 index**——全程使用私有 index，并清除父子 Git 子进程继承的仓库重定向变量（包括 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_COMMON_DIR`、`GIT_INDEX_FILE` 和对象目录变量）。**锁加固**：回放全部 git 调用注入 `GIT_OPTIONAL_LOCKS=0`（只读命令不再 opportunistic 拿 index 锁，领队侧持有 index.lock 时盘点照常），任何步骤撞 index.lock / Another git process 都按 400-900ms 抖动退避重试 2 次而非立即拒单，耗尽才拒且文案指明「领队 git 并发写冲突，请稍后重派」。**子侧陈锁清除**：子侧应用段（cherry-pick/reset/status）重试耗尽仍是锁错时，子 worktree 的 index.lock（`rev-parse --git-path index.lock` 定位真实路径）mtime 距今超 5s 视为建树竞态残留（子 worktree 刚建、子 agent 未启动、无并发写者，锁必为残留而非活锁），`fs.unlink` 删除后追加最后一次尝试；锁新鲜（真活锁）或删除失败按重试耗尽处理；领队 workdir 侧的锁一律不删（可能属用户真实 git 进程），只用既有退避重试。防双算：回放提交即子分支起始提交（tip），worktree 元数据的 `baseSha` 改写指向它——此后 digest/集成证据都以它为基线，领队改动不算子产出、不进子 git 小节；集成说明与时间线事件标注「含领队回放基线 N 文件」。失败路径不静默：采集或应用失败、或体量闸超限（未跟踪文件数 >2000、总体积 >200MiB、含软链——lstat 逐一检查，软链拒单带可操作指引「gitignore、先提交或移出领队工作区后重派」），一律具名拒建单并把原因回灌给领队改派；拒建后的 worktree 回收失败记入领队任务时间线，不宣称现场已清理；未跟踪盘点（`ls-files`）超时（15s 含锁退避）同样即拒单——宁可拒建单也不拿残缺清单当基线静默回放；领队无增量时仍核对原有暂存路径与 index 差异后才能跳过；暂存文件消失或暂存增量与工作区不一致一律拒建单。

暂存竞态防护：采集前与 `add -A` 后，对全部将回放的路径（含已跟踪 M 路径）检查各级父目录，拒绝指向仓库外的 Windows junction；正常已跟踪删除允许文件缺失。原已暂存的已跟踪 M/D 等状态和私有 index 采集结果逐项核对，暂存后工作区恢复 HEAD、内容另有变化或删除被撤回时具名拒单，不静默丢失原暂存内容。私有 index 的新增路径、对象类型和 blob 体积复核先前盘点的未跟踪清单；盘点后新增、消失或变成软链的文件均拒建单并要求重派。原已暂存新增路径也逐项复核父目录与文件类型；只有 blob 对象 ID 未变化时保留计数豁免，变化时按实际暂存 blob 纳入文件数和体量闸。采集阶段拒建不修改领队 index 或子分支 HEAD；软重置后的拒建必须先验证子侧回滚，验证失败会明确标记残留风险。

基线回放的已知取舍（文档化，不做自动去重）：集成分支会含回放提交，而领队原工作区仍持同一份未提交改动——跨线合并是人/后续流程的事（对齐 multica 立场），集成证据与 UI 说明负责把这件事说清。`.gitignore` 排除的依赖目录（node_modules 等）不参与回放——子单需要完整依赖时领队应先提交 lockfile，这是写明的边界而非缺陷。

续链换基线：集成成功后系统为领队新建托管 worktree 检出集成分支 `agentdeck/task-<id>`，并把 `task.workdir` 指过去——此后追问/续聊/目标模式及二次派单自然以集成结果为基线（子单 base=集成分支；基线已切换后的再集成在托管 worktree 内就地 merge）。**续链互殴修复（就地 merge 三道工序）**：① 就地 merge 前先对领队集成 worktree `commitAll`——领队留在托管 worktree 的未提交交付先行落盘（曾几何时这份改动会触发干净校验拒掉整轮集成、任务带着空集成说明静默 done），本轮证据基线 roundBaseSha 取 commitAll 之后的 HEAD：领队交付计入集成分支净新增提交（finalizer headSha 观测链自洽），diff 证据以它为基线不与队员改动混算；② commitAll 后仍不干净或就地被拒（非冲突）→ 退回**临时 worktree 通道** `mergeIntoManagedWorktreeDetached`：同分支双检出用 `--detach` 检出分支当前提交、merge 后 `update-ref` 回指分支，托管副本由 `realignCleanWorktreeToHead` 对齐；③ 失败原因一律写集成说明（note 非空）+ 时间线事件，绝不静默 done。就地 merge 前置校验托管 worktree 的 owner 归属保留不变。会话绑定工作目录：`task.workdir` 变更后追问不再直续旧目录里的内存会话，强制走 resume 重建（新连接以新 workdir 启动，会话内容经 sessionId 恢复）；切换前领队留在原目录的未提交改动先摘录收编进本轮证据，不从 gitDiff/gitStat 静默消失。用户当前分支与仓库根工作副本绝不被自动改；无改动早退、集成失败路径不切换。

幻影暂存守卫（`realignCleanWorktreeToHead`，update-ref 回指后托管副本对齐的唯一通道）：判脏后先 `update-index --refresh` 再重判——刷新成功且残余脏仅在暂存列（index 陈旧，典型即分支被 update-ref 前进而副本停在旧提交的形态）照常 `reset --hard` 对齐；未跟踪或工作副本列有改动 = 领队真实未落盘改动，fail-closed 拒绝对齐、现场保留；refresh 撞 index.lock（并发）按锁退避重试（400-900ms 抖动 × 2），耗尽 fail-closed。守卫保证退回临时 worktree 通道后副本干净、finalizer headSha 观测链自洽，且下一轮 commitAll 不回滚已合入改动（否则对齐失败会留旧树副本，下轮提交把集成分支倒卷回去）。

集成结果与清扫的不变量：merge 只在集成分支 HEAD 真实前进时计入（Already-up-to-date 不产生新提交，本轮无净新增时整体省略证据键，上一轮 gitDiff/gitStat/gitSnapshot 保留——finalizer 跨轮保留直接观测集成分支 HEAD 与快照记录的采集时点 headSha 一致才重盖时间戳，不从工作副本干净推断；部分失败轮（分支已前进但不写证据）的过期 diff 拒绝重盖为本轮证据）；续链 worktree 的保留判定只按 `owner.integration.branch` 认归属（不依赖 task.workdir 仍指向它），启动清扫一律**不删集成分支**——集成分支只有删任务的显式回收路径（tasks:delete）可以带走；owner 任务在册且终态 cancelled 的子单 worktree 同样跳过清扫回收（cancelled 对终态落盘是例外，现场原样保留，目录与分支都留，删任务显式路径统一回收）；worktree 落盘与目录创建拆两步，operation 释放后立即落盘归属，放弃窗口留下的也是已登记的续链 worktree。清扫自动回收必须有与仓库、路径吻合的 owner metadata；池条目还须通过池进程身份判定，临时 merge 脚手架在创建成功后写入独立归属侧车。托管目录名、分支命名和终态清扫租约本身都不构成资源归属证明。

没有"协同模式"开关——**委派是领队队员的内在能力**：

```
用户 → 领队：升级 utils.py 并补文档
领队回合1：判断两件事可并行 → 输出 <delegate to="Claude">…</delegate> ×2
   ├─ 系统截获标记：sanitize 路径 → 各建 worktree → 子任务入队（独立并发通道）
   ├─ 子任务各自执行（真并行，互不污染）
   └─ 全部终态后结果带单号回灌领队会话
领队回合2：对每个 done 单输出 <review> 审核 → 核验、收尾（可再派/可自己做）→ 最终总结（无标记）
系统：子任务分支合入 agentdeck/task-<id> 集成分支；领队结果剥除标记落盘；领队 workdir 切到集成 worktree（续链基线）
```

设计取舍：

| 决策 | 理由 |
|---|---|
| 协议用输出标记而非注入原生工具 | 各 CLI 无统一工具注入面；标记法对任何可续聊后端成立 |
| 子任务在独立 git worktree | 真并行 + 零冲突合并；用户当前分支永不被自动改 |
| worktree 用后即回收 | 合入集成分支后立即 removeWorktree + 删工作分支；删任务连带回收；启动清扫兜底（续链集成 worktree 例外：只按 integration.branch 认归属、任务存在期间保留，且清扫路径绝不删集成分支——它持有未合并的唯一集成结果） |
| 回灌附 git 改动小节（≤2KB 有界） | 集成前领队就能看到队员真实改动面（分支/stat/diff/name-status），不再只信文字总结 |
| 回灌 C 保底（≤2000 码点原文整段；超界只回 git 小节 + 全文入口）+ summary 总结轮 + 全文双落（Issue 评论 + 报告副本） | 回灌零截断：短文领队直接读原文，长文是索引不是载体——全文不随领队会话生死、不因 Issue 缺失静默丢失；标 summary 的单在双落后追加一轮压缩总结回灌（不改子单终态，失败回退注明） |
| 子单基线回放（领队未提交增量进子单） | 队员在真实最新基线上干活，不再「队员看不见领队改动＝白派单」；私有 index 采集，领队工作区与用户 index 保持不变；无增量零开销 |
| 集成分支含回放提交（已知取舍，不做自动去重） | 领队原工作区仍持同一份未提交改动，跨线合并是人/后续流程的事；集成证据与 UI 说明标注「含领队回放基线 N 文件」；gitignore 掉的依赖目录不回放（子单需完整依赖时领队先提交 lockfile） |
| 集成后续链换基线（workdir → 集成 worktree） | 追问/二次派单跑在集成结果之上，不再拿旧基线重复劳动；只动托管目录，不碰用户工作副本 |
| 续链轮就地 merge 前先 commitAll 领队交付 + 非冲突被拒退回临时 worktree 通道（--detach + update-ref 回指 + 幻影暂存守卫对齐） | 领队在托管 worktree 里自己写的文件曾把整轮集成拒成静默失败（空 note、队员改动悬空 retained）；领队交付与队员改动同轮进集成分支，失败原因进集成说明不静默 done |
| Issue 评论统一降级出口（issue-relay）+ 64KB 通道钳制持真实副本路径 | 「评论未送达」曾是四处各写各的降级、漏一处即静默丢；钳制后指引回副本，权威层（先行落盘的全文副本）永不因评论通道失真 |
| 报告副本统一落主仓库根 + 三挂线 GC（tasks:delete / retention 级联 / 启动清孤儿） | 副本落 workdir 曾随续链切进随时可回收的托管 worktree；统一归位主仓库根后可达性稳定，删任务/保留清扫/启动清扫三条路都不留孤儿全文 |
| 结果回灌而非子任务直连领队 | 领队保有完整决策上下文，可多轮调整；单号 + `<review>` 审核（maker/checker）落看板状态 |
| 领队编排不占并发槽 | 避免 concurrency=1 时领队等子任务、子任务等领队的死锁 |
| 子任务并发独立通道 | 委派扇出不受普通任务节流影响 |

派单对账：已建子单在 Task 索引持久化父 runId 与派单幂等键；同一父运行重见相同派单时复用原子单。拒单原因也按父 runId 持久化，政策护栏与名单缺失均具名回灌；已建单随结果报告、拒单随反馈回合确认送达后才标记已送。领队追问或重启后续聊时，最多注入 30 条未确认结果并转义协议标记，避免把未建单误判为在途。回执为至少一次语义：后端已收到但本地确认写入前崩溃时可能再次提示；删除子任务会移除该子单回执，不能据此宣称跨删除恰好一次。

拒单身份：新回执以父 runId 和 `${to}\n${prompt}` 区分派单；同一次派单重复解析仍去重，同目标的不同指令即使拒因相同也各自留痕、回灌和确认送达。回执附带最多 60 字指令摘录，政策护栏分类只检查摘录前的拒因。旧记录没有派单 key 时保留原有拒因去重语义；重启迁移保留新 key，恢复对账按完整回执身份确认，避免相同摘录误确认其他派单。

事件写入恢复：运行回调按原有批次节奏写 `events.jsonl`，提交前先把本批次持久化到 `userData/tasks/<id>/pending-events/`（原子写入；访问权限沿用用户数据目录的系统 ACL）；成功后删除副本，启动时按稳定事件 ID 回放，避免不确定写盘结果导致重复。故障持续时终态和取消最多等待 5 秒，退出最多等待 2 秒；未落盘事件保留副本供重启回放，取消任务时明确提示日志未完整写入，删除任务时连同副本删除。磁盘连恢复副本也写不进去时只能明确报错，不能保证这些事件不丢失。

### 2.3 后端抽象

`AgentBackend`（probe/start）+ `BackendSession`（send/stop/close）统一两种进程模型：

- **常驻服务型**（zcode；dsh 走 ACP 时同属此类）：stdio JSON 协议，会话存活多轮，`send` 即续聊
- **一次性进程型**（claude/codex/opencode；dsh 无 ACP 组件时的 headless 回退）：每回合一进程，resume 参数续聊；dsh 无跨进程 resume（ACP 会话随进程存亡）

会话事件除日志/回合终态外还有 `onHeartbeat`（连接上有任何消息即回调，供空转看门狗续命——模型长思考、后台子代理不误判超时）与 `onSessionId`（provider session id 一经知晓立即持久化，首轮 429 也能续会话）。

**思考档位换算**：`src/shared/thinking.ts` 维护一份协议表（各模型家族 / CLI 的档位词表）和一个只降不升的通用换算器，各适配器不再各写一张表。`ThinkingLevel` 共 6 档（关 / 低 / 中 / 高 / 超高 / 极致）。梯子来源优先级 = agent 显式设置的思考协议 > CLI / 注册表自己公布的档位（Codex `app-server` 的 `model/list`、ZCode 目录与注册表）> 按模型名推断；后端自带词表的协议（`transport`，如 `agy --effort`、Claude Code effort、dsh）对所声明的后端一律以它为准，不拿模型名去套别的传输协议。

**后台任务回调（全后端统一治理）**：模型以后台方式起了命令 / 子代理 / 定时器 / 工作流后，单次回合终态不代表整件事已完成。共享纯 Node 基座 `src/main/backends/background-tasks.ts` 统一配置心跳续命周期（`AGENTDECK_BG_KEEPALIVE_MS` 默认 20s）、静默无进展自动清理上限（`AGENTDECK_BG_STALE_CAP_MS` 默认 20 分钟）、等待总上限（`AGENTDECK_BG_WAIT_CAP_MS` 默认 4 小时）与回合末/清空宽限（`AGENTDECK_BG_CALLBACK_GRACE_MS` / `AGENTDECK_BG_DRAIN_GRACE_MS`），并通过 `BackendSessionEvents.onBackgroundWait` 向上层同步运行期快照 `Task.backgroundWait`（非持久索引字段，重启自动清空），配合 `tasks:complete-bg-wait` IPC 与详情页/窄栏横幅 `BackgroundWaitBanner` 提供一键「跳过等待并按当前回复完成」逃生舱。六后端按实测协议语义分层治理：
- **ZCode**：`zcode-background.ts` 覆盖全量终态（含 `timed_out` / `spawn_error`）与 `SubagentSpawned`/`SubagentStopped`/`DynamicWorkflowRunProgress`/四类 Bash 后台 ID；补回合末前已完成后台任务的回调竞态宽限窗（不提前判完，且不阻断追问）、20 分钟无进展时主动发 `session/cancelBackgroundTask` 清理孤儿后台后以 `ok:true` 收尾、回调进行中收追问先 `session/stop` 再发；
- **Claude Code**：以 `system/background_tasks_changed` 为台账权威同步源，`task_started`/`task_updated`/`task_notification` 补描述、重置静默计时并打状态行，过滤子代理内部 `parent_tool_use_id` 文本与工具流；首 `result` 仍有活跃后台任务时不早断、等回调回合最终 `result` 与进程退出，跨段累加 `delegationText` 与 token；
- **Antigravity (`agy`)**：映射 `step_type === 'subagent'`，登记后台子代理 / `schedule` / `run_workflow` / 异步 `run_command`，在 `agent_response` DONE 到最终 `result` 之间的静默窗口持续心跳 + `runner.touchIdle()` 续命防空闲看门狗误杀，多后台回调按 `system_message` 逐条出队；
- **Codex**：映射 `collab_agent_tool_call` / `sleep` 工具开始与归还（单回合同步等待，无异步回调断联）；
- **OpenCode Server**：工具运行期间的过渡 `session.idle` 延迟到工具归还后才收口（保留「工具后已产出新文本」的既有兜底语义）；
- **DeepSeek Harness (`dsh`)**：ACP `session/prompt` 同步回合内耗尽子代理，无需额外等待层。

新平台接入成本 ≈ 一个适配器文件 + 注册一行（见 `docs/API.md` §4）。

---

## 3. 模块地图

```
src/
├── main/                     主进程
│   ├── index.ts              窗口、依赖装配、createTask 单一创建路径、
│   │                         启动清扫（sweepWorktrees + goalController.recover）
│   ├── ipc/                  领域注册器：goals/tasks/issues/catalog/skills/extensions/system
│   │   ├── context.ts        IpcContext（依赖容器：stores/runner/agents/createTask…）
│   │   └── register.ts       装配入口；全部写入口 main 侧收 unknown 并校验
│   ├── ipc-validation.ts     parseId/parseContent/parseTaskCreate… 纯校验器
│   ├── runner.ts             执行协调、会话映射、取消级联、委派/接力/目标接入、
│   │                         followUp（done/failed/cancelled 均可续聊）
│   ├── scheduler.ts          普通任务/worker 双通道队列与并发槽（parked 跳过）
│   ├── executor.ts           start/超时/取消竞态与迟到 session 清理
│   ├── retry-policy.ts       失败 attempt、resume/fresh 和退避纯策略
│   ├── permission-broker.ts  权限等待、响应、超时与取消清理
│   ├── task-finalizer.ts     最终文本、用量、Git 快照与状态落盘
│   ├── delegate.ts           委派协议：解析/身份注入/循环/worktree 派发与回收/
│   │                         集成/<review> 审核/<continue> 接力/<round> 评估
│   ├── issue-relay.ts        Issue 评论统一中继：64KB 通道钳制 + 未送达统一降级
│   │                         （warn + 任务事件 + pushEvent，绝不静默丢）
│   ├── goal-controller.ts    目标模式循环引擎：Issue 收养、checkpoint、续轮/护栏决策、
│   │                         remove（清除目标）
│   ├── goal-store.ts         目标与 GoalCheckpoint 持久化（userData/goals/index.json）
│   ├── issue-store.ts        Issue/Run/Comment/Notification 持久化与 Task→Issue 投影
│   │                         （userData/issues/index.json；updateWorkflow/statusOverride）
│   ├── store.ts              任务与事件的文件存储（EventLog seq 单调分配）
│   ├── event-log.ts          单任务追加日志：offset 索引、seq 恢复、truncateEvents（rewind）
│   ├── automation-store.ts   定时自动化持久化（userData/automations/index.json）
│   ├── analytics.ts          用量/失败按后端与队员聚合（AnalyticsSummary）
│   ├── usage.ts              从事件流聚合 TaskUsage
│   ├── runtime.ts            运行时健康快照探测（probeRuntimes，带超时）
│   ├── failure.ts            失败分类：11 类稳定 code + 人话标题 + 处置提示
│   ├── skills.ts             共享目录技能库：SKILL.md 解析/CRUD/导入（纯 Node，目录参数注入）
│   ├── skill-targets.ts      技能安装目标注册表与同步状态（claude/codex/zcode/agents，路径逃逸校验）
│   ├── mcp-store.ts          共享目录 MCP 服务器库：<name>.mcp.json CRUD + transport 严格校验
│   ├── hook-store.ts         共享目录 Hook 库：HOOK.md + hook.json（事件/匹配组校验）
│   ├── config-editor.ts      用户配置安全合并器：装/卸 MCP/Hook 到三 CLI 用户级配置，
│   │                         写前 .agentdeck-bak 备份；codex TOML 块级文本操作（无 toml 依赖）
│   ├── plugin-inventory.ts   插件/市场只读盘点（claude/zcode/codex，单 CLI 缺失容错）+ claude 启停 + marketplaceStatus
│   ├── plugin-cli.ts         插件装卸：借 claude 官方 CLI plugin install/uninstall 代跑（60s 总超时，spec 校验）
│   ├── sources.ts            扩展源仓库：git/local 源 clone/同步/移除 + 浏览发现资产 + 一键导入技能 + 市场注册
│   ├── extension-catalog.ts  内置精选扩展源目录（一键添加）
│   ├── agents.ts             队伍持久化 + 预置 + 迁移补员
│   ├── presets.ts            API 预设（baseURL/apiKey）持久化 + 连通性探测
│   ├── settings.ts           设置持久化（theme/concurrency/…/sharedDir）
│   ├── git.ts                isGitRepo/snapshot/commitAll/createWorktree/removeWorktree/
│   │                         sweepWorktrees/deleteBranch/mergeBranchInto/branchDiffSummary
│   └── backends/
│       ├── types.ts          AgentBackend / BackendSession / SessionEvents（onHeartbeat…）
│       ├── zcode.ts          ZCode 协议到 BackendSession 的映射
│       ├── zcode-transport.ts JSON-RPC stdio transport 与进程树清理
│       ├── zcode-config.ts   CLI 配置迁移、runtimeModel 与模型目录
│       ├── zcode-protocol.ts ZCode 消息 guard、握手与事件辅助映射
│       ├── claude.ts         -p stream-json（含费用）
│       ├── codex.ts          exec --json（Windows 必须 bypass 沙箱）
│       ├── opencode.ts       run --format json
│       ├── dsh.ts            优先 ACP 常驻服务；缺组件/握手失败回退 --profile headless
│       ├── dsh-acp.ts        ACP 客户端（NDJSON JSON-RPC：流式 text/续聊/权限桥）+ 内嵌组合配置
│       ├── dsh-credentials.ts 凭证代差桥接：~/.dsh 凭证被 0.2.x（桌面版）迁成 version-1 时同步老格式投影
│       ├── cli-common.ts     JSONL 行解析 + 空闲超时 + 输出上限
│       └── cli-locator.ts    Windows npm .cmd 垫片解析（防 EINVAL）
├── preload/index.ts          contextBridge 桥（window.agentdeck，契约 = shared/contracts.ts）
├── shared/                   跨进程契约
│   ├── types.ts              Task/TaskEvent/Issue/Run/Goal/AppSettings…
│   ├── contracts.ts          AgentDeckApi 桥接口 + 各 *CreateInput + PermissionRequest
│   ├── taskflow.ts           任务状态转换、Issue/Run 派生、ExecutionRecord 唯一映射
│   ├── skills.ts             SkillMeta/SkillDetail/SkillTarget/SyncState
│   └── extensions.ts         McpDef/HookDef/PluginInventoryItem/ExtSourceMeta/CatalogEntry/DiscoveredAsset
└── renderer/src/             React UI
    ├── App.tsx               视图路由 + 侧栏（Issue/看板/Agent/会议/目标/自动化/技能/用量/设置）
    │                         + 命令面板 Ctrl+K + Toast/确认框/菜单
    ├── api.ts                bridge 类型 + hooks（useTasks/useSettings）
    ├── task-service.ts       任务操作 → Bridge command 单一入口
    ├── hooks/                useTaskEvents（订阅+seq 归并）/turnModel（事件→回合模型）/
    │                         useIssueDetails/eventMerge
    └── components/
        ├── IssuesView / BoardView（看板五列）/ WorkspaceView（新建）
        ├── TaskDetail + task/（TurnTimeline/PermissionPrompt/RunHistory/CommentPanel/GitSummary）
        ├── goal/GoalPanel    Issue 详情侧栏的目标模式面板（开启/状态/checkpoint/清除）
        ├── AgentsView / SkillsView（编辑器+同步状态）/ AutomationView / MeetingsView / GoalsView
        ├── UsageView / RuntimeView（设置页内）/ SettingsView / DiffView / Markdown / TabBar
```

---

## 4. 关键数据流

### 4.1 任务执行（单 agent）

```
create → queued → pump 取队 → running
  → buildAgentPrompt（身份注入）
  → backend.start（spawn/连接）
      事件流: onEvent → store.appendEvent（seq 分配+落盘）→ IPC 推送 → UI 实时渲染
  → onTurnEnd（首回合）
  → [领队: runDelegationLoop]
  → finalizeDone（结果 + snapshotGitAfter + 通知）→ done
```

### 4.2 委派子任务（含 worktree 生命周期）

Worktree 代际约定：每棵成功创建的托管 worktree 都在其 common Git dir 注册 admin 目录写入唯一 `agentdeck-generation`，并把同一 `generationId` 持久化到 owner metadata；池化复用保留该代际，不能因路径/分支同名而继承旧 owner。自动回收必须同时核验仓库、托管路径、完整注册（含有效 `HEAD`）和代际标记；旧代 metadata 缺代际、标记缺失或不匹配、注册不完整时只报告并保留，不能清目录或分支。普通无 owner metadata 的目录/注册仍只报告不回收；唯一例外是 `.agentdeck-merge-*` 施工脚手架，其可在无 JSON sidecar 时凭有效注册与代际标记回收，且集成分支仍受保护。嵌套 worktree 的注册盘点始终从真实 common Git dir 读取，注册-only 残留在重启清扫报告中可见。

```
delegate 标记 → 目标解析（限 subordinates，名字/平台 id 忽略大小写）
  → sanitizeChildPrompt（绝对路径→相对，防改错目录）
  → createWorktree（.agentdeck-worktrees/<taskId>_cN，记录 owner/base SHA/branch/cleanup metadata）
  → 子单基线回放（领队未提交增量 → 私有 index add -A → write-tree → commit-tree（parent=子
    基线 sha）→ 子 worktree cherry-pick --no-commit + reset --soft 推进子分支；领队工作区与用户 index 保持不变，回滚/回收失败明确核验并留痕；
    无增量零开销跳过；体量闸 2000 文件/200MiB/软链，未跟踪盘点（ls-files）超时即拒单，
    超限或失败一律具名拒建单回灌原因）
  → 子任务入队（worker 并发通道）→ 独立执行/日志/权限
  → 终态（含 failed）即 commitAll 落盘到工作分支（nothing silently discarded，不等集成期；
    cancelled 例外，现场原样保留）
  → 终态全文双落：完整 result → ① 领队 Issue 评论（addComment 返回 null = Issue 不存在，
    必须降级任务事件通道留痕）+ ② 领队 workdir/.agentdeck-reports/<单号>.md（info/exclude
    忽略零污染，文件头带 runId 防串轮；二层领队落自己的 workdir）
  → 终态回灌（C 保底，零截断）：结构化条目（单号+状态标题；done 单 result ≤2000 码点 →
    原文整段回灌，超界正文不放原文；标 summary 的单在双落后追加总结轮——子单会话 ≤1000 字
    压缩总结，采纳则前置「以下是队员总结（非全文）」作回灌体，失败/不支持续轮/仍超长回退
    并注明；git 改动小节=对子分支基线（回放后即回放提交）的全部改动，分支/name-status/stat/
    diff 摘要，≤2KB 按字节计，围栏包裹+协议字面量序列内部破坏，超限留截断标记；全文入口指引）
    ——任何路径不做切片、不留 result 截断标记，全文由双落通道携带
  → 领队对每个 done 单输出 <review> 审核结论
  → 循环结束后：commitAll → merge 进集成分支（只计 HEAD 真实前进，Already-up-to-date 不计入）
     （基线=集成分支自身时在领队托管 worktree 内就地 merge——前置校验 owner 归属 + 工作副本
       干净，不干净/归属不符拒绝并保留现场；临时检出同分支会被 git 拒绝）
  → 集成成功即回收子 worktree + 删工作分支（失败/冲突保留现场）
  → branchDiffSummary 总 diff（续链轮以本轮集成起点 sha 为基，快照记录采集时点的分支
    HEAD）→ 领队任务 gitStat/gitDiff（本轮无净新增时省略证据键，上一轮证据保留；
    finalizer 跨轮保留直接观测集成分支 HEAD 与快照 headSha 一致才重盖时间戳——部分
    失败轮（分支已前进但不写证据）的过期 diff 拒绝重盖为本轮证据）
  → 首次集成成功：createWorktreeAtBranch 建续链 worktree 检出集成分支；切换前把领队留在
    原目录的未提交改动摘录收编进本轮证据；operation 释放后立即落盘 workdir 归属（拆两步
    消除放弃窗口，落盘失败回滚目录、分支保留；无改动早退/集成失败不切换；用户工作区不动）
    → 换基线后 followUp 强制 resume 重建会话（会话绑定 workdir，直续会跑旧目录）
兜底回收：tasks:delete 连带回收名下 worktree（含领队续链 worktree，集成分支随显式删除回收——
          唯一允许删集成分支的路径）；启动时 sweepWorktrees/pruneWorktrees 只自动清扫 owner
          metadata 与仓库、路径吻合的已删任务 worktree、merge 脚手架，以及已确认所属进程退出的池条目。
          无归属侧车的干净树或仅注册残留也进入 failed 报告并保留；扫描从 Git common dir 盘点注册，
          可报告目录或分支已不存在的残留。脏目录、冲突现场和 manualKeep 标记 fail-closed 保留并记录原因；
          续链集成 worktree 的保留判定只按 owner.integration.branch 认归属（领队任务存在期间清扫保留，
          且清扫路径绝不删集成分支）。
```

并行派单在异步建树前预留子单编号，避免同名分支/目录碰撞。池化只复用干净的托管树：目标分支/目录已存在时拒绝接管，复用前清除上一单的忽略文件（保留 AgentDeck 系统目录）；显式删单按原任务归属回收，重启后只有池所属进程被确认退出的条目才由清扫回收；缺失进程身份的旧元数据保守保留。`sharedWorkspace` 只表示共享目录的只读协作提示，不提供文件系统级只读保障。

归池容量：同一进程内每仓最多保留 2 棵空闲树，容量检查、detach、元数据归池和登记整体受仓库级归池锁保护。锁顺序固定为 worktree 路径锁 → 仓库归池锁，持仓库锁时不再获取路径锁；取池只删除条目，不持仓库锁。容量已满或归池失败时走既有回收流程，不登记空占容量的条目，原有 owner 和 generation 核验继续生效。

建树失败若无法证明目录、注册或分支归本次尝试所有，一律保留现场并具名留痕，不接管或清理并发创建的资源；启动清扫遇到缺失/不匹配的 owner metadata 时同样只报告，不以目录名、终态租约或“干净”状态推断归属。此类遗留需人工先用 `git worktree list --porcelain` 对照目录、注册与分支确认归属；确认是失效注册后再执行 `git worktree prune`，确认是可丢弃目录后再显式 `git worktree remove`，不得对未知分支自动删除。普通非 Git 工作区允许共享降级，现存但损坏的 .git 元数据按探测错误拒单。

#### 4.2.1 领队等子任务：统一等待原语（`execution/child-wait.ts`）

领队等自己派出的子任务到终态，只有这一个出口（`waitForChildTasks`）：委派循环等队员子单、只读调查等报告都从这里走。此前它们各写一个轮询、策略互不相同——普通派单无上限，只读调查写死 10 分钟、到期把「超时」当报告回灌，子单却继续跑完，结果再也送不回领队（2026-12-15 现场 `iss_t_mxodj7wi`：审码 13 分 46 秒出完整审查，领队已被唤醒并自查收场）。

- **不设固定时限**：子任务没到终态就一直等。子任务真卡死由它自己的回合空转看门狗判成终态，等待方自然被唤醒；等待方另设固定时限，只会在子任务仍在正常推进时提前收场。
- **总上限只做兜底**：`execution/wait-policy.ts` 的 `waitTotalCapMs`（默认 4 小时，`AGENTDECK_BG_WAIT_CAP_MS`）与 CLI 后台任务等待同源。到点以 `capped` 结束，调用方如实告知领队并安排迟到回灌，绝不伪装成结果。
- **出口带类型**：`settled` / `woken`（提前唤醒，如任一终局失败先行回灌）/ `capped` / `inactive`（运行归属已失效）。`onWaiting` 在进入等待、在途数量变化和结束时回调，挂起态（`Task.suspended`）与让出调度槽都挂在这里。
- **调查回执带类型**（`InvestigateReceipt`）：`report` / `failed` / `pending` 分流，时间线只有真拿到报告才写「调查结果已回灌」；生产处理器是 `runner.createInvestigateHandler`（`index.ts` 只留一行接线，smoke 可直接覆盖）。
- **迟到回灌**：调查子单建单时落 `investigation` 标记，报告送达领队后写 `delegateDeliveredAt`。带标记、已终态却从未送达的调查，在领队下一次续聊时整篇随消息送达（`lateInvestigationNotice`），只送一次。标记只由 `spawnInvestigateChild` 写入——不能按「`suppressIssue` + `trigger=meeting`」的形状猜：专项咨询子单形状相同，升级前的旧调查也没有送达记录。

同一原则的另外两处各自留在原层、不并入本原语：回合空转看门狗按「有事件续命」判停（`execution/execution-kernel.ts`）；zcode 适配器的回合裁决上限按「静默」判停——回合期间每条事件重置计时，静默满上限才裁决（`backends/zcode.ts`）。

### 4.3 权限确认（非 yolo 模式）

```
后端 onPermission → runner.askPermission（5 分钟超时自动 deny）
  → IPC task:permission → UI 横幅 → respondPermission → 选项回传后端
```

### 4.4 阶段接力与自动化

- **`<continue>` 接力**：领队/长任务在阶段边界输出 `<continue>` 简报 → `attachContinue` 在同一 Issue 上创建后继任务（`continuesFrom` 指向前任，新会话硬切，简报自包含）→ 触发来源记 `handoff`。目标模式循环天然跟随这条链。
- **自动化**：主进程 15s tick 扫 `automation-store`，到期即以 `autopilot` 触发创建任务（`output: 'run_only'` 时 `suppressIssue`，只留执行日志不建 Issue）。

### 4.5 重启恢复

- 悬挂的 running 任务加载时标为 failed 并提示重跑，不再永久"执行中"
- 委派任务重启后：领队任务标 failed（子任务结果已保留），可单看/重跑
- 目标模式：active → `waiting_user`，需显式 continue，绝不静默续跑
- worktree：`sweepWorktrees` 后台清扫上次会话遗留（不阻塞启动）

---

## 5. 可靠性设计

| 机制 | 防什么 |
|---|---|
| 流式看门狗（zcode 单回合 300KB / CLI 总量 5MB + 10 分钟空闲）+ onHeartbeat 续命 | 模型退化循环；长思考/后台子代理被误判超时 |
| 子进程 stderr 尾巴随错误抛出 | 真实失败原因被吞（曾导致 node:sqlite 排查困难） |
| store 原子写（tmp+rename）+ seq 从文件尾恢复 | 中断损坏与日志重复 |
| launchHandles 启动即注册 + per-session 进程树终止 | 一次性 CLI 在 session 返回前无法取消/杀错进程 |
| onSessionId 首次知晓即持久化 | 首轮 429 后无法续会话 |
| 集成"无合并不报成功" | 误报（实测绝对路径导致空合并仍报成功） |
| sanitizeChildPrompt | 领队指令带主仓库绝对路径，队员改错目录 |
| worktree 三处回收（集成后/删任务/启动清扫）+ removeWorktree 守卫（只动 `.agentdeck-worktrees/`，从 worktree 内解析主仓库根再移除） | 隔离副本无限累积；误删共享主目录工作区 |
| followUp 放行 done/failed/cancelled | 取消目标后 Issue 被卡死、无法继续手动推进 |
| goals:delete（非终态先停任务再级联删 runs/checkpoints）+ goals:deleted 广播 | 旧目标永久占据面板、无法重新开启目标模式 |
| 退出码/非零即失败 + 无输出判失败（opencode） | 静默假成功 |

### 5.1 存储读路径框架（内存权威文档 + 磁盘身份失效）

TaskStore/IssueStore 的读路径不再是「每次全量读盘重解析」：装载一次后持有内存权威文档，以索引文件磁盘身份（dev:ino:size:mtimeMs 复合键，原子写必换 inode）判失效——他进程（sidecar）写盘即失效重载，本进程落盘在 saveIndex 内同步换新身份。三条配套合同：

- **只读快照**：`get()/list()/documentForProjection()` 返回的对象与缓存共享，调用方**只读**——任何改动必须走事务；事务内部走 `structuredClone` 私有副本，中途抛错丢弃副本即回滚（等价旧的「全量重读即回滚」语义）。
- **延迟索引的计数真值**：纯事件追加事务不落索引（延迟到后台 flush），退出时把 JSONL 派生的 eventCount 吸收进缓存；`get(id)` 缓存命中仍做单任务对账（一次 stat），兜住他进程「只追加 JSONL、索引未落」的窗口。`list()` 缓存命中零扫描。
- **回执失败回滚**：TaskStore flushSnapshots 与 IssueStore 投影回执都是「先删文档字段、再写盘」——写失败必须回滚内存字段，否则缓存带着「已回执」假象，重试路径会永久跳过回执。

启动次序配套（app:ready 屏障）：窗口先建、渲染层先画壳，数据面（sidecar 握手、store 水合、对账、IPC 注册）完成前 preload 的 invoke 封装层统一排队；初始化中途失败由 finally 放行屏障，渲染层拿到真实错误而非假死。

---

## 6. 已知限制

- dsh 工具活动不上 ACP 协议（committed assistant 消息有流式；纯工具长跑静默期靠固定回合预算兜底），也不能当领队
- dsh ACP 仅新建会话：应用重启后无法按 sessionId 恢复（会话随服务进程存亡）
- 领队自己动手的改动留在主工作区（不自动提交，设计使然）
- 委派最多 3 层、单领队循环最多 6 轮、全链最多 8 轮；不支持无上限递归派发
- 日志无虚拟滚动（单任务万级事件才需要）
- Windows 沙箱限制：codex 必须 bypass（workspace-write 下命令执行会失败）
- 未做多显示器/DPI 与国际化（界面中文）

---

## 7. 渲染层与领域边界

渲染入口保持 `TaskDetail` 兼容组件，但职责已拆到独立模块：

- `renderer/src/hooks/useTaskEvents.ts` 负责事件订阅、按 `seq` 归并、权限响应和回退刷新（`onEventsInvalidated` 触发全量重拉）。
- `renderer/src/hooks/turnModel.ts` 负责把 `TaskEvent[]` 转为回合模型；流式文本与重复 `final` 只保留一个最终消息。
- `renderer/src/hooks/useIssueDetails.ts` 负责 Issue、Run、Comment 查询与更新。
- `renderer/src/components/task/` 提供 `TurnTimeline`、`PermissionPrompt`、`RunHistory`、`CommentPanel` 和 `GitSummary`。
- `renderer/src/task-service.ts` 是任务操作到 Bridge command 的单一入口。
- `App.tsx` 侧栏路由：Issue（默认）/ 看板 / 会议 / 目标 / Agent / 自动化 / 技能 / 用量 / 设置；Ctrl+K 命令面板可搜索任务、跳页与切主题。

领域边界为 `Issue -> Run -> Task`：Issue 是用户工作单元，Run 是一次面向 Issue 的执行投影，Task 是本地 CLI 兼容记录；`ExecutionRecord` 由 `shared/taskflow.ts` 提供唯一映射。任务状态转换（含看板拖动的 `validateMove`）、Issue/Run 状态派生均集中在 `shared/taskflow.ts`。

`tasks/tasks.json` 使用 `{ schemaVersion, tasks }` envelope。`migrateTaskIndex` 显式处理版本 0 数组和当前版本，旧字段迁移与坏记录过滤是幂等的，未来版本会拒绝加载。

## 7.1 目标模式 v2：Issue 内自动推进（Goal-based Loop）

目标模式 v2 不建立独立「目标」页或合成 Issue（`iss_goal_xxx`），而是**在真实 Issue 内开启**，按 Loop Engineering 的 Goal-based loop 理念自动推进。`Goal` 层作为持久化状态脊柱叠加在 `Issue -> Run -> Task` 之上，不替代该模型：

- **目标绑定真实 Issue**：`GoalCreateInput.issueId` 必填。开启即「收养」该 Issue 当前最新 Task 作为阶段任务：无 Task → 建首个（prompt 末尾注入目标模式块，startNow 即入队）；有 Task → 登记为当前阶段任务，startNow 时按其状态启动（queued/running 等执行、done/failed 走续聊回灌）。循环跟随 Issue 最新任务（天然含 `<continue>` 接力产生的 handoff 任务），不再只认自己建的任务。
- **自省自推直到完成条件达成**：每轮 Task 终态（含失败/取消）→ 解析 checkpoint envelope 落盘 `GoalCheckpoint`（runId 幂等，状态脊柱）→ 预算扣减与护栏决策 → 续轮**优先同会话续聊回灌**（`continueTask` = `runner.followUp`，不重开上下文）；后端未注入续聊或 Task 无 `sessionId` 时**兜底新建 Task**（prompt 与首次推进同一构造器：目标 + 上次 checkpoint 简报 + 完成/停止条件 + 目标模式协议块——新会话看不到之前的上下文，见 [PROMPTS.md](PROMPTS.md) §2.1）。
- **完成判定可验证**：checkpoint 的 `completedConditions` 由 agent 逐条对照完成条件原文填写（不靠 prose 撞子串）。全部达成的那一轮 → goal completed，经 `finalizeIssue` 把 Issue 自动归档 done；预算耗尽 → blocked、停止条件命中 → waiting_user、连续失败超限 → failed，均停下并写明原因。
- **委派单 maker/checker 审核流**：委派结果回灌后，领队（checker）须对每个 done 单输出 `<review of="#单号" verdict="pass|fail" note="…"/>` 结论——pass → 对应 Issue 看板状态置 done（自动归档）；fail → 置 blocked 并由领队下一轮改派或自行修复；未出结论的单保持 in_review（人工兜底）。写回复用 `issue-store` 的 `updateWorkflow`/`statusOverride`，审核得到的 done 不会被后续状态投影翻回。
- **预算与护栏**：运行/时长预算、停止条件保留 v1 语义；连续非重试失败由 `Goal.failures`（持久化）计数，`failures < 2` 自动续轮（回灌带失败上下文），≥2 → goal failed。重启恢复仍为 active → waiting_user，需显式 continue，绝不静默续跑。
- **可清除**：`GoalPanel` 标题栏「清除目标模式」任何状态可用——非终态目标连带取消在跑任务，随后 `GoalStore.delete` 级联删 runs/checkpoints、`goals:deleted` 广播摘除 🎯 徽标，面板回到可重新开启的空态。
- **持久化与接线**：`goal-store.ts` 写 `userData/goals/index.json`（与任务存储同样 tmp+rename）；`goal-controller.ts` 拥有生命周期、预算、checkpoint 与续轮决策，复用 TaskRunner 的创建/队列/取消/权限边界。主进程经 `ipc/goals.ts` 注册 `goals:*` handler，更新推送为 `goals:updated` / `goals:deleted`。
- **渲染层**：无整页目标视图；`components/goal/GoalPanel.tsx` 嵌入 TaskDetail 侧栏（开启对话框、状态 chip、轮数预算、checkpoint 历史、暂停/继续/取消/清除）；BoardView 给非终态目标的 Issue 卡片加 🎯 徽标。

## 8. 测试与验证基线

高频回归入口：

| 命令 | 覆盖 |
|---|---|
| `npm run smoke` | runner 状态机：完成/续聊/取消/失败/超时/迟到 session 隔离 |
| `npm run smoke:goal` | 目标模式：Issue 收养、checkpoint envelope 完成判定与 Issue 自动归档、预算/停止条件/连续失败护栏、重启恢复、无续聊新任务兜底、remove 清除 |
| `npm run smoke:skills` | 共享目录技能库：CRUD/导入/安装同步/逃逸校验 |
| `npm run smoke:extensions` | 扩展模块：MCP/Hook 库、三 CLI 配置装/卸与 .agentdeck-bak 备份、codex TOML 块操作、插件盘点、扩展源仓库（本地 git fixture，不联网） |
| `npm run smoke:delegate` | 委派循环（假后端）：多轮派发/剥离/集成/worktree 回收/取消 + 单号报告与 `<review>` 审核 |
| `npm run smoke:stage7` | typecheck + stage6（taskflow/turn-model/migration/issues）+ smoke + goal 串行 |
| `npm run smoke:all` | 全量矩阵：上述全部 + 事件日志/权限/执行服务/IPC 校验/CLI 错误/git 错误/迁移/失败分类/diff/重试/flow/resume/自动化/用量分析/model/continue/round 等 25 个纯本地套件串行 |

专项套件（均 `npm run smoke:<name>`）：`event-log` `permission` `execution-services` `ipc-validation` `final-dedup` `zcode`（真实回合）`clis`（claude/codex/opencode 真实回合）`cli-errors` `git-errors` `migration` `failure` `diff` `retry` `flow`（交接备注/parked/手动启动）`resume` `issues` `automation` `runtime-analytics` `taskflow` `model` `continue` `round`（幻影吞单/round 标记/continue 简报）`turn-model`。

真实 e2e：`npm run e2e:delegate`（GLM 领队自发派 Claude/OpenCode + 集成分支）。

打包：`npm run dist`（NSIS）；开发：`npm run dev`；类型：`npm run typecheck`。

## 9. 会议执行隔离与删除屏障（阶段 1 源码增补）

实施方案见 `docs/plan/team-meeting-issue-v2.md`。本节聚焦阶段 1 的执行层；阶段 3 页面与阶段 4 验收见后续章节及方案交付记录。服务器提供新版本不等于用户现用安装版已经完成升级。

- **可信归属**：`Task.meetingId` 与 `meetingTaskRole` 独立于委派父子关系，随任务索引落盘。成员会话按 `(meetingId, agentId)` 在 `AgentSessionRegistry` 中隔离，工作目录来自会议容器；普通咨询办公室和不同会议不共享执行会话。
- **公开投影**：`src/shared/task-visibility.ts` 统一过滤看板、Issue 列表与命令面板。容器可见，办公室、成员和调查内部单保留在执行目录供侧栏和调度查询，但不会投影成额外公开卡片；普通委派子单保持可见。
- **控制器边界**：会议容器只镜像状态，不运行普通 assignment。停止先持久化状态和执行代数、撤销调度，再调用 `TaskRunner.terminateTask`；晚到发言不得发布评论或启动下一位成员。普通任务 IPC 与 scheduler 共用会议 guard，避免停止后的续聊、排队和自动重试复活执行。
- **严格退出证明**：终止目标固定到捕获的 Run、执行 owner、启动句柄与会话。等待后代、在飞执行和按 Run 范围登记的晚到会话回收；失败或超时保持可重试句柄，不把清空内存映射当成已退出。`terminatedRunId` 只在确认退出后落盘，重启发现没有退出证明的历史会议执行时保留记录并报错。
- **平台关闭**：OpenCode 单会话 abort/delete 的拒绝结果必须传播；关闭失败不能提前消费本地 server 租约，重试并发合并。共享服务和独立咨询不能被某场会议的停止操作误杀。
- **数据清理**：删除意图先落盘，停止成功后才清理；回收工作树校验捕获的任务执行与 owner/generation，事务删除再次核验。仅清除带可信会议来源的评论；共享历史不强删，部分删除在重启后继续完成，Issue tombstone 防止晚到投影复活。

新测试 `smoke:meeting-lifecycle` 与 `smoke:meeting-termination` 已加入 `smoke:all`，分别验证归属/停止/删除恢复与平台退出屏障。既有委派、worktree、咨询和普通 runner 回归仍需同时通过。

### 9.1 独立会议阅读模型（阶段 3 源码）

`MeetingDetail` 组合共享 PageHeader、Markdown、SideDock 和只读 WorkerPane；它不复制 TaskDetail，也不读取兼容评论拼装正式讨论。`useMeetingTurns` 用全量固定水位分页初始化，之后仅按版本追增量；`MeetingTurnsController` 原子提交分页结果，以稳定发言 ID 合并旧序号的状态/正文更新。

公开界面目录通过 `meetingViewState` 汇入稳定 `meeting:<id>` 根，连通创建、搜索、Issue 最近/已打开、看板、页签及容器 focus；容器删除的历史仍可按权威会议与 Issue 显示。目录中的显示用 Task/别名只用于导航，不落库、不执行、不改普通委派父子关系。会议列表读取失败时仍维护普通任务拓扑、隐藏新旧内部 focus，并保留未解析会议入口供宿主重试；独立咨询办公室不吸入会议。

`meetingSelection` 按会议保存成员、旧发言与固定/跟随模式；手动选择退出跟随，正式发言才能驱动跟随，广播不会打开用户关闭的侧栏。执行区必须使用权威 Task/Run/Turn；Run-only 调查只在精确匹配任务快照时展示其状态，未知历史状态不由单个回合的最终消息推断。宿主为会议回调事件捕获并写入 execution 身份戳，提供方不能改写这一关联；日志和工具预览在所选范围内只读，不读取当前工作树 diff。

本节描述正式会议阅读模型；迁移、性能、安装副本及发布结果见阶段 4 交付记录。发布记录只证明指定产物及发布入口，不代替用户实际升级后的生产状态核验。

### 9.2 团队会议 v2 流程引擎（阶段 A 后端）

规格见 `docs/plan/meeting-v2.md`。主进程会议调度从旧版三角色串行质辩（汇报/质疑/答辩/综合）替换为有上限的四阶段模型：`opening（全员并行）→ triage（主持人归纳）→ [rebuttal（仅分歧涉及方并行）→] verdict（主持人定稿）`。

- **纯函数协议层（`src/main/meeting-protocol.ts`）**：零 electron 依赖，承接四阶段 JSON 严格解析（行首 ` ```json ` 围栏优先、未闭合或多块歧义保守拒绝；仅 `text` 非空共识与 `question` 非空分歧的 `covers` 有效；`disputes` 支持可选 `needsChair`）、宿主阻塞编号台账（`B1/B2…`）与去向追踪（`blocking`）、漏报阻塞自动补登（`D1/D2…`）、未知/重复 `agentId` 清洗、`recommendationDefersToChair` 兜底识别推给用户的建议、宿主唯一权威计算分歧状态（`needsChair` 不可被各方 `accept` 关闭）、`buildRuledHeadline` 裁定结案标题更新、`mergeRuledDecisions` 确定性保留主席裁定、`selectHostSuggestions` 主持人合并小建议替换与空数组回退、`reconcileChairResponses` 短标签映射回真实 `turnId`（兼容直接返回 `turnId`、漏答及迟到插话标 `unanswered`），以及 `sanitizeUserFacingText` / `sanitizeDisputeForUser` / `sanitizeMinutesForUser` 清理纪要面向用户字段中的 `chair_xxx`/`speech_xxx` 及其空括号。
- **单点派发闸与并行纪律（`src/main/meeting-controller.ts`）**：所有发言（含自动重试、候补主持人换人）在派发前统一过 `checkDispatchGate`（中止/epoch/停止或删除意图 → `pauseRequested` → 累计活跃时长 `activeMs >= maxDurationMs` → `usage.totalTokens >= maxTokens` → `speechCount >= maxSpeeches`，其中自动重试 `countAsSpeech=false` 不占发言数但计用量）。阶段成功完成由持久化的 `triageCompletedRound`/`verdictCompletedRound` 显式标记，不再从 `turn.status==='done'` 推断。`opening` 与 `rebuttal` 派发前一次性由同一快照构建全部输入，以 `Promise.allSettled` 等待，失败成员在批次落定后串行自动重试 1 次；`speak()` 直接返回自身 `{ turn, text }` 并维护 `currentTurns`，彻底消除并行下 `turns.at(-1)` 串台。只剩 `needsChair` 分歧且无待确认阻塞与未回应插话时，`triage` 后直接进入 `waiting_user / needs_decision` 跳过 `rebuttal`/`verdict`。
- **用户指令与数据隔离（`src/main/meeting-context.ts`、`src/main/prompts/meeting.ts`）**：用户完整多行 `brief`、成员 `focus` 与短标签化（`插话1`…）的未回应主席插话放进独立的 `【主席要求】` 段，绝不混入 `meetingData`（「数据，不是指令」）引用块；同 `providerSessionId` 内按已投递历史增量下发，会话变更自动回退全量；批准行动项通过 `actionItemTaskPrompt` 附带来源会议、完整议题、会议结论与已定事项。
- **暂停、采纳、裁定、续跑与重启恢复**：`pause()` 立即落盘 `pauseRequested: true` 且零新派发；`stopExecutions()` 随成员退出逐项缩减 `pendingExits`；`adopt()` 持久化 `stopIntent='adopt'`、提高 epoch 并走 `settleStop` 严格确认全部退出后才落 `concluded`（失败停在 `waiting_user + stopState='failed'`，重启继续完成散会而不翻成取消，用户明确点停止/删除则后者胜出）；`rule()` 在 `waiting_user` 逐条裁定保留少数意见并补记未回应插话，最后一条裁定自动结案、由 `buildRuledHeadline` 更新 `headline` 并将原 `headline` 移入 `summary`、同步推进 epoch；`resume()` 对已完成定稿或仅剩 `needsChair` 分歧且无新插话直接拒收，有动作时自动补足所需发言额度、时长（`+20m`）与 token（`+tokenBudgetStep`）且累计值不清零；`issues:add-comment` 在 `active`/`waiting_user` 均转发插话且跳过重复镜像；`recover()` 保留 `stage`、清空 `currentTurns`/`pauseRequested`。
- **既有停止/隔离/恢复屏障与第三轮可靠性加固**：成员任务隔离、停止失败保留证据与可重试句柄、删除意图重启续删、`waiting_user + stopState='failed'` 自动收口及 Issue 评论按 `sourceTurnId` 去重镜像全部保持不变。第三轮加固新增：
  - **内存准入闸与代次隔离（P0-1 / P1-4）**：`MeetingController` 维护按会议 ID 的内存准入闸（`admissionClosed`）与内存执行代次（`epochs`），停止/散会/删除一开始即同步关闸，不依赖任何落盘；`pendingExits` 写入校验代次且抛错只记日志；权威状态写失败先完成终止再重试写入，仍失败返回 `ok:false` 并保持关闸供重试。旧会议升级记录 `v2StartRound`，防止 `opening` 中途散会误采升级前旧纪要。
  - **可释放等待与准备阶段可中断（P0-2）**：`speak()` 竞争会议释放信号（停止/散会/删除/批次时长定时器到期均立即解除等待、丢弃晚到结果且零 unhandledRejection），调度器退出（`waitForRun`）与成员退出确认（`terminateTask`）并行分开结算；`AgentSessionRegistry` 的锁等待/首回合等待/续聊均受 `AbortSignal` 约束；`TaskRunner.followUpInternal` 准备阶段（分诊/集成基线/工作区上下文/MCP 准备）与 `claimInvalidationWaiters` 竞争并在每处 `await` 后复核归属与会议守卫，同时 `beginRun` 同步过户空闲常驻会话的 `router.lastClaim` 避免准备阶段终止误报替换执行。
  - **等待保活、后台复查与严格会话失效判定（P1-1 / 试开前收尾 / 试开后修复）**：自然进入 `waiting_user` 时，已返回成员经 `TaskRunner.detachTaskSession` → `ExecutionKernel.detachTaskSession` 调用 `detach()` 并经 `parkRetiredSession` 挂入退役台账（不计入 `isIdle()`），仅未返回成员走严格 `terminateTask`；当全部发言已返回且仅保活释放首次超时（如 Windows 上 ZCode `taskkill /T` 较慢）时，`MeetingController` 不立刻判 `stopState='failed'`，而在后台按执行代次有界复查（总计约 15 秒；`ExecutionKernel.detachTaskSession` 在二次调用时接续等待或重试释放台账中的条目），确认退出即安静清理、仍未退出再标 `stopState='failed'`，复查期间可正常查看与插话，用户点击继续/散会/停止/裁定结案时由 `bumpEpoch` 立即作废复查（真正停止、散会、删除仍严格确认退出）。停止/散会/删除/结案/裁定结案时 `TerminationCoordinator` 识别退役台账并彻底关闭。续聊/会议的会话失效判定统一收敛至纯函数模块 `src/main/session-errors.ts`（`isSessionInvalidError`），`runner.ts`（不再因 `!state.session` 把启动阶段临时错误判成会话失效）与 `meeting-controller.ts` 共用：仅明确表示远端会话不存在/已销毁/谱系失效/格式无效时清 `sessionId` 单次全量重建，503/429/模型 404/超时/鉴权/配额/网络/本地关闭等一律保留原 `sessionId` 走串行增量重试。`settleStop` 收口成功后同步清空 `stopIntent` 并在非删除态释放内存准入闸，确保 `waiting_user + stopState='failed'` 下 `resume`、`adopt`、`cancel` 均畅通无残留。
  - **结案后容错、正文复用与阻塞确认（P1-2 / P1-3）**：`concluded`/`waiting_user` 落盘后纪要/镜像/用量写错只记日志并标待补，`recover()` 幂等补发缺失纪要且启动续跑优先解析已 `done` 的归纳/定稿正文；被共识覆盖的非主持人阻塞意见由提出者并入 `rebuttal` 确认（`accept` 标 `confirmation='accepted'`，纯确认全接受直接结案跳过 `verdict`；`hold`/漏答/失败转 `open` 分歧标 `confirmation='held'`；主持人自提标 `'self'`），被分歧覆盖的阻塞意见缺失提出者立场时由宿主补齐。
  - 新增真实执行层冒烟 `smoke:meeting-runner`（真实 `TaskRunner` + `AgentSessionRegistry` + `TaskStore` + 假服务端后端，已纳入 `smoke:all`）。

### 9.3 团队会议 v2 界面（阶段 B 渲染层与试开前收尾）

视觉基准见 `docs/plan/meeting-v2-prototype.html`，所有颜色与字阶严格消费 `tokens.css`（`check:design -- --check-baseline` 保持 0 违例）。

- **共享创建表单（`meetingParticipants.ts`、`MeetingParticipantPicker.tsx`、`polish/meeting-create.css`）**：`WorkspaceView`（含 `QuickCreateModal` 复用）与 `MeetingPanel` 共用同一 2–5 人成员选择组件，排除系统内置 Agent 与 `dsh`（不限队长），支持关注点（≤500 字）、单主持人切换（移除主持人由首位接任）、重复成员禁用与校验拦截、动态显示 `2N+2` 发言上限，并按模块级草稿在切页重挂后保留议题与席位；两个入口均将完整多行 `brief` 与截断单行 `topic` 一并送入 `meetings:create`。`captains.ts` 因仍被 `TransferIssueModal.tsx` 引用而保留。
- **详情阅读与裁定闭环（`MeetingDetail.tsx`、`meetingViewState.ts`、`meetingSpeech.ts`、`polish/meeting-detail.css`）**：
  - 布局自上而下为「页头标题与用量 → 一句话状态（`role="status"`）→ 并行成员网格 → 结论卡 → 发言记录（有结论默认折叠、进行中默认展开）→ 底部插话框」；页头仅展示阶段、发言计数、累计 tokens（`tokensReported=false` 前缀「至少」）与用时，不暴露发言水位或输入上下文版本。`rebuttal` 阶段仅剩阻塞意见确认项且无未决分歧时，状态行写「正在请提出者确认意见是否已解决」（阶段标「意见确认」），不写成分歧回应。
  - 成员卡结合 `turn.speaker` 与 `agents.list()` 解析实名，支持 `currentTurns` 多人并发计时、`pendingExits` 退出进度（`stopState='stopping'` 且 `pendingExits` 尚未写入时显示「正在确认退出」，绝不显示「已退出」）与 `absentees` 缺席标注，点击仍打开右侧 `SideDock`（`MeetingMemberPane`）。
  - 结论标签由共享纯函数 `meetingResultTag` 统一推导（`MeetingDetail` 与 `MeetingCard` 共用）：仅 `status==='concluded'` 且 `outcome==='consensus'` 时显示「已达成共识」，进行中显示「讨论中，尚未定稿」，已取消/失败显示「会议未完成」，旧会议无 `outcome` 显示「历史纪要」；阻塞意见去向由共享 `blockingResolutionLabel` 按 `confirmation`（`accepted`/`self`/`held`/未结束待确认）准确展示。
  - 停止受阻出路：`waiting_user` 且 `stopState==='failed'` 时仍提供「继续（遵守既有禁用条件）」「按现在的结论散会（`stopIntent==='adopt'` 时写成「重试散会」并作主按钮）」「停止（确认框写明会议会标为已取消、行动项将不能再批准）」；`cancelled` 且 `stopState==='failed'` 时只显示「重试停止」。
  - `pauseRequested` 立即展示暂停提示并隐藏暂停按钮；`waiting_user` 且 `verdictCompletedRound === round` 且无未回应插话时禁用「继续」并提示，预算触顶提前说明发言/时长/token 追加额度；「按现在的结论散会」先确认保留未决分歧再走 `meetings:adopt`；插话在 `active` 与 `waiting_user` 均可用并保持草稿修订号与跨会议隔离。
  - `meetingSpeech.ts` 隐藏发言末尾匹配的 v2 协议 JSON（不误删普通代码块；正文为空时回落可读立场/回应/共识），`purpose === 'minutes'` 转为摘要而非贴入原始 JSON；原文在 `MeetingMemberPane` 折叠区与精确过滤的只读 `WorkerPane` 中保持可查。旧会议（无 `flow`）可读并显式渲染 `decisions`。
- **浮窗与全域同步（`MeetingCard.tsx`、`MeetingMemberPane.tsx`、`missionTreeModel.ts`、`BoardView.tsx`、`TaskDetail.tsx`）**：浮窗卡片与详情页共用 `meetingResultTag` 与停止受阻按钮/确认文案，展示精简状态、发言进度、结论摘要与未决分歧数，经「打开会议」进入详情页裁定；全局移除「第 x / 6 轮」「三队长」「串行」与 emoji 文案，统一按阶段与 `meetingPresentation` 描述。`smoke:ui-meeting-browser` 固化旧会议及 v2 六场景（并行发言、等待确认、等你决定、停止受阻含 `stopIntent='adopt'`、已取消、达成共识）与 520px 窄窗无横向溢出检查。


## 12. 会议旧数据迁移、长历史及隔离发布（阶段 4）

- 索引继续使用 schema 1，旧发言的 sequence/version/publicVersion 保持缺省读取为 0；会议级缺失水位物化为 0，部分升级数据则从权威发言取最大水位。不改变旧办公室、调查、容器或 Issue 的归属，不因缺容器创建普通执行或默认恢复旧 active 会议。
- 第一次迁移写入前原字节备份到 meetings/index.pre-migration.json，经独立临时文件和同目录原子链接发布；不覆盖既有备份，并校验备份可读。备份或迁移失败保留旧数据可读、禁止全部索引/正文/删除写入，修复故障后 reload 重入。未知 schema 不用陈旧 .bak 自愈覆盖，失败 reload 同样阻止后续写入。
- 备份是会议索引的升级前证据，不是全应用回退快照。schema 1 可解析不等于旧执行/退出屏障兼容；实际升级前须停机并备份完整 userData（会议正文、任务/Run、Issue、事件、设置及热更指针）。回退需单独验证目标版本和该快照，不只翻旧 hot 指针，也不直接用旧索引覆盖已推进的正文。
- 公共包装配只完整序列化两次，中间精确核算 JSON 转义后的正文与审计增量；完整正文不被压缩结果改写。列表/广播保留轻量索引，正文继续分页加载。1000 条历史即使正文略去，其元数据也可能超过默认 32000 字符预算；明确报超限并保留来源审计，不扩大生产配额或无声丢掉来源。
- EventLog 锁争用的同步 owner 探测可能跨过 250ms 期限；返回后先重试一次已释放锁，仍争用才按原期限拒绝。不扩大期限，不把 live/unknown 当成 dead。sidecar 使用既有原子 JSON 写入；启动持久化失败等待子进程退出，未确认保留句柄并阻止再次启动。普通重连握手失败也不能替换仍存活的自有子进程：只重探原端口/token，保留句柄和所有权；身份不匹配或未确认退出则降级拒绝，不调用会拒绝全部 RPC 排队的公共 stop。普通崩溃重连队列保持有效。
- smoke:meeting-release 将三入口构建复制到临时快照，隔离生成 NSIS、提取其实际应用载荷而不运行安装程序；用临时 Ed25519 密钥、本地 feed 验证 asar/manifest/zip 哈希、真实 preload IPC、会议页面和 payload/renderer 重启。启动前检查 executable、userData、workspaceDir、sharedDir、HOME/USERPROFILE、APPDATA/LOCALAPPDATA、TEMP/TMP 均在独立临时根内，并拒绝重解析路径逃逸。测试守护器用 STARTUPINFOEX / PROC_THREAD_ATTRIBUTE_JOB_LIST 在 CreateProcess 时原子加入专属 Windows Job，仍 suspended 创建，经 IsProcessInJob 核验后才 resume；接口不支持或证明缺失即闭锁，不回退到先创建再绑定。禁用 breakaway，壳演练的 feed 与应用根进程同样原子加入该 Job。清理只终止所持 Job 句柄，不通过裸 PID 或 ParentProcessId 推导终止对象；核验原生活动数和成员表都为空、根进程退出及守护器成功退出，任一失败均留证并阻止下一次启动。所有者管道断开时终止 Job，守护器关闭句柄也触发 kill-on-close；夹具覆盖创建成功但核验/状态发布前守护器崩溃与管道断开，确认未执行的挂起根身份消失；CIM 路径扫描只作附加诊断，不作为后代退出证明。此容器只服务于无模型、无外部服务代启动的隔离发布夹具，不替代真实会议的持久退出证明，也不宣称通用 OS 沙箱。守护器仅测试使用，主进程不新增运行时依赖；源码通过不代表现用安装版修复。

## 13. Issue 管线状态机（单点生命周期裁决）

背景：任务/会议/硬切接力/目标各自维护在途状态与收尾路径，每加一种机制就多一处「忙」的来源——sessions（e02dc0a 修复）与 retiredProviderSessions 两次把全结束的看板永久判忙，热更 apply 被「有任务在执行」挡死；重建式续聊还漏清 launchHandles（同症状第二根因）。根治方向：Issue 是生命周期单位，一切机制都是管线上的**变体**，不再自立门户。

- **模块**：`src/main/pipeline/issue-pipeline.ts`。`IssuePipeline` 提供：变体注册与解析（注册序首个命中，缺省 `task`）、横切准入守卫链 `admitGuards` + 变体级 `admits`（会议停止屏障等对多类任务生效的规则走横切链）、在途操作账本 `begin/end/endScope`（键约定 `${taskId}:${op}`）、统一终点处理 `settle`、移除销账 `drop`、环形流水账 `journalSnapshot` 与具名忙源快照 `busySources`。
- **状态矩阵单源**：迁移合法性只查 `shared/taskflow` 的既有矩阵（runner/ui 两视角），管线不做第二套矩阵。终态字段的**落库**仍由持有身份栅栏的调用方完成（`store.updateIf` 条件写），`settle` 在落库之后统一收尾：校验一致性（已终态拒绝改写、同终态幂等只补记账）→ 清该任务在途账 → 按变体跑 `onSettle` 钩子（抛错收集为 warning 不阻断）→ 记流水账。不夺走竞态防护，只统一终点处理。
- **空闲不变式（结构性）**：`isIdle` ⇔ 在途账本空 + 适配源空 + store 无 running。排队/停放不计入（沿用历史语义）；任务结束后**合法存活的常态**（done 任务常驻活会话、detach 后的平台会话台账）结构性不在账本内——不是靠某次修复排除，而是它们从来不该登记。新机制的在途状态一律走账本 `begin/end`，不再自建 Map 挂进判定。
- **runner 接入（迁移期兼容，语义零变化）**：`runner.isIdle()` 与会议准入（`meetingGuardAllows`）委托管线单点；launchHandles / eventBatchers / terminationTargets / executor 清理以只读**适配源**接入；变体注册 meeting-member / meeting-container / relay，会议守卫注册为横切准入。四个终态收口点接 `settle`：`failTask`（failed）、`TaskFinalizer` 经新增 `onTerminal` 端口（done/已终态补记）、`terminateTask` 验证完成（cancelled 或幂等）、`forget` 走 `drop`。`index.ts` 的 automation 临界区迁为管线横切源，热更空闲门 `isMainIdle` 收敛为 `runner.isIdle()` 单点。
- **执行层 node 化（flow.ts / nodes.ts）**：实际运行抽象为 `FlowNode`——`FlowEngine` 顺序执行节点表，每节点在途账 `begin(${taskId}:node:${id})` → enter → exit（抛错也走）→ `end`（「finally 忘写」类缺陷在节点框架里没有生存位）；流间零共享可变状态（各自 state 袋），引擎原生并发（`activeFlows` 可观测谁在跑、跑到哪个节点）；`interrupt` 在节点边界协作截停。标准节点库 `StartNode / RunningNode / FinalizeNode` 为端口驱动（启动竞态/回合执行/终态收尾由 `ExecutionPorts` 注入），同一套节点类被不同 issue 管线复用、按节点表组合（数组即组合单位）。`startIsolatedTurn`（归属不可信连接的隔离回合）已迁为 Start→Running 节点流实证：原 try/catch/finally 语义逐条映射到节点 enter 与流级 `onFlowEnd` 端口，行为零变化。子派单注册 `delegate-child` 变体（`parentTaskId` 命中；会议调查先被 meeting 变体截住），级联取消仍在 `cancel()` 内联，迁移候选为父任务变体的 `onSettle` 钩子。
- **终点钩子的真实生效与级联迁移（次轮补齐）**：settle 区分「首次收尾」与「同终态重复收尾」——落库后补收口（生产常态：failTask/finalizer/terminate/cancel 都在状态落库后调用）首次到达时照常执行钩子，重复到达只补记账；重跑经 `reopen(taskId)` 重置登记。`SettleContext.source`（cancel/finalize/terminate…）让横切钩子按来源区分行为；`addSettleHook` 提供与变体 onSettle 同批执行的横切收尾链。**级联取消已迁入**：`cancel()` 三个成功分支（running/queued/failed-retry）统一走 settle（source=cancel），子任务级联停止挂在横切钩子上（原内联语义；terminateTask 自带的全量子任务终止不受影响）。followUp 的 resume 分支同样迁为 Start→Running→Finalize 节点流：良性早退（「回合已失效」）用协作中断表达——引擎在节点边界停止、不进 failTask 错误路径。
- **run() 主路径节点化（三路径收口完成）**：`run()`（首次执行）、followUp resume（重建续聊）、`startIsolatedTurn`（隔离回合）三条执行路径全部走 Start→Running→Finalize 节点流——同一套节点类、同一引擎、同一在途账键位（`${taskId}:node:start|running|finalize`）。原 try/catch/finally 语义的映射约定固化：良性早退（绑定换手/回合失效的静默 return）= 协作中断（引擎节点边界停止，不进错误路径）；真错误 = 流错误（映射原 catch：关会话+落败+自动重试+失败通知）；外层 finally = 流级 `onFlowEnd` 端口（看门狗取消、事件冲刷、启动句柄清账、pushTask）。goal 的终态联动保持 onTaskChanged 单点回调（其消费面覆盖非终态变化，迁 settle 钩子只会收窄语义，不迁）。
- **回归**：`smoke:pipeline`（单元：变体解析/账本/idle 不变式/settle 幂等与拒改写/钩子容错/流水账；集成：runner 单点委托、守卫横切、终态入流水账）已接入 `smoke:stage6` 与 `smoke:all`。后续机制（goal/sidecar/retention 钩子化）按变体迁移，不再各建状态机。

## 14. 规范可执行化：机器检查与基线（check:design / check:architecture）

> 2026-10-03 新增。把 [DESIGN-SYSTEM-V2.md](DESIGN-SYSTEM-V2.md) 的设计约束与本文 §3/§7 的三域边界，从「文档里写着」变成「提交前跑得动」。两个脚本均为 node stdlib、零依赖，与 `scripts/` 下既有 `.mjs` 同风格；**不改变任何运行时行为**，只读源码做静态判定。共用文本遮罩工具 `scripts/lib/source-mask.mjs`（注释/字符串分语境，偏移与行号对齐）。

### 14.1 入口与退出码

| 命令 | 脚本 | 作用 |
|---|---|---|
| `npm run check:design` | `scripts/check-design-tokens.mjs` | 设计令牌：CSS 与组件里的硬编码色值、非令牌 font-size 裸 px |
| `npm run check:architecture` | `scripts/architecture-check.mjs` | 三域依赖方向：renderer / preload / main 越界与 electron 引入面 |

退出码统一：**0 = 通过，1 = 有违例，2 = 参数错误**。共同参数：

- `--baseline`：把当前违例写成基线快照（`scripts/baselines/*.baseline.json`），退出 0；
- `--check-baseline`：只报「基线之外新增」的违例，新增即非零退出；同时报「已还清」条数提示收缩基线；
- `--json`：机器可读输出（逐条违例含稳定 `key`，便于 CI 消费）。

纯脚本 + 文档改动，不进 `typecheck`（`.mjs` 不在 `tsconfig.json` 的 `include` 内），也不进 `smoke:all`；按需单跑或接 CI。

### 14.2 check:design 规则

扫描面：`src/renderer/src/**/*.css`（含 `polish/*.css`、`styles.css`、`pet/pet.css`）+ `src/renderer/src/**/*.{ts,tsx}`。

| 规则 | 判据 |
|---|---|
| `color-hardcoded` | `#hex`（3/4/6/8 位）、`rgb()` / `rgba()` / `hsl()` / `hsla()` 字面量 |
| `font-size-raw-px` | CSS `font-size: <非 0>px` 未走 `var(--text-*)`；组件内 `fontSize: 13`（React 裸数字即 px）或 `fontSize: '13px'` |

白名单（不算违例）：

- `src/renderer/src/tokens.css` 本身——令牌唯一权威来源；
- `transparent` 与 alpha=0 的色值（`rgba(0, 0, 0, 0)`、`#rrggbb00`）；
- 0 长度值（`font-size: 0` / `0px`）；
- 值里含 `var(` 的令牌引用（含 `var(--text-title, 16px)` 这种带兜底值的写法）；
- `--font-mono` / `--mono` 规则块——代码与 diff 视图按固定 px 排版，字阶不适用（**块级判定**，跨行规则同样生效）；
- 行内 `design-ok` 注释（CSS 用 `/* design-ok */`，TS 用 `// design-ok`）——单行豁免，必须写明理由。

组件扫描只认**字符串字面量里的色值**（`style={{ color: '#fff' }}` 算，JSX 正文里的 `#FF00FF` 说明文字不算）；CSS 注释整体不参与判定。

### 14.3 check:architecture 规则

扫描面：`src/{main,preload,renderer,shared}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}`；解析静态 `import/export … from`、`require()`、动态 `import()`。注释与字符串分语境：关键字落在字符串/模板字面量里的一律不算依赖（`src/main/hot/shell.ts` 里嵌在模板里的脚本源码不会被误判成该模块的依赖）。

| 规则 | 判据 |
|---|---|
| `renderer-imports-main` | renderer → `src/main/**` |
| `renderer-imports-preload` | renderer → `src/preload/**` |
| `preload-imports-renderer` | preload → `src/renderer/**` |
| `main-imports-renderer` | main → `src/renderer/**` |
| `renderer-imports-electron` | renderer 出现 `require('electron')` **或** `import … from 'electron'` |
| `import-unresolved` | 相对路径解析不到文件 / 别名解析不到文件 / 说明符既非 Node 内建、也非 `package.json` 声明依赖、也不匹配任何别名 |
| `alias-not-modeled` | `electron.vite.config.ts` 出现 `resolve.alias`，但 `tsconfig.json` 的 `compilerOptions.paths` 未建模 |

`src/shared/**` 是跨进程契约层，四域都可依赖；renderer 需要的类型一律从 `src/shared` 取，不从 `src/main` / `src/preload` 取。

**别名解析**（ZCode 的 architecture-check 教训：漏别名的依赖检查有盲区）：解析表 = `tsconfig.json` 的 `compilerOptions.paths`（当前仓库为空，一旦有人加就自动纳入）+ 内建约定 `shared/*`、`@shared/*`、`@/*`。解析不到**绝不静默跳过**——`import-unresolved` 直接失败；vite 里新配了别名却没同步进 tsconfig 时 `alias-not-modeled` 同样失败。

### 14.4 护栏：不许空扫描通过

继承 `scripts/graph-index.mjs` 的既有教训（空图静默 exit 0）：两个脚本都设扫描下限与结构断言，任一不满足即非零退出——design 要求命中 ≥60 文件、`polish/*.css` ≥8 个且 `tokens.css` / `styles.css` 存在；architecture 要求 `src/` ≥150 模块且 main / preload / renderer / shared 四域都非空。

### 14.5 基线：过渡台账，不是永久豁免

- **位置**：`scripts/baselines/design-tokens.baseline.json`、`scripts/baselines/architecture.baseline.json`——随手写、**要提交**（交接与 CI 都靠它区分存量与新增）。
- **条目身份**：`key = sha1(规则 + 文件 + 命中片段 [+ 同键出现序号])`，**不绑行号/列号**——重构挪行不会误报「新增」，修掉一条同类违例会如实报「已还清」，基线可据此单调收缩。
- **过渡用法**：`npm run check:design -- --check-baseline` 卡增量（新增即红），存量按批次还清；**基线只许缩小**，绝不允许为了过门禁而重跑 `--baseline` 把新违例记进台账。
- **还清约定**：每还清一批即重跑 `--baseline` 收缩快照，并在提交信息里写明还清项；只增不减的基线视为违规改动。
- **不得吞配置盲区**：`--baseline` 拒绝写入 `alias-not-modeled`（那是检查器配置盲区，不是存量代码债），命中即报错退出。
- **终点**：两个检查全绿后删除基线文件与 `--check-baseline` 调用，直接跑全量检查。

### 14.6 当前存量（2026-10-03 首次基线）

- `check:architecture` **已还清至零**（2026-10-03）：唯一存量 `src/main/pet/packs.ts` import 渲染层 `pet.json` 已修复——清单移至 `src/shared/pet-assets/default/pet.json`（主进程与渲染层共同指向单一来源，帧 PNG 仍走渲染层资产管线），`scripts/baselines/architecture.baseline.json` 已删除，验证门改为全量 `npm run check:architecture`。
- `check:design` **已还清至零**（2026-12-15）：初始 39 条存量已分批全部还清——最后 2 条存量（`AgentsView.tsx` 主题色常量）随 AgentStudio 重构迁入 `src/shared/forge.ts`（`DEFAULT_AGENT_COLOR` / `AGENT_SWATCH_COLORS`），`scripts/baselines/design-tokens.baseline.json` 已收缩为 **0 条**（`entries: []`），全量 `npm run check:design` 与 `npm run check:design -- --check-baseline` 均 0 违例通过。

### 14.7 不在本版范围

`src/shared` 反向纯净性（shared 不得反向依赖三域）、模块环检测、IPC channel 清单与 `docs/API.md` 的一致性——留待后续批次，起步版不一次吞太多规则。

---

## 15. 新版 1v1 专项咨询（Consult 2.0）与 Agent 设计工作台（AgentStudio）

> 2026-12-15 上线。设计方案见 `docs/plan/consult-redesign-and-agents-studio.md`，视觉基准见 `docs/plan/consult-redesign-and-agents-studio-prototype.html`。

### 15.1 1v1 专项咨询引擎（Consult 2.0）

彻底替代旧版基于全局隐藏办公室会话的黑盒跨队长静默咨询（旧 `AgentSessionRegistry` 保留继续服务多人会议 `Meeting` 与历史回归），改为**显式授权、倒计时默许确认、挂在主任务下的共享只读子单、支持同任务多轮讨论、透明可围观可单次中止**的 1v1 专项讨论通道：

- **显式关系与策略配置**：
  - `Agent.consultants?: string[]` 与 `subordinates` 并列显式配置（不依赖 `isCaptainLike` 隐式猜队长、允许与 `subordinates` 重叠、`normalizeAgents` 剔除自引用/系统 Agent/已删 ID）；
  - `AppSettings` 新增 `consultMode`（`'off' | 'confirm' | 'auto'`，默认 `'confirm'`）、`consultConfirmSeconds`（2–30，默认 5）、`maxConsultsPerTask`（0–10，默认 3；0 = 禁用），通过 `src/shared/consult.ts` 的 `resolveConsultMode` 向后兼容旧布尔字段 `consultEnabled`。
- **主进程三件套（`src/main/consult-service.ts`，纯 Node 零 Electron 依赖）**：
  - `ConsultStore`：原子持久化 `userData/consults.json`（上限 200 条，优先保留活跃记录），随主任务删除联动回收（`deleteForTasks`），应用重启时将残留 `pending_confirm` / `running` 收口为 `cancelled`（已有完成轮次的记为 `done`）。
  - `ConsultConfirmBroker`：**零偷跑**确认闸——`confirm` 模式下先建 `pending_confirm` 记录并经 `consults:confirm-request` 推送合并批次（同回合多条合并单批，逐项复选放行或跳过），批准前不建子单不耗模型 token；前端鼠标悬停经 `consults:confirm-pause` 将主进程兜底安全超时延长至 10 分钟（常规兜底 `max(timeoutMs + 60s, 90s)`）；`auto` 模式或无 UI 客户端环境（如无头冒烟）自动放行，绝不永久挂死。
  - `ConsultService`：校验 `resolveConsultTargets(..., { explicitOnly: true })` 与单任务预算；批准后创建挂在 `parentTaskId` 下的共享只读子单（`suppressIssue: true`、`workdir = parent.workdir`、`consult: TaskConsultMeta`、完整继承目标专员人设/模型/预设/思考配置、`HostRoleKind = 'consult'`、`workspaceKind = 'shared-readonly'`、MCP 仅开放 `agentdeck_context` 与只读工作区记忆、禁用 `canReadParentTask` 与任何写/派单/再咨询/接力）；同任务传 `consultId` 时，支持 `resume` 且有 `sessionId` 的子单走 `followUpTask` 原会话线性续聊，否则降级新开只读子单并附前两轮精简摘要；单次中止（`consults:cancel`）仅停该子单不杀主任务，主任务取消时级联取消所有在途确认与运行中子单；答复经 `escapeProtocolLiterals` 转义后回灌领队。
- **IPC 与透明前端界面**：
  - `src/main/ipc/consults.ts` 注册 `consults:*` 10 个通道（6 invoke + 4 推送，详见 `docs/API.md` §11）；
  - `src/renderer/src/tokens.css` 新增亮/暗双主题天青咨询令牌（`--consult-soft` / `--consult-border` / `--consult-fg`）；
  - `ui/consult-confirm-flow.ts` + `ui/ConsultConfirmBar.tsx` + `polish/consult-bar.css` 实现右上角悬浮倒计时确认条（与 `TriageBar` 纵向堆叠不重叠，支持悬停暂停、批量勾选、展开原文、多批 FIFO 排队与启动 `listPending` 水合）；
  - `components/task/ConsultCard.tsx`（绑定 `ConsultRecord` 实时状态、多轮 Q&A 内联 Markdown、查看过程/分屏/停止）、`components/task/ConsultPane.tsx` + `ui/SideDock.tsx`（`kind: 'consult'`：讨论纪要 Q&A 与 `WorkerPane` 过程实况双视角）、`TaskDetail.tsx` / `TurnTimeline.tsx` / `MissionTree.tsx` / `missionTreeModel.ts` 活跃芯片与节点归属、`SettingsView.tsx` 三档策略面板。

### 15.2 Agent 管理主页重构与全页 AgentStudio 工作台

将原 1235 行单体 `src/renderer/src/components/AgentsView.tsx` 拆分为编排入口（保留 `AgentsView` / `canPersistList` / `ListLoadState` 公共导出，删除 Agent 时前端级联清理 `subordinates` / `consultants` / `mutedPrototypes`）+ 9 个职责单一子模块（`src/renderer/src/components/agents/`）：

| 模块 | 职责 |
|---|---|
| `constants.ts` | 6 大 CLI 平台元数据、8 档思考选项、思考协议下拉与 `isAgentDirty` 脏检查 |
| `AgentListPanel.tsx` / `AgentCard.tsx` | 顶部分段 Tab（`团队编制`/`系统引擎`/`API 预设`）、4 格可点击 KPI 条、多维筛选栏；升级版分层卡片（单行引擎条、`⚡ 可驱使` & `💬 可咨询` 双行胶囊、审核健康度进度条与工作区模式标注） |
| `AgentStudio.tsx` | 全页双栏设计工作台（替代旧窄弹窗）：黏性面包屑顶栏与未保存提示、左侧 4 张结构化设计卡，显式直出 `只读共享工作区（sharedWorkspace）` 开关、6 平台卡片、8 档思考分段条、宽大提示词编辑器与可折叠思考协议；系统内置引擎自动裁剪适用项 |
| `RelationPicker.tsx` | `subordinates` 与 `consultants` 并列双栏配置、独立搜索、置顶已选胶囊与「同为队员/同为专员」重叠提示 |
| `AgentTopologyRail.tsx` | 右侧常驻实时名片预览与上下游双向协作拓扑微图 |
| `ForgeAssistRail.tsx` | 右侧内嵌三合一 Tabs：锻造师 AI 打磨（字段级 Diff 勾选回填/保存）、审核战绩与一键转工作区避坑记忆、修订历史快照回滚 |
| `DraftWizardModal.tsx` | 锻造师从描述生成 / 导入 `.md` / 路由评测向导弹窗 |
| `PresetsPanel.tsx` | 独立 API 预设 Tab（含绑定 Agent 计数、模型目录连通性测试状态）与预设编辑弹窗 |

配套将持久化色盘常量移入 `src/shared/forge.ts`（`DEFAULT_AGENT_COLOR` / `AGENT_SWATCH_COLORS`），新增 `src/renderer/src/polish/agent-studio.css` 并在 `main.tsx` 注册、全面升级 `team.css`，同步完成全仓 `check:design` 存量归零。

### 15.3 专项回归

- `npm run smoke:consult`（`scripts/smoke-consult.mjs`，已纳入 `smoke:all`）：覆盖 `consultants` 权限隔离、倒计时确认零偷跑/悬停续期/批量单选跳过、只读子单绑定 `workdir` 与继承人设、同任务续聊多轮与无 resume 降级、单次中止不杀主任务、重启收口及旧 `consultEnabled: false` 兼容；
- `npm run smoke:consult-ui`（`scripts/smoke-consult-ui.mjs`，已纳入 `smoke:ui` / `smoke:all`）：覆盖确认条状态机、悬停暂停、`listPending` 水合、`SideDock(kind='consult')` 与 `MissionTree` 咨询节点；
- `npm run smoke:agent-studio`（`scripts/smoke-ui-agent-studio.mjs`，已纳入 `smoke:ui` / `smoke:all`）：jsdom 覆盖分段 Tab/KPI/筛选、全页工作台 4 卡、`sharedWorkspace` 开关、`subordinates`/`consultants` 双栏与重叠提示、实时名片与双向拓扑、内嵌锻造师打磨与历史回滚、系统内置角色裁剪、删除级联清理。

---

## 16. 统一监测器（Monitor）：等待、超时、存活与资源层治理（M0–M7 全链收口）

> 2026-12-16 至 2026-12-17 分 M0–M7 七阶段全链落地。主设计方案、不变量矩阵与全部红队审计记录见 `docs/plan/unified-monitor.md`。

### 16.1 内核结构与组合根装配（一宿主一管理器，零模块级单例）

统一监测器位于 `src/main/execution/monitor/`（执行层依赖最底层，严禁反向依赖 `runner.ts` / `delegate.ts` / `store.ts` / `git.ts` / Electron）：

| 模块 | 职责 |
|---|---|
| `monitor.ts` | 监测基类 `Monitor`：身份（`monitorId`/`hostInstanceId`/`taskId`/`runId`/`turnId?`/`generation?`/`target`/`ownerToken`）、三轴独立状态（`liveness` / `progress` / `targetOutcome`）、五时间戳（`startedAt` / `lastEvidenceAt` / `lastProgressAt` / `lastHeartbeatAt` / `lastStateChangeAt`）、预算冻结（`pause()` 冻结含 `totalMs` 在内的全部预算，`resume()` 等量顺延）、记录级每阶段高水位（`progressWatermarks`，仅 `worktree-build` 按需初始化，随记录生命周期回收，零全局表淘汰/泄漏）、指纹重放拒绝、一次性终结与不可变快照 |
| `monitor-manager.ts` | 唯一入口与出口 `MonitorManager`：按 `MonitorKind` 管理 `off` / `shadow` / `enforce` 运行模式；单一物理定时器调度；`authority: 'owner' | 'observer'` 隔离（观察者零定时、零业务回调、独立淘汰桶）；在途模式降级按同种类幂等释放并通知回调；送达凭据 `MonitorDeliveryReceipt` 签发与核验 |
| `monitor-clock.ts` | 可注入单调时钟与调度端口（`createSystemMonitorClock` / `createManualMonitorClock`） |
| `monitor-signal.ts` | 强类型信号与窄端口（`MonitorSignal`、`MonitorSignalPort`、`MonitorKind`、`MonitorEnd`、`MonitorReasonCode`） |
| `strategies/index.ts` | 7 类纯策略（不读时钟、不碰计时器、不 import 存储）：`childTaskStrategy`、`dispatchAckStrategy`、`backgroundTaskStrategy`、`turnStrategy`、`toolCallStrategy`、`worktreeBuildStrategy`（+ `worktreeBuildApplicableBudgets`）、`externalProcessStrategy` |
| `monitor-events.ts` | `kind: 'monitor'` 结构化事件投影与按 `monitorId` 节流（`buildMonitorTaskEvent` / `projectMonitorSnapshotToEvent` / `MonitorEventThrottle`） |

**双宿主组合根与默认执行器均全量交权**：Electron 主进程（`src/main/index.ts`）、Sidecar（`src/main/sidecar-runtime.ts`）与 `TaskRunner` 默认装配（`src/main/runner.ts`）各持独立 `MonitorManager` 实例（各自 `hostInstanceId`，跨进程只共享落盘事实，绝不共享内存定时器），全部 6 类运行期裁决种类（`child-task`、`dispatch-ack`、`background-task`、`turn`、`tool-call`、`worktree-build`）均已切至 `enforce`（`external-process` 保留只读观测策略）。

### 16.2 四条核心架构红线与职责边界

1. **统一的是监测与裁决，不是业务副作用**：监测器只产出 `MonitorEnd` / 中止裁决与 `kind: 'monitor'` 可见状态，绝不自行取消子单、杀进程、删目录、写任务终态或盖送达戳：
   - **子单与业务层（M2 / M5）**：`src/main/execution/child-wait.ts`（`waitForChildTasks` / `waitForChildPromise`）与 `src/main/execution/dispatch-ack.ts`（`raceDispatchAck`）托管全部子单等待、只读调查、咨询（`ConsultService`）、脑内会议（`InnerCouncilService`）、办公室会话（`AgentSessionRegistry`）与建单快答；等待触顶绝不取消目标子单、不伪造成功结果；零新增字段收紧 `delegateDeliveredAt`（仅在真实送出对应运行终局结果时落戳，配合 `auto-merge.ts` `expectedChild` 防排队换代合入旧版）。
   - **后台任务层（M3 / M4）**：纯 Node 驱动 `src/main/execution/background-wait-monitor.ts` 与 `BackgroundTaskObserver`（`src/main/execution/background-observer.ts`）统一接管 ZCode / Claude / AGY 三适配器；静默仅推进 `progress: 'quiet' → 'stalled'`（零误杀、零假成功）；触顶输出 `ok: false` + `endReason: 'background-wait-capped'` 且对 ZCode 跳过 `closeSession`、对 Claude/AGY 走 `CliJsonlRunner.detach()` 保留真实后台子进程并禁自动重试；独立持久化台账 `userData/background-tasks.json`（`.background-tasks.lock` 独立互斥锁，不写进 `tasks.json`）在 Electron `reconcileStartupTasks` 与 Sidecar `takeoverRuns` 启动对账时将失联孤儿如实标为 `orphaned` 未知态（锁内零外部探活、绝不伪造失败/死亡）。
   - **回合与工具层（M6）**：纯 Node 驱动 `src/main/execution/turn-settle-monitor.ts` 接管一次性 CLI、ZCode 与 OpenCode Server；`ExecutionKernel` 拆清 `releaseWaiter(cause)` 与 `expireByIdleBudget()`（立即发送 `superseded`、主动取消 `user-stop`、关机 `shutdown`、销毁 `disposed` 与真实空转超时彻底分流，零 `onFire` 假超时）；托管回合严守单裁决者（零 `adapter:*` 第二 owner）与单次 `session.stop()`；新增逻辑回合无损释放端口 `BackendSession.detachDegradedTurn`（与传输断连 `detach()` 解耦），保证三适配器在途降级绝不树杀后台子进程；平台心跳、`process/resourceSample` 与无 `sessionID` 帧绝不续命；严格遵守 I11 `usage → final` 终态四步顺序；`opencode-server.ts` 通过 `remoteSessionGuards` 跨实例共享中止毒化与历史消息/分片快照隔离（覆盖 `poll` 与公共 SSE `handleEvent`）。
   - **资源层建工作树（M7）**：纯 Node 驱动 `src/main/execution/worktree-build-monitor.ts` 托管 `src/main/git.ts`（`runGitTreeKilled`、`createWorktreeUnlocked`、`createWorktree`、`createWorktreeAtBranch`、`addWorktreeAtExistingBranch`、`reopenWorktreeForBranch` 与合并工作树入口）及调用方（`ChildSpawner` / `delegate.ts` / `runner.ts`）：
     - `worktreeBuildStrategy`（100% 纯策略，高水位存于 `Monitor.state.progressWatermarks` 随记录生命周期回收，零全局 Map 淘汰或泄漏）+ `worktreeBuildApplicableBudgets` 确保单调检出进度在总上限内顺延且绝不缩短基础预算（I03）、跨阶段按阶段高水位拒收重复/回退与 `0/0`/越界帧（I04）、初始 `process-identity` 仅建存活不重复续命；每次建树尝试（复用池、稀疏三步与全量检出）共享唯一 `WorktreeBuildController`（零双裁决者）；大仓串行门闩 `withRepoCheckoutGate` 排队期 `pause()/resume()` 冻结预算（暂停期调用方活性轮询在恢复/撤权/结束时彻底清理，零残留定时器与双触发）且支持排队中止退场并把释放链接到前驱保严格串行；
     - 宿主 `MonitorManager` 已 `disposed` 时不论运行模式为 `enforce` / `shadow` / `off` 均在公开建树入口（`createWorktree` / `createWorktreeUnlocked` / `createWorktreeAtBranch` / `reopenWorktreeForBranch` 含 Path 0 原地重开）及驱动打开前硬拒绝（零任何 Git 子进程探测或 `spawn`、零伪 `started`、零元数据改写）；在途 `setMode('off'/'shadow')` 降级按**释放并安全中止资源执行**语义处理（永久撤权锁存，即使同事件循环 `enforce→off→enforce` 往返也绝不复权落盘；每次异步核验如二次 `status`、收尾 `verifyWorktreeGeneration` 返回后与 `writeMetadata` 前均通过控制器 `aborted` 同步复核宿主撤权与 `isCallerActive` 调用方活性，且 `isCallerActive()` 抛异常同样 fail-closed 经唯一 manager 走 `owner-changed` 撤权禁止交接成功；`createWorktreeUnlocked` `finally` 保证 `onAborted` 恰好通知一次阻断 `ChildSpawner` 重试循环）；
     - 监测器仅发中止裁决，**Git 层**独自执行有界可区分的进程树终止（`killProcessTree` 返回 `confirmed`，父进程先退及击杀期间 `child.on('error')` 均须共用 `killPromise` 有界屏障等待树杀结果；未确认停写 `treeKillConfirmed === false` 立即阻断锁重试、`removeWorktreeDir`/`prune` 重试、池逐出、归池 `switch --detach` 回落强删、`merge --abort`、detached 回指 `update-ref` 及合并 `finally` 清理）与 fail-closed 全生命周期归属核验（代际写失败含 `EEXIST` 零强删；复用池内存条目锁定入池 `generationId` 与 `poolProcess`，全部取池/重开/TTL 逐出（`evictIdlePoolEntries`）/手动排空（`drainWorktreePool`）入口均经完整 `verifyPoolEntryForAcquisition` 核验 `WORKTREE_POOL_OWNER`、`cleanupStatus==='pooled'`、进程身份、路径、入池代际与 `detached HEAD`（逐出与排空走 `force:false` + `beforeRemoveAttempt` 每次尝试前维持该约束），`retainUnverifiablePoolEntry` 落盘前重读磁盘最新 sidecar 确认仍属原池条目，无论取池前还是 `switch` 期间原地换代均绝不覆写 G2 sidecar 或执行 `clean -ffd -x`；池复用 `switch -c` 失败/中止保守保留分支，若热树已附着未证明分支或含未提交改动则脱池保留目录禁止 `force` 逐出；`evict` 遇目录归属拒收立即停止绝不补删分支；新建工作树回滚与 `ChildSpawner` 全部交接失败路径（含建树/回放后失活、回放拒单、归属绑定失败与 holding 条件撤销 `closeSpawnedChild`，且 `handoverAudits` 入口即摘除零泄漏）均经统一 `reclaimHandoverWorktree` 强制按可信 `expectedBranchTipSha` 走 `deleteBranchAtExpectedSha`——每次尝试前直调 `isBranchCheckedOut` 并执行 `git update-ref -d <ref> <expectedSha>` 原子比较，缺可信 SHA 时禁删枝；基线回放 `replayLeaderBaseline` / `rollbackChildReplay` 在首个子侧写操作（含 `sparse-checkout set`）前即锁定并核验 `ChildSpawner` 传入的独立出生凭据 `expectedWorktree`（绝不从现场已切走的分支或篡改 sidecar 反向授权），`runChildApplyGit` 经 `beforeAttempt` 贯通 `cherry-pick --no-commit`、`read-tree --reset -u` 的每一次锁重试、陈锁清理与追加尝试，分支推进与回退均采用带预期旧值的 CAS `update-ref`，末次交接闸门须同时满足出生身份一致与 `HEAD === replaySha`（即便并发提交 B 后工作区保持干净亦拒绝交接），遇并发推进、换代或异分支切换时 `scenePreserved:true` 优先级高于领队取消/失活，保留分支与目录现场绝不 `reset --hard` 覆盖或 `force` 强删；合并冲突 `merge` / `merge --abort`、detached 回指 `update-ref` 及 `removeWorktreeDir`（含锁退避与 `[500, 1500]ms` 外层重试）均通过 `beforeAttempt` 在**每一次实际尝试前**复验本代 `generationId`（`mergeIntoManagedWorktree` 对缺 `generationId` 的 legacy 元数据 fail-closed 拒写）；无可靠独立 sidecar 的 `.agentdeck-merge-*` 在 `pruneWorktrees` 与 `inspectWorktrees` 中优先拒收——阻断现场 `agentdeck-generation` 自证、超龄 `locked=initializing` 残尸及空目录例外；死亡复用池启动清扫只回收目录与注册、绝不删已分离的旧/同名重建分支；历史 `cleanupStatus === 'removed'` 审计侧车在目录消失后绝不授权删枝，且 `inspectWorktrees` 对残留 Git 注册统一报 `failed` / `reclaimable:false`，I16）；
     - 建树全程经独立宿主写入口 `emitHostMonitorEvent`（结构化 `meta` 识别终态/清理，以 `runIdentity` 保留 `runId + executionOwner` 仅放宽 `status`，换主后阶段 4 `changed` 与 `ended` 均零泄漏）落盘 **四阶段可见状态**：① 初始无进展（`initial-no-progress`，零进度前按 `heartbeatMs` 周期上报，彻底消除 16 分钟盲等）、② 检出中（`checking-out`，同包首帧亦先于阶段 3 发射）、③ 最近单调进度（`monotonic-progress`，节流附带 `percent (done/total)`）、④ 清理与残留核验（`cleanup-verification`，建树内先于唯一 `phase: 'ended'` 落盘；建树前既存拒单与交接后回收审计——含 `ChildSpawner` 取消/回放拒单/绑定失败与 holding 撤销 `closeSpawnedChild`/落盘失败及 `runner.ts` 追问启动失败/领队失活回收——均签发独立关联审计 `monitorId` 并按 `changed → ended` 与真实 `cause` 落盘，绝不向已终结建树追加第二条 `ended`）。
2. **监测事件通道物理隔离（I05）**：`TaskRunner.emitHostMonitorEvent` 直接带 `expected` 归属校验写入 `EventLog` 并广播渲染层，**绕过 `onEvent`、`turnEvents`、`touchWatchdog` 与委派协议嗅探**；渲染层 `buildTurnTimeline` 将同 `monitorId` 的 `kind: 'monitor'` 事件折叠为 `MonitorGroupRow`（不切断流式文本与回合归属），`BackgroundWaitBanner` 呈现 `in-turn` / `post-turn` / `orphaned` 三态与只读文件尾线索。
3. **全链计时器审计结论（M7 收口）**：全仓 `src/main/**` 剩余 `setTimeout` / `setInterval` 均已逐一核验归属合法非等待范畴——OS 进程树强杀宽限（`TREE_KILL_DEADLINE_MS` / `TREE_KILL_CLOSE_GRACE_MS` / `killChild` 强杀兜底）、协议竞态保护（`stop` 确认宽限、完成排水窗、`ZcodeConnection` 单次 RPC 超时、OpenCode HTTP 超时与轮询节拍）、UI 交互确认（权限审批/咨询倒计时/分诊评估）、日志/IPC 批量落盘节流（`EventBatcher`/`OutputBatcher`）与后台周期运维（订阅配额/健康探测/文件监听防抖/定时自动化/关机宽限），未发现残留孤立业务等待定时器或双独立裁决者。

### 16.3 不变量与变异红证防线

- `npm run smoke:monitor-invariants`（`scripts/smoke-monitor-invariants.mjs`，已进 `smoke:all`）：覆盖全部 **I01–I16（16/16 均具运行路径层直接测试与回归）**，固化 **86 组不变量断言 + 214 项真实源码变异红证**（每项限定精准失败断言，拒绝无关异常代杀）。
- `npm run smoke:monitor-baseline`（`scripts/smoke-monitor-baseline.mjs`）：五模式差分基线（`off` / `shadow` / `sink-throw` / `ring-full` / `duplicate-signal`）锁定业务产出哈希与 shadow 轨迹哈希零漂移、shadow 模式物理调度计数恒为 0。
