// 思考协议表 + 通用档位换算器冒烟（零网络/零密钥/零真机额度）：
// - shared/thinking.ts：协议表 × 档位全量换算、只降不升、自定义梯子解析（逗号/斜杠/竖线/JSON/非法）、
//   模型名推断、后端自带词表优先、agent 显式协议 > CLI 发现 > 推断、ladderFor 优先级
// - 适配器换算入口：claude env（effort+预算）、codex effort（注入发现结果，不真起进程）、
//   agy --effort、dsh env（映射与旧表逐档一致、schema 钳制）
// 用 esbuild 把 pure 面打成 CJS 再测（照 smoke-zcode.mjs 的开头写法）。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
for (const [src, out] of [
  ['src/shared/thinking.ts', 'out/sm-thinking.cjs'],
  ['src/main/backends/claude.ts', 'out/sm-thinking-claude.cjs'],
  ['src/main/backends/codex.ts', 'out/sm-thinking-codex.cjs'],
  ['src/main/backends/agy.ts', 'out/sm-thinking-agy.cjs'],
  ['src/main/backends/pi.ts', 'out/sm-thinking-pi.cjs'],
  ['src/main/backends/workbuddy.ts', 'out/sm-thinking-workbuddy.cjs'],
  ['src/main/backends/dsh-acp.ts', 'out/sm-thinking-dsh.cjs'],
  ['src/main/backends/zcode-config.ts', 'out/sm-thinking-zcode-config.cjs']
]) {
  await build({ entryPoints: [path.join(root, src)], outfile: path.join(root, out), bundle: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent' })
}

const thinking = await import(pathToFileURL(path.join(root, 'out/sm-thinking.cjs')).href)
const claude = await import(pathToFileURL(path.join(root, 'out/sm-thinking-claude.cjs')).href)
const codex = await import(pathToFileURL(path.join(root, 'out/sm-thinking-codex.cjs')).href)
const agy = await import(pathToFileURL(path.join(root, 'out/sm-thinking-agy.cjs')).href)
const pi = await import(pathToFileURL(path.join(root, 'out/sm-thinking-pi.cjs')).href)
const workbuddy = await import(pathToFileURL(path.join(root, 'out/sm-thinking-workbuddy.cjs')).href)
const dsh = await import(pathToFileURL(path.join(root, 'out/sm-thinking-dsh.cjs')).href)
const zcodeConfig = await import(pathToFileURL(path.join(root, 'out/sm-thinking-zcode-config.cjs')).href)

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) failures++
}
const eq = (got, want, label) => ok(JSON.stringify(got) === JSON.stringify(want), `${label}（got ${JSON.stringify(got)}）`)

const LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max']

// ============ 1. 原子归一与强度序 ============
console.log('原子归一 / 强度序：')
eq(thinking.normalizeAtom('None'), 'off', 'normalizeAtom: None → off')
eq(thinking.normalizeAtom('DISABLED'), 'off', 'normalizeAtom: DISABLED → off')
eq(thinking.normalizeAtom('false'), 'off', 'normalizeAtom: false → off')
eq(thinking.normalizeAtom(' Minimal '), 'minimal', 'normalizeAtom: 大小写与空白归一')
const ranks = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultracode'].map((a) => thinking.THINKING_ATOM_RANK[a])
ok(ranks.every((r, i) => i === 0 || r > ranks[i - 1]), '统一强度序单调递增（off<minimal<low<medium<high<xhigh<max<ultra<ultracode）')

// ============ 2. 自定义梯子解析 ============
console.log('parseThinkingLadder：')
eq(thinking.parseThinkingLadder('low, medium, high / xhigh'), ['low', 'medium', 'high', 'xhigh'], '逗号+斜杠分隔')
eq(thinking.parseThinkingLadder('low|medium|high'), ['low', 'medium', 'high'], '竖线分隔')
eq(thinking.parseThinkingLadder('["minimal","high","max"]'), ['minimal', 'high', 'max'], 'JSON 数组（乱序输入按强度升序回）')
eq(thinking.parseThinkingLadder('high low'), ['low', 'high'], '空白分隔（输出按强度升序）')
eq(thinking.parseThinkingLadder('disabled, none'), ['disabled'], '关闭类别名归一并去重')
ok(thinking.parseThinkingLadder('???, 123') === null, '非法 token 全表 → null')
eq(thinking.parseThinkingLadder('lite, standard, heavy'), ['lite', 'standard', 'heavy'], '协议表外的档位名也认（自定义词表，按书写顺序从低到高）')
eq(thinking.parseThinkingLadder('low, turbo, high'), ['low', 'turbo', 'high'], '未知档位夹在已知档之间：按位置排在两者之间')
eq(thinking.parseThinkingLadder('lite, Lite, HEAVY'), ['lite', 'HEAVY'], '未知档位大小写不敏感去重')
ok(thinking.parseThinkingLadder('') === null, '空串 → null')
ok(thinking.parseThinkingLadder('   ') === null, '纯空白 → null')
ok(thinking.parseThinkingLadder('low, high, low') .length === 2, '重复档去重')

