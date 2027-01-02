import type { WebContents } from 'electron'
import type {
  BrowserAgentElementBox,
  BrowserAgentScrollDirection,
  BrowserAgentSnapshotElement
} from '../../../shared/browser/agent'

interface Target { ref?: string; selector?: string }
interface SnapshotOptions { maxElements: number; interactiveOnly?: boolean }
interface Snapshot {
  viewport: { width: number; height: number }
  scroll: { x: number; y: number }
  elementCount: number
  truncated: boolean
  elements: BrowserAgentSnapshotElement[]
}
interface ResolvedTarget {
  x: number
  y: number
  box: BrowserAgentElementBox
  tag: string
  isEditable: boolean
  isPassword: boolean
  disabled: boolean
}
interface TextOptions { selector?: string; offset: number; limit: number }
interface PageText {
  text: string; totalChars: number; offset: number; limit: number; hasMore: boolean; nextOffset: number | null
}
interface OptionOptions { value?: string; label?: string; index?: number }
interface SelectedOption { value: string; label: string; index: number }
interface ScrollOptions extends Target { direction?: BrowserAgentScrollDirection; deltaX?: number; deltaY?: number }
interface ScrollPosition { x: number; y: number; width: number; height: number; scrollWidth: number; scrollHeight: number }
interface WaitOptions { selector?: string; text?: string }

type ProbeRequest =
  | { action: 'snapshot'; opts: SnapshotOptions; nextRef: number }
  | { action: 'resolve'; target: Target; focus?: boolean }
  | { action: 'focus'; target: Target; editableOnly?: boolean }
  | { action: 'prepareEditable' | 'clearEditable'; target: Target }
  | { action: 'text'; opts: TextOptions }
  | { action: 'selectOption'; target: Target; opts: OptionOptions }
  | { action: 'scroll'; opts: ScrollOptions }
  | { action: 'setPageScroll'; position: { x: number; y: number } }
  | { action: 'wait'; opts: WaitOptions }

interface RefStore {
  byRef: Map<string, WeakRef<Element>>
  byElement: WeakMap<Element, string>
  next: number
}

const ISOLATED_WORLD = 1488
const snapshots = new WeakMap<WebContents, { nextRef: number; queue: Promise<void> }>()

