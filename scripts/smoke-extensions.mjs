// smoke-extensions.mjs：扩展模块冒烟（按 docs/EXTENSIONS-HUB.md §5 + §8.1 + §8.4 + §8.5 + §8.6 + §8.7）
// 覆盖：mcp-store CRUD/非法 transport/逃逸、config-editor JSON 与 codex TOML（.agentdeck-bak 备份）、
// hook-store + 双目标安装卸载、plugin-inventory 三 CLI 容错、sources local/git 全链路（本地 fixture 仓库，不联网）、catalog、
// 插件市场闭环（注册/状态/装卸：假 home + 假 claude CLI 垫片，绝不 spawn 真 claude）
// 目录/家目录全部参数注入临时目录，绝不碰真实 ~/.claude ~/.zcode ~/.codex
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ext-smoke-'))
const bundles = {}
for (const name of ['mcp-store', 'hook-store', 'config-editor', 'plugin-inventory', 'plugin-cli', 'sources', 'extension-catalog', 'skill-targets', 'cli-scanner']) {
  const file = path.join(outDir, `${name}.cjs`)
  await build({ entryPoints: [path.join(root, 'src/main', `${name}.ts`)], outfile: file, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
  bundles[name] = await import(pathToFileURL(file).href)
}
const mcp = bundles['mcp-store']
const hooks = bundles['hook-store']
const editor = bundles['config-editor']
const plugins = bundles['plugin-inventory']
const pluginCli = bundles['plugin-cli']
const sources = bundles['sources']
const catalog = bundles['extension-catalog']
const skillTargets = bundles['skill-targets']
const scanner = bundles['cli-scanner']

let failed = 0
const ok = (condition, label) => {
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) failed++
}
const expectReject = (fn, label) => {
  try { fn(); ok(false, `${label}（应拒绝却通过了）`) } catch { ok(true, label) }
}
const expectRejectAsync = async (fn, label) => {
  try { await fn(); ok(false, `${label}（应拒绝却通过了）`) } catch { ok(true, label) }
}
const shared = path.join(outDir, 'shared')
const home = path.join(outDir, 'home')

// === 场景 1：mcp-store save/list/read/rename/delete + 非法 transport + 名字逃逸 ===
console.log('场景 1：mcp-store')
const stdio = { type: 'stdio', command: 'uvx', args: ['mcp-server-git'], env: { RUST_LOG: 'info' } }
const meta = mcp.saveMcp(shared, { name: 'git-mcp', description: 'Git 仓库 MCP', transport: stdio })
ok(meta.name === 'git-mcp' && meta.file.endsWith(path.join('mcp', 'git-mcp.mcp.json')) && meta.updatedAt > 0, 'saveMcp 返回 McpMeta')
ok(mcp.readMcp(shared, 'git-mcp').transport.command === 'uvx', 'readMcp transport 往返')
mcp.saveMcp(shared, { name: 'remote', description: '远端', transport: { type: 'http', url: 'https://mcp.example/sse', headers: { Authorization: 'Bearer t' } } })
mcp.saveMcp(shared, { name: 'legacy', description: 'sse', transport: { type: 'sse', url: 'https://mcp.example/legacy' } })
const metas = mcp.listMcp(shared)
ok(metas.map((item) => item.name).join(',') === 'git-mcp,legacy,remote', 'listMcp 名字升序')
ok(mcp.readMcp(shared, 'remote').transport.type === 'http' && mcp.readMcp(shared, 'legacy').transport.type === 'sse', 'http/sse 往返')
mcp.saveMcp(shared, { name: 'renamed', description: '改名', transport: stdio, }, 'git-mcp')
ok(!fs.existsSync(path.join(shared, 'mcp', 'git-mcp.mcp.json')) && fs.existsSync(path.join(shared, 'mcp', 'renamed.mcp.json')), '重命名即文件改名')
expectReject(() => mcp.saveMcp(shared, { name: 'remote', description: '', transport: stdio }, 'renamed'), '重命名到已存在名字被拒绝')
for (const [label, transport] of [
  ['未知 type', { type: 'ws', url: 'wss://x' }],
  ['stdio 缺 command', { type: 'stdio' }],
  ['stdio 未知字段', { type: 'stdio', command: 'x', junk: 1 }],
  ['stdio args 非字符串数组', { type: 'stdio', command: 'x', args: [1] }],
  ['stdio env 值非字符串', { type: 'stdio', command: 'x', env: { A: 2 } }],
  ['http 缺 url', { type: 'http' }],
  ['http 未知字段', { type: 'http', url: 'https://x', timeoutMs: 5 }]
]) {
  expectReject(() => mcp.saveMcp(shared, { name: 'bad', description: '', transport }), `saveMcp 拒绝非法 transport（${label}）`)
}
for (const bad of ['../evil', 'a/b', 'a\\b', '', 'Upper']) {
  expectReject(() => mcp.saveMcp(shared, { name: bad, description: '', transport: stdio }), `saveMcp 拒绝非法名: ${JSON.stringify(bad)}`)
}
expectReject(() => mcp.deleteMcp(shared, '../evil'), 'deleteMcp 拒绝 .. 逃逸')
ok(!fs.existsSync(path.join(shared, 'evil.mcp.json')) && !fs.existsSync(path.join(outDir, 'evil.mcp.json')), '逃逸尝试没有在共享目录外留下文件')
fs.writeFileSync(path.join(shared, 'mcp', 'broken.mcp.json'), '{oops')
ok(!mcp.listMcp(shared).some((item) => item.name === 'broken'), '坏 JSON 文件被 list 跳过')
mcp.deleteMcp(shared, 'renamed')
mcp.deleteMcp(shared, 'legacy')
ok(!mcp.listMcp(shared).some((item) => item.name === 'renamed'), 'deleteMcp 移除条目')

// === 场景 2：config-editor JSON（claude / zcode）+ .agentdeck-bak ===
console.log('场景 2：config-editor JSON')
fs.mkdirSync(home, { recursive: true })
const claudeJson = path.join(home, '.claude.json')
fs.writeFileSync(claudeJson, JSON.stringify({ model: 'opus', mcpServers: { other: { type: 'stdio', command: 'keep-me' } } }))
editor.installMcpToClaude(home, 'git-mcp', stdio)
const claudeConfig = JSON.parse(fs.readFileSync(claudeJson, 'utf8'))
ok(claudeConfig.model === 'opus' && claudeConfig.mcpServers.other.command === 'keep-me', 'claude 装入后其它键/服务器原样')
ok(claudeConfig.mcpServers['git-mcp'].args[0] === 'mcp-server-git', 'claude mcpServers[name] 写入')
const claudeBak = path.join(home, '.claude.json.agentdeck-bak')
ok(fs.existsSync(claudeBak), '.agentdeck-bak 备份生成')
ok(JSON.parse(fs.readFileSync(claudeBak, 'utf8')).mcpServers && !JSON.parse(fs.readFileSync(claudeBak, 'utf8')).mcpServers['git-mcp'], '备份内容是装入前状态')
// 已存在 .bak 不覆盖：再改配置再装入，备份仍是最初状态
editor.installMcpToClaude(home, 'git-mcp', { ...stdio, args: ['changed'] })
ok(JSON.parse(fs.readFileSync(claudeBak, 'utf8')).mcpServers.other.command === 'keep-me' && !JSON.parse(fs.readFileSync(claudeBak, 'utf8')).mcpServers['git-mcp'], '已存在 .bak 不被覆盖')
// undefined 字段剥离：args undefined 不落盘
editor.installMcpToClaude(home, 'no-args', { type: 'stdio', command: 'x', args: undefined })
ok(!('args' in JSON.parse(fs.readFileSync(claudeJson, 'utf8')).mcpServers['no-args']), 'claude 装入剥离 undefined 字段')
// zcode：嵌套 mcp.servers + 严格 canonical（未知字段剥离，cwd 保留）
const zcodeJson = path.join(home, '.zcode', 'cli', 'config.json')
fs.mkdirSync(path.dirname(zcodeJson), { recursive: true })
fs.writeFileSync(zcodeJson, JSON.stringify({ theme: 'dark', other: { nested: true } }))
editor.installMcpToZcode(home, 'git-mcp', { type: 'stdio', command: 'uvx', args: ['a'], env: { K: 'V' }, cwd: '/work', junk: 'strip-me' })
const zcodeConfig = JSON.parse(fs.readFileSync(zcodeJson, 'utf8'))
ok(zcodeConfig.theme === 'dark' && zcodeConfig.other.nested === true, 'zcode 装入后其它键原样')
const zInstalled = zcodeConfig.mcp.servers['git-mcp']
ok(zInstalled && zInstalled.command === 'uvx' && zInstalled.cwd === '/work', 'zcode mcp.servers 嵌套两级写入')
ok(!('junk' in zInstalled) && !('timeoutMs' in zInstalled), 'zcode 剥离 canonical 以外字段')
editor.installMcpToZcode(home, 'remote-mcp', { type: 'http', url: 'https://mcp.example', headers: { A: 'b' } })
ok(JSON.parse(fs.readFileSync(zcodeJson, 'utf8')).mcp.servers['remote-mcp'].url === 'https://mcp.example', 'zcode http canonical（type/url/headers）')
// 状态判定：装后 in-sync，改动 outdated
ok(editor.mcpState(home, 'claude', 'git-mcp', { ...stdio, args: ['changed'] }) === 'in-sync', 'claude 状态 in-sync')
ok(editor.mcpState(home, 'zcode', 'git-mcp', { type: 'stdio', command: 'uvx', args: ['a'], env: { K: 'V' }, cwd: '/work', junk: 'x' }) === 'in-sync', 'zcode 状态 in-sync（canonical 归一化剥 junk）')
ok(editor.mcpState(home, 'claude', 'git-mcp', { ...stdio, args: ['changed'], env: { RUST_LOG: 'debug' } }) === 'outdated', '改动后 outdated')
ok(editor.mcpState(home, 'claude', 'absent', stdio) === 'missing' && editor.mcpState(home, 'codex', 'git-mcp', stdio) === 'missing', '未安装为 missing')
// 卸载：删自己的键，保留其它键；删空保留空容器
ok(editor.uninstallMcpFromJson(claudeJson, editor.claudeMcpContainer, 'git-mcp'), 'claude 卸载发生删除')
const afterUninstall = JSON.parse(fs.readFileSync(claudeJson, 'utf8'))
ok(!afterUninstall.mcpServers['git-mcp'] && afterUninstall.mcpServers.other.command === 'keep-me' && afterUninstall.model === 'opus', 'claude 卸载只删自己的键')
editor.uninstallMcpFromJson(claudeJson, editor.claudeMcpContainer, 'no-args')
ok(JSON.parse(fs.readFileSync(claudeJson, 'utf8')).mcpServers.other.command === 'keep-me', '卸载不惊扰其它键')
// 容器删空保留空对象（专用文件验证，不受种子里的 other 服务器影响）
const soloJson = path.join(home, 'solo.json')
fs.writeFileSync(soloJson, JSON.stringify({ mcpServers: { only: { type: 'stdio', command: 'x' } }, note: 'keep' }))
editor.uninstallMcpFromJson(soloJson, editor.claudeMcpContainer, 'only')
const emptied = JSON.parse(fs.readFileSync(soloJson, 'utf8'))
ok(emptied.mcpServers && Object.keys(emptied.mcpServers).length === 0 && emptied.note === 'keep', 'mcpServers 删空保留空对象')

// === 场景 3：config-editor TOML（codex 块级文本操作） ===
console.log('场景 3：config-editor TOML')
const codexToml = path.join(home, '.codex', 'config.toml')
fs.mkdirSync(path.dirname(codexToml), { recursive: true })
fs.writeFileSync(codexToml, '# 用户手工注释\n[profile.dev]\nmodel = "gpt"\n\n[mcp_servers.keep]\ncommand = "keep-cmd"\n')
const tricky = { type: 'stdio', command: 'C:\\tools\\my tool.exe', args: ['--flag "quoted"', 'a\nb'], env: { TOKEN: 'a"b' } }
ok(editor.installMcpToCodex(home, 'tricky', tricky).ok === true, 'codex 装入 stdio 返回 ok')
const tomlText = fs.readFileSync(codexToml, 'utf8')
ok(tomlText.includes('[mcp_servers.tricky]') && tomlText.includes('[mcp_servers.tricky.env]'), 'codex 生成块头与 env 子表')
ok(tomlText.includes('"C:\\\\tools\\\\my tool.exe"') && tomlText.includes('"--flag \\"quoted\\""') && tomlText.includes('"a\\nb"'), 'codex 字符串/数组转义正确')
ok(tomlText.includes('[profile.dev]') && tomlText.includes('command = "keep-cmd"') && tomlText.includes('# 用户手工注释'), 'codex 其它 TOML 内容不动')
ok(editor.mcpState(home, 'codex', 'tricky', tricky) === 'in-sync', 'codex 状态 in-sync（TOML 块解析回同形对象）')
ok(editor.mcpState(home, 'codex', 'tricky', { ...tricky, args: ['changed'] }) === 'outdated', 'codex 改动后 outdated')
// 重装替换不残留
editor.installMcpToCodex(home, 'tricky', { type: 'stdio', command: 'new-cmd', args: ['only'] })
const reinstalled = fs.readFileSync(codexToml, 'utf8')
ok(reinstalled.includes('command = "new-cmd"') && !reinstalled.includes('my tool.exe') && !reinstalled.includes('TOKEN'), 'codex 重装替换不残留旧块')
ok((reinstalled.match(/\[mcp_servers\.tricky]/g) || []).length === 1, 'codex 重装只保留一个块')
// http/sse 跳过并注明
const skipped = editor.installMcpToCodex(home, 'remote-mcp', { type: 'http', url: 'https://mcp.example' })
ok(skipped.ok === false && skipped.skipped === true && skipped.reason.includes('stdio'), 'codex 对非 stdio 跳过并注明')
ok(!fs.readFileSync(codexToml, 'utf8').includes('mcp_servers.remote-mcp'), '跳过不落盘')
// 备份 + 卸载
ok(fs.existsSync(path.join(home, '.codex', 'config.toml.agentdeck-bak')), 'codex .agentdeck-bak 备份生成')
ok(editor.uninstallMcpFromCodex(home, 'tricky'), 'codex 卸载删除块')
const afterCodexUninstall = fs.readFileSync(codexToml, 'utf8')
ok(!afterCodexUninstall.includes('mcp_servers.tricky') && afterCodexUninstall.includes('command = "keep-cmd"') && afterCodexUninstall.includes('[profile.dev]'), 'codex 卸载不伤其它块')
ok(editor.mcpState(home, 'codex', 'tricky', tricky) === 'missing', 'codex 卸载后 missing')

// === 场景 4：hook-store + 双目标安装/卸载 ===
console.log('场景 4：hook-store 与安装')
const events = {
  PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node guard.js', timeoutMs: 30 }, { type: 'command', command: 'node log.js' }] }],
  Stop: [{ hooks: [{ type: 'command', command: 'node stop.js' }] }]
}
const hookMeta = hooks.saveHook(shared, 'guard', { description: '命令守卫', body: '# 说明\n守卫所有 Bash 调用', events })
ok(hookMeta.name === 'guard' && hookMeta.events.PreToolUse.length === 1 && hookMeta.dir.endsWith(path.join('hooks', 'guard')), 'saveHook 返回 HookMeta')
const hookDetail = hooks.readHook(shared, 'guard')
ok(hookDetail.body === '# 说明\n守卫所有 Bash 调用' && hookDetail.description === '命令守卫', 'readHook body 为去 frontmatter 正文')
const hookMd = fs.readFileSync(path.join(shared, 'hooks', 'guard', 'HOOK.md'), 'utf8')
ok(hookMd.startsWith('---\nname: guard\ndescription: 命令守卫\n---'), 'HOOK.md frontmatter 落盘')
ok(JSON.parse(fs.readFileSync(path.join(shared, 'hooks', 'guard', 'hook.json'), 'utf8')).events.Stop.length === 1, 'hook.json 事件定义落盘')
for (const [label, input] of [
  ['事件名非法', { description: '', body: '', events: { '1bad': [{ hooks: [{ type: 'command', command: 'x' }] }] } }],
  ['组缺 hooks', { description: '', body: '', events: { Stop: [{ matcher: 'A' }] } }],
  ['未知字段', { description: '', body: '', events: { Stop: [{ hooks: [], junk: 1 }] } }],
  ['type 非 command', { description: '', body: '', events: { Stop: [{ hooks: [{ type: 'prompt', command: 'x' }] }] } }],
  ['command 空', { description: '', body: '', events: { Stop: [{ hooks: [{ type: 'command', command: ' ' }] }] } }],
  ['timeoutMs 非正数', { description: '', body: '', events: { Stop: [{ hooks: [{ type: 'command', command: 'x', timeoutMs: 0 }] }] } }]
]) {
  expectReject(() => hooks.saveHook(shared, 'bad-hook', input), `saveHook 拒绝非法 events（${label}）`)
}
hooks.saveHook(shared, 'guard-renamed', { description: '', body: '', events: {}, originName: 'guard' })
ok(!fs.existsSync(path.join(shared, 'hooks', 'guard')) && fs.existsSync(path.join(shared, 'hooks', 'guard-renamed')), '重命名即目录改名')
hooks.saveHook(shared, 'guard', { description: '命令守卫', body: '# 说明\n守卫所有 Bash 调用', events, originName: 'guard-renamed' })
// 安装：claude + zcode
editor.installHookToClaude(home, 'guard', events)
const claudeSettings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'))
ok(claudeSettings.hooks.PreToolUse.some((group) => group.matcher === 'Bash' && group.hooks.length === 2), 'claude settings.json hooks 组写入')
editor.installHookToZcode(home, 'guard', events)
const zcodeHooks = JSON.parse(fs.readFileSync(zcodeJson, 'utf8')).hooks
ok(zcodeHooks.enabled === true, 'zcode hooks.enabled = true')
ok(zcodeHooks.events.Stop.length === 1 && zcodeHooks.events.PreToolUse.length === 1, 'zcode hooks.events 同形合并')
ok(editor.hookState(home, 'claude', events) === 'in-sync' && editor.hookState(home, 'zcode', events) === 'in-sync', 'hook 状态 in-sync')
expectReject(() => editor.hookState(home, 'codex', events), 'hookState 拒绝未知目标')
// 用户手工加的其它组保留 + 卸载按 command 集合匹配
claudeSettings.hooks.PreToolUse.push({ matcher: 'Write', hooks: [{ type: 'command', command: 'user-own.js' }] })
fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(claudeSettings))
ok(editor.uninstallHookFromClaude(home, 'guard', events), 'claude 卸载发生删除')
const claudeAfter = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'))
ok(!claudeAfter.hooks.PreToolUse.some((group) => group.hooks.some((hook) => hook.command === 'node guard.js')), 'claude 卸载移除我们的组')
ok(claudeAfter.hooks.PreToolUse.some((group) => group.hooks.some((hook) => hook.command === 'user-own.js')), '用户手工组保留')
ok(!('Stop' in claudeAfter.hooks), '事件数组删空则删除该事件键')
// zcode 卸载：events 删空 → 整个 hooks 键删除
ok(editor.uninstallHookFromZcode(home, 'guard', events), 'zcode 卸载发生删除')
const zcodeAfter = JSON.parse(fs.readFileSync(zcodeJson, 'utf8'))
ok(!('hooks' in zcodeAfter), 'zcode events 删空删除整个 hooks 键')
ok(editor.hookState(home, 'claude', events) === 'missing', 'hook 卸载后 missing')

