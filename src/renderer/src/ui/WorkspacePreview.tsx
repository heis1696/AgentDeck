import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentDeckApi } from '../../../shared/contracts'
import {
  classifyPreviewFile,
  extOfPath,
  formatFileSize,
  previewCategoryLabel,
  type PreviewCategory,
  type WorkspacePreviewMeta
} from '../../../shared/preview'
import {
  onWorkspaceFileChanged,
  workspaceOpenExternalFile,
  workspacePreviewMeta,
  workspacePreviewUnwatch,
  workspacePreviewWatch,
  workspaceReadFile,
  workspaceRevealFile
} from '../api'
import { CodeViewer } from './CodeViewer'
import { ui } from './interaction-center'
import { BinaryInfoPane } from './preview/BinaryInfoPane'
import { CsvTablePane, JsonTreePane } from './preview/DataPreviewPane'
import { ImageLightbox } from './preview/ImageLightbox'
import { MarkdownPreviewPane } from './preview/MarkdownPreviewPane'
import { MediaPreviewPane, PdfPreviewPane } from './preview/MediaPreviewPane'
import { DocxPreviewPane, XlsxPreviewPane } from './preview/OfficePreviewPane'
import { PreviewHeader, type PreviewBadgeTone, type PreviewModeOption } from './preview/PreviewHeader'
import { compileAndRegisterSandbox } from './preview/sandboxCompiler'
import { DevServerPreviewPane, WebPreviewPane } from './preview/WebPreviewPane'

type PreviewViewMode = 'preview' | 'source' | 'dev'

interface LoadedState {
  status: 'loading' | 'ready' | 'error'
  error?: string
  meta?: WorkspacePreviewMeta
  category: PreviewCategory
  textContent?: string
  textError?: string
  imageUrl?: string
  imageMime?: string
  imageSize?: number
  legacyMode?: boolean
}

function defaultViewMode(category: PreviewCategory): PreviewViewMode {
  // .jsx / .tsx 在大型工程中默认先看代码，顶部一键切到「沙箱运行」或「Dev Server」
  if (category === 'code' || category === 'jsx') return 'source'
  return 'preview'
}

/** 默认先进预览模式的分类：带有效行号打开时改入源码视图，行号才能落到具体行 */
const LINE_JUMP_CATEGORIES: readonly PreviewCategory[] = ['markdown', 'html', 'json', 'csv', 'svg']

function normalizeLineNumber(line: number | undefined): number | undefined {
  return typeof line === 'number' && Number.isSafeInteger(line) && line > 0 ? line : undefined
}

function modeOptionsFor(category: PreviewCategory): PreviewModeOption[] | undefined {
  switch (category) {
    case 'html':
      return [{ id: 'preview', label: '网页预览' }, { id: 'source', label: '源码' }]
    case 'jsx':
      return [{ id: 'source', label: '源码' }, { id: 'preview', label: '沙箱运行' }, { id: 'dev', label: 'Dev Server' }]
    case 'markdown':
      return [{ id: 'preview', label: '阅读' }, { id: 'source', label: '源码' }]
    case 'svg':
      return [{ id: 'preview', label: '图形' }, { id: 'source', label: '源码' }]
    case 'csv':
      return [{ id: 'preview', label: '表格' }, { id: 'source', label: '源码' }]
    case 'json':
      return [{ id: 'preview', label: '结构树' }, { id: 'source', label: '源码' }]
    default:
      return undefined
  }
}

function toneFor(category: PreviewCategory): PreviewBadgeTone {
  if (category === 'html' || category === 'jsx') return 'web'
  if (category === 'markdown' || category === 'pdf' || category === 'csv' || category === 'json' || category === 'docx' || category === 'xlsx') return 'doc'
  if (category === 'image' || category === 'svg' || category === 'video' || category === 'audio' || category === 'binary') return 'media'
  return 'code'
}

function needsTextRead(category: PreviewCategory, mode: PreviewViewMode): boolean {
  if (mode === 'source') return true
  return category === 'markdown' || category === 'csv' || category === 'json' || category === 'code' || category === 'jsx'
}

