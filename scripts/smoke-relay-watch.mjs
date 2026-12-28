// 防空转判据与资源投影模拟回放专项（纯本地，不调用真实远端、不改用户真实任务）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-relay-watch-'))

try {
  const bundleDir = path.join(tmp, 'bundle')
  fs.mkdirSync(bundleDir, { recursive: true })
  const bundle = async (entry, outName) => {
    const outfile = path.join(bundleDir, outName)
    await build({
      entryPoints: [path.join(root, entry)],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      external: ['electron'],
      logLevel: 'silent'
    })
    return import(pathToFileURL(outfile).href)
  }

  const [{ TaskStore }, { TaskService }, { evaluateRelayWatch }, { buildRelayArchive, relayChain }, { recordRelayInput }, { resolveTransferTask }] = await Promise.all([
    bundle('src/main/store.ts', 'store.cjs'),
    bundle('src/main/task-service.ts', 'task-service.cjs'),
    bundle('src/main/relay-watch.ts', 'relay-watch.cjs'),
    bundle('src/main/relay-archive.ts', 'relay-archive.cjs'),
    bundle('src/main/runner/relay-input.ts', 'relay-input.cjs'),
    bundle('src/main/transfer.ts', 'transfer.cjs')
  ])

  const makeEnv = (name) => {
    const dir = path.join(tmp, name)
    const store = new TaskStore(dir)
    const service = new TaskService({ store })
    const create = (prompt, fields = {}) => service.create({ title: prompt.slice(0, 32), prompt, workdir: dir, backend: 'disabled', ...fields })
    const step = (task, brief, start = 'auto') => service.resolveHandoffTask({ sourceTaskId: task.id, issueId: task.issueId, brief, start }).task
    const addEdit = (taskId, file, runId = 'r1', additions = 3, deletions = 1) => {
      store.appendEvent(taskId, {
        ts: Date.now(), kind: 'tool', text: 'Edit', execution: { runId },
        data: { phase: 'result', ok: true, edit: { file, additions, deletions }, toolId: `ed_${Math.random()}` }
      })
    }
    const addVerify = (taskId, cmd, ok, runId = 'r1') => {
      store.appendEvent(taskId, {
        ts: Date.now(), kind: 'tool', text: 'Bash', execution: { runId },
        data: { phase: 'result', ok, args: { command: cmd }, preview: ok ? 'passed' : 'failed', toolId: `vf_${Math.random()}` }
      })
    }
    const addRead = (taskId, file, runId = 'r1') => {
      store.appendEvent(taskId, {
        ts: Date.now(), kind: 'tool', text: 'Read', execution: { runId },
        data: { phase: 'result', ok: true, args: { file_path: file }, preview: 'contents', toolId: `rd_${Math.random()}` }
      })
    }
    const addTool = (taskId, cmd, ok = true, runId = 'r1') => {
      store.appendEvent(taskId, {
        ts: Date.now(), kind: 'tool', text: 'Bash', execution: { runId },
        data: { phase: 'result', ok, args: { command: cmd }, preview: ok ? 'completed' : 'failed', toolId: `tl_${Math.random()}` }
      })
    }
    const addReview = (taskId, verdict, childId = 'c1', note = '核验', runId = 'r1') => {
      store.appendEvent(taskId, {
        ts: Date.now(), kind: 'status', type: 'agentdeck.action', text: note, execution: { runId },
        data: { action: { kind: 'review', of: '#1', verdict, note, childId } }
      })
    }
    const addUserRev = (taskId, text, runId) => recordRelayInput(store, () => {}, taskId, text, runId ? { runId } : {}, undefined, 'user')
    const addSystemInput = (taskId, text, runId) => recordRelayInput(store, () => {}, taskId, text, runId ? { runId } : {}, undefined, 'system')
    const archiveOf = (taskId) => {
      const t = store.get(taskId)
      const route = relayChain(t, new Map(store.list().map((item) => [item.id, item])))
      return buildRelayArchive(route, new Map(store.list().map((item) => [item.id, item])), (id, after, limit) => store.readEvents(id, after, limit))
    }
    return { dir, store, service, create, step, addEdit, addVerify, addRead, addTool, addReview, addUserRev, addSystemInput, archiveOf }
  }

  // 1. 模块纯度与类型导入边界检查
  {
    const src = fs.readFileSync(path.join(root, 'src/main/relay-watch.ts'), 'utf8')
    assert.ok(!/\b(?:node:fs|node:child_process|electron)\b/.test(src), 'relay-watch.ts 不含 fs/child_process/electron 依赖')
    assert.match(src, /import type \{ RelayArchive \} from '\.\/relay-archive'/)
    assert.match(src, /import type \{ RelayGuard, RelayResources \} from '\.\.\/shared\/relay-live'/)
    console.log('✓ 1. 模块纯度与纯类型导入边界通过')
  }

  // 2. 正常首次交接放行 & 未完阶段不误判无进展
  {
    const env = makeEnv('first-handoff')
    const t1 = env.create('阶段1：梳理架构与接口清单', { continuousRelay: true })
    assert.equal(t1.relayGuard, undefined, 'archiveChanges 绝不自动写入 t.relayGuard')
    assert.equal(t1.relayResources?.idleStages, 0, '刚排队未结束的任务不计为无进展阶段')
    assert.deepEqual(t1.relayResources?.models, [{ model: '未知', idleMs: 0, idleTokens: 0 }])

    env.store.update(t1.id, { status: 'running', runId: 'r1' })
    const res1 = evaluateRelayWatch(env.store.relayArchive(t1.id), '阶段2：实现接口并补全单测')
    assert.equal(res1.guard.decision, 'continue', '正常首次交接应放行')
    assert.ok(res1.guard.reason && res1.guard.fingerprint)
    console.log('✓ 2. 正常首次交接放行通过')
  }

  // 3. 连续无进展：先 correct 纠偏再 pause；重放/重启稳定；Task.result 未写兼容；纠偏后有进展放行
  {
    const env = makeEnv('consecutive-idle')
    const t1 = env.create('阶段1：初始化模块', { continuousRelay: true })
    env.store.update(t1.id, { status: 'running', runId: 'r1', startedAt: 1000, contextUsage: { usedTokens: 100, updatedAt: 1100, model: 'claude-opus-4-6' } })
    env.addEdit(t1.id, 'src/a.ts', 'r1')
    env.addVerify(t1.id, 'npm test', true, 'r1')
    env.store.update(t1.id, { status: 'done', endedAt: 3000, usage: { inputTokens: 600, outputTokens: 400, totalTokens: 1000, costUsd: 0.01, durationMs: 2000, turns: 1, tokensReported: true } })

    // 阶段2：只做 Read 与模型自述，无实质进展（idle #1）-> 仅 1 个阶段无进展且简报不同，放行但计入 idleStages=1
    const t2 = env.step(t1, '阶段2：调研路由边界')
    env.store.update(t2.id, { status: 'running', runId: 'r2', startedAt: 4000, contextUsage: { usedTokens: 120, updatedAt: 4100, model: 'gpt-5.2-codex' } })
    env.addRead(t2.id, 'src/a.ts', 'r2')
    env.addSystemInput(t2.id, '【系统】请汇报本阶段进度', 'r2')
    env.store.appendEvent(t2.id, { ts: 4200, kind: 'final', text: '决定：全部已完成，测试全部通过 <review of="#1" verdict="pass"/>', execution: { runId: 'r2' } })
    env.store.update(t2.id, { status: 'done', endedAt: 7000, usage: { inputTokens: 300, outputTokens: 200, totalTokens: 500, costUsd: 0, durationMs: 3000, turns: 1, tokensReported: true } })
    const eval2 = evaluateRelayWatch(env.store.relayArchive(t2.id), '阶段3：实现认证逻辑')
    assert.equal(eval2.guard.decision, 'continue', '单阶段无进展且简报不同时允许一次过渡')
    assert.equal(eval2.resources.idleStages, 1)

    // 阶段3：仍然无进展（仅有只读 bash git status 与重复事实），拟交接阶段4 -> 连续第2个无进展阶段，应先 correct 纠偏！
    // 注意此时模拟 handleContinue 时点：status='running' 且 Task.result 未写！
    const t3 = env.step(t2, '阶段3：实现认证逻辑')
    env.store.update(t3.id, { status: 'running', runId: 'r3', startedAt: 8000, contextUsage: { usedTokens: 150, updatedAt: 8100, model: 'gpt-5.2-codex' } })
    env.addTool(t3.id, 'git status', true, 'r3')
    env.store.appendEvent(t3.id, { ts: 8200, kind: 'final', text: '已核查，准备交接阶段4', execution: { runId: 'r3' } })
    assert.equal(env.store.get(t3.id).result, undefined, '模拟 handleContinue 时 Task.result 尚未写入')

    const atHandleContinue = evaluateRelayWatch(env.store.relayArchive(t3.id), '阶段4：编写集成文档')
    assert.equal(atHandleContinue.guard.decision, 'correct', '连续2个阶段无进展应先触发 correct 纠偏')
    assert.equal(atHandleContinue.resources.idleStages, 2)
    assert.equal(atHandleContinue.resources.models.find((m) => m.model === 'gpt-5.2-codex')?.idleTokens, 500, '尚未落盘 usage 的运行中任务不把未知当 0，已取得 t2 的 500 tokens')

    // 模拟宿主记录 guard、写状态提示并 finalizeDone 写回 Task.result 后重启，结果与指纹必须完全一致！
    env.store.update(t3.id, {
      status: 'done',
      endedAt: 9500,
      result: '已核查，准备交接阶段4',
      relayGuard: atHandleContinue.guard,
      usage: { inputTokens: 150, outputTokens: 150, totalTokens: 300, costUsd: 0, durationMs: 1500, turns: 1, tokensReported: true }
    })
    env.store.appendEvent(t3.id, { ts: 9600, kind: 'status', text: '⚠ 阶段接力已阻止：连续无实质进展', execution: { runId: 'r3' } })
    env.store.flush()
    const reloadedStore = new TaskStore(env.dir)
    const afterRestart = evaluateRelayWatch(reloadedStore.relayArchive(t3.id), '阶段4：编写集成文档')
    assert.equal(afterRestart.guard.decision, 'correct', '重启后同观测保持 correct')
    assert.equal(afterRestart.guard.fingerprint, atHandleContinue.guard.fingerprint, 'Task.result 写入+重启后 fingerprint 稳定不变')
    assert.equal(reloadedStore.get(t3.id).relayGuard.decision, 'correct', '已有 guard 不被 archiveChanges 篡改')

    // 纠偏后模型又跑了一轮（新回复，仍无真实编辑/测试/发现）再次尝试交接 -> 升级为 pause！
    reloadedStore.appendEvent(t3.id, { ts: 9700, kind: 'final', text: '我重新梳理了一下，还是交接阶段4吧', execution: { runId: 'r3' } })
    const secondAttempt = evaluateRelayWatch(reloadedStore.relayArchive(t3.id), '阶段4：编写集成文档')
    assert.equal(secondAttempt.guard.decision, 'pause', '纠偏后新尝试仍无进展应升级为 pause')
    assert.notEqual(secondAttempt.guard.fingerprint, atHandleContinue.guard.fingerprint)

    // 反之，若在纠偏后真的做了修改并跑通测试 -> 放行并清零 idleStages！
    reloadedStore.appendEvent(t3.id, {
      ts: 9800, kind: 'tool', text: 'Edit', execution: { runId: 'r3' },
      data: { phase: 'result', ok: true, edit: { file: 'src/auth.ts', additions: 12, deletions: 0 }, toolId: 'ed_fix_after_correct' }
    })
    reloadedStore.appendEvent(t3.id, {
      ts: 9900, kind: 'tool', text: 'Bash', execution: { runId: 'r3' },
      data: { phase: 'result', ok: true, args: { command: 'npm test' }, preview: 'all passed', toolId: 'vf_fix_after_correct' }
    })
    const recovered = evaluateRelayWatch(reloadedStore.relayArchive(t3.id), '阶段4：编写集成文档')
    assert.equal(recovered.guard.decision, 'continue', '纠偏后产生真实改动并测试通过应放行')
    assert.equal(recovered.resources.idleStages, 0, '产生实质进展后连续无进展阶段数应清零')
    console.log('✓ 3. 连续无进展 correct→pause、重启稳定、Task.result 未写兼容、纠偏恢复通过')
  }

  // 4. 3→4→3→4 循环识别与合法返工/测试变化/调研发现放行
  {
    const env = makeEnv('cycle-3434')
    const t1 = env.create('阶段1：地基', { continuousRelay: true })
    env.addEdit(t1.id, 'src/base.ts')
    env.store.update(t1.id, { status: 'done' })
    const t2 = env.step(t1, '阶段2：骨架')
    env.addEdit(t2.id, 'src/core.ts')
    env.store.update(t2.id, { status: 'done' })

    const t3a = env.step(t2, '阶段3：实现接口')
    env.addEdit(t3a.id, 'src/api.ts')
    env.store.update(t3a.id, { status: 'done' })

    // 4a. 第一轮阶段4无新发现就试图回跳到阶段3 -> 先 correct
    const t4a = env.step(t3a, '阶段4：联调验收')
    env.store.update(t4a.id, { status: 'running', runId: 'r4a' })
    const bounceEmpty = evaluateRelayWatch(env.store.relayArchive(t4a.id), '阶段3：回来重看接口')
    assert.equal(bounceEmpty.guard.decision, 'correct', '无新证据的 3→4→3 回跳先 correct 纠偏')

    // 4b. 若阶段4真实跑出了新的失败测试 -> 允许首次回跳到阶段3修 bug！
    env.addVerify(t4a.id, 'npm run test:api', false, 'r4a')
    const bounceWithFail = evaluateRelayWatch(env.store.relayArchive(t4a.id), '阶段3：修复 test:api 报错')
    assert.equal(bounceWithFail.guard.decision, 'continue', '发现新测试失败时允许 3→4→3 返修')
    env.store.update(t4a.id, { status: 'done' })

    // 4c. 回到阶段3b，如果什么都没改又企图直接交接阶段4（形成 3→4→3→4 无新进展循环）-> pause！
    const t3b = env.step(t4a, '阶段3：修复 test:api 报错')
    env.store.update(t3b.id, { status: 'running', runId: 'r3b' })
    const loopNoProgress = evaluateRelayWatch(env.store.relayArchive(t3b.id), '阶段4：重新联调验收')
    assert.equal(loopNoProgress.guard.decision, 'pause', '3→4→3→4 循环且周期内无新证据应 pause')

    // 4d. 如果用户明确授权返工 -> 放行！
    const envUser = makeEnv('cycle-user-rework')
    const u1 = envUser.create('阶段3：接口实现', { continuousRelay: true })
    envUser.store.update(u1.id, { status: 'done' })
    const u2 = envUser.step(u1, '阶段4：验收')
    envUser.store.update(u2.id, { status: 'done' })
    const u3 = envUser.step(u2, '阶段3：返工')
    envUser.addUserRev(u3.id, '用户明确要求：按新字段返工第3阶段并重新提交第4阶段验收')
    assert.equal(envUser.store.relayArchive(u3.id).revisions.length, 1, '测试前置：用户返工修订已入档')
    envUser.store.update(u3.id, { status: 'done' })
    const userReworkEval = evaluateRelayWatch(envUser.store.relayArchive(u3.id), '阶段4：重新验收')
    assert.equal(userReworkEval.guard.decision, 'continue', '用户明确授权返工的循环应放行')

    // 4e. 如果在 3b 真的改了代码 -> 到 4b 跑测试由失败转为通过（test change）-> 放行！
    env.addEdit(t3b.id, 'src/api.ts', 'r3b', 8, 2)
    env.store.update(t3b.id, { status: 'done' })
    const fixTo4 = evaluateRelayWatch(env.store.relayArchive(t3b.id), '阶段4：复测 test:api')
    assert.equal(fixTo4.guard.decision, 'continue', '3b 产生真实代码修改后允许进入 4b 复测')
    const t4b = env.step(t3b, '阶段4：复测 test:api')
    env.addVerify(t4b.id, 'npm run test:api', true, 'r4b')
    env.store.update(t4b.id, { status: 'done' })
    const passed4b = evaluateRelayWatch(env.store.relayArchive(t4b.id), '阶段5：发布检查')
    assert.equal(passed4b.guard.decision, 'continue', '测试由 failed 变为 passed 应放行')
    assert.equal(passed4b.resources.idleStages, 0)
    console.log('✓ 4. 3→4→3→4 循环检测与测试变化/用户返工放行通过')
  }

  // 5. 同阶段重复、只换阶段号、只改写简报表述、上下文接力豁免
  {
    const env = makeEnv('same-and-reword')
    const t1 = env.create('阶段3：完成支付回调参数校验与单测', { continuousRelay: true })
    env.store.update(t1.id, { status: 'running', runId: 'r1' })

    // 5a. 同阶段重复无上下文接力声明 -> correct
    const sameStage = evaluateRelayWatch(env.store.relayArchive(t1.id), '阶段3：继续处理支付回调参数校验')
    assert.equal(sameStage.guard.decision, 'correct', '同阶段重复未声明上下文接力应 correct')

    // 5b. 同阶段声明上下文接力但无实质增量 -> 仍拦截
    const ctxNoProgress = evaluateRelayWatch(env.store.relayArchive(t1.id), '阶段3：上下文接力，继续完成支付回调参数校验与单测')
    assert.equal(ctxNoProgress.guard.decision, 'correct', '同阶段上下文接力但无实质进展仍应纠偏')

    // 5c. 同阶段声明上下文接力且有实质进展与新增量 -> 放行
    env.addEdit(t1.id, 'src/pay.ts', 'r1')
    const ctxWithProgress = evaluateRelayWatch(env.store.relayArchive(t1.id), '阶段3：上下文接力，已完成 pay.ts 参数校验，下一会话继续补充幂等重试逻辑', 'context')
    assert.equal(ctxWithProgress.guard.decision, 'continue', '明确上下文接力且有实质增量应放行')
    assert.equal(evaluateRelayWatch(env.store.relayArchive(t1.id), 'phase 3: context handoff, payment retry implementation').guard.decision, 'correct')
    assert.equal(evaluateRelayWatch(env.store.relayArchive(t1.id), 'phase 4: implement retry', 'context').guard.decision, 'correct')
    const firstArchive = env.store.relayArchive(t1.id)
    const oldIndex = firstArchive.snapshot.indexes.find((idx) => idx.taskId === t1.id)
    const duplicate = structuredClone(firstArchive)
    const nextTask = { ...duplicate.chain[0], id: 'context-next', continuesFrom: t1.id, relayMode: 'context', prompt: 'phase 3: payment validation' }
    duplicate.chain.push(nextTask)
    duplicate.snapshot.stages.push({ ...duplicate.snapshot.stages[0], taskId: nextTask.id })
    duplicate.snapshot.indexes.push({ ...structuredClone(oldIndex), taskId: nextTask.id })
    const brief = 'phase 3: completed payment validation; implement retry and reconciliation'
    assert.equal(evaluateRelayWatch(duplicate, brief, 'context').guard.decision, 'correct', 'duplicate edit is not new evidence')
    duplicate.snapshot.indexes.at(-1).facts[0].file = 'src/new-payment.ts'
    duplicate.snapshot.indexes.at(-1).facts[0].text += ' new-payment'
    assert.equal(evaluateRelayWatch(duplicate, brief, 'context').guard.decision, 'continue', 'new edit allows context handoff')
    assert.equal(evaluateRelayWatch(duplicate, 'phase 4: implement settlement module', 'phase').guard.decision, 'continue', 'phase progression after context handoff')
    duplicate.snapshot.indexes.at(-1).facts[0].file = oldIndex.facts[0].file
    assert.equal(evaluateRelayWatch(duplicate, brief, 'context').guard.decision, 'correct', 'reworded edit on the same file is not independently verifiable')
    duplicate.snapshot.indexes.at(-1).facts = [{ kind: 'decision', source: 'model', text: 'completed everything', seq: 900, ts: 1 }]
    assert.equal(evaluateRelayWatch(duplicate, brief, 'context').guard.decision, 'correct', 'model report is not evidence')
    const verification = { kind: 'tool', source: 'tool', toolName: 'Bash', text: 'npm test [passed]', outcome: 'passed', verifiesEdit: true, seq: 10, ts: 1 }
    duplicate.snapshot.indexes[0].facts.push(verification)
    duplicate.snapshot.indexes.at(-1).facts = [{ ...verification, seq: 11 }]
    assert.equal(evaluateRelayWatch(duplicate, brief, 'context').guard.decision, 'correct', 'repeated verification is not new evidence')
    duplicate.snapshot.indexes.at(-1).facts[0].text = 'npm run smoke [passed]'
    assert.equal(evaluateRelayWatch(duplicate, brief, 'context').guard.decision, 'continue', 'new verification is evidence')


    // 5d. 只换阶段号（3 -> 4，核心表述不变）
    const envPhaseOnly = makeEnv('phase-only')
    const p1 = envPhaseOnly.create('阶段3：完成接口联调与单测', { continuousRelay: true })
    envPhaseOnly.store.update(p1.id, { status: 'running', runId: 'rp1' })
    const phaseOnlyRes = evaluateRelayWatch(envPhaseOnly.store.relayArchive(p1.id), '阶段4：完成接口联调与单测')
    assert.equal(phaseOnlyRes.guard.decision, 'correct', '只换阶段号不换内容应 correct')

    // 5e. 无实质进展且只改写简报表述
    const envReword = makeEnv('reworded')
    const rw1 = envReword.create('阶段3：核查登录模块状态并梳理问题', { continuousRelay: true })
    envReword.store.update(rw1.id, { status: 'running', runId: 'rrw1' })
    const rewordRes = evaluateRelayWatch(envReword.store.relayArchive(rw1.id), '阶段4：对登录模块状态进行核查并整理问题')
    assert.equal(rewordRes.guard.decision, 'correct', '无进展仅改写简报应 correct')

    // 5f. 若内容明显不同（非改写且首次过渡），即使暂无编辑也不误杀（含共享句式但不同模块）
    const distinctModuleRes = evaluateRelayWatch(envReword.store.relayArchive(rw1.id), '阶段4：编写支付模块与对账脚本')
    assert.equal(distinctModuleRes.guard.decision, 'continue', '明确不同新阶段内容不误杀')
    const pLogin = envReword.create('阶段3：实现登录模块与单测', { continuousRelay: true })
    envReword.store.update(pLogin.id, { status: 'running', runId: 'r_login' })
    assert.equal(evaluateRelayWatch(envReword.store.relayArchive(pLogin.id), '阶段4：实现支付模块与单测').guard.decision, 'continue', '不同业务模块不误判为改写简报')
    console.log('✓ 5. 同阶段重复、只换阶段号、只改写简报、上下文接力豁免通过')
  }

  // 6. 调研发现、审核验收、解除阻塞、不同真实工具、重复事实去重
  {
    const env = makeEnv('evidence-matrix')
    const t1 = env.create('阶段1：初版开发', { continuousRelay: true })
    env.addEdit(t1.id, 'src/x.ts')
    env.store.update(t1.id, { status: 'done' })

    // 阶段2：无 edit，但派发了调查子单且交付新调研结论 -> 算新进展！
    const t2 = env.step(t1, '阶段2：定位疑难报错原因')
    const invChild = env.service.createChildTask({
      parentTaskId: t2.id, title: '只读调研', prompt: '查明超时根因', workdir: env.dir, backend: 'disabled', investigation: true
    })
    env.store.update(invChild.id, {
      status: 'done',
      result: '确认根因：连接池未释放导致第 3 次请求阻塞',
      startedAt: 1000,
      endedAt: 2500,
      contextUsage: { usedTokens: 200, updatedAt: 2000, model: 'gemini-3-flash' },
      usage: { inputTokens: 120, outputTokens: 80, totalTokens: 200, costUsd: 0, durationMs: 1500, turns: 1, tokensReported: true }
    })
    env.store.update(t2.id, { status: 'done' })
    const evalInv = evaluateRelayWatch(env.store.relayArchive(t2.id), '阶段3：根据调研结论修复连接池')
    assert.equal(evalInv.guard.decision, 'continue', '调查子单交付新发现应放行')
    assert.equal(evalInv.resources.idleStages, 0)
    assert.ok(evalInv.resources.models.some((m) => m.model === 'gemini-3-flash' && m.tokens === 200 && m.durationMs === 1500), '子单资源按模型汇入档案投影')

    // 阶段3：失败阻塞 -> 阶段4 用户答复选项栏解除阻塞 -> 放行
    const t3 = env.step(t2, '阶段3：修复连接池')
    env.store.update(t3.id, { status: 'failed', error: 'missing env var' })
    assert.equal(env.service.resolveHandoffTask({ sourceTaskId: t3.id, issueId: t3.issueId, brief: '阶段4：跳过故障', start: 'auto' }), null)
    // 历史样本中已有失败阶段的后继，仅构造回放数据。不允许从失败运行自动派生后继。
    const t4 = env.store.create({ title: '解阻', prompt: '阶段4：补充环境变量后重试', workdir: t3.workdir,
      backend: t3.backend, issueId: t3.issueId, trigger: 'handoff', continuesFrom: t3.id, continuousRelay: true })
    env.store.update(t4.id, {
      status: 'done',
      pendingQuestion: { questionId: 'q1', title: '确认环境配置', questions: [], status: 'answered', createdAt: 1000, answeredAt: 2000, answers: ['允许使用本地配置'] }
    })
    const evalUnblock = evaluateRelayWatch(env.store.relayArchive(t4.id), '阶段5：执行验收')
    assert.equal(evalUnblock.guard.decision, 'continue', '用户答复解除阻塞应放行')
    assert.equal(evalUnblock.resources.idleStages, 0)

    // 阶段5：真实审核 pass 放行；阶段6 与 阶段7 若仅重复同样验证命令且中间无改动，不算新进展！
    const t5 = env.step(t4, '阶段5：提交审核')
    env.addReview(t5.id, 'pass', 'c_ok', '核验通过')
    env.store.update(t5.id, { status: 'done' })
    assert.equal(evaluateRelayWatch(env.store.relayArchive(t5.id), '阶段6：最终打包').guard.decision, 'continue')

    const t6 = env.step(t5, '阶段6：运行构建检查')
    env.addTool(t6.id, 'npm run check:architecture', true)
    env.store.update(t6.id, { status: 'done' })
    assert.equal(evaluateRelayWatch(env.store.relayArchive(t6.id), '阶段7：再查一遍').guard.decision, 'continue', '不同真实工具证据放行')

    const t7 = env.step(t6, '阶段7：再查一遍')
    env.addTool(t7.id, 'npm run check:architecture', true) // 重复完全相同工具事实且中间无新编辑
    env.store.update(t7.id, { status: 'done' })
    const t8 = env.step(t7, '阶段8：再再查一遍')
    env.addTool(t8.id, 'npm run check:architecture', true) // 连续第2次重复相同事实，无新进展
    env.store.update(t8.id, { status: 'done' })
    const dupEval = evaluateRelayWatch(env.store.relayArchive(t8.id), '阶段9：继续收尾')
    assert.equal(dupEval.guard.decision, 'correct', '重复完全相同的工具事实不算新进展，连续2阶段应触发 correct')
    console.log('✓ 6. 调研发现、解除阻塞、审核通过、不同真实工具、重复事实去重通过')
  }

  // 7. 资源投影：未知不得当 0、多模型汇总、快照字节精确、零重复序列化/整链重扫、转接不虚增阶段
  {
    const env = makeEnv('resources-and-perf')
    // 7a. 未知模型 + 未知耗时 + 未知 Token（含 tokensReported: false & totalTokens: 0 陷阱）
    const rootTask = env.create('阶段1：起点', { continuousRelay: true })
    env.addEdit(rootTask.id, 'src/init.ts')
    env.store.update(rootTask.id, {
      status: 'done',
      startedAt: 100,
      endedAt: 1100,
      contextUsage: { usedTokens: 300, updatedAt: 900, model: 'claude-opus-4-6' },
      usage: { inputTokens: 300, outputTokens: 200, totalTokens: 500, costUsd: 0.01, durationMs: 1000, turns: 1, tokensReported: true }
    })
    const idleA = env.step(rootTask, '阶段2：无用量阶段A')
    // 故意写 usage.tokensReported: false, totalTokens: 0, durationMs: 0 -> 均应视为未知(undefined)，绝不可成 0！
    env.store.update(idleA.id, {
      status: 'done',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, durationMs: 0, turns: 1, tokensReported: false }
    })
    const idleB = env.step(idleA, '阶段3：已知模型但未知Token')
    env.store.update(idleB.id, {
      status: 'done',
      startedAt: 1000,
      endedAt: 4500,
      contextUsage: { usedTokens: 512, updatedAt: 4000, model: 'claude-sonnet-4-6' }
      // 无 usage -> tokens 未知，仅 durationMs = 3500 已知！绝不能拿 contextUsage.usedTokens 冒充累计 tokens！
    })

    const latest = env.store.get(idleB.id)
    assert.equal(latest.relayGuard, undefined, 'archiveChanges 不得写 relayGuard')
    assert.equal(latest.relayResources.idleStages, 2)

    const opusRow = latest.relayResources.models.find((m) => m.model === 'claude-opus-4-6')
    assert.deepEqual(opusRow, { model: 'claude-opus-4-6', durationMs: 1000, tokens: 500, idleMs: 0, idleTokens: 0 })

    const unknownRow = latest.relayResources.models.find((m) => m.model === '未知')
    assert.ok(unknownRow, '缺失模型标为 未知')
    assert.equal(unknownRow.durationMs, undefined, '未知耗时不得当 0')
    assert.equal(unknownRow.tokens, undefined, 'tokensReported: false 且 totalTokens: 0 不得当 0')
    assert.equal(unknownRow.idleMs, undefined, '空转阶段未知耗时不得当 0')
    assert.equal(unknownRow.idleTokens, undefined, '空转阶段未知 Token 不得当 0')

    const claudeRow = latest.relayResources.models.find((m) => m.model === 'claude-sonnet-4-6')
    assert.ok(claudeRow)
    assert.equal(claudeRow.durationMs, 3500)
    assert.equal(claudeRow.idleMs, 3500)
    assert.equal(claudeRow.tokens, undefined, '不能把单步 contextUsage.usedTokens 当作累计 tokens 或 0')
    assert.equal(claudeRow.idleTokens, undefined, '空转阶段无 usage 时 idleTokens 为 undefined')

    // 7b. archiveBytes 与磁盘 relay.json 精确匹配
    const relayFile = path.join(env.dir, 'tasks', rootTask.id, 'relay.json')
    assert.ok(fs.existsSync(relayFile), 'relay.json 已写入')
    assert.equal(latest.relayResources.archiveBytes, fs.statSync(relayFile).size, 'archiveBytes 必须精确等于磁盘快照字节数')

    // 7c. 增量更新不重扫历史整链、也不重复序列化 JSON
    const origReadEvents = env.store.readEvents.bind(env.store)
    let readCalls = 0
    env.store.readEvents = (...args) => {
      readCalls++
      return origReadEvents(...args)
    }
    let stringifyCalls = 0
    const origStringify = JSON.stringify
    JSON.stringify = (...args) => {
      if (args[0] && typeof args[0] === 'object' && args[0].schema === 1 && Array.isArray(args[0].indexes)) {
        stringifyCalls++
      }
      return origStringify(...args)
    }
    try {
      const archive = env.store.relayArchive(idleB.id)
      // warm relayArchive 不重序列化快照，且不读日志
      assert.equal(stringifyCalls, 0, '未变化只读 relayArchive 不重复序列化快照')
      assert.equal(readCalls, 0, '未变化只读 relayArchive 零日志读取')
      const watchRes = evaluateRelayWatch(archive)
      assert.equal(watchRes.resources.archiveBytes, fs.statSync(relayFile).size)
      assert.equal(stringifyCalls, 0, 'evaluateRelayWatch 复用 archive.snapshotBytes，零重复序列化')

      // 测试一次 store.update 触发 archiveChanges -> 最多只序列化 1 次（给投影和 write 共用），且不读历史日志
      stringifyCalls = 0
      readCalls = 0
      env.store.update(idleB.id, { title: '阶段3：更新标题' })
      assert.equal(stringifyCalls, 1, 'archiveChanges + persistRelayArchive 仅序列化一次快照')
      assert.equal(readCalls, 0, '无事件增量时不扫整链日志')
      assert.equal(env.store.get(idleB.id).relayResources.archiveBytes, fs.statSync(relayFile).size)
    } finally {
      JSON.stringify = origStringify
      env.store.readEvents = origReadEvents
    }

    // 7d. 跨队长转接维持同阶段计数，不虚增阶段/空转，且汇总两任模型消耗
    const txEnv = makeEnv('transfer-stage')
    const tx1 = txEnv.create('阶段1：地基', { continuousRelay: true })
    txEnv.addEdit(tx1.id, 'src/base.ts')
    txEnv.store.update(tx1.id, { status: 'done', startedAt: 100, endedAt: 600, contextUsage: { usedTokens: 100, updatedAt: 500, model: 'claude-opus-4-6' }, usage: { inputTokens: 100, outputTokens: 100, totalTokens: 200, costUsd: 0, durationMs: 500, turns: 1, tokensReported: true } })
    const tx2 = txEnv.step(tx1, '阶段2：实现导出功能')
    txEnv.store.update(tx2.id, { status: 'failed', error: 'quota', startedAt: 1000, endedAt: 2000, contextUsage: { usedTokens: 100, updatedAt: 1500, model: 'claude-opus-4-6' }, usage: { inputTokens: 50, outputTokens: 50, totalTokens: 100, costUsd: 0, durationMs: 1000, turns: 1, tokensReported: true } })
    const tx2xfer = resolveTransferTask(txEnv.store, {
      sourceTaskId: tx2.id, issueId: tx2.issueId, expectedRunId: tx2.runId, expectedExecutionOwner: tx2.executionOwner,
      title: 'transfer', prompt: '承接阶段2继续', workdir: txEnv.dir, agentId: 'b2', backend: 'disabled', handoff: 'summary',
      transfer: { fromTaskId: tx2.id, fromBackend: 'disabled', toAgentId: 'b2', toBackend: 'disabled', transferredAt: Date.now() }
    }).task
    txEnv.store.update(tx2xfer.id, { status: 'done', startedAt: 3000, endedAt: 4200, contextUsage: { usedTokens: 120, updatedAt: 4000, model: 'gpt-5.2-codex' }, usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120, costUsd: 0, durationMs: 1200, turns: 1, tokensReported: true } })
    const txEval = evaluateRelayWatch(txEnv.store.relayArchive(tx2xfer.id), '阶段3：编写测试')
    assert.equal(txEval.resources.idleStages, 1, '转接保持同一阶段，连续无进展仅记 1 个阶段而非 2 个')
    assert.equal(txEval.guard.decision, 'continue', '单次无进展过渡不因转接次数而误拦截')
    assert.equal(txEval.resources.models.find((m) => m.model === 'claude-opus-4-6')?.idleTokens, 100)
    assert.equal(txEval.resources.models.find((m) => m.model === 'gpt-5.2-codex')?.idleTokens, 120)
    console.log('✓ 7. 多模型资源投影、未知不归零、快照字节精确、零重复序列化与转接不虚增通过')
  }

  console.log('\nALL relay-watch smoke checks passed!')
} finally {
  fs.rmSync(tmp, { force: true, recursive: true })
}
