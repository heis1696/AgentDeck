import { useMemo, useRef, useState } from 'react'
import { List } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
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

function extractHeadings(markdown: string): HeadingItem[] {
  const headings: HeadingItem[] = []
  const seen = new Map<string, number>()
  let inFence = false
  for (const line of markdown.split(/\r\n|\n|\r/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line)
    if (!match) continue
    const text = match[2].replace(/[`*_~[\]]/g, '').trim()
    if (!text) continue
    headings.push({ level: match[1].length, text, id: slugify(text, seen) })
  }
  return headings
}

function resolveRelativeAssetUrl(rawSrc: string | undefined, filePath: string, baseUrl?: string): string | undefined {
  if (!rawSrc) return undefined
  const src = rawSrc.trim()
  if (/^(?:https?:|data:|blob:)/i.test(src)) return src
  if (!baseUrl) return undefined
  const parentSegments = filePath.replace(/\\/g, '/').split('/').slice(0, -1)
  const relSegments = src.replace(/\\/g, '/').replace(/^\.\//, '').split('/')
  const merged = src.startsWith('/') ? relSegments.filter(Boolean) : [...parentSegments, ...relSegments]
  const out: string[] = []
  for (const seg of merged) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (!out.length) return undefined
      out.pop()
    } else {
      out.push(seg)
    }
  }
  return `${baseUrl}${out.map((s) => encodeURIComponent(s)).join('/')}`
}

const REMARK_PLUGINS = [remarkGfm]

export function MarkdownPreviewPane({
  content,
  filePath,
  baseUrl,
  size
}: {
  content: string
  filePath: string
  baseUrl?: string
  size?: number
}) {
  const headings = useMemo(() => extractHeadings(content), [content])
  const [tocOpen, setTocOpen] = useState(headings.length >= 2)
  const articleRef = useRef<HTMLElement>(null)

  const scrollToHeading = (index: number) => {
    const root = articleRef.current
    if (!root) return
    const nodes = root.querySelectorAll('h1, h2, h3, h4')
    const target = nodes[index]
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const components = useMemo(() => ({
    img: ({ src, alt }: { src?: string; alt?: string }) => {
      const resolved = resolveRelativeAssetUrl(src, filePath, baseUrl)
      if (!resolved) return <span className="pv-md-img-missing">[图片：{alt || src || '未知'}]</span>
      return <img className="pv-md-img" src={resolved} alt={alt ?? ''} loading="lazy" />
    },
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
      const safe = href && /^(?:https?:|mailto:|#)/i.test(href) ? href : undefined
      return safe
        ? <a href={safe} target={safe.startsWith('#') ? undefined : '_blank'} rel="noopener noreferrer">{children}</a>
        : <span>{children}</span>
    }
  }), [filePath, baseUrl])

  return (
    <div className="pv-md-root">
      {headings.length > 0 && (
        <div className="pv-subbar">
          <button type="button" aria-pressed={tocOpen} onClick={() => setTocOpen((v) => !v)}>
            <List size={12} aria-hidden="true" />
            <span>目录大纲（{headings.length}）</span>
          </button>
        </div>
      )}
      <div className={`pv-md-layout${tocOpen && headings.length > 0 ? ' has-toc' : ''}`}>
        {tocOpen && headings.length > 0 && (
          <nav className="pv-md-toc" aria-label="文档目录">
            {headings.map((h, index) => (
              <button
                key={`${h.id}-${index}`}
                type="button"
                className={`pv-md-toc-item is-lv-${h.level}`}
                onClick={() => scrollToHeading(index)}
                title={h.text}
              >
                {h.text}
              </button>
            ))}
          </nav>
        )}
        <article ref={articleRef} className="pv-md-article md">
          <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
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
}
