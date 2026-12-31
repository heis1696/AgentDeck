import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { AppWindow, ChevronLeft } from 'lucide-react'
import { bridge, fmtTime } from '../../../api'
import { PageHeader } from '../../../ui/PageHeader'
import { confirmDialog } from '../../../ui/Confirm'
import { EmptyState } from '../../../ui/EmptyState'
import { ui } from '../../../ui/interaction-center'
import type { ExternalBrowserSnapshot, ExternalEngine, ExternalEngineId, ExternalProxy } from '../../../../../shared/browser/external'
import { describeIpcError as describe } from '../ipc-error'
import { PROXY_LABEL, PROXY_MODES } from '../proxy-labels'
import { EnvironmentsSection } from './EnvironmentsSection'
import '../../../polish/private-browser.css'

const MB = 1024 * 1024
const toMb = (bytes?: number): number => Math.max(0, Math.round((bytes ?? 0) / MB))

/** 二级页的两块内容：默认落在无痕窗口；内置浏览器的不同入口指向不同面板 */
export type ExternalPanel = 'incognito' | 'fingerprint'

const PANELS: ReadonlyArray<{ id: ExternalPanel; title: string; desc: string }> = [
  { id: 'incognito', title: '无痕窗口', desc: '一次性的浏览器窗口，关闭后清除，不改指纹' },
  { id: 'fingerprint', title: '指纹环境', desc: '每个环境一套独立身份，可保留登录状态' }
]

/** 会话状态徽标：文案、颜色档（对应原型的 s-run / s-busy / s-clean / s-bad 四档） */
const SESSION_BADGE: Record<ExternalBrowserSnapshot['sessions'][number]['state'], { label: string; tone: 'run' | 'busy' | 'clean' | 'bad' }> = {
  starting: { label: '正在打开', tone: 'busy' },
  running: { label: '使用中', tone: 'run' },
  cleaning: { label: '正在清除', tone: 'busy' },
  closed: { label: '已关闭', tone: 'clean' },
  clean: { label: '已清除', tone: 'clean' },
  residue: { label: '未清完', tone: 'bad' },
  failed: { label: '启动失败', tone: 'bad' }
}

type ExternalApi = NonNullable<typeof bridge.privateBrowser>