// === 场景 5：plugin-inventory 三 CLI + 容错 + claude 启停 ===
console.log('场景 5：plugin-inventory')
fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
  // cadence@cadence：enabledPlugins 有键而 installed_plugins.json 无对应（真实环境 `claude plugin uninstall` 残留的幽灵键）
  enabledPlugins: { 'superpowers@claude-plugins-official': true, 'hud@claude-hud': false, 'cadence@cadence': true },
  extraKnownMarketplaces: { 'claude-hud': { source: { source: 'github', repo: 'x/hud' } } }
}))
fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true })
fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
  version: 2,
  plugins: {
    'superpowers@claude-plugins-official': [{ scope: 'user', installPath: path.join(home, '.claude', 'plugins', 'cache', 'superpowers'), version: '1.2.0' }],
    'hud@claude-hud': [{ scope: 'user', installPath: path.join(home, '.claude', 'plugins', 'cache', 'hud'), version: '0.4.1' }]
  }
}))
fs.mkdirSync(path.join(home, '.zcode', 'cli', 'plugins', 'cache', 'zcode-plugins-official', 'browser-use', '0.2.1'), { recursive: true })
fs.mkdirSync(path.join(home, '.zcode', 'cli', 'plugins', 'cache', 'zcode-plugins-official', 'browser-use', '0.10.0'), { recursive: true })
fs.writeFileSync(path.join(home, '.zcode', 'cli', 'plugins', 'known_marketplaces.json'), JSON.stringify({ version: 1, marketplaces: [{ id: 'zcode-plugins-official', name: 'zcode-plugins-official', pluginCount: 24 }] }))
fs.mkdirSync(path.join(home, '.codex', 'plugins', 'cache', 'codex-skill'), { recursive: true })
const items = plugins.pluginInventory(home)
const claudeItems = items.filter((item) => item.cli === 'claude')
const zcodeItems = items.filter((item) => item.cli === 'zcode')
const codexItems = items.filter((item) => item.cli === 'codex')
ok(claudeItems.some((item) => item.kind === 'plugin' && item.name === 'superpowers' && item.marketplace === 'claude-plugins-official' && item.enabled === true), 'claude 插件项（enabled）')
ok(claudeItems.some((item) => item.kind === 'plugin' && item.name === 'hud' && item.enabled === false), 'claude 禁用插件项')
ok(claudeItems.some((item) => item.kind === 'plugin' && item.name === 'superpowers' && item.installed === true), 'claude 正常插件键交叉 installed_plugins.json → installed:true')
ok(claudeItems.some((item) => item.kind === 'plugin' && item.name === 'cadence' && item.enabled === true && item.installed === false), 'claude 幽灵键（enabledPlugins 有而 installed_plugins.json 无）→ installed:false')
ok(claudeItems.some((item) => item.kind === 'marketplace' && item.name === 'claude-hud') && claudeItems.some((item) => item.kind === 'marketplace' && item.name === 'claude-plugins-official'), 'claude 市场项（extraKnownMarketplaces + 官方固定）')
ok(zcodeItems.some((item) => item.kind === 'marketplace' && item.name === 'zcode-plugins-official' && item.description.includes('24')), 'zcode 市场项（pluginCount 入 description）')
const zPlugin = zcodeItems.find((item) => item.kind === 'plugin' && item.name === 'browser-use')
ok(zPlugin && zPlugin.version === '0.10.0' && zPlugin.marketplace === 'zcode-plugins-official', 'zcode 插件项取最高版本')
ok(codexItems.length === 1 && codexItems[0].name === 'codex-skill', 'codex 插件项（cache 一级目录）')
// 缺 CLI 容错：空家目录不报错
const emptyItems = plugins.pluginInventory(path.join(outDir, 'empty-home'))
ok(Array.isArray(emptyItems) && emptyItems.length === 0, '未安装任何 CLI 容错（空清单）')
// claude 启停写回（走备份写回）
editor.setClaudePluginEnabled(home, 'hud', 'claude-hud', true)
ok(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).enabledPlugins['hud@claude-hud'] === true, 'setClaudePluginEnabled 写回 true')
editor.setClaudePluginEnabled(home, 'hud', 'claude-hud', false)
ok(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).enabledPlugins['hud@claude-hud'] === false, 'setClaudePluginEnabled 写回 false')

