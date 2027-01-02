# 协作调度可见性与安全并行演进方案

> 文档日期：2026-12-21　｜　状态：**P-0 已提交（`15d809e`）；P-1 已并入本地 main（`a77585d`，含两处遗留修复，记录见 §5.4）；P-2 施工完成，切口见 §5.5，记录见 §5.6**
> 核查基线：`main @ 189800a`（v0.48.0）；定稿时 HEAD 为 `f36992a`，两者之间只改了 renderer 的 Agent 分组界面，本方案涉及的 runner、git、prompts、MCP 文件无差异。
> 执笔：Claude大小姐（领队）　｜　联合讨论：Astra大人（咨询 `cns_mxwvqo9w_29ea75`，R1–R3；R3 终审结论「有条件通过，可进入 P-0 施工」，所列条件已在本稿修订）
> 输入材料：《改动推荐（原文）》《AgentDeck 多智能体协作优化建议》（均为领队 Agent 使用视角，自述未审计平台内部实现）
> 证据口径：§2 标「已复核」的行号由领队在基线提交上逐条读过源码；标「Astra 核查」的由 Astra 只读核查给出、领队未逐条复核。全文未运行构建与冒烟，**并行收益与竞态结论均为设计推断，不是实测结果**。

---

## 1. 结论先行

两份建议的方向成立，但对平台现状有三处误判，直接改变了方案形状：

1. **「领队派单后必须结束回复」不是机制限制，是提示词约束。** 开发子单在领队回合内就已启动并发执行，回合结束本身就是汇合点。所以不需要 `executionMode: background`，也不需要 `agentdeck_wait_workers`。
2. **但并行也不是「放宽提示词」就行。** 平台缺的是并发期间的四样东西：基线一致性、受理所有权、跨 Run 恢复、集成门禁。不补齐就放宽，会把偶发的时序问题放大成数据一致性问题。
3. **「按需加载工具组」与 Prompt Cache 冲突。** `tools/list` 在会话内刻意保持逐字节静态，会话内动态增删工具走不通。

因此本轮不以「多 Agent 后台模式」为名，定位为 **协作调度可见性与安全并行演进**，主线三步：

| 用户真正想确认的事 | 对应主线 | 阶段 |
| --- | --- | --- |
| 领队有没有重新考虑分工？ | 调度可见 | P-0、P-1 |
| 受理过的工作会不会丢？ | 协作可恢复 | P-1、P-2 |
| 并行成果能否安全落回现场？ | 并行可控 | P-3、P-4 |

硬性次序：**受理恢复先于只读并行（B1），集成门禁先于写并行（B2）。**

---

## 2. 现状核查：建议 vs 源码事实

| # | 建议中的假设 | 源码事实 | 证据 | 口径 |
| --- | --- | --- | --- | --- |
| F1 | 平台没有调度状态提醒 | 状态锚点已存在，但只挂在回灌轮；用户普通续聊只拼接历史派单恢复提示、迟到调查结果、家族备注增量，**没有调度锚点** | `src/main/prompts/host.ts:487`；调用点 `src/main/runner.ts:1930`、`:3183`；续聊拼装 `src/main/runner.ts:5707`、`:5939` | 已复核 |
| F2 | 派单后领队空等，队员才开始 | MCP 开发派单当场异步启动建单，条件满足时子单可在领队回合内执行（大仓 `pending` 或排队中的单不保证已在跑）；只读调查是登记后回合末才执行，两者不同 | `src/main/runner.ts:2299-2318`；`src/main/execution/delegate-ledger.ts:92`、`:162`；调查登记 `src/main/mcp-delegation-server.ts:1510`、`src/main/execution/turn-coordinator.ts:98`（后两处 Astra 核查） | 已复核 |
| F3 | 需要平台新做工作区快照 | 子单基线已会回放领队未提交改动，但**采集时点在建树之后而非受理瞬间**；大仓建树超过 8 秒快答窗口即先回 `pending`，同批子单可能采到不同版本的领队工作区 | `src/main/execution/child-spawner.ts:531-588`；`src/main/git.ts:5182`、`:5377`；`src/main/execution/dispatch-ack.ts:10` | 已复核 |
| F4 | —（建议未提及） | 领队回合失败会取消尚未收编的已建子单，**MCP 结构化受理的单同样连坐**；建单中的单还受领队运行归属门禁约束 | `src/main/runner.ts:970`；`src/main/execution/delegate-ledger.ts:220`；`src/main/execution/child-spawner.ts:710` | 已复核 |
| F5 | —（建议未提及） | 派单去重键含 `expectedRunId`，跨 Run 重发同一请求不幂等；原单追问只认当前 Run 派出的子单；续聊时的历史未送达子单对账只回结果摘要（400 字截取），不恢复完整可审报告 | `src/main/execution/child-spawner.ts:337-339`；`src/main/runner.ts:2350`、`:5809`、`:5825` | 已复核 |
| F6 | 审核是集成的唯一入口 | 即时合入要求 `autoMergeToBase` 开启且 verdict 为 pass；但**收尾兜底会合入未标 fail 的 done 单**（仍须满足已送达、交付版本未变化等资格）。这是 Host Framing 明示的现行契约，不是缺陷 | `src/main/runner.ts:2681`；`src/main/delegate.ts:1532`、`:1640-1662`；`src/main/prompts/host.ts:97` | 已复核 |
| F7 | 可按需动态加载工具组 | `tools/list` 会话内逐字节稳定是**设计契约并有 smoke 覆盖**（每次仍按快照重新构造定义，并非缓存成不可变对象），用于保护 Prompt Cache；26 是工具名全集，实际可见数已按角色与能力开关静态裁剪 | `src/main/mcp-delegation-server.ts:8`、`:217`、`:474`、`:111-136`；`scripts/smoke-mcp-delegation.mjs:155`、`:292` | 已复核（裁剪条件 `:731/:811/:833` 与 smoke 行号为 Astra 核查） |
| F8 | 回合内可以挂起等待队员 | 回合内无回调唤醒、受空转与工具宽限预算约束；MCP 工具准则是「短平快同步返回，严禁阻塞等子任务」 | `docs/plan/mcp-delegation.md` §3.3（已删除，见 git 历史）；工作区记忆 `agentdeck-workspace-pitfalls` 第 4 条。注：`docs/plan/unified-monitor.md` §19.1 那起事故的归因是旧版 ZCode 硬上限，不能用来证明空转看门狗判停 | 已复核 |
| F9 | 家族备注可直接当批次契约 | 家族备注可变、按 Issue 家族传播、注入有 8000 字预算并会省略最早条目，文案自述「只读背景」；版本号属于整个家族快照，**单条备注没有独立 revision** | `src/shared/family.ts:165-190`；`src/main/prompts/host.ts:455-456` | 已复核 |
| F10 | 战绩可直接升级为能力画像 | 审核记录只有 pass/fail、评语、thinking、是否隔离工作树；同一子单再次审核时按最终裁决就地替换，不保留动作历史（初稿误述为「记成两条」，P-1 复核更正）。`analytics.ts` 的耗时是各任务累加，衡量资源消耗而非并行提速 | `src/shared/team-evolution.ts:21`；`src/main/team-evolution.ts:47`；写入点 `src/main/index.ts:1043`；`src/main/analytics.ts:21` | 已复核 |
| F11 | 工具回执与协议一致 | 派单回执 `nextStep` 写死「本批全部派完后请直接结束当前回复」；同一约束分布在提示词、工具说明与回执、回灌指导**三类文案**，实际字符串不止三处 | `src/main/mcp-delegation-server.ts:422`、`:1130`、`:1145`；`src/main/prompts/host.ts:276`、`:384`、`:521`；`src/main/prompts/delegation.ts:149` | 已复核 |
| F12 | `record_round` 可记录未派单原因 | `no_action` 的语义是「结果已齐」，只落 round/outcome/reason，与是否派单无结构化关联；角色、预算、参数类拒绝在 MCP 层直接返回，不进建单台账 | `src/main/mcp-delegation-server.ts:523`、`:1066-1072`（角色与预算）、`:1076`（参数缺失） | 已复核 |
| F13 | 审核通过即应用到领队工作区 | 直接应用按**整棵工作树与交付快照的一致性**判脏，不是按路径重叠：真实暂存区须无额外改动，工作区须与当前 HEAD 或同一交付身份的上次托管交付快照一致，存在非豁免的未跟踪文件也判脏。平台连续应用的未暂存交付可正常累积；领队或用户额外改动无关文件也会阻止直合 | `src/main/git.ts:7357`、`:7415`、`:7434`、`:7446-7454`、`:7507`；`scripts/smoke-auto-merge.mjs:495-508` | 已复核 |
| F14 | —（建议未提及） | 判脏后不总是降级到集成分支：子单带回放基线或领队本就在集成分支、且非冲突类 dirty 时，保留原子分支与基线并登记待重试；普通子单才尝试降级合入隔离集成分支 | `src/main/auto-merge.ts:450-457`、`:463` | 已复核 |

---

## 3. 设计原则与明确不做

### 3.1 原则

1. **系统记事实，领队补理由。** 平台不根据工具调用缺失猜测领队动机。
2. **提醒不是强制。** 单点小改由领队直接完成，同样是一次成功调度。派单率、并发数、队员利用率都不是成功指标。
3. **`pending` 不是写入许可。** 受理不等于基线已冻结。
4. **审核通过是业务判断，不是差异完整性的证明。** 差异不可验证时，pass 不能放行集成。
5. **不新增 MCP 工具。** 本轮所有能力都落在既有工具的可选参数与宿主行为上。
6. **会话内工具定义保持稳定。** 任何改动不得破坏 `tools/list` 的跨回合字节稳定。
7. **回退只影响新批次。** 关闭新功能只能阻止新批次启用，不能撤销已受理批次的恢复责任，也不能把既有 B2 批次降级成普通模式的宽松合入策略。

### 3.2 明确不做

| 不做 | 理由 |
| --- | --- |
| 阻塞式 `agentdeck_wait_workers` / `executionMode: background` | 回合结束即汇合；回合内阻塞正好踩 F8 |
| 「连续自主开发轮数」计数与惩罚 | 普通对话轮不等于单人开发轮，口径不可靠 |
| 零派单时回合末自动追问 | 多烧一回合，诱导派无意义调查单规避；代码已写完，追问挽不回并行机会 |
| 放宽 `ask_user` 与在途子单的互斥 | 会引入用户回答与子单完成两个独立唤醒源；保持一回合一个等待决议 |
| 任意 glob 的强制写权限 | glob 间重叠判定不可靠；v1 只做精确文件与目录前缀的预警 |
| `sparse` 与 `writeScope` 互推权限 | 物化范围不等于写入归属：队员可能要读整个框架，只许改一个文件 |
| 会话内动态工具集 | 与 Prompt Cache 冲突（F7） |
| 编制工具合并为 `op` 复用型工具 | clone/tune/retire/toggle 的参数、权限、副作用差异大，独立工具名本身是语义与权限边界；若旧名仍在 `tools/list`，迁移期工具数先增不减 |
| 综合能力评分、完整任务依赖 DAG | 样本与口径都未就绪；有实测收益后再议 |
| 普通模式全面强制显式 pass 才合入 | 会改变对用户明示的现行契约（F6） |

### 3.3 身份关系与生命周期

A、B、D、F 四项共用同一套身份，后文不再各自定义。

```text
requestSpanId        一次用户普通输入（平台可可靠识别的输入跨度，不宣称等于一项业务需求）
  └─ segmentId       当前阶段 / 接力阶段
      └─ batchId     领队同一回合内受理的派单组（宿主生成，不由领队命名）
          └─ dispatchId   一项逻辑交付（受理记录，先于子 Task 存在）
              └─ childTaskId + childRunId   一次执行尝试（自动重试、原单追问各算一次）
                  └─ 审核动作（时间、结论、评语、所针对的交付版本）
```

| 事件 | 身份处置 |
| --- | --- |
| 用户普通输入（含首条任务 prompt） | 新建 `requestSpanId`；首条创建路径也要盖戳，不能只改续聊入口 |
| 选项答案、自动重试、系统回灌、原单追问 | 继承当前跨度 |
| 自动接力、点击「接力下一阶段」 | 继承跨度，新建 `segmentId` |
| 接力后用户主动提出新的普通需求 | 新建跨度 |
| 迟到的子单结果 | **按原始身份归档**，不按到达时间归入新跨度 |
| 上一跨度被打断、取消或仍有未完成子单 | 标记 `superseded` / `cancelled` / `incomplete`，不计入已验收耗时样本 |

「下一条用户输入之前」是**归属边界**，不是验收完成时间。

受理记录的状态轴（复用现有 Task、事件日志、反馈注册表与运行归属门禁，不另造调度器）：

```text
执行轴   accepted → preparing → running → terminal
送达轴   deliveryState
审核轴   reviewState
集成轴   integrationState
归属     originRunId / ownerRunId（跨 Run 收编时唯一所有者）
```

两条实现约束：

- **`dispatchId` 是身份，不天然是幂等键。** 必须保留「稳定请求键 → `dispatchId`」映射，相同工具请求重试时取回既有受理记录，而不是每次新建身份。
- **稳定请求键必须有有效域。** 不能退化为 `to + prompt` 的全局持久去重，否则不同用户需求里有意重复的同一工作会被吞掉。键限定在原请求所属跨度、逻辑派单身份与恢复谱系内；显式新派单与旧请求重试必须可区分。P-2 的区分规则（§5.5.1）：同一所有权域内同键一律视为重试，跨域是新派；同域内不支持「显式再派一份一模一样的」，重做走原单追问或改写指令。
- **受理记录先于子单存在。** `pending` 返回时子 Task 可能尚未创建，记录先落领队 Task 的持久化派单账，建单完成后再关联 `childTaskId`。
- **批次没有显式开启入口。** 同一回合默认只有一个批次；需要新基线或新约定版本时，结束本回合，下一个委派回合自动起新批。不为此新增工具。
- **P-1 只建立身份与映射，不改运行语义。** 实际建单去重与跨 Run 所有权行为到 P-2 才切换。

---

## 4. 分项方案

### 4.A 调度提醒与决策可见（P0）

**问题。** 领队连续续聊后，上下文里最近的行为范式变成「用户提修改 → 我直接改」，滑向单人模式；用户事后分不清是「领队没调用」还是「平台丢了记录」。

**A1 续聊重评锚点（P-0）**

- 注入点：`prepareLateDeliveryAndOutbound`（`src/main/runner.ts:5939` 所在拼装函数），存活会话与恢复会话共用。用户原始事件与待发送队列正文仍原样记录，不含宿主追加文本。
- 仅对**来源为用户普通输入**的消息注入。`followUp` 现有入参（`relay`、`skipTriage` 等，`src/main/runner.ts:5665`）各有独立业务语义，不能拿来猜来源，须新增宿主内部的显式 `origin`，**未标来源默认不注入**。调用点与来源见 §5.1。自动失败重试走重新排队（`src/main/runner.ts:5459`）、统一回灌走 `sendTurn`（`:1961`），本就不经 `followUp`；真正容易漏的是 Goal 自动续轮。
- 按实际协议角色与能力判定，不按后端名列白名单，也不凭人设里的「队长」二字触发。MCP 与 Prompt 两种协议用同一条**中立文案**，不带工具名与 XML 示例。
- 文案为条件式，**不断言「本次为新增需求」**——平台只知道有人发了消息：

  ```text
  【领队调度】可写 4 / 只读 1 · 委派剩余 6 轮。若本次新增或改变交付物，请重新评估分工，不沿用上轮决定。
  ```

- 预算数字与实际受理闸共用同一事实源：抽出 runner 私有同步函数（祖先预算、本 Run 已用轮数、链路预算取小、深度上限、暂停建单，对应 `src/main/runner.ts:2172-2177`、`:2211`），由 MCP 上下文快照与 A1 共同调用。不复用旧锚点的 `maxRounds - currentDelegateRounds` 算法（`:1935`），否则锚点说有额度、派单却被拒。各种不可用情形的表现见 §5.1。
- 新增尾部文本须计入迟到调查附件的预留字符数（`reservedInjectCp`，`src/main/runner.ts:5936`），并保持发送前同步组包的零 await 约束。
- 走用户消息尾部，不进 system prompt，不破坏缓存。

**A2 宿主原则补丁（P-0）**

并入 `buildHostFraming` 领队段，只保留三条，不与用户自定义人设重复堆叠：

1. 交付物发生变化时重新判断并行价值。
2. 多个可独立验收的交付默认考虑分工；有共享文件时先指定负责人。
3. 明显可拆却自行处理时简述业务原因；单点小改不要求说明。

落点：`src/main/prompts/host.ts:258`（`boundaryLines` 之后、MCP 分支之前，两种协议共用）；`buildFallbackMcpBrief` 的「分工红线」（`:190`）与 Prompt 协议的「何时派单」段（`src/main/prompts/delegation.ts:144`）同步精炼，避免旧规则冲淡新原则。

同时加入**「接口先行」工作流**（不依赖任何新机制）：领队先完成最小公共接口与验收设计 → 再派发独立实现（基线回放让队员看到接口）→ **派发后按现行协议结束回复，汇合后执行验收**。派发后继续做只读工作属于 B1，留到 P-2，P-0 不提前放宽。无工作区或只读工作区下，不把「先完成公共接口」写成要求领队改文件的无条件命令。

已知限制（F13、F14）：领队先写了未提交的公共接口，子单回放后交付，审核通过时**不保证直接应用到领队工作区**，可能保留原子分支待重试。

**A3 调度事实条（P-1）**

- 事实在**工具受理入口**采集，含 MCP 层受理前拒绝（F12），不能只查建单台账。
- 理由走 `agentdeck_record_round` 新增的可选字段 `dispatchDecision` / `dispatchReason`，与原 `outcome` 独立；不填完全合法。
- **按 `requestSpanId` 聚合**，不按每个后端回合出一条。审核回灌、失败补救轮、总结轮都不产生新的「未派单」记录。
- 当前批次、历史批次、查询失败三态分开展示：

| 事实 | 时间线文案 |
| --- | --- |
| 无开发派单，无调度说明 | 本次未发起开发派单 · 未记录原因 |
| 无开发派单，有说明 | 自行处理 · 只改一个冷却参数 |
| 只有只读调查 | 只读调查 1 单 · 未派开发单 |
| 受理前被拒 | 派单未受理 · 额度不足 |
| 受理后建树失败 | 已受理，建单失败 · 查看原因 |
| 有成功有失败 | 已建单 3 · 建单失败 1 |
| 本次无单，历史有单 | 本次未派 · 查看历史交付 |
| 数据不可用 | 调度记录暂不可查 |

- 只展示简短业务原因，不展示领队内部推理。
- 时间线 UI 属视觉改动，派给队员前须按项目规则先出单文件 HTML 原型。

**验收。** 四个技能 → 单参数调整 → 三个技能：最后一轮收到重评锚点；中间小改可以出现条件式提醒，但不出现强制派单、重复催促或额外追问；当前批次为空时仍能找到上一批报告；查询失败与无记录显示不同。

---

### 4.B 领队与队员并行（P0 价值，分两步）

**定位。** 不新增工具与模式；分「只读协作协议」（B1）与「范围化并行写入」（B2）。

**B1 只读协作协议（P-2）**

- 协议由「派完结束回复」改为：派完后可继续做**不产生写入**的自有工作（核对旧实现与生命周期、分析互斥与回归条件、准备集成验收清单、预读历史约束），做完结束回复即汇合；不轮询、不为等结果而空转。
- 命名为「只读协作**协议**」：后端没有动态写权限收缩，这是行为约束，不宣称强制只读隔离。
- **首轮灰度限定 MCP `agentdeck_dispatch_worker`。** 切片 1 只保障结构化 MCP 派单；Prompt 协议提前建单、原单追问、调查、借调、会议保持现行时序，分别完成兼容验证后再放开。
- **三类文案必须同步改**（F11）：提示词、工具说明与回执 `nextStep`、回灌指导。否则模型刚读到「可以继续」，下一次工具调用就收到「请直接结束回复」。
- 价值评估：中等，取决于任务结构。若领队当下最重要的工作恰是写公共接口，B1 解决不了，用 A2 的「接口先行」工作流。
- 已知代价：失败子单不会抢占领队当前回合，**长回合会拉长失败发现延迟**——列为 B1 负向指标。

