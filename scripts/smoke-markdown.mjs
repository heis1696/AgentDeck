// Renderer Markdown 渲染冒烟：协议标记卡片化与「内容不丢失」回归。
// 真实事故：未闭合 / 缺 to 的协议标记漏进 ReactMarkdown（未启用 rehype-raw，
// CommonMark HTML block 一路吞到空行）→ 正文整段消失；且非贪婪幻影配对会把
// 后方真实派单的闭合标签认领过来，连卡片带正文一起吞掉。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-markdown.cjs')
await build({
  entryPoints: [path.join(root, 'src/renderer/src/components/Markdown.tsx')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  jsx: 'automatic',
  external: ['react', 'react-dom']
})
const { Markdown, DelegateCard, ContinueCard, RoundChip, ReviewChip, ConsultCard, InvestigateCard, renderStreamingMarkers } = await import(pathToFileURL(outfile).href)
const render = (text) => renderToStaticMarkup(React.createElement(Markdown, { text }))
const ok = (condition, label) => {
  console.log(`  ${condition ? '✓' : '✗'} ${label}`)
  if (!condition) process.exitCode = 1
}
const has = (html, needle) => html.includes(needle)

// 普通 Markdown 照常渲染
ok(has(render('# 标题\n\n正文 **加粗**'), '正文'), 'plain markdown renders')

// 完整派单 → 委派卡片 + 周围正文保留
const closed = render('开工前说明\n<delegate to="zcode" reason="并行">实现 A</delegate>\n收尾说明')
ok(has(closed, 'delegate-card') && has(closed, '实现 A') && has(closed, '开工前说明') && has(closed, '收尾说明'), 'closed delegate becomes a card with surrounding prose')

// 未闭合标记 + 后方真实派单：两张卡片，中间/后方内容不丢（幻影吞单回归）
const unclosed = render('开头\n<delegate to="alice">这段被截断\n\n中间正文必须可见\n<delegate to="bob">真实派单 B</delegate>\n结尾')
ok(unclosed.split('delegate-card-head').length - 1 === 2, 'unclosed + real delegate produce two cards')
ok(has(unclosed, '这段被截断') && has(unclosed, '中间正文必须可见') && has(unclosed, '真实派单 B') && has(unclosed, '结尾'), 'content around markers survives (no phantom swallow)')
ok(has(unclosed, '未闭合'), 'truncated marker is labeled')

// 缺 to 的成对标记 → 降级卡片，不漏原始标签
const noTo = render('<delegate>没有目标</delegate>\n正文保留')
ok(has(noTo, 'delegate-card') && !has(noTo, '&lt;delegate') && has(noTo, '正文保留'), 'delegate without to falls back to card, no raw tag leak')

// 游离闭合标签被吞掉，前后正文保留
const stray = render('前文\n</delegate>\n后文')
ok(!has(stray, '&lt;/delegate') && has(stray, '前文') && has(stray, '后文'), 'stray closing tag is swallowed')

// round 漏写自闭合斜杠 → 仍渲染自评芯片
ok(has(render('<round outcome="action" reason="ok">'), 'round-chip'), 'round without slash still renders as chip')

// 围栏代码块里的普通 HTML 标签原样可见（不随协议扫描被吞）
const fenced = render('```\n<div>hello</div>\n```')
ok(has(fenced.replace(/&lt;/g, '<').replace(/&gt;/g, '>'), '<div>hello</div>'), 'html inside fenced code stays visible')

// 回归：行内反引号与围栏代码块里的协议标签字面量不触发卡片化（真实事故：总结里写 `<continue>` 变出假紫色阶段接力卡并吞掉整行）
const inlineContinue = render('遇 `failed` / `pendingQuestion` / `<continue>` 接力后继 / 关机时自动暂停保留队列。')
ok(!has(inlineContinue, 'continue-card'), 'inline code `<continue>` does not render fake ContinueCard')
ok(has(inlineContinue, '<code>&lt;continue&gt;</code>') && has(inlineContinue, '接力后继') && has(inlineContinue, '自动暂停保留队列'), 'inline code `<continue>` keeps code element and full surrounding prose')

const inlineAllTags = render('提及 `<delegate to="x">y</delegate>`、`<round outcome="action"/>`、`<review of="#1" verdict="pass"/>` 与 `` `<continue>` `` 均只作代码展示')
ok(!has(inlineAllTags, 'delegate-card') && !has(inlineAllTags, 'continue-card') && !has(inlineAllTags, 'round-chip') && !has(inlineAllTags, 'review-chip'), 'inline code protocol tags never become cards or chips')

const fencedProtocol = render('示例：\n```xml\n<continue start="auto">阶段2：示例简报</continue>\n<delegate to="zcode">示例派单</delegate>\n```\n~~~html\n<continue start="parked">波浪围栏</continue>\n~~~\n结尾保留')
ok(!has(fencedProtocol, 'continue-card') && !has(fencedProtocol, 'delegate-card') && has(fencedProtocol, 'md-code') && has(fencedProtocol, '结尾保留'), 'fenced code blocks (backtick & tilde) keep protocol tags as code')

// 孤立未闭合反引号不得屏蔽后方真实协议卡片
const strayBacktick = render('这里有个孤立反引号 ` 没闭合\n\n<delegate to="zcode">真实派单正文</delegate>')
ok(has(strayBacktick, 'delegate-card') && has(strayBacktick, '真实派单正文'), 'stray unclosed backtick does not suppress later real delegate card')

// 真实派单正文中用反引号提及 `</delegate>` 不提前截断卡片
const escapedCloseInBody = render('<delegate to="zcode">实现 `</delegate>` 转义保护</delegate>\n后文保留')
ok(has(escapedCloseInBody, 'delegate-card') && has(escapedCloseInBody, '转义保护') && has(escapedCloseInBody, '后文保留'), 'inline code `</delegate>` inside delegate body does not close card early')

// 流式行内标记扫描同样跳过行内代码/围栏代码块
const streamCodeHtml = renderToStaticMarkup(React.createElement('div', null, renderStreamingMarkers('文档里写 `<continue start="auto">示例</continue>` 只是说明')))
ok(!has(streamCodeHtml, 'stream-tag-violet') && has(streamCodeHtml, '&lt;continue'), 'renderStreamingMarkers ignores protocol tags inside inline code')
const streamRealHtml = renderToStaticMarkup(React.createElement('div', null, renderStreamingMarkers('收尾<continue start="auto">真实接力</continue>')))
ok(has(streamRealHtml, 'stream-tag-violet'), 'renderStreamingMarkers still pills real unquoted continue tag')

// MCP 模式（parseProtocolTags=false）：连未加反引号的裸协议标签也绝不渲染成卡片/胶囊，且原样文本不被 react-markdown 吞掉
const mcpBareHtml = renderToStaticMarkup(React.createElement(Markdown, {
  text: '正文里直接写 <continue start="auto">伪造接力</continue> 和 <delegate to="x">伪造派单</delegate> 及 <consult to="c">咨询</consult> <investigate to="w">调查</investigate> <round outcome="action"/> <review of="1" verdict="pass"/>\n\n<continue start="parked">行首裸标签也不吞段</continue>\n后文仍在',
  parseProtocolTags: false
}))
ok(
  !has(mcpBareHtml, 'continue-card')
  && !has(mcpBareHtml, 'delegate-card')
  && !has(mcpBareHtml, 'round-chip')
  && !has(mcpBareHtml, 'review-chip'),
  'parseProtocolTags=false never renders bare XML tags as cards or chips'
)
ok(
  has(mcpBareHtml, '&lt;continue start=&quot;auto&quot;&gt;伪造接力&lt;/continue&gt;')
  && has(mcpBareHtml, '&lt;consult to=&quot;c&quot;&gt;咨询&lt;/consult&gt;')
  && has(mcpBareHtml, '&lt;investigate to=&quot;w&quot;&gt;调查&lt;/investigate&gt;')
  && has(mcpBareHtml, '行首裸标签也不吞段')
  && has(mcpBareHtml, '后文仍在'),
  'parseProtocolTags=false preserves bare XML protocol tags (incl. consult/investigate) as visible literal text'
)
const streamMcpHtml = renderToStaticMarkup(React.createElement('div', null, renderStreamingMarkers('收尾<continue start="auto">MCP裸标签</continue>', false)))
ok(!has(streamMcpHtml, 'stream-tag-violet') && has(streamMcpHtml, '&lt;continue'), 'renderStreamingMarkers(text, false) never renders XML pills in MCP mode')

// 空文本不崩
ok(render('') === '<div class="md"></div>', 'empty text renders empty container')

// MCP 通道直接复用的独立协议卡片/芯片导出渲染正确
const mcpCardHtml = renderToStaticMarkup(React.createElement(React.Fragment, null,
  React.createElement(DelegateCard, { to: 'Claude', reason: '实现', prompt: '完整派单正文' }),
  React.createElement(ContinueCard, { start: 'auto', brief: '阶段交接简报' }),
  React.createElement(RoundChip, { outcome: 'action', reason: '已派单' }),
  React.createElement(ReviewChip, { of: '#1', verdict: 'pass', note: '验证通过' }),
  React.createElement(ConsultCard, { to: 'Codex', reason: '架构对齐', prompt: '确认接口边界' }),
  React.createElement(InvestigateCard, { to: 'ZCode', reason: '只读排查', prompt: '检查日志路径' })
))
ok(
  has(mcpCardHtml, 'delegate-card')
  && has(mcpCardHtml, 'continue-card')
  && has(mcpCardHtml, 'round-chip')
  && has(mcpCardHtml, 'review-chip')
  && has(mcpCardHtml, 'delegate-card-consult')
  && has(mcpCardHtml, 'delegate-card-investigate')
  && has(mcpCardHtml, '完整派单正文')
  && has(mcpCardHtml, '阶段交接简报'),
  'standalone protocol cards/chips render for MCP action timeline'
)

// ---------- 多彩渲染回归（五色 Callout / 语言色标 / diff·powershell·markdown 高亮 / 表格容器） ----------
// 基准原型：docs/preview/chat-colorful-v1.html（DOM 结构与类名必须严格对齐）

// 五类 Callout：多行体渲染对应色卡，[!TYPE] 标记剥除不残余字面量
const CALLOUT_CASES = [
  ['NOTE', 'note', '说明 · NOTE'],
  ['TIP', 'tip', '技巧 · TIP'],
  ['IMPORTANT', 'important', '重要 · IMPORTANT'],
  ['WARNING', 'warning', '注意 · WARNING'],
  ['CAUTION', 'caution', '警告 · CAUTION']
]
for (const [marker, kind, label] of CALLOUT_CASES) {
  const html = render(`> [!${marker}]\n> 提示正文保持完整`)
  ok(
    has(html, `md-callout md-callout-${kind}`)
      && has(html, 'md-callout-icon')
      && has(html, label)
      && has(html, '提示正文保持完整')
      && !has(html, `[!${marker}]`),
    `callout [!${marker}] renders as md-callout-${kind} with marker stripped`
  )
}

// 单行 + 行内格式（加粗/行内代码）紧跟标记不丢
const inlineCallout = render('> [!TIP] **加粗要点** 与 `code` 同行')
ok(
  has(inlineCallout, 'md-callout md-callout-tip')
    && has(inlineCallout, '<strong>加粗要点</strong>')
    && has(inlineCallout, '<code>code</code>')
    && !has(inlineCallout, '[!TIP]'),
  'single-line callout keeps inline nodes after marker'
)

// 仅标题行：无 body 容器
const titleOnly = render('> [!IMPORTANT]')
ok(has(titleOnly, 'md-callout md-callout-important') && !has(titleOnly, 'md-callout-body'), 'title-only callout renders without body')

// 多段正文保留
const multiPara = render('> [!WARNING]\n> 第一段\n>\n> 第二段')
ok(has(multiPara, 'md-callout md-callout-warning') && has(multiPara, '第一段') && has(multiPara, '第二段'), 'multi-paragraph callout keeps all paragraphs')

// 标记独占首段：剥空的引导段不留空 <p></p> 占位（否则 body 顶部多出一块段距）
const loneMarker = render('> [!NOTE]\n>\n> 独立第二段')
ok(
  has(loneMarker, 'md-callout-body')
    && has(loneMarker, '<p>独立第二段</p>')
    && !has(loneMarker, '<p></p>'),
  'marker-only first paragraph is dropped, no empty <p> placeholder in body'
)

// 小写标记同样识别
ok(has(render('> [!caution]\n> 小写'), 'md-callout md-callout-caution'), 'lowercase marker is case-insensitive')

// 普通引用块不误判为 callout
const plainQuote = render('> 普通引用保持原样')
ok(has(plainQuote, '<blockquote>') && !has(plainQuote, 'md-callout'), 'plain blockquote stays blockquote')

// CodeCard 语言色标（data-lang-tone）与色点
const toneOf = (lang, code) => render('```' + lang + '\n' + code + '\n```')
ok(has(toneOf('ts', 'const a = 1'), 'data-lang-tone="ts"'), 'ts block gets data-lang-tone=ts')
ok(has(toneOf('py', 'x = 1'), 'data-lang-tone="py"'), 'py block gets data-lang-tone=py')
ok(has(toneOf('bash', 'echo hi'), 'data-lang-tone="shell"'), 'bash block gets data-lang-tone=shell')
ok(has(toneOf('diff', '+ a'), 'data-lang-tone="diff"'), 'diff block gets data-lang-tone=diff')
ok(has(render('```\nplain text\n```'), 'data-lang-tone="plain"'), 'unspecified block gets data-lang-tone=plain')
ok(has(toneOf('ts', 'const a = 1'), 'md-code-dot'), 'code card renders md-code-dot')

// diff 高亮：增删行分色，文件头/hunk 头保留 com/kw
const diffHtml = render('```diff\n--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n-old line\n+new line\ncontext\n```')
ok(
  has(diffHtml, '<span class="tok-com">--- a/f.txt</span>')
    && has(diffHtml, '<span class="tok-com">+++ b/f.txt</span>')
    && has(diffHtml, '<span class="tok-kw">@@ -1,2 +1,2 @@</span>')
    && has(diffHtml, '<span class="tok-diff-del">-old line</span>')
    && has(diffHtml, '<span class="tok-diff-add">+new line</span>')
    && has(diffHtml, 'context'),
  'diff lines get tok-diff-add/tok-diff-del; headers and hunk keep com/kw'
)

// powershell 高亮：行/块注释、cmdlet、$变量
const psHtml = render('```powershell\n# 注释\n<# 块注释 #>\nGet-ChildItem -Path $env:PATH\n```')
ok(
  has(psHtml, '<span class="tok-com"># 注释</span>')
    && has(psHtml, '&lt;# 块注释 #&gt;')
    && has(psHtml, '<span class="tok-fn">Get-ChildItem</span>')
    && has(psHtml, '<span class="tok-prop">$env:PATH</span>'),
  'powershell recipe highlights comments/cmdlets/vars'
)

// 双引号 here-string：闭合符是 "@（曾误写为 "@" 导致整段不命中）；SSR 会把文本引号转义为 &quot;
const psHere = render('```powershell\n@"\nhello\n"@\n```')
ok(has(psHere, '<span class="tok-str">@&quot;\nhello\n&quot;@</span>'), 'powershell double-quoted here-string hits tok-str')

// markdown 高亮：标题/加粗/行内代码/列表符号
const mdCodeHtml = render('```markdown\n# 标题\n**加粗** `code`\n- 列表\n```')
ok(
  has(mdCodeHtml, '<span class="tok-kw"># 标题</span>')
    && has(mdCodeHtml, '<span class="tok-type">**加粗**</span>')
    && has(mdCodeHtml, '<span class="tok-str">`code`</span>')
    && has(mdCodeHtml, '<span class="tok-attr">'),
  'markdown recipe highlights headings/bold/inline-code/list markers'
)

// GFM 表格被 .md-table-wrap 包裹
const tableHtml = render('| 语义 | 值 |\n| --- | --- |\n| ts | 蓝 |')
ok(has(tableHtml, 'md-table-wrap') && has(tableHtml, '<table>') && has(tableHtml, '<th>'), 'GFM table wrapped in .md-table-wrap')

// ---------- 问题 1：流式行内标记复用最终扫描的配对逻辑 ----------
const streamPairHtml = renderToStaticMarkup(React.createElement('div', null, renderStreamingMarkers('<delegate to="A">first\n\nTail\n<delegate to="B">real</delegate>')))
ok(
  has(streamPairHtml, 'first')
  && has(streamPairHtml, 'Tail')
  && has(streamPairHtml, '委派 → B')
  && !has(streamPairHtml, '委派 → A')
  && has(streamPairHtml, '&lt;delegate to=&quot;A&quot;&gt;')
  && streamPairHtml.split('stream-tag').length - 1 === 1,
  'streaming markers: unclosed delegate stays raw, later closed pair still pills (no phantom swallow)'
)

const streamContHtml = renderToStaticMarkup(React.createElement('div', null, renderStreamingMarkers('<continue start="auto">first\n\nTail\n<continue start="parked">real</continue>')))
ok(
  has(streamContHtml, 'Tail')
  && has(streamContHtml, '阶段接力')
  && has(streamContHtml, '&lt;continue start=&quot;auto&quot;&gt;')
  && streamContHtml.split('stream-tag-violet').length - 1 === 1,
  'streaming markers: continue uses the same pairing rule'
)

const streamCodeCloseHtml = renderToStaticMarkup(React.createElement('div', null, renderStreamingMarkers('<delegate to="A">实现 `</delegate>` 转义</delegate>')))
ok(
  streamCodeCloseHtml.split('stream-tag').length - 1 === 1
  && has(streamCodeCloseHtml, '委派 → A')
  && !has(streamCodeCloseHtml, '&lt;/delegate'),
  'streaming markers: inline-code closing tag does not end the pair early'
)

// ---------- 问题 2：collectCodeRanges 补齐 CommonMark 块边界（渲染级） ----------
const quoteFence = render('示例：\n> ```xml\n> <delegate to="x">示例派单</delegate>\n> ```\n结尾')
ok(!has(quoteFence, 'delegate-card') && has(quoteFence, 'md-code') && has(quoteFence, '结尾'), 'fenced code inside blockquote does not card protocol tags')

const nestedQuoteFence = render('> > ~~~xml\n> > <continue start="auto">示例</continue>\n> > ~~~\n')
ok(!has(nestedQuoteFence, 'continue-card') && has(nestedQuoteFence, 'md-code'), 'fenced code inside nested blockquote stays code')

const listFence = render('- 说明\n  ```xml\n  <delegate to="x">示例派单</delegate>\n  ```\n')
ok(!has(listFence, 'delegate-card') && has(listFence, 'md-code'), 'indented fence inside list item stays code')

const orderedFence = render('1. 说明\n    ```xml\n    <delegate to="x">示例派单</delegate>\n    ```\n')
ok(!has(orderedFence, 'delegate-card'), '4-space-indented fence inside ordered list item stays code')

const indentCode = render('上文\n\n    <delegate to="x">示例派单</delegate>\n\n<delegate to="y">真实派单</delegate>')
ok(
  indentCode.split('delegate-card-head').length - 1 === 1
  && has(indentCode, '示例派单')
  && has(indentCode, '真实派单'),
  '4-space indented code block keeps protocol tags as code; real delegate after still cards'
)

const tabCode = render('上文\n\n\t<delegate to="x">示例派单</delegate>\n')
ok(!has(tabCode, 'delegate-card'), 'tab-indented code block keeps protocol tags as code')

const unclosedQuoteFence = render('> ```xml\n> <delegate to="x">示例派单</delegate>\n\n<delegate to="y">真实派单</delegate>')
ok(
  unclosedQuoteFence.split('delegate-card-head').length - 1 === 1
  && has(unclosedQuoteFence, '真实派单'),
  'unclosed fence inside blockquote runs to quote end; real delegate after still cards'
)

// 问题 2 反例：列表续行 / 段落缩进续行里的真实派单仍必须卡片化（不是代码）
const listContinuationReal = render('- 说明\n  <delegate to="x">真实派单</delegate>\n')
ok(has(listContinuationReal, 'delegate-card') && has(listContinuationReal, '真实派单'), 'list continuation line with real delegate still cards (negative: not code)')

const paraContinuationReal = render('段落文字\n    <delegate to="x">真实派单</delegate>')
ok(has(paraContinuationReal, 'delegate-card') && has(paraContinuationReal, '真实派单'), 'indented paragraph continuation with real delegate still cards (negative: not code)')

// MCP 模式：引用内围栏代码不再被补反斜杠（波浪围栏+无语言标签 → 纯文本渲染，可精确断言反斜杠）
const mcpQuoteFenceHtml = renderToStaticMarkup(React.createElement(Markdown, {
  text: '> ~~~\n> <delegate to="x">示例派单</delegate>\n> ~~~\n',
  parseProtocolTags: false
}))
ok(
  has(mcpQuoteFenceHtml, '&lt;delegate to=&quot;x&quot;&gt;示例派单&lt;/delegate&gt;')
  && !has(mcpQuoteFenceHtml, '\\&lt;'),
  'MCP mode does not add escape backslash inside fenced code in blockquotes'
)

// ---------- 问题 3：仅图片的提示卡不丢正文；行内代码标记不误判 ----------
const imageOnlyCallout = render('> [!NOTE]\n> ![fig](image.png)')
ok(
  has(imageOnlyCallout, 'md-callout md-callout-note')
  && has(imageOnlyCallout, 'md-callout-body')
  && has(imageOnlyCallout, 'fig'),
  'callout with image-only body keeps the image paragraph'
)

const inlineCodeMarker = render('> `[!TIP]` 这里是行内代码说明')
ok(
  !has(inlineCodeMarker, 'md-callout')
  && has(inlineCodeMarker, '<blockquote>')
  && has(inlineCodeMarker, '<code>[!TIP]</code>'),
  'inline-code [!TIP] at paragraph start is not a callout marker'
)

// ---------- 问题 4：标题/表头/单元格/行内强调里的裸文件路径链接化（真实 DOM + 文件核实兜底通道） ----------
{
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost/', pretendToBeVisual: true, runScripts: 'outside-only' })
  const { window } = dom
  window.IS_REACT_ACT_ENVIRONMENT = true
  window.MessageChannel = class {
    port1 = { onmessage: null }
    port2 = { postMessage: () => window.setTimeout(() => this.port1.onmessage?.(), 0) }
  }
  // 不提供 resolveLinks：useFileLink 走 Promise.resolve 兜底，所有路径视为存在
  window.agentdeck = {}
  const { outputFiles } = await build({
    stdin: { resolveDir: root, loader: 'tsx', contents: `
      import { createElement, act } from 'react'
      import { createRoot } from 'react-dom/client'
      import { ChatResources } from './src/renderer/src/components/ChatResources'
      import { Markdown } from './src/renderer/src/components/Markdown'
      window.harness = { createElement, act, createRoot, ChatResources, Markdown }
    ` },
    bundle: true, write: false, jsx: 'automatic', platform: 'browser', format: 'iife'
  })
  window.eval(outputFiles[0].text)
  const { createElement, act, createRoot, ChatResources, Markdown } = window.harness
  const domRoot = createRoot(window.document.querySelector('#app'))
  const mdText = [
    '# 见 src/main/index.ts',
    '',
    '| src/main/index.ts | 说明 |',
    '| :- | -: |',
    '| **docs/guide.md** | ~~src/renderer/main.tsx~~ |',
    '',
    '*斜体 docs/guide.md* 与 [**src/main/index.ts**](https://example.com) 链接内不嵌套'
  ].join('\n')
  await act(async () => {
    domRoot.render(createElement(ChatResources, { taskId: 't', workdir: 'C:/proj' }, createElement(Markdown, { text: mdText })))
    await new Promise((resolve) => window.setTimeout(resolve, 30))
  })
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 30))
  })
  const doc = window.document
  const buttonsIn = (selector) => doc.querySelectorAll(selector + ' button.chat-resource')
  ok(
    buttonsIn('h1').length === 1 && doc.querySelector('h1 button.chat-resource').textContent === 'src/main/index.ts',
    'bare file path inside heading becomes a link button'
  )
  const ths = doc.querySelectorAll('th')
  ok(
    ths.length === 2
    && ths[0].style.textAlign === 'left'
    && ths[1].style.textAlign === 'right'
    && buttonsIn('th').length === 1,
    'table header alignment styles are preserved and header cell path becomes a link button'
  )
  const tds = doc.querySelectorAll('td')
  ok(
    tds.length === 2
    && tds[0].style.textAlign === 'left'
    && tds[1].style.textAlign === 'right'
    && buttonsIn('td').length === 2
    && buttonsIn('strong').length === 1
    && buttonsIn('del').length === 1,
    'table cell alignment preserved and cell paths (bold/strike) become link buttons'
  )
  ok(buttonsIn('em').length === 1, 'bare file path inside italic becomes a link button')
  const outerLink = doc.querySelector('button.chat-resource.is-web')
  ok(
    outerLink && outerLink.querySelector('button.chat-resource') === null,
    'link text inside a link is not linkified again (no nested links)'
  )
  await act(async () => domRoot.unmount())
  window.close()
}

if (!process.exitCode) console.log('\n✅ MARKDOWN SMOKE PASSED')
