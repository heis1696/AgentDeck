#!/usr/bin/env node
// UI 冒烟：办公室多 Agent 协作动画（OrbitStation + stationModel + stationSprites）。
// 覆盖：九态映射（执行/排队/停放/等待/审核/交付/退回/失败/取消）全部来自真实字段、
// 多级父子树与孤儿剔除、计数、agentNames 三级回退、JSDOM 挂载渲染（泊位/角色/连线/页脚）、
// 头像与页脚点击跳任务、键盘可达、useRuntimeTask 实时订阅（queued→running 阶段变化落地）、
// 暂停按钮（aria-pressed/冻结类）、页签隐藏冻结、空任务不占位、根单独立渲染、
// CSS 令牌红线（零硬编码色值 / 零裸 px 字号 / 容器断点 / reduced-motion / 冻结规则）。
// 运行：node scripts/smoke-orbit-station.mjs（离线假数据，不访问真实 CLI/账号/网络）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
// Exercise real Three.js geometry even on builders without a GPU or browser.
async function checkStudio() {
  const result = await build({
    stdin: { resolveDir:path.join(root,'src/renderer/src/components/station/office'), contents:
      "export * from './studio'; export * from './directory'; export * from './floor'" },
    bundle: true, write: false, platform: 'node', format: 'cjs'
  })
  const exports = {}
  new Function('module', result.outputFiles[0].text)(exports)
  const { createStudio, disposeStudio, loadAvatars } = exports.exports
  const { buildDirectory, defaultLook, createFloor } = exports.exports
  const data = new Map()
  const storage = {getItem:key=>data.get(key)??null, setItem:(key,v)=>data.set(key,v)}
  const agents=Array.from({length:50},(_,i)=>({id:'agent'+i,name:'员工'+i,backend:'codex',isLeader:i===0}))
  for(const n of [4,12,24,25,50]) {
    const staff=agents.slice(0,n)
    const first=buildDirectory(staff,[],[],storage)
    const again=buildDirectory(staff.reverse(),[],[],storage)
    assert.equal(first.floorCount,Math.ceil(n/24))
    assert.deepEqual(again.people,first.people)
    assert.equal(new Set(first.people.map(p=>p.floor+':'+p.slot)).size,n)
  }
  const team=agents.slice(0,6)
  const jobs=[0,1].map(n=>({id:'ticket'+n,agentId:'agent0',status:'running',createdAt:n}))
  const people=buildDirectory(team,jobs,[],storage).people
  assert.equal(people.length,6)
  assert.equal(people.find(p=>p.id==='agent0').tasks.length,2)
  const same=buildDirectory(team.map(a=>({...a,name:'renamed'})),jobs.reverse(),[],storage)
  assert.deepEqual(same.people.map(p=>[p.slot,defaultLook(p.id)]),people.map(p=>[p.slot,defaultLook(p.id)]))
  const floor=createFloor(people)
  let actors=floor.step(0,people,false)
  assert.ok(actors.some(p=>p.activity==='coffee') && actors.some(p=>p.activity==='chat'))
  const meeting=people.map(p=>({...p,activity:'meeting',meetingId:'team'}))
  floor.step(0.1,meeting,false)
  actors=floor.step(1,meeting,false)
  assert.ok(actors.some(a=>a.activity==='walk'))
  const before=actors.map(a=>[a.x,a.z])
  actors=floor.step(1.01,people,false)
  actors.forEach((a,i)=>assert.ok(Math.hypot(a.x-before[i][0],a.z-before[i][1])<0.03,'no jump on interruption'))
  for(let t=2;t<65;t+=0.25) actors=floor.step(t,meeting,false)
  assert.ok(actors.every(a=>a.activity==='meeting'))
  assert.equal(new Set(actors.map(a=>a.x+':'+a.z)).size,people.length)
  const active=people.map(p=>({...p,activity:'desk',state:'executing'}))
  floor.step(66,active,true)
  floor.step(67,active.map(p=>({...p,state:'delivered'})),false)
  assert.ok(floor.step(70,active.map(p=>({...p,state:'delivered'})),false).every(a=>a.activity==='handoff'))
  disposeStudio(floor.root)
  console.log('OFFICE DIRECTORY: 4/12/24/25/50 staff, stable identity, walk interruption, meeting, handoff')
  const bytes=fs.readFileSync(path.join(root,'src/renderer/src/components/station/office/avatar-assets/office-avatar.glb'))
  const library=await loadAvatars(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength))
  const members=Array.from({length:6},(_,slot)=>({id:'staff'+slot,slot,department:'A',leader:!slot,state:'executing',activity:'desk'}))
  const studio=createStudio(members,library)
  assert.equal(studio.seats.length, 6)
  const resources = new Set()
  const released = new Set()
  function track(node) {
    if (!node.isMesh) return
    resources.add(node.geometry)
    for (const mat of [node.material].flat()) {
      resources.add(mat)
      for (const v of Object.values(mat)) if (v?.isTexture) resources.add(v)
    }
  }
  // The library preallocates every expression, then swaps the eye / mouth geometry.
  studio.root.traverse(track)
  for(const {employee} of studio.seats) {
    for(const state of ['executing','queued','parked','waiting','reviewing','delivered','failed','rejected','cancelled']){
      employee.pose(1,state,false,'desk')
      employee.root.traverse(track)
    }
  }
  for (const resource of resources) resource.addEventListener('dispose', () => released.add(resource))
  const poses = new Set()
  for (const state of ['executing','waiting','reviewing','parked','queued','delivered','rejected','failed','cancelled']) {
    studio.room.pose(1, state, false)
    for (const { employee, desk } of studio.seats) {
      employee.pose(1, state, false, 'desk')
      desk.pose(1, state, false)
    }
    studio.root.updateMatrixWorld(true)
    studio.root.traverse(node => {
      assert.ok(node.matrixWorld.elements.every(Number.isFinite), state + ' invalid transform')
      if (node.isMesh) assert.ok(resources.has(node.geometry), 'pose replaced a mesh')
    })
    const matrices = []
    studio.seats[0].employee.root.traverseVisible(node => matrices.push(...node.matrixWorld.elements))
    poses.add(JSON.stringify(matrices))
  }
  assert.equal(poses.size, 9, 'different states must yield distinct employee poses')
  studio.dispose()
  library.dispose()
  assert.equal(released.size, resources.size, 'all model resources released')
  console.log('3D OFFICE: 6 seats, 9 distinct poses, released', released.size, 'resources')
}
await checkStudio()
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true
})
const { window } = dom
for (const key of [
  'document', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement',
  'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage'
]) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub
window.MessageChannel = class {
  port1 = { onmessage: null }
  port2 = { postMessage: () => window.setTimeout(() => this.port1.onmessage?.(), 0) }
}
try { Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true }) } catch { /* keep jsdom default */ }

