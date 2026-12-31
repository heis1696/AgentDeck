import { useId, useMemo, useState, type FormEvent } from 'react'
import { Plus } from 'lucide-react'
import {
  FINGERPRINT_LANGUAGES, PRIVATE_ENVIRONMENT_NAME_MAX, PRIVATE_ENVIRONMENTS_MAX,
  type FingerprintBrand, type FingerprintLanguage, type PrivateBrowserApi, type PrivateBrowserSnapshot,
  type PrivateEnvironmentInput, type PrivateEnvironmentView, type PrivateProxy, type PrivateSessionState
} from '../../../../shared/private-browser'
import { fmtTime } from '../../api'
import { confirmDialog } from '../../ui/Confirm'
import { describeIpcError } from './ipc-error'

const BRANDS: Record<FingerprintBrand, string> = { chrome: 'Chrome', edge: 'Edge' }
const PROXIES: Record<PrivateProxy['mode'], string> = { system: '跟随系统代理', direct: '直连', custom: '指定代理' }
const BUSY: Partial<Record<PrivateSessionState, string>> = { starting: '正在打开', running: '使用中', cleaning: '正在关闭' }
const EMPTY: PrivateEnvironmentInput = { name: '', brand: 'chrome', timezone: null, language: null, proxy: { mode: 'system' }, keepData: true }

const languageNames = new Intl.DisplayNames(['zh-CN'], { type: 'language' })
const languageLabel = (code: string): string => `${languageNames.of(code) ?? code}（${code}）`

function summary(item: PrivateEnvironmentView): string {
  return [
    BRANDS[item.brand],
    item.timezone ?? '本机时区',
    item.language ?? '本机语言',
    PROXIES[item.proxy.mode],
    item.keepData ? '保留数据' : '关闭即清除',
    ...(item.lastOpenedAt ? [`上次打开 ${fmtTime(item.lastOpenedAt)}`] : [])
  ].join(' · ')
}