// ============ 3. rankOf 已知/未知原子 ============
console.log('rankOf：')
eq(thinking.rankOf('high', ['low', 'high', 'max']), 4, '已知原子取全局序')
const enabledRank = thinking.rankOf('enabled', ['disabled', 'enabled'])
ok(enabledRank > 0 && enabledRank < 2, `未知原子插值：enabled 在 [disabled,…] 中落在 off 之上（${enabledRank}）`)

// ============ 4. 协议表 × 档位全量换算 ============
console.log('每个协议 × 每个档位的换算：')
const expect = (protocolId, level, want, label) => {
  const protocol = thinking.getThinkingProtocol(protocolId)
  const got = thinking.resolveThinkingLevel([...protocol.levels], level, { canDisable: protocol.canDisable === true }).value
  ok(got === want, `${label}: ${protocolId} × ${level} → ${got}${got === want ? '' : `（期望 ${want}）`}`)
}
// glm-5.4 [low,high,max]：关降到 low（有意行为变化），只降不升
expect('glm-5.4', 'off', 'low', 'GLM 5.4 系')
expect('glm-5.4', 'low', 'low', 'GLM 5.4 系')
expect('glm-5.4', 'medium', 'low', 'GLM 5.4 系（只降不升）')
expect('glm-5.4', 'high', 'high', 'GLM 5.4 系')
expect('glm-5.4', 'xhigh', 'high', 'GLM 5.4 系（无超高档就近降）')
expect('glm-5.4', 'max', 'max', 'GLM 5.4 系')
// glm-5.2 [disabled,high,max]：关精确命中注册表 disabled
expect('glm-5.2', 'off', 'disabled', 'GLM 5.2')
expect('glm-5.2', 'medium', 'high', 'GLM 5.2')
expect('glm-5.2', 'max', 'max', 'GLM 5.2')
// glm-legacy [disabled,high]
expect('glm-legacy', 'off', 'disabled', 'GLM 旧版')
expect('glm-legacy', 'low', 'high', 'GLM 旧版（无更低档取最低）')
expect('glm-legacy', 'max', 'high', 'GLM 旧版')
// openai-gpt6 [low..max]：关 → low（有意行为变化：不再发这些模型不支持的 minimal）
expect('openai-gpt6', 'off', 'low', 'GPT-6 系')
expect('openai-gpt6', 'xhigh', 'xhigh', 'GPT-6 系')
expect('openai-gpt6', 'max', 'max', 'GPT-6 系')
// openai-gpt5 [minimal..xhigh]：off → minimal（老模型支持），max 降到 xhigh
expect('openai-gpt5', 'off', 'minimal', 'GPT-5 系')
expect('openai-gpt5', 'max', 'xhigh', 'GPT-5 系（词表顶档 xhigh）')
// claude-effort 全档精确命中（含 off）
expect('claude-effort', 'off', 'off', 'Claude effort')
expect('claude-effort', 'xhigh', 'xhigh', 'Claude effort')
expect('claude-effort', 'max', 'max', 'Claude effort')
// gemini [minimal..xhigh]
expect('gemini', 'off', 'minimal', 'Gemini')
expect('gemini', 'max', 'xhigh', 'Gemini')
// agy-effort [low..xhigh]：和旧 EFFORT_LEVEL 一致
expect('agy-effort', 'off', 'low', 'Antigravity')
expect('agy-effort', 'medium', 'medium', 'Antigravity')
expect('agy-effort', 'max', 'xhigh', 'Antigravity')
// pi-thinking & workbuddy-effort [off,minimal,low,medium,high,xhigh,max]
expect('pi-thinking', 'off', 'off', 'Pi')
expect('pi-thinking', 'xhigh', 'xhigh', 'Pi')
expect('pi-thinking', 'max', 'max', 'Pi')
expect('workbuddy-effort', 'off', 'off', 'WorkBuddy')
expect('workbuddy-effort', 'xhigh', 'xhigh', 'WorkBuddy')
expect('workbuddy-effort', 'max', 'max', 'WorkBuddy')
// deepseek [off,high,max]
expect('deepseek', 'off', 'off', 'DeepSeek')
expect('deepseek', 'low', 'high', 'DeepSeek')
expect('deepseek', 'xhigh', 'high', 'DeepSeek')
expect('deepseek', 'max', 'max', 'DeepSeek')
// kimi [low,high,max]
expect('kimi', 'off', 'low', 'Kimi')
expect('kimi', 'max', 'max', 'Kimi')
// openai-compatible 全集（含 off 与 minimal）
expect('openai-compatible', 'off', 'off', 'OpenAI 兼容兜底')
expect('openai-compatible', 'low', 'low', 'OpenAI 兼容兜底')
expect('openai-compatible', 'xhigh', 'xhigh', 'OpenAI 兼容兜底')
expect('openai-compatible', 'max', 'max', 'OpenAI 兼容兜底')

