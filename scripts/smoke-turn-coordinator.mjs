// 冒烟测试：TurnCoordinator 回合协调器——「派单终局失败单优先让位」顺序契约。
// 固化可选端口 hasSettledDelegationFailure?: () => boolean 的修复契约：
//   1. wantDelegateWait 成立（delegationActive、未 halted、有在途派单子单、有 runDelegationWaitStep）且已有
//      终局失败单时 → 本轮先调用 runDelegationWaitStep，先于 investigate / borrow / consult / council；
//   2. runInvestigateStep 返回 handled:false（调查等待让位）且失败在先 → 下一步先 runDelegationWaitStep，
//      不得先 borrow / consult / council；
//   3. 未提供端口或无失败单 → 保持 investigate → borrow → consult → council → delegate 原顺序。
// 纯内存假 ports（记录调用顺序数组 order），不连 Electron、不读用户数据。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-turn-coordinator')
fs.mkdirSync(bundleDir, { recursive: true })

const bundle = async (source, name) => {
  const outfile = path.join(bundleDir, name)
  await build({
    entryPoints: [path.join(root, source)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18'
  })
  const mod = await import(pathToFileURL(outfile).href)
  return mod.default ?? mod
}

const [coordMod, storeMod] = await Promise.all([
  bundle('src/main/execution/turn-coordinator.ts', 'turn-coordinator.cjs'),
  bundle('src/main/execution/feedback-store.ts', 'feedback-store.cjs')
])
const { TurnCoordinator } = coordMod
const { createRunFeedbackState } = storeMod

let scenario = '(setup)'
const assert = (cond, message, detail) => {
  if (!cond) {
    const suffix = detail === undefined ? '' : `（got ${JSON.stringify(detail)}）`
    throw new Error(`[${scenario}] 断言失败：${message}${suffix}`)
  }
}

const runCoordinator = async (ports) => {
  const coordinator = new TurnCoordinator(ports)
  return coordinator.run({ response: '领队首轮回复', scanTexts: [] })
}

try {
  // A. 优先让位：失败单先行，delegate 先于 investigate
  {
    scenario = 'A 优先让位'
    console.log(`\n[A] ${scenario}：失败单先行，delegate 先于 investigate`)
    const order = []
    let investigatePending = true
    let childrenPending = true // 始终保持 pending：模拟还有在途派单子单
    let failure = true
    let finalizeCount = 0
    let delegateCalls = 0
    const result = await runCoordinator({
      runState: createRunFeedbackState('t_coord_a', 'run_a'),
      transport: 'mcp',
      maxFeedbackTurns: 8,
      isActive: () => true,
      isPendingQuestion: () => false,
      note: () => {},
      syncTurnFeedback: () => {},
      ensureDelegation: async () => true,
      hasPendingDelegationChildren: () => childrenPending,
      hasPendingInvestigate: () => investigatePending,
      hasSettledDelegationFailure: () => failure,
      runDelegationWaitStep: async () => {
        delegateCalls++
        if (delegateCalls === 1) {
          order.push('delegate')
          failure = false // 失败单已回灌
          return { handled: true, response: '失败单先行回灌' }
        }
        childrenPending = false // 后续调用：在途单全部收尾，闭环自然收口
        return { handled: false }
      },
      runInvestigateStep: async () => {
        order.push('investigate')
        investigatePending = false
        return { handled: true, response: '调查结果' }
      },
      finalizeDelegation: async () => {
        finalizeCount++
        return undefined
      }
    })
    console.log(`  order=${JSON.stringify(order)} iterations=${result.iterations}`)
    assert(order[0] === 'delegate', "order[0] 应为 'delegate'", order)
    assert(order.indexOf('delegate') < order.indexOf('investigate'), "'delegate' 应先于 'investigate'", order)
    assert(result.finalText === '调查结果', "finalText 应为 '调查结果'", result.finalText)
    assert(finalizeCount === 1, 'finalizeDelegation 应恰好调用一次', finalizeCount)
    assert(result.abandoned === false, 'abandoned 应为 false', result.abandoned)
  }

  // B. 端口存在但无失败：保持 investigate → delegate 原顺序
  {
    scenario = 'B 端口在但无失败'
    console.log(`\n[B] ${scenario}：保持 investigate → delegate 原顺序`)
    const order = []
    let investigatePending = true
    let childrenPending = true
    const result = await runCoordinator({
      runState: createRunFeedbackState('t_coord_b', 'run_b'),
      transport: 'mcp',
      maxFeedbackTurns: 8,
      isActive: () => true,
      isPendingQuestion: () => false,
      note: () => {},
      syncTurnFeedback: () => {},
      ensureDelegation: async () => true,
      hasPendingDelegationChildren: () => childrenPending,
      hasPendingInvestigate: () => investigatePending,
      hasSettledDelegationFailure: () => false,
      runInvestigateStep: async () => {
        order.push('investigate')
        investigatePending = false
        return { handled: true, response: '调查结果' }
      },
      runDelegationWaitStep: async () => {
        order.push('delegate')
        childrenPending = false
        return { handled: true, response: '子单汇报回灌' }
      },
      finalizeDelegation: async () => undefined
    })
    console.log(`  order=${JSON.stringify(order)} iterations=${result.iterations}`)
    assert(order.length === 2 && order[0] === 'investigate' && order[1] === 'delegate', "order 应为 ['investigate','delegate']", order)
  }

  // C. 调查等待中途被唤醒：investigate 让位后 delegate 紧随其后，borrow/consult/council 不得插队
  {
    scenario = 'C 调查等待中途被唤醒'
    console.log(`\n[C] ${scenario}：delegate 紧跟让位的 investigate，borrow/consult/council 不得插队`)
    const order = []
    let childrenPending = true
    let failure = false
    let delegateCalls = 0
    const result = await runCoordinator({
      runState: createRunFeedbackState('t_coord_c', 'run_c'),
      transport: 'mcp',
      maxFeedbackTurns: 8,
      isActive: () => true,
      isPendingQuestion: () => false,
      note: () => {},
      syncTurnFeedback: () => {},
      ensureDelegation: async () => true,
      hasPendingDelegationChildren: () => childrenPending,
      hasPendingInvestigate: () => true,
      hasPendingBorrow: () => true,
      hasPendingConsult: () => true,
      hasPendingCouncil: () => true,
      hasSettledDelegationFailure: () => failure,
      runInvestigateStep: async () => {
        order.push('investigate')
        failure = true // 调查等待被派单失败唤醒、让位
        return { handled: false }
      },
      runBorrowStep: async () => {
        order.push('borrow')
        return { handled: false }
      },
      runConsultStep: async () => {
        order.push('consult')
        return { handled: false }
      },
      runCouncilStep: async () => {
        order.push('council')
        return { handled: false }
      },
      runDelegationWaitStep: async () => {
        delegateCalls++
        order.push('delegate')
        if (delegateCalls === 1) {
          childrenPending = false
          failure = false
          return { handled: true, response: '失败单先行回灌' }
        }
        return { handled: false }
      },
      finalizeDelegation: async () => undefined
    })
    console.log(`  order=${JSON.stringify(order)} iterations=${result.iterations}`)
    const idxInv = order.indexOf('investigate')
    const idxDlg = order.indexOf('delegate')
    assert(idxInv !== -1, '应至少调用一次 runInvestigateStep', order)
    assert(idxDlg === idxInv + 1, "'delegate' 应紧跟在 'investigate' 之后", order)
    for (const step of ['borrow', 'consult', 'council']) {
      const idx = order.indexOf(step)
      assert(idx === -1 || idx > idxDlg, `'${step}' 不得在 'delegate' 之前被调用`, order)
    }
    assert(result.abandoned === false, 'abandoned 应为 false', result.abandoned)
  }

  // D. 未提供端口：顺序不变
  {
    scenario = 'D 未提供端口'
    console.log(`\n[D] ${scenario}：不传 hasSettledDelegationFailure，保持 investigate → delegate 原顺序`)
    const order = []
    let investigatePending = true
    let childrenPending = true
    const result = await runCoordinator({
      runState: createRunFeedbackState('t_coord_d', 'run_d'),
      transport: 'mcp',
      maxFeedbackTurns: 8,
      isActive: () => true,
      isPendingQuestion: () => false,
      note: () => {},
      syncTurnFeedback: () => {},
      ensureDelegation: async () => true,
      hasPendingDelegationChildren: () => childrenPending,
      hasPendingInvestigate: () => investigatePending,
      runInvestigateStep: async () => {
        order.push('investigate')
        investigatePending = false
        return { handled: true, response: '调查结果' }
      },
      runDelegationWaitStep: async () => {
        order.push('delegate')
        childrenPending = false
        return { handled: true, response: '子单汇报回灌' }
      },
      finalizeDelegation: async () => undefined
    })
    console.log(`  order=${JSON.stringify(order)} iterations=${result.iterations}`)
    assert(order.length === 2 && order[0] === 'investigate' && order[1] === 'delegate', "order 应为 ['investigate','delegate']", order)
  }

  // E. 失败先行但 delegate 步骤未 handled：不得死循环
  {
    scenario = 'E 失败先行但 delegate 未 handled'
    console.log(`\n[E] ${scenario}：delegate 恒返回 handled:false，run 必须正常收口`)
    const order = []
    const childrenPending = true // 恒 pending：失败单无法回灌成功
    const maxFeedbackTurns = 8
    const maxLoopIterations = Math.max(64, maxFeedbackTurns * 4) // 与 TurnCoordinator 内部上限一致
    const result = await runCoordinator({
      runState: createRunFeedbackState('t_coord_e', 'run_e'),
      transport: 'mcp',
      maxFeedbackTurns,
      isActive: () => true,
      isPendingQuestion: () => false,
      note: () => {},
      syncTurnFeedback: () => {},
      ensureDelegation: async () => true,
      hasPendingDelegationChildren: () => childrenPending,
      hasSettledDelegationFailure: () => true,
      runDelegationWaitStep: async () => {
        order.push('delegate')
        return { handled: false }
      },
      finalizeDelegation: async () => undefined
    })
    console.log(`  order=${JSON.stringify(order)} iterations=${result.iterations}`)
    assert(result.iterations < maxLoopIterations, `iterations 应小于迭代上限 ${maxLoopIterations}`, result.iterations)
    assert(result.abandoned === false, 'abandoned 应为 false', result.abandoned)
  }

  // F. 其他通道回灌失败：派单在途就转去等派单，没有在途派单才收尾
  for (const live of [true, false]) {
    scenario = `F 通道回灌失败（${live ? '有' : '无'}在途派单）`
    console.log(`\n[F] ${scenario}`)
    const order = []
    let childrenPending = live
    let investigatePending = true
    await runCoordinator({
      runState: createRunFeedbackState('t_coord_f', 'run_f'),
      transport: 'mcp',
      maxFeedbackTurns: 8,
      isActive: () => true,
      isPendingQuestion: () => false,
      note: () => {},
      syncTurnFeedback: () => {},
      ensureDelegation: async () => true,
      hasPendingDelegationChildren: () => childrenPending,
      hasPendingInvestigate: () => investigatePending,
      runInvestigateStep: async () => {
        order.push('investigate')
        if (order.length === 1) return { handled: false, softFailed: true }
        investigatePending = false
        return { handled: true, response: '调查结果' }
      },
      runDelegationWaitStep: async () => {
        order.push('delegate')
        childrenPending = false
        return { handled: true, response: '子单汇报回灌' }
      },
      finalizeDelegation: async () => { order.push('finalize'); return undefined }
    })
    const want = live ? 'investigate,delegate,investigate,finalize' : 'investigate,finalize'
    assert(order.join(',') === want, `order 应为 ${want}`, order)
  }

  console.log('\n✅ TURN COORDINATOR SMOKE PASSED')
} catch (err) {
  console.error(`\n❌ TURN COORDINATOR SMOKE FAILED: ${err?.message ?? err}`)
  process.exitCode = 1
}
