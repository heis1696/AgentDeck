// 应用设置：userData/settings.json
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { CHAT_PALETTES, CONCURRENCY_MAX, CONCURRENCY_MIN, DEFAULT_SETTINGS, SKINS, type AppSettings } from '../shared/types'
import { CONSULT_MODES, MAX_CONSULT_CONFIRM_SECONDS, MIN_CONSULT_CONFIRM_SECONDS } from '../shared/consult'
import { INNER_COUNCIL_MAX_MEMBERS_MAX, INNER_COUNCIL_MAX_MEMBERS_MIN } from '../shared/inner-council'
import { WORKSPACE_RULES_INJECT_CEILING_CHARS, WORKSPACE_RULES_INJECT_MAX_CHARS, WORKSPACE_RULES_INJECT_MIN_CHARS } from '../shared/workspace-rules'
import { MAX_BORROWS_PER_TASK_LIMIT } from '../shared/borrow'
import { atomicWriteJson } from './persistence'
import { isOnboardingState } from '../shared/onboarding'
import { isMemoryBudget } from '../shared/memory-budget'
import { parseAutoCompact } from '../shared/auto-compact'

const file = () => path.join(app.getPath('userData'), 'settings.json')

export function loadSettings(): AppSettings {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<AppSettings> & { squadMaxWorkers?: number }
    // 迁移：0.3.x 的 squadMaxWorkers → workerConcurrency
    const legacy = raw.squadMaxWorkers
    delete raw.squadMaxWorkers
    Reflect.deleteProperty(raw, 'maxHandoffChain')
    if (!['off', 'local', 'native', 'model', 'issue'].includes(raw.composerPrediction ?? '')) delete raw.composerPrediction
    const merged = { ...DEFAULT_SETTINGS, ...raw, ...(legacy != null && raw.workerConcurrency == null ? { workerConcurrency: legacy } : {}) }
    // 设置文件可能被手改或由旧版本写入：界面字号读取时归一化到 [12,16] 整数，非法值回默认
    // （IPC 写入侧已校验，这里兜读取侧——越界值会直接生成 1000px 之类的字号撑爆布局）
    if (!Number.isInteger(merged.uiFontSize) || merged.uiFontSize < 12 || merged.uiFontSize > 16) {
      merged.uiFontSize = DEFAULT_SETTINGS.uiFontSize
    }
    // 聊天渲染配色：缺失或被手改成白名单外的值时回退默认（非法值会让 data-chat-palette 属性选择器全部失配）
    if (!(CHAT_PALETTES as readonly string[]).includes(merged.chatPalette)) {
      merged.chatPalette = DEFAULT_SETTINGS.chatPalette
    }
    // 界面主题同理：非法值会让 data-skin 选择器失配、窗口标题栏取不到配色
    if (!(SKINS as readonly string[]).includes(merged.skin)) merged.skin = DEFAULT_SETTINGS.skin
    if (typeof merged.calmEffects !== 'boolean') merged.calmEffects = DEFAULT_SETTINGS.calmEffects
    // 并发上限读取侧归一化：非法/越界值回退默认，防止手改配置把调度器打穿
    if (!Number.isInteger(merged.concurrency) || merged.concurrency < CONCURRENCY_MIN || merged.concurrency > CONCURRENCY_MAX) {
      merged.concurrency = DEFAULT_SETTINGS.concurrency
    }
    if (!Number.isInteger(merged.workerConcurrency) || merged.workerConcurrency < CONCURRENCY_MIN || merged.workerConcurrency > CONCURRENCY_MAX) {
      merged.workerConcurrency = DEFAULT_SETTINGS.workerConcurrency
    }
    // 新版咨询设置归一化：旧版 settings.json 可能残留 consultEnabled=false，
    // 升级后默认进入 'confirm'（且仅显式配置了 Agent.consultants 才会触发，绝不静默偷跑）
    if (!merged.consultMode || !(CONSULT_MODES as readonly string[]).includes(merged.consultMode)) {
      merged.consultMode = DEFAULT_SETTINGS.consultMode
    }
    if (!Number.isInteger(merged.consultConfirmSeconds) || (merged.consultConfirmSeconds ?? 0) < MIN_CONSULT_CONFIRM_SECONDS || (merged.consultConfirmSeconds ?? 0) > MAX_CONSULT_CONFIRM_SECONDS) {
      merged.consultConfirmSeconds = DEFAULT_SETTINGS.consultConfirmSeconds
    }
    if (!Number.isInteger(merged.maxConsultsPerTask) || (merged.maxConsultsPerTask ?? -1) < 0 || (merged.maxConsultsPerTask ?? 0) > 10) {
      merged.maxConsultsPerTask = DEFAULT_SETTINGS.maxConsultsPerTask
    }
    if (!Number.isInteger(merged.maxCouncilsPerTask) || (merged.maxCouncilsPerTask ?? -1) < 0 || (merged.maxCouncilsPerTask ?? 0) > 10) {
      merged.maxCouncilsPerTask = DEFAULT_SETTINGS.maxCouncilsPerTask
    }
    if (!Number.isInteger(merged.maxCouncilMembers) || (merged.maxCouncilMembers ?? 0) < INNER_COUNCIL_MAX_MEMBERS_MIN || (merged.maxCouncilMembers ?? 0) > INNER_COUNCIL_MAX_MEMBERS_MAX) {
      merged.maxCouncilMembers = DEFAULT_SETTINGS.maxCouncilMembers
    }
    if (typeof merged.borrowEnabled !== 'boolean') {
      merged.borrowEnabled = DEFAULT_SETTINGS.borrowEnabled
    }
    if (!Number.isInteger(merged.maxBorrowsPerTask) || (merged.maxBorrowsPerTask ?? -1) < 0 || (merged.maxBorrowsPerTask ?? 0) > MAX_BORROWS_PER_TASK_LIMIT) {
      merged.maxBorrowsPerTask = DEFAULT_SETTINGS.maxBorrowsPerTask
    }
    if (typeof merged.browserAgentEnabled !== 'boolean') {
      merged.browserAgentEnabled = DEFAULT_SETTINGS.browserAgentEnabled
    }
    if (typeof merged.browserAgentAllowUserTabs !== 'boolean') {
      merged.browserAgentAllowUserTabs = DEFAULT_SETTINGS.browserAgentAllowUserTabs
    }
    // 规则注入预算读取侧归一化：非法/越界值回默认
    if (!Number.isInteger(merged.rulesInjectMaxChars) || (merged.rulesInjectMaxChars ?? 0) < WORKSPACE_RULES_INJECT_MIN_CHARS || (merged.rulesInjectMaxChars ?? 0) > WORKSPACE_RULES_INJECT_CEILING_CHARS) {
      merged.rulesInjectMaxChars = WORKSPACE_RULES_INJECT_MAX_CHARS
    }
    // 有设置但没有进度的老用户，即使清空过看板也不弹引导。
    if (!isOnboardingState(merged.onboarding)) delete merged.onboarding
    if (merged.memoryBudget != null && !isMemoryBudget(merged.memoryBudget)) merged.memoryBudget = null
    if (merged.autoCompact !== undefined) merged.autoCompact = parseAutoCompact(merged.autoCompact, false)
    return merged
  } catch (error) {
    const settings: AppSettings = { ...DEFAULT_SETTINGS, rulesInjectMaxChars: WORKSPACE_RULES_INJECT_MAX_CHARS }
    // 只有确实没有设置文件才标记为首启。损坏或不可读时避免触发自动写盘。
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') settings.onboarding = { version: 1, status: 'pending' }
    return settings
  }
}

export function saveSettings(s: AppSettings): AppSettings {
  // 原子写（唯一 tmp + fsync + rename）：写失败不再留下被截断的 settings.json
  const current = { ...s }
  Reflect.deleteProperty(current, 'maxHandoffChain')
  atomicWriteJson(file(), current)
  return current
}