// 空梯子透传
eq(thinking.resolveThinkingLevel([], 'high').value, 'high', '空梯子原样透传')

// 只降不升（定制梯子）：[off,high] 请求 low 不加码到 high 之外的更高档，也不落回 off
eq(thinking.resolveThinkingLevel(['off', 'high'], 'low').value, 'high', '非关请求排除关闭类原子：[off,high] × low → high（梯内最低思考档）')
eq(thinking.resolveThinkingLevel(['off', 'high'], 'off').value, 'off', '关请求命中关闭类原子')
// canDisable：梯子无关闭档时按 opts 决定字面 off 还是最低档
eq(thinking.resolveThinkingLevel(['low', 'high'], 'off', { canDisable: true }).value, 'off', 'canDisable=true：关请求回字面 off（适配器自己关）')
eq(thinking.resolveThinkingLevel(['low', 'high'], 'off').value, 'low', 'canDisable 缺省：关请求落最低思考档')
// exact / adjusted 标记
ok(thinking.resolveThinkingLevel(['low', 'high', 'max'], 'high').exact === true, '精确命中 exact=true')
ok(thinking.resolveThinkingLevel(['low', 'high', 'max'], 'medium').adjusted === true, '就近降档 adjusted=true')

// ============ 5. 模型名推断 ============
console.log('inferThinkingProtocol：')
const inferId = (model, backend) => thinking.inferThinkingProtocol(model, backend).id
eq(inferId('GLM-5.3', 'zcode'), 'glm-5.4', 'GLM-5.3 → glm-5.4 协议')
eq(inferId('GLM-5.3-Flash', 'zcode'), 'glm-5.4', 'GLM-5.3-Flash → glm-5.4 协议')
eq(inferId('glm-5.2', 'zcode'), 'glm-5.2', 'GLM-5.2 → glm-5.2 协议')
eq(inferId('glm-4.7', 'zcode'), 'glm-legacy', 'GLM-4.7 → glm-legacy')
eq(inferId(undefined, 'zcode'), 'glm-5.4', 'zcode 未给模型名 → glm-5.4（平台默认家族）')
eq(inferId('gpt-6-astra', 'codex'), 'openai-gpt6', 'gpt-6-astra → openai-gpt6')
eq(inferId('gpt-6.1-terra', 'codex'), 'openai-gpt6', 'gpt-6.1-terra → openai-gpt6')
eq(inferId('gpt-5.4', 'codex'), 'openai-gpt5', 'gpt-5.4 → openai-gpt5')
eq(inferId('claude-opus-4-7', 'claude'), 'claude-effort', 'claude-opus → claude-effort')
eq(inferId('sonnet', 'claude'), 'claude-effort', '未命中模型名时按后端 defaultFor（claude）')
eq(inferId('gemini-3.8-flash', 'agy'), 'agy-effort', 'agy 自带词表（transport）：跑 Gemini 模型也不套 Gemini API 的 minimal 档')
eq(inferId('openai/gpt-5.4', 'pi'), 'pi-thinking', 'pi 自带词表（transport）优先于模型名')
eq(inferId('glm-5.3', 'workbuddy'), 'workbuddy-effort', 'workbuddy 自带词表（transport）优先于模型名')
eq(inferId('gpt-6.2-astra', 'claude'), 'claude-effort', 'claude 后端跑非 Claude 模型：仍按 Claude Code 的 effort 词表')
eq(inferId('gpt-6.2-astra', 'dsh'), 'deepseek', 'dsh 自带词表优先于模型名')
eq(inferId('gemini-4-neon-xhigh', 'zcode'), 'gemini', 'zcode 没有自带词表：按模型名推断')
eq(thinking.resolveThinkingLevel(thinking.inferThinkingProtocol('gemini-3.8-flash', 'agy').levels, 'off').value, 'low', 'agy + Gemini 模型选「关」→ low（--effort 收得到）')
eq(inferId(undefined, 'codex'), 'openai-compatible', 'codex 无模型名 → openai-compatible 兜底')
eq(inferId('deepseek-v4-pro', 'dsh'), 'deepseek', 'deepseek-v4-pro → deepseek')
eq(inferId('kimi-k3', 'zcode'), 'kimi', 'kimi-k3 → kimi')
eq(inferId('mystery-model-x', 'zcode'), 'openai-compatible', '完全不认识的模型 → openai-compatible 兜底')

