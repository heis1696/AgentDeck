// Pi Agent CLI (@earendil-works/pi-coding-agent / pi) 适配器（常驻双向 RPC 进程模型）
// 无头交互：pi --mode rpc（stdin/stdout 严格 LF 分隔 JSONL，禁止 node:readline 拆分 U+2028/U+2029）
// 握手：get_state → sessionId/model/contextWindow → prompt/set_thinking_level/abort/compact/get_session_stats
// 隔离注入：--append-system-prompt <tmp.md> + --extension <tmp.mjs>（registerMcpServer / registerProvider）
// 续聊：同一会话复用同一 RPC 进程；跨进程恢复 --session <id>；原生分叉 --fork <id>
// 门面模块：仅转出口定位、模型列表、思考档位、扩展源码与适配器入口，实现位于 ./pi/。
export { resolvePi, parsePiModelsOutput, listPiModels } from './pi/locator'
export { piThinkingLevel } from './pi/thinking'
export { buildPiExtensionSource } from './pi/extension'
export type { PiConnectionPreset, PiExtensionBuildResult } from './pi/extension'
export { createPiBackend } from './pi/backend'
