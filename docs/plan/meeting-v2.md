# 团队会议 v2 施工方案

> 状态：阶段 A、B、C 与可靠性加固已合入工作区并通过自动化验收；阶段 D 已用真实后端开会 6 场，结果见 §9。代码：N基米；方案、验收与监督：Claude大小姐。
> 施工中改变或补充的规则见 §9，与前文冲突时以 §9 为准。
> 视觉基准：`docs/plan/meeting-v2-prototype.html`（阶段 B 严格对齐）。
> 简写：MC = `src/main/meeting-controller.ts`，SM = `src/shared/meeting.ts`。

## 1. 为什么重做

用户实际用过旧版，反馈：角色和流程固定、只能三位队长、极慢、意见统一了也结束不了、打断后后台还在跑、插话后卡死、费用高。

用真实 `MeetingController` 加模拟发言复现（默认 `maxRounds=6`、`maxInnerTurns=3`）：

| 场景 | 结果 | 根因 |
|---|---|---|
| 全员同意，质疑人每次附一条小建议 | 73 次发言、6 轮，未结案 | `recordReview`：agree 但带 objection 时不关闭旧反对，且继续登记新反对 |
| 反对已解决、全员同意，汇报人转述时多一个句号 | 37 次发言、3 轮，未结案 | `mergeEnvelopeObjections` 按 id 或 ref+text 原文匹配，不中就以汇报人名义新登记；其他人无权关闭 |
| 首个发言时点暂停 | 又跑 11 次发言才停 | `pauseRequested` 只在轮首检查，且不对外可见 |
| 一人后端报错 | 整场 `failed` | `run()` 对任一发言异常整场失败 |

读码另查明：创建时只传首行 72 字；纪要摘要取汇报人首次发言前 500 字，盖住决定；`waiting_user` 不能插话也不能审批；`pendingChairNotes` 从无写入。

「插话后会议卡死」**未复现**，必须在阶段 D 用真实后端专门验证，不得写成已修复。

## 2. 不变量

1. **发言有硬上限**：不存在「直到全员同意」的循环。3 人一批最多 8 次（`2N+2`）。
2. **宿主判定结束，不靠模型表态**：没有未决分歧即结案。
3. **小建议永不阻塞结案**。
4. **主持人只归纳，不裁决**。只有分歧各方都接受、或用户裁定，分歧才能关闭。
5. **主持人漏报会被宿主补回**：每条阻塞意见必须被共识或分歧覆盖，没覆盖的自动登记为分歧。
6. **解析失败按保守处理**：回应解析不了算「坚持」；归纳解析不了展示原文交用户，绝不伪造共识。
7. **用户裁定必须标明是裁定**，未决分歧和少数意见原样保留。
8. **暂停后零新派发；停止后零残留执行**。
9. 保留：epoch、`stopState`、`deleting/deleteFailed`、`settleStop`、`terminateTask` 退出证明、发言正文与版本存储、增量上下文、Issue 镜像、会议期间只读、单场 active 限制。

## 3. 流程

```
draft → opening → triage ─┬─（无分歧且无未回应插话）→ concluded
                          └→ rebuttal → verdict ─┬→ concluded
                                                 └→ waiting_user（有分歧，等用户）
```

| 阶段 | 谁 | 并行 | 次数 |
|---|---|---|---|
| opening | 全员，基于**同一份**上下文快照，互相看不到 | 是 | N |
| triage | 主持人 | 否 | 1 |
| rebuttal | 仅分歧涉及的人，每人一次答完自己的全部分歧 | 是 | 0..N |
| verdict | 主持人定稿 | 否 | 0..1 |

- 三份 opening 上下文必须在派发任何一份之前一次性生成。
- triage 后若没有分歧但有未回应的插话，跳过 rebuttal，直接走一次 verdict。
- verdict 输出不能关闭分歧。状态只由宿主按 rebuttal 结果计算：涉及的各方全部 `accept` 建议 → `resolved`；否则 `open`。
- verdict 期间又来插话：不自动再跑，进 `waiting_user`，标明有几条未回应。
- opening 至少 2 份有效才继续，缺席者写入 `absentees`；不足 2 份进 `waiting_user`，`stopReason='insufficient_speeches'`，继续时只补跑缺席者。
- **并发失败兜底**：opening / rebuttal 中失败的成员，等本批全部落定后**串行**自动重试一次（同账号并发被限流是真实发生过的）。仍失败按缺席或「坚持」处理。
- 主持人失败：自动重试一次，仍失败则改由下一位有有效 opening 的成员归纳，并记录换人；再失败进 `waiting_user`，展示各方原文。

