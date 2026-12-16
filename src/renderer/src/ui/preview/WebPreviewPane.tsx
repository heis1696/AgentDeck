import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { AlertCircle, Monitor, Play, RotateCw, Smartphone, Square, Tablet, Terminal } from 'lucide-react'
import {
  onWorkspaceDevServerUpdated,
  workspaceDevServerDetect,
  workspaceDevServerStart,
  workspaceDevServerStatus,
  workspaceDevServerStop,
  type DevServerDetection,
  type DevServerState
} from '../../api'
import { ui } from '../interaction-center'

export type ViewportPreset = 'auto' | 'desktop' | 'tablet' | 'mobile'

interface ConsoleEntry {
  id: number
  level: 'error' | 'warn'
  text: string
  source?: string
  line?: number
  at: string
}

function withBridgeQuery(rawUrl: string, channel: string, cacheBust: number): string {
  try {
    const u = new URL(rawUrl)
    if (u.hostname === '127.0.0.1' && (u.pathname.startsWith('/w/') || u.pathname.startsWith('/s/'))) {
      u.searchParams.set('__ad_bridge', '1')
      u.searchParams.set('ch', channel)
      u.searchParams.set('_r', String(cacheBust))
      return u.href
    }
    return rawUrl
  } catch {
    return rawUrl
  }
}

