// 共享能力表与 8 个真实适配器的声明逐项核对；防止界面与后端各说各话。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-capabilities-'))
try {
  const outfile = path.join(temp, 'bundle.cjs')
  const names = { agy: 'Agy', claude: 'Claude', codex: 'Codex', dsh: 'Dsh', opencode: 'Opencode', pi: 'Pi', workbuddy: 'Workbuddy', zcode: 'Zcode' }
  await build({
    stdin: {
      contents: [
        "export * from './src/shared/backend-capabilities'",
        "export { parseAgentMarkdown } from './src/main/agent-exchange'",
        ...Object.entries(names).map(([id, name]) => `export { create${name}Backend } from './src/main/backends/${id}'`)
      ].join('\n'),
      resolveDir: root, loader: 'ts'
    },
    outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent'
  })
  const loaded = createRequire(import.meta.url)(outfile)
  assert.deepEqual([...loaded.BACKEND_IDS].sort(), Object.keys(names).sort(), '新增后端须同时登记能力表与本测试')
  for (const [id, name] of Object.entries(names)) {
    const backend = loaded[`create${name}Backend`](() => ({ nodePath: '', zcodePath: '', dshPath: '' }))
    assert.equal(backend.id, id)
    assert.deepEqual(loaded.BACKEND_CAPABILITIES[id], {
      sessionMcp: backend.supportsSessionMcp === true,
      nativeFork: backend.supportsFork === true,
      nativeCompact: backend.supportsCompact === true,
      perTurnThinking: backend.thinkingSwitchMode === 'per-turn',
      resumable: backend.supportsResume === true
    }, `${id} 的能力表与适配器声明不一致`)
  }
  assert.equal(loaded.backendHas('DSH', 'resumable'), true)
  assert.equal(loaded.backendHas('DSH', 'sessionMcp'), true)
  assert.equal(loaded.backendHas('DSH', 'perTurnThinking'), true)
  assert.equal(loaded.backendHas('unknown', 'resumable'), true)
  assert.equal(loaded.backendHas('constructor', 'sessionMcp'), false)
  const imported = loaded.parseAgentMarkdown('---\nname: x\n---\n前<investigate to="a">中</investigate>后')
  assert.equal(imported.draft.systemPrompt, '前中后', '导入队员时清掉全部协作标记')
  console.log('PASS backend capabilities: shared table matches all adapters')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
