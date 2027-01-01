import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import path from 'node:path'
import fs from 'node:fs'

const root = path.resolve(import.meta.dirname, '..')
const { outputFiles } = await build({
  stdin: { loader: 'tsx', resolveDir: root, contents: `
    import { createRoot } from 'react-dom/client'
    import { flushSync } from 'react-dom'
    import { MissionControl } from './src/renderer/src/components/mission/MissionControl'
    const app = createRoot(document.getElementById('app'))
    const item = (id,title,status,parentTaskId) => ({id,title,status,parentTaskId,backend:'codex',createdAt:1,agentId:id})
    const tasks = [
      {...item('b','编写组件','running','a'),contextUsage:{usedTokens:20,maxTokens:100}},
      item('c','检查布局','queued','a'), item('a','工作台改造','running'),
      {...item('d','验证设计','done','a'), deliveryHandoff:{state:'pending_review'}},
      item('e','修复导航','running')
    ]
    window.renderTasks = (data = tasks, meetings = []) => flushSync(() => app.render(<MissionControl meetings={meetings} tasks={data} onOpen={id=>window.opened=id} />))
    window.sample = tasks
    window.renderTasks()
  ` },
  define:{'import.meta.url':'"http://office.local/"'},bundle:true, outdir:'out', write:false, jsx:'automatic', platform:'browser', format:'iife'
})
const fixture = `
  let visible = false, notify
  window.agentdeck = {
    agents:{list:async()=>['Astra','疾风','基米','测试喵'].map((name,i)=>({name,id:'abcd'[i]}))},
    attention:{ snapshot:async()=>({visible,pending:[]}), setVisible:async v=>{visible=v;notify(v)},
      onVisibility: cb=>{notify=cb;window.tray=cb;return ()=>{notify=null}}}
  }
`
const js = fixture + ';\n' + outputFiles.find(f=>f.path.endsWith('.js')).text
const html = '<!doctype html><html lang="zh"><body><div id="app"></div></body></html>'
const dom = new JSDOM(html,{pretendToBeVisual:true,runScripts:'outside-only',url:'http://localhost'})
const win = dom.window
win.HTMLDialogElement.prototype.showModal = function(){this.open=true}
win.HTMLDialogElement.prototype.close = function(){this.open=false}
win.matchMedia = () => ({matches:false,addEventListener(){},removeEventListener(){}})
win.eval(js)
const get = selector=>win.document.querySelector(selector)
const tick = ()=>new Promise(resolve=>setTimeout(resolve,30))
const click = async selector=>{assert.ok(get(selector),selector);get(selector).click();await tick()}
await click('[aria-label="全局动态"]')
for(let i=0;i<60 && !get('.company-person');i++) await tick()
assert.equal(win.document.querySelectorAll('.company-person').length,5)
await click('.company-nav button:nth-child(2)')
assert.match(get('dialog').textContent,/办公室 · 工作台改造/)
assert.match(get('dialog').textContent,/疾风/)
assert.match(get('.mission-row:nth-child(2)').parentNode.textContent,/上下文 20%/)
assert.equal(win.document.querySelectorAll('.mission-row').length,5)
const hud = 'header .btn[aria-pressed]'
await click(hud)
assert.equal(get(hud).getAttribute('aria-pressed'),'true')
win.tray(false)
await tick()
assert.equal(get(hud).getAttribute('aria-pressed'),'false')
await click('.stx-pause')
assert.ok(get('.stx.is-paused'))
get('select').value='e'
get('select').dispatchEvent(new win.Event('change',{bubbles:true}))
await tick()
assert.match(get('.stx').textContent,/修复导航/)
await click('.stx button[aria-label^="打开任务"]')
assert.equal(win.opened,'e')
assert.ok(!get('dialog'))
await click('[aria-label="全局动态"]')
await click('.mission-row')
assert.equal(win.opened,'d')
win.renderTasks([])
await click('[aria-label="全局动态"]')
assert.match(get('dialog').textContent,/当前没有活动任务/)
win.close()
console.log('MISSION CONTROL PASSED: team, HUD sync, pause, group selection, task navigation, empty state')
if (process.argv.includes('--visual')) {
  const {chromium}=await import('../out/visual-tools/node_modules/playwright-core/index.mjs')
  const browser=await chromium.launch({channel:'msedge',headless:true})
  try {
    const page=await browser.newPage()
    page.setDefaultTimeout(12000)
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.on('console',msg=>{ if(msg.type()==='error') errors.push(msg.text().slice(0,240)) })
    const glb=fs.readFileSync(path.join(root,'src/renderer/src/components/station/office/avatar-assets/office-avatar.glb'))
    await page.route('http://office.local/**',route=>route.fulfill(route.request().url().includes('.glb')?
      {contentType:'model/gltf-binary',body:glb}:{contentType:'text/html',body:html}))
    await page.goto('http://office.local/')
    await page.addStyleTag({content:fs.readFileSync(path.join(root,'src/renderer/src/tokens.css'),'utf8') + outputFiles.find(f=>f.path.endsWith('.css')).text})
    await page.addScriptTag({content:js})
    await page.click('[aria-label="全局动态"]')
    await page.waitForSelector('canvas[data-ready]',{timeout:14000})
    for(const width of [1440,950,390]){
      await page.setViewportSize({width,height:820})
      await page.evaluate(light=>document.documentElement.classList.toggle('light',light),width===390)
      await page.waitForTimeout(350)
      if (width===1440) {
        const stage=page.locator('.office-stage')
        const canvas=page.locator('.office canvas')
        await stage.screenshot({path:path.join(root,'out/office-team.png')})
        const before=await canvas.screenshot()
        await page.waitForTimeout(250)
        assert.ok(!before.equals(await canvas.screenshot()),'live employee motion')
        await page.click('.stx-pause')
        await page.waitForTimeout(250)
        const still=await canvas.screenshot()
        await page.waitForTimeout(180)
        assert.ok(still.equals(await canvas.screenshot()),'paused scene stable')
        const box=await canvas.boundingBox()
        await page.mouse.move(box.x+box.width/2,box.y+box.height/2)
        await page.mouse.down()
        await page.mouse.move(box.x+box.width*0.36,box.y+box.height*0.65,{steps:4})
        await page.mouse.up()
        assert.ok(!still.equals(await canvas.screenshot()),'drag rotates view')
        assert.equal(await page.evaluate(()=>window.opened),undefined)
        await page.click('[aria-label="放大"]')
        await page.click('[title="依次近看员工"]')
        await stage.screenshot({path:path.join(root,'out/office-close.png')})
        await page.click('[title="依次近看员工"]')
        await page.click('[title="依次近看员工"]')
        await stage.screenshot({path:path.join(root,'out/office-back.png')})
        await page.click('[aria-label="恢复全景"]')
        await page.click('.stx-pause')
      }
      await page.locator('dialog').screenshot({path:path.join(root,'out/mission-'+width+'.png')})
      assert.ok(await page.locator('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth+1))
    }
    await page.locator('.stx button[aria-label^="打开任务：编写组件"]').first().click()
    assert.equal(await page.evaluate(()=>window.opened),'b')
    // More than six people, real mesh picking, lifecycle and context loss.
    await page.click('[aria-label="全局动态"]')
    await page.waitForSelector('canvas[data-ready]')
    await page.setViewportSize({width:1440,height:960})
    await page.click('[aria-label="编辑造型：Astra"]')
    await page.click('[data-preset="studio_03"]')
    await page.waitForTimeout(380)
    await page.screenshot({path:path.join(root,'out/company-editor.png')})
    await page.click('.outfit-save')
    await page.click('[aria-label="编辑造型：Astra"]')
    assert.equal(await page.getAttribute('[data-preset="studio_03"]','aria-pressed'),'true')
    await page.click('[data-preset="studio_01"]')
    await page.getByRole('button',{name:'取消',exact:true}).click()
    await page.click('[aria-label="恢复全景"]')
    await page.evaluate(()=>{
      const t=window.sample
      window.renderTasks([...t,...Array.from({length:20},(_,i)=>({...t[0],id:'z'+i,agentId:'z'+String(i).padStart(2,'0'),title:'队员'+i}))])
    })
    await page.waitForFunction(()=>document.querySelectorAll('.office-label').length===24)
    await page.waitForTimeout(500)
    await page.locator('.office-stage').screenshot({path:path.join(root,'out/company-24.png')})
    await page.selectOption('[aria-label="办公楼层"]','1')
    await page.waitForFunction(()=>document.querySelectorAll('.office-label').length===1)
    assert.match(await page.locator('.office-label').getAttribute('title'),/队员19/)
    await page.selectOption('[aria-label="办公楼层"]','0')
    await page.waitForFunction(()=>document.querySelectorAll('.office-label').length===24)
    await page.evaluate(()=>window.renderTasks())
    await page.waitForFunction(()=>document.querySelectorAll('.office-label').length===5)
    await page.click('[title="依次近看员工"]')
    await page.waitForTimeout(250)
    await page.locator('.office canvas').click()
    assert.equal(await page.evaluate(()=>window.opened),'a')
    await page.click('[aria-label="全局动态"]')
    await page.click('[aria-label="编辑造型：Astra"]')
    assert.equal(await page.getAttribute('[data-preset="studio_03"]','aria-pressed'),'true','cancel retains saved look')
    await page.getByRole('button',{name:'取消',exact:true}).click()
    await page.evaluate(()=>window.renderTasks(window.sample,[{id:'test',status:'active',participants:[{agentId:'a'},{agentId:'b'}]}]))
    await page.locator('.company-name').filter({hasText:'会议中'}).first().click()
    assert.equal(await page.evaluate(()=>window.opened),'meeting:test')
    await page.evaluate(()=>window.renderTasks())
    await page.emulateMedia({reducedMotion:'reduce'})
    await page.click('[aria-label="全局动态"]')
    const reduced=page.locator('canvas[data-ready]')
    await reduced.waitFor()
    const single=await reduced.screenshot()
    await page.waitForTimeout(220)
    assert.ok(single.equals(await reduced.screenshot()),'reduced motion freezes the scene')
    await page.evaluate(()=>window.renderTasks(window.sample.map(t=>t.id==='a'?{...t,status:'failed',endedAt:Date.now()}:t)))
    await page.waitForSelector('.office-label.is-failed')
    assert.ok(!single.equals(await reduced.screenshot()),'static pose still follows task updates')
    await reduced.evaluate(el=>el.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext())
    await page.waitForSelector('.company-name')
    assert.equal(await page.locator('.office canvas').count(),0)
    await page.locator('.company-name').first().click()
    assert.equal(await page.evaluate(()=>window.opened),'a')
    assert.deepEqual(errors,[])
    console.log('MISSION BROWSER PASSED')
  } finally { await browser.close() }
}
process.exit(0)