**B1 前置：受理所有权切片 1（P-2，发布阻塞项）**

回合拉长等于连坐取消（F4）的爆炸半径变大，所以必须先做：

1. `dispatchId` 在 `pending` 回执前生成并落领队侧受理记录；稳定请求键映射到 `dispatchId`，去重不再绑定 runId。
2. 领队退出按原因分别处置：

   | 领队退出原因 | 处置 |
   | --- | --- |
   | 后端故障、回合异常、看门狗超时 | 保留已确认受理的 MCP 单，进入待恢复 |
   | 用户明确停止整个任务 | 尊重停止意图，按明确的级联取消策略 |
   | 立即发送新追问、切换执行、接力 | **冻结旧批次**，禁止旧 Run 继续自动审核与集成 |
   | Prompt 协议半截输出形成的推测性派单 | 保留现有撤销语义 |

3. 同任务自动重试或续跑的新 Run 通过 owner 转移收编：在途的照常等；已完成未送达的**整篇**重注册进审核窗口（不是 400 字摘要）。
4. `canFollowUp` 恢复须重新经过后端续聊能力、会话存活、工作树资格检查，不因 owner 转移而强制为 true。
5. **只自动收编尚未审核、尚未进入集成的交付。** 审核或应用状态无法确认的，保留现场并提示人工核对；完整重启对账留给切片 2。

只在 `abandonEarlySpawns` 里加 MCP 过滤条件**不算修复**：建单中的单仍会因归属门禁被撤销，已完成的单也不会自动恢复审核与集成资格。

**B2 范围化并行写入（P-4，灰度）**

六项前提，缺一即回退 B1：

1. **基线冻结**（见下）。
2. **真实隔离**：只对确认已建隔离 worktree 的可写任务开放；共享只读调查不视为稳定快照。
3. **写入归属**：领队与相关队员都声明 `writeScope`；范围未知或明确重叠时不启用。
4. **统一集成门禁**覆盖所有自动集成入口（§4.C）。
5. **审核态与集成态分别持久化**（切片 2）：重启发生在「审核通过、应用之前」或「应用完成、记录之前」都能对账，不重复应用。
6. **公共接口依赖明确**：队员要么读已冻结的接口实现，要么按冻结约定编码并在集成后统一编译；不期待隔离工作树实时同步。

**基线受理即冻结（P-3）**

把 `replayLeaderBaseline` 拆为 capture 与 apply 两段：受理时采集领队增量为快照提交对象（私有 index，不动领队工作区），建树完成后回放该对象。约束：

- **冻结父提交**：capture 时记录 `sourceHeadSha`，建树时确保子基线与之完全一致（含零增量场景）；apply 时不得重新解析已移动的分支 HEAD。现行实现以 `childBaseSha` 为父（`src/main/git.ts:5377`）。
- **保留差异清单**：稀疏并集依赖 `changedPaths`（`src/main/git.ts:5462`），快照需携带或可从 Git 对象重建；并集仍按各子单实际 sparse 配置分别计算。
- **保留子侧安全门禁**：池化复用不改变出生身份核验、分支 CAS、回滚与 H1/H2 保留现场语义（`src/main/git.ts:5451`、`:5507`、`:5559`，Astra 核查）。
- **快照生命周期**：`commit-tree` 产物当前无独立持久引用；跨重启复用需托管引用或等价可达性保障，批次结束后按归属清理。
- **独立受理总预算**：不沿用单条 git 命令的 15 秒超时，也不沿用 8 秒快答窗口。超预算则明确拒绝本次并行写入资格，**不得返回一个未冻结却允许写入的 `pending`**。普通模式保留现有快答路径。
- **同批复用首单成功冻结的快照**，不凭路径、mtime、文件大小组成的指纹证明内容一致；需要更新基线时显式开新批次。

归 P-3 而非 P-2：B1 没有领队并发写入的需要，不值得把大仓受理延迟风险提前带入。

**领队自有增量与交付快照的共存（P-3 设计验证项）**

已核实（F13、F14）：主工作区直接应用要求真实暂存区无额外改动、工作区与当前 HEAD 或同一交付身份的上次托管交付快照一致，不仅检查路径是否重叠。平台连续应用的未暂存交付可正常累积；领队或用户额外修改无关文件也可能阻止直合；存在回放基线时还可能保留原子分支待重试。

这直接限制 B2 的体感收益：即使领队与队员的 `writeScope` 完全不重合，领队自己新增一个普通文件，也可能让后续 pass 无法直合。P-3 不要求重写合入引擎，先实测四组：

1. 领队先写公共接口，队员基线回放后交付。
2. 队员冻结基线后，领队修改不相交文件。
3. 同批两单连续审核，中间领队有额外修改。
4. 领队声明范围内混入用户自己编辑的内容。

**不以 `writeScope` 替代写入来源证明。** 文件归属声明不能证明实际写入者；无法证明时继续安全降级，降级率计入 B2 收益评价。

**验收。** 队员在领队工作期间完成，领队不被打断、汇合时结果只出现一次；一单先失败其余继续，恢复后只处理失败单、不重复建单；运行中断后按批次恢复已受理、待审、已合入、失败状态。

---

### 4.C 写入范围预警与统一集成门禁（P1）

**C v1 范围预警（P-2）**

- `agentdeck_dispatch_worker` 增可选 `writeScope: string[]`，**只支持精确文件与目录前缀**。
- 路径归一：仓库相对路径、Windows 分隔符、大小写策略、目录边界、路径穿越、重命名的新旧路径。
- **异步建树前同步登记范围预约**，否则两个并发请求都会看到「暂无冲突」。
- 领队自己的范围通过同一工具的可选 `leaderWriteScope` 声明：首次声明绑定批次，同批后续声明必须一致。P-2 缺失只预警，P-4 缺失则不启用 B2。
- 重叠检测对象：在途兄弟单与领队声明范围。命中只在工具回执里预警，不拒单。
- 回灌时列「越界文件」：按子单实际 `baseSha → reviewedHead` 实算，不用领队当前 HEAD，也不解析回灌里被截断的 diff 摘要。
- 界面与文案一律称「范围预警」，不承诺强制隔离。
- 不做 `readOnlyScope`、`conflictPolicy` 参数。

**C v2 统一集成资格判定（P-3）**

抽出唯一判定函数，**即时合入、收尾兜底、集成分支聚合、后续重试四个入口共用**，重试时重新校验。结果三态、策略分档，**判定优先级 `blocked > needs_confirmation > allow`**：显式 fail、版本变化、盘点失败先于任何 `allow`；B2 与越界条件叠加时须同时满足两项确认。

| 场景 | 资格 |
| --- | --- |
| 普通模式、符合现行条件（含未审 done 的收尾兜底） | `allow`，保持兼容 |
| 声明了范围且实际越界 | `needs_confirmation`，展示越界清单后明确确认 |
| B2 批次、差异可验证、范围正常 | `needs_confirmation`，必须显式 pass |
| 应盘点但盘点失败、交付版本变化、基线不可信 | `blocked`，重新盘点或人工处理 |
| 显式 fail | `blocked`，维持废弃语义 |

- 越界确认绑定 `childRunId + reviewedHead + scopeVersion`；普通 pass 在未展示风险时不被解释为已接受越界。
- 审核通过后交付版本变化，旧审核与旧范围确认不得授权新差异合入。
- 时间线分别显示「交付结论」与「集成结果」，如「通过，待解决冲突」。

**验收。** 两单声明同一公共文件时回执即预警；实际越界或与用户未提交修改冲突时不覆盖现场；领队未审、越界或盘点失败时，任何自动集成路径都不能绕过 B2 门禁。

---

### 4.D 批次共享约定：引用即冻结（P1，P-3）

**问题。** 公共接口约定要重复贴进每份派单 Prompt；家族备注可变、会被预算省略、自述「只读背景」，不宜直接承担交付依据（F9）。

**方案。** 不新增工具，不引入显式契约编辑流：

- 家族备注增 `kind: "contract"`，仍用 `family_note_add` / `family_note_update` 维护。contract 类**不走**普通备注的背景自动注入与预算省略，默认不随接力。
- **备注增加自身 `revision`**。现行 version 属于整个家族快照，否则另一条备注更新就会把所有约定误标为旧版。
- `agentdeck_dispatch_worker` 增可选 `contracts: noteId[]`。**冻结发生在受理时**，与受理记录一起持久化 `noteId + revision + contentHash + 全文`，不等异步建树完成才读取；源备注删除后既有交付依据仍可读。
- 全文整段注入子单提示词为「本单交付依据」，**不截断，超限拒单**。
- 回灌报告头显示「依据约定 `<noteId>@rN`」；依据版本落后于当前版本时标「依据旧版 rN，当前 rM」，由领队决定兼容、返工或另开任务。
- 在跑子单不被静默替换依据；原单追问默认沿用原版本，显式 `upgradeContracts: true` 才切换。
- **同批版本变化必须显式**：同一 `batchId` 内再次引用同一约定而版本已变，默认复用该批首次冻结版本，或明确拆新批次，避免同批静默出现两个接口版本。

**验收。** 约定从 r1 更新到 r2，仍按 r1 工作的子单可识别，不被误标为已适配 r2；每份报告可追溯到具体版本；批次结束后不再默认注入。

---

### 4.E 工具认知负担（P1，P-0 起）

1. **先量化。** 按真实角色、能力开关、不同规模队员名单采样，统计 `tools/list` 的序列化体积、schema 体积、描述体积；有可靠计量再附 token 估算。
2. **压缩描述。** 每个工具保留三要素：何时用、是否必须等待、失败能否重试。首批对象是 `borrow_worker`、`convene_council`（`src/main/mcp-delegation-server.ts:814`、`:836`）。体积预算与稳定性断言并入 `smoke:mcp-delegation`（该脚本已有真实 MCP Server 与角色快照装配，且已覆盖部分稳定性场景），`smoke:prompts` 只管 Host Framing 与协议文本。
   计量四项，统一 UTF-8 字节：`toolsCount`、`toolsJsonBytes`、`inputSchemasJsonBytes`、`topLevelDescriptionBytes`。按实际 `tools` 数组的 JSON 序列化计算，不计 JSON-RPC 包装，不把 schema 内的参数描述重复相加。
   压缩不得丢语义：`borrow_worker` 保留编外借调、首次人工审批、Issue 内含接力复用、默认只读、edit 隔离与权限升级、受理后结束回复；`convene_council` 保留自身分身、继承后端模型、全部只读、与借调区分、上下文自包含、同回合不派单、结束回复等纪要。
3. **用好既有静态裁剪。** 区分「查询战绩」与「修改编制」权限：关闭编制管理不应隐藏 `worker_reviews`。
4. **统一工具回执**，优先级高于合并工具（见 B1 三类文案同步）；属 P-2，P-0 不动。

工具合并本轮不做（§3.2）。日后若做，`family_note_add/update/delete` 是同一资源的简单操作，具备合并潜力；编制类不合并。

---

### 4.F 选人依据与度量（P2，字段采集 P-1 起）

**采集。** 按 §3.3 三组身份记录，不直接按审核记录统计绩效：

- **逻辑交付** `dispatchId`：首次通过率、最终通过率、交付总耗时。
- **执行尝试** `childTaskId + childRunId`：自动重试、原单追问、模型与用量。
- **审核动作**：时间、结论、评语、所针对的交付版本。

第一版统计「追问次数」，**不命名为返工次数**——追问也可能是补充验收、复核或需求变化。任务类型由领队派单时可选标注，不做自动分类。

**展示。** `worker_reviews` 按任务类型与后端配置展示样本量、首次通过率、追问次数、交付耗时中位数；只读调查单独统计；样本不足时展示原始记录，不出综合分。**P-1 只采集；新汇总展示待样本积累后另行发布，不属于 P-1 交付。**

---

## 5. 分阶段路线

| 阶段 | 版本 | 内容 | 专项验证门（通用三关之外） | 回退 |
| --- | --- | --- | --- | --- |
| P-0 | PATCH | A1 续聊重评锚点；A2 宿主原则与「接口先行」；E 体积基线、描述压缩、稳定性断言 | `smoke:prompts`、`smoke:mcp-delegation`、`smoke`、`smoke:lifecycle`、`smoke:delegate-followup`、`smoke:pending-followup`、`smoke:session-mcp`、`smoke:mcp-ask-user`、`smoke:borrow`、`smoke:inner-council`；来源透传涉及 sidecar 与 Goal，补 `smoke:sidecar`、`smoke:goal` | 会话启动时确定的宿主内部灰度开关；不在同一 MCP 会话中途切换工具描述 |
| P-1 | MINOR | §3.3 身份字段与受理记录、稳定请求键映射（只建身份，不改运行语义）；A3 调度事实条；F 最小字段采集 | `smoke`、`smoke:lifecycle`、`smoke:delegate`、`smoke:mcp-delegation`、`smoke:sidecar`、`smoke:retry`、`smoke:team-evolution`、`smoke:runtime-analytics`、`smoke:family-relay`、`npm run check:design -- --check-baseline` | 事实条可隐藏；身份字段只增不改 |
| P-2 | MINOR | 受理所有权切片 1（含被取代冻结、不确定集成隔离），此时才切换建单去重与跨 Run 所有权行为；B1 只读协作协议灰度（限 MCP 派单）；C v1 范围预警 | 上列 + `smoke:worktrees`、`smoke:continue`、`smoke:delegate-reject`、`smoke:delegate-followup`、`smoke:delegate-mutation`、`smoke:dispatch-ack`、`smoke:queue-recovery`、`smoke:monitor-invariants` | B1 文案回退为「派完结束回复」；切片 1 不回退 |
| P-3 | MINOR | D 引用即冻结；基线受理即冻结；C v2 统一三态集成门禁；切片 2；领队增量与交付快照共存的四组实测 | 上列 + `smoke:git-snapshot`、`smoke:family-relay`，以及新增的基线冻结、双重启点对账专项 | 新批次停用冻结与门禁分档；既有批次按原策略收尾 |
| P-4 | MINOR / 灰度 | B2 范围化并行写入，按批次资格开放 | `smoke:all` + 本方案新增并行专项 | 独立开关；关闭后新批次回 B1 |
| 后续 | 不承诺 | 工具合并、选人画像、任务依赖 DAG | — | — |

通用三关：`npm run typecheck`、`npm run build`、`npm run smoke:stage6`（已含 `smoke:prompts`、`smoke:run-ownership`）；`smoke:worktrees` 已含 `smoke:auto-merge` 与稀疏、池化、归属专项，表内列的是覆盖要求，不必机械重复执行。跨进程 import 边界有变化时补 `npm run check:architecture`。新增的 smoke 直连导出按铁律登记 `docs/graph/INVENTORY.md` 附录 A。全部阶段只走热更，不触及 `bootstrap.ts` / `hot/resolve.ts` / `hot/trust.ts`，无需换壳。

版本与发版：施工单不改 `package.json` 版本、不执行发版。本机不发包，改动记入 `CHANGELOG.md` 的 Unreleased，版本号由发版机器按 PATCH / MINOR 规则打。

C v1 与 D 草稿可提前开发，但完整约定系统不是 B1 的发布阻塞项。

### 5.1 P-0 施工切口

**定位：P-0 是调度认知增强与工具文案减负，不是协作时序变更。**

**冻结不动**（留到 P-2）：`src/main/prompts/host.ts:276`、`:384`、`:521`；`src/main/prompts/delegation.ts:149`；`src/main/mcp-delegation-server.ts:422`、`:1130`、`:1145`。同时不改 `ask_user` 互斥、等待原语、失败撤单、基线回放、合入策略、工具 schema 与权限白名单。

**拆两张单，写入范围互不重叠，可并行：**

| 施工单 | 独占修改范围 |
| --- | --- |
| 单 1：A1 + A2 | `src/main/runner.ts`、`src/main/prompts/host.ts`、`src/main/prompts/delegation.ts`；来源适配点 `src/main/ipc/tasks.ts`、`src/main/index.ts`、`src/main/sidecar-runtime.ts`、`src/main/sidecar-server.ts`、`src/main/agent-sessions.ts`；`scripts/smoke-prompts.mjs`、`scripts/smoke-runner.mjs`、`scripts/smoke-pending-followup.mjs` 等来源相关测试 |
| 单 2：E | `src/main/mcp-delegation-server.ts`（只改借调、会议等指定 description）；`scripts/smoke-mcp-delegation.mjs` |
| 领队收口 | 本方案修订、`docs/PROMPTS.md`、必要的 `docs/graph/INVENTORY.md`、`CHANGELOG.md`、跨单集成验证 |

单 1 要跑 `smoke:mcp-delegation` 但不改其脚本；单 2 要跑 `smoke:prompts` 但不改其脚本。发现对方脚本需要新增断言时写进交付报告，由领队转交。

**`followUp` 调用点与来源**（Astra 核查，施工时逐一确认；`origin` 为宿主内部元数据，由服务端确定，不接受外部参数覆盖，不改 renderer / preload 公共 API）：

| 调用点 | 来源 | 注入 |
| --- | --- | --- |
| `src/main/ipc/tasks.ts:162` | 普通用户续聊 | 是 |
| `src/main/sidecar-server.ts:260` | sidecar 用户续聊 | 是 |
| `src/main/runner.ts:6471` | 入队时任务已完成，立即转续聊 | 是 |
| `src/main/runner.ts:6632` | 用户立即发送 | 是 |
| `src/main/runner.ts:6690` | 用户队列完成后自动发送 | 是 |
| `src/main/runner.ts:7154` | 选项回答 | 否 |
| `src/main/runner.ts:2509` | 领队追问原子单 | 否 |
| `src/main/index.ts:667` | 脑内会议续轮 | 否 |
| `src/main/index.ts:725` | 1v1 咨询续聊 | 否 |
| `src/main/index.ts:1107` | Goal 自动续轮 | 否 |
| `src/main/sidecar-runtime.ts:137` | sidecar Goal 自动续轮 | 否 |
| `src/main/agent-sessions.ts:340` | 办公室会话 | 否 |

显式接力（`relay === true`）是高优先级排除项。发送方式与来源分离，立即发送和排队发送都算用户普通输入。

**A1 各情形的表现：**

| 情况 | 行为 |
| --- | --- |
| 办公室、咨询、会议、调查、非领队 | 不注入 |
| 非用户来源、显式接力 | 不注入 |
| 没有队员 | 不注入 |
| 有队员但全部因防环等资格限制不可派 | 提示「当前无符合派单资格的队员」，不催促 |
| 已暂停建单 | 提示「本轮已进入委派收尾，不再受理新派单」 |
| 达到最大深度 | 提示「已达委派层级上限」 |
| 预算耗尽 | 提示「本链委派额度已用完」 |
| 只有只读成员 | 如实显示可写 0 / 只读 N，不引导派开发单 |
| 正常 | 注入条件式重评锚点 |

名单取已解析的 `host.subs`（保留临时借调成员），计数时排除防环禁止的祖先与自身。

**必须保留的既有 smoke 断言**（不删除、不弱化，在其上新增）：`scripts/smoke-prompts.mjs:56`、`:72`、`:75`、`:80`、`:88`、`:102`、`:113`、`:119`；`scripts/smoke-delegate-followup.mjs:252`；`scripts/smoke-mcp-delegation.mjs:540`。其中 `:102` 锁定「何时派单」「多模块/多文件」「优先调用」「并行派发」「身份设定」等关键词，`:540` 锁定「分工红线」。

**必须新增的验收断言：**

