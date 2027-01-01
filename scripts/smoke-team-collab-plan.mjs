import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { build } from 'esbuild'

// 用浏览器目标直连共享入口，Node 内建依赖会导致打包失败。
const { outputFiles: [bundle] } = await build({
  absWorkingDir: resolve(import.meta.dirname, '..'),
  entryPoints: ['src/shared/team-collab-plan.ts'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false
})
const { parseTeamCollabRequest, parseTeamCollabPlan, createTeamCollab, reviseTeamCollabPlan } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.contents).toString('base64')}`)

const captainIds = ['alpha', 'beta']
const coordinatorId = 'coordinator'

function samplePlan() {
  return {
    groups: [
      { captainId: 'alpha', responsibility: ' 实现共享模块 ', acceptance: [' 核验接口 '], dependsOn: [], writeScope: ['.\\src\\alpha\\'] },
      { captainId: 'beta', responsibility: '编写回归用例', acceptance: ['运行 smoke'], dependsOn: ['alpha'], writeScope: ['./src/alphabet//test.ts'] }
    ],
    coordinatorScope: ['docs//team.md'],
    sharedFiles: ['src/alpha/types.ts', './docs/team.md']
  }
}

function parseRequest(value, platform = 'linux') {
  return parseTeamCollabRequest(value, coordinatorId, platform)
}

function parsePlan(value, platform = 'linux') {
  return parseTeamCollabPlan(value, captainIds, platform)
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item)
    Object.freeze(value)
  }
  return value
}

const manualInput = {
  mode: 'manual', captainIds: [...captainIds], plan: samplePlan(),
  version: 999, planVersion: 99, status: 'delivered', reviews: [{}], intents: [{}]
}
Object.assign(manualInput.plan, { status: 'active', verification: {} })
Object.assign(manualInput.plan.groups[0], { groupId: 'spoofed', status: 'integrated' })
const manualRequest = parseRequest(deepFreeze(manualInput))
const expectedPlan = {
  groups: [
    { captainId: 'alpha', responsibility: '实现共享模块', acceptance: ['核验接口'], dependsOn: [], writeScope: ['src/alpha/'] },
    { captainId: 'beta', responsibility: '编写回归用例', acceptance: ['运行 smoke'], dependsOn: ['alpha'], writeScope: ['src/alphabet/test.ts'] }
  ],
  coordinatorScope: ['docs/team.md'],
  sharedFiles: ['src/alpha/types.ts', 'docs/team.md']
}
assert.deepEqual(manualRequest, { mode: 'manual', captainIds, plan: expectedPlan })
const pendingGroups = captainIds.map((groupId) => ({ groupId, status: 'pending' }))
const manual = createTeamCollab(manualRequest)
assert.deepEqual(manual, {
  version: 1, mode: 'manual', captainIds, planVersion: 1, plan: expectedPlan,
  groups: pendingGroups, reviews: [], status: 'active', intents: []
})
manualRequest.captainIds.push('other')
manualRequest.plan.groups[0].acceptance.push('额外条件')
manualRequest.plan.groups[1].dependsOn.length = 0
assert.deepEqual(manual.captainIds, captainIds)
assert.deepEqual(manual.plan, expectedPlan)

const negotiatedRequest = parseRequest({ mode: 'negotiated', captainIds, planVersion: 99, planOverride: {} })
assert.deepEqual(negotiatedRequest, { mode: 'negotiated', captainIds })
const negotiated = createTeamCollab(negotiatedRequest)
assert.deepEqual(negotiated, {
  version: 1, mode: 'negotiated', captainIds, planVersion: 0,
  groups: [], reviews: [], status: 'planning', intents: []
})
console.log('✓ 手动创建得到版本 1，协商创建得到无计划版本 0，输入状态字段被丢弃')

const requestFailures = [
  ['请求形状', null, /创建请求必须是对象/],
  ['模式', { mode: 'other', captainIds }, /模式必须为手动.*或协商/],
  ['ID 列表形状', { mode: 'negotiated', captainIds: 'alpha' }, /captainIds.*必须是数组/],
  ['空队长列表', { mode: 'negotiated', captainIds: [] }, /至少邀请一位协作队长/],
  ['空队长 ID', { mode: 'negotiated', captainIds: [' '] }, /非空字符串/],
  ['稀疏队长列表', { mode: 'negotiated', captainIds: Array(1) }, /第 1 项.*非空字符串/],
  ['重复队长', { mode: 'negotiated', captainIds: ['alpha', ' alpha '] }, /重复 ID「alpha」/],
  ['总协调兼任', { mode: 'negotiated', captainIds: [coordinatorId] }, /总协调不能同时担任协作队长/],
  ['手动缺计划', { mode: 'manual', captainIds }, /手动模式必须提供计划/],
  ['手动非法计划', { mode: 'manual', captainIds, plan: [] }, /联合攻坚计划必须是对象/],
  ['协商夹带计划', { mode: 'negotiated', captainIds, plan: samplePlan() }, /协商模式创建时不能提供计划/]
]
for (const [name, input, error] of requestFailures) assert.throws(() => parseRequest(input), error, name)

const maxScope = Array.from({ length: 32 }, (_, index) => `src/file-${index}.ts`)
assert.deepEqual(parsePlan({ ...samplePlan(), coordinatorScope: maxScope, sharedFiles: [] }).coordinatorScope, maxScope)
assert.deepEqual(parsePlan({ ...samplePlan(), coordinatorScope: [], sharedFiles: [] }).coordinatorScope, [])
assert.deepEqual(parsePlan({ ...samplePlan(), sharedFiles: ['SRC/ALPHA/Types.ts'] }, 'win32').sharedFiles, ['SRC/ALPHA/Types.ts'])
const caseVariants = samplePlan()
caseVariants.groups[1].writeScope = ['Src/Alpha/types.ts']
assert.equal(parsePlan(caseVariants, 'linux').groups[1].writeScope[0], 'Src/Alpha/types.ts')
assert.throws(() => parseTeamCollabPlan(samplePlan(), ['alpha', 'alpha'], 'linux'), /重复 ID「alpha」/)

const planFailures = [
  ['缺少组', (p) => p.groups.pop(), /缺少受邀队长「beta」/],
  ['重复组', (p) => p.groups.push(p.groups[0]), /协作组「alpha」重复编组/],
  ['未受邀组', (p) => { p.groups[1].captainId = 'guest' }, /「guest」的队长未受邀/],
  ['空职责', (p) => { p.groups[0].responsibility = ' ' }, /「alpha」的职责.*非空字符串/],
  ['无验收条件', (p) => { p.groups[0].acceptance = [] }, /至少一条验收条件/],
  ['空验收条件', (p) => { p.groups[0].acceptance = ['\n'] }, /验收条件第 1 项.*非空字符串/],
  ['未知依赖', (p) => { p.groups[0].dependsOn = ['guest'] }, /依赖了未受邀的协作组「guest」/],
  ['重复依赖', (p) => { p.groups[1].dependsOn = ['alpha', 'alpha'] }, /依赖列表.*重复 ID「alpha」/],
  ['自身依赖', (p) => { p.groups[0].dependsOn = ['alpha'] }, /不能依赖自身/],
  ['循环依赖', (p) => { p.groups[0].dependsOn = ['beta'] }, /依赖存在循环/],
  ['组范围为空', (p) => { p.groups[0].writeScope = [] }, /「alpha」的写入范围不能为空/],
  ['范围形状', (p) => { p.coordinatorScope = 'docs/' }, /总协调的写入范围必须是数组/],
  ['超出条目上限', (p) => { p.groups[0].writeScope = [...maxScope, 'extra.ts'] }, /最多允许 32 项.*截断/],
  ['组间范围重叠', (p) => { p.groups[1].writeScope = ['src/alpha/nested/'] }, /「alpha」.*「beta」.*重叠/],
  ['总协调范围重叠', (p) => { p.coordinatorScope = ['src/alpha/types.ts'] }, /总协调.*「alpha」.*重叠/],
  ['组内范围重叠', (p) => { p.groups[0].writeScope.push('src/alpha/types.ts') }, /「alpha」.*重叠/],
  ['归一后范围重复', (p) => { p.groups[0].writeScope.push('src/alpha/') }, /「src\/alpha\/」.*重复/],
  ['目录不能是共享文件', (p) => { p.sharedFiles = ['src/alpha/.'] }, /必须是精确文件路径/],
  ['共享文件不能越界', (p) => { p.sharedFiles = ['src/alphabet/missing.ts'] }, /missing\.ts.*越界/],
  ['共享文件归一后重复', (p) => { p.sharedFiles = ['docs/team.md', './docs/team.md'] }, /共享文件列表.*重复/]
]
for (const [name, change, error] of planFailures) {
  const input = samplePlan()
  change(input)
  assert.throws(() => parsePlan(input), error, name)
}
assert.throws(() => parsePlan(caseVariants, 'win32'), /「alpha」.*「beta」.*重叠/)
assert.throws(() => parsePlan({ ...samplePlan(), coordinatorScope: ['DOCS/TEAM.md', 'docs/team.md'] }, 'win32'), /写入范围.*重复/)
assert.throws(() => parsePlan({ ...samplePlan(), sharedFiles: ['DOCS/TEAM.MD', 'docs/team.md'] }, 'win32'), /共享文件列表.*重复/)

const pathFailures = [
  [null, /总协调的写入范围第 1 项必须是字符串/],
  ['./', /路径不能为空或指向仓库根目录/],
  // platform-boundary-allow test-unix-absolute-path -- 验证拒绝 POSIX 绝对路径，校验器只读取字符串。
  ['/tmp/file.ts', /仓库相对路径/],
  ['\\\\server\\share\\file.ts', /仓库相对路径/],
  ['C:\\file.ts', /不能带盘符/],
  ['./C:/file.ts', /不能带盘符/],
  ['./ name.ts', /归一后路径不明确/],
  ['src/../escape.ts', /不能含父目录段/],
  ['src/*', /不能含通配符/],
  ['src/a\u0000.ts', /含控制字符/],
  ['.git/config', /不能指向 Git 元数据/]
]
for (const [path, error] of pathFailures) {
  assert.throws(() => parsePlan({ ...samplePlan(), coordinatorScope: [path] }), error)
}
for (const path of ['src/.. /escape.ts', 'src/file.ts:stream', 'src/CON.txt', 'src./file.ts']) {
  assert.throws(() => parsePlan({ ...samplePlan(), coordinatorScope: [path] }, 'win32'), /非法或保留的 Windows 路径段/)
}
console.log('✓ 拦截非法请求、编组、依赖、路径、越界和重叠，验证 Windows 大小写折叠')

const submitted = reviseTeamCollabPlan(deepFreeze(negotiated), samplePlan(), 0, 'linux')
assert.deepEqual(submitted, { ...manual, mode: 'negotiated' })
assert.equal(negotiated.planVersion, 0)
assert.equal(Object.hasOwn(negotiated, 'plan'), false)

const review = {
  parentTaskId: 'root', parentRunId: 'root-run', childTaskId: 'child', childRunId: 'child-run',
  planVersion: 1, baseSha: 'base', sourceSha: 'source', verdict: 'pass'
}
const prior = deepFreeze({
  ...manual,
  groups: [{ groupId: 'alpha', status: 'failed', taskId: 'child', runId: 'child-run', blocker: '旧阻塞' }, pendingGroups[1]],
  reviews: [review], status: 'ready', detail: '旧计划说明',
  baseline: { repoDir: 'repo', targetBranch: 'main', targetSha: 'target', replayBaseSha: 'replay' },
  verification: { planVersion: 1, runId: 'root-run', sha: 'head', evidence: '旧验证' }
})
const priorSnapshot = structuredClone(prior)
const replacement = samplePlan()
replacement.groups[0].acceptance = ['运行新验收命令']
replacement.planVersion = 999
replacement.status = 'delivered'
const revised = reviseTeamCollabPlan(prior, deepFreeze(replacement), 1, 'linux')
assert.deepEqual(revised, {
  ...manual, plan: { ...expectedPlan, groups: [{ ...expectedPlan.groups[0], acceptance: ['运行新验收命令'] }, expectedPlan.groups[1]] },
  planVersion: 2, baseline: prior.baseline
})
assert.notStrictEqual(revised.baseline, prior.baseline)
assert.deepEqual(prior, priorSnapshot)
assert.throws(() => reviseTeamCollabPlan(revised, samplePlan(), 1, 'linux'), /版本已过期.*当前为 2/)
assert.throws(() => reviseTeamCollabPlan(prior, { ...samplePlan(), groups: [] }, 1, 'linux'), /缺少受邀队长/)
assert.deepEqual(prior, priorSnapshot)

const intent = {
  kind: 'integrate', planVersion: 1, ownerTaskId: 'root', ownerRunId: 'root-run',
  sourceTaskId: 'child', sourceSha: 'source', targetSha: 'target', baseSha: 'base'
}
const revisionFailures = [
  [{ intents: [intent] }, /未决意图/],
  [{ status: 'needs_check' }, /待核对结果/],
  [{ groups: [{ groupId: 'alpha', status: 'running' }] }, /执行.*在途/],
  [{ groups: [{ groupId: 'alpha', status: 'review' }] }, /审核.*在途/],
  [{ status: 'verifying' }, /验证在途/],
  [{ groups: [{ groupId: 'alpha', status: 'integrated' }] }, /已集成/],
  [{ reviews: [{ ...review, integratedSha: 'merged' }] }, /已集成/],
  [{ status: 'delivered' }, /已交付/]
]
for (const [patch, error] of revisionFailures) {
  assert.throws(() => reviseTeamCollabPlan(deepFreeze({ ...manual, ...patch }), samplePlan(), 1, 'linux'), error)
}
for (const expectedVersion of [-1, 1.5, NaN, '1']) {
  assert.throws(() => reviseTeamCollabPlan(prior, samplePlan(), expectedVersion, 'linux'), /非负安全整数/)
}
assert.throws(() => reviseTeamCollabPlan({ ...prior, planVersion: Number.MAX_SAFE_INTEGER }, samplePlan(), Number.MAX_SAFE_INTEGER, 'linux'), /版本已达到上限/)
console.log('✓ 首次提交 0 → 1，改版 1 → 2，清空旧组进度、审核和验证，旧状态保持不变')
console.log('✓ 拒绝过期版本、在途执行、已集成成果和未决意图')
