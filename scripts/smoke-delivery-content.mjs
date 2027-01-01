// 交付详情阅读 smoke：readDeliveryContent 五视图（diff/base/source/workspace/merged）、
// 批量同路径逐贡献输出、中文/emoji/代理对分页不截断、offset/limit 边界、二进制标志与大小、
// 新增/删除/空文件的完整统一补丁、阻断无建议明确拒绝、git 失败与临时目录清理、补丁可被 git apply --check。
// 真实 git 子进程 + esbuild 直连打包 src/main/git-ui/delivery-content.ts；做法同 smoke-git-op-log.mjs。
// 所有临时目录（含 os.tmpdir 重定向）都建在名字含空格的目录里；隔离 HOME/GIT_CONFIG。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-delivery-content-')))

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

  // 含空格的根目录：os.tmpdir 重定向进去，readDeliveryContent 的 mkdtemp 也落在里面
  const spacedRoot = path.join(temp, 'dir with space')
  fs.mkdirSync(spacedRoot, { recursive: true })
  process.env.TEMP = spacedRoot
  process.env.TMP = spacedRoot
  process.env.TMPDIR = spacedRoot

  const outfile = path.join(temp, 'delivery-content.cjs')
  await build({
    stdin: { contents: `export * from './src/main/git-ui/delivery-content'`, resolveDir: root },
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

  const { readDeliveryContent, pageText, DELIVERY_PAGE_DEFAULT_LIMIT } = createRequire(import.meta.url)(outfile)

  const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd()

  // ---- 内存 BatchFile 构造（readDeliveryContent 不读磁盘，纯对象即可） ----
  const NO_FILE = {}
  const disk = (text) => ({ bytes: Buffer.from(text, 'utf8'), mode: 0o644 })
  const raw = (buf) => ({ bytes: buf, mode: 0o644 })
  const contrib = (seq, branch, target, base, source) => ({ seq, branch, path: target, base, source })
  const planOf = (original, next, extra = {}) => ({
    file: { path: P, status: 'M', state: 'missing' },
    original, next, ...extra
  })
  const batch = (info, plan, contributions) => ({ info, plan, contributions })

  const P = 'docs/中文 目录/文件.txt'
  const BR = 'agentdeck/t_demo'
  const modifyBatch = (baseText, sourceText, extraInfo = {}) => batch(
    { path: P, seqs: [7], status: 'modify', action: 'merge', ...extraInfo },
    planOf(disk(baseText), disk(sourceText)),
    [contrib(7, BR, P, disk(baseText), disk(sourceText))]
  )

  const isHigh = (unit) => unit >= 0xd800 && unit <= 0xdbff
  const isLow = (unit) => unit >= 0xdc00 && unit <= 0xdfff
  const tmpRoot = fs.realpathSync(os.tmpdir())
  const residue = () => fs.readdirSync(tmpRoot).filter(name => name.startsWith('agentdeck-delivery-'))
  const beforeResidue = new Set(residue())

  const ALLOWED_KEYS = new Set(['seq', 'branch', 'path', 'view', 'text', 'absent', 'binary', 'size', 'nextOffset'])
  const shape = (entry, label) => {
    for (const key of Object.keys(entry)) assert.ok(ALLOWED_KEYS.has(key), `${label} 多余字段：${key}`)
    assert.equal(typeof entry.seq, 'number', `${label} seq`)
    assert.equal(typeof entry.branch, 'string', `${label} branch`)
    assert.equal(entry.path, P, `${label} path`)
    if (entry.text !== undefined) {
      assert.equal(typeof entry.text, 'string', `${label} text`)
      assert.ok(!entry.text.includes(tmpRoot), `${label} 不得泄漏物理路径`)
      assert.ok(!entry.text.includes('agentdeck-delivery-'), `${label} 不得泄漏临时目录名`)
    }
    return entry
  }

  // =========================================================================
  // (1) base / source 视图：字节文本、CRLF 原样、新增/删除的 absent、空文件非 absent
  // =========================================================================
  {
    const b = modifyBatch('中文第一行\r\n第二行\r\n', '中文第一行\r\n第二行改\r\n')
    const baseView = (await readDeliveryContent([b], 'base', 0, 4000)).map(e => shape(e, 'base'))
    assert.equal(baseView.length, 1)
    assert.deepEqual({ seq: baseView[0].seq, branch: baseView[0].branch, view: baseView[0].view },
      { seq: 7, branch: BR, view: 'base' })
    assert.equal(baseView[0].text, '中文第一行\r\n第二行\r\n', 'CRLF 必须逐字节保留')
    assert.equal(baseView[0].nextOffset, undefined)
    assert.equal(baseView[0].absent, undefined)

    const sourceView = (await readDeliveryContent([b], 'source', 0, 4000))[0]
    assert.equal(sourceView.text, '中文第一行\r\n第二行改\r\n')

    // 新增：base 缺失 → base 视图 absent；删除：source 缺失 → source 视图 absent
    const addBatch = batch({ path: P, seqs: [3], status: 'add', action: 'direct' },
      planOf(NO_FILE, disk('新文件内容')), [contrib(3, BR, P, NO_FILE, disk('新文件内容'))])
    const addBase = (await readDeliveryContent([addBatch], 'base', 0, 100))[0]
    assert.equal(addBase.absent, true, '新增文件 base 视图应 absent')
    assert.equal(addBase.text, undefined)
    assert.equal((await readDeliveryContent([addBatch], 'source', 0, 100))[0].text, '新文件内容')

    const delBatch = batch({ path: P, seqs: [4], status: 'delete', action: 'merge' },
      planOf(disk('待删除'), NO_FILE), [contrib(4, BR, P, disk('待删除'), NO_FILE)])
    assert.equal((await readDeliveryContent([delBatch], 'base', 0, 100))[0].text, '待删除')
    assert.equal((await readDeliveryContent([delBatch], 'source', 0, 100))[0].absent, true)

    // 空文件是存在且为空，不是 absent
    const emptyBatch = batch({ path: P, seqs: [5], status: 'add', action: 'direct' },
      planOf(NO_FILE, raw(Buffer.alloc(0))), [contrib(5, BR, P, NO_FILE, raw(Buffer.alloc(0)))])
    const emptySource = (await readDeliveryContent([emptyBatch], 'source', 0, 100))[0]
    assert.equal(emptySource.text, '', '空文件应渲染为空字符串')
    assert.equal(emptySource.absent, undefined)
    assert.equal(emptySource.nextOffset, undefined)
  }

  // =========================================================================
  // (2) diff 视图：完整统一补丁、头部改写为真实仓相对路径、/dev/null 与模式行、无临时路径泄漏
  // =========================================================================
  {
    const baseText = '中文第一行\r\n第二行\r\n'
    const sourceText = '中文第一行\r\n第二行改\r\n新增🚀行\r\n'
    const b = modifyBatch(baseText, sourceText)
    const entries = (await readDeliveryContent([b], 'diff', 0, 100_000)).map(e => shape(e, 'diff'))
    assert.equal(entries.length, 1)
    const patch = entries[0].text
    assert.ok(patch.startsWith(`diff --git a/${P} b/${P}`), `diff --git 行应为真实仓相对路径：${patch.split('\n')[0]}`)
    assert.ok(patch.includes(`--- a/${P}\t`) || patch.includes(`--- a/${P}\n`), `--- 行应为真实路径`)
    assert.ok(patch.includes(`+++ b/${P}\t`) || patch.includes(`+++ b/${P}\n`), `+++ 行应为真实路径`)
    assert.ok(!patch.includes(tmpRoot), '补丁不得携带临时目录物理路径')
    assert.ok(patch.includes('-第二行'), '补丁应含删除行')
    assert.ok(patch.includes('+第二行改'), '补丁应含新增行')
    assert.ok(patch.includes('+新增🚀行'), '补丁应含 emoji 行')
    assert.ok(patch.includes('\r'), 'CRLF 文件的补丁体应保留 CR')
    assert.ok(patch.includes('@@'), '补丁应含 hunk 头')
    assert.ok(patch.split('\n').length > 6, '应为完整补丁')

    // 新增补丁：new file mode + --- /dev/null；删除补丁：deleted file mode + +++ /dev/null
    const addBatch = batch({ path: P, seqs: [3], status: 'add', action: 'direct' },
      planOf(NO_FILE, disk('甲行\r\n乙行\r\n')), [contrib(3, BR, P, NO_FILE, disk('甲行\r\n乙行\r\n'))])
    const addPatch = (await readDeliveryContent([addBatch], 'diff', 0, 100_000))[0].text
    assert.ok(addPatch.startsWith(`diff --git a/${P} b/${P}`), addPatch.split('\n')[0])
    assert.ok(addPatch.includes('new file mode 100644'), '新增补丁应含 new file mode')
    assert.ok(addPatch.includes('--- /dev/null'), '新增补丁 --- 应为 /dev/null')
    assert.ok(addPatch.includes(`+++ b/${P}`), '新增补丁 +++ 应为真实路径')
    assert.ok(addPatch.includes('+甲行') && addPatch.includes('+乙行'), '新增补丁应含全部行')

    const delBatch = batch({ path: P, seqs: [4], status: 'delete', action: 'merge' },
      planOf(disk('甲行\r\n乙行\r\n'), NO_FILE), [contrib(4, BR, P, disk('甲行\r\n乙行\r\n'), NO_FILE)])
    const delPatch = (await readDeliveryContent([delBatch], 'diff', 0, 100_000))[0].text
    assert.ok(delPatch.includes('deleted file mode 100644'), '删除补丁应含 deleted file mode')
    assert.ok(delPatch.includes(`--- a/${P}`), '删除补丁 --- 应为真实路径')
    assert.ok(delPatch.includes('+++ /dev/null'), '删除补丁 +++ 应为 /dev/null')
    assert.ok(delPatch.includes('-甲行') && delPatch.includes('-乙行'), '删除补丁应含全部被删行')
  }

  // =========================================================================
  // (3) 批量同路径：一个文件两个贡献 → 逐贡献输出、seq/branch 归属正确、补丁互不串
  // =========================================================================
  {
    const b = batch({ path: P, seqs: [7, 9], status: 'modify', action: 'merge' },
      planOf(disk('基线\r\n'), disk('合并结果\r\n')), [
        contrib(7, 'agentdeck/t_one', P, disk('基线\r\n'), disk('队员一\r\n')),
        contrib(9, 'agentdeck/t_two', P, disk('基线\r\n'), disk('队员二\r\n'))
      ])
    const entries = (await readDeliveryContent([b], 'diff', 0, 100_000)).map(e => shape(e, 'batch'))
    assert.equal(entries.length, 2, '每个贡献独立输出一条')
    assert.deepEqual(entries.map(e => e.seq), [7, 9])
    assert.deepEqual(entries.map(e => e.branch), ['agentdeck/t_one', 'agentdeck/t_two'])
    assert.ok(entries[0].text.includes('+队员一') && !entries[0].text.includes('+队员二'))
    assert.ok(entries[1].text.includes('+队员二') && !entries[1].text.includes('+队员一'))

    // workspace / merged 是 plan 层内容，同样逐贡献输出以便归属
    const ws = (await readDeliveryContent([b], 'workspace', 0, 1000)).map(e => shape(e, 'workspace'))
    assert.equal(ws.length, 2)
    assert.ok(ws.every(e => e.text === '基线\r\n'), 'workspace 应为 plan.original')
    const mg = (await readDeliveryContent([b], 'merged', 0, 1000)).map(e => shape(e, 'merged'))
    assert.equal(mg.length, 2)
    assert.ok(mg.every(e => e.text === '合并结果\r\n'), 'merged 应为 plan.next')
    assert.deepEqual(mg.map(e => e.seq), [7, 9])
  }

  // =========================================================================
  // (4) 顺序稳定：多文件多贡献按 files → contributions 展开顺序输出
  // =========================================================================
  {
    const f1 = batch({ path: 'a.txt', seqs: [1, 2], status: 'modify', action: 'merge' },
      { file: { path: 'a.txt', status: 'M', state: 'missing' }, original: disk(''), next: disk('') }, [
        contrib(1, 'b1', 'a.txt', disk('1a'), disk('1b')),
        contrib(2, 'b2', 'a.txt', disk('1a'), disk('1c'))
      ])
    const f2 = batch({ path: 'b.txt', seqs: [3], status: 'modify', action: 'merge' },
      { file: { path: 'b.txt', status: 'M', state: 'missing' }, original: disk(''), next: disk('') }, [
        contrib(3, 'b3', 'b.txt', disk('2a'), disk('2b'))
      ])
    const entries = await readDeliveryContent([f1, f2], 'diff', 0, 5000)
    assert.deepEqual(entries.map(e => `${e.path}#${e.seq}`), ['a.txt#1', 'a.txt#2', 'b.txt#3'])
  }

  // =========================================================================
  // (5) 中文 emoji 分页：代理对不截断、nextOffset 续读可完整拼回、逐页边界不成半对
  // =========================================================================
  {
    const text = '中文段落\r\n' + '🚀'.repeat(30) + '\r\n结束段落'
    // pageText 直测：奇数页长让边界频繁落在代理对上
    let offset = 0
    const pages = []
    for (let guard = 0; guard < 500; guard++) {
      const page = pageText(text, offset, 7)
      pages.push(page)
      if (page.nextOffset === undefined) break
      assert.ok(page.nextOffset > offset, `nextOffset 必须前进：${offset} -> ${page.nextOffset}`)
      offset = page.nextOffset
    }
    assert.equal(pages.map(p => p.text).join(''), text, '分页拼回必须与原文逐字符一致')
    for (let i = 0; i < pages.length - 1; i++) {
      const current = pages[i].text
      const following = pages[i + 1].text
      assert.ok(!(isHigh(current.charCodeAt(current.length - 1)) && isLow(following.charCodeAt(0))),
        `第 ${i} 页结尾把代理对切成了两半`)
    }
    // 起点落在低半区：回退纳入整对
    const mid = pageText('甲🚀乙', 2, 5)
    assert.equal(mid.text, '🚀乙', 'offset 落在代理对中间应回退取整对')
    // limit=1 退化场景：保对完整、允许超限 1 个 code unit
    const tight = pageText('甲🚀乙', 1, 1)
    assert.equal(tight.text, '🚀', 'limit=1 时宁可超限也不截半')
    assert.equal(tight.nextOffset, 3)

    // 端到端：base 视图分页走 readDeliveryContent，拼回一致
    const b = modifyBatch(text, 'x')
    let cursor = 0
    const collected = []
    for (let guard = 0; guard < 500; guard++) {
      const entry = (await readDeliveryContent([b], 'base', cursor, 9))[0]
      collected.push(entry.text)
      if (entry.nextOffset === undefined) break
      assert.ok(entry.nextOffset > cursor, 'nextOffset 必须前进')
      cursor = entry.nextOffset
    }
    assert.equal(collected.join(''), text, '端到端分页拼回必须与原文一致')

    // diff 文本同样可分页续读
    const patchBatch = modifyBatch('一\r\n二\r\n三\r\n四\r\n五\r\n六\r\n七\r\n八\r\n九\r\n十\r\n',
      '一\r\n二改\r\n三\r\n四\r\n五\r\n六\r\n七\r\n八\r\n九\r\n十\r\n')
    const full = (await readDeliveryContent([patchBatch], 'diff', 0, 1_000_000))[0].text
    cursor = 0
    const patchPages = []
    for (let guard = 0; guard < 500; guard++) {
      const entry = (await readDeliveryContent([patchBatch], 'diff', cursor, 11))[0]
      patchPages.push(entry.text)
      if (entry.nextOffset === undefined) break
      cursor = entry.nextOffset
    }
    assert.equal(patchPages.join(''), full, 'diff 分页拼回必须与完整补丁一致')
    assert.ok(full.includes('-二') && full.includes('+二改'))
  }

  // =========================================================================
  // (6) offset/limit 边界：超出末尾、非法值兜底、默认页长
  // =========================================================================
  {
    const b = modifyBatch('短文本', 'x')
    const past = (await readDeliveryContent([b], 'base', 999, 10))[0]
    assert.equal(past.text, '', 'offset 超出末尾应得到空页')
    assert.equal(past.nextOffset, undefined)

    const long = '字'.repeat(25_000)
    const longBatch = batch({ path: P, seqs: [1], status: 'modify', action: 'merge' },
      planOf(disk(long), disk('x')), [contrib(1, BR, P, disk(long), disk('x'))])
    const clamped = (await readDeliveryContent([longBatch], 'base', 0, 0))[0]
    assert.equal(clamped.text.length, DELIVERY_PAGE_DEFAULT_LIMIT, 'limit<=0 应回落到默认页长')
    assert.equal(clamped.nextOffset, DELIVERY_PAGE_DEFAULT_LIMIT)
    const nanOffset = (await readDeliveryContent([longBatch], 'base', Number.NaN, Number.NaN))[0]
    assert.equal(nanOffset.text.length, DELIVERY_PAGE_DEFAULT_LIMIT, '非法 offset/limit 应回落默认')

    const exact = (await readDeliveryContent([b], 'base', 0, 2))[0]
    assert.equal(exact.text, '短文', 'limit 应截断到 2 个 code unit')
    assert.equal(exact.nextOffset, 2)
    const full = (await readDeliveryContent([b], 'base', 0, 3))[0]
    assert.equal(full.text, '短文本', 'limit 等于长度应一次读完')
    assert.equal(full.nextOffset, undefined)
  }

  // =========================================================================
  // (7) 二进制：标志 + 大小、无文本；base/source 逐侧判定；info.binary / plan.file.binary 旗标生效
  // =========================================================================
  {
    const binBytes = Buffer.from([0x50, 0x4b, 0x00, 0x01, 0x02])
    const b = batch({ path: P, seqs: [7], status: 'modify', action: 'merge' },
      planOf(disk('文本基线'), raw(binBytes)), [contrib(7, BR, P, disk('文本基线'), raw(binBytes))])
    const diffEntry = (await readDeliveryContent([b], 'diff', 0, 1000))[0]
    assert.equal(diffEntry.binary, true, '任一侧二进制 → diff 只给标志和大小')
    assert.equal(diffEntry.size, binBytes.length)
    assert.equal(diffEntry.text, undefined)
    const baseEntry = (await readDeliveryContent([b], 'base', 0, 1000))[0]
    assert.equal(baseEntry.text, '文本基线', 'base 侧是文本仍应出文本')
    const sourceEntry = (await readDeliveryContent([b], 'source', 0, 1000))[0]
    assert.equal(sourceEntry.binary, true)
    assert.equal(sourceEntry.size, binBytes.length)

    // 删除的二进制文件：size 取基线
    const delBin = batch({ path: P, seqs: [8], status: 'delete', action: 'merge' },
      planOf(raw(binBytes), NO_FILE), [contrib(8, BR, P, raw(binBytes), NO_FILE)])
    const delDiff = (await readDeliveryContent([delBin], 'diff', 0, 1000))[0]
    assert.equal(delDiff.binary, true)
    assert.equal(delDiff.size, binBytes.length, '删除场景 size 应取基线大小')

    // info.binary 旗标强制二进制（与上游判定一致）
    const flagged = modifyBatch('纯文本', '也是文本', { binary: true })
    const flagEntry = (await readDeliveryContent([flagged], 'diff', 0, 1000))[0]
    assert.equal(flagEntry.binary, true, 'info.binary=true 应强制二进制标志')
    assert.equal(flagEntry.text, undefined)
    const flagSource = (await readDeliveryContent([flagged], 'source', 0, 1000))[0]
    assert.equal(flagSource.binary, true)
    assert.equal(flagSource.size, Buffer.byteLength('也是文本'))
  }

  // =========================================================================
  // (8) 空文件 diff：空基线 → 全量新增 hunk；双方同字节 → 空补丁
  // =========================================================================
  {
    const fromEmpty = batch({ path: P, seqs: [7], status: 'add', action: 'direct' },
      planOf(raw(Buffer.alloc(0)), disk('新行\r\n')), [contrib(7, BR, P, raw(Buffer.alloc(0)), disk('新行\r\n'))])
    const patch = (await readDeliveryContent([fromEmpty], 'diff', 0, 10_000))[0].text
    assert.ok(patch.includes('+新行'), '空文件到内容的补丁应含全部新增行')
    assert.ok(!patch.includes('new file mode'), '空文件是修改不是新增，不应有 new file mode')
    assert.ok(patch.includes('@@ -0,0 +1 @@') || patch.includes('@@ -0,0 +1,'), `hunk 应从空开始：${patch.split('\n')[4]}`)

    const identical = modifyBatch('相同内容\r\n', '相同内容\r\n')
    const same = (await readDeliveryContent([identical], 'diff', 0, 10_000))[0]
    assert.equal(same.text, '', '同字节补丁为空')
  }

  // =========================================================================
  // (9) 阻断无建议明确拒绝：merged/workspace 拒绝渲染空删除/空内容；删除落地如实 absent
  // =========================================================================
  {
    const blocked = batch({ path: P, seqs: [7], status: 'modify', action: 'conflict' },
      planOf(disk('工作区还在'), NO_FILE, { skip: '二进制文件冲突，无法自动合并' }),
      [contrib(7, BR, P, disk('基线'), disk('队员'))])
    await assert.rejects(() => readDeliveryContent([blocked], 'merged', 0, 100),
      /没有可展示的合并建议.*二进制文件冲突/, 'skip 且 next 缺失必须拒绝')
    const ws = (await readDeliveryContent([blocked], 'workspace', 0, 100))[0]
    assert.equal(ws.text, '工作区还在', 'skip 但 original 可读时 workspace 仍应如实展示')
    const preserved = { ...blocked, plan: { ...blocked.plan, next: blocked.plan.original } }
    await assert.rejects(() => readDeliveryContent([preserved], 'merged', 0, 100),
      /没有可展示的合并建议/, '阻断时用于保留现场的原文不能冒充合并建议')
    assert.equal((await readDeliveryContent([blocked], 'diff', 0, 1000))[0].text.includes('+队员'), true,
      'diff 视图不受阻断影响')

    const unreadable = batch({ path: P, seqs: [7], status: 'modify', action: 'conflict' },
      planOf(NO_FILE, NO_FILE, { skip: '待合入工作区文件过大' }), [contrib(7, BR, P, disk('基'), disk('源'))])
    await assert.rejects(() => readDeliveryContent([unreadable], 'workspace', 0, 100),
      /工作区内容不可读.*待合入工作区文件过大/, 'skip 且 original 缺失必须拒绝')
    await assert.rejects(() => readDeliveryContent([unreadable], 'merged', 0, 100), /拒绝渲染为空删除/)

    const leaderBlocked = batch({ path: P, seqs: [7], status: 'modify', action: 'blocked', reason: '需要人工核对' },
      planOf(disk('原'), NO_FILE), [contrib(7, BR, P, disk('基'), disk('源'))])
    await assert.rejects(() => readDeliveryContent([leaderBlocked], 'merged', 0, 100),
      /拒绝渲染为空删除.*需要人工核对/, 'action=blocked 且无 next 必须拒绝')

    // 删除落地：无 skip、next 缺失是真实删除，不是阻断
    const deletion = batch({ path: P, seqs: [4], status: 'delete', action: 'merge' },
      planOf(disk('原'), NO_FILE), [contrib(4, BR, P, disk('基'), NO_FILE)])
    const mergedDelete = (await readDeliveryContent([deletion], 'merged', 0, 100))[0]
    assert.equal(mergedDelete.absent, true, '删除落地应如实 absent')

    // 冲突标记仅在文本中展示，merged 原样渲染
    const conflict = batch({ path: P, seqs: [7], status: 'modify', action: 'conflict' },
      planOf(disk('原'), disk('<<<<<<< HEAD\r\n ours\r\n=======\r\n theirs\r\n>>>>>>> other\r\n')),
      [contrib(7, BR, P, disk('基'), disk('源'))])
    const conflictMerged = (await readDeliveryContent([conflict], 'merged', 0, 1000))[0]
    assert.ok(conflictMerged.text.includes('<<<<<<< HEAD'), '冲突标记仅展示')
  }

  // =========================================================================
  // (10) git 失败：spawn 不可用 → 抛错且临时目录清理干净
  // =========================================================================
  {
    const savedPath = process.env.PATH
    const savedPathWin = process.env.Path
    delete process.env.PATH
    delete process.env.Path
    try {
      await assert.rejects(() => readDeliveryContent([modifyBatch('甲', '乙')], 'diff', 0, 1000),
        /git diff --no-index 失败/, 'git 不可用必须抛错而不是静默空补丁')
    } finally {
      if (savedPath !== undefined) process.env.PATH = savedPath
      if (savedPathWin !== undefined) process.env.Path = savedPathWin
    }
  }

  // =========================================================================
  // (11) 补丁可被 git apply --check：真实仓 + 中文/空格路径，含反向对照
  // =========================================================================
  {
    const repo = path.join(spacedRoot, 'apply-repo')
    fs.mkdirSync(repo, { recursive: true })
    g(repo, 'init', '-q', '-b', 'main')
    g(repo, 'config', 'user.name', 'T')
    g(repo, 'config', 'user.email', 't@example.invalid')
    const target = path.join(repo, ...P.split('/'))
    const apply = (patch, ok) => {
      let failed = false
      let detail = ''
      try {
        execFileSync('git', ['-C', repo, 'apply', '--check', '--whitespace=nowarn', '-'],
          { input: patch, encoding: 'utf8', stdio: 'pipe' })
      } catch (error) {
        failed = true
        detail = String(error.stderr || error)
      }
      if (ok) assert.ok(!failed, `apply --check 应通过却失败：${detail}`)
      else assert.ok(failed, 'apply --check 应失败却通过（反向对照失效）')
    }

    const baseText = '甲行\r\n乙行\r\n'
    const sourceText = '甲行\r\n乙行改\r\n新增🚀行\r\n'
    const modifyPatch = (await readDeliveryContent([modifyBatch(baseText, sourceText)], 'diff', 0, 100_000))[0].text
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, baseText)
    apply(modifyPatch, true)

    const delPatch = (await readDeliveryContent([batch({ path: P, seqs: [4], status: 'delete', action: 'merge' },
      planOf(disk(baseText), NO_FILE), [contrib(4, BR, P, disk(baseText), NO_FILE)])], 'diff', 0, 100_000))[0].text
    apply(delPatch, true)
    // 反向对照：文件不存在时删除补丁必须被 --check 拒绝，证明检查不是空转
    fs.rmSync(target, { force: true })
    apply(delPatch, false)

    const addPatch = (await readDeliveryContent([batch({ path: P, seqs: [3], status: 'add', action: 'direct' },
      planOf(NO_FILE, disk(sourceText)), [contrib(3, BR, P, NO_FILE, disk(sourceText))])], 'diff', 0, 100_000))[0].text
    apply(addPatch, true)
  }

  // =========================================================================
  // (12) 临时目录零残留：所有调用（含失败）之后不得新增 agentdeck-delivery-* 目录
  // =========================================================================
  {
    const after = residue()
    const leftover = after.filter(name => !beforeResidue.has(name))
    assert.deepEqual(leftover, [], `临时 diff 目录必须清理干净：${JSON.stringify(leftover)}`)
  }

  console.log('✅ DELIVERY CONTENT SMOKE PASSED')
  process.exit(0)
} catch (error) {
  console.error('❌ DELIVERY CONTENT SMOKE FAILED')
  console.error(error)
  process.exit(1)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