单 1 · A1 来源与拼装

1. 普通用户续聊，领队有队员时，发给存活会话的内容包含且仅包含一个重评锚点。
2. 同样条件下，resume 重建发送的 prompt 也包含且仅包含一个锚点。
3. 存活发送断线回落 resume，不重复拼接锚点、不重复写原始用户事件。
4. 时间线用户原文、待发送队列正文不含宿主追加的调度文本。
5. 普通立即发送、队列自动发送、入队即转续聊三条路径均正确注入。
6. 选项回答、Goal 自动续轮、原单追问、咨询、会议、显式接力确认均不注入。
7. 队员、单兵、办公室、咨询、会议、调查及无队员场景不注入。
8. 预算正常、祖先占用、深度触顶、预算耗尽、派单暂停分别验证，与 MCP 实际返回的剩余轮数和可用状态一致。
9. 直属可写、共享只读、Issue 临时队员的计数正确，祖先及自身不被误算为可派。
10. Prompt 与 MCP 两种协议出现同一中立锚点，不引入对方协议的工具名或 XML 标签。
11. 存在历史恢复提示、迟到调查、家族备注增量时三者完整保留；锚点计入附加内容预算；发送失败不提前确认旧回执。
12. 自动失败重试不产生额外提醒；既有自动回灌锚点不重复。

单 1 · A2 协议与角色

13. 领队 Host Framing 包含重判分工、独立交付、公共负责人、合理自行处理四项语义。
14. 原生 MCP、兜底 MCP、Prompt 协议下上述规则均可达；无资格角色不出现领队重评要求。
15. 无工作区和只读工作区不要求领队修改公共接口。
16. 明确保留现行派完结束回复约束；接口先行文案不宣称 P-0 已允许派后继续工作。
17. 用户人设、工作区规则、既有派单语法、审核及拒单指导不被覆盖，旧断言全部保留。

单 2 · E 体积与稳定性

18. 覆盖领队基础能力、领队全能力、不同规模名册、队员、单兵、办公室、咨询与会议等代表性画像，输出工具数与三类字节指标。
19. 先记录压缩前基线，再证明借调、会议描述与对应全能力画像实际缩小；设明确上限，不允许每次自动更新预算。
20. 有无借调、会议、调查、编制能力时，工具暴露条件和 inputSchema 不因描述压缩而变化。
21. 同会话重复 `tools/list`、审核窗口变化、委派预算变化、动态成员加入、回灌轮切换后，工具数组序列化结果一致。
22. 借调审批、只读与 edit 边界、Issue 临时资格、会议分身继承、自包含要求、同回合互斥、受理后等待语义均有针对性断言。
23. `smoke:borrow`、`smoke:inner-council`、`smoke:mcp-delegation`、`smoke:prompts` 已锁定的行为不退化。

**领队审核三问**：来源是不是显式可信；预算是不是同一事实源；派后时序是不是完全没变。

### 5.2 P-0 施工记录（2026-12-21）

施工：N基米（借调，edit）两张单；审核与收口：领队。两单均审核通过并应用到主工作区，未提交。

**落地位置**

| 项 | 实现 |
| --- | --- |
| A1 来源 | `TaskRunner.followUp` 的 `opts.origin?: 'user'`；五个用户入口由服务端写死，IPC 与 sidecar 经 `parseFollowUpOptions` 白名单拒收外部 `origin` |
| A1 预算 | runner 私有 `resolveDelegationBudget`，由 MCP 上下文快照、原单追问闸、锚点三处共用 |
| A1 文案 | `src/main/prompts/host.ts` 的 `buildFollowUpDispatchAnchor`（纯函数） |
| A1 回退 | 环境变量 `AGENTDECK_FOLLOWUP_DISPATCH_ANCHOR`（`0` / `false` / `off` 关闭） |
| A2 | `buildHostFraming` 的 `【领队分工原则】`；`buildFallbackMcpBrief` 分工红线与 `buildDelegationBlock` 何时派单同步收敛 |
| E | `borrow_worker` 描述 694 → 489 字节，`convene_council` 454 → 371 字节；10 类画像计量与硬预算落在 `scripts/smoke-mcp-delegation.mjs` 第 7–10 节 |

**与本方案的偏差**

1. sidecar `tasks.followup` 由原样透传 `options` 改为严格白名单校验，未知字段被拒。比「剥离或覆盖」更严，外部 sidecar 客户端若传额外字段会受影响。
2. 回退开关在每次组包时读取环境变量，不是「会话启动时确定」。锚点位于用户消息尾部，不影响 system prompt 与 `tools/list` 缓存。
3. 「只有只读成员」情形在如实计数之外多一句「当前仅有只读成员，仅适用于只读核查与审查」。
4. 界面的预置续聊（如「检查剩余阶段」）走普通用户入口，同样带锚点；显式接力不带。
5. 预算上限按画像写死且余量不超过 5%，今后新增工具或加长描述需要有意识地上调常量。

**施工中验证了 F13**：主工作区只有本方案文档这一个未跟踪文件，审核通过后的直接应用即被整树判脏拦下、保留子分支待重试；把文档临时移出后重审才应用成功。P-3 的「领队自有增量与交付快照共存」实测应把这一情形列入。

**遗留**

- `agentdeck_consult_captain` 的描述与 `to` 参数直接取实时 `consultPeers`，不像队员名册那样冻结初始名单；同会话内借调并加为顾问后，`tools/list` 可能变化。N基米 核查时发现，领队读源码确认写法如此（`src/main/mcp-delegation-server.ts:536-547` 对照 `:410` 的 `initialSubordinates`），运行时是否真的变化未实测，本阶段未改。建议并入 P-1 或单独修复。
- `smoke:borrow` 场景 7 在隔离 worktree 内两次触 25 秒超时，在主工作区通过（46 秒跑完全部场景）；属测试时限对慢环境偏紧，与本次改动无关。
- 其他可压缩的顶层描述候选：`memory_upsert`（340 字节）、`consult_captain`（302）、`followup_worker`（291）、`investigate`（273）、`read_report`（231）。`dispatch_worker` 的名册描述在 20 人时单独推高约 1.5 KB。

### 5.3 P-1 施工切口

> 核对基线：`main @ 15d809e`。行号由领队在该提交上读过源码；标「Astra 核查」的由 Astra 只读复核给出（咨询 `cns_mxx06zfx_e5f3af`，R4，结论「改后可派单」，所列八项必改已并入本节）。标「待施工确认」的由队员施工时核对。

**定位：P-1 是一套准确记录既有系统行为的旁路事实账。** 只建立身份与映射、采集事实，不改运行语义。不能为了让新账看起来完整，反过来调整旧系统的去重、所有权、回灌和最终裁决行为。

**五条红线**（原样写进每张单的约束与审核清单）

| # | 红线 | 最容易误改之处 |
| --- | --- | --- |
| 1 | 旧去重与互斥不动：`requestKey`、`shadowOf`、`batchId` 不参与是否建单、是否复用、是否收编的任何判定 | `src/main/execution/child-spawner.ts:247`、`:337`；`delegate-ledger.ts:92` |
| 2 | 所有权与 holding 不动：claim、expected、`delegateSourceRunId`、翻面、让位、入队、撤销、回收现场的条件和次序不变 | `child-spawner.ts:361`、`:721`、`:771`；`src/main/runner.ts:2425` |
| 3 | 拒单与快答不动：采集不消费、不确认现有拒单；Promise 共享、`pending` 快答、回合末等待、失败回灌不变；不新增 `await` | `runner.ts:2380`、`:2388`、`:2408`；`delegate-ledger.ts:283` |
| 4 | 旁路落账：写失败不得导致认领、建单、审核、合入失败；纯账更新不得调用带生命周期副作用的推送链路（`runner.ts:683` 的 `pushTask` 会更新权限版本、唤醒接力调度、结算借调、触发 `onTaskChanged`） | `src/main/store.ts:819`；`runner.ts:683` |
| 5 | 工具与战绩输出不动：除本节批准的新可选 schema 与顾问冻结修复外，工具集合、运行时权限、原回执、最终裁决统计口径不变 | `src/main/mcp-delegation-server.ts:536`；`src/main/team-evolution.ts:117`、`:274` |

「不新增 `await`」不等于可以随意增加同步 I/O：TaskStore 每次事务都重写整份索引，新增写入只发生在受理、结算、跨度开闭、执行尝试、调度说明这几类离散事件上，不得挂在流式事件、`tools/list` 或状态读取上。

**其余冻结项**：「派完结束回复」类文案（清单同 §5.1）、`ask_user` 互斥、等待原语、失败撤单、基线回放、合入策略；Prompt 文本协议的 `<delegate>` / `<round>` 语法不加新属性。

#### 5.3.1 身份字段与持久化结构

新增共享契约模块 `src/shared/dispatch-identity.ts`：类型、派单账的纯归约函数、聚合纯函数。renderer 与 main 共用，smoke 直连。

| 身份 | 生成与继承 | 落点 |
| --- | --- | --- |
| `requestSpanId` | 用户普通输入时新建（`rsp_` 前缀）；其余继承 | `Task.requestSpanId`（当前跨度指针）；`user` 事件 `data.requestSpan = { id, opened?, leaderCapable? }`；派单账的跨度记录 |
| `segmentId` | 确定性派生：`seg_<本阶段顶层 Task id>`；子单继承父单；接力后继是新 Task，自然得到新值 | `Task.segmentId` |
| `batchId` | 领队一个逻辑回合内首次受理时惰性生成（`bat_` 前缀），**下一个逻辑回合真正开启时**才轮换 | 写入每条受理记录 |
| `dispatchId` | 建单护栏与落盘查重都通过、预留队员序号之前生成（`dsp_` 前缀） | 领队 `Task.dispatchLedger.records[]`；子单 `Task.dispatchId` 回指 |
| `childRunId` | 子单每次认领运行时的 `runId` | 受理记录的 `attempts` |

`batchId` 不以 `takeEarlySpawns` 为界：`src/main/delegate.ts:2968-3012` 先收编本回合提前建出的单、再补建其余的单，两者属同一轮输出；`:2454`、`:2586` 还有预算与收尾的额外收编（Astra 核查）。逻辑回合身份取现成的回合签发（`runner.ts:753`、`src/main/execution/execution-kernel.ts:419`），受理时一并冻结 `originTurnId`。

`Task` 新增四个可选字段：`requestSpanId`、`segmentId`、`dispatchId`（仅子单）、`dispatchLedger`。需要同步的位置不止白名单一处：`store.ts:55-61` 的 `TASK_INDEX_FIELDS`、`:443` 的 `TaskCreateRecord`、`:807` 创建时的显式字段复制清单、`:208` 的 `migrateTaskRecord` 形状清洗；`TASK_INDEX_SCHEMA_VERSION` 保持 1。

**内部身份不接受外部输入。** IPC、sidecar、普通建单请求里出现 `dispatchId`、`requestSpanId`、`segmentId`、`dispatchLedger` 一律无效（`src/main/sidecar-server.ts:201` 目前把原输入直接交给 TaskService，须加防线）；身份只在 TaskService 创建事务内由可信来源解析：

| 新建的 Task | 创建时冻结的身份 |
| --- | --- |
| 开发子单 | 受理点给出的 `dispatchId`、`requestSpanId`、`segmentId`，随建单入参落盘（`ChildTaskCreator`，`child-spawner.ts:29`、`:52`；`src/main/task-service.ts:218`、`:287-293`） |
| 调查、咨询、脑内会议成员等带 `parentTaskId` 的子任务 | 父单当时的 `requestSpanId`、`segmentId` |
| 接力后继、跨队长转接 | 来源任务当时的 `requestSpanId`；`segmentId` 取自身（`task-service.ts:350`、`src/main/transfer.ts:322`） |
| Goal 兜底新建的阶段 Task（`src/main/goal-controller.ts:1107`、`:1169`，Astra 核查） | 同一 `goalId` 下最近一个带跨度的 Task 的 `requestSpanId` |
| 办公室会话、会议容器与会议专属会话 | 不盖戳，不展示 A3 |
| 其余顶层任务（含 Goal 首阶段） | 创建时不写，首次启动时新建跨度 |

在创建时冻结而不是首次启动时读取，是因为后继可能停放，真正启动时来源任务已进入新跨度。

```ts
interface DispatchLedger {
  v: 1
  spans: RequestSpanRecord[]
  records: DispatchRecord[]
  pruned?: { spans: number; records: number }
}

interface RequestSpanRecord {
  id: string                        // requestSpanId
  segmentId: string
  origin: 'create' | 'followup' | 'inherited'
  trigger?: RunTrigger
  openedAt: number
  openedRunId?: string
  leaderCapable?: true              // 开跨度时本任务具备开发派单能力
  closedAt?: number
  closeState?: 'settled' | 'superseded' | 'cancelled' | 'incomplete'
  hasOutstanding?: true             // 关闭时仍有未完成、未送达或失败未恢复的交付
  rejections?: { count: number; byCode: Partial<Record<DispatchRejectCode, number>>; last?: { code: DispatchRejectCode; reason?: string; at: number } }
  investigations?: number
  decision?: { value: DispatchDecision; reason?: string; at: number; runId?: string }   // 后写覆盖
  recordsPruned?: number            // 本跨度被裁掉的受理记录数
  degraded?: true                   // 本跨度有事实写入失败
}

interface DispatchRecord {
  dispatchId: string
  requestSpanId: string
  batchId: string
  originRunId: string
  originTurnId?: string
  retryOfRunId?: string             // 领队本 Run 是某次自动重试时，被重试的 Run（取得到才记）
  requestKey: string                // 候选匹配键，P-1 只记录
  requestKeyVersion: 1
  shadowOf?: string                 // 最近一条同键既有记录的 dispatchId，纯观测证据
  shadowStateAtAccept?: string      // 命中当时旧记录的状态
  channel: 'mcp' | 'prompt' | 'borrow'
  borrowId?: string
  to: string
  agentId?: string                  // 解析后的实际目标
  promptDigest: string              // sha256 前 16 位 hex
  promptExcerpt: string             // 单行，40 字内
  taskType?: DispatchTaskType
  acceptedAt: number
  state: 'accepted' | 'linked' | 'build_failed' | 'abandoned'
  failReason?: string               // 120 字内
  childTaskId?: string
  linkedAt?: number
  dedupHits?: number                // 仅统计落盘查重命中
  attempts?: { first?: DispatchAttempt; recent: DispatchAttempt[]; counts: Partial<Record<DispatchAttemptKind, number>> }   // recent 封顶 4
}

interface DispatchAttempt { childTaskId: string; childRunId: string; kind: DispatchAttemptKind; startedAt: number }

type DispatchAttemptKind = 'initial' | 'auto_retry' | 'rerun' | 'followup' | 'user_followup'
type DispatchRejectCode = 'awaiting_user' | 'no_roster' | 'budget' | 'invalid_args' | 'guard'
type DispatchDecision = 'delegate' | 'self' | 'defer'
type DispatchTaskType = 'feature' | 'bugfix' | 'refactor' | 'test' | 'docs' | 'research' | 'other'
```

约束：

- **四轴不落副本。** 执行、送达、审核、集成状态一律经 `childTaskId` 读子 Task 现有字段。账里只有子 Task 出现之前才存在的状态。
- **写入全部在单个 `store.transaction` 回调内完成读取、归约、提交**（`store.ts:763`）。先 `get` 再 `updateIf` 即使中间零 `await` 也有跨进程丢更新窗口（Astra 核查）。`noteIndexWrittenExternally`（`:954`）是 Issue 投影回执用的，与此无关，不得调用。
- **历史事实与当前指针分开。** 受理、结算、执行尝试、拒因按 `dispatchId` / `requestSpanId` 定位，不带运行归属条件，迟到结果归回原记录。`Task.requestSpanId`、`segmentId` 这两个当前指针必须沿用认领条件写入，旧 Run 不得改写新 Run 的当前跨度。
- **体积上限可执行。** 目标 40 个跨度、80 条记录，整账序列化不超过 64 KiB（有专门断言）。裁剪次序：已关闭跨度里已结算的记录 → 最早的已关闭跨度；仍在途的身份不裁，超限时允许软超并记 `pruned`。跨度未裁而其记录被裁时写 `recordsPruned`，聚合不得由剩余明细推出「未派单」。
- **候选匹配键** `requestKey = sha256([领队 taskId, requestSpanId, segmentId, 解析后的 agentId, prompt])`，不含 `runId`。受理时若账里已有同键记录，新记录带 `shadowOf` 与 `shadowStateAtAccept`，**照常新建子单**。它只是候选证据：同一跨度内有意重派、超时后原样重试、自动恢复后重发，仅凭 prompt 相等分不开，P-2 启用去重时仍需要稳定的逻辑请求标记或明确的新派单语义。

**跨度开闭规则**

| 入口 | 位置 | 处置 |
| --- | --- | --- |
| 任务首次启动 | 首跑认领后、`recordUser(task.prompt)` 之前（`runner.ts:4965-5015`） | 两步：①解析身份——已有 `requestSpanId` 则沿用，否则新建（`origin: 'create'`）；②确保本 Task 的账里有该跨度的投影——继承来的跨度补一条 `origin: 'inherited'` |
| 自动重试、手动重跑 | 同一入口 | 沿用，不新建 |
| 用户续聊 | 续聊认领后、`recordUser` 之前（`:5796-5836`），条件 `opts.origin === 'user' && !wantsHandoff` | 关闭上一跨度并新建（`origin: 'followup'`） |
| 显式接力复用已有后继 | `:5769`，在认领之前直接 `recordUser` 并返回 | 不新建，`user` 事件带原跨度戳 |
| 选项回答、Goal 同会话续轮、咨询与会议续聊、领队追问子单、系统回灌 | 其余 `followUp` 与 `sendTurn` | 沿用 |
| 没有任何身份的旧任务收到非用户续聊 | 同上 | 保持无戳，不凭空记成一次用户输入 |

界面的预置续聊（如「检查剩余工作」，`src/renderer/src/components/TaskDetail.tsx:753`）走普通用户入口，新开跨度，与 P-0 口径一致，不按文案排除。

关闭上一跨度时用**认领前的状态快照**判定（认领会把状态改成 `running`，`store.ts:1106`），按序取第一个命中：被新输入主动打断（立即发送路径以 `superseded` 为由取消旧运行，`runner.ts:6695`）→ `superseded`；用户取消 → `cancelled`；有未完成、未送达、失败未恢复（含自动重试退避中，`:5884`）的交付 → `incomplete`；正常终结 → `settled`。前两种情形下若同时存在未了交付，另记 `hasOutstanding`。

#### 5.3.2 受理入口采集点

`spawnDelegateChild(): Promise<Task | null>` 的签名与返回语义不变。每次独占执行维护一个私有的采集上下文，在关键分叉打标，由共享执行统一结算一次；拒因与异常取本次执行的局部值，不读、不消费现有拒单队列。命中 `spawnCreatesInFlight`（`child-spawner.ts:250`）时直接复用已有 Promise，不再结算。

| 观测 | 何处打标 | 账的变化 |
| --- | --- | --- |
| `inactive` | 父单不存在、会议守卫失效、运行归属失效（`child-spawner.ts:270`、`:271`、`:281`） | 无。不算护栏拒绝 |
| `guard_rejected` | 目标不在名单、防环、层级、全链预算等护栏分支 | 当前跨度 `rejections`，code `guard`，`reason` 取本次拒因的 80 字摘录 |
| `existing` | 落盘查重命中且子单已在跑或已终态 | 该子单对应记录 `dedupHits + 1` |
| `recovering` / `recovery_failed` | 落盘查重命中 holding 子单并走恢复三步（`:340-395`） | 不生成新 `dispatchId`；只在既有记录上补关联或记失败 |
| `accepted` | 查重未命中之后、`reserveWorkerIndex`（`:388`）之前 | 新增记录，身份交给建单入参 |
| `linked` | 已受理且建出子单 | 记录转 `linked`。创建事务若返回其他进程刚建的同键子单（`task-service.ts:227`、`store.ts:794`），以子单已登记的身份为准，本次新生成的记录转 `abandoned`，不允许两条 `linked` 指向同一子单 |
| `build_failed` | 已受理后抛错或带具名拒因返回空 | 记录转 `build_failed` + `failReason` |
| `abandoned` | 已受理后静默返回空（多为归属失效） | 记录转 `abandoned` |

