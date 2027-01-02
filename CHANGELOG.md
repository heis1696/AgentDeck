# 更新日志（Changelog）

本项目所有显著变更记录于此文件。格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [0.68.0] - 2027-01-02

### 新增

- **内置浏览器 Agent MCP 接口与会话隔离**：在内置 MCP 委派服务新增 `agentdeck_browser` 工具，支持 17 项网页浏览、交互、截图与受控 JS 执行动作（可写任务开放全量动作，只读审码、咨询与脑内会议限只读浏览），不开放外部调试端口；按用户会话与任务隔离内存分区，内置浏览器工具栏支持查看 `Agent` / `共享` 标签状态并一键接管、收回与开关接口，设置页提供接口总开关与全部用户标签接管配置，并统一对持久日志与密码域脱敏。

### 修复

- 修复宽窗口下左侧导航栏悬停或聚焦时标签文字上移并与图标重叠的问题。

## [0.67.0] - 2027-01-02

### 新增

- **3D 多 Agent 办公室、全局动态与桌面 HUD**：新增全局任务动态与桌面悬浮 HUD；新增可定制造型的 3D 多 Agent 办公室，按 Agent 固定工位与形象，支持多楼层、会议、休息与镜头跟随，并同步增强看板实时动作显示。
- **多队长联合攻坚**：支持多名队长协作攻坚同一主 Issue，涵盖手动与协商计划、各组隔离工作树、分组审核、运行归属与中断恢复，并在建单入口和主 Issue 进度面板中展示协作进度。
- **五步首启引导**：新用户首次打开时接入五步引导流程，自动检测并推荐可用 CLI 引擎，支持引导完成首单确认。
- **任务级 MCP 待办清单**：新增 `agentdeck_todo` MCP 工具，在时间线内以进度卡片展示待办列表，并支持切换常驻停靠位置。
- **Windows 内存额度可配置与逐级审批**：支持配置全局与单任务内存额度上限；任务可通过 `agentdeck_memory_budget` 预估峰值并逐级申请提额（子单向直属领队申请、根任务由用户权限卡审批）。
- **交付自动对账、领队 MCP 批量应用与历史整理**：手工合入后自动核对并销账待处理来源，支持工作树归档、交付历史整理与恢复；普通领队新增 `agentdeck_inspect_delivery` 与 `agentdeck_apply_delivery` MCP 工具，支持最多 20 单有序预演、按文件安全应用与自动对账。
- **标题栏通知中心与桌面汇报提醒**：优化桌面任务汇报与待确认提醒，并在标题栏新增通知中心统一汇总待处理事项。
- **按 CLI 能力配置上下文自动压缩**：运行时设置新增各 CLI 后端自动压缩策略配置，按后端能力自动应用原生压缩或续聊前压缩。

### 变更

- **工作台视觉、聊天排版与页签交互迭代**：统一工作台主题令牌、共享页头、动效及看板/窄窗布局；优化 Issue 聊天排版、MCP 工具日志与协作卡片展示；取消顶部 Issue 页签 8 个数量上限，支持拖动排序与持久化置顶。

### 修复

- 修复各后端上下文用量偶发误计与重载丢失：区分单步采样与累计用量，隔离模型、回合与压缩边界并持久化快照与历史。
- 修复时间线收尾排序与重跑遗留提问：将收尾工作排在最终回复前，保持历史折叠状态并清除重跑后的旧提问卡片。
- 修复快捷新建 Issue 在分诊接手后关闭时机问题，并保护重开时的未发送草稿。
- 修复谱系接力标题展示，优先显示接棒阶段与原任务名。
- 修复 Git 提交历史搜索中纯日期（`YYYY-MM-DD`）`since`/`until` 受当前墙钟时刻截断的问题，按整天闭区间过滤。

## [0.66.0] - 2027-01-01

### 新增

- 看板筛选行新增「仅待关注」开关，与导航看板页签的红点徽章共用同一判定。
- Agent 卡片工具栏新增「标记队长」「只读共享工作区」快捷开关，免去进工作台滑到底。
- 新增「规则注入预算」设置（默认 4000 字符，可调 1000–200000）：规则段整体不超预算，装不下的规则整条省略并具名提示，不再截断单条正文；规则正文超过 800 字只提醒会挤占预算，不再硬性拦截。
- Git 工作台提交历史高亮待推送提交（本地可达而远端不可达）：行淡底加「待推送」标签；无远端或计算失败时不标记。

### 变更

- 历史代码 diff 移出任务索引，单独存到各任务目录，升级后首次启动在后台自动迁移。从新版退回旧版时，已移出的历史 diff 在旧版里看不到；升回新版后会自动找回，无法确认对应关系的会保留文件并告警。
- Git 工作台随开屏动画在后台预热（扫描仓库列表并预读当前仓库状态），点开即可用。

### 修复

- 修复有 Issue 运行时输入框打字卡顿：主进程不再反复重写整份任务索引和 Issue 索引。
- 修复切回 Issue 时先空白再整段刷新：看过的 Issue 立即显示已有内容，只补读新增部分；首次打开也更快。
- 降低有 Issue 运行时常驻动画的 CPU 占用，外观不变。
- 修复各后端上下文用量探针：ZCode 上下文占用翻倍与多步累计误计、DSH 0.4 版本化落盘识别与 cacheWrite 补齐、Claude/WorkBuddy 模型窗口错归属与用量回填，以及 Agy/Pi/OpenCode/Codex 的累计兜底缺陷。

## [0.65.0] - 2027-01-01

### 变更

- 浏览器模块整理：把「浏览器」「无痕窗口」「指纹环境」三样东西在界面上分清。导航里的「浏览器」不变；原来的「指纹浏览器」二级页改名「独立浏览器」，顶部切换「无痕窗口」「指纹环境」两块，不再把一次性窗口和指纹环境堆在一页。内置浏览器里的三个入口分别指向对应的那一块（工具栏按钮进无痕窗口，新标签页的提示进指纹环境，安装包内核过旧时的兜底改为「改用无痕窗口」）。功能、IPC 与数据目录均未变。

## [0.64.0] - 2027-01-01

### 新增

- 启动恢复弹窗升级为列表：保留最近打开的 5 个 Issue（含团队会议），逐行点击直达且点后可继续恢复其余，或「全部恢复」一键按时间顺序打开成页签（最新一条为激活页）；旧版单条记录自动兼容，已失效条目启动时逐条清理。

- 指纹浏览器（仅 Windows x64）：可以建多个环境，每个环境有自己的指纹、代理、时区、语言和登录状态，在单独的窗口里打开；同一环境每次打开指纹不变，可随时换一套。关闭后默认保留登录状态，也可设为关闭即清除。需要在页面里另外下载专用内核 fingerprint-chromium 158（约 209 MB）。

- 内存保护（仅 Windows）：队员执行的命令内存失控时，只拦下那个进程并弹通知，不再拖垮整台电脑；上限为单个进程占物理内存的一半、同一任务合计四分之三。系统内存告急时暂停启动新任务，回落后自动继续。
- 异常退出会留下记录：下次启动时把上次退出前的内存读数等信息写入数据目录的 `diagnostics.jsonl`。
- Agent 可以显式标记为队长：工作台名片上新增「标记为队长」开关，标记后自动纳入公共队员并命中仅队长的规则；未标记的 Agent 保持原有默认判据不变。

### 变更

- AgentDeck 退出或崩溃时，队员启动的所有进程会一并结束（仅 Windows），不再有残留命令在后台继续运行。
- 浏览器改为导航里的一个页面，点进去就能直接上网，原来的「无痕」页和「无痕侧栏」两个入口合并为一个。把一个标签拖出来或点右上角按钮，这个标签就会移到独立窗口，其余标签留在原处；可以同时开多个窗口，再收回时网页不会重新加载。所有窗口的网页都关掉后清除数据。用 Edge、ungoogled-chromium 等打开单独窗口的功能移到「指纹浏览器」页的「临时窗口」。

### 修复

- 修复各 CLI 后端（Codex、OpenCode、Pi、Claude、WorkBuddy、ZCode、DSH、Agy）上下文自动压缩的多个缺陷：压缩状态监控补齐、成功判定收紧、用量统计不再重复计数，Codex 接入原生压缩接口。

## [0.63.0] - 2026-12-31

### 新增

- 无痕侧栏：在应用右侧直接浏览网页，任何页面都能打开，支持多标签，可弹成独立窗口再收回；数据只放在内存里，关闭全部标签后清除。需要随本版更新应用程序（设置 → 更新）。
- 无痕浏览器（仅 Windows）：用独立窗口打开本机的 Edge / Chrome / Brave，或由 AgentDeck 下载并校验的 ungoogled-chromium；关闭后清除本次浏览数据，上次异常退出留下的数据会在启动后清扫。可选跟随系统代理、直连或指定代理。
- DeepSeek Harness（dsh）支持官方 ACP 接入：可续聊、逐回合调整思考强度、接入 MCP 工具，也能参加会议和咨询；旧版 dsh 仍可使用。

### 变更

- 内置 Electron 从 33 升级到 45（Chromium 156）。本版分两步更新：先更新到 0.63.0，重启后再更新应用程序（下载约 450 MB）。
- Git 工作台的仓库切换器改为可搜索的浮层，多仓总览改为卡片网格，并可按状态快速筛选。
- 工作区目录列改为页签与记忆面板之间的下拉选择器，全局规则页去掉多余的外框和高度限制。
- 选择文件和保存文件时，继续从上次用过的目录开始。

### 修复

- 网页预览窗口不再通过 WebRTC 向网页暴露内网 IP。
- 更新应用程序时先备份再替换，换不掉或新程序无法运行时自动还原，不会再停在新旧混装的状态。
- 启动后立即更新时，刚解压的更新文件不再被残留清理误删。

## [0.62.1] - 2026-12-31

### 修复

- 交付合入遇到冲突后又追问返工，队长在复审前中断时，返工前的旧改动不再被后台自动合入。
- 换分支续聊后，审核给新分支的改动不再被自动合到旧分支。
- 在集成分支上连续合入多份转接交付时，期间有外部提交就要求重新核对，不再当成本轮自己的改动。
- 转接交付因文件重叠存入集成分支后，已经在排队的重试也会停下，等人工核对。
- 转接交付的来源分支被删除导致合入失败时，任务记录会写明原因。
- 人工合入或弃用转接交付的集成分支后，不再因残留的核对标记挡住下一次接力。
- Git 查询超时不再被当成没有改动，来源和原因会留在待合入记录里。

## [0.62.0] - 2026-12-30

### 变更

- 审核与合入分开。审核只记录通过或退回并立即返回，不再等 Git。改动在队长收尾时统一合入。
- 队长新增「提前合入」工具，用于在合入后的代码上编译验证，或让后续派单基于这些改动开工。逐份返回结果，整批最多 2 分钟，没轮到的留到收尾。
- 合入前可以把通过改判为退回。已合入或已存入集成分支的交付仍不能改判。
- 派单报告整段回灌的上限从 2000 字提高到 4000 字。超过的仍给改动清单和全文入口，不切片。

### 修复

- 队长在审核之后、合入之前中断时，已通过的改动会留在待合入清单，任务结束后自动合入。
- 仓库被占用或施工暂停导致收尾没能合入时，任务记录会写明来源和原因，不再显示为没有改动。
- 改动因文件重叠存入集成分支后，不再接受改判退回，避免退回的改动随后仍被合入。

## [0.61.2] - 2026-12-30

### 变更

- 移除队员中途上报。发现和阻塞写进最终报告，随派单结果一次回灌，不再打断队长。旧任务里的上报记录仍可查看。
- 运行中指导送达队长时在时间线留痕，能看出这一轮回复由什么触发。

### 修复

- 审核通过后的自动合入只核对本次涉及的文件，不再重读整个仓库，大仓库不再卡到工具超时。
- 自动合入加上 2 分钟总时限，含排队。到时停下并保持工作区不变，任务结束后自动重试。重复审核直接返回上次结果，不再重跑。
- Git 超时或出错不再误报成「工作区有其他改动」，会写明停在哪一步。合入超过 10 秒时，时间线注明用时和最慢的一步。

## [0.61.1] - 2026-12-30

### 修复

- 修复 ZCode 在会话创建、恢复或分叉时，携带会话 ID 的偏好查询被误拦截、导致分诊师启动超时的问题。启动阶段可应答偏好和语言查询，仍拒绝未绑定会话的权限请求。

## [0.61.0] - 2026-12-30

### 新增

- 托盘和桌面边缘条集中显示待审批、待回答、运行中和失败的任务。可在边缘条完成轻量审批，也能跳回对应任务处理。
- 任务属性新增派单时间轴和逐轮上下文走势。时间轴并排展示父子任务最近一次执行的排队、执行和等待交付时段。上下文保留本轮运行最近 24 个有采样的回合。
- 用量页增加上报费用及覆盖率、互斥 Token 分项、缓存命中率、模型用量、任务结束活跃度和配额趋势。没有可靠单价或套餐依据时，不显示估算金额或回本倍数。
- 内置网页预览支持点选元素或框选区域，确认后将材料追加到原任务草稿。队员调优先展示提案差异，经人工确认后保存。自动化草稿可在保存前检查配置，预演不会运行任务。
- Issue 详情页更新了顶部信息栏、运行状态反馈、右侧检视区和阅读布局。

### 改进

- 将运行状态更新与完整任务推送分开，合并订阅广播，减少用量重复查询。小窗使用独立入口，减少启动时加载的脚本。
- Codex 与 Claude 原生用量账本支持断点续读。账号刷新合并并发请求，遵守限流冷却时间，并在切换账号后丢弃过期结果。
- 加强多后端会话隔离、权限请求归属、Windows 命令入口识别和退出时尾帧处理。追问与派单保留投递证据，恢复时避免重复发送。

### 修复

- 修复配额窗置顶、异常退出恢复、倒计时停滞和旧列表覆盖新广播的问题。
- 修复对话预测过滤、Codex 能力判断、预测师兜底提示及检查点弹窗正文被压缩的问题。
- 修复队员在队长等待期间上报消息后，队长的回复被丢弃、空转 10 分钟，随后在队员仍运行时提前结束的问题。现在收到上报后会继续等待，全部派单完成后照常回灌。
- 上报未送达，或调查、咨询等结果回灌失败时，只要还有派单在途，队长就继续等待，不再直接收尾。
- 仍有派单未完成时不再做阶段核对，避免误报阶段状态并用掉仅有的一次核对机会。

## [0.60.0] - 2026-12-29

### 新增

- Git 工作台「交互式变基」：先只读捕获 Git 自动生成的待办清单（含 fixup! / squash! 排序）并立即中止、不留现场；在对话框里确认重排、改说明、压缩、丢弃后再执行，支持同步移动范围内的本地分支，变基冲突时显示停在第几步。
- Git 工作台合并 / 变基 / 拉取前的只读冲突预检：用一次性对象库模拟合并，提前告知是否冲突与冲突文件；拉取仅在远端有新提交时预检，冲突或仅能快进却已分叉时强制确认。
- Git 工作台「操作日志与撤销」：经工作台执行的写操作自动记录引用前后值（每仓库最多 200 条），可撤销的操作一键恢复。撤销带旧值校验，任一引用已被改动就整体放弃、绝不强制覆盖；破坏性操作前给 HEAD 建快照引用，旧提交一定找得回；撤销本身也记入日志，可再次撤销即重做。
- Git 工作台「分支体检」：自动探测基础分支（远端 HEAD、远端默认分支、init.defaultBranch、惯例名），侧栏标出已并入、上游已删除、落后基础分支 N 个提交的本地分支，点击胶囊即可筛选，也可改选基础分支。
- Git 工作台「Restack」：把当前分支的提交接到最新基础分支（本地或远端）之上；确认框列出待重放提交、合并提交展平提示与冲突预检，非交互执行，冲突时停在现场沿用既有冲突处理流程，可随时中止回到原状。
- 提交历史搜索下沉到 Git：按提交说明与作者（并集、默认忽略大小写）、按改动内容（增删了某段内容的提交，可按正则）、按日期范围与提交者筛选，7 位以上 Hash 前缀精确匹配；新增筛选弹层（正则 / 区分大小写 / 起止日期 / 提交者）与可单独移除的生效芯片，分页在 Git 侧完成，大仓翻页不再逐页全量扫描。
- Git 工作台「工作树」管理：顶栏入口列出同一仓库的全部检出目录（主工作树 / 自建 / 托管 / 已锁定 / 目录已丢失），支持新建、检出已有分支、移除（有未提交改动须二次确认，分支保留）、清理失效登记、在工作台中跳转、资源管理器定位与打开原任务；托管工作树由任务系统管理，只提供查看。
- Git 工作台错误分类统一：17 个错误码各有分类标题与处置建议，错误横幅显示「操作名 · 分类短语」（如「合并分支 · 已被改动」「切换分支 · 工作区有改动」）和一行处置建议；主进程各模块的 stderr 判定收口到同一张规则表（超时、未配置 Git 身份、对象不存在、工作区不干净、冲突、引用已变化、凭据失效）。
- 对话预测接入 Claude 与 Codex 原生建议，新增独立预测师与 Issue 主模型预测。
- Agent 可标记为「公共队员」，自动进入每位队长的有效队员名单；取消标记即从所有队长名单移除。仅存在于名单的派生队员，归属本队长才能调停或退役。
- Issue 聊天界面顶栏叠层收敛，支持检查点弹窗与收官汇报折叠关闭。
- 新用户首启引导流程设计方案与交互视觉原型（docs/plan/onboarding-flow）。

### 变更

- 差异查看器：词级高亮、并排按相似度配对且行编号不变、展开上下文、忽略空白、识别重命名（非默认选项不再输出 hunkHashes）。提交图：按分支名稳定配色、HEAD 固定 0 号色、选中与悬停高亮血缘并淡化无关巷道、轮循「未提交改动」虚拟行。
- 同步安全：普通推送仅在快进时附带保护租约，非快进一律交给 Git 拒绝并提示远端有新提交；推送到确认过的显式 URL 并脱敏命令日志；fetch --prune 不动标签与本地分支；拉取不再读取 FETCH_HEAD，改为映射引用或私有引用；贮藏按 OID 恢复。
- 写入绑定：硬重置前复扫覆盖清单并以 overwriteToken 绑定确认内容，变基来源固定为 SHA，首个写调用前再复核 HEAD 与分支。
- 提交历史搜索框不再按分支名 / 引用名匹配（分支名筛选由侧栏承担）。

### 修复

- 右侧分屏抽屉收起或切页签后，执行树与咨询条不再显示「分屏中」。
- 执行树根节点（队长单）不再提供分屏按钮与 Shift+点击分屏。

## [0.59.0] - 2026-12-29

### 新增

- 新建普通任务时可开启「持续施工」：完成一个阶段后自动接力到下一阶段，全部完成、需要确认或受阻时停下并说明。阶段结束时如果没有说明，会自动核对一次。默认关闭，目标模式和会议不适用。
- 持续施工自动记录阶段、需求修订、验证证据和待办。上下文紧张时可在同一阶段换会话，换队长后可从断点接手并核对未审交付。
- 任务运行中可向队长或选定队员发送指导，查看送达回执，暂停、恢复或紧急停止施工。详情页展示整条执行链的状态和卡点。
- 阶段审阅支持查看交付、差异、测试与截图，按版本批注。可单独提问，经确认后再将讨论内容转入主任务。
- 新增回合、阶段和队员成果检查点。可恢复会话、从检查点分叉，或预览并选择有落盘证据的文件进行恢复。外部操作单列回执，不随检查点撤销。
- 常规设置增加对话预测，默认使用本地建议。模型预测需单独允许当前工作区外发。Tab 采纳为草稿，Esc 忽略。
- 启动时可恢复上次打开的 Issue。聊天中的文件和网页链接支持右键打开、定位或复制路径。

### 变更

- 取消阶段接力累计次数上限。重复施工或连续没有实质进展时会要求纠偏或暂停，委派与重试仍遵守各自预算。
- 选项问卷默认允许补充自定义回答。回合回退入口改为检查点预览，保留原始会话记录。
- 更换开屏动画：三维实景渲染，一个任务点亮后分派给五块 agent 卡片并行执行，完成后翻转拼成应用图标。启动较快时也会播完约 3 秒的片头，点击或按键可跳过。
- 多个 issue 并行时，自动合入只在改到同一文件时暂缓，不再因工作区有其他未提交改动而停下。不相关的改动和暂存内容保持原样。
- 暂缓的交付会自动重试：任务结束、在 Git 工作台操作后立即检查，在外部提交或还原文件后约两分钟内检查。审核后又有新提交的分支不自动合入。
- 看板卡片显示「待合入」和「待处理分支」数量。续聊时队长会收到未处置交付的完整清单，包括执行失败和审核退回的分支。

### 修复

- 修复转接时旧预览误停新运行、旧队员重新启动、问卷丢失和待发消息被跳过的问题。未决交付和待核实回执也会阻止自动清理。
- 权限变化后重新核验审批。宿主已确认成功的外部操作不会自动重放，结果未知时先等待核实。
- 修复续聊时后端连接断开、重建会话后，开发规则不再生效的问题。
- 修复续聊重建会话时没有沿用队员自定义思考协议的问题。
- 修复删除任务只处理直接子单的问题。现在会连同所有下级子单一起删除，任何一级仍在运行时拒绝删除。
- 看板「移回排队」与「重新运行」统一为从头重跑，不再接着旧会话；移回后停放，等你手动启动。
- 修复停放的任务取消后点「重新运行」不会启动的问题。
- 队员和 API 预设保存中断时不再损坏原文件。存档读不出来时先保留副本，再使用默认值。
- 导入队员时会清掉全部协作标记，此前会漏掉只读调查标记。
- 正文方式的审核与工具方式统一：已合入的子单不能再改判为退回，被拒的结论会在时间线说明原因。
- 从会议页删除会议时，一并清理不再使用的家族备注。
- 修复借调结果送回队长时遇到后台等待触顶，会话被关闭并可能结束后台任务的问题。现在保留会话。
- 修复委派轮数用完时，超长报告已存到托管目录却提示写入失败的问题。
- 修复新一轮派单覆盖上一轮待合入记录，导致交付无人跟进的问题。
- 修复交付已手动合入或分支已删除后，任务仍显示待合入的问题。
- 修复 Windows 上终止超时的 git 命令时，若 taskkill 无法启动，派单会一直卡住的问题。
- 修复系统环境里设置了 GIT_DIR 等变量时，巡检和扩展源更新可能读到别的仓库的问题。

## [0.58.0] - 2026-12-27

### 变更

- Git 任务交付先显示总览：哪些还没合入、哪些看起来已经合入、哪些可以清理，每份都带对应的操作按钮。顶栏「待合入」也进入总览。
- 同一任务的多份交付改用各自的目标和队员命名，不再显示成一排相同的标题。
- 交付合入后又被继续修改、只差少量行时，归入「待你确认」并列出没找到的内容，不再算作待合入，也不会被批量清理。
- 提交历史默认显示「常用分支」，不含任务分支和仅由标签保留的旧历史，可切换到全部并记住选择。

### 修复

- 修复看板的主题背景只显示在上半部分的问题，现在铺满整页。
- 修复并行分支很多时，提交图把提交说明挤得看不清的问题。分支线最多占 8 列，标签过长时省略，提交说明优先显示。

## [0.57.0] - 2026-12-26

### 新增

- 新增五套界面主题：曜石（默认）、指挥甲板、极光玻璃、墨纸、余烬，各有深色和浅色两版。在「设置 → 常规 → 外观」点预览卡切换，也可用 Ctrl+K「切换界面主题」。窗口标题栏和配额小窗同步换色。
- 看板上运行中的卡片带流光描边，极光主题有缓慢流动的背景。「减少视效」开关可停用这两种动画，系统开启减少动态效果时也会停用。

### 变更

- 曜石主题拉开背景、面板和卡片的明暗层次，浅色版由暖白改为冷白。
- 界面里的表情和字符符号换成统一的线性图标，圆角随主题变化，卡片、按钮、菜单、通知和命令面板的描边、悬停与按下反馈统一。
- 自动化页的启停开关改为滑动开关，暂停的管线节点更易读。设置页滑杆重做，聊天表格表头的渐变改为整行连续。
- 新建页的「规则」「记忆」按钮改为并排。

### 修复

- 窗口较窄且任务树展开时，任务详情的标题不再被操作按钮挤没。
- 聊天里的文件链接先核实再显示，文件不存在时只显示普通文字。只写文件名或省略前几级目录时，能唯一确定就链接到真实文件，同名多份则不猜。点击前会再核实一次，文件已删除时给出提示，不再打开空预览。
- 任务的工作树已删除时，聊天里的文件链接改为打开主仓库的同名路径，并标明「主仓库」。
- 领队同一回合里既发只读调查又派单时，失败的派单现在仍会先行回灌，不再等全部调查结束；调查在失败单处理后续等结果，不会重复建单。
- 输入框 @ 文件补全每次都会刷新目录，不再列出已删除的文件或漏掉新文件。
- 修复 dsh 和 Codex 的部分回复在结束时只剩最后一段的问题，历史记录也能恢复显示。超过 5000 条事件的任务重新打开后不再缺少最新内容。
- 流式输出时，未写完的派单标记不再吞掉后面的正文和派单。引用、列表里的示例代码不再变成假卡片，只有图片的提示卡不再丢内容。
- 回退到某一轮之前时，不再留下那一轮的第一条消息。任务运行或排队时，回退按钮改为禁用并说明原因。
- 正在编辑的待发送消息被自动发出时，编辑内容会放回输入框。接力等按钮连点不再重复发送。
- 执行记录内搜索会展开折叠内容并对准命中的那一行，也能搜到回合外的监测记录。Codex 多轮任务的用量不再重复累加。
- 文件预览：Markdown 里的中文或带空格图片、本地文件链接、标题锚点可用；GBK、UTF-16 文本不再乱码，带 BOM 的 JSON 可正常解析；带行号的链接直接跳到对应行；刷新保留当前查看方式；文件被删除时会提示。
- 会议：收起侧栏后不再被「跟着正在说的人走」重新打开，迟到发言按所属圈次排列，切换 Issue 不再显示上一个的会议，正文里的文件链接可以点开。
- 主窗口拦截页面跳转，预览里的网页链接改用系统浏览器打开。

## [0.56.0] - 2026-12-26

### 变更

- Git 工作台保留原有布局，重做图标和视觉细节。顶栏改为「图标加名称」的按钮，1320 宽时只占一行，窄窗时次要按钮只显示图标。界面中的表情符号全部换成统一图标。
- 同步、贮藏和分支菜单补充更多操作，每项都有图标和一句说明，拉取方式直接标出当前选择。贮藏菜单可查看差异、删除和包含未跟踪文件，分支菜单可合并、重命名和对比。
- 合并与重置弹窗改为带说明的选项卡，不用展开下拉框就能看清每种方式的后果。
- 差异默认使用统一视图，显示新旧行号，并记住上次选择的布局。
- 提交历史增加作者标记，缩小提交图占用的宽度。冲突区、任务交付和提交区减少重复提示与留白。

### 修复

- 修复 Windows 上回收隔离工作树时，可能顺着目录联接清空主仓库 `node_modules` 的问题。现在先解除联接再移除，无法确认安全时保留工作树。

## [0.55.0] - 2026-12-25

### 新增

- Git 工作台的「集成分支审查」改为「任务交付」。按文件内容核对每份交付是否已进入当前分支，分为「需要处理」「待你确认」「已合入，可清理」三组，并用一句话说明结论。
- 每份交付都能查看任务改了什么，也能与当前分支现状对比。可勾选文件合入工作区，工作区有未提交改动或存在冲突时也能进行，写入前先备份。也可以派 Agent 合入或核对。
- 已合入的交付可一键全部清理。删除分支和工作树前会保留可恢复的快照，最多 50 份。
- 冲突处理可并排查看双方版本，支持接受删除，并能处理恢复贮藏留下的冲突。
- Agent 管理新增「预置队员」页签，可一键添加不在队伍中的预置队员，也可整队重置为默认队伍，重置前自动备份。删除预置队员后不再自动恢复。

### 变更

- 大量文件时改动列表按需渲染。暂存后焦点移到下一个文件，刷新后保留差异的滚动位置，Alt+↑/↓ 可跳到上一处或下一处改动。工作区干净时新建并切换分支不再二次确认。

### 修复

- 修复任务已合入却长期显示「待合入」、领队的未提交改动被算作任务改动而误报冲突的问题。
- 修复隔离工作树里装过依赖后改动无法保存到分支，导致之后每次合入都失败的问题。多个分支待合入时，一个失败不再卡住其余分支。
- 采用冲突一方的版本前会先备份手动修改。标记已解决、提交和继续前会检查残留的冲突标记。
- 远端分支被删除后，拉取会停止并提示重新设置上游，不再改用其他分支。恢复本地改动时发生冲突会如实提示，并阻止推送。
- 变基或拣选的提交已没有改动时，先询问是否跳过。硬重置前会列出将被覆盖的未跟踪文件。

## [0.54.0] - 2026-12-25

### 变更

- 订阅页重新设计：新增总览，显示全部账号中最低的一项余量和各家读数，点击可跳到对应服务商。宽屏下服务商信息在左、账号额度在右。额度、余额统一为同一种仪表，余量充足时数字不着色，触达预警档位才变色。
- 配额小窗改为连续列表，额度双列排布，默认尺寸能看到更多账号。厂商筛选改为图标，有告急或异常账号的厂商带红点。

### 修复

- 修复 Pi 自动重试成功后，旧错误仍导致任务被标记为失败、最终回复未正常收尾的问题。重试耗尽、中止和恢复后发生的新错误仍会正常报告。

## [0.53.1] - 2026-12-25

### 修复

- Issue 输入框下方的工作区路径与发送快捷键共用一行，长路径可悬停查看、复制。
- Git 工作台优先加载当前仓库，后台读取其余仓库和集成摘要。任务结束后会复查 Git 写锁，减少等待。查看集成记录时跳过工作树容量统计和失效目录探测。
- 订阅页和配额小窗按模型显示 Antigravity 的五小时和周额度。按账号实际返回的额度项展示，只有周额度时显示单行。

## [0.53.0] - 2026-12-25

### 新增

