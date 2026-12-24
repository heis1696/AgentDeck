#!/usr/bin/env node
/**
 * 团队会议 v3 逐屏对比截图：原型与成品各截一张，再拼一张左右并排图。
 * 1440×900 明暗各一套（13 屏 + 评审文档的「问题」「对照原稿」）；900×900 覆盖轮流聊、评审文档、新建点子会。
 *
 * 用法：node scripts/shot-meeting-room.mjs [--out 目录] [--only 屏名,屏名]
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { openBrowser, root, serveFixture, sleep, until } from './fixtures/meeting-room-browser.mjs'

const argument = (name, fallback) => {
  const at = process.argv.indexOf(name)
  return at > 0 ? process.argv[at + 1] : fallback
}
const out = path.resolve(argument('--out', 'C:/tmp/meeting-v3-shots'))
const only = argument('--only', '')?.split(',').filter(Boolean)
const prototype = pathToFileURL(path.join(root, 'docs/plan/meeting-v3-prototype.html')).href

const SCREENS = ['新建点子会', '先问你', '第一轮', '停下等你', '轮流聊', '看执行过程', '有人卡住', '看一遍', '点子会结束', '新建评审会', '评审文档', '评审结束', '评审代码', '评审文档-问题', '评审文档-对照原稿']
const NARROW = ['轮流聊', '评审文档', '新建点子会']

/** 原型只留会议界面本身：切换条、应用外壳、窗口页签不属于产品界面 */
const STRIP = `(() => { const style = document.createElement('style'); style.textContent = '.proto,.rail,.tabs{display:none!important}.app{grid-template-columns:minmax(0,1fr)!important;border:0!important}.win{grid-template-rows:minmax(0,1fr)!important}'; document.head.append(style); dispatchEvent(new Event('resize')) })()`

const server = await serveFixture('meeting-room-shot', 'scripts/fixtures/meeting-room-harness.tsx')
const browser = await openBrowser()
await fs.mkdir(out, { recursive: true })
const { evaluate } = browser

async function shootPrototype(screen, theme, file) {
  const [name, tab] = screen.split('-')
  await browser.goto(`${prototype}${theme === 'light' ? '?theme=light' : ''}#${encodeURIComponent(name)}`)
  await evaluate(STRIP)
  // 原型按脚本切屏时已滚到底并画好索引线；去掉外壳后高度变了，重新滚一次
  await evaluate(`(() => { const chat = document.querySelector('#chat'); if (chat && !document.querySelector('#meet').hidden) { chat.scrollTop = 1e6; dispatchEvent(new Event('resize')) } })()`)
  if (tab) await evaluate(`[...document.querySelectorAll('[data-tab]')].find((button) => button.textContent.startsWith(${JSON.stringify(tab)})).click()`)
  if (name === '评审文档' && (await evaluate('innerWidth')) < 980) await evaluate(`document.querySelector('[data-pane=doc]:is(button)').click()`)
  await sleep(350)
  await browser.screenshot(file)
}

async function shootProduct(screen, theme, width, file) {
  const [name, tab] = screen.split('-')
  await browser.goto(`${server.url}?screen=${encodeURIComponent(name)}&theme=${theme}`)
  if (name.startsWith('新建')) {
    await until(() => evaluate('document.querySelectorAll(".mc-p").length === 4'), `${name} members`)
  } else {
    await until(() => evaluate('!!document.querySelector(".mr .side-dock")'), `${name} mounted`)
    if (name !== '先问你') await until(() => evaluate('!!document.querySelector(".mr-ent") && !!document.querySelector(".mr-msg")'), `${name} data`)
    await sleep(150)
    // 原型里预置的几种状态，在成品里走真实交互得到
    if (name === '轮流聊' || name === '有人卡住') {
      if (name === '轮流聊' && width >= 980) await evaluate(`[...document.querySelectorAll('.mr-chip[data-hit=throw]')].pop().click()`)
    }
    if (name === '看一遍') await evaluate(`[...document.querySelectorAll('.mr-chip[data-hit=net]')].pop().click()`)
    if (name === '看执行过程') {
      await evaluate(`document.querySelector('.mr-seat[data-who=mr_g]').click()`)
      await until(() => evaluate('document.querySelectorAll(".mr-log li").length >= 3'), 'member log')
      await evaluate(`window.__room.doc('room_5', '')`)
    }
    if (tab) {
      await evaluate(`[...document.querySelectorAll('[data-doc-tab]')].find((button) => button.textContent.startsWith(${JSON.stringify(tab)})).click()`)
    }
    if (width < 980 && name === '评审文档') await evaluate(`[...document.querySelectorAll('.mr-panes button')].pop().click()`)
    // 定位条目后回到原型那一屏的滚动位置
    await sleep(150)
    if (name === '看一遍') await evaluate(`(() => { const doc = document.querySelector('.mr-doc'); doc.scrollTop = doc.scrollHeight - doc.clientHeight - 20 })()`)
  }
  await evaluate('document.activeElement?.blur()')
  await sleep(350)
  await browser.screenshot(file)
}

async function compose(left, right, target, width, height) {
  const data = async (file) => `data:image/png;base64,${(await fs.readFile(file)).toString('base64')}`
  await browser.viewport(width * 2 + 8, height + 28)
  await browser.goto('about:blank')
  const html = `<style>body{margin:0;background:#ff00aa;font:14px sans-serif}div{display:flex;gap:8px}figure{margin:0;width:${width}px}figcaption{height:28px;line-height:28px;background:#222;color:#fff;text-align:center}img{display:block;width:${width}px;height:${height}px}</style><div><figure><figcaption>原型</figcaption><img src="${await data(left)}"></figure><figure><figcaption>成品</figcaption><img src="${await data(right)}"></figure></div>`
  await evaluate(`document.open(); document.write(${JSON.stringify(html)}); document.close()`)
  await until(() => evaluate('[...document.images].length === 2 && [...document.images].every((image) => image.complete && image.naturalWidth)'), 'compose images')
  await sleep(120)
  await browser.screenshot(target)
}

try {
  const jobs = []
  for (const theme of ['dark', 'light']) {
    for (const screen of SCREENS) jobs.push({ screen, theme, width: 1440 })
    for (const screen of NARROW) jobs.push({ screen, theme, width: 900 })
  }
  for (const { screen, theme, width } of jobs) {
    if (only?.length && !only.includes(screen)) continue
    const height = 900
    const base = path.join(out, `${screen}-${theme}-${width}`)
    await browser.viewport(width, height)
    await shootPrototype(screen, theme, `${base}-原型.png`)
    await shootProduct(screen, theme, width, `${base}-成品.png`)
    await compose(`${base}-原型.png`, `${base}-成品.png`, `${base}-对比.png`, width, height)
    console.log(`SHOT ${screen} ${theme} ${width}`)
  }
  if (browser.errors.length) {
    console.log(`页面错误：\n${[...new Set(browser.errors)].join('\n')}`)
    process.exitCode = 1
  }
} finally {
  await browser.close()
  await server.close()
}