// ============ 6. ladderFor 优先级：agent 显式 > CLI 发现 > 推断 ============
console.log('ladderFor：')
const terra = thinking.ladderFor({ backend: 'codex', model: 'gpt-6.1-terra' }, ['none', 'low', 'medium', 'high', 'xhigh', 'max'])
eq(terra.source, 'cli', '未显式设置时发现结果优先：source=cli')
eq(terra.ladder, ['none', 'low', 'medium', 'high', 'xhigh', 'max'], '发现结果原样作梯子')
const explicitOverCli = thinking.ladderFor({ backend: 'codex', model: 'gpt-6.1-terra', thinkingProtocol: 'custom:low,high' }, ['none', 'low', 'medium', 'high', 'xhigh', 'max'])
eq(explicitOverCli.source, 'agent', 'agent 显式协议压过 CLI 发现结果（用户点了名就听用户的）')
eq(explicitOverCli.ladder, ['low', 'high'], '显式自定义梯子生效')
const explicitProto = thinking.ladderFor({ backend: 'zcode', model: 'whatever-x', thinkingProtocol: 'glm-5.4' }, null)
eq(explicitProto.source, 'agent', 'agent 显式协议：source=agent')
eq(explicitProto.ladder, ['low', 'high', 'max'], 'agent 协议梯子来自协议表')
const custom = thinking.ladderFor({ backend: 'claude', thinkingProtocol: 'custom:low, high / max' }, null)
eq(custom.source, 'agent', '自定义梯子：source=agent')
eq(custom.ladder, ['low', 'high', 'max'], '自定义梯子解析生效')
const badCustom = thinking.ladderFor({ backend: 'claude', thinkingProtocol: 'custom:???' }, null)
eq(badCustom.source, 'inferred', '非法自定义梯子回落模型名推断')
const autoProto = thinking.ladderFor({ backend: 'claude', model: 'claude-opus-4-7', thinkingProtocol: 'auto' }, null)
eq(autoProto.source, 'inferred', 'auto = 按模型名推断')
const inferred = thinking.ladderFor({ backend: 'codex', model: 'gpt-6-astra' }, null)
eq(inferred.ladder, ['low', 'medium', 'high', 'xhigh', 'max'], '无发现结果：按模型名推断梯子')

