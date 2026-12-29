// 写入安全绑定 smoke：硬重置覆盖清单的 overwriteToken 绑定、rebase 来源固定为 SHA、
// 写入边界复核（首个写调用前复核 HEAD/分支）。真实临时仓库 + esbuild 直连打包，做法同 smoke-git-conflict.mjs。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-write-binding-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-write-binding-'))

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

  const outfile = path.join(temp, 'write-binding.cjs')
  await build({
    stdin: {
      contents: [
        `export * from './src/main/git-ui/index'`,
        `export * from './src/main/git-ui/guard'`,
        `export * from './src/main/git-ui/log'`,
        `export * from './src/main/git-ui/refs'`,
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

  const { GitWorkbenchService, overwriteListToken } = createRequire(import.meta.url)(outfile)

  const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd()
  const data = (result) => { assert.equal(result.ok, true, result.error); return result.data }
  const code = (result, value) => { assert.equal(result.ok, false); assert.equal(result.code, value, JSON.stringify(result)) }
  const put = (cwd, name, text) => fs.writeFileSync(path.join(cwd, name), text)

  const initRepo = (name) => {
    const repo = path.join(temp, name)
    fs.mkdirSync(repo, { recursive: true })
    g(repo, 'init', '-q', '-b', 'main')
    g(repo, 'config', 'user.name', 'T')
    g(repo, 'config', 'user.email', 't@example.invalid')
    return repo
  }
  const allDirs = []
  const svc = new GitWorkbenchService({
    userData: temp,
    recentDirs: () => allDirs,
    openPath: async () => '',
    trashItem: async (file) => { fs.unlinkSync(file) },
    showItemInFolder: () => {},
    store: { list: () => [], get: () => undefined },
    issueStore: { get: () => undefined },
    runner: {},
    ai: { agents: [], presets: [], createTask: (input) => input, enqueueTask: async () => {} }
  })
  const addRepo = (repo) => { allDirs.push(repo); return repo }

  // =========================================================================
  // (d) 清单标识纯函数：顺序与重复不影响标识
  // =========================================================================
  {
    assert.ok(/^[0-9a-f]{64}$/.test(overwriteListToken(['a.txt'])), '标识应为 sha256 hex')
    assert.equal(overwriteListToken(['b.txt', 'a.txt']), overwriteListToken(['a.txt', 'b.txt']), '顺序不影响标识')
    assert.equal(overwriteListToken(['a.txt', 'a.txt', 'b.txt']), overwriteListToken(['a.txt', 'b.txt']), '重复不影响标识')
    assert.equal(overwriteListToken(['a.txt', 'b.txt']), createHash('sha256').update('a.txt\nb.txt', 'utf8').digest('hex'), '算法为排序去重后 sha256')
    console.log('✓ (d) 清单标识纯函数（排序/去重/算法）通过')
  }

  // =========================================================================
  // (a)(b)(c) 硬重置 overwriteToken 绑定：清单变化拒绝、一致放行、清单变空放行
  // =========================================================================
  {
    const repo = addRepo(initRepo('reset-binding'))
    put(repo, 'a.txt', 'a\n'); g(repo, 'add', 'a.txt'); g(repo, 'commit', '-qm', 'one')
    put(repo, 'b.txt', 'b\n'); g(repo, 'add', 'b.txt'); g(repo, 'commit', '-qm', 'two')
    const head = g(repo, 'rev-parse', 'HEAD')

    // 首次预检：a.txt 未跟踪且会被覆盖 → 拒绝并返回清单与标识
    g(repo, 'rm', '-q', '--cached', 'a.txt')
    put(repo, 'a.txt', 'precious\n')
    const first = await svc.commitOp({ dir: repo, op: 'reset', commitSha: head, resetMode: 'hard' })
    code(first, 'git-failed')
    assert.deepEqual([...first.overwriteFiles].sort(), ['a.txt'])
    assert.ok(/^[0-9a-f]{64}$/.test(first.overwriteToken), '首次返回必须携带清单标识')
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'precious\n', '拒绝时不得覆盖')

    // (a) 预检与重试之间 b.txt 也变成会被覆盖的未跟踪文件：旧 token 重试必须被拒，返回含新文件的清单
    g(repo, 'rm', '-q', '--cached', 'b.txt')
    const stale = await svc.commitOp({ dir: repo, op: 'reset', commitSha: head, resetMode: 'hard', allowOverwriteUntracked: true, overwriteToken: first.overwriteToken })
    code(stale, 'git-failed')
    assert.equal(stale.error, '待覆盖文件清单已变化，请重新确认')
    assert.deepEqual([...stale.overwriteFiles].sort(), ['a.txt', 'b.txt'], `新清单应含确认期间新增的文件：${JSON.stringify(stale.overwriteFiles)}`)
    assert.notEqual(stale.overwriteToken, first.overwriteToken, '清单变化后标识必须变化')
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'precious\n', '清单变化时不得覆盖')

    // (b) 带 token 且清单未变 → 成功执行
    data(await svc.commitOp({ dir: repo, op: 'reset', commitSha: head, resetMode: 'hard', allowOverwriteUntracked: true, overwriteToken: stale.overwriteToken }))
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'a\n', '授权后按目标提交覆盖')

    // (c) 确认期间清单复扫为空 → 即使重试仍带旧 token 也直接放行
    const repoC = addRepo(initRepo('reset-empty'))
    put(repoC, 'a.txt', 'a\n'); g(repoC, 'add', 'a.txt'); g(repoC, 'commit', '-qm', 'one')
    const headC = g(repoC, 'rev-parse', 'HEAD')
    g(repoC, 'rm', '-q', '--cached', 'a.txt')
    put(repoC, 'a.txt', 'precious\n')
    const deniedC = await svc.commitOp({ dir: repoC, op: 'reset', commitSha: headC, resetMode: 'hard' })
    code(deniedC, 'git-failed')
    fs.unlinkSync(path.join(repoC, 'a.txt'))
    data(await svc.commitOp({ dir: repoC, op: 'reset', commitSha: headC, resetMode: 'hard', allowOverwriteUntracked: true, overwriteToken: deniedC.overwriteToken }))
    assert.equal(g(repoC, 'rev-parse', 'HEAD'), headC, '清单为空时授权重试应执行')
    console.log('✓ (a)(b)(c) 硬重置 overwriteToken 绑定（清单变化拒绝/一致放行/清单变空放行）通过')
  }

  // =========================================================================
  // (e) rebase 来源固定为 SHA：expectedSourceSha 不符拒绝且分支未动，相符成功且命令用 SHA
  // =========================================================================
  {
    const repo = addRepo(initRepo('rebase-binding'))
    put(repo, 'base.txt', 'base\n'); g(repo, 'add', 'base.txt'); g(repo, 'commit', '-qm', 'base')
    g(repo, 'switch', '-q', '-c', 'feat')
    put(repo, 'feat.txt', 'feat\n'); g(repo, 'add', 'feat.txt'); g(repo, 'commit', '-qm', 'feat')
    const featHead = g(repo, 'rev-parse', 'HEAD')
    g(repo, 'switch', '-q', 'main')
    put(repo, 'main.txt', 'main\n'); g(repo, 'add', 'main.txt'); g(repo, 'commit', '-qm', 'main')
    const mainSha = g(repo, 'rev-parse', 'main')
    g(repo, 'switch', '-q', 'feat')

    // expectedSourceSha 不符：拒绝且 feat 分支未动
    const stale = await svc.branchOp({ dir: repo, op: 'rebase', name: 'main', refKind: 'local', expectedSourceSha: '0'.repeat(40) })
    code(stale, 'stale-ref')
    assert.equal(stale.error, '变基来源已变化，请刷新后重新选择')
    assert.equal(g(repo, 'rev-parse', 'HEAD'), featHead, '拒绝时 HEAD 不得移动')
    assert.equal(g(repo, 'rev-parse', 'feat'), featHead, '拒绝时分支不得移动')
    assert.ok(!fs.existsSync(path.join(repo, '.git', 'rebase-merge')), '拒绝时不得留下变基现场')

    // expectedSourceSha 相符：成功，且命令日志中变基命令使用 SHA 而非分支名
    data(await svc.branchOp({ dir: repo, op: 'rebase', name: 'main', refKind: 'local', expectedSourceSha: mainSha }))
    assert.equal(g(repo, 'rev-parse', 'HEAD~1'), mainSha, '变基后父提交应落在 main 所指提交')
    assert.equal(g(repo, 'rev-parse', 'feat'), g(repo, 'rev-parse', 'HEAD'), 'feat 分支应指向变基结果')
    const rebaseCmds = data(await svc.outputList(repo)).map(entry => entry.cmd).filter(cmd => /\brebase\b/.test(cmd))
    assert.ok(rebaseCmds.length >= 1, `命令日志应记录变基命令：${JSON.stringify(data(await svc.outputList(repo)).map(entry => entry.cmd))}`)
    const execCmd = rebaseCmds.find(cmd => / rebase /.test(cmd) && /[0-9a-f]{40,64}/.test(cmd.split(' rebase ')[1] ?? ''))
    assert.ok(execCmd, `变基命令应带 SHA 参数：${JSON.stringify(rebaseCmds)}`)
    assert.ok(execCmd.includes(`rebase -- ${mainSha}`), `变基命令应作用于解析出的 SHA：${execCmd}`)
    assert.ok(!execCmd.includes('refs/heads/main'), `变基命令不得再引用分支名：${execCmd}`)
    console.log('✓ (e) rebase 来源固定为 SHA（不符 stale-ref / 相符成功且命令用 SHA）通过')
  }

  // =========================================================================
  // (f) 写入边界复核：首个写调用前复核 HEAD/分支，外部提交插入预检之后即被拒绝
  // =========================================================================
  {
    // 外部 Git 在预检期间提交新提交：预期边界复核拦下 reset --hard，写命令不执行
    const repo = addRepo(initRepo('write-boundary'))
    put(repo, 'w.txt', 'tracked\n'); g(repo, 'add', 'w.txt'); g(repo, 'commit', '-qm', 'base')
    const oldHead = g(repo, 'rev-parse', 'HEAD')
    let mutatedSha = ''
    const off = svc.onOutput(entry => {
      if (mutatedSha || !/rev-parse --show-toplevel/.test(entry.cmd) || !entry.repoDir.includes('write-boundary')) return
      g(repo, 'commit', '-q', '--allow-empty', '-m', 'external')
      mutatedSha = g(repo, 'rev-parse', 'HEAD')
    })
    let denied
    try {
      denied = await svc.commitOp({ dir: repo, op: 'reset', commitSha: oldHead, resetMode: 'hard', expectedHeadSha: oldHead, expectedBranch: 'main' })
    } finally { off() }
    assert.ok(mutatedSha, '外部提交应已在预检期间注入')
    assert.equal(denied.ok, false, `预检后 HEAD 变化必须拒绝：${JSON.stringify(denied)}`)
    assert.match(denied.error, /HEAD 已变化/)
    assert.equal(g(repo, 'rev-parse', 'HEAD'), mutatedSha, '写命令不得执行，HEAD 保持外部提交')
    assert.ok(!data(await svc.outputList(repo)).some(entry => /\bre\b.* reset /.test(` ${entry.cmd} `)), '命令日志不得出现 reset 写命令')

    // 对照：同样的外部提交注入，但请求不带 expectedHeadSha/expectedBranch → 边界复核不触发，照常执行
    const repoFree = addRepo(initRepo('write-boundary-free'))
    put(repoFree, 'w.txt', 'tracked\n'); g(repoFree, 'add', 'w.txt'); g(repoFree, 'commit', '-qm', 'base')
    const freeHead = g(repoFree, 'rev-parse', 'HEAD')
    const offFree = svc.onOutput(entry => {
      if (!/rev-parse --show-toplevel/.test(entry.cmd) || !entry.repoDir.includes('write-boundary-free')) return
      if (!fs.existsSync(path.join(repoFree, '.git', 'external-done'))) {
        fs.writeFileSync(path.join(repoFree, '.git', 'external-done'), '1')
        g(repoFree, 'commit', '-q', '--allow-empty', '-m', 'external')
      }
    })
    let allowedFree
    try {
      allowedFree = await svc.commitOp({ dir: repoFree, op: 'reset', commitSha: freeHead, resetMode: 'hard' })
    } finally { offFree() }
    data(allowedFree)
    assert.equal(g(repoFree, 'rev-parse', 'HEAD'), freeHead, '无复核字段时照常重置')

    // 对照：复核字段齐全且无外部变化 → 不误伤
    const repoClean = addRepo(initRepo('write-boundary-clean'))
    put(repoClean, 'w.txt', 'tracked\n'); g(repoClean, 'add', 'w.txt'); g(repoClean, 'commit', '-qm', 'base')
    const cleanHead = g(repoClean, 'rev-parse', 'HEAD')
    data(await svc.commitOp({ dir: repoClean, op: 'reset', commitSha: cleanHead, resetMode: 'hard', expectedHeadSha: cleanHead, expectedBranch: 'main' }))
    console.log('✓ (f) 写入边界复核（外部提交注入后拒绝且写命令未执行/无字段不触发/字段齐全不误伤）通过')
  }

  await svc.dispose(0)
  console.log('✅ GIT WRITE BINDING SMOKE PASSED')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