const { outputFiles } = await build({
  stdin: {
    resolveDir: root,
    loader: 'tsx',
    contents: `
      import { createElement, act } from 'react'
      import { createRoot } from 'react-dom/client'
      import { OrbitStation } from './src/renderer/src/components/station/OrbitStation'
      import {
        deriveCrewState, buildStationTree, flattenStationTree, countStationStates,
        crewDisplayName, runtimeShortLabel, CREW_STATE_LABELS
      } from './src/renderer/src/components/station/stationModel'
      import {
        connectRuntimeStatus, finishRuntimeRead
      } from './src/renderer/src/runtime-status-store'
      window.harness = {
        createElement, act, createRoot, OrbitStation,
        deriveCrewState, buildStationTree, flattenStationTree, countStationStates,
        crewDisplayName, runtimeShortLabel, CREW_STATE_LABELS,
        connectRuntimeStatus, finishRuntimeRead
      }
    `
  },
  bundle: true,
  write: false,
  jsx: 'automatic',
  platform: 'browser',
  format: 'iife',
  loader: { '.css': 'empty' },
  logLevel: 'silent'
})
window.eval(outputFiles[0].text)

const {
  createElement, act, createRoot, OrbitStation,
  deriveCrewState, buildStationTree, flattenStationTree, countStationStates,
  crewDisplayName, runtimeShortLabel,
  connectRuntimeStatus, finishRuntimeRead
} = window.harness

