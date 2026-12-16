import { createContext, useContext, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, FileCode2, FileText, Film, FolderOpen, Globe2, Image as ImageIcon, Music, PanelRightOpen, Play, X } from 'lucide-react'
import type { AgentDeckApi } from '../../../shared/contracts'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import { ui } from '../ui/interaction-center'
import { openSnippetInDock, openWebInDock, openWorkspacePreview } from '../ui/openWorkspacePreview'
import { canPreviewSnippet } from '../../../shared/preview'
import { chatResource, resourceSpans, type ChatResource } from '../utils/chatResource'

interface Scope { taskId: string; workdir?: string; dockRootId?: string }
const Resources = createContext<Scope | null>(null)
const InsideLink = createContext(false)

export function ChatResources({ taskId, workdir, dockRootId, children }: Scope & { children: ReactNode }) {
  const scope = useMemo(() => ({ taskId, workdir, dockRootId }), [taskId, workdir, dockRootId])
  return <Resources.Provider value={scope}>{children}</Resources.Provider>
}

function openResource(resource: ChatResource, scope: Scope | null, opts: { external: boolean; popout: boolean }) {
  if (resource.kind === 'file') {
    if (scope?.workdir) openWorkspacePreview({ ...scope, workdir: scope.workdir, path: resource.path, line: resource.line })
    return
  }
  const host = (window as unknown as { agentdeck?: AgentDeckApi }).agentdeck
  if (opts.external) {
    void host?.openPath(resource.url)?.catch(() => ui.toast.error('无法打开外部浏览器'))
    return
  }
  if (opts.popout || !scope) {
    if (!host?.openWebPreview) { ui.toast.error('网页预览暂不可用，请重启 AgentDeck 后再试'); return }
    void host.openWebPreview(resource.url).catch(() => ui.toast.error('网页打开失败，请检查地址或网络连接'))
    return
  }
  openWebInDock({ taskId: scope.taskId, url: resource.url, dockRootId: scope.dockRootId })
}

export function OpenResource() {
  const scope = useContext(Resources)
  const [open, setOpen] = useState(false)
  const [address, setAddress] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const close = () => setOpen(false)
  const layer = useInteractionLayer<HTMLFormElement>({ open, onClose: close, kind: 'popover', name: 'chat-open', closeOnOutside: true, restoreFocusRef: trigger })
  if (!scope) return null
  const label = scope.workdir ? '打开网页或工作区文件' : '打开网页'
  if (!open) return <button ref={trigger} type="button" className="icon-btn chat-open-trigger" title={label} aria-label={label} onClick={() => setOpen(true)}>
    <FolderOpen size={14} aria-hidden="true" /><span>打开</span>
  </button>
  return <form ref={layer} className="chat-search-bar chat-open-form" aria-label={label} onSubmit={(event) => {
    event.preventDefault()
    const target = chatResource(address, scope.workdir, true)
    if (!target) { ui.toast.warn(scope.workdir ? '请输入 HTTP(S) 网址或当前工作区内的文件路径' : '请输入 HTTP(S) 网址'); return }
    openResource(target, scope, { external: false, popout: false })
    setAddress('')
    close()
  }}>
    <input value={address} aria-label={label} placeholder={scope.workdir ? 'https://… 或 docs/demo.html / src/app.ts:42' : 'https://…'} onChange={(event) => setAddress(event.target.value)} />
    <button className="icon-btn" type="submit" aria-label="确认打开" disabled={!address.trim()}><ArrowRight size={14} /></button>
    <button className="icon-btn" type="button" aria-label="取消打开" onClick={close}><X size={14} /></button>
  </form>
}

function fileIconFor(filePath: string) {
  if (/\.(?:jpe?g|png|gif|webp|svg|bmp|ico|avif)$/i.test(filePath)) return ImageIcon
  if (/\.(?:mp4|m4v|webm|mov|ogv|mkv)$/i.test(filePath)) return Film
  if (/\.(?:mp3|wav|ogg|flac|m4a|aac|opus)$/i.test(filePath)) return Music
  if (/\.(?:html?|htm)$/i.test(filePath)) return Globe2
  if (/\.(?:pdf|docx?|xlsx?|pptx?|mdx?|csv|tsv)$/i.test(filePath)) return FileText
  return FileCode2
}

