// 主窗口几何记忆冒烟：window-state.ts 的归一化 / 落盘 / 失效位置回主屏居中。
// 直连 src 导出（esbuild entryPoints），不启 Electron——工作区表由本脚本注入。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-window-state.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/window-state.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron'],
  logLevel: 'silent'
})
const mod = await import(pathToFileURL(outfile).href)
const {
  normalizeWindowState,
  loadWindowState,
  saveWindowState,
  windowStateFile,
  WINDOW_MIN_WIDTH,
  WINDOW_MIN_HEIGHT,
  WINDOW_DEFAULT_WIDTH,
  WINDOW_DEFAULT_HEIGHT
} = mod

let failed = 0
const check = (name, condition, detail = '') => {
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${name}${condition || !detail ? '' : ` (got ${detail})`}`)
  if (!condition) failed++
}
const json = (value) => JSON.stringify(value)
const primary = { x: 0, y: 0, width: 1920, height: 1080 }
const secondary = { x: 1920, y: 0, width: 1920, height: 1080 }
const tempDirs = []
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-window-state-'))
  tempDirs.push(dir)
  return dir
}

console.log('[1] 无记忆文件 → 默认尺寸、主屏居中、未最大化')
const emptyDir = tempDir()
const fresh = loadWindowState(emptyDir, [primary])
check('默认宽高', fresh.bounds.width === WINDOW_DEFAULT_WIDTH && fresh.bounds.height === WINDOW_DEFAULT_HEIGHT, json(fresh.bounds))
check('主屏居中', fresh.bounds.x === Math.round((1920 - WINDOW_DEFAULT_WIDTH) / 2) && fresh.bounds.y === Math.round((1080 - WINDOW_DEFAULT_HEIGHT) / 2), json(fresh.bounds))
check('默认不最大化', fresh.maximized === false)
check('未写文件前不落盘', !fs.existsSync(windowStateFile(emptyDir)))

console.log('[2] 落盘 → 读回幂等（普通态 + 最大化开关）')
const dir = tempDir()
const saved = { bounds: { x: 120, y: 60, width: 1480, height: 940 }, maximized: true }
check('保存成功', saveWindowState(dir, saved) === true)
const file = windowStateFile(dir)
check('文件落在 userData/window-state.json', file === path.join(dir, 'window-state.json'), file)
const rawText = fs.readFileSync(file, 'utf8')
const rawJson = JSON.parse(rawText)
check('只落 bounds + maximized 两个键', Object.keys(rawJson).sort().join(',') === 'bounds,maximized', json(rawJson))
check('bounds 四个数值键', Object.keys(rawJson.bounds).sort().join(',') === 'height,width,x,y', json(rawJson.bounds))
check('无 tmp 残留（原子写收口）', fs.readdirSync(dir).join(',') === 'window-state.json', fs.readdirSync(dir).join(','))
const restored = loadWindowState(dir, [primary, secondary])
check('几何原样读回', restored.bounds.x === 120 && restored.bounds.y === 60 && restored.bounds.width === 1480 && restored.bounds.height === 940, json(restored.bounds))
check('最大化开关读回', restored.maximized === true)

console.log('[3] 坏数据 / 手改值一律可用，不许把窗口撑爆或缩没')
const corruptDir = tempDir()
fs.writeFileSync(windowStateFile(corruptDir), '{ not json', 'utf8')
const corrupt = loadWindowState(corruptDir, [primary])
check('坏 JSON 回默认', corrupt.bounds.width === WINDOW_DEFAULT_WIDTH && !corrupt.maximized, json(corrupt))
const bomDir = tempDir()
fs.writeFileSync(windowStateFile(bomDir), `\uFEFF${JSON.stringify({ bounds: { x: 40, y: 40, width: 1300, height: 820 }, maximized: false })}`, 'utf8')
const bom = loadWindowState(bomDir, [primary])
check('带 BOM 的记忆文件照常读（PS 手工编辑）', bom.bounds.width === 1300 && bom.bounds.x === 40, json(bom.bounds))
const clampUp = normalizeWindowState({ bounds: { x: 0, y: 0, width: 20, height: 20 } }, [primary])
check('超小尺寸夹到最小宽高', clampUp.bounds.width === WINDOW_MIN_WIDTH && clampUp.bounds.height === WINDOW_MIN_HEIGHT, json(clampUp.bounds))
const clampDown = normalizeWindowState({ bounds: { x: 0, y: 0, width: 99999, height: 99999 } }, [primary])
check('超大尺寸夹到工作区大小', clampDown.bounds.width === 1920 && clampDown.bounds.height === 1080, json(clampDown.bounds))
const nanSize = normalizeWindowState({ bounds: { x: 10, y: 10, width: 'wide', height: null } }, [primary])
check('非数值尺寸回默认尺寸', nanSize.bounds.width === WINDOW_DEFAULT_WIDTH && nanSize.bounds.height === WINDOW_DEFAULT_HEIGHT, json(nanSize.bounds))
const looseMax = normalizeWindowState({ bounds: { x: 10, y: 10, width: 1200, height: 800 }, maximized: 'true' }, [primary])
check('maximized 只认严格 true', looseMax.maximized === false)

console.log('[4] 位置失效（拔副屏 / 改分辨率）→ 保留尺寸、回主屏居中')
const offscreen = normalizeWindowState({ bounds: { x: -5000, y: -4000, width: 1500, height: 900 } }, [primary])
check('越界位置回主屏居中', offscreen.bounds.x === Math.round((1920 - 1500) / 2) && offscreen.bounds.y === Math.round((1080 - 900) / 2), json(offscreen.bounds))
check('越界时尺寸保留', offscreen.bounds.width === 1500 && offscreen.bounds.height === 900, json(offscreen.bounds))
const secondarySaved = normalizeWindowState({ bounds: { x: 2100, y: 100, width: 1200, height: 800 } }, [primary, secondary])
check('副屏上的位置原样保留', secondarySaved.bounds.x === 2100 && secondarySaved.bounds.y === 100, json(secondarySaved.bounds))
const halfOff = normalizeWindowState({ bounds: { x: 1900, y: 1000, width: 1000, height: 700 } }, [primary])
check('只剩极小重叠也算失效（回主屏居中）', halfOff.bounds.x === Math.round((1920 - 1000) / 2), json(halfOff.bounds))
const noX = normalizeWindowState({ bounds: { width: 1300, height: 820 } }, [primary])
check('缺位置时保留尺寸并居中', noX.bounds.width === 1300 && noX.bounds.x === Math.round((1920 - 1300) / 2), json(noX.bounds))

console.log('[5] 空工作区表不炸（screen 未就绪兜底）')
const noAreas = normalizeWindowState({ bounds: { x: 50, y: 50, width: 1200, height: 800 } }, [])
check('空表仍给出可用 bounds', Number.isFinite(noAreas.bounds.x) && Number.isFinite(noAreas.bounds.y) && noAreas.bounds.width === 1200, json(noAreas))
check('空表读文件同样安全', loadWindowState(tempDir(), []).bounds.width === WINDOW_DEFAULT_WIDTH)

console.log('[6] 落盘失败静默（不可写目标不抛异常）')
const readOnlyParent = tempDir()
// 两种平台都构造「父级不可用」：win32 用文件占位当父目录（mkdir 必 ENOENT/ENOTDIR），
// POSIX 用只读目录（mkdir 必 EACCES）——窗口几何写失败只该返回 false，不能向上抛。
const blockedBase = path.join(readOnlyParent, 'blocked')
let saveResult
let threw = false
try {
  if (process.platform === 'win32') {
    fs.writeFileSync(blockedBase, 'x', 'utf8')
  } else {
    fs.mkdirSync(blockedBase)
    fs.chmodSync(blockedBase, 0o500)
  }
  saveResult = saveWindowState(blockedBase, saved)
} catch {
  threw = true
} finally {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(blockedBase, 0o700) } catch { /* ignore */ }
  }
}
check('写失败不抛异常且返回 false', !threw && saveResult === false, `threw=${threw} result=${saveResult}`)

for (const dir of tempDirs) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结论 */ }
}

if (failed) {
  console.error(`\nWINDOW STATE SMOKE FAILED (${failed})`)
  process.exit(1)
}
console.log('\nWINDOW STATE SMOKE PASSED')