### 继续（resume）
- 从持久化的 `stage` 续跑，不重做已完成的发言。
- 已有结论且用户补充了插话：只跑一次 verdict（`round+1`），逐条回应插话并更新结论。
- 因发言上限停下：继续时追加一批额度（`N+2`），界面先显示会追加多少。

### 预算
- `maxSpeeches` 默认 `2N+2`，每次派发前检查，自动重试不计入但计入用量。
- `maxDurationMs` 默认 60 分钟，按累计活跃时间 `activeMs` 落盘计算，继续不清零；每次派发前检查。
- `maxTokens` 可选，不设默认值（没有实测依据，不编数字）。达到即停。
- 触顶进 `waiting_user`，`stopReason='budget'`，已有内容照常可看、可采纳。

## 4. 共享契约（阶段 A 必须原样实现，阶段 B 依赖）

```ts
export const MEETING_FLOW_VERSION = 2 as const
export const MEETING_MIN_PARTICIPANTS = 2
export const MEETING_MAX_PARTICIPANTS = 5

export type MeetingStage = 'opening' | 'triage' | 'rebuttal' | 'verdict'
// 旧值保留，仅供历史记录可读
export type MeetingRole = 'host' | 'member' | 'reporter' | 'critic' | 'designer'
export type MeetingTurnPhase = MeetingStage | 'report' | 'challenge' | 'defense' | 'synthesis'
export type MeetingStopReason = 'converged' | 'no_progress' | 'budget' | 'failed'
  | 'user_ruling' | 'needs_decision' | 'user_pause' | 'insufficient_speeches'

// MeetingParticipant 增加
focus?: string            // 用户给这位成员写的关注点，最长 500 字

export interface MeetingDispute {
  id: string              // 宿主分配 D1、D2…，整场稳定
  question: string
  positions: Array<{ agentId: string; stance: string; evidence?: string }>
  recommendation?: string // 主持人建议，不是裁决
  consequence?: string    // 不决定的后果
  status: 'open' | 'resolved' | 'ruled'
  responses?: Array<{ agentId: string; verdict: 'accept' | 'hold'; reason: string; turnId?: string }>
  ruling?: MeetingRuling
}
export interface MeetingRuling {
  choice: 'recommendation' | 'position' | 'custom'
  agentId?: string        // choice='position' 时必填，必须在 positions 内
  text: string            // 宿主写入最终生效的文字；custom 时来自用户
  at: number
}

export interface MeetingChairResponse {
  turnId: string
  verdict: 'adopted' | 'declined' | 'noted' | 'unanswered'
  reason: string
}

// MeetingMinutes 增加（全部可选，旧纪要照常可读）
headline?: string
outcome?: 'consensus' | 'user_ruling' | 'unresolved'
disputes?: MeetingDispute[]
suggestions?: string[]
chairResponses?: MeetingChairResponse[]
absentees?: Array<{ agentId: string; reason: string }>

export interface MeetingUsageSummary {
  totalTokens: number; costUsd: number
  tokensReported: boolean; costReported: boolean  // 任一成员没上报即 false，界面显示「至少」
}

// Meeting 增加
flow?: 2                  // 缺省 = 旧会议
brief?: string            // 完整议题；topic 只作标题
stage?: MeetingStage
currentTurns?: MeetingCurrentTurn[]   // 在途发言；currentTurn 保留，取第一项
pauseRequested?: boolean
pendingExits?: string[]   // 停止中尚未确认退出的 agentId
disputes?: MeetingDispute[]
speechCount?: number
maxSpeeches?: number
maxTokens?: number
activeMs?: number
usage?: MeetingUsageSummary

// MeetingCreateInput 增加
brief?: string; maxSpeeches?: number; maxTokens?: number
```

### IPC / preload / contracts
| 方法 | 通道 | 语义 |
|---|---|---|
| `rule(id, disputeId, { choice, agentId?, text? })` | `meetings:rule` | 仅 `waiting_user`。最后一条分歧裁定后自动结案，`outcome='user_ruling'` |
| `adopt(id)` | `meetings:adopt` | `active` 或 `waiting_user`：先严格停掉在途执行，确认退出后按当前结论结案 |
| `interject(id, note)` | 已有 | 放开到 `active` 与 `waiting_user` |