/** 浏览器页里的二级页：无痕窗口 | 指纹环境两块切换（视觉基准 docs/preview/browser-split-v1.html） */
export function ExternalBrowserView({ onBack, initialPanel = 'incognito' }: {
  onBack?: () => void
  /** 打开时落在哪一块；从内置浏览器的不同入口进来会落在不同面板 */
  initialPanel?: ExternalPanel
} = {}) {
  const api = bridge?.privateBrowser as ExternalApi | undefined
  const [snapshot, setSnapshot] = useState<ExternalBrowserSnapshot | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [panel, setPanel] = useState<ExternalPanel>(initialPanel)
  const [selectedEngine, setSelectedEngine] = useState<ExternalEngineId | null>(null)
  const [proxyMode, setProxyMode] = useState<ExternalProxy['mode']>('system')
  const [proxyServer, setProxyServer] = useState('')
  const [launching, setLaunching] = useState(false)
  const [launchError, setLaunchError] = useState<string | null>(null)
  const [proxyError, setProxyError] = useState<string | null>(null)
  /** 会话行操作的独立进行中标记：只禁用该行的按钮 */
  const [busySessionIds, setBusySessionIds] = useState<ReadonlySet<string>>(() => new Set())
  const [sessionRowErrors, setSessionRowErrors] = useState<Readonly<Record<string, string>>>({})
  const tablistRef = useRef<HTMLDivElement>(null)

  // 推送先于 getState 落地时，迟到的 getState 整份作废：推送是主进程的最新事实
  const pushSeenRef = useRef(false)

  const load = useCallback(async () => {
    if (!api) return
    setLoading(true)
    try {
      const next = await api.getState()
      if (pushSeenRef.current) return
      setSnapshot(next)
      setLoadError(null)
    } catch (cause) {
      if (pushSeenRef.current) return
      setLoadError(describe(cause))
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    if (!api) return
    const off = api.onUpdated((next) => {
      pushSeenRef.current = true
      setSnapshot(next)
      setLoadError(null)
      setLoading(false)
    })
    void load()
    return () => { off() }
  }, [api, load])

  // 选中内核收敛：手动选择只要仍可用就不动；不可用/从未选过才改选第一个可用的——
  // 托管内核下载完成（变为可用）绝不抢走用户已经手动选中的内核
  const engines = snapshot?.engines ?? []
  useEffect(() => {
    setSelectedEngine((current) => {
      if (current && engines.some((engine) => engine.id === current && engine.available)) return current
      return engines.find((engine) => engine.available)?.id ?? null
    })
  }, [snapshot])

  const managed = snapshot?.managed
  const managedRow = engines.find((engine) => engine.kind === 'managed')
  const managedVisible = Boolean(managed && managed.supported && managedRow)
  const anyAvailable = engines.some((engine) => engine.available)
  const selectedAvailable = engines.some((engine) => engine.id === selectedEngine && engine.available)
  const proxyMissing = proxyMode === 'custom' && proxyServer.trim() === ''
  const launchBlocked = !selectedAvailable || proxyMissing

  const selectEngine = (id: ExternalEngineId): void => {
    if (!engines.some((engine) => engine.id === id && engine.available)) return
    setSelectedEngine(id)
  }

  /** 切换条支持左右方向键：焦点与选中一起走 */
  const onPanelKey = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (!delta) return
    event.preventDefault()
    const next = (index + delta + PANELS.length) % PANELS.length
    setPanel(PANELS[next].id)
    tablistRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
  }

  /** 托管内核动作（下载/取消/删除/重下）。删除走确认框；失败用 toast 呈现。 */
  const runEngineAction = async (action: 'install' | 'cancel' | 'remove'): Promise<void> => {
    if (!api) return
    try {
      if (action === 'install') await api.installEngine('ungoogled')
      else if (action === 'cancel') await api.cancelInstall('ungoogled')
      else {
        const ok = await confirmDialog({
          title: '删除托管的浏览器内核',
          body: '删除后再次使用需要重新下载（约 200 MB）。确认删除吗？',
          danger: true,
          confirmText: '删除'
        })
        if (!ok) return
        await api.removeEngine('ungoogled')
      }
    } catch (cause) {
      ui.toast.error(describe(cause))
    }
  }

  const launch = async (): Promise<void> => {
    if (!api || launching || launchBlocked) return
    const engineId = selectedEngine
    if (!engineId) return
    setLaunching(true)
    setLaunchError(null)
    setProxyError(null)
    try {
      const session = await api.launch({
        engineId,
        proxy: proxyMode === 'custom' ? { mode: 'custom', server: proxyServer.trim() } : { mode: proxyMode }
      })
      // 只补缺行：已有的行以推送为准，返回值可能比推送旧
      setSnapshot((current) => current && !current.sessions.some((item) => item.id === session.id)
        ? { ...current, sessions: [session, ...current.sessions] } : current)
    } catch (cause) {
      const message = describe(cause)
      // 主进程的入参校验错误是「代理地址…/代理设置无效」一类：归到输入框下方就地显示
      if (proxyMode === 'custom' && message.includes('代理')) setProxyError(message)
      else setLaunchError(message)
    } finally {
      setLaunching(false)
    }
  }

  /** 会话行动作（关闭并清除 / 重试清除）：各行独立禁用，失败就地显示在该行 */
  const runSessionAction = async (id: string, action: 'close' | 'retry'): Promise<void> => {
    if (!api || busySessionIds.has(id)) return
    setBusySessionIds((current) => new Set(current).add(id))
    setSessionRowErrors((current) => { const next = { ...current }; delete next[id]; return next })
    try {
      if (action === 'close') await api.close(id)
      else await api.retryCleanup(id)
    } catch (cause) {
      setSessionRowErrors((current) => ({ ...current, [id]: describe(cause) }))
    } finally {
      setBusySessionIds((current) => {
        const next = new Set(current)
        next.delete(id)
        return next
      })
    }
  }

  const content = () => {
    if (!api) return (
      <EmptyState
        icon={AppWindow}
        title="重启 AgentDeck 后可用"
        description="独立浏览器组件还没有随当前窗口加载，重启 AgentDeck 后即可使用。"
      />
    )
    if (loading && !snapshot && !loadError) {
      return <div className="pvb-loading" data-pvb-loading role="status">正在读取内核状态…</div>
    }
    if (loadError && !snapshot) {
      return (
        <div className="pvb-load-error" data-pvb-load-error role="alert">
          <p className="pvb-desc">读取内核状态失败：{loadError}</p>
          <button type="button" className="btn" data-pvb-load-retry onClick={() => void load()}>重试</button>
        </div>
      )
    }
    if (!snapshot) return null
    if (!snapshot.supported) {
      return <EmptyState icon={AppWindow} title="独立浏览器目前只支持 Windows" description="当前系统还没有对应的内核与清理方案。" />
    }

    const { recovery } = snapshot
    // 无痕面板还有窗口开着时，在「无痕窗口」标题旁点一个圆点
    const live = snapshot.sessions.some((session) => session.state === 'running')
    return <>
      {recovery && recovery.remaining > 0 && (
        <div className="pvb-notice" data-pvb-notice role="status">
          上次异常退出留下 {recovery.remaining} 个会话还没清掉，相关窗口关闭后会自动重试。
        </div>
      )}
      {recovery && recovery.remaining === 0 && recovery.removed > 0 && (
        <div className="pvb-notice" data-pvb-notice role="status">
          已清除上次异常退出留下的 {recovery.removed} 个会话
        </div>
      )}

      <div className="pvb-tabs" role="tablist" aria-label="独立浏览器" ref={tablistRef}>
        {PANELS.map((item, index) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={panel === item.id}
            tabIndex={panel === item.id ? 0 : -1}
            className={panel === item.id ? 'pvb-tab is-on' : 'pvb-tab'}
            data-pvb-tab={item.id}
            onClick={() => setPanel(item.id)}
            onKeyDown={(event) => onPanelKey(event, index)}
          >
            <strong>{item.title}{item.id === 'incognito' && live && <i className="pvb-dot-live" aria-hidden="true" />}</strong>
            <span>{item.desc}</span>
          </button>
        ))}
      </div>

      <div className="pvb-panel" role="tabpanel" data-pvb-panel={panel}>
        {panel === 'fingerprint' ? <EnvironmentsSection api={api} snapshot={snapshot} /> : <>
          <section className="pvb-section" data-pvb-engines>
            <h2 className="pvb-title">内核</h2>
            <div className="pvb-engines">
              {managedVisible && managedRow && managed && (
                <EngineRow
                  engine={managedRow}
                  selected={selectedEngine === managedRow.id}
                  onSelect={selectEngine}
                  managed={managed}
                  onAction={runEngineAction}
                />
              )}
              {engines.filter((engine) => engine.kind === 'local' && engine.available).map((engine) => (
                <EngineRow
                  key={engine.id}
                  engine={engine}
                  selected={selectedEngine === engine.id}
                  onSelect={selectEngine}
                />
              ))}
            </div>
          </section>

          <section className="pvb-section" data-pvb-network>
            <h2 className="pvb-title">网络</h2>
            <div className="pvb-row">
              <div className="pvb-seg" role="radiogroup" aria-label="网络方式">
                {PROXY_MODES.map((mode) => (
                  <label key={mode} className={proxyMode === mode ? 'is-on' : ''}>
                    <input
                      className="pvb-sr"
                      type="radio"
                      name="pvb-proxy"
                      value={mode}
                      data-pvb-proxy={mode}
                      checked={proxyMode === mode}
                      onChange={() => { setProxyMode(mode); setProxyError(null) }}
                    />
                    {PROXY_LABEL[mode]}
                  </label>
                ))}
              </div>
              {proxyMode === 'custom' && <input
                className="pvb-input"
                aria-label="代理地址"
                placeholder="socks5://127.0.0.1:7890"
                value={proxyServer}
                data-pvb-proxy-input
                onChange={(event) => { setProxyServer(event.target.value); setProxyError(null) }}
              />}
            </div>
            {proxyMode === 'custom' && <p className="pvb-hint">支持 http、https、socks5。代理连不上时网页会打不开，不会改走直连。</p>}
            {proxyMode === 'custom' && proxyError && <p className="pvb-desc err" data-pvb-proxy-error role="alert">{proxyError}</p>}
          </section>

          <section className="pvb-section">
            <div className="pvb-launch">
              <button
                type="button"
                className="btn primary"
                data-pvb-launch
                disabled={launchBlocked || launching}
                onClick={() => void launch()}
              >
                {launching ? '正在打开' : '打开无痕窗口'}
              </button>
              <p className="pvb-hint">
                {!anyAvailable
                  ? '还没有可用的内核，请先下载内核。'
                  : '关闭窗口后清除本次浏览数据。退出 AgentDeck 会一并关闭。'}
              </p>
            </div>
            {launchError && <p className="pvb-desc err" data-pvb-launch-error role="alert">{launchError}</p>}
            <details className="pvb-limits">
              <summary>哪些痕迹清不掉</summary>
              <ul>
                <li>你下载保存的文件会留在电脑上</li>
                <li>网站、网络运营商或代理服务商仍能看到各自经手的访问</li>
                <li>Windows 可能保留 DNS 缓存和程序运行记录</li>
                <li>登录账号后，网站能认出你</li>
              </ul>
            </details>
          </section>

          <section className="pvb-section" data-pvb-sessions>
            <h2 className="pvb-title">本次打开的窗口</h2>
            {snapshot.sessions.length ? <ul className="pvb-list">
              {snapshot.sessions.map((session) => (
                <SessionRow
                  key={session.id}
                  session={session}
                  busy={busySessionIds.has(session.id)}
                  error={sessionRowErrors[session.id] ?? null}
                  onAction={runSessionAction}
                />
              ))}
            </ul> : <p className="pvb-hint">还没有打开过。这份列表在退出 AgentDeck 后清空。</p>}
          </section>
        </>}
      </div>
    </>
  }

  const tabbed = Boolean(api && snapshot?.supported)
  return <div className="psh-page" data-pvb-page>
    <PageHeader title="独立浏览器" icon={<AppWindow size={16} />}
      actions={onBack && <button type="button" className="btn" data-pvb-back onClick={onBack}><ChevronLeft size={14} aria-hidden="true" />返回浏览器</button>} />
    <div className="psh-body">
      <div className={tabbed ? 'pvb-body is-tabbed' : 'pvb-body'} data-pvb-body>{content()}</div>
    </div>
  </div>
}