// ============ 7. claude env ============
console.log('claudeThinkingEnv：')
eq(claude.claudeThinkingEnv('off'), { MAX_THINKING_TOKENS: '0' }, 'off：只发预算 0（现状）')
eq(claude.claudeThinkingEnv('low'), { CLAUDE_CODE_EFFORT_LEVEL: 'low', MAX_THINKING_TOKENS: '4000' }, 'low：effort + 预算 4000')
eq(claude.claudeThinkingEnv('medium'), { CLAUDE_CODE_EFFORT_LEVEL: 'medium', MAX_THINKING_TOKENS: '10000' }, 'medium：effort + 预算 10000')
eq(claude.claudeThinkingEnv('high'), { CLAUDE_CODE_EFFORT_LEVEL: 'high', MAX_THINKING_TOKENS: '20000' }, 'high：effort + 预算 20000')
eq(claude.claudeThinkingEnv('xhigh'), { CLAUDE_CODE_EFFORT_LEVEL: 'xhigh', MAX_THINKING_TOKENS: '26000' }, 'xhigh：effort + 预算 26000（新档）')
eq(claude.claudeThinkingEnv('max'), { CLAUDE_CODE_EFFORT_LEVEL: 'max', MAX_THINKING_TOKENS: '31999' }, 'max：effort + 预算 31999')
eq(claude.claudeThinkingEnv('medium', 'custom:low,high'), { CLAUDE_CODE_EFFORT_LEVEL: 'low', MAX_THINKING_TOKENS: '4000' }, '自定义梯子 medium → low（换算生效）')
eq(claude.claudeThinkingEnv('off', 'custom:off,high'), { MAX_THINKING_TOKENS: '0' }, '自定义梯子含关闭档：off 命中后只发预算 0')
eq(claude.claudeThinkingEnv('medium', undefined, 'gpt-6.2-astra'), { CLAUDE_CODE_EFFORT_LEVEL: 'medium', MAX_THINKING_TOKENS: '10000' }, 'claude 后端跑非 Claude 模型：按 Claude Code 词表换算（medium 不被降成 low）')
eq(claude.claudeThinkingEnv('off', undefined, 'gpt-6.2-astra'), { MAX_THINKING_TOKENS: '0' }, 'claude 后端跑非 Claude 模型选「关」：仍是预算 0')

// ============ 8. codex effort（注入发现结果，不真起进程） ============
console.log('codex effort：')
const terraLadder = ['none', 'low', 'medium', 'high', 'xhigh', 'max']
eq(codex.codexEffortFor('off', terraLadder), 'none', 'gpt-6.1-terra（发现）：off → none（有意行为变化）')
eq(codex.codexEffortFor('medium', terraLadder), 'medium', 'gpt-6.1-terra（发现）：medium 精确')
eq(codex.codexEffortFor('xhigh', terraLadder), 'xhigh', 'gpt-6.1-terra（发现）：xhigh 新档')
eq(codex.codexEffortFor('max', terraLadder), 'max', 'gpt-6.1-terra（发现）：max')
eq(codex.codexEffortFor('off', ['low', 'medium', 'high', 'xhigh', 'max']), 'low', 'gpt-6 系（推断梯子）：off → low（不再发不支持的 minimal）')
eq(codex.codexEffortFor('max', ['low', 'medium', 'high', 'xhigh', 'max']), 'max', 'gpt-6 系：max → 真 max（以前发 xhigh）')
eq(codex.codexEffortFor('off', ['minimal', 'low', 'medium', 'high', 'xhigh']), 'minimal', 'gpt-5 系：off → minimal（老模型支持，现状保持）')
eq(codex.codexEffortFor('max', ['minimal', 'low', 'medium', 'high', 'xhigh']), 'xhigh', 'gpt-5 系：max → xhigh')
eq(codex.codexEffortFor('off', ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']), 'minimal', '未知模型兜底梯子：字面 off 经 codexEffortValue 折算 minimal（现状保持）')
eq(codex.codexEffortFor('xhigh', ['low', 'medium', 'high', 'xhigh', 'max']), 'xhigh', 'gpt-6 系：xhigh 精确（新档）')
// model/list 响应解析
const listPayload = {
  data: [
    { model: 'gpt-6.1-terra', defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'none' }, { reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }, { reasoningEffort: 'xhigh' }, { reasoningEffort: 'max' }], isDefault: false },
    { model: 'gpt-6-astra', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'ultra' }], isDefault: true }
  ]
}
eq(codex.parseCodexModelEfforts(listPayload.data, 'GPT-6.1-TERRA'), ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 'model/list 解析：按模型名大小写不敏感命中')
eq(codex.parseCodexModelEfforts(listPayload.data, undefined), ['low', 'ultra'], 'model/list 解析：无模型名取 isDefault')
eq(codex.parseCodexModelEfforts(listPayload.data, 'gpt-9.9'), null, 'model/list 解析：清单里没有的模型 → null（不拿默认模型的档位冒充探测结果）')
eq(codex.parseCodexModelEfforts([{ id: 'gpt-6.1-slim', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }], 'gpt-6.1-slim'), ['low'], 'model/list 解析：条目只有 id 没有 model 时按 id 命中')
eq(codex.parseCodexModelEfforts([{ model: 'other' }], 'gpt-6.1-terra'), null, 'model/list 解析：无 supportedReasoningEfforts → null')
eq(codex.parseCodexModelEfforts([], 'gpt-6.1-terra'), null, 'model/list 解析：空 data → null')

