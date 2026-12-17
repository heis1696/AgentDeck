// 编外借调审批条（BorrowConfirmBar）前端纯 TS 状态机、协议动作提取与挂起文案冒烟：
// 覆盖：纯人工审批零自动放行、多条混合批独立勾选与授权效力归一化（edit/已顾问禁止 add_consultant）、
//       展开指令切换、FIFO 排队、closeBatch 外部关闭、rejectAll、extractProtocolAction(kind='borrow')、
//       labels.ts 的 borrowing 挂起文案。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ui-borrow-'))
const outfile = path.join(tmpDir, 'borrow-ui.cjs')

const entry = [
  path.join(root, 'src/renderer/src/ui/borrow-confirm-flow.ts'),
  path.join(root, 'src/shared/types.ts'),
  path.join(root, 'src/renderer/src/labels.ts')
].map((file) => `export * from ${JSON.stringify(file)}`).join('\n')

await build({
  stdin: { contents: entry, resolveDir: root, loader: 'js' },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18'
})

const {
  createBorrowConfirmFlow,
  extractProtocolAction,
  PROTOCOL_ACTION_EVENT_TYPE,
  suspendedDetailLabel
} = await import(pathToFileURL(outfile).href)

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) { failures++; process.exitCode = 1 }
}

function makeBatch(batchId, items) {
  return {
    batchId,
    parentTaskId: 't_root',
    parentTaskTitle: '统一监测器 M2 复核',
    sourceAgentName: 'N基米',
    createdAt: 1000,
    items: items.map((it, idx) => ({
      itemId: it.itemId ?? `${batchId}_i${idx + 1}`,
      borrowId: it.borrowId ?? `brw_${batchId}_${idx + 1}`,
      targetAgentId: it.targetAgentId ?? `ag_${idx + 1}`,
      targetName: it.targetName ?? `成员${idx + 1}`,
      targetBackend: it.targetBackend ?? 'codex',
      mode: it.mode ?? 'readonly',
      prompt: it.prompt ?? '核查边界',
      alreadyConsultant: it.alreadyConsultant ?? false,
      currentOwners: it.currentOwners ?? ['嘎啦玛']
    }))
  }
}

