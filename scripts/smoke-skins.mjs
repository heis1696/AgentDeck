// 界面主题令牌校验：清单一致、深浅两版种子完整、文字对比度达标、标题栏配色与令牌同值。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const read = (file) => fs.readFileSync(path.join(root, 'src/renderer/src', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const outfile = path.join(root, 'out/smoke-skins/types.mjs')
await build({ entryPoints: [path.join(root, 'src/shared/types.ts')], bundle: true, format: 'esm', platform: 'node', outfile, logLevel: 'error' })
const { SKINS, SKIN_CHROME, DEFAULT_SETTINGS } = await import(pathToFileURL(outfile).href)

let failed = 0, passed = 0
const ok = (cond, label) => { if (cond) passed++; else { failed++; console.error('FAIL: ' + label) } }

const blocks = []
for (const match of (read('tokens.css') + read('skins.css')).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  const vars = Object.fromEntries([...match[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]))
  blocks.push({ selectors: match[1].split(',').map((s) => s.trim()), vars })
}
const own = (selector) => Object.assign({}, ...blocks.filter((b) => b.selectors.includes(selector)).map((b) => b.vars))
const base = { dark: own(':root'), light: own('html.light') }

const SEEDS = ['--app-shell', '--bg', '--bg-raised', '--bg-hover', '--bg-inset', '--bg-selected', '--bg-overlay', '--edge', '--text', '--text-dim', '--text-faint', '--accent', '--accent-ink', '--accent-hover', '--accent-active', '--accent-2', '--cta-bg', '--cta-hover', '--cta-active', '--cta-ink', '--canvas-image', '--canvas-size']

const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05) }
const hexes = (value) => value.match(/#[0-9a-f]{6}\b/gi) ?? []

ok(SKINS[0] === DEFAULT_SETTINGS.skin, '默认主题排在清单首位')
for (const skin of SKINS) {
  for (const mode of ['dark', 'light']) {
    const tag = `${skin}/${mode}`
    const seeds = skin === DEFAULT_SETTINGS.skin ? base[mode] : own(mode === 'dark' ? `[data-skin='${skin}']` : `html.light[data-skin='${skin}']`)
    for (const key of SEEDS) ok(seeds[key] !== undefined, `${tag}: 缺少种子 ${key}`)
    const vars = { ...base.dark, ...(mode === 'light' ? base.light : {}), ...seeds }
    const need = (fg, bg, min) => {
      for (const surface of hexes(vars[bg])) {
        const ratio = contrast(vars[fg], surface)
        ok(ratio >= min, `${tag}: ${fg} 在 ${bg} 上对比度 ${ratio.toFixed(2)} < ${min}`)
      }
    }
    for (const bg of ['--app-shell', '--bg', '--bg-raised', '--bg-inset']) {
      need('--text', bg, 7); need('--text-dim', bg, 4.5); need('--text-faint', bg, 4.5); need('--accent', bg, 4.5)
      for (const status of ['running', 'queued', 'done', 'failed']) need(`--status-${status}`, bg, 3)
    }
    need('--accent-ink', '--accent', 4.5)
    need('--cta-ink', '--cta-bg', 4.5); need('--cta-ink', '--cta-hover', 4.5)
    ok(SKIN_CHROME[skin]?.[mode]?.backgroundColor === vars['--app-shell'], `${tag}: 标题栏底色与 --app-shell 不一致`)
    ok(SKIN_CHROME[skin]?.[mode]?.symbolColor === vars['--text-dim'], `${tag}: 标题栏图标色与 --text-dim 不一致`)
  }
}
console.log(`主题校验：${SKINS.length} 套 × 深浅，通过 ${passed}，失败 ${failed}`)
if (failed) process.exit(1)