// === 场景 6：sources（local + 本地 git fixture） ===
console.log('场景 6：sources')
// local fixture：2 个 SKILL.md + 2 个 marketplace.json（一个带 plugins、一个不带）+ README；.git/node_modules 必须被跳过
const localSrc = path.join(outDir, 'local-source')
fs.mkdirSync(path.join(localSrc, 'skill-one'), { recursive: true })
fs.mkdirSync(path.join(localSrc, 'docs', 'skill-two'), { recursive: true })
fs.mkdirSync(path.join(localSrc, '.claude-plugin'), { recursive: true })
fs.mkdirSync(path.join(localSrc, 'nested', '.claude-plugin'), { recursive: true })
fs.mkdirSync(path.join(localSrc, '.git', 'refs'), { recursive: true })
fs.mkdirSync(path.join(localSrc, 'node_modules', 'fake-skill'), { recursive: true })
fs.writeFileSync(path.join(localSrc, 'README.md'), '# 本地示例源\n\n介绍')
fs.writeFileSync(path.join(localSrc, 'skill-one', 'SKILL.md'), '---\nname: skill-one\ndescription: 第一个技能\n---\nhi')
fs.writeFileSync(path.join(localSrc, 'docs', 'skill-two', 'SKILL.md'), '---\nname: skill-two\ndescription: 第二个技能\n---\nhi')
fs.writeFileSync(path.join(localSrc, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'local-market', description: '本地市场', owner: 'me', plugins: [{ name: 'p1' }, { name: 'p2' }] }))
fs.writeFileSync(path.join(localSrc, 'nested', '.claude-plugin', 'marketplace.json'), JSON.stringify({ description: '无 name 无 plugins' }))
fs.writeFileSync(path.join(localSrc, '.git', 'HEAD'), 'ref: refs/heads/main')
fs.writeFileSync(path.join(localSrc, 'node_modules', 'fake-skill', 'SKILL.md'), '---\nname: fake\ndescription: 不该被发现\n---\n')
const local = sources.addSource(shared, localSrc)
ok(local.kind === 'local' && local.id === 'local-source' && local.name === 'local-source', 'local 源添加（名字取目录名，不 clone）')
ok(!fs.existsSync(path.join(shared, 'sources', 'local-source')), 'local 源不落 clone 目录')
// 已入库技能 → importedAs 提示
fs.mkdirSync(path.join(shared, 'skills', 'skill-one'), { recursive: true })
fs.writeFileSync(path.join(shared, 'skills', 'skill-one', 'SKILL.md'), '---\nname: skill-one\ndescription: 已在库\n---\n')
const assets = sources.browseSource(shared, local.id)
const skillAssets = assets.filter((asset) => asset.kind === 'skill')
ok(assets.some((asset) => asset.kind === 'readme' && asset.description === '本地示例源'), 'browse 发现根 README（首个 # 标题）')
ok(assets.some((asset) => asset.kind === 'marketplace' && asset.name === 'local-market' && asset.path.includes('marketplace.json')), 'browse 发现 marketplace.json')
ok(assets.some((asset) => asset.kind === 'marketplace' && asset.name === 'local-market' && asset.pluginCount === 2), 'browse marketplace 资产解析 pluginCount')
ok(assets.some((asset) => asset.kind === 'marketplace' && asset.pluginCount === undefined), 'plugins 缺失 → pluginCount 省略')
ok(skillAssets.length === 2 && skillAssets.every((asset) => asset.path !== 'node_modules/fake-skill' && asset.path !== '.git'), 'browse 发现 2 个 SKILL.md 且跳过 .git/node_modules')
ok(skillAssets.find((asset) => asset.name === 'skill-one')?.importedAs === 'skill-one', '已入库技能 importedAs 提示')
ok(skillAssets.find((asset) => asset.name === 'skill-two')?.description === '第二个技能', 'SKILL.md description 提取')
// 导入与 -2 去重
ok(sources.importSkillFromSource(shared, local.id, 'skill-one').name === 'skill-one-2', '导入已占名技能自动 -2')
ok(sources.importSkillFromSource(shared, local.id, 'docs/skill-two').name === 'skill-two', '导入嵌套目录技能')
expectReject(() => sources.importSkillFromSource(shared, local.id, '../../outside'), '导入拒绝 .. 逃逸')
expectReject(() => sources.importSkillFromSource(shared, local.id, 'docs'), '导入缺 SKILL.md 目录被拒绝')
ok(!fs.existsSync(path.join(shared, 'skills', 'outside')), '逃逸导入没有落盘')
// 非法 ref
expectReject(() => sources.addSource(shared, 'not-a-url-nor-dir'), 'addSource 拒绝非法 ref')
// 本地 git fixture：目录以 .git 结尾 → git 源 → clone/pull/remove
const gitOrigin = path.join(outDir, 'origin.git')
const git = (args) => {
  const result = spawnSync('git', args, { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout
}
fs.mkdirSync(gitOrigin, { recursive: true })
git(['init', gitOrigin])
fs.writeFileSync(path.join(gitOrigin, 'README.md'), '# Git fixture 源')
git(['-C', gitOrigin, 'add', '-A'])
git(['-C', gitOrigin, '-c', 'user.name=fixture', '-c', 'user.email=fixture@local', 'commit', '-m', 'init'])
const gitSrc = sources.addSource(shared, gitOrigin, 'Git Fixture')
ok(gitSrc.kind === 'git' && gitSrc.id === 'git-fixture', 'git 源添加（本地 fixture，不联网）')
ok(fs.existsSync(path.join(shared, 'sources', 'git-fixture', 'README.md')), 'git 源立即 clone')
const firstSync = gitSrc.lastSyncedAt
// 上游前移 + sync → pull --ff-only
fs.writeFileSync(path.join(gitOrigin, 'NEW.md'), 'new content')
git(['-C', gitOrigin, 'add', '-A'])
git(['-C', gitOrigin, '-c', 'user.name=fixture', '-c', 'user.email=fixture@local', 'commit', '-m', 'update'])
const synced = sources.syncSource(shared, gitSrc.id)
ok(synced.lastSyncedAt !== null && synced.lastSyncedAt >= firstSync, 'sync 刷新 lastSyncedAt')
ok(fs.existsSync(path.join(shared, 'sources', 'git-fixture', 'NEW.md')), 'sync pull --ff-only 拉到上游新提交')
expectReject(() => sources.syncSource(shared, 'no-such-source'), 'sync 未知源被拒绝')
// 注册表往返 + 重名 -2
const listed = sources.listSources(shared)
ok(listed.map((item) => item.id).join(',') === 'local-source,git-fixture', 'sources.json 注册表往返')
const anotherLocal = path.join(outDir, 'another-local')
fs.mkdirSync(anotherLocal, { recursive: true })
const dup = sources.addSource(shared, anotherLocal, 'Local Source')
ok(dup.id === 'local-source-2', '重名源 id 自动 -2')
expectReject(() => sources.syncSource(shared, '../evil'), '源 id 逃逸被拒绝')
// remove：git 删 clone 目录，local 不删原目录
sources.removeSource(shared, gitSrc.id)
ok(!fs.existsSync(path.join(shared, 'sources', 'git-fixture')) && fs.existsSync(path.join(gitOrigin, 'NEW.md')), 'removeSource 删 clone 保留 origin')
sources.removeSource(shared, local.id)
ok(!sources.listSources(shared).some((item) => item.id === local.id) && fs.existsSync(path.join(localSrc, 'README.md')), 'removeSource 不删本地源目录内容')
// §8.5 quick-add：addSource + browseSource 一步编排（本地 fixture 仓库，不联网）；给 origin 补技能/市场资产再前移一次提交
fs.mkdirSync(path.join(gitOrigin, 'quick-skill'), { recursive: true })
fs.mkdirSync(path.join(gitOrigin, '.claude-plugin'), { recursive: true })
fs.writeFileSync(path.join(gitOrigin, 'quick-skill', 'SKILL.md'), '---\nname: quick-skill\ndescription: 一键安装技能\n---\nhi')
fs.writeFileSync(path.join(gitOrigin, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'quick-market', plugins: [{ name: 'qp1' }] }))
git(['-C', gitOrigin, 'add', '-A'])
git(['-C', gitOrigin, '-c', 'user.name=fixture', '-c', 'user.email=fixture@local', 'commit', '-m', 'assets'])
const quick = sources.quickAddSource(shared, gitOrigin, 'Quick Add')
ok(quick.source.kind === 'git' && quick.source.id === 'quick-add' && quick.source.name === 'Quick Add', 'quickAdd 返回源（git fixture，一步克隆+浏览）')
ok(fs.existsSync(path.join(shared, 'sources', 'quick-add', 'quick-skill', 'SKILL.md')), 'quickAdd 立即 clone 落目录')
ok(quick.assets.some((asset) => asset.kind === 'readme' && asset.description === 'Git fixture 源'), 'quickAdd 资产：根 README')
ok(quick.assets.some((asset) => asset.kind === 'skill' && asset.name === 'quick-skill'), 'quickAdd 资产：SKILL.md')
ok(quick.assets.some((asset) => asset.kind === 'marketplace' && asset.name === 'quick-market' && asset.pluginCount === 1), 'quickAdd 资产：marketplace.json（pluginCount）')
expectReject(() => sources.quickAddSource(shared, 'not-a-url-nor-dir'), 'quickAdd 拒绝非法 ref')
ok(!sources.listSources(shared).some((item) => item.ref === 'not-a-url-nor-dir'), 'quickAdd 失败不落注册表')
sources.removeSource(shared, quick.source.id)
ok(!fs.existsSync(path.join(shared, 'sources', 'quick-add')), 'quickAdd 产出的源可正常移除')

// === 场景 7：catalog ===
console.log('场景 7：catalog')
ok(catalog.EXTENSION_CATALOG.length >= 5, 'EXTENSION_CATALOG 至少 5 项')
ok(catalog.EXTENSION_CATALOG.every((entry) => /^https:\/\//.test(entry.repo)), 'catalog repo 均为 https URL')
ok(new Set(catalog.EXTENSION_CATALOG.map((entry) => entry.id)).size === catalog.EXTENSION_CATALOG.length, 'catalog id 唯一')

// === 场景 8：插件市场闭环（§8.1：注册/状态/装卸；假 home + 假 claude CLI 垫片，不 spawn 真 claude） ===
console.log('场景 8：插件市场闭环')
const claudeSettingsPath = path.join(home, '.claude', 'settings.json')

// 直接注册：claude extraKnownMarketplaces（owner/repo 形式，走备份写回）
const registeredClaude = editor.registerMarketplaceToClaude(home, 'local-market', 'first/one')
ok(registeredClaude.alreadyRegistered === false, 'registerMarketplaceToClaude 首次注册')
const settingsAfter = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'))
ok(settingsAfter.extraKnownMarketplaces['local-market'].source.repo === 'first/one' && settingsAfter.extraKnownMarketplaces['local-market'].source.source === 'github', 'claude extraKnownMarketplaces 键写入')
ok(settingsAfter.enabledPlugins['hud@claude-hud'] === false && settingsAfter.extraKnownMarketplaces['claude-hud'].source.repo === 'x/hud', 'claude 其它键（enabledPlugins/既有市场）原样')
const settingsBak = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json.agentdeck-bak'), 'utf8'))
ok(!(settingsBak.extraKnownMarketplaces && settingsBak.extraKnownMarketplaces['local-market']), 'settings .agentdeck-bak 保持注册前状态')
// 幂等：同 id 再注册不覆盖（repo 不同也不动）
ok(editor.registerMarketplaceToClaude(home, 'local-market', 'other/repo').alreadyRegistered === true, 'claude alreadyRegistered 幂等')
ok(JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')).extraKnownMarketplaces['local-market'].source.repo === 'first/one', 'claude 已注册键不被覆盖')
for (const bad of ['https://github.com/owner/repo', 'owner', '/owner/repo', 'owner/', 'a b/c']) {
  expectReject(() => editor.registerMarketplaceToClaude(home, 'bad-market', bad), `repo 非 owner/repo 形式被拒绝: ${JSON.stringify(bad)}`)
}

// 直接注册：zcode known_marketplaces.json 数组 append
const zRegistryPath = path.join(home, '.zcode', 'cli', 'plugins', 'known_marketplaces.json')
editor.registerMarketplaceToZcode(home, 'direct-market', { repo: 'acme/direct', name: 'direct-market', description: '直注市场', pluginCount: 3 })
const zRegistry = JSON.parse(fs.readFileSync(zRegistryPath, 'utf8'))
ok(zRegistry.version === 1, 'zcode 注册表其它顶层键原样')
ok(zRegistry.marketplaces.length === 2, 'zcode marketplaces 数组 append')
ok(zRegistry.marketplaces[0].id === 'zcode-plugins-official' && zRegistry.marketplaces[0].pluginCount === 24, 'zcode 既有条目原样')
const direct = zRegistry.marketplaces[1]
ok(direct.id === 'direct-market' && direct.source.source === 'github' && direct.source.repo === 'acme/direct' && direct.name === 'direct-market' && direct.description === '直注市场' && direct.pluginCount === 3 && !Number.isNaN(Date.parse(direct.addedAt)), 'zcode append 条目形状（id/source/name/description/addedAt/pluginCount）')
ok(!('lastUpdated' in direct) && !('cacheTransactionId' in direct), '不写 ZCode CLI 自维护字段')
ok(editor.registerMarketplaceToZcode(home, 'direct-market', { repo: 'other/x', name: 'x' }).alreadyRegistered === true, 'zcode alreadyRegistered 幂等')
ok(JSON.parse(fs.readFileSync(zRegistryPath, 'utf8')).marketplaces.length === 2, 'zcode 幂等不追加')

// 全链：源内 marketplace.json → 注册（git 源 ref 解析为 owner/repo；registry 手工伪造免联网）
const localAgain = sources.addSource(shared, localSrc)
ok(localAgain.id === 'local-source', '重新添加 local 源')
const localInfo = sources.readMarketplaceAsset(shared, localAgain.id, '.claude-plugin/marketplace.json')
ok(localInfo.name === 'local-market' && localInfo.pluginCount === 2 && localInfo.repo === null, 'readMarketplaceAsset 解析（local 源 repo=null）')
const localResult = sources.registerMarketplaceAsset(shared, home, localAgain.id, '.claude-plugin/marketplace.json')
ok(localResult.claudeName === null && localResult.zcodeId === null && !!localResult.claudeError && !!localResult.zcodeError, 'local 源注册被拒（双侧错误独立返回）')
expectReject(() => sources.readMarketplaceAsset(shared, localAgain.id, '../../outside'), 'assetPath .. 逃逸被拒绝')
expectReject(() => sources.readMarketplaceAsset(shared, localAgain.id, 'README.md'), '非 marketplace.json 资产被拒绝')
expectReject(() => sources.readMarketplaceAsset(shared, localAgain.id, '.claude-plugin/missing.json'), '不存在的 marketplace.json 被拒绝')
expectReject(() => sources.readMarketplaceAsset(shared, localAgain.id, 'nested/.claude-plugin/marketplace.json'), '缺 name 字段的 marketplace.json 被拒绝')
const fakeGhDir = path.join(shared, 'sources', 'fake-gh')
fs.cpSync(localSrc, fakeGhDir, { recursive: true })
const registryPath = path.join(shared, 'sources', 'sources.json')
const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'))
registry.push({ id: 'fake-gh', name: 'Fake GH', kind: 'git', ref: 'https://github.com/acme/market-repo.git', category: 'custom', description: '', addedAt: Date.now(), lastSyncedAt: Date.now() })
fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n')
const chained = sources.registerMarketplaceAsset(shared, home, 'fake-gh', '.claude-plugin/marketplace.json')
ok(chained.claudeName === 'local-market' && chained.zcodeId === 'local-market' && chained.pluginCount === 2 && !chained.claudeError && !chained.zcodeError, '全链注册（.git 后缀 ref → owner/repo → 双侧成功）')
ok(JSON.parse(fs.readFileSync(zRegistryPath, 'utf8')).marketplaces.length === 3, '全链 zcode append 第三条')

// 状态判定
const status = plugins.marketplaceStatus(home)
ok(status.claude.includes('claude-hud') && status.claude.includes('local-market'), 'marketplaceStatus claude 侧（既有 + 新注册）')
ok(status.zcode.includes('zcode-plugins-official') && status.zcode.includes('direct-market') && status.zcode.includes('local-market'), 'marketplaceStatus zcode 侧')
const emptyStatus = plugins.marketplaceStatus(path.join(outDir, 'empty-home'))
ok(emptyStatus.claude.length === 0 && emptyStatus.zcode.length === 0, 'marketplaceStatus 空家目录容错（双侧空数组）')

// 装卸：假 claude CLI 垫片（.cmd shim → node_modules JS 入口，走 resolveCli 真实解析链）
const fakeBin = path.join(outDir, 'fake-bin')
fs.mkdirSync(path.join(fakeBin, 'node_modules', '@fake', 'claude'), { recursive: true })
fs.writeFileSync(path.join(fakeBin, 'claude.cmd'), '@ECHO OFF\r\nnode "%dp0%\\node_modules\\@fake\\claude\\cli.js" %*\r\n')
fs.writeFileSync(
  path.join(fakeBin, 'node_modules', '@fake', 'claude', 'cli.js'),
  [
    "const fs = require('fs')",
    'const args = process.argv.slice(2)',
    "if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(args) + '\\n')",
    "if (process.env.FAKE_CLAUDE_MODE === 'fail') {",
    "  process.stderr.write('simulated claude failure\\n')",
    '  process.exit(4)',
    '}',
    "if (process.env.FAKE_CLAUDE_MODE === 'big') {",
    "  const big = 'x'.repeat(3000)",
    "  process.stdout.write(big + '\\n')",
    "  process.stderr.write(big + '\\n')",
    '  process.exit(1)',
    '}',
    "process.stdout.write('fake plugin ' + args.join(' ') + ' ok\\n')"
  ].join('\n')
)
const savedPath = process.env.PATH
process.env.PATH = fakeBin + path.delimiter + savedPath
const fakeLog = path.join(outDir, 'fake-claude.log')
process.env.FAKE_CLAUDE_LOG = fakeLog
const installResult = await pluginCli.installClaudePlugin(home, 'superpowers@claude-plugins-official')
ok(installResult.ok === true && installResult.output.includes('superpowers@claude-plugins-official'), 'install 走假 claude CLI 成功')
const calls = fs.readFileSync(fakeLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
ok(JSON.stringify(calls[0]) === JSON.stringify(['plugin', 'install', 'superpowers@claude-plugins-official']), 'CLI 参数 = plugin install <spec>（shim→node 入口解析正确）')
process.env.FAKE_CLAUDE_MODE = 'fail'
const failResult = await pluginCli.uninstallClaudePlugin(home, 'hud@claude-hud')
ok(failResult.ok === false && failResult.output.includes('simulated claude failure'), 'CLI 非零退出 → ok:false 带 stderr')
process.env.FAKE_CLAUDE_MODE = 'big'
const bigResult = await pluginCli.uninstallClaudePlugin(home, 'hud@claude-hud')
ok(bigResult.ok === false && bigResult.output.length <= 2000, 'CLI 失败输出尾部截断 ≤2000 字符')
// spec 校验在任何 spawn 之前拒绝（不会触发真 claude）
await expectRejectAsync(() => pluginCli.installClaudePlugin(home, 'has space@x'), 'install 拒绝非法 spec（空格）')
await expectRejectAsync(() => pluginCli.uninstallClaudePlugin(home, '../evil@x'), 'uninstall 拒绝路径逃逸 spec')
await expectRejectAsync(() => pluginCli.installClaudePlugin(home, 'plugin@'), 'install 拒绝缺市场名 spec')
await expectRejectAsync(() => pluginCli.uninstallClaudePlugin(home, '@market'), 'uninstall 拒绝缺插件名 spec')
// 「未安装 claude」模拟：findOnPath 自带兜底目录（%APPDATA%\npm、~/.local/bin），只清空 PATH 藏不住
// 装在 npm 全局目录的真 claude——家目录类环境变量一并指到空目录。这条用例绝不能 spawn 真 claude。
const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ext-smoke-empty-'))
const savedEnv = {}
for (const key of ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME']) {
  savedEnv[key] = process.env[key]
  process.env[key] = emptyHome
}
process.env.PATH = ''
try {
  await expectRejectAsync(() => pluginCli.installClaudePlugin(home, 'x@y'), 'PATH 无 claude → 明确报错')
} finally {
  process.env.PATH = savedPath
  for (const key of Object.keys(savedEnv)) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  fs.rmSync(emptyHome, { recursive: true, force: true })
}
delete process.env.FAKE_CLAUDE_LOG
delete process.env.FAKE_CLAUDE_MODE

// === 场景 9：市场插件清单（§8.4：映射正确 / installed 交叉 / assetPath 逃逸拒绝） ===
console.log('场景 9：市场插件清单（§8.4）')
const mpSrc = path.join(outDir, 'mp-src')
fs.mkdirSync(path.join(mpSrc, '.claude-plugin'), { recursive: true })
fs.writeFileSync(path.join(mpSrc, 'README.md'), '# 干扰项：非 marketplace.json')
fs.writeFileSync(
  path.join(mpSrc, '.claude-plugin', 'marketplace.json'),
  JSON.stringify({
    name: 'mp-market',
    description: '清单市场',
    plugins: [
      { name: 'full-plugin', description: '完整字段插件', category: 'productivity', version: '1.4.2', author: 'acme' },
      { name: 'categorized', category: 'testing', junk: '非映射字段应被剥掉' },
      { name: 'bare-plugin' },
      { description: '缺 name 的条目应被跳过' },
      'not-an-object'
    ]
  })
)
const mpSource = sources.addSource(shared, mpSrc)
// 种假 home：installed_plugins.json 与 enabledPlugins 各命中一项 → 两条交叉路径都验证
const mpHome = path.join(outDir, 'mp-home')
fs.mkdirSync(path.join(mpHome, '.claude', 'plugins'), { recursive: true })
fs.writeFileSync(path.join(mpHome, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'full-plugin@mp-market': [{ scope: 'user', version: '1.0.0' }] } }))
fs.writeFileSync(path.join(mpHome, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'bare-plugin@mp-market': true } }))
const listedPlugins = sources.listMarketplacePlugins(shared, mpHome, mpSource.id, '.claude-plugin/marketplace.json')
ok(listedPlugins.length === 3 && listedPlugins.map((item) => item.name).join(',') === 'full-plugin,categorized,bare-plugin', 'listPlugins 宽松映射（缺 name/非对象条目跳过，顺序保持）')
const full = listedPlugins[0]
ok(full.description === '完整字段插件' && full.category === 'productivity' && full.version === '1.4.2' && full.author === 'acme', 'name/description/category/version/author 映射正确')
ok(full.installed === true, 'installed 交叉命中 installed_plugins.json')
const categorized = listedPlugins[1]
ok(categorized.category === 'testing' && !('description' in categorized) && !('version' in categorized) && !('author' in categorized) && !('junk' in categorized), '无分类/缺失字段省略（junk 不进映射）')
ok(listedPlugins[2].installed === true && categorized.installed === undefined, 'installed 交叉命中 enabledPlugins，未命中省略')
// 读失败容错：home 缺失/坏 JSON → 不抛错、installed 全省略
const noHome = sources.listMarketplacePlugins(shared, path.join(outDir, 'no-such-home'), mpSource.id, '.claude-plugin/marketplace.json')
ok(noHome.length === 3 && noHome.every((item) => !('installed' in item)), 'home 缺失容错（installed 全省略）')
const badHome = path.join(outDir, 'bad-home')
fs.mkdirSync(path.join(badHome, '.claude', 'plugins'), { recursive: true })
fs.writeFileSync(path.join(badHome, '.claude', 'plugins', 'installed_plugins.json'), '{oops')
fs.writeFileSync(path.join(badHome, '.claude', 'settings.json'), '{oops')
const badHomeList = sources.listMarketplacePlugins(shared, badHome, mpSource.id, '.claude-plugin/marketplace.json')
ok(badHomeList.length === 3 && badHomeList.every((item) => !('installed' in item)), 'home 坏 JSON 容错（installed 全省略）')
// assetPath 校验同 register（assertInside 源根 + 必须是 marketplace.json）
expectReject(() => sources.listMarketplacePlugins(shared, mpHome, mpSource.id, '../../outside'), 'listPlugins 拒绝 assetPath .. 逃逸')
expectReject(() => sources.listMarketplacePlugins(shared, mpHome, mpSource.id, 'README.md'), 'listPlugins 拒绝非 marketplace.json 资产')

// === 场景 10：URL 一键装技能 + 已注册市场聚合（§8.6） ===
console.log('场景 10：install-from-url 与 list-registered（§8.6）')
// install-from-url：fixture git 仓库 2 技能（根 + 嵌套）+ README/marketplace 干扰项（不计入技能）
const urlOrigin = path.join(outDir, 'url-origin.git')
fs.mkdirSync(path.join(urlOrigin, 'url-skill-a'), { recursive: true })
fs.mkdirSync(path.join(urlOrigin, 'docs', 'url-skill-b'), { recursive: true })
fs.mkdirSync(path.join(urlOrigin, '.claude-plugin'), { recursive: true })
fs.writeFileSync(path.join(urlOrigin, 'README.md'), '# URL 直装 fixture')
fs.writeFileSync(path.join(urlOrigin, 'url-skill-a', 'SKILL.md'), '---\nname: url-skill-a\ndescription: URL 技能 A\n---\nhi')
fs.writeFileSync(path.join(urlOrigin, 'docs', 'url-skill-b', 'SKILL.md'), '---\nname: url-skill-b\ndescription: URL 技能 B\n---\nhi')
fs.writeFileSync(path.join(urlOrigin, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'url-market', plugins: [{ name: 'um1' }] }))
git(['init', urlOrigin])
git(['-C', urlOrigin, 'add', '-A'])
git(['-C', urlOrigin, '-c', 'user.name=fixture', '-c', 'user.email=fixture@local', 'commit', '-m', 'init'])
const urlResult = sources.installSkillsFromUrl(shared, urlOrigin)
ok(urlResult.sourceName === 'url-origin' && urlResult.sourceId === 'url-origin', 'installFromUrl 返回源名/源 id（git fixture 一步克隆）')
ok(urlResult.skills.length === 2 && [...urlResult.skills].sort().join(',') === 'url-skill-a,url-skill-b', 'installFromUrl 导入 2 个技能（实际落库名）')
ok(fs.existsSync(path.join(shared, 'skills', 'url-skill-a', 'SKILL.md')) && fs.existsSync(path.join(shared, 'skills', 'url-skill-b', 'SKILL.md')), '技能落共享库')
ok(!fs.existsSync(path.join(shared, 'skills', 'url-market')) && !fs.existsSync(path.join(shared, 'skills', 'url-origin')), 'README/marketplace 不误导入为技能')
ok(sources.listSources(shared).some((item) => item.id === 'url-origin') && fs.existsSync(path.join(shared, 'sources', 'url-origin', 'README.md')), '源照常登记（仓库 tab 可管理）')
// 重复调用：技能已存在 → 全部跳过不重复（不产生 -2 副本），源仍照常登记
const urlAgain = sources.installSkillsFromUrl(shared, urlOrigin)
ok(urlAgain.skills.length === 0, '重复调用跳过已导入技能（skills 空）')
ok(urlAgain.sourceId === 'url-origin-2', '重复调用源 id 自动 -2（源照常登记）')
ok(!fs.existsSync(path.join(shared, 'skills', 'url-skill-a-2')) && !fs.existsSync(path.join(shared, 'skills', 'url-skill-b-2')), '重复调用没有落重复技能')
sources.removeSource(shared, urlAgain.sourceId)
expectReject(() => sources.installSkillsFromUrl(shared, 'not-a-url-nor-dir'), 'installFromUrl 拒绝非法 ref（既有错误上抛）')
expectReject(() => sources.installSkillsFromUrl(shared, ''), 'installFromUrl 拒绝空 ref')
ok(!sources.listSources(shared).some((item) => item.ref === 'not-a-url-nor-dir'), 'installFromUrl 失败不落注册表')

