// 开机动画渲染：逐帧绘制 scripts/splash/scene.html，压成 src/renderer/public/splash.mp4。
// 用法：node scripts/render-splash.mjs                      正式输出（2560×1600 / 60fps，需要 ffmpeg、Edge 与独立显卡）
//       node scripts/render-splash.mjs --stills 0.5,1.2,2.2  只出这几个时刻的 PNG 到 out/splash-stills，供调画面
//       node scripts/render-splash.mjs --preview             开窗口低采样实时预览，关窗即退出
//       --spp 96                                             每帧每像素采样数，越高越干净越慢
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback }
const stills = arg('stills', '')
const preview = process.argv.includes('--preview')
const fps = Number(arg('fps', '60'))
const spp = Number(arg('spp', stills ? '64' : '320'))
const out = path.resolve(root, arg('out', 'src/renderer/public/splash.mp4'))

// playwright-core 装在主工作区的 out/ 下（不入库）；隔离工作树里回退到主仓库那份
const mainRoot = path.dirname(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim())
const entry = [root, mainRoot].map((dir) => path.join(dir, 'out/visual-tools/node_modules/playwright-core/index.mjs')).find((file) => fs.existsSync(file))
if (!entry) throw new Error('缺少 out/visual-tools/node_modules/playwright-core，无法渲染')
const { chromium } = await import(pathToFileURL(entry).href)

const browser = await chromium.launch({
  channel: 'msedge', headless: !preview,
  // 路径追踪着色器在 ANGLE 的 D3D11 后端编译失败，走 Vulkan
  args: ['--use-angle=vulkan', '--enable-features=Vulkan', '--ignore-gpu-blocklist']
})
try {
  const page = await browser.newPage()
  page.on('pageerror', (error) => { console.error(`页面报错：${error.message}`); process.exitCode = 1 })
  await page.goto(`${pathToFileURL(path.join(root, 'scripts/splash/scene.html')).href}${preview ? '' : `?render&scale=${arg('scale', stills ? '1' : '2')}`}`)
  const frame = async (t) => Buffer.from(await page.evaluate(({ at, spp }) => window.splash.frame(at, spp), { at: t, spp }), 'base64')

  if (preview) {
    await page.waitForEvent('close', { timeout: 0 })
  } else if (stills) {
    const dir = path.join(root, 'out/splash-stills')
    fs.mkdirSync(dir, { recursive: true })
    for (const t of stills.split(',')) fs.writeFileSync(path.join(dir, `${Number(t).toFixed(2)}.png`), await frame(Number(t)))
    console.log(`已输出静帧到 ${path.relative(root, dir)}`)
  } else {
    const { total, intro } = await page.evaluate(() => ({ total: window.splash.TOTAL, intro: window.splash.INTRO }))
    const count = Math.round(total * fps)
    const ffmpeg = spawn('ffmpeg', [
      '-v', 'error', '-y', '-f', 'image2pipe', '-c:v', 'png', '-framerate', String(fps), '-i', '-',
      '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p',
      '-c:v', 'libx264', '-preset', 'veryslow', '-tune', 'animation', '-crf', '15', '-refs', '4', '-g', '60',
      '-force_key_frames', String(intro), // 循环回跳点落在关键帧上，seek 不必从前一个 GOP 解码
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
      '-movflags', '+faststart', '-an', out
    ], { stdio: ['pipe', 'inherit', 'inherit'] })
    const closed = once(ffmpeg, 'close')
    for (let i = 0; i < count; i++) {
      if (!ffmpeg.stdin.write(await frame(i / fps))) await once(ffmpeg.stdin, 'drain')
    }
    ffmpeg.stdin.end()
    const [code] = await closed
    if (code !== 0) throw new Error(`ffmpeg 退出码 ${code}`)
    console.log(`已输出 ${path.relative(root, out)}：${count} 帧，${(fs.statSync(out).size / 1024).toFixed(0)} KB`)
  }
} finally {
  await browser.close()
}
