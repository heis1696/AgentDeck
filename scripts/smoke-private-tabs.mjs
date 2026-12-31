// 浏览器：真实 Electron + 本地 HTTP 服务。窗口全部放在屏幕外，userData 用临时目录。
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'
import electronPath from 'electron'

const dir = mkdtempSync(path.join(tmpdir(), 'agentdeck-private-tabs-'))

// 两个 Electron 进程共用的工具；scan 在外层也要用，所以以源码形式注入
function scan(root, markers) {
  const hits = {}
  const skipped = []
  let files = 0
  const visit = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name)
      if (entry.isDirectory()) { visit(file); continue }
      let data
      try { data = readFileSync(file) } catch { skipped.push(path.relative(root, file)); continue }
      files++
      for (const marker of markers) {
        if (data.includes(Buffer.from(marker, 'utf8')) || data.includes(Buffer.from(marker, 'utf16le'))) (hits[marker] ??= []).push(path.relative(root, file))
      }
    }
  }
  visit(root)
  return { hits, files, skipped }
}

const common = `
const electron = require('electron');
const { app, BrowserWindow, session, Menu } = electron;
const http = require('node:http');
const path = require('node:path');
const { readdirSync, readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const { createEmbeddedBrowser } = require('./src/main/browser/embedded/tabs.ts');
const { parseAddress, isPageUrl, isFrameUrlAllowed } = require('./src/main/browser/embedded/tab-url.ts');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const wait = async (condition, message, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await condition()) return; await sleep(30); }
  throw new Error('Timed out: ' + message);
};
const rejections = [];
process.on('unhandledRejection', e => rejections.push(e));
process.on('uncaughtException', e => rejections.push(e));
// 任何窗口都不出现在屏幕上，也不抢焦点
app.on('browser-window-created', (_e, w) => {
  w.show = () => { w.setPosition(-20000, -20000); w.showInactive(); };
});
app.on('window-all-closed', () => {});
const HOST_HTML = process.env.SMOKE_DIR + '/host.html';
const makeMain = async () => {
  const w = new BrowserWindow({ show: false, x: -20000, y: -20000, width: 1000, height: 700 });
  await w.loadFile(HOST_HTML);
  w.showInactive();
  return w;
};
const makeService = (getMain) => createEmbeddedBrowser({
  getMainWindow: getMain, resolveTarget: () => ({ htmlPath: HOST_HTML }),
  preloadPath: process.env.SMOKE_DIR + '/preload.cjs', iconPath: path.resolve('build/icon.png')
});
const scan = ${scan.toString()};
`