- 看板支持组合筛选优先级、Agent、CLI、工作区、标签和置顶状态。卡片可按类型或优先级着色，也可切换为素色。
- Agent 可标记爱用、按名称或手动排序、快速创建副本。分组栏常驻创建入口。每个 Agent 可单独设置 1–32 个并发任务，超出的任务排队等待。
- Issue 对话框下方可查看和复制当前工作区路径。普通任务完成并进入待审查后，默认一小时后回看提醒审核，可在设置中调整或关闭。
- AgentDeck 发现可用更新时显示通知和设置角标。设置的运行时页面可检查 CLI 版本，确认来源为 npm 全局安装的受支持后端可在应用内升级。

### 变更

- 工作区新增独立全局规则页签。设置支持搜索定位并保留分区草稿。调整订阅页和配额小窗的信息层级，为新建任务增加支持减弱动态效果的交互反馈。
- Issue 对话正文放大，工作过程与回复之间增加间距。Git 工作台合并重复读取，减少暂存、切换仓库和查看差异时的等待。

### 修复

- 看板在队员名单不可用时仍可加载，后返回的旧名单不会覆盖新名称。
- 修复同一请求中迟到的工具事件导致执行过程未折叠或出现在最终回复下方的问题。
- 自动重试恢复输出后及时清除当前错误状态，历史记录仍可展开查看。

## [0.52.0] - 2026-12-24

### 新增

- **团队会议改为点子会与评审会**（方案与验收记录见 `docs/plan/meeting-v3.md`，契约 `src/shared/meeting-room.ts`）：
  - 新建时自己选：「我有个想法」开点子会，不需要工作区；「我有现成的东西」开评审会，可审文字、文件或文件夹、代码改动、截图、以前的会议，或只写一段描述。2～4 人，不限队长。
  - 没有主持人：第一轮同时说，之后按顺序轮流，一圈一停，也可以连聊 1～3 圈；开场每人先问你一个问题；随时可插话、点名、「不等了」，迟到的内容并入下一圈。
  - 右侧共用文档，谁有结论谁写，每条有版本、理由和历史，可退回；「大家同意」只按每个人对当前版本的亲口表态计算；你定下的条目成员不能改。
  - 评审文字稿时在副本上改，可看新版、问题和对照原稿，原稿逐字节不动；审代码等只列问题和改法。结束后可导出、存进项目、回来继续聊，或拿点子会的文档直接开评审会。
  - 全程只讨论：会议里没有建任务、开工或批准行动项的入口。成员失败自动重试一次后写明原因，由你决定再试、换人或不管他，不自动换人。
  - 有人提议删掉或合并别人写的内容时，条目划线留在原位，在场每个人同意才生效。
  - 有共用文档内容的会议，所属 Issue 不参加 30 天自动清理；一个 Issue 只有一场会，结束后可重新打开。
  - 会议页重做：步骤条、发言顺序、可折叠的聊天、左缘索引线，右侧分栏可同时查看多位成员的执行过程（`SideDock` 新增固定页签与整体收起）。

### 修复

- **ZCode 上一回合的旧正文被当成新回合的回答**（`src/main/backends/zcode.ts`）：同一回合的第二个终态帧按 `turnId` 归属，不再结束紧接着开始的下一回合。旧版会议里「主持人重复交稿、随后莫名换人」由此引起。

- **普通 Issue 开过会后追问不再被拦**（`src/main/ipc/tasks.ts`、`src/main/meeting-controller.ts`）：会议结束或停止后，原任务的追问、重跑、删除恢复为普通任务的行为。

### 移除

- 团队会议 v2 的主持人、归纳、裁定、提前散会定稿、行动项审批，以及发言次数、时长和 token 上限；对应接口 `meetings.create` / `rule` / `adopt` / `approveAction`。旧会议仍可查看，未结束的只能散会。

### 变更

- **smoke 并行运行与按改动选测**（`scripts/run-smokes.mjs`、`scripts/lib/smoke-graph.mjs`、`package.json`、`AGENTS.md`，仅开发流程，不影响客户端）：`smoke:stage6` 与 `smoke:all` 改为并行执行（stage6 本机约 215 秒降到约 90 秒），成员清单保留在 `smoke:stage6:serial` / `smoke:all:serial`；建 git 仓库的 smoke 限 2 个并发，对时间敏感的单独跑，并发失败自动单独重跑并标记「不稳定」。新增 `smoke:changed`，按未提交改动与 import 依赖只跑最相关的 smoke。验证门改为开发中、合入前、发版前三档。
- **修复长期失效的 smoke**：`smoke-dsh-acp`、`smoke-pending-followup`、`smoke-fork-and-pin`、`smoke-workspace-files` 的夹具与断言跟上现有实现；`smoke-borrow`、`smoke-worktree-ownership`、`smoke-delegate` 放宽防卡死等待上限；`smoke-delegate` 场景 F 起拆到 `smoke-delegate-scenarios`；`smoke:resume` 需要真实 ZCode 账号，移出 `smoke:all`。

## [0.51.0] - 2026-12-23

### 新增

- **Agent 配置一键导出与批量导入**（`src/main/agent-bundle.ts`、`src/shared/agent-bundle.ts`、`src/main/ipc/catalog.ts`、`src/renderer/src/components/AgentsView.tsx`）：Agent 页新增「导出全部」与「批量导入」，把全部 Agent（含系统引擎、上下级关系、思考强度、锁定等全字段）和自定义分组存为一个 JSON 文件，不含 API Key 与接口地址。导入前展示新增、覆盖和需重选 API 预设的名单，确认后先自动备份当前配置再合并，本机独有的 Agent 保留。新增冒烟 `smoke:agent-bundle`（已接入 `smoke:all`）。
- **团队会议 v2 流程引擎（阶段 A 后端）**（`src/shared/meeting.ts`、`src/shared/contracts.ts`、`src/main/meeting-protocol.ts`、`src/main/meeting-controller.ts`、`src/main/meeting-context.ts`、`src/main/meeting-store.ts`、`src/main/prompts/meeting.ts`、`src/main/ipc/meetings.ts`、`src/main/ipc/issues.ts`、`src/preload/index.ts`、`src/main/index.ts`）：
  - 将三角色串行质辩替换为有上限的四阶段流程：`opening`（全员并行、统一快照输入）→ `triage`（主持人归纳与宿主阻塞编号补登、非空 covers 校验与 `blocking` 去向追踪）→ `rebuttal`（仅分歧涉及方并行回应，宿主唯一权威计算分歧状态）→ `verdict`（主持人定稿，不可改写分歧状态且确定性保留主席裁定）。3 人无分歧恰好 4 次发言结案，有分歧不超过 `2N + 2`。
  - 成员准入支持 2–5 名非系统、非 `dsh` Agent（不再要求队长头衔），支持完整多行议题 `brief`、成员关注点 `focus`（≤ 500 字）及 `maxSpeeches`/`maxTokens`/`maxDurationMs` 三类预算上限（`activeMs` 暂停不计、继续不清零；触顶续跑按 `N+2`/目标动作额度、`+20m`、`+tokenBudgetStep` 自动追加；定稿已完成且无新插话拒收无效续跑）。
  - 新增 `meetings:rule`（`waiting_user` 下逐条裁定未决分歧、保留少数意见与未回应插话、最后一条自动结案）与 `meetings:adopt`（持久化 `stopIntent='adopt'`、严格确认退出后结案，重启续完成散会而不翻成取消）；`meetings:interject` 与 `issues:add-comment` 均支持 `active`/`waiting_user` 且避免双写重复评论；批准行动项任务附带会议完整上下文。
  - 新增冒烟 `smoke:meeting-flow`（覆盖 19 项核心场景及返工回归 `R01-R10`，已接入 `smoke:all`）。
- **团队会议 v2 界面（阶段 B 渲染层）**（`src/renderer/src/components/meeting/meetingParticipants.ts`、`MeetingParticipantPicker.tsx`、`meetingSpeech.ts`、`meetingViewState.ts`、`MeetingDetail.tsx`、`MeetingMemberPane.tsx`、`MeetingPanel.tsx`、`MeetingCard.tsx`、`WorkspaceView.tsx`、`BoardView.tsx`、`TaskDetail.tsx`、`missionTreeModel.ts`、`polish/meeting-create.css`、`polish/meeting-detail.css`、`polish/detail.css`、`polish/issue-home.css`、`polish/foundation.css`）：
  - 新建会议与 Issue 浮窗共用 2–5 人参会成员选择器（排除系统 Agent 与 `dsh`，不再要求队长头衔），支持成员关注点（≤ 500 字）、设为主持与移除主持首位接任、防重复校验、`2N+2` 发言上限提示，双入口均透传完整多行 `brief`（`topic` 仅作标题）并保留切页草稿。
  - 重构独立会议详情页对齐 `docs/plan/meeting-v2-prototype.html`：页头展示阶段/发言计数/累计 tokens（`tokensReported=false` 标注「至少」）与用时（隐藏轮次/水位/输入上下文等内部字段）；一句话状态栏按 `pauseRequested`、`pendingExits` 与阶段直述当前等待；成员网格支持多人并发发言实时计时、停止未退出者与缺席态；结论卡按「结论标题 → 分歧（含回应理由与三种 `meetings.rule` 裁定，已裁定保留立场）→ 已定事项 → 行动项（仅 `concluded` 后可批准）→ 插话回应（显示原文、不露 `turnId`）→ 折叠附加区（小建议/待定问题/阻塞去向 `blocking`/缺席者）」展示；发言记录有结论时默认折叠、进行中默认展开，并隐藏末尾协议 JSON（正文为空时回落可读立场）及 `minutes` 原始 JSON（执行分栏可查原文）。
  - 浮窗 `MeetingCard` 改为精简状态/结论/分歧数与「打开会议」直达详情；插话框放开至 `active`（含暂停中）与 `waiting_user`，「继续」在定稿已完成且无未回应插话时禁用并说明，触顶时提前说明发言/时长/token 追加额度；「按现在的结论散会」先弹确认说明保留未决分歧再走 `meetings.adopt`；旧会议（无 `flow`）保持可读并展示 `decisions`；扩展 `smoke-ui-goal-meeting`、`smoke:meeting-ui-data`、`smoke:ui-meeting-detail` 并通过 Edge 无头深浅色与 520px 窄窗视觉对照。
- **团队会议 v2 后端可靠性加固（第三轮）**（`src/shared/meeting.ts`、`src/main/meeting-protocol.ts`、`src/main/meeting-controller.ts`、`src/main/meeting-context.ts`、`src/main/prompts/meeting.ts`、`src/main/agent-sessions.ts`、`src/main/execution/termination.ts`、`src/main/execution/execution-kernel.ts`、`src/main/runner.ts`、`src/main/index.ts`）：
  - **内存准入闸与落盘容错（P0-1）**：停止/散会/删除一开始即同步关闭按会议 ID 的内存准入闸（`canRunTask` 与派发闸均查此闸），`pendingExits` 写入抛错只记日志，不挡住调用全部成员的 `cancelTask`；权威状态写失败先完成终止再重试写入，仍失败返回 `ok:false` 并保持关闸供重试。
  - **永不返回成员收口与准备阶段可中断（P0-2）**：`speak()` 竞争会议释放信号（晚到结果丢弃且零未处理 rejection），每批派发按剩余时长武装预算定时器（含暂停等在途发言期），调度器退出与 `terminateTask` 退出证明并行分开结算；`AgentSessionRegistry` 的锁等待/首回合等待/发送均受 `AbortSignal` 约束；`TaskRunner.followUpInternal` 准备阶段与 `claimInvalidationWaiters` 竞争并在每处 `await` 后核验归属，同时 `beginRun` 同步过户空闲会话 `lastClaim`。
  - **等待态会话保活与单次全量重建（P1-1）**：自然进入 `waiting_user` 时已返回成员通过 `detachTaskSession`（`detach` + `parkRetiredSession`）保留远端会话且保持 `isIdle()` 为真，仅未返回成员走严格终止；停止/散会/删除/结案/裁定结案彻底关闭保留会话；远端会话销毁或恢复失败时清失效 `sessionId`、单次重建并投递全量上下文。
  - **结案后写入隔离、正文复用、阻塞确认与代次隔离（P1-2～P1-4）**：`concluded`/`waiting_user` 落盘后纪要/镜像/用量写错不回退结论，`recover()` 幂等补发缺失纪要并优先复用已 `done` 且可解析的归纳/定稿正文；被共识覆盖的非主持人阻塞意见须由提出者在 `rebuttal` 确认（`hold`/漏答/失败转 `open` 分歧，纯确认全 `accept` 跳过 `verdict` 直接结案，主持人自提标 `'self'`），被分歧覆盖缺失提出者立场由宿主补齐；升级会议记录 `v2StartRound` 防止误采旧纪要；全路径停止与 `pendingExits` 写入统一校验执行代次。
  - 新增真实执行层冒烟 `smoke:meeting-runner`（已接入 `smoke:all`）并扩展 `smoke:meeting-flow`（`H01-H08`）与 `smoke:prompts`。

### 修复

- **团队会议 v2 真实试开问题修复**（`src/shared/meeting.ts`、`src/main/meeting-protocol.ts`、`src/main/prompts/meeting.ts`、`src/main/meeting-context.ts`、`src/main/meeting-controller.ts`、`src/main/execution/execution-kernel.ts`、`src/main/runner.ts`、`src/renderer/src/components/meeting/MeetingDetail.tsx`、`src/renderer/src/components/meeting/meetingViewState.ts`）：
  - **需用户拍板的分歧不再被误判达成共识**：`MeetingDispute` 与 `triage` 分歧草稿新增可选布尔字段 `needsChair`（宿主以纯函数 `recommendationDefersToChair` 兜底识别「由主席决定」「请用户拍板」「主席先定」等推给用户的建议，不误判「主席已要求的格式」等常规提及）；`needsChair` 分歧不进 `rebuttal`、各方 `accept` 不能关闭，只剩该类分歧且无待确认阻塞与未回应插话时 `triage` 后直入 `waiting_user / needs_decision`；最后一条分歧裁定后宿主经 `buildRuledHeadline` 将纪要 `headline` 更新为裁定内容（多条列「已裁定 N 项」要点）并把原 `headline` 移入 `summary`；界面分歧卡显示「需要你决定」标签（沿用 `.mtd-tag.is-wait` 样式）且无回应时布局正常。
  - **精简结论并消除小建议重复累加**：小建议改为以主持人合并结果为准（`selectHostSuggestions`：`triage` 非空替换 `opening`、`verdict` 非空替换 `triage`，空数组才回退上一份防丢失；成员原始建议仍留在各自发言）；提示词明确 `recommendation` 须给明确选择、已定事项通常 ≤5 条且不写条件式共识、小建议合并同类项通常 ≤6 条。
  - **消除面向用户的内部编号泄露**：给模型的未回应插话改用单次发言内稳定的短标签（如 `插话1`），`reconcileChairResponses` 映射回真实 `turnId` 并继续兼容直接返回 `turnId`；提示词约束面向用户文字不使用内部编号与英文阶段/状态名；宿主落盘纪要前经 `sanitizeMinutesForUser` / `sanitizeUserFacingText` 自动清理 `chair_xxx`、`speech_xxx` 及其空括号（不误伤代码、文件名、正常英文与 `D1`/`B1`）。
  - **自然等待释放慢退不再误报停止受阻**：自然进入 `waiting_user` 且全部发言已返回时，保活释放首次超时不立刻判 `stopState='failed'`，转为按执行代次保护的后台有界复查（默认总计约 15 秒，`ExecutionKernel.detachTaskSession` 二次调用接续等待或重试释放台账条目），确认退出即安静清理、到期未退出再标 `stopState='failed'`；复查期间可正常查看与插话，用户点击继续/散会/停止/裁定结案时由代次推进取消复查，真正停止、散会、删除仍严格确认退出。
- **团队会议 v2 试开前收尾**（`src/main/session-errors.ts`、`src/main/runner.ts`、`src/main/meeting-controller.ts`、`src/renderer/src/components/meeting/meetingViewState.ts`、`MeetingDetail.tsx`、`MeetingCard.tsx`、`src/renderer/src/polish/meeting-detail.css`）：
  - **恢复会话临时错误不再销毁会话**：新增纯函数 `isSessionInvalidError` 由 `runner.ts` 与 `meeting-controller.ts` 共用，覆盖 7 后端（claude/codex/opencode/zcode/agy/pi/workbuddy）真实会话不存在文案并要求 `404` 具备会话语境；移除 `runner.ts` 续聊失败出口的 `!state.session` 误判，503 无可用账号、429 限流、模型不存在 404、超时等临时错误保留原 `sessionId` 走既有串行增量重试，仅真正会话不存在时单次重建并投递全量上下文。
  - **结论标签与停止受阻出路**：抽离共享 `meetingResultTag`（`MeetingDetail` 与 `MeetingCard` 共用），仅 `status==='concluded'` 且 `outcome==='consensus'` 显示「已达成共识」，进行中显示「讨论中，尚未定稿」，已取消/失败显示「会议未完成」，旧会议无 `outcome` 显示「历史纪要」；`waiting_user` 停止受阻保留「继续」「按现在的结论散会（`stopIntent==='adopt'` 标「重试散会」并作主按钮）」「停止（确认框写明会议标为已取消且行动项不可再批准）」，`cancelled` 停止受阻仅保留「重试停止」；后端 `settleStop` 收口成功同步清 `stopIntent` 并在非删除态释放内存准入闸。
  - **退出状态与阻塞意见表达**：`stopState==='stopping'` 且 `pendingExits` 未写入时成员显示「正在确认退出」；阻塞意见去向按 `confirmation`（`accepted`/`self`/`held`/未结束待确认）准确展示；`rebuttal` 仅剩阻塞确认项且无分歧时状态行写「正在请提出者确认意见是否已解决」。更新 `smoke-ui-reliability`、`smoke-ui-task-state` 并固化 `smoke:ui-meeting-browser` 的 v2 六场景与 520px 窄窗回归。
- **脑内会议第 2 轮失败抬头失实与并发失败未重试**（`src/shared/inner-council.ts`、`src/main/inner-council.ts`、`src/main/prompts/council.ts`、`src/main/execution/feedback-pipeline.ts`、`src/renderer/src/components/task/CouncilPane.tsx`）：
  - 新增共享纯函数 `summarizeCouncilCompletion`，统一驱动纪要模板（`innerCouncilFeedback`）、回灌管线（`buildCouncilFeedbackPlan`）与 `CouncilPane` 界面状态展示：计划 2 轮但第 2 轮全员失败或部分失败时，抬头与界面如实标明「计划 2 轮」、具体失败/未参与人数与「以下只有第 1 轮独立意见，未经交叉质询」，保留整体 `done` 状态与第 1 轮有效观点，不改变触顶、中断与取消语义。
  - 第 2 轮并行结算后，对第 2 轮失败成员严格串行自动重试 1 次（受取消、删除、父任务存活与第 2 轮总等待上限约束）；重试成功清除旧错误并落盘无损副本，仍失败则标注「自动重试 1 次仍失败」。
- **跨 Run 读取脑内会议等回灌 `reportId` 失败与缺失提示缺路径**（`src/main/execution/feedback-store.ts`、`src/main/mcp-delegation-server.ts`、`src/main/runner.ts`）：
  - 新增 Task 级只读档案 `TaskFeedbackArchive`（按 `taskId` 严格隔离、容量有界），跨同任务后续 Run（含 `pendingFollowUp` 自动续发、`sendFollowUpNow` 打断续聊与普通 `followUp`）保留脑内会议、专项咨询、只读调查与编外借调四类报告及单调编号，防止 `ccl_1_m1_r1` 等编号在换 Run 后读不到或被新会议/新咨询覆盖；派单审核窗口与 `#seq` 保持 Run 级隔离，子任务重跑产生新 `sourceRunId` 时淘汰旧版报告防读旧版本。
  - `agentdeck_read_report` 确实查无报告时（含重启后内存清空场景），错误文案与返回体附带归属当前任务的精确磁盘副本路径或副本目录线索，不再只提示未找到。
- **手动合并改动较多时「提交合并」被禁用**（`src/renderer/src/components/git/WorkingTreePane.tsx`、`scripts/smoke-ui-git-workbench.mjs`）：合并待提交状态下不再把状态列表截断（条目超过 2000）当作提交闸门——合并提交只使用暂存区内容（已由 Git 完整写入），未解冲突仍由 `conflictFiles` 与主进程 `ls-files --unmerged` 校验；截断时提交区提示改为「提交合并仍会包含全部暂存改动」，与横幅「点击提交合并完成合并」一致；界面冒烟新增截断状态下提交合并用例。

## [0.50.0] - 2026-12-23

### 新增

- **领队续聊重评锚点**（`src/main/runner.ts`、`src/main/prompts/host.ts`、`src/main/ipc/tasks.ts`、`src/main/sidecar-server.ts`）：用户普通续聊发给有队员的领队时，在消息尾部追加一行 `【领队调度】可写 N / 只读 M · 委派剩余 K 轮。若本次新增或改变交付物，请重新评估分工，不沿用上轮决定。`。
  - 只对服务端标记为用户来源的续聊注入（桌面续聊、sidecar 续聊、待发送队列的三条发送路径）；选项回答、原单追问、会议、咨询、Goal 自动续轮、办公室会话、显式接力不注入。
  - 剩余轮数与 `agentdeck_context` 同一算法（新增 runner 私有 `resolveDelegationBudget`，MCP 上下文快照、原单追问闸与锚点共用）；暂停建单、层级上限、额度用完、无资格队员、仅只读成员时只陈述原因。
  - 时间线用户原文与待发送队列正文不含该文本；环境变量 `AGENTDECK_FOLLOWUP_DISPATCH_ANCHOR=0` 可关闭。
- **领队分工原则**（`src/main/prompts/host.ts`、`src/main/prompts/delegation.ts`）：Host Framing 对有队员的领队新增 `【领队分工原则】`（交付物变化时重判并行价值、独立交付默认考虑分工、共享文件先指定负责人、可拆却自行处理时简述原因）与「接口先行」工作流；兜底 MCP 简报的「分工红线」与文本协议的「何时派单」同步收敛。派完结束回复的现行约束不变。
- **工具列表体积预算**（`scripts/smoke-mcp-delegation.mjs`）：对 10 类角色画像计量工具数与三类 UTF-8 字节指标并设写死上限；补齐审核窗口、委派预算、临时借调成员加入、回灌轮切换下 `tools/list` 逐字节稳定的断言。
- **调度身份与派单账**（`src/shared/dispatch-identity.ts`、`src/main/dispatch-ledger.ts`、`src/main/store.ts`、`src/main/task-service.ts`、`src/main/runner.ts`、`src/main/execution/child-spawner.ts`、`src/main/transfer.ts`）：任务新增 `requestSpanId`、`segmentId`、`dispatchId`、`dispatchLedger` 四个可选字段。用户每次普通输入开一个跨度；领队每受理一张开发派单，在建树之前先在自己的派单账里落一条受理记录，建单完成后关联子单，子单每次启动追加一条执行尝试。受理前被拒、只读调查、领队的调度说明按跨度计数。
  - 只做旁路记录：建单去重键、同键互斥、跨 Run 所有权、拒单回灌、`pending` 快答的行为不变。账写入失败不影响派单，对应跨度标为不可信。
  - 身份字段只由服务端生成或继承，桌面 IPC、sidecar 与普通建单入口拒收外部传入的值。办公室与会议会话不盖戳。
  - 派单账封顶 40 个跨度、80 条记录、64 KiB，优先裁已关闭跨度里已结算的记录。旧任务没有这些字段照常可用。
- **时间线调度事实条**（`src/renderer/src/components/task/DispatchFactStrip.tsx`、`src/renderer/src/polish/dispatch-fact.css`、`src/renderer/src/hooks/turnModel.ts`、`src/renderer/src/components/task/TurnTimeline.tsx`）：每个用户输入跨度的最后一个回合之后显示一句调度事实，点击展开明细。回灌轮、补救轮、总结轮不另出条。
  - 十一种形态：已建单、有成功有失败、受理后建单失败、建单中、已中止、受理前被拒、只读调查、领队说明、本次未派但有历史交付、未派单未说明、记录不可查。
  - 「未派单」类只对开跨度时有可派队员的领队、且该跨度不再运行后显示；记录缺失时显示「调度记录暂不可查」，不显示成未派单。
  - 本地偏好 `agentdeck:dispatch-fact-strip` 设为 `off` 可隐藏。升级前的旧回合没有跨度戳，不显示。
- **调度说明与任务类型**（`src/main/mcp-delegation-server.ts`）：`agentdeck_record_round` 新增可选参数 `dispatchDecision`（`delegate` / `self` / `defer`）与 `dispatchReason`（120 字内），与 `outcome` 相互独立，不填时回执与落盘事件不变；`agentdeck_dispatch_worker` 新增可选参数 `taskType`（七值枚举，仅用于统计），非法值不拒单。两项只在 MCP 通道可填。
- **审核动作历史**（`src/main/team-evolution.ts`、`src/main/index.ts`）：同一子单多次审核时，最终裁决记录上保留最近 8 次审核动作，各带派单身份、所审的那次执行与追问次数。战绩仍按最终裁决计一条，`agentdeck_worker_reviews` 的返回字段不变。
- **领队中断后保留已受理的派单**（`src/main/runner.ts`、`src/main/execution/child-spawner.ts`、`src/main/execution/delegate-ledger.ts`、`src/main/execution/feedback-store.ts`、`src/main/delegate.ts`、`src/main/auto-merge.ts`、`src/shared/dispatch-identity.ts`）：经 MCP 派出、已记入派单账的开发子单，在领队运行失败或被「立即发送」打断时不再撤销，由同一任务的下一次运行接手。
  - 同一需求内接手（自动重试、手动重跑、Goal 续轮）：在跑的照常等待，已完成未回灌的整篇回灌，可审核、可合入；原样重发同一派单返回既有子单，不重复建单。
  - 用户发了新消息后接手：旧需求的交付只能等待、阅读、原单追问，不进审核窗口，也不会被自动合入。
  - 已进入审核或合入、状态无法确认的交付不自动接手，恢复提示列为「需人工核对」。应用重启后不自动接手。
  - 文本协议、编外借调、只读调查、原单追问，以及用户主动停止任务的行为不变。
- **派单后可继续只读工作**（`src/main/collab-protocol.ts`、`src/main/prompts/host.ts`、`src/main/mcp-delegation-server.ts`）：MCP 协议的领队用 `agentdeck_dispatch_worker` 派完单后，可继续做不产生写入的工作，做完结束回复即汇合。本批还有追问、调查、借调、咨询或会议时，仍按那些工具的要求直接结束回复。这是行为约定，不是强制只读隔离。环境变量 `AGENTDECK_B1_READONLY_COLLAB` 设为 `0` / `false` / `off` 恢复「派完结束回复」，只影响新会话。
- **写入范围预警**（`src/shared/write-scope.ts`、`src/main/runner.ts`、`src/main/delegate.ts`、`src/main/git.ts`）：`agentdeck_dispatch_worker` 新增可选参数 `writeScope` 与 `leaderWriteScope`，只支持精确文件与以 `/` 结尾的目录前缀。与在途子单或领队范围重叠时在回执与时间线提示，不拒单；回灌时按子单实际改动列出越界文件，核对失败时写明「无法完整核验」。
- 新增冒烟 `smoke:dispatch-identity`、`smoke:dispatch-runtime`（已接入 `smoke:all`）与 `scripts/smoke-ui-dispatch-fact.mjs`（已接入 `smoke:ui`）。
- 新增冒烟 `smoke:write-scope`、`smoke:write-scope-runtime`、`smoke:dispatch-ownership`、`smoke:p2-integration`（已接入 `smoke:all`）。

### 变更

- **压缩借调与脑内会议的工具描述**（`src/main/mcp-delegation-server.ts`）：`agentdeck_borrow_worker` 顶层描述 694 → 489 字节，`agentdeck_convene_council` 454 → 371 字节，领队全能力画像的工具列表 22100 → 21808 字节；审批、只读与 edit 边界、Issue 内复用、分身继承、自包含、同回合不派单、受理后结束回复等语义逐条保留并加断言，`inputSchema` 未改。
- **咨询工具定义在会话内冻结**（`src/main/mcp-delegation-server.ts`）：`agentdeck_consult_captain` 的描述、`to` 参数形态、是否暴露，以及它带出的 `agentdeck_read_report` 暴露资格，改为取会话注册时的快照。此前顾问名单增减、改名、改角色、重排或咨询能力开关变化都会改写 `tools/list`。工具执行与 `agentdeck_context` 仍用实时名单。初始没有顾问的会话，会话内新增顾问后要到下一次会话才出现该工具。
- **领队画像的工具列表体积上调**（`scripts/smoke-mcp-delegation.mjs`）：上面三个新参数让五类领队画像的工具列表各增加 398 字节，对应预算按实测值上调，余量仍不超过 5%；借调与脑内会议的 schema 哈希未变。
- **「立即发送」不再取消已受理的 MCP 子单**（`src/main/runner.ts`、`src/main/pipeline/issue-pipeline.ts`）：此前会级联取消全部子单。现在已记账的 MCP 子单继续运行，由新的运行接手；文本协议与借调子单照旧取消。用户点「停止」仍取消全部子单。
- **协作工具回执统一**（`src/main/mcp-delegation-server.ts`）：九个异步协作工具受理时同时返回 `ok` 与 `accepted`，下一步提示统一为 `nextStep`（接力与收官保留 `note`），非致命提醒统一放 `warnings`；派单回执补 `dispatchId`，命中接手的旧单时带 `adopted`。`agentdeck_record_round` 与 `agentdeck_worker_reviews` 的返回不变。
- **借调开关与队员名册形态在会话内冻结**（`src/main/mcp-delegation-server.ts`）：会话中途切换借调开关不再改变 `tools/list`；执行时仍按实时权限受理或拒绝。
- **领队画像的工具列表体积再次上调**（`scripts/smoke-mcp-delegation.mjs`）：两个写入范围参数加 344 字节，派单工具描述加 42 字节，预算按实测值登记。
- **建单入口拒收内部身份字段**（`src/main/sidecar-server.ts`、`src/main/task-service.ts`）：sidecar 的 `tasks.create` / `issues.create` 带 `dispatchId`、`requestSpanId`、`segmentId`、`dispatchLedger`、`delegateOwnerRunId` 会被拒绝。
- **sidecar 续聊入口改为严格校验**（`src/main/sidecar-server.ts`）：`tasks.followup` 的 `options` 改用与桌面 IPC 相同的 `parseFollowUpOptions` 白名单，未知字段（含 `origin`）会被拒绝；此前为原样透传。
- 脑内会议、1v1 咨询、Goal 自动续轮到 `TaskRunner.followUp` 的透传点改为只挑选各自声明的字段（`src/main/index.ts`、`src/main/sidecar-runtime.ts`），行为不变。