/** 指纹环境列表与编辑表单 */
export function EnvironmentsSection({ api, snapshot }: { api: PrivateBrowserApi; snapshot: PrivateBrowserSnapshot }) {
  /** 'new' = 新建；其余为正在编辑的环境 id */
  const [editing, setEditing] = useState<string | null>(null)
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})
  const { environments, environmentsError, fingerprint } = snapshot

  const run = async (id: string, action: () => Promise<unknown>): Promise<void> => {
    if (busy.has(id)) return
    setBusy((current) => new Set(current).add(id))
    setErrors(({ [id]: _cleared, ...rest }) => rest)
    try {
      await action()
    } catch (cause) {
      setErrors((current) => ({ ...current, [id]: describeIpcError(cause) }))
    } finally {
      setBusy((current) => { const next = new Set(current); next.delete(id); return next })
    }
  }

  const save = async (id: string, input: PrivateEnvironmentInput): Promise<void> => {
    const previous = environments.find((item) => item.id === id)
    if (previous?.keepData && !input.keepData && !await confirmDialog({
      title: '改为关闭即清除',
      body: `「${previous.name}」已保存的 Cookie 和登录状态会立即清除。`,
      danger: true, confirmText: '清除并保存'
    })) return
    if (previous) await api.updateEnvironment(id, input)
    else await api.createEnvironment(input)
    setEditing(null)
  }

  const renew = async (item: PrivateEnvironmentView): Promise<void> => {
    if (!await confirmDialog({
      title: '换一套指纹',
      body: item.hasData
        ? `「${item.name}」会换成新的指纹，换掉的不能找回。已保存的 Cookie 还在，登录过的网站仍能认出你；要完全分开，请同时清空数据。`
        : `「${item.name}」会换成新的指纹，换掉的不能找回。`,
      confirmText: '换指纹'
    })) return
    await run(item.id, () => api.renewFingerprint(item.id))
  }

  const clear = async (item: PrivateEnvironmentView): Promise<void> => {
    if (!await confirmDialog({
      title: '清空数据', body: `会清除「${item.name}」的 Cookie、登录状态和历史记录，指纹和设置不变。`, danger: true, confirmText: '清空'
    })) return
    await run(item.id, () => api.clearEnvironment(item.id))
  }

  const remove = async (item: PrivateEnvironmentView): Promise<void> => {
    if (!await confirmDialog({
      title: '删除环境', body: `「${item.name}」的设置、指纹和浏览数据都会删除，不能恢复。`, danger: true, confirmText: '删除'
    })) return
    await run(item.id, () => api.removeEnvironment(item.id))
  }

  const ready = fingerprint.state === 'ready'
  return <section className="pvb-section" data-pvb-environments>
    <div className="pvb-head">
      <h2 className="pvb-title">指纹环境</h2>
      <button type="button" className="btn" data-pvb-env-new onClick={() => setEditing('new')}
        disabled={editing === 'new' || !!environmentsError || environments.length >= PRIVATE_ENVIRONMENTS_MAX}>
        <Plus size={14} aria-hidden="true" />新建环境
      </button>
    </div>
    <p className="pvb-hint">每个环境有自己的指纹、代理、时区、语言和登录状态，在单独的窗口里打开。同一个环境每次打开，指纹都一样。</p>
    <KernelRow api={api} status={fingerprint} />
    {environmentsError && <p className="pvb-desc err" role="alert" data-pvb-env-broken>{environmentsError}</p>}
    {editing === 'new' && <EnvironmentForm initial={EMPTY} onCancel={() => setEditing(null)} onSave={(input) => save('new', input)} />}
    {environments.length > 0 && <ul className="pvb-list">
      {environments.map((item) => {
        if (editing === item.id) {
          return <li key={item.id} className="pvb-env-edit">
            <EnvironmentForm initial={item} onCancel={() => setEditing(null)} onSave={(input) => save(item.id, input)} />
          </li>
        }
        const state = item.session?.state
        const active = !!state && state in BUSY
        const working = busy.has(item.id)
        const problem = errors[item.id] ?? (state === 'failed' || state === 'residue' ? item.session?.error : undefined)
        const idle = !active && !working && state !== 'residue'
        return <li key={item.id} className="pvb-env" data-pvb-env={item.id}>
          <div className="pvb-env-main">
            <div>
              <span className="pvb-name">{item.name}</span>
              {active && <span className={`pvb-state ${state === 'running' ? 's-run' : 's-busy'}`} data-pvb-env-state>{BUSY[state]}</span>}
            </div>
            <div className="pvb-desc">{summary(item)}</div>
            {problem && <div className="pvb-desc err" role="alert" data-pvb-env-error>{problem}</div>}
          </div>
          <div className="pvb-env-actions">
            {state === 'residue'
              ? <button type="button" className="btn" disabled={working} onClick={() => void run(item.id, () => api.retryCleanup(item.id))}>重试</button>
              : active
                ? <button type="button" className="btn" disabled={working || state !== 'running'} onClick={() => void run(item.id, () => api.close(item.id))}>关闭</button>
                : <button type="button" className="btn primary" disabled={working || !ready} title={ready ? undefined : '请先下载指纹内核'}
                  onClick={() => void run(item.id, () => api.launchEnvironment(item.id))}>打开</button>}
            <button type="button" className="btn" disabled={!idle} onClick={() => setEditing(item.id)}>编辑</button>
            <button type="button" className="btn" disabled={!idle} onClick={() => void renew(item)}>换指纹</button>
            {item.hasData && <button type="button" className="btn" disabled={!idle} onClick={() => void clear(item)}>清空数据</button>}
            <button type="button" className="btn" disabled={!idle} onClick={() => void remove(item)}>删除</button>
          </div>
        </li>
      })}
    </ul>}
    {!environments.length && editing !== 'new' && !environmentsError && <p className="pvb-hint">还没有环境。</p>}
    <details className="pvb-limits">
      <summary>指纹能改什么，不能改什么</summary>
      <ul>
        <li>会改：显卡型号、处理器核心数、内存、音频特征，以及你选的品牌、时区和语言</li>
        <li>部分会改：画布特征。文字加图形的常见检测画法会变，单独的文字或色块在各环境里相同</li>
        <li>不会改：屏幕分辨率、显示缩放和 Windows 系统。它们与本机一致，网站仍能看到</li>
        <li>公网 IP 取决于代理。时区和语言要与代理所在地一致，否则更容易被注意到</li>
        <li>在不同环境里登录同一个账号，网站会把它们联系起来。没有办法保证完全不被识别</li>
      </ul>
    </details>
  </section>
}

function KernelRow({ api, status }: { api: PrivateBrowserApi; status: PrivateBrowserSnapshot['fingerprint'] }) {
  const [error, setError] = useState<string | null>(null)
  if (!status.supported) return <p className="pvb-desc err" data-pvb-kernel>当前电脑的处理器架构没有可用的指纹内核。</p>
  const act = async (action: () => Promise<void>): Promise<void> => {
    setError(null)
    try { await action() } catch (cause) { setError(describeIpcError(cause)) }
  }
  const mb = (bytes = 0): number => Math.round(bytes / 1024 / 1024)
  const total = mb(status.downloadBytes)
  const received = mb(status.receivedBytes)
  const remove = async (): Promise<void> => {
    if (!await confirmDialog({ title: '删除指纹内核', body: `删除后要重新下载（约 ${total} MB）才能打开环境。环境和数据不受影响。`, danger: true, confirmText: '删除' })) return
    await act(() => api.removeEngine('fingerprint'))
  }
  const text = {
    absent: `打开环境需要专用内核 fingerprint-chromium，约 ${total} MB。它由第三方编译，这个版本的源码还没有公开。`,
    failed: status.error ?? '下载失败',
    downloading: `正在下载内核 ${received} / ${total} MB`,
    verifying: '正在校验内核',
    extracting: '正在解压内核',
    ready: `内核 fingerprint-chromium ${status.version}`
  }[status.state]
  return <div className="pvb-kernel" data-pvb-kernel={status.state}>
    <div>
      <div className={`pvb-desc ${status.state === 'failed' ? 'err' : ''}`}>{text}</div>
      {status.state === 'downloading' && <div className="pvb-bar" role="progressbar" aria-label="内核下载进度" aria-valuemin={0} aria-valuemax={total} aria-valuenow={received}>
        <i style={{ width: `${Math.min(100, Math.round(received / Math.max(1, total) * 100))}%` }} />
      </div>}
      {error && <div className="pvb-desc err" role="alert">{error}</div>}
    </div>
    {(status.state === 'absent' || status.state === 'failed') && <button type="button" className="btn primary" onClick={() => void act(() => api.installEngine('fingerprint'))}>{status.state === 'failed' ? '重新下载' : '下载内核'}</button>}
    {status.state === 'downloading' && <button type="button" className="btn" onClick={() => void act(() => api.cancelInstall('fingerprint'))}>取消</button>}
    {status.state === 'ready' && <button type="button" className="btn" onClick={() => void remove()}>删除内核</button>}
  </div>
}

