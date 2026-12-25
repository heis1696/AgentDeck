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
      stdio: 'inherit', timeout: 45000, windowsHide: true, env: { ...process.env, GIT_FIXTURE_PROFILE: profile }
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
    await click('.gw-repo-tools > :last-child button')
    await ready(`document.querySelectorAll('.gw-repo-review-btn').length === 2`)
    await capture('780-light-repositories')
    await click('.gw-repo-card[data-repo-dir="/fixture/tools"] .gw-repo-review-btn')
    await ready(`document.querySelector('.gw-repo-select').value === '/fixture/tools' && !!document.querySelector('.gw-review')`)
    console.log('Git Electron smoke passed at 1320 and 780 CSS pixels in light and dark modes')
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
  window.agentdeck = { agents: { list: async () => [] }, gitUi: {
    repos: async dirs => ok(dirs.map(repoDir => ({ repoDir, name: repoDir.split('/').pop(), branch, isRepo: true,
      ahead: 1, behind: 0, staged: 1, unstaged: 1, untracked: 0, conflicted: 0, pendingIntegrationCount: 1, activeTaskCount: 0 }))),
    status: async dir => ok({ dir, repoDir: dir, branch, branches, headSha, ownership: 'writable-main', activeTasks: [],
      upstream: 'origin/main', conflictFiles: [], ahead: 1, behind: 0, totalEntries: 2, staged: [{ path: 'index.ts', staged: 'A' }],
      unstaged: [{ path: file, unstaged: 'M', additions: 1, deletions: 1 }], untracked: [] }),
    refs: async () => ok({ localBranches: branches, remoteBranches: [{ name: 'origin/main' }], tags: [], stashes: [] }),
    integrations: async repoDir => ok({ repoDir, currentBranch: branch, currentHeadSha: headSha, mainDirty: true, items: [{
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