// ============ 9. agy --effort ============
console.log('agyEffortLevel：')
eq(agy.agyEffortLevel('off'), 'low', 'off → low（旧行为一致）')
eq(agy.agyEffortLevel('low'), 'low', 'low → low')
eq(agy.agyEffortLevel('medium'), 'medium', 'medium → medium')
eq(agy.agyEffortLevel('high'), 'high', 'high → high')
eq(agy.agyEffortLevel('xhigh'), 'xhigh', 'xhigh → xhigh（新档）')
eq(agy.agyEffortLevel('max'), 'xhigh', 'max → xhigh（旧行为一致）')
eq(agy.agyEffortLevel('medium', 'custom:low,high'), 'low', '自定义梯子生效（只降不升）')
eq(agy.agyEffortLevel('high', 'glm-5.4'), 'high', 'agent 显式协议 glm-5.4 在 agy 词表内直接用')
eq(agy.agyEffortLevel('low', 'gemini'), 'low', 'agent 显式协议 gemini × low：minimal 超出 agy 词表 → 回默认梯子 low')

// ============ 9b. pi & workbuddy 换算 ============
console.log('piThinkingLevel / workbuddyThinkingConfig：')
eq(pi.piThinkingLevel('off'), 'off', 'pi: off → off')
eq(pi.piThinkingLevel('xhigh'), 'xhigh', 'pi: xhigh → xhigh')
eq(pi.piThinkingLevel('max'), 'max', 'pi: max → max')
eq(pi.piThinkingLevel('medium', 'custom:low,high'), 'low', 'pi: 自定义梯子只降不升')
eq(workbuddy.workbuddyThinkingConfig('off'), { disableThinking: true }, 'workbuddy: off → disableThinking')
eq(workbuddy.workbuddyThinkingConfig('high'), { effort: 'high' }, 'workbuddy: high → effort high')
eq(workbuddy.workbuddyThinkingConfig('max'), { effort: 'max' }, 'workbuddy: max → effort max')
eq(workbuddy.workbuddyThinkingConfig('medium', 'custom:low,high'), { effort: 'low' }, 'workbuddy: 自定义梯子只降不升')

// ============ 10. dsh env（与旧映射逐档一致 + schema 钳制） ============
console.log('dshThinkingEnv：')
eq(dsh.dshThinkingEnv(undefined), {}, '未设：不注入（模板默认 enabled/max）')
eq(dsh.dshThinkingEnv('off'), { AGENTDECK_DSH_THINKING: 'disabled', AGENTDECK_DSH_EFFORT: 'off' }, 'off：disabled + off')
eq(dsh.dshThinkingEnv('low'), { AGENTDECK_DSH_THINKING: 'enabled', AGENTDECK_DSH_EFFORT: 'high' }, 'low：就近落 high（旧行为一致）')
eq(dsh.dshThinkingEnv('medium'), { AGENTDECK_DSH_THINKING: 'enabled', AGENTDECK_DSH_EFFORT: 'high' }, 'medium：就近落 high（旧行为一致）')
eq(dsh.dshThinkingEnv('high'), { AGENTDECK_DSH_THINKING: 'enabled', AGENTDECK_DSH_EFFORT: 'high' }, 'high：精确')
eq(dsh.dshThinkingEnv('xhigh'), { AGENTDECK_DSH_THINKING: 'enabled', AGENTDECK_DSH_EFFORT: 'high' }, 'xhigh：就近落 high')
eq(dsh.dshThinkingEnv('max'), { AGENTDECK_DSH_THINKING: 'enabled', AGENTDECK_DSH_EFFORT: 'max' }, 'max：精确')
eq(dsh.dshThinkingEnv('off', 'glm-5.4'), { AGENTDECK_DSH_THINKING: 'disabled', AGENTDECK_DSH_EFFORT: 'off' }, '协议无关闭档 + off：canDisable 字面 off → disabled')
eq(dsh.dshThinkingEnv('off', 'custom:disabled,high'), { AGENTDECK_DSH_THINKING: 'disabled', AGENTDECK_DSH_EFFORT: 'off' }, '自定义梯子关闭类原子命中 → disabled')
eq(dsh.dshThinkingEnv('low', 'custom:low,high,max'), { AGENTDECK_DSH_THINKING: 'enabled', AGENTDECK_DSH_EFFORT: 'high' }, '自定义换算值 low 钳回 dsh schema → high（防桥静默销毁）')

