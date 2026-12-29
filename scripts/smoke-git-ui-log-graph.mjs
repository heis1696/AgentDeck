// Git UI 阶段 2（Log Graph / Refs / Stash / CommitOp / Ignore / Reveal）黑盒冒烟测试。
// 运行：node scripts/smoke-git-ui-log-graph.mjs
// 覆盖（对齐 6fbf4c0 的 src/shared/git-ui.ts 契约与 docs/plan/git-workbench.md 阶段 2 施工清单）：
// - 纯函数 parseGitLogOutput / computeCommitLanes：相邻行 outgoing.toCol 与 incoming.fromCol
//   集合严格相等（连线首尾衔接）、直线/分叉(branch-out)/汇入(merge-in)、多父合并与空槽回收、色槽循环
// - 真实 git fixture：系统临时目录建仓（固定身份、禁签名、GIT_CONFIG_NOSYSTEM），不动用户 git 配置
// - service.log 分页（默认 200 / 上限 500 / skip 续页父链衔接）与 query（消息/Hash/作者/Ref）/
//   author/scope/path 检索（与原生 git log 集合交叉验证）
// - unborn 仓库优雅降级、commitDetail、refs、branchOp 全操作（merge/rebase 冲突保留现场）、
//   tagOp 轻量+附注、stashOp（-u / show-diff / apply / pop / drop / 脏工作区拒绝）、
//   commitOp（checkout / cherry-pick 冲突 / revert / reset soft·mixed·hard）、ignoreFile、revealFile
// 注意：阶段 2 service 方法在实现合入前按契约桩返回 unsupported（'阶段 2 尚未接入'），
// 此时本脚本会在首个 service 断言处失败——纯函数与 fixture 校验部分先行通过，集成后全量跑绿。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-ui-log-graph-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-ui-log-graph-'))
const repo = path.join(temp, 'graph-repo')
const linear = path.join(temp, 'linear-repo')
const unbornRepo = path.join(temp, 'unborn-repo')
const fileOpsRepo = path.join(temp, 'file-ops-repo')
const remote = path.join(temp, 'origin.git')
const outside = path.join(temp, 'outside-no-repo')
const write = (dir, name, content) => {
  const target = path.join(dir, name)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
}
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8')
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trimEnd()
const tryGit = (dir, ...args) => { try { git(dir, ...args); return true } catch { return false } }
const rev = (dir, ref) => git(dir, 'rev-parse', ref)
const data = result => { assert.equal(result.ok, true, result.error); return result.data }
const code = (result, value) => { assert.equal(result.ok, false); assert.equal(result.code, value, JSON.stringify(result)) }
const notOk = async promise => { const result = await promise; assert.equal(result.ok, false, JSON.stringify(result)); return result }
const hashesOf = commits => commits.map(commit => commit.hash)
const byHash = commits => [...commits].sort((x, y) => (x.hash < y.hash ? -1 : 1))
const sameSet = (a, b, msg) => assert.deepEqual([...a].sort(), [...b].sort(), msg)