## [0.49.0] - 2026-12-21

### 新增

- **Agent 管理界面自定义分组**（`src/main/agent-groups.ts`、`src/main/agents.ts`、`src/main/ipc/catalog.ts`、`src/preload/index.ts`、`src/shared/contracts.ts`、`src/renderer/src/components/AgentsView.tsx`、`agents/AgentListPanel.tsx`、`agents/AgentGroupFilterBar.tsx`、`agents/AgentGroupManagerModal.tsx`、`agents/AgentGroupMoveMenu.tsx`、`agents/AgentCard.tsx`、`agents/AgentStudio.tsx`、`src/renderer/src/polish/agent-groups.css`、`foundation.css`）：
  - 新增 `AgentGroup` 与 `AgentInfo.groupId` 数据模型：执行 Agent 单选归属 1 个自定义分组（系统内置引擎不参与，未指定或指向已删分组自动归入「未分组」）；分组落盘 `userData/agent-groups.json`（原子写），删组时级联清空成员 `groupId` 但保留成员。
  - 新增 `agents:groups-list` / `groups-save` / `groups-new-id` IPC 通道与 `onGroupsUpdated` 广播，分组 DTO 纳入 IPC 校验白名单，并兼容热更期旧 preload。
  - 团队编制支持分组折叠/平铺视图切换、全部折叠/展开、按分组筛选、HTML5 拖拽改组、卡片快捷移组菜单、分组管理弹窗（新建/编辑/配色/排序/删组确认）以及 AgentStudio 分组选择与名片实时预览；样式全量使用设计令牌。
- **局部与全局规则支持「仅队长注入」与会话身份匹配**（`src/shared/workspace-rules.ts`、`src/main/workspace-rules.ts`、`src/main/runner.ts`、`src/renderer/src/components/WorkspaceContextPanel.tsx`、`src/renderer/src/polish/foundation.css`）：
  - 新增 `RuleMatchContext.isCaptain` 与 `isLeaderOnlyTarget`：`target: 'leader'` 规则可命中由队长身份执行的顶层会话（含暂无下属的队长/队长头衔单兵会话），而队长作为子任务队员、脑内会议、咨询或办公室执行时不注入；规则面板补充对应开关与说明。

### 变更

- **锻造师 / 分诊师 / Git 助手提示词稳定性与判定质量重构**（`src/main/prompts/forge.ts`、`triage.ts`、`git.ts`、`src/shared/forge.ts`、`triage.ts`、`docs/PROMPTS.md`）：
  - 锻造师技能升至 v7：补可写岗位出稿示例、禁写平台协议、评测预期取自岗位与职责边界，解析器容错字符串内裸控制字符，评测缺少正反对照样例时拒绝计分。
  - 分诊师技能升至 v3：篇幅不定档、审查至少 `low`、省略追问沿用当前档；Git 助手提交信息只借前缀格式不借 type，解冲突限定重建写入范围，审查先给出合入结论。
- **仓库脱敏与密钥防误推规则**（`.gitignore`、`docs/`、`scripts/`、`src/main/delegate.ts`）：清理文档、预览页与 smoke 用例中的内网地址、本机路径与真实仓库名；`.gitignore` 增加 `*.pem` / `*.key` / `*.p12` / `*.pfx` 与 `tmp/` 防误推。
- **测试覆盖**：新增 `smoke:agent-groups`（42 项断言），扩展 `smoke-workspace-rules`（队长身份注入/不注入全角色矩阵）、`smoke-prompts`（锻造师 v7、分诊师 v3）与 `smoke-ui-agent-studio`（场景 7 分组选择与名片预览）用例。

## [0.48.0] - 2026-12-18

### 新增

- **Git 工作台新增「手动合并」拉取方式**（`src/main/git.ts`、`src/shared/git-ui.ts`、`src/renderer/src/components/git/GitWorkbenchView.tsx`、`docs/ARCHITECTURE.md`）：
  - 拉取方式新增 `manual-merge`：能快进时直接更新，分叉时 `--no-commit` 保留合并现场并暂停自动解冲突与后续推送；状态新增 `pendingMerge`（读取 `MERGE_HEAD` 预填可编辑合并说明）。
  - 合并提交复核 `expectedMergeHeadSha`，未解冲突、合并期 amend 与已有暂存改动一律拒绝，只提交暂存区内容；冲突未完成时同步守卫禁止 fetch 以外操作，手动合并期间禁用自动派 Agent。

## [0.47.1] - 2026-12-18

### 修复

- **普通推送按目标记住首次确认、Worker 提交风险按扫描范围去重提醒**（`src/main/git-ui/sync.ts`、`src/shared/git-ui.ts`、`src/renderer/src/components/git/GitWorkbenchView.tsx`）。

## [0.47.0] - 2026-12-18

### 新增

- **支持无工作区建任务与更稳健的 Git 工作区交付/合并/推送确认**（`src/main/runner.ts`、`src/main/git.ts`、`src/main/store.ts`、`src/main/task-service.ts`、`src/main/transfer.ts`、`src/main/prompts/host.ts`、`src/renderer/src/components/WorkspaceSwitcher.tsx`、`docs/` 等）：队员成果默认保留为未暂存改动，无工作区任务可正常创建与运行，并加强 Git 合并与推送确认交互。

## [0.46.2] - 2026-12-18

### 变更

- **聊天时间线过程外层折叠层次优化**（`src/renderer/src/components/task/TurnTimeline.tsx`、`src/renderer/src/polish/detail.css`、`chat-stream.css`、`dock.css`）：
  - 调整外层过程折叠容器 `.turn-process-fold` 与多轮分节 `.turn-process-round` 结构，展开后经 `ProcessRoundItems` 原样保留各段折叠 `.worklog`、中间模型回复气泡与 `.turn-action` 协作卡片；折叠态按需延迟挂载 `.turn-process-fold-body`，并同步更新对话流与 Worker 停靠面板样式。
  - 仅单轮且只有单一 `work` 工作过程块与最终回复时不套外层 `.turn-process-fold`，直接渲染单个 `.worklog` 与最终汇报气泡。

### 修复

- **修复单轮仅含结构化协议卡片的回合被外层折叠隐藏问题**（`src/renderer/src/components/task/TurnTimeline.tsx`、`scripts/smoke-ui-background-wait.mjs`）：当单轮无中间回复文本且至多含有一段 `work` 过程时跳过外层 `.turn-process-fold`，确保 `ContinueCard` 等独立协议卡片直接外露展示；同步补齐 `smoke:ui` 单轮接力卡片外露守卫。
- **修复只读历史执行快照忽略运行状态导致失败过程被误折叠**（`src/renderer/src/components/task/WorkerPane.tsx`、`src/renderer/src/components/task/TurnTimeline.tsx`）：`WorkerPane` 只读模式透传 `snapshotStatus`，使 `TurnTimeline` 按历史执行自身的 `failed` / `cancelled` / `running` / `queued` 状态生效折叠守卫，确保失败日志与工具编辑快照保持可见可查。

## [0.46.1] - 2026-12-17

### 变更

- **Git 工作台并行刷新与按需执行合并预检（YOU-514）**（`src/shared/git-ui.ts`、`src/preload/index.ts`、`src/main/git-ui/index.ts`、`integration.ts`、`status.ts`、`sync.ts`、`src/main/ipc/git-ui.ts`、`src/renderer/src/components/git/GitWorkbenchView.tsx`、`useGitFeedback.ts`）：
  - `integrations` 新增 `mode?: 'summary'` 摘要模式（返回 `summaryOnly: true`）：非审查视图先行跳过逐分支 `diff`、历史预检（`inspectIntegrationHistory`）与等价同步探测，切换至「集成分支审查」页签时再自动补拉完整预检；兼容已弃用/归档分支的状态分层规则。
  - `getStatus` 并行执行 `readStatus` 与分支引用查询，`resolveRemoteTarget` 支持复用 `currentBranch` 减少重复 `symbolic-ref` 调用；工作台合并突发变更刷新并禁止刷新期间并发重入。

### 修复

- **Git 提交历史改用 `--date-order` 按时间排序**（`src/main/git-ui/log.ts`）：将 `getLog` 排序参数由 `--topo-order` 改为 `--date-order`，确保多分支提交按时间交错排列且保持子先于父。

## [0.46.0] - 2026-12-17

### 新增

- **Git 工作台集成分支等价同步识别、状态分层与人工弃用/清理**（`src/shared/git-ui.ts`、`src/shared/types.ts`、`src/preload/index.ts`、`src/main/git-ui/integration.ts`、`index.ts`、`src/main/ipc/git-ui.ts`、`src/main/auto-merge.ts`、`src/renderer/src/components/git/GitDismissDialog.tsx`、`GitRepoSidebar.tsx`、`GitWorkbenchView.tsx`、`IntegrationReviewPane.tsx`）：
  - 预检新增 cherry-patch 与 squash 等价同步识别（`preflight: 'equivalent'`），已合入、等价或内容相同的任务分支自动移出待合入计数与冲突告警；审查列表引入状态分层标记 `archived`（区分 `equivalent`、`merged`、`dismissed`、`orphan`），侧栏折叠收起为「历史 / 已归档」分组以免干扰当前开发。
  - 新增「弃用 / 标记已人工同步」操作与 IPC 通道（`git-ui:dismiss-integration`、`GitDismissDialog`），可将不再需要合入的任务分支持久化记为 `mode: 'dismissed'`，并按需安全清理关联非活跃托管 `.agentdeck-worktrees` 目录与本地 `agentdeck/task-*` 分支（含当前检出分支保护与脏工作树风险提示）。
- **聊天时间线过程折叠与监测事件原生融合**（`src/renderer/src/hooks/turnModel.ts`、`src/renderer/src/components/task/TurnTimeline.tsx`、`src/renderer/src/polish/detail.css`、`chat-stream.css`、`dock.css`）：
  - 回合模型支持将监测组（`MonitorTimelineGroup`）按事件序列 `seq` 稳定归并进对应 `work` 块（`mergeWorkLogEntries`、`attachMonitorGroup`），流式开放文本气泡不被监测事件拆分或打断。
  - 新增单轮与多轮连贯回合的「工作过程」折叠分组（`ProcessFoldTurnGroup` / `ProcessStepRows`），汇总展示工具调用、监测摘要胶囊（`MonitorChips`）、协作卡片与过程消息，外露最终汇报气泡与合并用量角标。

### 修复

- **底层 Worktree 巡检与孤立侧车安全清理**（`src/main/git.ts`、`src/main/ipc/system.ts`）：`pruneWorktrees` 与 `inspectWorktrees` 枚举 `.metadata/*.json` 原始文件名并在目录与 Git 注册均已消失时回收陈旧/损坏侧车；`shouldKeepTaskWorktree` 与巡检逻辑忽略 `mode === 'dismissed'` 的集成记录，避免已弃用分支或残留目录滞留与误报。
- **接力最终阶段收官后追问状态保留**（`src/main/runner.ts`、`src/renderer/src/components/TaskDetail.tsx`）：最终阶段已声明 `all_done` 收官后发起追问保留原收官完成态，仅非完工收官（`paused` / `blocked`）或重新发起阶段接力时清除旧收官；追问选项栏（`pendingQuestion`）等待期间暂不显示链尾收官横幅。

## [0.45.0] - 2026-12-17

### 新增

- **统一监测器内核与全 6 类等待监测交权（M0–M7）**（`src/main/execution/monitor/`、`background-observer.ts`、`background-wait-monitor.ts`、`worktree-build-monitor.ts`、`turn-settle-monitor.ts`、`monitor-events.ts`、`execution-kernel.ts`、`child-wait.ts`、`git.ts`、`runner.ts`）：
  - 在 Electron / Sidecar / `TaskRunner` 组合根统一由 `MonitorManager` 承接 `child-task`、`dispatch-ack`、`background-task`、`turn`、`tool-call` 与 `worktree-build` 全 6 类监测的创建、调度与单一裁决，并输出结构化 `kind: 'monitor'` 时间线事件。
  - 修复回合内干等后台任务、后台静默误杀、多裁决者竞速与建 worktree 盲等超时问题：确认存活只受总上限约束、静默仅标记不树杀、建树四阶段周期可见且按单调进展在总上限内顺延；新增 `smoke:monitor-invariants`（86 组不变量 + 214 项源码变异红证）纳入 `smoke:all`。
- **脑内会议回归自身分身与编外借调审批机制**（`src/main/borrow-service.ts`、`src/shared/borrow.ts`、`src/main/inner-council.ts`、`team-evolution.ts`、`mcp-delegation-server.ts`、`src/renderer/src/ui/BorrowConfirmBar.tsx`、`borrow-confirm-flow.ts`）：
  - 脑内会议收紧为召集人自身多视角分身，移除异源借用参数，单场最大分身数移入设置（`maxCouncilMembers`，1–10）。
  - 新增 `agentdeck_borrow_worker` 编外借调工具，支持 `readonly`（共享工作区只读复核）与 `edit`（隔离 worktree 改动并走标准审核合入）双模式；一律走右上角人工审批条（无倒计时自动放行、无 UI 严格 fail-closed），批准一次即可成为本 Issue 临时队员免重复审批，并支持按需永久加为可咨询专员或名下队员。
- **Git 工作台 2FA 账号凭据支持**（`src/main/git-ui/credentials.ts`、`sync.ts`、`src/main/ipc/git-ui.ts`、`src/renderer/src/components/git/GitCredentialDialog.tsx`、`GitWorkbenchView.tsx`）：支持 PAT 引导、系统 GCM 托管与先验再存流程，完善 2FA 仓库鉴权体验。

### 变更

- **三通道壳基座同步刷新（v0.44.0 → v0.45.0）**：同步重打并部署 `renderer` + `payload` + `shell` 便携包 `agentdeck-0.45.0-portable-win-x64.zip`。

### 修复

- **一次性 CLI 退出期 stdout 排空竞态**（`src/main/backends/cli-common.ts`）：`runCliJsonl` 改为等待 `close` 确认 `stdout`/`stderr` 排空后再兑现 `exited`（`exit` 时立即收口空转监测并设 1000ms 有界排空兜底），杜绝 Windows 命名管道下子进程写完最终 `result` 立即退出时被提前误判「无文本输出」；同步补齐 `smoke:cli-errors` 排空回归并更新 `smoke:agy` 断言对齐 `onTurnActivity`。
- **报告版本读取闸与脑内会议运行归属隔离**（`src/main/execution/feedback-store.ts`、`src/main/inner-council.ts`、`src/main/mcp-delegation-server.ts`）。

## [0.44.0] - 2026-12-17

### 新增

- **桌面级全类型文件预览、离线沙箱编译与前端工程 Dev Server 托管**（`src/main/preview-server.ts`、`dev-server-manager.ts`、`workspace-listing.ts`、`ipc/workspace.ts`、`src/shared/preview.ts`、`src/renderer/src/ui/WorkspacePreview.tsx`、`SideDock.tsx`、`src/renderer/src/ui/preview/`）：
  - **主进程隔离本地静态服务（`PreviewStaticServer`，零运行时 npm 依赖）**：绑定 `127.0.0.1:0`、按工作区分配 128-bit 令牌并经 `realpath` 双重 containment 防逃逸；支持 `HTTP Range (206 Partial Content)` 字节流分片直出大视频/音频/PDF，支持 HTML 运行期 console/error 桥接、内存 LRU 沙箱托管与离线 React 18 UMD 运行时分发。
  - **全类型渲染面板与右侧分屏体验升级**：统一落位右侧分屏（拖拽宽度上限放宽至约 72%），新增一键全屏展开与独立窗弹出；覆盖静态网页（桌面/平板/手机视口 + 运行报错条）、独立 `.jsx`/`.tsx` 与聊天代码块离线沙箱编译运行（渲染层懒加载 `sucrase`）、Markdown 阅读/源码双切与目录大纲、Chromium 原生 PDF 与音视频流式播放、CSV/TSV 交互表与 JSON/JSONL 折叠树、Office `.docx`/`.xlsx` 应用内安全渲染（懒加载 `mammoth` DOM 白名单清洗 + `read-excel-file` 多表筛选排序）、桌面级图片灯箱（缩放/平移/旋转/底色切换/上下张）以及未知二进制文件信息卡。
  - **前端工程 Dev Server 托管（`DevServerManager`）**：自动探测 `package.json` 脚本、显式确认后启动、实时日志流与 `localhost` 端口自动嗅探、应用退出自动清理进程树；新增 `smoke:preview-server` 与 `smoke:desktop-preview-ui` 回归并纳入 `smoke:chat`。

### 变更

- **三通道壳基座刷新（v0.34.0 → v0.44.0）**：同步重打并部署三通道全量产物（`renderer` + `payload` + `shell` 便携包 `agentdeck-0.44.0-portable-win-x64.zip`），基座内置 `0.35.0`–`0.44.0` 全部主进程与渲染层增量。

## [0.43.0] - 2026-12-16

### 新增

- **Git 工作台与多仓审查**。从仓库工具栏或多仓总览直接定位待合入任务，查看源分支、目标分支、独有提交和文件差异。隔离预检区分冲突、内容相同但历史未合入，以及无法可靠判断的情况。
- **变更与历史阅读**。支持按路径筛选文件、仅暂存筛选结果、键盘浏览提交历史和双引用比较。窄窗口可收起仓库导航，提交区和差异工具栏按可用宽度调整布局。

### 修复

- **Git 操作安全**。切换仓库后丢弃过期审查结果，登录重试和自动拉取后重新核对推送目标。统一待合入计数与详情，隐藏已删除的旧分支和已合入的干净分支。

- **ZCode 的工具事件没有被回合看门狗按工具配对**（`src/main/execution/execution-kernel.ts`）：ZCode 适配器发出的工具事件带的是 `toolCallId`，其余后端是 `toolId`，而看门狗只认后者，于是 ZCode 的工具一律落入匿名计数——同一工具重复出现 started 只配到一个结果时，工具在途宽限就退不掉，回合之后的空转要等放宽后的上限才判停。现在两种字段都认。`smoke-long-running-timeout`（此前没有脚本入口，现挂进 `smoke:all`）新增 ZCode 形状的回归。

## [0.42.0] - 2026-12-16

### 新增

- **接入 Pi 与 WorkBuddy Code CLI 后端全链路**（`src/main/backends/pi.ts`、`workbuddy.ts`、`mcp-injection.ts`、`src/shared/types.ts`、`thinking.ts`、`context-usage.ts`、`src/main/runtime.ts`、`agents.ts`、`ipc/catalog.ts`、`src/renderer/src/components/agents/`、`extensions/`）：
  - **Pi Agent CLI（`@earendil-works/pi-coding-agent`）**：长驻 `--mode rpc` 双向 JSONL 适配器（严格 LF 分帧、Windows `pi.cmd` + `pi-launcher.js` 定位、逐回合思考深度切换、`--extension` 隔离注入 MCP 与 API 预设、原生 `resume`/`--fork`/`compact` 与上下文占用监测）。
  - **腾讯 WorkBuddy Code（`@tencent-ai/codebuddy-code`）**：一次性 `stream-json` 适配器（支持 `codebuddy`/`workbuddy`/`cbc` 定位与多源模型目录、`--effort` / `--settings` 思考控制、`--mcp-config` 隔离注入、子代理流过滤与原生 `resume`/`--fork-session`/`/compact`）。
  - 同步补齐能力资产矩阵 8 后端展示、Agent 设计工作台 2×4 网格，并新增确定性离线冒烟 `smoke:pi` / `smoke:workbuddy` 纳入 `smoke:all`。
- **自动化 Deck v2、能力资产中心（Capability Hub v2）与 Agent 会话级 MCP 注入**（`src/main/automation-engine.ts`、`cli-scanner.ts`、`backends/mcp-injection.ts`、`src/renderer/src/components/automation/`、`extensions/`、`agents/AgentStudio.tsx`）：
  - 自动化升级为单画布 Automation Deck v2（任务剧本启动台 + 可回放 5 节点智能值班管线），补齐 `AutomationEngine`（Cron/日程计算、`{{var}}` 模板插值、Git 变动门控、配额熔断、零消耗预演与 JSONL 运行史）。
  - 扩展升级为能力资产中心 Capability Hub v2：跨 CLI 装配矩阵、按需详情抽屉、`skills.sh` 在线搜索与一键安装、本机 CLI 反向扫描纳管、MCP JSON 导入与脱敏连通性探测、独立扩展源抽屉与收拢式 CLI 高级管理。
  - 打通 Phase 2 会话级 MCP 运行时注入（`Agent.attachedMcpServers` → `runner.ts` 同步解析 → `claude` / `agy` / `codex` / `pi` / `workbuddy` 按会话隔离注入，含保留名防护与 Bearer 环境变量隔离）及 `AgentStudio` 装配联动；新增 `smoke:session-mcp` 等全套回归。
- **统一回灌管线、外层动作闭环与断链安全恢复**（`src/main/execution/feedback-budget.ts`、`feedback-store.ts`、`feedback-pipeline.ts`、`turn-coordinator.ts`、`src/main/delegate.ts`、`runner.ts`）：新增结构化 `agentdeck.feedback` 边界事件与四类回灌无损落盘（泛化 `agentdeck_read_report(seq | reportId)`、8k/12k 硬顶、公平升级与自动拆批）；引入纯 Node `turn-coordinator` 统一外层闭环（`investigate` → `consult` → `council` → `delegate` 零孤儿单）、`ask_user` 受理期双向互斥与 `sendTurn` 断链单次安全恢复，新增 4 套 `smoke-feedback-*` 专项回归。
- **对话工作台升级与应用内网页、代码和图片预览**（`src/main/web-preview.ts`、`src/renderer/src/components/task/TaskComposer.tsx`、`TurnTimeline.tsx`、`FilesPane.tsx`、`ChatResources.tsx`、`src/renderer/src/ui/WorkspacePreview.tsx`）：全面换代任务详情聊天消息流与输入区，支持应用内网页浏览及文件/代码/图片分屏预览；新增 `smoke:chat` 回归集。
- **普通领队只读调查子单公开展示与同回合多项并行**（`src/main/execution/child-wait.ts`、`delegate.ts`、`TurnTimeline.tsx`）：普通领队发起的只读调查自动投影 Issue 并在看板、子单列表、命令面板与执行拓扑透明展示（会议内部调查保持隔离）；支持同回合批量建单与单次并行等待（`runInvestigateBatch`）及审查回灌后继续派单。

### 变更

- **提示词与 MCP 工具指引精简**（`src/main/prompts/`、`src/main/mcp-delegation-server.ts`）：优化锻造师、分诊师与 Git 助手提示词并保留自定义技能；精简 MCP 工具说明并统一角色权限、追问与接力指引。

### 修复

- **家族备注上限升级与超长硬拒写**（`src/shared/family.ts`、`src/main/family-notes.ts`、`mcp-delegation-server.ts`、`prompts/host.ts`）：单条上限提升至 2000 字、总注入上限提升至 8000 字；`add`/`update` 超长返回 `invalid-input` 与实际/上限字数及拆条指引，杜绝静默截断。

## [0.41.0] - 2026-12-16

### 新增

- **内置 Git 工作台阶段 3 完整能力**（`src/main/git-ui/patch.ts`、`log.ts`、`index.ts`、`src/renderer/src/components/git/GitDiffViewer.tsx`、`GitComparePane.tsx`、`GitBlameView.tsx`、`GitMultiRepoPane.tsx`）：支持 Diff 行级精准暂存/撤回/丢弃、双引用差异对比、文件追踪历史与逐行 Blame 视图、多仓总览与批量状态检查；同步升级傻瓜式一键拉取推送与可选冲突自动解决引导（`smoke:git-workbench` 补齐回归）。
- **新版咨询（Consult）**（`src/main/consult-service.ts`、`src/main/ipc/consults.ts`、`src/shared/consult.ts`、`src/renderer/src/ui/ConsultConfirmBar.tsx`、`src/renderer/src/components/task/ConsultPane.tsx`、`ConsultCard.tsx`）：替代旧版复用全局隐藏办公室单的黑盒路径——旧版没有可见界面与入口、领队回合末静默触发且无法打断、答复只作为内部消息喂回、不带工作区导致跨项目串味。现在咨询绑定当前工作区，经右上角悬浮确认条倒计时确认（与思考分诊条堆叠不重叠），可单独中止；时间线卡片同时展示提问与对方答复；同一任务支持多轮讨论。新增 `smoke-consult`、`smoke-consult-ui`。
- **Agent 管理主页与设计工作台**（`AgentsView` 重构、`src/renderer/src/components/agents/`）：管理主页按分段导航拆分为子组件；点击任意 Agent 或「新建 Agent」进入全页双栏设计工作台（身份与外观等分组编辑），替代原窄弹窗。视觉以 `docs/plan/consult-redesign-and-agents-studio-prototype.html` 为基准。新增 `smoke-ui-agent-studio`。
- **大仓建树：自动侦测、双维度超时与进度活性看门狗**（`src/main/git.ts`、`src/main/execution/child-spawner.ts`）：追踪文件数 ≥ 10,000 或 HEAD 追踪总字节 ≥ 2 GiB 判定为大仓并注入提示；`worktree add` 的超时按文件数与体量双维度计算（基础上限 30 分钟），持续有进度时平滑延长、停滞才判超时；Windows 写命令启用 fscache 隔离。详见 `docs/WORKTREE-BIG-REPO-PERF.md`。

### 修复

- **修复 Git 工作台分支胶囊计数重叠**（`GitWorkbenchView.tsx`、`git-workbench.css`）：优化分支胶囊同步计数排布，避免窄宽下计数重叠。
- **只读调查/审码超过 10 分钟被静默丢弃**：`agentdeck_investigate` 的等待此前写死 10 分钟，到期把「调查任务超时」当报告回灌并让领队继续，调查子单却不取消、照常跑完，结果再无通道送回领队（现场：审码判官 13 分 46 秒出完整审查，领队已被唤醒并自查收场）。现在等子任务统一走 `src/main/execution/child-wait.ts`：不设固定时限，子单在推进就一直等；触顶（4 小时，与 CLI 后台任务等待同源）如实告知「尚未完成」且不取消子单。调查处理器回执带类型（`report` / `failed` / `pending`），时间线只有真拿到报告才写「调查结果已回灌」；等待期间领队挂起为「调查中」并让出调度槽，按心跳把「仍在等」落到时间线；等待结束后才出结果的调查随领队下一条消息整篇补送（迟到回灌，只送一次）。调查子单新增 `investigation` 标记用于识别，委派循环的两处等待同迁到该原语。新增 `smoke-meeting-investigate` 对生产调查处理器的直接覆盖。委派预算收尾只确认本轮真正回灌的子单（触顶时仍在跑的保留未送达标记）；重试退避中的失败不算终局；报告与队员名进入领队提示词前转义协议字面量。
- **一直在出活的长回合被「等待回合结束超时（30 分钟）」掐断**：zcode 适配器的回合裁决上限按 send 起算的总时长计，一个持续产出事件超过 30 分钟的回合会被从中间掐断。现改为按「静默」判停——回合期间每条协议消息（含不发给界面的事件）都重置计时，静默满上限才裁决（后台回调回合同改），超时文案注明「无事件」；新回合起步时撤掉旧回合的静默计时，旧回合的迟到结果不再染指新回合。`smoke-zcode-protocol` 新增「持续吐事件的长回合」场景。

## [0.40.0] - 2026-12-15

### 新增

- **内置 Git 工作台 v4 升级：DPAPI 加密凭据密码库、直弹登录与防爆窗 UI**：
  - **DPAPI 加密凭据密码库与按次临时凭据注入**（`src/main/git-ui/credentials.ts`、`sync.ts`、`ipc/git-ui.ts`、`src/preload/index.ts`、`src/shared/git-ui.ts`）：基于系统 `safeStorage`（Windows DPAPI）按主机加密存储 Git 账密/PAT，同步时经本地一次性环回凭据桥安全注入（绝不写入 URL 或日志）；遇 `auth-required` 直弹内置登录窗（`GitCredentialDialog.tsx`），支持单次认证与密码库增删管理。
  - **v4 防爆窗布局、中文悬浮提示与全局操作锁定**（`GitWorkbenchView.tsx`、`GitTooltip.tsx`、`WorkingTreePane.tsx`、`LogGraphPane.tsx`、`GitRepoSidebar.tsx`、`ConflictBanner.tsx`、`git-workbench.css`）：解决超长路径/分支名/按钮组导致的界面溢出爆窗，新增统一中文悬浮提示组件与写操作进行中全局锁定态。

### 修复

- **修复 Windows Git 写命令 `fscache` 竞态**（`src/main/git-ui/exec.ts`、`status.ts`）：避免 Windows 文件系统缓存导致的写入后状态竞态与误判。`smoke-git-ui-core` 与 `smoke-ui-git-workbench` 同步补齐回归。

## [0.39.0] - 2026-12-15

### 新增

- **内置 Git 工作台实机体验与视觉升级（v3）**：
  - **主进程大仓稳定性与高频操作补齐**（`src/main/git-ui/exec.ts`、`refs.ts`、`log.ts`、`sync.ts`、`src/main/index.ts`）：
    - 支持选中文件局部贮藏（`stashOp.save` 传 `files[]`，借助隔离临时索引 `GIT_INDEX_FILE` 安全局部 Stash，不误伤其他暂存/未暂存文件）。
    - 支持从历史提交单独检出指定文件（`commitOp: checkout-file`）与按默认应用打开文件（`revealFile` 传 `open: true`，拦截可执行脚本与程序）。
    - 远端同步遇 `auth-required` 支持用户显式点击后唤起交互式 Git Credential Manager 登录重试（`allowInteractiveAuth`）。
    - 写入类 Git 命令新增 `index.lock` 冲突退避重试（含多行 CRLF 警告下正则匹配修复），适配真实大仓并发场景；补齐 `git-known-workspaces.json` 与旧版授权白名单兼容迁移。
  - **渲染层交互反馈、文件快捷操作与视觉打磨**（`GitWorkbenchView.tsx`、`WorkingTreePane.tsx`、`LogGraphPane.tsx`、`GitDiffViewer.tsx`、`GitOutputDrawer.tsx`、`GitRepoSidebar.tsx`、`useGitFeedback.ts`、`gitFileActions.ts`、`git-workbench.css`、`Toasts.tsx`）：
    - 统一操作级错误观测与反馈横幅（含凭据失败一键重试入口）、文件快捷复制路径/Diff 补丁/打开定位、分栏比例优化与视觉层次全面精修。`smoke-git-ui-core`、`smoke-git-ui-log-graph`、`smoke-ui-git-workbench` 同步补齐回归。

