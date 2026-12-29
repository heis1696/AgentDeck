export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

export interface SelectionDetails {
  selector: string
  html: string
  text: string
  styles: Record<string, string>
}

export interface Selection extends SelectionDetails {
  box: Box
  viewport: { x: number; y: number; width: number; height: number; scale: number; dpr: number }
  kind: 'element' | 'region'
}

// Serialized into the isolated world. All dependencies of this function are local.
export function selectionDetails(target: Element, box: Box): SelectionDetails {
  const properties = [
    'display', 'position', 'box-sizing', 'width', 'height', 'margin', 'padding',
    'border', 'border-radius', 'background-color', 'color', 'opacity', 'box-shadow',
    'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing',
    'text-align', 'text-decoration', 'white-space', 'overflow', 'gap',
    'flex-direction', 'align-items', 'justify-content', 'grid-template-columns'
  ]
  const omit = /^(?:script|style|noscript|template|head|base|meta|link|iframe|frame|embed|object|input|textarea|select|option|datalist)$/i
  const secret = /password|passwd|passcode|secret|token|credential|(?:api|access|private)[_-]?key|authorization|cookie|session[_-]?id|card[_-]?(?:number|code)|cv[vc]|otp|ssn/i
  const privateData = (element: Element) => element.matches('[data-private],[data-sensitive],[contenteditable]:not([contenteditable="false"])')
    || ['id', 'class', 'name', 'autocomplete'].some(name => secret.test((element.getAttribute(name) ?? '').slice(0, 512)))
  const visible = (element: Element) => {
    if (element.matches('[hidden],[aria-hidden="true"],[inert]') || privateData(element)) return false
    const style = getComputedStyle(element)
    return style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0'
      && style.contentVisibility !== 'hidden'
  }
  const intersects = (rect: Box) => rect.left < box.right && rect.right > box.left
    && rect.top < box.bottom && rect.bottom > box.top
  const safeToken = (value: string) => /^[a-z_][a-z0-9_-]{0,39}$/i.test(value) && !secret.test(value)
    && !/[a-z0-9]{20}/i.test(value)
  const tag = (element: Element) => /^[a-z][a-z0-9-]{0,39}$/.test(element.localName) ? element.localName : 'element'
  const classes = (element: Element) => (element.getAttribute('class') ?? '').slice(0, 256)
    .split(/\s+/, 12).filter(safeToken).slice(0, 2)
  const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/(?:[\w+.-]+:\/\/|\b(?:data|blob|javascript):|(?:^|[\s"'(])(?:\/\/|www\.))[^\s<>"']+/gi, ' [网址已隐藏]')
    .replace(/\S*[?&](?:\S*=\S+|\S*%[\da-f]{2}\S*)/gi, '[网址已隐藏]')
    .replace(new RegExp(`(?:${secret.source})[\\w-]*\\s*[:=]\\s*.*`, 'gi'), '[敏感信息已隐藏]')
    .replace(/\bBearer\s+\S+/gi, '[敏感信息已隐藏]').replace(/\s+/g, ' ')
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const styleProps: Record<string, string> = {}
  const computed = getComputedStyle(target)
  const trail: string[] = []
  let detailsAllowed = true
  let ancestor: Element | null = target
  for (let depth = 0; ancestor; depth++, ancestor = ancestor.parentElement) {
    if (depth === 64 || !visible(ancestor) || omit.test(tag(ancestor))) { detailsAllowed = false; break }
    if (depth < 5) {
      const id = ancestor.getAttribute('id') ?? ''
      const names = classes(ancestor)
      // Keep walking ancestors for the privacy check even after finding an ID.
      if (!trail[0]?.includes('#')) trail.unshift(safeToken(id) ? `${tag(ancestor)}#${id}`
        : [tag(ancestor), ...names].join('.'))
    }
  }
  if (!detailsAllowed) return { selector: tag(target), text: '', html: '', styles: {} }

  for (const property of properties) {
    const value = computed.getPropertyValue(property)
    if (value.length <= 180 && !/\\|url\s*\(|image-set\s*\(|(?:https?|data|blob|file):|\/\/|[\u0000-\u001f]/i.test(value)) {
      styleProps[property] = clean(value)
    }
  }

  let visited = 0
  let length = 0
  let rangeReads = 0
  const text: string[] = []
  const range = document.createRange()
  const visibleText = (node: Node, value: string) => {
    const limit = Math.min(value.length, 600)
    let { left, top, right, bottom } = box
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent)
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
      const clip = parent.getBoundingClientRect()
      if (style.overflowX !== 'visible') { left = Math.max(left, clip.left); right = Math.min(right, clip.right) }
      if (style.overflowY !== 'visible') { top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom) }
    }
    if (right <= left || bottom <= top) return ''
    range.setStart(node, 0)
    range.setEnd(node, limit)
    const rect = range.getBoundingClientRect()
    if (rect.left >= left && rect.right <= right && rect.top >= top && rect.bottom <= bottom) return value.slice(0, limit)
    if (rect.left >= right || rect.right <= left || rect.top >= bottom || rect.bottom <= top) return ''
    // A crop can cut off the URL scheme or credential label. Redact the run
    // before measuring individual glyphs when it contains either.
    const preview = value.slice(0, limit)
    if (clean(preview) !== preview.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ')) {
      return '[网页文字已隐藏]'
    }
    let part = ''
    for (let start = 0; start < limit && rangeReads < 1200;) {
      const end = Math.min(limit, start + ((value.codePointAt(start) ?? 0) > 0xffff ? 2 : 1))
      range.setStart(node, start)
      range.setEnd(node, end)
      const glyph = range.getBoundingClientRect()
      if (glyph.left < right && glyph.right > left && glyph.top < bottom && glyph.bottom > top) part += value.slice(start, end)
      else if (!part.endsWith(' ')) part += ' '
      rangeReads++
      start = end
    }
    return part
  }
  const serialize = (node: Node, depth: number): string => {
    if (++visited > 180 || length > 3500 || depth > 8) return ''
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? ''
      if (!value) return ''
      const part = clean(visibleText(node, value))
      if (!part.trim()) return ''
      text.push(part)
      const safe = escape(part)
      length += safe.length
      return safe
    }
    if (!(node instanceof Element) || omit.test(tag(node)) || !visible(node)) return ''
    if (node !== target && getComputedStyle(node).display !== 'contents' && !intersects(node.getBoundingClientRect())) return ''
    const name = tag(node)
    const id = node.getAttribute('id') ?? ''
    const names = classes(node)
    const opening = `<${name}${safeToken(id) ? ` id="${id}"` : ''}${names.length ? ` class="${names.join(' ')}"` : ''}>`
    const closing = `</${name}>`
    length += opening.length + closing.length
    let content = opening
    for (let child = node.firstChild; child && visited < 180 && length <= 3500; child = child.nextSibling) {
      content += serialize(child, depth + 1)
    }
    return content + closing
  }
  const html = serialize(target, 0)
  return { selector: trail.join(' > ').slice(0, 240), text: text.join(' ').trim().slice(0, 2000), html, styles: styleProps }
}