// list-registered：假 home 种 claude/zcode 市场缓存 + AgentDeck 源市场 → 三来源聚合
const regHome = path.join(outDir, 'reg-home')
const claudeMarketsRoot = path.join(regHome, '.claude', 'plugins', 'marketplaces')
const zcodeMarketsRoot = path.join(regHome, '.zcode', 'cli', 'plugins', 'marketplaces')
// claude 缓存：dup-market（与 zcode 缓存重名）+ 与 AgentDeck 源同名的 mp-market + 坏 json + 无 json 空目录
fs.mkdirSync(path.join(claudeMarketsRoot, 'dup-market'), { recursive: true })
fs.mkdirSync(path.join(claudeMarketsRoot, 'mp-market'), { recursive: true })
fs.mkdirSync(path.join(claudeMarketsRoot, 'broken'), { recursive: true })
fs.mkdirSync(path.join(claudeMarketsRoot, 'empty-dir'), { recursive: true })
fs.writeFileSync(path.join(claudeMarketsRoot, 'dup-market', 'marketplace.json'), JSON.stringify({ name: 'dup-market', plugins: [{ name: 'p-claude' }, { name: 'p-both' }] }))
fs.writeFileSync(path.join(claudeMarketsRoot, 'mp-market', 'marketplace.json'), JSON.stringify({ name: 'mp-market', plugins: [{ name: 'claude-side-mp' }] }))
fs.writeFileSync(path.join(claudeMarketsRoot, 'broken', 'marketplace.json'), '{oops')
// installed 交叉种子：installed_plugins.json 与 enabledPlugins 各命中一项
fs.writeFileSync(path.join(regHome, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'p-both@dup-market': [{ scope: 'user', version: '1.0.0' }] } }))
fs.writeFileSync(path.join(regHome, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'p-claude@dup-market': true } }))
// zcode 缓存：dup-market 重名（plugins 不同 → 应以 claude 先读为准）+ 嵌套布局 zcode-only
fs.mkdirSync(path.join(zcodeMarketsRoot, 'dup-market'), { recursive: true })
fs.mkdirSync(path.join(zcodeMarketsRoot, 'zcode-only', '.claude-plugin'), { recursive: true })
fs.writeFileSync(path.join(zcodeMarketsRoot, 'dup-market', 'marketplace.json'), JSON.stringify({ name: 'dup-market', plugins: [{ name: 'p-zcode' }] }))
fs.writeFileSync(path.join(zcodeMarketsRoot, 'zcode-only', '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'zcode-only', plugins: [{ name: 'p-z' }] }))
const regs = plugins.registeredMarketplaces(shared, regHome)
const regByName = new Map(regs.map((item) => [item.name, item]))
const dupReg = regByName.get('dup-market')
ok(!!dupReg && dupReg.clis.join(',') === 'claude,zcode', '重名市场双 CLI 缓存去重合并（clis 并集）')
ok(!!dupReg && dupReg.plugins.map((item) => item.name).join(',') === 'p-claude,p-both', 'plugins 以首个成功读取的 json 为准（claude 先读，zcode 的 p-zcode 不混入）')
ok(dupReg?.plugins.find((item) => item.name === 'p-claude')?.installed === true, 'installed 交叉命中 enabledPlugins')
ok(dupReg?.plugins.find((item) => item.name === 'p-both')?.installed === true, 'installed 交叉命中 installed_plugins.json')
const zOnly = regByName.get('zcode-only')
ok(!!zOnly && zOnly.clis.join(',') === 'zcode' && zOnly.plugins.length === 1 && zOnly.plugins[0].name === 'p-z', 'zcode 缓存嵌套布局（.claude-plugin/）兼容')
const mpReg = regByName.get('mp-market')
ok(!!mpReg && mpReg.clis.join(',') === 'claude' && mpReg.plugins.map((item) => item.name).join(',') === 'full-plugin,categorized,bare-plugin', 'AgentDeck 源市场与 claude 缓存同名 → 源内 plugins 胜出（首个成功读取）+ clis 并集')
ok(mpReg !== undefined && mpReg.plugins.every((item) => !('installed' in item)), '源市场 plugins 不误交叉其它市场的已装键')
const localMarket = regByName.get('local-market')
ok(!!localMarket && localMarket.clis.length === 0 && localMarket.plugins.map((item) => item.name).join(',') === 'p1,p2', 'AgentDeck 多源同名市场去重（local-source 先读为准，clis 空 = 未注册到 CLI）')
ok(!regByName.has('broken') && !regByName.has('empty-dir'), '坏 JSON / 无 marketplace.json 缓存容错跳过')
// 空家目录容错：缓存来源全跳过，只剩 AgentDeck 源市场且 clis 全空
const regsEmpty = plugins.registeredMarketplaces(shared, path.join(outDir, 'no-reg-home'))
ok(regsEmpty.length > 0 && regsEmpty.every((item) => item.clis.length === 0), '空家目录容错（仅 AgentDeck 源市场，clis 全空）')
ok(regsEmpty.every((item) => !item.plugins.some((plugin) => 'installed' in plugin)), '空家目录 installed 全省略')

// === 场景 11：listSkillGroups 技能发现分组（§8.7：两源分组/skill 过滤/坏源容错/空源省略） ===
console.log('场景 11：listSkillGroups（§8.7）')
const lsShared = path.join(outDir, 'ls-shared')
// git 源：2 技能（根 + 嵌套）+ README/marketplace 干扰项（不入技能组）
const lsOrigin = path.join(outDir, 'ls-origin.git')
fs.mkdirSync(path.join(lsOrigin, 'git-skill-a'), { recursive: true })
fs.mkdirSync(path.join(lsOrigin, 'deep', 'git-skill-b'), { recursive: true })
fs.mkdirSync(path.join(lsOrigin, '.claude-plugin'), { recursive: true })
fs.writeFileSync(path.join(lsOrigin, 'README.md'), '# LS git 源')
fs.writeFileSync(path.join(lsOrigin, 'git-skill-a', 'SKILL.md'), '---\nname: git-skill-a\ndescription: git 技能 A\n---\nhi')
fs.writeFileSync(path.join(lsOrigin, 'deep', 'git-skill-b', 'SKILL.md'), '---\nname: git-skill-b\ndescription: git 技能 B\n---\nhi')
fs.writeFileSync(path.join(lsOrigin, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'ls-market', plugins: [{ name: 'lsp1' }] }))
git(['init', lsOrigin])
git(['-C', lsOrigin, 'add', '-A'])
git(['-C', lsOrigin, '-c', 'user.name=fixture', '-c', 'user.email=fixture@local', 'commit', '-m', 'init'])
// local 源：1 技能 + marketplace 干扰项
const lsLocalSrc = path.join(outDir, 'ls-local-src')
fs.mkdirSync(path.join(lsLocalSrc, '.claude-plugin'), { recursive: true })
fs.mkdirSync(path.join(lsLocalSrc, 'local-skill'), { recursive: true })
fs.writeFileSync(path.join(lsLocalSrc, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'ls-local-market', plugins: [{ name: 'lsp2' }] }))
fs.writeFileSync(path.join(lsLocalSrc, 'local-skill', 'SKILL.md'), '---\nname: local-skill\ndescription: local 技能\n---\nhi')
// 空源：真实目录但无任何 SKILL.md → 不出组
const lsEmptySrc = path.join(outDir, 'ls-empty-src')
fs.mkdirSync(lsEmptySrc, { recursive: true })
fs.writeFileSync(path.join(lsEmptySrc, 'README.md'), '# 空源')
sources.addSource(lsShared, lsOrigin, 'LS Git')
sources.addSource(lsShared, lsLocalSrc)
sources.addSource(lsShared, lsEmptySrc)
// 坏源：registry 手工种 ref 指向不存在目录（browseSource 抛「本地源目录不存在」→ 必须容错跳过不炸整表）
const lsRegistryPath = path.join(lsShared, 'sources', 'sources.json')
const lsRegistry = JSON.parse(fs.readFileSync(lsRegistryPath, 'utf8'))
lsRegistry.push({ id: 'ls-broken', name: 'LS Broken', kind: 'local', ref: path.join(outDir, 'no-such-ls-dir'), category: 'custom', description: '', addedAt: Date.now(), lastSyncedAt: null })
fs.writeFileSync(lsRegistryPath, JSON.stringify(lsRegistry, null, 2) + '\n')
const lsGroups = sources.listSkillGroups(lsShared)
ok(lsGroups.length === 2, '只有含技能的源出组（坏源容错跳过 + 空技能源省略）')
const lsGitGroup = lsGroups.find((group) => group.source.id === 'ls-git')
ok(!!lsGitGroup && lsGitGroup.source.name === 'LS Git' && lsGitGroup.source.kind === 'git' && lsGitGroup.source.ref === lsOrigin, 'git 组 source 元数据（id/name/ref/kind）')
ok(!!lsGitGroup && lsGitGroup.skills.every((asset) => asset.kind === 'skill') && [...lsGitGroup.skills].map((asset) => asset.name).sort().join(',') === 'git-skill-a,git-skill-b', 'git 组只含 skill 型资产（README/marketplace 被过滤）')
ok(!!lsGitGroup && lsGitGroup.skills.find((asset) => asset.name === 'git-skill-b')?.description === 'git 技能 B', 'git 组嵌套技能 description 提取')
const lsLocalGroup = lsGroups.find((group) => group.source.id === 'ls-local-src')
ok(!!lsLocalGroup && lsLocalGroup.source.kind === 'local' && lsLocalGroup.source.ref === lsLocalSrc && !('category' in lsLocalGroup.source), 'local 组 source 元数据（不夹带注册表多余字段）')
ok(!!lsLocalGroup && lsLocalGroup.skills.length === 1 && lsLocalGroup.skills[0].name === 'local-skill' && lsLocalGroup.skills[0].description === 'local 技能', 'local 组技能过滤正确')
ok(!lsGroups.some((group) => group.source.id === 'ls-broken' || group.source.id === 'ls-empty-src'), '坏源与空源都不出组')
ok(sources.listSkillGroups(path.join(outDir, 'no-such-ls-root')).length === 0, '注册表缺失容错（空数组不抛错）')

