// Antigravity CLI (agy) 适配器（一次性进程模型）
// 无头：agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions
// prompt 走 stdin NDJSON（{"event":"user","message":{"content":"..."}}）：
//   实测 agy -p 只接命令行参数不读管道，走 --input-format stream-json 既免去 Windows
//   CreateProcess 32767 字符上限（ENAMETOOLONG），又能按 EOF 干净退出单回合进程。
// 事件：init(conversation_id) → step_update(agent_response|tool) → result(status+response+累计usage)
// 续聊：--resume <conversationId>（与 --conversation 等价）
// 用量：result.usage 是整段会话累计值，续聊时会重复算前轮；本轮真实用量由各 DONE step_update.usage 汇总。
// 门面模块：仅转出口配置工具与适配器入口，实现位于 ./agy/。
export { agyEffortLevel, hasExplicitEffort } from './agy/thinking'
export { resolveAgy, parseAgyModelsOutput, listAgyModels } from './agy/locator'
export { createAgyBackend } from './agy/backend'
