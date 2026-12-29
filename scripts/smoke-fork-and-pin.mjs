// Issue 置顶/挂起 + 会话分叉（Fork）全链路冒烟测试（全本地、无外部模型/网络调用）：
// 1. IssueStore pinned / pinNote CRUD 与 30 天 retention 清理豁免
// 2. ipc-validation：parseIssuePatch (pinned/pinNote) 与 parseIssueFork
// 3. src/main/fork.ts & prompts/fork.ts：模式判定、快照提取（回合/文件/截断）与边界提示词
// 4. 四大原生后端适配器 Fork 契约（claude / codex / opencode CLI & Server / zcode app-server）
// 5. TaskRunner 端到端：原生 Fork 零污染原会话、失败自动回退快照模式、跨后端快照派生
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-fork-pin')
fs.mkdirSync(bundleDir, { recursive: true })
const load = async (source, name) => {
  const outfile = path.join(bundleDir, `${name}.cjs`)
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

const [
  sharedTypes,
  { TaskStore },
  { IssueStore },
  { TaskService },
  { sweepExpiredIssues },
  validation,
  forkMod,
  promptsMod,
  { TaskRunner },
  claudeMod,
  codexMod,
  opencodeMod,
  opencodeServerMod,
  zcodeMod
] = await Promise.all([
  load('src/shared/types.ts', 'shared-types'),
  load('src/main/store.ts', 'store'),
  load('src/main/issue-store.ts', 'issue-store'),
  load('src/main/task-service.ts', 'task-service'),
  load('src/main/retention.ts', 'retention'),
  load('src/main/ipc-validation.ts', 'ipc-validation'),
  load('src/main/fork.ts', 'fork'),
  load('src/main/prompts/index.ts', 'prompts'),
  load('src/main/runner.ts', 'runner'),
  load('src/main/backends/claude.ts', 'claude'),
  load('src/main/backends/codex.ts', 'codex'),
  load('src/main/backends/opencode.ts', 'opencode'),
  load('src/main/backends/opencode-server.ts', 'opencode-server'),
  load('src/main/backends/zcode.ts', 'zcode')
])

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitForStatus(store, taskId, statuses, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const task = store.get(taskId)
    if (task && statuses.includes(task.status)) return task
    await wait(20)
  }
  throw new Error(`timeout waiting for ${taskId}, status=${store.get(taskId)?.status}`)
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-fork-pin-smoke-'))
const DAY = 86_400_000
const now = Date.now()
const prevPath = process.env.PATH ?? ''
const prevHome = process.env.USERPROFILE

try {
  console.log('1. Issue 置顶/挂起元数据与 30 天保留窗豁免：')
  {
    const dataDir = path.join(tmpDir, 'retention-data')
    const store = new TaskStore(dataDir)
    const issueStore = new IssueStore(dataDir)
    const service = new TaskService({ store, issueStore })

    const makeOldDone = (title, ageDays = 45) => {
      const t = store.create({ title, prompt: title, workdir: '', backend: 'fake' })
      store.update(t.id, { status: 'done', createdAt: now - ageDays * DAY, startedAt: now - ageDays * DAY, endedAt: now - ageDays * DAY + 500 })
      return store.get(t.id)
    }

    const oldPinned = makeOldDone('挂起等待后端字段的老需求')
    const oldUnpinned = makeOldDone('早已完成待清理需求')
    issueStore.sync(store.list())

    const updated = issueStore.update(`iss_${oldPinned.id}`, { pinned: true, pinNote: '  等后端给出回调验签字段  ' })
    assert.equal(updated?.pinned, true, '置顶状态写入成功')
    assert.ok(typeof updated?.pinnedAt === 'number' && updated.pinnedAt > 0, '自动记录 pinnedAt')
    assert.equal(updated?.pinNote, '等后端给出回调验签字段', 'pinNote 自动 trim 并保留')

    const report = await sweepExpiredIssues({
      store,
      issueStore,
      taskService: service,
      activeGoalIssueIds: () => new Set(),
      activeMeetingIssueIds: () => new Set(),
      forget: () => {},
      eventLog: { append: () => {} },
      now: () => now
    })
    assert.equal(report.deletedIssues, 1, '仅清理未置顶的超龄 Issue')
    assert.ok(issueStore.get(`iss_${oldPinned.id}`)?.pinned === true, '置顶 Issue 豁免 30 天清理')
    assert.ok(!issueStore.get(`iss_${oldUnpinned.id}`), '未置顶超龄 Issue 仍按 30 天规则清理')

    const unpinned = issueStore.update(`iss_${oldPinned.id}`, { pinned: false })
    assert.equal(unpinned?.pinned, undefined, '取消置顶后清除 pinned')
    assert.equal(unpinned?.pinNote, undefined, '取消置顶默认一并清除 pinNote')
    console.log('  OK IssueStore 置顶/备注 CRUD 与 retention 豁免')
  }

  console.log('2. IPC 参数校验与纯函数辅助：')
  {
    const patch = validation.parseIssuePatch({ pinned: true, pinNote: `  ${'a'.repeat(150)}  ` })
    assert.equal(patch.pinned, true)
    assert.equal(patch.pinNote.length, 120, 'pinNote 上限截断 120 字')
    assert.throws(() => validation.parseIssuePatch({ pinned: 'yes' }), /布尔值/)

    const forkParsed = validation.parseIssueFork({
      sourceTaskId: 't_src',
      prompt: '  补全边界测试  ',
      pinSource: true,
      pinNote: '等设计稿'
    })
    assert.equal(forkParsed.sourceTaskId, 't_src')
    assert.equal(forkParsed.prompt, '补全边界测试')
    assert.equal(forkParsed.pinSource, true)
    assert.throws(() => validation.parseIssueFork({ sourceTaskId: 't_src', prompt: '   ' }), /不能为空|必填|prompt/)
    assert.throws(() => validation.parseIssueFork({ sourceTaskId: 't_src', prompt: 'ok', backend: 'invalid' }), /不支持的后端/)

    assert.equal(sharedTypes.backendSupportsNativeFork('claude'), true)
    assert.equal(sharedTypes.backendSupportsNativeFork('codex'), true)
    assert.equal(sharedTypes.backendSupportsNativeFork('zcode'), true)
    assert.equal(sharedTypes.backendSupportsNativeFork('opencode'), true)
    assert.equal(sharedTypes.backendSupportsNativeFork('agy'), false)
    assert.equal(sharedTypes.backendSupportsNativeFork('dsh'), false)

    assert.equal(forkMod.resolveForkMode({ backend: 'claude', sessionId: 'ses_1' }, 'claude'), 'native')
    assert.equal(forkMod.resolveForkMode({ backend: 'claude', sessionId: 'ses_1' }, 'codex'), 'snapshot', '跨后端切换自动降级为快照')
    assert.equal(forkMod.resolveForkMode({ backend: 'claude', sessionId: '' }, 'claude'), 'snapshot', '无 sessionId 自动降级为快照')
    assert.equal(forkMod.resolveForkMode({ backend: 'agy', sessionId: 'conv_1' }, 'agy'), 'snapshot', '不支持原生 Fork 的后端降级为快照')

    const snapshot = forkMod.buildForkSnapshotContext(
      { id: 't_1', title: '排查登录问题', prompt: '查清 token 刷新失败原因', workdir: 'd:/repo', backend: 'claude', gitStat: ' src/auth.ts | 10 ++++++----\n 1 file changed' },
      { identifier: 'YOU-12', title: '排查登录问题' },
      [
        { seq: 1, ts: 1, kind: 'user', text: '先看 auth.ts' },
        { seq: 2, ts: 2, kind: 'tool', text: 'Edit', data: { phase: 'result', edit: { file: 'src/session.ts', additions: 3, deletions: 1 } } },
        { seq: 3, ts: 3, kind: 'final', text: '发现 refresh 缺少并发互斥锁' }
      ]
    )
    assert.ok(snapshot.includes('YOU-12') && snapshot.includes('refresh 缺少并发互斥锁') && snapshot.includes('src/session.ts') && snapshot.includes('src/auth.ts'))

    const nativePrompt = promptsMod.buildForkNativePrompt('实现新功能', 'YOU-12')
    assert.ok(nativePrompt.startsWith(promptsMod.FORK_NATIVE_CUE_HEADER) && nativePrompt.includes('不要**继续推进原任务'))
    const snapPrompt = promptsMod.buildForkSnapshotPrompt('Line 1\nLine 2', '新需求', 'YOU-12')
    assert.ok(snapPrompt.includes('> Line 1\n> Line 2') && snapPrompt.includes('新需求'))
    console.log('  OK 校验、模式判定与上下文快照构建')
  }

  console.log('3. 四大原生后端 Fork 协议契约（假 CLI / Server / App-Server）：')
  {
    const binDir = path.join(tmpDir, 'fake-bin')
    const homeDir = path.join(tmpDir, 'fake-home')
    fs.mkdirSync(binDir, { recursive: true })
    fs.mkdirSync(path.join(homeDir, '.zcode', 'cli'), { recursive: true })
    fs.mkdirSync(path.join(homeDir, '.zcode', 'v2'), { recursive: true })
    fs.writeFileSync(path.join(homeDir, '.zcode', 'cli', 'config.json'), JSON.stringify({ model: { main: 'zai/glm-5' } }))
    fs.writeFileSync(path.join(homeDir, '.zcode', 'v2', 'provider_config.json'), JSON.stringify({ providerRules: {} }))

    const cliLogFile = path.join(tmpDir, 'cli-invocations.jsonl')
    const fakeCliScript = path.join(tmpDir, 'fake-cli.cjs')
    fs.writeFileSync(fakeCliScript, `
const fs = require('node:fs');
const [,, tool, logFile, ...args] = process.argv;
let stdin = '';
process.stdin.setEncoding('utf8').on('data', (c) => { stdin += c; }).on('end', () => {
  fs.appendFileSync(logFile, JSON.stringify({ tool, args, stdin }) + '\\n');
  if (tool === 'claude') {
    if (args.includes('--fork-session') && args.includes('src_echo_same')) {
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'src_echo_same', model: 'sonnet', claude_code_version: '2.0' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'ok', total_cost_usd: 0, num_turns: 1, duration_ms: 5, usage: {} }) + '\\n');
      return;
    }
    const sid = args.includes('--fork-session') ? 'claude_forked_2' : (args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'claude_src_1');
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet', claude_code_version: '2.0' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'claude-' + sid, total_cost_usd: 0, num_turns: 1, duration_ms: 5, usage: {} }) + '\\n');
  } else if (tool === 'codex') {
    const isFork = args[0] === 'exec' && args[1] === 'fork';
    const isResume = args[0] === 'exec' && args[1] === 'resume';
    const sid = isFork ? 'codex_forked_2' : (isResume ? args[2] : 'codex_src_1');
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: sid }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex-' + sid } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: {} }) + '\\n');
  } else if (tool === 'opencode') {
    const isFork = args.includes('--fork');
    const sid = isFork ? 'oc_forked_2' : (args.includes('-s') ? args[args.indexOf('-s') + 1] : 'oc_src_1');
    process.stdout.write(JSON.stringify({ type: 'text', sessionID: sid, part: { id: 'p1', type: 'text', text: 'oc-' + sid } }) + '\\n');
  }
});
`, 'utf8')

    const makeShim = (name) => {
      if (process.platform === 'win32') {
        const modDir = path.join(binDir, 'node_modules', name)
        fs.mkdirSync(modDir, { recursive: true })
        const entry = path.join(modDir, 'cli.js')
        fs.writeFileSync(entry, `process.argv.splice(2, 0, ${JSON.stringify(name)}, ${JSON.stringify(cliLogFile)});\nrequire(${JSON.stringify(fakeCliScript)});\n`)
        fs.writeFileSync(path.join(binDir, `${name}.cmd`), `@echo off\r\n"%dp0%\\node_modules\\${name}\\cli.js" %*\r\n`)
      } else {
        const p = path.join(binDir, name)
        fs.writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${fakeCliScript}" ${name} "${cliLogFile}" "$@"\n`)
        fs.chmodSync(p, 0o755)
      }
    }
    makeShim('claude')
    makeShim('codex')
    makeShim('opencode')

    const fakeZcodeBundle = path.join(tmpDir, 'fake-zcode.cjs')
    fs.mkdirSync(path.join(tmpDir, 'provider'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, 'provider', 'zcode-builtin.json'), JSON.stringify({ revision: 1, config: {} }))
    const zcodeLogFile = path.join(tmpDir, 'zcode-rpc.jsonl')
    fs.writeFileSync(fakeZcodeBundle, `
const fs = require('node:fs');
const readline = require('node:readline');
const logFile = ${JSON.stringify(zcodeLogFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(logFile, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'session/resume') {
    send({ id: msg.id, result: { session: { sessionId: msg.params.sessionId } } });
  } else if (msg.method === 'session/fork') {
    send({ id: msg.id, result: { forkedSessionId: 'zc_forked_2', parentSessionId: msg.params.sessionId, response: 'ok', snapshot: {} } });
  } else if (msg.method === 'session/close' || msg.method === 'session/subscribe' || msg.method === 'session/setModel') {
    send({ id: msg.id, result: {} });
  } else if (msg.method === 'session/send') {
    send({ id: msg.id, result: {} });
    setImmediate(() => {
      send({ method: 'session/event', params: { sessionId: msg.params.sessionId, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'zcode-fork-ok' } } });
      send({ method: 'v4/telemetry/event', params: { kind: 'turn.terminal', status: 'success' } });
    });
  }
});
`, 'utf8')

    process.env.PATH = `${binDir}${path.delimiter}${prevPath}`
    if (process.platform === 'win32') process.env.USERPROFILE = homeDir

    // 3a. Claude CLI fork + 同 id 拒绝校验
    const claude = claudeMod.createClaudeBackend()
    assert.equal(claude.supportsFork, true)
    const cs = await claude.start({ prompt: 'fork prompt', workdir: tmpDir, mode: 'yolo', forkFromSessionId: 'claude_src_1', events: { onEvent: () => {}, onTurnEnd: () => {} } })
    assert.equal(cs.sessionId, 'claude_forked_2', 'claude --fork-session 返回新 sessionId')
    await cs.send('follow up')
    await cs.close()
    await assert.rejects(
      () => claude.start({ prompt: 'bad', workdir: tmpDir, mode: 'yolo', forkFromSessionId: 'src_echo_same', events: { onEvent: () => {}, onTurnEnd: () => {} } }),
      /未返回新会话 ID/
    )

    // 3b. Codex CLI fork + follow up resume
    const codex = codexMod.createCodexBackend()
    assert.equal(codex.supportsFork, true)
    const xs = await codex.start({ prompt: 'fork codex', workdir: tmpDir, mode: 'yolo', forkFromSessionId: 'codex_src_1', events: { onEvent: () => {}, onTurnEnd: () => {} } })
    assert.equal(xs.sessionId, 'codex_forked_2', 'codex exec fork 返回新 thread_id')
    await xs.send('next turn')
    await xs.close()

    // 3c. OpenCode CLI fork + Server fork
    const ocWrapper = opencodeMod.createOpencodeBackend({ cliOnly: true })
    assert.equal(ocWrapper.supportsFork, true)
    const osess = await ocWrapper.start({ prompt: 'fork oc', workdir: tmpDir, mode: 'yolo', forkFromSessionId: 'oc_src_1', events: { onEvent: () => {}, onTurnEnd: () => {} } })
    assert.equal(osess.sessionId, 'oc_forked_2', 'opencode -s <id> --fork 返回新 sessionId')
    await osess.close()

    const serverCalls = []
    // 真实 server 在收到 prompt 之后才产出本回合事件；抢先发出会被当作旧回合事件丢弃
    let markPrompted
    const prompted = new Promise((resolve) => { markPrompted = resolve })
    const ocServer = opencodeServerMod.createOpencodeServerBackend({
      baseUrl: 'http://fake-oc',
      fetch: async (input, init = {}) => {
        const u = new URL(input)
        serverCalls.push(`${init.method ?? 'GET'} ${u.pathname}`)
        if (u.pathname === '/global/health') return new Response(JSON.stringify({ healthy: true, version: '1.14.46' }))
        if (u.pathname === '/session/oc_srv_1/fork' && init.method === 'POST') return new Response(JSON.stringify({ id: 'oc_srv_forked' }))
        if (u.pathname === '/session/oc_srv_forked/prompt_async') { markPrompted(); return new Response(null, { status: 204 }) }
        if (u.pathname === '/event') {
          await prompted
          const sse = [
            { id: '1', type: 'message.part.delta', properties: { sessionID: 'oc_srv_forked', field: 'text', delta: 'srv-ok' } },
            { id: '2', type: 'session.idle', properties: { sessionID: 'oc_srv_forked' } }
          ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
          return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
        }
        if (u.pathname === '/session/oc_srv_forked/message') return new Response('[]')
        if (u.pathname === '/session/oc_srv_forked' && init.method === 'DELETE') return new Response('true')
        throw new Error(`unexpected ${u.pathname}`)
      }
    })
    assert.equal(ocServer.supportsFork, true)
    let ocTurnRes
    const srvSess = await ocServer.start({
      prompt: 'fork oc srv', workdir: tmpDir, mode: 'build', forkFromSessionId: 'oc_srv_1',
      events: { onEvent: () => {}, onTurnEnd: (r) => { ocTurnRes = r } }
    })
    await wait(50)
    assert.equal(srvSess.sessionId, 'oc_srv_forked', 'OpenCode Server 调 POST /session/:id/fork 并建立新会话')
    assert.ok(serverCalls.includes('POST /session/oc_srv_1/fork'))
    assert.equal(ocTurnRes?.ok, true)
    await srvSess.close()

    // 3d. ZCode app-server session/fork + mcpServers 重挂载
    const zcode = zcodeMod.createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fakeZcodeBundle }))
    assert.equal(zcode.supportsFork, true)
    let zTurnEnded
    const zs = await zcode.start({
      prompt: 'fork zc', workdir: tmpDir, mode: 'yolo', forkFromSessionId: 'zc_src_1',
      mcpEndpoint: { serverName: 'agentdeck', url: 'http://127.0.0.1:4444/mcp', token: 'tok_zc' },
      events: {
        onEvent: () => {},
        onTurnEnd: (r) => { zTurnEnded = r }
      }
    })
    for (let i = 0; i < 40 && !zTurnEnded; i++) await wait(20)
    assert.equal(zs.sessionId, 'zc_forked_2', 'ZCode session/fork 返回 forkedSessionId')
    assert.equal(zTurnEnded?.ok, true)
    await zs.close()

    const cliInvokes = fs.readFileSync(cliLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.ok(cliInvokes.some((x) => x.tool === 'claude' && x.args.includes('--resume') && x.args.includes('--fork-session')), 'claude 首轮使用 --resume --fork-session')
    assert.ok(cliInvokes.some((x) => x.tool === 'claude' && x.args.includes('--resume') && x.args.includes('claude_forked_2') && !x.args.includes('--fork-session')), 'claude followUp 对新 sessionId 正常 resume、不二次 fork')
    assert.ok(cliInvokes.some((x) => x.tool === 'codex' && x.args[0] === 'exec' && x.args[1] === 'fork' && x.args[2] === 'codex_src_1'), 'codex 首轮使用 exec fork <id>')
    assert.ok(cliInvokes.some((x) => x.tool === 'codex' && x.args[0] === 'exec' && x.args[1] === 'resume' && x.args[2] === 'codex_forked_2'), 'codex followUp 对新 thread_id 正常 resume')
    assert.ok(cliInvokes.some((x) => x.tool === 'opencode' && x.args.includes('-s') && x.args.includes('--fork')), 'opencode CLI 首轮使用 -s <id> --fork')

    const zCalls = fs.readFileSync(zcodeLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(
      zCalls.slice(0, 5).map((c) => c.method),
      ['session/resume', 'session/fork', 'session/close', 'session/close', 'session/resume'],
      'ZCode 严格按 resume → fork → close → close → resume(mcpServers) 序列重挂载 MCP'
    )
    assert.equal(zCalls[4].params.sessionId, 'zc_forked_2')
    assert.equal(zCalls[4].params.mcpServers?.[0]?.name, 'agentdeck')
    console.log('  OK 四大原生后端（Claude / Codex / OpenCode / ZCode）Fork 协议全通过')
  }

  console.log('4. TaskRunner 端到端：原生 Fork、异常自动回退快照、源会话 0 污染：')
  {
    const storeDir = path.join(tmpDir, 'runner-store')
    const store = new TaskStore(storeDir)
    const issueStore = new IssueStore(storeDir)
    const service = new TaskService({ store, issueStore })

    const recordedStarts = []
    let failNextNativeFork = false
    const nativeBackend = {
      id: 'claude',
      label: 'FakeClaude',
      supportsResume: true,
      supportsFork: true,
      systemPromptMode: 'native',
      delegationTransport: 'prompt',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ prompt, forkFromSessionId, resumeSessionId, events, turn, taskId }) {
        recordedStarts.push({ taskId, prompt, forkFromSessionId, resumeSessionId })
        if (forkFromSessionId && failNextNativeFork) {
          events.onTurnEnd({ response: '', ok: false, error: 'upstream session file missing' }, turn)
          throw Object.assign(new Error('upstream session file missing'), { delivery: failNextNativeFork })
        }
        const sid = forkFromSessionId ? `forked_${taskId}` : (resumeSessionId ?? `root_${taskId}`)
        events.onSessionId?.(sid, turn)
        const reply = `reply:${sid}`
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: reply }, turn)
          events.onTurnEnd({ ok: true, response: reply }, turn)
        })
        return {
          sessionId: sid,
          turnScoped: true,
          async send(content, nextTurn) {
            recordedStarts.push({ taskId, prompt: content, resumeSessionId: sid })
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: `follow:${sid}` }, nextTurn)
              events.onTurnEnd({ ok: true, response: `follow:${sid}` }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const runner = new TaskRunner(store, new Map([['claude', nativeBackend]]), () => ({ concurrency: 2, workerConcurrency: 1, mode: 'yolo', notify: false }))

    // 创建已完成的源任务
    const srcTask = service.createTask({ title: '原认证排查', prompt: '查清 token 过期原因', workdir: tmpDir, backend: 'claude' })
    runner.enqueue(srcTask)
    const doneSrc = await waitForStatus(store, srcTask.id, ['done'])
    assert.equal(doneSrc.sessionId, `root_${srcTask.id}`)

    // 4a. 原生 Fork 成功路径 + 后续 followUp 只走新 sessionId
    const forkOkTask = service.createTask({
      title: '基于排查补测试',
      prompt: '补充 refresh 并发单测',
      workdir: tmpDir,
      backend: 'claude',
      forkedFromTaskId: doneSrc.id,
      forkedFromIssueId: doneSrc.issueId,
      forkFromSessionId: doneSrc.sessionId,
      forkMode: 'native'
    })
    runner.enqueue(forkOkTask)
    const doneFork = await waitForStatus(store, forkOkTask.id, ['done'])
    assert.equal(doneFork.sessionId, `forked_${forkOkTask.id}`, '原生 Fork 拿到全新 sessionId')
    assert.equal(store.get(srcTask.id)?.sessionId, `root_${srcTask.id}`, '源任务 sessionId 完全不受影响')
    assert.equal(store.get(srcTask.id)?.eventCount, doneSrc.eventCount, '源任务事件数零增加（0 污染）')
    const okStartCall = recordedStarts.find((c) => c.taskId === forkOkTask.id && c.forkFromSessionId)
    assert.ok(okStartCall?.prompt.includes(promptsMod.FORK_NATIVE_CUE_HEADER), '原生 Fork 首条消息带防跑偏边界提示')
    const okFollow = await runner.followUp(forkOkTask.id, '再加一条集成测试')
    assert.equal(okFollow.ok, true)
    const followCall = recordedStarts.find((c) => c.taskId === forkOkTask.id && c.prompt === '再加一条集成测试')
    assert.equal(followCall?.resumeSessionId, `forked_${forkOkTask.id}`, '后续追问走自己的新 sessionId，不再触发 Fork')

    // 4b. 原生 Fork 异常失败 → 自动留痕并无缝回退到上下文快照模式完成执行
    failNextNativeFork = 'not_sent'
    const forkFallbackTask = service.createTask({
      title: '回退测试',
      prompt: '修复 refresh 竞态',
      workdir: tmpDir,
      backend: 'claude',
      forkedFromTaskId: doneSrc.id,
      forkedFromIssueId: doneSrc.issueId,
      forkFromSessionId: doneSrc.sessionId,
      forkMode: 'native'
    })
    runner.enqueue(forkFallbackTask)
    const doneFallback = await waitForStatus(store, forkFallbackTask.id, ['done'])
    assert.equal(doneFallback.forkMode, 'snapshot', '原生 Fork 失败后任务 forkMode 翻转为 snapshot')
    assert.equal(doneFallback.forkFromSessionId, undefined)
    assert.equal(doneFallback.sessionId, `root_${forkFallbackTask.id}`, '回退启动建立全新独立会话')
    const fbEvents = store.readEvents(forkFallbackTask.id)
    assert.ok(fbEvents.some((e) => e.kind === 'status' && String(e.text ?? '').includes('已自动回退为上下文快照模式启动')), '时间线明确记录原生 Fork 回退痕迹')
    const fbSecondStart = recordedStarts.filter((c) => c.taskId === forkFallbackTask.id).pop()
    assert.ok(!fbSecondStart?.forkFromSessionId && fbSecondStart?.prompt.includes('【参考上下文'), '回退第二次启动以快照引用上下文重新发起')

    failNextNativeFork = 'uncertain'
    const uncertain = service.createTask({
      title: '分叉写出后断链', prompt: '不可重复执行', workdir: tmpDir, backend: 'claude',
      forkedFromTaskId: doneSrc.id, forkedFromIssueId: doneSrc.issueId, forkFromSessionId: doneSrc.sessionId, forkMode: 'native'
    })
    runner.enqueue(uncertain)
    const failed = await waitForStatus(store, uncertain.id, ['failed'])
    assert.equal(failed.forkMode, 'native')
    assert.equal(recordedStarts.filter(c => c.taskId === uncertain.id).length, 1, '原生分叉结果不明禁止重发快照')
    await runner.shutdown()
    console.log('  OK TaskRunner 原生 Fork、源会话零污染与失败自动回退快照')
  }
} finally {
  process.env.PATH = prevPath
  if (prevHome !== undefined) process.env.USERPROFILE = prevHome
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

console.log('\n✅ FORK & PIN SMOKE PASSED')