## [0.38.1] - 2026-12-15

### 修复

- **根治 Git 工作台「集成分支审查」僵尸/已合入/重复项积压与合入后残留分支**：
  - **过滤僵尸与已合入分支、合并接力与工作树重复项**（`src/main/git-ui/integration.ts`）：`getIntegrations` 跳过 `merged_to_base` 且无待合入分支的历史任务以及本地已不存在的分支；按分支名去重多阶段接力任务，并将匹配的 `-integrated` 托管工作树改动与冲突合并到同一 `integration` 条目不再翻倍展示；过滤已合入当前分支（`aheadCount === 0`）且无脏工作树的非活跃项，收紧 `needsMerge` 仅在 `aheadCount > 0` 时为真。
  - **精确统计仓库待合入集成分支角标**（`src/main/git-ui/guard.ts`）：`pendingIntegrationCount` 改为基于去重候选分支与单次 `git for-each-ref --no-merged HEAD` 实测，不再计入已删或已合入的历史分支。
  - **SHA 绑定审查合入后自动原子清理源分支与集成工作树**（`src/main/auto-merge.ts`）：修复 `mergeTaskIntegrationToBaseLocked` 传入 `expectedSourceSha` 时无条件 `continue` 跳过回收的问题；源分支未漂移时正常回收工作树并以 `git update-ref -d <ref> <expectedSha>`（且确认无工作树检出）原子删除，合入期间外部推进的新提交仍安全保留至 `deferredSources`。
  - **审查台与联动树补齐安全删除分支与工作树跳转闭环**（`IntegrationReviewPane.tsx`、`GitRepoSidebar.tsx`）：合并后的 `integration` 条目带 `worktreePath` 时保留「查看工作树实时改动」入口；新增带危险二次确认与活跃/工作树占用/只读守卫的「删除分支」按钮与侧栏右键菜单。`smoke-git-realign-guard` 与 `smoke-ui-git-workbench` 补齐真实 Git 与 UI 回归用例。

## [0.38.0] - 2026-12-15

### 新增

- **并发上限开放至 1–32 + 领队「挂起」状态与等待期让槽**：
  - **双通道并发 1–32 与即时唤醒**：`src/shared/types.ts` 定义统一上下界 `CONCURRENCY_MIN = 1` / `CONCURRENCY_MAX = 32`；设置页「常规 → 执行」开放「并发任务数（1–32）」与此前隐藏的「委派队员并发数（1–32，默认 3，隔离 worktree 独立计数）」双滑杆；`settings:set` 调大并发后立即调用 `runner.pumpScheduler()` 拉起排队任务，`loadSettings()` 补齐读取侧越界归一化。
  - **调度器等待期让槽、软上限即时唤醒与二层防死锁**：`Scheduler`（`src/main/scheduler.ts`）新增按发射身份追踪的 `activeSlots`、`yieldSlot()` 与 `reclaimSlot()`——队长在委派循环（含预算收尾）与脑内会议等待期间主动让出并发槽，立即放行队列中后续任务并根治「子领队占满 worker 槽导致下级队员饿死」的二层死锁；队员回报后软上限即时唤醒审核/合入，取消/异常退出按发射身份安全收口不漂移。
  - **全工作台一等「挂起」视觉呈现**：引入非持久运行态字段 `Task.suspended`（保留 `status === 'running'` 兼容全库运行态/锁归属不变式，并在终态/取消/重试/重启全边界清理），于 `tokens.css` 暗/浅双主题新增沉静紫罗兰 `--status-suspended*` 令牌，统一接入 `TaskDetail`（顶栏挂起胶囊 + 静态运行檐显示等待数量与已让出并发槽）、`BoardView`（虚线紫罗兰卡片 + 挂起徽章）、`TabBar`（紫罗兰空心点 + 挂起标并隐藏运行滑条）、`MissionTree`、`RightDrawer`、`WorkerPane`、`IssuesView` 与命令面板。新增 `smoke:concurrency-suspend` 与 `smoke:ui-suspended-concurrency` 并入 `smoke:ui` / `smoke:all`。
- **内置一站式 Git 工作台（阶段 2）**：
  - **主进程分支/标签/Stash/Log Graph 与 Patch 级操作**（`src/main/git-ui/log.ts`、`patch.ts`、`refs.ts`、`sync.ts`）：新增多分支提交图谱与泳道布局数据、文件/Hunk 级精准 Patch 暂存/撤回/丢弃、远端分支合入/变基、Stash 管理与差异查看，并完成两轮终审安全加固（含隔离世界静默读取工作区列表与窗口存活校验）。
  - **渲染层 Smart 布局与交互升级**（`LogGraphPane`、`GitFileList`、`GitContextMenu`、`GitInputDialog`、`useRepoCommands`、`useSplitSizes`）：支持多栏可拖拽分屏、右键菜单与快捷命令流。新增 `smoke:git-ui-log-graph` 与 `smoke:git-ui-patch` 并入 `smoke:git-workbench` / `smoke:all`。

### 变更

- **同 Issue 阶段接力 / 队长转接原地切换**：同一 Issue 的阶段接力与跨队长转接在当前任务页签原地切换展示内容，不再额外新建重复页签；补充家族临时备注跨棒契约提示。

## [0.37.0] - 2026-12-14

### 新增

- **内置一站式 Git 工作台（阶段 1）**：
  - **主进程 Git 底座与安全守卫**（`src/main/git-ui/*`、`src/main/ipc/git-ui.ts`、`src/shared/git-ui.ts`）：零原生依赖复用本地 `git` CLI，实现仓库状态/双列表（已暂存 Index 与未暂存 Working Tree）、统一/分栏 Diff（大文件/二进制/截断保护）、文件与 Hunk 级暂存/撤回/丢弃、提交、Fetch/Pull/Push 同步、持久化原生选目录授权（`workspace-approvals.ts`）、按仓库串行写锁（`lock.ts`）与实时 Git 命令输出日志；同步落地托管 Worktree & `agentdeck/task-*` 集成分支全景审查合入台（`integration.ts`），并加固存量 `git.ts` / `auto-merge.ts` 重对齐与安全护栏。
  - **系统内置 Git AI 助手**：支持一键 AI 生成 Commit Message、改动审查/解释及零配置只读 CLI 兜底（`src/main/git-ui/ai.ts`、`src/main/prompts/git.ts`）。
  - **现代化 Git 工作台 UI**（`src/renderer/src/components/git/*`、`git-workbench.css`、`shiki.ts`）：接入主侧栏入口、工作区卡片与任务 Git 摘要直达跳转，含仓库侧栏、Working Tree 双表、Shiki 语法高亮 Diff 查看器、冲突引导横幅、集成分支审查台与可折叠实时命令日志抽屉。新增 `smoke:git-workbench`（4 组专项冒烟：`smoke-git-realign-guard`、`smoke-git-ui-core`、`smoke-git-ui-ai`、`smoke-ui-git-workbench`）并入 `smoke:all`。

### 变更

- **子单提示词分块重构、按需查父任务与家族备注权限收口**：重构 `buildChildPrompt` 移除冗余工程纪律与自动截断的领队原文，改用【只读协作约定】/【子任务指令】/可选【任务背景】清晰分块并消除【任务】套娃；新增 `agentdeck_read_parent_task` 只读 MCP 工具（支持 `parent`/`root` 分页查阅）与派单可选 `background` 参数；家族临时备注权限收口为队员只读（`manage`/`readonly`/`none`），队长默认不写并在回灌自评步骤按需提醒。

## [0.36.1] - 2026-12-14

### 修复

- **根治看板筛选异常与历史 Issue `updatedAt` 污染**：
  - **结构回填不再刷新 `updatedAt` + 历史刷脏时间戳一次性无损恢复**：`IssueStore.projectTasks` 严格拆分活动字段与结构回填字段（`familyId`/`forkedFrom*`/`labels`/`parentIssueId` 等），补齐元数据绝不再把历史 Issue 刷成「今天」；同时新增一次性启动修复（`backfillUpdatedAtRepairedAt` 关闸），自动识别 `0673b63` 批量投影突发簇及零人工编辑痕迹记录，将其恢复为各自任务 / Run / 评论 / 置顶的真实最后活动时间，保留独立人工编辑记录（`smoke-issues` 补齐回归 A/B）。
  - **看板筛选栏彻底理顺**：左侧唯一时间范围分段器收敛为 `活跃`（全部未完成 + 今日已完成）/ `今天`（默认与重置落点）/ `近 7 天` / `全部`；右侧日期导航彻底解耦为纯单日选择器，空日期必注入匹配选项并高亮单日态，根治切空日变白或回落假显「活跃优先」的 Bug；移除冗余的状态下拉与冲突的来源下拉，改用「仅看主单」「同源高亮」胶囊开关（与「委派」类型互斥自动消解），补齐搜索行内清空 `×`、上下文空态引导横幅与克制的 `v2` 持久化（搜索词与空单日不再常驻锁死）。
- **主进程外网请求遵循系统代理并优化 OAuth 回调页**：热更 feed、订阅配额、预设探测与 LLM 请求统一走 Electron `net.fetch` 自动遵循系统代理，同步优化订阅 OAuth 回调页面体验（`smoke-usage-subscriptions` 回归）。

## [0.35.2] - 2026-12-13

### 修复

- **根治「Issue 已完成，但更新时仍提示有任务在运行」的全部 `isIdle()` 泄漏根因**：
  - **`launchHandles` 按回合/运行归属清账与辅助总结轮豁免**：`agy`/`claude`/`codex`/`opencode` 等一次性 CLI 在 `session.send()` 中同样回调 `events.onLaunch()`，过去 `followUp` `liveSession` 与 `sendTurn()` 从不清账且 `delayMs=0` 自动重试提前清空 `runId` 导致旧守卫失效；现由 `ExecutionKernel` 维护 `launchOwners`（`{ claim, turnId }`），在 `sendTurn`、`run`/`startIsolatedTurn`/`followUp`、`failTask`、`closeSession`、`cancel` 及管线终态兜底全链路精确清账；`sendChildSummaryTurn` 标为 `TurnRecord.auxiliary` 豁免，不再被 `onLaunch` 误判孤儿强杀或泄漏 `executorCleanups`。
  - **`eventBatchers`（EventPump）回合撤销自动回收**：`createTurnEvents` 通过 `onRevokeRegister` 挂入 `TurnRecord.onRevoked`，原生 Fork 回退、`followUp` resume 失败、`startIsolatedTurn` 失败、`sendTurn` 失败/超时等路径自动收口事件批（`onFlowEnd` 在回合仍归当前运行时先 `eventPump.close` 再撤销，保住 I2.2 与重试进展事件）。
  - **`terminationTargets` 泄漏与前置异常滞留修复**：`TerminationCoordinator` 在 `forgetTask` 及「被替换/状态变化」早退分支摘除 `targets`；`run()` 前导准备与 `followUp()` 会议守卫/异常路径统一收口终态，避免任务滞留 `running`。
- **更新面板忙态阻塞原因透传**：新增 `TaskRunner.describeBusyReasons()` 与 `UpdateStateSnapshot.busyReasons` 实时透传，`HotUpdater` 与 `UpdatePanel` 在忙态暂存/拒绝应用时于提示、Toast 与日志中明确列出具体阻塞任务或管线在途项，空闲后实时清空；同步补齐离线已暂存 L1 的忙态守卫。`smoke-issue-pipeline`、`smoke-hot-transaction`、`smoke-hot-updater`、`smoke-ui-management` 全部补齐回归。

## [0.35.1] - 2026-12-13

### 修复

- **Antigravity (`agy`) 后台命令队头阻塞黑屏与孤儿挂死根治**：新增只读旁路解析器 `src/main/backends/agy-transcript.ts` 并接入 `src/main/backends/agy.ts`——当 `agy --output-format stream-json` 因后台 `run_command` 停留在 `ACTIVE` 造成按 `step_index` 严格队头阻塞时，按 `conversation_id` 只读穿透本地 `transcript.jsonl`（截断内容自动回查 `transcript_full.jsonl`、`--resume` 严格按启动前最大 `step_index` 隔离历史回合）：实时识别真实后台任务并登记进等待横幅与逃生舱、增量补播被阻塞的工具与回复文本（与 stdout 双向去重，解阻回放零重复）、通过任务日志 `stat` 感知活跃进展，并补齐静默孤儿 `bgStaleCapMs` 自动收尾与进程树清理。`smoke:backends-background` 新增 5c/5d-1/5d-2/5e 四组离线回归。
- **订阅配额进度条视觉打磨**：补齐左右双段对冲样式（剩余电量与已用珊瑚斜纹）。

## [0.35.0] - 2026-12-13

### 新增

- **审核 pass 自动合入当前分支 + 收尾兜底与一键重试合并**：新增 `src/main/auto-merge.ts`、`tasks:merge-to-base` IPC 与默认开启的 `autoMergeToBase` 设置——委派子单审核 `pass` 后即时将成果合入当前工作分支，回合收尾自动兜底合入未标 `fail` 的 `done` 子单；遇主工作区脏或冲突时自动降级保留至隔离集成分支并支持详情页一键重试合并。新增 `smoke:auto-merge` 并入 `smoke:worktrees` / `smoke:all`。
- **订阅余量三档预警通知与剩余电量双标进度条**：移除订阅页与悬浮配额小窗常驻顶部红色告警横幅，仅在第三档告急或账号异常时以侧栏角标与卡片红边轻提示；新增三档剩余配额预警配置（默认 `50% / 25% / 5%`，逐档可开关与自由调节 1–99 严格递减整数），支持同周期去重、跨档合并、配额重置 re-arm 与持久化；Toast 新增 `warn` 级别联动桌面通知；主窗与小窗进度条升级为剩余电量双标条（四档色阶 + 三档刻度线 + 「剩余 / 已用」双标）。
- **聊天渲染全彩美化**：新增 4 套可切换聊天配色主题（含 `tokens.css` 语义令牌与 `chat-render.css`）、五色 Callout 提示块、代码块语言色标以及工具/协作卡片视觉升级。

### 修复

- **MCP 追问子单 `agentdeck_followup_worker` 合并缺陷修复与阶段 2 加固合入**：修复 `delegate.ts` 四处回归——全文双落循环误读已清空的 `pendingChildren` 改用 `deliverCalls`（恢复 `__t2`/`__t3` 轮次版本化副本）、`allChildren` 恢复去重防重复合并/删分支、追问收编恢复清除旧 `fail` 审核结论、引入单调递增 `deliveredReportSeq` 杜绝提前失败与同单多轮追问单号撞号；合入阶段 2 四项并发加固（领队失效先停子单再归池、全 `fail` 跳过集成准确说明、追问超 8s 快答窗口异步失败补拒单回灌、占位释放不误清已提交锁）；追问轮次改按领队 `followup` 协议动作计数，不再受子单自动重试 `user` 事件干扰。
- **提前失败返回 × 自动重试竞态修复**：`delegate.ts` 引入 `isChildSettled` / `isSettledFailure` 检查 `runner.hasPendingRetry(id)`，可重试失败（如 429 60s 退避）期间不再提前判败回灌，也不再将正等重试的工作树提前归池。
- **补合接力链与 MCP/XML 协议全仓隔离修复（38 文件）**：任务落盘 `delegationTransport`、抽出零依赖 `markdownCodeRanges.ts` 保护代码块与行内代码不被误渲染成假卡片、MCP 任务停扫正文 XML 协议标签；修复会议模式 `<investigate>` 与目标模式 `<round/>` 在 MCP 通道的旧 XML 提示词、补齐接力后继 UI 横幅与集成分支/worktree 继承。
- **后台任务等待态清理与待发送队列边界加固**：恢复 `runner.cancel()` 清理 `backgroundWait: undefined` 并在 `run()` / `followUp()` / `tasks:retry` / `tasks:move` 防御性清空，根治后台等待态点击「立即发送」或取消重跑后残留幽灵横幅；`enqueuePendingFollowUp` 直发快路径遇并发拉起 TOCTOU 自动回落入队，不丢用户消息。
- **家族备注跨进程一致性与回收保护**：`FamilyNoteStore` 缓存绑定复合磁盘身份（`dev:ino:size:mtimeNs`）且全部写入口加 per-family `withFileLock` 串行化，根治主进程 × sidecar 双实例缓存过期与后写覆盖；`pruneOrphanFamilyNotes` 加强深层后代与会议家族保护（retention 同步透传 `meetingsById`）；`ForkIssueModal` 对旧数据回溯全量任务表定位源家族。
- **agy 切号、订阅小窗与验证门恢复**：`AgyAccountManager.finish()` 取消时经 `pendingExit` 立即唤醒等待方（不再卡 15–60s 超时）、`SubscriptionPanel` 补卸载取消防孤儿登录进程且授权链接改走 `bridge.openPath` 系统浏览器；修复 `QuotaWidgetApp` 空态文案与 `UsageView` 冗余头；恢复 `package.json` 的 `smoke:ui` / `smoke:delegate-followup`、`smoke-ui-visual.mjs` 的 `selectors`、`smoke-ui-quota-widget.mjs` 的订阅导航断言，以及 `docs/graph/INVENTORY.md` 附录 A 全部 2026-12-13 登记与 `docs/API.md` 六组新增 IPC 文档。

## [0.34.0] - 2026-12-13

> GitHub 镜像基座切换：本节汇总热更通道 v0.26.1 → v0.33.0 已发布的全部增量（安装包用户此前停留在 v0.27.1）。

### 新增

- **待发送队列（聊天追问，反馈落地）**：任务执行中即可输入追问——入队待发送（`enqueuePendingFollowUp`，上限与长度封顶），可选立即发送或子单完成后自动发送（`sendFollowUpNow`）；`PendingFollowUpTray` 队列托盘可视化增删改；立即发送路径在同一条件写中顺带落盘 sessionId 保证追问续聊。`smoke:pending-followup`（80 断言）。
- **MCP 追问子单工具 `agentdeck_followup_worker`**：对已派出子单的延续工作——同单返工/审核 fail 补改/追问细节/只读复核，复用原会话与原工作分支线性追加提交；回灌报告带 [子单标识] 可追问标注与 `canFollowUp` 门禁（`followableChildren` 列表随拒因返回供当场纠偏）；fail 废弃单经追问返工后清旧审核结论再定集成去留。`smoke:delegate-followup`。
- **订阅独立页 + 桌面悬浮配额小窗**：订阅从用量页拆出独立视图（按服务商分组折叠、组头可扩展 CLI 控制槽）；配额小窗为独立渲染树（`?window=quota-widget` 分流挂载）——close 只藏不销毁、ready-to-show 状态收敛杜绝重放过期 hide、几何持久化与显示器 workArea 钳制、全局快捷键占用降级；侧栏入口/命令面板/用量页跳转全接。`smoke:quota-widget` / `smoke:ui-quota-widget`。
- **派单失败提前返回（反馈落地）**：派发批内若有子单提前失败，失败单先行回灌供领队及时处理，其余在途子单继续推进不阻塞；派发工具文案同步（`prompts/host`）。

- **家族接力笔记 + 接力结论横幅（family relay）**：跨任务家族的接力笔记层（`family-notes.ts` + `FamilyNotesPane`，方案见 `docs/plan/family-relay-notes.md`）——家族内多任务共享交接上下文；任务收尾产出「接力结论」以 `RelayConclusionBanner` 横幅呈现（`relay-conclusion.ts`），后继任务开工即得前序结论。配套 `family-relay.css` 与 `smoke:family-relay`。

- **订阅用量：DeepSeek 账户余额**：用量页订阅面板支持添加 DeepSeek API Key 账号，按官方 `GET https://api.deepseek.com/user/balance`（Bearer Key）只读余额，账号卡展示「账户余额」（总额 + 充值/赠金明细，多币种并列，`is_available:false` 时标注余额不足），随订阅配额每 30 分钟自动刷新；API 预设探测对 `api.deepseek.com` 端点额外回填余额（与 OpenRouter 同一展示位）。无滚动窗口、不参与危险线告警；`smoke:usage-subscriptions` 扩写解析、请求头、错误脱敏与预设探测断言。
- **agy CLI 账号快捷切换**：用量页订阅面板新增「agy CLI 当前账号」，Antigravity 订阅账号卡片上标「使用中」或给「切换到此账号」；切换走官方命令路线（`agy logout` → `agy login --no-browser`，授权码经 stdin 写回），不读写 agy 凭据存储、不注入 token、不做任何自动轮换。授权页由主进程代开并带 `login_hint` 预选目标账号；当前已是目标账号时不登出；有 agy 任务运行时拒绝切换；会话闲置 10 分钟自动取消。新增 `agy-account:*` IPC 与 `smoke:agy-account`（并入 `smoke:all`）。每次切换需在浏览器完成一次 Google 授权。
- **看板状态配色 + 母单子单快捷跳转折叠项**：7 个 Issue 状态各有语义色（`--issue-status-*` 令牌，深浅主题随引用令牌切换），列头状态点、卡片左状态条与状态徽章、子单行状态点三处联动；母单卡底部默认收起「子单 N · 已完成 M」折叠项，展开按层级列出全部后代（孙单带 L 标记），点行直达子单。工具栏重排为两行簇：日期导航 / 旁路列药丸 / 新建收进第 1 行右簇，重置并入第 2 行筛选簇，宽窗下不再悬空。新增 `smoke:ui-board-drag`（并入 `smoke:ui`）。
- **订阅配额：Antigravity OAuth 登录 + GLM Coding Plan 用量 + 用量危险线**：OAuth 弹窗新增 Antigravity（Google PKCE、51121 回环，端口被占回退手动粘贴；同邮箱账号去重、支持刷新凭证）；订阅账号支持添加 GLM API Key（国内 BigModel / 国际 Z.ai），解析 5 小时 Token 额度与每月 MCP 调用两个窗口；危险线 50–100% 可调（默认 80），超线窗口在用量页横幅与侧栏角标持续提示，配置账号后每 30 分钟自动刷新，新越线时弹提示（同一窗口只提醒一次，回落后重新计）。
- **思考档位：协议表 + 通用换算器 + agent 可选「思考协议」**：各后端各自写死的换算表收敛为一份共享协议表（`src/shared/thinking.ts`：GLM 5.4/5.3、GLM 5.2、GLM 旧版、GPT-6 系、GPT-5 系、Claude、Gemini、Antigravity CLI、DeepSeek、Kimi、OpenAI 兼容）和一个只降不升的通用换算器；档位新增「超高」（`xhigh`）。agent 编辑页可指定思考协议（默认自动；也可自定义档位列表，如 `custom:low,medium,high`），显式设置优先于自动探测。自动模式优先用 CLI 自己公布的档位：Codex 问 `app-server` 的 `model/list`（缓存 10 分钟，失败回落按模型名推断），ZCode 用目录/注册表为该模型声明的档位。顺带修掉三处失真：Claude 适配器只发思考 token 预算，对新模型（自适应思考）低/中/高/极致实际没有区别，现同时下发 `CLAUDE_CODE_EFFORT_LEVEL`；Codex 选「极致」以前发的是 `xhigh`（现发真正的 `max`），选「关」以前发的 `minimal` 新模型都不支持（现按模型落到 `none` 或 `low`）；GLM-5.4/5.3 选「关」以前会落到最高档（现降到 `low`）。新增 `smoke:thinking-protocol`。
- **全后端后台任务回调统一治理与可视化逃生舱**：针对多后端后台命令 / 子代理 / 定时器 / 工作流引发的「早断失联」与「孤儿后台长期静默卡死（如 ZCode `run_in_background` 不执行 Bash `timeout` 导致任务白等 2 小时）」两类故障做系统性治理：
  - **共享基座与 UI 逃生舱**：新增 `src/main/backends/background-tasks.ts` 统一配置心跳续命（20s）、静默无进展自动清理上限（20 分钟，`AGENTDECK_BG_STALE_CAP_MS`）、等待总上限（4 小时，`AGENTDECK_BG_WAIT_CAP_MS`）与竞态宽限；新增运行期态 `Task.backgroundWait`（非持久索引字段）、`tasks:complete-bg-wait` IPC/sidecar RPC，并在任务详情页与工作台窄栏上线 `BackgroundWaitBanner`（实时计时、任务清单、≥5 分钟静默预警、一键「跳过等待并按当前回复完成」）。
  - **ZCode**：补齐 `timed_out` / `spawn_error` 终态与 `SubagentSpawned` / `SubagentStopped` / `DynamicWorkflowRunProgress` / 四类 Bash 后台 ID 提取；补回合末前已完成后台任务的回调竞态宽限窗；20 分钟无进展时自动调用 `session/cancelBackgroundTask` 清理孤儿后台后以 `ok:true` + 当前完整回复收尾；回调进行中追问先 `session/stop` 再发。
  - **Claude Code**：以 `system/background_tasks_changed` 为台账权威源，补 `task_started` / `task_updated`（活跃进展重置静默计时） / `task_notification`（标签缓存保留描述），过滤子代理内部 `parent_tool_use_id` 噪声；首 `result` 仍有活跃后台或观测过后台任务时不早断，等回调回合最终 `result` 与进程退出，跨段累加 `delegationText` 与 token。
  - **Antigravity (`agy`)**：映射 `step_type === 'subagent'`，跟踪后台子代理 / `schedule` / `run_workflow` / 异步 `run_command`，在 `agent_response` DONE 至最终 `result` 间隙以心跳 + `runner.touchIdle()` 续命防空闲看门狗误杀，多后台回调按 `system_message` 逐条出队，逃生收口同步补发 `usage` + `final`。
  - **Codex / OpenCode Server**：Codex 映射 `collab_agent_tool_call` 与 `sleep` 工具事件；OpenCode Server 在工具运行期间遇到过渡 `session.idle` 时延迟到工具归还后收口。新增 `smoke:backends-background`、`smoke:ui-background-wait`（均并入 `smoke:all`）并扩写 `smoke:zcode-background`（16 场景）。

### 修复

- **窗口尺寸/位置每次重启都回默认**：主窗口过去硬编码 1180×760，拉大的窗口、挪到的位置与最大化状态重启即丢（分栏宽度本就有 localStorage 记忆，只差窗口这一层）。现把普通态 bounds + 最大化开关落 `userData/window-state.json`（原子写；resize/move 防抖 400ms、关闭与退出时立即收口），下次启动原样回放；拔副屏/改分辨率导致位置失效时保留尺寸、回主屏居中；坏 JSON / 非数值尺寸 / 超出屏幕的尺寸一律归一。新增 `smoke:window-state`（并入 `smoke:all`）。
- **队长转接后执行拓扑左树自动展开且关不掉**：转接会新建带 `continuesFrom` 的领队任务使接力链变长，旧逻辑「链长 >1 即有拓扑」触发自动展开，而手动收起只是组件内局部状态，切视图/切页签即丢。现仅在有真实子节点（派单/会议）或目标时自动展开；手动开合偏好按根任务存入交互中心（`treeOpenByRoot`，沿接力链继承，目录对账时随根任务删除一并清理）。
- **输入框自适应高度切视图后回默认**：新建任务框（整页 / 快捷新建弹窗）过去只在键入时设高度，重挂载后草稿还在却没人重量；追问框在挂载后才恢复的抽屉/分栏改变宽度后也不再重算。统一抽成 `useTextareaAutosize`（挂载时测量 + ResizeObserver 盯宽度变化重测，宽度不变不重测以避免自激）。
- **追问框自适应高度从未真正生效**：老横向布局遗留的 `.followup textarea { flex: 1 }` 落到纵向容器后使 flex-basis 归零，JS 写入的内联高度被无视、输入框恒为两行高（真实浏览器实测内联 103px / 渲染 59px）。`.wb-stage-compose` 下显式 `flex: none`。
- **超大仓派单「超时失败、worktree 出来了单却没建成」**：`agentdeck_dispatch_worker` 过去同步等「建 worktree → 回放领队基线 → 建子单」全部完成才回包；大仓冷建树数分钟，必撞 MCP 客户端超时——领队拿到超时报错后误判失败并收场，子单建出来时因领队已不归属而被撤销（现场只剩一棵建好的 worktree）。现建单照常启动并登记为在途（回合末收编会等它），但只等 8 秒快答窗口：超窗先回「已受理·建单中」（`accepted + pending`，不带 `childTaskId`），建单在后台继续、结果照常回灌；同键重复调用不重复建单；建单异常在回合末具名回灌。新增 `smoke:dispatch-ack`。
- **dsh 单子派了就报错**：11-30 的提交把 ACP 组合里 `llm-deepseek` 的默认 `reasoningEffort` 从 `max` 改成了 `medium`，而 dsh（0.1.x）只认 `off | high | max`——插件加载失败后桥被静默销毁，症状拖到建会话或首个 prompt 才以 `the ACP bridge has been disposed` / `回合已取消` 炸出；与思考强度设置无关，所有 dsh 单中招。现默认恢复 `max`，档位映射收进 `dshThinkingEnv`（low/medium 就近落 high，off 同时置 thinking=disabled + effort=off），冒烟按 dsh 的 schema 校验映射表。另补一层兜底：握手成功但首回合在连接层失败（桥被销毁 / prompt 被丢弃）时按启动失败降级 headless 重跑，不再整单失败（模型层失败、已产出文本、用户停手、续聊回合都不降级），并修掉首回合失败后 ACP 进程无人回收的泄漏。
- **看板卡片拖拽「失效」**：拖拽一开始，空的旁路列（待梳理 / 受阻 / 已取消）会从药丸强制展开成整列，列整体横移，松手时落点已不是瞄准的那一列。现拖拽期间列布局保持不动，药丸本身就是合法落点（可直接拖进去）；非法落点松手后提示原因，不再无声无息。
- **偶发 `EPERM: operation not permitted, rename … index.json…tmp`**：原子写在 Windows 上改名时，目标文件或刚写完的临时文件正被别的句柄占用（并发读取、杀毒 / 搜索索引扫描新文件）就会报这个错，一次索引落盘因此失败。现对 `EPERM` / `EACCES` / `EBUSY` / `ENOTEMPTY` 做短退避重试（20ms 起、共 5 次），重试用尽才抛出，目标文件自始至终不被破坏。
- **执行记录时间与真实时间口径对齐**：执行日志时间戳过去取 UTC 的 `toISOString().slice(11, 19)`，比本地时钟整整差一个时区（8 小时）——`TurnTimeline` 每条日志与回合头时间都错位。现统一本地时钟 `fmtClockTime` / `fmtFullTime`（`src/renderer/src/api.ts`），完整日期进 `title`；`Turn.startedAt` 还原回合真实起点而不是日志首条，`resolveExecutionDurationMs`（`src/shared/taskflow.ts:108`）统一「挂钟时长」口径——运行/排队中不再透出上一次 Run 残留的 `usage.durationMs` 伪耗时，缺起止戳的历史记录回退显式 durationMs 自愈；回队重试时清残留 `startedAt`（`runner.ts:3022`），`ElapsedTime` 与看板卡不再显示假耗时；队员报告副本的终态时间改为本地时区并带 `(+HH:MM)` 偏移（`src/main/prompts/delegation.ts:359`）。
- **收起右侧分屏后切窗口又被自动顶开**：分屏「展开」与「桶里已有分页」过去不可区分，重挂载/切页签时把用户刚收起的抽屉重新拉开。现 `interaction-center` 把展开做成一次性信号 `takeReveal(rootId)`——只有新的 `dock.open` 才消费，切页签、切视图、重挂载一律不重开（`src/renderer/src/ui/interaction-center.ts:332`、`TaskDetail.tsx:377`）。