function EnvironmentForm({ initial, onSave, onCancel }: {
  initial: PrivateEnvironmentInput
  onSave: (input: PrivateEnvironmentInput) => Promise<void>
  onCancel: () => void
}) {
  const id = useId()
  const [name, setName] = useState(initial.name)
  const [brand, setBrand] = useState(initial.brand)
  const [timezone, setTimezone] = useState(initial.timezone ?? '')
  const [language, setLanguage] = useState<string>(initial.language ?? '')
  const [mode, setMode] = useState(initial.proxy.mode)
  const [server, setServer] = useState(initial.proxy.mode === 'custom' ? initial.proxy.server : '')
  const [keepData, setKeepData] = useState(initial.keepData)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const zones = useMemo(() => Intl.supportedValuesOf('timeZone'), [])

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (saving) return
    setSaving(true)
    setError(null)
    try {
      await onSave({
        name: name.trim(), brand, timezone: timezone.trim() || null, language: (language || null) as FingerprintLanguage | null,
        proxy: mode === 'custom' ? { mode, server: server.trim() } : { mode }, keepData
      })
    } catch (cause) {
      setError(describeIpcError(cause))
    } finally {
      setSaving(false)
    }
  }

  return <form className="pvb-form" data-pvb-env-form onSubmit={(event) => void submit(event)}>
    <label htmlFor={`${id}n`}>名称</label>
    <input id={`${id}n`} className="pvb-input" autoFocus maxLength={PRIVATE_ENVIRONMENT_NAME_MAX} value={name} onChange={(event) => setName(event.target.value)} />
    <label htmlFor={`${id}b`}>浏览器品牌</label>
    <select id={`${id}b`} className="pvb-input" value={brand} onChange={(event) => setBrand(event.target.value as FingerprintBrand)}>
      {(Object.keys(BRANDS) as FingerprintBrand[]).map((key) => <option key={key} value={key}>{BRANDS[key]}</option>)}
    </select>
    <label htmlFor={`${id}p`}>网络</label>
    <div className="pvb-form-cell">
      <select id={`${id}p`} className="pvb-input" value={mode} onChange={(event) => setMode(event.target.value as PrivateProxy['mode'])}>
        {(Object.keys(PROXIES) as Array<PrivateProxy['mode']>).map((key) => <option key={key} value={key}>{PROXIES[key]}</option>)}
      </select>
      {mode === 'custom' && <>
        <input className="pvb-input" aria-label="代理地址" placeholder="socks5://127.0.0.1:7890" autoComplete="off" spellCheck={false}
          value={server} onChange={(event) => setServer(event.target.value)} />
        <p className="pvb-hint">支持 http、https、socks5，不支持账号密码。地址会保存在本机。代理连不上时不会改走直连。</p>
      </>}
    </div>
    <label htmlFor={`${id}t`}>时区</label>
    <select id={`${id}t`} className="pvb-input" value={timezone} onChange={(event) => setTimezone(event.target.value)}>
      <option value="">与本机相同</option>
      {timezone && !zones.includes(timezone) && <option value={timezone}>{timezone}</option>}
      {zones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
    </select>
    <label htmlFor={`${id}l`}>语言</label>
    <select id={`${id}l`} className="pvb-input" value={language} onChange={(event) => setLanguage(event.target.value)}>
      <option value="">与本机相同</option>
      {FINGERPRINT_LANGUAGES.map((code) => <option key={code} value={code}>{languageLabel(code)}</option>)}
    </select>
    <span>数据</span>
    <label className="pvb-check">
      <input type="checkbox" checked={keepData} onChange={(event) => setKeepData(event.target.checked)} />
      <span>关闭后保留 Cookie 和登录状态</span>
    </label>
    <div className="pvb-form-actions">
      {error && <p className="pvb-desc err" role="alert" data-pvb-env-form-error>{error}</p>}
      <button type="submit" className="btn primary" disabled={saving || !name.trim() || (mode === 'custom' && !server.trim())}>{saving ? '正在保存' : '保存'}</button>
      <button type="button" className="btn" disabled={saving} onClick={onCancel}>取消</button>
    </div>
  </form>
}