// ============ 11. zcode 档位表与回退序列（纯函数面） ============
console.log('zcode 换算：')
eq(zcodeConfig.resolveZcodeLadder(undefined, 'GLM-5.4'), ['low', 'high', 'max'], '目录无条目：GLM-5.4 按模型名推断梯子')
eq(zcodeConfig.resolveZcodeLadder({ modelId: 'GLM-5.3', reasoning: { enabled: true, variants: ['low', 'max', 'high'] } }, 'GLM-5.3'), ['low', 'max', 'high'], '目录声明 variants 优先（原样保留注册表词表）')
eq(zcodeConfig.resolveZcodeLadder(undefined, 'whatever-x', 'glm-5.4'), ['low', 'high', 'max'], 'agent 显式协议优先于模型名推断')
eq(zcodeConfig.resolveZcodeLadder({ modelId: 'GLM-5.3', reasoning: { enabled: true, variants: ['low', 'high', 'max'] } }, 'GLM-5.3', 'glm-5.2'), ['disabled', 'high', 'max'], 'agent 显式协议压过目录 variants（与 ladderFor 同序）')
const selWithLadder = { providerId: 'bigmodel-api', modelId: 'GLM-5.4', options: { reasoningLevel: 'max' }, ladder: ['low', 'high', 'max'] }
eq(zcodeConfig.modelLevelFallbacks(selWithLadder, 'max'), ['max', 'high', 'low', 'xhigh', 'medium', 'enabled', 'minimal', 'disabled', undefined], '回退序列：首选 → 梯内更低档由高到低 → 规范兜尾 → 不带档位')
eq(zcodeConfig.modelLevelFallbacks({ providerId: 'p', modelId: 'GLM-5.3', options: { reasoningLevel: 'low' }, ladder: ['low', 'high', 'max'] }, 'low'), ['low', 'max', 'xhigh', 'high', 'medium', 'enabled', 'minimal', 'disabled', undefined], '首选已是最低思考档：梯内无更低档，兜尾殿后')
eq(zcodeConfig.modelLevelFallbacks({ providerId: 'p', modelId: 'GLM-5.1', options: { reasoningLevel: 'enabled' }, ladder: ['disabled', 'enabled'] }, 'low'), ['enabled', 'max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'disabled', undefined], 'GLM-5.1（disabled/enabled）：关闭类原子不进更低档段（低档被拒不落关闭，兜尾 high 才是注册表真实档）')
eq(zcodeConfig.modelLevelFallbacks({ providerId: 'p', modelId: 'unknown-x' }, undefined), [undefined, 'max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'off', 'enabled', 'disabled'], '无首选：不带档位优先，兜底梯全档由高到低殿后')
eq(zcodeConfig.modelLevelAdjustment(selWithLadder, 'max', 'max'), null, '换算器预期档位：不提示')
eq(zcodeConfig.modelLevelAdjustment(selWithLadder, 'max', 'high'), '思考档位就近调整: max → high', '非预期档位：说明前后')
eq(zcodeConfig.modelLevelAdjustment({ providerId: 'p', modelId: 'GLM-5.1', options: { reasoningLevel: 'enabled' }, ladder: ['disabled', 'enabled'] }, 'low', 'enabled'), null, '命中换算就近档：不提示')
eq(zcodeConfig.modelLevelAdjustment({ providerId: 'p', modelId: 'm', options: { reasoningLevel: 'enabled' } }, undefined, undefined), '思考档位已忽略: enabled（注册表不支持任何档位）', '全被拒：说明档位被忽略')

console.log(failures ? `\n${failures} 项断言失败` : '\n全部通过')
process.exitCode = failures ? 1 : 0