其余采集点：

| 事实 | 位置 | 写入 |
| --- | --- | --- |
| MCP 层受理前拒绝 | `mcp-delegation-server.ts:1067-1085` 四个早退分支，经可选绑定端口 `recordDispatchFact` | 当前跨度 `rejections`，code 为 `awaiting_user` / `no_roster` / `budget` / `invalid_args` |
| 只读调查建单 | `TaskRunner.spawnInvestigateChild` 门面（`runner.ts:1439`）返回子单后 | 当前跨度 `investigations + 1` |
| 执行尝试 | 子单两处认领成功之后（`runner.ts:4965`、`:5796`） | 在事务内重新核对 `child.parentTaskId`、`child.dispatchId` 与父账的对应关系，按 `(childTaskId, childRunId)` 幂等追加；父记录尚未 `linked` 时顺带补上关联（子单可能先于结算启动，也覆盖进程在建单与结算之间重启的情形） |
| 调度说明 | `agentdeck_record_round` 带合法 `dispatchDecision` 时，经 `recordRound` 绑定端口（`runner.ts:2774`） | 当前跨度 `decision`；同时写进 `round` 协议动作事件 |

`kind` 判定：无既有尝试 → `initial`；首跑入口带自动重试标记（`pendingAutoRetryFromRun`）→ `auto_retry`，否则 `rerun`；续聊入口 `origin === 'user'` → `user_followup`，否则 `followup`。

账变化后的界面刷新走窄的纯数据通知（只发 `task:updated`），或搭下一次正常推送，不调用 `pushTask`。终态任务的纯账更新不得重复产生 Issue 投影或评论（`store.ts:851`，有专门断言）。

不采集：`followup_worker`、`investigate`、`borrow_worker` 各自的受理前拒绝。

#### 5.3.3 工具 schema 变更

`agentdeck_record_round`（`mcp-delegation-server.ts:520-533`、`:1411-1425`）新增两个可选属性，`required` 不变：

```jsonc
"dispatchDecision": { "type": "string", "enum": ["delegate", "self", "defer"], "description": "可选：本次需求的分工决定" },
"dispatchReason":   { "type": "string", "maxLength": 120, "description": "可选：一句业务原因，显示在时间线" }
```

- 不带新字段时，回执与落盘事件逐字节不变——构造对象时连值为 `undefined` 的属性都不引入。
- 合法决定可以不带原因。没有合法决定却带了原因：不落孤立说明，回执加 `dispatchDecisionIgnored`。原因超过 120 字截断；类型不对忽略。
- 原 `outcome` 与非空 `reason` 的强校验保持原样；新字段与 `outcome` 正交，不推出任何隐含约束。
- `RoundNote`（`src/main/delegate.ts:565`）、`ProtocolActionData` 的 `round` 分支（`src/shared/types.ts:1058`）、`extractProtocolAction` 同步加可选字段；`runner.ts:2774` 目前显式重组协议事件，须同步透传。

`agentdeck_dispatch_worker` 新增可选属性 `taskType`（七值枚举，描述「可选：任务类型，仅用于统计」）。非法值不拒单，也不写入分类。

字节影响（Astra 按紧凑 JSON 估算，未实跑）：`record_round` 两个属性约 241 B，`taskType` 约 157 B，合计约 398 B，相对 `leader-basic` 现行 5450 B 预算约 7.3%，放不进原有余量。`scripts/smoke-mcp-delegation.mjs:891-902` 只上调实际受影响画像的 `maxToolsJsonBytes` 与 `maxInputSchemasJsonBytes`，新值为实测值的 105% 以内；工具数与顶层描述预算不动。第 9 节锁的 `borrow_worker` / `convene_council` schema 哈希不应变化。

#### 5.3.4 A3 聚合与展示

聚合是共享模块里的纯函数 `summarizeDispatchSpan`，输入派单账、跨度标识与少量上下文（事件戳上的展示资格、子单状态、该跨度是否仍活跃），输出变体、标题句与展开明细。renderer 只做渲染。

「活跃」的判定是 `task.requestSpanId === spanId` 且任务在运行，不能只看任务整体在不在跑——否则旧跨度的结论会被新跨度的运行状态错误隐藏。

主标题自上而下取第一个命中；**其余事实不删除，追加在标题后或进展开明细**：

| 序 | 条件 | 变体 | 默认一句 |
| --- | --- | --- | --- |
| 1 | 事件带跨度戳而账里没有该跨度；跨度 `degraded`；该跨度记录全被裁掉；记录与子单身份冲突 | `unavailable` | 调度记录暂不可查 |
| 2 | 已建单 ≥ 1 且建单失败 ≥ 1 | `mixed` | 已建单 3 · 建单失败 1 |
| 3 | 已建单 ≥ 1 | `created` | 已建单 3 |
| 4 | 建单失败 ≥ 1 | `build_failed` | 已受理，建单失败 · 查看原因 |
| 5 | 仅有尚未结算的受理 | `preparing` | 已受理 2 · 建单中 |
| 6 | 仅有已中止的受理 | `aborted` | 已受理 1 · 已中止 |
| 7 | 受理前被拒 ≥ 1 | `rejected` | 派单未受理 · 额度不足 |
| 8 | 只读调查 ≥ 1 | `investigate_only` | 活跃时「已发起只读调查 1 单」；不再活跃后「只读调查 1 单 · 未派开发单」 |
| 9 | 有调度说明 | `explained` | 自行处理 · 只改一个冷却参数 |
| 10 | 本任务更早的跨度有**已建出**的交付 | `history` | 本次未派 · 查看历史交付 |
| 11 | 其余 | `none` | 本次未发起开发派单 · 未记录原因 |

- 第 2–4 行若同时有受理前拒绝，标题追加「未受理 N」。
- 第 2–5 行若同时有已中止的受理，标题追加「已中止 N」。
- 第 3、5、6 行是 §4.A 文案表之外补的三种形态。只有已中止受理的跨度不得落入未派单类——派单确实发起过。
- 第 9 行前缀：`self` → 自行处理，`defer` → 暂缓派单，`delegate` 而无任何受理 → 「计划派单 · 尚无受理记录」。
- 「建单失败」只计 `build_failed`；`abandoned` 在明细里写「已中止」，不描述成故障，也不计入标题的失败数。
- 部分记录被裁（`recordsPruned > 0` 且仍有剩余事实）：照常显示剩余事实，标题追加「部分记录已归档」。
- 「身份冲突」只指两种情形：两条已关联记录指向同一子单；子单回指的 `dispatchId` 与记录不符。**不比对子单的 `requestSpanId`**——那是子单自己的当前指针，用户直接追问子单后就会变。
- 迁移清洗不设整账标记：能确定所属跨度的只把该跨度标 `degraded`；确定不了的（记录不可解析、跨度本身被剔除、裁剪计数损坏）把清洗时在账的全部跨度标 `degraded`。清洗之后新开的跨度不受影响。
- 拒因文案：`budget` 额度不足、`no_roster` 无可派队员、`invalid_args` 参数缺失、`awaiting_user` 等待用户答复、`guard` 护栏拒绝。

展示规则：

- 一个跨度一条，挂在该跨度最后一个回合之后。回灌轮、补救轮、总结轮都属于原跨度，不另出条；后续反馈回合没有 `user` 事件，沿用前一回合的跨度。
- 第 9–11 行（未派单类）只在开跨度时具备开发派单能力（`leaderCapable`）且跨度不再活跃后显示。第 2–8 行有事实即显示，不受 `leaderCapable` 限制（单兵经借调建出的 edit 单同样如实显示）。
- `user` 事件的戳自带 `leaderCapable`，所以跨度被裁后仍能判断该不该显示「不可查」。无戳的旧回合不显示任何内容。
- 持续写失败时未必写得进 `degraded`：允许内存降级标记，并以「有事件戳却缺账」兜底推出 `unavailable`。**无法证明有派单，不等于确认未派单。**
- 可隐藏：渲染层本地偏好（`localStorage`，默认显示），不新增 IPC。
- 视觉以领队出的单文件 HTML 原型为准：`docs/plan/prototypes/a3-dispatch-fact-strip.html`。

#### 5.3.5 F 最小采集

- 逻辑交付与执行尝试：即 `DispatchRecord` 与 `attempts`。「追问次数」= `attempts.counts.followup`。
- 审核动作：**现行 `WorkerReviewStore` 对同一 `childTaskId` 是就地替换**（`team-evolution.ts:117-121`），战绩按最终裁决计一条。这个口径保留。动作历史另存在最终裁决记录的 `reviewActions[]` 里（封顶 8），每次替换时保留旧动作再追加当前动作。
- 每个审核动作记：`ts`、`verdict`、`note`、`dispatchId`、`requestSpanId`、`batchId`、`childRunId`、`deliveryVersion`、`taskType`、`followUpCount`，后七项可缺省。
- `deliveryVersion` 写 `run:<childRunId>`，表示「这次执行的交付」。不用 `workVersion`：`runner.ts:787` 的私有 `workVersion()` 是权限用的内容指纹，`Task.workVersion`（`store.ts:824`）只在标题、prompt 等字段变化时递增，原单追问后代码变了它们都不变（Astra 核查）。也不用 `worktree.replay.commitSha`，那是领队基线回放提交。有同一 Run 的可信 `headSha` 时可另记 `reviewedHead`；P-1 不为此新增 Git 探测或等待。
- 审核身份取审核所针对的报告快照（`delegate.ts:1111`、`:1353`；`runner.ts:2713`），沿审核端口传下去，不在 `src/main/index.ts` 里临时查最新子单。
- **对外输出不变。** `team-evolution.ts:274` 把 `listRecent()` 的结果直接放进 `recentRecords`，`mcp-delegation-server.ts:1787` 再原样返回——新字段不会自然隐藏，须在对外查询投影处显式只保留旧字段集合。
- sidecar 运行形态未见与 `index.ts:1035` 等价的 `attachIssueOps` 接线（Astra 核查，待施工确认）。P-1 不补这条接线，只在报告里核实并说明。

#### 5.3.6 遗留修复：`consult_captain` 定义冻结

`mcp-delegation-server.ts:536-547` 的描述与 `to` 参数、`:498` 的 `hasFeedbackCapability`、`:536` 的暴露条件都读实时值，且不只依赖名单：还依赖实时的 `snap.canConsult` 与 `snap.canBorrow`（`:539` 的动态名单模式）。只冻结数组不够——名单由有变无时工具仍会消失。

1. 先写复现断言：同一会话首次 `tools/list` 之后，分别让顾问名单由非空变空、新增、改名、改角色、重排，再次 `tools/list`，断言序列化结果一致。当前代码上应失败；失败输出贴进报告。
2. 复现成立再修：`ActiveRunEntry` 仿 `initialSubordinates`（`:340`、`:2222`）冻结四样——初始顾问名单、初始咨询工具暴露资格、影响 schema 形状的初始动态名单模式、`hasFeedbackCapability` 里对应的咨询资格。`rebindOrRegisterRun`（`:2235`）沿用同一会话标记重绑时不得刷新这些快照。
3. 工具执行继续走 `:1429` 的实时能力与目标校验，`agentdeck_context` 继续返回实时名单。
4. 复现不成立：不改实现，保留断言，报告说明。

已知限制：生产环境里 `canConsult` 本身要求顾问名单非空（`runner.ts:1938`），所以初始顾问为空的会话，修复后本会话内不会出现 `consult_captain`，新顾问要到下一次会话注册才可咨询。P-1 接受这个限制，不扩大工具面。这是红线 5 之外**唯一经批准的工具可见性变化**：原本会话中途出现或消失的工具，修复后不再变化。对十类画像的首次 `tools/list` 应为 0 字节增量。

#### 5.3.7 拆单

先出契约，再并行实现。

| 施工单 | 轮次 | 职责 | 独占修改范围 |
| --- | --- | --- | --- |
| 单 1A：契约（**已审核通过并应用**） | 第一轮 | 共享类型、派单账纯归约与聚合纯函数、迁移与清洗、事务写入助手、创建期身份解析与防伪；**各跨单接口的类型声明**（含可选端口签名），不接任何运行时调用点 | `src/shared/dispatch-identity.ts`（新增）、`src/shared/types.ts`、`src/shared/team-evolution.ts`（仅类型）、`src/main/store.ts`、`src/main/task-service.ts`、`src/main/sidecar-server.ts`（仅建单入参防线）；类型声明：`src/main/delegate.ts`（`DelegateCall`、`RoundNote`）、`src/main/mcp-delegation-server.ts`（`McpRunBinding` 可选端口）、`src/main/execution/child-spawner.ts`（`ChildTaskCreator` 入参）、`src/main/runner.ts`（审核端口签名）；`scripts/smoke-dispatch-identity.mjs`（新增）、`scripts/smoke-migration.mjs`、`scripts/smoke-task-service.mjs`、`scripts/smoke-sidecar.mjs`、`scripts/smoke-persistence-lock.mjs`；`package.json` 仅加 `smoke:dispatch-identity` 并接入 `smoke:all` |
| 单 1A 补丁 | 第二轮 | 聚合的身份冲突判定、清洗标记作用域、`aborted` 变体、建单时按需列表 | `src/shared/dispatch-identity.ts`、`src/main/task-service.ts`、`scripts/smoke-dispatch-identity.mjs`、`scripts/smoke-migration.mjs`、`scripts/smoke-task-service.mjs` |
| 单 1B：运行时采集 | 第二轮 | 首跑与续聊盖戳、跨度开闭、受理采集上下文、批次、执行尝试、调查计数、绑定端口实现、审核身份透传、跨队长转接的创建期继承 | `src/main/runner.ts`、`src/main/transfer.ts`（仅创建期继承跨度）、`src/main/execution/child-spawner.ts`、`src/main/execution/delegate-ledger.ts`、`src/main/delegate.ts`（仅在批次或审核身份透传确有需要处）；`scripts/smoke-runner.mjs`、`scripts/smoke-retry.mjs`、`scripts/smoke-family-relay.mjs`、`scripts/smoke-delegate-reject.mjs`、`scripts/smoke-dispatch-ack.mjs`、`scripts/smoke-run-ownership.mjs`、`scripts/smoke-goal.mjs`、`scripts/smoke-delegate.mjs` |
| 单 1C：MCP 工具面 | 第二轮 | `record_round` 字段、`taskType`、MCP 层拒绝采集、顾问定义冻结、`worker_reviews` 对外投影保持旧字段、画像预算 | `src/main/mcp-delegation-server.ts`、`scripts/smoke-mcp-delegation.mjs` |
| 单 2：A3 事实条 | 第二轮 | 时间线跨度归属与事实条组件 | `src/renderer/src/hooks/turnModel.ts`、`src/renderer/src/components/task/TurnTimeline.tsx`、新增组件与样式文件、`scripts/smoke-turn-model.mjs`、`scripts/baselines/design-tokens.baseline.json`（只减不增） |
| 单 3：F 审核动作 | 第二轮 | 审核动作历史、写入点 | `src/main/team-evolution.ts`、`src/main/index.ts`（仅 `reviewStatus` 写入点）、`scripts/smoke-team-evolution.mjs` |
| 领队收口 | 各轮之后 | 本方案、`docs/PROMPTS.md`、`docs/API.md`（若 IPC 面有变）、`docs/graph/INVENTORY.md` 附录 A、`CHANGELOG.md`、跨单集成验证 | — |

第二轮五张单写入范围互不重叠，都只依赖单 1A 的契约。除补丁单外，任何一张发现契约需要改动，写进报告由领队转交，不自行改 `src/shared/dispatch-identity.ts`。跨队长转接（`src/main/transfer.ts:282-341`）不经过 TaskService，其创建期继承由单 1B 补。

P-1 验证门在路线表所列之外补：`smoke:dispatch-ack`、`smoke:delegate-reject`、`smoke:run-ownership`、`smoke:persistence-lock`、`smoke:task-service`、`smoke:goal`、`smoke:mcp-ask-user`、`smoke:prompts`、`smoke:dispatch-identity`，以及 `npm run check:architecture`。

#### 5.3.8 断言

**必须保留**（不删除、不弱化）：P-0 新增的全部断言（`scripts/smoke-mcp-delegation.mjs` 第 7–10 节、`scripts/smoke-prompts.mjs` 与各脚本的来源与锚点断言）；`smoke-delegate-reject` 的同键并发六断言与拒单身份断言（`:1125`、`:1270`、`:1433` 附近，新断言优先复用这些现成并发场景）；`smoke-migration` 的既有迁移断言；`smoke-team-evolution` 的汇总口径断言；`smoke-turn-model` 的回合切分断言。

**必须新增**

单 1A · 契约与持久化

1. 旧版任务记录（无任何新字段）迁移后原样可用；带非法形状账目的记录被清洗而不是整条丢弃；白名单外的键仍被剔除。
2. 归约函数逐个事件一例：开跨度、关跨度（四种 `closeState` 与 `hasOutstanding`）、受理、关联、建单失败、中止、拒绝、调查、调度说明、执行尝试、查重命中。
3. 同一 `(childTaskId, childRunId)` 重复上报只记一次；尝试超过 `recent` 上限后各 `kind` 的累计数不变，`first` 保留。
4. 裁剪：单一跨度超过 80 单、40 个以上跨度、含未结算记录三种情形分别验证；在途身份不被裁；`pruned` 与 `recordsPruned` 正确；整账序列化不超过 64 KiB。
5. 两个 TaskStore 实例交错追加不同的受理、尝试、拒因，更新无丢失。
6. 终态任务的纯账更新不重复产生 Issue 投影。
7. 父单已删除、记录已被裁时写入静默落空，不抛错。
8. IPC、sidecar、普通建单请求伪造四个身份字段，创建出的任务不带这些值。
9. 创建期身份解析：带 `parentTaskId` 的子任务、接力后继、转接、Goal 兜底阶段各继承正确来源；办公室与会议会话不盖戳；停放的后继在来源任务另开跨度后启动，仍带创建时的原跨度。
10. 聚合纯函数：十一个变体各一例；仅 `accepted`、`accepted` 加拒绝、已建加拒绝、历史只有失败单、部分裁剪、账缺失各一例，均不得出现误导性的「未派」；未派单类在跨度活跃或不具备派单能力时不输出；旧跨度已关闭而新跨度在运行时，旧跨度的结论不被抑制。

单 1B · 运行时采集与运行语义