- `adopt` 时若还没有归纳：用已完成的 opening 生成纪要，`headline` 写明「主席提前散会，尚未归纳」，不编造决定。
- `adopt` 的停止若失败：保留 `stopState='failed'`，不得显示为已结案。
- 创建时 `brief` 缺省由宿主从 Issue 对应任务的 `prompt` 补上，两个入口因此都能拿到完整议题。
- IPC 继续接受旧角色：`reporter → host`，其余 → `member`；没有 host 时第一位当 host；多个 host 拒绝。
- 参会资格：非系统 Agent、非 dsh，不要求队长；2～5 位且不重复。

## 5. 提示词与解析

位置：文案在 `src/main/prompts/meeting.ts`，解析放新文件 `src/main/meeting-protocol.ts`（纯函数，可被 smoke 直连）。沿用现有约定：示例必须是合法实例，不出现 `|` 占位；引用材料声明为数据；会议期间只读。

用户内容分两处放，**不能**再混进「不是指令」的引用块：
- `brief`、`focus`、未回应的插话 → 独立的「主席要求」段，插话带 turnId，要求逐条回应。
- 其他成员的发言 → 继续用 `meetingData` 包裹。

各阶段结尾输出一个 json 代码块：

```jsonc
// opening
{"position":"一句话立场","blocking":["不解决就不能采纳的问题"],"suggestions":["可选建议"]}
// triage；covers 引用宿主给阻塞意见分配的编号 B1、B2…
{"headline":"","consensus":[{"text":"","covers":["B1"]}],
 "disputes":[{"question":"","covers":["B2"],"positions":[{"agentId":"","stance":"","evidence":""}],"recommendation":"","consequence":""}],
 "suggestions":[],"actionItems":[{"title":"","owner":"","acceptance":[]}],"openQuestions":[],
 "chairResponses":[{"turnId":"","verdict":"adopted","reason":""}]}
// rebuttal
{"responses":[{"id":"D1","verdict":"accept","reason":""}]}
// verdict：同 triage 去掉 disputes 与 covers，consensus 为字符串数组
```

- opening 解析失败：保留正文，视为一条编号阻塞意见「该成员未按格式给出立场，请主持人阅读原文」。
- `positions` 少于 2 方，或 agentId 不在与会名单：剔除无效项；剔除后不足 2 方的分歧仍保留并交用户，不丢弃。
- triage 输出坏 JSON：同会话要求重发一次（计入自动重试）。

旧提示词和 `parseStance` / `parseObjections` / `parseEnvelope`：全仓 grep 后，若只剩 smoke 引用，连同对应断言一起改写或删除，并同步 `docs/graph/INVENTORY.md`、`docs/PROMPTS.md`。`stripMeetingTags` 仍要用于旧发言显示和镜像，保留。

## 6. 旧数据

- 索引 schema 仍为 1，新字段全部可选。
- 旧会议（无 `flow`）全部可读，已结束的不变。
- 旧的 `draft` / `failed` / `waiting_user` 会议在启动或继续时就地升级为 v2：角色按上面规则映射，从 opening 开始，旧发言作为历史材料带入。
- 重启恢复：`active` → `waiting_user`，保留 `stage`；清空 `currentTurns` 与 `pauseRequested`。

## 7. 分阶段施工

| 阶段 | 内容 | 写入范围 |
|---|---|---|
| A 后端 | §3～§6 全部，含 smoke | `src/shared/{meeting,contracts}.ts`、`src/main/meeting-*.ts`、`src/main/prompts/meeting.ts`、`src/main/ipc/meetings.ts`、`src/main/index.ts`（仅会议接线）、`src/preload/index.ts`、`scripts/smoke-meeting*.mjs`、`scripts/smoke-prompts.mjs`、相关文档；renderer 只允许补标签映射使类型通过 |
| B 界面 | 创建表单、详情页、浮窗卡片，对齐原型 | `src/renderer/**`、`scripts/smoke-ui-*meeting*.mjs`、`scripts/smoke-meeting-ui-data.mjs` |
| C 脑内会议 | 次轮全失败仍显示「已完成」；纪要给的 reportId 读不出 | `src/main/inner-council.ts`、`src/main/prompts/council.ts`、`src/main/mcp-delegation-server.ts`、`scripts/smoke-inner-council.mjs` |
| D 验收 | 独立审码；真实后端试开，专测插话、暂停、停止、费用 | 无 |

