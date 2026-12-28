import type { ThinkingLevel } from '../../../shared/types'
import type { ZcodeConnection } from '../zcode-transport'
import {
  buildModelSelectionFromCliConfig as buildModelSelection,
  ensureZcodeCliConfig as ensureCliConfig,
  findZcodeBundle as findBundle,
  isReasoningLevelRejection,
  listZcodeModels as listModels,
  modelLevelAdjustment,
  modelLevelFallbacks,
  resolveNodeRuntime as resolveNode,
  zcodeDefaultPaths as defaultPaths,
  zcodeProviderRuntimeEnv,
  type ZcodeModelSelection
} from '../zcode-config'

/** 模型档位回退与 provider 运行时 env 的纯函数面（smoke 直连固化）：尝试序列 / 拒绝识别 / 生效档位说明 / env */
export { isReasoningLevelRejection, modelLevelAdjustment, modelLevelFallbacks, zcodeProviderRuntimeEnv }
export type { ZcodeModelSelection }

export function zcodeDefaultPaths(): string[] {
  return defaultPaths()
}

/**
 * 解析运行 zcode.cjs 的 Node。
 * zcode.cjs 依赖 node:sqlite（Node ≥22.5），而 Electron 内置 Node 是 20.x，
 * 所以必须优先用系统 Node；找不到时退回 process.execPath（大概率会报
 * "No such built-in module: node:sqlite"，错误信息里会带这句提示）。
 */
export function resolveNodeRuntime(preferred?: string): { path: string; source: string } {
  return resolveNode(preferred)
}

export function findZcodeBundle(custom?: string): string | null {
  return findBundle(custom)
}

/**
 * 确保 `~/.zcode/cli/config.json` 存在且带 model 配置（app-server 启动必需）。
 * 优先从 GUI 的 `~/.zcode/v2/config.json` 迁移登录态；已有有效配置则不动。
 */
export function ensureZcodeCliConfig(): { ok: boolean; detail: string } {
  return ensureCliConfig()
}

/**
 * 解析模型引用（{providerId, modelId, options?}，注册表引用）。
 * providerId 取自 v2 provider_config.json 的 providerRules；模型 id 按桌面端目录
 * 归一大小写；reasoning 模型自动带 reasoningLevel（defaultVariant 或 thinking 就近档）。
 * 连接（API 预设）替代旧 runtimeModel 内联凭据：upsert 成 v2 注册表的个人
 * provider 规则后按派生 id 引用（写入发生在 app-server 拉起前，回合内即生效）。
 * bundle 提供时模型目录并入最新内置目录的模型（新上模型否则不在目录里）。
 */
export function buildModelSelectionFromCliConfig(
  modelRef?: string,
  connection?: { name: string; baseURL: string; apiKey: string },
  thinking?: ThinkingLevel,
  bundle?: string | null,
  thinkingProtocol?: string
): ZcodeModelSelection | null {
  return buildModelSelection(modelRef, connection, thinking, bundle, thinkingProtocol)
}

/**
 * 注册表是档位权威：本地目录给的首选被拒（缺档位 / 档位不支持）时按回退序列就近重试；
 * 全部被拒抛首个错误，非档位错误（ModelNotFound 等）原样上抛——那是真实的模型/配置问题。
 * 返回实际生效的 reasoningLevel（不带档位为 undefined）。
 */
export async function setModelWithLevelFallback(conn: ZcodeConnection, sessionId: string, selection: ZcodeModelSelection, thinking?: ThinkingLevel): Promise<string | undefined> {
  let firstRejection: unknown
  for (const level of modelLevelFallbacks(selection, thinking)) {
    const model: ZcodeModelSelection = level === undefined
      ? { providerId: selection.providerId, modelId: selection.modelId }
      : { providerId: selection.providerId, modelId: selection.modelId, options: { reasoningLevel: level } }
    try {
      await conn.request('session/setModel', { sessionId, model })
      return level
    } catch (error) {
      if (!(error instanceof Error) || !isReasoningLevelRejection(error.message)) throw error
      firstRejection ??= error
    }
  }
  throw firstRejection
}

/** zcode 模型目录（Agent 管理的模型下拉用）：cli config 各 provider 的模型键并集 + 默认模型 */
export function listZcodeModels(): { models: string[]; defaultModel?: string } {
  return listModels()
}