### 变更

- **交互层统一收口 + 工作台打磨批次**：标题重命名/钉住备注编辑等浮层统一接入 interaction-center（popover 类、外点关闭/焦点恢复逐项声明），工作台编辑器接入文件引用菜单（`useFileReferenceMenu`），WorkspaceView 编辑器容器化；detail/foundation/workbench 密度与层级细调；ui-draft-bridge/ui-workflow-batch-a 冒烟夹具同步。

## [0.26.0] - 2026-12-07

### 新增
### 新增

- **Issue 转接指定队长（Leader Transfer）**：看板/详情可将 Issue 原子转接给指定队长——共享契约 + preload 桥 + 主进程实现（原子幂等转接、重试定时器守卫、Goal/Issue 双侧同步），前端转接弹窗与 DOM 覆盖；转接上下文排序、排队中取消、弹窗 UX 打磨。新增 `smoke:issue-transfer` / `smoke:ui-transfer` 两组验证并入 `smoke:all`。


- **MCP 交互式「选项栏」工具 `agentdeck_ask_user`（反馈 #13 全链路）**：任务执行中的 agent 可通过 MCP 工具向用户发起结构化选项问询——主进程后端全链路（工具注册/会话路由）+ `TaskStore` 持久化白名单与迁移校验 + 任务详情前端选项栏 UI（点选即回灌，免打字）；纯 Node 辅助模块 `user-question.ts`（runner/IPC/冒烟共用）。新增 `smoke:mcp-ask-user` / `smoke:mcp-ask-user-e2e` / `smoke:ask-user-persistence` / `smoke:ui-ask-user` 四组验证。
- **用户反馈系列批量落地（反馈 #1-#12）**：聊天分栏最大宽度可拉宽（#1/#2）；执行拓扑升级折叠树形结构（#3）；看板筛选持久化与默认只看今天 + 用量统计「今日」档（#7/#10）；工作区「全局默认规则」独立布局重构（#8，含用户纠正后的方向修正）；设置「运行时」快捷安装缺失 CLI（#11）；长时任务无输出容忍（#12，冒烟长跑不再误判）；反馈 #6 推荐方案三方向 + #13 延伸的选项栏落地；联合集成验证发现的 3 处旧 UI 冒烟回归修复。


- **Studio Art Direction 工作台重构（renderer 全量）**：56px 左侧图标栏（rail-sidebar）+ `QuickCreateModal` 快速新建 + 三区工作台——任务详情改为 **MissionTree 统一任务树**（任务/脑内会议/会议三类节点收编一树，`missionTreeModel.ts` 归一建模）+ `RightDrawer` 右抽屉（状态流转/分叉/钉住/时长/Token 内联操作）+ `GoalStage` 目标舞台；脑内会议独立 `CouncilPane` 分栏（council.css）。视觉 100% 走 tokens.css 变量（零裸色/裸字号），动效尊重 prefers-reduced-motion；interaction-center 扩展交互面。三个 UI smoke（ui-focus/ui-task-state/ui-workflow-batch-a）同步改写。
- **Studio 标题栏集成 + 系统主题联动（续作收口）**：Windows 原生控制按钮叠加层与自绘标题栏融合（38px 总高对齐、底部 1px 发丝分割线贯通不被遮断），窗口底色/符号色按设置主题与 `nativeTheme` 深浅色解析（`resolveWindowTheme`/`windowChromePalette`）；App 壳与 workbench/detail/page-shell 密度细调收尾。
- **会话分叉（Fork）+ 源 Issue 钉住**：从既有 Issue 派生新单续开——后端支持原生会话 Fork 的（五后端能力探测 `backendSupportsNativeFork`）直连原会话历史；跨后端/降级走**只读上下文快照**模式（摘要 + 近轮回复 + 触达文件清单，55KB 封顶截断），首轮注入「会话分叉」边界提示词区分两路语义（`prompts/fork.ts`）。分叉标题 AI 派生（`fork.ts` 纯 Node 辅助模块，runner/IPC/冒烟共用）；源 Issue 可选同时钉住（`pinned`/`pinNote`，看板置顶防清理误删）。UI：看板/详情入口 + `ForkIssueModal`（模式选择/标题编辑）；新增 `smoke:fork-and-pin`。
- **Worktree 优化全链路（大仓派单第二阶段）**：① 对象库零检出合并（`mergeIntoManagedWorktreeDetached`）——集成期不再开临时目录，干净前进零文件重写、冲突失败不损分支、零提交祖先分支跳过；② 常见构建生成物排除（`__pycache__`/`*.pyc`/`node_modules`/`dist`/`build`）——不误阻归池与就地合并，真实未跟踪源码仍 fail-closed 拦截；③ `locked=initializing` 崩溃残尸清理（宽限期保留/租约拒绝保留/活 owner 保留/有效租约强解锁回收且不删分支）；④ 已完成集成工作树按空闲 TTL 回收 + 保留集成分支 + 按需 `allowPoolReuse` 秒级重建；⑤ 大仓工程化：超时规模档位、盘点目录聚合、稀疏 misses 保全量池树、池逐出 TTL；⑥ 保留清扫联动（retention 级联删单后触发 worktree 回收）。新增 `smoke:worktree-optimization` 六大块断言并入 `smoke:worktrees` 链；`WORKTREE-BIG-REPO-PERF.md` 同步。
- **工作区记忆写入收口（防记忆腐化）**：Agent 可写类别白名单化（仅 `pitfall`/`decision`/`preference` 三类，其余类别拒绝并具名 `category-restricted`）；单回合创建限额 2 条（`run-limit-reached`）；错误码细化 + `created` 标志；设置页与上下文面板同步。`smoke:workspace-memory` 扩写。

### 新增（既有）

- **工作区开发规则（Workspace Rules）**：用户自定义开发边界规则——「全局默认 + 当前工作区专属」双层叠加，工作区级可屏蔽单条全局规则；100% 仅用户可编辑（不向 Agent 暴露写/删工具，与避坑记忆的 Agent 可写层互补）。规则全量直注 Host Framing 系统提示最高优先级层，跨角色（领队/队员/单兵/脑内会议/办公室）强制生效且免疫上下文压缩；文案经协议字面量转义防提示注入、长度封顶防膨胀。工作区页新增规则管理界面（`WorkspacesView`/`WorkspaceContextPanel`）；新增 `smoke:workspace-rules`。

### 变更

- **热更换壳事务化**：壳切换时随同新壳预先落盘 L1/L2 待激活版本（StagedShellState 一并 staging），重启后 justAppliedVersion 自动复核生效结论；resolve 侧新增 payload 版本必须严格新于壳版本的门禁（`payload-version-not-newer` 拒绝），杜绝换壳后旧载荷回灌。
- **一键发布流水线 `npm run ship` 固化**：构建→签名→原子部署→git 提交推送一条命令；签名密钥自动发现（取 `~/.agentdeck/hot-keys/` 最新 pem，keyId 即文件名）、自动序号（扫 versions/ 取下一空位，杜绝不可变守卫碰撞）、按基座 shell 是否已发自动选三通道基座同版或 hot 双通道。

## [0.25.0] - 2026-11-30

### 新增

- **工作区避坑记忆（Workspace Memory，规划见 docs/plan/workspace-memory-and-team-evolution.md）**：面向工作区的跨任务长期记忆层——只沉淀「代码与 Git 读不出来的隐性知识」（踩坑与反模式/历史约束与设计红线/个人验收偏好），严禁抄录函数签名与目录树（与 CodeGraph、git log 分权：代码「是什么」永远以源码为准）。主进程纯 Node 存储（`workspace-memory.ts`，sharedDir/workdir 注入、严禁 import electron），条目带双锚点鲜度计算——锚定文件内容 hash + 提交戳，pull/rebase 后外部改动使记忆显式标记 stale 而非静默腐烂反向误导；分类上限/条目标题/引用路径全部契约校验。UI 抽屉 `WorkspaceMemoryDrawer`；`smoke:workspace-memory`。
- **团队自进化（Team Evolution）**：让队员在实战里变强——`WorkerReviewStore` 按队员环形沉淀 submitReview 审核战绩与高退回预警；`AgentRevisionStore` 调优/改写前自动保存最多 5 版定义快照、一键回滚；`TeamEvolutionService` 领队免审批 Copy 派生全局/工作区专属专职分身（容量上限可调）、迭代调优、退役与通用原型停用/恢复。`smoke:team-evolution`。
- **脑内会议 / 临时会诊（Inner Council）**：单个任务内的多视角会诊——成员可继承领队或借用任意 Agent 的异构模型/预设，创建隔离只读会话任务，确定性编排 1–2 轮并发讨论与交叉质询，转义后回灌纪要进任务时间线；持久化 `councils.json`（原子写，上限 200 条）。详情页 `CouncilPane`；`smoke:inner-council`。

- **真实用量对账（billing 对账器 + 原生读取器）**：任务用量不再只靠事件流估算——`src/main/billing.ts` 派系统 node 跑只读辅助进程（`billing-native.cjs`：Electron 33 内嵌 Node 无 SQLite/zstd），直读各 CLI 本地用量库（`node:sqlite` + zstd 解压）取权威数字；按 backend 语义合并（Claude 流式占位 output 用事件流定值校正、旧版 CLI 取 result.usage），来源标记 `source:'native'` 与 tokens/cost 上报位进用量投影；资格判定（终态/单归属会话/无重试链）防复用线程误归属，条件事务（stamp 比对）防对账覆盖并发更新，TTL 缓存控制读取频率，原生源暂缺时保留既有 native 快照。`aggregateUsage` 升级按 backend 语义解析并拒负值；`scripts/reconcile-billing.mjs` 提供存量档案 preview/apply 对账工具；`smoke:billing` 覆盖合并/校正/兜底链。

### 修复

- **MCP 委派提示词去重（native 人设下双份注入浪费首轮 token）**：`systemPromptMode='native'` 后端已通过原生系统提示拿到完整 Host Framing 与人设，MCP `initialize.instructions` 只留一句索引指针（压缩后可调 `agentdeck_context` 取回实时状态）；`mcp` transport 会话同样收窄注入面。
- **会议发言送达去重**：续轮上下文序列化按 `deliveredTurnIds` 过滤——重试/续跑时已送达的发言不再整段重发污染上下文（`meeting-context.assembleMeetingContext` 新增过滤入口，delivery 记录补 providerSessionId；`smoke-meeting-public` 新增 +104 行覆盖）。
- **agy overlay 目录确定性（Prompt Cache 命中）**：overlay 路径由 taskId/resumeSessionId 派生 sha256 确定性生成（同会话及续聊/恢复复用同一路径），`<RULE[...]>` 注入路径不再每轮变化打断缓存；eager 工具按角色实际暴露面收敛（solo/worker 不过度暴露）；仅 session.close()/启动失败时清理。
- **自动重试精简续跑**：带 sessionId 的自动重试仅在上一轮有真实模型输出/工具进展时改发精简续跑指令；零进展失败（如首调即 429）仍发完整 prompt，任务指令不丢失。
- **阶段接力协议注入收窄**：按 `canHandoff` 判定（非子单、非办公室且关联 Issue）才注入接力协议，其余任务不再白拿协议文本。
- **deriveTitle 后不再默认 titleAuto**：本地已生成简短标题，关掉默认的整条长会话 `--resume` 改标题（打断 Prompt Cache 的额外一回合）。

### 变更

- **验收证据归属判定重构**（`acceptance-verifier.ts`）：路径键界内判定抽取复用与 win32 别名折叠同一套实现，目标/根判定简化。

### 新增

- **订阅与 OAuth 凭证监控（CLIProxyAPI 同源契约，零外部 npm 依赖）**：`src/main/subscriptions.ts` + `subscriptions:*` IPC + 用量页 `SubscriptionPanel`——本地 CLI/CLIProxyAPI 凭证只读发现（`~/.claude/.credentials.json`、`~/.codex/auth.json`、`~/.cli-proxy-api/*.json`）；OAuth PKCE 登录（Claude 授权码流 / Codex localhost:1455 回调 + 手动回退）与 token 刷新；实时配额解析拉取（Claude / Codex / Antigravity / Kimi）+ API 预设延迟/模型/余额探测；token 按可选 safeStorage 加密落盘，对外投影严格脱敏（`SubscriptionAccountView` 不含凭证原文）。用量页仪表盘同步接入订阅面板与配额视图（usage.css 扩展、tokens 语义令牌复用）。`smoke:usage-subscriptions` 已入 `smoke:all`。

### 变更

- **设计令牌体系化 + 全站图标组件化（令牌债还清至 2 条）**：tokens.css 新增语义令牌族——聊天气泡（bubble-user/agent + radius-bubble）、工作过程区（worklog）、代码块（code-bg/code-bar）、追问栏（composer）、后端色板（backend-hue-1..7）、桌宠投影（pet-drop-shadow），画布网格/路由线降透明减干扰；状态色从硬编码 hex 切换为语义令牌（Palette 的 draft/active/failed 等七态全接 `--status-*`/`--type-*`）；polish 全域消费新令牌。时间线/Markdown 的 emoji 图标（⚡⏭✓↩💬🔍⧉）全量替换为 lucide 组件（尺寸统一 aria-hidden）；命令面板键盘导航修复——keyboardNavRef + useLayoutEffect 区分键鼠来源，鼠标滑过不再抢走键盘选中项；设计令牌基线台账从 39 条还清至 2 条。
- **分诊师超时可调 + TriageBar 改版**：快通路 12s / 兜底通路 15s 的硬预算改为 settings.triageTimeoutMs 统一可调（默认 5 分钟，前端随时可点跳过立即中止）——真实模型分诊常超 12s 被腰斩；TriageBar UI 同步改版（超时进度与跳过入口强化）；`triage:assess` IPC 透传 timeoutMs。

- **动态思考强度（分诊师 Agent 全链路）**：同时防两头——简单任务不再顶着高思考又慢又贵，复杂任务不再忘了切高思考导致返工。内置分诊师 `ag_triage`（引擎 `thinking-triage.ts`，双通路：绑定 API 预设走零依赖 HTTP 快通路 ~0.5-1.5s，未绑预设回退 backend 单回合兜底；fail-open 契约超时/网络失败一律降级 medium 绝不阻断）；领队 `<delegate thinking>` 完全指派权；回合级热切（RouteThinkingNode）；安全网自动升档；UI 两道 2s 悬浮确认框（`ui/TriageBar.tsx` + `triage-bar.css`，不偷跑）。施工方案见 [docs/plan/dynamic-thinking.md](docs/plan/dynamic-thinking.md)。新增 `smoke:dynamic-thinking` / `smoke:ui-triage`。
- **Antigravity CLI（agy）后端**：一次性进程模型适配器（`backends/agy.ts`）——`--input-format stream-json` stdin NDJSON 送达（规避 Windows 32767 字符上限），init/step_update/result 事件映射，`--resume` 续聊，本轮真实用量由 DONE step_update.usage 汇总（result.usage 是会话累计）。新增 `smoke:agy`。

## [0.24.0] - 2026-11-23

### 新增

