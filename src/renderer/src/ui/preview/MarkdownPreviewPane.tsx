import { useEffect, useMemo, useRef, useState } from 'react'
import { List } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ChatResources, ChatLink } from '../../components/ChatResources'
import { formatFileSize } from '../../../../shared/preview'

interface HeadingItem {
  level: number
  text: string
  id: string
}

function slugify(text: string, seen: Map<string, number>): string {
  const base = text.trim().toLowerCase().replace(/[^\w\u4e00-\u9fff-]+/g, '-').replace(/^-+|-+$/g, '') || 'section'
  const count = seen.get(base) ?? 0
  seen.set(base, count + 1)
  return count === 0 ? base : `${base}-${count}`
}

/** react-markdown 给的 src/href 已按 CommonMark 做过百分号编码；先逐段解码还原真实文件名，解不动按原文 */
function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** 拆掉 ? 和 # 之后的部分：查询参数与锚点不参与文件定位 */
function stripQueryAndHash(target: string): string {
  const cut = target.search(/[?#]/)
  return cut >= 0 ? target.slice(0, cut) : target
}

/** 相对路径按段合并：以文档所在目录为基准，允许 ../ 但不得越出工作区根；/ 开头按工作区根算 */
function resolveSegments(target: string, filePath: string): string[] | undefined {
  const docDirSegments = filePath.replace(/\\/g, '/').split('/').slice(0, -1)
  const merged = target.startsWith('/') ? [] : docDirSegments
  const out: string[] = []
  for (const seg of [...merged, ...target.replace(/\\/g, '/').split('/')]) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (!out.length) return undefined
      out.pop()
    } else {
      out.push(safeDecodeSegment(seg))
    }
  }
  return out.length ? out : undefined
}

function resolveRelativeAssetUrl(
  rawSrc: string | undefined,
  filePath: string,
  baseUrl: string | undefined,
  refreshKey?: number
): string | undefined {
  if (!rawSrc) return undefined
  const src = rawSrc.trim()
  // 远程图片原样使用：带签名的地址多一个参数就会失效
  if (/^(?:https?:|data:|blob:)/i.test(src)) return src
  if (!baseUrl) return undefined
  const segments = resolveSegments(stripQueryAndHash(src), filePath)
  if (!segments) return undefined
  const url = `${baseUrl}${segments.map((s) => encodeURIComponent(s)).join('/')}`
  return refreshKey === undefined ? url : `${url}?v=${refreshKey}`
}