/** 代理模式的会话副文案时间轴：进行中没有结束时间就不拼「至」 */
function sessionSubtitle(session: ExternalBrowserSnapshot['sessions'][number]): string {
  const proxy = PROXY_LABEL[session.proxyMode]
  const started = fmtTime(session.startedAt)
  const ended = session.endedAt ? fmtTime(session.endedAt) : null
  const span = ended ? `${started} 至 ${ended}` : `${started} 打开`
  return `${span} · ${proxy}`
}

/** 残留原因不只是文件占用（也可能是仍有进程或无法确认），优先显示主进程给的原因 */
function residueText(session: ExternalBrowserSnapshot['sessions'][number]): string {
  const count = session.leftoverFiles ?? 0
  if (!session.error) return `还有 ${count} 个文件被占用，没能删除`
  return count ? `${session.error}（剩余 ${count} 个文件）` : session.error
}

function SessionRow({ session, busy, error, onAction }: {
  session: ExternalBrowserSnapshot['sessions'][number]
  busy: boolean
  error: string | null
  onAction: (id: string, action: 'close' | 'retry') => void
}) {
  const badge = SESSION_BADGE[session.state]
  const subtitle = session.state === 'failed'
    ? session.error ?? '浏览器未能启动，请重试或换一个内核。'
    : session.state === 'residue'
      ? residueText(session)
      : sessionSubtitle(session)
  return <li className="pvb-item" data-pvb-session={session.id}>
    <span className={`pvb-state s-${badge.tone}`} data-pvb-session-state={session.state}>{badge.label}</span>
    <div>
      <div>{session.engineName}</div>
      <div className="pvb-desc">{subtitle}</div>
      {error && (session.state === 'running' || session.state === 'residue') && <div className="pvb-desc err" data-pvb-session-error role="alert">{error}</div>}
    </div>
    {session.state === 'running' && <button type="button" className="btn" data-pvb-session-close disabled={busy} onClick={() => onAction(session.id, 'close')}>关闭并清除</button>}
    {session.state === 'residue' && <button type="button" className="btn" data-pvb-session-retry disabled={busy} onClick={() => onAction(session.id, 'retry')}>重试清除</button>}
  </li>
}