A 合入后 B、C 并行。不提交、不推送、不改 `package.json` 版本号；CHANGELOG 写在 `Unreleased` 下。

## 8. 阶段 A 验收场景（用真实 controller 加模拟发言）

1. 3 人无分歧：恰好 4 次发言，`concluded` / `consensus`。
2. 3 人全带小建议：仍是 4 次，建议全部保留。
3. 有分歧且各方接受建议：不超过 8 次，结案。
4. 有分歧且一方坚持：不超过 8 次，`waiting_user` / `needs_decision`；`rule` 后结案为 `user_ruling`，少数意见仍在。
5. 主持人漏掉一条阻塞意见：宿主补登为分歧。
6. opening 三人同时在途；三份输入的来源发言集合完全相同。
7. 在途时暂停：状态立即可见，之后零新派发，已完成的发言保留。
8. 在途时停止：全部成员收到终止，`pendingExits` 逐个清空；一人终止失败时不显示停止成功，可重试。
9. opening 中一人失败：串行重试一次；仍失败时其余两人继续，记入 `absentees`。
10. 三人中两人失败：`waiting_user`，继续时只补跑这两人。
11. 主持人失败：换人归纳；都失败则进 `waiting_user`，不产生假共识。
12. 每个阶段各插话一次：都不死锁；下一步输入的「主席要求」段包含原文与 turnId；漏答标 `unanswered`。
13. `waiting_user` 时插话再继续：只多 1 次发言。
14. `adopt` 分别在 opening 在途、`waiting_user` 时调用：都能结案，无残留执行。
15. 发言、时长、token 三种上限各触发一次；继续后时长不清零。
16. 每个阶段中途重启：恢复后从该阶段继续，不重做已完成发言。
17. 旧会议：已结束的可读；旧 `waiting_user` 可升级继续。
18. 完整 `brief`（多行、超过 72 字）出现在每位成员的 opening 输入中。
19. 2 人和 5 人各跑通一次；1 人、6 人、重复成员、dsh 被拒。

必须通过：`npm run typecheck`、`npm run build`、`npm run smoke:stage6`、`smoke:prompts`、`check:architecture`，以及 `package.json` 中全部 `smoke:meeting*`（`meeting-real` 与 `meeting-release` 除外）和 `smoke:consult`。

## 9. 施工中的变更

- **阻塞意见须由提出者确认**：被共识覆盖的阻塞意见并入 rebuttal 请提出者回应，`accept` 才算解决，否则转为分歧。全部确认且无分歧、无未回应插话时直接结案。纪要用 `blocking` 记录每条的去向。
- **继续时自动补额度**：发言次数补到够做本次要做的事；时长补 20 分钟；token 按创建时的上限再补一份。没有新内容时拒绝继续，不白花发言。
- **时长上限按定时器生效**，成员永不返回时也能收口。
- **停止不依赖落盘**：先关内存准入闸并终止成员，再写状态。调度器退出与成员退出分开确认。
- **等待用户时保留会话**，停止、散会、删除、结案时才销毁。只有明确的「会话不存在」才重建并重发全量，判定见 `src/main/session-errors.ts`。
- **散会意图持久化**（`stopIntent`）：散会途中重启会继续散会，不会变成取消。

- **需要用户拍板的分歧**（`needsChair`）：不进入 rebuttal，成员一致也不能关闭，必须由用户裁定。主持人漏标时由宿主按建议文字兜底识别。
- **暂停时会话释放较慢**：发言都已返回时后台有界复查，不立刻判为停止受阻；真正的停止、散会、删除仍须严格确认退出。

### 真实后端试开记录（2026-12-23）

- 6 场，覆盖 pi、codex、agy、zcode、claude：正常开完、插话加暂停加继续、途中停止、途中散会，以及修复后复测 2 场。
- 停止 3.3 秒、途中散会 2.5 秒，成员进程零残留；工作目录未被成员改动。真实 503 出现 2 场，重试或换主持人后完成。
- 三人会议用满 8 次发言约 2.5～6 分钟，约 32 万 tokens（不含缓存读取），主要是成员读代码与各 CLI 自带上下文。

### 尚未验证

OpenCode 与 WorkBuddy 的真实会议；2 人和 5 人的真实会议；大型仓库下的用量，因此 token 上限仍不设默认值。
