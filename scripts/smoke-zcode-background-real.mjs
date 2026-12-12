// 真机冒烟：zcode 后台任务回调回合（子单 B）——真实 app-server + 真实模型（5.3-flash，便宜）
// 提示词：模型用 run_in_background 跑 `sleep 12` 后只回 STARTED；被后台任务完成的通知
// 重新唤起后先跑前台命令 `ping -n 26 127.0.0.1`，再只回 CALLBACK-DONE。
// 断言（核心 bug 的反演）：
//   [A] 等待状态出现后 ≥5 秒内 onTurnEnd 不被调用（旧实现首回合终态直接判完成）；
//   [B] 最终 onTurnEnd 恰好一次、ok=true、response 含 CALLBACK-DONE（回调回合内容）。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-zcode-background-real.cjs')

await build({
  entryPoints: [path.join(root, 'src/main/backends/zcode.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})

const { createZcodeBackend, listZcodeModels } = await import(pathToFileURL(outfile).href)

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-zbg-real-'))
const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: '' }))

console.log('[1] probe...')
const probe = await backend.probe()
console.log('   ', probe.detail)
if (!probe.ok) {
  console.error('PROBE FAILED — 先确认 ZCode 已登录且 cli config 已生成')
  process.exit(1)
}

console.log('[2] pick model (5.3-flash)...')
const catalog = listZcodeModels()
const model = catalog.models.find((m) => /5\.3-flash/i.test(m))
if (!model) {
  console.error(`MODEL NOT FOUND — listZcodeModels(): ${JSON.stringify(catalog).slice(0, 400)}`)
  process.exit(1)
}
console.log('    model:', model)

const PROMPT = [
  '请用 Bash 工具以 run_in_background 方式后台运行命令 `sleep 12`，任务启动后立即只回复 STARTED，不要做别的。',
  '之后你会收到这个后台任务完成的通知；收到通知后，先用前台命令 `ping -n 26 127.0.0.1`（等它跑完），然后只回复 CALLBACK-DONE，不要做别的。'
].join('\n')

const events = []
const turnEnds = []
const startedAt = Date.now()
const elapsedSec = () => `${Math.round((Date.now() - startedAt) / 1000)}s`
const waitingStatusAt = { at: 0, seen: false }
let session = null
let resolveTurnEnd = null
const firstTurnEnd = new Promise((resolve) => { resolveTurnEnd = resolve })

const fail = (msg) => {
  console.error('❌ FAIL:', msg)
  const tail = events.slice(-12).map((e) => `    [${e.kind}] ${JSON.stringify(e.text ?? e.data ?? '').slice(0, 120)}`)
  console.error(tail.join('\n'))
  process.exitCode = 1
}

console.log('[3] start + first turn (background task + callback)...')
backend.start({
  prompt: PROMPT,
  workdir,
  mode: 'yolo',
  model,
  events: {
    onEvent: (e) => {
      events.push(e)
      if (e.kind === 'status' && /后台任务还在跑/.test(e.text ?? '') && !waitingStatusAt.seen) {
        waitingStatusAt.seen = true
        waitingStatusAt.at = Date.now()
        console.log(`    ⏳ ${e.text} (@${Math.round((waitingStatusAt.at - startedAt) / 1000)}s)`)
      }
      if (e.kind === 'status' && /继续执行|超时|⚠/.test(e.text ?? '')) console.log(`    [status] ${e.text}`)
      if (e.kind === 'text') process.stdout.write(`    [text] ${String(e.text).slice(0, 80)}\n`)
    },
    onTurnEnd: (r) => {
      turnEnds.push(r)
      if (turnEnds.length === 1) resolveTurnEnd(r)
    }
  }
}).then((s) => {
  session = s
  console.log('    sessionId:', s.sessionId)
}).catch((e) => {
  fail(`start 失败: ${String(e)}`)
})

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const waitUntilStatus = async () => {
  while (!waitingStatusAt.seen) await wait(200)
  return true
}

try {
  // [A] 等待状态出现（首回合结束后挂起等待），旧实现在这里就 onTurnEnd 判完成
  const sawWaiting = await Promise.race([
    wait(150_000).then(() => false),
    waitUntilStatus()
  ])
  if (!sawWaiting || !waitingStatusAt.seen) {
    fail('150 秒内没有出现等待状态（后台任务未被识别，或模型没按提示词跑后台任务）')
  } else {
    console.log(`[4] 等待状态已出现（@${Math.round((waitingStatusAt.at - startedAt) / 1000)}s），5 秒内 onTurnEnd 必须保持未调用...`)
    await wait(5000)
    if (turnEnds.length > 0) {
      fail(`等待期内 onTurnEnd 被调用了（旧 bug：首回合终态直接判完成），共 ${turnEnds.length} 次`)
    } else {
      console.log('    ✓ onTurnEnd 未被调用（等待态不判完成）')
      // [B] 回调回合收尾
      console.log('[5] awaiting callback turn completion (sleep 12 + ping ~25s + model)...')
      const budgetMs = 240_000
      const r = await Promise.race([
        firstTurnEnd,
        wait(budgetMs).then(() => null)
      ])
      if (!r) {
        fail(`${Math.round(budgetMs / 1000)} 秒内回调回合没有收尾`)
      } else {
        await wait(1500) // 观察窗：确认没有第二次收尾
        if (turnEnds.length !== 1) fail(`onTurnEnd 应恰好一次，实际 ${turnEnds.length} 次`)
        if (!r.ok) fail(`onTurnEnd ok=false：${String(r.error).slice(0, 200)}`)
        else if (!(r.response ?? '').includes('CALLBACK-DONE')) fail(`response 不是 CALLBACK-DONE：${JSON.stringify(r.response).slice(0, 200)}`)
        else {
          console.log(`    ✓ onTurnEnd 恰好一次、ok=true、response=CALLBACK-DONE (@${elapsedSec()})`)
          const statuses = events.filter((e) => e.kind === 'status').map((e) => e.text ?? '')
          console.log('    status log:', JSON.stringify(statuses))
        }
      }
    }
  }
} finally {
  if (session) await session.close().catch(() => {})
}

if (process.exitCode) {
  process.exit(process.exitCode)
}
console.log('✅ SMOKE PASSED')
