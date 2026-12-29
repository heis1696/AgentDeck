import type { Box, Selection, SelectionDetails } from './selection'

export type PickResult = { selection: Selection; lightFields: number[] } | { error: 'cancelled' | 'changed' | 'private' | 'empty' }

export interface PickWorld {
  __agentDeckWebPick?: { id: string; stop(): void; check(): boolean }
}

// Electron executes this function's source in a dedicated world. The shared DOM
// supplies geometry and data only. Interaction must originate on our own surface.
export function pickInWorld(
  id: string, describe: (target: Element, box: Box) => SelectionDetails, privateFields: string[]
): Promise<PickResult> {
  const world = globalThis as PickWorld
  world.__agentDeckWebPick?.stop()
  return new Promise((resolve) => {
    const signal = new AbortController()
    const host = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'closed' })
    const surface = document.createElement('div')
    const outline = document.createElement('div')
    const label = document.createElement('div')
    let start: { x: number; y: number; pointer: number } | undefined
    let point: { x: number; y: number } | undefined
    let picking = true
    let prepared = false
    let stopGuard: (() => void) | undefined
    let checkGuard = () => false
    let timer = window.setTimeout(() => end('cancelled'), 90_000)
    const operation = { id, stop: () => end('cancelled'), check: () => checkGuard() }
    world.__agentDeckWebPick = operation

    const css = (node: HTMLElement, properties: Record<string, string>) => {
      for (const [name, value] of Object.entries(properties)) node.style.setProperty(name, value, 'important')
    }
    css(host, {
      all: 'initial', display: 'block', position: 'fixed', inset: '0', margin: '0', padding: '0',
      width: 'auto', height: 'auto', 'max-width': 'none', 'max-height': 'none', border: 'none',
      background: 'transparent', overflow: 'hidden', 'z-index': '2147483647', 'pointer-events': 'auto'
    })
    host.setAttribute('popover', 'manual')
    css(surface, { position: 'absolute', inset: '0', cursor: 'crosshair', 'touch-action': 'none', outline: 'none' })
    css(outline, { position: 'absolute', display: 'none', border: '2px solid #128474', background: '#52d7c326', 'pointer-events': 'none' })
    css(label, {
      position: 'absolute', padding: '2px 6px', border: '0', color: '#fff', background: '#11675c',
      'border-radius': '4px', font: '11px system-ui,sans-serif', 'white-space': 'nowrap', 'pointer-events': 'none'
    })
    surface.tabIndex = -1
    outline.append(label)
    surface.append(outline)
    shadow.append(surface)

    function end(error: Extract<PickResult, { error: string }>['error']) {
      picking = false
      signal.abort()
      host.remove()
      stopGuard?.()
      window.clearTimeout(timer)
      if (world.__agentDeckWebPick === operation) delete world.__agentDeckWebPick
      resolve({ error })
    }

    const viewport = (): Selection['viewport'] => {
      const visual = window.visualViewport
      return {
        x: visual?.offsetLeft ?? 0, y: visual?.offsetTop ?? 0,
        width: visual?.width ?? window.innerWidth, height: visual?.height ?? window.innerHeight,
        scale: visual?.scale ?? 1, dpr: window.devicePixelRatio
      }
    }
    const intersect = (a: Box, b: Box): Box => ({
      left: Math.max(a.left, b.left), top: Math.max(a.top, b.top),
      right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom)
    })
    const viewportBox = (v = viewport()): Box => ({ left: v.x, top: v.y, right: v.x + v.width, bottom: v.y + v.height })
    const bounds = (a: { x: number; y: number }, b: { x: number; y: number }): Box => ({
      left: Math.min(a.x, b.x), right: Math.max(a.x, b.x), top: Math.min(a.y, b.y), bottom: Math.max(a.y, b.y)
    })
    const hasArea = (box: Box) => box.right > box.left && box.bottom > box.top
    const moved = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y) >= 5
    const clipElement = (node: Element): Box => {
      let rect = intersect(node.getBoundingClientRect(), viewportBox())
      let parent = node.parentElement
      for (let depth = 0; parent && parent !== document.documentElement && depth < 64; depth++, parent = parent.parentElement) {
        const { overflowX, overflowY } = getComputedStyle(parent)
        if (overflowX === 'visible' && overflowY === 'visible') continue
        const clip = parent.getBoundingClientRect()
        if (overflowX !== 'visible') rect = { ...rect, left: Math.max(clip.left, rect.left), right: Math.min(clip.right, rect.right) }
        if (overflowY !== 'visible') rect = { ...rect, top: Math.max(clip.top, rect.top), bottom: Math.min(clip.bottom, rect.bottom) }
      }
      return rect
    }
    const elementAt = (x: number, y: number) => {
      host.style.setProperty('pointer-events', 'none', 'important')
      try {
        const target = document.elementFromPoint(x, y)
        return target === host ? null : target
      } finally {
        host.style.setProperty('pointer-events', 'auto', 'important')
      }
    }

    const draw = () => {
      if (!picking || !point) return
      const target = elementAt(point.x, point.y)
      const region = start && moved(start, point)
      const box = region ? intersect(bounds(start!, point), viewportBox()) : target ? clipElement(target) : null
      if (!box || !hasArea(box)) { outline.style.setProperty('display', 'none', 'important'); return }
      css(outline, {
        display: 'block', left: `${box.left}px`, top: `${box.top}px`,
        width: `${box.right - box.left}px`, height: `${box.bottom - box.top}px`, 'box-sizing': 'border-box'
      })
      css(label, { left: '-2px', top: box.top < 21 ? '0' : '-22px' })
      label.textContent = `${region ? '框选' : target?.localName.slice(0, 24)} · ${Math.round(box.right - box.left)} × ${Math.round(box.bottom - box.top)}`
    }
    const contains = (outer: Box, inner: Box) => outer.left <= inner.left && outer.top <= inner.top
      && outer.right >= inner.right && outer.bottom >= inner.bottom

    const privacyCheck = (box: Box): number[] | null => {
      // Opaque frames and shadow hosts are also excluded. Pad for subpixel
      // rounding and the focus outlines of adjacent form controls.
      const padded = { left: box.left - 4, top: box.top - 4, right: box.right + 4, bottom: box.bottom + 4 }
      const risky = /^(?:iframe|frame|embed|object|input|textarea|select|option)$/i
      const secret = /password|passwd|passcode|secret|credential|token|(?:api|access|private)[_-]?key|authorization|cookie|session[_-]?id|card[_-]?(?:number|code)|cv[vc]|otp|ssn/i
      const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT)
      let count = 0
      const lightFields = privateFields.map(() => 0)
      for (let node = walker.nextNode() as Element | null; node; node = walker.nextNode() as Element | null) {
        if (++count > 8000) return null
        if (node === host) continue
        privateFields.forEach((selector, index) => { if (node!.matches(selector)) lightFields[index]++ })
        const sensitive = risky.test(node.localName) || node.shadowRoot || node.localName.includes('-')
          || node.matches('[contenteditable]:not([contenteditable="false"]),[data-private],[data-sensitive]')
          || ['id', 'class', 'name', 'autocomplete'].some(name => secret.test((node.getAttribute(name) ?? '').slice(0, 512)))
        if (!sensitive) continue
        const style = getComputedStyle(node)
        const rendered = style.visibility === 'visible' && style.display !== 'none'
        if (rendered && (style.display === 'contents' || hasArea(intersect(node.getBoundingClientRect(), padded)))) return null
      }
      return lightFields
    }

    const prepare = async (target: Element, box: Box, kind: Selection['kind'], initial: Selection['viewport'], originalGeometry: string) => {
      const scrollX = window.scrollX
      const scrollY = window.scrollY
      if (JSON.stringify(target.getBoundingClientRect().toJSON()) !== originalGeometry
        || JSON.stringify(viewport()) !== JSON.stringify(initial)) { end('changed'); return }
      const lightFields = privacyCheck(box)
      if (lightFields === null) { end('private'); return }
      const selection = { ...describe(target, box), box, viewport: initial, kind }
      let changed = false
      const markChanged = () => { changed = true }
      host.remove()
      signal.abort()
      const guard = new AbortController()
      const observer = new MutationObserver(markChanged)
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
      stopGuard = () => { observer.disconnect(); guard.abort() }
      addEventListener('scroll', markChanged, { capture: true, signal: guard.signal })
      addEventListener('resize', markChanged, { signal: guard.signal })
      window.visualViewport?.addEventListener('scroll', markChanged, { signal: guard.signal })
      window.visualViewport?.addEventListener('resize', markChanged, { signal: guard.signal })
      window.clearTimeout(timer)
      timer = window.setTimeout(() => end('changed'), 8_000)
      checkGuard = () => {
        if (observer.takeRecords().length) changed = true
        return prepared && !changed && target.isConnected
          && window.scrollX === scrollX && window.scrollY === scrollY && JSON.stringify(viewport()) === JSON.stringify(initial)
          && JSON.stringify(target.getBoundingClientRect().toJSON()) === originalGeometry
          && JSON.stringify(privacyCheck(box)) === JSON.stringify(lightFields)
      }
      await new Promise<void>(resolveFrames => {
        let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => resolveFrames()) })
        guard.signal.addEventListener('abort', () => { cancelAnimationFrame(frame); resolveFrames() }, { once: true })
      })
      if (world.__agentDeckWebPick !== operation) return
      prepared = true
      if (!checkGuard()) { end('changed'); return }
      resolve({ selection, lightFields })
    }

    const choose = (from: { x: number; y: number }, to: { x: number; y: number }) => {
      const region = moved(from, to)
      const box = region ? intersect(bounds(from, to), viewportBox()) : null
      let target = elementAt(box ? (box.left + box.right) / 2 : to.x, box ? (box.top + box.bottom) / 2 : to.y)
      if (!target) { end('empty'); return }
      if (box) {
        for (let depth = 0; target.parentElement && depth < 64 && !contains(target.getBoundingClientRect(), box); depth++) {
          target = target.parentElement
        }
      }
      const finalBox = box ?? clipElement(target)
      if (!hasArea(finalBox)) { end('empty'); return }
      const initial = viewport()
      const originalGeometry = JSON.stringify(target.getBoundingClientRect().toJSON())
      picking = false
      // Keep the surface in place until the browser has dispatched the trailing click.
      setTimeout(() => {
        if (world.__agentDeckWebPick !== operation) return
        if (!host.isConnected || !target.isConnected) { end('changed'); return }
        void prepare(target, finalBox, region ? 'region' : 'element', initial, originalGeometry).catch(() => end('changed'))
      }, 0)
    }

    const listen = <K extends keyof HTMLElementEventMap>(name: K, handler: (event: HTMLElementEventMap[K]) => void) => {
      surface.addEventListener(name, event => {
        if (!event.isTrusted || event.composedPath()[0] !== surface) return
        event.preventDefault()
        event.stopImmediatePropagation()
        if (picking) handler(event)
      }, { signal: signal.signal })
    }
    listen('pointermove', event => { point = { x: event.clientX, y: event.clientY }; draw() })
    listen('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0) return
      start = { x: event.clientX, y: event.clientY, pointer: event.pointerId }
      surface.setPointerCapture(event.pointerId)
    })
    listen('pointerup', event => {
      if (!start || event.button !== 0 || start.pointer !== event.pointerId) return
      choose(start, { x: event.clientX, y: event.clientY })
    })
    listen('pointercancel', () => { start = undefined; draw() })
    listen('lostpointercapture', () => { start = undefined; draw() })
    listen('click', () => {})
    listen('contextmenu', () => {})
    listen('keydown', event => {
      const v = viewport()
      const next = point ?? { x: v.x + v.width / 2, y: v.y + v.height / 2 }
      if (event.key === 'Enter') { choose(next, next); return }
      const step = event.shiftKey ? 40 : 10
      if (event.key === 'ArrowLeft') next.x -= step
      if (event.key === 'ArrowRight') next.x += step
      if (event.key === 'ArrowUp') next.y -= step
      if (event.key === 'ArrowDown') next.y += step
      point = { x: Math.max(v.x, Math.min(v.x + v.width - 1, next.x)), y: Math.max(v.y, Math.min(v.y + v.height - 1, next.y)) }
      draw()
    })
    addEventListener('scroll', draw, { capture: true, signal: signal.signal })
    try {
      document.documentElement.append(host)
      host.showPopover()
      surface.focus({ preventScroll: true })
      draw()
    } catch { end('changed') }
  })
}