const functional = `
let main;
const requests = [];
const count = url => requests.filter(r => r.url === url).length;
const step = name => console.log('  ok ' + name);

function addressCases() {
  const good = {
    'example.com': 'https://example.com/', ' example.com/a?b=1#c ': 'https://example.com/a?b=1#c',
    'HTTP://Example.com': 'http://example.com/', 'https://example.com/@user': 'https://example.com/@user', 'example.com/@user': 'https://example.com/@user',
    'localhost': 'http://localhost/', 'localhost:3000': 'http://localhost:3000/', 'localhost:3000/a': 'http://localhost:3000/a',
    'example.com:8080': 'https://example.com:8080/', 'example.com:8080/x': 'https://example.com:8080/x',
    '127.0.0.1': 'http://127.0.0.1/', '192.168.1.1:8080': 'http://192.168.1.1:8080/', 'nas': 'http://nas/', 'nas:5000': 'http://nas:5000/', 'app.localhost:3000': 'http://app.localhost:3000/',
    '[::1]:3000': 'http://[::1]:3000/', '::1': 'http://[::1]/', '2001:db8::1': 'http://[2001:db8::1]/', 'fe80::1': 'http://[fe80::1]/', 'http://[::1]/a': 'http://[::1]/a',
    '中文.com': 'https://xn--fiq228c.com/', '中文.com:8080': 'https://xn--fiq228c.com:8080/', 'https://例子.测试/路': 'https://xn--fsqu00a.xn--0zwm56d/%E8%B7%AF',
    'my_host.example.com': 'https://my_host.example.com/', 'https://example.com?q=a:b@c': 'https://example.com/?q=a:b@c'
  };
  for (const [input, expected] of Object.entries(good)) assert.equal(parseAddress(input), expected, input);
  const bad = {
    '': /请输入网址/, '   ': /请输入网址/, 'hello world': /请输入完整网址/, '今天天气': /请输入完整网址/, 'https://a.com/a b': /请输入完整网址/, 'exa\\nmple.com': /请输入完整网址/,
    '3.14': /请输入完整网址/, '2024': /请输入完整网址/, 'c++': /请输入完整网址/, 'example.com:99999': /请输入完整网址/, 'http://': /请输入完整网址/, 'http:example.com': /请输入完整网址/, '/path': /请输入完整网址/, 'a..com': /请输入完整网址/,
    'https://user:pass@example.com': /账号密码/, 'user:pass@example.com': /账号密码/, 'user@example.com': /账号密码/, 'https://user@example.com': /账号密码/,
    'file:///C:/Windows/win.ini': /只支持/, 'javascript:alert(1)': /只支持/, 'mailto:a@b.com': /只支持/, 'about:blank': /只支持/, 'data:text/html,x': /只支持/, 'ftp://a.com': /只支持/, 'C:\\\\a.txt': /只支持/, 'view-source:https://a.com': /只支持/, 'chrome://version': /只支持/
  };
  for (const [input, expected] of Object.entries(bad)) assert.throws(() => parseAddress(input), expected, input);
  assert.ok(!isPageUrl('https://u:p@a.com') && !isPageUrl('about:blank') && isPageUrl('http://a.com'));
  for (const url of ['about:blank', 'about:srcdoc', 'blob:https://a.com/1', 'data:text/html,x']) assert.ok(isFrameUrlAllowed(url, false) && !isFrameUrlAllowed(url, true), url);
  for (const url of ['file:///a', 'mailto:a@b', 'about:version', 'ms-settings:x']) assert.ok(!isFrameUrlAllowed(url, false), url);
  step('地址解析');
}

async function run() {
  addressCases();
  const flaky = { down: true };
  const hanging = new Set();
  const handler = (req, res) => {
    requests.push({ url: req.url, headers: req.headers, method: req.method });
    if (req.url === '/flaky' && flaky.down) { req.socket.destroy(); return; }
    if (req.url === '/hang') { hanging.add(res); return; }
    if (req.url === '/redirect') { res.writeHead(302, { location: '/flaky' }); res.end(); return; }
    if (req.url === '/redirect-out') { res.writeHead(302, { location: 'smoke-external:test' }); res.end(); return; }
    if (req.url === '/download') { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="smoke.bin"' }); res.end('x'); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    if (req.url === '/unload') { res.end('<title>u</title><script>onbeforeunload=e=>{e.preventDefault();return "x"}</script>'); return; }
    if (req.url === '/title') { res.end('<title>' + 'a&#7;b' + 'x'.repeat(400) + '</title>'); return; }
    res.end('<title>page ' + req.url + '</title><body style="background:#0a0">' + req.url + '</body>');
  };
  const server = http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const dead = http.createServer(); await new Promise(r => dead.listen(0, '127.0.0.1', r));
  const deadBase = 'http://127.0.0.1:' + dead.address().port; await new Promise(r => dead.close(r));
  main = await makeMain();
  const sent = [];
  const realSend = main.webContents.send.bind(main.webContents);
  main.webContents.send = (channel, ...args) => { sent.push([channel, ...args]); realSend(channel, ...args); };
  const tabs = makeService(() => main && !main.isDestroyed() ? main : null);
  const viewsOf = w => w.contentView.children.filter(v => v.webContents && v.webContents !== w.webContents);
  const activeView = (w = main) => viewsOf(w).find(v => v.getVisible());
  const tabOf = id => tabs.snapshot().tabs.find(t => t.id === id);
  const settled = id => wait(() => { const t = tabOf(id); return t && !t.loading; }, 'tab settled');
  const go = async (id, address, proxy = { mode: 'direct' }) => { await tabs.navigate({ tabId: id, address, proxy }); await settled(id); };
  const box = { x: 500, y: 100, width: 400, height: 500 };
  const js = (view, code) => view.webContents.executeJavaScript(code);

  assert.deepEqual(tabs.snapshot(), { supported: true, revision: 0, host: 'panel', clearing: false, total: 0, pages: 0, tabs: [] });
  const a = tabs.newTab();
  assert.equal(viewsOf(main).length, 0, 'blank tab has no view');
  assert.ok(sent.some(([c]) => c === 'private-tabs:focus-address'));
  assert.equal(tabs.snapshot().proxyMode, undefined);
  await assert.rejects(tabs.navigate({ tabId: a, address: 'https://u:p@127.0.0.1' }), /账号密码/);
  await assert.rejects(tabs.navigate({ tabId: a, address: 'file:///C:/' }), /只支持/);
  assert.equal(tabs.snapshot().proxyMode, undefined, 'invalid address must not open a session');
  await go(a, base + '/one');
  assert.equal(tabs.snapshot().proxyMode, 'direct');
  assert.equal(tabOf(a).title, 'page /one');
  const view = viewsOf(main)[0];
  assert.ok(!view.getVisible(), 'hidden before setBounds');
  assert.equal(await tabs.capture(), null);
  step('空白标签、打开网页');

  // UA 与请求头
  const ua = await js(view, 'navigator.userAgent');
  assert.match(ua, /Chrome\\/\\d+\\.0\\.0\\.0 Safari/);
  assert.doesNotMatch(ua + JSON.stringify(await js(view, 'navigator.userAgentData?.brands ?? []')), /electron|agentdeck/i);
  for (const r of requests) assert.doesNotMatch(JSON.stringify(r.headers), /electron|agentdeck/i);
  assert.equal(requests.find(r => r.url === '/one').headers['user-agent'], ua);
  step('User-Agent');

  // 会话隔离、权限、WebRTC
  const ses = view.webContents.session;
  assert.notEqual(ses, session.defaultSession);
  assert.equal(ses.isPersistent(), false);
  assert.equal(ses.isSpellCheckerEnabled(), false);
  await js(view, "document.cookie='k=v'; localStorage.setItem('k','v')");
  assert.equal((await ses.cookies.get({})).length, 1);
  assert.equal((await session.defaultSession.cookies.get({})).length, 0);
  assert.equal(await js(view, 'typeof require+typeof process+typeof window.bridge'), 'undefinedundefinedundefined');
  for (const name of ['geolocation', 'notifications', 'camera', 'microphone', 'midi', 'clipboard-read'])
    assert.equal(await js(view, "navigator.permissions.query({name:'" + name + "'}).then(p=>p.state)"), 'denied', name);
  assert.match(await js(view, "navigator.mediaDevices.getUserMedia({audio:true}).then(()=>'open',e=>e.name)"), /NotAllowed|NotFound/);
  assert.notEqual(await view.webContents.executeJavaScript("navigator.mediaDevices.getDisplayMedia({video:true}).then(()=>'open',e=>e.name)", true), 'open');
  const candidates = await js(view, "(async()=>{const f=[];const p=new RTCPeerConnection({iceServers:[]});p.createDataChannel('');p.onicecandidate=e=>{if(e.candidate&&e.candidate.candidate)f.push(e.candidate.candidate)};await p.setLocalDescription(await p.createOffer());await new Promise(r=>setTimeout(r,1500));p.close();return f})()");
  assert.deepEqual(candidates, []);
  assert.equal(await js(view, '(()=>{alert(1);return confirm(2)})()'), false, '网页弹窗被禁用');
  step('隔离、权限、WebRTC');

  // 显示区域
  const other = new BrowserWindow({ show: false });
  tabs.setBounds(other.webContents, box);
  assert.ok(!view.getVisible(), 'foreign sender ignored');
  assert.ok(!tabs.accepts(other.webContents) && tabs.accepts(main.webContents));
  other.destroy();
  tabs.setBounds(main.webContents, box);
  assert.deepEqual(view.getBounds(), box);
  assert.ok(view.getVisible());
  main.webContents.setZoomFactor(1.25);
  tabs.setBounds(main.webContents, { x: 100.4, y: 50, width: 200, height: 100 });
  assert.deepEqual(view.getBounds(), { x: 126, y: 63, width: 250, height: 125 });
  main.webContents.setZoomFactor(1);
  tabs.setBounds(main.webContents, { x: 500, y: 100, width: 5000, height: 5000 });
  const [cw, ch] = main.getContentSize();
  assert.deepEqual(view.getBounds(), { x: 500, y: 100, width: cw - 500, height: ch - 100 });
  tabs.setBounds(main.webContents, box);
  await wait(async () => { const d = await tabs.capture(); return d && d.startsWith('data:image/png;base64,'); }, 'capture');
  tabs.setBounds(main.webContents, null);
  assert.ok(!view.getVisible());
  assert.equal(await tabs.capture(), null);
  tabs.setBounds(main.webContents, box);
  step('显示区域与截图');

  // 禁止的导航
  const alert = tabOf(a).url;
  for (const url of ['file:///C:/Windows/win.ini', 'smoke-external:test', '/redirect-out']) {
    await js(view, 'location.href=' + JSON.stringify(url)); await sleep(250);
    assert.equal(view.webContents.getURL(), base + '/one', url);
    assert.equal(tabOf(a).url, alert, url);
    assert.equal(tabOf(a).error, undefined, url);
  }
  await js(view, "for (const u of ['smoke-external:test','about:blank','data:text/html,x']) { const f=document.createElement('iframe'); f.src=u; document.body.append(f) }");
  await sleep(300);
  assert.equal(view.webContents.mainFrame.frames.some(f => f.url.startsWith('smoke-external')), false);
  step('协议限制');

  // window.open
  await view.webContents.executeJavaScript("window.open('/popup')", true);
  await wait(() => tabs.snapshot().tabs.length === 2, 'popup tab');
  const popup = tabs.snapshot().tabs[1].id;
  await settled(popup);
  assert.equal(tabs.snapshot().activeId, popup);
  assert.equal(activeView().webContents.session, ses);
  assert.equal(await js(activeView(), 'document.cookie'), 'k=v');
  assert.match(requests.find(r => r.url === '/popup').headers.referer, /127/);
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  await js(activeView(), "window.open('file:///C:/'); window.open('about:blank'); 0");
  await sleep(200);
  assert.equal(tabs.snapshot().tabs.length, 2);
  tabs.select(a);
  assert.equal(activeView(), view);
  // 后台标签弹出的网页不抢当前标签
  const popupView = viewsOf(main).find(v => v !== view);
  await popupView.webContents.executeJavaScript("window.open('/popup2')", true);
  await wait(() => tabs.snapshot().tabs.length === 3, 'background popup');
  assert.equal(tabs.snapshot().activeId, a);
  await tabs.closeTab(tabs.snapshot().tabs[2].id);
  // 表单以 POST 打开新标签
  await view.webContents.executeJavaScript("(()=>{const f=document.createElement('form');f.method='post';f.target='_blank';f.action='/form';f.innerHTML='<input name=q value=1>';document.body.append(f);f.submit()})()", true);
  await wait(() => count('/form') === 1, 'form tab');
  assert.equal(requests.find(r => r.url === '/form').method, 'POST');
  await tabs.closeTab(tabs.snapshot().tabs.find(t => t.url.endsWith('/form')).id);
  // 网页自己 window.close() 等于关闭标签
  tabs.select(a);
  const self = tabs.newTab();
  await go(self, base + '/self');
  await activeView().webContents.executeJavaScript('window.close()', true).catch(() => {});
  await wait(() => !tabOf(self), 'self close');
  tabs.select(a);
  step('新标签');

  // 错误页与重试（重定向后失败，重试要回到原网址）
  await go(popup, base + '/redirect');
  assert.match(tabOf(popup).error, /网页打不开|连不上/);
  assert.equal(count('/redirect'), 1);
  tabs.select(popup);
  assert.equal(activeView(), undefined, 'error hides view');
  flaky.down = false;
  tabs.command(popup, 'reload');
  await wait(() => tabOf(popup).title === 'page /flaky', 'retry');
  assert.equal(tabOf(popup).error, undefined);
  assert.equal(count('/redirect'), 2);
  assert.ok(activeView());
  tabs.command(popup, 'back');
  await wait(() => tabOf(popup).url === base + '/popup' && !tabOf(popup).loading, 'back');
  assert.ok(tabOf(popup).canGoForward);
  assert.equal(tabOf(popup).title, 'page /popup');
  tabs.command(popup, 'forward');
  await wait(() => tabOf(popup).url === base + '/flaky' && !tabOf(popup).loading, 'forward');
  await go(popup, deadBase + '/');
  assert.match(tabOf(popup).error, /连不上/);
  // 本机可能装有接管 DNS 的代理软件，其余错误码直接触发事件核对文案
  const popupContents = viewsOf(main).find(v => v !== view).webContents;
  const failing = popupContents.getURL();
  for (const [code, text] of [[-105, /找不到/], [-202, /证书/], [-130, /代理/], [-118, /连不上/], [-324, /网页打不开/]]) {
    popupContents.emit('did-fail-load', {}, code, '', failing, true);
    assert.match(tabOf(popup).error, text);
    assert.ok(!tabOf(popup).error.includes('http'));
  }
  popupContents.emit('did-fail-load', {}, -105, '', failing, false);
  assert.match(tabOf(popup).error, /网页打不开/, 'subframe failure ignored');
  await go(popup, base + '/title');
  assert.equal(tabOf(popup).title.length, 200);
  assert.ok(![...tabOf(popup).title].some(c => c.charCodeAt(0) < 32));
  activeView().webContents.forcefullyCrashRenderer();
  await wait(() => /崩溃/.test(tabOf(popup).error ?? ''), 'crash');
  tabs.command(popup, 'reload');
  await wait(() => !tabOf(popup).error && !tabOf(popup).loading, 'crash reload');
  // 停止后地址栏回到仍在显示的网页
  await tabs.navigate({ tabId: popup, address: base + '/hang' });
  await wait(() => hanging.size > 0, 'hang');
  assert.equal(tabOf(popup).url, base + '/hang');
  tabs.command(popup, 'stop');
  await wait(() => tabOf(popup).url === base + '/title' && !tabOf(popup).loading, 'stop');
  step('错误、重试、崩溃、停止');

  // 下载：不设保存路径即由系统对话框询问；测试里直接取消，避免弹窗
  let download;
  ses.once('will-download', (_e, item) => { download = [item.getSavePath(), item.getSaveDialogOptions().title]; item.cancel(); });
  await tabs.navigate({ tabId: popup, address: base + '/download' });
  await wait(() => download, 'download');
  assert.deepEqual(download, ['', '保存下载的文件']);
  await wait(() => tabOf(popup).url === base + '/title' && !tabOf(popup).loading, 'download restores address');
  step('下载');

  // 快捷键
  const press = async (key, modifiers = []) => {
    const v = activeView();
    v.webContents.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers });
    v.webContents.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers });
    await sleep(150);
  };
  tabs.select(a);
  await press('Tab', ['control']);
  assert.equal(tabs.snapshot().activeId, popup);
  tabs.select(a);
  await js(view, 'window.keys=[];addEventListener("keydown",e=>keys.push(e.key));0');
  sent.length = 0;
  await press('L', ['control']);
  assert.ok(sent.some(([c]) => c === 'private-tabs:focus-address'));
  await press('K', ['control']);
  assert.deepEqual((await js(view, 'keys')).map(k => k.toLowerCase()).filter(k => k !== 'control'), ['k']);
  const ones = count('/one');
  await press('F5');
  await wait(() => count('/one') === ones + 1, 'F5');
  await settled(a);
  await press('T', ['control']);
  assert.equal(tabs.snapshot().tabs.length, 3);
  await tabs.closeTab(tabs.snapshot().activeId);
  tabs.select(popup);
  await press('W', ['control']);
  assert.deepEqual(tabs.snapshot().tabs.map(t => t.id), [a]);
  step('快捷键');

  // 右键菜单
  let labels;
  const build = Menu.buildFromTemplate;
  Menu.buildFromTemplate = items => { labels = items; return { popup() {} }; };
  const params = extra => ({ linkURL: '', selectionText: '', isEditable: false, editFlags: {}, ...extra });
  const menu = extra => { view.webContents.emit('context-menu', {}, params(extra)); return labels.filter(i => i.label).map(i => i.label); };
  assert.deepEqual(menu({}), ['后退', '前进', '刷新']);
  assert.deepEqual(menu({ isEditable: true }), ['剪切', '复制', '粘贴', '全选']);
  assert.deepEqual(menu({ selectionText: 'x' }), ['复制']);
  assert.deepEqual(menu({ linkURL: base + '/link' }), ['在新标签打开', '复制链接']);
  const write = electron.clipboard.writeText, box0 = electron.dialog.showMessageBox;
  let warned = 0;
  electron.clipboard.writeText = () => Promise.reject(new Error('busy'));
  electron.dialog.showMessageBox = async () => { warned++; return { response: 0 }; };
  labels[1].click();
  await wait(() => warned === 1, 'clipboard failure handled');
  electron.clipboard.writeText = write; electron.dialog.showMessageBox = box0;
  labels[0].click();
  assert.equal(tabs.snapshot().tabs.length, 2);
  assert.equal(tabs.snapshot().activeId, a);
  await tabs.closeTab(tabs.snapshot().tabs[1].id);
  Menu.buildFromTemplate = build;
  step('右键菜单');

  // 弹出与收回：同一个网页进程，不重新加载
  await js(view, 'window.alive=42');
  const before = count('/one');
  await tabs.detachTab(a);
  const win = BrowserWindow.getAllWindows().find(w => w !== main);
  assert.equal(win.getTitle(), '浏览器 · AgentDeck');
  assert.match(win.webContents.getURL(), /\\?window=private-tabs$/);
  assert.equal(viewsOf(main).length, 0);
  assert.equal(viewsOf(win)[0], view);
  assert.ok(!view.getVisible(), 'hidden until new host reports bounds');
  tabs.setBounds(main.webContents, box);
  assert.ok(!view.getVisible(), 'old host ignored');
  tabs.setBounds(win.webContents, { x: 0, y: 80, width: 600, height: 400 });
  assert.ok(view.getVisible() && tabs.accepts(win.webContents));
  await win.webContents.executeJavaScript("location.href='https://example.com/'").catch(() => {});
  await sleep(200);
  assert.match(win.webContents.getURL(), /host\\.html/);
  const navigated = [];
  const sendBefore = main.webContents.send;
  main.webContents.send = function (channel, ...args) { if (channel === 'app:navigate') navigated.push(args[0]); return sendBefore.call(this, channel, ...args); };
  tabs.attachAll(win.webContents);
  main.webContents.send = sendBefore;
  assert.deepEqual(navigated, ['private-browser'], '收回后主窗口切到浏览器页');
  assert.ok(win.isDestroyed());
  assert.equal(viewsOf(main)[0], view);
  assert.ok(view.getVisible(), 'main window keeps its own bounds');
  await tabs.detachTab(a);
  assert.equal(tabs.snapshot().tabs.length, 0);
  const win2 = BrowserWindow.getAllWindows().find(w => w !== main);
  win2.close();
  await wait(() => win2.isDestroyed(), 'window closed');
  assert.deepEqual(tabs.snapshot().tabs.map(t => t.id), [a]);
  await tabs.detachTab(a);
  BrowserWindow.getAllWindows().find(w => w !== main).destroy();
  await wait(() => tabs.snapshot().tabs.length === 1, 'window destroyed');
  // 拖出：窗口开在鼠标所在屏幕内，标题栏在鼠标下
  const { screen } = electron;
  const realPoint = screen.getCursorScreenPoint;
  const area = screen.getPrimaryDisplay().workArea;
  let placed;
  const record = (_e, w) => process.nextTick(() => { placed = w.getBounds(); });
  for (const [point, check] of [
    [{ x: area.x + 130, y: area.y + 20 }, r => Math.abs(r.x - area.x - 10) <= 2 && Math.abs(r.y - area.y - 4) <= 2],
    [{ x: area.x + area.width - 1, y: area.y + area.height - 1 }, r => r.x + r.width <= area.x + area.width + 8 && r.y + r.height <= area.y + area.height + 8]
  ]) {
    screen.getCursorScreenPoint = () => point;
    placed = undefined;
    app.once('browser-window-created', record);
    await tabs.detachTab(a, true);
    assert.ok(placed && check(placed), JSON.stringify({ point, placed, area }));
    tabs.attachAll(BrowserWindow.getAllWindows().find(w => w !== main).webContents);
  }
  screen.getCursorScreenPoint = realPoint;
  tabs.setBounds(main.webContents, box);
  assert.equal(await js(view, 'window.alive'), 42);
  assert.equal(count('/one'), before);
  step('弹出与收回');

  // 只拖出一个标签：各窗口的标签、当前标签和显示区域互不影响
  {
    const b = tabs.newTab(), c = tabs.newTab();
    await go(b, base + '/w-b'); await go(c, base + '/w-c');
    tabs.select(b);
    await tabs.detachTab(b);
    const w = BrowserWindow.getAllWindows().find(x => x !== main);
    const mine = () => tabs.snapshot(w.webContents);
    assert.deepEqual(tabs.snapshot().tabs.map(t => t.id), [a, c]);
    assert.equal(tabs.snapshot().activeId, c, 'neighbor selected');
    assert.deepEqual([mine().host, mine().tabs.map(t => t.id), mine().activeId, mine().total, mine().pages], ['window', [b], b, 3, 3]);
    const vb = viewsOf(w)[0], shown = () => viewsOf(main).filter(v => v.getVisible());
    tabs.setBounds(w.webContents, { x: 0, y: 80, width: 500, height: 300 });
    assert.ok(vb.getVisible() && shown().length === 1, 'both windows show a page at once');
    tabs.setBounds(w.webContents, null);
    assert.ok(!vb.getVisible() && shown().length === 1);
    await tabs.detachTab(b);
    assert.equal(BrowserWindow.getAllWindows().length, 2, 'lone tab stays where it is');
    assert.equal(await js(vb, "document.cookie='multi=1;path=/';document.cookie.includes('multi=1')"), true);
    // 网页里打开的链接留在自己的窗口；同一会话共享登录状态
    await vb.webContents.executeJavaScript("window.open('/w-d')", true);
    await wait(() => mine().tabs.length === 2 && !mine().tabs[1].loading, 'popup stays in its window');
    const d = mine().tabs[1].id;
    assert.equal(tabs.snapshot().tabs.length, 2);
    // 再从独立窗口拖出一个
    await tabs.detachTab(d);
    assert.equal(BrowserWindow.getAllWindows().length, 3);
    const w2 = BrowserWindow.getAllWindows().find(x => x !== main && x !== w);
    assert.match(await viewsOf(w2)[0].webContents.executeJavaScript('document.cookie'), /multi=1/);
    // 关掉窗口里最后一个标签，窗口随之关闭，其他窗口不受影响
    await tabs.closeTab(d);
    assert.ok(w2.isDestroyed() && !w.isDestroyed());
    assert.equal(tabs.snapshot().total, 3);
    // 收回时去掉自动补的空白标签，保留用户自己开的
    const auto = tabs.newTab(undefined, true), manual = tabs.newTab();
    await tabs.detachTab(c);
    const w3 = BrowserWindow.getAllWindows().find(x => x !== main && x !== w);
    tabs.attachAll(w3.webContents);
    assert.ok(!tabs.snapshot().tabs.some(t => t.id === auto) && tabs.snapshot().tabs.some(t => t.id === manual));
    assert.equal(tabs.snapshot().activeId, c);
    // 已有会话时，不同的代理选择必须报错而不是悄悄沿用
    await assert.rejects(tabs.navigate({ tabId: manual, address: base + '/leak', proxy: { mode: 'custom', server: 'http://127.0.0.1:1' } }), /另一种代理设置/);
    assert.equal(count('/leak'), 0);
    await tabs.closeTab(manual);
    const blankTab = tabs.newTab(w.webContents);
    assert.equal(mine().activeId, blankTab);
    w.close();
    await wait(() => w.isDestroyed(), 'closed');
    assert.deepEqual(tabs.snapshot().tabs.map(t => t.id), [a, c, b], 'pages return, blank dropped');
    assert.equal(tabs.snapshot().activeId, c, 'main keeps its own tab');
    await tabs.closeTab(b); await tabs.closeTab(c);
    assert.equal(tabs.snapshot().activeId, a);
    step('只拖出一个标签');
  }

  // 主窗口：收进托盘、重新加载、关闭、销毁
  const tray = e => e.preventDefault();
  main.prependListener('close', tray);
  main.close();
  assert.ok(view.getVisible(), 'hide to tray keeps view');
  main.removeListener('close', tray);
  main.webContents.reload();
  await wait(() => !view.getVisible(), 'reload hides view');
  await wait(() => !main.webContents.isLoading(), 'main reloaded');
  tabs.setBounds(main.webContents, box);
  for (const end of ['close', 'destroy']) {
    const old = main;
    old[end]();
    await wait(() => old.isDestroyed(), end);
    assert.ok(!view.webContents.isDestroyed(), end);
    main = await makeMain();
    tabs.setBounds(main.webContents, box);
    assert.equal(viewsOf(main)[0], view);
    assert.ok(view.getVisible());
    assert.equal(await js(view, 'window.alive'), 42, end);
  }
  assert.equal(count('/one'), before);
  step('主窗口重建');

  // 上限
  const extra = [];
  while (tabs.snapshot().tabs.length < 12) extra.push(tabs.newTab());
  assert.throws(() => tabs.newTab(), /最多打开 12 个标签/);
  tabs.select(a);
  await view.webContents.executeJavaScript("window.open('/over')", true);
  await sleep(200);
  assert.equal(count('/over'), 0);
  for (const id of extra) await tabs.closeTab(id);
  step('标签上限');

  // 广播
  let last = 0;
  main.webContents.send = (channel, state) => { if (channel === 'private-tabs:updated') { assert.ok(state.revision > last); last = state.revision; sent.push(state); } };
  sent.length = 0;
  for (let i = 0; i < 5; i++) tabs.select(a);
  await sleep(150);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], tabs.snapshot());
  step('广播合并');

  // 关闭全部：拦截离开的网页也要关掉
  const u = tabs.newTab();
  await go(u, base + '/unload');
  await activeView().webContents.executeJavaScript('1', true);
  await tabs.detachTab(u);
  const all = [...viewsOf(BrowserWindow.getAllWindows().find(w => w !== main)), ...viewsOf(main)].map(v => v.webContents);
  assert.equal(all.length, 2);
  const c1 = tabs.closeAll(), c2 = tabs.closeAll();
  const mid = tabs.snapshot();
  assert.ok(mid.clearing && mid.tabs.length === 0);
  assert.throws(() => tabs.newTab(), /正在清除/);
  await assert.rejects(tabs.navigate({ tabId: a, address: base }), /正在清除/);
  await Promise.all([c1, c2]);
  assert.ok(all.every(c => c.isDestroyed()), 'web contents destroyed before clearing finishes');
  const done = tabs.snapshot();
  assert.deepEqual([done.clearing, done.proxyMode, done.error, done.host, done.activeId], [false, undefined, undefined, 'panel', undefined]);
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  assert.equal((await ses.cookies.get({})).length, 0);
  const probe = new BrowserWindow({ show: false, webPreferences: { session: ses } });
  await probe.loadURL(base + '/probe');
  assert.equal(await probe.webContents.executeJavaScript('localStorage.length'), 0, 'old session localStorage cleared');
  probe.destroy();
  let id = tabs.newTab();
  tabs.setBounds(main.webContents, box);
  await go(id, base + '/fresh');
  assert.notEqual(activeView().webContents.session, ses);
  assert.equal(await js(activeView(), 'document.cookie+localStorage.length'), '0');
  step('关闭全部');

  // 卡死的网页也要能关掉，并按时清除
  js(activeView(), 'setTimeout(()=>{for(;;);},0);0').catch(() => {});
  await sleep(200);
  const stuck = activeView().webContents;
  await tabs.closeAll();
  assert.ok(stuck.isDestroyed());
  assert.equal(tabs.snapshot().error, undefined);
  id = tabs.newTab(); await go(id, base + '/fresh2');

  // 清除失败 → 重试成功
  let target = activeView().webContents.session;
  const clearCache = target.clearCache;
  target.clearCache = () => Promise.reject(new Error('boom'));
  await tabs.closeTab(id);
  assert.match(tabs.snapshot().error, /部分数据没能清除/);
  assert.equal(tabs.snapshot().clearing, false);
  target.clearCache = clearCache;
  await tabs.closeAll();
  assert.equal(tabs.snapshot().error, undefined);
  // 超时按失败处理；之后清完则撤回提示
  id = tabs.newTab(); await go(id, base + '/slow-clear');
  target = activeView().webContents.session;
  let release;
  target.clearStorageData = () => new Promise(r => { release = r; });
  let started = Date.now();
  await tabs.closeAll();
  assert.ok(Date.now() - started > 9000 && Date.now() - started < 12000);
  assert.match(tabs.snapshot().error, /部分数据没能清除/);
  release();
  await wait(() => tabs.snapshot().error === undefined, 'late clear');
  step('清除失败与超时');

  // 加载中关闭
  hanging.clear();
  id = tabs.newTab();
  await tabs.navigate({ tabId: id, address: base + '/hang', proxy: { mode: 'direct' } });
  await wait(() => hanging.size > 0, 'hang 2');
  await tabs.closeTab(id);
  id = tabs.newTab();
  const pending = tabs.navigate({ tabId: id, address: base + '/never', proxy: { mode: 'direct' } });
  await tabs.closeAll();
  await pending;
  await sleep(300);
  assert.deepEqual(tabs.snapshot().tabs, []);
  assert.equal(count('/never'), 0);
  step('加载中关闭');

  // 代理：本机地址也走代理；代理不通时不直连
  const proxied = [];
  const proxy = http.createServer((req, res) => { proxied.push(req.url); res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>via proxy</title>'); });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  id = tabs.newTab();
  await go(id, base + '/through', { mode: 'custom', server: 'http://127.0.0.1:' + proxy.address().port });
  assert.equal(tabOf(id).title, 'via proxy');
  assert.ok(proxied.includes(base + '/through'));
  await assert.rejects(tabs.navigate({ tabId: id, address: base + '/through2', proxy: { mode: 'direct' } }), /另一种代理设置/);
  assert.equal(count('/through2'), 0, 'proxy is fixed for the session');
  await tabs.closeAll();
  id = tabs.newTab();
  await go(id, base + '/leak', { mode: 'custom', server: deadBase });
  assert.match(tabOf(id).error, /代理连不上/);
  assert.equal(count('/leak'), 0);
  await tabs.closeAll();
  // setProxy 失败要报错，且不改走直连
  const from = session.fromPartition;
  session.fromPartition = (...args) => { const s = from.apply(session, args); s.setProxy = () => { throw new Error('secret-proxy'); }; return s; };
  id = tabs.newTab();
  await assert.rejects(tabs.navigate({ tabId: id, address: base + '/leak' }), e => /代理设置失败/.test(e.message) && !/secret/.test(e.message));
  session.fromPartition = from;
  assert.equal(count('/leak'), 0);
  assert.equal(tabOf(id).loading, false);
  await go(id, base + '/after-proxy-error');
  assert.equal(tabOf(id).title, 'page /after-proxy-error');
  step('代理');

  // 所有窗口只剩空白标签时也要清除
  await tabs.detachTab(id);
  tabs.newTab();
  await tabs.closeTab(id);
  assert.deepEqual([tabs.snapshot().total, tabs.snapshot().proxyMode, BrowserWindow.getAllWindows().length], [0, undefined, 1]);
  id = tabs.newTab();
  await go(id, base + '/again');

  // 独立窗口在主窗口不存在时关闭 = 清除
  await tabs.detachTab(id);
  const lone = BrowserWindow.getAllWindows().find(w => w !== main);
  main.destroy();
  lone.close();
  await wait(() => lone.isDestroyed() && !tabs.snapshot().clearing, 'lone window');
  assert.deepEqual(tabs.snapshot().tabs, []);
  main = await makeMain();
  step('主窗口不存在时关闭独立窗口');

  // dispose
  id = tabs.newTab(); tabs.setBounds(main.webContents, box); await go(id, base + '/last');
  activeView().webContents.session.clearCache = () => new Promise(() => {});
  started = Date.now();
  const d1 = tabs.dispose(), d2 = tabs.dispose();
  await Promise.all([d1, d2]);
  assert.ok(Date.now() - started < 3000);
  assert.equal(viewsOf(main).length, 0);
  assert.throws(() => tabs.newTab(), /已关闭/);
  await assert.rejects(tabs.closeAll(), /已关闭/);

  // 旧内核
  const version = Object.getOwnPropertyDescriptor(process.versions, 'electron');
  Object.defineProperty(process.versions, 'electron', { ...version, value: '33.4.11' });
  const old = makeService(() => main);
  Object.defineProperty(process.versions, 'electron', version);
  assert.equal(old.snapshot().supported, false);
  assert.throws(() => old.newTab(), /需要新版安装包/);
  assert.throws(() => old.setBounds(main.webContents, null), /需要新版安装包/);
  for (const call of [old.navigate({ tabId: 'x', address: 'a.com' }), old.closeAll(), old.capture(), old.detachTab('x')]) await assert.rejects(call, /需要新版安装包/);
  await old.dispose();
  step('dispose 与旧内核');
  await sleep(200);
  assert.deepEqual(rejections, []);
  proxy.close(); server.close();
}
`

