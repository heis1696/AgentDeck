import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'
import electronPath from 'electron'

const dir = mkdtempSync(path.join(tmpdir(), 'agentdeck-web-preview-'))
const entry = path.join(dir, 'test.cjs')
try {
  await build({
    stdin: { resolveDir: process.cwd(), sourcefile: 'preview-test.js', contents: `
      const {app, BrowserWindow, session} = require('electron');
      const http = require('node:http');
      const assert = require('node:assert/strict');
      const {openWebPreview} = require('./src/main/web-preview.ts');
      const wait = async (condition, message) => {
        for (let i=0;i<100;i++) { if (await condition()) return; await new Promise(r=>setTimeout(r,50)); }
        throw new Error('Timed out: '+message);
      };
      app.whenReady().then(async () => {
        let server;
        try {
          let recovered=false;
          server=http.createServer((req,res)=>{
            if(req.url==='/failed' && !recovered) { req.socket.destroy(); return; }
            res.writeHead(200,{'content-type':'text/html'});
            res.end('<title>remote</title><p>'+req.url+'</p>');
          });
          await new Promise(r=>server.listen(0,'127.0.0.1',r));
          const base='http://127.0.0.1:'+server.address().port;
          const parent=new BrowserWindow({show:false});
          await assert.rejects(openWebPreview(parent, 'file:///test'));
          await openWebPreview(parent, base+'/one');
          const preview=BrowserWindow.getAllWindows().find(w=>w!==parent);
          assert.ok(preview && !preview.isModal());
          const remote=preview.contentView.children[0].webContents;
          assert.notEqual(remote.session,session.defaultSession);
          await remote.session.cookies.set({url:base, name:'preview-test', value:'private'});
          assert.equal((await session.defaultSession.cookies.get({url:base, name:'preview-test'})).length,0);
          assert.equal(await remote.executeJavaScript("navigator.permissions.query({name:'geolocation'}).then(p=>p.state)"),'denied');
          assert.equal(await remote.executeJavaScript('typeof require+":"+typeof process+":"+typeof window.bridge'), 'undefined:undefined:undefined');
          assert.deepEqual(await remote.executeJavaScript("(async()=>{const found=[];const pc=new RTCPeerConnection({iceServers:[]});pc.createDataChannel('');pc.onicecandidate=e=>{if(e.candidate)found.push(e.candidate.candidate)};await pc.setLocalDescription(await pc.createOffer());await new Promise(r=>setTimeout(r,1500));pc.close();return found})()"),[],'WebRTC must not expose local addresses');
          assert.equal(remote.getURL(),base+'/one');
          await remote.loadURL(base+'/two');
          await preview.webContents.executeJavaScript("document.getElementById('back').click()");
          await wait(()=>remote.getURL()===base+'/one','back');
          await preview.webContents.executeJavaScript("document.getElementById('forward').click()");
          await wait(()=>remote.getURL()===base+'/two','forward');
          await preview.webContents.executeJavaScript("document.getElementById('reload').click()");
          await wait(()=>!remote.isLoading(),'reload');
          await remote.executeJavaScript("window.open('https://example.com')");
          await new Promise(r=>setTimeout(r,200));
          assert.equal(BrowserWindow.getAllWindows().length,2);
          await remote.executeJavaScript("location.href='file:///C:/Windows/win.ini'");
          await new Promise(r=>setTimeout(r,200));
          assert.equal(remote.getURL(),base+'/two');
          await assert.rejects(openWebPreview(parent,base+'/failed'));
          const failureWindow=BrowserWindow.getAllWindows().find(w=>w!==parent && w!==preview);
          assert.ok(failureWindow);
          assert.equal(await failureWindow.webContents.executeJavaScript("getComputedStyle(document.getElementById('error')).display"),'block');
          recovered=true;
          await failureWindow.webContents.executeJavaScript("document.getElementById('retry').click()");
          const retryRemote=failureWindow.contentView.children[0].webContents;
          assert.notEqual(retryRemote.session,remote.session);
          assert.equal((await retryRemote.session.cookies.get({url:base, name:'preview-test'})).length,0);
          await wait(()=>retryRemote.getURL()===base+'/failed' && !retryRemote.isLoading(),'retry');
          await wait(()=>failureWindow.webContents.executeJavaScript("getComputedStyle(document.getElementById('error')).display==='none'"),'retry state');
          parent.destroy();
          await wait(()=>preview.isDestroyed() && failureWindow.isDestroyed(),'parent cleanup');
          console.log('web preview Electron smoke passed');
        } catch(error) { console.error(error); process.exitCode=1; }
        finally { if(server) server.close(); app.quit(); }
      });
    ` },
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: entry
  })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(electronPath, [entry], { env, encoding: 'utf8', timeout: 45000 })
  process.stdout.write(result.stdout || '')
  process.stderr.write(result.stderr || '')
  assert.ifError(result.error)
  assert.equal(result.status, 0, `Electron exited with ${result.status}`)
} finally {
  rmSync(entry, { force: true })
  rmdirSync(dir)
}
