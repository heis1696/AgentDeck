// Git 工作台「提交历史搜索」下沉 git 原生过滤的黑盒冒烟测试。
// 运行：node scripts/smoke-git-log-search.mjs
// esbuild 直连 src/main/git-ui/log.ts 的 getLog，ctx 用 guardDirectory 构造（store/issueStore 打桩）；
// 真实 git fixture：系统临时目录建仓（固定身份经 GIT_AUTHOR_*/GIT_COMMITTER_* 环境变量、TZ=UTC、
// 禁签名、GIT_CONFIG_NOSYSTEM），不动用户 git 配置，退出时清理临时目录。
// 覆盖：message 模式（--grep ∪ --author 两条 walk 合并，含忽略大小写/正则/大小写敏感）、
// content 模式（-S 字面量与 --pickaxe-regex）、committer（与 author 跨类别「与」）、
// since/until 日期范围、Hash 前缀路径（searchMode/regex/caseSensitive 忽略）、
// 并集分页（hasMore/nextSkip/两页不重叠）、无 query 行为不变、非法 regex → bad-request、
// path+--follow 与 query 叠加、以 "-" 开头的 query 不被当作选项。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-log-search-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-log-search-'))

let passed = 0
const ok = name => { passed++; console.log(`[ok] ${name}`) }