function ResourceButton({ resource, children, icon = false }: { resource: ChatResource; children: ReactNode; icon?: boolean }) {
  const scope = useContext(Resources)
  const web = resource.kind === 'web'
  const title = web
    ? `分屏预览 ${resource.url}（Alt 点击独立窗 · Ctrl / ⌘ 点击系统浏览器）`
    : `分屏预览 ${resource.path}${resource.line ? ` · 第 ${resource.line} 行` : ''}`
  const Icon = web ? Globe2 : fileIconFor(resource.path)
  return <button type="button" className={`chat-resource${web ? ' is-web' : ''}`} title={title}
    onClick={(event) => openResource(resource, scope, { external: event.metaKey || event.ctrlKey, popout: event.altKey })}>
    {icon && <Icon size={13} aria-hidden="true" />}<InsideLink.Provider value={true}>{children}</InsideLink.Provider>
  </button>
}

export function ChatText({ text }: { text: string }) {
  const scope = useContext(Resources)
  const inside = useContext(InsideLink)
  if (!scope || inside) return <>{text}</>
  const spans = resourceSpans(text, scope.workdir)
  if (!spans.length) return <>{text}</>
  const nodes: ReactNode[] = []
  let offset = 0
  for (const { start, end, resource } of spans) {
    nodes.push(text.slice(offset, start), <ResourceButton key={start} resource={resource}>{text.slice(start, end)}</ResourceButton>)
    offset = end
  }
  return <>{nodes}{text.slice(offset)}</>
}

export function ChatLink({ href, children }: { href?: string; children?: ReactNode }) {
  const scope = useContext(Resources)
  const resource = href && chatResource(href, scope?.workdir, true)
  if (!resource) return <InsideLink.Provider value={true}>{children}</InsideLink.Provider>
  return <ResourceButton resource={resource} icon>{children || href}</ResourceButton>
}

export function ChatImage({ src, alt }: { src?: string; alt?: string }) {
  const inside = useContext(InsideLink)
  const label = alt || src?.split('/').pop() || '图片'
  return inside ? <>{label}</> : <ChatLink href={src}>{label}</ChatLink>
}

export function InlineCode({ children }: { children?: ReactNode }) {
  const scope = useContext(Resources)
  const inside = useContext(InsideLink)
  const resource = !inside && typeof children === 'string' && chatResource(children, scope?.workdir)
  return resource ? <ResourceButton resource={resource} icon><code>{children}</code></ResourceButton> : <code>{children}</code>
}

const extensions: Record<string, string> = { javascript: 'js', typescript: 'ts', python: 'py', shell: 'sh', bash: 'sh', powershell: 'ps1', rust: 'rs', ruby: 'rb', markdown: 'md', csharp: 'cs', 'c++': 'cpp' }

export function SplitCode({ code, lang }: { code: string; lang?: string }) {
  const scope = useContext(Resources)
  const id = useId()
  if (!scope || !code) return null
  const extension = lang && /^[\w+#-]{1,20}$/.test(lang) ? (Object.hasOwn(extensions, lang) ? extensions[lang] : lang) : 'txt'
  const file = `代码片段.${extension}`
  const previewable = canPreviewSnippet(lang)
  return <button
    type="button"
    className="md-code-copy chat-code-open"
    title={previewable ? '在右侧分屏实时渲染/运行预览（可切源码）' : '在右侧分屏查看代码'}
    onClick={() => {
      if (previewable) {
        openSnippetInDock({ taskId: scope.taskId, id, file, code, lang, workdir: scope.workdir, dockRootId: scope.dockRootId })
      } else {
        ui.dock.open({
          id: `snippet:${scope.taskId}:${id}`,
          kind: 'file',
          title: file,
          payload: { taskId: scope.taskId, file, content: code, additions: 0, deletions: 0 }
        }, { rootId: scope.dockRootId })
      }
    }}
  >
    {previewable ? <Play size={12} aria-hidden="true" /> : <PanelRightOpen size={12} aria-hidden="true" />}
    {previewable ? '分屏预览' : '分屏查看'}
  </button>
}
