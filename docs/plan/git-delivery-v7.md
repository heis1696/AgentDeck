# Git 任务交付与合入（v7）施工说明

## A. 后端：内容核对与合入

【目标】实现 Git 任务交付的内容核对与合入后端，并接入集成列表。共享契约已写好且冻结，不要改：src/shared/git-ui.ts 里的 GitDeliveryReport / GitDeliveryFile / GitDeliveryVerdict / GitApplyDeliveryInput / GitApplyDeliveryData（先读注释）。IPC、preload、service.applyDelivery、AI 派发 integrate-delivery 已接线，src/main/git-ui/delivery.ts 目前是桩。

【可改范围】src/main/git-ui/delivery.ts、src/main/git-ui/integration.ts、scripts/smoke-git-ui-core.mjs，新用例写进新建的 scripts/smoke-git-delivery.mjs（package.json 由领队接线，不要改）。不要改 src/main/git.ts、src/main/auto-merge.ts、src/shared、src/renderer、src/preload，另有同事在改。

一、inspectDelivery
1. 快照：没有工作树或工作树干净时用 sourceSha。工作树有未提交内容时，用临时 GIT_INDEX_FILE（可复制原 index）执行 add -A，排除规则用 git.ts 导出的 GENERATED_EXCLUDES，稀疏树加 --sparse，再 write-tree、commit-tree。绝不能改动该工作树的 index、文件和分支。作者、提交者与时间要固定（取 sourceSha 的提交时间），保证同样内容得到同样的 snapshotSha。有未合并路径时返回 unknown。
2. 基线：必须是快照的祖先，否则返回 unknown 并写 reason。
3. 文件清单：diff --raw --no-renames --no-abbrev -z base..snapshot。没有文件则 verdict=empty。
4. 逐文件判定：
 - identical：目标 blob 与 mode 一致；删除类则目标中也不存在。
 - superseded：交付的 blob（或该删除）出现在 merge-base(base,target)..target 的历史里。全部路径用一次 git log --raw 取回，不要逐文件起进程。
 - 其余文本文件比较 base→snapshot 的新增行：去首尾空白，忽略长度不超过 3 的行，按多重集合计数，与目标当前内容匹配，填 matchedLines/totalLines。全部命中为 contained；部分命中为 partial；零命中，或目标仍等于基线 blob，为 missing。若被删除的行仍全部留在目标里，contained 要降为 partial。纯删除类修改按删除行是否已消失判定。二进制置 binary=true，不一致即 missing。
5. verdict 按契约注释汇总。任何 git 读取失败、输出截断或超时都返回 unknown，绝不能误报 landed。
6. 非 summary 时给未落地文件填 merge 预演：以 base 为共同祖先，将快照与主工作区当前内容（含未提交改动，注意 autocrlf 归一化）做三方合并，得 clean / conflict / applied（合并结果等于工作区现状）/ unknown，并填 workspaceDirty。不得执行仓库自定义 merge driver、textconv 或外部 diff。
7. 按 base、快照、target 做有上限的内存缓存。merge 预演依赖工作区，不能用过期缓存。

二、applyDelivery（已在仓库写锁内调用）
- 重新计算报告，核对 expectedBaseSha / expectedSnapshotSha，不符返回 stale-ref。files 必须属于交付清单。来源任务仍在运行、排队或持有 gitOperation 时返回 locked-by-task。主仓有进行中的合并或冲突时返回 conflict。
- 主工作区有未提交改动时也要能合入，这是打破死循环的关键。merge 模式做三方合并并保留用户改动，冲突处写入标准冲突标记，记入 conflictFiles。theirs 模式直接写入任务版本。二进制冲突、符号链接、子模块、路径经过符号链接、未跟踪同名文件内容不同（merge 模式）等情况放入 skipped 并说明原因，不要让整批失败。
- 覆盖前先用 deps.output.backup 备份能恢复原内容的补丁，填 backupPath。备份失败则不写入。写每个文件前再次确认内容没有变化，用临时文件加 rename 写入，保留可执行位与该文件的行尾习惯。
- 不暂存、不提交、不改 HEAD、不删来源。在命令日志中留一条记录。message 用简短中文说明结果。