/** 单个内核行：managed 行的状态机（下载/进度/校验/解压/删除/失败）在这里收敛 */
function EngineRow({ engine, selected, onSelect, managed, onAction }: {
  engine: ExternalEngine
  selected: boolean
  onSelect: (id: ExternalEngineId) => void
  managed?: ExternalBrowserSnapshot['managed']
  onAction?: (action: 'install' | 'cancel' | 'remove') => void
}) {
  const isManaged = engine.kind === 'managed' && managed !== undefined
  const state = managed?.state ?? 'ready'
  const desc: { text: string; err?: boolean; progress?: { received: number; total: number } } = isManaged
    ? state === 'downloading'
      ? { text: `正在下载 ${toMb(managed?.receivedBytes)} / ${toMb(managed?.downloadBytes)} MB`, progress: { received: toMb(managed?.receivedBytes), total: toMb(managed?.downloadBytes) } }
      : state === 'verifying'
        ? { text: '正在校验' }
        : state === 'extracting'
          ? { text: '正在解压' }
          : state === 'failed'
            ? { text: managed?.error ?? '下载失败', err: true }
            : engine.available
              ? { text: '不含 Google 服务。由 AgentDeck 下载并校验' }
              : { text: `不含 Google 服务。需下载 ${toMb(managed?.downloadBytes)} MB` }
    : engine.id === 'edge'
      ? { text: '本机已安装。会连接微软，并把访问的网址送去做安全检查' }
      : engine.id === 'chrome'
        ? { text: '本机已安装。可能向谷歌发送使用数据' }
        : { text: '本机已安装。自带广告和跟踪拦截' }

  const action = isManaged
    ? state === 'absent' || state === 'failed' ? { key: 'install' as const, label: state === 'failed' ? '重新下载' : '下载' }
      : state === 'downloading' ? { key: 'cancel' as const, label: '取消' }
        : state === 'ready' ? { key: 'remove' as const, label: '删除' }
          : null
    : null

  const available = engine.available
  return <label
    className={`pvb-engine ${selected ? 'is-on' : ''} ${available ? '' : 'is-off'}`}
    data-pvb-engine={engine.id}
  >
    <input
      className="pvb-sr"
      type="radio"
      name="pvb-engine"
      value={engine.id}
      data-pvb-engine-radio={engine.id}
      checked={selected}
      disabled={!available}
      onChange={() => onSelect(engine.id)}
    />
    <span className="pvb-dot" aria-hidden="true" />
    <span>
      <span className="pvb-name">{engine.name}</span>
      {engine.version && <span className="pvb-ver">{engine.version}</span>}
      <div className={`pvb-desc ${desc.err ? 'err' : ''}`} data-pvb-engine-desc={engine.id}>{desc.text}</div>
      {desc.progress && managed && (
        <div className="pvb-bar" data-pvb-progress role="progressbar"
          aria-label="内核下载进度"
          aria-valuemin={0}
          aria-valuemax={desc.progress.total}
          aria-valuenow={desc.progress.received}
        >
          <i style={{ width: `${Math.min(100, Math.round((desc.progress.received / Math.max(1, desc.progress.total)) * 100))}%` }} />
        </div>
      )}
    </span>
    {action && onAction && <button
      type="button"
      className="btn"
      data-pvb-engine-action={action.key}
      onClick={(event) => { event.preventDefault(); event.stopPropagation(); void onAction(action.key) }}
    >{action.label}</button>}
  </label>
}