/** 本地链接解析成工作区相对路径（保留 #L12 / #锚点 后缀交给 ChatLink），越出工作区返回 undefined */
function resolveLocalHref(rawHref: string, filePath: string): string | undefined {
  const href = rawHref.trim()
  if (!href) return undefined
  const cut = href.search(/[?#]/)
  const body = cut >= 0 ? href.slice(0, cut) : href
  const suffix = cut >= 0 ? href.slice(cut) : ''
  const segments = resolveSegments(body, filePath)
  if (!segments) return undefined
  return `${segments.map((s) => encodeURIComponent(s)).join('/')}${suffix}`
}

/** urlTransform 全放行：协议安全由下方 img/a 组件把守（本地链接要经 ChatLink 核实文件存在） */
const passthroughUrl = (url: string) => url

const REMARK_PLUGINS = [remarkGfm]

export function MarkdownPreviewPane({
  content,
  filePath,
  baseUrl,
  size,
  workdir,
  taskId,
  dockRootId,
  refreshKey
}: {
  content: string
  filePath: string
  baseUrl?: string
  size?: number
  /** 预览所在工作区：给了才把本地链接交给 ChatLink 核实成可点链接 */
  workdir?: string
  taskId?: string
  dockRootId?: string
  /** 随刷新次数变化的缓存参数：文件改动后图片等资源不再吃旧缓存 */
  refreshKey?: number
}) {
  const articleRef = useRef<HTMLElement>(null)
  // 目录与实际渲染一一对应：标题从渲染后的 DOM 里取（Setext、引用块、列表里的标题都会成为 h1-h4），
  // 渲染完成后逐个登记锚点 id，中文标题直接可用。
  const [headings, setHeadings] = useState<HeadingItem[]>([])
  const tocTouched = useRef(false)
  const [tocOpen, setTocOpen] = useState(false)

  useEffect(() => {
    const root = articleRef.current
    if (!root) return
    const seen = new Map<string, number>()
    const items: HeadingItem[] = []
    for (const node of Array.from(root.querySelectorAll('h1, h2, h3, h4'))) {
      const text = (node.textContent ?? '').trim()
      if (!text) continue
      const id = slugify(text, seen)
      node.id = id
      items.push({ level: Number(node.tagName.slice(1)), text, id })
    }
    setHeadings(items)
    if (!tocTouched.current) setTocOpen(items.length >= 2)
  }, [content])

  const scrollToHeading = (id: string) => {
    const root = articleRef.current
    const target = root ? Array.from(root.querySelectorAll('h1, h2, h3, h4')).find((node) => node.id === id) : undefined
    if (!root || !target) return
    // 只滚动预览文章区本身，不牵动外层布局与主窗口地址
    const delta = target.getBoundingClientRect().top - root.getBoundingClientRect().top
    root.scrollTo({ top: Math.max(0, root.scrollTop + delta - 8), behavior: 'smooth' })
  }

  const components = useMemo(() => ({
    img: ({ src, alt }: { src?: string; alt?: string }) => {
      const resolved = resolveRelativeAssetUrl(src, filePath, baseUrl, refreshKey)
      if (!resolved) return <span className="pv-md-img-missing">[图片：{alt || src || '未知'}]</span>
      return <img className="pv-md-img" src={resolved} alt={alt ?? ''} loading="lazy" />
    },
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
      const raw = (href ?? '').trim()
      if (raw.startsWith('#')) {
        let anchor = raw.slice(1)
        try { anchor = decodeURIComponent(anchor) } catch { /* 锚点保留原文查找 */ }
        return <a href={raw} onClick={(event) => { event.preventDefault(); scrollToHeading(anchor) }}>{children}</a>
      }
      if (/^(?:https?:|mailto:)/i.test(raw)) {
        return <a href={raw} target="_blank" rel="noopener noreferrer">{children}</a>
      }
      // file:/// 与工作区相对/根相对路径：解析后交 ChatLink 核实存在，再显示成链接；解析不了按普通文字
      const local = /^file:\/\/\//i.test(raw) ? raw : resolveLocalHref(raw, filePath)
      if (local) return <ChatLink href={local}>{children}</ChatLink>
      return <span>{children}</span>
    }
  }), [filePath, baseUrl, refreshKey])

  const body = (
    <div className="pv-md-root">
      {headings.length > 0 && (
        <div className="pv-subbar">
          <button
            type="button"
            aria-pressed={tocOpen}
            onClick={() => { tocTouched.current = true; setTocOpen((v) => !v) }}
          >
            <List size={12} aria-hidden="true" />
            <span>目录大纲（{headings.length}）</span>
          </button>
        </div>
      )}
      <div className={`pv-md-layout${tocOpen && headings.length > 0 ? ' has-toc' : ''}`}>
        {tocOpen && headings.length > 0 && (
          <nav className="pv-md-toc" aria-label="文档目录">
            {headings.map((h) => (
              <button
                key={h.id}
                type="button"
                className={`pv-md-toc-item is-lv-${h.level}`}
                onClick={() => scrollToHeading(h.id)}
                title={h.text}
              >
                {h.text}
              </button>
            ))}
          </nav>
        )}
        <article ref={articleRef} className="pv-md-article md">
          <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components} urlTransform={passthroughUrl}>
            {content}
          </ReactMarkdown>
        </article>
      </div>
      <footer className="workspace-preview-status">
        <span>Markdown 阅读模式{headings.length > 0 ? ` · ${headings.length} 个章节` : ''}</span>
        <span>{formatFileSize(size)}</span>
      </footer>
    </div>
  )

  if (!workdir) return body
  return (
    <ChatResources taskId={taskId ?? ''} workdir={workdir} dockRootId={dockRootId}>
      {body}
    </ChatResources>
  )
}