11. 首条任务启动：`Task.requestSpanId`、`segmentId` 有值，首条 `user` 事件带 `opened` 戳，账里有 `origin: 'create'` 的跨度。
12. 用户续聊五条路径各新建一个跨度，上一跨度被关闭。选项回答、显式接力、Goal 同会话续轮、咨询与会议续聊、领队追问子单、自动重试、手动重跑都不新建。
13. 显式接力复用已有后继时 `user` 事件带原跨度戳，不多开。
14. `closeState`：立即发送打断、普通取消、正常完成、失败、子单处于自动重试退避中，各一例。
15. 受理记录先于子 Task：在建树阶段挂起建单，账里已有 `accepted` 记录且无 `childTaskId`；`pending` 快答返回前记录已存在；放行后转 `linked`。
16. 护栏拒绝计入 `guard` 且不产生受理记录；父单或 Run 已失效返回空时不误记 `guard`，不污染新跨度。
17. 同键两个调用共享同一次执行，分别覆盖成功、返回空、抛错：采集只结算一次，两个调用拿到的结果与改动前一致。
18. 创建器落盘后抛错、重试走 holding 恢复：保留原 `dispatchId`，不产生第二条有效受理，不重复入队。恢复绑定失败、并发翻面、并发领取、登记被删除四种情形下，原撤销与回收行为不变。
19. 两个 TaskStore 实例在同键创建事务上竞争：不出现两条 `linked` 记录指向同一子单。
20. **运行语义不变的直接证明**：跨 Run 重发同一派单仍新建第二个子单，第二条记录带 `shadowOf`；同 Run 重发仍去重；`dedupeKey` 字符串与改动前逐字节一致；跨 Run 旧单追问仍被拒；历史未送达恢复仍只给摘要，不因新账获得完整报告或跨 Run 审核权。
21. 账写入失败：一次性失败时派单照常成功、跨度尽力标 `degraded`；持续失败时派单照常成功、允许缺账。两种都不让 `pending` 变成拒单，不新增等待，不重复回灌。
22. 迟到结果按原始身份归档：跨度 A 受理的建单在跨度 B 开启后才完成，记录仍属 A。
23. 批次：Prompt 协议同一回合里流式提前建出的 A 与回合末补建的 B 同一 `batchId`；下一逻辑回合的 C 不同。
24. 执行尝试：首跑、自动重试、领队追问、用户直接追问子单各一条对应 `kind`，`childRunId` 与子单当时 `runId` 一致；子单在父记录 `linked` 之前启动时不影响执行，关联被补上；回写不触发接力调度、借调结算或重复 Issue 评论。
25. 只读调查建单计入 `investigations`，不产生受理记录。

单 1C · 工具面

26. `record_round` 不带新字段时回执与落盘事件逐字节不变；带合法决定时跨度与协议动作事件都有值，三种 `outcome` 与三种决定任意组合合法。
27. 非法决定、只填原因、原因超长、类型错误：评估照常记录，不改变 round 的有效业务行为。非法 `taskType` 不拒单、不写入分类。
28. 四类 MCP 层拒绝各自上报对应 code；绑定未提供端口时行为与改动前一致。
29. 预算常量上调后十类画像全部在预算内且余量不超过 5%；`borrow_worker` / `convene_council` 的 schema 哈希未变；第 10 节各稳定性维度全部通过。
30. 顾问定义：名单非空变空、空变非空、改名、改角色、重排、同标记重绑，`tools/list` 逐字节一致（修复前红、修复后绿）；运行时仍拒绝已移除对象、接受实际可用的新对象。
31. `worker_reviews` 的返回对象与改动前做完整字段快照比对。

单 2 · 展示

32. 一个跨度含多个后端回合时只渲染一条事实条，位置在跨度末回合之后；全量与增量构建结果一致。
33. 无跨度戳的旧事件流渲染结果与改动前一致。
34. 折叠与展开两态、十一个变体、隐藏偏好；`check:design -- --check-baseline` 通过且基线不新增条目。

单 3 · 审核动作

35. fail → 追问 → pass：**动作历史两条，最终战绩一条且为 pass**；汇总总数、失败率、最近记录输出符合旧口径。两个动作共享 `dispatchId`、`childRunId` 不同。
36. 无身份的旧子单审核照常写入，新字段缺省。
37. 审核记录写入或持久化失败，不影响审核裁决与后续合入。

**领队审核四问**：身份是不是只增不改；五条红线是不是逐处没碰；事实是不是在受理入口采集且覆盖了受理前拒绝；聚合是不是按 `requestSpanId` 而不是后端回合。

**相对 §3.3、§4.A、§4.F 原文的偏差**

1. `preparing`、`running`、`terminal` 以及送达、审核、集成三轴不在账里落副本，经 `childTaskId` 读子 Task。
2. A3 文案表补三种形态：纯成功「已建单 N」、在途「已受理 N · 建单中」、中止「已受理 N · 已中止」；多种事实并存时标题追加次要事实。
3. `taskType` 与 `dispatchDecision` 只有 MCP 通道可填，Prompt 文本协议下恒为空。
4. `segmentId` 是确定性派生值，不是随机标识。
5. 手动重跑视同自动重试，沿用跨度；界面预置续聊新开跨度。
6. 审核动作历史挂在最终裁决记录上，战绩仍按最终裁决计数（§2 的 F10 原述有误，已更正）。
7. `deliveryVersion` 是执行级标识 `run:<childRunId>`，不是 Git 版本；强版本绑定留到 P-3。
8. 稳定请求键在 P-1 只是候选匹配键，不足以单独支撑 P-2 的去重判定。
9. sidecar 运行形态下的审核动作采集不在 P-1 范围。

### 5.4 P-1 施工记录（2026-12-21）

施工：N基米（临时队员，edit）六张单；审核与收口：领队。集成在独立工作树的 `p1-integration` 分支上完成（仅本地）：先基于 `15d809e` 集成并验证，另一项工作提交为 `02b0f05` 后变基到其上并重新验证。主工作区未保留 P-1 改动。

**集成方式的变化**

第二轮审核时主工作区里有另一项工作在进行（Git 工作台大仓韧性），平台的审核直合要求工作区与上次交付快照完全一致，五张单全部无法直合。用户决定另建独立集成工作树：以子单基线提交的内容作首个提交（单 1A），再把五张单的交付逐个摘取成独立提交。主工作区里已应用的单 1A 改动由领队撤回。

审核结论只有单号 #1（单 1A）与 #4（补丁单）经平台提交。其余四张的审核窗口在领队向用户提问、换 Run 之后关闭，结论没能提交到平台，也不能再对原单追问——这正是 §2 F5 描述的跨 Run 缺口。四张单的审核意见见本节。

**落地位置**

| 项 | 实现 |
| --- | --- |
| 共享契约 | `src/shared/dispatch-identity.ts`：类型、标识生成、十二个纯归约函数、裁剪（40 跨度 / 80 记录 / 64 KiB）、迁移清洗、`summarizeDispatchSpan`（十一个变体） |
| 摘要与候选键 | `src/main/dispatch-ledger.ts`：`computeDispatchRequestKey`、`computePromptDigest` |
| 持久化 | `Task` 四个可选字段；`TaskStore.mutateDispatchLedger` / `tryMutateDispatchLedger`（单事务读改写）；终态任务的纯账更新不登记 Issue 投影 |
| 创建期身份 | `TaskService.createTaskInternal`：开发子单经内部通道带入身份；其他子任务、接力后继、Goal 兜底阶段按来源继承；办公室与会议不盖戳。跨队长转接在 `src/main/transfer.ts` 补同样的继承 |
| 防伪 | 桌面 IPC 白名单、sidecar `INTERNAL_TASK_FIELDS`、TaskService 公开入口不读外部身份字段，三层 |
| 盖戳与跨度 | `TaskRunner` 首跑与续聊认领之后、`recordUser` 之前；`user` 事件带 `data.requestSpan`；立即发送路径经内部 `followUpInternal` 传「被新输入打断」标记 |
| 受理采集 | `ChildSpawner.spawnDelegateChildExclusive` 包一层，独占执行内维护采集上下文，`finally` 统一结算一次；经可选端口 `dispatchTelemetry` 写账 |
| 批次 | `TaskRunner.activeDispatchBatches`，以 `openTurn` 签发的逻辑回合为界；`delegate-ledger.ts` 零改动 |
| 账写入单点 | `TaskRunner.mutateDispatchLedgerBestEffort`：失败不抛错，内存记下待补标的跨度，下次写入时补 `degraded`；界面刷新只发 `task:updated` |
| 工具面 | `agentdeck_record_round` 的 `dispatchDecision` / `dispatchReason`；`agentdeck_dispatch_worker` 的 `taskType`；四类受理前拒绝上报；`consult_captain` 定义在会话注册时冻结 |
| 事实条 | `src/renderer/src/components/task/DispatchFactStrip.tsx`、`src/renderer/src/polish/dispatch-fact.css`；`turnModel` 给回合标跨度与跨度末回合 |
| 审核动作 | `WorkerReviewStore.record` 在最终裁决记录上维护 `reviewActions`（封顶 8）；`getReviews` 对外投影只保留原有十二个字段 |

**审核意见（六张单）**

| 施工单 | 结论 | 要点 |
| --- | --- | --- |
| 单 1A 契约 | 通过 | 只做类型声明的四个文件无行为改动；审出四处契约问题，转补丁单 |
| 单 1A 补丁 | 通过 | 身份冲突不再比对子单的当前跨度；清洗按跨度降级；新增 `aborted` 变体；普通建单不再多取一次任务列表 |
| 单 1B 运行时采集 | 达标，有一处遗留 | 去重键构造、同键互斥、holding 三步、拒单队列、快答路径逐处未动；遗留见下 |
| 单 1C MCP 工具面 | 达标 | 顾问定义冻结先复现后修复，修复前 16 项断言失败；领队五类画像各增 398 字节 |
| 单 2 事实条 | 达标，有一处遗留 | 类名、几何、语气与原型一致；回合被折叠时事实条挂在折叠块外 |
| 单 3 审核动作 | 达标 | 战绩口径不变；升级前的旧裁决在再次审核时被补成第一条动作 |

**与 §5.3 的偏差**

1. 第二轮是五张并行单，多出一张补丁单承接单 1A 审出的四处问题。
2. `batchId` 的内存态放在 `TaskRunner`，不在 `DelegateLedger`。
3. `src/main/delegate.ts` 的改动不是为批次，而是把审核所针对的子单版本期望透传给 `applyReview`（两处调用各多传一个已有的局部变量）。
4. 单 1B 的断言主要落在新增的 `scripts/smoke-dispatch-runtime.mjs`，没有改 `smoke-runner`、`smoke-retry`、`smoke-family-relay`、`smoke-goal`。
5. 继承来的跨度在子任务首次启动时也会在它自己的账里开一条投影，所以每个带身份的子任务都多一条很小的账。
6. 领队运行失败且没有未了交付时，上一跨度的 `closeState` 记 `incomplete`。
7. `scripts/smoke-mcp-delegation.mjs` 里 P-0 那条「领队全能力画像小于压缩前基线」的断言，改为扣除本次批准的 398 字节增量后再比较；第 9 节领队全能力画像的 schema 总字节锁为 15116。
8. `scripts/smoke-sidecar.mjs` 既有的 `officeAgentId` 伪造断言被并进一个循环，请求里多带了 `description` 字段；覆盖没有减少。
9. `WorkerReviewStore.record` 改为落盘成功后再更新内存；改动前是先更新内存再落盘，落盘抛错会一路抛到审核路径。
10. 桌面与 sidecar 的 `issues.create` 也拒收四个内部身份字段。

**集成验证**（`p1-integration` 工作树，2026-12-21；下列各项在 `15d809e` 基线上跑过一遍，变基到 `02b0f05` 后除 `smoke:consult`、`smoke:inner-council`、`smoke:round`、`smoke:continue`、`smoke:ipc-validation`、`smoke:session-mcp`、`smoke:persistence-lock`、`smoke:borrow` 外又重跑一遍，另加对方的 `smoke:git-workbench`，结果一致。变基时只有 `package.json` 的冒烟脚本行有冲突，两边的脚本都保留）

通过：`typecheck`、`build`、`check:architecture`、`check:design -- --check-baseline`、`smoke:stage6`、`smoke`、`smoke:lifecycle`、`smoke:delegate`、`smoke:delegate-reject`、`smoke:delegate-followup`、`smoke:delegate-mutation`、`smoke:dispatch-ack`、`smoke:dispatch-identity`、`smoke:dispatch-runtime`、`smoke:mcp-delegation`、`smoke:mcp-ask-user`、`smoke:session-mcp`、`smoke:sidecar`、`smoke:retry`、`smoke:team-evolution`、`smoke:runtime-analytics`、`smoke:family-relay`、`smoke:goal`、`smoke:run-ownership`、`smoke:persistence-lock`、`smoke:migration`、`smoke:task-service`、`smoke:prompts`、`smoke:pending-followup`、`smoke:issue-transfer`、`smoke:queue-recovery`、`smoke:turn-model`、`smoke:ui`（含新增的 `smoke-ui-dispatch-fact`）、`smoke:consult`、`smoke:inner-council`、`smoke:round`、`smoke:continue`、`smoke:ipc-validation`。

两项需要说明：

- `smoke:delegate` 第一次在主流程失败（「领队 done（running）」，脚本里写死 20 秒等待），重跑全部通过，含队员在隔离工作树里失败过的场景 Q 以及其后的 R–U；变基后第三次跑也一次通过。失败那次机器上同时有另一项工作在跑，按时序抖动处理，没有证据把它归到 P-1，也没有做耗时对照。
- `smoke:borrow` 场景 7 超时。在 `15d809e` 上另建对照工作树跑同一脚本，失败位置与通过的断言行完全相同，属链接工作树下的既有环境问题。

没有跑：`smoke:all`、`smoke:worktrees`、主工作区里的任何验证。

**遗留**

- **（已修，待提交）来源没有跨度的接力后继不会开新跨度。** 首跑时只有既无 `parentTaskId` 也无 `continuesFrom` 的任务才新建跨度。升级前创建的任务没有身份，它们的接力后继、转接后继要等到用户续聊才有跨度，在那之前派出的单不进账、没有事实条。只影响升级前的旧接力链。修复：首跑时任何没有 `parentTaskId` 的任务缺跨度都新建（`src/main/runner.ts` 一处判定），父单没有跨度的子任务仍保持无戳。
- **（已修，待提交）本跨度已派单时仍显示「最近一批交付」。** 聚合只要更早的跨度有已建出的交付就附带历史信息，事实条按有无直接渲染。修复：事实条只在 `counts.created === 0` 时渲染这一节（`DispatchFactStrip.tsx` 一处条件），与原型一致。
- **`canBorrow` 会话中途翻转仍会改变工具列表。** `borrow_worker` 的暴露、无编制管理时 `dispatch_worker` 与 `investigate` 的名册形态都读实时值，P-1 只冻结了咨询相关的四样。
- **sidecar 运行形态不写审核战绩。** `SidecarRuntime` 没有接 `attachIssueOps`，P-1 之前就是如此。
- **每次受理多两到三次整份任务索引写入**（受理、结算、子单启动时的执行尝试）。队员在一次取证里量到 9 次合计 97 毫秒，没有做系统的耗时对照。
- **稳定请求键仍只是候选键**，`taskType` 与 `dispatchDecision` 仍只有 MCP 通道可填（见 §5.3 偏差 3、8）。
- 前两项在 P-1 并回 main 后另派一张小单修复（N基米，审核通过），断言落在 `scripts/smoke-dispatch-runtime.mjs`（a–d）与 `scripts/smoke-ui-dispatch-fact.mjs`（e–f）。
- **`smoke:dispatch-runtime` 断言 21b 偶发失败。** 主工作区复验时第一次跑「持续账写失败」两条断言失败，之后连续 19 次通过，失败那次没有留下细节。该用例的领队任务没有 `continuesFrom`，不经过本次修复的判定；原因未查清，可能是 50 毫秒快答窗口下的时序问题，P-2 动这块时应先把它查实。（P-2 开工前已查，结论见 §5.5.0）

### 5.5 P-2 施工切口

> 核对基线：`main @ a77585d`。证据来自三份只读调查——审码判官 `inv_1`（所有权、退出路径、审核与集成窗口）、N基米 `inv_2`（B1 文案、字节锁、C v1 落点、回执形状）、大D老师 `inv_3`（21b）——与 Astra 复核（咨询 `cns_mxy3wc2n_f1b09f`，R5 结论「需修订」，八项必改 M1–M8；R6 结论「补入六项后即可按既定拓扑派发」，R6-1～R6-6 与追加断言 43–50；均已并入本节）。领队抽查过 `child-spawner.ts:304-600`、`runner.ts:1361-1368`、`:2799-2832`、`:6489-6545`、`:7261-7347`、`:7640-7700`、`delegate-ledger.ts:220-237`、`smoke-dispatch-runtime.mjs:755-905`。标「待施工确认」的由队员核对后写进报告。

**定位：P-2 第一次改运行语义，只改三件事。** ①受理已落账的 MCP 开发单，在领队故障或被新输入取代时不再连坐撤销，经一次明确的「恢复交接」由同任务下一个 Run 收编；②MCP 领队派单后可以继续做只读工作；③派单可声明写入范围，重叠时预警。其余通道（Prompt 协议、借调、调查、原单追问、会议、咨询）的运行语义与文案保持现行。

**底线**（Astra R5）：凡是不能证明仍有资格自动恢复的交付，宁可保留现场、提示核对，也不重新赋予审核与集成权。

#### 5.5.0 开工前查实：21b

- 复现：主工作区 `a77585d` 上连跑 30 次，全部通过；连同 P-1 复验的 20 次，累计 50 次失败 1 次，失败那次没有留下现场。
- 分析（`inv_3`）：本用例 `workdir` 为空，建单链全在微任务里完成，50 毫秒窗口从未触发，pending 分支到不了；`mutateCalls` 在当前写账次序下是确定的。两条断言同时失败，只能是领队没有正常结束或没有回灌。最可能是 Windows 下存储写偶发失败（rename `EPERM` 或锁超时），回合末事件批提交失败后回合被改写为失败（`turn-events.ts:343-360` → `failTask`），子单被连坐撤销；其次是机器忙时 20 秒的 `waitTerminal` 超时。
- 结论：**现有证据没有定位到账逻辑缺陷，优先排查事件持久化与超时，原因保留未决。** 不阻塞开工。单 2B 处置三项：①用例 21 失败时打印 `fin`、子单状态、`ackPayload`、回灌次数、跨度与 stderr 关键日志；②失败注入改为按事件判定（领队首个跨度建立后的第一次受理写），不靠全局序号——P-2 会新增账写，原序号必然错位；③产品加固：`dispatchWorker` 的 `.catch` 里 `recordDelegateRejection` 隔离异常（`runner.ts:2804-2807`）；子单已落盘后 `guardedNote` 写事件失败，不得让子单停在 queued 不入队（`child-spawner.ts:977-979`）。

#### 5.5.1 受理成功与去重有效域

**D1 受理成功的口径**

- 只有账里**确实存在**该 `dispatchId` 的受理记录，派单才享受切片 1 的保护。
- 现状：`recordAccepted` 首写失败时，补写（`runner.ts:844`）只做跨度投影与 `degraded` 标记，并不重放受理；`:859` 返回首次结果。P-2 改为：在 `recordAccepted` 专属路径用**同一个 `dispatchId`** 幂等重试一次受理写，以最终提交的账里有匹配记录为成功条件；仍失败则返回 `null`，派单照常建单（P-1 红线 4 不变），回执不带 `dispatchId`，按旧语义处置。现有 `degraded` 标记保留（`smoke-dispatch-runtime.mjs:899`）。
- 受理成功、关联写失败（`runner.ts:942` 的 `recordLinked` 是尽力写）：记录会停在 `accepted` 而子单已在跑。凡需要判断「未关联」的地方，先用子单的 `dispatchId` 反查；唯一匹配则修复关联，多条匹配或证据不足则隔离。不得把所有未 `linked` 的记录当作可放弃、可重派。

**去重有效域**

| 情形 | 判定 |
| --- | --- |
| 同一 Run 内原样重发 | 维持现状：内存互斥键与落盘 `dedupeKey` 都含 `runId`，字符串逐字节不变（断言 20a、20b） |
| 经恢复交接收编之后、同一跨度里原样重发（自动重试、手动重跑、Goal 同会话续轮） | 新 Run 继承被收编记录的去重域：同 `requestKey`（本身含跨度）且记录当前 owner 为本 Run，命中即返回既有身份（回执 `deduplicated: true`、`adopted: true`），不新建 |
| 新跨度（失败后的用户续聊、立即发送） | 新派。被收编的交付以 `observe` 模式登记（见 §5.5.2「恢复登记模式」），只获得等待、读取与追问权，恢复提示列出它们；原始归档身份不变 |
| 上一 Run 正常结束后的新 Run（断言 20c）、宿主重启后（断言 20d、20e） | 新派，维持现状 |

