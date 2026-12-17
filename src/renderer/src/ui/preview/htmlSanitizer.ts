/**
 * 严格白名单 DOM 清洗器（供 Word .docx mammoth 转出的 HTML 在应用内只读渲染前净化）。
 * 彻底移除 <script>/<style>/<iframe>/<object>/<svg>/on* 事件属性/javascript: 协议，杜绝 XSS。
 */

const ALLOWED_TAGS = new Set([
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'P', 'BR', 'HR', 'DIV', 'SPAN', 'BLOCKQUOTE', 'PRE', 'CODE',
  'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL', 'SUB', 'SUP', 'MARK',
  'UL', 'OL', 'LI',
  'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'TD', 'CAPTION',
  'A', 'IMG', 'FIGURE', 'FIGCAPTION'
])

const DROP_SUBTREE_TAGS = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'APPLET', 'LINK', 'META', 'BASE', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA', 'SELECT', 'SVG', 'MATH'
])

const ALLOWED_ATTRS: Record<string, ReadonlySet<string>> = {
  A: new Set(['href', 'title']),
  IMG: new Set(['src', 'alt', 'title', 'width', 'height']),
  TD: new Set(['colspan', 'rowspan']),
  TH: new Set(['colspan', 'rowspan'])
}

function isSafeHref(value: string): boolean {
  const trimmed = value.trim()
  return /^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed) || trimmed.startsWith('#')
}

function isSafeImgSrc(value: string): boolean {
  const trimmed = value.trim()
  return /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,[a-z0-9+/=\s]+$/i.test(trimmed)
}

export function sanitizeOfficeHtml(rawHtml: string): string {
  const parser = new DOMParser()
  const doc = parser.parseFromString(rawHtml, 'text/html')

  const walk = (node: Node): void => {
    const children = Array.from(node.childNodes)
    for (const child of children) {
      if (child.nodeType === Node.COMMENT_NODE) {
        node.removeChild(child)
        continue
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue
      const el = child as HTMLElement
      const tag = el.tagName.toUpperCase()
      if (DROP_SUBTREE_TAGS.has(tag)) {
        node.removeChild(el)
        continue
      }
      if (!ALLOWED_TAGS.has(tag)) {
        // 剥壳保留安全文本子节点
        walk(el)
        while (el.firstChild) node.insertBefore(el.firstChild, el)
        node.removeChild(el)
        continue
      }
      const allowed = ALLOWED_ATTRS[tag]
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase()
        if (!allowed || !allowed.has(name)) {
          el.removeAttribute(attr.name)
          continue
        }
        if (name === 'href') {
          if (!isSafeHref(attr.value)) el.removeAttribute(attr.name)
          else {
            el.setAttribute('target', '_blank')
            el.setAttribute('rel', 'noopener noreferrer')
          }
        } else if (name === 'src') {
          if (!isSafeImgSrc(attr.value)) el.removeAttribute(attr.name)
        }
      }
      walk(el)
    }
  }

  walk(doc.body)
  return doc.body.innerHTML
}