// === 场景 12：OpenCode 目标（技能目标 + MCP 配置读写/状态/.agentdeck-bak） ===
console.log('场景 12：OpenCode 目标（技能目标 + MCP 配置）')
const ocSkillTargets = skillTargets.resolveAllSkillTargets(home)
ok(skillTargets.resolveSkillTargets(home).length === 4 && ocSkillTargets.length === 5 && ocSkillTargets[4].id === 'opencode', 'resolveAllSkillTargets 追加 opencode 且保留前四项')
const ocSkillTarget = ocSkillTargets.find((target) => target.id === 'opencode')
ok(ocSkillTarget.dir === path.join(home, '.config', 'opencode', 'skills') && ocSkillTarget.hint === '~/.config/opencode/skills' && ocSkillTarget.label === 'OpenCode', 'opencode 技能目标路径/hint/label')
skillTargets.installSkill(shared, 'opencode', 'url-skill-a', home)
ok(fs.existsSync(path.join(home, '.config', 'opencode', 'skills', 'url-skill-a', 'SKILL.md')), 'opencode 目标 install 整目录拷贝')
ok(skillTargets.skillSyncState(path.join(shared, 'skills', 'url-skill-a'), ocSkillTarget.dir, 'url-skill-a') === 'in-sync', 'opencode 目标安装后 in-sync')
skillTargets.uninstallSkill('opencode', 'url-skill-a', home)
ok(skillTargets.skillSyncState(path.join(shared, 'skills', 'url-skill-a'), ocSkillTarget.dir, 'url-skill-a') === 'missing', 'opencode 目标卸载后 missing')
expectReject(() => skillTargets.installSkill(shared, 'opencode', '../evil', home), 'opencode 目标仍拒绝 .. 逃逸')