三、接入 integration.ts
- 基线来源：worktree.replay.commitSha，其次 worktree.baseSha。同一分支有多个任务记录时，取仍是快照祖先的最早一个。没有任务记录时，取 merge-base..source 中首个主题为「agentdeck: baseline」或以「agentdeck: 领队未提交基线回放」开头的提交，再退回 merge-base。agentdeck/task-* 集成分支用 merge-base。
- 列表要覆盖所有 agentdeck/* 分支和托管工作树（含分离 HEAD、已取消任务、没有任务记录的分支），同一分支与工作树不重复。复用池中的树仍不显示。运行中任务不做核对。
- 每个 item 填 delivery；summary 模式只带结论且 files 为空。aheadCount、changedFiles 等旧字段保留，changedFiles 改为队员自身改动。
- 归类：empty / landed 且任务未运行 → archived=true、archiveReason='equivalent'（已是祖先仍为 'merged'）、needsMerge=false，工作树脏也照此归档，因为未提交内容已纳入核对。likely-landed → archived=false、needsMerge=false。partial / pending → archived=false、needsMerge=true。unknown → archived=false、needsMerge=false。dismissed 保持归档。
- countPendingIntegrations 与列表用同一口径，数字必须一致。
- 注意性能：summary 是首屏路径，0.53.1 刚做过提速，避免对历史任务逐个起进程。
- dismissIntegration 的 cleanup 目前只允许删 agentdeck/task-*，扩展到所有 agentdeck/* 托管分支。现有的归属、运行中、复用池、目录边界检查全部保留。删除前把含未提交内容的快照存到 refs/agentdeck/trash/ 下，仅保留最近 50 个，message 中给出可恢复的提交短哈希；保存失败则不删除。确认这些 ref 不会出现在提交历史图和分支列表里。多个任务共用分支时一并处理。

【验收】用真实临时仓库覆盖：基线回放不计入任务改动；identical / superseded / contained / partial / missing 各一例；未提交内容纳入快照且来源工作树 index 不变；快照哈希稳定；主工作区脏时 merge 保留用户改动；冲突写标记且有备份；theirs；stale；运行中拒绝；子单分支 agentdeck/t_xxx_c1 可清理并可从 trash 恢复；列表与计数一致。既有断言只有在与上述新口径冲突时才可修改，并在报告里逐条说明。最后运行 npm run smoke:changed 和 npm run smoke:git-ui-core。不要在 worktree 里留下 node_modules，不要提交或推送。报告写明改动文件、关键取舍、测试结果和未覆盖的风险。

## B. 界面：任务交付审查

【目标】重做 Git 工作台的任务交付审查界面，让用户一眼看出每份交付是否已合入，并且总有可用的下一步。

【视觉基准】docs/preview/git-delivery-review-v7.html（三种状态可切换，直接引用项目 tokens.css）。布局层级、密度、配色和文案语气照它实现。左侧队列在正式界面里就是现有仓库侧栏的任务分组，不要再加第二个侧栏。

【契约】src/shared/git-ui.ts 已冻结，不要改。重点是 GitIntegrationWorktreeItem.delivery（GitDeliveryReport）、api.applyDelivery、dispatchAgent 的 action 'integrate-delivery'（要传 deliveryBaseSha、deliverySnapshotSha、files、relatedTaskId、sourceBranch）。verdict 与 state 的含义见注释。

【可改范围】src/renderer/src/components/git/ 下的 IntegrationReviewPane、GitRepoSidebar、GitWorkbenchView、GitMultiRepoPane、GitDismissDialog、controls，可新建组件；src/renderer/src/polish/git-workbench.css、git-repositories.css；src/renderer/src/components/TaskDetail.tsx 中的集成横幅部分；scripts/smoke-ui-git-workbench.mjs。不要改 src/main、src/shared、src/preload。

【要求】
1. 侧栏任务分三组：需要处理（partial / pending / unknown）、待你确认（likely-landed）、已合入可清理（landed / empty，以及旧的归档项）。运行中的任务单独标明，不混入需要处理。每行显示任务标题和一句结论，分支名放到悬停提示。
2. 详情页顶部依次是标题、结论、原因、操作。结论按 verdict 写成普通用户能懂的话，参照原型。分支名、哈希收到底部一行。
3. 文件列表带勾选框，默认勾选 partial / missing，已合入的不勾。显示「在 <目标分支> 中」的状态和合入预演结果。merge='applied' 显示「已在工作区，待提交」。
4. 点文件看 diff，提供两种对比并可切换：「任务改了什么」（baseSha → snapshotSha）和「与 <目标分支> 现状对比」（targetSha → snapshotSha，two-dot）。所有状态都能看 diff，包括已合入、已弃用和只有工作树的条目。
5. 操作：
 - 「合入选中的 N 个文件」调用 applyDelivery mode=merge。主工作区有未提交改动、或预演有冲突时都不能禁用，只在确认框里说明会保留现有改动、几个文件会留下冲突标记、原内容会备份。
 - 单个冲突文件可选「用任务版本覆盖」，即 mode=theirs，需二次确认。
 - 「派 Agent 合入」配合现有 AgentSelect，likely-landed 时文案为「派 Agent 核对」。
 - 「确认已合入并清理」「清理分支与工作树」「不需要了」走现有 dismissIntegration。后端会在删除前保留可恢复的快照，文案相应改掉「不可撤销」。
 - 「已合入可清理」分组提供「全部清理」：一次确认，在同一个 actions.run 里顺序处理，个别失败不影响其余，结束后汇总成功与失败数。
 - 合入成功后若有冲突，跳到工作区并选中首个冲突文件，提示用户编辑或派 Agent；没有冲突则提示检查后提交，提交后该条会自动归入已合入。
 - 按钮禁用只限真实原因（正在执行其他操作、只读目录、任务运行中、主仓正在合并），且必须显示原因。
6. 旧的 mergeIntegration 入口从本页移除。api.applyDelivery 不存在，或 item.delivery 缺失（旧版主进程）时，显示原有文件列表和弃用操作，不能报错。
7. 顶部「N 待合入」、标签页计数、引导条和多仓总览都只数 needsMerge。标签页「集成分支审查」改名为「任务交付」，各处用词统一，不再出现「集成分支」「历史待确认」「等价同步」这类用户看不懂的词。
8. TaskDetail 的集成横幅：合入失败或存在待合入分支时，提供「在 Git 工作台处理」，用 ui.openGit 打开 integrations 并定位到该任务。
9. 界面文案用简短自然的中文，不要用破折号堆叠，不加表情符号。颜色只用令牌，支持深浅色和窄窗，键盘可操作，勾选框和状态有可读标签。

【验收】更新并补充 scripts/smoke-ui-git-workbench.mjs，覆盖六种 verdict、主工作区脏时仍可合入、冲突文件覆盖、派 Agent 的参数、两种 diff 对比的请求参数、批量清理的部分失败、旧版降级。运行 npm run smoke:changed、npm run smoke:ui-git-workbench、npm run check:design -- --check-baseline。不要在 worktree 里留下 node_modules，不要提交或推送。报告写明改动文件、与原型不同之处和测试结果。

## C. 后端：冲突、提交与同步安全

【目标】修复只读审查确认的写入安全问题。契约已在 src/shared/git-ui.ts 写好并冻结，IPC、preload、service 已接线。

【可改范围】src/main/git-ui/ 的 commit.ts、conflict.ts、sync.ts、refs.ts、log.ts、status.ts，新建 scripts/smoke-git-conflict.mjs。既有断言与新口径冲突时可改 scripts/smoke-git-resilience.mjs。不要改 package.json、integration.ts、delivery.ts、scripts/smoke-git-ui-core.mjs。

1. conflict.ts 的 getConflictVersions：读取索引第 1、2、3 阶段，限制大小，识别二进制和缺失的一方。标签写真实分支名，变基时 ours 是目标分支，theirs 是正在重放的提交。
2. 冲突标记：status 返回 markerFiles。只查已改动且不在 conflictFiles 中的文本文件，限制文件数和总字节，不能拖慢首屏。同一文件须依次出现行首的 <<<<<<<、=======、>>>>>>> 才算。stageFiles 在 resolving=true 时、commitChanges 和 conflictContinue 写入前都检查将要写入的内容，命中则返回 code 'conflict' 和 markerFiles（含行号），带 allowConflictMarkers 才放行。提交只查相对 HEAD 有变化的暂存文件。
3. conflictResolveSide：支持没有操作标志、仅索引有未合并条目的情况（如贮藏弹出）。选中的一方删除了文件时执行删除并标记已解决。覆盖前若工作区文件含手工修改，先用 output.backup 备份；WriteContext 取不到 output 时说明最小接线方案，由领队改 index.ts。
4. 暂存标识：status 返回 stagedToken（对暂存内容做稳定 SHA-256，不写对象库）。commitChanges 收到 expectedStagedToken 时在提交前重算，不一致返回 stale-ref 并说明暂存内容已变化。
5. 变基继续：不再自动 --skip。当前提交已无改动时返回 emptyStep，带 skipEmpty 才跳过。继续前若有未暂存的已跟踪改动，返回 conflict 并列出文件。
6. 拉取来源：只使用当前分支配置的上游。fetch 后核对该远端分支本轮确实存在；远端已删除时停止并提示重新设置上游，不得改用 FETCH_HEAD 里的其他引用。没有 fetch 映射时只抓取配置的 mergeRef 再用 FETCH_HEAD。
7. 自动贮藏恢复冲突：拉取成功后检查未合并索引，有冲突则返回 code 'conflict' 和 conflictFiles，说明远端更新已应用、恢复本地改动时冲突、原贮藏是否保留。推送入口遇到未合并索引一律拒绝。
8. 硬重置：执行前找出会被覆盖的未跟踪文件（含忽略文件、目录与文件互相遮挡），返回 overwriteFiles，带 allowOverwriteUntracked 才执行。

【验收】用真实临时仓库逐条覆盖正反例。运行 node scripts/smoke-git-conflict.mjs、npm run smoke:git-resilience、npm run smoke:git-ui-core、npm run smoke:changed。

## D. 界面：冲突处理与日常操作

【目标】让普通冲突能在界面内看清并处理完，减少日常操作的打断。

【视觉基准】docs/preview/git-conflict-v7.html。

【可改范围】src/renderer/src/components/git/ 的 ConflictBanner.tsx、WorkingTreePane.tsx、GitFileList.tsx、GitDiffViewer.tsx、LogGraphPane.tsx、useRepoCommands.tsx、GitInputDialog.tsx，可新建 ConflictResolver.tsx；src/renderer/src/polish/git-changes.css、git-history.css；新建 scripts/smoke-ui-git-conflict.mjs。GitWorkbenchView.tsx、git-workbench.css 和 scripts/smoke-ui-git-workbench.mjs 由 B 负责，不要改；需要接线时在报告里给出确切代码，由领队合并。

1. 冲突区按原型展示文件列表和双方版本（api.conflictVersions，缺失时退回现有预览）。选边前确认，说明会替换整个文件。一方删除时按钮为「接受删除」。
2. 没有 conflictKind 但有未合并文件时，说明这是恢复贮藏留下的冲突，解决后直接提交即可，不显示无法使用的「完成并继续」。
3. status.markerFiles 非空时给出提示，列出文件，可点开、打开编辑器或派 Agent。
4. 「标记已解决」传 resolving=true。标记已解决、提交、继续返回 markerFiles 时列出文件与行号，默认去处理，也可确认仍要继续（allowConflictMarkers）。返回 emptyStep 时询问是否跳过该提交，返回 overwriteFiles 时列出文件并询问。
5. 提交时回传 stagedToken（自动暂存再提交的路径除外）。有筛选时，提交按钮旁说明被筛选隐藏的待提交数量。
6. 干净工作区且没有运行中任务时，新建并切换分支不再二次确认。分离 HEAD 时提交区提示先建分支，并提供按钮。
7. 暂存或取消暂存后焦点移到下一个文件。同一文件刷新后保留 diff 滚动位置。历史刷新后保留选中的提交。diff 支持上一处、下一处改动快捷键。
8. 文件列表超过 300 项时虚拟化，保留多选、方向键和读屏标签。
9. 文案简短自然，不用表情符号。颜色只用令牌，支持深浅色和窄窗。

【验收】运行 node scripts/smoke-ui-git-conflict.mjs、npm run smoke:ui-git-workbench、npm run smoke:changed、npm run check:design -- --check-baseline。

## 通用约束

不要在隔离目录里留下 node_modules。不要提交或推送。保持各文件原有行尾。报告写明改动文件、关键取舍、测试结果和未覆盖的风险。