// Serialized into the isolated world. Keep browser-side dependencies inside this function.
async function domProbe(request: ProbeRequest) {
  const world = globalThis as typeof globalThis & { __agentDeckBrowserRefs?: RefStore }
  const view = () => ({ width: window.innerWidth, height: window.innerHeight })
  const visible = (element: Element) => element.isConnected
    && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    && Array.from(element.getClientRects()).some(({ width, height }) => width > 0 && height > 0)
  const password = (element: Element) => (element instanceof HTMLInputElement && element.type === 'password')
    || /password/i.test(element.getAttribute('autocomplete') ?? '')
  const disabled = (element: Element) => element.matches(':disabled') || !!element.closest('[aria-disabled="true"]')
  const editable = (element: Element): boolean => {
    if (disabled(element)) return false
    if (element instanceof HTMLInputElement) {
      return !element.readOnly && ['text', 'search', 'tel', 'url', 'email', 'password', 'number'].includes(element.type)
    }
    if (element instanceof HTMLTextAreaElement) return !element.readOnly
    return element instanceof HTMLElement && element.isContentEditable
  }
  const active = (element: Element) => document.activeElement === element
    || (element instanceof HTMLElement && element.isContentEditable
      && !!document.activeElement?.contains(element) && (document.activeElement as HTMLElement).isContentEditable)
  const query = (selector: string) => {
    try { return document.querySelectorAll(selector) } catch { throw new Error('CSS 选择器无效') }
  }
  const find = ({ ref, selector }: Target): Element => {
    if (ref !== undefined) {
      const element = world.__agentDeckBrowserRefs?.byRef.get(ref)?.deref()
      if (!element?.isConnected) throw new Error('元素引用已失效，请重新执行 snapshot')
      return element
    }
    if (!selector) throw new Error('请提供元素 ref 或 CSS selector')
    const element = query(selector)[0]
    if (!element) throw new Error('未找到匹配的元素')
    return element
  }
  const boxOf = (element: Element): BrowserAgentElementBox => {
    const { x, y, width, height } = element.getBoundingClientRect()
    return { x, y, width, height }
  }
  const frame = () => new Promise<void>((resolve) => {
    const id = requestAnimationFrame(() => {
      clearTimeout(timer)
      resolve()
    })
    // A fully hidden host can suspend compositor frames.
    const timer = setTimeout(() => {
      cancelAnimationFrame(id)
      resolve()
    }, 100)
  })
  const resolve = async (target: Target): Promise<{ element: Element; result: ResolvedTarget }> => {
    const element = find(target)
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    await frame()
    if (!element.isConnected) throw new Error('元素已从页面移除，请重新执行 snapshot')
    if (!visible(element)) throw new Error('目标元素不可见')
    const box = boxOf(element)
    const left = Math.max(0, box.x)
    const right = Math.min(window.innerWidth, box.x + box.width)
    const top = Math.max(0, box.y)
    const bottom = Math.min(window.innerHeight, box.y + box.height)
    if (right <= left || bottom <= top) throw new Error('目标元素不在可操作的视口内')
    return { element, result: {
      x: (left + right) / 2, y: (top + bottom) / 2, box, tag: element.localName,
      isEditable: editable(element), isPassword: password(element), disabled: disabled(element)
    } }
  }
  const innerText = (element: Element) => element instanceof HTMLElement ? element.innerText : element.textContent ?? ''
  const sensitiveNonInput = ':not(input)[autocomplete*=password i]'
  const inPasswordArea = (element: Element) => password(element) || Boolean(element.closest(sensitiveNonInput))
  const safeText = (element: Element) => {
    if (inPasswordArea(element)) return '[REDACTED]'
    if (!element.querySelector(sensitiveNonInput)) return innerText(element)
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    const parts: string[] = []
    const redacted = new Set<Element>()
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement
      if (!parent || parent.closest('script, style, noscript, template') || !visible(parent)) continue
      const secret = parent.closest(sensitiveNonInput)
      if (secret) {
        if (!redacted.has(secret)) {
          redacted.add(secret)
          parts.push('[REDACTED]')
        }
        continue
      }
      const chunk = node.nodeValue ?? ''
      if (chunk) parts.push(chunk)
    }
    return parts.join('')
  }
  const compact = (text: string) => text.trim().replace(/\s+/g, ' ').slice(0, 300)
  const roleOf = (element: Element): string => {
    const explicit = element.getAttribute('role')?.trim().split(/\s+/)[0]
    if (explicit) return explicit
    if (element instanceof HTMLInputElement) {
      const roles: Record<string, string> = {
        button: 'button', submit: 'button', reset: 'button', image: 'button', file: 'button',
        checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox'
      }
      return roles[element.type] ?? 'textbox'
    }
    if (element instanceof HTMLSelectElement) return element.multiple || element.size > 1 ? 'listbox' : 'combobox'
    if (element instanceof HTMLTextAreaElement || (element instanceof HTMLElement && element.isContentEditable)) return 'textbox'
    const tag = element.localName
    if (/^h[1-6]$/.test(tag)) return 'heading'
    if ((tag === 'a' || tag === 'area') && element.hasAttribute('href')) return 'link'
    const roles: Record<string, string> = {
      button: 'button', img: 'img', option: 'option', summary: 'button', ul: 'list', ol: 'list', li: 'listitem',
      nav: 'navigation', main: 'main', article: 'article', table: 'table', tr: 'row', td: 'cell'
    }
    return Object.hasOwn(roles, tag) ? roles[tag] : 'generic'
  }
  const interactiveRoles = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox', 'radio',
    'slider', 'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem'
  ])
  const nameOf = (element: Element) => {
    const ids = element.getAttribute('aria-labelledby')?.trim().split(/\s+/) ?? []
    const labelled = ids.map((id) => { const node = document.getElementById(id); return node ? safeText(node) : '' }).join(' ')
    const labels = 'labels' in element ? (element as HTMLInputElement).labels : null
    const label = labels && Array.from(labels).map(safeText).join(' ')
    const buttonValue = element instanceof HTMLInputElement && ['button', 'reset', 'submit'].includes(element.type)
      && !password(element) ? element.value : ''
    return compact(labelled.trim() || element.getAttribute('aria-label') || label || element.getAttribute('alt')
      || buttonValue || (inPasswordArea(element) ? '' : safeText(element)) || element.getAttribute('title') || element.getAttribute('placeholder') || '')
  }
  const selectorOf = (element: Element): string => {
    const steps: string[] = []
    for (let node: Element | null = element; node; node = node.parentElement) {
      if (node.id) {
        const id = `#${CSS.escape(node.id)}`
        const matches = query(id)
        if (matches.length === 1 && matches[0] === node) {
          steps.unshift(id)
          break
        }
      }
      let index = 1
      for (let previous = node.previousElementSibling; previous; previous = previous.previousElementSibling) index++
      steps.unshift(`${CSS.escape(node.localName)}:nth-child(${index})`)
    }
    return steps.join(' > ')
  }

  try {
    switch (request.action) {
      case 'snapshot': {
        const refs = world.__agentDeckBrowserRefs ??= { byRef: new Map(), byElement: new WeakMap(), next: request.nextRef }
        refs.next = Math.max(refs.next, request.nextRef)
        for (const [ref, element] of refs.byRef) {
          if (!element.deref()?.isConnected) refs.byRef.delete(ref)
        }
        const { maxElements, interactiveOnly } = request.opts
        const elements: BrowserAgentSnapshotElement[] = []
        let elementCount = 0
        const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_ELEMENT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const element = node as Element
          if (!visible(element)) continue
          const tag = element.localName
          const role = roleOf(element)
          if (interactiveOnly && !interactiveRoles.has(role) && !element.matches('[tabindex], [onclick], audio[controls], video[controls]')) continue
          if (++elementCount > maxElements) continue
          let ref = refs.byElement.get(element)
          if (!ref) {
            ref = `e${refs.next++}`
            refs.byElement.set(element, ref)
          }
          refs.byRef.set(ref, new WeakRef(element))
          const record: BrowserAgentSnapshotElement = {
            ref, role, tag, name: nameOf(element), selector: selectorOf(element), box: boxOf(element)
          }
          if (inPasswordArea(element)) record.value = '[REDACTED]'
          else if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
            || element instanceof HTMLSelectElement) record.value = element.value.slice(0, 1000)
          else if (element instanceof HTMLElement && element.isContentEditable) record.value = safeText(element).slice(0, 1000)
          if (element instanceof HTMLInputElement && ['checkbox', 'radio'].includes(element.type)) record.checked = element.checked
          if (element instanceof HTMLOptionElement) record.selected = element.selected
          if (disabled(element)) record.disabled = true
          if (element instanceof HTMLAnchorElement && element.hasAttribute('href')) record.href = element.href
          if (element instanceof HTMLInputElement) record.type = element.type
          if (element.hasAttribute('placeholder')) record.placeholder = element.getAttribute('placeholder')!
          elements.push(record)
        }
        const snapshot: Snapshot = {
          viewport: view(), scroll: { x: window.scrollX, y: window.scrollY },
          elementCount, truncated: elementCount > maxElements, elements
        }
        return { ok: true, value: { snapshot, nextRef: refs.next } }
      }
      case 'resolve':
      case 'prepareEditable': {
        const { element, result } = await resolve(request.target)
        if (request.action === 'prepareEditable' && result.isEditable) {
          const field = element as HTMLElement
          field.focus({ preventScroll: true })
          if (!active(element)) throw new Error('无法聚焦目标元素')
        } else if (request.action === 'resolve' && request.focus && element instanceof HTMLElement) {
          element.focus({ preventScroll: true })
        }
        return { ok: true, value: result }
      }
      case 'focus': {
        const element = find(request.target)
        if (!visible(element)) throw new Error('目标元素不可见')
        if (request.editableOnly && !editable(element)) throw new Error('目标元素不可编辑')
        if (element instanceof HTMLElement) {
          element.focus({ preventScroll: true })
          if (request.editableOnly && !active(element)) throw new Error('无法聚焦目标元素')
        }
        return { ok: true }
      }
      case 'clearEditable': {
        const element = find(request.target)
        if (!editable(element) || !active(element)) throw new Error('目标元素已失去焦点，请重新定位')
        const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype
          : element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : undefined
        if (prototype && (element as HTMLInputElement).value !== '') {
          Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, '')
          element.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
          if (!active(element)) throw new Error('目标元素已失去焦点，请重新定位')
        }
        return { ok: true }
      }
      case 'text': {
        const { selector, offset, limit } = request.opts
        const element = selector === undefined ? document.body : find({ selector })
        const content = element && visible(element) ? safeText(element) : ''
        const text = content.slice(offset, offset + limit)
        const hasMore = offset + text.length < content.length
        const value: PageText = { text, totalChars: content.length, offset, limit, hasMore, nextOffset: hasMore ? offset + text.length : null }
        return { ok: true, value }
      }
      case 'selectOption': {
        const element = find(request.target)
        if (!(element instanceof HTMLSelectElement) || disabled(element) || !visible(element)) throw new Error('目标不是可用的下拉选择框')
        const { value, label, index } = request.opts
        const option = Array.from(element.options).find((entry) =>
          value !== undefined ? entry.value === value : label !== undefined ? entry.label === label : entry.index === index
        )
        if (!option || disabled(option)) throw new Error('未找到可选的下拉选项')
        const selected = { value: option.value, label: option.label, index: option.index }
        element.selectedIndex = option.index
        element.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
        element.dispatchEvent(new Event('change', { bubbles: true }))
        return { ok: true, value: selected }
      }
      case 'scroll': {
        const { ref, selector, direction = 'down' } = request.opts
        const element = ref !== undefined || selector !== undefined ? find({ ref, selector }) : undefined
        if (element && !visible(element)) throw new Error('滚动目标不可见')
        const target = element ?? window
        const root = element ?? document.scrollingElement ?? document.documentElement
        const width = element ? element.clientWidth : window.innerWidth
        const height = element ? element.clientHeight : window.innerHeight
        const dx = request.opts.deltaX ?? (direction === 'left' ? -width * 0.8 : direction === 'right' ? width * 0.8 : 0)
        const dy = request.opts.deltaY ?? (direction === 'up' ? -height * 0.8 : direction === 'down' ? height * 0.8 : 0)
        if ((direction === 'top' || direction === 'bottom') && request.opts.deltaY === undefined) {
          target.scrollTo({ left: root.scrollLeft + dx, top: direction === 'top' ? 0 : root.scrollHeight, behavior: 'instant' })
        } else {
          target.scrollBy({ left: dx, top: dy, behavior: 'instant' })
        }
        const value: ScrollPosition = {
          x: root.scrollLeft, y: root.scrollTop, width, height, scrollWidth: root.scrollWidth, scrollHeight: root.scrollHeight
        }
        return { ok: true, value }
      }
      case 'setPageScroll': {
        window.scrollTo({ left: request.position.x, top: request.position.y, behavior: 'instant' })
        await frame()
        return { ok: true }
      }
      case 'wait': {
        const { selector, text } = request.opts
        const candidates = selector === undefined ? [document.body] : query(selector)
        const value = Array.from(candidates).some((element) => element && visible(element)
          && (text === undefined || safeText(element).includes(text)))
        return { ok: true, value }
      }
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '网页 DOM 操作失败' }
  }
}