const host = document.getElementById('app')
let appRoot = createRoot(host)
const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = async (rounds = 5) => {
  await act(async () => {
    for (let i = 0; i < rounds; i++) await sleep(0)
  })
}
const render = async (props) => {
  await act(async () => {
    appRoot.render(createElement(OrbitStation, props))
    await sleep(0)
  })
  await settle()
  // 与宿主一致：任务清单刷新后对运行态任务做一次水合（store 与 props 对齐，避免跨场景串态）
  act(() => finishRuntimeRead(props.tasks))
  await settle()
}
const unmountAll = async () => {
  await act(async () => {
    appRoot.unmount()
    appRoot = createRoot(host)
  })
}
const click = async (node, label = '') => {
  assert.ok(node, `点击目标必须存在${label ? ` (${label})` : ''}`)
  await act(async () => {
    node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(0)
  })
  await settle(2)
}
const text = () => host.textContent ?? ''
const bays = () => [...host.querySelectorAll('.stx-bay')]
const bayBy = (state) => [...host.querySelectorAll(`.stx-bay.is-${state}`)]
const footRows = () => [...host.querySelectorAll('.stx-foot-row')]

// ---- 实时状态推送桩 ----
let runtimePush = null
connectRuntimeStatus((cb) => {
  runtimePush = cb
  return () => { runtimePush = null }
}, () => false)
const pushRuntime = (update) => act(() => runtimePush(update))

// ---- 假数据 ----
const T0 = 1_700_000_000_000
const rs = (phase, label) => ({ phase, group: 'turn', label: label || phase, since: T0, lastActivityAt: T0 })
const makeTask = (over = {}) => ({
  id: 'st_x', title: '示例任务', prompt: '', workdir: '', backend: 'zcode',
  status: 'running', createdAt: T0, ...over
})
/** 原型同构家庭：领队挂起等队员 + 执行/审批/排队/审核/交付/失败/停放/取消/普通完成 + 二级子单 */
const family = () => [
  makeTask({ id: 'st_root', title: '改进工作台', agentId: 'astra', status: 'running', suspended: { reason: 'delegating', waitingCount: 3, since: T0 } }),
  makeTask({ id: 'st_w1', parentTaskId: 'st_root', title: '编码组件', agentId: 'zcode', status: 'running' }),
  makeTask({ id: 'st_gc1', parentTaskId: 'st_w1', title: '子组件微调', agentId: 'zcode', status: 'running', runtimeStatus: rs('thinking') }),
  makeTask({ id: 'st_w2', parentTaskId: 'st_root', title: '权限审批', agentId: 'kimi', status: 'running', runtimeStatus: rs('waiting_permission') }),
  makeTask({ id: 'st_w3', parentTaskId: 'st_root', title: '排队任务', status: 'queued' }),
  makeTask({ id: 'st_w4', parentTaskId: 'st_root', title: '待审核交付', status: 'done', deliveryHandoff: { ownerTaskId: 'st_root', fromTaskId: 'st_w4', childRunId: 'r1', childVersion: 'v1', transferredAt: T0, state: 'pending_review' } }),
  makeTask({ id: 'st_w5', parentTaskId: 'st_root', title: '已通过交付', status: 'done', deliveryReview: { verdict: 'pass', childRunId: 'r2', reviewerRunId: 'r0', at: T0 } }),
  makeTask({ id: 'st_w6', parentTaskId: 'st_root', title: '失败任务', status: 'failed', failure: { code: 'timeout', title: '执行超时', hint: '', retryable: true } }),
  makeTask({ id: 'st_w7', parentTaskId: 'st_root', title: '停放任务', status: 'queued', parked: true }),
  makeTask({ id: 'st_w8', parentTaskId: 'st_root', title: '取消任务', status: 'cancelled' }),
  makeTask({ id: 'st_w9', parentTaskId: 'st_root', title: '普通完成', status: 'done' })
]
const agentNames = { astra: 'Astra', zcode: '疾风', kimi: '基米' }