- **代码图管线换代：dependency-cruiser → CodeGraph**：内置代码图从 dependency-cruiser 静态依赖图整体替换为 [CodeGraph](https://github.com/codegraph-ai/CodeGraph) tree-sitter 语义索引（函数/类/导入/调用链）。`npm i -D @astudioplus/codegraph-mcp`（postinstall 从 GitHub release 下载本平台引擎，失败可用 `npx codegraph-mcp-fetch-engine` 重试）；`npm run graph:index` 重建 `src/` 语义索引（默认 `--embedding-model static` 免 ONNX，失败自动降级 `--graph-only` 纯结构模式；内置护栏：src 文件数 <150 或符号数为 0 即非零退出，杜绝空图静默通过）；索引库 `.codegraph/` 为本地产物不入库。旧产物 `deps.mmd`/`deps.json`/`deps.md` 与 `graph:view` 3D 星图退役删除，查询改走 MCP（Claude Code / DSH / VS Code / JetBrains 插件）或 one-shot `npx codegraph-mcp --run-tool <tool>`（symbol_search、get_callers、find_circular_deps、analyze_impact 等）；旧→新能力映射与人读主图（`ARCHITECTURE-GRAPH.md`，人工维护）见重写后的 `docs/graph/README.md`。
- **队员单用户打断 + 打断回执（可空原因，回灌领队）**：队员单此前在 SideDock 只读面板（WorkerPane）里无任何运行操作、主区详情不可达，用户无法单独打断。现在 WorkerPane 头部与队员概览行（running/queued）提供「停止」入口，经回执对话框（`InterruptDialog`）收集可空原因后取消该子单：`tasks:cancel` 加第二参 `reason?`——`undefined` = 系统取消不打标，string（含空串）= 用户打断（`runner.cancel` 加 `note`，三态成功路径 failed+retryPending/queued/running 统一把「用户打断：\<原因\>」（trim ≤500 字符）或「用户打断（未填写原因）」写入任务 `error` 字段并落时间线 status 事件，事件期望身份按状态翻转后的库内状态校验，防静默不落）；领队级联取消不传 note 不误标。回执随既有管道回灌：cancelled 子单 error 进委派报告正文「状态 cancelled: \<error\>」与 Issue 全文评论。队员概览行由单个 button 重构为 div 容器（嵌套按钮合法 + 键盘可达），根任务既有停止按钮保持原样；smoke:delegate 补场景 P（带原因/空原因/级联对照三例）。
- **Worktree 池化复用（大仓派单提速）**：子单完成回收时优先归还进程内复用池（detach + 删子分支 + 元数据挂 `.agentdeck-pool`，目录与 git 注册保留），下一次派单 `switch -c` 换基线秒级复用——只重写基线间差异文件，8 万文件级 Unity 仓从全量 checkout 4-6 分钟降到秒级。池容量每仓库 2（覆盖并行双队员），复用失败逐出并回落全量 `worktree add`（池是加速捷径而非正确性依赖）；池为会话级资产，跨重启由启动清扫按无名残肢回收；`WorktreeCreateResult.pooled` / `cleanupStatus: 'pooled'` 为观测出口，smoke:worktrees 补池化生命周期用例。
- **只读协作队员免建树（`Agent.sharedWorkspace`）**：agents.json 可给审码/咨询类队员标 `"sharedWorkspace": true`——派单直接共享领队工作区、零建树开销（与 meeting 调查模式同一约定）；写代码队员仍一律走隔离 worktree。字段经 normalizeAgent 保留、IPC 白名单收窄（仅接受 true）。
- **Agent 思考强度配置（端到端）**：`Agent` 增 `thinking` 档位（关/低/中/高/极致，空 = 平台默认），runner 按后端原生协议分发——zcode 选目录 variant（缺档就近上调，非推理模型忽略）或预设 optionSpecs 单值档（关=不发参数，其余交给 zcode 内置映射发 thinking/reasoning_effort）；claude 注入 `MAX_THINKING_TOKENS`（off=0 … max=31999）；codex 拼 `-c model_reasoning_effort`（off=minimal、max=xhigh，新会话与 resume 都带）；dsh 经 `AGENTDECK_DSH_THINKING/EFFORT` 环境变量参数化 ACP 组合模板（headless 回退不受影响）。opencode 显式不支持（表单禁用，提示走其配置文件 variants）。AgentsView 表单与卡片 badge 同步；IPC 白名单收窄非法档位。

- **稀疏检出（大仓派单建树提速，sparse 属性）**：派单标记新增可选 `sparse` 属性（目录前缀列表，逗号分隔；正斜杠与反斜杠都收、归一为正斜杠；仅目录粒度不含通配符；缺省=全量），圈定子队员隔离副本的检出范围——8 万文件级仓全量建树 4-6 分钟，稀疏可降到秒-分钟级。建树走「`worktree add --no-checkout` → `sparse-checkout set --cone` → `checkout`」，检出命令照常注入 `checkout.workers` 与规模档位超时。合法性由 `parseSparseAttr` 单点判定（含通配符 `*?[]` 或越界 `..` 段 = 格式非法）、目录存在性由 `validateSparseDirs` 对基线树逐目录核验（git 2.49 对 cone 模式传不存在目录会静默成功，故必须自证）——任一不成立即**整单回落全量 + 时间线注记，绝不拒单**（加速捷径不是正确性依赖）。配套：领队未提交增量回放前与稀疏范围**取并集**重设 cone，回放后逐路径物化核验（堵 `status --porcelain` 看不到的 skip-worktree 暗坑）；池化双向护栏（稀疏树不入池、池条目带稀疏配置逐出）；子单失败回灌附本单稀疏范围与扩圈指引；派发协议增【稀疏建树（可选）】小节（属性只文字示范，不给第二个标记字样）。新增 `npm run smoke:sparse-worktree`（范围生效 / 回落注记 / 回放并集 / 池化安全 / runner 端到端）
- **派发协议补机制说明（区分派单与 CLI 自带子代理）**：agent CLI 普遍自带 subagent/Task 概念，模型会把先验套到本系统的派单上（以为结果原样返回、以为队员能看到自己后续发言、以为能对已派出的单追加指令）。派发协议在派单语法行与「写派单」之间补一段五条边界：派单建的是独立任务（自己的任务记录 / 隔离工作副本 / 会话，落盘可查、跨重启不丢，不是子例程也不是一次函数调用）；通信单向一次性（队员读不到你之后的发言，要补话只能改派新单）；回灌有界（指回「写派单」的回灌规则，不复述细则）；队员是另一个 agent（后端 / 模型 / 人设可能都不同，改动经集成分支才进你工作区）；与子代理的取舍（同一份上下文里的临时代劳自己做，并行 / 专长 / 独立可查的交付才派单）。协议全文仍只有语法行一张完整标记
- **接力协议补主动性判断钩子**：原有「什么时候用」全是被动列举，agent 不会在阶段收口时主动判断还有没有后续阶段——实际故障形态是任务被切成阶段1/2/3 后每阶段做完就停下等下一句、从不触发接力。协议「什么时候用」列表开头补两条：收尾前**主动检查**是否还有后续阶段（判据为任务原文的分阶段描述、原文或本阶段工作提到的计划文档、简报写明的阶段号；这项检查每次收尾前都要做），以及检查结果的处置（有明确后续阶段就在收尾回复末行交接并写明第几阶段；没有或原文未分阶段就正常收尾、不输出任何标记）。保守默认（拿不准就别切）原样保留——补的是"要不要切这个判断必须主动做"，不是鼓励接力

### 变更

- **协作提示词去歧义重做（`src/main/prompts/` 全域 + 散落调用点归位）**：派发协议按「写派单 / 何时派单 / 派单之后 / 回复回灌消息」重排，写明背景只附前 2000 字、相同派单会被去重（重派必须改写）、`<round>` 三值定义（action/no_action/failed，与目标续轮同源）；回灌尾部统一为【下一步】（评估 → 审核 → 继续/收尾），预算收尾轮不再说「下一轮改派」；拒单按拒因给指引（预算/层级、防环、非队员、标记残缺、环境性失败各给对应做法，只列本批涉及的分类），修掉「被拒的目标不要再派发」与「请稍后重派」的冲突；全文入口逐条写明领队能否读到；长结果未走总结轮时正文注明原文为何不在。目标模式首次与兜底新会话同一构造器（兜底新会话此前丢协议块与完成/停止条件），续轮统一中文、每次推进都交 checkpoint、停止条件须照抄原文进 blockers。会议优先规则逐一点名禁用的日常标记，只对名下有队员的发言人教 `<investigate>` 并列出可调查的人，质疑轮允许零反对、priority 规则写全，答辩/综合/强制综合共用纪要 schema 并给出 owner 候选；强制综合补上会议优先（此前可能在收束回合真的派单）。阶段接力协议按「何时用 / 怎么写」重排。咨询请求不再误标「会议数据」。OpenCode 默认人设不再要求执行中追问。锻造师技能升到 v5（评测契约去掉 passRate、中英文计量口径分列）。9 处散落在 runner/delegate/index/agent-sessions 的提示词收进 `prompts/`；新增 `docs/PROMPTS.md`（注入地图、解析器契约、术语表、措辞约定、smoke 固化原文）与 `npm run smoke:prompts`（并入 stage6 与 all）
- **办公室会话不再注入派发与接力协议**：会议发言/咨询应答的长期会话只带人设与会话引导（人设此前被注入两遍），runner 对办公室会话不武装派单嗅探、不跑委派循环，越界输出的派单标记只剥离并留痕
- **建树超时档位校准 + 检出并行化（大仓建树提速）**：worker 建树档位从「每 1 万文件 +60s、封顶 15 分钟」校准为「+90s、封顶 30 分钟」——8.2 万文件 Unity 仓磁盘争用（并行建树/Unity 编辑器同跑）下 9 分钟档位仍会被击穿，git 被树杀成 `locked=initializing` + `index.lock` 残尸；建树与池化换基线的检出命令（worktree add / switch -c / reset --hard）统一注入 `git -c checkout.workers=<n>` 并行检出（海量小文件仓收益最明显），默认按 CPU 保守档（8 核→2、16 核→4 封顶，`AGENTDECK_CHECKOUT_WORKERS` 显式覆盖，≤1/非法值 = 关闭回退顺序检出）；checkout--worker 是 git 子进程，超时 taskkill /T 树杀照常可达，smoke 补 ①c 注入与开关断言。
- **API 预设去平台绑定（全局连接档案）**：`ApiPreset` 删除 `backend` 字段——预设只存连接（baseURL/apiKey/协议），不再锁定所属平台，任何 agent 按平台能力引用（同一中转站可同时服务 zcode 与 claude，不必建两份）。IPC 校验、normalize 同步收窄；旧 presets.json 兼容（`backend` 字段加载即忽略、下次保存自然消失）；AgentsView 预设表单与引用芯片简化（-55 行）。

### 修复

- **dsh 派单全挂（桌面版与源码版共用 `~/.dsh` 的凭证代差）**：装了 DeepSeek Harness 桌面版后 dsh 队员单必败，报 `credentials-local: the value for "version" in …\.credentials.yaml must be a string`。根因：桌面版的 `dsh-credentials-local`（0.2.x）启动时把 `~/.dsh/.credentials.yaml` 原地迁成 version-1 结构（`version: 1` + `refs` / `records` 嵌套节），而 AgentDeck 调用的源码版 CLI（0.1.x）只认发布前的扁平「键 → 非空字符串」布局——ACP 与 headless 两条路都经这个插件，启动期即败。修复：新增 `backends/dsh-credentials.ts` 凭证桥接——按老插件的验收口径判定文档是否读得了（空值嵌套节 / 数字 / 布尔字面量），读不了就在应用数据目录同步一份只含凭证引用的老格式投影，把 `dsh-credentials-local` 的 `path` 指过去（ACP 组合写进 `config`，headless 经 `--patch` 覆盖层；`path` / `watch` 两代插件同义，源码版升级后仍安全）。投影幂等同步（引用没变不重写、被新版迁走而值不变也算已同步、引用清空即删除）；key 始终走托管文档、不进 `process.env`（dsh 刻意不让 agent 的 shell 工具一条 env 读到凭证），投影落 userData 而非可入库同步的共享目录。凭证文档是老格式或不存在时整段不生效，行为与之前逐项一致；设置页探测标注桥接状态。顺带修掉 headless 回退吞回复：stdout 当 JSONL 解析，最终回复恰是合法 JSON 行（`{"ok":true}`、`42`）时被解析成功后丢弃、误判为「dsh 退出 code=0」。smoke:dsh-acp 补凭证桥接四组断言（文档判定 / 投影同步 / ACP 组合 / headless argv），并以 `DSH_HOME` 隔离开发机真实凭证。
- **zcode 新模型解析失败（内置 provider 目录停更 + 档位缺失）**：agentdeck 裸启动 zcode.cjs 时不传 provider 配置路径，CLI 自行推导后卡在 9 月的内置目录 revision 28（新模型如 GLM-5.4 从 47 才有；桌面端自己显式传路径所以不受影响），setModel 报 "Provider Registry 中不存在 Model"。现在按桌面端的同一契约经环境变量显式传入本地 revision 最大的内置目录与个人配置（不覆盖任何文件）；模型目录并入最新内置目录里个人 provider 所引用模板的模型（下拉自动出现新模型，既有条目与默认模型不变）；setModel 被注册表以档位理由拒绝（缺档位 / 档位不支持）时按 thinking 就近档 → 强度降序 → 不带档位回退，ModelNotFound 等原样上抛，生效档位与请求不一致时给状态说明。假 app-server 夹具新增 reasoning-level 场景，smoke:model 补目录 / env / 回退序列 / 端到端断言
- **办公室会话键碰撞致闸门失效（P1）**：`AgentSessionRegistry` 的 `get()`/`ensure()` 只按 `dedupeKey` 复用任务、不核验身份——用户先以 `requestId=office_<队长ID>` 建一张普通任务，办公室会话就会复用这张用户单，办公室闸门（不派单/不咨询/不接力）随之整条失效。现在四层收口：① 运行期键换入注册表私有的版本化**候选序列**（`office:v2:<id>`、`office:v2:<id>#2`…）；② **查询与建单同源核验 `officeAgentId`**（键形不是安全边界——`requestId`/`idempotencyKey` 是用户可构造的自由串，核验才是主闸）；③ 键被占用时**换用备用键位另建**并在时间线具名留痕——注意 `createTask` 是「键命中即复用」，建单路径若沿用被占用的键会直接返回那张用户单、使核验形同虚设（第一轮复审查出），建单结果再核验一次身份防并发抢键；④ 旧键形的历史办公室单在 `ensure()` 里被收养并改写键，线上已存在的会话不被抛弃、续聊历史不丢
- **外部建单入口可伪造办公室身份（P1）**：`officeAgentId` 是「这是办公室会话」的唯一运行期判据，而 sidecar 的 `tasks.create`/`issues.create` 透传任意字段、无白名单——外部建单方可给普通任务带上它，使其跳过派发/咨询/接力协议。入口补 `assertNoInternalIdentity` 统一拒绝（桌面 IPC 侧由 `parseTaskCreate` 的键白名单兜住）
- **强制综合回合仍可发起调查（P2）**：强制综合提示词写明「不要发起调查」，但该回合经 `speak()` 一律标为 `meetingTurn`、运行时照常放行 `<investigate>`。`speak()` 增 `opts.investigate`（默认放行常规发言轮，强制综合显式传 `false`），提示词与运行时同口径
- **咨询受理名单与展示名单判据两处各写一份（P2）**：`resolve()` 的队长判据只认中文「队长/领队」，`buildDelegationBlock` 还认 `captain/leader`——定位写作 `captain` 的队长会被提示词列为可咨询对象、却被受理层拒绝，咨询静默失败。抽出共享 `isCaptainLike()`，受理层与展示层共用同一判据，smoke 加「展示名单里的队长一个都不能被拒」的同源断言
- **办公室回答咨询时仍会真的发起只读调查（P2）**：`completeTurn` 只看 `onInvestigate` 是否挂接、不看回合性质，办公室会话在咨询应答回合输出 `<investigate>` 会真派调查子任务。放行面改为**按回合而非身份**——由发起侧显式标注 `followUp({ meetingTurn: true })`（目前只有 `meeting-controller.speak` 的会议发言带它），不带标记的办公室回合同样只剥离展示并具名留痕；普通领队任务照旧（会议外调查是既有能力，有独立 smoke 与预算记账）。smoke-meeting-consult 补「咨询回合不发调查 + 会议回合照常受理」对照用例
- **咨询受理边界与提示词名单不一致（P2）**：`resolve()` 只排除发起人本人、不排除其直属队员，而 `buildDelegationBlock` 的可咨询名单明确排除二者——队员即便顶着队长头衔，提示词说不许咨询、运行时却照发。受理条件改为与提示词同一份名单（排除发起人 + 其 `subordinates`），同一条规则不再有两处判据
- **纪要示例 JSON 会被照抄成假条目（P2）**：共享 `ENVELOPE_SCHEMA` 含非空 `objections`/`actionItems`，却被综合轮与强制综合轮引用、同时要求「objections 给空数组」——模型照抄这份合法 JSON 就会把示例反对与示例行动项写进纪要（`mergeEnvelopeObjections` 按 ref/text 找不到匹配即新登记；强制综合分支直接采用 `synthesis.objections`）。三轮改用**空骨架实例** + `ENVELOPE_FIELDS` 文字说明字段形状，示例照抄只产生空；smoke-prompts 改为从各回合**实际渲染文本**抽取 JSON 实例喂 `parseEnvelope`（此前直接 `JSON.parse` 常量，是同源恒真检查），并补 round 三值与渲染层 `ROUND_LABEL` 的对齐校验
- **目标模式 checkpoint 解析取错代码块**：`parseCheckpoint` 此前只取回复里第一个代码块，最终回复先出现命令/diff 等代码块时 checkpoint 解析失败、退化成原文子串匹配；改为从后往前逐个尝试（协议要求 checkpoint 放在所有代码块之后）
- **锻造师 v3 技能永不升级**：v3→v4 只升了版本号、没把 v3 正文加进历代比对表，用户机器上未编辑的 v3 副本被误判为「用户编辑过」；v5 一并补回 V3/V4，smoke 逐代验证升级链
- **接力协议整块复述会触发真实接力**：`CONTINUE_BLOCK` 此前除示例外还有语法行与裸标记字样，agent 在回复末尾复述整块时末尾锚定从第一个开标记起算、越过带指纹的示例拼出一张 `start="auto"` 接力；现全块只保留带指纹的示例一处开标记，接力按钮指令与目标协议块不再写标记字样
- **集成/合并链路建树超时自适应**：`createWorktreeAtBranch`/`mergeBranchInto`/`mergeIntoManagedWorktreeDetached` 的 worktree add 此前硬编码 60s——8 万文件级仓库完整检出至少 4-6 分钟，必被超时树杀成 initializing 残尸（集成/二次集成在大仓上从不可用，实测 `.agentdeck-merge-*` 残留现场）。现在与 worker 建树共用规模档位（60s 基线 + 每 1 万文件 +90s、封顶 30 分钟），小仓维持 60s 行为不变。
- **建树失败清理按归属回收（e3ea8bf 回归修复）**：非超时 "already exists" 秒败路径此前无条件删同名分支/目录——外部预置/残留资产被误清后，内置重试反而"意外建树成功"、子任务被建出、领队卡 running 不落终态（smoke:delegate 锁专项③拦截）。现在建树前盘点分支/目录归属：秒败只清本次尝试自建的资产（既存分支原样存活），超时路径维持 hot.7 全清契约（托管命名空间残肢全清，重派不撞 already exists）；smoke-worktree-lifecycle 固化"既存分支秒败后原样存活"守卫，验证门补 smoke:delegate 全量。
- **worktree add 非超时失败同样清残肢**：add 中途真实报错（长路径/磁盘/文件占用）此前不清残肢即返回，内置重试紧跟着撞 `branch already exists` 且拒单文案只见余波——现在与超时路径同一清理通道（`cleanupWorktreeAddResidue`），部分失败经 `onCleanupResidue` 记 owner 时间线，重派拿到干净现场。
- **建树重试保留首次失败原因**：runner 三次建树重试此前 `lastWtError` 逐次覆盖，首因（如 `Filename too long`）被重试余波（`branch already exists`）顶掉、真凶不可观测——现在只记首次错误，余波不再掩盖原因。
- **队员报告全文双落（摘要回灌之外的持久全文通道）**：队员终态全文镜像进 Issue 评论（单号/状态/runId 标识，不截断）+ 写入领队 workdir `.agentdeck-reports/<单号>.md` 报告副本（头带 runId 防串轮）；摘要尾附全文入口指引（副本相对路径 + Issue 评论锚点）——摘要回灌丢细节时全文永远可查。
- **子单基线回放（领队未提交增量的归属切分）**：领队未提交增量以一个提交（baseSha 即该提交）回放进子 worktree，digest/集成以它为基线——领队自己的改动不再混进子产出；`replay` 元数据记录回放提交/文件数/时间。
- **集成分支防误清**：`agentdeck/task-*` 集成分支持有用户尚未 merge 的唯一集成结果，启动清扫一律不删，只有删任务的显式回收路径（tasks:delete）可以带走。
- **委派系统目录排除**：`.agentdeck-worktrees/`、`.agentdeck-reports/` 统一走 gitdir info/exclude 忽略（不改 tracked 文件零污染）+ 代码路径过滤兜底，回放与 status 视角都不可见。

## [0.23.0] - 2026-09-21

### 修复

- **持久化与快照一致性七连修（多任务并行实战收口）**：store 写入串行化并绑定执行归属（防并发写互相覆盖）；git 快照全消费端拒绝陈旧版本（防旧快照盖新现场），执行域快照结果持久化；队员回合分组呈现与设置控件对齐；详情画布恢复与追问框正常滚动；窄窗口下 SideDock 贴任务侧；队员时钟与交互覆盖缺口收口。

### 新增

- **桌面宠物（AI Desktop Pet，A/B/C 三期全量落地）**：像素风桌宠常驻透明置顶小窗——原创素材生成器（Node 内置模块产 PNG 帧动画，零新依赖）、双端行为状态机（`src/shared/pet.ts` 七态：待机/走动/发呆/睡觉/拖拽/聊天/说话，纯函数 smoke 直连）、点击互动 + 拖拽抛掷 + 气泡聊天。**AI 脑**（B 期）：`pet-llm.ts` 双协议（OpenAI/Anthropic）chat 调用，persona 系统提示词可编辑带宏替换（`{board_summary}` 看板摘要 / `{pack_name}` / `{time_of_day}`），自主循环按可配间隔决策（走动/说话/发呆，静默防重入）；台词库 `pet-lines` 兜底离线场景。**素材包体系**：默认包经 vite import 进 bundle（双热更通道零登记），用户包目录热切换（`pet.json` 定义走速/动画节奏/状态转移，换目录即换皮肤）；右键菜单（聊天/打开设置/切素材包子菜单/隐藏）。设置集中在「桌宠」卡片（开关/素材包/persona/自主间隔/模型预设——可单独选小模型省钱），独立持久化 `userData/pet.json` 不混入全局设置广播。设计文档 [docs/plan/desktop-pet.md](docs/plan/desktop-pet.md) + 功能规格 [docs/features/desktop-pet.md](docs/features/desktop-pet.md) + 调研 [docs/research/desktop-pet-references.md](docs/research/desktop-pet-references.md)；`smoke:pet-behavior` / `smoke:pet-brain` / `smoke:pet-store` 三门禁全绿。

### 变更

- **协作提示词全域润色（只改表达不改逻辑）**：默认队员人设具体化（领队补「评估与审核」职责；工程师补「先读现有代码/改动最小/标注假设」；分析员补「结论必须给依据、不臆测」）；派发协议块分组排版 + 时序澄清（评估先行、派发即收尾、最终总结不含标记）；goal 协议明确 checkpoint 逐条对照原文、完成轮一次性填全、blockers 不猜测执行；forge/meeting 提示词同步精化。


### 变更（结构）

- **文档架构重组 + 提示词模块化**：冻结的一次性设计/拆解/报告归档 docs/archive/（teardown、reports、施工册，保留热更活文档在 docs/ 顶层）；新增 docs/README.md 导航索引与 docs/graph/ 结构图谱（scripts/view-graph.mjs 生成/查看）；根新增 AGENTS.md（代理协作入口说明）。主进程提示词按域抽取到 src/main/prompts/（delegation/forge/goal/handoff/meeting/personas 纯函数模块，业务模块只取文案、解析器留在原地）；src/main/sidecar/ 三文件目录合并回平铺 sidecar*.ts（index.ts 再导出层移除）。
### 修复

- **浮层交互三合一收口（c8/c5 并行线整合）**：① 层栈一致性——视觉/指针/焦点同一顺序（z 序订阅式更新，层卸载存活层即时重排，归还内联 z 不抹调用方样式）；② 本地按键 IME 保护——组合输入中的 Enter/Escape/↑↓ 不再被浮层快捷键拦截吞字；③ 快捷键只对最上层模态让路（非模态浮窗/菜单不封锁全局键）；④ 草稿创建后等目录快照可见再导航 + 刷新乱序判废（useTasks 单调请求序号，先发后至旧列表丢弃）；⑤ SideDock 页签焦点 roving tabindex（←/→/Home/End/Delete 焦点跟激活项走，关页签焦点交给接棒页签不再掉 body）。`smoke:ui` 三组（interaction-center/focus/draft-catalog）扩断言全绿。

- **sidecar 停放后继对用户隐形**：sidecar 通道的硬切 parked 后继此前无任何可见信号（调度泵与重启对账都跳过 parked，sidecar 又没有任务变更推送通道）——现在新建停放（10s 内）落一条 Issue 评论「⏸ 阶段接力已备好……点『▶ 启动』」，幂等重放不刷屏，与主进程 attachContinue 行为对齐。

- **双列最小宽与收缩策略（反馈三轮1）**：主内容列硬最小宽 380→420；SideDock 改 `flex-shrink:1` + `min-width:320/max-width:720`——窗口变窄时优先收分栏到 320 下限，配合窗口 minWidth 980（侧栏+两列最小宽之和）两列都不再被挤没或溢出遮蔽。
- **追问框历史不再劫持有内容的 ↑（反馈三轮2）**：↑ 只在**空框**（或已在历史浏览中）时翻历史；框里有草稿时 ↑/↓ 恢复普通光标移动，编辑不被打断。
- **看板子卡溢出根治（反馈三轮3）**：子卡整条容器链（board-workers/child-root/child-list/child-card）钉死 `min-width:0 + max-width:100%`，次行 backend/改动徽标允许换行+省略。
- **看板日期「全部」档（反馈三轮4）**：日期导航新增「全部」切换（含下拉"全部日期"选项）——显示 30 天保留窗内所有卡；全部档下 ‹/›/今天 禁用、超龄角标隐藏。
- **日期下拉离开变白（反馈三轮5）**：`board-day-nav-select` 从透明底改为实底（bg-inset）+悬停高亮，Windows 原生 select 失焦不再闪白。
- **顶部 tab 等宽制表（反馈三轮6）**：tab 改 `flex:1 1 0`（150–230px 区间平分），不同标题长度不再产生不同宽度，超长省略。
- **API 预设支持声明线协议（修复 OpenAI 兼容网关 404）**：预设连接新增 `protocol: 'anthropic' | 'openai'`，注册 v2 provider 时 `api.type` 相应为 `anthropic-messages` / `openai-chat-completions`——此前一律注册 anthropic-messages，OpenRouter 等 OpenAI 兼容网关没有 `/messages` 路由直接 404。缺省按 baseURL 推断（`/v1` 结尾或 openrouter.ai → openai，其余 anthropic 维持历史行为）；设置页预设表单同步加协议选择，契约只增不改。
- **sidecar 大事件日志点开即卡死**：EventLog 每次读取 O(n²) 整文件重扫改内存索引 + 水位线增量；RPC 超时 2s→30s；堵死重启对账撞 seq。
- **SideDock v3 回归常规布局（反馈二轮 1-4）**：v2 的"窗口物理延展 + 悬浮覆盖层"方向错误——拖动窗口时主内容居中怪异、拉窄时右侧分栏遮挡全部内容、拖分割线居然缩放整个窗口。v3 改为**行布局列**：`.detail` 改行布局（`.detail-left` 弹性主列 + SideDock 分栏列），分栏与主内容共分界面宽度、不再悬浮不再动窗口尺寸；分割线拖动只在行内重新分配宽度（向左=分栏吃掉主内容空白，向右=分栏收窄）；窗口 `minWidth` 提至 980（侧栏+主区最小+分栏最小之和兜底），极限拉窄也不会互相遮挡。`window:resizeBy` IPC 全链路移除。
- **文字溢出兜底（反馈二轮5）**：执行记录工具行的长命令/参数/路径（`.log-line` 系）与看板卡片内长路径/无空格串（卡片标题/角标/子单行）加 `overflow-wrap:anywhere` + `min-width:0`，不再撑破包裹容器。
- **issue 内部留空优化（反馈二轮6）**：主列内容限宽 896→1080（对话/结果 856→1060），侧栏移除后的大片两侧空白显著收敛。
- **SideDock 子任务面板去底部执行结果区（反馈二轮7）**：最终回复本就在时间线末尾，底部重复的「执行结果」折叠区与相关样式删除。
- **桌宠首次亮窗钉在屏幕左上角（hot.21 旧默认值）**：`bounds` 默认 `{0,0}` 被当真实位置恢复——Windows 工作区原点 ≥ (8,8)，精确 (0,0) 只可能来自 hot.21 落盘的旧默认值。现改可空语义（null = 从未拖过，亮窗走默认右下位），读取时把 (0,0) 归一为 null，老数据自动修复；`smoke:pet-store` 补归一断言。

### 变更

- **看板单日视图 + 子单收纳重做（反馈1/5）**：去掉列内多日期分节堆叠，改为全局单一选中日期（默认今天）——七列只显示 updatedAt 落在当日的卡片；顶栏新增日期导航（‹ 前一天 / 日期文案 / › 后一天钳在今天 / 「今天」快捷钮 / 只列「有卡片日期」的下拉）；空日期列空态提示。受保护超龄卡归入其 updatedAt 对应日期可见，「将自动清理」角标收敛到超龄日节头一处。子单收纳重做：有界容器（浅底+圆角+左侧类型色连接竖线，深层沿细竖线缩进），子单改两行迷你卡（状态点/标题/状态/耗时 + backend 芯片 + gitStat 改动徽标），并修掉旧子单行被全局 status-chip 规则漏染的根因（data-status 属性隔离）。`smoke-board-retention` board 断言改写为单日过滤四场景。

- **反馈迭代一（UI 五项 + 编辑详情数据源）**：
  - **Issue 主页重做**：默认即新建 Issue 表单为底（Ctrl+N/侧栏「新建任务」直达）；已打开的 issue 改为表单上方一条紧凑横排胶囊（状态点+标题+×，点击进详情），不再是看板块状卡片；独立 create 视图移除。
  - **详情页右侧栏去常驻竖铺**：`detail-panel` 整列删除——保留信息横向压缩进 header meta 行（IssueID/工作流下拉/状态/backend/工作目录/用时/用量合并芯片/集成/重试），低频信息（原始指令/交接备注/会话 ID/接力链）收进「ℹ」弹层；优先级与标签编辑删除；RunHistory 与评论输入/评论区删除（动态时间线单行化保留 agent 评论——接力停放通知走这条通道）。
  - **目标/会议改浮窗 + 输入框命令触发**：GoalPanel/MeetingPanel 不再常驻侧栏，仅在该 issue 活跃时 header 出现 🎯/💬 进度芯片，点击弹可拖浮窗（`ui/FloatWindow.tsx`）；追问框斜杠菜单顶部新增「命令」组（`/goal`、`/meeting`，本地触发不发给后端）。
  - **SideDock v2**：不再挤压原布局——固定贴窗口右缘，打开时经 `window:resizeBy` 把窗口**向右延展**出分页宽（最大化/屏宽不足退化为覆盖层）；tab 导航改**顶部横向**标签条；左缘可拖分割线（320–720px，localStorage 记忆，拖动同步增减窗口宽度）。
  - **编辑详情改 git 权威 diff**：角标点击二段式——先以工具入参快照立即开页，`tasks:fileDiff`（git.ts：工作区+暂存对 HEAD 的单文件 unified diff、numstat 计数、二进制/新文件/截断处理）回来后同 id 补写；CodeViewer 新增 GitHub 风格统一 diff 模式（双行号、hunk 头、+/- 底色、分段语法高亮），clean/失败回退参数快照并注明来源。`smoke:file-diff` 八场景。

## [0.22.0] - 2026-09-18

### 新增

- **看板全面升级（Issue 任务视图融合）**：Issue 导航精简为「新建 + 已打开」极简主页，搜索/范围（全部/我的/智能体）/状态筛选全部并入看板顶栏，应用默认落地看板。看板卡片信息密度与类型区分重做——左侧强调边按类型着色（普通/委派紫/接力青/目标金/会议蓝）、优先级角标、backend 芯片、相对更新时间、耗时、运行中呼吸光效、领队卡子单进度条（done/total）与折叠子单列表（缩进小行：状态点+标题+耗时），孤儿子单归入列底「（无领队）」弱化组。列内按日期分装（今天/昨天/近7天/更早（≤30天）/超30天·保留），「更早」节带「将自动清理」角标。
- **终态 Issue 30 天自动清理**：`src/main/retention.ts` 启动一次 + 每 24h 清扫——仅当 Issue 全部任务终态（done/failed/cancelled）、updatedAt 超 30 天且无活跃 goal/meeting 绑定才级联删除（任务+子任务+事件日志+Issue+评论+运行记录，删除前后双校验防状态竞态，任务与投影删除之间无 await 防指纹同步复活）；绝不触碰 git 分支/worktree；审计写 `issues/retention.jsonl`。`smoke:board-retention` 覆盖超龄终态清理/运行中停放保护/孤儿/多层级联/活跃绑定/竞态/不重建。
- **右侧分页 SideDock（子派单 + 文件预览统一入口）**：子派单不再打开顶部 Tab——任何入口（看板折叠子单行、详情页运行中队员卡、「⚡ 子任务 n/m」徽标）点击都路由到领队详情页并在右侧竖向分页条打开（`ui/SideDock.tsx`，CustomEvent 总线零透传）；打开一个多一个、全关即整体收起。Dock 内 `WorkerPane` 提供子任务紧凑只读详情（状态/耗时/执行时间线/结果 Markdown）。
- **类 VSCode 只读代码渲染器（shiki）**：工具执行记录里的编辑类调用（Write/Edit/MultiEdit/apply_patch）现带 `data.edit` 元数据（文件、+行/-行、写入全文或替换前后文本，64KB 截断标记，全 backend 从原始未截断入参计算），时间线行内显示 `文件 +N -D` 可点角标，点击在右侧分页打开 `ui/CodeViewer.tsx`——shiki 双主题（跟随应用深浅色）、行号、语言识别、自动换行、复制、查找跳转、3000 行分段加载、编辑片段红绿 diff 视图、截断提示。`smoke:edit-meta` 80+ 断言矩阵。
- **追问框历史与技能命令**：↑↓ 键 readline 式历史重写（按任务持久化 localStorage，上限 50 去重，翻回最新之下恢复草稿，Esc 丢弃浏览）；输入 `/` 唤起技能命令菜单（共享技能清单懒加载、关键词过滤、↑↓+Enter/Tab 插入），zcode 会话发送时自动包装为「【指令】请使用技能「X」处理：…」。

### 变更

- **阶段接力（硬切）协议与解析对齐 + 兜底通道**（用户反馈"完全没见 agent 触发过"）：事件日志实据复盘显示机制本身未坏（9月8日前 8 连链正常），真实断点是 ① agent 在标记后补客套收尾或整体包进代码围栏——末尾锚定正则全灭且零留痕；② 协议文本承诺"缺省 start 按 auto"而解析器实作"缺省一律 parked"，语义互相矛盾。修复：解析新增兜底通道（末尾锚定失守时取全文最后一个完整标记，仅显式 `start="auto"` 且简报 ≥20 字才采纳，协议示例指纹拒收防复述）；协议文本改为显式要求 `start="auto"`、缺省/写错明确按停放，并新增"拿不准时输出 parked 而不是『后续可以…』口头交接"条款；全链路可观测——兜底触发、检测到标记字样但拒收（未闭合/围栏/复述）均落 status 事件留痕。`smoke:continue` 扩充兜底/防复述/围栏/缺省矩阵与 E1/E2 端到端场景。

- **zcode 模型接线迁移 CLI 3.12.3 新协议（注册表引用 + session/setModel）**：新协议 create/resume 的 strict schema 不再收模型字段（传了报 Unrecognized key，执行期也带不住 options）——统一改为会话建立后 `session/setModel {providerId, modelId, options?}` 补设；reasoning 模型必须带 `options.reasoningLevel`（取桌面端目录 defaultVariant，报 "Reasoning level is required" 的坑）。**API 预设（连接）替代旧 runtimeModel 内联凭据**：预设 upsert 成 `~/.zcode/v2/provider_config.json` 的个人 provider 规则（id 由 baseURL fnv1a 派生，`agentdeck-xxxxxxxx`，同预设幂等、异预设不冲突；group 必填 standard-personal 否则整条被静默过滤），模型解析为注册表引用（providerId 必须在 providerRules 内，模型 id 大小写按目录归一）；**解析/upsert 必须先于 spawn**——app-server 启动加载注册表快照，拉起后再写它看不到。resume 后同样 setModel 补设（沿用 agent 钉死模型），修复「历史任务使用的模型已不可用」类失效。`smoke:model` 重写为新协议（引用解析/预设 upsert/目录归一/显式前缀四组场景）。

### 修复

- **被拒派单改「随报告捎带」回灌（修复混合轮拒单永远无人知晓）**：此前拒单回灌只接「整轮零新单」的收尾回合——领队每轮都有新单时永远收不到拒单通知，带着「该单在途」的幻觉继续排计划（iss_t_mu5t2em6_ymbllw 实测：混合轮里一单被拒，领队连着多轮评估「仍在途等回灌」，该工作项无人领）。现在每轮报告自动捎带本轮被拒清单（take 即清空，与兜底通道不重复），明确告知「队员没有收到任何指令、不存在在途」，要求改派名单内队员；循环结束仍有未送达拒单时留痕 + Issue 评论，工作项不再静默消失。`smoke:delegate-reject` 扩充捎带场景。
- **预设 provider 注册改完整模型定义（修复外部中转模型选不上）**：providerModelRule 只写 `enabled` 会被内置通用规则按 modelId 正则补全成"reasoning 必选"——外部模型没法定义 level，选择校验直接卡死。现在注册时带完整定义（properties 上下文窗/输入输出格式/工具调用 + optionSpecs 显式声明 `reasoningLevel values=['high']`、map '{}' 不发 thinking 参数），引用端始终带同款 `options.reasoningLevel='high'`；目录外模型同样注册完整定义。

- **旧协议会话 resume 后回合必败（"Select a model before continuing"）**：内联注册表时代建立的老会话，其历史模型（如 `zai/*`）在新版 v2 注册表里不可解析——resume 后会话无可用模型，回合在 model_creation 阶段报 CONFIGURATION_ERROR。现在 resume 后无条件 `session/setModel`（agent 钉死模型，缺省取目录默认），等价于旧 runtimeModel 每次重传；create 不带模型时服务端自选默认（实测可用），仅钉选时设置。
- **回合失败原因透出（新 CLI 错误只在 telemetry 通道）**：不少失败（CONFIGURATION_ERROR 等）的 errorMessage 只在 `telemetry/turn.terminal` 下发、不带在 `session/event` 终态里，此前只能报出干巴巴的 "turn ended: failed"。备用终态路径现在透出 telemetry 的 errorMessage/errorCode；`payload.error` 单独下发的回合级错误也记最近一条（lastTurnError），终态缺 errorMessage 时兜底还原真实原因，并以 ⚠ status 事件实时提示；每回合开始重置。

- **zcode 后端拉起即退（新版桌面端 provider 配置迁移）**：app-server 以文件入口运行时只在 `<bundle>/provider/` 及其上溯 5 级 `config/provider/` 找 `zcode-builtin.json`；新版 ZCode 桌面端把它挪到 `resources/config/provider/`（旧位置随更新被清），导致拉起即退出（code 1「无法定位 CLI ZCode Built-in Provider Config」）。现在 probe/start 前检测补齐：两处都不在时从新版桌面端布局或 `~/.zcode/v2/runtime/provider/` 运行时缓存（取最新 mtime）复制；仍失败时报错提示重启 agentdeck 再试。`scripts/fixtures/provider/` 附样本配置。

## [0.21.0] - 2026-09-17

### 新增

- **免安装热更阶段3-4：feed 上线 + L0 壳自替换**（docs/HOT-UPDATE-IMPL-DESIGN.md §9 / docs/archive/INSTALLER-FREE-HOT-UPDATE.md §5）：`DEFAULT_FEED_BASE` 指向用户阿里云 IP（域名审核后换 HTTPS 重发壳）；`release:hot` 增 shell 通道（electron-builder --dir 旁路打包 → store-only zip，exe 在根，72 文件自检 → 签名进 stable/shell + versions/shell，并产出免安装分发物 dist/agentdeck-版本-portable-win-x64.zip，§9.2 zip 渠道 GA）；部署一键化 `deploy:hot`（scp + nginx reload，env 覆盖 FEED_HOST/USER/DIR）与 docs/HOT-FEED-DEPLOY.md（nginx 配置/安全组/备案换端口提示/服务端回滚/域名迁移/NSIS 并行期）；L0 壳自替换三棒机制——存活期放无锁文件 → swap helper（本 exe RUN_AS_NODE、detached 逃逸 Chromium Job 的 KILL_ON_JOB_CLOSE）等主进程退出后文件级腾挪（被占用目标改名 .old-让位，E3）→ finisher-bin 私用副本 exe 收尾 icudtl/v8 快照自举死角 → 拉起新壳；§6 协同换壳清 L1+L2 指针，启动时 sweepOldShellDirs 清扫让位残留（保留最新一批作回滚源）；updater 两段式 shell apply（staging→用户确认执行，§9.3 半自动）+ rollback('shell') 反向腾挪 + UpdatePanel 壳通道确认按钮；zip.ts 改 original-fs 绕 Electron 对 .asar 路径的读写劫持；AGENTDECK_HOT_DEBUG_LOG 状态流观测通道。smoke:hot-shell 真机演练全绿（复制打包产物→本地 feed→自动两段 apply→断言进程重启/新壳就位/指针重置/让位留证/staging 收尾；受限环境对 2 个被占用数据文件容忍文档化降级），指针四态与载荷端到端回归全绿。

### 修复

- **草稿确认页防误触（实战反馈"都选了填入，建出来只有名字"）**：确认页字段默认全选、单击即取消——与本应用其它选择器（可驱使 Agent、模型目录芯片）"单击选中"的肌肉记忆相反，逐个点"✓ 填入"实际是全部取消，填入表单后只剩无条件填入的名字。数据链路本身无 bug（主进程 parseAgents/normalize 往返冒烟 + 真实组件 jsdom 无头全流程点击对当前版与 v0.19.0 双版本实证字段无损）。修复为让取消状态四重可见：取消字段的值划线降透明、按钮文案变「已跳过」、页脚动态计数「将填入 N/6 个字段——按钮单击即取消/恢复」、全部取消时主按钮文案变「只填入名字」。验证：`gui-forge-test/`（esbuild 打包真实 AgentsView + jsdom 驱动的回归小架子，正常路径全字段通过 + 肌肉记忆路径四信号齐全；未提交）。

## [0.20.0] - 2026-09-17

### 新增

- **系统托盘 + 关闭语义分级（「关闭后重启没反应」根治）**：普通点 X 关闭 = 隐藏到托盘继续运行（首次收起弹一次气泡说明，任务照跑、完成照通知），托盘菜单「显示主窗口 / 退出（结束后台任务）」，单击托盘图标即唤回窗口；「退出」与热更 relaunch 置 quitting 后走既有 before-quit 链（runner.shutdown 杀会话进程树 → sidecar.stop → store flush）。配套修复 second-instance 只聚焦不重建：`mainWindow` 已销毁时 `focusMainWindow` 改为重建窗口——此前残留主进程持有单实例锁、二次启动只把 second-instance 发给一个没有窗口的僵尸进程，用户看到的就是「点了没反应」，只能任务管理器杀进程。另补 `app.setAppUserModelId('ai.agentdeck.desktop')`（与 appId 一致）——不设置时打包版 Windows toast 通知静默失效，这就是「后台任务完成了却没通知」的原因。
- **锻造师三期：触发评测 + subagent Markdown 导入导出**。草稿确认页新增「评测路由」：锻造师构造 3 条应接 + 2 条不应接的典型任务并逐条判定归属（SkillForge 式 should/should-not 实测，优先于自评），`passRate` 由应用侧按 verdicts 复算不信任模型自报，低命中时给出一句话修改建议（指出定义过宽/过窄/歧义处）。新增 `agents:import-md` / `agents:export-md`：与 Claude Code subagent 生态互通（`.claude/agents/*.md` 格式，frontmatter name/description[/model] + 正文即 system prompt，可接 wshobson/agents 等 200+ 社区素材）——页头「导入 .md」解析后直接走既有草稿确认视图（backend/预设/可驱使仍人工配置，导入正文同样剥派发标记），队员卡片 Download 按钮一键导出（另存对话框，description 由 role/note 拼合）。`agent-crafter` 技能升级 v3（生成/改进/评测三模式），升级比对扩为历代内置正文清单——正文与任何一代内置都不同即视为用户编辑过，不覆盖。

### 修复

- **委派被拒的反馈闭环（「回复里有两个单、等半天不出现」）**：领队输出 `<delegate to="claude">` 这类名单外目标时，护栏拒单只留痕不回灌——领队不知道单被拒，在「等队员回灌」的幻觉里收尾，任务看起来正常完成实则什么都没派出去（实战：队长把可咨询的队长 claude/codex 当成可派单队员）。现在「目标解析失败」类拒单原因（含队长提示「只能 consult 咨询不能派活」与有效队员名单）会记录并在委派循环里回灌给领队，让它当场改派名单内队员或自己完成；回灌有界（连续 2 轮后终止），重复同一被拒目标凭 seenKeys 静默去重不再回灌，防环/层级/预算等政策性硬闸拒绝维持只留痕不回灌（避免诱导再烧一轮）。拒单时间线文案同步回填有效名单。新增 `scripts/smoke-delegate-reject.mjs`（流式被拒改派成功 / 回合末被拒自行收尾 / 顽固重派有界终止三场景，`npm run smoke:delegate-reject`，已入 smoke:all 链）。

## [0.19.0] - 2026-09-17

### 新增

- **免安装热更（阶段 0-2，`docs/HOT-UPDATE-IMPL-DESIGN.md` 全量落地）**：三层热更先落 L1 载荷 + L2 渲染层两层。新增 `src/main/hot/` 模块族——`canonical` 规范化序列化（键序字节排序，发布端与验签端同一实现）、`verifier` Ed25519 manifest 验签 + 3 段 semver 通道门禁（minMainVersion/minShellVersion 应用/加载双处执行）、`trust` 信任锚（keyId→公钥 hex，支持轮换与 `AGENTDECK_HOT_TRUST_HEX` 测试注入）、`pointer` 指针原子写与规则 1-6 校验、`resolve` 解析单源（bootstrap 与主进程共用，载荷层优先/渲染层次之/内置兜底）、`zip` store-only 读写（零依赖，解压带 zip-slip 防护与 CRC 校验）、`feed` 拉取（超时+3 次退避）、`updater` 两通道状态机（staging→验签→原子指针，任一步失败删 staging 现网零触碰；串行互斥；版本目录 GC 保留 3 版）。`src/main/bootstrap.ts` 五步加载链：dev/逃生开关直通 → 载荷指针解析 → 载荷 require → 失败自愈 → 内置兜底；三类失败路径全演练通过——指针损坏改名留证、验签失败留证+版本目录隔离、载荷 require 抛错清指针+relaunch 干净重启（`--agentdeck-hot-fallback` 循环保险 + `--agentdeck-relaunch-retry` 取锁重试环 500ms×10）。主进程：单实例锁 + second-instance 聚焦；`loadFile` 接 `resolveHotState`（L2 免重启热载）+ `did-fail-load`/`render-process-gone`（5 分钟两次防抖）自动回退并隔离坏渲染层；`runner.isIdle()` 空闲门控 L1 apply（挂起为 staged，退出时 before-quit 链补应用后 relaunch）；IPC 新增 `updates` 命名空间四 handler + `updates:state` 事件（契约只增不改），preload 桥与设置页「更新」面板（当前版本/检查/进度/应用并重载/应用并重启/回退 + `updateFeedUrl` feed 基址覆盖）。发布脚本 `scripts/release-hot.mjs`（npm build→§6.1 组装→store zip→签名→verifier 回读自检→`dist/feed/{stable,versions}` 树，版本历史不可变；私钥经 `HOT_SIGNING_KEY`/`HOT_SIGNING_KEY_PATH`，绝不进仓库）；验收 smoke：`smoke:hot-pointer`（打包态四态：正常/损坏/验签失败/require 抛错全绿）、`smoke:hot-payload`（载荷启动、sidecar 自载荷目录拉起、second boot 对账、指针移除回退全绿）。测试隔离通道 `AGENTDECK_USER_DATA_DIR`（Windows 上 Electron 经系统 API 解析 appData，env APPDATA 重定向无效）。开发签名密钥 keyId `ad-2026-09` 公钥内置 `trust.ts`，私钥在仓库外 `~/.agentdeck/hot-keys/`。
- **从描述生成 Agent（锻造师）**：新建队员不再逐项手填——Agent 页新增「✦ 从描述生成」，一句描述经内置「锻造师」专职 agent（`ag_forge`，默认挂 zcode；在列表里改它的平台/模型/预设即换生成引擎）扩写成完整定义草稿（name/role/systemPrompt/note/color/model），回填表单检查后走正常保存；backend/预设/可驱使永不自动生成。元提示词随包内置为 `agent-crafter` 技能（首次调用落到共享目录 `skills/agent-crafter/SKILL.md`，用户可编辑且共享目录优先），主进程新 IPC `agents:draft` 直读技能正文发起单回合会话（90 秒硬预算、权限一律拒绝、失败静默返回 `{ok:false,error}` 不抛异常），输出经围栏剥离/派发标记清洗/白名单截断三重校验（`src/main/agent-forge.ts`）。锻造师按保留 id 启动自愈复活（`loadAgents` 补缺，与领队同平台不受按 backend 补缺盲区影响），并从任务指派/自动化/会议名册/可驱使勾选四处选择器过滤（`isForgeAgent` 共享谓词，新建任务默认执行者也跳过它）；编辑锻造师时隐藏系统提示词与可驱使字段（改为指向技能文件的提示）。设计全文见 [docs/archive/AGENT-GENERATION-RESEARCH.md](docs/archive/AGENT-GENERATION-RESEARCH.md)。
- **锻造师二期：澄清追问 + 草稿确认视图 + 改进提示词迭代**。生成升级为三段式：描述含糊时锻造师先返回 1-3 条澄清问题（`DraftResult` 新增 `{kind:'clarify'}` 形态；UI 逐题作答带回答重试，或"跳过追问"以空 answers 强制出稿，answers 经 IPC 校验 ≤5 条、每条 ≤1000 字符）；草稿不再直接回填表单，而是进入确认视图逐字段勾选（名字恒填入，其余可跳过留空，长文本截断预览）。新增 `agents:improve`：任意队员卡片上的 ✦ 入口提交反馈（如"更严格些 / 加上 git 提交规范"），锻造师按"诊断→最小改动→摘要"重写定义（未涉及字段原样带回，name 非点名不动），UI 呈现字段级 old→new diff（仅列变化字段、旧值划除），逐字段勾选后应用并直接保存；锻造师自身与 backend/预设/可驱使不在改进范围。`agent-crafter` 技能正文升级 v2（生成/改进双模式，frontmatter 携带 `version`），落盘升级尊重用户编辑：仅"未经编辑的旧版"自动升级，用户改过或已是新版保持原样。

### 变更

- **页面壳统一（用量页 / Agent 页共用 page-shell）**：两页的页头、滚动内容区、极光氛围层抽成共享 `polish/page-shell.css`（psh- 前缀：`.psh-page/.psh-header/.psh-body/.psh-aurora/.psh-actions`），页头高度/半透明底/标题与按钮的 flex 分配、氛围层参数、内容边距节奏完全同源，消除两页布局差异；容器查询宿主（`container: page`）落在 `.psh-body` 上，两页断点统一为 `@container page`。**两个伴生 bug 修复**：① 用量页趋势图连线在窗口拉伸后碎成虚点——旧实现用 `pathLength=1 + dasharray` 描边动画，`non-scaling-stroke` 下 dash 会被 Chromium 拉到屏幕空间解释，resize 后 dash 全乱；改为 clip-path 从左向右整体揭示（线+面积+网格一起展开，与 resize 无关）。② Agent 页「新建 Agent」弹窗跑到页面下方黑块——`container` 属性自带 layout containment，会把 fixed 后代的包含块从视口改成容器，弹窗被钉进滚动区裁掉；弹窗移出滚动区（挂 `.psh-page` 直下，该层无容器），实测 dialog fixed 居中于视口。另加窄视口页头两行化（≤900px 标题行+操作行，防操作按钮挤压标题）。
- **Agent（队员）页界面重制**：修复列表卡片布局破版（卡片内文字挤成窄列竖排、名字被拆行、头像与文本错位——旧 `.agent-card` flex 结构在徽章与长描述下失衡）。卡片重构为三段结构：头像+名字+定位 → 徽章行（平台 / 模型等宽字体 / ✦锻造师紫徽 / ⚡领队·可驱使数 accent 徽 / 引用预设）→ 两行截断描述；操作按钮（✦ 锻造师改进 / ✕ 删除）悬停显现，删除态红色。页头与列表区改为常驻页头 + 独立滚动区 + 顶部极光氛围层（与用量页同族驾驶舱语言，tm- 命名空间迁移至 `polish/team.css`，auto-fill 网格 + 容器查询响应式）；预设区空态从一行小字升级为虚线空态框。styles.css 中被替代的 `.agent-card/.agent-grid/.agent-info/.agent-name` 三代际规则清理（弹窗仍在用的 `.agent-avatar/.agent-picker` 等保留）。foundation.css 的亮色桥接从墨色三变量扩为整套旧代际重映射（补 `--surface-0/1/2/3`、`--line-soft/strong`——此前亮色下用到的页面画布仍是黑底）。
- **用量页界面与美术重制（"深夜驾驶舱"仪表盘 v2）**：整页重做——布局从 1060px 居中窄列改为**全宽自适应**（跟随窗口流动）；内容区顶部新增青色**极光氛围层**（双 radial 光晕 + 微点阵，向下渐隐，亮色自动减淡），Hero 四格大数字（Tokens 总消耗渐变字 / 预估成本含 $/1M tok 单价 / 运行次数含均次用时 / 失败率 SVG 环形仪表，零失败翠绿满环、有失败红弧+辉光）直接浮在氛围上；趋势图升级为 **SVG 平滑面积图**（Catmull-Rom 曲线 + 渐变填充 + 描边生长动画 + 峰值光钉 + 失败日红刻 + hover 列高亮，「全部」跨度 >60 天自动并月桶）；失败构成（名次徽标+红→琥珀渐变条+可重试芯片）、按运行时（七色色板方点+单色渐变轨道）、队员明细（等宽数字+失败红芯片+token 占比微条）保持卡片化并统一 hover 细节。**响应式改用容器查询**（`container: usage`）——内容区宽度扣除侧栏后才是真实可用宽度，视口断点在带侧栏的布局里必然错位（实测 760px 视口下四格挤压文字溢出）；1150/860/560px 三档容器断点：4 格→2×2→单列、双栏→单栏，数字字号用 `cqw` 随容器流动。数据层 `AnalyticsSummary` 新增 `byDay` 每日聚合序列（本地时区分桶，升序）。样式迁移至 `polish/usage.css`（us- 命名空间，全令牌驱动，暗/亮双主题，reduced-motion 降级），styles.css 三代际旧 usage/error-mix 规则清理；修复 `.usage-page` 缺 `flex:1` 导致内容不足一屏时页底露出异色背景。顺带修复亮色主题全站页头标题白字白底（`--ink-strong` 等 0.12 代际墨色变量在 `html.light` 从未重映射，foundation.css 统一桥接到字色令牌）。

### 修复

- **dev 与打包版数据目录隔离（含首启数据快照）**：两实例曾共用 `Roaming/agentdeck` userData——打包版执行中的任务持久化为 running，dev 每次启动的恢复逻辑都把它标记中断（`应用重启导致任务中断` 错误评论 + `委派报告未送达` relay 摘要成对重复补写），双方互相覆盖 issues/index.json 又打穿了 runId 去重，实战 iss_t_mu4p5p10 / iss_t_mu4phb1n 两张队长单出现"莫名复制的回复"且队长进度汇报被覆盖丢失。现在 `!app.isPackaged` 时 userData 固定重定向到 `agentdeck-dev`，且置于单实例锁声明之前（锁以 userData 为键，dev 只与 dev 互斥、不再拦打包版，反之亦然；bootstrap 显式指定的 `AGENTDECK_USER_DATA_DIR` 优先于隐式重定向）；dev 首次启动自动把生产目录的应用数据快照拷入（settings/agents/api-presets + tasks/issues/goals/meetings/automations，逐项容错，Chromium 缓存与 sidecar 活动状态不拷），之后 dev 独立读写永不回写生产；`AGENTDECK_DEV_SEED=1` 可强制用生产快照覆盖刷新。
- **会议收敛语义返工（第二场实战 iss_t_mu420e1e 复盘后的结构修复）**：实战暴露三个结构性缺陷——① 答辩轮由 designer（第三方队长）执行，但反对全部指向 reporter 的汇报，designer 无权标记 resolved 只能输出空 envelope，导致整场 3 轮 0 决策空转到预算耗尽（死循环根因）；② no-progress 熔断的 SHA256 签名包含 objection 全文，质疑者措辞逐轮漂移（"前三轮调查"→"前四轮调查"）即完全绕过熔断；③ reporter 在汇报回合越权直接实现方案并 git 提交（0667e63，会议期间改用户仓库）。返工：答辩轮改由被质疑的汇报人执行（逐条回应 + resolved/resolution 标记），designer 改为收敛后「综合轮」固化 decisions/actionItems；熔断键改为稳定语义（未决 ref 集合 + 产出规模），措辞漂移不再逃逸；【会议优先】声明追加仓库纪律（会议期间禁止改文件 / git 提交，实现只在行动项被主席批准后执行）。
- **会议发言实时汇入 Issue 时间线**：此前与会者的发言只落在各自办公室会话的事件流里，issue 只在散会/暂停时收到一份结构化纪要——一场 30-60 分钟的会议期间 issue 全程空白（用户实测反馈"别的队长的发言为什么没汇到 issue"）。现在每次发言结束即以发言者 agent 身份镜像一条评论（`【会议·第 N 轮/汇报|质疑|答辩|综合】队长名（角色）` + 正文，截 4000 字符），配合 `currentTurn` 实时字段，issue 评论区就是会议直播实录；smoke-meeting 增加镜像断言（每人一条/作者正确/带轮次阶段标签）。

## [0.18.2] - 2026-09-16

### 修复

- **会议模式实战缺陷三连修（首次真实会议 iss_t_mu3uprnm_hdg3w5 复盘）**：① 答辩轮主持词只说"输出 JSON envelope"未给 schema 与 stance 标记语法，答辩者自由发挥输出 `{"agree":1,"response":null}` 导致 envelope/stance 双双解析失败、整轮纪要为空且收敛永不可达——答辩/质疑/汇报主持词现在内联完整字段 schema 与 `<stance/>` 标记原文（MAST FM-1.5 教训的第二次兑现）；② 与会队长会话同时注入派发协议（delegate/round/review）与会议协议，质疑者被派发协议劫持收尾（输出 round/review 而非 objection），首轮 0 条反对——三类发言主持词统一前置【会议优先】声明；③ 会议回合内 UI 零反馈（Claude opus 单回合 7 分钟 + 调查 6 分钟，整场看起来像卡死）——新增 `Meeting.currentTurn` 实时字段（每次发言开始即推送），MeetingCard 显示"谁在发言（阶段）"；默认时长预算 30→60 分钟。

### 文档

- 新增 [docs/archive/HOT-UPDATE-COMPARISON.md](docs/archive/HOT-UPDATE-COMPARISON.md)：生产环境热更方案对比——electron-updater 全量 / 渲染层热更 / 混合三路线评估（含仓库事实盘点、风险闭环、引用清单），结论推荐混合分阶段：日常渲染层热更先行，主进程改动走全量更新。

## [0.18.1] - 2026-09-16

### 修复

- **咨询/调查协议教学补齐（标记通电）**：`<consult>` 与 `<investigate>` 此前只接通了运行回路（解析→路由→办公室会话→回灌），但未出现在任何注入给模型的 prompt 中，真实模型无从得知动作存在（fake 冒烟硬编码标记故测不出；对应 MAST FM-1.5「不知道可用动作」）。委派协议块新增【队长间咨询】段——列出可咨询的队长名册（排除自己与 dsh），声明"咨询只收集意见、不能派活"；会议汇报轮与质疑轮主持词新增 `<investigate>` 只读调查教学；smoke-meeting-consult / smoke-meeting 增加教学存在性断言防回归。

## [0.18.0] - 2026-09-16

### 新增

- **新建 Issue 时可选类型**：新建页顶部新增类型选择「任务 / 目标模式 / 团队会议」——目标型内联配置完成条件/停止条件/最大轮数/最长时长，会议型内联指定汇报/质疑/答辩三队长（不可重复）；「稍后 / 开始执行」对三种类型一致生效（目标型 `startNow` 控制是否立即推进、会议型稍后即草稿会议）；提交编排为“先建 Issue，再在其上创建 goal/meeting”，Issue 数据模型零改动。
- **模式角标**：看板与 Issue 列表对有活跃目标/会议的 Issue 显示 🎯 / 💬 角标；Issue 详情侧栏的目标/会议面板保留为实时管控与事后附加入口。

### 变更

- **移除全局「会议」「目标」导航页**（v0.17.0 引入）：两种模式的入口收敛到「新建 Issue 时选类型」（见上），命令面板的「发起会议 / 开启目标模式」快捷操作一并移除；抽出的共用件（`MeetingCard` / `GoalCreateDialog` / `captains`）保留复用。
- **移除收件箱功能**：删 InboxView 与侧栏入口/未读红点/命令面板跳转；契约层去 notifications 相关 IPC 与类型；存量数据兼容（`notifications` 字段加载即忽略）；Windows 系统弹窗链路不受影响。
- **自动化功能标注「待定」**：功能未经完整设计，已知缺口（空工作目录兜底到临时目录、「仅执行」结果不可见、无运行历史、无重叠保护）在 README 与页面内注明，暂不建议依赖。

## [0.17.0] - 2026-09-16

### 新增

- **全局会议入口**：侧栏新增「会议」导航页（`MeetingsView`）——跨 Issue 总览全部会议（进行中/等你处理/已结束），可直接发起（议题 + 选 Issue + 三队长）；进行中可暂停/继续/取消/插话，已结束可审批行动项；Issue 详情内会议面板保留。
- **全局目标模式入口**：侧栏新增「目标」导航页（`GoalsView`）——跨 Issue 总览全部目标（状态/轮次/护栏），并可从任意 Issue 开启目标模式（选 Issue + 目标/完成条件/护栏配置）；命令面板同步新增「会议」「目标」跳转与「发起会议」「开启目标模式」操作。

## [0.16.0] - 2026-09-16

### 团队会议模式（多队长结构化会议，设计见 docs/archive/TEAM-MEETING-CONSTRUCTION.md）

- **结构化回合制会议**：用户把 Issue 委派给队长，队长召集其他队长进会——汇报者（主张带引用收据）/ 质疑者（反对挂编号）/ 设计者（逐条答辩 + 纪要草案）三角色回合发言；**主持人是确定性代码**（`meeting-controller`），不是 LLM——发言顺序、表态收割、收敛裁决、纪要落盘全部由代码驱动，不做自由讨论与投票。
- **主席是用户**：可插话（下一轮注入）、可喊停（级联取消）；会议挂在被讨论的真实 Issue 上，纪要（决策/反对及处置/行动项/开放问题）镜像进 Issue 评论时间线。
- **行动项过人工闸门**：会议产出的行动项落 parked 任务挂到对应队长名下，经人工批准（plan gate）才进入实现——会议不直接驱动实现。
- **队长办公室会话与咨询**（office sessions + `<consult>`）：跨队长通信收编为「咨询 / 会议」两个原语；`agent-sessions.ts` 管理队长级会话。
- **只读调查**（`<investigate>`）：质疑者需要证据时派自己的队员调查，结果回灌会议会话后继续发言。
- **安全闸门**：全局单活跃会议强制；会议生命周期流式更新（waiting_user/active/终态即时广播）；会议错误分类恢复。
- 新增 `smoke:meeting-office` / `smoke:meeting-consult` / `smoke:meeting` / `smoke:meeting-investigate` 四组冒烟。

### 异步回合交互修复

- **续聊不再锁死整轮**（`followUp` 支持 `wait:false`）：UI 追问的 IPC 在回合开跑即返回，busy 不再锁到回合结束——「停止」随时可点；goal/meeting/sidecar 等自动化调用方默认仍等整轮拿 finalText。后台回合失败走 failTask→pushTask 广播显错，兜底防静默挂 running。
- **会议转 active 即释放 busy**：start/resume 的 IPC 要等整场会议结束才返回，会议面板在收到 active 状态时即解锁——暂停/取消/插话不再禁用到散会。
- **parked 一键启动兜异常**：看板/Issue 列表的启动按钮改 try/finally，失败也复位 starting 状态。
- **终态碎片去重**（`absorbFinalFragments`）：zcode 语义下终态只含最后一条 assistant 消息，流式阶段已展示的正文碎片会残留为重复残影（同一回复显示两遍）；终态回灌时从队尾回溯吸收碎片，替换为单一终态气泡。

## [0.15.0] - 2026-09-15

### 硬切接力「卡队列」修复：parked 语义纠偏 + 全链路可见性（自主硬切后继滞留排查结论）

- **根因**：模型按旧指引「不确定时一律 parked」输出 `<continue start="parked">`，后继建成 queued+parked 后调度泵（scheduler）与重启对账都跳过 parked，看板又按普通排队展示——用户看到"没有运行中任务、队列却卡死"。auto 接力链路本身零延迟无回归。
- **指引重写**（`CONTINUE_BLOCK`）：自主硬切默认 `auto`；`parked` 仅限"明确需要用户做 X 才能继续"（确认方案/提供凭据），环境受限（无头跑不了 GUI 等）不算等用户的理由——照常 auto 并在简报写明风险。
- **解析器加固**（`delegate.ts parseContinue`）：start 属性容忍多属性/无引号/大小写；缺省或非 `parked` 一律按 auto（显式 parked 才停放），消除 auto 被语法偏差误判成 parked 的暗坑。
- **parked 落地必有信号**（`index.ts attachContinue`）：新建停放后继时给 Issue 落 agent 评论「⏸ 阶段接力已备好……等你启动」（10s 新鲜窗口防幂等重放刷屏）。
- **回灌失败兜底**（`delegate.ts` 委派循环 catch）：领队会话已死时把队员报告摘要落为 Issue 评论，不再静默丢弃；重启对账对被打断的委派领队同样补队员报告摘要（`index.ts drainRestartInterrupted`）。runner 的 issueOps 相应扩展 `addIssueComment` 通道。
- **UI 可见可点**（`BoardView` / `IssuesView` / `Markdown` / `labels.ts` / `polish/*.css`）：queued+parked 显示「⏸ 等你启动」徽标（区别于普通排队，卡片/行有 is-parked 视觉层级），看板卡与 Issue 行提供「▶ 启动」一键清停放入队（复用 `tasks:start`）；硬切卡片文案统一为「等你启动」口径。

### dsh 接入 ACP 常驻服务（流式事件 + 续聊 + 权限桥接）

- **dsh 后端升级为双模式**：优先接入 deepseek-harness 自带的 ACP server（`packages/examples/acp-demo`，NDJSON JSON-RPC over stdio），ACP 组件缺失或启动握手失败时自动回退原 headless 一次性模式（回退会在事件流里注明原因），backend id 仍为 `dsh`，任务/设置/契约零变化。probe 详情现在标注当前生效模式。
- **ACP 模式解决 dsh 三大短板**：① 每条 committed assistant 消息经 `session/update` 实时推送，UI 不再全程黑箱，且每条协议通知都触发 `onHeartbeat` 给看门狗续命；② 同一服务进程内 `session/prompt` 多轮即续聊（`BackendSession.send` 真正可用，headless 时代「不支持续聊」的限制解除）；③ `session/request_permission` 桥接到 PermissionBroker，非 yolo 模式下 dsh 工具执行有人工审批（yolo 照旧 `DSH_PERMISSION_MODE=danger-full-access` 全放行）。
- **实现**：新增 [src/main/backends/dsh-acp.ts](src/main/backends/dsh-acp.ts)——手写 NDJSON JSON-RPC 双向路由（响应按 id 分发/通知回调/服务端请求应答，无新依赖）+ 内嵌 cordis 组合配置（基于 `examples/acp-agent/cordis.yml`，改动：`dsh-credentials-local` 凭证行接管 `~/.dsh/.credentials.yaml`、shell 沙箱按平台分行——Windows 用 pwsh 行规避 Linux 向 bash-sandbox 的 E_ACCESSDENIED、provider/model/会话落盘根经 `AGENTDECK_DSH_*` 环境变量参数化，落盘默认 `~/.agentdeck/dsh-sessions`）。组合配置写到 dsh 仓库 `examples/acp-agent/agentdeck.cordis.yml`（loader 以 config 所在目录为锚解析插件，examples 是唯一同时链接 acp-demo 与 llm/credentials 的工作区）；Windows 下自愈补 `dsh-pwsh-sandbox` 的 junction 链接（pnpm install 会清掉、下次启动重建）。`dsh.ts` 的 `start` 优先走 ACP，`AcpBootError` 才降级。
- **协议限制（已知）**：工具活动不上协议——纯工具长跑静默期仍无心跳，dsh 固定回合预算（60 分钟）继续兜底；ACP 仅新建会话，应用重启后无法按 sessionId 恢复（会话随服务进程存亡）；dsh 仍不能当领队（runner 侧 `backend !== 'dsh'` 守卫未放开，属后续工作）。
- 新增 `smoke:dsh-acp`（fake ACP server 覆盖握手/事件流/续聊/权限/取消/关闭/启动失败 15 断言，已入 `smoke:all`）与 `smoke:dsh-acp-real`（真机：真实会话、回复 OK、流式可见、续聊、工具执行贯通）。

### 扩展模块（Extensions Hub）主进程侧（设计见 docs/EXTENSIONS-HUB.md）

- **技能页升级为扩展模块的主进程落地**：统一管理 Skills / MCP 服务器 / Hooks / 插件四类扩展资产（存放于共享目录 `~/.agentdeck` 下 `mcp/`、`hooks/` 新布局），可一键安装到各 agent CLI 的用户级配置；新增扩展源仓库层（内置精选目录 + 自定义 git/本地源）。
- **新增主进程模块**：`mcp-store.ts`（`<name>.mcp.json` CRUD，transport 严格校验——拒绝未知 type/未知字段）、`hook-store.ts`（HOOK.md + hook.json，事件/匹配组校验）、`config-editor.ts`（用户配置安全合并器）、`plugin-inventory.ts`（三 CLI 插件/市场只读盘点 + claude 启停）、`sources.ts`（git/local 源 add/sync/remove/browse/导入技能）、`extension-catalog.ts`（内置精选源目录）。
- **用户配置安全合并器（`config-editor.ts`）**：写任何用户配置前先备份 `<file>.agentdeck-bak`（已存在 .bak 不覆盖，保住用户最初状态）；JSON 配置只增删自己的键、其余键原样保留，zcode 侧严格只写 canonical 字段（schema 严格，未知字段会导致服务器被丢弃）；codex 的 `~/.codex/config.toml` 用**块级文本操作**（从块头到下一块头），不引入 toml 依赖；hook 装到 zcode 时强制 `hooks.enabled = true`，卸载按 command 集合精确匹配、不惊扰用户手工配置的组。
- **扩展源仓库**：内置 7 个精选仓库（anthropics/skills、claude-plugins-official、superpowers 等）一键添加；自定义源支持 git URL（浅克隆）与本地目录；浏览扫描发现 SKILL.md / marketplace.json 资产（跳过 .git/node_modules、深度与文件数上限防大仓库卡死）并一键导入技能库（自动 -2 去重）。
- IPC `src/main/ipc/extensions.ts`（mcp/hooks/plugins/sources 四组 channel，契约见 `src/shared/contracts.ts`）；目标路径全部由主进程从 `os.homedir()` 推导，渲染层不传路径。
- **插件市场闭环（§8.1 主进程侧）**：仓库 tab 发现的 `marketplace.json` 一键注册为 Claude/ZCode 市场——`config-editor.ts` 新增 `registerMarketplaceToClaude`（settings.json `extraKnownMarketplaces`，repo 限 owner/repo github 形式，已注册幂等不覆盖）与 `registerMarketplaceToZcode`（`known_marketplaces.json` 数组 append，不写 ZCode CLI 自维护的 lastUpdated/cacheTransactionId）；`plugin-inventory.ts` 新增 `marketplaceStatus`（两 CLI 已注册市场清单，容错）；新模块 `plugin-cli.ts` 借 claude 官方 CLI `plugin install/uninstall` 代跑（复用 backends 的 CLI 解析/spawn 基建，60s 总超时，spec 校验 `plugin@marketplace`，输出尾部 ≤2000 字符）；`sources.ts` browse 为 marketplace 资产填 `pluginCount`，并新增 `registerMarketplaceAsset`（assetPath 越界/非 marketplace.json/缺 name 拒绝，local 与非 github 源明确报错，claude/zcode 成败独立返回）；IPC 新增 `marketplaces:status/register` 与 `plugins:install/uninstall`；`smoke:extensions` 增设市场闭环场景（假 home + 假 claude CLI 垫片，不 spawn 真 claude 不联网）。
- 新增 `smoke:extensions`（纯 Node + 临时目录 + 本地 git fixture，不碰真实家目录不联网，已并入 `smoke:all` 链尾）。

### 修复发布版连不上 codex/claude/opencode（npm 垫片类 CLI 全军覆没）

- **根因**：npm 全局安装的 CLI 只有 `.cmd` 垫片（本机 codex 即如此），`resolveCli` 解析出 JS 入口后返回 `process.execPath` 充当 node 去跑它，且 spawn 时不带 `ELECTRON_RUN_AS_NODE=1`——**打包版 exe 收到 `.js` 参数会忽略并把自己再启动一遍**（实测 `AgentDeck.exe codex.js --version` 打开的是 AgentDeck 的 Chromium，codex 从未执行），发布版因此永远连不上；dev 版正常纯属侥幸（dev 的 electron.exe 恰好把 `.js` 参数当单文件应用入口执行）。dsh/zcode/sidecar 各自已有正确处理，唯独 claude/codex/opencode 共用的 `resolveCli` + `runCliJsonl` 链路漏了。
- **修复**：`cli-locator.ts` JS 入口改用 `findSystemNode() ?? process.execPath`（与 dsh 一致，优先真 node）；`cli-common.ts` `runCliJsonl` 兜底注入 `ELECTRON_RUN_AS_NODE=1`（命令即 `process.execPath` 时，与 zcode-transport 同款守卫）——裸机没装系统 node 时发布版也能跑。
- `smoke:clis` 实测 codex/opencode 真实跑通一轮（claude 因账户 403 额度不足跳过，与本修复无关）。

### dsh 专属回合预算（修复超 10 分钟任务被误杀）

- **修复 dsh 任务一旦超过 10 分钟必被看门狗掐断**：dsh headless 是一次性纯文本 CLI——整个运行期 stdout 完全静默、退出前才打印最终回复（无 JSON 流、无 resume，源码契约见 deepseek-harness `packages/bundle/headless`），既产生不了任何续命事件，也没有中间输出刷新 `cli-common` 的空闲看门狗，两层「10 分钟无输出即死」的看门狗都从进程启动起跑且永不重置。现在 dsh 改按**固定回合总预算**裁决（默认 60 分钟，`AGENTDECK_DSH_TURN_MS` 可覆盖）：`dsh.ts` 新增 `DSH_TURN_BUDGET_MS` 并传入 `runCliJsonl` 的 `idleTimeoutMs`，`runner.ts` 的 `turnBudgetMs` 按 backend 取预算供回合层看门狗（武装/续命/超时文案）使用。代价：dsh 真卡死时要等满预算才被判败。
- **修复回合超时自动重试后看门狗丢失（永久 running）**：零延迟自动重试会在上一回合 `finally cancel` 之前用同一 taskId 换上新看门狗，旧哨兵的 `cancel`/过期回调按 taskId 裸删定时器，恰好删掉后继回合的看门狗——重试回合从此无人看护，永久卡在 running（HEAD 上即可复现，与本次预算改动无关）。`idleSentinel` 现在按武装时的看门狗记录对象核对所有权：`expire`/`cancel` 只动自己的回合，`touchWatchdog` 原地刷新保持记录身份不变。
- 附带影响：dsh 本不支持 resume，超时重试原本会从头重跑整个任务；配合预算上调后，长任务被拦腰掐断再整段重跑的情况大幅减少。
- 新增 `smoke:dsh-budget`（静默假 backend 对照：常规后端按空闲阈值判败重试、dsh 按专属预算撑过空闲阈值并完整走完重试链），已并入 `smoke:all`；长期正路是接入 deepseek-harness 的 ACP 服务（`packages/acp`）获得流式事件与真续聊。

### 目标模式可清除（修复停止后卡死 Issue）

- **新增「清除目标模式」**：GoalPanel 标题栏新增清除按钮（危险确认框），任何状态（含已取消/已完成/失败）都可一键清除——非终态目标连带取消在跑任务，随后删除目标及其全部 runs/checkpoints 记录，面板回到可重新开启的空态。此前目标只能「取消」不能删，旧目标永久占据面板、无法重新开启目标模式。
- **删除即时广播**：新增 `goals:delete` IPC 与 `goals:deleted` 事件（preload bridge + `AgentDeckApi` 契约同步），看板 🎯 角标与详情面板即时摘除，无需刷新。
- **修复取消后 Issue 被卡死**：`runner.followUp` 原本只放行 done/failed 任务，「取消目标」连带取消任务后追问必报「任务尚未完成」；现在 cancelled 任务也允许追问续聊，停止目标模式的 Issue 可继续手动推进或归档。
- `GoalStore` 新增 `delete(id)`（级联删除该目标的 runs 与 checkpoints）；`GoalController` 新增 `remove(id)`（非终态先停任务再删记录并清 taskByGoal 登记）；`smoke:goal` 新增场景 10（remove 停任务 + 级联删记录 + 列表移除）。

### 委派 worktree 生命周期回收（修复累积）

- **修复委派 worktree 只建不删**：此前 `runner.ts` 为每个子任务在 `.agentdeck-worktrees/` 下创建的隔离 worktree（及 `agentdeck/<任务>_c<N>` 工作分支）从未被回收，随使用不断累积。现在三处兜底：
  - 委派循环集成阶段（`delegate.ts`）：子任务改动全部合入集成分支后立即回收其 worktree 并删除已合并的工作分支；合并失败/冲突则保留现场便于排查。子任务无任何可集成改动时也直接回收。
  - 删除任务（`ipc/tasks.ts` `tasks:delete`）：连带回收该任务及其子任务名下的 worktree。
  - 启动清扫（`index.ts` → `git.ts` `sweepWorktrees`）：按已知仓库回收上次会话遗留的合并临时目录（`.agentdeck-merge-*`，其 `finally` 兜不住进程被杀）与已不存在任务的委派目录；任务仍在的目录不动（可能存有未提交改动）。
- `git.ts` 新增 `removeWorktree`（守卫：只动 `.agentdeck-worktrees/` 下的目录，绝不误删回退共享主目录的子任务工作区；从 worktree 内解析主仓库根再执行移除，规避 git 拒绝在 worktree 内部移除自身）、`deleteBranch`、`sweepWorktrees`。

### Loop Engineering 调研与六项目拆解（文档）

- 新增 [docs/archive/LOOP-ENGINEERING.md](docs/archive/LOOP-ENGINEERING.md)：Loop Engineering 方法论综述（prompt→context→loop 谱系、六大构件、LangChain 四层循环、Claude 四种循环类型）、agentdeck 现状映射，以及拆解结果与 12 条行动清单（按改动成本排序，含“明确不学”清单）。
- 新增 `docs/archive/teardown/` 六份深度拆解报告（共约 26 万字符，结论均带源码 文件:行号 引用）：learn-claude-code（Loop 1 教学实现）、cc-haha（桌面编排同类）、ruflo（多后端 meta-harness）、deer-flow（长时程 SuperAgent）、opencode（agentdeck 上游协议）、ouroboros（Loop 4 自我改进样本）。
- 关键行动项：opencode 适配器升级 server 模式（当前 `--format json` 视图旁路了 PermissionBroker 并丢弃增量/cost 事件）；goal-controller 增加产出签名熔断 + 拦截上限 + doom-loop 检测；permission-broker 增加审批-版本绑定；scheduler 增加 at-least-once 交付语义。
- 拆解用克隆位于 `teardown/repos/`（已 gitignore，不入库）。
- 新增 [`docs/archive/ORCHESTRATION-GOAL-CONSTRUCTION.md`](docs/archive/ORCHESTRATION-GOAL-CONSTRUCTION.md)：把六份 teardown 和架构审查收敛为 Agent 编排/目标模式的阶段施工总册，固定跨阶段不变量、风险台账、验收闸门及阶段 1 交互矩阵范围。

### 共享目录与技能库

- **共享目录**：AgentDeck 拥有自己的用户资产目录（对标 `~/.claude` 等工具目录），默认 `~/.agentdeck`，可在设置「存储」中更改；首次启动/访问自动生成 `README.md` 与 `skills/`，目录用途与布局说明见 [docs/SKILLS-SHARED-DIR.md](docs/SKILLS-SHARED-DIR.md)。应用状态仍在 userData，两者互不混写。
- **技能库**：技能以标准 `SKILL.md`（YAML frontmatter + Markdown 正文）存放于共享目录，支持新建/编辑/重命名/删除/从目录或单文件导入（重名自动 `-2` 后缀）；无 frontmatter 的老文件也能列出，导入不丢内容。
- **一键共享到各 agent CLI**：技能可安装/卸载到 `~/.claude/skills`、`~/.codex/skills`、`~/.zcode/skills` 与跨工具共享位 `~/.agents/skills`（整目录拷贝、含附加文件）；逐字节比较（CRLF 归一）给出 in-sync/outdated/missing 状态，源改动后可一键「全部同步」。
- **技能页替换扩展中心假页**：`SkillsView` 取代硬编码的 `MarketView`（已删除），左列技能列表（搜索、同步状态圆点），右侧编辑器 + 共享目标 chip；命令面板与导航同步改为「技能」。
- 新增 `skills.ts`/`skill-targets.ts`（纯 Node、目录参数注入、`path.relative` 逃逸校验）与 `skills:*` IPC（`IpcContext.sharedDir` getter、`parseSettingsPatch` 放行 `sharedDir`）；新增 `npm run smoke:skills` 并入 `smoke:all`。
### 目标模式 v2（Issue 内自动推进）

- **目标模式改为 Issue 内开启**：不再建立独立「目标」或合成 Issue——在 Issue 详情里开启目标模式后，agent 每轮结束自动续聊自省推进（同会话回灌优先），直到完成条件全部达成；达成后目标标记完成、对应 Issue 自动归档为已完成；触发预算/停止条件/连续失败护栏时停下并写明原因。
- **委派单审核流（maker/checker）**：队员完成的委派单回灌时带单号，领队须对每个 done 单给出 `<review>` 审核结论——通过则该单在看板自动归档为已完成，退回则标记受阻并改派/修复；未出结论的单保留人工审核，看板状态不再全靠手动点选。
- **独立目标页移除**：「目标」导航页与整页目标视图删除，改为 TaskDetail 侧栏的「目标模式」面板（开启、状态、轮数预算、checkpoint 历史、暂停/继续/取消）；看板上的目标 Issue 显示 🎯 徽标。

### 阶段 8：并发与架构收口

- IPC 从主入口拆到 goals/tasks/issues/catalog/system 领域注册器，所有写入口在 main 侧接收 `unknown` 并校验；保持既有 channel 和 payload。
- runner 接入独立 Scheduler、Executor、PermissionBroker、RetryPolicy 与 TaskFinalizer；取消、启动迟到、旧回合事件和 429 退避均纳入统一生命周期。
- 一次性 CLI 使用 per-session 进程句柄和进程树终止；首次拿到 provider session ID 即持久化，使首轮 429 可以续会话。
- ZCode 拆出 JSON-RPC transport 和配置/model catalog；CLI JSONL 协议边界改为 `unknown` + type guards。
- 新增 `smoke:all` 串行全量矩阵与执行服务 smoke；真实 Claude/Codex/OpenCode/ZCode 验收通过，本轮无 429。

### 阶段 7：目标模式

- 新增 `Goal`、`GoalRun`、`GoalCheckpoint` 共享模型，以及版本化 `GoalStore` 持久化。
- 新增 `GoalController`：多 Run 续接、checkpoint、运行/时长预算、取消/失败边界与重启后显式恢复。
- 主进程接入 `goals:*` IPC；目标执行复用既有 Issue/TaskRunner、权限与委派协议。
- 新增目标 UI 与 `npm run smoke:goal`，覆盖完成、继续、暂停/取消、预算耗尽、幂等和重启恢复。

### 阶段 6：渲染层拆分和领域模型收口

- 从 `TaskDetail` 提取 `useTaskEvents`、`turnModel`、`useIssueDetails`，并拆分时间线、权限、运行历史、评论和 Git 视图；保留现有 DOM class、IPC channel 与交互行为。
- 新增 renderer `taskService`，统一任务操作到既有 Bridge command；`TaskDetail` 降至 300 行以内。
- 在 `shared/taskflow.ts` 集中任务状态转换、Issue/Run 派生和 `ExecutionRecord` 映射；事件归并 smoke 覆盖流式文本与 final 重复回显。
- `tasks.json` 增加 `schemaVersion` envelope，显式迁移旧数组、过滤坏记录并拒绝未来版本；迁移可重复执行。

### 变更（委派提示词对齐 Multica 源码级拆解）

- **领队协议升级**（对照 [docs/archive/reports/MULTICA-PROMPTS.md](docs/archive/reports/MULTICA-PROMPTS.md) §7.1）：新增人设优先于协议的冲突规则；名册无专长说明的队员显式标注"专长未说明"；"何时亲自做"从"琐碎自己做"细化为三档（琐碎自己做 / 无人胜任可亲自 / 并行与专长一律派发）；派发后即收尾本轮、总结只陈述结果。
- **每轮评估留痕**（补拆解报告 §8.5 点名的第一缺口，对齐 squad activity --reason）：协议要求领队每轮结果回灌后输出自闭合评估标记，运行时截获入事件流（"第 N 轮评估：outcome — reason"）并从展示文本剥除；回灌提示同步要求评估先行。
- **子任务提示重组**：指令不再要求自包含——领队任务原文以"背景块"附给队员（≤2000 字符，显式声明"参考非指令、冲突以指令为准"），指令只需写增量；附工程纪律两则（回合结束即执行终态 / 代码位置用相对路径行内码）。
- **交接备注注入话术**对齐 Multica handoff note 语义（"范围指令、优先收窄工作、不要当作评论回复"，内容改 blockquote 包裹）。
- **委派标记解析器修复**（dsh 承修，leader 复测补全）：开标签必须带 to 属性才构成匹配（lookahead 实现，而非匹配后过滤——过滤式写法在裸标记缺闭合时仍会把后方真实派单卷进匹配体导致丢单，复测抓到后改为正则前置约束）；渲染层同规则，"未指明成员"幻影卡与正文误吞不再出现；新增 `scripts/smoke-round.mjs` 覆盖幻影吞单、round 评估标记、continue 多行简报三类场景。
- **修复**：`handleContinue` 的 `task.issueId` 可选类型在三元守卫后未收窄导致 typecheck 失败（Phase 5 遗留），改为前置守卫 + 局部变量收窄。

## [0.13.0] - 2026-08-30

### 新增（指派工作流——对齐 Multica 操作手册的 assign 流程）

- **交接备注**：工作区新增可折叠"交接备注"输入——本次执行的范围/顺序/重点，只对这一轮生效，注入任务 prompt（并落库展示在详情属性栏）。对照 Multica 指派确认框里的 handoff note。
- **稍后启动**：创建按钮旁新增"稍后"——任务建档但暂不启动（parked），详情页出现「▶ 开始执行」按钮手动拉起；调度泵跳过 parked 任务，不会被其它任务连带启动。对照 Multica 的"Don't start yet"。
- **触发预览**：选择队员后输入区下方显示"⚡ 将唤醒：X（角色 · 领队可派 N 名队员 · 含交接备注）"——对照 Multica 的 trigger preview，执行前一眼看清谁会动。
- **结果出口**：完成任务详情新增「复制结果」（Markdown：标题+结果+改动统计+集成分支）与「复制 PR 描述」（标题+摘要+改动清单+分支注脚），开 PR 前一键粘贴。
- 新增 `smoke:flow` 冒烟：备注注入 / parked 跳过 / 手动启动全链路。

## [0.12.0] - 2026-08-30

### 变更（布局重构——按《设计语言与操作模型》逐项落地）

新增 [docs/archive/DESIGN-LANGUAGE.md](docs/archive/DESIGN-LANGUAGE.md)：从 multica 源码布局组件与 42 页官方操作手册提炼的界面宪法（表面分层、页面骨架语法、签名布局、操作模型），后续 UI 改动逐项对照。

- **任务详情双栏（签名布局）**：主列限宽居中（≈896px，阅读长度受控）+ 右侧 320px 属性栏（border-l）——状态/平台/会话/工作目录/用时/用量（tokens 分输入输出、回合数、成本）/集成分支/重试计数，行式 label+控件、hr 分组，窄屏自动隐藏。原先平铺在头部的 meta 行迁入属性栏。
- **页面统一 PageHeader 骨架**：队伍/用量/设置三页换成同檐头条（h-48px + border-b + 统一 16px 沟槽）：图标 + 标题 + 计数 + 一句话描述 + 右侧操作；任务详情头部对齐同一语法。头部、工具栏、正文从此共享一条左边缘。
- 清理 dev 探针；typecheck/冒烟全绿；结构经 DOM 几何探针验证（面板 320px、双栏、限宽主列）。

## [0.11.0] - 2026-08-30

### 新增（交互套件——对标 Multica 的浮层交互体系）

- **命令面板 Ctrl+K**：模糊搜索任务、跳转四个页面、新建任务、切换列表/看板、切换深浅主题；分组分区、↑↓/Enter/Esc 键盘导航、匹配高亮。
- **Toast 通知**：右下角浮层（成功/错误/信息三态，自动消失、点击关闭），替代全部原生 `alert()`——删除被拒、续聊失败、检测失败等反馈不再弹系统对话框打断心流。
- **确认对话框**：危险操作（删除任务）改为应用内模态确认（红色确认键 + 任务名上下文），替代原生 `confirm()`。
- **下拉菜单组件**：设置页主题/权限模式、队伍页平台选择全部从原生 `<select>` 换成 Multica 式菜单——勾选标记、右侧弱化说明、键盘导航、点击外部关闭。

### 变更（设计令牌 v2，源自 multica tokens.css）

- **分层表面系统**：壳（最暗外框）→ 画布（内容区）→ 表面（内容组）→ 浮起（浮层）四层底色，浅色主题同步适配；菜单与窗口级浮层使用两档阴影（menu-shadow / floating-shadow）。
- **语义字阶**：全站字号收敛为 micro/caption/label/body/title 六步角色命名令牌，标题、列表、导航逐处对齐。

## [0.10.0] - 2026-08-30

### 新增

- **主题三选一**：设置页新增「外观」卡片——深色 / 浅色 / 跟随系统（监听系统配色变化实时切换，偏好存 settings.json）。浅色主题为全套变量覆盖（含看板、diff 染色、气泡、徽章、滚动条的浅色适配），状态色相应调深保证对比度。

## [0.9.0] - 2026-08-30

### 新增

- **看板视图**：任务页新增 列表/看板 切换（右上胶囊，localStorage 记忆）。看板按状态分五列（排队中/执行中/已完成/失败/已取消），卡片显示标题、后端徽标、⚡ 委派标记、重试计数、耗时与时间；悬停浮起，点击打开任务标签；子任务不占板（从领队任务进入）。空列显示占位符。

## [0.8.0] - 2026-08-30

### 变更（UI 视觉改版）

- **全局质感升级**（Linear 式设计语言）：更深的分层底色、四层文字层级、统一的圆角/阴影/悬停过渡体系；系统字体栈（Segoe UI/苹方）；自定义细滚动条。
- **侧栏**：品牌区渐变 logo + 版本徽标；"新任务"渐变发光主按钮；导航带图标（lucide）+ 胶囊激活态。
- **任务列表**：顶部"进行中 / 历史 / 全部"过滤 tab（带计数）；任务项卡片化（悬停浮起、选中描边）；分组标签大写小字。
- **开始页**：英雄卡顶部双色氛围光；新增三个快捷示例 chips（点击填入提示词）；输入框聚焦光环。
- **任务详情**：头部渐变底 + 分隔线；状态 chip 改为彩色胶囊（进行中黄/完成绿/失败红）；"对话/结果/Git"改胶囊 tab；子任务卡片化可悬停。
- 按钮体系（渐变主按钮/hover 上浮）、气泡（用户描边卡/agent 内嵌卡）全面翻新。

## [0.7.1] - 2026-08-30

### 变更（可见性修复）

- **委派过程不再藏在折叠区**：派工轮次（含理由）、结果回灌、防环拒绝、自动重试、集成结果这些系统事件，从"🔧 工作过程"折叠详情提升为回合内的可见条带（蓝色左边线样式）——0.7.0 的 reason 留痕此前即使产生了也看不见，本版修复。
- **任务运行中自动展开工作过程**：进行中的任务，最后一回合的工具调用默认展开可见（结束后恢复折叠）——实时盯着 agent 干活不用手动点开。
- 队伍编辑对话框的"可驱使的队员"说明补充二层语义（领队→子领队→队员最多 3 层）。

## [0.7.0] - 2026-08-30

> **可见性说明**：本版默认界面没有任何变化——两项新能力都要特定条件才生效，属于委派协议与编排层的演进，不是新页面/新按钮。

### 新增

- **派工理由留痕**：派工标记支持可选的 reason 属性（`<delegate to="X" reason="为什么派它">`，属性顺序任意）。
  - **怎么看到**：给领队派一个真实任务，等它派工后看「对话」页事件流——"第 N 轮派发：X（这里会显示理由）"。理由由领队自述，协议要求带上但模型偶会省略，省略时显示与 0.6.0 无异。
- **二层委派**：队员本身也可以是领队——它执行任务时能继续向下派工（领队 → 子领队 → 队员，最多 3 层）。
  - **怎么开启**：「队伍」页编辑某名队员，勾选"可驱使的队员"→ 该队员即成为子领队；不配置则行为与 0.6.0 完全一致。
  - **怎么看到**：子领队任务详情会出现它自己的"子任务"面板和 ↩ 领队链接；孙子任务的改动经子领队集成分支一路合入顶层集成分支（Git 改动页可见）。
- **内部加固（无 UI，可靠性）**：防环闸（派发目标在祖先链上 → 拒绝并事件留痕）；全链共享 8 轮预算（`Task.roundsUsed` 记账，防多层各自 6 轮叠加失控）；子领队无自身改动时其集成分支不再被集成跳过；worktree 统一归位主仓库根（嵌套 worktree 不再污染父级 status）。
- `smoke:delegate` 新增场景 B：二层链路 + 恶意回派拒绝 + 递归集成断言。

## [0.6.0] - 2026-08-30

### 新增

- **多标签浏览**：详情视图顶部任务标签条——点击切换、× 关闭、状态点实时刷新、重试中显示 ⟳；同任务不重复开（上限 8 个）；删除任务自动关其标签；Ctrl+W 关当前标签、Ctrl(+Shift)+Tab 循环切换；工作区仍是"空标签"起始页（Ctrl+N 回去）。领队 + 多个子任务终于可以并排观察。

## [0.5.0] - 2026-08-30

### 新增

- **diff 语法高亮**：Git 改动页从纯文本升级为零依赖的 DiffView——按文件分组、+/- 行数徽标、hunk/增/删/上下文行级染色、二进制文件标记、超长 diff 渲染截断（3000 行）。
- **工具分类统计**：对话视图每回合的工作过程摘要显示分类计数（读取 / 命令 / 编辑 / 其他），一眼看出这轮 agent 在干嘛。
- **瞬态失败自动重试**：限流、超时、沙箱、进程崩溃类失败自动重跑，上限 2 次——第 1 次优先续会话（可 resume 的后端），第 2 次强制新会话；凭证/配额/配置类失败不自动重试。每次重试在事件流留痕（⟳ 自动重试 n/2 · 新会话/续会话），任务头与列表显示重试徽标；手动"重新运行"恒新会话并清零计数。
- 新增 `smoke:diff` / `smoke:retry` 冒烟脚本。

## [0.4.0] - 2026-08-30

### 变更（清债）

- **删除旧版双轨 squad 模式**：`src/main/squad.ts` 与 `mode:'squad'` 执行路径移除（0.3.0 起已无 UI 入口）；`Task.squad` 字段重命名为 `Task.integration {branch, note}`，启动时自动迁移存量数据；运行中的旧 squad 任务与重启后悬挂的 running 任务一律标记为失败并提示重跑（不再永久"执行中"）；设置项 `squadMaxWorkers` 更名 `workerConcurrency`（自动迁移）。侧栏/详情的委派徽标改为实时派生（⚡ 委派 已完成/总数）。
- 复制任务不再整页刷新；renderer 的 Agent 类型统一为 `api.ts` 的 `AgentInfo`；系统通知点击会先唤起并聚焦窗口再跳转任务。

### 新增

- **失败分类学**：原始错误自动归类为 11 个稳定 code（cli_missing / protocol_config / provider_auth / provider_quota / rate_limit / output_limit / context_overflow / timeout / sandbox / process_crash / unknown），失败横幅显示人话标题 + code 徽标 + 处置提示，错误原文折叠保留；`retryable` 标记为后续自动重试的依据。
- **用量汇总**：任务完成时把各回合 usage 事件（多态键名归一）累计到 `Task.usage`；详情页头部显示 tokens/成本 chip；新「用量」页按队员与平台聚合（KPI 卡 + 两张表）。
- 新增 `smoke:migration`（0.3.x→0.4 数据迁移）与 `smoke:failure`（分类规则 + 落库）冒烟脚本。

## [0.3.0] - 2026-08-30

### 新增

- **内置委派协议（无模式开关）**：领队 agent 在对话中自主决策派工——回复中的 `<delegate to="队员">子任务</delegate>` 标记被运行时截获，各队员在隔离 git worktree + 分支并行执行，结果回灌领队继续（可再派、可自己收尾），循环直至不再派发；子任务改动自动提交合入 `agentdeck/task-<id>` 集成分支，当前分支不动。任何支持续聊的后端都可当领队（dsh 一次性无头除外）。
- **队伍页升级为完整 agent 身份**：每名队员可配置角色定位（role）与系统提示词（人设/专长），勾选「可驱使的队员」（subordinates）即成为领队；任务绑定 agent 身份（agentId），执行时注入人设与（领队时）委派协议。预置五名队员自带角色设定，ZetCode 默认领队。
- **取消级联**：取消领队任务会级联取消运行中的子任务。
- 新增 `smoke:delegate` / `e2e:delegate` 脚本；新增 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)（模块地图、数据流、可靠性设计）与 [docs/API.md](docs/API.md)（IPC 桥、数据模型、后端适配器接口、委派协议）。

