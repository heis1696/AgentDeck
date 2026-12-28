// 阶段接力两协议 mode 专项冒烟（纯本地、不调外部模型 API）：ContinueCall.mode 外层验收面。
// 覆盖四大块：
//   1. 文本协议 <continue mode=...>：缺省不写字段保持旧 phase 行为；phase/context 合法受理；
//      非法取值、漏引号、重复 mode（歧义）整条作废——绝不静默降级成阶段接力推进阶段；
//      末尾锚定/兜底/防复述指纹/围栏救援原语义全保留，mode 与 start/thinking 可并列。
//   2. MCP agentdeck_handoff_phase：受理入参缺省=phase 旧行为（call 不写 mode）；context 受理写入
//      ContinueCall.mode 并传到 validateHandoff/onHandoff；成功反馈区分同阶段（context）与升级（phase）；
//      非法/歧义取值具名拒绝（schema 只是声明，运行时是第二道闸）；awaitingUserQuestion 等旧守卫不回退。
//   3. 提示词同步（防入口互相矛盾）：CONTINUE_BLOCK / buildMcpContinueBlock / 人工按钮 cue /
//      补核 cue / 接收指令 / 持续施工 cue 两通道各自教对 mode，红线（全块唯一 <continue 开标记等）不破。
//   4. MCP 工具 schema：mode 枚举 ['phase','context']、required 不变，顶层描述区分两态。
// 登记见 docs/PROMPTS.md §6「接力 mode」；脚本是独立专项（由领队登记进 smoke 套件）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-relay-mode')
fs.mkdirSync(bundleDir, { recursive: true })
const bundle = async (source, name) => {
  const outfile = path.join(bundleDir, name)
  await build({ entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}

const [protocol, relayTools, definitions, p] = await Promise.all([
  bundle('src/main/delegate/protocol.ts', 'protocol.cjs'),
  bundle('src/main/mcp-delegation-server/tools/relay.ts', 'relay-tools.cjs'),
  bundle('src/main/mcp-delegation-server/definitions.ts', 'definitions.cjs'),
  bundle('src/main/prompts/index.ts', 'prompts.cjs')
])

let failures = 0
const check = (cond, label) => {
  console.log(`  ${cond ? 'OK' : 'FAIL'} ${label}`)
  if (!cond) failures++
}

// ================= 1. 文本协议 parseContinue mode =================
console.log('1. 文本协议 <continue mode=...> 解析：')
{
  const LONG = '阶段2：按 docs/plan.md §5 续做后端适配；阶段1 已完成 shared 契约（src/shared/contracts.ts）；剩余：错误模型与验收测试'

  // 缺省不写 mode：保持旧 phase 行为，call 上不产生 mode 字段
  const legacy = protocol.parseContinue(`<continue start="auto">${LONG}</continue>`)[0]
  check(legacy?.start === 'auto' && legacy?.mode === undefined && !('mode' in legacy), '缺省不写 mode：不产生 mode 字段（旧 phase 行为）')

  // 合法 mode：phase / context，大小写不敏感；可与 start/thinking 并列
  const ctxTail = protocol.parseContinue(`<continue mode="context" start="auto">${LONG}</continue>`)[0]
  check(ctxTail?.mode === 'context' && ctxTail?.start === 'auto' && !ctxTail?.loose, '末尾锚定：mode="context" + start="auto" 受理且不走兜底标记')
  const phaseTail = protocol.parseContinue(`<continue mode='Phase' start="parked">${LONG}</continue>`)[0]
  check(phaseTail?.mode === 'phase' && phaseTail?.start === 'parked', '末尾锚定：mode="Phase" 大小写不敏感归一为 phase，parked 保留')
  const withThinking = protocol.parseContinue(`<continue mode="context" start="auto" thinking="high">${LONG}</continue>`)[0]
  check(withThinking?.mode === 'context' && withThinking?.thinking === 'high', 'mode 与 thinking 并列解析互不干扰')

  // 非法/歧义：整条作废，绝不静默降级成阶段接力（哪怕 start="auto" 也不产生任何接力）
  const rejects = [
    [`<continue reason='mode="phase"' mode="bogus" start="auto">${LONG}</continue>`, '不能从其他属性值取出 mode'],
    [`<continue mode="same" start="auto">${LONG}</continue>`, 'mode="same" 非法取值'],
    [`<continue mode="" start="auto">${LONG}</continue>`, 'mode="" 空值'],
    [`<continue mode=context start="auto">${LONG}</continue>`, 'mode 裸词漏引号'],
    [`<continue mode start="auto">${LONG}</continue>`, 'mode 裸属性名无值'],
    [`<continue mode="context" mode="phase" start="auto">${LONG}</continue>`, '重复 mode 属性（歧义）'],
    [`<continue mode="上下文" start="auto">${LONG}</continue>`, 'mode 中文值']
  ]
  for (const [text, label] of rejects) {
    check(protocol.parseContinue(text).length === 0, `非法/歧义 mode 整条作废：${label}`)
  }

  // 兜底通道：mid-text + 显式 auto 时 mode 随救援带回；非法 mode 时不救援
  const looseCtx = '成果汇报…<continue mode="context" start="auto">阶段2：按 docs/CONSTRUCTION-PLAN.md §5 续做后端适配与错误模型；剩余事项已列</continue>\n\n以上，有问题随时找我。'
  const loose = protocol.parseContinue(looseCtx)[0]
  check(loose?.mode === 'context' && loose?.start === 'auto' && loose?.loose === true, '兜底救援：非末尾显式 auto + mode="context" 一并带回（loose 留痕）')
  check(protocol.parseContinue(`<continue mode="same" start="auto">${LONG}</continue>`.replace('阶段2', '成果…阶段2') + '\n\n收尾').length === 0, '兜底救援：非法 mode 即使显式 auto 也整条作废')

  // parked + context：同阶段停放也受理
  const parkedCtx = protocol.parseContinue(`<continue mode="context" start="parked">${LONG}</continue>`)[0]
  check(parkedCtx?.mode === 'context' && parkedCtx?.start === 'parked', '末尾锚定：mode="context" + parked 受理（同阶段停放）')

  // 防误触：正文裸写 mode="context"（无标记）不构成接力；末尾锚定仍要求标记在末尾
  check(protocol.parseContinue(`讨论：接力可以加 mode="context" 换会话续做。${LONG}`).length === 0, '防误触：裸属性字样无标记不构成接力')
  check(protocol.parseContinue(`${LONG}<continue mode="context" start="auto">简报</continue> 后续正文`).length === 0, '防误触：context 标记不在末尾且分量不足不构成接力（末尾锚定不回退）')

  // 防复述指纹原语义保留：示例同文简报即便带 mode 结构变化也不触发
  const example = p.CONTINUE_BLOCK.match(/<continue[^>]*>[\s\S]*?<\/continue>/)?.[0] ?? ''
  check(example.length > 0 && protocol.parseContinue(example).length === 0, '防复述：协议示例标记原样拒收')
  check(protocol.parseContinueMerged(`前言 <continue mode="context" start="auto">${LONG}</continue>`, `<continue mode="context" start="parked">${LONG}</continue>`)?.start === 'parked', 'merged：多源取最后一个（后者覆盖前者）')
}

// ================= 2. MCP agentdeck_handoff_phase 受理入参 =================
console.log('2. MCP agentdeck_handoff_phase mode 受理：')
{
  const calls = []
  let validateSeen = null
  const makeCtx = (args) => ({
    entry: {
      binding: {
        validateHandoff: (call) => { validateSeen = call; return { ok: true } },
        onHandoff: (call) => calls.push(call)
      }
    },
    runState: { awaitingUserQuestion: false, actions: {}, mcpMutationSeq: 0 },
    snap: { canHandoff: true },
    args
  })
  const ok = (r) => !r.isError && r.payload?.ok === true && r.payload?.accepted === true

  // 缺省不传 mode：call 不写 mode 字段，反馈与旧版逐字一致（phase 升级口径）
  const legacy = relayTools.handoffPhase(makeCtx({ start: 'auto', brief: '阶段2：补齐文档' }))
  check(ok(legacy) && legacy.payload.mode === 'phase' && !('mode' in calls.at(-1)), 'MCP 缺省：call 不写 mode 字段，payload.mode=phase')
  check(legacy.payload.note === '阶段接力已登记（auto）：本回合结束后将自动创建并启动下一阶段新会话，请直接收尾当前回复。', 'MCP 缺省：phase 成功反馈与旧版逐字一致（升级口径）')
  check(legacy.payload.nextStep === legacy.payload.note, 'MCP 缺省：nextStep 与 note 同文')

  // context：call.mode 写入、validate/onHandoff 收到带 mode 的 call、反馈区分同阶段口径
  const ctxCall = relayTools.handoffPhase(makeCtx({ start: 'auto', brief: '剩余：错误模型与验收', mode: 'context' }))
  check(ok(ctxCall) && ctxCall.payload.mode === 'context', 'MCP context：受理且 payload.mode=context')
  check(calls.at(-1)?.mode === 'context' && validateSeen?.mode === 'context', 'MCP context：validateHandoff 与 onHandoff 收到带 mode 的 ContinueCall')
  check(ctxCall.payload.note.startsWith('同阶段上下文接力已登记（auto）') && ctxCall.payload.note.includes('不计完工'), 'MCP context：成功反馈为同阶段口径（不计完工）')

  const parkedCtx = relayTools.handoffPhase(makeCtx({ start: 'parked', brief: '剩余事项', mode: 'context' }))
  check(ok(parkedCtx) && parkedCtx.payload.note.startsWith('同阶段上下文接力已登记（parked）') && parkedCtx.payload.note.includes('停放'), 'MCP context+parked：同阶段停放反馈')

  // 显式 phase：受理并写入（与缺省行为同向，但字段显式）
  const explicitPhase = relayTools.handoffPhase(makeCtx({ start: 'auto', brief: '阶段2', mode: 'phase' }))
  check(ok(explicitPhase) && explicitPhase.payload.mode === 'phase' && calls.at(-1)?.mode === 'phase', 'MCP 显式 phase：受理且 call.mode=phase')

  // thinking + mode 并列
  const withThinking = relayTools.handoffPhase(makeCtx({ start: 'auto', brief: '阶段2', mode: 'context', thinking: 'max' }))
  check(ok(withThinking) && calls.at(-1)?.thinking === 'max' && calls.at(-1)?.mode === 'context', 'MCP：mode 与 thinking 并列受理')

  // 非法/歧义取值：具名拒绝（schema 只是声明，运行时是第二道闸），绝不静默降级推进阶段
  const rejects = [null, 'same', 'Phase', 'CONTEXT', '', 0, true, [], {}]
  for (const mode of rejects) {
    const before = calls.length
    const seenBefore = validateSeen
    const seq = relayTools.handoffPhase(makeCtx({ start: 'auto', brief: '阶段2', mode }))
    const rejected = seq.isError && seq.payload?.accepted === false && seq.payload?.error?.includes('不按 phase 处理')
    check(rejected && calls.length === before && validateSeen === seenBefore, `MCP 非法 mode=${JSON.stringify(mode)}：具名拒绝且不落 call`)
  }
  // 旧守卫不回退：待答输入优先、无资格拒绝（在 mode 校验之前）
  const blocked = relayTools.handoffPhase({ ...makeCtx({ start: 'auto', brief: 'x', mode: 'context' }), snap: { canHandoff: true, relayBlockedByPendingInput: true } })
  check(blocked.isError && blocked.payload.error.includes('待答问题'), 'A4 回归：待答/待发输入优先于新接力（含 context mode）')
  const ineligible = relayTools.handoffPhase({ ...makeCtx({ start: 'auto', brief: 'x', mode: 'context' }), snap: { canHandoff: false } })
  check(ineligible.isError && ineligible.payload.error.includes('不支持阶段接力'), '资格守卫：子任务/办公室/无 Issue 不可接力（含 context mode）')
  const awaiting = relayTools.handoffPhase({ ...makeCtx({ start: 'auto', brief: 'x', mode: 'context' }), runState: { awaitingUserQuestion: true, actions: {}, mcpMutationSeq: 0 } })
  check(awaiting.isError, 'awaitingUserQuestion 回归：提问受理期拒绝接力')
}

// ================= 3. 提示词同步（防入口互相矛盾） =================
console.log('3. 提示词两通道 mode 同步：')
{
  // 文本协议块：教了 mode 且红线不破
  const block = p.CONTINUE_BLOCK
  check(block.startsWith('【阶段接力'), 'CONTINUE_BLOCK：标题前缀保持（smoke-runner 切分指纹）')
  check(block.split('<continue').length - 1 === 1, 'CONTINUE_BLOCK：全块仍只有示例一处 <continue 开标记')
  check(block.includes('mode 属性可选') && block.includes('mode="context"'), 'CONTINUE_BLOCK：教 mode 属性与 context 取值')
  check(block.includes('整条标记作废、不产生任何接力，绝不会按阶段接力处理'), 'CONTINUE_BLOCK：非法/歧义 mode 明确拒绝语义')
  check(block.includes('不计完工') && block.includes('剩余事项'), 'CONTINUE_BLOCK：context 同阶段不计完工 + 简报写明剩余事项')
  check(block.includes('不能拿来绕过空转说明、等待用户、权限审批、暂停或手动停放'), 'CONTINUE_BLOCK：两种 mode 不得绕过空转/等待/审批/暂停/停放')
  check(protocol.parseContinue(block).length === 0 && protocol.parseContinue(`复述：\n${block}\n好的`).length === 0, 'CONTINUE_BLOCK：整块复述仍不触发接力')
  check(block.indexOf('先主动检查是否还有后续阶段') > -1 && block.indexOf('先主动检查是否还有后续阶段') < block.indexOf('阶段进行中、拿不准要不要切会话'), 'CONTINUE_BLOCK：收尾前主动性检查仍在保守默认句之前')

  // 人工按钮 cue：先判断 phase/context，不跳过验收；文本 cue 不写 <continue 字样
  check(p.HANDOFF_CUE.includes('mode="context"') && !p.HANDOFF_CUE.includes('<continue'), 'HANDOFF_CUE：教 context 分支且不写标记字样')
  check(p.HANDOFF_CUE.includes('先核对验收') && p.HANDOFF_CUE.includes('不能用来跳过验收'), 'HANDOFF_CUE：人工入口同样判断、不跳过验收')
  check(p.MCP_HANDOFF_CUE.includes('`mode: "context"`') && p.MCP_HANDOFF_CUE.includes('省略 mode'), 'MCP_HANDOFF_CUE：教 phase（省略 mode）与 context 分支')

  // MCP 接力块：两态口径与文本协议一致
  const mcpBlock = p.buildMcpContinueBlock(true, true)
  check(mcpBlock.includes('mode: "context"') && mcpBlock.includes('不计完工') && !mcpBlock.includes('<continue'), 'buildMcpContinueBlock：教 mode 且零 XML 标记')
  check(p.buildMcpContinueBlock(false, false).includes('mode: "context"'), 'buildMcpContinueBlock：首棒（canConcludeRelay=false）同样教 mode')

  // 接收指令：新会话先核对工作区/修订/未决交付/回执；同阶段后继不重开
  for (const cue of [p.HANDOFF_RECEIVE_CUE, p.MCP_HANDOFF_RECEIVE_CUE]) {
    check(cue.startsWith('【系统·接力接收】') && cue.includes('开工前先核对工作区实际状态') && cue.includes('不要当作新阶段重开'), '接收指令：先核对现场 + 同阶段后继不重开（两通道）')
  }

  // 人工核对 cue：保留既有钉住子串并新增 context 分支
  check(p.RELAY_CHECK_REMAINING_CUE.includes('立即按【阶段接力】协议发起接力'), 'RELAY_CHECK_REMAINING_CUE：既有钉住子串保持')
  check(p.RELAY_CHECK_REMAINING_CUE.includes('mode: "context"') && p.RELAY_CHECK_REMAINING_CUE.includes('mode="context"'), 'RELAY_CHECK_REMAINING_CUE：context 分支两通道写法齐备')

  // 持续施工 cue：两通道各说各的 mode 写法；收官通道不受影响
  const mcpCue = p.continuousRelayCue('mcp')
  const textCue = p.continuousRelayCue('prompt')
  check(mcpCue.includes('mode 用 "context"') && !textCue.includes('agentdeck_handoff_phase'), 'continuousRelayCue：MCP 通道教 mode 用法且不漏工具名')
  check(textCue.includes('mode 为 context 的接力标记') && !mcpCue.includes('接力标记'), 'continuousRelayCue：Prompt 通道教 mode 写法且不串通道')
  const mcpCheck = p.continuousRelayCheckCue('mcp')
  const textCheck = p.continuousRelayCheckCue('prompt')
  check(mcpCheck.includes('三选一') && mcpCheck.includes('mode 用 "context"') && textCheck.includes('mode 为 context'), 'continuousRelayCheckCue：一次补核三选一含 context 分支（两通道）')
  check(!mcpCheck.includes('<relay-conclusion') && textCheck.includes(p.RELAY_CONCLUSION_EXAMPLE), 'continuousRelayCheckCue：文本收官示例只在 Prompt 通道')
}

// ================= 4. MCP 工具 schema =================
console.log('4. MCP 工具 schema：')
{
  const snap = {
    taskId: 't1', title: 't', roleKind: 'leader', workspaceKind: 'repo', workdir: '',
    subordinates: [], consultPeers: [], remainingRounds: 3, currentDepth: 0, maxDepth: 3,
    spawnsSuspended: false, canConsult: false, canInvestigate: false, canAskUser: false,
    canHandoff: true, canConcludeRelay: true, familyNotePermission: 'none'
  }
  const tools = definitions.buildToolDefinitions({ initialSubordinates: [], binding: { getContextSnapshot: () => snap } })
  const def = tools.find((t) => t.name === 'agentdeck_handoff_phase')
  check(!!def, 'handoff_phase 工具注册')
  check(JSON.stringify(def.inputSchema.properties.mode.enum) === JSON.stringify(['phase', 'context']), 'schema：mode 枚举恰为 phase|context')
  check(JSON.stringify(def.inputSchema.required) === JSON.stringify(['start', 'brief']) && def.inputSchema.additionalProperties === false, 'schema：required 与 additionalProperties 不变（mode 可选）')
  check(def.description.includes('mode:"context"') && def.description.includes('不计完工') && def.description.includes('仅当前阶段完成且下一阶段明确'), '顶层描述：缺省 phase 完成口径 + context 同阶段口径并存')
}

console.log(failures === 0 ? '\n全部通过 ✓' : `\n${failures} 项失败 ✗`)
process.exit(failures === 0 ? 0 : 1)
