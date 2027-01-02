// Real renderer and CSS, isolated sample data, no main-process or agent execution.
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const output = path.join(root, 'out', 'ui-visual')
const source = path.join(root, 'out', 'ui-visual-source')
await fs.mkdir(source, { recursive: true })
await fs.writeFile(path.join(source, 'index.html'), '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentDeck Preview</title></head><body><div id="root"></div><script type="module" src="../../scripts/fixtures/ui-visual-entry.ts"></script></body></html>')
await build({ configFile: false, root: source, plugins: [react()], base: '/', logLevel: 'warn', build: { outDir: output, emptyOutDir: false, chunkSizeWarningLimit: 2000 } })
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' }
const server = createServer(async (req, res) => {
  try {
    const file = path.resolve(output, '.' + (new URL(req.url, 'http://localhost').pathname === '/' ? '/index.html' : new URL(req.url, 'http://localhost').pathname))
    if (!file.startsWith(output + path.sep)) { res.writeHead(403).end(); return }
    res.setHeader('Content-Type', types[path.extname(file)] ?? 'application/octet-stream')
    res.end(await fs.readFile(file))
  } catch { res.writeHead(404).end() }
})
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(process.argv.includes('--serve') ? Number(process.env.VISUAL_PORT ?? 4173) : 0, '127.0.0.1', resolve) })
const url = `http://127.0.0.1:${server.address().port}`
console.log(`Isolated renderer preview: ${url}`)
if (process.argv.includes('--serve')) {
  console.log('Sample data only; agent execution and filesystem operations are stubbed.')
} else {
  let browser
  try {
    // playwright-core 装在主工作区的 out/ 下（不入库）；隔离工作树里回退到主仓库那份（与 ui-skin-shots.mjs 同策略）
    const mainRoot = path.dirname(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim())
    const tools = [root, mainRoot].map((dir) => path.join(dir, 'out/visual-tools/node_modules/playwright-core/index.mjs')).find(existsSync)
    if (!tools) throw new Error('缺少 out/visual-tools/node_modules/playwright-core，无法截图')
    const { chromium } = await import(pathToFileURL(tools).href)
    browser = await chromium.launch({ channel: 'msedge', headless: true })
    const shots = path.join(root, 'gui-test-screenshots', process.env.VISUAL_RUN ?? 'visual-repair')
    await fs.mkdir(shots, { recursive: true })
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce' })
    const errors = []
    page.on('pageerror', (error) => { errors.push(error.message); console.error(error.message) })
    await page.goto(url)
    await page.waitForSelector('.view-header', { state: 'attached' })
    const pages = [['issues', 'Issue'], ['board', '看板'], ['agents', 'Agent'], ['automation', '自动化'], ['skills', '扩展'], ['subscriptions', '订阅'], ['usage', '用量'], ['settings', '设置']]
    const metrics = []
    const images = []
    const checks = []
    const check = (ok, label, details) => { checks.push({ ok, label, ...(details ? { details } : {}) }); if (!ok) console.error(`FAIL: ${label}${details ? ` ${JSON.stringify(details)}` : ''}`) }
    // 任务详情 = .wb-shell（左树 + .wb-stage 主舞台 + #wb-right-drawer 右侧检视抽屉，内嵌 .side-dock.is-embedded）。
    // 断言全部基于类名/属性/几何关系，不依赖颜色、图标字符或像素。
    const checkDrawerShell = async (label) => {
      const geometry = await page.evaluate(() => {
        const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } }
        const shell = document.querySelector('.wb-shell')
        const stage = document.querySelector('.wb-stage')
        const drawer = document.querySelector('#wb-right-drawer')
        const covered = [...drawer.querySelectorAll('button, input, select, textarea')]
          .filter((el) => el.getClientRects().length && !el.disabled)
          .filter((el) => {
            const r = el.getBoundingClientRect()
            if (r.width <= 0 || r.height <= 0) return false
            const x = r.left + Math.min(10, r.width / 2)
            const y = r.top + Math.min(10, r.height / 2)
            if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) return false
            return !el.contains(document.elementFromPoint(x, y))
          })
          .map((el) => el.textContent.trim() || el.getAttribute('aria-label') || 'control')
        // >1160px 抽屉是 flex 兄弟（并排）；≤1160px 转为覆盖在舞台右缘上的悬浮层（workbench.css 媒体查询）
        return { overlay: innerWidth <= 1160, drawer: box(drawer), stage: box(stage), shell: box(shell), overflow: shell.scrollWidth - shell.clientWidth, viewportWidth: innerWidth, viewportHeight: innerHeight, covered }
      })
      if (geometry.overlay) {
        check(geometry.drawer.right >= geometry.stage.right - 1 && geometry.drawer.left >= geometry.stage.left && geometry.drawer.right <= geometry.viewportWidth + 1, `${label}: drawer overlays the stage's right edge without covering it all`, geometry)
      } else {
        check(geometry.drawer.left >= geometry.stage.right - 1, `${label}: drawer sits beside the stage instead of overlapping it`, geometry)
      }
      check(geometry.drawer.right <= geometry.viewportWidth + 1 && geometry.drawer.top >= 0 && geometry.drawer.bottom <= geometry.viewportHeight + 1, `${label}: drawer stays inside the viewport`, geometry)
      check(geometry.drawer.width >= 310 && geometry.stage.width >= 355 && geometry.overflow <= 1, `${label}: stage and drawer fit without horizontal overflow`, geometry)
      check(geometry.covered.length === 0, `${label}: drawer controls stay hit-testable`, geometry)
    }
    const checkDockRow = async (label, readingTop) => {
      const geometry = await page.locator('.dock-tab-row.is-active').evaluate((el, expected) => {
        const row = el.getBoundingClientRect()
        const strip = el.closest('.dock-tabs')
        const bounds = strip.getBoundingClientRect()
        const close = el.querySelector('.dock-tab-close').getBoundingClientRect()
        const log = document.querySelector('.wb-stage-body .log.chat')
        return { rowLeft: row.left, rowRight: row.right, stripLeft: bounds.left, stripRight: bounds.right, closeLeft: close.left, closeRight: close.right, closeWidth: close.width, overflowing: strip.scrollWidth > strip.clientWidth, readingTop: log ? log.scrollTop : expected }
      }, readingTop)
      check(geometry.overflowing, `${label}: fixture has genuine tab overflow`)
      check(geometry.rowLeft >= geometry.stripLeft - 1 && geometry.rowRight <= geometry.stripRight + 1, `${label}: entire active tab row is visible`, geometry)
      check(geometry.closeWidth > 0 && geometry.closeLeft >= geometry.stripLeft - 1 && geometry.closeRight <= geometry.stripRight + 1, `${label}: active tab close button is fully visible`, geometry)
      check(geometry.readingTop === readingTop, `${label}: reading scroll position is preserved`, geometry)
    }
    const popupFits = async (selector) => page.locator(selector).evaluate((popup) => {
      const box = popup.getBoundingClientRect()
      return box.left >= 0 && box.right <= innerWidth + 1 && box.top >= 0 && box.bottom <= innerHeight + 1
        && [...popup.querySelectorAll('button')].every((button) => { const r = button.getBoundingClientRect(); return r.left >= box.left && r.right <= box.right + 1 && button.scrollWidth <= button.clientWidth + 1 })
    })
    const openPropsDrawer = async () => {
      await page.locator('.wb-drawer-pill').filter({ hasText: '属性' }).click()
      await page.waitForSelector('.wb-drawer-props')
    }
    const closeDrawer = async () => {
      if (await page.locator('#wb-right-drawer').count()) {
        await page.locator('.wb-drawer-close').click()
        await page.waitForSelector('#wb-right-drawer', { state: 'detached' })
      }
    }
    for (const width of [1440, 980]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 560 })
      const blockedNav = await page.locator('.rail-sidebar button').evaluateAll((buttons) => buttons.filter((button) => {
        const r = button.getBoundingClientRect()
        return r.top < 0 || r.bottom > innerHeight || !button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      }).map((button) => button.getAttribute('aria-label')))
      check(!blockedNav.length, `${width}: rail controls are reachable without clipping`, blockedNav)
      if (width === 1440) {
        const readRailItem = (selector) => page.locator(selector).evaluate((button) => {
          const btn = button.getBoundingClientRect()
          const svg = button.querySelector('svg')?.getBoundingClientRect()
          const labelEl = button.querySelector('.nav-label')
          const label = labelEl?.getBoundingClientRect()
          const style = labelEl ? getComputedStyle(labelEl) : null
          return {
            position: style?.position ?? null,
            transform: style?.transform ?? null,
            opacity: style?.opacity ?? null,
            svgBottom: svg ? Math.round(svg.bottom * 10) / 10 : null,
            labelTop: label ? Math.round(label.top * 10) / 10 : null,
            gap: svg && label ? Math.round((label.top - svg.bottom) * 10) / 10 : null,
            fitsWidth: label ? label.left >= btn.left - 1 && label.right <= btn.right + 1 : false
          }
        })
        await page.locator('.rail-sidebar .nav > button[aria-label^="看板"]').hover()
        await page.waitForTimeout(160)
        const hoverRail = await readRailItem('.rail-sidebar .nav > button[aria-label^="看板"]')
        check(hoverRail.position === 'static' && hoverRail.transform === 'none' && hoverRail.gap !== null && hoverRail.gap >= 2 && hoverRail.fitsWidth, '1440: hovering inline rail item keeps label stationary below icon without overlap', hoverRail)
        await page.mouse.move(500, 500)
        await page.locator('.rail-sidebar .nav > button[aria-label="工作区"]').focus()
        await page.keyboard.press('Tab')
        await page.waitForTimeout(160)
        const focusRail = await readRailItem('.rail-sidebar .nav > button[aria-label="Git"]')
        check(focusRail.position === 'static' && focusRail.transform === 'none' && focusRail.gap !== null && focusRail.gap >= 2 && focusRail.fitsWidth, '1440: keyboard-focused inline rail item keeps label stationary below icon without overlap', focusRail)
        await page.evaluate(() => (document.activeElement)?.blur?.())
      } else {
        await page.locator('.rail-sidebar .nav > button[aria-label="Git"]').hover()
        await page.waitForTimeout(160)
        const compactTooltip = await page.locator('.rail-sidebar .nav > button[aria-label="Git"]').evaluate((button) => {
          const btn = button.getBoundingClientRect()
          const labelEl = button.querySelector('.nav-label')
          const label = labelEl.getBoundingClientRect()
          const style = getComputedStyle(labelEl)
          return { position: style.position, opacity: style.opacity, left: Math.round(label.left), btnRight: Math.round(btn.right) }
        })
        check(compactTooltip.position === 'absolute' && compactTooltip.opacity === '1' && compactTooltip.left > compactTooltip.btnRight, `${width}: compact rail hover shows floating tooltip beside button`, compactTooltip)
        await page.mouse.move(500, 500)
      }
      for (const theme of ['light', 'dark']) {
        for (const [view, title] of pages) {
          await page.evaluate(async ({ view, theme }) => { await window.agentdeck.settings.set({ theme }); window.__visual.ui.navigate(view) }, { view, theme })
          await page.locator('.view-header-title').filter({ hasText: title }).waitFor()
          await page.waitForTimeout(300)
          const info = await page.evaluate((view) => {
            const header = document.querySelector('.view-header')
            const title = header.querySelector('h1')
            const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } }
            const s = getComputedStyle(title)
            const selectors = { issues: '.workspace-card', agents: '.tm-section-head', subscriptions: '.us-danger-banner, .us-sub', usage: '.us-hero', skills: '.ext-tabs', board: '.board-toolbar', automation: '.automation-content', settings: '.settings-layout' }
            const content = document.querySelector(selectors[view])
            const preceding = view === 'issues' ? document.querySelector('.issue-open-strip') ?? header : header
            // 页头是容器查询驱动（page-header.css）：容器 ≤760px 时 padding 24→16px，标题偏移随之 52→44
            const expectedInset = document.querySelector('main').clientWidth <= 760 ? 44 : 52
            return { expectedInset, h1s: [...document.querySelectorAll('main h1')].filter((el) => el.getClientRects().length).length, font: s.fontSize, weight: s.fontWeight, leading: s.lineHeight, header: rect(header), title: rect(title), main: rect(document.querySelector('main')), contentGap: content ? rect(content).y - (rect(preceding).y + rect(preceding).h) : null, texture: getComputedStyle(document.querySelector('main > :last-child')).backgroundImage !== 'none', overflow: document.querySelector('main').scrollWidth - document.querySelector('main').clientWidth, clipped: [...header.querySelectorAll('button')].filter((el) => el.getClientRects().length && !el.disabled).filter((el) => { const r = el.getBoundingClientRect(); return r.right > innerWidth + 1 || r.left < 0 || r.bottom > innerHeight }).map((el) => el.textContent.trim()) }
          }, view)
          check(info.header.h === 72, `${width}/${theme}/${view}: 72px page header`)
          check(Math.abs(info.title.x - info.main.x - info.expectedInset) < 1, `${width}/${theme}/${view}: aligned title`)
          check(info.contentGap !== null && info.contentGap >= 0 && info.contentGap <= 40, `${width}/${theme}/${view}: content begins beneath header, no decorative spacer`)
          check(info.texture, `${width}/${theme}/${view}: background texture rendered`)
          metrics.push({ width, theme, view, ...info })
          const name = `${width}-${theme}-${view}.png`
          await page.screenshot({ path: path.join(shots, name) })
          await page.locator('.view-header').screenshot({ path: path.join(shots, `header-${name}`) })
          images.push({ width, theme, view, name })
        }
        // —— 任务详情：wb-stage 主舞台 + 右侧检视抽屉 ——
        await page.evaluate(() => { const { ui, mock } = window.__visual; ui.setTasks(mock.store.tasks); ui.openTask('visual-0') })
        await page.waitForSelector('.wb-stage .task-title-text')
        await page.locator('.wb-stage-body .bubble.user').waitFor()
        const detailCanvas = await page.evaluate(() => ({
          promptPosition: getComputedStyle(document.querySelector('.wb-stage-body .bubble.user')).position,
          stage: getComputedStyle(document.querySelector('.wb-stage')).backgroundColor,
          body: getComputedStyle(document.querySelector('.wb-stage-body')).backgroundColor
        }))
        check(detailCanvas.promptPosition !== 'sticky' && detailCanvas.promptPosition !== 'fixed', `${width}/${theme}: user bubbles stay in the scrolling flow`, detailCanvas)
        check(detailCanvas.stage === 'rgba(0, 0, 0, 0)' && detailCanvas.body === 'rgba(0, 0, 0, 0)', `${width}/${theme}: detail content exposes the shared background canvas`, detailCanvas)
        check(await page.locator('.wb-stage .title-edit').evaluate((el) => getComputedStyle(el).opacity === '1'), `${width}/${theme}: rename button visible`)
        const readingTop = await page.locator('.wb-stage-body .log.chat').evaluate((el) => el.scrollTop)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-detail.png`) })
        // 属性与元数据抽屉（原「任务信息弹层」的信息现在住在这里）
        await openPropsDrawer()
        await checkDrawerShell(`${width}/${theme}/props-drawer`)
        const promptFits = await page.locator('.wb-drawer-props .meta-info-prompt').evaluate((el) => {
          const box = el.closest('#wb-right-drawer').getBoundingClientRect()
          const r = el.getBoundingClientRect()
          return r.width > 0 && r.left >= box.left - 1 && r.right <= box.right + 1 && el.scrollWidth <= el.clientWidth + 1
        })
        check(promptFits, `${width}/${theme}: raw prompt stays inside the drawer without clipping`)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-information.png`) })
        await closeDrawer()
        // 分屏对照：dock 项展开抽屉并内嵌 SideDock
        await page.evaluate(() => window.__visual.ui.dock.open({ id: 'preview-file', kind: 'file', title: 'PageHeader.tsx', payload: { taskId: 'visual-0', file: 'src/renderer/src/ui/PageHeader.tsx', diff: '@@ -100,2 +100,2 @@\n-old heading\n+shared heading\n context', additions: 1, deletions: 1 } }))
        await page.waitForSelector('#wb-right-drawer .side-dock')
        await page.waitForTimeout(100)
        check(await page.locator('.wb-stage-body .log.chat').evaluate((el, top) => el.scrollTop === top, readingTop), `${width}/${theme}: opening the drawer keeps the reading position`)
        await checkDrawerShell(`${width}/${theme}/dock-open`)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-dock.png`) })
        const parentTop = await page.locator('.wb-stage-body .log.chat').evaluate((el) => el.scrollTop)
        await page.evaluate(() => {
          for (let i = 0; i < 8; i++) window.__visual.ui.dock.open({ id: `overflow-${i}`, kind: 'file', title: `LongFileNameForTabOverflow-${i}.tsx`, payload: { taskId: 'visual-0', file: `src/LongFileNameForTabOverflow-${i}.tsx`, content: 'export const ready = true' } })
        })
        await page.waitForTimeout(100)
        await checkDockRow(`${width}/${theme}/last-tab`, parentTop)
        await page.locator('.dock-tab[aria-selected=true]').evaluate((el) => el.focus({ preventScroll: true }))
        await page.keyboard.press('Home')
        await page.waitForTimeout(100)
        await checkDockRow(`${width}/${theme}/first-tab`, parentTop)
        await page.keyboard.press('End')
        await page.waitForTimeout(100)
        await checkDockRow(`${width}/${theme}/keyboard-last-tab`, parentTop)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-many-tabs.png`) })
        await page.locator('.wb-stage-body .log.chat').evaluate((el, top) => { el.scrollTop = top }, parentTop)
        await page.evaluate(() => { for (let i = 0; i < 8; i++) window.__visual.ui.dock.close(`overflow-${i}`, { rootId: 'visual-0' }) })
        await page.evaluate(() => window.__visual.ui.dock.close('preview-file', { rootId: 'visual-0' }))
        await closeDrawer()
        check(await page.locator('.wb-stage').evaluate((el) => {
          const rail = el.closest('.wb-shell').querySelector('.wb-inspector-rail')
          const stageRight = el.getBoundingClientRect().right
          const railRect = rail.getBoundingClientRect()
          return Math.abs(stageRight - railRect.left) < 1 && Math.abs(railRect.width - 44) < 1
        }), `${width}/${theme}: closing the drawer restores stage width flush to 44px InspectorRail`)
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await openPropsDrawer()
    await page.setViewportSize({ width: 980, height: 560 })
    await page.waitForTimeout(150)
    await checkDrawerShell('resize-while-open/980')
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.waitForTimeout(150)
    const hit = await page.locator('#wb-right-drawer').evaluate((el) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + Math.min(60, r.height / 2))) })
    check(hit, 'Right drawer is painted above content and is not clipped')
    await closeDrawer()
    await page.locator('.wb-stage .title-edit').click()
    await page.locator('.wb-stage .title-edit-input').fill('验证超长任务标题：统一页面布局、视觉层级、背景纹理以及侧边预览开启后的标题和操作可达性')
    await page.locator('.wb-stage .title-edit-input').press('Enter')
    await page.evaluate(() => window.__visual.mock.fireTaskUpdated('visual-0'))
    await page.locator('.task-title-text').filter({ hasText: '验证超长任务标题' }).waitFor()
    await page.setViewportSize({ width: 980, height: 560 })
    await page.waitForTimeout(150)
    const longTitle = await page.evaluate(() => {
      const title = document.querySelector('.wb-stage .task-title-text')
      const r = title.getBoundingClientRect()
      return { right: r.right, left: r.left, viewportWidth: innerWidth, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }
    })
    check(longTitle.right <= longTitle.viewportWidth + 1 && longTitle.left >= 0 && longTitle.overflow <= 1, 'Long task title truncates inside the stage header without horizontal overflow', longTitle)
    await page.locator('.wb-stage .title-edit').click()
    check(await page.locator('.wb-stage .title-edit-input').inputValue() === '验证超长任务标题：统一页面布局、视觉层级、背景纹理以及侧边预览开启后的标题和操作可达性', 'Renaming keeps the full long title editable')
    await page.locator('.wb-stage .title-edit-input').press('Escape')
    await page.screenshot({ path: path.join(shots, '980-dark-long-title.png') })

    await page.evaluate(() => {
      window.__restoreAgentList = window.agentdeck.agents.list
      window.agentdeck.agents.list = async () => { throw new Error('Fixture connection unavailable') }
      window.__visual.ui.navigate('agents')
    })
    await page.getByText('Agent 加载失败', { exact: true }).waitFor()
    check(await page.locator('.view-header-actions .primary').isDisabled(), 'Agent read failure disables creation')
    check(await page.locator('.view-header-count').count() === 0, 'Unknown Agent count is absent, not zero')
    await page.screenshot({ path: path.join(shots, '980-dark-agent-error.png') })
    await page.evaluate(() => { window.agentdeck.agents.list = window.__restoreAgentList })
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await page.locator('.tm-card').first().waitFor()
    check(await page.locator('.view-header-actions .primary').isEnabled(), 'Agent retry restores writable state')

    await page.evaluate(() => window.__visual.ui.openSettings('advanced'))
    const tuning = page.locator('input[type=number]').first()
    await tuning.fill('0')
    await tuning.blur()
    check(await tuning.inputValue() === '0' && await tuning.getAttribute('aria-invalid') === 'true', 'Invalid tuning draft remains visible with ARIA feedback')
    const errorColors = await tuning.evaluate((input) => {
      const message = document.getElementById(input.getAttribute('aria-describedby'))
      const probe = document.createElement('i')
      probe.style.color = 'var(--status-failed)'
      document.body.append(probe)
      const expected = getComputedStyle(probe).color
      probe.remove()
      return { text: getComputedStyle(message).color === expected, border: getComputedStyle(input).borderTopColor === expected }
    })
    check(errorColors.text, 'Field errors use the semantic error text color')
    check(errorColors.border, 'Invalid fields retain their error border under page styles')
    await page.screenshot({ path: path.join(shots, '980-dark-tuning-error.png') })
    await tuning.fill('12')
    await tuning.blur()
    check(await tuning.getAttribute('aria-invalid') === null, 'Corrected tuning clears field error')

    await page.evaluate(() => window.__visual.ui.navigate('issues'))
    await page.locator('.workspace-types button').nth(1).click()
    check(await page.locator('#goal-completion-error').isVisible(), 'Goal completion feedback is beside the field')
    await page.screenshot({ path: path.join(shots, '980-dark-goal-error.png') })

    await page.evaluate(() => window.__visual.ui.palette.open())
    await page.locator('.palette-input').waitFor()
    for (let i = 0; i < 11; i++) await page.keyboard.press('ArrowDown')
    const palette = await page.locator('.palette-item.active').evaluate((el) => {
      const row = el.getBoundingClientRect()
      const list = el.closest('.palette-list').getBoundingClientRect()
      const input = document.querySelector('.palette-input')
      return { visible: row.top >= list.top - 1 && row.bottom <= list.bottom + 1, focused: document.activeElement === input, linked: input.getAttribute('aria-activedescendant') === el.id }
    })
    check(palette.visible && palette.focused && palette.linked, 'Palette keyboard selection stays visible, focused through the input and linked by ARIA')
    await page.screenshot({ path: path.join(shots, '980-dark-palette.png') })
    await page.keyboard.press('Escape')

    await page.evaluate(() => {
      const { mock, ui } = window.__visual
      const child = mock.seedTask({ id: 'approval-worker', title: '需要权限的子任务', prompt: 'Permission fixture', status: 'running' })
      child.parentTaskId = 'visual-0'
      mock.fireTaskUpdated(child.id)
      ui.setTasks(mock.store.tasks)
      window.agentdeck.tasks.pendingPermissions = async (id) => [{
        brokerId: `broker-${id}`, requestToken: `token-${id}`, requestedAt: Date.now() - 30000, expiresAt: Date.now() + 300000,
        toolName: '读取当前工作区中的配置文件', riskLevel: 'medium', reason: '本次调用将读取指定文件。',
        options: [
          { optionId: 'once', name: '仅允许本次调用', response: { decision: 'allow' } },
          { optionId: 'always', name: '允许此会话中的后续同类调用', response: { decision: 'always', scope: 'session' }, capability: { decision: 'always', scope: 'session' } },
          { optionId: 'deny', name: '拒绝', response: { decision: 'deny' } }
        ]
      }]
      ui.navigate('board')
    })
    for (const width of [1440, 980]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 560 })
      for (const theme of ['light', 'dark']) {
        await page.evaluate(async (theme) => { await window.agentdeck.settings.set({ theme }); window.__visual.ui.navigate('board') }, theme)
        await page.locator('.board-page').waitFor()
        await page.evaluate(() => { window.__visual.ui.openTask('visual-0'); window.__visual.ui.dock.open({ id: 'task:approval-worker', kind: 'task', title: '需要权限的子任务', payload: { taskId: 'approval-worker' } }, { rootId: 'visual-0' }) })
        await page.locator('.worker-pane .permission-banner').waitFor()
        const approvals = await page.locator('.permission-banner').evaluateAll((banners) => banners.map((banner) => {
          const bounds = banner.getBoundingClientRect()
          return { width: bounds.width, buttons: [...banner.querySelectorAll('button')].map((button) => {
            const rect = button.getBoundingClientRect()
            return rect.width > 0 && rect.left >= bounds.left && rect.right <= bounds.right + 1 && button.scrollWidth <= button.clientWidth + 1
          }) }
        }))
        check(approvals.length === 2 && approvals.every((item) => item.buttons.length === 3 && item.buttons.every(Boolean)), `${width}/${theme}: root and worker approval choices fit their columns`, approvals)
        await page.locator('.worker-pane .permission-banner').scrollIntoViewIfNeeded()
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-permissions.png`) })
        await page.evaluate(() => window.__visual.ui.dock.close('task:approval-worker', { rootId: 'visual-0' }))
        await closeDrawer()
      }
    }
    await page.evaluate(() => {
      const { mock } = window.__visual
      const issueId = mock.store.tasks.find((task) => task.id === 'visual-0').issueId
      const now = Date.now()
      window.__workflowMutations = 0
      window.agentdeck.tasks.pendingPermissions = async () => []
      window.agentdeck.goals.list = async () => [{ id: 'visual-goal', issueId, text: '完成当前工作区的回归验收', status: 'blocked', runCount: 3, maxRuns: 3, totalDurationMs: 120000, maxDurationMs: 3600000, completionConditions: ['测试通过'], stopConditions: [], stopReason: 'run_budget', createdAt: now, updatedAt: now, backend: 'zcode' }]
      window.agentdeck.goals.cancel = async () => { window.__workflowMutations++; return { ok: true } }
      window.agentdeck.meetings.list = async () => [{
        id: 'visual-meeting', issueId, topic: '交付验收会议', status: 'concluded', round: 2, maxRounds: 3, maxInnerTurns: 3, maxDurationMs: 3600000,
        participants: [{ agentId: 'lead', role: 'reporter' }, { agentId: 'build', role: 'critic' }, { agentId: 'review', role: 'designer' }],
        minutes: [{ round: 2, summary: '验收方案已确认', decisions: [], objections: [], openQuestions: [], actionItems: [{ title: '核对长路径与窄窗口下的操作可达性', ownerAgentId: 'lead', acceptance: ['类型检查和构建通过', '全部必要操作均可在最小窗口中完成，长文本不能覆盖后续内容'], approval: 'pending', taskId: 'visual-1' }] }],
        noProgress: 0, noProgressCap: 2, failures: 0, pendingChairNotes: [], stopReason: 'converged', createdAt: now, updatedAt: now
      }]
    })
    for (const width of [1440, 980]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 560 })
      for (const theme of ['light', 'dark']) {
        await page.evaluate(async (theme) => { await window.agentdeck.settings.set({ theme }); window.__visual.ui.navigate('board') }, theme)
        await page.locator('.board-page').waitFor()
        await page.evaluate(() => window.__visual.ui.openTask('visual-0'))
        await page.waitForSelector('.wb-stage')
        if (width === 980) {
          // ≤1040 且任务树展开时最挤：refine.css 会把抽屉按钮等收成图标，标题必须仍然可读。
          const titleWidth = await page.locator('.wb-stage .wb-stage-title').evaluate((el) => Math.round(el.getBoundingClientRect().width))
          check(titleWidth >= 40, `${width}/${theme}: task title stays legible beside the header action bar`, { titleWidth })
        }
        // 目标模式：主舞台全宽视图（原浮窗已改为 GoalStage）
        await page.evaluate(() => window.__visual.ui.focusStageNode('visual-0', 'goal'))
        await page.locator('.wb-goal-hero').waitFor()
        check(await popupFits('.wb-goal-hero'), `${width}/${theme}: goal controls fit the stage`)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-goal.png`) })
        await page.locator('.wb-goal-actions [title="停止并取消目标"]').click()
        await page.locator('.confirm-dialog').waitFor()
        check(await popupFits('.confirm-dialog'), `${width}/${theme}: goal cancellation consequence fits the dialog`)
        await page.locator('.confirm-dialog').getByRole('button', { name: '取消', exact: true }).click()
        check(await page.evaluate(() => window.__workflowMutations === 0), `${width}/${theme}: cancelling confirmations makes no execution calls`)
        await page.evaluate(() => window.__visual.ui.focusStageNode('visual-0', null))
        // 会议：/meeting 唤起浮窗；会议详情在主舞台内嵌呈现（MeetingDetail embedded）
        await page.locator('.followup textarea').fill('/meeting')
        await page.locator('.followup textarea').press('Enter')
        await page.locator('.float-window .meeting-panel .mc-card').waitFor()
        check(await popupFits('.float-window'), `${width}/${theme}: meeting card and controls fit the floating window`)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-meeting.png`) })
        await page.keyboard.press('Escape')
        await page.evaluate(() => window.__visual.ui.focusStageNode('visual-0', 'meeting:visual-meeting'))
        await page.locator('.wb-stage-body [data-meeting-detail]').waitFor()
        const actionFits = await page.evaluate(() => {
          const stage = document.querySelector('.wb-stage').getBoundingClientRect()
          const items = [...document.querySelectorAll('[data-action-item]')]
          return { count: items.length, fit: items.every((item) => { const r = item.getBoundingClientRect(); return r.width > 0 && r.left >= stage.left - 1 && r.right <= stage.right + 1 && item.scrollWidth <= item.clientWidth + 1 }), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }
        })
        check(actionFits.count === 1 && actionFits.fit && actionFits.overflow <= 1, `${width}/${theme}: meeting action items fit the stage without clipping`, actionFits)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-meeting-detail.png`) })
        await page.evaluate(() => window.__visual.ui.focusStageNode('visual-0', null))
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.evaluate(() => {
      const { mock, ui } = window.__visual
      const start = Date.now() - 120000
      window.agentdeck.goals.list = async () => []
      window.agentdeck.meetings.list = async () => []
      window.agentdeck.tasks.events = async (id) => id === 'visual-0' ? [
        { seq: 1, ts: start, kind: 'user', text: 'Long-response scroll regression' },
        { seq: 2, ts: start + 1, kind: 'final', text: Array.from({ length: 80 }, (_, i) => `Response paragraph ${i}`).join('\n\n') }
      ] : [{ seq: 1, ts: start + 90000, kind: 'final', text: mock.store.tasks.find((task) => task.id === id)?.result ?? 'Worker output' }]
      for (let i = 0; i < 7; i++) {
        const task = mock.seedTask({ id: `feedback-worker-${i}`, title: `队员 ${i + 1}：检查多回合任务在窄窗口下的结果和状态展示`, prompt: `worker-${i}`, status: 'done' })
        Object.assign(task, { parentTaskId: 'visual-0', workerIndex: i + 1, result: `Worker result ${i + 1}` })
        mock.fireTaskUpdated(task.id)
      }
      ui.setTasks(mock.store.tasks)
      const root = mock.store.tasks.find((task) => task.id === 'visual-0')
      root.status = 'running'
      delete root.gitDiff
      delete root.gitStat
      delete root.gitSnapshot
      mock.fireTaskUpdated('visual-0')
      ui.navigate('board')
    })
    await page.locator('.board-page').waitFor()
    await page.evaluate(() => window.__visual.ui.openTask('visual-0'))
    await page.waitForSelector('.wb-stage .task-title-text')
    const workerRows = await page.locator('.wb-mission-tree .wb-topo-row').count()
    check(workerRows >= 7, 'Workers stay reachable in the mission tree', { workerRows })
    check(await page.locator('.wb-stage-body .workers-pane').count() === 0, 'No inline worker list consumes the reading column')
    await page.locator('.wb-drawer-pill').filter({ hasText: '文件' }).click()
    await page.waitForSelector('.wb-drawer-files .git-pane')
    check(await page.locator('.wb-drawer-files .git-pane').getAttribute('data-snapshot-state') === 'executing', 'Git remains accessible before snapshot collection')
    await page.evaluate(() => { const { mock } = window.__visual; mock.store.tasks.find((task) => task.id === 'visual-0').status = 'done'; mock.fireTaskUpdated('visual-0') })
    await page.waitForSelector('.git-pane[data-snapshot-state=unavailable]')
    check(await page.locator('.wb-drawer-pill').filter({ hasText: '文件' }).isEnabled() && await page.locator('.wb-drawer-files .git-pane').isVisible(), 'Completed tasks without snapshots keep Git access')
    await page.screenshot({ path: path.join(shots, 'git-unavailable.png') })
    await closeDrawer()
    await page.evaluate(() => window.__visual.ui.dock.open({ id: 'task:feedback-worker-0', kind: 'task', title: '队员 1：检查多回合任务在窄窗口下的结果和状态展示', payload: { taskId: 'feedback-worker-0' } }, { rootId: 'visual-0' }))
    await page.locator('.worker-pane').waitFor()
    check(await page.locator('.worker-pane').textContent().then((text) => text.includes('Worker result 1')), 'Selecting a worker reaches its output in the split pane')
    await page.evaluate(() => window.__visual.ui.dock.close('task:feedback-worker-0', { rootId: 'visual-0' }))
    await closeDrawer()
    await page.setViewportSize({ width: 980, height: 560 })
    await page.waitForTimeout(150)
    const scrollLog = page.locator('.wb-stage-body .log.chat')
    await scrollLog.evaluate((log) => { log.scrollTop = 0 })
    await page.waitForTimeout(100)
    const promptBefore = await page.locator('.wb-stage-body .bubble.user').evaluate((bubble) => bubble.getBoundingClientRect().top)
    await scrollLog.evaluate((log) => { log.scrollTop = 180 })
    await page.waitForTimeout(100)
    const promptAfter = await page.locator('.wb-stage-body .bubble.user').evaluate((bubble) => bubble.getBoundingClientRect().top)
    check(Math.abs(promptBefore - promptAfter - 180) <= 2, 'Scrolling long responses moves the user bubble by the full scroll distance', { promptBefore, promptAfter })
    await page.screenshot({ path: path.join(shots, '980-dark-user-bubble-scroll.png') })

    // —— 顶栏重设计与统一阅读轨道几何校验（1440 / 1280 / 1160 / 980） ——
    await page.evaluate(() => {
      const { mock, ui } = window.__visual
      const root = mock.store.tasks.find((task) => task.id === 'visual-0')
      root.status = 'running'
      root.continuousRelay = true
      root.relayConclusion = { status: 'all_done', summary: '多阶段施工已全部完工', completedPhases: ['阶段 1', '阶段 2'], declaredAt: Date.now() }
      mock.fireTaskUpdated('visual-0')
      ui.setTreeOpen('visual-0', true)
    })
    for (const width of [1440, 1280, 1160, 980]) {
      await page.setViewportSize({ width, height: width >= 1280 ? 900 : 620 })
      await page.waitForTimeout(120)
      const laneMetrics = await page.evaluate(() => {
        const head = document.querySelector('.wb-stage-head')
        const title = document.querySelector('.wb-stage-title')
        const rail = document.querySelector('.wb-inspector-rail')
        const railLabels = [...document.querySelectorAll('.wb-inspector-rail .wb-rail-tab-label')]
        const runInner = document.querySelector('.wb-run-rail-inner')
        const turn = document.querySelector('.wb-stage-body .log.chat > .turn')
        const composer = document.querySelector('.wb-stage-compose .followup')
        const cockpit = document.querySelector('.wb-cockpit-meta')
        const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 } }
        return {
          headOverflow: head ? head.scrollWidth - head.clientWidth : 99,
          headWidth: head ? Math.round(head.getBoundingClientRect().width) : 0,
          headHeight: head ? Math.round(head.getBoundingClientRect().height) : 99,
          headRunning: Boolean(head?.classList.contains('is-running')),
          cockpitVisible: Boolean(cockpit && getComputedStyle(cockpit).display !== 'none' && cockpit.getBoundingClientRect().width > 0),
          titleWidth: title ? Math.round(title.getBoundingClientRect().width) : 0,
          railWidth: rail ? Math.round(rail.getBoundingClientRect().width) : 0,
          visibleRailLabels: railLabels.filter((el) => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0).length,
          runInner: rect(runInner),
          turn: rect(turn),
          composer: rect(composer)
        }
      })
      check(laneMetrics.headOverflow <= 1 && laneMetrics.headHeight <= 52, `${width}: stage header stays single-line with zero horizontal overflow`, laneMetrics)
      check(laneMetrics.headRunning, `${width}: running task applies is-running shimmer class on stage header`, laneMetrics)
      if (laneMetrics.headWidth >= 860) {
        check(laneMetrics.cockpitVisible, `${width}: wide stage header (${laneMetrics.headWidth}px) displays cockpit context chips`, laneMetrics)
      } else {
        check(!laneMetrics.cockpitVisible, `${width}: narrow stage header (${laneMetrics.headWidth}px) hides cockpit context chips to preserve title space`, laneMetrics)
      }
      check(laneMetrics.titleWidth >= 96, `${width}: stage title preserves legible width >= 96px`, laneMetrics)
      check(laneMetrics.railWidth === 44 && laneMetrics.visibleRailLabels >= 4, `${width}: 44px InspectorRail keeps visible 2-char labels`, laneMetrics)
      check(Boolean(laneMetrics.runInner && laneMetrics.turn && laneMetrics.composer), `${width}: RunRail, chat turn, and composer all mounted for lane alignment check`, laneMetrics)
      if (laneMetrics.runInner && laneMetrics.turn && laneMetrics.composer) {
        const leftSpread = Math.max(laneMetrics.runInner.left, laneMetrics.turn.left, laneMetrics.composer.left) - Math.min(laneMetrics.runInner.left, laneMetrics.turn.left, laneMetrics.composer.left)
        const rightSpread = Math.max(laneMetrics.runInner.right, laneMetrics.turn.right, laneMetrics.composer.right) - Math.min(laneMetrics.runInner.right, laneMetrics.turn.right, laneMetrics.composer.right)
        check(leftSpread <= 2 && rightSpread <= 2, `${width}: RunRail, chat turns, and composer align on the unified reading lane (<=2px)`, { leftSpread, rightSpread, ...laneMetrics })
      }
    }
    // 1280px 双侧栏协调实测：展开右抽屉自动临时收起左树、关闭抽屉自动还原
    await page.setViewportSize({ width: 1280, height: 820 })
    await page.waitForTimeout(120)
    await page.evaluate(() => window.__visual.ui.setTreeOpen('visual-0', true))
    await page.waitForTimeout(120)
    await openPropsDrawer()
    await page.waitForTimeout(120)
    const coord1280 = await page.evaluate(() => ({
      treeHidden: document.querySelector('.wb-mission-tree')?.getAttribute('aria-hidden') === 'true',
      stageWidth: Math.round(document.querySelector('.wb-stage')?.getBoundingClientRect().width ?? 0),
      hasDrawerTitle: Boolean(document.querySelector('#wb-right-drawer .wb-drawer-title')),
      hasDuplicateTabs: Boolean(document.querySelector('#wb-right-drawer .wb-drawer-tabs'))
    }))
    check(coord1280.treeHidden && coord1280.stageWidth >= 680 && coord1280.hasDrawerTitle && !coord1280.hasDuplicateTabs, '1280px: opening drawer auto-collapses MissionTree and uses deduplicated drawer title bar', coord1280)
    await page.screenshot({ path: path.join(shots, '1280-dark-auto-tree-collapse.png') })
    await closeDrawer()
    await page.waitForTimeout(120)
    const restored1280 = await page.evaluate(() => {
      const tree = document.querySelector('.wb-mission-tree')
      return {
        ariaHidden: tree?.getAttribute('aria-hidden') ?? null,
        width: Math.round(tree?.getBoundingClientRect().width ?? 0)
      }
    })
    check(restored1280.ariaHidden !== 'true' && restored1280.width >= 200, '1280px: closing drawer automatically restores MissionTree', restored1280)
    // 1160px 浮层态：抽屉贴靠 44px 右轨左侧且右轨不被遮罩覆盖
    await page.setViewportSize({ width: 1160, height: 820 })
    await page.waitForTimeout(120)
    await openPropsDrawer()
    await page.waitForTimeout(120)
    const overlay1160 = await page.evaluate(() => {
      const drawer = document.querySelector('#wb-right-drawer').getBoundingClientRect()
      const rail = document.querySelector('.wb-inspector-rail').getBoundingClientRect()
      const filesBtn = document.querySelector('#wb-drawer-tab-files')
      const br = filesBtn.getBoundingClientRect()
      const hitRail = filesBtn.contains(document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2))
      return { gap: Math.abs(drawer.right - rail.left), hitRail }
    })
    check(overlay1160.gap <= 1 && overlay1160.hitRail, '1160px overlay: drawer docks flush left of InspectorRail and rail stays clickable above scrim', overlay1160)
    await closeDrawer()

    // —— 五套主题 × 深浅：看板与设置页确认 skin 生效、无横向溢出、无页面错误 ——
    await page.setViewportSize({ width: 1440, height: 900 })
    const skins = ['obsidian', 'deck', 'aurora', 'ink', 'ember']
    const errorsBeforeSkins = errors.length
    for (const skin of skins) {
      for (const theme of ['dark', 'light']) {
        await page.evaluate(async ({ skin, theme }) => { await window.agentdeck.settings.set({ skin, theme }) }, { skin, theme })
        await page.waitForTimeout(250)
        for (const view of ['board', 'settings']) {
          await page.evaluate((view) => window.__visual.ui.navigate(view), view)
          await page.locator(view === 'board' ? '.board-page' : '.settings-layout').waitFor()
          await page.waitForTimeout(150)
          const state = await page.evaluate((theme) => ({
            skin: document.documentElement.dataset.skin,
            lightClass: document.documentElement.classList.contains('light'),
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            bodyOverflow: document.body.scrollWidth - document.body.clientWidth
          }), theme)
          check(state.skin === skin && state.lightClass === (theme === 'light'), `${skin}/${theme}/${view}: dataset.skin and theme class reflect the settings`, state)
          check(state.overflow <= 1 && state.bodyOverflow <= 1, `${skin}/${theme}/${view}: page has no horizontal overflow`, state)
          if (view === 'board') {
            // 主题背景由 .board-page 整页铺底：工具栏与列区都不得再盖底色，否则背景只剩上半截
            const layers = await page.evaluate(() => ['.board-toolbar', '.issue-board'].map((selector) => getComputedStyle(document.querySelector(selector)).backgroundColor))
            check(layers.every((color) => color === 'rgba(0, 0, 0, 0)'), `${skin}/${theme}/board: theme canvas shows through the whole board`, layers)
          }
          await page.screenshot({ path: path.join(shots, `skin-${skin}-${theme}-${view}.png`) })
        }
      }
    }
    check(errors.length === errorsBeforeSkins, 'Theme switching raises no page errors', { errors: errors.slice(errorsBeforeSkins) })

    // —— 减少视效：独立页面（未开 reduced motion）验证运行态流光真的停用 ——
    const calmErrors = []
    const calmPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    calmPage.on('pageerror', (error) => { calmErrors.push(error.message); console.error(error.message) })
    try {
      await calmPage.goto(url)
      await calmPage.waitForSelector('.view-header', { state: 'attached' })
      await calmPage.evaluate(() => {
        const { ui, mock } = window.__visual
        ui.setTasks(mock.store.tasks)
        ui.navigate('board')
      })
      await calmPage.locator('.board-card.fx-running').first().waitFor()
      // 动效开启时描边画在独立图层（合成器旋转 / 平移）；静止时回到卡片自己的 ::after
      const readGlow = () => calmPage.locator('.board-card.fx-running').first().evaluate((el) => {
        const ring = el.querySelector('.fx-ring')
        const after = getComputedStyle(el, '::after')
        return {
          effects: document.documentElement.dataset.effects,
          ring: ring ? getComputedStyle(ring).display : null,
          layer: ring ? getComputedStyle(ring.firstElementChild).animationName : null,
          after: after.content,
          afterAnimation: after.animationName
        }
      })
      const fullEffects = await readGlow()
      const headingMotion = () => calmPage.locator('.view-header-title').first().evaluate((title) => ({
        title: getComputedStyle(title).animationName,
        art: getComputedStyle(title.closest('header').querySelector('.view-header-art path')).animationName
      }))
      const motion = await headingMotion()
      check(motion.title !== 'none' && motion.art !== 'none', 'Heading and artwork have entrance effects', motion)
      check(fullEffects.effects === 'full' && fullEffects.ring === 'block' && fullEffects.layer.startsWith('fx-ring-') && fullEffects.after === 'none', 'With effects enabled the running card animates its signature glow', fullEffects)
      await calmPage.locator('.rail-sidebar .nav > button[aria-label^="看板"]').hover()
      await calmPage.waitForTimeout(240)
      const fullMotionHoverRail = await calmPage.locator('.rail-sidebar .nav > button[aria-label^="看板"]').evaluate((button) => {
        const svg = button.querySelector('svg').getBoundingClientRect()
        const labelEl = button.querySelector('.nav-label')
        const label = labelEl.getBoundingClientRect()
        const style = getComputedStyle(labelEl)
        return { transform: style.transform, svgBottom: Math.round(svg.bottom * 10) / 10, labelTop: Math.round(label.top * 10) / 10, gap: Math.round((label.top - svg.bottom) * 10) / 10 }
      })
      check(fullMotionHoverRail.transform === 'none' && fullMotionHoverRail.gap >= 2, 'Full-effects hover keeps inline rail label stationary below enlarged icon', fullMotionHoverRail)
      await calmPage.mouse.move(500, 500)
      await calmPage.evaluate(async () => { await window.agentdeck.settings.set({ calmEffects: true }) })
      await calmPage.waitForTimeout(200)
      const calm = await readGlow()
      const staticHeading = await headingMotion()
      check(staticHeading.title === 'none' && staticHeading.art === 'none', 'Calm mode skips heading entrance effects', staticHeading)
      await calmPage.emulateMedia({ reducedMotion: 'reduce' })
      await calmPage.evaluate(() => window.agentdeck.settings.set({ calmEffects: false }))
      await calmPage.waitForSelector('html[data-effects="full"]')
      const reduced = await headingMotion()
      check(reduced.title === 'none' && reduced.art === 'none', 'OS reduced motion skips heading entrance effects', reduced)
      check(calm.effects === 'calm' && calm.ring === 'none' && calm.after !== 'none' && calm.afterAnimation === 'none', 'Calm effects stop the running-card animation', calm)
      check(calmErrors.length === 0, 'Calm-effects page raises no page errors', { errors: calmErrors })
    } finally {
      await calmPage.close()
    }

    await page.setViewportSize({ width: 1440, height: 900 })
    await fs.writeFile(path.join(shots, 'metrics.json'), JSON.stringify({ metrics, checks, errors }, null, 2))
    const ordered = pages.flatMap(([view]) => images.filter((item) => item.width === 1440 && item.view === view))
    const cells = await Promise.all(ordered.map(async (item) => `<figure><figcaption>${item.theme} / ${item.view}</figcaption><img src="data:image/png;base64,${(await fs.readFile(path.join(shots, item.name))).toString('base64')}"></figure>`))
    await page.setViewportSize({ width: 1440, height: 900 })
    const sheet = (cells) => `<html><head><style>body{margin:0;padding:16px;background:#242629;color:#e9eaec;font:14px system-ui}main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}figure{margin:0}figcaption{padding:8px 0}img{width:100%;display:block}</style></head><body><main>${cells.join('')}</main></body></html>`
    await page.setContent(sheet(cells))
    await page.screenshot({ path: path.join(shots, 'overview.png'), fullPage: true })
    const headerCells = await Promise.all(ordered.map(async (item) => `<figure><figcaption>${item.theme} / ${item.view}</figcaption><img src="data:image/png;base64,${(await fs.readFile(path.join(shots, `header-${item.name}`))).toString('base64')}"></figure>`))
    await page.setContent(sheet(headerCells))
    await page.screenshot({ path: path.join(shots, 'headers.png'), fullPage: true })
    const bad = metrics.filter((m) => m.h1s !== 1 || m.font !== '20px' || m.weight !== '600' || m.leading !== '28px' || m.overflow > 1 || m.clipped.length)
    console.log(JSON.stringify({ screenshots: shots, cases: metrics.length, checks: checks.length, failedChecks: checks.filter((c) => !c.ok), failures: bad, errors }, null, 2))
    if (bad.length || errors.length || checks.some((c) => !c.ok)) process.exitCode = 1
  } finally {
    await browser?.close()
    await new Promise((resolve) => server.close(resolve))
  }
}
