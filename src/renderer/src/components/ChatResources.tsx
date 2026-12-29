import { createContext, useContext, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { ArrowRight, Copy, ExternalLink, FileCode2, FileText, Film, FolderOpen, FolderSearch, Globe2, Image as ImageIcon, Music, PanelRightOpen, Play, X } from 'lucide-react'
import { useGitMenu, type GitMenuItem } from './git/GitContextMenu'
import type { AgentDeckApi, IpcResult, WorkspaceFileLink } from '../../../shared/contracts'
import { checkFileLink, useFileLink } from '../hooks/useFileLink'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import { ui } from '../ui/interaction-center'
import { openSnippetInDock, openWebInDock, openWorkspacePreview } from '../ui/openWorkspacePreview'
import { canPreviewSnippet } from '../../../shared/preview'
import { chatResource, resourceSpans, type ChatResource } from '../utils/chatResource'

interface Scope { taskId: string; workdir?: string; dockRootId?: string; /** 变化时重新核实文件引用 */ revision?: string; /** 本任务已回收的工作树目录，可能正被别的任务使用 */ reclaimedDir?: string }
const Resources = createContext<Scope | null>(null)
const InsideLink = createContext(false)
/** 右键资源按钮：入参是核实过的文件（file）或网址（web） */
type OpenResourceMenu = (event: MouseEvent<HTMLElement>, resource: ChatResource, link?: WorkspaceFileLink) => void
const ResourceMenu = createContext<OpenResourceMenu | null>(null)

/** 调用时才取 bridge：本模块会在没有 window 的环境里被加载 */
function workspaceCall(name: 'revealFile' | 'openExternalFile', dir: string, file: string): Promise<IpcResult> {
  const fn = (window as unknown as { agentdeck?: AgentDeckApi }).agentdeck?.workspace?.[name]
  return typeof fn === 'function' ? fn(dir, file) : Promise.resolve({ ok: false, error: '当前环境不支持该操作' })
}

async function runFileAction(name: 'revealFile' | 'openExternalFile', dir: string, file: string) {
  try {
    const outcome = await workspaceCall(name, dir, file)
    if (!outcome.ok) ui.toast.error(outcome.error ?? '操作失败')
  } catch { ui.toast.error('操作失败，请重试') }
}

async function copyText(text: string, label: string) {
  try {
    await navigator.clipboard.writeText(text)
    ui.toast.success(`${label}已复制`)
  } catch { ui.toast.error('复制失败') }
}

/** 与 Git 面板的「复制路径」保持一致：Windows 用反斜杠 */
function absoluteFilePath(dir: string, file: string) {
  const windows = /^[a-z]:/i.test(dir) || dir.startsWith('\\\\') || dir.startsWith('//') || (!dir.startsWith('/') && dir.includes('\\'))
  return windows ? `${dir.replace(/\//g, '\\').replace(/\\+$/, '')}\\${file.replace(/\//g, '\\')}` : `${dir.replace(/\/+$/, '')}/${file}`
}

function fileMenuItems(resource: Extract<ChatResource, { kind: 'file' }>, link: WorkspaceFileLink, scope: Scope): GitMenuItem[] {
  const absolute = absoluteFilePath(link.workdir, link.path)
  return [
    { icon: PanelRightOpen, label: '分屏预览', action: () => void openFile(resource, scope) },
    { icon: FolderSearch, label: '在资源管理器中定位', title: '在系统文件管理器中选中此文件', action: () => void runFileAction('revealFile', link.workdir, link.path) },
    { icon: ExternalLink, label: '用默认程序打开', action: () => void runFileAction('openExternalFile', link.workdir, link.path) },
    { divider: true },
    { icon: Copy, label: '复制文件路径', title: absolute, action: () => void copyText(absolute, '文件路径') }
  ]
}

function webMenuItems(resource: Extract<ChatResource, { kind: 'web' }>, scope: Scope | null): GitMenuItem[] {
  return [
    { icon: ExternalLink, label: '在系统浏览器中打开', action: () => openWeb(resource, scope, { external: true, popout: false }) },
    { icon: PanelRightOpen, label: '分屏预览', action: () => openWeb(resource, scope, { external: false, popout: false }) },
    { icon: Copy, label: '复制链接', action: () => void copyText(resource.url, '链接') }
  ]
}

export function ChatResources({ taskId, workdir, dockRootId, revision, reclaimedDir, children }: Scope & { children: ReactNode }) {
  const scope = useMemo(() => ({ taskId, workdir, dockRootId, revision, reclaimedDir }), [taskId, workdir, dockRootId, revision, reclaimedDir])
  const menu = useGitMenu()
  const openMenu: OpenResourceMenu = (event, resource, link) => {
    menu.open(event, resource.kind === 'file'
      ? (link ? fileMenuItems(resource, link, scope) : [])
      : webMenuItems(resource, scope))
  }
  return <Resources.Provider value={scope}><ResourceMenu.Provider value={openMenu}>{children}{menu.menu}</ResourceMenu.Provider></Resources.Provider>
}

/** 指向本任务已回收工作树的路径改认主仓库同一位置，避免打开别的任务的文件 */
function ownPath(path: string, scope: Scope): string {
  const tree = scope.reclaimedDir?.replace(/\\/g, '/').replace(/\/+$/, '')
  const base = scope.workdir?.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!tree || !base) return path
  return `${base}/${path}`.toLowerCase().startsWith(`${tree}/`.toLowerCase()) ? `${base}/${path}`.slice(tree.length + 1) : path
}