const ocHome = path.join(outDir, 'opencode-home')
const ocConfig = path.join(ocHome, '.config', 'opencode', 'opencode.json')
ok(editor.opencodeConfigFile(ocHome) === ocConfig, 'opencodeConfigFile 指向 ~/.config/opencode/opencode.json')
fs.mkdirSync(path.dirname(ocConfig), { recursive: true })
fs.writeFileSync(ocConfig, JSON.stringify({ $schema: 'keep', theme: 'dark', mcp: { existing: { type: 'local', command: ['keep'], enabled: true } } }))
editor.installMcpToOpencode(ocHome, 'oc-stdio', stdio)
const ocAfterStdio = JSON.parse(fs.readFileSync(ocConfig, 'utf8'))
const ocEntry = ocAfterStdio.mcp['oc-stdio']
ok(ocAfterStdio.$schema === 'keep' && ocAfterStdio.theme === 'dark' && ocAfterStdio.mcp.existing.command[0] === 'keep', 'opencode 装入保留其它顶层/已有 mcp 键')
ok(ocEntry.type === 'local' && Array.isArray(ocEntry.command) && ocEntry.command.join(',') === 'uvx,mcp-server-git' && ocEntry.environment.RUST_LOG === 'info' && ocEntry.enabled === true, 'opencode stdio → local（command argv 数组 + environment + enabled）')
const ocBak = ocConfig + '.agentdeck-bak'
ok(fs.existsSync(ocBak) && !JSON.parse(fs.readFileSync(ocBak, 'utf8')).mcp['oc-stdio'], 'opencode .agentdeck-bak 首次备份生成且为装入前状态')
editor.installMcpToOpencode(ocHome, 'oc-http', { type: 'http', url: 'https://mcp.example/oc', headers: { Authorization: 'Bearer oc-token' } })
editor.installMcpToOpencode(ocHome, 'oc-sse', { type: 'sse', url: 'https://mcp.example/sse' })
const ocAfterRemote = JSON.parse(fs.readFileSync(ocConfig, 'utf8'))
const ocHttp = ocAfterRemote.mcp['oc-http']
const ocSse = ocAfterRemote.mcp['oc-sse']
ok(ocHttp.type === 'remote' && ocHttp.url === 'https://mcp.example/oc' && ocHttp.headers.Authorization === 'Bearer oc-token' && ocHttp.enabled === true, 'opencode http → remote（url/headers/enabled）')
ok(ocSse.type === 'remote' && ocSse.url === 'https://mcp.example/sse' && !('headers' in ocSse) && ocSse.enabled === true, 'opencode sse → remote（无 headers 不写键）')
ok(!JSON.parse(fs.readFileSync(ocBak, 'utf8')).mcp['oc-http'], '已存在 .bak 不被后续装入覆盖')
ok(editor.mcpState(ocHome, 'opencode', 'oc-stdio', stdio) === 'in-sync', 'opencode stdio 状态 in-sync')
ok(editor.mcpState(ocHome, 'opencode', 'oc-http', { type: 'http', url: 'https://mcp.example/oc', headers: { Authorization: 'Bearer oc-token' } }) === 'in-sync', 'opencode http 状态 in-sync')
ok(editor.mcpState(ocHome, 'opencode', 'oc-sse', { type: 'sse', url: 'https://mcp.example/sse' }) === 'in-sync', 'opencode sse 状态 in-sync')
ok(editor.mcpState(ocHome, 'opencode', 'oc-stdio', { ...stdio, args: ['changed'] }) === 'outdated', 'opencode 改动后 outdated')
ok(editor.mcpState(ocHome, 'opencode', 'absent', stdio) === 'missing', 'opencode 未安装为 missing')
const ocBatch = editor.batchMcpStates(ocHome, ['claude', 'zcode', 'codex', 'opencode'], [
  { name: 'oc-stdio', transport: stdio },
  { name: 'oc-http', transport: { type: 'http', url: 'https://mcp.example/oc', headers: { Authorization: 'Bearer oc-token' } } }
])
ok(ocBatch['oc-stdio'].opencode === 'in-sync' && ocBatch['oc-http'].opencode === 'in-sync' && ocBatch['oc-stdio'].claude === 'missing', 'batchMcpStates 支持 opencode 且其它目标互不干扰')
ok(editor.uninstallMcpFromOpencode(ocHome, 'oc-stdio'), 'uninstallMcpFromOpencode 发生删除')
const ocAfterUninstall = JSON.parse(fs.readFileSync(ocConfig, 'utf8'))
ok(!('oc-stdio' in ocAfterUninstall.mcp) && ocAfterUninstall.mcp.existing && ocAfterUninstall.mcp['oc-http'] && ocAfterUninstall.theme === 'dark', 'opencode 卸载只删自己的键保留其余键')
ok(editor.uninstallMcpFromOpencode(ocHome, 'no-such') === false, 'opencode 卸载不存在的键无害返回 false')