**产品语义（修订 §3.3）**：同一所有权域内，完全相同的请求一律视为重试，不支持「显式再派一份一模一样的」。这是把今天同一 Run 内已有的语义延伸到恢复交接之后；确实要重做，用原单追问或改写指令。本阶段不新增输入参数，`tools/list` 零增量；回执补 `dispatchId` 只用于对账与恢复提示引用，不作输入凭据。§5.3 偏差 8 按此语义关闭。

**先重发、后收编的竞态**：新 Run 受理一个 MCP 派单之前，若本 Run 持有恢复交接，且交接来源 Run 名下有同 `requestKey`、仍为 `accepted` 的记录，先对账这次旧建单：

- **不从新调用反推旧互斥键**。互斥键用原始 `call.to`（`child-spawner.ts:311`），而目标解析不区分大小写、也允许按 backend 匹配（`:451`），`requestKey` 用解析后的 agentId（`dispatch-ledger.ts:26`）——`to="alpha"` 与 `to="Alpha"` 稳定键相同、互斥键不同。改为宿主内维护 `dispatchId → 原建单 Promise` 索引，原互斥公式与公开签名不变。
- 取到旧 Promise：等它结算，重跑一次该记录的收编判定，再决定复用既有子单，还是在旧记录已 `abandoned` 时新建。等待结束后重新核对新 Run 的 claim，等待期间失权的调用不得继续派单。
- 取不到旧 Promise、账仍是 `accepted`：先用 `dispatchId` 反查子单与关联状态；证据不足时不新建，具名拒单（原因含旧 `dispatchId`，提示稍后原单追问或改写指令）。
- 等待期间快答超窗：照常回 pending，但最终身份未定时**省略 `dispatchId`**，不得把可能被废弃的旧身份当作受理成功返回。

这里是 P-2 唯一新增的 `await`，只发生在有交接、同键、旧建单未结算三者同时成立时，仍在快答窗口竞速之内。

#### 5.5.2 所有权切换（受理所有权切片 1）

**字段**

| 字段 | 语义 |
| --- | --- |
| 子 Task `delegateSourceRunId` | 不可变，表示来源 Run；renderer 分轮（`missionTreeModel.ts:172`）与迁移不动 |
| 子 Task `delegateOwnerRunId?`（新） | 当前有效 owner，缺省等于来源；所有归属判定统一经 `effectiveDelegateOwner(child)` |
| `DispatchRecord.ownerRunId?`（新） | 缺省等于 `originRunId` |
| `DispatchRecord.protectable?: true`（新） | P-2 受理时写入，表示具备恢复屏障能力；P-1 旧记录没有，一律不自动收编 |
| `DispatchRecord.adoptions?`（新） | 最近 4 次 `{ fromRunId, toRunId, at, trigger }` |
| `DispatchRecord.barrier?`（新） | `{ childRunId, kind: 'review_started' \| 'integration_started', at }`，见下文「恢复屏障」 |
| `DispatchRecord.isolated?`（新） | `{ reason, at }`；一经标记，任何 Run 不再自动收编 |
| `TaskExpectation.delegateOwnerRunId`（新） | 依赖归属的条件写都带上，旧 Run 的写入在 CAS 层落空 |

**保护资格**：记录 `channel === 'mcp'`、`protectable`、受理已提交，且子单当前所处的执行属于这条派单的原始执行谱系。按三类判定（R6-1）：

| 子单现状 | 受保护的条件 |
| --- | --- |
| 首跑待领取的 queued（尚无 `runId`） | 非 holding、与记录唯一关联、`attempts` 为空，且子单自创建以来从未被领取（无 `startedAt`、`attempt` 为初始值）。并发槽位不足时合法排队的单属于这一类 |
| 自动重试排队中的 queued 或 failed 退避 | 有明确证据表明是前一次执行的自动重试（自动重试重排会清掉 `runId`，`runner.ts:6075`，不能仅凭 `runId` 缺失推断），且**前驱执行本身受保护** |
| 已有执行身份（running 或终态） | 当前 `runId` 在 `attempts` 里有记录，且沿谱系回溯到 `initial`：`initial` 受保护；`auto_retry` 继承其前驱的资格，不独立授权 |

`followup`、`user_followup`、`rerun` 及其后的自动重试都不受保护；执行版本缺失、不匹配、谱系断裂时一律不受保护，按现行语义处置。注意现行 `kind` 判定以「是否已有尝试」定 `initial`（`runner.ts:1061`）：首跑尝试写账失败时，后续追问可能被误记成 `initial`。所以 2B 在尝试写账失败时要给该记录打污点（同屏障写失败），不让它之后获得保护。纯函数接受显式的排队与前驱证明，证据不足即拒绝。

**恢复交接票据（M2）**

宿主内存里的一次性票据 `{ taskId, fromRunId, trigger, createdAt, state }`，按精确的领队 Task ID 匹配，不按 Issue、family、segment 或会话查找。

**签发条件**（R6-2）：领队名下存在 P-2 MCP 受理记录，且其中有可恢复的单，或有尚未结算、需要交接对账的 `accepted` 记录（例如只派了一张大仓建树单，收到 pending 就故障）。签票资格与子单自动收编资格是两件事：前者允许尚无子单的 `accepted`，后者仍按上面的严格资格。

**签发时点**（R6-3）——一律在状态 CAS 成功之后、任何异步清理之前同步签发：

1. 领队 Run 以失败结束（`failTask`，含后端故障、回合异常、看门狗判停、后台等待封顶或降级）：落在 `runner.ts:1367` 的失败条件写成功之后、`:1368` 撤销之前；
2. 立即发送打断：落在 `cancel` 的取消条件写成功（`runner.ts:7691`）之后、`pipeline.settle`（`:7700`）与异步清理（`:7708`）之前，`fromRunId` 取被打断的 Run。不能等 `sendFollowUpNow` 拿到返回值再签——`:7701` 的注释已指出清理完成前就可能有其他重试使用这个 taskId。

**三态生命周期**：`available → reserved(toRunId) → consumed`。

- 新 Run 认领失败：不动票据。
- 认领成功：预占，其他 Run 不能再消费。首跑在 `runner.ts:5450` 认领；续聊路径是先 arm（`:6340`）后认领（`:6350`），收编须在认领之后。
- owner 尚未转移就启动失败（基线准备失败 `:5817`、`backend.start` 失败 `:5904`）：释放预占，回到 `available`。
- owner 已转移后失败：旧票据转 `consumed`，由新失败的 Run 按签发条件签下一跳，不恢复旧票。连续失败时，新票不得覆盖仍在对账的旧建单（旧记录 owner 仍是上一跳，新票的来源要包含它）。

**消费者**：同一领队 Task 下一个认领成功的 Run——自动重试、手动重跑、失败后的用户续聊、立即发送的续聊、Goal 同会话续轮（`goal-controller.ts:1049`、`:1170`）都算；消费时还须核对当前宿主支持该任务作为 MCP 领队恢复，不能只看 taskId。只收编 `ownerRunId === fromRunId` 的记录。

**作废**：用户停止任务（running 的 `:7700`，以及 failed 退避与 queued 取消的 `:7645`、`:7661` 两条路径）、删除任务、源任务进入接力或转接处置、宿主重启。Goal 兜底新建的阶段 Task（`goal-controller.ts:1175`）、接力后继（`handoff.ts:56`）是不同的 Task，不继承票据。办公室、会议、咨询、脚内会议成员不是 MCP 领队（`runner.ts:753`、`:2319`），不签也不消费。

**恢复登记模式**（R6-5）：

| 模式 | 适用 | 权限 |
| --- | --- | --- |
| `full` | 消费票据的新 Run 与交付同属一个跨度（自动重试、手动重跑、Goal 同会话续轮） | 按现行规则等待、回灌、审核、集成 |
| `observe` | 新 Run 开了新跨度（失败后的用户续聊、立即发送） | 可等待、可读取报告全文、可原单追问；**不进审核窗口，不进任何收尾直合或集成分支聚合候选** |

反例：旧需求要实现 A，队员还在做；用户立即发送「不要 A，改做 B」；如果新 Run 以 `full` 收编 A，A 完成回灌后领队没有审核，收尾兜底会自动合入 A（`delegate.ts:1652` 只排除 fail，`:1664`、`:1785` 不要求显式 pass）。跨跨度继承交付不等于继承自动应用授权。领队要采纳 `observe` 交付，用原单追问：追问是本 Run 的普通执行，其报告按现行规则可审可合。

这样，R1 正常结束 → R2 失败 → R3 只收编 R2 的记录；宿主重启后再失败，也捞不到重启前的历史。手动重跑无需改 `src/main/ipc/tasks.ts` 与 `sidecar-server.ts`：票据在失败那一刻签发，与之后怎么重排无关。

与 Astra R5 的差异：Astra 建议把「普通续聊」排除在交接之外。本切口把「失败后的下一次认领」整体视为交接，因为失败后用户续聊是最常见的恢复方式，而且票据来自失败本身、来源 Run 明确，不存在跨代误收编。R6 接受这一偏差，条件是跨跨度的收编只用 `observe` 模式。

**收编时点（M7）**：新 Run 在 `armDelegateSniffer`（`runner.ts:5732`，它会清空 `spawned`，`delegate-ledger.ts:79`）之后、第一个可调用工具的时点之前完成收编并登记；之后每个委派回合末收编之前再扫一次，兜住旧建单在首扫之后才落成的单。登记用新的按 `childId` / `dispatchId` 区分的恢复登记入口，不复用 `to + prompt` 键的 `registerExternalSpawn`（`delegate-ledger.ts:98-104` 同键不登记第二个，同文的历史单会互相覆盖）。

**恢复屏障（M1）**

「未送达」不能证明「未审核、未集成」：审核窗口在回灌发送前就已登记（`delegate.ts:1470`），回灌回合内可以 `submit_review` 并即时合入（`runner.ts:3149`、`:3184`），送达戳要到回合成功返回才盖（`delegate.ts:1512`）；集成分支聚合从 `reportedChildren` 取候选，不要求送达证明（`delegate.ts:1736-1885`）；降级聚合不一定写 `mergedIntoBranch`（`auto-merge.ts:465`、`:576`）；审核战绩允许写失败（`team-evolution.ts:146`）。

所以改为正向屏障：在以下不可逆动作**之前**，按 `dispatchId + childRunId` 写 `barrier`——

- MCP `submit_review` 应用裁决之前（`runner.ts:3149` 一带）；
- 即时合入之前（`runner.ts:3184`）；
- 收尾直合之前（`delegate.ts:1543-1663`）；
- 集成分支聚合之前（`delegate.ts:1742-1885`）；
- 合入重试与降级聚合之前（`auto-merge.ts`）。

完整入口清单「待施工确认」，2B 报告必须逐处列出。

已确认的入口（Astra R6，完整清单仍「待施工确认」）：

| 路径 | 落点 | 处理 |
| --- | --- | --- |
| MCP 裁决 | `runner.ts:3149` | 裁决前写 `review_started` |
| 即时合入 | `runner.ts:3184` | 进入共享合入函数前或函数内写 `integration_started` |
| 常规收尾直合 | `delegate.ts:1669` | 在共享 `mergeChildToBase` 内覆盖 |
| 集成分支聚合 | `delegate.ts:1885` | 每个参与的交付在首次变更前写 |
| 聚合失败后的 detached 重试 | `delegate.ts:1894` | 复用同一屏障 |
| 降级聚合 | `auto-merge.ts:465`、`:534` | 由共享入口提前覆盖 |
| 集成分支重试 | `auto-merge.ts:684` | 确认聚合阶段已覆盖全部成员 |
| 已有集成记录的手动应用 | `auto-merge.ts:853`、`:872` | 排查 `ownerChild` 可识别的交付，避免漏掉直接来源分支 |
| Prompt 常规与预算收尾审核 | `delegate.ts:1543`、`:2898` | 保持原行为，普通 Prompt 单不承担屏障义务 |
| 独立借调合入 | `runner.ts:4659` | 维持原行为 |

**屏障是恢复资格记录，不是 Git 许可函数。** 共享入口先识别受保护的记录，其他通道直接旁路；找不到 `dispatchId`、旧记录没有 `protectable`、屏障写失败，都不得拒绝原有的 Prompt 或借调合入。新增的 owner 校验只约束发生过恢复交接的记录。

失败关闭：

- 屏障写失败时动作照常执行（不改变审核与合入的现行行为），但在宿主内存里给这条记录打污点。切片 1 只处理宿主内交接，内存污点足以兜住；宿主重启不收编。
- 污点先于动作生效，挂在领队 Task 级别、独立于会话、外部建单账与单个 Run 的生命周期——工作流清扫（`runner.ts:1296`）与执行清扫（`:7703`）都发生在交接期间，不得顺带清掉污点。只在任务删除或宿主重启时消失。
- 签票、消费以及收编事务提交前都要检查污点，有污点的记录一律隔离。
- **损坏的恢复字段不能清洗成「无屏障」**：`barrier`、`isolated`、`ownerRunId`、`adoptions` 任一存在但形状非法，迁移清洗时把该记录降为不可恢复（记 `isolated`，原因「恢复字段损坏」），不得删掉字段后保留 `protectable`。

**逐单资格**

| 子单现状（且满足保护资格） | 处置 |
| --- | --- |
| holding，或记录未 `linked` 且子单反查不到 | 不收编。由旧建单按现行失活路径收口：记录转 `abandoned`，恢复提示写明「建单中被中止，需要可重派」 |
| 记录未 `linked` 但子单反查唯一命中 | 先修复关联，再按下面各行判定 |
| queued（非 holding）、running、failed 且在自动重试退避中 | 收编：转移 owner，登记进新 Run，回合末照常等待，整篇回灌，可审核 |
| done 或 failed 终态、未送达、**无屏障、无污点**，且无 `worktree.mergedAt` / `mergedIntoBranch`、无 `gitOperation`、子分支不在 `integration.pendingBranches` | 收编：`full` 模式走常规回灌（`registerDelegateBatch` 全文、单号、版本期望），不是 400 字摘要；`observe` 模式只可读、可追问 |
| done 或 failed 终态、未送达，但有屏障、污点，或上一行任一 Git 证据，或证据矛盾 | 隔离：记 `isolated`，保留现场；恢复提示列为「需人工核对」；任何 Run 不自动审核或集成 |
| 已送达 | 只转移 owner，使原单追问与查询可用（追问仍须过 `childFollowUpGate`，`runner.ts:2524`）；不重新登记审核窗口，不进收尾兜底，不进等待集合；有屏障或污点的不转移 |
| cancelled | 不收编，维持现行摘要 |

**原子性**：在单个 `store.transaction` 内重读领队（新 claim 仍当前）、受理记录（owner 仍为票据来源、未隔离、无屏障）、子单（父单、`dispatchId`、当前 `runId` 与执行类型、状态、版本、送达戳、Git 租约），同时写子单 `delegateOwnerRunId` 与记录的 `ownerRunId`、`adoptions`。内存登记放在事务之后，登记前再核一次 owner。

**旧 Run 失权（被取代冻结）**：所有依赖归属的写改按有效 owner 判定并进条件写——送达盖戳（`delegate-ledger.ts:345-352`、`runner.ts:6674`）、追问候选与追问闸（`runner.ts:2734`、`:2848`）、即时合入、收尾兜底与集成分支聚合的候选（`runner.ts:3179`、`delegate.ts:1543-1885`）、外部建单登记回调（`runner.ts:1779`、`:2809`）。立即发送最多只等旧执行两秒（`runner.ts:7325`），不能假设旧回调已全部退出，全靠 owner CAS 让它们落空。

**领队退出路径**

| 退出 | 改动前 | 改动后 |
| --- | --- | --- |
| 后端故障、回合异常、看门狗判停（`failTask`） | `abandonEarlySpawns` 撤销外部建单账里 queued/running 的子单；`closeSession` 先清账时不撤（`runner.ts:1319`） | 跳过受保护的单，签发交接票据；Prompt、借调、未落账或不受保护的 MCP 单照旧撤 |
| 用户停止整个任务（`cancel`，`user-stop`） | 级联取消全部子单（`runner.ts:672-674` 的 settle 钩子按父任务扫） | 不变，已收编的单同样取消；作废票据 |
| 立即发送（`cancel`，`superseded`） | 与用户停止相同，级联取消 | `pipeline.settle` 传入显式的取消处置字段（`SettleContext` 新增，`issue-pipeline.ts:25`；现状 `runner.ts:7700` 没有传 `releaseCause`），不解析中文原因；钩子按被取消 Run 的有效 owner 筛选，跳过受保护的单，其余照旧取消；签发交接票据 |
| 立即发送已取消旧 Run、新 Run 却没能启动（`runner.ts:7339`、`:7351`） | — | 受保护的单继续在跑，可在子单卡片上逐个停止（现有入口）；票据留给下一次认领，旧回调不能重新取得权限 |
| 转接、接力 | 新 Task；源任务按现行停止或正常收尾 | 不变，跨 Task 收编不在切片 1 |
| Prompt 协议半截输出 | 撤销 | 不变 |
| 宿主重启 | 启动对账 | 不变，归切片 2 |

**失败领队的停止入口**：领队失败后，`cancel` 对非 running、非待重试的任务直接拒绝（`runner.ts:7664`），界面在失败态也只显示「重试」（`TaskDetail.tsx:1292-1297`）。P-2 不做 renderer 改动，受保护的单经子单自身的停止入口停止。领队级停止入口记为遗留，留到有 UI 交付时按原型规则处理。

**恢复提示**：`delegateRecoveryNotice` 增两段——「已收编 N 单（`dispatchId` 列表）：在跑的结束后、已完成的本回合末整篇回灌，勿重复派发」与「需人工核对 N 单」。已收编的单不再出现在 400 字摘要里。B1 开关不影响这段文案。

**与 `ask_user` 的关系**：收编登记的单计入 `hasPendingSpawns`，新 Run 首回合有收编单在途时 `ask_user` 照现行互斥被拒。互斥规则本身不动。

**已送达历史单的原样重发**（R5 #42）：命中去重域时只返回既有身份，不登记进等待集合、审核窗口或收尾集成候选，不会第二次回灌。

#### 5.5.3 B1 只读协作协议

**开关**：环境变量 `AGENTDECK_B1_READONLY_COLLAB`，`0` / `false` / `off` 回退，默认开启，不进用户设置；新模块 `src/main/collab-protocol.ts` 解析。**会话建立时采样一次**：MCP 侧在 `registerRun` 冻结进 `ActiveRunEntry`，`rebindOrRegisterRun` 复用标记时不刷新；runner 侧保存与常驻会话同生命周期的快照，经 `DelegationContext` 新字段传给委派循环。提示词、工具描述、回执、回灌指导读同一份快照，任何一处都不得另读环境变量。改开关只影响新会话（§3.1 原则 7）。

**范围**：只限 MCP 协议领队、只限与 `dispatch_worker` 有关的文案。Prompt 协议、原单追问、调查、借调、会议、咨询、`ask_user`、接力、收官的文案两态都不变。

**B1 开时的文案**（措辞由单 2C 在下列语义内定稿，领队审核）

