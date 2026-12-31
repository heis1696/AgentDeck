const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.resolve(__dirname, '..')
const output = path.join(root, 'out', 'git-electron')
if (!process.versions.electron) {
  const source = path.join(root, 'src/renderer/src')
  const main = fs.readFileSync(path.join(source, 'main.tsx'), 'utf8')
  const styles = Array.from(main.matchAll(/^import ['"](.+?\.css)['"]/gm), match => match[0]).join('\n')
  require('esbuild').buildSync({
    stdin: { resolveDir: source, loader: 'tsx', contents: `${styles}
      import {createRoot} from 'react-dom/client'
      import {GitWorkbenchView} from './components/git/GitWorkbenchView'
      createRoot(document.getElementById('root')).render(<GitWorkbenchView recentWorkspaces={['/fixture/app','/fixture/tools']} tasks={[]} onOpenTask={() => {}} />)` },
    bundle: true, outfile: path.join(output, 'fixture.js'), jsx: 'automatic', loader: { '.woff2': 'file' },
    define: { 'process.env.NODE_ENV': '"production"' }
  })
  fs.writeFileSync(path.join(output, 'index.html'), `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="fixture.css">
    <div id="root" style="display:flex;height:100vh"></div><script>(${installBridge.toString()})()</script><script src="fixture.js"></script>`)
  const profile = fs.mkdtempSync(path.join(output, 'profile-'))
  try {
    const result = spawnSync(require('electron'), [__filename], {
      stdio: 'inherit', timeout: 120000, windowsHide: true, env: { ...process.env, GIT_FIXTURE_PROFILE: profile }
    })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } finally {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
  }
} else {
  const { app, BrowserWindow } = require('electron')
  app.setPath('userData', process.env.GIT_FIXTURE_PROFILE)
  app.disableHardwareAcceleration()
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, width: 1320, height: 810, useContentSize: true, webPreferences: { backgroundThrottling: false } })
    await win.loadFile(path.join(output, 'index.html'))
    const evaluate = script => win.webContents.executeJavaScript(script)
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
    const ready = async expression => {
      for (let attempt = 0; attempt < 80; attempt++) {
        if (await evaluate(expression)) return
        await wait(50)
      }
      throw new Error(`页面条件未满足 ${expression}`)
    }
    const click = async selector => {
      const point = await evaluate(`(() => {
        const node = document.querySelector(${JSON.stringify(selector)})
        if (!node) return false
        const rect = node.getBoundingClientRect()
        const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2)
        return node.contains(document.elementFromPoint(x, y)) && { x, y }
      })()`)
      assert.ok(point, `按钮被遮挡 ${selector}`)
      for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ ...point, type, button: 'left', clickCount: 1 })
      await wait(100)
    }
    const capture = async name => {
      await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
      win.webContents.invalidate()
      await wait(450)
      const image = await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
      assert.ok(!image.isEmpty())
      const pixel = image.crop({ x: 3, y: 3, width: 1, height: 1 }).toBitmap()
      assert.equal(pixel[0] > 128, name.includes('light'), `截图主题未更新 ${name}`)
      const select = await evaluate(`(() => {
        const rect = document.querySelector('.gw-repo-select').getBoundingClientRect()
        return { x: Math.round((rect.left + rect.width / 2) * devicePixelRatio), y: Math.round((rect.top + 5) * devicePixelRatio) }
      })()`)
      assert.equal(image.crop({ ...select, width: 1, height: 1 }).toBitmap()[0] > 128, name.includes('light'), `选择框主题未更新 ${name}`)
      fs.writeFileSync(path.join(output, `${name}.png`), image.toPNG())
    }
    await ready('!!document.querySelector(".gw-diff-table")')
    for (const width of [1320, 780]) {
      win.setContentSize(width, 810)
      await ready(`document.querySelector('.gw-shell').dataset.compact === '${width < 960}'`)
      for (const theme of ['dark', 'light']) {
        await evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
        await capture(`${width}-${theme}`)
        assert.ok(await evaluate(`document.documentElement.scrollWidth <= window.innerWidth && !!document.querySelector('.gw-sidebar') === ${width >= 960}`))
        await click('.gw-review-link')
        await ready(`!!document.querySelector('.gw-delivery-overview')`)
        await click('.gw-overview-group.is-need .gw-overview-main')
        await ready(`document.querySelector('.gw-review')?.textContent.includes('还没有完整合入')`)
        assert.ok(await evaluate(`!document.querySelector('.gw-review .gw-btn-primary').disabled`), '主工作区有改动时仍可合入')
        await capture(`${width}-${theme}-review`)
        await click('.gw-tabs > :nth-child(2) button')
        await ready(`!!document.querySelector('.gw-working:not([hidden]) .gw-file-row')`)
      }
    }
    await click('.gw-repo-tools button')
    await ready(`!!document.querySelector('.gw-sidebar')`)
    await click('.gw-task-branch')
    await ready(`!document.querySelector('.gw-sidebar') && !!document.querySelector('.gw-review')`)
    await click('.gw-utility-tools > :first-child button')
    await ready(`document.querySelectorAll('.gw-repo-review-btn').length === 2`)
    await capture('780-light-repositories')
    await click('.gw-repo-card[data-repo-dir="/fixture/tools"] .gw-repo-review-btn')
    await ready(`document.querySelector('.gw-repo-select').dataset.repoDir === '/fixture/tools' && !!document.querySelector('.gw-review')`)
    // 其余页面、菜单和弹窗：逐一截图，并检查横向溢出与顶栏行数
    const clickText = async (selector, text) => {
      const id = await evaluate(`(() => {
        document.querySelectorAll('[data-shot]').forEach(node => node.removeAttribute('data-shot'))
        const node = [...document.querySelectorAll(${JSON.stringify(selector)})].find(item => item.textContent.includes(${JSON.stringify(text)}))
        node?.setAttribute('data-shot', '1')
        return !!node
      })()`)
      assert.ok(id, `未找到 ${selector} ${text}`)
      await click('[data-shot]')
    }
    const contextMenu = async selector => {
      const point = await evaluate(`(() => { const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(rect.left + 60), y: Math.round(rect.top + 12) } })()`)
      for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ ...point, type, button: 'right', clickCount: 1 })
      await ready(`!!document.querySelector('.gw-ctx-menu')`)
    }
    const escape = async () => {
      for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Escape' })
      await ready(`!document.querySelector('.gw-ctx-menu') && !document.querySelector('.gw-repo-popover') && !document.querySelector('.overlay')`)
    }
    const load = async (scene, width, theme) => {
      win.setContentSize(width, 810)
      await win.loadFile(path.join(output, 'index.html'), { query: { scene } })
      await evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
      await ready(`!!document.querySelector('.gw-shell') && document.querySelector('.gw-shell').dataset.compact === '${width < 960}' && !!document.querySelector('.gw-tab')`)
      await wait(250)
    }
    const shot = async name => {
      await capture(name)
      const layout = await evaluate(`(() => {
        const bar = document.querySelector('.gw-topbar')
        return { overflow: document.documentElement.scrollWidth - window.innerWidth, bar: bar.scrollWidth - bar.clientWidth, height: bar.offsetHeight }
      })()`)
      assert.ok(layout.overflow <= 0 && layout.bar <= 0, `${name} 横向溢出 ${JSON.stringify(layout)}`)
      assert.ok(layout.height <= 64, `${name} 顶栏不是一行 ${JSON.stringify(layout)}`)
    }
    for (const [width, theme] of [[1320, 'dark'], [1320, 'light'], [780, 'light']]) {
      const prefix = `${width}-${theme}`
      await load('many', width, theme)
      await shot(`${prefix}-many`)
      await click('.gw-tabs > :nth-child(1) button')
      await ready(`document.querySelectorAll('.gw-commit-row').length > 5 && !!document.querySelector('.gw-commit-title')`)
      await shot(`${prefix}-log`)
      await clickText('.gw-modebar button', '对比')
      await ready(`!!document.querySelector('.gw-compare-pane .gw-file-row')`)
      await shot(`${prefix}-compare`)
      await load('conflict', width, theme)
      await ready(`!!document.querySelector('.gw-resolver-code')`)
      await shot(`${prefix}-conflict`)
    }
    for (const [width, theme] of [[1320, 'dark'], [1320, 'light'], [780, 'light']]) {
      await load('busy', width, theme)
      await click('.gw-tabs > :nth-child(1) button')
      await ready(`document.querySelectorAll('.gw-commit-row').length > 5`)
      const room = await evaluate(`(() => { const rows = [...document.querySelectorAll('.gw-commit-row')]; return { graph: Math.max(...rows.map(row => row.querySelector('svg').getBoundingClientRect().width)), message: Math.min(...rows.map(row => row.querySelector('.gw-commit-msg > .gw-clip').getBoundingClientRect().width)) } })()`)
      assert.ok(room.graph <= 140 && room.message >= 90, `分支很多时提交说明被挤压 ${JSON.stringify(room)}`)
      await shot(`${width}-${theme}-busy-log`)
      await click('.gw-review-link')
      await ready(`!!document.querySelector('.gw-delivery-overview')`)
      await shot(`${width}-${theme}-deliveries`)
      await click('.gw-overview-group.is-check .gw-overview-main')
      await ready(`!!document.querySelector('.gw-delivery-missing[open]')`)
      await shot(`${width}-${theme}-delivery-check`)
    }
    await load('many', 1320, 'dark')
    await click('.gw-repo-select')
    await ready(`!!document.querySelector('.gw-repo-popover')`)
    await shot('1320-dark-repo-picker')
    await escape()
    await click('.gw-utility-tools > :first-child button')
    await ready(`!!document.querySelector('.gw-multirepo-pane')`)
    const cardStretch = await evaluate(`(() => {
      const card = document.querySelector('.gw-repo-card')
      const head = card?.querySelector('.gw-repo-card-head')
      const sub = card?.querySelector('.gw-repo-row-sub')
      if (!card || !head || !sub) return null
      const cw = card.getBoundingClientRect().width
      return { cw, hw: head.getBoundingClientRect().width, sw: sub.getBoundingClientRect().width }
    })()`)
    assert.ok(cardStretch && cardStretch.hw >= cardStretch.cw - 48 && cardStretch.sw >= cardStretch.cw - 48, `多仓卡片内部未撑满宽度 ${JSON.stringify(cardStretch)}`)
    await shot('1320-dark-repositories')
    await click('.gw-utility-tools > :first-child button')
    await ready(`!document.querySelector('.gw-multirepo-pane')`)
    for (const [text, name] of [['同步', 'sync'], ['贮藏', 'stash']]) {
      await clickText('.gw-tool', text)
      await ready(`!!document.querySelector('.gw-ctx-menu')`)
      await shot(`1320-dark-menu-${name}`)
      await escape()
    }
    await click('.gw-branch-pill')
    await shot('1320-dark-menu-branch')
    await escape()
    await contextMenu('.gw-file-row')
    await shot('1320-dark-menu-file')
    await escape()
    await clickText('.gw-tool', '合并')
    await ready(`!!document.querySelector('.gw-input-dialog')`)
    await shot('1320-dark-dialog-merge')
    await escape()
    await clickText('.gw-tool', '凭据')
    await ready(`!!document.querySelector('.gw-vault-dialog')`)
    await shot('1320-dark-dialog-vault')
    await load('clean', 1320, 'light')
    await click('.gw-repo-select')
    await ready(`!!document.querySelector('.gw-repo-popover')`)
    await shot('1320-light-repo-picker')
    await escape()
    await click('.gw-utility-tools > :first-child button')
    await ready(`!!document.querySelector('.gw-multirepo-pane')`)
    await shot('1320-light-repositories')
    await click('.gw-utility-tools > :first-child button')
    await ready(`!document.querySelector('.gw-multirepo-pane')`)
    await click('.gw-tabs > :nth-child(1) button')
    await ready(`!!document.querySelector('.gw-commit-row')`)
    await contextMenu('.gw-commit-row:nth-of-type(4)')
    await shot('1320-light-menu-commit')
    await clickText('.gw-ctx-item', '重置当前分支')
    await ready(`!!document.querySelector('.gw-input-dialog')`)
    await shot('1320-light-dialog-reset')
    await escape()
    await click('.gw-tabs > :nth-child(2) button')
    await shot('1320-light-clean')
    console.log('Git Electron smoke passed: 1320 and 780 CSS pixels, light and dark, all pages, menus and dialogs')
    app.quit()
  }).catch(error => { console.error(error); app.exit(1) })
}