export function WebPreviewPane({
  url,
  title,
  reloadKey = 0,
  statusLeft,
  statusRight,
  showUrlBar = true
}: {
  url: string
  title: string
  reloadKey?: number
  statusLeft?: string
  statusRight?: string
  showUrlBar?: boolean
}) {
  const channel = useId().replace(/[^a-zA-Z0-9_-]/g, '') || 'adpv'
  const [viewport, setViewport] = useState<ViewportPreset>('auto')
  const [localReload, setLocalReload] = useState(0)
  const [consoleEntries, setConsoleEntries] = useState<ConsoleEntry[]>([])
  const [consoleOpen, setConsoleOpen] = useState(false)
  const seqRef = useRef(0)

  const iframeSrc = useMemo(
    () => withBridgeQuery(url, channel, reloadKey * 1000 + localReload),
    [url, channel, reloadKey, localReload]
  )

  useEffect(() => {
    setConsoleEntries([])
  }, [url, reloadKey, localReload])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as {
        __adPreview?: boolean
        channel?: string
        level?: string
        text?: string
        source?: string
        line?: number
      } | null
      if (!data || !data.__adPreview || data.channel !== channel) return
      const level = data.level === 'warn' ? 'warn' : 'error'
      const now = new Date()
      const at = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`
      setConsoleEntries((prev) => [
        ...prev.slice(-99),
        { id: ++seqRef.current, level, text: String(data.text ?? ''), source: data.source, line: data.line, at }
      ])
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [channel])

  const errorCount = consoleEntries.filter((e) => e.level === 'error').length
  const warnCount = consoleEntries.length - errorCount

  return (
    <div className="pv-web-root">
      {showUrlBar && (
        <div className="pv-subbar">
          <span className="pv-url" title={url}>{url}</span>
          <div className="pv-viewport-group" role="group" aria-label="视口宽度">
            <button type="button" aria-pressed={viewport === 'auto'} onClick={() => setViewport('auto')} title="自适应宽度">自适应</button>
            <button type="button" aria-pressed={viewport === 'desktop'} onClick={() => setViewport('desktop')} title="桌面宽屏 1280px" aria-label="桌面视口"><Monitor size={12} aria-hidden="true" /></button>
            <button type="button" aria-pressed={viewport === 'tablet'} onClick={() => setViewport('tablet')} title="平板视口 768px" aria-label="平板视口"><Tablet size={12} aria-hidden="true" /></button>
            <button type="button" aria-pressed={viewport === 'mobile'} onClick={() => setViewport('mobile')} title="手机视口 390px" aria-label="手机视口"><Smartphone size={12} aria-hidden="true" /></button>
          </div>
          <button type="button" onClick={() => setLocalReload((v) => v + 1)} title="重新加载页面" aria-label="重新加载页面">
            <RotateCw size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={errorCount > 0 ? 'pv-console-trigger is-error' : 'pv-console-trigger'}
            aria-pressed={consoleOpen}
            onClick={() => setConsoleOpen((v) => !v)}
            title="切换运行期控制台日志"
          >
            <AlertCircle size={12} aria-hidden="true" />
            <span>{errorCount > 0 ? `${errorCount} 错误` : warnCount > 0 ? `${warnCount} 警告` : '控制台'}</span>
          </button>
        </div>
      )}
      <div className={`pv-web-stage is-${viewport}`}>
        <iframe
          key={iframeSrc}
          className={`pv-web-frame is-${viewport}`}
          src={iframeSrc}
          title={title}
          sandbox="allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-same-origin"
          referrerPolicy="no-referrer"
        />
      </div>
      {consoleOpen && (
        <div className="pv-console-drawer" role="region" aria-label="页面控制台">
          <div className="pv-console-head">
            <span>页面控制台（{consoleEntries.length} 条）</span>
            <button type="button" onClick={() => setConsoleEntries([])}>清空</button>
          </div>
          <div className="pv-console-list">
            {consoleEntries.length === 0 ? (
              <div className="pv-console-empty">当前页面无报错或警告。</div>
            ) : (
              consoleEntries.map((item) => (
                <div key={item.id} className={`pv-console-row is-${item.level}`}>
                  <span className="pv-console-time">{item.at}</span>
                  <span className="pv-console-text">{item.text}</span>
                  {item.line ? <span className="pv-console-loc">L{item.line}</span> : null}
                </div>
              ))
            )}
          </div>
        </div>
      )}
      {(statusLeft || statusRight) && (
        <footer className="workspace-preview-status">
          <span>{statusLeft ?? ''}</span>
          <span>{statusRight ?? ''}</span>
        </footer>
      )}
    </div>
  )
}

function normalizeWorkdirKey(dir: string): string {
  return dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function DevServerPreviewPane({
  workdir,
  onUrlReady
}: {
  workdir: string
  onUrlReady?: (url: string | undefined) => void
}) {
  const [detection, setDetection] = useState<DevServerDetection | null>(null)
  const [selectedScript, setSelectedScript] = useState('')
  const [state, setState] = useState<DevServerState>({ workdir, status: 'idle', logs: [] })
  const [busy, setBusy] = useState(false)
  const [logsOpen, setLogsOpen] = useState(true)
  const [reloadKey, setReloadKey] = useState(0)
  const logEndRef = useRef<HTMLDivElement>(null)
  const onUrlReadyRef = useRef(onUrlReady)
  onUrlReadyRef.current = onUrlReady

  useEffect(() => {
    let active = true
    const targetKey = normalizeWorkdirKey(workdir)
    void workspaceDevServerDetect(workdir).then((res) => {
      if (!active) return
      setDetection(res)
      const rec = res.scripts.find((s) => s.recommended) ?? res.scripts[0]
      if (rec) setSelectedScript((cur) => cur || rec.name)
    })
    void workspaceDevServerStatus(workdir).then((st) => {
      if (!active) return
      setState(st)
      if (st.url && st.status === 'running') {
        setLogsOpen(false)
        onUrlReadyRef.current?.(st.url)
      }
    })
    const off = onWorkspaceDevServerUpdated((next) => {
      if (normalizeWorkdirKey(next.workdir) !== targetKey) return
      setState(next)
      if (next.status === 'running' && next.url) {
        onUrlReadyRef.current?.(next.url)
      } else if (next.status === 'stopped' || next.status === 'error') {
        onUrlReadyRef.current?.(undefined)
      }
    })
    return () => { active = false; off() }
  }, [workdir])

  useEffect(() => {
    if (logsOpen) logEndRef.current?.scrollIntoView({ block: 'end' })
  }, [state.logs.length, logsOpen])

  const start = async () => {
    if (!selectedScript || busy) return
    setBusy(true)
    setLogsOpen(true)
    try {
      const next = await workspaceDevServerStart(workdir, selectedScript)
      setState(next)
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '启动预览服务失败')
    } finally {
      setBusy(false)
    }
  }

  const stop = async () => {
    if (busy) return
    setBusy(true)
    try {
      const next = await workspaceDevServerStop(workdir)
      setState(next)
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '停止预览服务失败')
    } finally {
      setBusy(false)
    }
  }

  const isActive = state.status === 'starting' || state.status === 'running'
  const chosenScript = detection?.scripts.find((s) => s.name === selectedScript)

  return (
    <div className="pv-dev-root">
      <div className="pv-dev-bar">
        <span className={`pv-dev-dot is-${state.status}`} aria-hidden="true" />
        <span className="pv-dev-label">
          {state.status === 'running'
            ? `${state.framework ?? 'Dev Server'} 运行中`
            : state.status === 'starting'
              ? '正在启动编译服务…'
              : state.status === 'error'
                ? '服务异常退出'
                : '前端工程实时编译预览'}
        </span>
        {detection && detection.scripts.length > 0 && (
          <select
            className="pv-dev-select"
            aria-label="选择启动脚本"
            value={selectedScript}
            disabled={isActive || busy}
            onChange={(e) => setSelectedScript(e.target.value)}
          >
            {detection.scripts.map((s) => (
              <option key={s.name} value={s.name}>
                {detection.packageManager} run {s.name}{s.recommended ? '（推荐）' : ''}
              </option>
            ))}
          </select>
        )}
        {!isActive ? (
          <button
            type="button"
            className="pv-btn-primary"
            disabled={!selectedScript || busy}
            onClick={() => void start()}
            title="由你确认后在当前工作区启动前端开发服务器"
          >
            <Play size={12} aria-hidden="true" />
            <span>启动并预览</span>
          </button>
        ) : (
          <>
            <button type="button" onClick={() => setReloadKey((v) => v + 1)} title="刷新预览">
              <RotateCw size={12} aria-hidden="true" />
            </button>
            <button type="button" className="pv-btn-danger" disabled={busy} onClick={() => void stop()}>
              <Square size={11} aria-hidden="true" />
              <span>停止</span>
            </button>
          </>
        )}
        <button type="button" aria-pressed={logsOpen} onClick={() => setLogsOpen((v) => !v)} title="展开/收起服务日志">
          <Terminal size={12} aria-hidden="true" />
          <span>日志 ({state.logs.length})</span>
        </button>
      </div>

      {state.url ? (
        <WebPreviewPane
          url={state.url}
          title={`${state.framework ?? 'Dev Server'} 实时预览`}
          reloadKey={reloadKey}
          statusLeft={`${state.command ?? ''}${state.pid ? ` · PID ${state.pid}` : ''}`}
          statusRight={state.status === 'running' ? 'HMR 就绪' : state.status}
        />
      ) : (
        <div className="pv-dev-empty">
          {detection && !detection.hasPackageJson ? (
            <p>当前工作区根目录未找到 <code>package.json</code>，无法探测前端 Dev Server 脚本。</p>
          ) : detection && detection.scripts.length === 0 ? (
            <p><code>package.json</code> 中未发现 <code>dev / start / serve / preview</code> 类脚本。</p>
          ) : (
            <>
              <p>点击上方<strong>「启动并预览」</strong>以显式授权运行项目自身的开发服务器，AgentDeck 将自动识别本地端口并在分屏内渲染编译后的实时网页（支持 HMR 热更新）。</p>
              {chosenScript && (
                <div className="pv-dev-cmd">
                  <span>将执行：</span>
                  <code>{detection?.packageManager} run {chosenScript.name}</code>
                  <span className="pv-dev-raw">({chosenScript.command})</span>
                </div>
              )}
              {state.error && <div className="pv-dev-err">{state.error}</div>}
            </>
          )}
        </div>
      )}

      {logsOpen && (
        <div className="pv-dev-logs" role="log" aria-label="Dev Server 终端日志">
          {state.logs.length === 0 ? (
            <div className="pv-console-empty">尚未启动，启动后将在此显示编译与端口日志。</div>
          ) : (
            state.logs.map((line, idx) => <div key={idx} className="pv-dev-log-line">{line}</div>)
          )}
          <div ref={logEndRef} />
        </div>
      )}
    </div>
  )
}