| # | 位置 | 改动前 | B1 语义 |
| --- | --- | --- | --- |
| 1 | `host.ts:293`（`buildHostFraming` MCP 段，也是外层 addendum 的唯一来源） | 本批派完结束回复，不轮询。 | 派完后可继续做不产生写入的自有工作（核对实现、准备验收），做完结束回复即汇合，不轮询；本批若还发起了追问、调查、借调、咨询或会议，按它们的要求直接结束回复。 |
| 2 | `host.ts:401`（`buildMcpDelegationBlock`） | 本批派完结束回复。 | 同 #1 |
| 3 | `host.ts:193-194`（`buildFallbackMcpBrief`）、`host.ts:266-267`（接口先行，仅 MCP） | 派发后按现行协议结束回复，汇合后执行验收。 | 派发后可继续做只读准备，做完结束回复，汇合后执行验收。Prompt 协议保留原句 |
| 4 | `mcp-delegation-server.ts:442`（`dispatch_worker` 描述） | 本批派完结束回复，不轮询。 | 派完可继续只读工作，做完结束回复，不轮询。 |
| 5 | `mcp-delegation-server.ts:1181`、`:1196`、`:1197`（pending、去重、常规三条 `nextStep`） | ……本批全部派完后请直接结束当前回复 | 可继续提交本批其余派单，或做不产生写入的只读工作，完成后结束当前回复，结果自动回灌 |
| 6 | 回灌 builder：`host.ts:583-584`（`buildMcpReportFeedback` 两档）、`:600`（`buildMcpRejectionFeedbackPrompt`）、`:624-625`（`buildMcpEarlyFailureFeedback`）；调用点 `delegate.ts:1490`、`:1496`、`:2563`、`:2857` 都必须传入快照 | 派完本批直接结束回复 / 处理完毕后直接结束本回合 | 派完或处理完后可做只读工作，再结束回复；同 #1 的混合回合从严条款 |

约束：

- 现有锁定短语保留（「失败单会先行回灌」「pending 已受理」「勿重复派发」「不要重复派发」「切勿当作失败重复派发」「不轮询」「请勿现在输出最终总结」）。
- 文案里必须出现「只读」或「不产生写入」，不得出现任何允许写入的措辞，不得暗示有在途单时可以向用户提问。
- `dispatch_worker` 描述增量不超过 63 字节。

**冻结覆盖（M8）**：除 B1 快照外，同一会话还要冻结动态名单形态（`mcp-delegation-server.ts:429`）、反馈能力（`:525`）与借调暴露（`:838`），三处一起冻结，即 §5.4 遗留「`canBorrow` 中途翻转」。先写复现断言（修前应红），再修。

**锁旧文案的断言**（`smoke-prompts.mjs:677-681`、`:685-688`；`smoke-mcp-delegation.mjs:1945`、`:1956`、`:1982`、`:1994`）：原断言内容不改，改为在回退态（开关关）下执行；另加 B1 态的同等强度断言锁新文案；Prompt 协议与非 `dispatch_worker` 工具两态都断言旧文案。回退态锁的是原文案与旧协议行为，不要求整个回执 JSON 与 P-1 逐字节相同——新增的 schema 属性与统一回执字段两态都在。这是本阶段唯一获批的旧断言形式调整，覆盖不减少。

#### 5.5.4 C v1 写入范围预警

- **schema**：`dispatch_worker` 增可选 `writeScope`、`leaderWriteScope`，均为 `{ type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 32 }` 加一句描述。静态属性，不随 B1 开关变化。
- **归一**（新共享纯函数 `src/shared/write-scope.ts`）：反斜杠转 `/`，去 `./` 与重复分隔符；拒收绝对路径、盘符、`..`、通配符 `* ? [ ]`、空串；以 `/` 结尾视为目录前缀，否则是精确文件；比较键按平台决定大小写（win32 折叠）；非法项丢弃并进预警，不拒单。
- **重叠**：文件与文件相等；目录前缀包含文件；两个目录前缀互为前缀。`src/a/` 不包含 `src/ab`。
- **登记**：在 `spawnDelegateChildCore` 通过护栏与落盘查重之后、与 `recordAccepted` 同一同步栈内（第一个 `await gitRepositoryProbe` 之前，`child-spawner.ts:585-615`），经端口 `reserveWriteScope` 同步登记并取回预警。比对对象：本领队任务尚未结算的预约（内存，建单失败或中止即释放）；账中带 `writeScope` 且子单 queued/running 的记录；本批领队声明。命中只预警，不拒单。同键并发共享同一次受理，也共享同一次预约与预警。
- **领队范围**：按 `batchId` 保存在 `TaskRunner`，随 Run 清理；首次非空声明绑定本批，同批再声明不同范围时预警「沿用首次声明」。派单带了 `writeScope`、本批却没有领队声明时，回执提示「未声明领队范围，未检测与领队的重叠」。
- **持久化**：`DispatchRecord.writeScope`（归一后，最多 32 项）；领队声明不落账。
- **回执**：统一 `warnings?: string[]`，最多 5 条，超出写「另 N 条」，一律称「范围预警」；同时写一条时间线系统注记。
- **回灌越界清单**：子单声明了 `writeScope` 时，按 `worktree.baseSha`（有回放时即回放提交）到 `commitAllDetailed` 之后的 `branchHead`，实算 `git diff --name-only -z --no-renames`（`git.ts` 新增只读薄函数，重命名天然拆成新旧两条路径）。越界文件列进报告正文（`buildChildReportBody`，不动标题行），最多 20 个加计数。常规与提前失败回灌（`delegate.ts:1164-1340`）、预算收尾回灌（`:2651-2735`）两处都接。提交落盘失败或盘点失败时写「无法完整核验」，不写合规；共享工作区、无工作树、无基线时不算。
- **不做 UI 组件**：只在回执、回灌正文与时间线系统注记里呈现（§4.C 原文；结构化展示属 C v2，归 P-3），本阶段不需要 HTML 原型与 `check:design`。

#### 5.5.5 统一工具回执（最小集）

对九个异步协作工具（`dispatch_worker`、`followup_worker`、`investigate`、`consult_captain`、`borrow_worker`、`convene_council`、`ask_user`、`handoff_phase`、`conclude_relay`）：

- 受理成功时 `ok: true` 与 `accepted: true` 并存，缺哪个补哪个；拒绝时 `ok: false`、`accepted: false`、`error`。
- 下一步统一叫 `nextStep`：`handoff_phase`、`conclude_relay` 保留 `note`，另补同文 `nextStep`。
- 非致命提醒统一放 `warnings?: string[]`，没有时省略该键；`taskTypeIgnored` 保留。
- `dispatch_worker` 回执补 `dispatchId`（受理已提交时）与 `adopted?: true`。来源是 2A 定义的**同步受理快照**：`ChildSpawner` 在受理、去重命中、收编命中时同步写入，按互斥键索引，同键并发的调用方读到同一份；`dispatchWorker` 在快答竞速之后读取，pending 回执也能带上。`spawnDelegateChild` 的公开签名与行为不变（smoke 直连）。
- 不碰：`record_round`（`deepKeysEqual` 整包锁）、`worker_reviews` 对外投影、其余同步工具；不新增 `status` 枚举。

#### 5.5.6 `tools/list` 字节

- 增量只落在五类领队画像：`dispatch_worker` 描述约 +51～63 B，两个 schema 属性约 +260～350 B；其余五类画像 0 B。
- `smoke-mcp-delegation.mjs`：
  - 仿 `:892-894` 登记 `P2_*` 精确增量常量；
  - 第 9 节 `leader-full` schema 总字节锁改为 `15116 + P-2 实测增量`；
  - 第 7 节「小于压缩前基线」扣除 P-1 与 P-2 两次获批增量；
  - 五类领队的 `maxToolsJsonBytes`、`maxInputSchemasJsonBytes`、顶层描述预算按 B1 开（默认态）实测值上调，余量不超过 5%；
  - B1 关态另测一遍，十类画像都在预算内；
  - `borrow_worker`、`convene_council` 的 schema 哈希不变。

#### 5.5.7 B1 指标采集

- `RequestSpanRecord` 增 `collabProtocol?: 'b1'`：开跨度时会话为 B1 开且是 MCP 领队。
- 共享纯函数 `summarizeCollabMetrics(ledger, children)`，按 `collabProtocol` 分组，只出数据、不做界面：
  - 跨度时长：`openedAt → closedAt`。跨度在下一次普通输入时才关闭（`runner.ts:6430`），所以这是**归属跨度时长，不是交付验收墙钟**；未关闭的跨度记为未完成。
  - 失败发现延迟：失败单从子单结束到送达（`endedAt → delegateDeliveredAt`），B1 负向指标。
  - 重复建单：区分**候选重复**（同跨度同 `requestKey` 多条 `linked`，含 20c 这类合法新派）与**确认重复**（同一所有权域内同键多条 `linked`，目标为零）。
  - 收编数、隔离数、`dedupHits`。
  - 用量缺失记为未知，不按零计。
- §6 里「提醒是否有用」靠人工抽样，不自动化。

#### 5.5.8 拆单

先出契约，再并行实现。

| 施工单 | 轮次 | 职责 | 独占修改范围 |
| --- | --- | --- | --- |
| 单 2A：契约 | 第一轮 | 新字段与纯函数（账字段、收编、隔离、屏障归约，`effectiveDelegateOwner`，保护资格判定，范围归一与重叠，指标汇总）；持久化、迁移与 `TaskExpectation.delegateOwnerRunId`；内部字段防伪；开关解析；各跨单接口的**类型声明**：恢复交接票据（含 `available` / `reserved` / `consumed` 三态）与恢复登记模式（`full` / `observe`）、同步受理快照端口、`reserveWriteScope` 端口、`DelegationContext` 的 B1 快照字段、`SettleContext` 的取消处置字段、builder 的可选 `collabProtocol`（缺省 `legacy`，零文本变化）、MCP 绑定返回的 `dispatchId` / `warnings` / `adopted`、`DelegateCall` 的两个范围字段。不接任何运行时调用点 | `src/shared/dispatch-identity.ts`、`src/shared/write-scope.ts`（新）、`src/shared/types.ts`、`src/main/store.ts`、`src/main/task-service.ts`、`src/main/sidecar-server.ts` 与桌面 IPC 白名单（仅新内部字段防线）、`src/main/collab-protocol.ts`（新）；仅类型声明：`src/main/delegate.ts`、`src/main/mcp-delegation-server.ts`、`src/main/execution/child-spawner.ts`、`src/main/pipeline/issue-pipeline.ts`、`src/main/prompts/host.ts`；`scripts/smoke-dispatch-identity.mjs`、`smoke-migration.mjs`、`smoke-task-service.mjs`、`smoke-sidecar.mjs`、`smoke-write-scope.mjs`（新）；`package.json` 仅加脚本并接入 `smoke:all` |
| 单 2B：所有权运行时 | 第二轮 | §5.5.0 处置、§5.5.1、§5.5.2 全部；runner 侧 B1 快照与 `delegate.ts` 四处 builder 传参；同步受理快照的实现；`collabProtocol` 落账；**并承接 R6 在 2A 交付后才定的契约修订**（保护资格三类、损坏恢复字段降为不可恢复、票据三态与 `full` / `observe`、预约释放端口声明），这些修订只由 2B 改 `src/shared/dispatch-identity.ts`，2C 不碰 `src/shared/` | `src/shared/dispatch-identity.ts`（仅 R6 契约修订）、`src/main/runner.ts`、`src/main/execution/child-spawner.ts`、`src/main/execution/delegate-ledger.ts`、`src/main/delegate.ts`、`src/main/prompts/delegation.ts`（仅恢复提示）、`src/main/pipeline/issue-pipeline.ts`（仅取消处置透传）、`src/main/execution/feedback-store.ts` 与 `src/main/auto-merge.ts`（仅屏障与 owner 校验）；`scripts/smoke-dispatch-runtime.mjs`、`smoke-delegate-reject.mjs`、`smoke-dispatch-ack.mjs`、`smoke-queue-recovery.mjs`、`smoke-run-ownership.mjs`、`smoke-delegate-followup.mjs`、`smoke-continue.mjs`、`smoke-dispatch-ownership.mjs`（新）；`package.json` 仅加脚本 |
| 单 2C：工具面与文案 | 第二轮 | B1 文案与开关冻结、三处能力暴露冻结、`writeScope` schema 与参数解析、统一回执、字节预算 | `src/main/mcp-delegation-server.ts`、`src/main/prompts/host.ts`；`scripts/smoke-mcp-delegation.mjs`、`smoke-prompts.mjs`、`smoke-mcp-ask-user-e2e.mjs`、`smoke-family-relay.mjs`、`smoke-borrow.mjs`、`smoke-inner-council.mjs`（后四个只增回执断言） |
| 单 2D：C v1 运行时 | 第三轮（2B、2C 都合入后） | 预约登记与释放、领队范围绑定、越界实算与回灌清单、端到端验收 | `src/main/execution/child-spawner.ts`、`src/main/runner.ts`（仅 `reserveWriteScope` 端口与批次领队范围）、`src/main/delegate.ts`（仅报告拼装）、`src/main/git.ts`（仅新增只读函数）、`scripts/smoke-write-scope-runtime.mjs`（新）；`package.json` 仅加脚本 |
| 领队收口 | 各轮之后 | 本方案、`docs/PROMPTS.md`、`docs/API.md`（若 IPC 面有变）、`docs/graph/INVENTORY.md` 附录 A、`CHANGELOG.md`、预算实测核对、跨单集成验证 | — |

第二轮两张单只依赖单 2A 的契约；发现契约要改，写进报告由领队转交，不自行改 `src/shared/`。上表之外的脚本若需调整，写进报告由领队收口。

跨单端到端的断言（第 22 条的真实 MCP 回执字段、第 33、37 条）在各自工作树里只做端口级验证；领队合入两张单后统一做真实联调，不得用 mock 结果替代最终验收。

#### 5.5.9 断言

**必须保留**（不删除、不弱化）：

- P-0、P-1 的全部断言。
- `smoke-dispatch-runtime` 断言 20a–20e 原样保留：它们的前置是上一 Run 正常结束或宿主重启，不签发交接票据，切换后仍应成立。
- `smoke-delegate-reject`：同键并发六断言、P1-17、P1-19、holding 绑定失败的具名撤销、撤销落空或已被领取时让位零回收、Prompt 残缺具名拒、cancelled 零合入零回收。
- `smoke-delegate-followup` 场景 13（原单追问已启动后领队失效：先停子单再归池、保留分支）。
- `smoke-queue-recovery` 的 3 恢复、7 具名终态；`smoke-run-ownership` 全部。
- `smoke-dispatch-ack` 的「pending 时子 Task 尚未创建、账里已有受理」。
- 锁旧文案的断言按 §5.5.3 移到回退态执行，不删。

**必须新增**

单 2A · 契约

1. 旧记录（无新字段）迁移后原样可用；新字段的非法形状被清洗而不是整条丢弃；`delegateOwnerRunId` 经 IPC、sidecar、普通建单伪造无效。
2. 收编、隔离、屏障归约各一例；`adoptions` 超过 4 次只留最近 4 次；已隔离或有屏障的记录不能被收编；无 `protectable` 的旧记录不能被收编。
3. 保护资格：`initial`、`auto_retry` 受保护；`followup`、`user_followup`、`rerun`、执行版本缺失均不受保护。
4. 范围归一表驱动：反斜杠、`./`、大小写、`..`、绝对路径、盘符、通配符、目录边界（`src/a/` 与 `src/ab`）；重叠三种关系各正反一例。
5. `summarizeCollabMetrics`：各指标一例；候选重复与确认重复分开；未关闭跨度记未完成；用量缺失不按零。
6. 开关解析：缺省开，`0` / `false` / `off` 关。

单 2B · 所有权

7. 领队 MCP 派单后后端故障、自动重试：新 Run 收编在跑子单，`dispatchId` 不变，子单只有一个，回合末等待后整篇回灌一次，可 `submit_review`。
8. 同上，子单在领队失败前已完成、未送达、无屏障：新 Run 整篇回灌、可审核，不再出现在 400 字摘要里。
9. 领队失败时子单仍在建单中（holding）：按现行收口，记录 `abandoned`，恢复提示写明，不凭空出现第二个子单。
10. 自动重试的新 Run 原样重发同一派单：返回既有身份，`deduplicated` 与 `adopted` 为真，不新建。
11. 立即发送打断：在跑的受保护 MCP 单不被取消；旧 Run 的送达、审核、合入全部落空；新 Run 收编；Prompt 单、借调单、不受保护的单照旧取消。
12. 用户停止：级联取消照旧，含已收编的单，票据作废。
13. MCP 回灌回合内已经 `submit_review`（及已即时合入），随后领队失败、送达戳为空：记录有屏障，新 Run 不重授审核、不重复合入，列为「需人工核对」。
14. 回灌失败后走非直合的集成分支聚合：即使子单没有 `mergedIntoBranch`，也有屏障，不能恢复为未审单。
15. 屏障写失败（注入）、审核战绩写失败、Git 操作已完成而业务记录未写：都不会误授恢复资格。
16. 已送达子单：owner 转移后可原单追问（仍过 `childFollowUpGate`），不重新登记审核窗口，不进收尾兜底；原样重发只返回既有身份，不进入等待、审核或集成候选。
17. Prompt 协议同样的回合失败：提前建出的单仍被撤销。
18. 账持续写失败的 MCP 派单：回执没有 `dispatchId`，领队回合失败照旧撤销；首写失败、重试成功时回执带同一身份，账里确有该记录。
19. `recordAccepted` 成功而 `recordLinked` 失败、子单已在跑：反查修复关联后收编，不放弃、不重复建单；反查多条命中时隔离。
20. R1 正常结束 → R2 失败 → R3 恢复：只收编 R2 名下的记录；宿主重启后再失败，不捞重启前的历史。
21. 旧建单在首扫时尚未落成，新 Run 先原样重发、再放行旧建单：最终只有一个有效子单。
22. 同键并发两次都返回 pending：两份回执是同一 `dispatchId`。
23. 立即发送已取消旧 Run、新 Run 启动失败：保留单可见、可在子单上停止；票据留给下一次认领；旧回调不能重新取得权限。
24. 已收编子单后来被原单追问，领队再失败：沿用既有的追问撤销与现场保留语义（不受保护）。
25. 旧 Run 被替换后的同文派单、同一子单多次收编、`armDelegateSniffer` 重置、迟到回调交错：登记与回灌都恰好一次。
26. 两个 TaskStore 实例并发收编同一条记录，只有一个成功。
27. 一单先失败、其余继续：失败单先行回灌，其余照常在跑（独立断言）。
28. 领队故障恢复后只处理失败单，不重复建单（与第 27 条分开断言）。
29. 用例 21：加诊断输出、注入按事件判定后连跑 20 次通过；`dispatchWorker` 异常隔离与 `guardedNote` 写失败各一例。

单 2C · B1 与工具面

30. 开关开：§5.5.3 表中六处均为 B1 文案；开关关：原文案逐字节不变。
31. 同一会话中途改环境变量、同标记 rebind：`tools/list`、回执、回灌文案都不变；冷恢复的新会话按新值生效。
32. Prompt 协议与非 `dispatch_worker` 工具两态都是旧文案；混合回合（同批还有原单追问、借调、咨询）按从严条款；`ask_user` 互斥两态不变。
33. 常规回灌、提前失败回灌、拒单回灌、预算收尾回灌四条路径分别验证收到快照。
34. 十类画像预算、两把哈希锁、第 10 节各稳定性维度两态全部通过。
35. 动态名单、反馈能力、借调暴露会话中途翻转，`tools/list` 逐字节一致（修前红、修后绿）；运行时仍按实时能力拒收或受理。
36. 九个工具的回执 `ok` 与 `accepted` 并存、有 `nextStep`；`record_round` 与 `worker_reviews` 快照不变；`writeScope` 非法项不拒单。
37. 端到端：B1 开的 MCP 领队派单后在同一回合继续调用只读工具，期间子单完成；领队回合不被打断，回合结束后结果只回灌一次。

单 2D · C v1

38. 两单声明同一公共文件，第二单回执预警；目录前缀包含文件时预警；不重叠时无预警。
39. 第一单建树挂起时并发发出第二单，第二单仍能看到第一单的预约；同键并发只登记一次预约、两份回执的预警一致。
40. 领队范围：首次绑定、同批不一致预警、下一批重新绑定。
41. 预警不拒单，不改变建单结果与回执其他字段；建单失败或中止后预约释放；预警超过 5 条时截断计数。
42. 越界：子单改了范围外文件，回灌列出；重命名的新旧路径都检查；提交落盘失败或盘点失败时写「无法完整核验」；共享工作区、无基线、未声明范围时不出这一节。

