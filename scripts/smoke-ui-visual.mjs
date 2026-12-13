// Real renderer and CSS, isolated sample data, no main-process or agent execution.
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { createServer } from 'node:http'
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
    const { chromium } = await import(pathToFileURL(path.join(root, 'out/visual-tools/node_modules/playwright-core/index.mjs')).href)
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
    const checkPopover = async (label) => {
      const geometry = await page.locator('.meta-info-pop').evaluate(async (el) => {
        // reduced-motion 把全局过渡压成 0.01ms 微过渡：placeInfoPopover 落定宽度后的首次测量
        // 仍会返回起点几何（带 dock 时 420 而非 406），在过渡窗口内断言必然误判。这里先等几何
        // 收敛——rect 连续两帧不变且宽度达到内联目标值——再测量；等不到就抛错，绝不放行。
        const inlineWidth = parseFloat(el.style.width)
        const settled = await new Promise((resolve) => {
          let previous = ''
          let frames = 0
          const tick = () => {
            const rect = el.getBoundingClientRect()
            const snapshot = JSON.stringify(rect.toJSON())
            if (Math.abs(rect.width - inlineWidth) <= 0.5 && snapshot === previous) { resolve(true); return }
            previous = snapshot
            if (++frames >= 120) { resolve(false); return }
            requestAnimationFrame(tick)
          }
          requestAnimationFrame(tick)
        })
        if (!settled) throw new Error(`popover geometry did not settle to inline width ${inlineWidth} within 120 frames`)
        const pop = el.getBoundingClientRect()
        const detail = el.closest('.detail-left').getBoundingClientRect()
        const sidebar = document.querySelector('.sidebar').getBoundingClientRect()
        const visible = el.contains(document.elementFromPoint(pop.x + pop.width / 2, pop.y + Math.min(40, pop.height / 2)))
        const blocked = [...document.querySelectorAll('.sidebar .nav button')].filter((button) => {
          const r = button.getBoundingClientRect()
          return !button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
        }).map((button) => button.textContent.trim())
        return { left: pop.left, right: pop.right, top: pop.top, bottom: pop.bottom, detailLeft: detail.left, detailRight: detail.right, sidebarRight: sidebar.right, viewportHeight: innerHeight, visible, blocked }
      })
      check(geometry.left >= geometry.detailLeft + 7 && geometry.right <= geometry.detailRight - 7, `${label}: information popover stays inside detail column`, geometry)
      check(geometry.left >= geometry.sidebarRight && geometry.blocked.length === 0, `${label}: information popover leaves sidebar navigation clickable`, geometry)
      check(geometry.visible && geometry.top >= 0 && geometry.bottom <= geometry.viewportHeight + 1, `${label}: information popover is visible within viewport`, geometry)
    }
    const checkDockRow = async (label, parentTop) => {
      const geometry = await page.locator('.dock-tab-row.is-active').evaluate((el) => {
        const row = el.getBoundingClientRect()
        const strip = el.closest('.dock-tabs')
        const bounds = strip.getBoundingClientRect()
        const close = el.querySelector('.dock-tab-close').getBoundingClientRect()
        return { rowLeft: row.left, rowRight: row.right, stripLeft: bounds.left, stripRight: bounds.right, closeLeft: close.left, closeRight: close.right, closeWidth: close.width, overflowing: strip.scrollWidth > strip.clientWidth, parentTop: el.closest('.detail').scrollTop }
      })
      check(geometry.overflowing, `${label}: fixture has genuine tab overflow`)
      check(geometry.rowLeft >= geometry.stripLeft - 1 && geometry.rowRight <= geometry.stripRight + 1, `${label}: entire active tab row is visible`, geometry)
      check(geometry.closeWidth > 0 && geometry.closeLeft >= geometry.stripLeft - 1 && geometry.closeRight <= geometry.stripRight + 1, `${label}: active tab close button is fully visible`, geometry)
      check(geometry.parentTop === parentTop, `${label}: parent task scroll position is preserved`, geometry)
    }
    const checkDockColumns = async (label) => {
      const geometry = await page.locator('.detail').evaluate((detail) => {
        const bounds = detail.getBoundingClientRect()
        const left = detail.querySelector('.detail-left').getBoundingClientRect()
        const dock = detail.querySelector('.side-dock').getBoundingClientRect()
        return { top: bounds.top, bottom: bounds.bottom, right: bounds.right, leftWidth: left.width, leftRight: left.right, dockLeft: dock.left, dockTop: dock.top, dockBottom: dock.bottom, dockRight: dock.right, dockWidth: dock.width, overflow: detail.scrollWidth - detail.clientWidth }
      })
      check(Math.abs(geometry.dockTop - geometry.top) < 1 && geometry.dockLeft >= geometry.leftRight - 1, `${label}: dock stays beside the task instead of below it`, geometry)
      check(geometry.leftWidth >= 339 && geometry.dockWidth >= 279 && geometry.dockRight <= geometry.right + 1 && geometry.overflow <= 1, `${label}: both columns fit without horizontal overflow`, geometry)
      check(geometry.dockBottom <= geometry.bottom + 1, `${label}: dock remains within the task viewport`, geometry)
    }
    for (const width of [1440, 980]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 560 })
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
            return { h1s: [...document.querySelectorAll('main h1')].filter((el) => el.getClientRects().length).length, font: s.fontSize, weight: s.fontWeight, leading: s.lineHeight, header: rect(header), title: rect(title), main: rect(document.querySelector('main')), contentGap: content ? rect(content).y - (rect(preceding).y + rect(preceding).h) : null, texture: getComputedStyle(document.querySelector('main > :last-child')).backgroundImage !== 'none', overflow: document.querySelector('main').scrollWidth - document.querySelector('main').clientWidth, clipped: [...header.querySelectorAll('button')].filter((el) => el.getClientRects().length && !el.disabled).filter((el) => { const r = el.getBoundingClientRect(); return r.right > innerWidth + 1 || r.left < 0 || r.bottom > innerHeight }).map((el) => el.textContent.trim()) }
          }, view)
          check(info.header.h === 72, `${width}/${theme}/${view}: 72px page header`)
          check(Math.abs(info.title.x - info.main.x - (width === 1440 ? 52 : 44)) < 1, `${width}/${theme}/${view}: aligned title`)
          check(info.contentGap !== null && info.contentGap >= 0 && info.contentGap <= 40, `${width}/${theme}/${view}: content begins beneath header, no decorative spacer`)
          check(info.texture, `${width}/${theme}/${view}: background texture rendered`)
          metrics.push({ width, theme, view, ...info })
          const name = `${width}-${theme}-${view}.png`
          await page.screenshot({ path: path.join(shots, name) })
          await page.locator('.view-header').screenshot({ path: path.join(shots, `header-${name}`) })
          images.push({ width, theme, view, name })
        }
        await page.evaluate(() => { const { ui, mock } = window.__visual; ui.setTasks(mock.store.tasks); ui.openTask('visual-0') })
        await page.waitForSelector('.detail-left > .view-header')
        await page.locator('#detail-tab-log').click()
        const detailCanvas = await page.evaluate(() => ({
          promptPosition: getComputedStyle(document.querySelector('.bubble.user')).position,
          detail: getComputedStyle(document.querySelector('.detail')).backgroundColor,
          content: getComputedStyle(document.querySelector('.detail-main')).backgroundColor
        }))
        check(detailCanvas.promptPosition !== 'sticky' && detailCanvas.promptPosition !== 'fixed', `${width}/${theme}: user bubbles stay in the scrolling flow`, detailCanvas)
        check(detailCanvas.detail === 'rgba(0, 0, 0, 0)' && detailCanvas.content === 'rgba(0, 0, 0, 0)', `${width}/${theme}: detail content exposes the shared background canvas`, detailCanvas)
        check(await page.locator('.title-edit').evaluate((el) => getComputedStyle(el).opacity === '1'), `${width}/${theme}: rename button visible`)
        const scrollBefore = await page.locator('.detail').evaluate((el) => el.scrollTop)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-detail.png`) })
        await page.locator('.meta-info-btn').click()
        await checkPopover(`${width}/${theme}/without-dock`)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-information.png`) })
        await page.keyboard.press('Escape')
        await page.evaluate(() => window.__visual.ui.dock.open({ id: 'preview-file', kind: 'file', title: 'PageHeader.tsx', payload: { taskId: 'visual-0', file: 'src/renderer/src/ui/PageHeader.tsx', diff: '@@ -100,2 +100,2 @@\n-old heading\n+shared heading\n context', additions: 1, deletions: 1 } }))
        await page.waitForSelector('.side-dock')
        await page.waitForTimeout(100)
        check(await page.locator('.detail').evaluate((el, top) => el.scrollTop === top, scrollBefore), `${width}/${theme}: opening dock preserves task header position`)
        await checkDockColumns(`${width}/${theme}/open`)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-dock.png`) })
        await page.locator('.meta-info-btn').click()
        await checkPopover(`${width}/${theme}/with-dock`)
        await page.keyboard.press('Escape')
        const parentTop = await page.locator('.detail').evaluate((el) => el.scrollTop)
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
        await page.locator('.detail').evaluate((el, top) => { el.scrollTop = top }, parentTop)
        await page.evaluate(() => { for (let i = 0; i < 8; i++) window.__visual.ui.dock.close(`overflow-${i}`, { rootId: 'visual-0' }) })
        await page.locator('.dock-splitter').focus()
        await page.keyboard.press('Home')
        await checkDockColumns(`${width}/${theme}/maximum-width`)
        if (width === 980) {
          await page.setViewportSize({ width: 967, height: 560 })
          await page.waitForTimeout(100)
          await checkDockColumns(`${width}/${theme}/window-frame-inset`)
          await page.setViewportSize({ width, height: 560 })
        }
        await page.keyboard.press('End')
        await checkDockColumns(`${width}/${theme}/minimum-width`)
        await page.keyboard.press('Enter')
        await page.evaluate(() => window.__visual.ui.dock.close('preview-file', { rootId: 'visual-0' }))
        check(await page.locator('.detail-left').evaluate((el) => Math.abs(el.getBoundingClientRect().width - el.closest('.detail').getBoundingClientRect().width) < 1), `${width}/${theme}: closing dock restores the full task width`)
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.locator('.meta-info-btn').click()
    await page.setViewportSize({ width: 980, height: 560 })
    await page.waitForTimeout(150)
    await checkPopover('resize-while-open/980')
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.waitForTimeout(150)
    const hit = await page.locator('.meta-info-pop').evaluate((el) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + Math.min(60, r.height / 2))) })
    check(hit, 'Task information popover is painted above content and is not clipped')
    await page.keyboard.press('Escape')
    await page.locator('.title-edit').click()
    await page.locator('.title-edit-input').fill('验证超长任务标题：统一页面布局、视觉层级、背景纹理以及侧边预览开启后的标题和操作可达性')
    await page.locator('.title-edit-input').press('Enter')
    await page.evaluate(() => window.__visual.mock.fireTaskUpdated('visual-0'))
    await page.locator('.task-title-text').filter({ hasText: '验证超长任务标题' }).waitFor()
    await page.setViewportSize({ width: 980, height: 560 })
    await page.waitForTimeout(150)
    const longTitle = await page.locator('.task-title-text').evaluate((el) => { const r = el.getBoundingClientRect(); return r.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1 })
    check(longTitle, 'Long task title wraps without clipping or horizontal overflow')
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
      const { ui, mock } = window.__visual
      const child = mock.seedTask({ id: 'approval-worker', title: '需要权限的子任务', prompt: 'Permission fixture', status: 'running' })
      child.parentTaskId = 'visual-0'
      mock.fireTaskUpdated(child.id)
      ui.setTasks(mock.store.tasks)
      window.agentdeck.tasks.pendingPermissions = async (id) => [{
        requestId: `approval-${id}`, requestToken: id, requestedAt: Date.now() - 30000, expiresAt: Date.now() + 300000,
        toolName: '读取当前工作区中的配置文件', riskLevel: 'medium', reason: '本次调用将读取指定文件。',
        options: [
          { optionId: 'once', name: '仅允许本次调用', response: { decision: 'allow' } },
          { optionId: 'always', name: '允许此会话中的后续同类调用', response: { decision: 'always' } },
          { optionId: 'deny', name: '拒绝', response: { decision: 'deny' } }
        ]
      }]
    })
    for (const width of [1440, 980]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 560 })
      for (const theme of ['light', 'dark']) {
        await page.evaluate(async (theme) => { await window.agentdeck.settings.set({ theme }); window.__visual.ui.navigate('board') }, theme)
        await page.locator('.board-page').waitFor()
        await page.evaluate(() => { window.__visual.ui.openTask('visual-0'); window.__visual.ui.dock.open({ id: 'task:approval-worker', kind: 'task', title: '需要权限的子任务', payload: { taskId: 'approval-worker' } }) })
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
      window.agentdeck.meetings.approveAction = async () => { window.__workflowMutations++; return { ok: true } }
    })
    const popupFits = async (selector) => page.locator(selector).evaluate((popup) => {
      const box = popup.getBoundingClientRect()
      return box.left >= 0 && box.right <= innerWidth + 1 && box.top >= 0 && box.bottom <= innerHeight + 1
        && [...popup.querySelectorAll('button')].every((button) => { const r = button.getBoundingClientRect(); return r.left >= box.left && r.right <= box.right + 1 && button.scrollWidth <= button.clientWidth + 1 })
    })
    for (const width of [1440, 980]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 560 })
      for (const theme of ['light', 'dark']) {
        await page.evaluate(async (theme) => { await window.agentdeck.settings.set({ theme }); window.__visual.ui.navigate('board') }, theme)
        await page.locator('.board-page').waitFor()
        await page.evaluate(() => window.__visual.ui.openTask('visual-0'))
        await page.locator('.float-chip.is-goal').click()
        await page.locator('.goal-panel').waitFor()
        check(await popupFits('.float-window'), `${width}/${theme}: goal controls fit the floating window`)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-goal.png`) })
        await page.locator('.goal-panel [title^="取消目标"]').click()
        check(await popupFits('.confirm-dialog'), `${width}/${theme}: goal cancellation consequence fits the dialog`)
        await page.locator('.confirm-dialog').getByRole('button', { name: '取消', exact: true }).click()
        await page.keyboard.press('Escape')
        await page.locator('.followup textarea').fill('/meeting')
        await page.locator('.followup textarea').press('Enter')
        await page.locator('.meeting-action-item').waitFor()
        check(await popupFits('.float-window'), `${width}/${theme}: meeting action context and approval controls fit`)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-meeting.png`) })
        await page.locator('.float-window').getByRole('button', { name: '批准并开始执行', exact: true }).click()
        check(await popupFits('.confirm-dialog'), `${width}/${theme}: approval consequence fits the dialog`)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-meeting-approval.png`) })
        await page.locator('.confirm-dialog').getByRole('button', { name: '取消', exact: true }).click()
        check(await page.evaluate(() => window.__workflowMutations === 0), `${width}/${theme}: cancelling confirmations makes no execution calls`)
        await page.keyboard.press('Escape')
      }
    }
    await page.evaluate(() => {
      const { mock, ui } = window.__visual
      const start = Date.now() - 120000
      window.__workerStart = start
      window.agentdeck.goals.list = async () => []
      window.agentdeck.meetings.list = async () => []
      for (let i = 0; i < 7; i++) {
        const task = mock.seedTask({ id: `feedback-worker-${i}`, title: `队员 ${i + 1}：检查多回合任务在窄窗口下的结果和状态展示`, prompt: `worker-${i}`, status: 'done' })
        Object.assign(task, { parentTaskId: 'visual-0', workerIndex: i + 1, createdAt: i === 6 ? start - 1000 : start + (i < 2 ? 5000 + i * 1000 : 65000 + i * 1000), result: `Worker result ${i + 1}` })
        mock.fireTaskUpdated(task.id)
      }
      ui.setTasks(mock.store.tasks)
      window.agentdeck.tasks.events = async (id) => id === 'visual-0' ? [
        { seq: 1, ts: start, kind: 'user', text: 'First round prompt' },
        { seq: 2, ts: start + 10000, kind: 'final', text: 'First round result' },
        { seq: 3, ts: start + 60000, kind: 'user', text: 'Second round prompt' },
        { seq: 4, ts: start + 90000, kind: 'text', text: 'Second round progress' }
      ] : [{ seq: 1, ts: start + 90000, kind: 'final', text: mock.store.tasks.find((task) => task.id === id)?.result ?? 'Worker output' }]
    })
    for (const width of [1440, 980]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 560 })
      for (const theme of ['light', 'dark']) {
        await page.evaluate(async (theme) => {
          await window.agentdeck.settings.set({ theme })
          const { mock, ui } = window.__visual
          mock.store.tasks.find((task) => task.id === 'visual-0').status = 'running'
          for (let i = 0; i < 7; i++) {
            const task = mock.store.tasks.find((item) => item.id === `feedback-worker-${i}`)
            task.status = ['done', 'failed', 'running', 'queued', 'queued', 'done', 'done'][i]
            task.parked = i === 4
            mock.fireTaskUpdated(task.id)
          }
          mock.fireTaskUpdated('visual-0')
          ui.navigate('board')
        }, theme)
        await page.locator('.board-page').waitFor()
        await page.evaluate(() => window.__visual.ui.openTask('visual-0'))
        await page.locator('.worker-overview-trigger').waitFor()
        check(await page.locator('#detail-tab-log').getAttribute('aria-selected') === 'true', `${width}/${theme}: execution records are the default detail view`)
        check(await page.locator('.detail-main .tab-primary').count() === 2 && await page.locator('.detail-main .tab-secondary').count() === 2, `${width}/${theme}: history and result use compact secondary view controls`)
        const readingBox = () => page.locator('.detail-main').evaluate((element) => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })
        const beforeWorkers = await readingBox()
        await page.locator('.worker-overview-trigger').click()
        await page.locator('.worker-overview').waitFor()
        const afterWorkers = await readingBox()
        check(Object.keys(beforeWorkers).every((key) => Math.abs(beforeWorkers[key] - afterWorkers[key]) <= 1), `${width}/${theme}: worker window does not resize or move the reading area`, { beforeWorkers, afterWorkers })
        check(await popupFits('.float-window'), `${width}/${theme}: worker overview fits the viewport`)
        const roundNames = await page.locator('.worker-round-head > strong').allTextContents()
        check(roundNames.includes('回合 1') && roundNames.includes('回合 2') && roundNames.includes('未分类记录'), `${width}/${theme}: workers retain distinct turn and unknown groups`, roundNames)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-worker-rounds.png`) })
        await page.evaluate(() => {
          const { mock } = window.__visual
          for (const task of mock.store.tasks.filter((task) => task.parentTaskId === 'visual-0')) { task.status = 'done'; task.parked = false; mock.fireTaskUpdated(task.id) }
        })
        await page.waitForFunction(() => document.querySelectorAll('.worker-round-active [data-worker-id]').length === 0)
        check(await page.locator('.worker-round-ended [data-worker-id^="feedback-worker-"]').count() === 7, `${width}/${theme}: the final finishing worker also moves into its ended group`)
        check(await page.locator('.detail-main .workers-pane').count() === 0, `${width}/${theme}: no inline worker list consumes content space`)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-workers-ended.png`) })
        await page.locator('[data-worker-id="feedback-worker-5"]').click()
        await page.locator('.worker-pane').waitFor()
        check(await page.locator('.worker-pane').textContent().then((text) => text.includes('Worker result 6')), `${width}/${theme}: selecting a worker reaches its output`)
        check(await page.locator('.worker-overview').count() === 0, `${width}/${theme}: selecting output dismisses the overview`)
        await page.evaluate(() => {
          const { mock, ui } = window.__visual
          ui.dock.close('task:feedback-worker-5', { rootId: 'visual-0' })
          const task = mock.store.tasks.find((task) => task.id === 'visual-0')
          delete task.gitDiff; delete task.gitStat
          mock.fireTaskUpdated(task.id)
        })
        await page.locator('#detail-tab-git').click()
        check(await page.locator('.git-pane').getAttribute('data-snapshot-state') === 'executing', `${width}/${theme}: Git remains accessible before snapshot collection`)
        await page.evaluate(() => { const { mock } = window.__visual; mock.store.tasks.find((task) => task.id === 'visual-0').status = 'done'; mock.fireTaskUpdated('visual-0') })
        await page.waitForSelector('.git-pane[data-snapshot-state=unavailable]')
        check(await page.locator('#detail-tab-git').isEnabled(), `${width}/${theme}: completed tasks without snapshots keep Git access`)
        await page.screenshot({ path: path.join(shots, `${width}-${theme}-git-unavailable.png`) })
      }
    }
    await page.evaluate(() => {
      const now = Date.now()
      window.agentdeck.tasks.events = async () => [
        { seq: 1, ts: now, kind: 'user', text: 'Long-response scroll regression' },
        { seq: 2, ts: now + 1, kind: 'final', text: Array.from({ length: 80 }, (_, i) => `Response paragraph ${i}`).join('\n\n') }
      ]
      window.__visual.ui.navigate('board')
    })
    await page.locator('.board-page').waitFor()
    await page.evaluate(() => window.__visual.ui.openTask('visual-0'))
    await page.locator('#detail-tab-log').click()
    const scrollLog = page.locator('.detail-main .log.chat')
    await scrollLog.evaluate((log) => { log.scrollTop = 0 })
    await page.waitForTimeout(100)
    const promptBefore = await page.locator('.detail-main .bubble.user').evaluate((bubble) => bubble.getBoundingClientRect().top)
    await scrollLog.evaluate((log) => { log.scrollTop = 180 })
    await page.waitForTimeout(100)
    const promptAfter = await page.locator('.detail-main .bubble.user').evaluate((bubble) => bubble.getBoundingClientRect().top)
    check(Math.abs(promptBefore - promptAfter - 180) <= 2, 'Scrolling long responses moves the user bubble by the full scroll distance', { promptBefore, promptAfter })
    await page.screenshot({ path: path.join(shots, '980-dark-user-bubble-scroll.png') })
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
