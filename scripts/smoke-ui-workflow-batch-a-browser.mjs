import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { build } from 'vite'
import react from '@vitejs/plugin-react'

const root = path.resolve(import.meta.dirname, '..')
const output = path.join(root, 'out', 'ui-workflow-batch-a-browser')
const source = path.join(root, 'out', 'ui-workflow-batch-a-browser-source')
await fs.mkdir(source, { recursive: true })
await fs.writeFile(path.join(source, 'index.html'), '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentDeck workflow smoke</title></head><body><div id="root"></div><script type="module" src="../../scripts/fixtures/ui-workflow-batch-a-browser.ts"></script></body></html>')
await build({ configFile: false, root: source, plugins: [react()], base: '/', logLevel: 'warn', build: { outDir: output, emptyOutDir: true } })

const server = createServer(async (request, response) => {
  try {
    const requestPath = new URL(request.url ?? '/', 'http://localhost').pathname
    const file = path.resolve(output, requestPath === '/' ? 'index.html' : `.${requestPath}`)
    if (!file.startsWith(output + path.sep)) { response.writeHead(403).end(); return }
    response.setHeader('Content-Type', file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.js') ? 'text/javascript' : 'text/css')
    response.end(await fs.readFile(file))
  } catch { response.writeHead(404).end() }
})
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
const port = server.address().port
const playwrightRoot = await fs.access(path.join(root, 'out', 'visual-tools', 'node_modules', 'playwright-core', 'index.mjs')).then(() => path.join(root, 'out', 'visual-tools', 'node_modules', 'playwright-core', 'index.mjs')).catch(() => path.join(root, '..', '..', 'out', 'visual-tools', 'node_modules', 'playwright-core', 'index.mjs'))
const { chromium } = await import(pathToFileURL(playwrightRoot).href)
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const page = await browser.newPage({ viewport: { width: 980, height: 560 }, deviceScaleFactor: 1, reducedMotion: 'reduce' })
const screenshots = path.join(root, 'gui-test-screenshots', 'workflow-batch-a-browser')
await fs.mkdir(screenshots, { recursive: true })
const errors = []
page.on('pageerror', (error) => errors.push(error.message))
try {
  await page.goto(`http://127.0.0.1:${port}`)
  await page.locator('.agent-picker-trigger').waitFor()
  const home = await page.evaluate(() => {
    const prompt = document.querySelector('.workspace-prompt').getBoundingClientRect()
    const workspace = document.querySelector('.workspace').getBoundingClientRect()
    const recent = document.querySelector('.issue-recent').getBoundingClientRect()
    return { prompt, workspace, recent, viewport: { width: innerWidth, height: innerHeight } }
  })
  assert.ok(home.prompt.top >= home.workspace.top - 1 && home.prompt.bottom <= home.viewport.height + 1, `composer is reachable at 980x560: ${JSON.stringify(home)}`)
  assert.ok(home.recent.top > home.prompt.bottom, `recent tasks follow the composer: ${JSON.stringify(home)}`)
  await page.screenshot({ path: path.join(screenshots, '980-dark-issue-home.png') })

  const trigger = page.locator('.agent-picker-trigger')
  await trigger.click()
  await page.locator('.agent-picker-search input').waitFor()
  assert.equal(await page.locator('.agent-picker-option').count(), 20, 'browser picker keeps all 20 non-Forge Agents')
  const firstMenu = await page.locator('.agent-picker-menu').evaluate((menu) => {
    const popup = menu.getBoundingClientRect()
    const selected = menu.querySelector('[aria-selected="true"]')
    const selectedRect = selected.getBoundingClientRect()
    const options = menu.querySelector('.agent-picker-options').getBoundingClientRect()
    return { popup, selectedRect, options, viewport: { width: innerWidth, height: innerHeight }, selectedVisible: selectedRect.top >= options.top - 1 && selectedRect.bottom <= options.bottom + 1 }
  })
  assert.ok(firstMenu.popup.left >= 0 && firstMenu.popup.right <= 980 && firstMenu.popup.top >= 0 && firstMenu.popup.bottom <= 560, `picker stays inside 980x560: ${JSON.stringify(firstMenu)}`)
  assert.ok(firstMenu.selectedVisible, `selected Agent opens in view: ${JSON.stringify(firstMenu)}`)
  for (let i = 0; i < 19; i++) await page.locator('.agent-picker-search input').press('ArrowDown')
  const activeMenu = await page.locator('.agent-picker-menu').evaluate((menu) => {
    const item = menu.querySelector('.agent-picker-option.active').getBoundingClientRect()
    const options = menu.querySelector('.agent-picker-options')
    const bounds = options.getBoundingClientRect()
    return { item, bounds, scrollTop: options.scrollTop, visible: item.top >= bounds.top - 1 && item.bottom <= bounds.bottom + 1 }
  })
  assert.ok(activeMenu.scrollTop > 0 && activeMenu.visible, `active Agent stays visible while navigating: ${JSON.stringify(activeMenu)}`)
  await page.locator('.agent-picker-search input').press('Enter')
  await page.waitForTimeout(50)
  assert.strictEqual(await page.evaluate(() => document.activeElement?.classList.contains('agent-picker-trigger')), true, 'picker returns focus to trigger')
  await trigger.click()
  const selectedAfter = await page.locator('.agent-picker-option[aria-selected="true"]').evaluate((item) => {
    const optionList = item.closest('.agent-picker-options').getBoundingClientRect()
    const selected = item.getBoundingClientRect()
    return { optionList, selected, visible: selected.top >= optionList.top - 1 && selected.bottom <= optionList.bottom + 1, active: item.classList.contains('active') }
  })
  assert.ok(selectedAfter.visible && selectedAfter.active, `reopened picker tracks current selection: ${JSON.stringify(selectedAfter)}`)
  await page.keyboard.press('Escape')

  await page.setViewportSize({ width: 360, height: 360 })
  await trigger.click()
  const narrow = await page.locator('.agent-picker-menu').evaluate((menu) => { const r = menu.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: innerWidth, height: innerHeight } })
  assert.ok(narrow.left >= 0 && narrow.right <= narrow.width && narrow.top >= 0 && narrow.bottom <= narrow.height, `picker stays inside narrow viewport: ${JSON.stringify(narrow)}`)
  await page.screenshot({ path: path.join(screenshots, '360-dark-agent-picker.png') })
  await page.keyboard.press('Escape')

  await page.setViewportSize({ width: 1200, height: 800 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.evaluate(() => window.__workflow.ui.quickCreate.open())
  await page.locator('.qc-dialog').waitFor()
  await page.waitForTimeout(260)
  const qcTransform = await page.evaluate(() => getComputedStyle(document.querySelector('.qc-dialog')).transform)
  assert.strictEqual(qcTransform, 'none', `QuickCreateModal dialog has no lingering transform: ${qcTransform}`)

  const assertAnchoredMenu = async ({ triggerSelector, menuSelector, itemSelector, gap, label }) => {
    const info = await page.evaluate(({ triggerSelector, menuSelector, itemSelector }) => {
      const triggerEl = document.querySelector(triggerSelector)
      const menuEl = document.querySelector(menuSelector)
      const itemEl = menuEl?.querySelector(itemSelector)
      if (!triggerEl || !menuEl || !itemEl) return null
      const trigger = triggerEl.getBoundingClientRect()
      const menu = menuEl.getBoundingClientRect()
      const item = itemEl.getBoundingClientRect()
      const hitX = Math.round(item.left + item.width / 2)
      const hitY = Math.round(item.top + item.height / 2)
      const hit = document.elementFromPoint(hitX, hitY)
      return {
        trigger: { left: trigger.left, top: trigger.top, bottom: trigger.bottom },
        menu: { left: menu.left, right: menu.right, top: menu.top, bottom: menu.bottom },
        viewport: { width: innerWidth, height: innerHeight },
        hitMatched: !!hit?.closest(itemSelector),
        hitTag: hit ? `${hit.tagName}.${String(hit.className)}` : null
      }
    }, { triggerSelector, menuSelector, itemSelector })
    assert.ok(info, `${label}: trigger/menu/item must exist`)
    assert.ok(
      info.menu.left >= 0 && info.menu.right <= info.viewport.width && info.menu.top >= 0 && info.menu.bottom <= info.viewport.height,
      `${label}: menu fits inside viewport: ${JSON.stringify(info)}`
    )
    assert.ok(Math.abs(info.menu.left - info.trigger.left) <= 2, `${label}: menu left aligns with trigger: ${JSON.stringify(info)}`)
    const anchoredBelow = Math.abs(info.menu.top - (info.trigger.bottom + gap)) <= 2
    const anchoredAbove = Math.abs(info.menu.bottom - (info.trigger.top - gap)) <= 2
    assert.ok(anchoredBelow || anchoredAbove, `${label}: menu vertical edge anchors to trigger (gap=${gap}): ${JSON.stringify(info)}`)
    assert.ok(info.hitMatched, `${label}: first item is visible and hittable via elementFromPoint: ${JSON.stringify(info)}`)
  }

  // Task mode (default)
  await page.locator('.qc-dialog .agent-picker-trigger').click()
  await page.locator('.qc-dialog .agent-picker-menu').waitFor()
  await assertAnchoredMenu({
    triggerSelector: '.qc-dialog .agent-picker-trigger',
    menuSelector: '.qc-dialog .agent-picker-menu',
    itemSelector: '.agent-picker-option.active',
    gap: 5,
    label: 'QuickCreate task AgentPicker'
  })
  await page.locator('.qc-dialog .agent-picker-option.active').click()
  assert.equal(await page.locator('.qc-dialog .agent-picker-menu').count(), 0, 'QuickCreate AgentPicker closes after selection')
  assert.equal(await page.locator('.qc-dialog').count(), 1, 'QuickCreateModal stays open after Agent selection')

  await page.locator('.qc-dialog .workspace-switcher').click()
  await page.locator('.qc-dialog .ws-menu').waitFor()
  await assertAnchoredMenu({
    triggerSelector: '.qc-dialog .workspace-switcher',
    menuSelector: '.qc-dialog .ws-menu',
    itemSelector: '.ws-menu-item',
    gap: 6,
    label: 'QuickCreate task WorkspaceSwitcher'
  })
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.qc-dialog .ws-menu').count(), 0, 'QuickCreate WorkspaceSwitcher closes on Escape')
  assert.equal(await page.locator('.qc-dialog').count(), 1, 'QuickCreateModal stays open after WorkspaceSwitcher Escape')

  await page.locator('.qc-dialog .workspace-prompt').focus()
  await page.locator('.qc-dialog .workspace-prompt').fill('@')
  await page.locator('.qc-dialog .file-menu').waitFor()
  await page.waitForTimeout(180)
  await assertAnchoredMenu({
    triggerSelector: '.qc-dialog .workspace-prompt',
    menuSelector: '.qc-dialog .file-menu',
    itemSelector: '.file-menu-item',
    gap: 6,
    label: 'QuickCreate task WorkspaceFileMenu'
  })
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.qc-dialog .file-menu').count(), 0, 'QuickCreate WorkspaceFileMenu closes on Escape')
  assert.equal(await page.locator('.qc-dialog').count(), 1, 'QuickCreateModal stays open after WorkspaceFileMenu Escape')
  await page.locator('.qc-dialog .workspace-prompt').fill('')
  assert.equal(await page.locator('.qc-dialog .file-menu').count(), 0, 'QuickCreate WorkspaceFileMenu closes when @ token cleared')

  // Goal mode (目标模式)
  await page.locator('.qc-dialog [role="tab"]', { hasText: '目标模式' }).click()
  await page.locator('.qc-dialog .agent-picker-trigger').click()
  await page.locator('.qc-dialog .agent-picker-menu').waitFor()
  await assertAnchoredMenu({
    triggerSelector: '.qc-dialog .agent-picker-trigger',
    menuSelector: '.qc-dialog .agent-picker-menu',
    itemSelector: '.agent-picker-option.active',
    gap: 5,
    label: 'QuickCreate goal AgentPicker'
  })
  await page.keyboard.press('Escape')

  await page.locator('.qc-dialog .workspace-switcher').click()
  await page.locator('.qc-dialog .ws-menu').waitFor()
  await assertAnchoredMenu({
    triggerSelector: '.qc-dialog .workspace-switcher',
    menuSelector: '.qc-dialog .ws-menu',
    itemSelector: '.ws-menu-item',
    gap: 6,
    label: 'QuickCreate goal WorkspaceSwitcher'
  })
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.qc-dialog').count(), 0, 'QuickCreateModal closes on Escape')

  // Workbench stage polish checks: running dot ring, header icon alignment, composer scrollbar clip, user->agent divider, running hint
  await page.evaluate(() => {
    const t = window.__workflow.mock.store.tasks[0]
    t.status = 'running'
    window.__workflow.mock.fireTaskUpdated(t.id)
    window.__workflow.ui.openTask(t.id)
  })
  await page.locator('.wb-stage-head').waitFor()
  await page.locator('.rail-live-dot').waitFor()
  await page.locator('.wb-stage-compose .followup textarea').fill(Array.from({ length: 18 }, (_, i) => `line ${i + 1}`).join('\n'))
  await page.waitForTimeout(80)

  const stageCheck = await page.evaluate(() => {
    const dot = document.querySelector('.rail-live-dot')
    const dotRect = dot.getBoundingClientRect()
    const ringStyle = getComputedStyle(dot, '::after')

    const pills = [...document.querySelectorAll('.wb-inspector-rail .wb-drawer-pill')].map((pill) => {
      const svg = pill.querySelector('svg')?.getBoundingClientRect()
      const label = pill.querySelector('.wb-rail-tab-label')?.getBoundingClientRect()
      const pillRect = pill.getBoundingClientRect()
      const btnCenterX = pillRect.left + pillRect.width / 2
      return {
        text: pill.textContent?.trim(),
        svgCenterOffsetX: svg ? Math.abs((svg.left + svg.width / 2) - btnCenterX) : 99,
        labelCenterOffsetX: label ? Math.abs((label.left + label.width / 2) - btnCenterX) : 99,
        stackedVertically: Boolean(svg && label && label.top >= svg.bottom - 1)
      }
    })
    const moreBtn = document.querySelector('.wb-stage-actions .action-menu-trigger')
    const moreRect = moreBtn?.getBoundingClientRect()
    const moreSvg = moreBtn?.querySelector('svg')?.getBoundingClientRect()
    const moreOffset = moreRect && moreSvg ? Math.abs((moreSvg.top + moreSvg.height / 2) - (moreRect.top + moreRect.height / 2)) : 99

    const row = document.querySelector('.wb-stage-compose .followup .followup-row')
    const textarea = document.querySelector('.wb-stage-compose .followup textarea')
    const rowStyle = getComputedStyle(row)
    const rowRect = row.getBoundingClientRect()
    const taRect = textarea.getBoundingClientRect()
    const liveHint = document.querySelector('.followup-hint .is-live')?.textContent?.trim() ?? null

    const userBubble = document.querySelector('.log.chat .turn > .bubble.user')
    const afterUser = userBubble?.nextElementSibling
    const userRect = userBubble?.getBoundingClientRect()
    const afterRect = afterUser?.getBoundingClientRect()
    const afterStyle = afterUser ? getComputedStyle(afterUser) : null

    return {
      dot: { w: dotRect.width, h: dotRect.height },
      ring: { top: ringStyle.top, left: ringStyle.left, right: ringStyle.right, bottom: ringStyle.bottom, boxSizing: ringStyle.boxSizing },
      pills,
      moreOffset,
      composer: {
        overflow: rowStyle.overflow,
        hasScroll: textarea.scrollHeight > textarea.clientHeight,
        topInset: taRect.top - rowRect.top,
        rightInset: rowRect.right - taRect.right
      },
      liveHint,
      divider: afterStyle && userRect && afterRect ? {
        borderTopWidth: afterStyle.borderTopWidth,
        gapFromUser: afterRect.top - userRect.bottom,
        paddingTop: parseFloat(afterStyle.paddingTop)
      } : null
    }
  })

  assert.ok(Math.round(stageCheck.dot.w) === 8 && Math.round(stageCheck.dot.h) === 8, `rail-live-dot is even 8x8: ${JSON.stringify(stageCheck.dot)}`)
  assert.deepEqual(stageCheck.ring, { top: '0px', left: '0px', right: '0px', bottom: '0px', boxSizing: 'border-box' }, `rail-live-dot::after is concentric: ${JSON.stringify(stageCheck.ring)}`)
  assert.ok(stageCheck.pills.length >= 4, `inspector rail renders >= 4 tabs: ${stageCheck.pills.length}`)
  for (const pill of stageCheck.pills) {
    assert.ok(pill.svgCenterOffsetX <= 1.5 && pill.labelCenterOffsetX <= 1.5 && pill.stackedVertically, `inspector rail tab ${pill.text} icon & label horizontally centered and stacked: ${JSON.stringify(pill)}`)
  }
  assert.ok(stageCheck.moreOffset <= 1.5, `action-menu-trigger icon centered: ${stageCheck.moreOffset}`)
  assert.strictEqual(stageCheck.composer.overflow, 'hidden', 'followup-row clips corners with overflow:hidden')
  assert.ok(stageCheck.composer.hasScroll && stageCheck.composer.topInset > 6 && stageCheck.composer.rightInset > 3, `textarea scrollbar stays inside rounded frame: ${JSON.stringify(stageCheck.composer)}`)
  assert.strictEqual(stageCheck.liveHint, '执行中', `running task composer hint shows 执行中: ${stageCheck.liveHint}`)
  assert.ok(stageCheck.divider && stageCheck.divider.borderTopWidth === '1px' && stageCheck.divider.gapFromUser + stageCheck.divider.paddingTop > 20, `user bubble has divider & breathing space before next block: ${JSON.stringify(stageCheck.divider)}`)

  assert.deepEqual(errors, [], `browser renderer has no exceptions: ${JSON.stringify(errors)}`)
  console.log(JSON.stringify({ screenshots, checks: 23, errors }, null, 2))
} finally {
  await browser.close()
  await new Promise((resolve) => server.close(resolve))
}