try {
  const emptyHome = path.join(temp, 'empty-home')
  fs.mkdirSync(emptyHome)
  for (const name of Object.keys(process.env)) if (/^(GIT_|LC_ALL|LC_CTYPE|LANG|LANGUAGE)/i.test(name)) delete process.env[name]
  Object.assign(process.env, {
    TZ: 'UTC',
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    XDG_CONFIG_HOME: path.join(emptyHome, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(temp, 'global'),
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C'
  })
  const outfile = path.join(temp, 'git-log-search.cjs')
  await build({
    stdin: { contents: `export { getLog } from './src/main/git-ui/log'
export { guardDirectory } from './src/main/git-ui/guard'`, resolveDir: root },
    plugins: [{ name: 'electron-stub', setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: 'export const ipcMain = { handle: () => {} }; export const safeStorage = { isEncryptionAvailable: () => false }'
      }))
    } }],
    bundle: true, platform: 'node', format: 'cjs', outfile
  })
  const { getLog, guardDirectory } = createRequire(import.meta.url)(outfile)

  const dir = path.join(temp, 'search-repo')
  fs.mkdirSync(dir)
  const run = (args, env) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: env ?? process.env, windowsHide: true })
  run(['init', '-q', '-b', 'main'])
  run(['config', 'core.autocrlf', 'false'])
  run(['config', 'core.quotePath', 'false'])

  const shas = {}
  function commit(name, message, files, { author = 'Alice <alice@example.invalid>', committer = author, date } = {}) {
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(dir, file)
      if (content === null) fs.rmSync(target, { force: true })
      else { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content) }
    }
    const ident = value => {
      const match = /^(.*) <(.*)>$/.exec(value)
      assert.ok(match, `身份格式非法：${value}`)
      return { name: match[1], email: match[2] }
    }
    const a = ident(author)
    const c = ident(committer)
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: a.name, GIT_AUTHOR_EMAIL: a.email,
      GIT_COMMITTER_NAME: c.name, GIT_COMMITTER_EMAIL: c.email,
      GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date
    }
    run(['add', '--all'], env)
    run(['commit', '-q', '-m', message], env)
    shas[name] = run(['rev-parse', 'HEAD']).trim()
  }

  // 线性主分支 5 笔提交（日期沿链单调递增，保证 --since/--until 的原生遍历语义确定性）
  commit('login', 'add login form', { 'app/form.js': 'form()\n' }, { date: '2026-10-02T10:00:00+08:00' })
  commit('timeout', 'fix: 登录超时', { 'app/form.js': 'form(true)\n' }, { author: 'Bob <bob@example.invalid>', date: '2026-11-15T10:00:00+08:00' })
  commit('addHook', 'feat: add hook', { 'app/hook.js': 'const s = useState(0)\n' }, { author: 'Bob <bob@example.invalid>', date: '2026-12-01T09:00:00+08:00' })
  commit('dropHook', 'refactor: drop hook', { 'app/hook.js': 'const s = memo(0)\n' }, { date: '2026-12-03T09:00:00+08:00' })
  commit('carol', 'update readme', { 'README.md': 'readme\n' }, { author: 'Dave <dave@example.invalid>', committer: 'Carol <carol@example.invalid>', date: '2026-12-10T09:00:00+08:00' })
  assert.equal(Number(run(['rev-list', '--count', 'HEAD'])), 5, 'fixture 应为 5 笔提交')

  const ctx = await guardDirectory({ store: { list: () => [] }, issueStore: { get: () => undefined } }, dir)
  const log = input => getLog(ctx, { dir, ...input })
  const data = result => {
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.data
  }
  const hashesOf = result => data(result).commits.map(commit => commit.hash)
  const sameSet = (actual, expected, msg) => assert.deepEqual([...actual].sort(), [...expected].sort(), msg)

  /* ① message 模式：query 命中提交说明，默认忽略大小写 */
  assert.deepEqual(hashesOf(await log({ query: '登录' })), [shas.timeout])
  ok('① message 模式 query「登录」只命中 Bob 的提交')
  assert.deepEqual(hashesOf(await log({ query: 'LOGIN' })), [shas.login])
  ok('① query「LOGIN」忽略大小写命中「login」')

  /* ② query 经 --author 维度命中（并集 walk） */
  sameSet(hashesOf(await log({ query: 'alice' })), [shas.login, shas.dropHook], 'query「alice」经 --author 命中 Alice 的提交')
  ok('② query「alice」经 --author 命中 Alice 的提交')

  /* ③ 正则 vs 字面量 */
  assert.deepEqual(hashesOf(await log({ query: 'log(in|on)', regex: true })), [shas.login])
  assert.deepEqual(hashesOf(await log({ query: 'log(in|on)' })), [])
  ok('③ regex=true 命中 log(in|on)，regex=false 同串按字面量不命中')

  /* ④ 大小写敏感 */
  assert.deepEqual(hashesOf(await log({ query: 'Login', caseSensitive: true })), [])
  assert.deepEqual(hashesOf(await log({ query: 'Login' })), [shas.login])
  ok('④ caseSensitive=true 时「Login」不命中「login」，默认忽略大小写命中')

  /* ⑤ content 模式：-S 增删过该字符串的提交 */
  sameSet(hashesOf(await log({ query: 'useState', searchMode: 'content' })), [shas.addHook, shas.dropHook], 'content 模式命中增删 useState 的提交')
  assert.equal(hashesOf(await log({ query: 'useState', searchMode: 'content' })).length, 2)
  sameSet(hashesOf(await log({ query: 'use[A-Z]\\w+', searchMode: 'content', regex: true })), [shas.addHook, shas.dropHook], 'content+regex 命中')
  assert.deepEqual(hashesOf(await log({ query: 'useState', searchMode: 'content', caseSensitive: true })), hashesOf(await log({ query: 'useState', searchMode: 'content' })), 'caseSensitive 对 -S 无效')
  ok('⑤ content 模式「useState」与 content+regex「use[A-Z]\\w+」各只命中 2 个提交')

  /* ⑥ committer 过滤；author 与 committer 同时给是「与」 */
  assert.deepEqual(hashesOf(await log({ committer: 'carol' })), [shas.carol])
  assert.deepEqual(hashesOf(await log({ author: 'bob', committer: 'carol' })), [])
  ok('⑥ committer「carol」命中，author「bob」+ committer「carol」为空')

  /* ⑦ 日期范围（纯日期 YYYY-MM-DD 按当天整天含边界，不受墙钟时分秒影响） */
  assert.deepEqual(hashesOf(await log({ since: '2026-11-01', until: '2026-12-01' })), [shas.addHook, shas.timeout])
  assert.deepEqual(hashesOf(await log({ since: '2026-12-01', until: '2026-12-01' })), [shas.addHook])
  assert.deepEqual(hashesOf(await log({ since: '2026-12-02T00:00:00', until: '2026-12-04T00:00:00' })), [shas.dropHook])
  ok('⑦ since/until 只命中区间内提交（含同日纯日期闭区间）')

  /* ⑧ Hash 前缀精确匹配；searchMode/regex/caseSensitive 对 Hash 路径忽略 */
  const prefix7 = shas.addHook.slice(0, 7)
  assert.deepEqual(hashesOf(await log({ query: prefix7 })), [shas.addHook])
  assert.deepEqual(hashesOf(await log({ query: prefix7, searchMode: 'content', regex: true, caseSensitive: true })), [shas.addHook])
  assert.deepEqual(hashesOf(await log({ query: shas.login.slice(0, 6) })), [], '6 位 hex 走 message 模式不命中')
  ok('⑧ 7 位前缀恰好 1 条且 hash 相符，6 位 hex 按 message 模式不命中')

  /* ⑨ 并集过滤下的分页 */
  const page1 = await log({ query: 'alice', limit: 1 })
  assert.equal(page1.data.commits.length, 1)
  assert.equal(page1.data.hasMore, true)
  assert.equal(page1.data.nextSkip, 1)
  const page2 = await log({ query: 'alice', limit: 1, skip: 1 })
  assert.equal(page2.data.hasMore, false)
  assert.equal(page2.data.nextSkip, 2)
  assert.notEqual(page1.data.commits[0].hash, page2.data.commits[0].hash, '两页不得重复')
  sameSet([page1.data.commits[0].hash, page2.data.commits[0].hash], [shas.login, shas.dropHook], '分页覆盖全部命中')
  ok('⑨ 过滤下 limit=1 → hasMore=true、nextSkip=1，第二页不重叠且补全')

  /* ⑩ 无 query：行为与不过滤一致 */
  const plain = data(await log({ limit: 3 }))
  assert.deepEqual(data(await log({ limit: 3, searchMode: 'content', regex: true, caseSensitive: true })), plain)
  assert.equal(plain.commits.length, 3)
  assert.equal(plain.hasMore, true)
  assert.equal(plain.nextSkip, 3)
  const everything = data(await log({}))
  assert.equal(everything.commits.length, 5)
  assert.equal(everything.hasMore, false)
  assert.equal(everything.nextSkip, 5)
  ok('⑩ 无 query 时返回条数与不过滤一致，searchMode/regex/caseSensitive 不生效')

  /* ⑪ 非法正则 → bad-request */
  for (const [label, request] of [
    ['message', { query: '(', regex: true }],
    ['content', { query: '(', searchMode: 'content', regex: true }]
  ]) {
    const bad = await log(request)
    assert.equal(bad.ok, false, JSON.stringify(bad))
    assert.equal(bad.code, 'bad-request')
    assert.ok(bad.error.startsWith('搜索表达式无效：'), bad.error)
  }
  ok('⑪ regex=true query「(」在 message/content 模式均返回 bad-request')

  /* ⑫ path 过滤（--follow）与 query 叠加 */
  const followed = data(await log({ path: 'app/hook.js', query: 'hook' }))
  sameSet(followed.commits.map(commit => commit.hash), [shas.addHook, shas.dropHook], 'path+query 叠加命中')
  assert.deepEqual(followed.commits.map(commit => commit.fileStatus).sort(), ['A', 'M'])
  assert.ok(followed.commits.every(commit => commit.filePath === 'app/hook.js'))
  ok('⑫ --follow 与 --grep 同用，filePath/fileStatus 解析保持')

  /* ⑬ 以 "-" 开头的 query 不被当作选项 */
  const dashMessage = await log({ query: '-x' })
  assert.equal(dashMessage.ok, true, JSON.stringify(dashMessage))
  assert.deepEqual(dashMessage.data.commits, [])
  const dashContent = await log({ query: '-x', searchMode: 'content' })
  assert.equal(dashContent.ok, true, JSON.stringify(dashContent))
  assert.deepEqual(dashContent.data.commits, [])
  ok('⑬ query「-x」在 message/content 模式均正常返回空集')

  /* 补充：显式 author/committer 过滤与 query 的叠加语义（跨类别「与」） */
  assert.deepEqual(hashesOf(await log({ query: 'login', author: 'Alice' })), [shas.login], 'query+author：说明命中 ∩ 作者过滤')
  assert.deepEqual(hashesOf(await log({ query: '登录', author: 'Alice' })), [], 'query+author：作者过滤收窄并集结果')
  assert.deepEqual(hashesOf(await log({ query: 'hook', committer: 'Bob' })), [shas.addHook], 'query+committer：两条 walk 均带 committer')
  ok('补充：显式 author/committer 过滤与 query 取「与」')

  /* 待推送标记：无远端 → 不标记；有远端 → 本地可达 ∖ 远端可达，首页返回、翻页透传快照时不重算 */
  const noRemote = data(await log({})).unpushed
  assert.ok(noRemote === undefined || noRemote.length === 0, `无远端时不应标记待推送：${JSON.stringify(noRemote)}`)
  run(['update-ref', 'refs/remotes/origin/main', shas.login])
  const pushed = data(await log({}))
  const expectedUnpushed = run(['rev-list', '--exclude=refs/heads/agentdeck/*', '--branches', '--not', '--remotes']).split(/\r?\n/).filter(Boolean).sort()
  assert.deepEqual([...pushed.unpushed].sort(), expectedUnpushed, 'unpushed = 本地分支可达 ∖ 远端可达')
  assert.ok(pushed.unpushed.includes(shas.carol) && !pushed.unpushed.includes(shas.login), 'origin/main 之后的提交标记为待推送，之前的与 origin/main 本身不标记')
  const paged = data(await log({ limit: 2, skip: 2, snapshotTips: pushed.snapshotTips }))
  assert.equal(paged.unpushed, undefined, '翻页不重算 unpushed')
  const narrow = data(await log({ scope: 'current', query: 'login' }))
  assert.ok(narrow.unpushed === undefined || !narrow.unpushed.includes(shas.login), 'current 范围同样带 unpushed 且已推送的提交不在其中')
  ok('待推送标记：无远端不标记、有远端按本地可达 ∖ 远端可达给出，翻页不重算')

  console.log(`\n共 ${passed} 组断言全部通过（smoke-git-log-search）`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