const disk = `
const WRITE = prefix => \`(async()=>{
  const m = k => '\${prefix}-' + k;
  document.cookie = 'c=' + m('cookie') + ';max-age=86400';
  localStorage.setItem('k', m('local'));
  await new Promise((ok, no) => { const r = indexedDB.open('db', 1); r.onupgradeneeded = () => r.result.createObjectStore('s'); r.onerror = no;
    r.onsuccess = () => { const t = r.result.transaction('s', 'readwrite', { durability: 'strict' }); t.objectStore('s').put(m('idb'), 'k'); t.oncomplete = ok; t.onerror = no; } });
  await (await caches.open('c')).put('/c', new Response(m('cachestorage')));
  await (await fetch('/cached?m=' + m('http'))).text();
  const gl = document.createElement('canvas').getContext('webgl');
  if (!gl) return 'no-webgl';
  const name = m('shader').replace(/-/g, '_');
  const p = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, 'uniform vec4 ' + name + ';void main(){gl_Position=' + name + ';}'], [gl.FRAGMENT_SHADER, 'void main(){gl_FragColor=vec4(1.);}']]) {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(p, s); }
  gl.linkProgram(p); gl.useProgram(p); gl.drawArrays(gl.POINTS, 0, 1); gl.finish();
  return gl.getProgramParameter(p, gl.LINK_STATUS) ? 'webgl' : 'link-failed';
})()\`;
async function run() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'public, max-age=86400' });
    res.end('<title>' + (new URL(req.url, 'http://x').searchParams.get('m') ?? 'x') + '</title>' + req.url + ' '.repeat(2000));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const markers = JSON.parse(process.env.SMOKE_MARKERS);
  const main = await makeMain();
  const tabs = makeService(() => main);
  const id = tabs.newTab();
  await tabs.navigate({ tabId: id, address: base + '/?m=' + markers.priv + '-page', proxy: { mode: 'direct' } });
  await wait(() => !tabs.snapshot().tabs[0].loading, 'load');
  tabs.setBounds(main.webContents, { x: 0, y: 0, width: 500, height: 500 });
  const view = main.contentView.children.find(v => v.webContents && v.webContents !== main.webContents);
  console.log('  private:', await view.webContents.executeJavaScript(WRITE(markers.priv)));
  const control = new BrowserWindow({ show: false, webPreferences: { partition: 'persist:control' } });
  await control.loadURL(base + '/');
  console.log('  control:', await control.webContents.executeJavaScript(WRITE(markers.control)));
  control.webContents.session.flushStorageData();
  await control.webContents.session.cookies.flushStore();
  await sleep(3000);
  const check = stage => {
    const result = scan(app.getPath('userData'), markers.all);
    assert.deepEqual(result.hits, {}, stage);
    console.log('  ' + stage + ': 0 命中，扫描 ' + result.files + ' 个文件，占用中未读 ' + result.skipped.length + ' 个');
  };
  check('运行中');
  await tabs.closeAll();
  assert.equal(tabs.snapshot().error, undefined);
  await sleep(1000);
  check('关闭后');
  await tabs.dispose();
  server.close();
}
`