Astra R6 追加（契约部分归 2A，其余归 2B）

43. 保护资格：首跑待领取 queued、自动重试 queued、手动重跑 queued 三类各正反一例；追问后的自动重试不受保护；首跑尝试写账失败后该记录不再受保护。
44. 领队名下只有一张 pending 单时失败：仍签票，新 Run 正确对账（第 9、21 条也要加这一前置）。
45. 旧调用与新调用的队员名大小写不同或用 backend 别名、稳定键相同：等待逻辑生效，不重复建单；最终身份未定的 pending 回执不带 `dispatchId`。
46. 取消已提交、`cancel` 尚未返回时另一次认领；认领成功但 `backend.start` 失败后票据释放；owner 已转移后失败的下一跳签发；failed 退避与 queued 取消路径作废票据。
47. Goal 同会话自动续轮消费票据；Goal 兜底新建的 Task、接力后继不继承；办公室与会议不签不消费。
48. 立即发送的新需求明确放弃旧成果：旧交付以 `observe` 登记，可读、可追问，不进审核窗口，不被自动直合或聚合；同跨度自动重试以 `full` 登记。
49. 损坏的 `barrier`、`isolated`、owner 字段清洗后均不可恢复（2A）；旧 Run 被清扫后内存污点仍在，记录仍被隔离（2B）。
50. 非受保护通道（Prompt 单、借调单、无 `dispatchId` 的单）在屏障写失败或无记录时，合入行为与改动前一致。

**对 §7 的映射**

| §7 条目 | P-2 覆盖 |
| --- | --- |
| 连续追加需求 | P-0 已覆盖，P-2 不变 |
| 历史可追溯 | P-1 已覆盖，P-2 不变 |
| 部分失败 | 第 27、28、10 条 |
| 提前返回 | 第 37 条 |
| 文件冲突 | 预警部分：第 38–42 条；「不覆盖现场」沿用现行合入判脏，强制门禁归 P-3 |
| 版本变化（约定 r1→r2） | P-3（D） |
| 中断恢复（审核通过、集成未完成时重启） | P-3（切片 2）。P-2 只覆盖同宿主、审核前的执行恢复：第 7、8、13、48 条 |
| 并发 pending 后领队改公共文件 | P-3（基线受理即冻结） |
| 领队在建树中、子单运行中、已完成未回灌时异常退出 | 第 9、7、8 条 |
| 子单先失败、其余仍执行，领队不被打断 | 第 27、37 条 |
| 审核通过后交付版本变化 | P-3（C v2） |
| 未审、越界、盘点失败时任何自动集成都不能绕过门禁 | P-3（C v2） |
| 审核后应用前重启、应用后记录前重启 | P-3（切片 2） |

#### 5.5.10 不纳入 P-2

sidecar 运行形态的审核战绩；受理多出的索引写入（P-2 只量不优化）；切片 2（宿主重启对账、审核与集成态分开持久化）；跨 Task 收编；失败领队的停止入口（需 UI）；Prompt 协议的 B1；基线受理即冻结；C v2 门禁与展示。

**领队审核五问**：

1. 所有权切换是否逐处按 §5.5.2 的表；
2. 白名单外的路径是否保持现行；
3. 屏障是否覆盖所有不可逆入口，写失败时是否失败关闭；
4. B1 三类文案是否同步，回退态是否逐字节等于改动前；
5. `tools/list` 在会话内是否字节稳定，预算常量是否按实测登记。

### 5.6 P-2 施工记录（2026-12-22）

施工：N基米（临时队员，edit）；复核：Astra（切口 R5、R6）、审码判官（合并代码两轮）；审核与文档：领队。P-2 作为整体提交到 main。

**施工单**

| 单 | 内容 | 结论 |
| --- | --- | --- |
| 2A 契约 | 新字段、纯归约、范围归一、开关解析、类型声明 | 通过 |
| 2B 所有权运行时 | §5.5.0–§5.5.2，含 R6 契约修订 | 补改一轮后通过。首版给 `abandonEarlySpawns` 加了兜底扫描，把 Prompt 单与已在等待的单也撤掉，已删 |
| 2C 工具面与文案 | §5.5.3、§5.5.5、§5.5.6 | 通过 |
| 2D 范围预警与联调 | §5.5.4，跨单第 22、33、37 条的真实联调 | 达标。审核前换了 Run，没有平台审核结论，由领队手工应用 |
| 2E 过渡断言 | 2A 写的「六个 builder 零文本变化」在 2C 落地后失效，换成更强的两态断言 | 通过，手工应用 |
| 2F 合并审查修复 | 见下 | 补改两轮后通过，手工应用 |

**合并审查发现的问题（2F）**

2B 审核时领队只读了关键段落，`runner.ts` 的千余行改动没有逐行读完，下列问题在合并后的独立审查里才发现。四项严重问题都先写出会红的断言再修：

1. 用户换了需求、但新跨度指针写盘失败时，旧需求的交付被当成同一需求接手，会被自动合入。复查又发现限制只在当轮有效，下一轮会忘记。最终按「换需求当时已有的 `dispatchId` 集合」在任务级记住，不影响新需求派出的单。
2. 接手之后会话断线、改走 resume，等待登记随旧会话清空，子单做完却不回灌。
3. 接手事务写失败后，同一派单重发会建出第二张。
4. 新一轮认领之后、执行之前抛异常，任务停在运行中，交接票被占住。

其余一并修复：恢复提示把预测写成事实；等旧建单没有上限，失权与关机时不结束；迟到的异常拒单记到新 Run；屏障没有按实际合入来源写；转接后与 Run 结束后的票据残留；具名拒因写盘失败时丢失；历史隔离记录误拦普通新派；换手时漏放旧 Run 自己的启动句柄。

2F 之后的末次复查：审码判官与 Astra 的模型通道（codex）返回 503，没有跑成；改由大D老师（dsh）做只读静态推演，六项均判关闭，结论「可以提交」，没有提出提交前必修项。跨进程（sidecar 与桌面同时操作同一任务）的极端时序他标为未能确认，依据是认领的持久条件写，没有实测。

**与 §5.5 的偏差**

1. 首次收编发生在首个 MCP 工具调用、会话安装完成或常驻会话回合返回之后，不在 `armDelegateSniffer` 紧后。原因是 MCP 注册会在 `backend.start` 之前同步取上下文快照，在那里收编会让启动失败时 owner 已经转走。因此发送前的恢复提示只能写「正在接手」，实际少于预告时写时间线注记。
2. 隔离记录不阻断新派，只在当前恢复交接的范围内拒绝同键重发；范围外写一条提示。
3. 等旧建单的上限取建树总时限（30 分钟）。
4. 核对通过、没有越界文件时，回灌也写一行「未发现越界文件」，与「无法完整核验」「未声明范围」区分开。
5. 预算与字节：`dispatch_worker` schema 加 344 字节，描述加 42 字节，`leader-full` schema 总字节锁为 15460。
6. 顺带修了 `smoke:monitor-invariants`：比对时剥掉 P-1 加的随机跨度编号；三处故障注入的匹配文本早已与源码不符（一处来自 P-0/P-1，两处来自 `9163e7c`），只更新匹配文本。P-0 与 P-1 收口时没有跑这个脚本。

**集成验证**（主工作区，2A–2F 全部合入后，单独占机串行跑，2026-12-22）

通过：`typecheck`、`build`、`check:architecture`、`check:design -- --check-baseline`、`smoke:stage6`、`smoke:monitor-invariants`、`smoke:dispatch-identity`、`smoke:write-scope`、`smoke:write-scope-runtime`、`smoke:dispatch-ownership`、`smoke:dispatch-runtime`、`smoke:p2-integration`、`smoke:mcp-delegation`、`smoke:prompts`、`smoke:dispatch-ack`、`smoke:delegate`、`smoke:delegate-reject`、`smoke:delegate-followup`、`smoke:delegate-mutation`、`smoke:queue-recovery`、`smoke:run-ownership`、`smoke`、`smoke:lifecycle`、`smoke:continue`、`smoke:retry`、`smoke:goal`、`smoke:goal-guards`、`smoke:family-relay`、`smoke:issue-transfer`、`smoke:sidecar`、`smoke:session-mcp`、`smoke:mcp-ask-user`、`smoke:mcp-ask-user-e2e`、`smoke:pending-followup`、`smoke:inner-council`、`smoke:consult`、`smoke:team-evolution`、`smoke:runtime-analytics`、`smoke:migration`、`smoke:task-service`、`smoke:persistence-lock`、`smoke:turn-model`、`smoke:meeting-investigate`、`smoke:ui`、`smoke:borrow`、`smoke:worktrees`（设 `core.autocrlf=false`）。

- `smoke:worktrees` 在本机默认的 `core.autocrlf=true` 下，`smoke:auto-merge` 的 13a、13b、14e 会失败，2B 合入前同样失败，属换行符环境问题。
- `smoke:borrow` 场景 7 的固定等待是 25 秒，本机贴着上限，时过时不过；`a77585d` 的独立克隆同样超时，放宽等待后两边都通过。
- `smoke:monitor-invariants` 与其他任务抢机器时，在不同位置失败过两次；单独跑两次（队员工作树、主工作区）都通过。
- 没有跑：`smoke:all` 全量。

**遗留**

- 手动应用集成分支时，成员按祖先关系与合入标记识别。经 cherry-pick、squash 或重做提交进入集成分支的子单认不出来，合入不受影响，但该子单之后仍可能被当作可接手。
- 等旧建单的 30 分钟上限与委派收尾预算没有合并计算，极端情况下领队收尾会多等。
- 领队失败后界面没有「停止」入口，保留的子单要逐个停止；补入口属界面改动，须先出原型。
- `takeEarlySpawns` 的无参兼容入口没有固定捕获进入时的 Run；生产调用都传了。
- `failTask` 里 `pushTask` 抛错被隔离后，它承担的其余投影可能被跳过，只留控制台日志。
- 具名拒单的「已送达」标记写盘失败时，同一条拒因可能再回灌一次；P-2 之前就是如此。
- 隔离单的同键拒单只保护紧邻的下一次运行；连续失败两次以上后只提示，不再拦截。
- 已送达且已审核的单不转移归属，自动重试后原样重发会新建，与改动前一致。
- §5.4 的「sidecar 不写审核战绩」「每次受理多出索引写入」仍在。

**B1 指标采集**

已落账：跨度的 `collabProtocol`、归属跨度时长、失败发现延迟、候选重复与确认重复、收编数、隔离数、`dedupHits`，由 `summarizeCollabMetrics` 汇总。目前只有冒烟数据，没有真实使用样本，也没有界面或导出入口，**现在不足以判断是否做 P-3、P-4**。

---

## 6. 度量口径

对比三种方案（现有模式、仅加提醒、开启并行），同一基线与验收标准下分别记录，不混比不同规模的任务。

| 问题 | 指标 | 注意 |
| --- | --- | --- |
| 真能更快交付吗 | `requestSpan` 从用户输入到集成验收完成的**墙钟时间**，人工等待单列 | 与累计工作量分开：三个并行跑五分钟的子单，累计十五分钟、等待约五分钟。`analytics.ts` 现行口径是累加 |
| 提醒是否有用 | 人工抽样标注的可拆需求中，零派单且无合理说明的占比 | 同时抽查小改被过度派单的比例 |
| 受理是否可靠 | 受理后丢单、重复建单、重复回灌、重复应用次数 | 目标为零 |
| 并行是否增加返工 | 越界、真实冲突、降级集成、追问的批次占比 | 区分真实冲突与预警误报 |
| 长回合的代价 | 子单失败发生到领队获知的延迟 | B1 负向指标 |
| 成本是否可接受 | 每个验收通过需求的总用量，含失败与重试 | 用量缺失标为未知，不按零计 |

退出条件：若端到端时长没有改善，或冲突与返工显著增加，保留可见性改进（A、C v1、切片 1），关闭 B2。

---

## 7. 验收红线

**来自原建议（7 条）**

- [ ] 连续追加需求：四个技能 → 单参数调整 → 三个技能。最后一轮重新评估分工，中间小改不强制派单。
- [ ] 历史可追溯：当前批次为空时仍能找到上一批报告；查询失败与无记录显示不同。
- [ ] 部分失败：一单先失败其余继续，恢复后只处理失败单，不重复创建已受理子单。
- [ ] 提前返回：队员在领队工作期间完成，领队不被打断，汇合时结果只出现一次。
- [ ] 文件冲突：两单声明同一公共文件时预警；实际越界或与用户未提交修改冲突时不覆盖现场。
- [ ] 版本变化：约定 r1 更新至 r2，仍按 r1 工作的子单可识别。
- [ ] 中断恢复：审核通过、集成未完成时重启，恢复后继续集成，不重复应用。

**讨论追加（6 条）**

- [ ] 两张并发派单都返回 `pending`，领队随后修改公共文件：子单不会获得未声明的不同基线。
- [ ] 领队分别在建树中、子单运行中、子单已完成未回灌时异常退出：恢复后均有明确处置，无重复建单。
- [ ] 子单先失败、其余仍执行：领队当前工具调用不被打断；汇合后仅失败单先行返回。
- [ ] 同一子单审核通过后交付版本变化：旧审核与旧范围确认不得授权新差异合入。
- [ ] 领队未审、越界或差异盘点失败：所有自动集成路径都不能绕过 B2 门禁。
- [ ] 审核通过后应用前重启、应用后记录前重启：两种场景都能恢复且不重复应用。

---

## 8. 决策状态

| # | 决策 | 状态 |
| --- | --- | --- |
| 1 | 按 P-0 → P-4 立项，先做 P-0 | **用户已确认**（2026-12-21） |
| 2 | P-1 的受理记录落在领队 Task 派单账（复用现有持久化与迁移），不另建独立存储 | 工程决策，领队已定 |
| 3 | B2（并行写入）是否纳入承诺范围 | **用户已确认**（2026-12-21）：暂列灰度目标，以 P-2 的 B1 指标决定是否继续做 P-3、P-4 |
| 4 | A3 时间线事实条默认展开还是折叠 | **用户已确认**（2026-12-21）：默认一句，可展开。派单前仍须先出 HTML 原型 |
| 5 | P-0 收口后是否进入 P-1 | **用户已确认**（2026-12-21）：进入 P-1；P-0 改动授权提交到 main，不推送 |
| 6 | 主工作区被另一项工作占用时 P-1 如何集成 | **用户已确认**（2026-12-21）：另建独立集成工作树与 `p1-integration` 分支，在该分支本地提交、不推送；主工作区里已应用的单 1A 改动由领队撤回 |
| 7 | P-1 何时并回 main、是否进入 P-2 | **用户已确认**：P-1 已提交到本地 main（未推送），进入 P-2 |
| 8 | P-2 逻辑请求标记 | 工程决策，领队已定（§5.5.1）：不新增输入参数，去重有效域跟随所有权；回执补 `dispatchId` 只作对账 |
| 9 | 立即发送不再撤销受理已落账的 MCP 在途单（改为旧 Run 失权、新 Run 收编） | 按 §4.B 退出原因表落地（§5.5.2），收官时向用户说明 |
| 10 | P-2 是否提交、是否进入 P-3 | **用户已确认**（2026-12-23）：提交并推送 P-2；暂不进入 P-3，先积累 B1 真实样本再定 |

---

## 附录：讨论分歧与收敛记录

| 议题 | 领队初稿 | Astra 意见 | 收敛结果 |
| --- | --- | --- | --- |
| B 的定性 | 协议放宽，非新机制 | 反对：缺基线一致性、受理所有权、跨 Run 恢复、集成门禁 | 采纳 Astra；主线改为可见 → 可恢复 → 可控 |
| F4 修复 | `abandonEarlySpawns` 对 MCP 单豁免 | 不够：是受理后的所有权问题 | 受理所有权两切片；领队担心工程膨胀，切片 1 限定为 B1 最小保障 + Astra 追加三项 |
| 子单基线 | 「派单后领队再写的子单看不到」 | 修正：基线在建树后采集，同批可能不同版本 | 改述并立「基线受理即冻结」；领队提出 capture/apply 拆分，Astra 补四项约束并定归 P-3 |
| A1 文案 | 陈述「本次为新增需求」 | 平台不知道消息是不是新需求 | 条件式文案；按消息来源过滤 |
| A3 数据源 | 由建单台账推导 | 受理前拒绝不进台账；`record_round` reason 语义不符 | 受理入口采集 + `record_round` 可选字段 |
| 零派单追问 | 领队提问是否需要更硬机制 | 反对：多烧回合、诱导为派而派 | 不做 |
| C 强制程度 | v1 预警，v2 门禁与 B2 同阶段 | 门禁必须先于 B2；v1 不承诺 glob | 采纳；门禁归 P-3 |
| 集成门禁口径 | 普通模式维持现状，分档收紧 | 同意分档；反对「差异未知也可 pass 放行」 | 三态资格判定；差异不可验证为 `blocked` |
| D 形状 | 家族备注加 `scope: batch`，以 Run 为批次 | 反对：语义不同，批次不能借 Run 生命周期 | 「引用即冻结」+ 备注独立 revision + 宿主生成 `batchId` |
| E 工具合并 | 合并两族，26 → 约 21 | 反对本轮做；别名并存期工具数先增 | 不做；统一回执优先 |
| F 统计单位 | 审核记录补字段 | 一张单多次审核会重复计数 | 三组身份；追问次数不等同返工 |
| 回退原则 | 各阶段开关 | 关闭只阻止新批次，不撤销既有恢复责任 | 写入 §3.1 原则 7 |
| 接口先行（R3） | P-0 文案含「派后转入只读准备验收」 | 与 P-0 不改派后协议冲突，属提前放宽 B1 | 改为派后按现行协议结束回复，汇合后验收 |
| 脏区合入口径（R3） | 标为未查清 | 查清：按整树与交付快照一致性判脏，非路径重叠；判脏后不总是降级集成分支 | 写入 F13、F14；P-3 增四组实测；不以 writeScope 替代写入来源证明 |
| B1 适用通道（R3） | 未限定协议 | 切片 1 只保障 MCP 结构化派单 | 首轮灰度限定 MCP `dispatch_worker` |
| 领队范围声明（R3） | 未给入口 | 需要入口，否则无法检测 | `dispatch_worker` 可选 `leaderWriteScope` |
| A1 来源判别（R3） | 按消息来源区分 | 现有入参不足以判别，需显式 `origin`，未标默认不注入 | 采纳，调用点清单入 §5.1 |
| 后端协议分类（R3） | 认为 agy 走 Prompt 协议 | agy、zcode 实际走 MCP；Prompt 仅 OpenCode 与环境变量强制 | A1 按实际角色与能力判定，文案中立单套 |
| P-1 采集层（R4） | 按「是否到过受理点 × 返回值」四象限结算 | 恢复建单、并发让位、归属失效会被误判；拒因不能读共享队列 | 独占执行内的显式采集上下文，统一结算一次 |
| P-1 账写入（R4） | 条件写、读改写之间零 await | 跨进程仍有丢更新窗口；纯账更新不能走带副作用的推送 | 单事务内读改写；历史事实与当前指针分开；窄通知 |
| 批次边界（R4） | 以收编窗口为界 | 同一回合的提前建单与回合末补建会被切成两批 | 以逻辑回合为界 |
| 审核动作（R4） | 扩展审核记录即可得到两条 | 现行实现按子单就地替换；workVersion 不是交付版本 | 最终裁决口径保留，另存动作历史；交付版本用执行级标识 |
| 顾问冻结（R4） | 冻结名单；倾向可借调即静态暴露 | 暴露资格与动态模式也读实时值；生产中 canConsult 要求名单非空 | 四样一并冻结，接受初始为空的会话限制 |
