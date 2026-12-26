// 主题截图：真实渲染层 + 示例数据，按「主题 × 深浅 × 页面」出图，供视觉改动自查与验收。
// 用法：node scripts/ui-skin-shots.mjs --pages board,agents --skins obsidian,deck --themes dark,light --width 1440 --out out/skin-shots
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback }
const pages = arg('pages', 'issues,board,detail,agents,automation,skills,subscriptions,usage,settings,workspaces').split(',')
const skins = arg('skins', 'obsidian,deck,aurora,ink,ember').split(',')
const themes = arg('themes', 'dark,light').split(',')
const width = Number(arg('width', '1440'))
const out = path.resolve(root, arg('out', 'out/skin-shots'))

// playwright-core 装在主工作区的 out/ 下（不入库）；隔离工作树里回退到主仓库那份
const mainRoot = path.dirname(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim())
const entry = [root, mainRoot].map((dir) => path.join(dir, 'out/visual-tools/node_modules/playwright-core/index.mjs')).find((file) => fs.existsSync(file))
if (!entry) throw new Error('缺少 out/visual-tools/node_modules/playwright-core，无法截图')
const { chromium } = await import(pathToFileURL(entry).href)

const port = await new Promise((resolve, reject) => {
  const probe = net.createServer()
  probe.once('error', reject)
  probe.listen(0, '127.0.0.1', () => { const { port: free } = probe.address(); probe.close(() => resolve(free)) })
})
const server = spawn(process.execPath, [path.join(root, 'scripts/smoke-ui-visual.mjs'), '--serve'], { cwd: root, env: { ...process.env, VISUAL_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] })
let browser
let failed = 0
try {
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => { if (String(chunk).includes('Sample data only')) resolve() })
    server.once('exit', (code) => reject(new Error(`预览服务提前退出（${code}）`)))
  })
  fs.mkdirSync(out, { recursive: true })
  browser = await chromium.launch({ channel: 'msedge', headless: true })
  const page = await browser.newPage({ viewport: { width, height: 900 } })
  page.on('pageerror', (error) => { failed++; console.error(`页面报错：${error.message}`) })
  await page.goto(`http://127.0.0.1:${port}`)
  await page.waitForSelector('.view-header', { state: 'attached' })
  for (const skin of skins) for (const theme of themes) for (const view of pages) {
    await page.evaluate(async ({ skin, theme, view }) => {
      await window.agentdeck.settings.set({ skin, theme })
      const { ui, mock } = window.__visual
      if (view === 'detail') { ui.setTasks(mock.store.tasks); ui.openTask('visual-0') }
      else if (view === 'workspaces') ui.openWorkspaces()
      else ui.navigate(view)
    }, { skin, theme, view })
    await page.waitForTimeout(800)
    await page.screenshot({ path: path.join(out, `${skin}-${theme}-${view}.png`) })
  }
  console.log(`已输出 ${skins.length * themes.length * pages.length} 张到 ${path.relative(root, out)}，页面报错 ${failed} 次`)
} finally {
  await browser?.close()
  server.kill()
}
if (failed) process.exit(1)