export interface DomProbeOptions { timeoutMs?: number; signal?: AbortSignal }

async function probe<T>(wc: WebContents, request: ProbeRequest, opts: DomProbeOptions = {}): Promise<T> {
  if (wc.isDestroyed()) throw new Error('Page closed')
  if (opts.signal?.aborted) throw opts.signal.reason ?? new Error('Browser operation cancelled')
  const code = `(${domProbe.toString()})(${JSON.stringify(request)})`
  let rejectStopped!: (error: Error) => void
  const stopped = new Promise<never>((_, reject) => { rejectStopped = reject })
  stopped.catch(() => {})
  const destroyed = () => rejectStopped(new Error('Page closed'))
  const crashed = () => rejectStopped(new Error('Browser access revoked or page crashed'))
  const abort = () => rejectStopped(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error('Browser operation cancelled'))
  wc.once('destroyed', destroyed)
  wc.once('render-process-gone', crashed)
  opts.signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => rejectStopped(new Error('Page DOM operation timed out')), opts.timeoutMs ?? 10_000)
  try {
    const exec = wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code }])
    exec.catch(() => {})
    const result: { ok: true; value: T } | { ok: false; error: string } = await Promise.race([exec, stopped])
    if (!result.ok) throw new Error(result.error)
    return result.value
  } finally {
    clearTimeout(timer)
    wc.removeListener('destroyed', destroyed)
    wc.removeListener('render-process-gone', crashed)
    opts.signal?.removeEventListener('abort', abort)
  }
}