try {
  console.log('\n1. 纯人工审批、多条混合批独立勾选与授权效力归一化：')
  {
    const resolutions = []
    const flow = createBorrowConfirmFlow({
      ports: { resolveApproval: (r) => { resolutions.push(r) } }
    })
    flow.enqueueBatch(makeBatch('b1', [
      { itemId: 'it_ro', targetName: '审码判官', mode: 'readonly', alreadyConsultant: false },
      { itemId: 'it_ed', targetName: '内核工程师', mode: 'edit', alreadyConsultant: false },
      { itemId: 'it_cns', targetName: 'Astra大人', mode: 'readonly', alreadyConsultant: true }
    ]))

    const st = flow.getState()
    ok(st.active?.batch.batchId === 'b1' && st.active.checkedIds.length === 3, '三项混合批次入队即激活且默认全选')
    ok(resolutions.length === 0, '入队后无任何倒计时自动放行')

    // 尝试给 edit 项和已顾问项设置 add_consultant → 必须自动归一化为 once
    flow.setGrant('it_ro', 'add_consultant')
    flow.setGrant('it_ed', 'add_consultant')
    flow.setGrant('it_cns', 'add_consultant')
    ok(flow.getState().active?.grants.it_ro === 'add_consultant', 'readonly 且非顾问项允许选择 add_consultant')
    ok(flow.getState().active?.grants.it_ed === 'once', 'edit 项禁止选 add_consultant，自动回退 once')
    ok(flow.getState().active?.grants.it_cns === 'once', '已是顾问项禁止重复选 add_consultant，自动回退 once')

    // 改为给 edit 项加为队员，取消勾选 it_cns
    flow.setGrant('it_ed', 'add_subordinate')
    flow.toggleItem('it_cns')
    flow.toggleExpand('it_ro')
    ok(flow.getState().active?.expandedIds.includes('it_ro'), '展开指令状态正确切换')

    flow.submitApproval()
    ok(resolutions.length === 1 && resolutions[0].reason === 'manual', '点击确认审批提交 1 条人工决议')
    const byId = new Map(resolutions[0].decisions.map((d) => [d.itemId, d]))
    ok(byId.get('it_ro')?.approved === true && byId.get('it_ro')?.grant === 'add_consultant', '审码判官以 add_consultant 批准')
    ok(byId.get('it_ed')?.approved === true && byId.get('it_ed')?.grant === 'add_subordinate', '内核工程师以 add_subordinate 批准')
    ok(byId.get('it_cns')?.approved === false, '取消勾选的 Astra大人按拒绝提交')
    ok(flow.getState().active === null, '提交后立即清空当前审批条')
  }

  console.log('\n2. 多批 FIFO 排队、closeBatch 外部关闭与 rejectAll：')
  {
    const resolutions = []
    const flow = createBorrowConfirmFlow({
      ports: { resolveApproval: (r) => { resolutions.push(r) } }
    })
    flow.syncPending([
      makeBatch('q1', [{ itemId: 'q1_a', targetName: '甲' }]),
      makeBatch('q2', [{ itemId: 'q2_a', targetName: '乙' }]),
      makeBatch('q3', [{ itemId: 'q3_a', targetName: '丙' }])
    ])
    ok(flow.getState().active?.batch.batchId === 'q1' && flow.getState().queuedCount === 2, '三批排队时首批激活、队列计数为 2')
    flow.closeBatch('q2')
    ok(flow.getState().queuedCount === 1, '外部关闭队中批次 q2 不打断当前 q1')
    flow.rejectAll()
    ok(resolutions.length === 1 && resolutions[0].reason === 'reject_all' && resolutions[0].decisions[0].approved === false, 'rejectAll 整批拒绝 q1')
    ok(flow.getState().active?.batch.batchId === 'q3' && flow.getState().queuedCount === 0, 'q1 拒绝后自动激活下一批 q3')
    flow.closeBatch('q3')
    ok(flow.getState().active === null, '外部关闭激活批后回到空态')
  }

  console.log('\n3. extractProtocolAction(kind=borrow) 与 suspendedStatusLabel(borrowing)：')
  {
    const valid = extractProtocolAction({
      type: PROTOCOL_ACTION_EVENT_TYPE,
      data: {
        action: {
          kind: 'borrow',
          borrowId: 'brw_1',
          to: '审码判官',
          mode: 'readonly',
          prompt: '审码',
          reason: '独立复核',
          status: 'approved',
          grant: 'add_consultant'
        }
      }
    })
    const invalid = extractProtocolAction({
      type: PROTOCOL_ACTION_EVENT_TYPE,
      data: { action: { kind: 'borrow', to: '审码判官', mode: 'bad_mode', prompt: 'x' } }
    })
    ok(valid?.kind === 'borrow' && valid.mode === 'readonly' && valid.grant === 'add_consultant', 'extractProtocolAction 正确解析合法 borrow 协议动作')
    ok(invalid === null, 'extractProtocolAction 拦截非法 mode 的 borrow 动作')

    const label1 = suspendedDetailLabel({ status: 'running', suspended: { reason: 'borrowing', since: 1, waitingCount: 1 } })
    const label2 = suspendedDetailLabel({ status: 'running', suspended: { reason: 'borrowing', since: 1, waitingCount: 2 } })
    ok(label1.includes('编外借调') && label2.includes('2 项编外借调'), 'labels.ts 正确渲染 borrowing 挂起文案')
  }

  console.log(failures === 0 ? '\n✅ BORROW UI SMOKE PASSED' : `\n❌ BORROW UI SMOKE FAILED (${failures} failures)`)
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