// === 场景 13：skills.sh 在线搜索 + 在线安装（本地 fixture git 仓库） ===
console.log('场景 13：skills.sh 在线搜索与在线安装')
const searchCalls = []
const stubFetch = (payload, status = 200) => async (url, init) => {
  searchCalls.push({ url, init })
  return { status, ok: status === 200, json: async () => payload }
}
const searchRes = await sources.searchOnlineSkills(
  'code review',
  5,
  10,
  stubFetch({ skills: [{ skillId: 'code-review', owner: 'acme', repo: 'skills-repo', description: '审查', installs: 42 }], total: 7 })
)
ok(
  searchRes.entries.length === 1 && searchRes.entries[0].skillId === 'code-review' && searchRes.entries[0].owner === 'acme' &&
    searchRes.entries[0].repo === 'skills-repo' && searchRes.entries[0].description === '审查' && searchRes.entries[0].installs === 42 && searchRes.total === 7,
  'searchOnlineSkills 解析 skills 数组与 total'
)
const searchUrl = new URL(searchCalls[0].url)
ok(
  searchUrl.origin + searchUrl.pathname === 'https://skills.sh/api/search' && searchUrl.searchParams.get('q') === 'code review' &&
    searchUrl.searchParams.get('limit') === '5' && searchUrl.searchParams.get('offset') === '10',
  'searchOnlineSkills 请求 URL 参数正确'
)
ok(searchCalls[0].init && searchCalls[0].init.method === 'GET' && searchCalls[0].init.signal instanceof AbortSignal, 'searchOnlineSkills 带 GET 与 AbortSignal（10s 超时）')
for (const key of ['entries', 'results', 'data']) {
  const shapeRes = await sources.searchOnlineSkills('x', 20, 0, stubFetch({ [key]: [{ name: `${key}-skill`, owner: 'o', repo: 'r' }] }))
  ok(shapeRes.entries.length === 1 && shapeRes.entries[0].skillId === `${key}-skill` && shapeRes.total === 1, `searchOnlineSkills 宽松兼容 ${key} 字段`)
}
const non200Res = await sources.searchOnlineSkills('x', 20, 0, stubFetch({ skills: [{ skillId: 'x', owner: 'o', repo: 'r' }] }, 503))
ok(non200Res.entries.length === 0 && non200Res.total === 0, 'searchOnlineSkills 非 200 静默空结果')
const offlineRes = await sources.searchOnlineSkills('x', 20, 0, async () => { throw new Error('offline') })
ok(offlineRes.entries.length === 0 && offlineRes.total === 0, 'searchOnlineSkills 离线异常静默空结果')
const badJsonRes = await sources.searchOnlineSkills('x', 20, 0, async () => ({ status: 200, json: async () => { throw new SyntaxError('bad json') } }))
ok(badJsonRes.entries.length === 0 && badJsonRes.total === 0, 'searchOnlineSkills 坏 JSON 静默空结果')
const timeoutRes = await sources.searchOnlineSkills('x', 20, 0, async (_url, init) => {
  return await new Promise((_resolve, reject) => {
    const err = new Error('The operation was aborted')
    err.name = 'AbortError'
    if (init && init.signal) init.signal.addEventListener('abort', () => reject(err))
    reject(err)
  })
})
ok(timeoutRes.entries.length === 0 && timeoutRes.total === 0, 'searchOnlineSkills 超时/中断静默空结果')