export function takeDomSnapshot(wc: WebContents, opts: SnapshotOptions, probeOpts?: DomProbeOptions): Promise<Snapshot> {
  let state = snapshots.get(wc)
  if (!state) {
    state = { nextRef: 1, queue: Promise.resolve() }
    snapshots.set(wc, state)
  }
  const refs = state
  const work = refs.queue.then(async () => {
    const { snapshot, nextRef } = await probe<{ snapshot: Snapshot; nextRef: number }>(
      wc, { action: 'snapshot', opts, nextRef: refs.nextRef }, probeOpts
    )
    refs.nextRef = nextRef
    return snapshot
  })
  refs.queue = work.then(() => {}, () => {})
  return work
}

export function resolveElementTarget(wc: WebContents, target: Target, focus = false, probeOpts?: DomProbeOptions): Promise<ResolvedTarget> {
  return probe(wc, { action: 'resolve', target, ...(focus ? { focus: true } : {}) }, probeOpts)
}

export function extractPageText(wc: WebContents, opts: TextOptions, probeOpts?: DomProbeOptions): Promise<PageText> {
  return probe(wc, { action: 'text', opts }, probeOpts)
}

export function prepareEditableElement(wc: WebContents, target: Target, probeOpts?: DomProbeOptions): Promise<ResolvedTarget> {
  return probe(wc, { action: 'prepareEditable', target }, probeOpts)
}

