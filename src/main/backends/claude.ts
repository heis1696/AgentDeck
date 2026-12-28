// Claude Code 适配器（一次性进程模型）
// 无头：claude -p --output-format stream-json --verbose --dangerously-skip-permissions
// 事件：system/init(session_id) → assistant(text|tool_use) → user(tool_result) → result(终态+费用)
// 续聊：--resume <sessionId>
// 后台任务（claude 2.1.286 实测）：启动后台 Bash/子代理时，首回合结束吐第 1 个 result（如 "STARTED"）
// 后进程**不退出**——它留在内存等后台任务完成、跑完回调回合，再吐第 2 个 result（真实最终交付）才
// exit；后台子代理场景两个 result 甚至同毫秒背靠背吐出。因此：
// - 台账以 system/background_tasks_changed 为权威全量同步源，task_started/task_updated/task_notification
//   补描述、刷新进展并打状态行；
// - 首 result 时若仍有活跃后台任务 → 进入等待态（心跳续命 runner 看门狗 + 静默/总上限兜底 +
//   completeBackgroundWait 逃生舱），等回调回合的最终 result；
// - 观测过后台任务且台账已清空的双 result → 不立刻收口，等 runner.exited（短宽限兜底）用最后一段 result。
// prompt 走 stdin（claude -p 无位置参数时从 stdin 读）：argv 版在 Windows 撞
// CreateProcess 32767 字符命令行上限，会议上下文随轮次膨胀后 spawn ENAMETOOLONG。
// 门面模块：仅转出口配置环境与适配器入口，实现位于 ./claude/。
export { claudeThinkingEnv } from './claude/thinking'
export { createClaudeBackend } from './claude/backend'