// 本地 fixture remotes：remotes/<owner>/<repo>.git
const remotes = path.join(outDir, 'remotes')
const repoA = path.join(remotes, 'acme', 'skills.git')
fs.mkdirSync(path.join(repoA, 'nested', 'online-demo'), { recursive: true })
fs.writeFileSync(path.join(repoA, 'nested', 'online-demo', 'SKILL.md'), '---\nname: ignored\ndescription: 在线技能\n---\nbody')
fs.writeFileSync(path.join(repoA, 'nested', 'online-demo', 'extra.txt'), 'x')
git(['init', repoA])
git(['-C', repoA, 'add', '-A'])
git(['-C', repoA, '-c', 'user.name=fixture', '-c', 'user.email=fixture@local', 'commit', '-m', 'init'])
const repoB = path.join(remotes, 'acme', 'layouts.git')
fs.mkdirSync(path.join(repoB, 'skills', 'layout-skills'), { recursive: true })
fs.mkdirSync(path.join(repoB, '.agents', 'skills', 'layout-agents'), { recursive: true })
fs.mkdirSync(path.join(repoB, 'layout-root'), { recursive: true })
for (const [dir, name] of [
  [['skills', 'layout-skills'], 'layout-skills'],
  [['.agents', 'skills', 'layout-agents'], 'layout-agents'],
  [['layout-root'], 'layout-root']
]) {
  fs.writeFileSync(path.join(repoB, ...dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\nbody`)
}
git(['init', repoB])
git(['-C', repoB, 'add', '-A'])
git(['-C', repoB, '-c', 'user.name=fixture', '-c', 'user.email=fixture@local', 'commit', '-m', 'init'])
const tmpBefore = new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('agentdeck-skill-online-')))
const online1 = sources.installOnlineSkill(shared, { skillId: 'online-demo', owner: 'acme', repo: 'skills' }, remotes)
ok(online1.name === 'online-demo' && fs.existsSync(path.join(shared, 'skills', 'online-demo', 'SKILL.md')), 'installOnlineSkill 定位嵌套目录并导入共享库')
ok(fs.readFileSync(path.join(shared, 'skills', 'online-demo', 'SKILL.md'), 'utf8').includes('在线技能'), 'installOnlineSkill 导入内容正确')
const online2 = sources.installOnlineSkill(shared, { skillId: 'layout-skills', owner: 'acme', repo: 'layouts' }, remotes)
const online3 = sources.installOnlineSkill(shared, { skillId: 'layout-agents', owner: 'acme', repo: 'layouts' }, remotes)
const online4 = sources.installOnlineSkill(shared, { skillId: 'layout-root', owner: 'acme', repo: 'layouts' }, remotes)
ok(online2.name === 'layout-skills' && online3.name === 'layout-agents' && online4.name === 'layout-root', 'installOnlineSkill 支持 skills/<id>、.agents/skills/<id>、根 <id> 布局')
expectReject(() => sources.installOnlineSkill(shared, { skillId: 'missing-skill', owner: 'acme', repo: 'layouts' }, remotes), 'installOnlineSkill 找不到技能抛明确错误')
for (const [label, badEntry] of [
  ['skillId 路径逃逸', { skillId: '../evil', owner: 'acme', repo: 'layouts' }],
  ['skillId 含分隔符', { skillId: 'a/b', owner: 'acme', repo: 'layouts' }],
  ['owner 非法', { skillId: 'x', owner: 'bad owner', repo: 'layouts' }],
  ['repo 路径逃逸', { skillId: 'x', owner: 'acme', repo: '..' }]
]) {
  expectReject(() => sources.installOnlineSkill(shared, badEntry, remotes), `installOnlineSkill 拒绝${label}`)
}
const tmpAfter = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('agentdeck-skill-online-'))
ok(tmpAfter.every((name) => tmpBefore.has(name)), 'installOnlineSkill 结束后临时目录已彻底清理')

// === 场景 14：本机 CLI 反向扫描 + 纳管导入（假 home） ===
console.log('场景 14：本机 CLI 反向扫描与纳管')
const scanHome = path.join(outDir, 'scan-home')
const scanShared = path.join(outDir, 'scan-shared')
const seedSkill = (base, cliDirs, name, description) => {
  const dir = path.join(base, ...cliDirs, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nbody`)
}
seedSkill(scanHome, ['.claude', 'skills'], 'scan-claude', '来自 claude')
seedSkill(scanHome, ['.codex', 'skills'], 'scan-codex', '来自 codex')
seedSkill(scanHome, ['.zcode', 'skills'], 'scan-zcode', '来自 zcode')
seedSkill(scanHome, ['.agents', 'skills'], 'scan-agents', '来自 agents')
seedSkill(scanHome, ['.config', 'opencode', 'skills'], 'scan-opencode', '来自 opencode')
fs.mkdirSync(path.join(scanHome, '.claude', 'skills', 'no-skill-file'), { recursive: true })
fs.writeFileSync(path.join(scanHome, '.claude', 'skills', 'stray.txt'), 'not a skill')
fs.mkdirSync(path.join(scanShared, 'skills', 'scan-claude'), { recursive: true })
fs.writeFileSync(path.join(scanShared, 'skills', 'scan-claude', 'SKILL.md'), '---\nname: scan-claude\ndescription: 已纳管\n---\n')
mcp.saveMcp(scanShared, { name: 'shared-mcp', description: '已纳管', transport: { type: 'stdio', command: 'keep' } })
fs.writeFileSync(
  path.join(scanHome, '.claude.json'),
  JSON.stringify({
    mcpServers: {
      'claude-stdio': { type: 'stdio', command: 'npx', args: ['-y', 'pkg'], env: { API_TOKEN: 'secret-claude' } },
      'shared-mcp': { command: 'keep2', args: [] }
    }
  })
)
fs.mkdirSync(path.join(scanHome, '.zcode', 'cli'), { recursive: true })
fs.writeFileSync(
  path.join(scanHome, '.zcode', 'cli', 'config.json'),
  JSON.stringify({ mcp: { servers: { 'zcode-http': { type: 'http', url: 'https://zcode.example/mcp', headers: { Authorization: 'Bearer secret-zcode' } } } } })
)
fs.mkdirSync(path.join(scanHome, '.codex'), { recursive: true })
fs.writeFileSync(
  path.join(scanHome, '.codex', 'config.toml'),
  ['[mcp_servers.codex-stdio]', 'command = "uvx"', 'args = ["mcp-codex"]', '', '[mcp_servers.codex-stdio.env]', 'CODEX_KEY = "secret-codex"', ''].join('\n')
)
fs.writeFileSync(
  path.join(scanHome, '.config', 'opencode', 'opencode.json'),
  JSON.stringify({
    mcp: {
      'opencode-local': { type: 'local', command: ['node', 'server.js'], environment: { OC_KEY: 'secret-oc' }, enabled: true },
      'opencode-remote': { type: 'remote', url: 'https://opencode.example/mcp', headers: { X: 'secret-remote' }, enabled: true }
    }
  })
)
const scan = scanner.scanLocalCliAssets(scanShared, scanHome)
ok(
  Array.isArray(scan.scannedClis) && ['claude', 'codex', 'zcode', 'agents', 'opencode'].every((cli) => scan.scannedClis.includes(cli)),
  'scanLocalCliAssets 返回 scannedClis'
)
const scanSkills = scan.items.filter((item) => item.kind === 'skill')
ok(scanSkills.length === 5, '扫描到 5 个本机技能（缺 SKILL.md/非目录被忽略）')
const scanSkill = (name) => scanSkills.find((item) => item.name === name)
const scanMcp = (name) => scan.items.find((item) => item.kind === 'mcp' && item.name === name)
ok(
  scanSkill('scan-claude')?.alreadyManaged === true && scanSkill('scan-claude')?.sourceCli === 'claude' &&
    scanSkill('scan-claude')?.description === '来自 claude' && scanSkill('scan-claude')?.sourcePath === path.join(scanHome, '.claude', 'skills', 'scan-claude'),
  '技能项字段完整且 alreadyManaged 交叉命中'
)
ok(
  scanSkill('scan-codex')?.alreadyManaged === false && scanSkill('scan-opencode')?.sourceCli === 'opencode' && scanSkill('scan-agents')?.sourceCli === 'agents',
  '各 CLI 技能来源标记正确（未纳管 false）'
)
const claudeStdioItem = scanMcp('claude-stdio')
ok(
  claudeStdioItem?.sourceCli === 'claude' && claudeStdioItem?.transport.type === 'stdio' && claudeStdioItem.transport.command === 'npx' &&
    claudeStdioItem.transport.args.join(',') === '-y,pkg' && claudeStdioItem.transport.env.API_TOKEN === 'secret-claude' && claudeStdioItem.alreadyManaged === false,
  '扫描 claude 配置 MCP（stdio + env）'
)
ok(
  scanMcp('shared-mcp')?.alreadyManaged === true && scanMcp('shared-mcp')?.sourceCli === 'claude' &&
    scanMcp('shared-mcp')?.transport.type === 'stdio' && scanMcp('shared-mcp')?.transport.command === 'keep2',
  '扫描 claude 扁平 command MCP 且 alreadyManaged 交叉命中'
)
ok(
  scanMcp('zcode-http')?.transport.type === 'http' && scanMcp('zcode-http')?.transport.url === 'https://zcode.example/mcp' &&
    scanMcp('zcode-http')?.transport.headers.Authorization === 'Bearer secret-zcode' && scanMcp('zcode-http')?.sourceCli === 'zcode',
  '扫描 zcode 配置 MCP（http + headers）'
)
ok(
  scanMcp('codex-stdio')?.sourceCli === 'codex' && scanMcp('codex-stdio')?.transport.type === 'stdio' && scanMcp('codex-stdio')?.transport.command === 'uvx' &&
    scanMcp('codex-stdio')?.transport.args.join(',') === 'mcp-codex' && scanMcp('codex-stdio')?.transport.env.CODEX_KEY === 'secret-codex',
  '扫描 codex TOML MCP（含 env 子表）'
)
ok(
  scanMcp('opencode-local')?.sourceCli === 'opencode' && scanMcp('opencode-local')?.transport.type === 'stdio' &&
    scanMcp('opencode-local')?.transport.command === 'node' && scanMcp('opencode-local')?.transport.args.join(',') === 'server.js',
  '扫描 opencode local MCP → stdio'
)
ok(
  scanMcp('opencode-remote')?.transport.type === 'http' && scanMcp('opencode-remote')?.transport.url === 'https://opencode.example/mcp' &&
    scanMcp('opencode-remote')?.transport.headers.X === 'secret-remote',
  '扫描 opencode remote MCP → http'
)
// 坏文件/缺目录静默容错
const badScanHome = path.join(outDir, 'bad-scan-home')
fs.mkdirSync(path.join(badScanHome, '.claude'), { recursive: true })
fs.writeFileSync(path.join(badScanHome, '.claude.json'), '{oops')
fs.mkdirSync(path.join(badScanHome, '.zcode', 'cli'), { recursive: true })
fs.writeFileSync(path.join(badScanHome, '.zcode', 'cli', 'config.json'), '{oops')
fs.mkdirSync(path.join(badScanHome, '.codex'), { recursive: true })
fs.writeFileSync(path.join(badScanHome, '.codex', 'config.toml'), '[mcp_servers.broken\ncommand = "x"\n')
fs.mkdirSync(path.join(badScanHome, '.config', 'opencode'), { recursive: true })
fs.writeFileSync(path.join(badScanHome, '.config', 'opencode', 'opencode.json'), 'not-json')
const badScan = scanner.scanLocalCliAssets(path.join(outDir, 'bad-shared'), badScanHome)
ok(Array.isArray(badScan.items) && badScan.items.length === 0, '坏配置文件/缺目录静默容错（空清单不抛错）')
const emptyScan = scanner.scanLocalCliAssets(path.join(outDir, 'empty-shared'), path.join(outDir, 'no-such-home'))
ok(emptyScan.items.length === 0, '空家目录扫描容错')
// 纳管导入
const importResult = scanner.importLocalCliAssets(scanShared, [
  { kind: 'skill', name: 'scan-codex', sourcePath: path.join(scanHome, '.codex', 'skills', 'scan-codex'), description: '来自 codex' },
  { kind: 'skill', name: 'scan-claude', sourcePath: path.join(scanHome, '.claude', 'skills', 'scan-claude') },
  { kind: 'mcp', name: 'zcode-http', transport: scanMcp('zcode-http').transport, description: 'zcode http' },
  { kind: 'mcp', name: 'shared-mcp', transport: { type: 'stdio', command: 'dup' } },
  { kind: 'skill', name: 'missing-source', sourcePath: path.join(scanHome, 'no-such-dir') },
  { kind: 'mcp', name: 'Bad Name', transport: { type: 'stdio', command: 'x' } }
])
ok(
  importResult.imported.some((item) => item.kind === 'skill' && item.name === 'scan-codex') && fs.existsSync(path.join(scanShared, 'skills', 'scan-codex', 'SKILL.md')),
  'importLocalCliAssets 导入技能落共享库'
)
ok(
  importResult.imported.some((item) => item.kind === 'mcp' && item.name === 'zcode-http') && mcp.readMcp(scanShared, 'zcode-http')?.transport.url === 'https://zcode.example/mcp',
  'importLocalCliAssets 导入 MCP 复用 saveMcp'
)
ok(importResult.skipped.includes('scan-claude') && importResult.skipped.includes('shared-mcp'), '重名技能/MCP 跳过记入 skipped')
ok(!fs.existsSync(path.join(scanShared, 'skills', 'scan-claude-2')) && !fs.existsSync(path.join(scanShared, 'skills', 'scan-codex-2')), '重名跳过不产生 -2 副本')
ok(
  importResult.errors.length === 2 && importResult.errors.some((item) => item.includes('missing-source')) && importResult.errors.some((item) => item.includes('Bad Name')),
  '坏项（缺源路径/非法名）记入 errors 不中断整批'
)
const rescan = scanner.scanLocalCliAssets(scanShared, scanHome)
ok(
  rescan.items.find((item) => item.kind === 'skill' && item.name === 'scan-codex')?.alreadyManaged === true &&
    rescan.items.find((item) => item.kind === 'mcp' && item.name === 'zcode-http')?.alreadyManaged === true,
  '纳管后再次扫描 alreadyManaged 交叉命中'
)

// === 场景 15：标准 MCP JSON 片段解析 ===
console.log('场景 15：标准 MCP JSON 片段解析')
const snippet1 = scanner.parseMcpJsonSnippet(JSON.stringify({
  mcpServers: {
    'snippet-stdio': { command: 'npx', args: ['-y', 'pkg'], env: { K: 'V' } },
    'snippet-http': { type: 'http', url: 'https://snippet.example/mcp', headers: { H: '1' } }
  }
}))
ok(snippet1.errors.length === 0 && snippet1.defs.length === 2, '解析 mcpServers 片段（2 项无错）')
const sn1 = snippet1.defs.find((item) => item.name === 'snippet-stdio')
const sn2 = snippet1.defs.find((item) => item.name === 'snippet-http')
ok(sn1?.transport.type === 'stdio' && sn1.transport.command === 'npx' && sn1.transport.args.join(',') === '-y,pkg' && sn1.transport.env.K === 'V', '缺 type 含 command 归 stdio')
ok(sn2?.transport.type === 'http' && sn2.transport.url === 'https://snippet.example/mcp' && sn2.transport.headers.H === '1', 'http 显式 type 保留 headers')
const snippet2 = scanner.parseMcpJsonSnippet(JSON.stringify({ mcp: { servers: { 'nested-http': { url: 'https://nested.example/mcp' } } } }))
ok(
  snippet2.errors.length === 0 && snippet2.defs.length === 1 && snippet2.defs[0].name === 'nested-http' && snippet2.defs[0].transport.type === 'http',
  '解析 mcp.servers 嵌套片段（缺 type 含 url 归 http）'
)
const snippet3 = scanner.parseMcpJsonSnippet(JSON.stringify({ 'flat-sse': { type: 'sse', url: 'https://flat.example/sse' } }))
ok(snippet3.errors.length === 0 && snippet3.defs.length === 1 && snippet3.defs[0].transport.type === 'sse', '解析扁平 <name> 片段（sse 保留）')
const snippetBad = scanner.parseMcpJsonSnippet(JSON.stringify({
  mcpServers: {
    'Bad Name': { command: 'x' },
    'no-transport': { description: '缺 command/url' },
    'bad-env': { command: 'x', env: { K: 1 } },
    'ok-one': { command: 'ok' }
  }
}))
ok(snippetBad.defs.length === 1 && snippetBad.defs[0].name === 'ok-one' && snippetBad.errors.length === 3, '坏项进 errors 且不影响好项')
ok(scanner.parseMcpJsonSnippet('{oops').defs.length === 0 && scanner.parseMcpJsonSnippet('{oops').errors.length === 1, '坏 JSON 片段返回 errors')
ok(scanner.parseMcpJsonSnippet('').errors.length === 1, '空片段返回 errors')

// === 场景 16：MCP 脱敏连通性探测 ===
console.log('场景 16：MCP 脱敏连通性探测')
let headCall = null
const okProbe = await scanner.probeMcpServer(
  { name: 'remote', description: '', transport: { type: 'http', url: 'https://probe.example/mcp', headers: { Authorization: 'Bearer super-secret-header' } } },
  async (url, init) => {
    headCall = { url, init }
    return { status: 200 }
  }
)
ok(
  okProbe.ok === true && headCall.url === 'https://probe.example/mcp' && headCall.init.method === 'HEAD' &&
    typeof okProbe.latencyMs === 'number' && okProbe.latencyMs >= 0,
  'http 探测 HEAD 200 → ok'
)
ok(!okProbe.detail.includes('super-secret-header') && !okProbe.detail.includes('Bearer'), 'http 探测 detail 不泄漏 headers 密钥')
const probe405 = await scanner.probeMcpServer(
  { name: 'remote', description: '', transport: { type: 'sse', url: 'https://probe.example/sse' } },
  async () => ({ status: 405 })
)
ok(probe405.ok === true && probe405.detail.includes('405'), '端点 405 亦视可达')
const probe500 = await scanner.probeMcpServer(
  { name: 'remote', description: '', transport: { type: 'http', url: 'https://probe.example/err' } },
  async () => ({ status: 500 })
)
ok(probe500.ok === false && probe500.detail.includes('500'), '5xx 视为探测失败')
const probeSecretErr = await scanner.probeMcpServer(
  { name: 'remote', description: '', transport: { type: 'http', url: 'https://probe.example/x', headers: { 'X-Api-Key': 'leak-me-token' } } },
  async () => { throw new Error('upstream rejected leak-me-token') }
)
ok(probeSecretErr.ok === false && !probeSecretErr.detail.includes('leak-me-token') && probeSecretErr.detail.includes('***'), '连接异常 detail 也脱敏（密钥替换为 ***）')
const probeAbort = await scanner.probeMcpServer(
  { name: 'remote', description: '', transport: { type: 'http', url: 'https://probe.example/timeout' } },
  async (_url, init) => {
    if (!init?.signal) throw new Error('missing signal')
    const err = new Error('aborted')
    err.name = 'AbortError'
    throw err
  }
)
ok(probeAbort.ok === false && probeAbort.detail.includes('超时'), '超时/AbortError → ok:false 超时 detail')
const stdioOk = await scanner.probeMcpServer({
  name: 'local',
  description: '',
  transport: { type: 'stdio', command: process.execPath, args: ['x'], env: { SECRET_KEY: 'env-secret-value' } }
})
ok(stdioOk.ok === true && !stdioOk.detail.includes('env-secret-value'), 'stdio 绝对路径可执行 → ok 且不泄漏 env 密钥')
const stdioPathEnv = process.env.PATH
process.env.PATH = path.dirname(process.execPath) + path.delimiter + (stdioPathEnv ?? '')
let stdioPathOk
try {
  stdioPathOk = await scanner.probeMcpServer({ name: 'local', description: '', transport: { type: 'stdio', command: 'node' } })
} finally {
  if (stdioPathEnv === undefined) delete process.env.PATH
  else process.env.PATH = stdioPathEnv
}
ok(stdioPathOk.ok === true, 'stdio PATH 中可执行 → ok')
const stdioMissing = await scanner.probeMcpServer({ name: 'local', description: '', transport: { type: 'stdio', command: 'definitely-not-a-real-command-xyz' } })
ok(stdioMissing.ok === false && stdioMissing.detail.includes('PATH'), 'stdio 不存在的命令 → ok:false')
const stdioMissingAbs = await scanner.probeMcpServer({
  name: 'local',
  description: '',
  transport: { type: 'stdio', command: path.join(outDir, 'no-such-executable') }
})
ok(stdioMissingAbs.ok === false, 'stdio 绝对路径不存在 → ok:false')

fs.rmSync(outDir, { recursive: true, force: true })
if (failed > 0) {
  console.error(`\n❌ EXTENSIONS SMOKE FAILED: ${failed} 项未通过`)
  process.exit(1)
}
console.log('\n✅ EXTENSIONS SMOKE PASSED')
