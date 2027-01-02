// 工作区避坑记忆专项冒烟（纯本地、真 git worktree fixture、不调外部模型 API）：
// 覆盖：主仓库/worktree 路径归一、CRUD 与上限护栏、非法 ref 拦截、双锚点鲜度（fresh/drifted/broken 及抗切分支）、
// 用户 pinned 防篡改、TaskRunner + MCP 端到端权限分级（leader/solo 可写删、worker 只读）、首轮索引注入与 Prompt Cache 保护。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-workspace-memory')
fs.mkdirSync(bundleDir, { recursive: true })
const bundle = async (source, name) => {
  const outfile = path.join(bundleDir, name)
  await build({
    entryPoints: [path.join(root, source)],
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

const [memMod, sharedMemMod, { TaskStore }, { TaskRunner }] = await Promise.all([
  bundle('src/main/workspace-memory.ts', 'workspace-memory.cjs'),
  bundle('src/shared/workspace-memory.ts', 'shared-workspace-memory.cjs'),
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs')
])

let failures = 0
const check = (cond, label) => {
  console.log(`  ${cond ? 'OK' : 'FAIL'} ${label}`)
  if (!cond) failures++
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitForStatus(store, taskId, statuses, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const task = store.get(taskId)
    if (task && statuses.includes(task.status)) return task
    await wait(25)
  }
  throw new Error(`timeout waiting for ${taskId}, status=${store.get(taskId)?.status}`)
}

async function mcpPost(endpoint, body) {
  const res = await fetch(endpoint.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${endpoint.token}`
    },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

async function mcpCall(endpoint, name, args = {}, id = 10) {
  const res = await mcpPost(endpoint, {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args }
  })
  const rawText = res.json?.result?.content?.[0]?.text
  return {
    httpStatus: res.status,
    isError: res.json?.result?.isError === true,
    payload: rawText ? JSON.parse(rawText) : res.json
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-wm-smoke-'))
const sharedDir = path.join(tmpDir, 'shared')
const repoDir = path.join(tmpDir, 'repo')
const wtDir = path.join(repoDir, '.agentdeck-worktrees', 'wt-1')
fs.mkdirSync(sharedDir, { recursive: true })
fs.mkdirSync(repoDir, { recursive: true })

process.env.GIT_CONFIG_GLOBAL = path.join(tmpDir, 'empty-gitconfig')
process.env.GIT_CONFIG_NOSYSTEM = '1'
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
const commit = (cwd, msg) => git(cwd, '-c', 'user.email=smoke@example.com', '-c', 'user.name=Smoke', 'commit', '-m', msg)

try {
  // 准备真 git 仓库与 worktree
  git(repoDir, 'init', '-b', 'main')
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'src', 'core.ts'), 'export const v = 1\n')
  fs.writeFileSync(path.join(repoDir, 'src', 'other.ts'), 'export const o = 1\n')
  git(repoDir, 'add', '.')
  commit(repoDir, 'init')
  git(repoDir, 'worktree', 'add', '-b', 'wt/smoke-1', wtDir, 'HEAD')

  console.log('1. 工作区路径归一与存储隔离：')
  {
    const locMain = await memMod.resolveWorkspaceMemoryLocation(sharedDir, repoDir)
    const locWt = await memMod.resolveWorkspaceMemoryLocation(sharedDir, wtDir)
    check(!!locMain && !!locWt && locMain.storageDir === locWt.storageDir, '主仓库与隔离 worktree 归一到同一存储目录')
    check(locMain.storageDir.startsWith(path.resolve(sharedDir)), '记忆存放在 sharedDir 托管目录，不污染目标仓库')
    check(!fs.existsSync(path.join(repoDir, '.agentdeck')), '目标仓库内不生成 .agentdeck 目录')
  }

  console.log('2. CRUD、refs 防逃逸与容量上限：')
  {
    const badTraversal = await memMod.upsertWorkspaceMemory(sharedDir, repoDir, {
      category: 'pitfall',
      title: '越界路径',
      content: '不应写入',
      refs: ['../outside.txt']
    }, { kind: 'agent', label: 'Lead' })
    check(!badTraversal.ok && badTraversal.code === 'invalid-input', '拒绝 ../ 越界 ref 路径')

    const badAbs = await memMod.upsertWorkspaceMemory(sharedDir, repoDir, {
      category: 'pitfall',
      title: '绝对路径',
      content: '不应写入',
      refs: [path.join(repoDir, 'src', 'core.ts')]
    }, { kind: 'agent', label: 'Lead' })
    check(!badAbs.ok && badAbs.code === 'invalid-input', '拒绝绝对路径 ref')

    const badMissing = await memMod.upsertWorkspaceMemory(sharedDir, repoDir, {
      category: 'pitfall',
      title: '不存在的文件',
      content: '不应写入',
      refs: ['src/not-exists.ts']
    }, { kind: 'agent', label: 'Lead' })
    check(!badMissing.ok && badMissing.code === 'invalid-input', '拒绝不存在的 ref 文件')

    const created = await memMod.upsertWorkspaceMemory(sharedDir, repoDir, {
      id: 'core-pitfall',
      category: 'pitfall',
      title: '改 core.ts 前先看约定',
      content: 'core.ts 的导出名被外部脚本直连消费',
      refs: ['./src\\core.ts']
    }, { kind: 'agent', label: 'Lead', taskId: 't_1' })
    check(created.ok && created.created === true && created.entry?.refs[0] === 'src/core.ts' && created.entry?.freshness.state === 'fresh', '写入成功并自动规范化 ref 与采集双锚点')

    const agentCtx = await memMod.upsertWorkspaceMemory(sharedDir, repoDir, {
      id: 'agent-bg',
      category: 'context',
      title: 'Agent 尝试写背景',
      content: '模块架构总结'
    }, { kind: 'agent', label: 'Lead', taskId: 't_1' })
    check(!agentCtx.ok && agentCtx.code === 'category-restricted', '拒绝 Agent 写入 context（背景）分类')

    const userCtx = await memMod.upsertWorkspaceMemory(sharedDir, repoDir, {
      id: 'user-ctx',
      category: 'context',
      title: '用户手动背景',
      content: '当前正在重构认证层',
      pinned: false
    }, { kind: 'user', label: '用户' })
    check(userCtx.ok && userCtx.created === true, '用户可手动创建 context（背景）条目')

    const agentEditCtx = await memMod.upsertWorkspaceMemory(sharedDir, repoDir, {
      id: 'user-ctx',
      category: 'decision',
      title: 'Agent 尝试改写用户背景',
      content: '应被拒绝'
    }, { kind: 'agent', label: 'Lead' })
    check(!agentEditCtx.ok && agentEditCtx.code === 'category-restricted', '拒绝 Agent 修改用户维护的 context 条目（即使未 pinned）')

    const agentDelCtx = await memMod.deleteWorkspaceMemory(sharedDir, repoDir, 'user-ctx', { kind: 'agent', label: 'Lead' })
    check(!agentDelCtx.ok && agentDelCtx.code === 'category-restricted', '拒绝 Agent 删除用户维护的 context 条目')

    const userDelCtx = await memMod.deleteWorkspaceMemory(sharedDir, repoDir, 'user-ctx', { kind: 'user', label: '用户' })
    check(userDelCtx.ok, '用户可正常删除 context 条目')

    const fromWt = await memMod.listWorkspaceMemories(sharedDir, wtDir)
    check(fromWt.ok && fromWt.entries.length === 1 && fromWt.entries[0].id === 'core-pitfall', '从隔离 worktree 可立刻读到主工作区刚写入的记忆')
  }

  console.log('3. 双锚点鲜度（fresh / drifted / broken 与切分支抗性）：')
  {
    // 修改无关文件并切换分支提交，关联文件不变 -> 必须仍为 fresh
    git(repoDir, 'checkout', '-b', 'feature/unrelated')
    fs.writeFileSync(path.join(repoDir, 'src', 'other.ts'), 'export const o = 2\n')
    git(repoDir, 'add', 'src/other.ts')
    commit(repoDir, 'touch unrelated')
    const afterUnrelated = await memMod.listWorkspaceMemories(sharedDir, repoDir)
    check(afterUnrelated.entries[0]?.freshness.state === 'fresh', '无关提交与切分支后关联条目保持 fresh（免疫 rebase/切分支误报）')

    // 修改并提交关联文件 -> drifted + driftCommits >= 1
    fs.writeFileSync(path.join(repoDir, 'src', 'core.ts'), 'export const v = 2\n')
    git(repoDir, 'add', 'src/core.ts')
    commit(repoDir, 'modify core')
    const afterDrift = await memMod.listWorkspaceMemories(sharedDir, repoDir)
    const f1 = afterDrift.entries[0]?.freshness
    check(f1?.state === 'drifted' && (f1.driftCommits ?? 0) >= 1 && f1.changedRefs?.includes('src/core.ts'), '关联文件提交变更后自动检出 drifted 与提交数')

    // 删除关联文件 -> broken
    fs.unlinkSync(path.join(repoDir, 'src', 'core.ts'))
    const afterDelete = await memMod.listWorkspaceMemories(sharedDir, repoDir)
    const f2 = afterDelete.entries[0]?.freshness
    check(f2?.state === 'broken' && f2.missingRefs?.includes('src/core.ts'), '关联文件缺失后自动检出 broken')

    // 恢复文件并重新更新 -> 恢复 fresh
    fs.writeFileSync(path.join(repoDir, 'src', 'core.ts'), 'export const v = 3\n')
    const healed = await memMod.upsertWorkspaceMemory(sharedDir, repoDir, {
      id: 'core-pitfall',
      category: 'pitfall',
      title: '改 core.ts 前先看约定（已核实）',
      content: '已按 v=3 口径刷新',
      refs: ['src/core.ts']
    }, { kind: 'agent', label: 'Lead' })
    check(healed.ok && healed.entry?.freshness.state === 'fresh', '更新记忆后重新锚定并恢复 fresh')
  }

  console.log('4. 用户 pinned 锁定保护与 30 条容量上限：')
  {
    const pinRes = await memMod.setWorkspaceMemoryPinned(sharedDir, repoDir, 'core-pitfall', true)
    check(pinRes.ok && pinRes.entry?.pinned === true, '用户锁定条目成功')

    const agentEditPinned = await memMod.upsertWorkspaceMemory(sharedDir, repoDir, {
      id: 'core-pitfall',
      category: 'pitfall',
      title: 'Agent 尝试覆盖',
      content: '应被拦截'
    }, { kind: 'agent', label: 'Lead' })
    check(!agentEditPinned.ok && agentEditPinned.code === 'pinned', 'Agent 修改 pinned 条目被拒绝')

    const agentDelPinned = await memMod.deleteWorkspaceMemory(sharedDir, repoDir, 'core-pitfall', { kind: 'agent', label: 'Lead' })
    check(!agentDelPinned.ok && agentDelPinned.code === 'pinned', 'Agent 删除 pinned 条目被拒绝')

    const unpinRes = await memMod.setWorkspaceMemoryPinned(sharedDir, repoDir, 'core-pitfall', false)
    check(unpinRes.ok && unpinRes.entry?.pinned === false, '用户解锁条目成功')

    // 填满到 30 条上限，第 31 条被拒
    for (let i = 2; i <= sharedMemMod.WORKSPACE_MEMORY_MAX_ENTRIES; i++) {
      const r = await memMod.upsertWorkspaceMemory(sharedDir, repoDir, {
        id: `cap-${i}`,
        category: 'decision',
        title: `规则 ${i}`,
        content: `内容 ${i}`
      }, { kind: 'user', label: '用户' })
      if (!r.ok) throw new Error(`unexpected fill failure at ${i}: ${r.error}`)
    }
    const overCap = await memMod.upsertWorkspaceMemory(sharedDir, repoDir, {
      id: 'cap-31',
      category: 'decision',
      title: '超出上限',
      content: '应被拒绝'
    }, { kind: 'agent', label: 'Lead' })
    check(!overCap.ok && overCap.code === 'limit-reached', `第 ${sharedMemMod.WORKSPACE_MEMORY_MAX_ENTRIES + 1} 条触发容量上限拦截`)

    // 清理多余测试条目，保留 1 条继续端到端测试
    for (let i = 2; i <= sharedMemMod.WORKSPACE_MEMORY_MAX_ENTRIES; i++) {
      await memMod.deleteWorkspaceMemory(sharedDir, repoDir, `cap-${i}`, { kind: 'user', label: '用户' })
    }
  }

  console.log('5. TaskRunner + MCP 端到端角色权限、首轮索引注入与 Prompt Cache 保护：')
  {
    const storeDir = path.join(tmpDir, 'store')
    const store = new TaskStore(storeDir)
    const leadAgent = { id: 'ag_lead', name: 'Lead', backend: 'mcpmem', role: '领队', systemPrompt: '你是领队。', subordinates: ['ag_worker'] }
    const workerAgent = { id: 'ag_worker', name: 'Worker', backend: 'mcpmem', role: '工程师' }
    const soloAgent = { id: 'ag_solo', name: 'Solo', backend: 'mcpmem', role: '工程师' }
    const team = [leadAgent, workerAgent, soloAgent]

    const observed = {}
    const roleByTaskId = new Map()
    const fakeBackend = {
      id: 'mcpmem',
      label: 'McpMem',
      supportsResume: true,
      systemPromptMode: 'native',
      delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'mcpmem' } },
      async start({ prompt, systemPrompt, mcpEndpoint, events, turn, taskId }) {
        const listRes = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
        const tools = listRes.json.result.tools
        const toolNames = tools.map((t) => t.name)
        const ctxRes = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 2)
        const roleTag = roleByTaskId.get(taskId) ?? ctxRes.payload?.title ?? taskId
        const rec = {
          systemPrompt: systemPrompt ?? '',
          userPrompt: prompt,
          tools,
          toolNames,
          toolsListJson1: JSON.stringify(tools),
          ctxPayload: ctxRes.payload
        }

        if (roleTag === 'lead') {
          const rRead = await mcpCall(mcpEndpoint, 'agentdeck_memory_read', { ids: ['core-pitfall'] }, 3)
          const rSearch = await mcpCall(mcpEndpoint, 'agentdeck_memory_search', { query: 'v=3' }, 4)
          const rCtx = await mcpCall(mcpEndpoint, 'agentdeck_memory_upsert', {
            id: 'lead-ctx',
            category: 'context',
            title: '领队尝试写背景',
            content: '不应写入的架构背景总结'
          }, 5)
          const rUpsert = await mcpCall(mcpEndpoint, 'agentdeck_memory_upsert', {
            id: 'lead-added',
            category: 'decision',
            title: '领队新增隐性约束',
            content: '热更链路禁止新增运行时 npm 依赖',
            refs: ['src/core.ts']
          }, 6)
          // 已有 1 条新建额度，并发发起第 2 与第 3 条新建：写锁内必须恰好 1 条成功、1 条触发单次任务限流
          const [rRaceA, rRaceB] = await Promise.all([
            mcpCall(mcpEndpoint, 'agentdeck_memory_upsert', {
              id: 'lead-added-2',
              category: 'pitfall',
              title: '领队第 2 条避坑',
              content: '并发额度测试 A'
            }, 7),
            mcpCall(mcpEndpoint, 'agentdeck_memory_upsert', {
              id: 'lead-added-3',
              category: 'pitfall',
              title: '领队第 3 条避坑',
              content: '并发额度测试 B'
            }, 8)
          ])
          // 达到新建上限后，传已有 id 更新不占新建额度，必须仍允许
          const rUpdateExisting = await mcpCall(mcpEndpoint, 'agentdeck_memory_upsert', {
            id: 'lead-added',
            category: 'decision',
            title: '领队更新隐性约束',
            content: '热更链路禁止新增运行时 npm 依赖（已合并补充）',
            refs: ['src/core.ts']
          }, 9)
          const listRes2 = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', id: 10, method: 'tools/list' })
          const upsertSchema = tools.find((t) => t.name === 'agentdeck_memory_upsert')?.inputSchema?.properties?.category?.enum ?? []
          const searchSchema = tools.find((t) => t.name === 'agentdeck_memory_search')?.inputSchema?.properties?.category?.enum ?? []
          const raceResults = [rRaceA, rRaceB]
          const raceCreated = raceResults.filter((r) => !r.isError && r.payload.created === true)
          const raceLimited = raceResults.filter((r) => r.isError && r.payload.code === 'run-limit-reached')
          rec.readOk = !rRead.isError && rRead.payload.entries?.length === 1
          rec.searchOk = !rSearch.isError && rSearch.payload.entries?.some((e) => e.id === 'core-pitfall')
          rec.ctxRejected = rCtx.isError && rCtx.payload.code === 'category-restricted'
          rec.upsertOk = !rUpsert.isError && rUpsert.payload.created === true && rUpsert.payload.entry?.id === 'lead-added'
          rec.runLimitAtomicOk = raceCreated.length === 1 && raceLimited.length === 1
          rec.raceWinnerId = raceCreated[0]?.payload?.entry?.id ?? ''
          rec.updateAfterCapOk = !rUpdateExisting.isError && rUpdateExisting.payload.created === false && rUpdateExisting.payload.entry?.title === '领队更新隐性约束'
          rec.schemaRestrictedOk = JSON.stringify(upsertSchema) === JSON.stringify(sharedMemMod.AGENT_WRITABLE_MEMORY_CATEGORIES) && searchSchema.includes('context')
          rec.toolsListStable = JSON.stringify(listRes2.json.result.tools) === rec.toolsListJson1
        } else if (roleTag === 'worker') {
          const wRead = await mcpCall(mcpEndpoint, 'agentdeck_memory_read', { ids: ['lead-added'] }, 3)
          const wUpsert = await mcpCall(mcpEndpoint, 'agentdeck_memory_upsert', {
            category: 'pitfall',
            title: '队员越权写入',
            content: '应被拒绝'
          }, 4)
          const wDel = await mcpCall(mcpEndpoint, 'agentdeck_memory_delete', { id: 'lead-added' }, 5)
          rec.workerReadOk = !wRead.isError && wRead.payload.entries?.length === 1
          rec.workerUpsertRejected = wUpsert.isError
          rec.workerDeleteRejected = wDel.isError
        } else if (roleTag === 'solo') {
          const sDel = await mcpCall(mcpEndpoint, 'agentdeck_memory_delete', { id: 'lead-added', reason: '验证删除通路' }, 3)
          rec.soloDeleteOk = !sDel.isError && sDel.payload.deletedId === 'lead-added'
        }

        observed[roleTag] = rec
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'done' }, turn)
          events.onTurnEnd({ ok: true, response: 'done' }, turn)
        })
        return { sessionId: `sess_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }

    const runner = new TaskRunner(
      store,
      new Map([['mcpmem', fakeBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false })
    )
    runner.attachTeam(() => team)
    runner.attachSharedDir(() => sharedDir)

    // 5a. 空记忆工作区不注入索引块
    const emptyDir = path.join(tmpDir, 'empty-workspace')
    fs.mkdirSync(emptyDir, { recursive: true })
    const emptyTask = store.create({ title: '空库任务', prompt: '做点啥', workdir: emptyDir, backend: 'mcpmem', agentId: 'ag_solo' })
    roleByTaskId.set(emptyTask.id, 'empty')
    runner.enqueue(emptyTask)
    await waitForStatus(store, emptyTask.id, ['done', 'failed'])
    check(!observed.empty.userPrompt.includes('【工作区避坑记忆索引'), '空记忆工作区首轮不注入多余索引块')

    // 5b. 领队任务：首轮索引注入在 userPrompt 而非 systemPrompt、4 工具完整且读写正常、tools/list 稳定
    const leadTask = store.create({ title: '领队任务', prompt: '改 core', workdir: repoDir, backend: 'mcpmem', agentId: 'ag_lead' })
    roleByTaskId.set(leadTask.id, 'lead')
    runner.enqueue(leadTask)
    await waitForStatus(store, leadTask.id, ['done', 'failed'])
    const leadObs = observed.lead
    check(
      leadObs.userPrompt.includes('【工作区避坑记忆索引')
      && leadObs.userPrompt.includes('core-pitfall')
      && !leadObs.userPrompt.includes('drifted/broken')
      && !leadObs.systemPrompt.includes('core-pitfall'),
      '非空全 fresh 记忆库仅在首条用户消息末尾附紧凑索引、不含无效漂移提示且绝不注入 systemPrompt'
    )
    check(
      leadObs.systemPrompt.includes('同一队员')
      && leadObs.systemPrompt.includes('agentdeck_memory_read')
      && leadObs.systemPrompt.includes('默认不写')
      && !leadObs.systemPrompt.includes('任务收尾前检视沉淀'),
      'Host Framing 含同队员并行派多单说明与保守记忆纪律（默认不写、去除收尾催写）'
    )
    check(
      ['agentdeck_memory_read', 'agentdeck_memory_search', 'agentdeck_memory_upsert', 'agentdeck_memory_delete'].every((n) => leadObs.toolNames.includes(n))
      && leadObs.schemaRestrictedOk,
      '领队 tools/list 暴露全部 4 个工作区记忆工具且 upsert schema 仅开放三类（保留 context 只读检索）'
    )
    check(Array.isArray(leadObs.ctxPayload.workspaceMemory) && leadObs.ctxPayload.workspaceMemory.length === 1, 'agentdeck_context 返回工作区记忆目录')
    check(
      leadObs.readOk && leadObs.searchOk && leadObs.ctxRejected && leadObs.upsertOk && leadObs.runLimitAtomicOk && leadObs.updateAfterCapOk && leadObs.toolsListStable,
      `领队读写检索、context 拒写、并发单次新建上限（${sharedMemMod.WORKSPACE_MEMORY_MAX_CREATES_PER_RUN} 条）与触顶后更新已有条目均正常且 tools/list 稳定`
    )
    const leadEvents = store.readEvents(leadTask.id)
    check(leadEvents.some((e) => e.kind === 'status' && String(e.text ?? '').includes('记录工作区记忆')), '领队写入记忆在任务时间线落留痕事件')

    // 5c. 队员任务（跑在隔离 worktree）：只读，禁止写删
    const workerTask = store.create({ title: '队员任务', prompt: '子任务', workdir: wtDir, backend: 'mcpmem', agentId: 'ag_worker', parentTaskId: leadTask.id })
    roleByTaskId.set(workerTask.id, 'worker')
    runner.enqueue(workerTask)
    await waitForStatus(store, workerTask.id, ['done', 'failed'])
    const wObs = observed.worker
    check(
      wObs.toolNames.includes('agentdeck_memory_read') && wObs.toolNames.includes('agentdeck_memory_search')
      && !wObs.toolNames.includes('agentdeck_memory_upsert') && !wObs.toolNames.includes('agentdeck_memory_delete'),
      '队员 tools/list 仅暴露只读记忆工具（隐藏 upsert/delete）'
    )
    check(!wObs.userPrompt.includes('更新或删除'), '只读队员记忆索引头不提示更新或删除操作')
    check(wObs.workerReadOk && wObs.workerUpsertRejected && wObs.workerDeleteRejected, '队员在隔离 worktree 可读到领队刚写的记忆，且越权写/删被运行时拒绝')

    // 5d. 单兵任务：支持删除
    const soloTask = store.create({ title: '单兵任务', prompt: '清理记忆', workdir: repoDir, backend: 'mcpmem', agentId: 'ag_solo' })
    roleByTaskId.set(soloTask.id, 'solo')
    runner.enqueue(soloTask)
    await waitForStatus(store, soloTask.id, ['done', 'failed'])
    check(observed.solo.soloDeleteOk, '单兵角色支持调用 agentdeck_memory_delete 清理过期记忆')

    // 5e. 不分配工作区任务：workspaceKind='no-workspace'，不暴露记忆工具且不返回 workspaceMemory
    const unboundTask = store.create({ title: '无工作区任务', prompt: '纯问答调研', workdir: '', backend: 'mcpmem', agentId: 'ag_solo' })
    roleByTaskId.set(unboundTask.id, 'unbound')
    runner.enqueue(unboundTask)
    await waitForStatus(store, unboundTask.id, ['done', 'failed'])
    const uObs = observed.unbound
    check(
      uObs.ctxPayload?.workspace?.kind === 'no-workspace'
      && uObs.ctxPayload?.workspace?.workdir === ''
      && uObs.ctxPayload?.workspaceMemory === undefined,
      '无工作区任务：agentdeck_context 声明 no-workspace 且不返回 workspaceMemory'
    )
    const workspaceMemoryTools = ['agentdeck_memory_read', 'agentdeck_memory_search', 'agentdeck_memory_upsert', 'agentdeck_memory_delete']
    check(
      workspaceMemoryTools.every((n) => !uObs.toolNames.includes(n))
      && uObs.systemPrompt.includes('未分配本地工作区目录'),
      '无工作区任务：tools/list 不暴露记忆工具，systemPrompt 明确未分配本地工作区'
    )

    await runner.shutdown()
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

if (failures > 0) {
  console.log(`\n❌ WORKSPACE MEMORY SMOKE FAILED（${failures} 项）`)
  process.exit(1)
}
console.log('\n✅ WORKSPACE MEMORY SMOKE PASSED')
