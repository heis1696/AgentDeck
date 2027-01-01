#!/usr/bin/env node
// smoke-history-ipc：git 交付历史三通道（preview-delivery-history / organize-delivery-history /
// restore-delivery-archive）的真实注册 handler。覆盖：合法入参原样透传工作台、非法入参
// fail-closed 返 bad-request（不触达服务）、服务缺历史方法返 unsupported、服务抛错收敛 git-failed。
import assert from 'node:assert/strict'
import { loadProduction } from './lib/contract-goldens.mjs'

const handlers = new Map()
const registrations = []
const electron = {
  ipcMain: {
    handle(channel, handler) {
      registrations.push(channel)
      assert.ok(!handlers.has(channel), `duplicate handler: ${channel}`)
      handlers.set(channel, handler)
    }
  }
}
const main = await loadProduction("export { registerGitUiIpc } from './src/main/ipc/git-ui'", electron)

const DIR = 'C:/fixtures/repo'
const HEAD = '0123456789abcdef0123456789abcdef01234567'
const V1 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const V2 = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'

const ctx = {}
main.registerGitUiIpc(ctx)
for (const channel of ['git-ui:preview-delivery-history', 'git-ui:organize-delivery-history', 'git-ui:restore-delivery-archive']) {
  assert.ok(handlers.has(channel), channel)
}

async function code(channel, input, expected, args = [input]) {
  const result = await handlers.get(channel)({}, ...args)
  assert.equal(result.code, expected, `${channel} ${JSON.stringify(args)}`)
  return result
}

// 上下文未挂工作台：缺服务统一 unsupported
for (const [channel, input] of [
  ['git-ui:preview-delivery-history', DIR],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [V1] }],
  ['git-ui:restore-delivery-archive', { dir: DIR, taskId: 't1', version: V1, confirmed: true }]
]) {
  const result = await handlers.get(channel)({}, input)
  assert.equal(result.code, 'unsupported', channel)
}

// 工作台缺历史方法（旧端）：同样 unsupported，且错误信息不泄漏内部细节
ctx.gitWorkbench = {}
for (const [channel, input] of [
  ['git-ui:preview-delivery-history', DIR],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [V1] }],
  ['git-ui:restore-delivery-archive', { dir: DIR, taskId: 't1', version: V1, confirmed: true }]
]) {
  const result = await handlers.get(channel)({}, input)
  assert.equal(result.code, 'unsupported', channel)
}

// 合法入参：逐字段透传工作台，服务结果原样返回
const calls = []
ctx.gitWorkbench = {
  previewDeliveryHistory: async dir => {
    calls.push(['previewDeliveryHistory', dir])
    return { ok: true, data: { repoDir: dir, headSha: HEAD, branch: 'main', items: [], recoveries: [] } }
  },
  organizeDeliveryHistory: async input => {
    calls.push(['organizeDeliveryHistory', input])
    return { ok: true, data: { results: [{ version: V1, status: 'pooled', detail: 'ok' }] } }
  },
  restoreDeliveryArchive: async input => {
    calls.push(['restoreDeliveryArchive', input])
    return { ok: true, data: { path: 'C:/fixtures/restored/t1' } }
  }
}
const organizeValid = { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [V1, V2] }
const restoreValid = { dir: DIR, taskId: 'task_1', version: V1, confirmed: true }
assert.deepEqual((await handlers.get('git-ui:preview-delivery-history')({}, DIR)).data.repoDir, DIR)
assert.deepEqual((await handlers.get('git-ui:organize-delivery-history')({}, organizeValid)).data.results[0].status, 'pooled')
assert.deepEqual((await handlers.get('git-ui:restore-delivery-archive')({}, restoreValid)).data.path, 'C:/fixtures/restored/t1')
assert.deepEqual(calls, [
  ['previewDeliveryHistory', DIR],
  ['organizeDeliveryHistory', organizeValid],
  ['restoreDeliveryArchive', restoreValid]
], 'workbench passthrough')

// 服务抛错：fail-closed 收敛为 git-failed，不向外泄漏堆栈
ctx.gitWorkbench.previewDeliveryHistory = async () => { throw new Error('private boom') }
const failed = await handlers.get('git-ui:preview-delivery-history')({}, DIR)
assert.equal(failed.ok, false)
assert.equal(failed.code, 'git-failed')
assert.ok(!JSON.stringify(failed).includes('private boom'))