const finish = `
app.whenReady().then(run).then(() => 0, e => { console.error(e); return 1; }).then(async code => {
  for (const w of BrowserWindow.getAllWindows()) w.destroy();
  process.exitCode = code;
  app.exit(code);
});
`

async function runElectron(name, source, timeout, extraEnv = {}) {
  const entry = path.join(dir, `${name}.cjs`)
  const userData = path.join(dir, `userData-${name}`)
  await build({
    stdin: { resolveDir: process.cwd(), sourcefile: `${name}.js`, contents: common + source + finish },
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: entry
  })
  const env = { ...process.env, SMOKE_DIR: dir.replaceAll('\\', '/'), ...extraEnv }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(electronPath, [entry, `--user-data-dir=${userData}`], { env, encoding: 'utf8', timeout })
  process.stdout.write(result.stdout || '')
  process.stderr.write(result.stderr || '')
  assert.ifError(result.error)
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /Failed to load URL|https?:\/\//, '输出里不得有网址')
  assert.equal(result.status, 0, `${name}: Electron exited with ${result.status}`)
  return userData
}

let code = 0
try {
  writeFileSync(path.join(dir, 'host.html'), '<!doctype html><title>host</title>')
  writeFileSync(path.join(dir, 'preload.cjs'), '')
  await runElectron('functional', functional, 120_000)

  const kinds = ['cookie', 'local', 'idb', 'cachestorage', 'http', 'shader', 'page']
  const priv = `PRIVMARK${Date.now().toString(36)}`
  const control = `CTRLMARK${Date.now().toString(36)}`
  const all = [priv]
  const userData = await runElectron('disk', disk, 60_000, { SMOKE_MARKERS: JSON.stringify({ priv, control, all }) })
  const after = scan(userData, all)
  assert.deepEqual(after.hits, {}, '进程退出后')
  assert.deepEqual(after.skipped, [], '退出后所有文件都应可读')
  const controls = kinds.slice(0, 5).map((kind) => `${control}-${kind}`)
  const proof = scan(userData, controls)
  for (const marker of controls) assert.ok(proof.hits[marker], `对照组应能扫到 ${marker}`)
  console.log(`  进程退出后: 0 命中，扫描 ${after.files} 个文件；对照组 ${controls.length} 类存储全部命中`)
  const shader = scan(userData, [`${control}_shader`])
  console.log(`  对照组着色器标记${Object.keys(shader.hits).length ? '命中' : '未命中（驱动或缓存格式不保留原文，该类扫描证明力有限）'}`)
  console.log('private tabs Electron smoke passed')
} catch (error) {
  console.error(error)
  code = 1
} finally {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch (error) { console.error('临时目录未能删除', error.code); code ||= 1 }
}
process.exit(code)