try {
  // ============ 1. 模型单元：九态映射全部来自真实字段 ============
  const fam = family()
  const byId = Object.fromEntries(fam.map((task) => [task.id, task]))
  assert.equal(deriveCrewState(byId.st_root).id, 'waiting', '挂起领队 → 等待')
  assert.equal(deriveCrewState(byId.st_root).sub, '等队员回报', '挂起等待副标签')
  assert.equal(deriveCrewState(byId.st_root).attention, true, '等待需关注')
  assert.equal(deriveCrewState(byId.st_w1).id, 'executing', '运行无阶段 → 执行中兜底')
  assert.equal(deriveCrewState(byId.st_w1).sub, '', '无阶段投影不虚构副标签')
  assert.equal(deriveCrewState({ ...byId.st_w1, runtimeStatus: rs('tool') }).sub, '跑工具中', '阶段短标签入副标签')
  assert.equal(deriveCrewState(byId.st_gc1).sub, '思考中', '思考阶段短标签')
  assert.equal(deriveCrewState(byId.st_w2).id, 'waiting', '待审批 → 等待族')
  assert.equal(deriveCrewState(byId.st_w2).sub, '待审批', '待审批短标签')
  assert.equal(deriveCrewState(byId.st_w3).id, 'queued', '排队单 → 排队')
  assert.equal(deriveCrewState({ ...byId.st_w3, runtimeStatus: rs('queued_slot') }).sub, '等待槽位', '排队阶段短标签')
  assert.equal(deriveCrewState(byId.st_w4).id, 'reviewing', '交付待审核 → 审核族')
  assert.equal(deriveCrewState(byId.st_w4).sub, '交付待审核', '待审核副标签')
  assert.equal(deriveCrewState({ ...byId.st_w4, deliveryHandoff: undefined, deliveryIntegrationNeedsReview: true }).sub, '集成待复核', '集成复核副标签')
  assert.equal(deriveCrewState(byId.st_w5).id, 'delivered', '审核通过 → 已交付')
  assert.equal(deriveCrewState(byId.st_w5).sub, '审核通过', '已交付副标签')
  assert.equal(deriveCrewState(byId.st_w6).id, 'failed', '失败单 → 失败')
  assert.equal(deriveCrewState(byId.st_w6).sub, '执行超时', 'failure.title 入副标签')
  assert.equal(deriveCrewState(byId.st_w7).id, 'parked', '停放单 → 等你启动')
  assert.equal(deriveCrewState(byId.st_w8).id, 'cancelled', '取消单 → 已取消')
  assert.equal(deriveCrewState(byId.st_w9).id, 'delivered', '普通完成 → 已交付')
  assert.equal(deriveCrewState(byId.st_w9).sub, '', '普通完成无审核字段不虚构副标签')
  // 退回与集成失败
  const rejected = deriveCrewState(makeTask({ status: 'done', deliveryReview: { verdict: 'fail', childRunId: 'r', reviewerRunId: 'rr', at: T0 } }))
  assert.equal(rejected.id, 'rejected', 'verdict fail → 审核退回')
  assert.equal(rejected.sub, '领队审核未通过', '退回副标签')
  const handoffRejected = deriveCrewState(makeTask({ status: 'done', deliveryHandoff: { ownerTaskId: 'st_root', fromTaskId: 'x', childRunId: 'r', childVersion: 'v', transferredAt: T0, state: 'rejected', reason: '改动方向不符' } }))
  assert.equal(handoffRejected.id, 'rejected', 'handoff rejected → 审核退回')
  assert.equal(handoffRejected.sub, '改动方向不符', '退回原因入副标签')
  const integrationFailed = deriveCrewState(makeTask({ status: 'done', integration: { mode: 'failed' } }))
  assert.equal(integrationFailed.id, 'failed', 'integration failed → 失败')
  assert.equal(integrationFailed.sub, 'Git 集成失败', '集成失败副标签')
  // permission blocker 互证
  const blockerWaiting = deriveCrewState(makeTask({ runtimeStatus: { ...rs('thinking'), blocker: { kind: 'permission', label: '等待权限审批' } } }))
  assert.equal(blockerWaiting.id, 'waiting', 'blocker permission → 等待族')

  console.log('1) 九态映射（含退回/集成失败/blocker 互证）通过')

  // ============ 2. 树构建 / 计数 / 命名回退 ============
  const tree = buildStationTree(fam)
  assert.equal(tree.task.id, 'st_root', '根在首位')
  assert.equal(tree.children.length, 9, '直属子单 9 个')
  assert.equal(tree.children[0].children.length, 1, '二级子单挂在 w1 下')
  assert.equal(flattenStationTree(tree).length, 11, '扁平序共 11 节点')
  const counts = countStationStates(flattenStationTree(tree))
  assert.deepEqual(
    { r: counts.running, q: counts.queued, w: counts.waiting, rv: counts.reviewing, f: counts.failed, d: counts.delivered, t: counts.total },
    { r: 2, q: 2, w: 2, rv: 1, f: 1, d: 2, t: 11 },
    '计数：运行2 排队2 等待2 待审1 失败1 已交付2 共11'
  )
  const orphanFam = [...fam, makeTask({ id: 'st_orphan', parentTaskId: 'st_missing', title: '孤儿', status: 'queued' })]
  assert.equal(buildStationTree(orphanFam).children.length, 9, '父单不在清单内的孤儿不进树')
  assert.equal(crewDisplayName(tree, agentNames), 'Astra', 'agentNames 命中')
  assert.equal(crewDisplayName(tree.children[0], agentNames), '疾风', 'agentNames 队员命中')
  assert.equal(crewDisplayName(tree.children[2], agentNames), '队员 3', '无 agentId → 队员 N')
  assert.equal(crewDisplayName({ ...tree.children[2], task: { ...tree.children[2].task, agentId: 'ghost' } }, agentNames), 'ghost', 'agentId 不在映射 → 原文')
  assert.equal(crewDisplayName({ ...tree, task: { ...tree.task, agentId: undefined } }, agentNames), '领队', '根无 agentId → 领队')
  assert.equal(runtimeShortLabel(undefined), '', '无 runtimeStatus 短标签为空')

  console.log('2) 树构建/计数/命名回退通过')

  // ============ 3. 渲染：泊位 / 角色 / 连线 / 页脚 / 计数 ============
  const famTasks = family()
  const opened = []
  await render({ tasks: famTasks, agentNames, onOpen: (id) => opened.push(id) })
  assert.equal(bays().length, 11, '渲染 11 个泊位（含根）')
  for (const [state, num] of [['executing', 2], ['queued', 1], ['parked', 1], ['waiting', 2], ['reviewing', 1], ['delivered', 2], ['failed', 1], ['rejected', 0], ['cancelled', 1]]) {
    assert.equal(bayBy(state).length, num, `状态泊位 is-${state} 数量 ${num}`)
  }
  assert.ok(host.querySelector('.stx-bay.is-root'), '根泊位高亮')
  assert.equal(host.querySelectorAll('.stx-cell.is-root-cell').length, 1, '根泊位导管节点唯一')
  assert.equal(host.querySelectorAll('.stx-cell.is-flow').length, 2, '执行中泊位带数据包连线类')
  assert.ok(host.querySelector('.stx-row'), '子单母线行存在')
  assert.ok(host.querySelector('.stx-branch'), '二级支线容器存在')
  assert.ok(text().includes('办公室 · 改进工作台'), '标题含根任务名')
  const countsText = host.querySelector('.stx-counts').textContent
  for (const part of [/运行\s*2/, /排队\s*2/, /等待\s*2/, /待审\s*1/, /失败\s*1/, /已交付\s*2/]) {
    assert.ok(part.test(countsText), `计数含 ${part}`)
  }
  for (const name of ['Astra', '疾风', '基米', '队员 3']) {
    assert.ok(text().includes(name), `队员名可见：${name}`)
  }
  assert.ok(text().includes('领队') && text().includes('队员 1'), '角色徽章可见')
  for (const label of ['执行中', '排队中', '等你启动', '等待中', '待审批', '待审核', '已交付', '审核通过', '失败', '执行超时', '已取消']) {
    assert.ok(text().includes(label), `中文状态标签可见：${label}`)
  }
  assert.equal(host.querySelectorAll('.stx-console').length, 11, '每泊位一台操作台')
  assert.equal(host.querySelectorAll('.stx-console.is-on').length, 2, '仅执行中泊位屏幕点亮')
  assert.equal(footRows().length, 11, '页脚 11 行')
  assert.ok(footRows()[0].textContent.includes('Astra'), 'attention（等待领队）置顶')

  console.log('3) 渲染（泊位/角色/连线/页脚/计数）通过')

  // ============ 4. 跳转：头像与页脚点击 + 键盘可达 ============
  const w1Bay = bays().find((bay) => bay.querySelector('.stx-name')?.textContent === '疾风')
  await click(w1Bay, '疾风泊位')
  assert.deepEqual(opened, ['st_w1'], '泊位点击触发 onOpen(task.id)')
  await click(footRows().find((row) => row.getAttribute('aria-label')?.includes('失败任务')), '失败页脚行')
  assert.deepEqual(opened, ['st_w1', 'st_w6'], '页脚行点击触发 onOpen')
  for (const button of [...bays(), ...footRows(), ...host.querySelectorAll('.stx-pause')]) {
    assert.equal(button.tagName, 'BUTTON', '交互元素均为原生 button')
    assert.equal(button.getAttribute('type'), 'button', 'type=button（原生 Enter/Space 可操作）')
  }
  const focusTarget = bayBy('reviewing')[0]
  focusTarget.focus()
  assert.ok(document.activeElement === focusTarget, '泊位可聚焦（键盘 Tab 可达）')

  console.log('4) 跳转与键盘可达通过')

  // ============ 5. useRuntimeTask 实时订阅：阶段变化落地 ============
  assert.ok(!text().includes('跑工具中'), '推送前无工具阶段标签')
  await pushRuntime({ taskId: 'st_w1', status: 'running', runtimeStatus: rs('tool', '执行工具中') })
  await settle()
  assert.ok(text().includes('跑工具中'), '推送 tool 阶段后短标签落地（useRuntimeTask）')
  assert.equal(host.querySelectorAll('.stx-console.is-on').length, 2, '执行泊位屏幕仍点亮')
  await pushRuntime({ taskId: 'st_w3', status: 'queued', runtimeStatus: rs('queued_slot', '排队等待并发槽') })
  await settle()
  assert.ok(text().includes('等待槽位'), '排队单阶段短标签落地')
  await pushRuntime({ taskId: 'st_w2', status: 'running', runtimeStatus: { ...rs('streaming'), blocker: { kind: 'permission', label: '等待权限审批' } } })
  await settle()
  assert.ok(text().includes('生成中'), '阶段覆盖为 streaming 后标签跟随刷新')
  assert.equal(bayBy('waiting').length, 2, 'blocker permission 仍归等待族')

  console.log('5) 实时订阅（running/queued 阶段推送）通过')

  // ============ 6. 暂停与页签隐藏冻结 ============
  const pauseBtn = host.querySelector('.stx-pause')
  const section = host.querySelector('.stx')
  assert.equal(pauseBtn.getAttribute('aria-pressed'), 'false', '初始未暂停')
  await click(pauseBtn, '暂停按钮')
  assert.equal(pauseBtn.getAttribute('aria-pressed'), 'true', '暂停后 aria-pressed=true')
  assert.equal(pauseBtn.textContent.includes('播放动画'), true, '暂停后按钮文案切换')
  assert.ok(section.classList.contains('is-paused'), '根节点带 is-paused 冻结类')
  assert.equal(section.getAttribute('data-paused'), 'true', 'data-paused 标记')
  await click(pauseBtn, '恢复按钮')
  assert.ok(!section.classList.contains('is-paused'), '恢复后冻结类移除')
  // 页签隐藏：visibilitychange → is-hidden（省电冻结，恢复后自动解除）
  Object.defineProperty(document, 'hidden', { value: true, configurable: true })
  await act(async () => {
    document.dispatchEvent(new window.Event('visibilitychange'))
    await sleep(0)
  })
  await settle(2)
  assert.ok(section.classList.contains('is-hidden'), '页签隐藏 → is-hidden 冻结类')
  assert.equal(section.getAttribute('data-hidden'), 'true', 'data-hidden 标记')
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  await act(async () => {
    document.dispatchEvent(new window.Event('visibilitychange'))
    await sleep(0)
  })
  await settle(2)
  assert.ok(!section.classList.contains('is-hidden'), '页签恢复 → 冻结解除')

  console.log('6) 暂停与页签隐藏冻结通过')

  // ============ 7. 空任务不占位 / 根单独立渲染 ============
  await unmountAll()
  await render({ tasks: [], agentNames, onOpen: () => {} })
  assert.equal(text().trim(), '', '空任务渲染为空（不占位）')
  await unmountAll()
  const single = [makeTask({ id: 'st_only', title: '单领队', agentId: 'astra', status: 'done' })]
  await render({ tasks: single, agentNames, onOpen: () => {} })
  assert.equal(bays().length, 1, '单根任务只渲染一个泊位')
  assert.ok(!host.querySelector('.stx-row'), '无子单时不画母线行')
  assert.ok(text().includes('已交付'), '普通完成根单按已交付计数')
  await unmountAll()
  const idle = [makeTask({ id: 'st_idle', title: '已取消单', agentId: 'astra', status: 'cancelled' })]
  await render({ tasks: idle, agentNames, onOpen: () => {} })
  assert.ok(text().includes('成员'), '全部非活跃时回退成员计数')

  console.log('7) 空任务/单根渲染通过')

  // ============ 8. CSS 令牌红线与降级规则（静态断言） ============
  const tsxText = fs.readFileSync(path.join(root, 'src/renderer/src/components/station/OrbitStation.tsx'), 'utf8')
  assert.ok(tsxText.includes("import './orbit-station.css'"), 'CSS 组件内 import')
  const cssText = fs.readFileSync(path.join(root, 'src/renderer/src/components/station/orbit-station.css'), 'utf8')
  assert.equal(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/i.test(cssText), false, 'orbit-station.css 严禁硬编码颜色')
  assert.equal(/font-size\s*:\s*\d+(?:\.\d+)?px/i.test(cssText), false, '严禁裸 px 字号')
  for (const token of ['--status-running', '--status-queued', '--status-done', '--status-failed', '--status-cancelled', '--status-suspended', '--bg-inset', '--bg-raised', '--text-dim', '--border-strong', '--radius-md', '--space-2', '--text-micro', '--text-label', '--font-ui', '--focus-ring-color', '--duration-quick']) {
    assert.ok(cssText.includes(`var(${token})`), `CSS 引用主题令牌 ${token}`)
  }
  assert.ok(cssText.includes('@container (max-width: 560px)'), '含 560px 窄容器断点')
  assert.ok(cssText.includes('@container (max-width: 380px)'), '含 380px 窄容器断点')
  assert.ok(cssText.includes('@media (prefers-reduced-motion: reduce)'), 'reduced-motion 全关动画')
  assert.ok(cssText.includes('animation-play-state: paused'), '冻结类停掉动画')
  assert.ok(cssText.includes('overflow-wrap'), '长文案折行保护')
  assert.ok(cssText.includes('text-overflow: ellipsis'), '溢出省略保护')
  const spriteText = fs.readFileSync(path.join(root, 'src/renderer/src/components/station/stationSprites.tsx'), 'utf8')
  assert.equal(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/i.test(spriteText), false, 'stationSprites.tsx 严禁硬编码颜色')
  assert.ok(spriteText.includes('crispEdges'), '降级工位图标清晰渲染')
  const modelText = fs.readFileSync(path.join(root, 'src/renderer/src/components/station/stationModel.ts'), 'utf8')
  assert.ok(modelText.includes("from '../../../../shared/runtime-status'"), '阶段元数据与看板同源（shared 契约）')

  console.log('8) CSS 令牌红线/降级规则/精灵约束通过')

  await unmountAll()
  console.log('smoke-orbit-station: 九态/树/渲染/跳转/实时订阅/暂停冻结/空态/CSS 红线 全部通过')
} catch (error) {
  console.error('smoke-orbit-station FAILED:', error.message)
  console.error(error.stack)
  process.exitCode = 1
} finally {
  // JSDOM/react-dom 冒烟必须在末尾显式退出，防止句柄悬挂阻塞队员验证
  await unmountAll().catch(() => {})
  appRoot = null
  window.close?.()
  dom.window.close?.()
}
process.exit(process.exitCode ?? 0)