// 非法负例：bad-request 且服务零触达
ctx.gitWorkbench.previewDeliveryHistory = async () => { calls.push(['previewDeliveryHistory', 'LEAK']); return { ok: true, data: null } }
const baseline = calls.length
const bad = 'bad-request'
for (const [channel, input, args] of [
  // 参数个数与形状
  ['git-ui:preview-delivery-history', null, []],
  ['git-ui:preview-delivery-history', null, [DIR, DIR]],
  ['git-ui:preview-delivery-history', null],
  ['git-ui:preview-delivery-history', 42],
  ['git-ui:preview-delivery-history', ''],
  ['git-ui:preview-delivery-history', 'relative/path'],
  ['git-ui:preview-delivery-history', `${DIR}/../elsewhere`],
  ['git-ui:preview-delivery-history', 'C:/repo/.git'],
  ['git-ui:preview-delivery-history', { dir: DIR }],
  // organize：缺字段 / confirmed 字面 / SHA / 分支 / versions
  ['git-ui:organize-delivery-history', { expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedBranch: 'main', confirmed: true, versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, confirmed: true, versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: false, versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: 'true', versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: 1, versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [V1, V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: Array.from({ length: 101 }, () => V1) }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [V1.slice(1)] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [`${V1}0`] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [V1.toUpperCase()] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: ['main'] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [HEAD] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [42] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: 'nope' }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: 'main', expectedBranch: 'main', confirmed: true, versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: '0123456789abcdef012', expectedBranch: 'main', confirmed: true, versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: '', expectedBranch: 'main', confirmed: true, versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: '', confirmed: true, versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: '-b', confirmed: true, versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'a..b', confirmed: true, versions: [V1] }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [V1], path: 'C:/anywhere' }],
  ['git-ui:organize-delivery-history', { dir: DIR, expectedHeadSha: HEAD, expectedBranch: 'main', confirmed: true, versions: [V1], extra: true }],
  // restore：taskId / version / confirmed / 目标路径类未知字段
  ['git-ui:restore-delivery-archive', { dir: DIR, taskId: 'task_1', version: V1 }],
  ['git-ui:restore-delivery-archive', { dir: DIR, taskId: 'task_1', confirmed: true }],
  ['git-ui:restore-delivery-archive', { dir: DIR, version: V1, confirmed: true }],
  ['git-ui:restore-delivery-archive', { dir: DIR, taskId: 'task_1', version: V1, confirmed: false }],
  ['git-ui:restore-delivery-archive', { dir: DIR, taskId: 'task_1', version: V1.toUpperCase(), confirmed: true }],
  ['git-ui:restore-delivery-archive', { dir: DIR, taskId: 'task_1', version: 'main', confirmed: true }],
  ['git-ui:restore-delivery-archive', { dir: DIR, taskId: '../escape', version: V1, confirmed: true }],
  ['git-ui:restore-delivery-archive', { dir: DIR, taskId: 'has space', version: V1, confirmed: true }],
  ['git-ui:restore-delivery-archive', { dir: DIR, taskId: 'task_1', version: V1, confirmed: true, path: 'C:/anywhere' }],
  ['git-ui:restore-delivery-archive', { dir: DIR, taskId: 'task_1', version: V1, confirmed: true, branch: 'main' }]
]) {
  const result = await code(channel, input, bad, args)
  assert.equal(result.ok, false, channel)
  assert.ok(!JSON.stringify(result).includes('LEAK'), channel)
}
assert.equal(calls.length, baseline, 'negative inputs must not reach the workbench')

// 已注册通道清单与 preload 契约对齐（contract-goldens 套件另测全量；这里只锁本单新增的三条）
for (const channel of ['git-ui:preview-delivery-history', 'git-ui:organize-delivery-history', 'git-ui:restore-delivery-archive']) {
  assert.ok(registrations.includes(channel), channel)
}

console.log(`git history ipc: ${registrations.length} handlers registered, valid passthrough, unsupported fallback and bad-request matrix passed`)
process.exit(0)
