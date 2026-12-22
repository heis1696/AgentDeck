# 协作调度可见性与安全并行演进方案

> 文档日期：2026-12-21　｜　状态：**P-0 已提交（`15d809e`）；P-1 已并入 main（`8d26f60`），两处遗留的修复在主工作区待提交，记录见 §5.4**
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
| F8 | 回合内可以挂起等待队员 | 回合内无回调唤醒、受空转与工具宽限预算约束；MCP 工具准则是「短平快同步返回，严禁阻塞等子任务」 | `docs/plan/mcp-delegation.md` §3.3；工作区记忆 `agentdeck-workspace-pitfalls` 第 4 条。注：`docs/plan/unified-monitor.md` §19.1 那起事故的归因是旧版 ZCode 硬上限，不能用来证明空转看门狗判停 | 已复核 |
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
- **稳定请求键必须有有效域。** 不能退化为 `to + prompt` 的全局持久去重，否则不同用户需求里有意重复的同一工作会被吞掉。键限定在原请求所属跨度、逻辑派单身份与恢复谱系内；显式新派单与旧请求重试必须可区分。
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
- **`smoke:dispatch-runtime` 断言 21b 偶发失败。** 主工作区复验时第一次跑「持续账写失败」两条断言失败，之后连续 19 次通过，失败那次没有留下细节。该用例的领队任务没有 `continuesFrom`，不经过本次修复的判定；原因未查清，可能是 50 毫秒快答窗口下的时序问题，P-2 动这块时应先把它查实。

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
| 7 | P-1 何时并回 main、是否进入 P-2 | 待用户决定 |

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