export function WorkspacePreview({
  workdir,
  path,
  line,
  taskId,
  dockRootId,
  reclaimed,
  fullscreen,
  onToggleFullscreen
}: {
  workdir: string
  path: string
  line?: number
  /** 分页 payload 自带：Markdown 内本地链接核实与打开需要 */
  taskId?: string
  /** SideDock 传入根任务 id：预览内链接回到正确的分栏 */
  dockRootId?: string
  reclaimed?: boolean
  fullscreen?: boolean
  onToggleFullscreen?: () => void
}) {
  const [activePath, setActivePath] = useState(path)
  const [version, setVersion] = useState(0)
  const [changedNotice, setChangedNotice] = useState(false)
  const [devServerMode, setDevServerMode] = useState(false)
  const [devServerUrl, setDevServerUrl] = useState<string | undefined>(undefined)
  // 本次打开请求带的定位行：仅打开时生效（看图器切到同目录其他图片后不再沿用旧行号）
  const [openLine, setOpenLine] = useState<number | undefined>(() => normalizeLineNumber(line))

  useEffect(() => {
    setActivePath(path)
    setOpenLine(normalizeLineNumber(line))
    setChangedNotice(false)
    setDevServerMode(false)
  }, [workdir, path, line])

  const initialCategory = useMemo(() => classifyPreviewFile(activePath), [activePath])
  const [viewMode, setViewMode] = useState<PreviewViewMode>(() => (
    openLine && LINE_JUMP_CATEGORIES.includes(initialCategory) ? 'source' : defaultViewMode(initialCategory)
  ))
  const [loaded, setLoaded] = useState<LoadedState>({ status: 'loading', category: initialCategory })
  const [sandboxState, setSandboxState] = useState<{ status: 'idle' | 'compiling' | 'ready' | 'error'; url?: string; error?: string; durationMs?: number }>({ status: 'idle' })

  // 切换文件（含看图器同目录切换）才重置视图模式；刷新必须保留用户已选的「源码/预览」
  const switchedPathRef = useRef(activePath)
  const resolvedPathRef = useRef<string | null>(null)
  useEffect(() => {
    if (switchedPathRef.current === activePath) return
    switchedPathRef.current = activePath
    setOpenLine(undefined)
    setViewMode(defaultViewMode(classifyPreviewFile(activePath)))
    setSandboxState({ status: 'idle' })
  }, [activePath])

  // 1. 加载文件元数据与按需文本/图片内容（兼容仅有 readFile 的旧测试桥）
  useEffect(() => {
    let cancelled = false
    let objectUrl: string | undefined
    setChangedNotice(false)
    setLoaded((prev) => ({ status: 'loading', category: prev.category }))

    void (async () => {
      try {
        const meta = await workspacePreviewMeta(workdir, activePath)
        if (cancelled) return

        // 兼容旧测试夹具：未提供 previewMeta 时回退 workspaceReadFile
        if (!meta) {
          const result = await workspaceReadFile(workdir, activePath)
          if (cancelled) return
          if (!result.ok) {
            setLoaded({ status: 'error', error: result.error || '读取失败', category: classifyPreviewFile(activePath), legacyMode: true })
            return
          }
          if (result.image) {
            const decoded = atob(result.image.base64)
            const bytes = new Uint8Array(decoded.length)
            for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
            objectUrl = URL.createObjectURL(new Blob([bytes], { type: result.image.mime }))
            setLoaded({
              status: 'ready',
              category: 'image',
              imageUrl: objectUrl,
              imageMime: result.image.mime,
              imageSize: result.size ?? bytes.length,
              legacyMode: true
            })
            return
          }
          if (result.code === 'binary') {
            setLoaded({ status: 'error', error: '此二进制文件不支持预览。', category: 'binary', legacyMode: true })
            return
          }
          const cat = classifyPreviewFile(activePath, undefined, false)
          setLoaded({
            status: 'ready',
            category: cat,
            textContent: result.content ?? '',
            legacyMode: true
          })
          return
        }

        if (!meta.ok) {
          setLoaded({ status: 'error', error: meta.error || '读取失败', category: classifyPreviewFile(activePath) })
          return
        }
        const category = meta.category ?? classifyPreviewFile(activePath, meta.mime, meta.isBinary)
        // 刷新要保留用户已选的「源码/预览」；只有首次读到真实类型、且与按扩展名猜的不同（如无扩展名的图片）才改用它的默认模式
        let mode = viewMode
        if (resolvedPathRef.current !== activePath) {
          resolvedPathRef.current = activePath
          if (category !== classifyPreviewFile(activePath)) { mode = defaultViewMode(category); setViewMode(mode) }
        }
        const bustUrl = (url: string | undefined) => url ? `${url}${url.includes('?') ? '&' : '?'}v=${version}` : url
        const baseLoaded: LoadedState = {
          status: 'ready',
          meta,
          category,
          // 资源地址随刷新次数变化：文件被改动后点刷新不再吃浏览器缓存的旧内容
          imageUrl: (category === 'image' || category === 'svg') ? bustUrl(meta.url) : undefined,
          imageMime: meta.mime,
          imageSize: meta.size
        }

        // 若当前分类需要读取文本内容，或没有静态 URL 兜底
        if (needsTextRead(category, mode) || (!meta.url && category !== 'binary')) {
          const read = await workspaceReadFile(workdir, activePath)
          if (cancelled) return
          if (read.ok && read.image) {
            const decoded = atob(read.image.base64)
            const bytes = new Uint8Array(decoded.length)
            for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
            objectUrl = URL.createObjectURL(new Blob([bytes], { type: read.image.mime }))
            baseLoaded.imageUrl = objectUrl
            baseLoaded.imageMime = read.image.mime
            baseLoaded.imageSize = read.size ?? bytes.length
          } else if (read.ok && read.content !== undefined) {
            baseLoaded.textContent = read.content
          } else if (!read.ok) {
            baseLoaded.textError = read.error || '读取文本失败'
          }
        }
        setLoaded(baseLoaded)
      } catch (cause) {
        if (!cancelled) {
          setLoaded({ status: 'error', error: cause instanceof Error ? cause.message : '读取失败', category: classifyPreviewFile(activePath) })
        }
      }
    })()

    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [workdir, activePath, version])

  // 2. 用户切换到「源码」或「沙箱运行」时若尚未读文本，按需补拉
  useEffect(() => {
    if (loaded.status !== 'ready') return
    if (loaded.textContent !== undefined || loaded.textError) return
    if (!needsTextRead(loaded.category, viewMode)) return
    let cancelled = false
    void workspaceReadFile(workdir, activePath).then((res) => {
      if (cancelled) return
      if (res.ok && res.content !== undefined) {
        setLoaded((prev) => ({ ...prev, textContent: res.content }))
      } else {
        setLoaded((prev) => ({ ...prev, textError: res.error || '无法读取源码' }))
      }
    }).catch((cause: unknown) => {
      if (!cancelled) {
        setLoaded((prev) => ({ ...prev, textError: cause instanceof Error ? cause.message : '读取失败' }))
      }
    })
    return () => { cancelled = true }
  }, [loaded.status, loaded.category, loaded.textContent, loaded.textError, viewMode, workdir, activePath])

  // 3. JSX / TSX 切换到「沙箱运行」或旧模式 HTML 时按需离线编译
  useEffect(() => {
    if (loaded.status !== 'ready') return
    const isJsxSandbox = loaded.category === 'jsx' && viewMode === 'preview'
    const isHtmlWithoutUrl = loaded.category === 'html' && viewMode === 'preview' && !loaded.meta?.url
    if (!isJsxSandbox && !isHtmlWithoutUrl) return
    if (loaded.textContent === undefined) return
    let cancelled = false
    setSandboxState({ status: 'compiling' })
    const ext = extOfPath(activePath)
    const kind = loaded.category === 'html' ? 'html' : (ext === 'tsx' ? 'tsx' : 'jsx')
    void compileAndRegisterSandbox({
      code: loaded.textContent,
      kind,
      title: activePath.split('/').pop() || activePath,
      workdir
    }).then((res) => {
      if (cancelled) return
      if (res.ok && res.url) {
        setSandboxState({ status: 'ready', url: res.url, durationMs: res.durationMs })
      } else {
        setSandboxState({ status: 'error', error: res.error || '编译失败' })
      }
    })
    return () => { cancelled = true }
  }, [loaded.status, loaded.category, loaded.meta?.url, loaded.textContent, viewMode, activePath, workdir, version])

  // 4. 轻量监听当前预览文件的磁盘改动
  useEffect(() => {
    let active = true
    let watchId: string | undefined
    const off = onWorkspaceFileChanged((event) => {
      if (!active || !watchId || event.watchId !== watchId) return
      setChangedNotice(true)
    })
    void workspacePreviewWatch(workdir, activePath).then((res) => {
      if (!active) {
        if (res.watchId) void workspacePreviewUnwatch(res.watchId)
        return
      }
      if (res.ok && res.watchId) watchId = res.watchId
    })
    return () => {
      active = false
      off()
      if (watchId) void workspacePreviewUnwatch(watchId)
    }
  }, [workdir, activePath])

  const refresh = useCallback(() => {
    setChangedNotice(false)
    setVersion((v) => v + 1)
  }, [])

  const reveal = useCallback(() => {
    void workspaceRevealFile(workdir, activePath).then((res) => {
      if (!res.ok && res.error) ui.toast.error(res.error)
    })
  }, [workdir, activePath])

  const openExternal = useCallback(() => {
    void workspaceOpenExternalFile(workdir, activePath).then((res) => {
      if (!res.ok && res.error) ui.toast.error(res.error)
    })
  }, [workdir, activePath])

  const popoutUrl = devServerMode
    ? devServerUrl
    : loaded.category === 'html'
      ? (loaded.meta?.url ?? sandboxState.url)
      : loaded.category === 'jsx' && viewMode === 'preview'
        ? sandboxState.url
        : loaded.category === 'pdf'
          ? loaded.meta?.url
          : undefined

  // 独立窗确认后的资料回填归属原任务根 id（打开预览时捕获，与 TaskComposer 的草稿槽一致）；
  // 无任务上下文时保持一参调用，主进程走手动复制兜底
  const popoutRootId = taskId ? ui.rootTaskId(taskId) : ''
  const popout = useCallback(() => {
    if (!popoutUrl) return
    const host = (window as unknown as { agentdeck?: AgentDeckApi }).agentdeck
    if (!host?.openWebPreview) { ui.toast.error('独立窗口暂不可用'); return }
    void (popoutRootId ? host.openWebPreview(popoutUrl, popoutRootId) : host.openWebPreview(popoutUrl)).catch(() => ui.toast.error('弹出独立窗口失败'))
  }, [popoutUrl, popoutRootId])

  const ext = loaded.meta?.ext ?? extOfPath(activePath)
  const category = loaded.category
  const modes = devServerMode ? undefined : modeOptionsFor(category)
  const effectiveMode = devServerMode ? 'dev' : viewMode
  const showDevServerButton = !loaded.legacyMode && (category === 'html' || category === 'jsx' || category === 'code')

  const handleModeChange = (next: string) => {
    if (next === 'dev') {
      setDevServerMode(true)
      return
    }
    setDevServerMode(false)
    setViewMode(next === 'source' ? 'source' : 'preview')
  }

  return (
    <section className="workspace-preview" aria-label={`${activePath} 只读预览`}>
      <PreviewHeader
        badge={devServerMode ? 'DEV SERVER' : previewCategoryLabel(category, ext)}
        tone={devServerMode ? 'web' : toneFor(category)}
        pathLabel={activePath}
        pathTitle={`${workdir}/${activePath}`}
        reclaimed={reclaimed}
        modes={modes}
        activeMode={effectiveMode}
        onModeChange={handleModeChange}
        changedNotice={changedNotice}
        onRefresh={refresh}
        onReveal={!loaded.legacyMode ? reveal : undefined}
        onOpenExternal={!loaded.legacyMode ? openExternal : undefined}
        onPopout={popoutUrl ? popout : undefined}
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onToggleDevServer={showDevServerButton ? () => setDevServerMode((v) => !v) : undefined}
        devServerRunning={Boolean(devServerUrl)}
      />

      {devServerMode ? (
        <DevServerPreviewPane workdir={workdir} onUrlReady={(u) => setDevServerUrl(u)} />
      ) : loaded.status === 'loading' ? (
        <div className="workspace-preview-message" role="status">正在读取…</div>
      ) : loaded.status === 'error' ? (
        <div className="workspace-preview-message" role="alert">
          {loaded.error} <button type="button" onClick={refresh}>重试</button>
        </div>
      ) : category === 'binary' ? (
        <BinaryInfoPane
          name={loaded.meta?.name ?? (activePath.split('/').pop() || activePath)}
          path={activePath}
          ext={ext}
          mime={loaded.meta?.mime}
          size={loaded.meta?.size}
          mtimeMs={loaded.meta?.mtimeMs}
          onOpenExternal={!loaded.legacyMode ? openExternal : undefined}
          onReveal={!loaded.legacyMode ? reveal : undefined}
        />
      ) : viewMode === 'source' ? (
        loaded.textError ? (
          <div className="workspace-preview-message" role="alert">{loaded.textError}</div>
        ) : loaded.textContent === undefined ? (
          <div className="workspace-preview-message" role="status">正在加载源码…</div>
        ) : (
          <CodeViewer file={activePath} content={loaded.textContent} initialLine={openLine} />
        )
      ) : category === 'html' ? (
        loaded.meta?.url ? (
          <WebPreviewPane
            url={loaded.meta.url}
            title={activePath}
            reloadKey={version}
            statusLeft="本地静态预览服务（127.0.0.1）· 支持相对资源与 ES Module"
            statusRight={formatFileSize(loaded.meta.size)}
          />
        ) : sandboxState.status === 'ready' && sandboxState.url ? (
          <WebPreviewPane
            url={sandboxState.url}
            title={activePath}
            reloadKey={version}
            statusLeft="沙箱渲染模式"
            statusRight={formatFileSize(loaded.textContent?.length)}
          />
        ) : (
          <CodeViewer file={activePath} content={loaded.textContent ?? ''} initialLine={openLine} />
        )
      ) : category === 'jsx' ? (
        sandboxState.status === 'compiling' || sandboxState.status === 'idle' ? (
          <div className="workspace-preview-message" role="status">正在离线编译组件沙箱…</div>
        ) : sandboxState.status === 'error' || !sandboxState.url ? (
          <div className="workspace-preview-message" role="alert">
            <div>单文件沙箱编译失败：{sandboxState.error}</div>
            <div className="pv-inline-actions">
              <button type="button" onClick={() => setDevServerMode(true)}>改用项目 Dev Server</button>
              <button type="button" onClick={() => setViewMode('source')}>返回源码</button>
            </div>
          </div>
        ) : (
          <WebPreviewPane
            url={sandboxState.url}
            title={activePath}
            reloadKey={version}
            statusLeft={`离线 React 18 沙箱${sandboxState.durationMs != null ? ` · 编译 ${sandboxState.durationMs} ms` : ''}`}
            statusRight="若依赖工程模块可切「Dev Server」"
          />
        )
      ) : (category === 'image' || category === 'svg') && loaded.imageUrl ? (
        <ImageLightbox
          src={loaded.imageUrl}
          alt={activePath}
          mime={loaded.imageMime || (category === 'svg' ? 'image/svg+xml' : 'image/png')}
          size={loaded.imageSize ?? loaded.meta?.size}
          siblings={loaded.meta?.siblingImages}
          currentPath={activePath}
          onSelectSibling={(nextPath) => setActivePath(nextPath)}
        />
      ) : category === 'markdown' ? (
        loaded.textError ? (
          <div className="workspace-preview-message" role="alert">{loaded.textError}</div>
        ) : (
          <MarkdownPreviewPane
            content={loaded.textContent ?? ''}
            filePath={activePath}
            baseUrl={loaded.meta?.baseUrl}
            size={loaded.meta?.size ?? loaded.textContent?.length}
            workdir={workdir}
            taskId={taskId}
            dockRootId={dockRootId}
            refreshKey={version}
          />
        )
      ) : category === 'pdf' && loaded.meta?.url ? (
        <PdfPreviewPane url={`${loaded.meta.url}?v=${version}`} title={activePath} size={loaded.meta.size} />
      ) : (category === 'video' || category === 'audio') && loaded.meta?.url ? (
        <MediaPreviewPane
          kind={category}
          url={`${loaded.meta.url}?v=${version}`}
          name={loaded.meta.name}
          mime={loaded.meta.mime}
          size={loaded.meta.size}
        />
      ) : category === 'csv' ? (
        loaded.textError ? (
          <div className="workspace-preview-message" role="alert">{loaded.textError}</div>
        ) : (
          <CsvTablePane
            content={loaded.textContent ?? ''}
            isTsv={ext === 'tsv'}
            size={loaded.meta?.size ?? loaded.textContent?.length}
          />
        )
      ) : category === 'json' ? (
        loaded.textError ? (
          <div className="workspace-preview-message" role="alert">{loaded.textError}</div>
        ) : (
          <JsonTreePane
            content={loaded.textContent ?? ''}
            isJsonl={ext === 'jsonl'}
            size={loaded.meta?.size ?? loaded.textContent?.length}
          />
        )
      ) : category === 'docx' && loaded.meta?.url ? (
        <DocxPreviewPane url={loaded.meta.url} size={loaded.meta.size} />
      ) : category === 'xlsx' && loaded.meta?.url ? (
        <XlsxPreviewPane url={loaded.meta.url} size={loaded.meta.size} />
      ) : (
        <CodeViewer file={activePath} content={loaded.textContent ?? ''} initialLine={openLine} />
      )}
    </section>
  )
}
