import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-resilience-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-resilience-'))

try {
  const emptyHome = path.join(temp, 'empty-home')
  fs.mkdirSync(emptyHome, { recursive: true })
  for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name]
  Object.assign(process.env, {
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    XDG_CONFIG_HOME: path.join(emptyHome, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(temp, 'global'),
    GIT_TERMINAL_PROMPT: '0'
  })

  const outfile = path.join(temp, 'resilience.cjs')
  await build({
    stdin: {
      contents: [
        `export * from './src/main/git-ui/progress'`,
        `export * from './src/main/git-ui/exec'`,
        `export * from './src/main/git-ui/sync'`,
        `export * from './src/main/git-ui/commit'`,
        `export * from './src/main/git-ui/output'`,
        `export * from './src/main/git-ui/guard'`,
        `export * from './src/main/git-ui/index'`,
        `export * from './src/shared/git-ui'`
      ].join('\n'),
      resolveDir: root
    },
    plugins: [{
      name: 'electron-stub',
      setup(builder) {
        builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `export const ipcMain = { handle: () => {} }; export const safeStorage = { isEncryptionAvailable: () => false }`
        }))
      }
    }],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile
  })

  const {
    parseGitProgressLine,
    createGitProgressTracker,
    formatGitProgressLabel,
    runGitStream,
    sync,
    extractOverwrittenUntrackedFiles,
    isPrivateOrLoopbackOrigin,
    sanitizeProxyUrl,
    discardFiles,
    GitOutput,
    clipHeadTailUtf8,
    HeadTailTextBuffer,
    FoldingTextWindow,
    sanitizeGitOutput,
    GitWorkbenchService,
    detectConflict,
    verifyIndexLockContainer
  } = createRequire(import.meta.url)(outfile)

  // =========================================================================
  // 1. G2 纯函数解析与单调推进器单测
  // =========================================================================
  {
    const enumLine = parseGitProgressLine('remote: Enumerating objects: 711, done.')
    assert.equal(enumLine?.kind, 'enumerating')
    assert.equal(enumLine?.done, 711)

    const recvLine = parseGitProgressLine('Receiving objects:  64% (128/200), 210.50 MiB | 8.50 MiB/s')
    assert.equal(recvLine?.kind, 'receiving')
    assert.equal(recvLine?.percent, 64)
    assert.equal(recvLine?.done, 128)
    assert.equal(recvLine?.total, 200)
    assert.equal(recvLine?.transferredText, '210.50 MiB')
    assert.equal(recvLine?.speedText, '8.50 MiB/s')
    assert.ok(recvLine?.transferredBytes && recvLine.transferredBytes > 200 * 1024 * 1024)
    assert.match(formatGitProgressLabel(recvLine), /接收对象 64% \(128\/200\) · 210\.50 MiB \| 8\.50 MiB\/s/)

    const updateLine = parseGitProgressLine('Updating files:  75% (350/467)')
    assert.equal(updateLine?.kind, 'updating')
    assert.equal(updateLine?.percent, 75)
    assert.equal(updateLine?.done, 350)

    const lfsLine = parseGitProgressLine('Filtering content:  50% (10/20), 120.00 MiB | 12.00 MiB/s')
    assert.equal(lfsLine?.kind, 'filtering')
    assert.equal(lfsLine?.percent, 50)

    const rebaseLine = parseGitProgressLine('Rebasing (3/10)')
    assert.equal(rebaseLine?.kind, 'rebasing')
    assert.equal(rebaseLine?.percent, 30)
    assert.equal(rebaseLine?.done, 3)
    assert.equal(rebaseLine?.total, 10)

    const tracker = createGitProgressTracker()
    assert.ok(tracker.feed('Receiving objects: 64% (128/200), 18.00 MiB | 8.50 MiB/s\r'))
    // 相同行重复不得续命
    assert.equal(tracker.feed('Receiving objects: 64% (128/200), 18.00 MiB | 0 bytes/s\r'), undefined)
    // 回退不得续命
    assert.equal(tracker.feed('Receiving objects: 50% (100/200), 10.00 MiB | 8.50 MiB/s\r'), undefined)
    // 大单文件百分比未变但字节数递增必须视为有效推进
    const bigBlobAdvance = tracker.feed('Receiving objects: 64% (128/200), 26.50 MiB | 8.50 MiB/s\r')
    assert.ok(bigBlobAdvance, '大文件传输字节数增长应触发单调推进')
    assert.equal(bigBlobAdvance.transferredText, '26.50 MiB')
    // 跨 chunk 拆分仍能识别
    assert.equal(tracker.feed('Updating files: 40% '), undefined)
    const splitDone = tracker.feed('(40/100)\r')
    assert.equal(splitDone?.kind, 'updating')
    assert.equal(splitDone?.percent, 40)
    console.log('✓ G2 进度解析与单调推进器单测通过')
  }

  // =========================================================================
  // 2. G2 exec.ts 进度推进延期、停滞超时、假心跳拒续命、绝对上限兜底
  // =========================================================================
  const sandboxRepo = path.join(temp, 'sandbox')
  fs.mkdirSync(sandboxRepo)
  const runLocalGit = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
  runLocalGit(sandboxRepo, 'init', '-b', 'main')
  runLocalGit(sandboxRepo, 'config', 'user.name', 'Smoke')
  runLocalGit(sandboxRepo, 'config', 'user.email', 'smoke@example.invalid')
  fs.writeFileSync(path.join(sandboxRepo, 'README.md'), 'hello\n')
  runLocalGit(sandboxRepo, 'add', 'README.md')
  runLocalGit(sandboxRepo, 'commit', '-m', 'init')

  const nodeBin = process.execPath.replace(/\\/g, '/')
  const makeNodeScript = (name, code) => {
    const scriptPath = path.join(temp, name)
    fs.writeFileSync(scriptPath, code, 'utf8')
    return scriptPath.replace(/\\/g, '/')
  }

  {
    // 2a. 持续单调推进超过 baseTimeoutMs 自动顺延直至完成（留足 Windows git+sh+node 启动/收尾余量）
    const steadyScript = makeNodeScript('steady-progress.cjs', `
      const steps = [15, 30, 50, 70, 85, 100];
      let i = 0;
      const timer = setInterval(() => {
        const p = steps[i++];
        process.stderr.write('Receiving objects: ' + p + '% (' + p + '/100), ' + p + '.00 MiB | 10.00 MiB/s\\r');
        if (i >= steps.length) {
          clearInterval(timer);
          process.stderr.write('\\n');
          process.exit(0);
        }
      }, 200);
    `)
    const observed = []
    const started = Date.now()
    const res = await runGitStream(
      sandboxRepo,
      ['-c', `alias.steady=!"${nodeBin}" "${steadyScript}"`, 'steady'],
      {
        readOnly: false,
        progressPhase: 'fetch',
        progressStage: 'network',
        progressPolicy: {
          baseTimeoutMs: 650,
          stallTimeoutMs: 750,
          maxTimeoutMs: 6000,
          onProgress: (prog) => observed.push(prog)
        }
      }
    )
    const elapsed = Date.now() - started
    assert.equal(res.ok, true, `持续推进应顺延成功，实际: ${res.stderr}`)
    assert.ok(elapsed >= 1000, `预期耗时超过 baseTimeoutMs(650ms)，实际 ${elapsed}ms`)
    assert.ok(observed.length >= 5, `应收到多次单调进度回调，实际 ${observed.length}`)
    assert.equal(res.lastProgress?.percent, 100)
    console.log(`✓ G2 单调进度顺延完成（耗时 ${elapsed}ms > base 650ms，回调 ${observed.length} 次）`)

    // 2b. 推进到 42% 后停滞超过 stallTimeoutMs 精准超时且保留最后进度
    const stallScript = makeNodeScript('stall-progress.cjs', `
      process.stderr.write('Receiving objects: 20% (20/100), 5.00 MiB | 5.00 MiB/s\\r');
      setTimeout(() => {
        process.stderr.write('Receiving objects: 42% (42/100), 12.00 MiB | 5.00 MiB/s\\r');
      }, 150);
      setTimeout(() => process.exit(0), 15000);
    `)
    const stallStarted = Date.now()
    const stalled = await runGitStream(
      sandboxRepo,
      ['-c', `alias.stall=!"${nodeBin}" "${stallScript}"`, 'stall'],
      {
        readOnly: false,
        progressPhase: 'fetch',
        progressStage: 'network',
        maxBytes: 128, // 同时验证即使达到 maxBytes 也不丢失进度监测与超时诊断
        progressPolicy: {
          baseTimeoutMs: 650,
          stallTimeoutMs: 550,
          maxTimeoutMs: 6000
        }
      }
    )
    const stallElapsed = Date.now() - stallStarted
    assert.equal(stalled.ok, false)
    assert.equal(stalled.timedOut, true)
    assert.equal(stalled.lastProgress?.percent, 42)
    assert.match(stalled.stderr, /Receiving objects: 42%/)
    assert.match(stalled.stderr, /timed out/i)
    assert.ok(stallElapsed < 4000, `停滞后应迅速终止，实际 ${stallElapsed}ms`)
    // 网络阶段超时不误标 interruptedWrite
    assert.equal(stalled.interruptedWrite, undefined)
    console.log(`✓ G2 停滞超时精准终止并保留最后进度（耗时 ${stallElapsed}ms）`)

    // 2c. 重复帧假心跳不得无限续命
    const heartbeatScript = makeNodeScript('fake-heartbeat.cjs', `
      setInterval(() => {
        process.stderr.write('Receiving objects: 42% (42/100), 12.00 MiB | 0 bytes/s\\r');
      }, 80);
      setTimeout(() => process.exit(0), 15000);
    `)
    const hbStarted = Date.now()
    const hbRes = await runGitStream(
      sandboxRepo,
      ['-c', `alias.hb=!"${nodeBin}" "${heartbeatScript}"`, 'hb'],
      {
        readOnly: false,
        progressPhase: 'merge',
        progressStage: 'writing',
        progressPolicy: {
          baseTimeoutMs: 600,
          stallTimeoutMs: 500,
          maxTimeoutMs: 6000
        }
      }
    )
    const hbElapsed = Date.now() - hbStarted
    assert.equal(hbRes.ok, false)
    assert.equal(hbRes.timedOut, true)
    assert.equal(hbRes.interruptedWrite, true, 'writing 阶段强杀必须标 interruptedWrite=true')
    assert.ok(hbElapsed < 3500, `假心跳不得无限续命，实际 ${hbElapsed}ms`)
    console.log(`✓ G2 假心跳拒绝续命 + writing 强杀标记 interruptedWrite=true（耗时 ${hbElapsed}ms）`)

    // 2d. 持续推进触达 maxTimeoutMs 绝对兜底上限强制终止
    const endlessScript = makeNodeScript('endless-progress.cjs', `
      let done = 1;
      setInterval(() => {
        const pct = Math.min(99, done);
        process.stderr.write('Updating files: ' + pct + '% (' + done + '/1000)\\r');
        done++;
      }, 80);
    `)
    const capStarted = Date.now()
    const capRes = await runGitStream(
      sandboxRepo,
      ['-c', `alias.cap=!"${nodeBin}" "${endlessScript}"`, 'cap'],
      {
        readOnly: false,
        progressPhase: 'checkout',
        progressStage: 'writing',
        progressPolicy: {
          baseTimeoutMs: 500,
          stallTimeoutMs: 800,
          maxTimeoutMs: 1200
        }
      }
    )
    const capElapsed = Date.now() - capStarted
    assert.equal(capRes.ok, false)
    assert.equal(capRes.timedOut, true)
    assert.equal(capRes.interruptedWrite, true)
    assert.ok(capElapsed < 3500, `应在 maxTimeoutMs 兜底终止，实际 ${capElapsed}ms`)
    console.log(`✓ G2 maxTimeoutMs 绝对上限兜底终止（耗时 ${capElapsed}ms）`)
  }

  // =========================================================================
  // 3. G1 pull 两阶段解耦全模式 + pushToken + 阶段 1 取消零污染
  // =========================================================================
  {
    const remoteBare = path.join(temp, 'remote.git')
    const peerRepo = path.join(temp, 'peer')
    const localRepo = path.join(temp, 'local')
    fs.mkdirSync(remoteBare)
    runLocalGit(remoteBare, 'init', '--bare', '-b', 'main')

    execFileSync('git', ['clone', remoteBare, peerRepo], { stdio: 'pipe' })
    runLocalGit(peerRepo, 'config', 'user.name', 'Peer')
    runLocalGit(peerRepo, 'config', 'user.email', 'peer@example.invalid')
    fs.writeFileSync(path.join(peerRepo, 'base.txt'), 'v1\n')
    runLocalGit(peerRepo, 'add', 'base.txt')
    runLocalGit(peerRepo, 'commit', '-m', 'base')
    runLocalGit(peerRepo, 'push', '-u', 'origin', 'main')

    execFileSync('git', ['clone', remoteBare, localRepo], { stdio: 'pipe' })
    runLocalGit(localRepo, 'config', 'user.name', 'Local')
    runLocalGit(localRepo, 'config', 'user.email', 'local@example.invalid')
    const localGitDir = runLocalGit(localRepo, 'rev-parse', '--absolute-git-dir')

    const peerCommit = (fileName, content, msg) => {
      fs.writeFileSync(path.join(peerRepo, fileName), content)
      runLocalGit(peerRepo, 'add', fileName)
      runLocalGit(peerRepo, 'commit', '-m', msg)
      runLocalGit(peerRepo, 'push', 'origin', 'main')
      return runLocalGit(peerRepo, 'rev-parse', 'HEAD')
    }
    const localCommit = (fileName, content, msg) => {
      fs.writeFileSync(path.join(localRepo, fileName), content)
      runLocalGit(localRepo, 'add', fileName)
      runLocalGit(localRepo, 'commit', '-m', msg)
      return runLocalGit(localRepo, 'rev-parse', 'HEAD')
    }

    const runSpiedSync = async (input, signal, extraHook) => {
      const commands = []
      const phases = []
      const output = new GitOutput(temp)
      const writeCtx = {
        gitDir: localGitDir,
        git: async (args, opts) => {
          commands.push({ args: [...args], opts })
          if (extraHook?.beforeCommand) {
            const override = await extraHook.beforeCommand(args, opts)
            if (override) return override
          }
          return runGitStream(localRepo, args, { ...opts, output, repoDir: localRepo })
        },
        conflictKind: () => detectConflict(localGitDir)
      }
      const res = await sync(writeCtx, input, signal, 'writable-main', undefined, {
        opId: input.opId ?? 'test-op',
        onPhaseChange: (phase) => phases.push(phase)
      })
      const entries = output.list(localRepo)
      output.dispose()
      return { res, commands, phases, entries }
    }

    const subcommandsOf = (commands) => commands.map((c) => {
      let i = 0
      while (i < c.args.length && c.args[i] === '-c') i += 2
      return c.args[i]
    })

    // 3a. ff-only 模式：fetch → merge --ff-only
    const sha1 = peerCommit('r1.txt', 'remote1\n', 'remote 1')
    const ffRes = await runSpiedSync({ dir: localRepo, op: 'pull', pullMode: 'ff-only' })
    assert.equal(ffRes.res.ok, true, ffRes.res.error)
    assert.equal(runLocalGit(localRepo, 'rev-parse', 'HEAD'), sha1)
    const ffSubs = subcommandsOf(ffRes.commands)
    assert.ok(!ffSubs.includes('pull'), '严禁再调用单进程 git pull')
    assert.ok(ffSubs.indexOf('fetch') !== -1 && ffSubs.indexOf('merge') > ffSubs.indexOf('fetch'), `应先 fetch 再 merge，实际: ${ffSubs.join(',')}`)
    assert.deepEqual(ffRes.phases, ['network', 'writing', 'network'])
    assert.equal(ffRes.commands.find((c) => c.args.includes('merge'))?.opts?.cancellable, false)

    // 3b. 已是最新时跳过阶段 2
    const noopRes = await runSpiedSync({ dir: localRepo, op: 'pull', pullMode: 'ff-only' })
    assert.equal(noopRes.res.ok, true)
    assert.match(noopRes.res.data.summary, /已是最新/)
    const noopSubs = subcommandsOf(noopRes.commands)
    assert.ok(noopSubs.includes('fetch'))
    assert.ok(!noopSubs.includes('merge') && !noopSubs.includes('rebase'), `已是最新应跳过阶段 2，实际: ${noopSubs.join(',')}`)

    // 3c. manual-merge 模式（分叉无冲突 → mergePending=true）
    localCommit('l1.txt', 'local1\n', 'local 1')
    const sha2 = peerCommit('r2.txt', 'remote2\n', 'remote 2')
    const manualRes = await runSpiedSync({ dir: localRepo, op: 'pull', pullMode: 'manual-merge' })
    assert.equal(manualRes.res.ok, true, manualRes.res.error)
    assert.equal(manualRes.res.data.mergePending, true)
    assert.equal(runLocalGit(localRepo, 'rev-parse', 'MERGE_HEAD'), sha2)
    assert.ok(!subcommandsOf(manualRes.commands).includes('pull'))
    // 清理 manual-merge 现场以便测后续模式
    runLocalGit(localRepo, 'merge', '--abort')

    // 3d. ff-only 分叉时：阶段 1 fetch 成功，阶段 2 干净拒绝且零工作区污染
    const ffDiv = await runSpiedSync({ dir: localRepo, op: 'pull', pullMode: 'ff-only' })
    assert.equal(ffDiv.res.ok, false)
    assert.match(ffDiv.res.error, /无法仅快进/)
    assert.equal(runLocalGit(localRepo, 'status', '--porcelain'), '')

    // 3e. merge 模式（带本地未提交已跟踪改动 → --autostash 自动保留并完成合并）
    fs.writeFileSync(path.join(localRepo, 'base.txt'), 'v1-dirty\n')
    const mergeRes = await runSpiedSync({ dir: localRepo, op: 'pull', pullMode: 'merge' })
    assert.equal(mergeRes.res.ok, true, mergeRes.res.error)
    assert.ok(!subcommandsOf(mergeRes.commands).includes('pull'))
    assert.equal(fs.readFileSync(path.join(localRepo, 'base.txt'), 'utf8'), 'v1-dirty\n', 'merge --autostash 应保留本地改动')
    assert.equal(fs.readFileSync(path.join(localRepo, 'r2.txt'), 'utf8'), 'remote2\n')
    runLocalGit(localRepo, 'checkout', '--', 'base.txt')

    // 3f. rebase 模式（不传非法 --progress，且两阶段成功重放提交）
    localCommit('l2.txt', 'local2\n', 'local 2')
    const sha3 = peerCommit('r3.txt', 'remote3\n', 'remote 3')
    const rebaseRes = await runSpiedSync({ dir: localRepo, op: 'pull', pullMode: 'rebase' })
    assert.equal(rebaseRes.res.ok, true, rebaseRes.res.error)
    const rebaseCmd = rebaseRes.commands.find((c) => c.args[0] === 'rebase')
    assert.ok(rebaseCmd, 'rebase 模式阶段 2 应调用 git rebase')
    assert.ok(!rebaseCmd.args.includes('--progress'), 'git rebase 不得传 --progress')
    assert.equal(runLocalGit(localRepo, 'rev-parse', 'HEAD~2'), sha3)
    assert.equal(fs.readFileSync(path.join(localRepo, 'r3.txt'), 'utf8'), 'remote3\n')

    // 3g. pushToken 自动拉取同样走两阶段 fetch → merge
    runLocalGit(localRepo, 'push', 'origin', 'main')
    runLocalGit(peerRepo, 'pull', '--ff-only', 'origin', 'main')
    const sha4 = peerCommit('r4.txt', 'remote4\n', 'remote 4')
    const preview = await runSpiedSync({ dir: localRepo, op: 'push', previewPush: true })
    assert.equal(preview.res.ok, true)
    assert.equal(preview.res.data.canAutoPull, true)
    const autoPull = await runSpiedSync({
      dir: localRepo,
      op: 'pull',
      pullMode: 'ff-only',
      pushToken: preview.res.data.pushToken
    })
    assert.equal(autoPull.res.ok, true, autoPull.res.error)
    assert.equal(runLocalGit(localRepo, 'rev-parse', 'HEAD'), sha4)
    const autoSubs = subcommandsOf(autoPull.commands)
    assert.ok(!autoSubs.includes('pull'))
    assert.ok(autoSubs.indexOf('fetch') !== -1 && autoSubs.indexOf('merge') > autoSubs.indexOf('fetch'))

    // 3h. 阶段 1 fetch 期间取消：工作区 100% 干净、无 index.lock、不进入阶段 2
    peerCommit('r5.txt', 'remote5\n', 'remote 5')
    const abortCtrl = new AbortController()
    const cancelRes = await runSpiedSync({ dir: localRepo, op: 'pull', pullMode: 'merge' }, abortCtrl.signal, {
      beforeCommand: async (args) => {
        if (args.includes('fetch')) {
          abortCtrl.abort()
          return { ok: false, code: null, stdout: '', stderr: '', truncated: false, cancelled: true }
        }
        return undefined
      }
    })
    assert.equal(cancelRes.res.ok, false)
    assert.equal(cancelRes.res.code, 'cancelled')
    assert.equal(cancelRes.res.interruptedWrite, undefined, '阶段 1 网络取消不得误标 interruptedWrite')
    assert.ok(!subcommandsOf(cancelRes.commands).includes('merge'), '阶段 1 取消后绝不得进入阶段 2')
    assert.equal(runLocalGit(localRepo, 'status', '--porcelain'), '')
    assert.equal(fs.existsSync(path.join(localGitDir, 'index.lock')), false)

    // 3i. 阶段 1 fetch 期间外部修改 HEAD：进入阶段 2 前 expectedHeadSha 复核拦截
    const headBefore = runLocalGit(localRepo, 'rev-parse', 'HEAD')
    const driftRes = await runSpiedSync({
      dir: localRepo,
      op: 'pull',
      pullMode: 'ff-only',
      expectedHeadSha: headBefore,
      expectedBranch: 'main'
    }, undefined, {
      beforeCommand: async (args, opts) => {
        if (args.includes('fetch')) {
          const real = await runGitStream(localRepo, args, opts)
          // 模拟外部终端在 fetch 期间新增了一次提交
          localCommit('external.txt', 'external\n', 'external commit during fetch')
          return real
        }
        return undefined
      }
    })
    assert.equal(driftRes.res.ok, false)
    assert.equal(driftRes.res.code, 'stale-ref')
    assert.ok(!subcommandsOf(driftRes.commands).includes('merge'), 'HEAD 漂移后不得盲目进入阶段 2')
    console.log('✓ G1 pull 两阶段解耦全模式（ff-only / merge / manual-merge / rebase / pushToken / 阶段1取消 / 漂移拦截）通过')
  }

  // =========================================================================
  // 4. G3 dispose() 写盘宽限保护 & 网络阶段立即中止
  // =========================================================================
  {
    const writeRepo = path.join(temp, 'dispose-repo')
    fs.mkdirSync(writeRepo)
    runLocalGit(writeRepo, 'init', '-b', 'main')
    runLocalGit(writeRepo, 'config', 'user.name', 'Dispose')
    runLocalGit(writeRepo, 'config', 'user.email', 'dispose@example.invalid')
    fs.writeFileSync(path.join(writeRepo, 'a.txt'), 'v1\n')
    runLocalGit(writeRepo, 'add', 'a.txt')
    runLocalGit(writeRepo, 'commit', '-m', 'init')

    const makeService = () => new GitWorkbenchService({
      store: { list: () => [], get: () => undefined },
      issueStore: { get: () => undefined },
      runner: { createAndStart: () => { throw new Error('unused') } },
      userData: path.join(temp, `userdata-${Date.now()}-${Math.random().toString(16).slice(2)}`),
      recentDirs: () => [writeRepo],
      trashItem: async (f) => { fs.unlinkSync(f) },
      showItemInFolder: () => {},
      openPath: async () => '',
      ai: { getAgents: () => [], getConfig: () => ({}), runReadOnlyPrompt: async () => { throw new Error('unused') } }
    })

    // 4a. 本地写盘操作（post-checkout 钩子模拟 350ms 写盘）期间调用 dispose(2000)：应宽限等待其自然完成，无 index.lock
    const hookDir = path.join(writeRepo, '.git', 'hooks')
    fs.mkdirSync(hookDir, { recursive: true })
    const slowHookScript = makeNodeScript('slow-checkout-hook.cjs', `setTimeout(() => process.exit(0), 350);`)
    const postCheckoutHook = path.join(hookDir, 'post-checkout')
    fs.writeFileSync(postCheckoutHook, `#!/bin/sh\n"${nodeBin}" "${slowHookScript}"\n`, { mode: 0o755 })

    const svcGrace = makeService()
    const switchPromise = svcGrace.branchOp({ dir: writeRepo, op: 'create', name: 'grace-branch', checkout: true })
    // 等待写盘真正开始（activeWrites 进入）
    const waitStart = Date.now()
    while (!svcGrace.hasActiveWriteOperations() && Date.now() - waitStart < 1500) {
      await delay(15)
    }
    assert.equal(svcGrace.hasActiveWriteOperations(), true, '写盘操作进行中应标记 hasActiveWriteOperations()=true')
    const disposeStart = Date.now()
    await svcGrace.dispose(4000)
    const disposeElapsed = Date.now() - disposeStart
    const switchResult = await switchPromise
    assert.equal(switchResult.ok, true, `宽限内写盘应自然落盘成功，实际: ${JSON.stringify(switchResult)}`)
    assert.equal(runLocalGit(writeRepo, 'symbolic-ref', '--short', 'HEAD'), 'grace-branch')
    assert.equal(fs.existsSync(path.join(writeRepo, '.git', 'index.lock')), false, '宽限自然落盘不得残留 index.lock')
    assert.ok(disposeElapsed >= 150 && disposeElapsed < 3900, `dispose 应在写盘完成后立即返回，实际 ${disposeElapsed}ms`)
    fs.unlinkSync(postCheckoutHook)
    console.log(`✓ G3 dispose() 写盘宽限保护：自然落盘成功且无 index.lock 残留（等待 ${disposeElapsed}ms）`)

    // 4b. 网络阶段 fetch 阻塞期间调用 dispose(2500)：应立即 abort，不空等 2500ms 宽限
    const slowRemote = path.join(temp, 'slow-remote.git')
    fs.mkdirSync(slowRemote)
    runLocalGit(slowRemote, 'init', '--bare', '-b', 'main')
    runLocalGit(writeRepo, 'remote', 'add', 'origin', slowRemote)
    const blockScript = makeNodeScript('block-upload-pack.cjs', `setTimeout(() => process.exit(0), 15000);`)
    runLocalGit(writeRepo, 'config', 'remote.origin.uploadpack', `"${nodeBin}" "${blockScript}"`)

    const svcNet = makeService()
    const fetchPromise = svcNet.sync({ dir: writeRepo, op: 'fetch', opId: 'net-dispose' })
    await delay(180)
    const netDisposeStart = Date.now()
    await svcNet.dispose(2500)
    const fetchResult = await fetchPromise
    const netDisposeElapsed = Date.now() - netDisposeStart
    assert.equal(fetchResult.ok, false)
    assert.equal(fetchResult.code, 'cancelled')
    assert.ok(netDisposeElapsed < 1500, `网络阶段 dispose 应立即中止而不空等宽限，实际 ${netDisposeElapsed}ms`)
    console.log(`✓ G3 网络阶段 dispose() 立即中止，不空等写盘宽限（耗时 ${netDisposeElapsed}ms）`)

    // 4c. pull 阶段 2 写盘超过 dispose 宽限时强制中止并携带 interruptedWrite=true
    runLocalGit(writeRepo, 'config', '--unset', 'remote.origin.uploadpack')
    runLocalGit(writeRepo, 'switch', 'main')
    runLocalGit(writeRepo, 'push', '-u', 'origin', 'main')
    const peer2 = path.join(temp, 'dispose-peer')
    execFileSync('git', ['clone', slowRemote, peer2], { stdio: 'pipe' })
    runLocalGit(peer2, 'config', 'user.name', 'Peer2')
    runLocalGit(peer2, 'config', 'user.email', 'peer2@example.invalid')
    fs.writeFileSync(path.join(peer2, 'from-peer.txt'), 'peer\n')
    runLocalGit(peer2, 'add', 'from-peer.txt')
    runLocalGit(peer2, 'commit', '-m', 'peer commit')
    runLocalGit(peer2, 'push', 'origin', 'main')

    const blockMergeScript = makeNodeScript('block-merge-hook.cjs', `setTimeout(() => process.exit(0), 15000);`)
    const postMergeHook = path.join(hookDir, 'post-merge')
    fs.writeFileSync(postMergeHook, `#!/bin/sh\n"${nodeBin}" "${blockMergeScript}"\n`, { mode: 0o755 })
    try {
      const svcForce = makeService()
      const pullPromise = svcForce.sync({ dir: writeRepo, op: 'pull', pullMode: 'ff-only', opId: 'write-force-abort' })
      const waitWrite = Date.now()
      while (!svcForce.hasActiveWriteOperations() && Date.now() - waitWrite < 5000) {
        await delay(15)
      }
      assert.equal(svcForce.hasActiveWriteOperations(), true, 'pull 进入阶段 2 本地写盘应标记 writing=true')
      await delay(150)
      await svcForce.dispose(200)
      const pullForceRes = await pullPromise
      assert.equal(pullForceRes.ok, false)
      assert.equal(pullForceRes.code, 'cancelled')
      assert.equal(pullForceRes.interruptedWrite, true, '阶段 2 写盘超宽限被强杀必须返回 interruptedWrite=true')
      console.log('✓ G3 pull 阶段 2 写盘超宽限强杀携带 interruptedWrite=true')
    } finally {
      if (fs.existsSync(postMergeHook)) fs.unlinkSync(postMergeHook)
    }
  }

  // =========================================================================
  // 5. G4 .git/index.lock 陈锁探测、安全负例 fail-closed、安全清理与锁重试早停
  // =========================================================================
  {
    const lockRepo = path.join(temp, 'lock-repo')
    fs.mkdirSync(lockRepo)
    runLocalGit(lockRepo, 'init', '-b', 'main')
    runLocalGit(lockRepo, 'config', 'user.name', 'LockTest')
    runLocalGit(lockRepo, 'config', 'user.email', 'lock@example.invalid')
    fs.writeFileSync(path.join(lockRepo, 'a.txt'), 'v1\n')
    runLocalGit(lockRepo, 'add', 'a.txt')
    runLocalGit(lockRepo, 'commit', '-m', 'init')

    const lockGitDir = fs.realpathSync(runLocalGit(lockRepo, 'rev-parse', '--absolute-git-dir'))
    const lockFile = path.join(lockGitDir, 'index.lock')
    const changedEvents = []
    const lockService = new GitWorkbenchService({
      store: { list: () => [], get: () => undefined },
      issueStore: { get: () => undefined },
      runner: { createAndStart: () => { throw new Error('unused') } },
      userData: path.join(temp, `userdata-lock-${Date.now()}`),
      recentDirs: () => [lockRepo],
      trashItem: async (f) => { fs.unlinkSync(f) },
      showItemInFolder: () => {},
      openPath: async () => '',
      ai: { getAgents: () => [], getConfig: () => ({}), runReadOnlyPrompt: async () => { throw new Error('unused') } }
    })
    lockService.onChanged((evt) => changedEvents.push(evt))

    // 5a. 无锁时 status 不含 indexLock
    const cleanStatus = await lockService.status(lockRepo)
    assert.equal(cleanStatus.ok, true)
    assert.equal(cleanStatus.data.indexLock, undefined)

    // 5b. 刚创建的活锁（< 10s）：status 标 likelyStale=false，clearStaleLock 严格拒绝
    fs.writeFileSync(lockFile, '')
    const freshStatus = await lockService.status(lockRepo)
    assert.equal(freshStatus.ok, true)
    assert.ok(freshStatus.data.indexLock, '存在 index.lock 时应返回 indexLock 信息')
    assert.equal(freshStatus.data.indexLock.likelyStale, false, '新建活锁 (<10s) 不得判为陈锁')
    const freshClear = await lockService.clearStaleLock({ dir: lockRepo })
    assert.equal(freshClear.ok, false, '新建活锁必须被 clearStaleLock 拒绝')
    assert.equal(fs.existsSync(lockFile), true, '拒绝清理后活锁必须原样保留')

    // 5c. 陈旧但被句柄占用的锁（mtime 60s 前 + 进程持有打开句柄）：status 标 likelyStale=false，clearStaleLock 拒绝
    const staleDate = new Date(Date.now() - 60_000)
    fs.utimesSync(lockFile, staleDate, staleDate)
    const heldFd = fs.openSync(lockFile, 'r+')
    try {
      const heldStatus = await lockService.status(lockRepo)
      assert.equal(heldStatus.ok, true)
      assert.ok(heldStatus.data.indexLock)
      assert.equal(heldStatus.data.indexLock.likelyStale, false, '被句柄占用的锁不得判为 likelyStale=true')
      const heldClear = await lockService.clearStaleLock({ dir: lockRepo })
      assert.equal(heldClear.ok, false, '被句柄占用的锁必须被 clearStaleLock 拒绝')
      assert.equal(fs.existsSync(lockFile), true)
    } finally {
      fs.closeSync(heldFd)
    }

    // 5d. 释放句柄后的陈旧锁（mtime 60s 前，无占用）：status 标 likelyStale=true；exec.ts 重试 >=2 次早停；clearStaleLock 成功清除
    fs.utimesSync(lockFile, staleDate, staleDate)
    const staleStatus = await lockService.status(lockRepo)
    assert.equal(staleStatus.ok, true)
    assert.ok(staleStatus.data.indexLock)
    assert.equal(staleStatus.data.indexLock.likelyStale, true, '无占用且 >10s 的普通文件应判为 likelyStale=true')
    assert.ok(staleStatus.data.indexLock.ageMs >= 50_000)

    // 5d-2. exec.ts 陈锁早停：设置长退避 [30, 30, 5000, 5000, 5000]，应在 2 次重试后立刻早停，无需等后 3 轮 15s
    fs.writeFileSync(path.join(lockRepo, 'a.txt'), 'v2\n')
    const earlyStart = Date.now()
    const earlyRes = await runGitStream(lockRepo, ['add', '--', 'a.txt'], {
      readOnly: false,
      repoDir: lockRepo,
      lockRetryDelaysMs: [30, 30, 5000, 5000, 5000]
    })
    const earlyElapsed = Date.now() - earlyStart
    assert.equal(earlyRes.ok, false)
    assert.equal(earlyRes.staleLockDetected, true, '陈锁 (>30s) 重试 2 次后应返回 staleLockDetected=true')
    assert.match(earlyRes.stderr, /陈旧锁文件|清除死锁/)
    assert.ok(earlyElapsed < 3500, `陈锁早停应跳过后续长退避，实际耗时 ${earlyElapsed}ms`)
    // 同时验证已有业务 stdout 撞锁铁律（smoke-git-ui-core:270）依然严格不重放
    const partialRes = await runGitStream(
      lockRepo,
      ['-c', 'alias.p=!echo written >> p-attempts; echo business-out; echo index.lock >&2; exit 1', 'p'],
      { readOnly: false, lockRetryDelaysMs: [10] }
    )
    assert.equal(partialRes.ok, false)
    assert.equal(fs.readFileSync(path.join(lockRepo, 'p-attempts'), 'utf8').trim(), 'written', '已输出业务 stdout 后撞锁绝不可重放')
    fs.unlinkSync(path.join(lockRepo, 'p-attempts'))

    // 5d-3. 显式安全清理陈锁
    const cleared = await lockService.clearStaleLock({ dir: lockRepo })
    assert.equal(cleared.ok, true, `有效陈锁应清理成功，实际: ${JSON.stringify(cleared)}`)
    assert.equal(cleared.data.cleared, true)
    assert.equal(fs.existsSync(lockFile), false, '清理成功后 .git/index.lock 应被删除')
    assert.ok(changedEvents.some((evt) => evt.reason === 'clear-stale-lock'), '清理成功后应广播 clear-stale-lock 变更事件')
    const afterClear = await lockService.status(lockRepo)
    assert.equal(afterClear.ok, true)
    assert.equal(afterClear.data.indexLock, undefined)
    runLocalGit(lockRepo, 'checkout', '--', 'a.txt')

    // 5e. 安全负例：符号链接 index.lock、目录 index.lock、越出 gitDir 路径、只读 worktree、未知仓库均 fail-closed
    const outsideSecret = path.join(temp, 'outside-secret.txt')
    fs.writeFileSync(outsideSecret, 'DO NOT DELETE\n')
    fs.utimesSync(outsideSecret, staleDate, staleDate)
    let symlinkCreated = false
    try {
      fs.symlinkSync(outsideSecret, lockFile)
      symlinkCreated = true
    } catch {
      // Windows 未开启开发者模式时可能无创建符号链接权限；降级用目录 junction 或仅测容器校验
    }
    if (symlinkCreated) {
      const symStatus = await lockService.status(lockRepo)
      assert.equal(symStatus.ok, true)
      assert.equal(symStatus.data.indexLock, undefined, '符号链接 index.lock 不得上报为可清理陈锁')
      const symClear = await lockService.clearStaleLock({ dir: lockRepo })
      assert.equal(symClear.ok, false)
      assert.equal(symClear.code, 'bad-request')
      assert.equal(fs.existsSync(outsideSecret), true, '符号链接指向的外部文件绝不可被删除')
      assert.equal(fs.readFileSync(outsideSecret, 'utf8'), 'DO NOT DELETE\n')
      fs.unlinkSync(lockFile)
    }

    // 目录伪装成 index.lock
    fs.mkdirSync(lockFile)
    fs.utimesSync(lockFile, staleDate, staleDate)
    const dirClear = await lockService.clearStaleLock({ dir: lockRepo })
    assert.equal(dirClear.ok, false)
    assert.equal(dirClear.code, 'bad-request')
    fs.rmdirSync(lockFile)

    // 越出 gitDir 容器路径校验（.. 逃逸、同前缀兄弟目录、非 index.lock 文件名）
    const evilSiblingDir = `${lockGitDir}-eviltwin`
    fs.mkdirSync(evilSiblingDir, { recursive: true })
    fs.writeFileSync(path.join(evilSiblingDir, 'index.lock'), '')
    for (const badPath of [
      path.join(lockGitDir, '..', 'outside-secret.txt'),
      path.join(lockGitDir, '..', 'index.lock'),
      path.join(evilSiblingDir, 'index.lock'),
      path.join(lockGitDir, 'config'),
      path.join(lockGitDir, 'refs', 'index.lock')
    ]) {
      const res = await verifyIndexLockContainer(lockGitDir, badPath)
      assert.equal(res.ok, false, `越界路径 ${badPath} 必须被 verifyIndexLockContainer 拒绝`)
      assert.equal(res.code, 'bad-request')
    }
    assert.equal(fs.existsSync(path.join(evilSiblingDir, 'index.lock')), true)

    // 只读 worktree 与未知仓库拒绝 clearStaleLock
    const wtDir = path.join(lockRepo, '.agentdeck-worktrees', 'ro-wt')
    fs.mkdirSync(path.dirname(wtDir), { recursive: true })
    runLocalGit(lockRepo, 'worktree', 'add', '-b', 'ro-branch', wtDir, 'HEAD')
    const roClear = await lockService.clearStaleLock({ dir: wtDir })
    assert.equal(roClear.ok, false)
    assert.equal(roClear.code, 'readonly-managed')
    const unknownRepo = path.join(temp, 'unknown-lock-repo')
    fs.mkdirSync(unknownRepo)
    runLocalGit(unknownRepo, 'init', '-b', 'main')
    const unkClear = await lockService.clearStaleLock({ dir: unknownRepo })
    assert.equal(unkClear.ok, false)
    assert.equal(unkClear.code, 'dir-not-allowed')

    await lockService.dispose(0)
    console.log('✓ G4 陈锁探测、安全负例 fail-closed、安全清理与陈锁早停全部通过')
  }

  // =========================================================================
  // 6. G5 would be overwritten 细分引导 + 只读中断残留诊断
  // =========================================================================
  {
    // 6a. 纯函数解析测试（多行块、单行形式、八进制转义中文、非法路径过滤）
    const parsedFiles = extractOverwrittenUntrackedFiles([
      'error: The following untracked working tree files would be overwritten by merge:',
      '\tsame1.txt',
      '\t"dir/\\344\\270\\255\\346\\226\\207.txt"',
      '\t../escape.txt',
      'Please move or remove them before you merge.',
      'Aborting'
    ].join('\n'))
    assert.deepEqual(parsedFiles, ['same1.txt', 'dir/中文.txt'])
    assert.deepEqual(
      extractOverwrittenUntrackedFiles("error: Untracked working tree file 'solo.txt' would be overwritten by checkout."),
      ['solo.txt']
    )

    // 6b. 真实 fast-forward 拉取撞未跟踪文件覆盖 + 中断残留只读诊断
    const g5Bare = path.join(temp, 'g5-remote.git')
    const g5Peer = path.join(temp, 'g5-peer')
    const g5Local = path.join(temp, 'g5-local')
    fs.mkdirSync(g5Bare)
    runLocalGit(g5Bare, 'init', '--bare', '-b', 'main')
    execFileSync('git', ['clone', g5Bare, g5Peer], { stdio: 'pipe' })
    runLocalGit(g5Peer, 'config', 'user.name', 'G5Peer')
    runLocalGit(g5Peer, 'config', 'user.email', 'g5peer@example.invalid')
    fs.writeFileSync(path.join(g5Peer, 'tracked.txt'), 'v1\n')
    runLocalGit(g5Peer, 'add', 'tracked.txt')
    runLocalGit(g5Peer, 'commit', '-m', 'base')
    runLocalGit(g5Peer, 'push', '-u', 'origin', 'main')

    execFileSync('git', ['clone', g5Bare, g5Local], { stdio: 'pipe' })
    runLocalGit(g5Local, 'config', 'user.name', 'G5Local')
    runLocalGit(g5Local, 'config', 'user.email', 'g5local@example.invalid')
    const g5GitDir = runLocalGit(g5Local, 'rev-parse', '--absolute-git-dir')

    // 远端推送包含 4 个新文件 + 1 个已跟踪文件修改的提交
    fs.writeFileSync(path.join(g5Peer, 'same1.txt'), 'remote-same-1\n')
    fs.writeFileSync(path.join(g5Peer, 'same2.txt'), 'remote-same-2\n')
    fs.writeFileSync(path.join(g5Peer, 'empty.unity'), 'scene-payload-12345\n')
    fs.writeFileSync(path.join(g5Peer, 'local-edit.txt'), 'remote-version\n')
    fs.writeFileSync(path.join(g5Peer, 'tracked.txt'), 'v2-remote\n')
    runLocalGit(g5Peer, 'add', '.')
    runLocalGit(g5Peer, 'commit', '-m', 'remote batch')
    runLocalGit(g5Peer, 'push', 'origin', 'main')

    // 本地模拟中断残留：2 个与远端完全一致，1 个 0 字节残缺文件，1 个存在独立本地改动
    fs.writeFileSync(path.join(g5Local, 'same1.txt'), 'remote-same-1\n')
    fs.writeFileSync(path.join(g5Local, 'same2.txt'), 'remote-same-2\n')
    fs.writeFileSync(path.join(g5Local, 'empty.unity'), '')
    fs.writeFileSync(path.join(g5Local, 'local-edit.txt'), 'my-own-local-work\n')

    const makeG5Ctx = () => ({
      gitDir: g5GitDir,
      git: (args, opts) => runGitStream(g5Local, args, { ...opts, repoDir: g5Local }),
      conflictKind: () => detectConflict(g5GitDir)
    })

    const untrackedFail = await sync(makeG5Ctx(), { dir: g5Local, op: 'pull', pullMode: 'ff-only' })
    assert.equal(untrackedFail.ok, false)
    assert.equal(untrackedFail.overwriteKind, 'untracked')
    assert.match(untrackedFail.error, /未跟踪新文件/)
    assert.match(untrackedFail.error, /-u/)
    const diag = untrackedFail.interruptedPullDiagnosis
    assert.ok(diag, '纯 fast-forward 未跟踪覆盖应返回只读中断残留诊断')
    assert.equal(diag.totalConflictFiles, 4)
    assert.equal(diag.matchingRemoteCount, 2)
    assert.equal(diag.differentCount, 2)
    assert.equal(diag.emptyFileCount, 1)
    assert.equal(diag.fastForwardEligible, true)
    assert.equal(diag.safeToResetHint, false, '存在非空本地差异文件时绝不可标 safeToResetHint=true')
    assert.ok(diag.differentFiles?.includes('empty.unity'))
    assert.ok(diag.differentFiles?.includes('local-edit.txt'))
    // 绝不自动修改/覆盖本地文件
    assert.equal(fs.readFileSync(path.join(g5Local, 'local-edit.txt'), 'utf8'), 'my-own-local-work\n')
    assert.equal(fs.readFileSync(path.join(g5Local, 'empty.unity'), 'utf8'), '')

    // 将 local-edit.txt 改为与远端一致（仅剩一致文件 + 0 字节空文件）→ safeToResetHint=true
    fs.writeFileSync(path.join(g5Local, 'local-edit.txt'), 'remote-version\n')
    const allResidueFail = await sync(makeG5Ctx(), { dir: g5Local, op: 'pull', pullMode: 'ff-only' })
    assert.equal(allResidueFail.ok, false)
    assert.equal(allResidueFail.overwriteKind, 'untracked')
    assert.equal(allResidueFail.interruptedPullDiagnosis?.matchingRemoteCount, 3)
    assert.equal(allResidueFail.interruptedPullDiagnosis?.emptyFileCount, 1)
    assert.equal(allResidueFail.interruptedPullDiagnosis?.safeToResetHint, true)

    // 清理未跟踪文件，制造已跟踪文件本地改动覆盖 → overwriteKind='tracked'
    for (const f of ['same1.txt', 'same2.txt', 'empty.unity', 'local-edit.txt']) fs.unlinkSync(path.join(g5Local, f))
    fs.writeFileSync(path.join(g5Local, 'tracked.txt'), 'v1-local-dirty\n')
    const trackedFail = await sync(makeG5Ctx(), { dir: g5Local, op: 'pull', pullMode: 'ff-only' })
    assert.equal(trackedFail.ok, false)
    assert.equal(trackedFail.overwriteKind, 'tracked')
    assert.match(trackedFail.error, /本地有未提交改动/)
    assert.equal(trackedFail.interruptedPullDiagnosis, undefined)
    console.log('✓ G5 would be overwritten 细分引导（untracked / tracked）与只读中断残留诊断通过')
  }

  // =========================================================================
  // 7. G6 discardFiles 300 个未跟踪文件 O(1) ls-files + 并发外部 git add 拦截与回滚
  // =========================================================================
  {
    const g6Repo = path.join(temp, 'g6-discard-repo')
    fs.mkdirSync(g6Repo)
    runLocalGit(g6Repo, 'init', '-b', 'main')
    runLocalGit(g6Repo, 'config', 'user.name', 'G6')
    runLocalGit(g6Repo, 'config', 'user.email', 'g6@example.invalid')
    fs.writeFileSync(path.join(g6Repo, 'base.txt'), 'base\n')
    runLocalGit(g6Repo, 'add', 'base.txt')
    runLocalGit(g6Repo, 'commit', '-m', 'init')
    const g6GitDir = fs.realpathSync(runLocalGit(g6Repo, 'rev-parse', '--absolute-git-dir'))

    // 7a. 300 个未跟踪文件：断言 git ls-files 调用次数为 O(1)（<= 5 次，远低于原 600+ 次）
    const manyFiles = []
    for (let i = 0; i < 300; i++) {
      const name = `u-${String(i).padStart(3, '0')}.txt`
      fs.writeFileSync(path.join(g6Repo, name), `payload-${i}\n`)
      manyFiles.push(name)
    }
    let lsFilesCalls = 0
    const spiedCtx = {
      gitDir: g6GitDir,
      git: async (args, opts) => {
        if (args[0] === 'ls-files') lsFilesCalls++
        return runGitStream(g6Repo, args, { ...opts, repoDir: g6Repo })
      },
      trashFile: async (absPath) => { fs.unlinkSync(absPath) },
      conflictKind: () => detectConflict(g6GitDir)
    }
    const t0 = Date.now()
    const batchRes = await discardFiles(spiedCtx, { dir: g6Repo, files: manyFiles, includeUntracked: true })
    const batchMs = Date.now() - t0
    assert.equal(batchRes.ok, true, batchRes.error)
    assert.equal(batchRes.data.trashedCount, 300)
    assert.ok(lsFilesCalls <= 5, `300 文件 discardFiles 的 git ls-files 应为 O(1) (<= 5)，实际 ${lsFilesCalls} 次`)
    const trashRoot = path.join(g6GitDir, 'agentdeck-trash')
    assert.deepEqual(fs.existsSync(trashRoot) ? fs.readdirSync(trashRoot) : [], [], '隔离目录应全部清空')
    for (const f of manyFiles) assert.equal(fs.existsSync(path.join(g6Repo, f)), false)
    console.log(`✓ G6 300 未跟踪文件 discardFiles：仅 ${lsFilesCalls} 次 git ls-files（耗时 ${batchMs}ms）`)

    // 7b. 循环期间外部并发 git add（跨批次：第 1 批移入回收站期间外部 git add 第 2 批中的文件）→ .git/index 变化触发批量复核并安全拦截
    const raceFiles = []
    for (let i = 0; i < 120; i++) {
      const name = `race-${String(i).padStart(3, '0')}.txt`
      fs.writeFileSync(path.join(g6Repo, name), `race-${i}\n`)
      raceFiles.push(name)
    }
    let externalAdded = false
    let raceLsFilesCalls = 0
    const raceCtx = {
      gitDir: g6GitDir,
      git: async (args, opts) => {
        if (args[0] === 'ls-files') raceLsFilesCalls++
        return runGitStream(g6Repo, args, { ...opts, repoDir: g6Repo })
      },
      trashFile: async (absPath) => {
        if (!externalAdded) {
          externalAdded = true
          // 模拟外部进程在第 1 批删除期间暂存了第 2 批中的文件 race-105.txt
          runLocalGit(g6Repo, 'add', 'race-105.txt')
        }
        fs.unlinkSync(absPath)
      },
      conflictKind: () => detectConflict(g6GitDir)
    }
    const raceRes = await discardFiles(raceCtx, { dir: g6Repo, files: raceFiles, includeUntracked: true })
    assert.equal(raceRes.ok, false)
    assert.equal(raceRes.code, 'stale-ref', '外部并发 git add 必须触发批量复核并拦截返回 stale-ref')
    assert.equal(fs.existsSync(path.join(g6Repo, 'race-105.txt')), true, '被外部暂存的文件绝不可被误删')
    assert.equal(fs.readFileSync(path.join(g6Repo, 'race-105.txt'), 'utf8'), 'race-105\n')
    assert.ok(runLocalGit(g6Repo, 'ls-files', '--stage', '--', 'race-105.txt').includes('race-105.txt'))
    assert.ok(raceLsFilesCalls <= 6, `并发复核应走批量而非逐文件，实际 ls-files=${raceLsFilesCalls}`)

    // 7c. 批次内移入隔离目录后发生异常时完整硬链接回滚：确保已隔离文件安全还原到原路径且隔离目录清空
    runLocalGit(g6Repo, 'rm', '--cached', '-f', 'race-105.txt')
    for (const f of raceFiles) {
      const p = path.join(g6Repo, f)
      if (fs.existsSync(p)) fs.unlinkSync(p)
    }
    fs.writeFileSync(path.join(g6Repo, 'rb-added.txt'), 'added-keep\n')
    fs.writeFileSync(path.join(g6Repo, 'rb-1.txt'), 'keep-1\n')
    fs.writeFileSync(path.join(g6Repo, 'rb-2.txt'), 'keep-2\n')
    runLocalGit(g6Repo, 'add', 'rb-added.txt')
    const extraHardlink = path.join(g6Repo, 'rb-2-hardlink.txt')
    const rollbackCtx = {
      gitDir: g6GitDir,
      git: async (args, opts) => {
        const res = await runGitStream(g6Repo, args, { ...opts, repoDir: g6Repo })
        // 在 rm --cached 完成后、进入隔离移动循环前给 rb-2.txt 制造硬链接，迫使批次在前两个文件已移入隔离目录后于第 3 个文件失败并触发整体回滚
        if (args[0] === 'rm' && args.includes('--cached')) {
          fs.linkSync(path.join(g6Repo, 'rb-2.txt'), extraHardlink)
        }
        return res
      },
      trashFile: async (absPath) => { fs.unlinkSync(absPath) },
      conflictKind: () => detectConflict(g6GitDir)
    }
    const rbRes = await discardFiles(rollbackCtx, {
      dir: g6Repo,
      files: ['rb-added.txt', 'rb-1.txt', 'rb-2.txt'],
      includeUntracked: true,
      includeStaged: true
    })
    assert.equal(rbRes.ok, false)
    assert.equal(rbRes.code, 'bad-request')
    assert.equal(fs.readFileSync(path.join(g6Repo, 'rb-added.txt'), 'utf8'), 'added-keep\n', '已移入隔离目录的 rb-added.txt 必须完整回滚')
    assert.equal(fs.readFileSync(path.join(g6Repo, 'rb-1.txt'), 'utf8'), 'keep-1\n', '已移入隔离目录的 rb-1.txt 必须完整回滚')
    assert.equal(fs.readFileSync(path.join(g6Repo, 'rb-2.txt'), 'utf8'), 'keep-2\n')
    assert.deepEqual(fs.readdirSync(trashRoot), [], '回滚后隔离目录必须被清理为空')
    fs.unlinkSync(extraHardlink)
    console.log('✓ G6 并发外部 git add 批量复核拦截 + 隔离批次异常回滚全部通过')
  }

  // =========================================================================
  // 8. G7 \r 进度折叠、首尾保留缓冲、diagnostics 免受 maxBytes 扣减与 publish() 节流
  // =========================================================================
  {
    // 8a. 纯函数单测：UTF-8 中文边界首尾截断 + 跨 chunk CRLF / 阶段切换 / \r+fatal 折叠
    const cnHead = '开头标识-中文测试-' + '甲'.repeat(4000)
    const cnMid = '乙'.repeat(20000)
    const cnTail = '丙'.repeat(4000) + '-结尾fatal: remote hung up unexpectedly'
    const clipped = clipHeadTailUtf8(cnHead + cnMid + cnTail, 32 * 1024)
    assert.ok(Buffer.byteLength(clipped, 'utf8') <= 32 * 1024, '首尾截断总字节数不得超过 32 KB')
    assert.ok(!clipped.includes('\uFFFD'), 'UTF-8 多字节字符边界绝不可出现替换符')
    assert.ok(clipped.startsWith('开头标识-中文测试-'), '应保留头部上下文')
    assert.ok(clipped.endsWith('-结尾fatal: remote hung up unexpectedly'), '应保留尾部报错')
    assert.match(clipped, /\.\.\. \(omitted \d+ bytes\) \.\.\./, '应包含精确省略字节数标记')
    assert.equal(clipHeadTailUtf8('abc', Number.NaN), '', 'NaN maxBytes 应安全返回空串')

    // HeadTailTextBuffer 溢出多字节中文不得在尾部起始产生 \uFFFD
    const utf8Buf = new HeadTailTextBuffer(120)
    utf8Buf.append('中'.repeat(40) + 'A')
    const utf8Out = utf8Buf.toString()
    assert.ok(!utf8Out.includes('\uFFFD'), 'HeadTailTextBuffer 溢出后尾部绝不可出现 UTF-8 乱码 \\uFFFD')
    assert.ok(utf8Out.endsWith('A'))
    const utf8Big = new HeadTailTextBuffer(32 * 1024 - 128)
    utf8Big.append('中'.repeat(12000) + 'END_MARK')
    const utf8BigOut = utf8Big.toString()
    assert.ok(!utf8BigOut.includes('\uFFFD'), '大尺寸 HeadTailTextBuffer 溢出不得产生 \\uFFFD')
    assert.ok(utf8BigOut.endsWith('END_MARK'))

    // SOCKS 全变体（socks/socks4a/socks5/socks5h）与密码含 @ 脱敏，以及 sanitizeLog 扩容重截断不腰斩省略标记
    const scrubbedSocks = sanitizeGitOutput(
      'fatal: proxy socks://u:p@ss@127.0.0.1:1080 socks4a://a:sec@ret@127.0.0.1:1081 socks5h://bob:pwd@127.0.0.1:7890'
    )
    assert.ok(!scrubbedSocks.includes('p@ss') && !scrubbedSocks.includes('ss@'), '含 @ 密码不得漏脱敏')
    assert.ok(!scrubbedSocks.includes('sec@ret') && !scrubbedSocks.includes('ret@'))
    assert.ok(!scrubbedSocks.includes('pwd'))
    assert.match(scrubbedSocks, /socks:\/\/\*\*\*@127\.0\.0\.1:1080/)
    assert.match(scrubbedSocks, /socks4a:\/\/\*\*\*@127\.0\.0\.1:1081/)
    assert.match(scrubbedSocks, /socks5h:\/\/\*\*\*@127\.0\.0\.1:7890/)

    const expandOut = new GitOutput(temp)
    const preWindow = new HeadTailTextBuffer(32 * 1024 - 128)
    preWindow.append('socks5://a@b '.repeat(3500))
    const preSnapshot = preWindow.toString()
    assert.match(preSnapshot, /\n\.\.\. \(omitted \d+ bytes\) \.\.\.\n/)
    expandOut.record({
      id: 'expand-reclip',
      repoDir: sandboxRepo,
      ts: Date.now(),
      cmd: 'git fetch',
      durationMs: 10,
      ok: false,
      code: 1,
      stdout: '',
      stderr: preSnapshot
    })
    const reclipped = expandOut.list(sandboxRepo).find((e) => e.id === 'expand-reclip')?.stderr ?? ''
    assert.ok(Buffer.byteLength(reclipped, 'utf8') <= 32 * 1024)
    const markerMatches = reclipped.match(/\.\.\. \(omitted \d+ bytes\) \.\.\./g) ?? []
    assert.equal(markerMatches.length, 1, 'sanitizeLog 扩容重截断绝不可腰斩或重复省略标记')
    assert.ok(!reclipped.includes('(omitte\n'), '省略标记必须完整无残片')
    expandOut.dispose()

    const folder = new FoldingTextWindow(4096)
    folder.push('warning: LF will be replaced by CRLF\r')
    folder.push('\nCounting objects: 10% (1/10)\rCounting objects: 100% (10/10)\r')
    folder.push('Receiving objects: 25% (25/100)\rReceiving objects: 64% (64/100)\r')
    folder.push('fatal: remote hung up unexpectedly\r\n')
    folder.flush()
    const foldedText = folder.snapshot()
    assert.match(foldedText, /warning: LF will be replaced by CRLF\n/, '跨 chunk CRLF 不得被误折叠')
    assert.match(foldedText, /Counting objects: 100% \(10\/10\)\n/, '阶段切换时应定格上一阶段末行')
    assert.ok(!foldedText.includes('Counting objects: 10%'), '同阶段旧进度行应被折叠')
    assert.match(foldedText, /Receiving objects: 64% \(64\/100\)\n/, '进度行后跟 fatal 时应定格最后进度行')
    assert.ok(!foldedText.includes('Receiving objects: 25%'), '同阶段早期进度行应被折叠')
    assert.match(foldedText, /fatal: remote hung up unexpectedly\n$/, '末尾 fatal 必须完整保留')

    // 8b. 5 MB 含 \r 的高频 --progress + 末尾 fatal：折叠体积骤降、progressTracker 仍正常收到单调推进、publish() 触发节流且结束必 flush
    const bigProgressScript = makeNodeScript('big-cr-progress.cjs', `
      process.stderr.write('remote: Enumerating objects: 487, done.\\n');
      const pad = ' '.repeat(180);
      let written = 0;
      let i = 1;
      const emit = () => {
        for (let batch = 0; batch < 120 && written < 5 * 1024 * 1024; batch++) {
          const pct = Math.min(99, Math.floor((written / (5 * 1024 * 1024)) * 100));
          const line = 'Receiving objects: ' + pct + '% (' + i + '/50000), ' + (i * 0.1).toFixed(2) + ' MiB | 12.00 MiB/s' + pad + '\\r';
          process.stderr.write(line);
          written += Buffer.byteLength(line);
          i++;
        }
        if (written < 5 * 1024 * 1024) {
          setTimeout(emit, 12);
        } else {
          process.stderr.write('Receiving objects: 100% (50000/50000), 500.00 MiB | 12.00 MiB/s, done.\\n');
          process.stderr.write('fatal: remote hung up unexpectedly\\n');
          process.exit(1);
        }
      };
      emit();
    `)
    const progressOut = new GitOutput(temp)
    let publishCount = 0
    const unsubProgress = progressOut.subscribe(() => { publishCount++ })
    const progressFrames = []
    const bigRes = await runGitStream(
      sandboxRepo,
      ['-c', `alias.bigprog=!"${nodeBin}" "${bigProgressScript}"`, 'bigprog'],
      {
        readOnly: false,
        output: progressOut,
        repoDir: sandboxRepo,
        progressPhase: 'fetch',
        progressStage: 'network',
        progressPolicy: {
          baseTimeoutMs: 10_000,
          stallTimeoutMs: 5_000,
          maxTimeoutMs: 30_000,
          onProgress: (prog) => progressFrames.push(prog)
        }
      }
    )
    unsubProgress()
    assert.equal(bigRes.ok, false)
    assert.equal(bigRes.code, 1)
    assert.equal(bigRes.truncated, false, '5 MB \\r 进度折叠后应远小于 4 MB，不得触发截断')
    assert.ok(Buffer.byteLength(bigRes.stderr, 'utf8') < 4096, `5 MB 进度折叠后体积应 < 4 KB，实际 ${Buffer.byteLength(bigRes.stderr, 'utf8')} B`)
    assert.match(bigRes.stderr, /Enumerating objects: 487, done\./)
    assert.match(bigRes.stderr, /Receiving objects: 100% \(50000\/50000\)/)
    assert.match(bigRes.stderr, /fatal: remote hung up unexpectedly/)
    assert.ok(progressFrames.length >= 20, `progressTracker 须在折叠前消费原始流，实际推进 ${progressFrames.length} 次`)
    assert.equal(bigRes.lastProgress?.percent, 100)
    assert.ok(publishCount < 25, `200ms 节流应显著压缩 publish 次数，实际 ${publishCount} 次`)
    const loggedBig = progressOut.list(sandboxRepo).find((e) => e.id === bigRes.outputId)
    assert.ok(loggedBig, 'GitOutput 应记录最终 flush 的日志')
    assert.equal(loggedBig.code, 1)
    assert.equal(loggedBig.ok, false)
    assert.match(loggedBig.stderr, /fatal: remote hung up unexpectedly/)
    progressOut.dispose()
    console.log(`✓ G7 5 MB \\r 进度折叠（压缩至 ${Buffer.byteLength(bigRes.stderr, 'utf8')} B）、progressTracker 原流解析与 publish() 节流（${publishCount} 次）通过`)

    // 8c. 超 maxBytes 且超 32 KB 日志（纯 \n 不可折叠流）+ 超时：首尾窗口保留开头与末尾 fatal，且 diagnostics 免受 maxBytes 扣减
    const floodScript = makeNodeScript('flood-nl-stderr.cjs', `
      process.stderr.write('HEAD_MARKER_ALPHA\\n');
      const chunk = ('LINE_BODY_PAYLOAD_' + 'x'.repeat(200) + '\\n').repeat(100);
      for (let k = 0; k < 4; k++) process.stderr.write(chunk);
      process.stderr.write('TAIL_MARKER_FATAL: fatal: critical end error\\n');
      setTimeout(() => process.exit(1), 5000);
    `)
    const floodOut = new GitOutput(temp)
    const floodRes = await runGitStream(
      sandboxRepo,
      ['-c', `alias.flood=!"${nodeBin}" "${floodScript}"`, 'flood'],
      {
        readOnly: false,
        output: floodOut,
        repoDir: sandboxRepo,
        maxBytes: 2048,
        timeoutMs: 450
      }
    )
    assert.equal(floodRes.ok, false)
    assert.equal(floodRes.timedOut, true)
    assert.equal(floodRes.truncated, true)
    assert.match(floodRes.stderr, /HEAD_MARKER_ALPHA/, 'stderr 首尾窗口应保留开头上下文')
    assert.match(floodRes.stderr, /\.\.\. \(omitted \d+ bytes\) \.\.\./, 'stderr 超 maxBytes 应标注省略字节')
    assert.match(floodRes.stderr, /TAIL_MARKER_FATAL: fatal: critical end error/, 'stderr 超 maxBytes 必须完整保留末尾 fatal')
    assert.match(floodRes.stderr, /Git command timed out after 450 ms/, 'diagnostics 绝不可受 maxBytes 扣减被吞掉')
    const loggedFlood = floodOut.list(sandboxRepo).find((e) => e.id === floodRes.outputId)
    assert.ok(loggedFlood)
    assert.ok(Buffer.byteLength(loggedFlood.stderr, 'utf8') <= 32 * 1024)
    assert.match(loggedFlood.stderr, /HEAD_MARKER_ALPHA/)
    assert.match(loggedFlood.stderr, /TAIL_MARKER_FATAL: fatal: critical end error/)
    assert.match(loggedFlood.stderr, /Git command timed out after 450 ms/)
    floodOut.dispose()

    // 8d. 业务 stdout 严格保护：含 \r 不折叠、超 maxBytes 精确前缀截断
    const rawStdoutScript = makeNodeScript('raw-stdout-cr.cjs', `
      process.stdout.write('row1\\rrow2\\r\\nrow3');
    `)
    const rawOutRes = await runGitStream(
      sandboxRepo,
      ['-c', `alias.rawout=!"${nodeBin}" "${rawStdoutScript}"`, 'rawout'],
      { readOnly: true, captureBuffer: true }
    )
    assert.equal(rawOutRes.ok, true)
    assert.equal(rawOutRes.stdout, 'row1\rrow2\r\nrow3', '业务 stdout 绝不可做 \\r 折叠')
    assert.equal(rawOutRes.stdoutBuffer?.toString('utf8'), 'row1\rrow2\r\nrow3')

    // 8e. 200ms 节流下撞 index.lock 极速退出（<50ms）：重试前必须立即 flush 中间 index.lock 信号
    const throttleLockPath = path.join(sandboxRepo, '.git', 'index.lock')
    fs.writeFileSync(throttleLockPath, '', { flag: 'wx' })
    const throttleOut = new GitOutput(temp)
    let sawLockEvent = false
    let unlocked = false
    const unsubLock = throttleOut.subscribe((entry) => {
      if (!unlocked && entry.code === null && /index\.lock/i.test(entry.stderr)) {
        sawLockEvent = true
        unlocked = true
        fs.unlinkSync(throttleLockPath)
      }
    })
    try {
      fs.writeFileSync(path.join(sandboxRepo, 'README.md'), 'hello-g7\n')
      const retryRes = await runGitStream(sandboxRepo, ['add', '--', 'README.md'], {
        readOnly: false,
        output: throttleOut,
        repoDir: sandboxRepo,
        lockRetryDelaysMs: [120, 200]
      })
      assert.equal(sawLockEvent, true, '200ms 节流下撞锁重试前必须立即 flush index.lock 事件（code: null）')
      assert.equal(retryRes.ok, true, `解锁后重试应成功，实际: ${retryRes.stderr}`)
    } finally {
      unsubLock()
      throttleOut.dispose()
      if (fs.existsSync(throttleLockPath)) fs.unlinkSync(throttleLockPath)
      runLocalGit(sandboxRepo, 'reset', '--hard', 'HEAD')
    }
    console.log('✓ G7 首尾保留日志/错误缓冲、业务 stdout 零折叠保护与节流撞锁必 flush 全部通过')
  }

  // =========================================================================
  // 9. G8 内网代理冲突只读诊断（正例、凭据脱敏、已置空豁免、公网不误报、环境变量 + NO_PROXY）
  // =========================================================================
  {
    // 9a. 纯函数网段判定与代理凭据脱敏单测
    for (const priv of [
      'http://192.168.10.20:9080',
      'https://10.0.1.5',
      'http://172.16.0.1:8080',
      'http://172.31.255.254',
      'http://127.0.0.1:3000',
      'http://localhost:8080',
      'http://[::1]:8080'
    ]) {
      assert.equal(isPrivateOrLoopbackOrigin(priv), true, `${priv} 应判为内网/回环地址`)
    }
    for (const pub of [
      'https://github.com',
      'https://gitlab.example.com',
      'http://172.15.0.1',
      'http://172.32.0.1',
      'http://8.8.8.8',
      'http://11.0.0.1',
      'http://$(calc).localhost',
      'http://a&calc.localhost',
      'http://a;id.localhost',
      "http://a'b.localhost"
    ]) {
      assert.equal(isPrivateOrLoopbackOrigin(pub), false, `${pub} 绝不可误判或允许通过安全校验`)
    }
    assert.equal(sanitizeProxyUrl('http://alice:supersecret@127.0.0.1:7892/'), 'http://127.0.0.1:7892')
    assert.equal(sanitizeProxyUrl('socks5://bob:topsecret@127.0.0.1:1080'), 'socks5://127.0.0.1:1080')
    assert.equal(sanitizeProxyUrl('socks5://alice:p@ss@127.0.0.1:1080'), 'socks5://127.0.0.1:1080')

    // 9b. 真实 sync() 场景测试（不发起真实网络请求：仅拦截 fetch/pull 阶段 1 网络调用，真实运行 git config --get-urlmatch）
    const g8Repo = path.join(temp, 'g8-proxy-repo')
    fs.mkdirSync(g8Repo)
    runLocalGit(g8Repo, 'init', '-b', 'main')
    runLocalGit(g8Repo, 'config', 'user.name', 'G8')
    runLocalGit(g8Repo, 'config', 'user.email', 'g8@example.invalid')
    fs.writeFileSync(path.join(g8Repo, 'f.txt'), 'v1\n')
    runLocalGit(g8Repo, 'add', 'f.txt')
    runLocalGit(g8Repo, 'commit', '-m', 'init')
    runLocalGit(g8Repo, 'remote', 'add', 'origin', 'http://192.168.10.20:9080/org/repo.git')
    runLocalGit(g8Repo, 'config', 'branch.main.remote', 'origin')
    runLocalGit(g8Repo, 'config', 'branch.main.merge', 'refs/heads/main')
    const g8GitDir = fs.realpathSync(runLocalGit(g8Repo, 'rev-parse', '--absolute-git-dir'))

    const runMockNetFailSync = (op, mockResult) => {
      const ctx = {
        gitDir: g8GitDir,
        git: async (args, opts) => {
          if (args.includes('fetch')) return mockResult
          return runGitStream(g8Repo, args, { ...opts, repoDir: g8Repo })
        },
        conflictKind: () => detectConflict(g8GitDir)
      }
      return sync(ctx, op === 'pull' ? { dir: g8Repo, op: 'pull', pullMode: 'ff-only' } : { dir: g8Repo, op: 'fetch' })
    }

    // 命中 Git 全局/仓库代理（含凭据）+ 连接失败 -> 返回脱敏 proxyDiagnosis
    runLocalGit(g8Repo, 'config', 'http.proxy', 'http://alice:secret123@127.0.0.1:7892')
    const connFail = await runMockNetFailSync('fetch', {
      ok: false,
      code: 128,
      stdout: '',
      stderr: "fatal: unable to access 'http://192.168.10.20:9080/org/repo.git/': Failed to connect to 127.0.0.1 port 7892 after 2048 ms: Could not connect to server",
      truncated: false,
      cancelled: false
    })
    assert.equal(connFail.ok, false)
    assert.ok(connFail.proxyDiagnosis, '内网地址命中 http.proxy 连接失败必须返回 proxyDiagnosis')
    assert.equal(connFail.proxyDiagnosis.remoteOrigin, 'http://192.168.10.20:9080')
    assert.equal(connFail.proxyDiagnosis.proxyUrl, 'http://127.0.0.1:7892')
    assert.equal(connFail.proxyDiagnosis.proxySource, 'git-config')
    assert.equal(connFail.proxyDiagnosis.bypassCommand, 'git config --global http.http://192.168.10.20:9080.proxy ""')
    assert.ok(!connFail.proxyDiagnosis.proxyUrl.includes('secret123'), 'proxyUrl 绝不可泄露代理密码')
    assert.ok(!connFail.proxyDiagnosis.summary.includes('secret123'), 'summary 绝不可泄露代理密码')

    // pull 阶段 1 fetch 超时同样返回 proxyDiagnosis
    const pullTimeoutFail = await runMockNetFailSync('pull', {
      ok: false,
      code: null,
      stdout: '',
      stderr: 'Git 命令无进度响应，等待 120 秒后超时（Git command timed out after 120000 ms）',
      truncated: false,
      cancelled: false,
      timedOut: true
    })
    assert.equal(pullTimeoutFail.ok, false)
    assert.equal(pullTimeoutFail.code, 'timeout')
    assert.equal(pullTimeoutFail.proxyDiagnosis?.bypassCommand, 'git config --global http.http://192.168.10.20:9080.proxy ""')

    // 401 认证失败不得误报 proxyDiagnosis
    const authFail = await runMockNetFailSync('fetch', {
      ok: false,
      code: 128,
      stdout: '',
      stderr: 'fatal: Authentication failed for http://192.168.10.20:9080/org/repo.git/',
      truncated: false,
      cancelled: false
    })
    assert.equal(authFail.ok, false)
    assert.equal(authFail.code, 'auth-required')
    assert.equal(authFail.proxyDiagnosis, undefined, '认证失败不得误报内网代理诊断')

    // 显式置空 http.<origin>.proxy "" 时不得误报
    runLocalGit(g8Repo, 'config', 'http.http://192.168.10.20:9080.proxy', '')
    const bypassedFail = await runMockNetFailSync('fetch', {
      ok: false,
      code: 128,
      stdout: '',
      stderr: "fatal: unable to access 'http://192.168.10.20:9080/org/repo.git/': Connection refused",
      truncated: false,
      cancelled: false
    })
    assert.equal(bypassedFail.ok, false)
    assert.equal(bypassedFail.proxyDiagnosis, undefined, '已显式置空 http.<origin>.proxy "" 时不得误报')

    // 环境变量 HTTP_PROXY 命中与 NO_PROXY 豁免
    runLocalGit(g8Repo, 'config', '--unset', 'http.http://192.168.10.20:9080.proxy')
    runLocalGit(g8Repo, 'config', '--unset', 'http.proxy')
    const prevHttpProxy = process.env.HTTP_PROXY
    const prevNoProxy = process.env.NO_PROXY
    try {
      process.env.HTTP_PROXY = 'http://bob:envsecret@127.0.0.1:7890'
      delete process.env.NO_PROXY
      const envFail = await runMockNetFailSync('fetch', {
        ok: false,
        code: 128,
        stdout: '',
        stderr: 'fatal: unable to access: Proxy CONNECT aborted',
        truncated: false,
        cancelled: false
      })
      assert.equal(envFail.ok, false)
      assert.equal(envFail.proxyDiagnosis?.proxySource, 'env')
      assert.equal(envFail.proxyDiagnosis?.proxyUrl, 'http://127.0.0.1:7890')
      assert.ok(!envFail.proxyDiagnosis?.summary.includes('envsecret'))

      process.env.NO_PROXY = 'localhost,192.168.0.0/16'
      const noProxyFail = await runMockNetFailSync('fetch', {
        ok: false,
        code: 128,
        stdout: '',
        stderr: 'fatal: unable to access: Connection reset by peer',
        truncated: false,
        cancelled: false
      })
      assert.equal(noProxyFail.ok, false)
      assert.equal(noProxyFail.proxyDiagnosis, undefined, 'NO_PROXY 命中内网网段时不得误报')
    } finally {
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY
      else process.env.HTTP_PROXY = prevHttpProxy
      if (prevNoProxy === undefined) delete process.env.NO_PROXY
      else process.env.NO_PROXY = prevNoProxy
    }

    // 公网域名即使配置了全局 http.proxy 也绝不误报内网代理诊断
    runLocalGit(g8Repo, 'config', 'http.proxy', 'http://127.0.0.1:7892')
    runLocalGit(g8Repo, 'remote', 'set-url', 'origin', 'https://github.com/org/repo.git')
    const publicFail = await runMockNetFailSync('fetch', {
      ok: false,
      code: 128,
      stdout: '',
      stderr: 'fatal: unable to access: Failed to connect to github.com port 443',
      truncated: false,
      cancelled: false
    })
    assert.equal(publicFail.ok, false)
    assert.equal(publicFail.proxyDiagnosis, undefined, '公网远端不得误报内网代理诊断')
    console.log('✓ G8 内网代理冲突只读诊断（Git 配置/环境变量/凭据脱敏/置空豁免/NO_PROXY/公网排除）全部通过')
  }

  console.log('✅ GIT WORKBENCH BIG-REPO RESILIENCE SMOKE (STAGE A + B + C) PASSED')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
