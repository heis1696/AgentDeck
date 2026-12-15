# 回合内等待后台任务：复现记录（部分完成）

本实验直连当前 `TaskRunner`、`TaskStore`、zcode 适配器，先完成首回合，再以续聊进入等待。R1 是**当前静默上限**的等价静默输入，不是运行 v0.40.0：只能对比结果，不能证明旧版硬上限实现。后台任务登记输出和 TaskOutput started 的事件为 #7–9；编号为本夹具单次运行值。脚本未对输出做归一化。启动、等待、干预均等待状态、事件或请求；超时裁决仍使用真实时钟，因此不能称为确定性夹具。

| 场景 | 旧回合终态事件 | 中断留痕 | 任务 error | 请求（省略首回合 create/subscribe/send） | 后续续聊 | 后台结局 |
|---|---|---|---|---|---|---|
| R1 静默上限 | 无 final/usage | 无 | `等待回合结束超时（1 秒无事件）` | send → stop → close；无 cancelBackgroundTask | 普通 followUp 重启进程并 resume | #8 已登记；完成与迟到通知未验证 |
| R1b 采样 | #12 usage、#14 final `CALLBACK-DONE` | 无 | 无 | send → 至少 10 个资源采样；未请求取消 | 不适用 | #10 `后台任务已完成`，#14 正常收尾 |
| R2 立即发送 | 旧回合无 final/usage；#15–16 属新回合 | #10 `⚡ 已中断当前回合，立即发送新追问` | 瞬时 cancelled：同该留痕；新回合 done 后无 error | send → stop → stop → 新进程 resume/subscribe/send | 是，#12 `starting app-server` | 已登记；未验证迟到通知 |
| R3 主动取消 | 无 final/usage | 无 | 无（undefined） | send → stop → stop → close | 未测试 | 已登记；未验证迟到通知 |
| R4 真空转 | 无 final/usage；#10 工具宽限状态 | 无 | `回合超时（0 分钟无进展，已停止本回合）` | send → stop → stop → close | 未测试 | 已登记；未验证迟到通知 |

R2 仪表捕获到 `expire()` 的 `onFire` 调用一次，旧 `sendTurn` 返回 `回合超时（0 分钟无进展，已停止本回合）`，但任务 error 和事件均未持久化这句；它不是 `sendFollowUpNow` 的返回值。这里 0 分钟来自缩短预算后四舍五入；生产默认工具在途 10 分钟预算扩为 30 分钟，所以借道时按当前工具集合报告 30；若无在途工具则为 10。R3 同样调用 `onFire`，不能把该回调直接当作超时证据。

## 事故对照与时钟

支持领队的「平台先判死」倾向：R1 的旧回合无 final/usage，失败后普通续聊无 ⚡ 留痕并重启 resume，与已知时间线特征相符；但并未从线上取得 task error 和请求序列，也未运行旧版，故不能声称矩阵某行已被证据证明完全吻合。R2 固有 ⚡ 留痕，现场明确没有它，故排除本次事故为该路径；R3 无主动停止事实，R4 的工具在途宽限使其到期晚于用户 20:51:07 的输入，均不支持。R1b 在采样持续时不判死，不符合当时旧版硬上限行为。

当前代码每个线级帧同时续内核和适配器；若 60 秒采样持续且连接存活，二者均不按静默到期。若从 20:47:03.086 最后一个帧起完全无帧，TaskOutput 持续在途时两者默认均约 30 分钟后到期（约 21:17:03），由调度与最后续命的细微顺序决定谁先裁决，不能断言唯一赢家；若不计工具在途，内核约 20:57:03 先到。`toolCallId` 用于识别/去重并配对 started/result；本例有一个在途工具，字段有无不改变获得宽限，但重复 started 时匿名计数可能改变后续宽限退出时机。

## 建议和缺口

I10：后台任务一登记就独立于回合等待态观察并持久化归属、状态与终态，断线/重启区分未知与已取消，不把进程采样当任务进展。M6：取消只走 `releaseWaiter(cause)`，仅真实预算到期走 `expireByIdleBudget()` 并调用超时观察器；保留代际隔离和 stop 幂等。

未覆盖：旧 v0.40.0 硬上限本体、后台台账销账与迟到通知投递、R3/R4 后续续聊；未注入假钟/固定随机源、未逐字节基线化，因此本脚本不是可交付的确定性验收夹具，采样异步时序仍可能抖动。夹具在线级注入 `run_in_background` 和 `TaskOutput(block=true, timeout=600000)` 入参，但尚未断言其逐字节落盘。下一单应先补这些缺口再把此记录升级为结论性矩阵。共享记忆 `agentdeck-bg-wait-block-inside-turn` 已漂移；其“跑完也不唤醒”不能直接套用于本夹具：R1b 人工注入 completed/回调后确实收尾，但这不证明真实服务在 TaskOutput 阻塞时必然发送相同回调。
## 实际运行

- 新脚本连续三次退出码均为 0；未经归一化的 stdout SHA-256 三次均为 `FE61E0F3B5F43A2E3ED6E1430F537A2FF27F429570800C5C76A54643A8BBB20C`。这只能证明这三次输出一致，不能证明时序确定性。此前一次 R4 首回合因预算太短而误超时重试，哈希为 `EC96283D7459EB32BEA7F40BD08F0E5FF20AFD651C44A1F4795D484473CA3627`；现已仅在首回合完成后缩短预算。
- `smoke:zcode-background`、`smoke:lifecycle`、`smoke:long-running-timeout`、`typecheck`、`build` 均通过。
- `smoke:stage6` 执行到 `smoke:prompts` 失败：本机共享 `node_modules/electron` 缺少有效 Electron 安装（`Electron failed to install correctly`）。未修改共享依赖，故阶段六门未通过。