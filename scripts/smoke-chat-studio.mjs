import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import electron from 'electron'

const output = path.resolve('out/smoke-chat-studio')
mkdirSync(output, { recursive: true })
const styles = readFileSync('src/renderer/src/main.tsx', 'utf8').match(/^import '.+\.css'$/gm).join('\n')
await build({
  stdin: { loader: 'tsx', resolveDir: path.resolve('src/renderer/src'), contents: `${styles}
    import { createRoot } from 'react-dom/client'
    import { TurnTimeline } from './components/task/TurnTimeline'
    import { TaskComposer } from './components/task/TaskComposer'
    import { SideDock } from './ui/SideDock'
    import { ui } from './ui/interaction-center'
    import { chatResource } from './utils/chatResource'
    const task = { id:'child', backend:'codex', status:'done', workdir:'D:/base', worktree:{path:'D:/work'} }
    const work = [{kind:'tool',seq:1,ts:Date.now(),text:'读取',data:{phase:'started',args:'src/export.ts:2'}}]
    const turn = {userText:'看一下导出脚本，给我一张预览图和对应的文档链接。',sysNotes:[],startedAt:Date.now(),done:true,
      items:[{type:'work',work},{type:'final',text:window.message}]}
    window.inspectChat = { ui, chatResource }
    createRoot(document.querySelector('#root')).render(<div className="detail detail-page wb-shell" style={{height:'100vh',width:'100%'}}>
      <main className="wb-stage"><div className="wb-stage-body"><TurnTimeline task={task} agentName="Astra" turns={[turn]} following={true}
        logRef={{current:null}} dockRootId="root" onScroll={()=>{}} onNavigate={()=>{}} activeNav={0}/></div>
        <TaskComposer rootId="root" rootWorkdir="D:/work" rootStatus="done" rootBackend="codex" rootPendingFollowUps={[]} skills={[]} agents={[]} />
      </main><SideDock taskId="root" tasks={[]} onOpen={()=>{}} /></div>)
  ` },
  outfile: path.join(output, 'studio.js'), bundle: true, jsx: 'automatic', platform: 'browser', format: 'iife',
  define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.woff2': 'file', '.woff': 'file' }
})
const message = [
  '已调整导出尺寸，图片会保留原始比例。',
  '`D:\\work\\src\\export.ts:24:3`　![封面](assets/cover%20image.png)　[查看文档](https://example.org/docs)',
  '```typescript\nconst size = { width: 1440, height: 960 }\nawait exportCover(size)\n```',
  '相关文件 [配置](app.ts:4) 和 docs/guide.md。',
  '不存在的 `src/gone.ts`、[旧文档](docs/gone.md)、gone.css，省略前缀的 `guide.md`，稍后删除的 `temp.ts`。'
].join('\n\n')
writeFileSync(path.join(output, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="studio.css"><div id="root"></div><script>
  window.message=${JSON.stringify(message)}; window.calls=[];
  const canvas=document.createElement('canvas'); canvas.width=1440; canvas.height=960;
  const ctx=canvas.getContext('2d'); const sky=ctx.createLinearGradient(0,0,0,960);sky.addColorStop(0,'#91b9df');sky.addColorStop(1,'#fff0cf');
  ctx.fillStyle=sky;ctx.fillRect(0,0,1440,960);ctx.fillStyle='#ffe5ac';ctx.beginPath();ctx.arc(955,344,94,0,Math.PI*2);ctx.fill();
  for(const [x,y,color] of [[0,320,'#38788c'],[1440,210,'#154957']]){ctx.fillStyle=color;ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(x,960);ctx.lineTo(1440-x,960);ctx.fill()}
  window.agentdeck={openWebPreview:async url=>calls.push(['web',url]),openPath:async url=>calls.push(['external',url]),workspace:{resolveLinks:async (dir,files)=>files.map(file=>/gone/.test(file)||window.removed===file?null:{workdir:dir,path:file==='guide.md'?'docs/guide.md':file}),readFile:async (dir,file)=>{
    calls.push([dir,file]);return file.endsWith('.png')?{ok:true,image:{mime:'image/png',base64:canvas.toDataURL().split(',')[1]}}:{ok:true,content:Array.from({length:50},(_,index)=>'const line'+(index+1)+' = '+index).join('\\n')}
  }}};
</script><script src="studio.js"></script></html>`)

async function run() {
  const { app, BrowserWindow } = require('electron')
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  app.setPath('userData', process.env.STUDIO_DATA)
  await app.whenReady()
  const win = new BrowserWindow({ width: 1240, height: 810, useContentSize: true, show: false, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true } })
  win.webContents.on('console-message', (_event, level, message) => { if (level >= 2) console.log(message) })
  const evaluate = (code) => win.webContents.executeJavaScript(code)
  const wait = async (code) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await evaluate(code)) return
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`等待超时 ${code} ${await evaluate('document.body.innerText.slice(0,400)')}`)
  }
  const capture = async (name) => {
    await new Promise((resolve) => setTimeout(resolve, 500))
    fs.writeFileSync(`${__dirname}/${name}.png`, (await win.webContents.capturePage()).toPNG())
  }
  await win.loadFile(`${__dirname}/index.html`)
  await wait('!!document.querySelector(".chat-code-open")')
  await evaluate(`window.pick=(name)=>[...document.querySelectorAll('.chat-resource')].find(element=>element.textContent===name);void 0`)
  assert.deepEqual(await evaluate('calls'), [])
  for (const address of ['../foo.ts', 'D:/work2/app.ts', 'file:///D:/other/doc.md', '%2e%2e/secret.txt', 'javascript:alert(1)']) {
    assert.equal(await evaluate(`inspectChat.chatResource(${JSON.stringify(address)},'D:/work',true)`), null)
  }
  assert.ok(await evaluate(`!!pick('配置') && !!pick('docs/guide.md') && !!pick('src/export.ts:2')`))
  await wait(`!!pick('配置') && !!pick('temp.ts')`)
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.chat-resource')].map(el=>el.textContent).filter(text=>/gone|旧文档/.test(text))`), [], '不存在的文件不能显示成链接')
  assert.ok(await evaluate(`document.body.innerText.includes('src/gone.ts') && document.body.innerText.includes('旧文档') && document.body.innerText.includes('gone.css')`), '未命中保留原文')
  assert.match(await evaluate(`pick('guide.md').title`), /docs\/guide\.md/)
  await evaluate(`window.removed='temp.ts';pick('temp.ts').click()`)
  await wait(`!pick('temp.ts')`)
  assert.equal(await evaluate(`Object.values(inspectChat.ui.getState().docks).flatMap(dock=>dock.items).length`), 0, '点击时已删除的文件不打开空预览')
  await evaluate(`pick('查看文档').click();pick('查看文档').dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true}))`)
  await wait(`document.querySelector('.pv-web-frame')?.getAttribute('src')==='https://example.org/docs'`)
  await evaluate(`document.querySelector('[aria-label*="独立网页窗口"]').click()`)
  assert.deepEqual(await evaluate('calls'), [['external','https://example.org/docs'],['web','https://example.org/docs']])
  await evaluate(`document.querySelector('.chat-resource code').click()`)
  await wait(`!!document.querySelector('.code-line.is-jump[data-code-line="23"]')`)
  assert.deepEqual(await evaluate('calls.at(-1)'), ['D:/work', 'src/export.ts'])
  assert.ok(await evaluate(`document.querySelector('.code-line-number').getBoundingClientRect().right <= document.querySelector('.code-line > code').getBoundingClientRect().left`))
  await capture('code')
  await evaluate(`document.querySelector('.chat-code-open').click()`)
  await wait(`document.querySelector('.code-lines')?.textContent.includes('exportCover')`)
  await evaluate(`document.documentElement.classList.add('light');pick('封面').click()`)
  await wait(`document.querySelector('.workspace-preview-canvas img')?.naturalWidth===1440`)
  assert.deepEqual(await evaluate('calls.at(-1)'), ['D:/work', 'assets/cover image.png'])
  await capture('image')
  const fittedWidth = await evaluate(`document.querySelector('.workspace-preview-canvas img').clientWidth`)
  await evaluate(`document.querySelector('[aria-label="缩小图片"]').click()`)
  await wait(`document.querySelector('.workspace-preview-canvas img').clientWidth < ${fittedWidth}`)
  await evaluate(`document.querySelector('[aria-label="原始尺寸"]').click()`)
  await wait(`document.querySelector('.workspace-preview-canvas img').clientWidth===1440`)
  await evaluate(`document.querySelector('[aria-label="放大图片"]').click()`)
  await wait(`document.querySelector('.workspace-preview-controls').innerText.includes('125%')`)
  await evaluate(`document.querySelector('.chat-open-trigger').click()`)
  await wait(`!!document.querySelector('.chat-open-form input')`)
  await evaluate(`const field=document.querySelector('.chat-open-form input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'http://localhost:3000');field.dispatchEvent(new Event('input',{bubbles:true}))`)
  await evaluate(`document.querySelector('.chat-open-form').requestSubmit()`)
  await wait(`document.querySelector('.pv-web-frame')?.getAttribute('src')==='http://localhost:3000/'`)
  await evaluate(`document.querySelector('[aria-label*="独立网页窗口"]').click()`)
  assert.deepEqual(await evaluate('calls.at(-1)'), ['web', 'http://localhost:3000/'])
  await evaluate(`pick('封面').click()`)
  await wait(`document.querySelector('.workspace-preview-canvas img')?.naturalWidth===1440`)
  await evaluate(`document.querySelector('.workspace-preview-controls [aria-pressed]').click()`)
  win.setContentSize(880, 740)
  await capture('narrow')
  assert.ok(await evaluate(`[...document.querySelectorAll('.log.chat,.chat-composer,.wb-stage')].every(el=>el.scrollWidth<=el.clientWidth+1)`))
  console.log('Chat Studio Electron smoke passed')
  app.exit(0)
}

writeFileSync(path.join(output, 'main.cjs'), `(${run})().catch(error=>{console.error(error);require('electron').app.exit(1)})`)
const data = mkdtempSync(path.join(tmpdir(), 'agentdeck-chat-test-'))
try {
  const result = spawnSync(electron, [path.join(output, 'main.cjs')], { stdio: 'inherit', timeout: 45000, env: { ...process.env, STUDIO_DATA: data } })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Electron exited ${result.status}`)
} finally {
  rmSync(data, { recursive: true, force: true, maxRetries: 5 })
}
