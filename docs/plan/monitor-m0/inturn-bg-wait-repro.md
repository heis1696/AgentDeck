# 回合内后台任务干等：结论性特征矩阵

**结论：支持“平台先判死”，不支持“发送引发中断”。** 现场回灌于 2026-12-15 20:17:49.720 发出，v0.40.0 硬上限于 20:47:49.720 到点；最后活动为 20:47:03.086。用户 20:51:07.781 发“继续”，没有 ⚡ 留痕，约 0.9 秒后出现 `starting app-server`；旧回合无终态，首批后台任务再无完成通知。R0 直接运行 `3d57ff5` 适配器，证明即使资源采样持续，硬上限仍失败，且普通续聊重启并 resume，符合这些可观测特征。R2 实测有 ⚡ 留痕，故与现场不符。现场未提供错误原文或 RPC，不能排除所有其他故障，R0 是最吻合而非唯一可能解释。

## 特征矩阵

每行首回合先正常结束，测试回合共同证据：#7 Bash started、#8 Bash result、#9 `后台任务已启动: fixture background`、#10 TaskOutput started；两条 started 的 `args` 在 `events.jsonl` 与输入 JSON 字符串逐字节相等。表中请求省略首回合，`P`=新进程、`send`=`session/send`、`stop`=`session/stop`、`close`=`session/close`、`resume`=`session/resume`；`续`=后续普通 followUp。编号为本次典型运行。

| 场景 | 旧回合终态 | 中断留痕 | 任务 error 原文 | 请求序列 | 后续续聊 | 后台结局 |
|---|---|---|---|---|---|---|
| R0 旧版+采样 | #10 后无 final/usage | 无 ⚡ | `等待回合结束超时（1 秒）` | send→多次采样→stop→close；无后台 cancel | 续：P→resume→setModel→subscribe→send；#12 starting | 旧台账 1→0；迟到注入后无完成状态，续聊 #17 final |
| R1 当前无帧 | #10 后无 final/usage | 无 ⚡ | `等待回合结束超时（1 秒无事件）` | send→stop→close；无后台 cancel | 续：P→resume→setModel→subscribe→send；#12 starting | 旧台账 1→0；迟到注入后无完成状态，续聊 #17 final |
| R1b 当前+采样 | #13 usage、#15 final `CALLBACK-DONE` | 无 ⚡ | 无 | send→至少 10 次采样；未 stop | 不适用，原回合完成 | #11 `后台任务已完成`；回调正常收尾 |
| R2 立即发送 | #10 后旧回合无 final/usage；#16–17 为新回合 | #11 `⚡ 已中断当前回合，立即发送新追问` | 取消时同 ⚡ 原文；新回合 done 后无 error | send→stop→stop→P→resume→setModel→subscribe→send | 是；#13 starting | #9 登记，迟到完成未测 |
| R3 主动停止 | #10 后无 final/usage | 无 ⚡ | 无（undefined） | send→stop→stop→close | 续：P→resume→setModel→subscribe→send；#11 用户、#12 starting | #9 登记；迟到完成未测 |
| R4 真空转 | #10 后无 final/usage；#11 工具宽限状态 | 无 ⚡ | `回合超时（0 分钟无进展，已停止本回合）` | send→stop→stop→close | 续：P→resume→setModel→subscribe→send；#12 用户、#13 starting | #9 登记；迟到完成未测 |

R0/R1 的旧连接 `close` 实际清空台账并杀进程；无法再让已死进程发帧。因此做两项分开的迟到实验：向捕获的**旧适配器处理器**人工重放 completed、background `turn.started` 和 `OLD-BARRIER`，后者未落盘；再由**新假服务**发送同一旧 taskId 的两帧及 `LATE-BARRIER`（#14）。新回合仍 running、新旧台账均空、没有“后台任务已完成”，随后人为放行的新回合以 `FOLLOWUP-REPLY` 收尾。该实验不代表真实旧进程跨实例投递成功。

## 当前代码与建议

若 60 秒采样持续，线级帧同时续适配器静默上限和内核空转预算，两者都不因任务静默判死；R1b 注入完成/回调后正常收尾。若 20:47:03.086 后零帧且 TaskOutput 始终在途，默认两者均约 30 分钟（21:17:03）到期，先后取决于最后续命及调度；无工具宽限时内核约 20:57:03 先到。`toolCallId` 用于 started/result 去重配对；单个在途工具有无 ID 均有宽限，重复 started 的匿名计数可能改变宽限退出。

R2 的取消借道 `expire()` 确实调用 `onFire`，`sendTurn` 返回 `回合超时（0 分钟无进展，已停止本回合）`，该文案未落任务 error/事件；生产工具在途时预算为 30 分钟，无工具时 10 分钟。I10 应从登记起独立观察、持久化状态与归属，不将进程采样视为任务进展。M6 必须拆开 `releaseWaiter(cause)` 与仅真空转调用的 `expireByIdleBudget()`：否则取消也会被 `onFire` 误报成超时。

## 限制与验证

旧版适配器用 git 从 `3d57ff5` 检出到临时目录（`read-tree` 写临时索引 + `checkout-index`，不改仓库索引），运行在当前 runner 和仿真 app-server 下，非旧版完整应用或真实服务；旧连接迟到帧是处理器重放。计时仍用真实时钟，未固定全部随机源或建立逐字节基线；进程存活、真实跨实例回调及 R3/R4 迟到完成未验证。共享记忆 `agentdeck-bg-wait-block-inside-turn` 已漂移，不能把 R1b 仿真回调结果直接外推为真实服务必然行为。
实跑：`npm run smoke:zcode-inturn-bg-wait` 连续 3 次退出 0（队员隔离工作区 3 次；主工作区改解包方式后 3 次）。stdout 不能逐字节复现：队员报告三次 SHA-256 均为 `AA1ABF18D923F9C792D8ED6DC776754A678DBAF3124804D4D00155D36F96DC79`；主工作区三次中只有一次与之相同，三次各有 R0 一行不同——旧硬上限到点时，请求日志尾部的 `SAMPLE` 与 `session/stop`、`session/close` 的先后是跨进程真实时钟竞态，三次得到三种排列；其余 9 行三次完全一致。stdout 仅投影事件的 seq/kind/text、任务状态和请求，不做其他归一化；脚本断言只看请求是否出现与采样条数下限，不看先后。stdout 稳定与否都不等于确定性证明。`npm run typecheck`、`smoke:zcode-background`、`smoke:lifecycle`、`smoke:long-running-timeout`、`smoke:stage6` 均退出 0；stage6 使用题指定的 Electron stub 环境变量。脚本只要求 git 可访问 `3d57ff5`，不依赖系统 `tar`（`npm run` 在 cmd 下会把 `tar` 解析到 Windows 自带的 bsdtar，解包该临时目录失败；原 `git archive | tar -x` 的写法已因此改为 git 临时索引检出）。