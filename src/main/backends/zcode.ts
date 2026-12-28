// ZCode 后端适配器：spawn `zcode app-server --stdio`，讲 "ZCode Protocol"。
// 协议要点（逆向自 zcode.cjs 0.16.3，2026-08 实测；3.12.3 复核，2026-09）：
//   - 换行分隔 JSON。请求 {id,method,params}，响应 {id,result|error}，通知 {method,params}
//   - 模型不随 create/resume 传（strict schema，create 带了执行期也带不住 options）：
//     统一在会话建立后走 session/setModel {sessionId, model:{providerId, modelId,
//     options?:{reasoningLevel}}}，reasoning 模型必须带 level（报 "Reasoning level is
//     required"）；旧 runtimeModel 内联块已整体移除，传了报 Unrecognized key。
//     resume 后无条件 setModel（钉选或目录默认）——旧协议会话的历史模型在新注册表
//     里不可解析，缺了这步回合报 "Select a model before continuing"
//   - session/create 会先收到服务端请求 session/requestRuntimePreferences（必须应答扁平对象）
//   - session/subscribe {sessionId, deliveryKind:"desktop-continuous"} 开启事件推送
//   - session/send {sessionId, content} 派发提示词
//   - 事件流：session/event（含 model.streaming 文本增量、回合终态）、
//             state.updated（会话状态机）、v4/telemetry/event（turn.terminal 等）
//   - 内置 provider 目录（3.19.1 复核，2026-11）：裸启动的 CLI 自行推导目录路径会卡在旧版本
//     （新模型不存在，setModel 报 "Provider Registry 中不存在 Model"），必须像桌面端一样经
//     环境变量显式传入（zcodeProviderRuntimeEnv）；模型档位词表无法查询，setModel 被注册表以
//     档位理由拒绝时按回退序列重试（setModelWithLevelFallback）
// 门面模块：仅转出口配置工具与适配器入口，实现位于 ./zcode/。
export {
  buildModelSelectionFromCliConfig,
  ensureZcodeCliConfig,
  findZcodeBundle,
  isReasoningLevelRejection,
  listZcodeModels,
  modelLevelAdjustment,
  modelLevelFallbacks,
  resolveNodeRuntime,
  zcodeDefaultPaths,
  zcodeProviderRuntimeEnv
} from './zcode/config'
export { mergeTurnTexts } from './zcode/turn-state'
export { parseZcodeContextUsage } from './zcode/usage'
export { createZcodeBackend } from './zcode/backend'
// 首条消息的回合等待由 start 的调用方（runner）通过 onTurnEnd 接收
export type { BackendSessionEvents } from './types'