### 变更

- 新建任务移除「单任务 / ⚡ 多 agent 协同」开关：协同改由领队内置委派承担，存量 squad 任务仍可恢复查看（runner 保留旧模式恢复路径）；领队自己动手的改动保留在工作区，不再自动提交。
- 版本号升至 0.3.0。

## [0.2.0] - 2026-08-30

### 新增

- **常驻工作区**：主区空状态改为可直接输入的任务创建区——提示词（自适应高度）、工作目录、执行队员、单任务/协同切换、并行数，Enter 直接创建；替代原「新任务」弹窗（NewTaskDialog 移除）。Ctrl+N 与侧栏按钮聚焦工作区；草稿在切换任务/视图间保留（会话内存活）。
- **任务详情改为对话式视图**：用户输入与 agent 回复按回合分成聊天气泡；每回合的工具调用（读/写/执行命令等）与状态日志折叠在「🔧 工作过程」里；token 用量不再作为日志行，合并后显示在回复气泡右下角角标（tokens / in-out / 时长 / 费用）。

### 修复

- **执行日志看不到用户输入**：首条 prompt 与追问现在以 `user` 事件落盘并渲染为用户气泡；旧任务（无 user 事件）用 task.prompt 兜底显示。
- **agent 回复不及时开新气泡**：事件流按 `user` 事件分回合（旧数据按 `final` 切分），流式文本与最终回复归属各自气泡，不再跨回合拼接成一大段。
- **每回合出现两条 token 用量日志**：zcode 的 telemetry 与 session/event 两条终态路径都可能发 usage，已按回合去重合并（主进程防双发 + 渲染层合并兜底）。
- **输入框固定高度、内容多时要内部滚动**：追问框与工作区输入框均改为自适应高度（封顶）；**回车默认发送，Shift+Enter 换行**，中文输入法组词时的回车不会误发送（isComposing 判定）。
- **队伍页「检测各平台可用性」点击无反馈**：五个后端的探测由串行改为并行，单个完成后立即推送结果到界面；按钮点击即显示「检测中…」并禁用；单个探测带 20 秒兜底超时，异常不再静默吞掉。（设置页「检测可用性」按钮同样处理）
- **删除任务后界面不立即刷新**：主进程删除成功后广播 `task:deleted`，任务列表即时刷新、被删的选中项自动回到工作区；删除被拒绝（如任务运行中）时弹出原因。
- **删除协同（squad）任务遗留孤儿子任务**：删除父任务时级联删除其全部子任务；子任务仍在运行时拒绝删除并提示先取消。
- **dsh 路径设置需重启才生效**：后端原先在应用启动时固化设置快照，改为每次探测/执行时读取最新设置。
- **dsh 探测可能挂起至 15 秒超时**：回退用 electron.exe 充当 node 运行 `--version` 时补上 `ELECTRON_RUN_AS_NODE=1`，避免被当作 GUI 应用拉起。