let service
try {
  for (const name of Object.keys(process.env)) if (/^(GIT_|LC_ALL|LC_CTYPE|LANG|LANGUAGE)/i.test(name)) delete process.env[name]
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(temp, 'global'), GIT_TERMINAL_PROMPT: '0' })
  const outfile = path.join(temp, 'log-graph.cjs')
  await build({
    stdin: { contents: `export * from './src/main/git-ui/index'\nexport * from './src/shared/git-ui'
      export { revealFile, stashOp } from './src/main/git-ui/refs'
      export { runGitStream } from './src/main/git-ui/exec'`, resolveDir: root },
    plugins: [{ name: 'electron-stub', setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: `export const ipcMain = { handle: () => {} }` }))
    } }],
    bundle: true, platform: 'node', format: 'cjs', outfile
  })
  const load = createRequire(import.meta.url)
  const { GitWorkbenchService, parseGitLogOutput, computeCommitLanes, traceCommitLineage, parsePorcelainV2Z, parseGitBlamePorcelain } = load(outfile)
  assert.equal(typeof GitWorkbenchService, 'function')
  assert.equal(typeof parseGitLogOutput, 'function')
  assert.equal(typeof computeCommitLanes, 'function')
  assert.equal(typeof traceCommitLineage, 'function')

  /* ============================ 纯函数：parseGitLogOutput ============================ */
  console.log('[1] parseGitLogOutput 纯解析')
  assert.deepEqual(parseGitLogOutput(''), [])
  // 畸形记录：字段不足 / 空 hash 必须整条丢弃
  assert.deepEqual(parseGitLogOutput('\x1eonly\x1fthree\x1ffields'), [])
  assert.deepEqual(parseGitLogOutput(`\x1e\x1fsh\x1f\x1fa\x1fa@x\x1fd\x1f\x1fs`), [])
  const golden = parseGitLogOutput(
    `\r\n\x1e${'a'.repeat(40)}\x1faaa1111\x1f${'b'.repeat(40)} ${'c'.repeat(40)}\x1fAlice Author\x1falice@example.invalid`
    + `\x1f2026-01-02T03:04:05+08:00\x1fHEAD -> refs/heads/main, refs/heads/main, tag: refs/tags/v1, refs/heads/topic,`
    + ` refs/remotes/origin/main, refs/remotes/origin/HEAD, refs/heads/agentdeck/task-9\x1fsubject text\n`
    + `\x1e${'d'.repeat(40)}\x1fddd1111\x1f\x1fBob\x1fbob@example.invalid\x1f2026-01-01T00:00:00+00:00\x1f\x1froot\n`)
  assert.equal(golden.length, 2)
  assert.deepEqual(golden[0], {
    hash: 'a'.repeat(40), shortHash: 'aaa1111', parents: ['b'.repeat(40), 'c'.repeat(40)],
    subject: 'subject text', author: 'Alice Author', authorEmail: 'alice@example.invalid',
    authorDate: '2026-01-02T03:04:05+08:00',
    refs: [
      { name: 'main', kind: 'head', isHead: true },
      { name: 'main', kind: 'branch' },
      { name: 'v1', kind: 'tag' },
      { name: 'topic', kind: 'branch' },
      { name: 'origin/main', kind: 'remote' },
      { name: 'agentdeck/task-9', kind: 'integration' }
    ]
  })
  assert.deepEqual(golden[1], {
    hash: 'd'.repeat(40), shortHash: 'ddd1111', parents: [], subject: 'root', author: 'Bob',
    authorEmail: 'bob@example.invalid', authorDate: '2026-01-01T00:00:00+00:00', refs: []
  })
  // %s 内嵌 \x1f 时按原样回拼，不丢内容
  const splitSubject = parseGitLogOutput(`\x1e${'e'.repeat(40)}\x1feee1111\x1f\x1fA\x1fa@x\x1fd\x1f\x1fpart1\x1fpart2`)
  assert.equal(splitSubject[0].subject, 'part1\x1fpart2')

  /* ============================ 纯函数：computeCommitLanes ============================ */
  console.log('[2] computeCommitLanes 泳道不变量')
  // 相邻行连线首尾衔接：第 i-1 行 outgoing.toCol 集合 === 第 i 行 incoming.fromCol 集合；
  // 边不重复、列与色槽均在界内、首行无 incoming。
  const checkLaneInvariants = (rows, label) => {
    for (const [i, row] of rows.entries()) {
      assert.ok(row.col >= 0 && row.col < row.laneCount, `${label}#${i} 节点列越界`)
      for (const edge of [...row.incoming, ...row.outgoing]) {
        assert.ok(Number.isInteger(edge.fromCol) && edge.fromCol >= 0 && edge.fromCol < row.laneCount, `${label}#${i} fromCol 越界`)
        assert.ok(Number.isInteger(edge.toCol) && edge.toCol >= 0 && edge.toCol < row.laneCount, `${label}#${i} toCol 越界`)
        assert.ok(Number.isInteger(edge.colorIndex) && edge.colorIndex >= 0 && edge.colorIndex <= 7, `${label}#${i} 色槽越界`)
        assert.ok(['straight', 'branch-out', 'merge-in'].includes(edge.kind), `${label}#${i} 边类型非法`)
      }
      const inFrom = row.incoming.map(edge => edge.fromCol)
      // incoming 每条泳道至多一条边；outgoing 允许重复指向同一泳道（贯通边 + 向既有父泳道 merge-in），
      // 因此衔接不变量按集合相等判定（与任务定义一致）。
      assert.equal(new Set(inFrom).size, inFrom.length, `${label}#${i} incoming 起点重复`)
      if (i > 0) {
        assert.deepEqual(new Set(rows[i - 1].outgoing.map(edge => edge.toCol)), new Set(inFrom),
          `${label}#${i} 相邻行 outgoing.toCol 与 incoming.fromCol 集合不相等`)
      } else {
        assert.deepEqual(row.incoming, [], `${label}#0 首行不应有 incoming`)
      }
    }
  }
  assert.deepEqual(computeCommitLanes([]), [])
  // 线性链（newest-first）：全程单泳道直线
  const linCommits = [
    { hash: 'c3', parents: ['c2'] }, { hash: 'c2', parents: ['c1'] }, { hash: 'c1', parents: [] }
  ]
  const linRows = computeCommitLanes(linCommits)
  assert.deepEqual(linRows[0], { hash: 'c3', col: 0, colorIndex: 0, incoming: [], outgoing: [{ fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' }], laneCount: 1 })
  assert.deepEqual(linRows[1], { hash: 'c2', col: 0, colorIndex: 0, incoming: [{ fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' }], outgoing: [{ fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' }], laneCount: 1 })
  assert.deepEqual(linRows[2], { hash: 'c1', col: 0, colorIndex: 0, incoming: [{ fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' }], outgoing: [], laneCount: 1 })
  checkLaneInvariants(linRows, 'linear')
  // 反向喂入（旧→新）也不得破坏衔接不变量
  checkLaneInvariants(computeCommitLanes([...linCommits].reverse()), 'reversed')
  // 菱形合并：分叉 branch-out / 汇入 merge-in / 泳道回收（laneCount 2→1）
  const dRows = computeCommitLanes([
    { hash: 'M', parents: ['a', 'b'] }, { hash: 'a', parents: ['x'] }, { hash: 'b', parents: ['x'] }, { hash: 'x', parents: [] }
  ])
  assert.deepEqual(dRows[0], { hash: 'M', col: 0, colorIndex: 0, incoming: [], outgoing: [
    { fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' }, { fromCol: 0, toCol: 1, colorIndex: 1, kind: 'branch-out' }], laneCount: 2 })
  assert.deepEqual(dRows[1], { hash: 'a', col: 0, colorIndex: 0, incoming: [
    { fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' }, { fromCol: 1, toCol: 1, colorIndex: 1, kind: 'straight' }], outgoing: [
    { fromCol: 1, toCol: 1, colorIndex: 1, kind: 'straight' }, { fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' }], laneCount: 2 })
  assert.deepEqual(dRows[2], { hash: 'b', col: 1, colorIndex: 1, incoming: [
    { fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' }, { fromCol: 1, toCol: 1, colorIndex: 1, kind: 'straight' }], outgoing: [
    { fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' }, { fromCol: 1, toCol: 0, colorIndex: 1, kind: 'merge-in' }], laneCount: 2 })
  assert.deepEqual(dRows[3], { hash: 'x', col: 0, colorIndex: 0, incoming: [
    { fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' }], outgoing: [], laneCount: 1 })
  checkLaneInvariants(dRows, 'diamond')
  // 章鱼合并（多父）+ 多头向共同祖先回收
  const oRows = computeCommitLanes([
    { hash: 'O', parents: ['p1', 'p2', 'p3'] }, { hash: 'p1', parents: ['r'] },
    { hash: 'p2', parents: ['r'] }, { hash: 'p3', parents: ['r'] }, { hash: 'r', parents: [] }
  ])
  assert.deepEqual(oRows[0].outgoing, [
    { fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' },
    { fromCol: 0, toCol: 1, colorIndex: 1, kind: 'branch-out' },
    { fromCol: 0, toCol: 2, colorIndex: 2, kind: 'branch-out' }])
  assert.deepEqual(oRows[1].incoming, [
    { fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' },
    { fromCol: 1, toCol: 1, colorIndex: 1, kind: 'straight' },
    { fromCol: 2, toCol: 2, colorIndex: 2, kind: 'straight' }])
  assert.deepEqual(oRows[1].outgoing, [
    { fromCol: 1, toCol: 1, colorIndex: 1, kind: 'straight' },
    { fromCol: 2, toCol: 2, colorIndex: 2, kind: 'straight' },
    { fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' }])
  // 贯通泳道直行 + 向既有父泳道汇入（多头回收）同时出现在一行
  assert.deepEqual(oRows[2].outgoing, [
    { fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' },
    { fromCol: 2, toCol: 2, colorIndex: 2, kind: 'straight' },
    { fromCol: 1, toCol: 0, colorIndex: 1, kind: 'merge-in' }])
  assert.deepEqual(oRows[3].outgoing, [
    { fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' },
    { fromCol: 2, toCol: 0, colorIndex: 2, kind: 'merge-in' }])
  assert.deepEqual(oRows[4], { hash: 'r', col: 0, colorIndex: 0, incoming: [{ fromCol: 0, toCol: 0, colorIndex: 0, kind: 'straight' }], outgoing: [], laneCount: 1 })
  checkLaneInvariants(oRows, 'octopus')
  // 10 父提交：泳道扩到 10 列，色槽 0..7 循环
  const wRows = computeCommitLanes([{ hash: 'W', parents: Array.from({ length: 10 }, (_, i) => `w${i}`) }])
  assert.equal(wRows[0].laneCount, 10)
  assert.deepEqual(wRows[0].outgoing.map(edge => edge.toCol), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual(wRows[0].outgoing.map(edge => edge.colorIndex), [0, 1, 2, 3, 4, 5, 6, 7, 0, 1])
  checkLaneInvariants(wRows, 'wide')
  // 畸形重复父引用必须去重，不得产出重复边
  const dupRows = computeCommitLanes([{ hash: 'd', parents: ['p', 'p'] }])
  assert.equal(dupRows[0].outgoing.length, 1)
  checkLaneInvariants(dupRows, 'dup-parent')

  /* ============================ ASCII 布局快照与按分支配色 / 路径高亮 ============================ */
  console.log('[2b] ASCII 布局快照、按分支配色与路径高亮')
  const renderCommitLanesAscii = (rows, lineage = null) => {
    if (!rows.length) return ''
    const cols = Math.max(...rows.map(row => row.laneCount))
    const cellWidth = lineage ? 3 : 2
    const padCell = value => value.padEnd(cellWidth, ' ')
    const lines = []
    for (const [rowIdx, row] of rows.entries()) {
      const nodeHit = !lineage || lineage.rows.has(rowIdx)
      const inHighlights = lineage?.incoming.get(rowIdx)
      const outHighlights = lineage?.outgoing.get(rowIdx)
      const passIn = new Map(
        row.incoming
          .map((edge, eIdx) => [edge.toCol, { edge, eIdx }])
          .filter(([, item]) => item.edge.toCol !== row.col)
      )
      const nodeCells = Array.from({ length: cols }, (_, c) => {
        if (c === row.col) {
          const mark = lineage ? (nodeHit ? '@' : 'o') : '*'
          return padCell(`${mark}${row.colorIndex}`)
        }
        const pass = passIn.get(c)
        if (pass) {
          const hi = !lineage || Boolean(inHighlights?.has(pass.eIdx))
          const suffix = lineage ? (hi ? '+' : '-') : ''
          return padCell(`|${pass.edge.colorIndex}${suffix}`)
        }
        return padCell('.')
      })
      lines.push(`${nodeCells.join(' ')}  ${row.hash}`)
      if (row.outgoing.length > 0) {
        const edgeCells = Array.from({ length: cols }, () => '')
        const placeEdge = (col, token) => {
          edgeCells[col] = edgeCells[col] ? `${edgeCells[col]},${token}` : token
        }
        for (const [eIdx, edge] of row.outgoing.entries()) {
          if (edge.fromCol !== edge.toCol) continue
          const hi = !lineage || Boolean(outHighlights?.has(eIdx))
          const suffix = lineage ? (hi ? '+' : '-') : ''
          placeEdge(edge.fromCol, `|${edge.colorIndex}${suffix}`)
        }
        for (const [eIdx, edge] of row.outgoing.entries()) {
          if (edge.fromCol === edge.toCol) continue
          const hi = !lineage || Boolean(outHighlights?.has(eIdx))
          const suffix = lineage ? (hi ? '+' : '-') : ''
          const sym = edge.toCol > edge.fromCol ? '\\' : '/'
          const target = edge.kind === 'branch-out'
            ? (!edgeCells[edge.toCol] ? edge.toCol : !edgeCells[edge.fromCol] ? edge.fromCol : edge.toCol)
            : (!edgeCells[edge.fromCol] ? edge.fromCol : !edgeCells[edge.toCol] ? edge.toCol : edge.fromCol)
          placeEdge(target, `${sym}${edge.colorIndex}${suffix}`)
        }
        lines.push(edgeCells.map(cell => padCell(cell || '.')).join(' ').trimEnd())
      }
    }
    return lines.join('\n')
  }

  // 1) 线性链
  assert.equal(renderCommitLanesAscii(linRows), [
    '*0  c3',
    '|0',
    '*0  c2',
    '|0',
    '*0  c1'
  ].join('\n'))

  // 2) 分叉后合并
  assert.equal(renderCommitLanesAscii(dRows), [
    '*0 .   M',
    '|0 \\1',
    '*0 |1  a',
    '|0 |1',
    '|0 *1  b',
    '|0 /1',
    '*0 .   x'
  ].join('\n'))

  // 3) 三分叉
  assert.equal(renderCommitLanesAscii(oRows), [
    '*0 .  .   O',
    '|0 \\1 \\2',
    '*0 |1 |2  p1',
    '|0 |1 |2',
    '|0 *1 |2  p2',
    '|0 /1 |2',
    '|0 .  *2  p3',
    '|0 .  /2',
    '*0 .  .   r'
  ].join('\n'))

  // 4) 共享父提交收敛
  const sharedParentRows = computeCommitLanes([
    { hash: 't1', parents: ['x'] },
    { hash: 't2', parents: ['x'] },
    { hash: 't3', parents: ['x'] },
    { hash: 'x', parents: ['r'] },
    { hash: 'r', parents: [] }
  ])
  checkLaneInvariants(sharedParentRows, 'shared-parent')
  assert.equal(renderCommitLanesAscii(sharedParentRows), [
    '*0 .   t1',
    '|0 .',
    '|0 *1  t2',
    '|0 /1',
    '|0 *2  t3',
    '|0 /2',
    '*0 .   x',
    '|0 .',
    '*0 .   r'
  ].join('\n'))

  // 5) 按分支配色（非 HEAD 本地分支 / 集成分支按名称取稳定哈希 % 8）
  const branchColorCommits = [
    { hash: 'f1', parents: ['f0'], refs: [{ name: 'feature/lock', kind: 'branch' }] },
    { hash: 't1', parents: ['t0'], refs: [{ name: 'topic', kind: 'branch' }] },
    { hash: 'i1', parents: ['base'], refs: [{ name: 'agentdeck/task-1', kind: 'integration' }] },
    { hash: 'f0', parents: ['base'], refs: [] },
    { hash: 't0', parents: ['base'], refs: [] },
    { hash: 'base', parents: [], refs: [] }
  ]
  const branchColorRows = computeCommitLanes(branchColorCommits)
  checkLaneInvariants(branchColorRows, 'branch-color')
  assert.equal(renderCommitLanesAscii(branchColorRows), [
    '*1 .  .   f1',
    '|1 .  .',
    '|1 *4 .   t1',
    '|1 |4 .',
    '|1 |4 *3  i1',
    '|1 |4 |3',
    '*1 |4 |3  f0',
    '\\1 |4 |3',
    '.  *4 |3  t0',
    '.  \\4 |3',
    '.  .  *3  base'
  ].join('\n'))

  // 6) 当前分支固定 0 号色（即使 HEAD 指向非首行或哈希非 0 的分支名，依然固定 0 号色）
  const headColorRows = computeCommitLanes([
    { hash: 'f1', parents: ['base'], refs: [{ name: 'feature/lock', kind: 'branch' }] },
    { hash: 'h1', parents: ['h0'], refs: [{ name: 'topic', kind: 'head', isHead: true }] },
    { hash: 'h0', parents: ['base'], refs: [] },
    { hash: 'base', parents: [], refs: [] }
  ])
  checkLaneInvariants(headColorRows, 'head-color')
  assert.equal(renderCommitLanesAscii(headColorRows), [
    '*1 .   f1',
    '|1 .',
    '|1 *0  h1',
    '|1 |0',
    '|1 *0  h0',
    '|1 /0',
    '*1 .   base'
  ].join('\n'))

  // 7) 路径高亮（选中/悬停提交沿贯通、分叉、汇入双向追踪，无关泳道标为淡化）
  const lineageCommits = [
    { hash: 'M', parents: ['m1', 'f1'], refs: [{ name: 'main', kind: 'head', isHead: true }] },
    { hash: 'u1', parents: ['u0'], refs: [{ name: 'agentdeck/task-1', kind: 'integration' }] },
    { hash: 'm1', parents: ['base'], refs: [] },
    { hash: 'f1', parents: ['base'], refs: [{ name: 'feature/lock', kind: 'branch' }] },
    { hash: 'u0', parents: [], refs: [] },
    { hash: 'base', parents: ['root'], refs: [] },
    { hash: 'root', parents: [], refs: [] }
  ]
  const lineageRows = computeCommitLanes(lineageCommits)
  checkLaneInvariants(lineageRows, 'lineage')
  const f1Lineage = traceCommitLineage(lineageRows, 'f1')
  assert.deepEqual([...f1Lineage.hashes].sort(), ['M', 'base', 'f1', 'root'])
  assert.equal(renderCommitLanesAscii(lineageRows, f1Lineage), [
    '@0  .   .    M',
    '|0- \\1+ .',
    '|0- |1+ o3   u1',
    '|0- |1+ |3-',
    'o0  |1+ |3-  m1',
    '|0- |1+ |3-',
    '|0- @1  |3-  f1',
    '|0- /1+ |3-',
    '|0+ .   o3   u0',
    '|0+ .   .',
    '@0  .   .    base',
    '|0+ .   .',
    '@0  .   .    root'
  ].join('\n'))
  assert.deepEqual([...traceCommitLineage(lineageRows, 'M').hashes].sort(), ['M', 'base', 'f1', 'm1', 'root'])
  assert.deepEqual([...traceCommitLineage(lineageRows, 'u1').hashes].sort(), ['u0', 'u1'])
  assert.equal(traceCommitLineage(lineageRows, '').hashes.size, 0)
  assert.equal(traceCommitLineage(lineageRows, 'missing').hashes.size, 0)
  assert.equal(traceCommitLineage([], 'f1').hashes.size, 0)

  // 8) 同一组提交换两次分支命名，同名分支的色号一致
  const withNames = (headName, branchA, branchB, intName) => computeCommitLanes([
    { hash: 'c-head', parents: ['c-m1', 'c-a'], refs: [{ name: headName, kind: 'head', isHead: true }] },
    { hash: 'c-b', parents: ['c-base'], refs: [{ name: branchB, kind: 'branch' }] },
    { hash: 'c-int', parents: ['c-base'], refs: [{ name: intName, kind: 'integration' }] },
    { hash: 'c-m1', parents: ['c-base'], refs: [] },
    { hash: 'c-a', parents: ['c-base'], refs: [{ name: branchA, kind: 'branch' }] },
    { hash: 'c-base', parents: [], refs: [] }
  ])
  const colorOf = (rows, hash) => rows.find(row => row.hash === hash).colorIndex
  const round1 = withNames('main', 'feat/alpha', 'fix/beta', 'agentdeck/task-9')
  const round2 = withNames('main', 'temp/rename-one', 'temp/rename-two', 'agentdeck/task-999')
  const round3Swapped = withNames('release', 'fix/beta', 'feat/alpha', 'agentdeck/task-9')
  const round4Restored = withNames('main', 'feat/alpha', 'fix/beta', 'agentdeck/task-9')
  assert.equal(colorOf(round1, 'c-head'), 0)
  assert.equal(colorOf(round2, 'c-head'), 0)
  assert.equal(colorOf(round3Swapped, 'c-head'), 0, 'HEAD 无论分支名如何固定 0 号色')
  assert.equal(colorOf(round1, 'c-a'), colorOf(round3Swapped, 'c-b'), '换位后同名 feat/alpha 色号必须一致')
  assert.equal(colorOf(round1, 'c-b'), colorOf(round3Swapped, 'c-a'), '换位后同名 fix/beta 色号必须一致')
  assert.equal(colorOf(round1, 'c-int'), colorOf(round3Swapped, 'c-int'), '同名集成分支色号必须一致')
  assert.deepEqual(round4Restored, round1, '换两次分支命名恢复原名后泳道布局与色号完全一致')

  /* ============================ git fixture 搭建与自检 ============================ */
  console.log('[3] git fixture 搭建与自检')
  const initRepo = dir => {
    fs.mkdirSync(dir, { recursive: true })
    execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main'])
    for (const [key, value] of [['user.name', 'Local User'], ['user.email', 'local@example.invalid'],
      ['core.autocrlf', 'false'], ['core.quotePath', 'false'], ['commit.gpgsign', 'false'], ['tag.gpgsign', 'false']]) {
      git(dir, 'config', key, value)
    }
  }
  let clock = 1765700000
  const commitEnv = () => { clock += 60; return { ...process.env, GIT_AUTHOR_DATE: `${clock} +0800`, GIT_COMMITTER_DATE: `${clock} +0800` } }
  const addCommit = (dir, message, opts = {}) => {
    git(dir, 'add', '-A')
    return execFileSync('git', ['-C', dir, 'commit', '-q', ...(opts.author ? ['--author', opts.author] : []), '-m', message],
      { encoding: 'utf8', env: commitEnv() })
  }
  // graph-repo：main 线性 4 提交 + topic 分叉合并 + agentdesk/task 集成分支 + 轻量/附注 tag + 本地裸远端
  initRepo(repo)
  write(repo, 'file-base.txt', 'base\n')
  addCommit(repo, 'init base')
  const c1 = rev(repo, 'HEAD')
  write(repo, 'file-a.txt', 'a1\n')
  addCommit(repo, 'add file-a')
  const c2 = rev(repo, 'HEAD')
  git(repo, 'tag', 'v1.0')
  git(repo, 'branch', 'topic')
  write(repo, 'file-a.txt', 'a1\na2\n')
  addCommit(repo, 'tweak file-a', { author: 'Alice Author <alice@example.invalid>' })
  const c3 = rev(repo, 'HEAD')
  write(repo, 'file-b.txt', 'b1\n')
  addCommit(repo, 'add file-b')
  const c4 = rev(repo, 'HEAD')
  git(repo, 'tag', '-a', 'v1.1', '-m', 'release notes for v1.1')
  git(repo, 'branch', 'agentdeck/task-1')
  git(repo, 'checkout', '-q', 'topic')
  write(repo, 'topic.txt', 'topic one\n')
  addCommit(repo, 'work one')
  const t1 = rev(repo, 'HEAD')
  write(repo, 'topic.txt', 'topic one\ntopic two\n')
  addCommit(repo, 'work two')
  const t2 = rev(repo, 'HEAD')
  git(repo, 'checkout', '-q', 'main')
  execFileSync('git', ['-C', repo, 'merge', '--no-ff', '-m', 'merge topic work', 'topic'], { encoding: 'utf8', env: commitEnv() })
  const mergeSha = rev(repo, 'HEAD')
  git(repo, 'checkout', '-q', 'agentdeck/task-1')
  write(repo, 'task.txt', 'task one\n')
  addCommit(repo, 'task progress')
  const i1 = rev(repo, 'HEAD')
  git(repo, 'checkout', '-q', 'main')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'push', '-q', '-u', 'origin', 'main')
  git(repo, 'push', '-q', 'origin', 'topic', 'agentdeck/task-1')
  // linear-repo：fast-import 一次成链 620 个提交（确定性时间戳，默认页 200 / 上限 500 / 尾页 120）
  initRepo(linear)
  const parts = []
  for (let n = 1; n <= 620; n++) {
    const message = `c-${String(n).padStart(5, '0')}`
    const stamp = 1765700000 + n * 60
    const content = `content ${n}\n`
    parts.push(`commit refs/heads/main`, `mark :${n}`,
      `author Local User <local@example.invalid> ${stamp} +0800`,
      `committer Local User <local@example.invalid> ${stamp} +0800`,
      `data ${Buffer.byteLength(message) + 1}\n${message}`)
    if (n > 1) parts.push(`from :${n - 1}`)
    parts.push(`M 100644 inline file.txt`, `data ${Buffer.byteLength(content)}\n${content}`, ``)
  }
  execFileSync('git', ['-C', linear, 'fast-import', '--quiet'], { input: parts.join('\n') + '\n', encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  git(linear, 'reset', '-q', '--hard')
  // unborn-repo：init 后零提交
  initRepo(unbornRepo)
  // fixture 自检（raw git 侧：验证桩仓库本身正确）
  assert.equal(rev(repo, 'HEAD'), mergeSha)
  assert.deepEqual(git(repo, 'rev-list', '--parents', '-1', mergeSha).split(' ').slice(1), [c4, t2])
  assert.equal(rev(repo, 'v1.0'), c2)
  assert.equal(git(repo, 'cat-file', '-t', 'v1.1'), 'tag')
  assert.equal(rev(repo, 'agentdeck/task-1'), i1)
  assert.equal(rev(repo, 'refs/remotes/origin/main'), mergeSha)
  assert.equal(rev(repo, 'refs/remotes/origin/topic'), t2)
  assert.equal(git(repo, 'log', '-1', '--format=%an|%ae', c3), 'Alice Author|alice@example.invalid')
  assert.equal(Number(git(repo, 'rev-list', '--count', '--all')), 8)
  assert.equal(Number(git(linear, 'rev-list', '--count', 'main')), 620)
  assert.equal(parsePorcelainV2Z(git(linear, 'status', '--porcelain=v2', '--branch', '-z')).unborn, false)
  assert.equal(parsePorcelainV2Z(git(unbornRepo, 'status', '--porcelain=v2', '--branch', '-z')).unborn, true)
  assert.equal(tryGit(unbornRepo, 'rev-parse', '--verify', '--quiet', 'HEAD'), false)

  /* ============================ service 黑盒测试 ============================ */
  const revealed = []
  const opened = []
  let openError = ''
  const events = []
  service = new GitWorkbenchService({
    userData: temp,
    recentDirs: () => [repo, linear, unbornRepo, fileOpsRepo],
    openPath: async absPath => { opened.push(absPath); return openError },
    showItemInFolder: absPath => { revealed.push(absPath) },
    trashItem: async file => fs.promises.unlink(file),
    store: { list: () => [], get: () => undefined },
    issueStore: { get: () => undefined },
    runner: {},
    ai: { agents: [], presets: [] }
  })
  service.onChanged(event => events.push(event))

  console.log('[4] 守卫矩阵：不存在的目录 fail-closed')
  for (const call of [
    () => service.log({ dir: outside }),
    () => service.commitDetail({ dir: outside, commitSha: 'a'.repeat(40) }),
    () => service.refs(outside),
    () => service.branchOp({ dir: outside, op: 'create', name: 'x' }),
    () => service.tagOp({ dir: outside, op: 'create', name: 'x' }),
    () => service.stashOp({ dir: outside, op: 'save' }),
    () => service.commitOp({ dir: outside, op: 'checkout', commitSha: 'a'.repeat(40) }),
    () => service.ignoreFile({ dir: outside, patterns: ['x'] }),
    () => service.revealFile({ dir: outside, file: 'x' })
  ]) code(await call(), 'dir-not-allowed')

  console.log('[5] unborn 仓库优雅降级')
  const emptyLog = data(await service.log({ dir: unbornRepo }))
  assert.deepEqual(emptyLog.commits, [])
  assert.equal(emptyLog.hasMore, false)
  assert.equal(emptyLog.headSha, '')
  const emptyRefs = data(await service.refs(unbornRepo))
  assert.deepEqual(emptyRefs.remoteBranches, [])
  assert.deepEqual(emptyRefs.tags, [])
  assert.deepEqual(emptyRefs.stashes, [])
  assert.equal(emptyRefs.localBranches.length, 0)
  await notOk(service.branchOp({ dir: unbornRepo, op: 'create', name: 'x' }))
  await notOk(service.tagOp({ dir: unbornRepo, op: 'create', name: 'x' }))
  await notOk(service.stashOp({ dir: unbornRepo, op: 'save' }))
  await notOk(service.commitOp({ dir: unbornRepo, op: 'checkout', commitSha: 'a'.repeat(40) }))
  await notOk(service.commitDetail({ dir: unbornRepo, commitSha: 'a'.repeat(40) }))

  console.log('[6] log 分页与 query / author / scope / path 检索（linear-repo）')
  const LOG_FORMAT = '%x1e%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%D%x1f%s'
  // 路径参数必须置于格式旗标之后，避免 '--' 截断后被当作 pathspec 吞掉格式旗标
  const rawLogCommits = (dir, flags = [], paths = []) =>
    parseGitLogOutput(git(dir, 'log', ...flags, '--decorate=full', `--format=${LOG_FORMAT}`, ...(paths.length ? ['--', ...paths] : [])))
  const tipSha = rev(linear, 'main')
  const page1 = data(await service.log({ dir: linear, scope: 'current', limit: 5 }))
  assert.equal(page1.commits.length, 5)
  assert.equal(page1.hasMore, true)
  assert.equal(page1.nextSkip, 5)
  assert.equal(page1.headSha, tipSha)
  assert.equal(page1.commits[0].hash, tipSha)
  for (const commit of page1.commits) {
    assert.ok(/^[0-9a-f]{40}$/.test(commit.hash), 'hash 必须是 40 位十六进制')
    assert.equal(commit.shortHash, commit.hash.slice(0, 7))
    assert.equal(commit.author, 'Local User')
    assert.equal(commit.authorEmail, 'local@example.invalid')
    assert.ok(commit.authorDate.includes('T'), 'authorDate 应为 ISO 时间戳')
  }
  const page2 = data(await service.log({ dir: linear, scope: 'current', limit: 5, skip: 5 }))
  assert.equal(page2.commits.length, 5)
  assert.equal(page2.hasMore, true)
  assert.equal(page2.nextSkip, 10)
  assert.equal(page1.commits[4].parents[0], page2.commits[0].hash, '分页首尾必须沿父链衔接')
  const defaults = data(await service.log({ dir: linear, scope: 'current' }))
  assert.equal(defaults.commits.length, 200, '默认 limit 应为 200')
  assert.equal(defaults.hasMore, true)
  assert.equal(defaults.nextSkip, 200)
  const capped = data(await service.log({ dir: linear, scope: 'current', limit: 10000 }))
  assert.equal(capped.commits.length, 500, 'limit 上限应截断到 500')
  assert.equal(capped.hasMore, true)
  assert.equal(capped.nextSkip, 500)
  const tail = data(await service.log({ dir: linear, scope: 'current', skip: 500 }))
  assert.equal(tail.commits.length, 120)
  assert.equal(tail.hasMore, false)
  const rawLinear = rawLogCommits(linear, ['main'])
  assert.deepEqual([...capped.commits, ...tail.commits], rawLinear, '分页拼接应与共享解析器逐字段一致')
  const far = data(await service.log({ dir: linear, scope: 'current', skip: 100000 }))
  assert.deepEqual(far.commits, [])
  assert.equal(far.hasMore, false)
  const qTip = data(await service.log({ dir: linear, scope: 'current', query: 'c-00620' }))
  assert.deepEqual(hashesOf(qTip.commits), [tipSha], '按提交消息关键词检索')

  console.log('[7] log 检索与泳道（graph-repo）')
  const matchesQuery = (commit, query) => [commit.subject, commit.hash, commit.shortHash, commit.author, commit.authorEmail,
    ...commit.refs.map(ref => ref.name)].some(field => field.toLowerCase().includes(query.toLowerCase()))
  const expectQuery = async query => {
    const page = data(await service.log({ dir: repo, scope: 'all', query }))
    for (const commit of page.commits) assert.ok(matchesQuery(commit, query), `query=${query} 不应命中 ${commit.hash}`)
    return page
  }
  const all = data(await service.log({ dir: repo, scope: 'all' }))
  const rawAll = rawLogCommits(repo, ['--all'])
  assert.equal(all.commits.length, 8)
  sameSet(hashesOf(all.commits), hashesOf(rawAll), 'scope=all 应与 git log --all 集合一致')
  assert.deepEqual(byHash(all.commits), byHash(rawAll), '提交内容应与共享解析器逐字段一致')
  assert.equal(all.headSha, mergeSha)
  assert.equal(all.hasMore, false)
  const indexOf = new Map(all.commits.map((commit, index) => [commit.hash, index]))
  for (const commit of all.commits) {
    for (const parentHash of commit.parents) {
      assert.ok(indexOf.get(parentHash) > indexOf.get(commit.hash), `父提交 ${parentHash} 必须出现在 ${commit.hash} 之后`)
    }
  }
  const merged = all.commits.find(commit => commit.hash === mergeSha)
  assert.deepEqual(merged.parents, [c4, t2])
  assert.ok(merged.refs.some(ref => ref.kind === 'head' && ref.name === 'main' && ref.isHead === true))
  const i1Commit = all.commits.find(commit => commit.hash === i1)
  assert.ok(i1Commit.refs.some(ref => ref.name === 'agentdeck/task-1' && ref.kind === 'integration'))
  assert.ok(all.commits.find(commit => commit.hash === c4).refs.some(ref => ref.name === 'v1.1' && ref.kind === 'tag'))
  assert.ok(all.commits.find(commit => commit.hash === c2).refs.some(ref => ref.name === 'v1.0' && ref.kind === 'tag'))
  const laneRows = computeCommitLanes(all.commits.map(({ hash, parents }) => ({ hash, parents })))
  checkLaneInvariants(laneRows, 'graph-repo')
  const maxLanes = Math.max(...laneRows.map(row => row.laneCount))
  assert.ok(maxLanes >= 2, '真实分叉应产生并行泳道')
  assert.ok(maxLanes <= 3, '泳道必须随合并回收，不得向右无限漂移')
  assert.equal(laneRows[0].laneCount, 1, '首行必为单泳道')
  assert.equal(laneRows.at(-1).outgoing.length, 0, '根提交不应有 outgoing')
  assert.equal(laneRows.at(-1).incoming.length, 1, '单一根提交处必须收敛回一条泳道')
  assert.ok(laneRows.some(row => row.outgoing.some(edge => edge.kind === 'branch-out')), '应存在分叉边')
  assert.ok(laneRows.some(row => row.outgoing.some(edge => edge.kind === 'merge-in')), '应存在汇入边')
  const current = data(await service.log({ dir: repo, scope: 'current' }))
  sameSet(hashesOf(current.commits), hashesOf(rawLogCommits(repo, ['main'])), 'scope=current 应只含当前分支')
  assert.equal(current.commits[0].hash, mergeSha)
  const topicLog = data(await service.log({ dir: repo, scope: 'topic' }))
  sameSet(hashesOf(topicLog.commits), hashesOf(rawLogCommits(repo, ['topic'])), 'scope=具体 ref')
  assert.equal(topicLog.commits[0].hash, t2)
  assert.equal(topicLog.headSha, mergeSha)
  assert.equal((await service.log({ dir: repo, scope: 'no-such-ref' })).ok, false)
  const basic = data(await service.log({ dir: repo }))
  assert.equal(basic.headSha, mergeSha)
  const basicIndex = new Map(basic.commits.map((commit, index) => [commit.hash, index]))
  for (const commit of basic.commits) {
    for (const parentHash of commit.parents) assert.ok(basicIndex.get(parentHash) > basicIndex.get(commit.hash))
  }
  // 常用分支不含 agentdeck/*（本地与远端）和仅由标签保留的历史
  const primary = data(await service.log({ dir: repo, scope: 'primary' }))
  assert.ok(!primary.commits.some(commit => commit.hash === i1), 'primary 不含任务分支独有提交')
  assert.ok(primary.commits.some(commit => commit.hash === c4), 'primary 保留普通分支提交')
  const primaryPage = data(await service.log({ dir: repo, scope: 'primary', limit: 2, skip: 2, snapshotTips: primary.snapshotTips }))
  assert.deepEqual(primaryPage.commits.map(commit => commit.hash), primary.commits.slice(2, 4).map(commit => commit.hash), 'primary 翻页沿用同一快照')
  const alice = data(await service.log({ dir: repo, scope: 'all', author: 'Alice' }))
  sameSet(hashesOf(alice.commits), hashesOf(rawLogCommits(repo, ['--all', '--author=Alice'])), 'author 检索应与 git log --author 集合一致')
  assert.equal(alice.commits.length, 1)
  assert.equal(alice.commits[0].author, 'Alice Author')
  assert.equal(alice.commits[0].authorEmail, 'alice@example.invalid')
  const pathLog = data(await service.log({ dir: repo, scope: 'all', path: 'file-a.txt' }))
  sameSet(hashesOf(pathLog.commits), hashesOf(rawLogCommits(repo, ['--all'], ['file-a.txt'])), 'path 检索应与 git log -- path 集合一致')
  assert.equal(pathLog.commits.length, 2)
  const combo = data(await service.log({ dir: repo, scope: 'all', author: 'Alice', path: 'file-a.txt' }))
  sameSet(hashesOf(combo.commits), [c3], 'author+path 组合检索')
  const qSubject = await expectQuery('work one')
  assert.deepEqual(hashesOf(qSubject.commits), [t1], '按消息关键词应唯一命中')
  const qMerge = await expectQuery('merge topic work')
  assert.deepEqual(hashesOf(qMerge.commits), [mergeSha])
  const qHash = await expectQuery(c3.slice(0, 10))
  assert.deepEqual(hashesOf(qHash.commits), [c3], '按 Hash 前缀检索')
  // 阶段 4：query 已下沉到 git（提交说明 ∪ 作者），不再按 Ref 名匹配；'topic' 只命中说明含该词的合并提交
  const qRef = data(await service.log({ dir: repo, scope: 'all', query: 'topic' }))
  assert.deepEqual(hashesOf(qRef.commits), [mergeSha], 'query 不再按分支名命中，只命中提交说明含 topic 的合并提交')
  const qNone = await expectQuery('no-such-keyword-xyz')
  assert.deepEqual(qNone.commits, [])
  assert.equal(qNone.hasMore, false)
  const w1 = data(await service.log({ dir: repo, scope: 'all', limit: 3 }))
  const w2 = data(await service.log({ dir: repo, scope: 'all', limit: 3, skip: 3 }))
  const w3 = data(await service.log({ dir: repo, scope: 'all', limit: 100, skip: 6 }))
  assert.equal(w1.hasMore, true); assert.equal(w1.nextSkip, 3)
  assert.equal(w2.nextSkip, 6)
  assert.equal(w3.hasMore, false)
  assert.equal(new Set([...hashesOf(w1.commits), ...hashesOf(w2.commits), ...hashesOf(w3.commits)]).size, 8, '分页窗口不得重叠或遗漏')

  console.log('[8] commitDetail')
  write(repo, 'detail-body.txt', 'x\n')
  git(repo, 'add', '-A')
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'subject here\n\nbody line one\nbody two\n'], { encoding: 'utf8', env: commitEnv() })
  const bodySha = rev(repo, 'HEAD')
  git(repo, 'mv', 'file-b.txt', 'file-b-renamed.txt')
  write(repo, 'file-a.txt', 'a1\na2\nmixed line\n')
  write(repo, 'file.bin', Buffer.from([0x00, 0x01, 0xff, 0x00, 0x02]))
  git(repo, 'add', '-A')
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'mixed changes'], { encoding: 'utf8', env: commitEnv() })
  const mixSha = rev(repo, 'HEAD')
  const dC4 = data(await service.commitDetail({ dir: repo, commitSha: c4 }))
  assert.equal(dC4.hash, c4)
  assert.equal(dC4.shortHash, c4.slice(0, 7))
  assert.equal(dC4.subject, 'add file-b')
  assert.equal(dC4.author, 'Local User')
  assert.equal(dC4.files.length, 1)
  assert.equal(dC4.files[0].status, 'A')
  assert.equal(dC4.files[0].path, 'file-b.txt')
  assert.equal(dC4.files[0].additions, 1)
  assert.equal(dC4.files[0].deletions, 0)
  assert.ok(!dC4.files[0].binary)
  const dMerge = data(await service.commitDetail({ dir: repo, commitSha: mergeSha }))
  assert.deepEqual(dMerge.parents, [c4, t2])
  assert.equal(dMerge.subject, 'merge topic work')
  assert.equal(dMerge.body.trim(), '')
  assert.deepEqual(dMerge.files.map(change => change.path), ['topic.txt'])
  const dBody = data(await service.commitDetail({ dir: repo, commitSha: bodySha }))
  assert.equal(dBody.subject, 'subject here')
  assert.ok(dBody.body.includes('body line one'))
  assert.ok(dBody.body.includes('body two'))
  assert.equal(dBody.committer, 'Local User')
  assert.ok(dBody.committerDate)
  assert.ok(dBody.authorDate)
  const dMix = data(await service.commitDetail({ dir: repo, commitSha: mixSha }))
  const renamed = dMix.files.find(file => file.path === 'file-b-renamed.txt')
  assert.ok(renamed, '重命名文件应出现在详情中')
  assert.ok(renamed.status.startsWith('R'))
  assert.equal(renamed.origPath, 'file-b.txt')
  assert.equal(typeof renamed.additions, 'number')
  assert.equal(typeof renamed.deletions, 'number')
  const edited = dMix.files.find(file => file.path === 'file-a.txt')
  assert.equal(edited.status, 'M')
  assert.equal(edited.additions, 1)
  assert.equal(edited.deletions, 0)
  const binary = dMix.files.find(file => file.path === 'file.bin')
  assert.equal(binary.status, 'A')
  assert.equal(binary.binary, true)
  await notOk(service.commitDetail({ dir: repo, commitSha: 'f'.repeat(40) }))

  console.log('[9] refs')
  const refs = data(await service.refs(repo))
  assert.deepEqual(refs.localBranches.map(branch => branch.name).sort(), ['agentdeck/task-1', 'main', 'topic'])
  assert.equal(refs.localBranches.filter(branch => branch.current).length, 1)
  const mainRef = refs.localBranches.find(branch => branch.name === 'main')
  assert.equal(mainRef.current, true)
  assert.ok(mainRef.upstream && mainRef.upstream.endsWith('origin/main'))
  // 前置段落在 main 上追加了提交，ahead/behind 与 raw git 实时值交叉验证
  const [mainAhead, mainBehind] = git(repo, 'rev-list', '--left-right', '--count', 'main...origin/main').split('\t').map(Number)
  assert.equal(mainRef.ahead, mainAhead)
  assert.equal(mainRef.behind, mainBehind)
  const taskRef = refs.localBranches.find(branch => branch.name === 'agentdeck/task-1')
  assert.equal(taskRef.isIntegration, true)
  assert.equal(taskRef.current, false)
  const topicRef = refs.localBranches.find(branch => branch.name === 'topic')
  assert.equal(topicRef.isIntegration, false)
  assert.ok(!topicRef.upstream)
  assert.deepEqual(refs.remoteBranches.map(branch => `${branch.remote}/${branch.shortName}`).sort(),
    ['origin/agentdeck/task-1', 'origin/main', 'origin/topic'])
  for (const branch of refs.remoteBranches) {
    assert.equal(branch.sha, rev(repo, `refs/remotes/${branch.remote}/${branch.shortName}`))
  }
  assert.equal(refs.remoteBranches.some(branch => branch.name.endsWith('/HEAD')), false)
  assert.deepEqual(refs.stashes, [])
  assert.equal(refs.tags.length, 2)
  const v10 = refs.tags.find(tag => tag.name === 'v1.0')
  assert.equal(v10.sha, c2, '轻量 tag sha 应指向提交')
  assert.equal(v10.shortSha, c2.slice(0, 7))
  // for-each-ref %(contents:subject) 对轻量 tag 会回退为指向提交的主题，两种实现均可；
  // 但轻量 tag 绝不得携带附注 tag 的标注消息
  const c2Subject = git(repo, 'log', '-1', '--format=%s', c2)
  assert.ok(!v10.message || v10.message === c2Subject, '轻量 tag 消息若存在，只能是其指向提交的主题')
  const v11 = refs.tags.find(tag => tag.name === 'v1.1')
  assert.ok([rev(repo, 'v1.1'), rev(repo, 'v1.1^')].includes(v11.sha), '附注 tag sha 允许指向 tag 对象或其剥离提交')
  assert.equal(v11.shortSha.length, 7)
  assert.ok(v11.message && v11.message.includes('release notes'))
  assert.ok(v11.date)

  console.log('[10] branchOp：create / checkout / rename / delete')
  code(await service.branchOp({ dir: repo, op: 'create', name: 'stale-guard', expectedHeadSha: '0'.repeat(40) }), 'stale-ref')
  const created = data(await service.branchOp({ dir: repo, op: 'create', name: 'feature-x', checkout: true }))
  assert.equal(created.op, 'create')
  assert.equal(created.branch, 'feature-x')
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature-x')
  write(repo, 'file-a.txt', 'a1\na2\nmixed line\nfeature line\n')
  git(repo, 'add', '-A')
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'feature work'], { encoding: 'utf8', env: commitEnv() })
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))
  data(await service.branchOp({ dir: repo, op: 'create', name: 'from-c2', startPoint: c2 }))
  assert.equal(rev(repo, 'from-c2'), c2)
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
  await notOk(service.branchOp({ dir: repo, op: 'create', name: 'from-c2' }))
  await notOk(service.branchOp({ dir: repo, op: 'create', name: 'bad..name' }))
  await notOk(service.branchOp({ dir: repo, op: 'create', name: '' }))
  data(await service.branchOp({ dir: repo, op: 'create', name: 'rn-old' }))
  const rnSha = rev(repo, 'rn-old')
  const renamedBranch = data(await service.branchOp({ dir: repo, op: 'rename', name: 'rn-old', newName: 'rn-new' }))
  assert.equal(renamedBranch.op, 'rename')
  assert.equal(renamedBranch.branch, 'rn-new')
  assert.equal(tryGit(repo, 'rev-parse', '--verify', '--quiet', 'rn-old'), false)
  assert.equal(rev(repo, 'rn-new'), rnSha)
  await notOk(service.branchOp({ dir: repo, op: 'rename', name: 'rn-new', newName: 'main' }))
  await notOk(service.branchOp({ dir: repo, op: 'checkout', name: 'ghost-branch' }))
  data(await service.branchOp({ dir: repo, op: 'delete', name: 'topic' }))
  // 注：不断言「无 createLocal 时 checkout 远端分支必须失败」——git checkout 的 DWIM 会自动建本地分支，
  // 该行为依赖实现走 switch --no-guess 还是 checkout；ghost-branch 的失败已覆盖「无远端无本地必失败」
  const recreated = data(await service.branchOp({ dir: repo, op: 'checkout', name: 'origin/topic', createLocal: 'topic' }))
  assert.equal(rev(repo, '@{upstream}'), t2)
  assert.equal(recreated.branch, 'topic')
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'topic')
  assert.equal(rev(repo, 'topic'), t2)
  assert.equal(rev(repo, 'refs/remotes/origin/topic'), t2)
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))

  console.log('[11] branchOp：merge（ff / no-ff / 冲突保留）与 rebase（快进 / 冲突保留）')
  data(await service.branchOp({ dir: repo, op: 'create', name: 'ff-branch', checkout: true }))
  write(repo, 'ff.txt', 'ff\n')
  addCommit(repo, 'ff commit')
  const ffSha = rev(repo, 'HEAD')
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))
  const ff = data(await service.branchOp({ dir: repo, op: 'merge', name: 'ff-branch', expectedSourceSha: ffSha }))
  assert.equal(ff.op, 'merge')
  assert.ok(ff.summary)
  assert.equal(rev(repo, 'main'), ffSha, '默认 merge 应快进')
  data(await service.branchOp({ dir: repo, op: 'create', name: 'nf-branch', checkout: true }))
  write(repo, 'nf.txt', 'nf\n')
  addCommit(repo, 'nf commit')
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))
  data(await service.branchOp({ dir: repo, op: 'merge', name: 'nf-branch', expectedSourceSha: rev(repo, 'nf-branch'), noFf: true }))
  assert.equal(git(repo, 'rev-list', '--parents', '-1', 'HEAD').split(' ').length, 3, 'no-ff merge 应产生双亲提交')
  const cfBase = rev(repo, 'main')
  data(await service.branchOp({ dir: repo, op: 'create', name: 'cf-a', checkout: true }))
  write(repo, 'file-c.txt', 'AAA\n')
  addCommit(repo, 'cf a')
  const cfASha = rev(repo, 'HEAD')
  data(await service.branchOp({ dir: repo, op: 'create', name: 'cf-b', startPoint: cfBase, checkout: true }))
  write(repo, 'file-c.txt', 'BBB\n')
  addCommit(repo, 'cf b')
  const cfBSha = rev(repo, 'HEAD')
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'cf-a' }))
  const cfConflict = await notOk(service.branchOp({ dir: repo, op: 'merge', name: 'cf-b', expectedSourceSha: cfBSha }))
  assert.equal(cfConflict.code, 'conflict')
  assert.deepEqual(cfConflict.conflictFiles, ['file-c.txt'])
  assert.equal(cfConflict.conflictKind, 'merge')
  assert.equal(rev(repo, 'MERGE_HEAD'), cfBSha, '合并冲突现场必须保留（MERGE_HEAD 在）')
  const cfStatus = data(await service.status(repo))
  assert.equal(cfStatus.conflictKind, 'merge')
  assert.deepEqual(cfStatus.conflictFiles, ['file-c.txt'])
  data(await service.conflictAbort({ dir: repo, kind: 'merge' }))
  assert.equal(rev(repo, 'cf-a'), cfASha, 'abort 后分支应回到合并前')
  assert.equal(tryGit(repo, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD'), false)
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))
  data(await service.branchOp({ dir: repo, op: 'create', name: 'um-branch', checkout: true }))
  write(repo, 'um.txt', 'um\n')
  addCommit(repo, 'um commit')
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))
  await notOk(service.branchOp({ dir: repo, op: 'delete', name: 'um-branch' }), '未合并分支禁止默认删除')
  data(await service.branchOp({ dir: repo, op: 'delete', name: 'um-branch', force: true }))
  assert.equal(tryGit(repo, 'rev-parse', '--verify', '--quiet', 'um-branch'), false)
  await notOk(service.branchOp({ dir: repo, op: 'delete', name: 'main' }), '禁止删除当前分支')
  data(await service.branchOp({ dir: repo, op: 'create', name: 'rb-1', checkout: true }))
  write(repo, 'rb.txt', 'r1\n')
  addCommit(repo, 'rb commit')
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))
  write(repo, 'rbm.txt', 'main\n')
  addCommit(repo, 'rb main commit')
  const rbmSha = rev(repo, 'HEAD')
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'rb-1' }))
  const rebase = data(await service.branchOp({ dir: repo, op: 'rebase', name: 'main' }))
  assert.equal(rebase.op, 'rebase')
  assert.ok(rebase.summary)
  assert.equal(rev(repo, 'rb-1~1'), rbmSha, 'rebase 后父提交应落在 main 最新')
  assert.equal(git(repo, 'log', '-1', '--format=%s', 'rb-1'), 'rb commit')
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))
  write(repo, 'file-d.txt', 'orig\n')
  addCommit(repo, 'fd base')
  data(await service.branchOp({ dir: repo, op: 'create', name: 'rb-2', checkout: true }))
  write(repo, 'file-d.txt', 'branch\n')
  addCommit(repo, 'fd branch')
  const rb2Sha = rev(repo, 'HEAD')
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))
  write(repo, 'file-d.txt', 'main\n')
  addCommit(repo, 'fd main')
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'rb-2' }))
  const rebaseConflict = await notOk(service.branchOp({ dir: repo, op: 'rebase', name: 'main' }))
  assert.equal(rebaseConflict.code, 'conflict')
  assert.deepEqual(rebaseConflict.conflictFiles, ['file-d.txt'])
  assert.equal(rebaseConflict.conflictKind, 'rebase')
  assert.ok(
    fs.existsSync(path.join(repo, '.git', 'rebase-merge')) || fs.existsSync(path.join(repo, '.git', 'rebase-apply'))
      || tryGit(repo, 'rev-parse', '--verify', '--quiet', 'REBASE_HEAD'), 'rebase 冲突现场必须保留')
  assert.equal(data(await service.status(repo)).conflictKind, 'rebase')
  data(await service.conflictAbort({ dir: repo, kind: 'rebase' }))
  assert.equal(rev(repo, 'rb-2'), rb2Sha, 'rebase abort 后分支应回到原位')
  assert.equal(read(repo, 'file-d.txt'), 'branch\n')
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))

  console.log('[12] tagOp：轻量 / 附注 / 目标 / 删除')
  code(await service.tagOp({ dir: repo, op: 'create', name: 'stale-tag', expectedHeadSha: '0'.repeat(40) }), 'stale-ref')
  const headBeforeTag = rev(repo, 'HEAD')
  const lightTag = data(await service.tagOp({ dir: repo, op: 'create', name: 'v2.0-light' }))
  assert.equal(lightTag.op, 'create')
  assert.equal(lightTag.name, 'v2.0-light')
  assert.equal(rev(repo, 'v2.0-light'), headBeforeTag)
  data(await service.tagOp({ dir: repo, op: 'create', name: 'v2.1-notes', message: 'notes for v2.1' }))
  assert.equal(git(repo, 'cat-file', '-t', 'v2.1-notes'), 'tag')
  assert.ok(git(repo, 'tag', '-l', '--format=%(contents)', 'v2.1-notes').includes('notes for v2.1'))
  data(await service.tagOp({ dir: repo, op: 'create', name: 'old-marker', target: c3 }))
  assert.equal(rev(repo, 'old-marker'), c3)
  await notOk(service.tagOp({ dir: repo, op: 'create', name: 'v2.0-light' }))
  await notOk(service.tagOp({ dir: repo, op: 'create', name: 'bad tag' }))
  await notOk(service.tagOp({ dir: repo, op: 'delete', name: 'ghost-tag' }))
  const tagDelete = data(await service.tagOp({ dir: repo, op: 'delete', name: 'v2.0-light' }))
  assert.equal(tagDelete.op, 'delete')
  assert.equal(tryGit(repo, 'rev-parse', '--verify', '--quiet', 'v2.0-light'), false)

  console.log('[13] stashOp：save / -u / show-diff / apply / pop / drop')
  write(repo, 'untracked-stash.txt', 'untracked payload\n')
  code(await service.stashOp({ dir: repo, op: 'save', message: 'stale', expectedHeadSha: '0'.repeat(40) }), 'stale-ref')
  assert.deepEqual(data(await service.refs(repo)).stashes, [])
  write(repo, 'file-a.txt', 'a1\na2\nmixed line\nstash me one\n')
  const save1 = data(await service.stashOp({ dir: repo, op: 'save', message: 'wip tracked only' }))
  assert.ok(save1.ref && save1.ref.includes('stash@{0}'))
  const stashes1 = data(await service.refs(repo)).stashes
  assert.equal(stashes1.length, 1)
  assert.equal(stashes1[0].index, 0)
  assert.ok(stashes1[0].message.includes('wip tracked only'))
  assert.equal(stashes1[0].branch, 'main')
  assert.ok(/^[0-9a-f]{40}$/.test(stashes1[0].sha))
  assert.ok(fs.existsSync(path.join(repo, 'untracked-stash.txt')), '不带 -u 的 save 不得收走未跟踪文件')
  const shown = data(await service.stashOp({ dir: repo, op: 'show-diff', ref: stashes1[0].ref }))
  assert.ok(shown.diff && shown.diff.diff.includes('+stash me one'))
  assert.ok(shown.diff.additions >= 1)
  for (const op of ['apply', 'pop', 'drop']) {
    code(await service.stashOp({ dir: repo, op, ref: stashes1[0].ref }), 'bad-request')
  }
  data(await service.stashOp({ dir: repo, op: 'apply', ref: stashes1[0].ref, expectedSha: stashes1[0].sha }))
  assert.ok(read(repo, 'file-a.txt').includes('stash me one'), 'apply 应恢复暂存改动')
  assert.equal(data(await service.refs(repo)).stashes.length, 1, 'apply 不得弹出 stash')
  const save2 = data(await service.stashOp({ dir: repo, op: 'save', message: 'wip with untracked', includeUntracked: true }))
  assert.ok(save2.ref)
  assert.equal(fs.existsSync(path.join(repo, 'untracked-stash.txt')), false, '-u 必须收走未跟踪文件')
  assert.equal(data(await service.refs(repo)).stashes.length, 2)
  const newestStash = data(await service.refs(repo)).stashes[0].sha
  for (const op of ['drop', 'pop', 'apply']) {
    code(await service.stashOp({ dir: repo, op, ref: 'stash@{0}', expectedSha: stashes1[0].sha }), 'stale-ref')
    assert.equal(data(await service.refs(repo)).stashes[0].sha, newestStash)
  }
  const oldShown = data(await service.stashOp({ dir: repo, op: 'show-diff', ref: 'stash@{0}', expectedSha: stashes1[0].sha }))
  assert.ok(oldShown.diff.diff.includes('+stash me one'))
  const popped = data(await service.stashOp({ dir: repo, op: 'pop', ref: 'stash@{0}', expectedSha: newestStash }))
  assert.ok(popped.summary)
  assert.equal(fs.existsSync(path.join(repo, 'untracked-stash.txt')), true, 'pop 应还原未跟踪文件')
  assert.equal(data(await service.refs(repo)).stashes.length, 1)
  data(await service.discard({ dir: repo, files: ['file-a.txt'] }))
  const { stashOp, runGitStream } = load(outfile)
  const driftedPop = await stashOp({ git: async (args, options) => {
    const result = await runGitStream(repo, args, options)
    if (args[0] === 'stash' && args[1] === 'apply' && result.ok) {
      assert.equal(args[2], stashes1[0].sha)
      git(repo, 'stash', 'store', '-m', 'concurrent push', newestStash)
    }
    return result
  } }, { dir: repo, op: 'pop', ref: 'stash@{0}', expectedSha: stashes1[0].sha })
  data(driftedPop)
  assert.deepEqual(data(await service.refs(repo)).stashes.map(item => item.sha), [newestStash])
  const remainingStash = data(await service.refs(repo)).stashes[0]
  const dropped = data(await service.stashOp({ dir: repo, op: 'drop', ref: remainingStash.ref, expectedSha: remainingStash.sha }))
  assert.equal(dropped.op, 'drop')
  assert.deepEqual(data(await service.refs(repo)).stashes, [])
  data(await service.discard({ dir: repo, files: ['file-a.txt'] }))
  write(repo, 'file-a.txt', 'a1\na2\nmixed line\nstash conflict line\n')
  data(await service.stashOp({ dir: repo, op: 'save', message: 'conflict stash' }))
  const conflictStashSha = data(await service.refs(repo)).stashes[0].sha
  write(repo, 'file-a.txt', 'dirty local\n')
  const dirtyApply = await notOk(service.stashOp({ dir: repo, op: 'apply', ref: 'stash@{0}', expectedSha: conflictStashSha }))
  assert.ok(dirtyApply.error, '脏工作区冲突 apply 必须 fail-closed')
  assert.equal(data(await service.refs(repo)).stashes.length, 1, '失败的 apply 不得破坏 stash')
  assert.equal(read(repo, 'file-a.txt'), 'dirty local\n', '失败的 apply 不得部分落地')
  data(await service.stashOp({ dir: repo, op: 'drop', ref: 'stash@{0}', expectedSha: conflictStashSha }))
  data(await service.discard({ dir: repo, files: ['file-a.txt'] }))
  data(await service.discard({ dir: repo, files: ['untracked-stash.txt'], includeUntracked: true }))
  await notOk(service.stashOp({ dir: repo, op: 'drop', ref: 'stash@{9}', expectedSha: 'a'.repeat(40) }))

  console.log('[14] commitOp：checkout / cherry-pick（含冲突）/ revert / reset')
  const detached = data(await service.commitOp({ dir: repo, op: 'checkout', commitSha: c2 }))
  assert.equal(detached.headSha, c2)
  assert.equal(rev(repo, 'HEAD'), c2)
  assert.equal(tryGit(repo, 'symbolic-ref', '-q', 'HEAD'), false, 'checkout commit 应进入 detached HEAD')
  const detachedStatus = data(await service.status(repo))
  assert.equal(detachedStatus.detached, true)
  assert.equal(detachedStatus.branch, '')
  await notOk(service.commitOp({ dir: repo, op: 'checkout', commitSha: 'f'.repeat(40) }))
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))
  assert.equal(data(await service.status(repo)).detached, false)
  data(await service.branchOp({ dir: repo, op: 'create', name: 'cp-src', checkout: true }))
  write(repo, 'cp.txt', 'src line\n')
  addCommit(repo, 'add cp source')
  const cpSha = rev(repo, 'HEAD')
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))
  const picked = data(await service.commitOp({ dir: repo, op: 'cherry-pick', commitSha: cpSha }))
  assert.ok(picked.summary)
  assert.notEqual(rev(repo, 'HEAD'), cpSha)
  assert.equal(git(repo, 'log', '-1', '--format=%s'), 'add cp source')
  assert.equal(read(repo, 'cp.txt'), 'src line\n')
  assert.equal(picked.headSha, rev(repo, 'HEAD'))
  const cpBase = rev(repo, 'HEAD')
  data(await service.branchOp({ dir: repo, op: 'create', name: 'cp-x', checkout: true }))
  write(repo, 'both.txt', 'from x\n')
  addCommit(repo, 'add both x')
  const cpXSha = rev(repo, 'HEAD')
  data(await service.branchOp({ dir: repo, op: 'create', name: 'cp-y', startPoint: cpBase, checkout: true }))
  write(repo, 'both.txt', 'from y\n')
  addCommit(repo, 'add both y')
  const cpYSha = rev(repo, 'HEAD')
  const pickConflict = await notOk(service.commitOp({ dir: repo, op: 'cherry-pick', commitSha: cpXSha }))
  assert.equal(pickConflict.code, 'conflict')
  assert.deepEqual(pickConflict.conflictFiles, ['both.txt'])
  assert.equal(pickConflict.conflictKind, 'cherry-pick')
  assert.equal(tryGit(repo, 'rev-parse', '--verify', '--quiet', 'CHERRY_PICK_HEAD'), true, 'cherry-pick 冲突现场必须保留')
  assert.equal(data(await service.status(repo)).conflictKind, 'cherry-pick')
  data(await service.conflictAbort({ dir: repo, kind: 'cherry-pick' }))
  assert.equal(rev(repo, 'HEAD'), cpYSha)
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))
  write(repo, 'revert-me.txt', 'gone soon\n')
  addCommit(repo, 'add revert me')
  const rvSha = rev(repo, 'HEAD')
  const reverted = data(await service.commitOp({ dir: repo, op: 'revert', commitSha: rvSha }))
  assert.ok(reverted.summary)
  assert.equal(fs.existsSync(path.join(repo, 'revert-me.txt')), false, 'revert 应移除该提交新增的文件')
  assert.ok(git(repo, 'log', '-1', '--format=%s').startsWith('Revert "'))
  assert.ok(git(repo, 'log', '-1', '--format=%s').includes('add revert me'))
  assert.equal(reverted.headSha, rev(repo, 'HEAD'))
  data(await service.branchOp({ dir: repo, op: 'create', name: 'reset-lab', checkout: true }))
  write(repo, 'r.txt', 'v0\n')
  addCommit(repo, 'r0')
  const r0 = rev(repo, 'HEAD')
  write(repo, 'r.txt', 'v1\n')
  addCommit(repo, 'r1')
  const r1 = rev(repo, 'HEAD')
  write(repo, 'r.txt', 'v2\n')
  write(repo, 'n.txt', 'new file\n')
  addCommit(repo, 'r2')
  const r2 = rev(repo, 'HEAD')
  code(await service.commitOp({ dir: repo, op: 'reset', commitSha: r1, resetMode: 'hard', expectedHeadSha: '0'.repeat(40) }), 'stale-ref')
  const softReset = data(await service.commitOp({ dir: repo, op: 'reset', commitSha: r1, resetMode: 'soft', expectedHeadSha: r2 }))
  assert.ok(softReset.summary)
  assert.equal(rev(repo, 'HEAD'), r1)
  assert.equal(rev(repo, 'reset-lab'), r1)
  assert.deepEqual(data(await service.status(repo)).staged.map(entry => entry.path).sort(), ['n.txt', 'r.txt'], 'soft reset 应保留改动在暂存区')
  const mixedReset = data(await service.commitOp({ dir: repo, op: 'reset', commitSha: r1, resetMode: 'mixed', expectedHeadSha: r1 }))
  assert.ok(mixedReset.summary)
  const mixedStatus = data(await service.status(repo))
  assert.equal(mixedStatus.staged.length, 0, 'mixed reset 应清空暂存区')
  assert.ok(mixedStatus.unstaged.some(entry => entry.path === 'r.txt'))
  assert.ok(mixedStatus.untracked.some(entry => entry.path === 'n.txt'))
  const hardReset = data(await service.commitOp({ dir: repo, op: 'reset', commitSha: r1, resetMode: 'hard', expectedHeadSha: r1 }))
  assert.ok(hardReset.summary)
  assert.equal(read(repo, 'r.txt'), 'v1\n')
  assert.equal(rev(repo, 'HEAD'), r1)
  assert.equal(fs.existsSync(path.join(repo, 'n.txt')), true, 'hard reset 不得删除未跟踪文件')
  data(await service.discard({ dir: repo, files: ['n.txt'], includeUntracked: true }))
  assert.equal(fs.existsSync(path.join(repo, 'n.txt')), false)
  data(await service.branchOp({ dir: repo, op: 'checkout', name: 'main' }))
  await notOk(service.commitOp({ dir: repo, op: 'reset', commitSha: r0, resetMode: 'bogus' }))

  console.log('[15] ignoreFile')
  write(repo, 'secret.log', 's\n')
  write(repo, 'build/out.txt', 'x\n')
  const ignore1 = data(await service.ignoreFile({ dir: repo, patterns: ['*.log', 'build/'] }))
  assert.deepEqual([...ignore1.added].sort(), ['*.log', 'build/'])
  assert.deepEqual(ignore1.skipped, [])
  const gitignore = read(repo, '.gitignore')
  assert.ok(gitignore.includes('*.log'))
  assert.ok(gitignore.includes('build/'))
  assert.equal(tryGit(repo, 'check-ignore', '-q', 'secret.log'), true)
  const ignoredStatus = data(await service.status(repo))
  assert.ok(!ignoredStatus.untracked.some(entry => entry.path === 'secret.log' || entry.path === 'build/out.txt'))
  assert.ok(ignoredStatus.untracked.some(entry => entry.path === '.gitignore'))
  const ignore2 = data(await service.ignoreFile({ dir: repo, patterns: ['*.log', 'build/'] }))
  assert.deepEqual(ignore2.added, [])
  assert.deepEqual([...ignore2.skipped].sort(), ['*.log', 'build/'])
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\r\ncache')
  const ignore3 = data(await service.ignoreFile({ dir: repo, patterns: ['*.log'] }))
  assert.deepEqual(ignore3.added, ['*.log'])
  assert.deepEqual(ignore3.skipped, [])
  assert.equal(read(repo, '.gitignore'), 'node_modules\r\ncache\r\n*.log\r\n')
  const beforeBytes = fs.readFileSync(path.join(repo, '.gitignore'))
  code(await service.ignoreFile({ dir: repo, patterns: [] }), 'bad-request')
  assert.deepEqual(fs.readFileSync(path.join(repo, '.gitignore')), beforeBytes, '空 patterns 必须是 no-op')
  data(await service.discard({ dir: repo, files: ['.gitignore'], includeUntracked: true }))
  data(await service.discard({ dir: repo, files: ['secret.log', 'build/'], includeUntracked: true }))
  assert.equal(fs.existsSync(path.join(repo, 'secret.log')), false)

  console.log('[16] revealFile')
  const reveal = data(await service.revealFile({ dir: repo, file: 'file-a.txt' }))
  assert.equal(reveal.path, path.join(repo, 'file-a.txt'))
  assert.deepEqual(revealed, [reveal.path], '必须经 showItemInFolder 打开解析后的绝对路径，且失败的 reveal 不得误调')
  await notOk(service.revealFile({ dir: repo, file: '../outside.txt' }))
  await notOk(service.revealFile({ dir: repo, file: 'ghost.txt' }))
  code(await service.revealFile({ dir: outside, file: 'x' }), 'dir-not-allowed')

  console.log('[17] 合并回退、stash 冲突及大提交截断')
  git(repo, 'switch', '-q', '-c', 'extra-tests', mergeSha)
  code(await service.commitOp({ dir: repo, op: 'revert', commitSha: mergeSha }), 'bad-request')
  code(await service.commitOp({ dir: repo, op: 'revert', commitSha: mergeSha, mainline: 3 }), 'bad-request')
  data(await service.commitOp({ dir: repo, op: 'revert', commitSha: mergeSha, mainline: 1 }))
  assert.equal(rev(repo, 'HEAD^{tree}'), rev(repo, `${c4}^{tree}`))
  code(await service.stashOp({ dir: repo, op: 'save' }), 'bad-request')
  write(repo, 'file-b.txt', 'stash side\n')
  data(await service.stashOp({ dir: repo, op: 'save' }))
  const popConflictSha = data(await service.refs(repo)).stashes[0].sha
  write(repo, 'file-b.txt', 'branch side\n')
  addCommit(repo, 'branch side')
  const conflict = await service.stashOp({ dir: repo, op: 'pop', ref: 'stash@{0}', expectedSha: popConflictSha })
  code(conflict, 'conflict')
  assert.deepEqual(conflict.conflictFiles, ['file-b.txt'])
  assert.equal(data(await service.refs(repo)).stashes.length, 1)
  git(repo, 'reset', '--hard', '-q', 'HEAD')
  git(repo, 'stash', 'drop', '-q')
  const blob = rev(repo, 'HEAD:file-b.txt')
  const records = Array.from({ length: 1001 }, (_, i) => `100644 ${blob}\tbulk-${i}\n`)
  execFileSync('git', ['-C', repo, 'update-index', '--index-info'], { input: records.join('') })
  git(repo, 'commit', '-qm', 'large commit')
  const large = data(await service.commitDetail({ dir: repo, commitSha: rev(repo, 'HEAD') }))
  assert.equal(large.files.length, 1000)
  assert.equal(large.truncatedFiles, true)
  // 远端分支支持 merge / rebase
  git(repo, 'switch', '-q', '-c', 'remote-merge-test', 'main')
  code(await service.branchOp({ dir: repo, op: 'merge', name: 'origin/agentdeck/task-1', refKind: 'remote', expectedSourceSha: i1 }), 'bad-request')
  const remoteTarget = data(await service.refs(repo)).remoteBranches.find(branch => branch.name === 'origin/main')?.name
  assert.ok(remoteTarget, '应存在远端分支供 merge/rebase 验证')
  data(await service.branchOp({ dir: repo, op: 'merge', name: remoteTarget, refKind: 'remote', expectedSourceSha: rev(repo, `refs/remotes/${remoteTarget}`) }))
  data(await service.branchOp({ dir: repo, op: 'rebase', name: remoteTarget }))
  git(repo, 'switch', '-q', 'main')
  git(repo, 'branch', '-q', '-D', 'remote-merge-test')
  console.log('[18] 终态一致性')
  const finalRefs = data(await service.refs(repo))
  const rawBranches = git(repo, 'for-each-ref', 'refs/heads', '--format=%(refname:short)').split('\n').map(name => name.trim()).filter(Boolean)
  sameSet(finalRefs.localBranches.map(branch => branch.name), rawBranches, '最终本地分支应与 git for-each-ref 一致')
  const rawRemotes = git(repo, 'for-each-ref', 'refs/remotes', '--format=%(refname:short)').split('\n')
    .map(name => name.trim()).filter(name => name && !name.endsWith('/HEAD'))
  sameSet(finalRefs.remoteBranches.map(branch => branch.name), rawRemotes, '最终远端分支应与 git for-each-ref 一致')
  const finalStatus = data(await service.status(repo))
  assert.equal(finalStatus.branch, 'main')
  assert.equal(finalStatus.detached, false)
  assert.equal(finalStatus.staged.length, 0)
  assert.equal(finalStatus.unstaged.length, 0)
  assert.equal(finalStatus.untracked.length, 0)
  assert.ok(events.length > 0, '写操作应触发 onChanged 事件')
  console.log('[19] SHA 快照、命名空间与合并主线回归')
  git(repo, 'switch', '-q', '-c', 'mainline-pick', c4)
  code(await service.commitOp({ dir: repo, op: 'cherry-pick', commitSha: mergeSha }), 'bad-request')
  data(await service.commitOp({ dir: repo, op: 'cherry-pick', commitSha: mergeSha, mainline: 1 }))
  assert.equal(rev(repo, 'HEAD^{tree}'), rev(repo, `${mergeSha}^{tree}`))
  git(repo, 'switch', '-q', 'main')
  git(repo, 'branch', '-D', 'mainline-pick')
  git(repo, 'branch', 'origin/topic', c3)
  git(repo, 'update-ref', 'refs/remotes/origin/topic', c4)
  git(repo, 'switch', '-q', '-c', 'namespace-test', c3)
  data(await service.branchOp({ dir: repo, op: 'merge', name: 'origin/topic', refKind: 'remote', expectedSourceSha: c4 }))
  assert.equal(rev(repo, 'HEAD'), c4)
  git(repo, 'switch', '-q', 'main')
  git(repo, 'branch', '-D', 'namespace-test', 'origin/topic')
  git(repo, 'update-ref', '-d', 'refs/remotes/origin/topic')
  const otherWorktree = path.join(temp, 'detached-worktree')
  git(repo, 'worktree', 'add', '--detach', otherWorktree, 'HEAD')
  write(otherWorktree, 'detached-only.txt', 'detached\n')
  addCommit(otherWorktree, 'detached only')
  const detachedSha = rev(otherWorktree, 'HEAD')
  write(repo, 'file-a.txt', 'stash snapshot isolation\n')
  data(await service.stashOp({ dir: repo, op: 'save', message: 'snapshot isolation' }))
  const stashSha = data(await service.refs(repo)).stashes[0].sha
  const firstPage = data(await service.log({ dir: repo, scope: 'all', limit: 2 }))
  assert.ok(firstPage.snapshotTips?.length)
  const allBefore = data(await service.log({ dir: repo, scope: 'all', limit: 500, snapshotTips: firstPage.snapshotTips }))
  assert.ok(!hashesOf(allBefore.commits).includes(stashSha))
  assert.ok(!hashesOf(allBefore.commits).includes(detachedSha))
  git(repo, 'branch', 'snapshot-advance', detachedSha)
  const secondPage = data(await service.log({ dir: repo, scope: 'all', limit: 2, skip: firstPage.nextSkip, snapshotTips: firstPage.snapshotTips }))
  const baselinePage = data(await service.log({ dir: repo, scope: 'all', limit: 4, snapshotTips: firstPage.snapshotTips }))
  assert.deepEqual(hashesOf([...firstPage.commits, ...secondPage.commits]), hashesOf(baselinePage.commits))
  assert.ok(!hashesOf(baselinePage.commits).includes(detachedSha))
  git(repo, 'branch', '-D', 'snapshot-advance')
  git(repo, 'worktree', 'remove', otherWorktree)
  data(await service.stashOp({ dir: repo, op: 'drop', ref: 'stash@{0}', expectedSha: stashSha }))
  const ignorePath = path.join(repo, '.gitignore')
  fs.writeFileSync(ignorePath, 'existing\n')
  const originalOpen = fs.promises.open
  let reads = 0
  let alwaysChange = false
  try {
    fs.promises.open = async (...args) => {
      const handle = await originalOpen(...args)
      if (args[0] !== ignorePath) return handle
      const originalRead = handle.read.bind(handle)
      const originalWrite = handle.writeFile.bind(handle)
      handle.read = async (...params) => {
        const result = await originalRead(...params)
        reads++
        if (alwaysChange || reads === 1) fs.appendFileSync(ignorePath, `external-${reads}\n`)
        return result
      }
      handle.writeFile = async (...params) => {
        fs.appendFileSync(ignorePath, 'last-moment\n')
        return originalWrite(...params)
      }
      return handle
    }
    const concurrent = data(await service.ignoreFile({ dir: repo, patterns: ['external-1', 'internal-rule'] }))
    assert.deepEqual(concurrent, { added: ['internal-rule'], skipped: ['external-1'] })
    assert.equal(reads, 2)
    assert.equal(fs.readFileSync(ignorePath, 'utf8'), 'existing\nexternal-1\nlast-moment\ninternal-rule\n')
    alwaysChange = true
    code(await service.ignoreFile({ dir: repo, patterns: ['rejected-rule'] }), 'stale-ref')
    assert.equal(reads, 4)
    assert.ok(fs.readFileSync(ignorePath, 'utf8').endsWith('internal-rule\nexternal-3\nexternal-4\n'))
  } finally { fs.promises.open = originalOpen }
  fs.writeFileSync(ignorePath, 'existing\n')
  fs.linkSync(ignorePath, path.join(temp, 'ignore-hardlink'))
  code(await service.ignoreFile({ dir: repo, patterns: ['blocked'] }), 'bad-request')
  assert.equal(fs.readFileSync(ignorePath, 'utf8'), 'existing\n')
  fs.unlinkSync(path.join(temp, 'ignore-hardlink'))
  fs.writeFileSync(ignorePath, Buffer.alloc(1024 * 1024 + 1, 97))
  code(await service.ignoreFile({ dir: repo, patterns: ['blocked'] }), 'bad-request')
  fs.unlinkSync(ignorePath)
  const sameHead = rev(repo, 'HEAD')
  git(repo, 'branch', 'same-head', sameHead)
  git(repo, 'switch', '-q', 'same-head')
  code(await service.commitOp({ dir: repo, op: 'reset', resetMode: 'soft', commitSha: sameHead, expectedBranch: 'main' }), 'stale-ref')
  const tipList = git(linear, 'rev-list', '--max-count=501', 'HEAD').split(/\r?\n/)
  execFileSync('git', ['-C', linear, 'update-ref', '--stdin'], {
    input: tipList.map((sha, index) => `create refs/heads/tip-${index} ${sha}\n`).join('')
  })
  const overflow = data(await service.log({ dir: linear, scope: 'all', limit: 2 }))
  assert.equal(overflow.snapshotTips?.length, 500)
  assert.ok(overflow.snapshotTips.includes(tipList[0]))
  assert.deepEqual(hashesOf(overflow.commits), tipList.slice(0, 2))
  const overflowPage2 = data(await service.log({ dir: linear, scope: 'all', limit: 2, skip: overflow.nextSkip, snapshotTips: overflow.snapshotTips }))
  assert.deepEqual(hashesOf(overflowPage2.commits), tipList.slice(2, 4))

  console.log('[20] 指定文件贮藏、历史恢复与安全打开')
  initRepo(fileOpsRepo)
  write(fileOpsRepo, 'literal [a].txt', 'historical\n')
  write(fileOpsRepo, 'literal a.txt', 'neighbor\n')
  write(fileOpsRepo, 'untouched.txt', 'other\n')
  write(fileOpsRepo, 'index-only.txt', 'original\n')
  write(fileOpsRepo, 'unchanged.txt', 'unchanged\n')
  write(fileOpsRepo, 'deleted/nested.txt', 'deleted history\n')
  write(fileOpsRepo, 'guarded/file.txt', 'guarded history\n')
  addCommit(fileOpsRepo, 'file operations history')
  const historicalSha = rev(fileOpsRepo, 'HEAD')
  write(fileOpsRepo, 'literal [a].txt', 'current\n')
  write(fileOpsRepo, 'newer-only.txt', 'newer\n')
  addCommit(fileOpsRepo, 'file operations current')
  const linkBlob = execFileSync('git', ['-C', fileOpsRepo, 'hash-object', '-w', '--stdin'], { input: 'untouched.txt', encoding: 'utf8' }).trim()
  git(fileOpsRepo, 'update-index', '--add', '--cacheinfo', `120000,${linkBlob},historical-link`)
  execFileSync('git', ['-C', fileOpsRepo, 'commit', '-q', '-m', 'historical link'], { env: commitEnv() })
  const fileOpsHead = rev(fileOpsRepo, 'HEAD')
  write(fileOpsRepo, 'literal [a].txt', 'selected dirty\n')
  write(fileOpsRepo, 'literal a.txt', 'neighbor dirty\n')
  write(fileOpsRepo, 'untouched.txt', 'other dirty\n')
  write(fileOpsRepo, 'index-only.txt', 'index dirty\n')
  git(fileOpsRepo, 'add', '--', 'index-only.txt')
  write(fileOpsRepo, 'index-only.txt', 'worktree dirty\n')
  write(fileOpsRepo, 'untracked [a].txt', 'selected untracked\n')
  write(fileOpsRepo, 'untracked a.txt', 'other untracked\n')
  for (const file of ['unchanged.txt', 'missing.txt', 'untracked [a].txt']) {
    const result = await service.stashOp({ dir: fileOpsRepo, op: 'save', files: [file] })
    code(result, 'bad-request')
    assert.equal(result.error, '没有可保存的更改')
  }
  assert.equal(read(fileOpsRepo, 'untouched.txt'), 'other dirty\n')
  assert.deepEqual(data(await service.refs(fileOpsRepo)).stashes, [])
  for (const file of ['../escape.txt', '.git/HEAD', '.agentdeck-worktrees/file.txt', ...(process.platform === 'win32' ? ['CON.txt'] : [])]) {
    code(await service.stashOp({ dir: fileOpsRepo, op: 'save', files: [file] }), 'bad-request')
    code(await service.commitOp({ dir: fileOpsRepo, op: 'checkout-file', commitSha: historicalSha, file }), 'bad-request')
  }
  data(await service.stashOp({ dir: fileOpsRepo, op: 'save', message: 'selected only', files: ['literal [a].txt'] }))
  assert.equal(git(fileOpsRepo, 'stash', 'show', '--name-only'), 'literal [a].txt')
  assert.equal(read(fileOpsRepo, 'literal [a].txt'), 'current\n')
  assert.equal(read(fileOpsRepo, 'literal a.txt'), 'neighbor dirty\n')
  assert.equal(read(fileOpsRepo, 'untouched.txt'), 'other dirty\n')
  assert.equal(git(fileOpsRepo, 'show', ':index-only.txt'), 'index dirty')
  assert.equal(read(fileOpsRepo, 'index-only.txt'), 'worktree dirty\n')
  let selectedStash = data(await service.refs(fileOpsRepo)).stashes[0]
  data(await service.stashOp({ dir: fileOpsRepo, op: 'pop', ref: selectedStash.ref, expectedSha: selectedStash.sha }))
  assert.equal(read(fileOpsRepo, 'literal [a].txt'), 'selected dirty\n')
  assert.equal(read(fileOpsRepo, 'literal a.txt'), 'neighbor dirty\n')
  assert.equal(git(fileOpsRepo, 'show', ':index-only.txt'), 'index dirty')
  assert.equal(read(fileOpsRepo, 'index-only.txt'), 'worktree dirty\n')
  data(await service.stashOp({ dir: fileOpsRepo, op: 'save', includeUntracked: true, files: ['untracked [a].txt'] }))
  assert.equal(fs.existsSync(path.join(fileOpsRepo, 'untracked [a].txt')), false)
  assert.equal(read(fileOpsRepo, 'untracked a.txt'), 'other untracked\n')
  selectedStash = data(await service.refs(fileOpsRepo)).stashes[0]
  data(await service.stashOp({ dir: fileOpsRepo, op: 'pop', ref: selectedStash.ref, expectedSha: selectedStash.sha }))
  assert.equal(read(fileOpsRepo, 'untracked [a].txt'), 'selected untracked\n')
  fs.unlinkSync(path.join(fileOpsRepo, 'deleted/nested.txt'))
  fs.rmdirSync(path.join(fileOpsRepo, 'deleted'))
  data(await service.stashOp({ dir: fileOpsRepo, op: 'save', files: ['deleted/nested.txt'] }))
  assert.equal(read(fileOpsRepo, 'deleted/nested.txt'), 'deleted history\n')
  selectedStash = data(await service.refs(fileOpsRepo)).stashes[0]
  data(await service.stashOp({ dir: fileOpsRepo, op: 'pop', ref: selectedStash.ref, expectedSha: selectedStash.sha }))
  assert.equal(fs.existsSync(path.join(fileOpsRepo, 'deleted/nested.txt')), false)
  git(fileOpsRepo, 'add', '--', 'deleted/nested.txt')
  data(await service.stashOp({ dir: fileOpsRepo, op: 'save', files: ['deleted/nested.txt'] }))
  assert.equal(git(fileOpsRepo, 'stash', 'show', '--name-only'), 'deleted/nested.txt')
  assert.equal(read(fileOpsRepo, 'deleted/nested.txt'), 'deleted history\n')
  assert.equal(git(fileOpsRepo, 'diff', '--cached', '--name-only'), 'index-only.txt')
  selectedStash = data(await service.refs(fileOpsRepo)).stashes[0]
  data(await service.stashOp({ dir: fileOpsRepo, op: 'pop', ref: selectedStash.ref, expectedSha: selectedStash.sha }))
  assert.equal(fs.existsSync(path.join(fileOpsRepo, 'deleted/nested.txt')), false)
  if (fs.existsSync(path.join(fileOpsRepo, 'deleted'))) fs.rmdirSync(path.join(fileOpsRepo, 'deleted'))
  const restored = data(await service.commitOp({ dir: fileOpsRepo, op: 'checkout-file', commitSha: historicalSha, file: 'literal [a].txt' }))
  assert.equal(restored.summary, `已恢复文件至提交 ${historicalSha.slice(0, 7)}`)
  assert.equal(restored.headSha, fileOpsHead)
  assert.equal(read(fileOpsRepo, 'literal [a].txt'), 'historical\n')
  assert.equal(read(fileOpsRepo, 'literal a.txt'), 'neighbor dirty\n')
  assert.equal(read(fileOpsRepo, 'untouched.txt'), 'other dirty\n')
  data(await service.commitOp({ dir: fileOpsRepo, op: 'checkout-file', commitSha: historicalSha, file: 'deleted/nested.txt' }))
  assert.equal(read(fileOpsRepo, 'deleted/nested.txt'), 'deleted history\n')
  code(await service.commitOp({ dir: fileOpsRepo, op: 'checkout-file', commitSha: historicalSha, file: 'newer-only.txt' }), 'not-found')
  code(await service.commitOp({ dir: fileOpsRepo, op: 'checkout-file', commitSha: historicalSha, file: 'guarded' }), 'bad-request')
  code(await service.commitOp({ dir: fileOpsRepo, op: 'checkout-file', commitSha: fileOpsHead, file: 'historical-link' }), 'bad-request')

  const externalDir = path.join(temp, 'file-ops-external')
  fs.mkdirSync(externalDir)
  write(externalDir, 'file.txt', 'external\n')
  const guarded = path.join(fileOpsRepo, 'guarded')
  const guardedSaved = path.join(fileOpsRepo, 'guarded-saved')
  fs.renameSync(guarded, guardedSaved)
  fs.symlinkSync(guardedSaved, guarded, process.platform === 'win32' ? 'junction' : 'dir')
  code(await service.stashOp({ dir: fileOpsRepo, op: 'save', files: ['guarded/file.txt'] }), 'bad-request')
  code(await service.commitOp({ dir: fileOpsRepo, op: 'checkout-file', commitSha: historicalSha, file: 'guarded/file.txt' }), 'bad-request')
  if (process.platform === 'win32') fs.rmdirSync(guarded)
  else fs.unlinkSync(guarded)
  fs.symlinkSync(externalDir, guarded, process.platform === 'win32' ? 'junction' : 'dir')
  code(await service.stashOp({ dir: fileOpsRepo, op: 'save', files: ['guarded/file.txt'] }), 'bad-request')
  code(await service.commitOp({ dir: fileOpsRepo, op: 'checkout-file', commitSha: historicalSha, file: 'guarded/file.txt' }), 'bad-request')
  code(await service.revealFile({ dir: fileOpsRepo, file: 'guarded/file.txt', open: true }), 'bad-request')
  assert.equal(read(externalDir, 'file.txt'), 'external\n')
  if (process.platform === 'win32') fs.rmdirSync(guarded)
  else fs.unlinkSync(guarded)
  fs.renameSync(guardedSaved, guarded)
  const guardedFile = path.join(guarded, 'file.txt')
  const guardedFileSaved = path.join(guarded, 'file-saved.txt')
  fs.renameSync(guardedFile, guardedFileSaved)
  fs.symlinkSync(externalDir, guardedFile, process.platform === 'win32' ? 'junction' : 'dir')
  code(await service.stashOp({ dir: fileOpsRepo, op: 'save', files: ['guarded/file.txt'] }), 'bad-request')
  code(await service.commitOp({ dir: fileOpsRepo, op: 'checkout-file', commitSha: historicalSha, file: 'guarded/file.txt' }), 'bad-request')
  if (process.platform === 'win32') fs.rmdirSync(guardedFile)
  else fs.unlinkSync(guardedFile)
  fs.renameSync(guardedFileSaved, guardedFile)

  const { revealFile } = load(outfile)
  const openedFile = path.join(fileOpsRepo, 'unchanged.txt')
  code(await revealFile({ dir: fileOpsRepo }, { dir: fileOpsRepo, file: 'unchanged.txt', open: true }, () => {}), 'unsupported')
  assert.equal(data(await service.revealFile({ dir: fileOpsRepo, file: 'unchanged.txt', open: true })).path, openedFile)
  assert.deepEqual(opened, [openedFile])
  code(await service.revealFile({ dir: fileOpsRepo, file: 'guarded', open: true }), 'bad-request')
  for (const extension of ['exe', 'bat', 'cmd', 'com', 'msi', 'msp', 'ps1', 'psm1', 'psd1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'scr', 'hta', 'lnk', 'reg', 'pif', 'msc', 'cpl', 'jar', 'app', 'sh', 'command']) {
    for (const file of [`blocked.${extension.toUpperCase()}`, `.${extension.toUpperCase()}`]) {
      write(fileOpsRepo, file, 'blocked\n')
      const result = await service.revealFile({ dir: fileOpsRepo, file, open: true })
      code(result, 'unsupported')
      assert.equal(result.error, '出于安全限制，不支持直接运行可执行文件或脚本，请在资源管理器中定位')
    }
  }
  assert.deepEqual(opened, [openedFile])
  data(await service.revealFile({ dir: fileOpsRepo, file: 'blocked.EXE', open: false }))
  assert.equal(revealed.at(-1), path.join(fileOpsRepo, 'blocked.EXE'))
  openError = '系统无法打开文件'
  const failedOpen = await service.revealFile({ dir: fileOpsRepo, file: 'unchanged.txt', open: true })
  code(failedOpen, 'git-failed')
  assert.equal(failedOpen.error, openError)

  console.log('[21] 阶段 3：compareRefs（两点/三点/重命名/无共同祖先）、--follow 文件演进与轻量 blame')
  // 21.1 纯函数 parseGitBlamePorcelain（SHA 缓存复用 + 全 0 未提交行）
  const sampleSha1 = '1'.repeat(40)
  const sampleZero = '0'.repeat(40)
  const samplePorcelain = [
    `${sampleSha1} 1 1 2`,
    'author Alice',
    'author-mail <alice@example.invalid>',
    'author-time 1765700000',
    'author-tz +0800',
    'summary first commit',
    'filename src/old.ts',
    '\tconst a = 1',
    `${sampleSha1} 2 2`,
    '\tconst b = 2',
    `${sampleZero} 3 3 1`,
    'author Not Committed Yet',
    'author-mail <not.committed.yet>',
    'author-time 1765700100',
    'summary Version of file',
    'filename src/new.ts',
    '\tconst c = 3'
  ].join('\n') + '\n'
  const parsedBlame = parseGitBlamePorcelain(samplePorcelain)
  assert.equal(parsedBlame.length, 3)
  assert.equal(parsedBlame[0].author, 'Alice')
  assert.equal(parsedBlame[0].authorEmail, 'alice@example.invalid')
  assert.equal(parsedBlame[0].summary, 'first commit')
  assert.equal(parsedBlame[0].filename, 'src/old.ts')
  assert.equal(parsedBlame[0].content, 'const a = 1')
  assert.equal(parsedBlame[1].author, 'Alice', '第二次出现同 SHA 必须复用缓存元数据')
  assert.equal(parsedBlame[1].summary, 'first commit')
  assert.equal(parsedBlame[1].line, 2)
  assert.equal(parsedBlame[2].uncommitted, true)
  assert.equal(parsedBlame[2].shortHash, '未提交')
  assert.equal(parsedBlame[2].content, 'const c = 3')

  // 21.2 真实仓测试 compareRefs（三点 vs 两点、重命名、二进制、无共同祖先）
  const stage3Repo = path.join(temp, 'stage3-repo')
  initRepo(stage3Repo)
  const origRecent = service
  const s3Service = new GitWorkbenchService({
    userData: temp,
    recentDirs: () => [stage3Repo],
    openPath: async () => '',
    showItemInFolder: () => {},
    trashItem: async file => fs.promises.unlink(file),
    store: { list: () => [], get: () => undefined },
    issueStore: { get: () => undefined },
    runner: {},
    ai: { agents: [], presets: [] }
  })
  try {
    write(stage3Repo, 'evolve-old.txt', 'alpha\nbeta\ngamma\n')
    write(stage3Repo, 'shared.txt', 'line-base-1\nline-base-2\nline-base-3\nline-base-4\nline-base-5\n')
    addCommit(stage3Repo, 's3 base', { author: 'Alice <alice@example.invalid>' })
    const s3Base = rev(stage3Repo, 'HEAD')

    write(stage3Repo, 'evolve-old.txt', 'alpha\nbeta-edited\ngamma\n')
    addCommit(stage3Repo, 'edit before rename', { author: 'Bob <bob@example.invalid>' })
    const s3EditOld = rev(stage3Repo, 'HEAD')

    git(stage3Repo, 'mv', 'evolve-old.txt', 'evolve-new.txt')
    addCommit(stage3Repo, 'rename evolve file', { author: 'Alice <alice@example.invalid>' })
    const s3Rename = rev(stage3Repo, 'HEAD')

    write(stage3Repo, 'evolve-new.txt', 'alpha\nbeta-edited\ngamma\ndelta\n')
    addCommit(stage3Repo, 'append after rename', { author: 'Carol <carol@example.invalid>' })
    const s3AfterRename = rev(stage3Repo, 'HEAD')

    // 建分叉分支 feature-s3（重命名 shared.txt + 加二进制）与 main 各自推进
    git(stage3Repo, 'checkout', '-qb', 'feature-s3')
    git(stage3Repo, 'mv', 'shared.txt', 'shared-moved.txt')
    write(stage3Repo, 'shared-moved.txt', 'line-base-1\nline-base-2\nline-base-3\nline-base-4\nline-base-5\nfrom-feature\n')
    write(stage3Repo, 'asset.bin', Buffer.from([0x00, 0x01, 0x02, 0xff]))
    addCommit(stage3Repo, 'feature work')
    const s3Feat = rev(stage3Repo, 'HEAD')

    git(stage3Repo, 'checkout', '-q', 'main')
    write(stage3Repo, 'main-only.txt', 'only on main\n')
    addCommit(stage3Repo, 'main advance')
    const s3Main = rev(stage3Repo, 'HEAD')

    // 三点对比（共同祖先）：不应包含 main-only.txt，应含重命名与二进制
    const cmp3 = data(await s3Service.compareRefs({ dir: stage3Repo, baseRef: 'main', targetRef: 'feature-s3', mode: 'three-dot' }))
    assert.equal(cmp3.effectiveMode, 'three-dot')
    assert.equal(cmp3.baseSha, s3Main)
    assert.equal(cmp3.targetSha, s3Feat)
    assert.equal(cmp3.mergeBaseSha, s3AfterRename)
    assert.equal(cmp3.aheadCount, 1)
    assert.equal(cmp3.behindCount, 1)
    assert.ok(!cmp3.files.some(f => f.path === 'main-only.txt'), '三点对比不得混入基准分支后续改动')
    const movedEntry = cmp3.files.find(f => f.path === 'shared-moved.txt')
    assert.ok(movedEntry && movedEntry.status === 'R' && movedEntry.origPath === 'shared.txt', '应识别重命名文件与旧路径')
    assert.ok(cmp3.files.find(f => f.path === 'asset.bin')?.binary === true, '应识别二进制文件')

    // 两点直接对比：应包含 main-only.txt（在 target 端被删除）
    const cmp2 = data(await s3Service.compareRefs({ dir: stage3Repo, baseRef: 'main', targetRef: 'feature-s3', mode: 'two-dot' }))
    assert.equal(cmp2.effectiveMode, 'two-dot')
    assert.ok(cmp2.files.some(f => f.path === 'main-only.txt' && f.status === 'D'), '两点对比应展示基准独有文件差异')
    const diff2 = data(await s3Service.diff({ dir: stage3Repo, file: 'main-only.txt', scope: 'range', baseRef: 'main', targetRef: 'feature-s3', compareMode: 'two-dot' }))
    assert.ok(diff2.diff.includes('-only on main'), 'scope=range 支持 two-dot 直接差异')

    // 无共同祖先（orphan 提交）自动降级为 two-dot 并附中文提示
    const orphanBlob = execFileSync('git', ['-C', stage3Repo, 'hash-object', '-w', '--stdin'], { input: 'orphan\n', encoding: 'utf8' }).trim()
    const orphanTree = execFileSync('git', ['-C', stage3Repo, 'mktree'], { input: `100644 blob ${orphanBlob}\torphan.txt\n`, encoding: 'utf8' }).trim()
    const orphanSha = execFileSync('git', ['-C', stage3Repo, 'commit-tree', orphanTree], { input: 'orphan commit', encoding: 'utf8' }).trim()
    const cmpOrphan = data(await s3Service.compareRefs({ dir: stage3Repo, baseRef: 'main', targetRef: orphanSha, mode: 'three-dot' }))
    assert.equal(cmpOrphan.effectiveMode, 'two-dot')
    assert.ok(cmpOrphan.note && /无共同祖先/.test(cmpOrphan.note))
    assert.ok(cmpOrphan.files.some(f => f.path === 'orphan.txt' && f.status === 'A'))
    code(await s3Service.compareRefs({ dir: stage3Repo, baseRef: 'main', targetRef: 'no-such-ref' }), 'not-found')

    // 21.3 单文件演进历史 --follow（跨重命名追踪 + 每条记录携带当时路径）
    const followLog = data(await s3Service.log({ dir: stage3Repo, scope: 'current', path: 'evolve-new.txt', follow: true }))
    assert.deepEqual(hashesOf(followLog.commits), [s3AfterRename, s3Rename, s3EditOld, s3Base], '--follow 应完整追回重命名前后的全部 4 次提交')
    assert.equal(followLog.commits[0].filePath, 'evolve-new.txt')
    assert.equal(followLog.commits[1].fileStatus, 'R')
    assert.equal(followLog.commits[1].fileOrigPath, 'evolve-old.txt')
    assert.equal(followLog.commits[1].filePath, 'evolve-new.txt')
    assert.equal(followLog.commits[2].filePath, 'evolve-old.txt')
    assert.equal(followLog.commits[3].filePath, 'evolve-old.txt')
    // 点击重命名前的历史提交，用记录的旧路径精确预览该提交 Diff
    const oldCommitDiff = data(await s3Service.diff({ dir: stage3Repo, scope: 'commit', baseRef: s3EditOld, file: followLog.commits[2].filePath }))
    assert.ok(oldCommitDiff.diff.includes('+beta-edited'))
    // 关闭 follow 时仅看改名后的 2 条
    const noFollowLog = data(await s3Service.log({ dir: stage3Repo, scope: 'current', path: 'evolve-new.txt', follow: false }))
    assert.equal(noFollowLog.commits.length, 2)

    // 21.4 轻量 blame：工作区含未提交行、历史 ref、-w 忽略空白、二进制与大文件截断、未跟踪拒单
    // 先制造一次纯空白修改提交
    write(stage3Repo, 'evolve-new.txt', '  alpha\nbeta-edited\ngamma\ndelta\n')
    addCommit(stage3Repo, 'whitespace tweak', { author: 'Spaces <spaces@example.invalid>' })
    const s3SpaceSha = rev(stage3Repo, 'HEAD')
    // 再添加一行工作区未提交修改
    write(stage3Repo, 'evolve-new.txt', '  alpha\nbeta-edited\ngamma\ndelta\nlocal-uncommitted\n')
    const blameWt = data(await s3Service.blame({ dir: stage3Repo, file: 'evolve-new.txt' }))
    assert.equal(blameWt.binary, false)
    assert.equal(blameWt.truncated, false)
    assert.equal(blameWt.lines.length, 5)
    assert.equal(blameWt.lines[0].author, 'Spaces')
    assert.equal(blameWt.lines[0].commitSha, s3SpaceSha)
    assert.equal(blameWt.lines[1].author, 'Bob')
    assert.equal(blameWt.lines[1].filename, 'evolve-old.txt')
    assert.equal(blameWt.lines[3].author, 'Carol')
    assert.equal(blameWt.lines[4].uncommitted, true)
    assert.equal(blameWt.lines[4].content, 'local-uncommitted')

    // -w 忽略空白变更：第 1 行应归属原逻辑作者 Alice（s3Base）而非 Spaces
    const blameIgnoreWs = data(await s3Service.blame({ dir: stage3Repo, file: 'evolve-new.txt', ref: s3SpaceSha, ignoreWhitespace: true }))
    assert.equal(blameIgnoreWs.ignoreWhitespace, true)
    assert.equal(blameIgnoreWs.lines[0].commitSha, s3Base)
    assert.equal(blameIgnoreWs.lines[0].author, 'Alice')

    // 二进制文件优雅降级（不 OOM / 不报错）
    const blameBin = data(await s3Service.blame({ dir: stage3Repo, file: 'asset.bin', ref: s3Feat }))
    assert.equal(blameBin.binary, true)
    assert.deepEqual(blameBin.lines, [])

    // 大文件安全截断（300 行配 maxLines: 40）
    write(stage3Repo, 'long.txt', Array.from({ length: 300 }, (_, i) => `row-${i + 1}`).join('\n') + '\n')
    addCommit(stage3Repo, 'add long file')
    const blameLong = data(await s3Service.blame({ dir: stage3Repo, file: 'long.txt', maxLines: 40 }))
    assert.equal(blameLong.truncated, true)
    assert.equal(blameLong.totalLines, 300)
    assert.equal(blameLong.lines.length, 40)
    assert.ok(blameLong.note && /截断/.test(blameLong.note))

    // 未跟踪文件优雅拒绝
    write(stage3Repo, 'untracked-blame.txt', 'hello\n')
    code(await s3Service.blame({ dir: stage3Repo, file: 'untracked-blame.txt' }), 'unsupported')
  } finally {
    s3Service.dispose()
    void origRecent
  }

  console.log('Git UI log-graph smoke passed')
} finally {
  service?.dispose()
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
