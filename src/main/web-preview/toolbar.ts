export const TOOLBAR_HEIGHT = 48

export const TOOLBAR = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
*{box-sizing:border-box}body{margin:0;color:#222630;background:#fff;font:14px system-ui,'Microsoft YaHei',sans-serif;color-scheme:light dark}
nav{height:48px;display:flex;align-items:center;gap:3px;padding:8px;border-bottom:1px solid #dfe3ea}
button,textarea{border:1px solid transparent;border-radius:8px;background:none;color:inherit;padding:5px 9px;font:inherit}
button{cursor:pointer;flex-shrink:0}button:hover,button:focus-visible{background:#f0f2f6;color:#4855ca}button:disabled{opacity:.35;cursor:default}
:focus-visible{outline:2px solid #128474;outline-offset:2px}
#url{flex:1;min-width:0;background:#f0f2f6;border-radius:7px;padding:5px 10px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:12px;color:#667085}
#error{display:none;padding:36px;color:#667085}#error button{background:#4855ca;color:white}
#pick{border-color:#dfe3ea}#status{margin:0;height:28px;padding:4px 12px;font-size:12px;color:#526176;border-bottom:1px solid #dfe3ea;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#review{height:calc(100vh - 48px);overflow:auto}
#status:not([hidden]) ~ #review{height:calc(100vh - 76px)}
.review-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);min-height:100%}
figure{background:#eeeff3;display:grid;place-items:center;margin:0;padding:16px;min-width:0}
img{display:block;max-width:100%;max-height:calc(100vh - 80px);object-fit:contain;border-radius:6px}
section{min-width:0;border-left:1px solid #dfe3ea}header,footer,.fields{padding:12px 14px}
header,footer{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
header{justify-content:space-between;border-bottom:1px solid #dfe3ea}footer{justify-content:flex-end;border-top:1px solid #dfe3ea}
h1{font-size:14px;margin:0}small,summary,code,pre{font-size:12px;color:#526176}
.tag{padding:2px 7px;border-radius:6px;background:#fcf0d7;color:#785215}
code,pre{overflow-wrap:anywhere}pre{white-space:pre-wrap;margin:6px 0 10px}details{margin:8px 0}summary{cursor:pointer}
label{display:block;margin-top:10px}textarea{width:100%;resize:vertical;margin:4px 0 6px;border-color:#dfe3ea}
footer button{border-color:#dfe3ea}#confirm{background:#14806f;color:#fff;border-color:transparent;font-weight:600}
@media(max-width:660px){.review-grid{grid-template-columns:1fr}figure{padding:10px}img{max-height:34vh}section{border-left:0}}
@media(prefers-color-scheme:dark){
body{background:#1e2128;color:#e4e8ef}nav,section,header,footer,#status,#pick,footer button,textarea{border-color:#353a45}
#url,button:hover,button:focus-visible{background:#292d35;color:#c7d0e3}#error,#status,small,summary,code,pre{color:#c7d0e3}
figure{background:#15171c}.tag{background:#353027;color:#efbd68}#confirm{background:#52d7c3;color:#0d2b28}
:focus-visible{outline-color:#52d7c3}
}
</style><nav><button id="back" title="后退" aria-label="后退">←</button><button id="forward" title="前进" aria-label="前进">→</button>
<button id="reload" title="刷新" aria-label="刷新">↻</button><span id="url"></span><button id="pick" disabled>选取元素</button>
<button id="external" title="在外部浏览器打开" aria-label="在外部浏览器打开">↗</button></nav>
<p id="status" role="status" hidden></p>
<div id="error"><p>网页加载失败，请检查地址或网络连接。</p><button id="retry">重试</button></div>
<main id="review" hidden><div class="review-grid">
<figure><img id="image" alt="选区截图"></figure>
<section><header><h1 id="review-title" tabindex="-1">检查选区</h1><small class="tag">不可信网页资料</small></header>
<div class="fields"><code id="selector"></code>
<details id="details"><summary>查看文本、HTML 和样式</summary>
<pre id="text" aria-label="可见文本"></pre><pre id="html" aria-label="精简 HTML"></pre><pre id="styles" aria-label="计算样式"></pre></details>
<label for="note">修改说明</label><textarea id="note" rows="2" maxlength="4000" placeholder="说明想修改的地方"></textarea>
<small id="privacy">请检查截图中的隐私信息。</small></div>
<footer><button id="cancel">取消</button><button id="reselect">重选</button><button id="confirm"></button></footer>
</section></div></main>
<script>
const byId = id => document.getElementById(id);
let sequence = 0, revision = 0, pickState = { phase: 'idle' }, canPick = false;
const command = (name, operation = '') => { document.title = name + ':' + (++sequence) + ':' + operation; };
for (const id of ['back', 'forward', 'reload', 'external', 'retry']) byId(id).onclick = () => command(id);
const trusted = (id, callback) => { byId(id).onclick = event => { if (event.isTrusted) callback(); }; };
const updatePick = () => {
  byId('pick').disabled = pickState.phase === 'idle' ? !canPick : pickState.phase === 'review';
  byId('pick').textContent = pickState.phase === 'picking' ? '取消选取' : '选取元素';
};
trusted('pick', () => pickState.id ? command('cancel', pickState.id) : command('pick'));
for (const id of ['cancel', 'reselect', 'confirm']) trusted(id, () => {
  if (pickState.phase === 'review') command(id, pickState.id);
});
document.addEventListener('keydown', event => {
  if (event.isTrusted && event.key === 'Escape' && pickState.id) {
    event.preventDefault();
    command('cancel', pickState.id);
  }
});
window.setPreviewState = state => {
  const url = state.url.slice(0, 2048);
  byId('url').textContent = url;
  byId('url').title = url;
  byId('back').disabled = !state.back;
  byId('forward').disabled = !state.forward;
  byId('error').style.display = state.failed ? 'block' : 'none';
  canPick = state.canPick;
  updatePick();
};
window.setPickState = (state, nextRevision) => {
  if (nextRevision <= revision) return;
  revision = nextRevision;
  const sameReview = state.phase === 'review' && pickState.phase === 'review' && pickState.id === state.id;
  pickState = { phase: state.phase, id: state.id };
  byId('review').hidden = state.phase !== 'review';
  byId('status').hidden = !state.message;
  byId('status').textContent = state.message || '';
  byId('status').title = state.message || '';
  updatePick();
  if (state.phase === 'review') {
    if (sameReview) return;
    byId('image').src = state.image;
    byId('selector').textContent = (state.kind === 'region' ? '框选 · ' : '') + state.selector;
    byId('text').textContent = state.text;
    byId('html').textContent = state.html;
    byId('styles').textContent = Object.entries(state.styles).map(([name, value]) => name + ': ' + value).join('\\n');
    byId('details').open = false;
    byId('note').value = '';
    byId('confirm').textContent = state.task ? '加入任务草稿' : '复制提示词';
    byId('privacy').textContent = state.task ? '请检查截图中的隐私信息。加入草稿后仍需手动发送。' : '请检查截图中的隐私信息。确认后复制含截图路径的提示词。';
    byId('review-title').focus();
  } else {
    byId('image').removeAttribute('src');
    for (const id of ['selector', 'text', 'html', 'styles']) byId(id).textContent = '';
    byId('note').value = '';
    if (state.phase === 'idle' && state.focus) byId('pick').focus();
  }
};
window.getPickNote = id => pickState.phase === 'review' && pickState.id === id ? byId('note').value : null;
</script></html>`