### 变更

- 任务详情首个标签由「执行日志」改为「对话」；原 prompt 置顶块移除（由用户气泡替代）。
- 设置页「执行后端 · ZCode」卡片更名为「执行后端 · ZCode / DeepSeek Harness 路径」，并补充说明：执行后端 = 实际执行任务的 CLI 程序；claude / codex / opencode 从 PATH 自动发现，无需配置。

### 已知限制（demo 范围）

- **squad 协同的异构派工依赖领队模型自觉**：子任务默认全部由领队所属队员执行；仅当领队在规划 JSON 里为子任务输出 `"agent"` 字段（按队员名/平台名匹配）时才路由到其他队员。想提高异构概率，可在「队伍」页给队员写上明确的专长说明（note）。

## [0.1.0] - 2026-08-30

初始基线（对应初始提交 `7197420`）。

- Electron + React + TypeScript 桌面应用：本地任务看板，把任务派给本地 agent CLI 执行
- 任务模式：单任务、squad 多 agent 协同（领队拆解 → 并行执行（git worktree 隔离）→ 汇总 → 集成）
- 执行后端：zcode（GLM，app-server 协议）、claude（Claude Code）、codex、opencode、dsh（DeepSeek Harness）
- 任务队列与并发控制、实时事件流（文本/工具调用/用量）、权限确认、追问续聊、git 改动快照
- 数据持久化于系统 userData 目录（tasks.json + 每任务 events.jsonl）
