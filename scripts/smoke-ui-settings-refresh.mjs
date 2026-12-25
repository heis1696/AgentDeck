#!/usr/bin/env node
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
const outfile = path.join(root, 'out/smoke-ui-settings-refresh.cjs')
await build({ stdin: { contents: "import './scripts/fixtures/ui-visual-bridge'; export { act, createElement, useState } from 'react'; export { createRoot } from 'react-dom/client'; export { SettingsView } from './src/renderer/src/components/SettingsView'", resolveDir: root, loader: 'tsx' }, outfile, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'], logLevel: 'silent' })
const { act, createElement: h, useState, createRoot, SettingsView } = await import(pathToFileURL(outfile).href)
function App() { const [section, setSection] = useState('general'); return h(SettingsView, { section, onSection: setSection }) }
const host = document.getElementById('app')
const app = createRoot(host)
await act(async () => { app.render(h(App)) })
const input = host.querySelector('input[aria-label="搜索设置"]')
async function fill(value) { await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new window.Event('input', { bubbles: true })) }) }
async function key(key) { await act(async () => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })) }) }
await fill('权限')
assert(host.querySelectorAll('[role=option]').length >= 2)
await key('ArrowDown')
assert.equal(host.querySelector('[role=option][aria-selected=true]').textContent.includes('看门狗'), true)
await key('Enter')
assert.equal(host.querySelector('[aria-current=page]').textContent.includes('调优'), true)
assert.equal(input.value, '')
await fill('不存在的设置xyz')
assert.match(host.querySelector('[role=status]').textContent, /没有匹配/)
await act(async () => { host.querySelector('[aria-label="清空搜索"]').click() })
assert.equal(input.value, '')
await fill('zcode')
await key('Enter')
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
assert.match(host.querySelector('[aria-current=page]').textContent, /运行时/)
const pathInput = host.querySelector('[data-settings-section="runtime"] input[placeholder]')
assert(pathInput, 'runtime path input is available')
await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(pathInput, 'unsaved-path'); pathInput.dispatchEvent(new window.Event('input', { bubbles: true })) })
await act(async () => { [...host.querySelectorAll('.settings-nav-item')].find((button) => button.textContent.includes('常规')).click() })
await act(async () => { [...host.querySelectorAll('.settings-nav-item')].find((button) => button.textContent.includes('运行时')).click() })
assert.equal(host.querySelector('[data-settings-section="runtime"] input[placeholder]').value, 'unsaved-path')
await act(async () => { app.unmount() })
console.log('settings refresh interactions passed')