/** 打开前再核实一次：链接显示之后文件仍可能被删除或移动 */
async function openFile(resource: Extract<ChatResource, { kind: 'file' }>, scope: Scope | null): Promise<boolean> {
  if (!scope?.workdir) return false
  const link = await checkFileLink(scope.workdir, ownPath(resource.path, scope), true)
  if (!link) {
    ui.toast.warn(link === null ? `没有找到文件 ${resource.path}` : '暂时无法读取工作区，请重试')
    return false
  }
  openWorkspacePreview({ taskId: scope.taskId, dockRootId: scope.dockRootId, workdir: link.workdir, sourceDir: scope.workdir, path: link.path, line: resource.line })
  return true
}

function openWeb(resource: Extract<ChatResource, { kind: 'web' }>, scope: Scope | null, opts: { external: boolean; popout: boolean }) {
  const host = (window as unknown as { agentdeck?: AgentDeckApi }).agentdeck
  if (opts.external) {
    void host?.openPath(resource.url)?.catch(() => ui.toast.error('无法打开外部浏览器'))
    return
  }
  if (opts.popout || !scope) {
    if (!host?.openWebPreview) { ui.toast.error('网页预览暂不可用，请重启 AgentDeck 后再试'); return }
    // 独立窗确认后的资料回填归属原任务根 id（与 TaskComposer 的草稿槽一致）；无任务上下文时主进程走手动复制兜底
    const rootId = scope ? ui.rootTaskId(scope.taskId) : ''
    void (rootId ? host.openWebPreview(resource.url, rootId) : host.openWebPreview(resource.url)).catch(() => ui.toast.error('网页打开失败，请检查地址或网络连接'))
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
    const done = () => { setAddress(''); close() }
    if (target.kind === 'file') { void openFile(target, scope).then((opened) => { if (opened) done() }); return }
    openWeb(target, scope, { external: false, popout: false })
    done()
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

function ResourceButton({ resource, children, icon = false, fallback }: { resource: ChatResource; children: ReactNode; icon?: boolean; fallback: ReactNode }) {
  const scope = useContext(Resources)
  const openMenu = useContext(ResourceMenu)
  if (resource.kind === 'file') return scope?.workdir
    ? <FileButton resource={resource} scope={scope} workdir={scope.workdir} icon={icon} fallback={fallback}>{children}</FileButton>
    : <>{fallback}</>
  return <button type="button" className="chat-resource is-web" title={`分屏预览 ${resource.url}（Alt 点击独立窗 · Ctrl / ⌘ 点击系统浏览器）`}
    onClick={(event) => openWeb(resource, scope, { external: event.metaKey || event.ctrlKey, popout: event.altKey })}
    onContextMenu={openMenu ? (event) => openMenu(event, resource) : undefined}>
    {icon && <Globe2 size={13} aria-hidden="true" />}<InsideLink.Provider value={true}>{children}</InsideLink.Provider>
  </button>
}

/** 文件引用：核实存在后才显示成链接，核实中或不存在时按普通文字展示 */
function FileButton({ resource, scope, workdir, children, icon, fallback }: { resource: Extract<ChatResource, { kind: 'file' }>; scope: Scope; workdir: string; children: ReactNode; icon: boolean; fallback: ReactNode }) {
  const link = useFileLink(workdir, ownPath(resource.path, scope), scope.revision)
  const openMenu = useContext(ResourceMenu)
  if (!link) return <>{fallback}</>
  const Icon = fileIconFor(link.path)
  return <button type="button" className="chat-resource" title={`分屏预览 ${link.path}${resource.line ? ` · 第 ${resource.line} 行` : ''}`}
    onClick={() => void openFile(resource, scope)}
    onContextMenu={openMenu ? (event) => openMenu(event, resource, link) : undefined}>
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
    nodes.push(text.slice(offset, start), <ResourceButton key={start} resource={resource} fallback={text.slice(start, end)}>{text.slice(start, end)}</ResourceButton>)
    offset = end
  }
  return <>{nodes}{text.slice(offset)}</>
}

export function ChatLink({ href, children }: { href?: string; children?: ReactNode }) {
  const scope = useContext(Resources)
  const resource = href && chatResource(href, scope?.workdir, true)
  const plain = <InsideLink.Provider value={true}>{children || href}</InsideLink.Provider>
  if (!resource) return plain
  return <ResourceButton resource={resource} icon fallback={plain}>{children || href}</ResourceButton>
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
  return resource ? <ResourceButton resource={resource} icon fallback={<code>{children}</code>}><code>{children}</code></ResourceButton> : <code>{children}</code>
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