export function focusElement(
  wc: WebContents,
  target: Target,
  opts?: { editableOnly?: boolean } & DomProbeOptions
): Promise<void> {
  const { editableOnly, ...probeOpts } = opts ?? {}
  return probe(wc, { action: 'focus', target, ...(editableOnly ? { editableOnly: true } : {}) }, probeOpts)
}

export function clearEditableValue(wc: WebContents, target: Target, probeOpts?: DomProbeOptions): Promise<void> {
  return probe(wc, { action: 'clearEditable', target }, probeOpts)
}

export function selectDropdownOption(wc: WebContents, target: Target, opts: OptionOptions, probeOpts?: DomProbeOptions): Promise<SelectedOption> {
  return probe(wc, { action: 'selectOption', target, opts }, probeOpts)
}

export function scrollPageOrElement(wc: WebContents, opts: ScrollOptions, probeOpts?: DomProbeOptions): Promise<ScrollPosition> {
  return probe(wc, { action: 'scroll', opts }, probeOpts)
}

export function setPageScroll(wc: WebContents, position: { x: number; y: number }, probeOpts?: DomProbeOptions): Promise<void> {
  return probe(wc, { action: 'setPageScroll', position }, probeOpts)
}

export function checkWaitCondition(wc: WebContents, opts: WaitOptions, probeOpts?: DomProbeOptions): Promise<boolean> {
  return probe(wc, { action: 'wait', opts }, probeOpts)
}