function installBridge() {
  const headSha = 'a'.repeat(40)
  const branch = 'main'
  const file = 'src/components/workbench/repositories/search.ts'
  const branches = [{ name: branch, current: true, ahead: 1, behind: 0 }, { name: 'feature/search', ahead: 0, behind: 0 }]
  const ok = data => ({ ok: true, data })
  const listen = () => () => {}
  const scene = new URLSearchParams(location.search).get('scene') || ''
  const text = value => ({ exists: true, text: value })
  const dirs = ['src/main/git-ui', 'src/renderer/src/components/git', 'scripts', 'docs/plan']
  const names = ['status', 'delivery', 'integration-review-pane', 'log-graph', 'conflict-resolver']
  const many = Array.from({ length: 40 }, (_, i) => ({ path: `${dirs[i % 4]}/${names[i % 5]}-${i + 1}.ts`, unstaged: 'MMD'[i % 3], additions: i * 3 + 1, deletions: i % 7 }))
  const sha = value => value.toString(16).padStart(40, '0')
  const subjects = ['任务交付按内容核对，支持有冲突时合入', '预置队员影子存档与整队重置', '合并 feature/search', '搜索结果按最近使用排序', '搜索框支持拼音首字母', '修复空仓库首次推送', '发布 0.54.0', '拉取前检查会被覆盖的未跟踪文件', '推送失败时提示远端有新提交', '差异区支持逐行暂存', '收紧提交图泳道宽度', '初始化仓库']
  const parents = [[1], [2], [5, 3], [4], [5], [6], [7], [8], [9], [10], [11], []]
  const authors = ['林舟', '林舟', '周宁', '周宁', '陈安', '林舟', '林舟', '周宁', '陈安', '林舟', '陈安', '林舟']
  const refsAt = { 0: [{ name: 'main', kind: 'head', isHead: true }], 1: [{ name: 'origin/main', kind: 'remote' }], 3: [{ name: 'feature/search', kind: 'branch' }], 6: [{ name: 'v0.54.0', kind: 'tag' }] }
  const commits = subjects.map((subject, i) => ({ hash: i ? sha(i) : headSha, shortHash: (i ? sha(i + 0xa1b2c0) : headSha).slice(-7), parents: parents[i].map(sha), subject,
    author: authors[i], authorEmail: 'dev@example.com', authorDate: new Date(Date.now() - i * 9e6 - 6e5).toISOString(), refs: refsAt[i] || [] }))
  // 24 条长期不合并的分支交错排列，用来检查提交图宽度
  const busyCommits = Array.from({ length: 48 }, (_, i) => ({ hash: sha(1000 + i), shortHash: sha(0xb000000 + i).slice(-7), parents: i < 24 ? [sha(1024 + i)] : [], subject: subjects[i % subjects.length],
    author: authors[i % authors.length], authorEmail: 'dev@example.com', authorDate: new Date(Date.now() - i * 9e6).toISOString(), refs: i < 24 ? [1, 2, 3].slice(0, i % 4).map(n => ({ name: `archive/20261225/branch-${i}-${n}`, kind: 'tag' })) : [] }))
  const delivered = (n, title, verdict, files, extra = {}) => ({ taskId: 'root', taskTitle: '对整个项目的美术和视效进行一次大升级', taskStatus: 'done', kind: 'integration', branch: `agentdeck/t_root_c${n}`,
    worker: { taskId: `w${n}`, title, status: 'done' }, targetBranch: branch, sourceSha: sha(500 + n), targetSha: headSha, aheadCount: 2, needsMerge: verdict === 'partial', archived: verdict === 'landed',
    changedFiles: files.map(f => ({ path: f.path, status: f.status })), delivery: { verdict, baseSha: sha(400), snapshotSha: sha(500 + n), includesUncommitted: false, files }, ...extra })
  const partialFile = (path, matchedLines, totalLines, ...missingLines) => ({ path, status: 'M', state: 'partial', matchedLines, totalLines, missingLines, merge: 'conflict' })
  const busyDeliveries = [
    delivered(2, '大D老师: 目标：为失败单先行回灌补充覆盖用例。', 'partial', [partialFile('scripts/smoke-investigate-wake.mjs', 17, 279, 'const late = await waitForWake()'), { path: 'scripts/tmp-debug.mjs', status: 'A', state: 'missing', matchedLines: 0, totalLines: 111, merge: 'clean' }]),
    delivered(5, '大D老师: 【目标】给「Git 工作台」「用量」「订阅」「设置」做精致度升级。布局不变。', 'likely-landed', [partialFile('src/renderer/src/components/SettingsView.tsx', 4, 5, '<label className="field checkbox">'), partialFile('src/renderer/src/polish/operations.css', 25, 27, '.settings-stack .field.checkbox { display: flex; align-items: center; }')]),
    delivered(9, 'ZCode-flash编程: 【目标】给「看板」和「新建 Issue」做精致度升级。', 'likely-landed', [partialFile('src/renderer/src/components/BoardView.tsx', 5, 7, '{parked && <span className="badge badge-parked">等你启动</span>}')]),
    ...[3, 7, 8, 10].map(n => delivered(n, `H基米: 【目标】给第 ${n} 个页面做精致度升级。`, 'landed', [{ path: file, status: 'M', state: 'identical' }]))
  ]
  const changed = [{ path: file, status: 'M', additions: 12, deletions: 4 }, { path: 'src/styles/search.css', status: 'M', additions: 24, deletions: 3 }, { path: 'src/index.ts', status: 'A', additions: 6, deletions: 0 }]
  window.agentdeck = { agents: { list: async () => [] }, gitUi: {
    repos: async dirs => ok(dirs.map(repoDir => ({ repoDir, name: repoDir.split('/').pop(), branch, isRepo: true,
      ahead: 1, behind: 0, staged: 1, unstaged: 1, untracked: 0, conflicted: 0, pendingIntegrationCount: 1, activeTaskCount: 0 }))),
    log: async ({ scope: range }) => ok({ commits: scene === 'busy' && range !== 'current' ? busyCommits : commits, hasMore: false, nextSkip: commits.length, headSha }),
    commitDetail: async ({ commitSha }) => ok({ ...[...commits, ...busyCommits].find(item => item.hash === commitSha), body: '逐文件比对内容，已经进入主线的改动不再提示待合入。', committer: '林舟', committerDate: new Date().toISOString(), files: changed }),
    compareRefs: async ({ baseRef, targetRef, mode }) => ok({ baseRef, targetRef, baseSha: headSha, targetSha: sha(3), mergeBaseSha: sha(5), mode, effectiveMode: mode, aheadCount: 4, behindCount: 2, totalAdditions: 42, totalDeletions: 7, files: changed }),
    blame: async ({ file }) => ok({ file, ignoreWhitespace: false, binary: false, truncated: false, totalLines: 0, lines: [] }),
    stashOp: async () => ok({ summary: '' }), branchOp: async () => ok({ summary: '' }), commitOp: async () => ok({ summary: '' }), tagOp: async () => ok({ summary: '' }), sync: async () => ok({ summary: '' }),
    credentialList: async () => ok({ encryptionAvailable: true, items: [], entries: [] }),
    revealFile: async () => ok({}), ignoreFile: async () => ok({ added: [] }), applyHunk: async () => ok({}), applyLines: async () => ok({}),
    conflictVersions: async dirAndFile => ok({ file: dirAndFile.file, oursLabel: 'main', theirsLabel: 'feature/search', base: text('const limit = 20\n'),
      ours: text('export function search(query: string) {\n  const limit = 40\n  const needle = query.trim()\n  return repositories.slice(0, limit)\n}\n'), theirs: text('export function search(query: string) {\n  const limit = 100\n  return repositories.slice(0, limit)\n}\n') }),
    status: async dir => ok({ ...(scene === 'conflict' ? { conflictKind: 'merge' } : {}), dir, repoDir: dir, branch, branches, headSha, ownership: 'writable-main', activeTasks: [],
      upstream: 'origin/main', conflictFiles: scene === 'conflict' ? [file, 'src/legacy/filter.ts'] : [], ahead: 1, behind: scene === 'many' ? 3 : 0, totalEntries: 2, staged: scene === 'clean' ? [] : [{ path: 'index.ts', staged: 'A' }],
      unstaged: scene === 'clean' ? [] : scene === 'many' ? many : scene === 'conflict' ? [{ path: file, unstaged: 'U', conflicted: true, conflictCode: 'UU' }, { path: 'src/legacy/filter.ts', unstaged: 'U', conflicted: true, conflictCode: 'UD' }]
        : [{ path: file, unstaged: 'M', additions: 1, deletions: 1 }], untracked: scene === 'many' ? [{ path: 'notes/review.txt', untracked: true }] : [] }),
    refs: async () => ok({ localBranches: branches, remoteBranches: [{ name: 'origin/main' }], tags: scene ? [{ name: 'v0.54.0', sha: sha(6), shortSha: '0000006' }] : [], stashes: scene ? [{ ref: 'stash@{0}', index: 0, sha: sha(99), message: '调整筛选交互' }] : [] }),
    integrations: async repoDir => ok({ repoDir, currentBranch: branch, currentHeadSha: headSha, mainDirty: true, items: scene === 'busy' ? busyDeliveries : [{
      taskId: 'search', taskTitle: '改进仓库搜索与历史筛选', issueIdentifier: 'AD-42', taskStatus: 'done', kind: 'integration',
      branch: 'agentdeck/task-search', targetBranch: branch, sourceSha: 'b'.repeat(40), targetSha: headSha, mergeBaseSha: 'c'.repeat(40),
      preflight: 'conflict', aheadCount: 2, needsMerge: true, changedFiles: [{ path: file, status: 'M' }],
      delivery: { verdict: 'partial', baseSha: 'c'.repeat(40), snapshotSha: 'b'.repeat(40), includesUncommitted: true, files: [
        { path: file, status: 'M', state: 'partial', matchedLines: 25, totalLines: 51, merge: 'conflict', workspaceDirty: true },
        { path: 'src/styles/search.css', status: 'M', state: 'missing', matchedLines: 0, totalLines: 24, merge: 'clean' },
        { path: 'src/index.ts', status: 'A', state: 'identical' }
      ] }
    }, ...['landed', 'likely-landed'].map(verdict => ({
      taskId: verdict, taskTitle: verdict === 'landed' ? '更新提示卡片' : '首屏加载优化', taskStatus: 'done', kind: 'integration', branch: 'agentdeck/t_' + verdict,
      targetBranch: branch, sourceSha: 'd'.repeat(40), targetSha: headSha, aheadCount: 1, needsMerge: false, archived: verdict === 'landed', changedFiles: [{ path: file, status: 'M' }],
      delivery: { verdict, baseSha: 'c'.repeat(40), snapshotSha: 'd'.repeat(40), includesUncommitted: false, files: [{ path: file, status: 'M', state: verdict === 'landed' ? 'identical' : 'contained', matchedLines: 9, totalLines: 9 }] }
    }))] }),
    applyDelivery: async () => ok({ applied: [], skipped: [], conflictFiles: [], message: '' }),
    dismissIntegration: async () => ok({ updatedTaskIds: [], message: '' }),
    onChanged: listen, onOutput: listen, outputList: async () => ok([]),
    diff: async request => ok({ ...request, diff: '@@ -1,2 +1,2 @@\n-const limit = 20\n+const limit = 40\n return limit\n', additions: 1, deletions: 1 })
  } }
}
