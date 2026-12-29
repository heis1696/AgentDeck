import { platformSupport } from '../../../shared/platform-support'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Activity, CheckCircle2, Cpu, Download, LoaderCircle, RefreshCw, Server, XCircle } from 'lucide-react'
import { bridge, runtimeCheckUpdates, runtimeUpdate, runtimeInstall, runtimeInstallSpecs, runtimeSnapshot, type AgentInfo } from '../api'
import { ui } from '../ui/interaction-center'
import type { RuntimeInstallResult, RuntimeInstallSpecInfo, RuntimeUpdateInfo, RuntimeUpdateResult } from '../../../shared/contracts'
import type { BackendId } from '../../../shared/types'
import { PageHeader } from '../ui/PageHeader'
import { EmptyState } from '../ui/EmptyState'
import type { RuntimeSnapshot } from '../../../shared/types'

/** 把「未知」和「已探测为 0」分开：没有成功快照时计数一律显示破折号 */
const UNKNOWN = '—'

function capabilityNote(snapshot: RuntimeSnapshot) {
  if (snapshot.health !== 'online' || !snapshot.platform) return null
  const backend = snapshot.backend
  if (backend !== 'agy' && backend !== 'codex') return null
  const verdict = platformSupport({ backend, os: snapshot.platform, version: snapshot.version,
    action: backend === 'agy' ? 'parallel' : 'approval' })
  return <p className="hint">{backend === 'agy' ? '会话并发' : '受控审批'} · {verdict.status === 'verified'
    ? verdict.evidence : (verdict.status === 'unsupported' ? '不支持' : '未验证') + ' · ' + verdict.reason}</p>
}

const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/** 快照里最新的探测时刻；主进程没给可用时间戳时退回调用时刻 */
function probedAtOf(snapshots: RuntimeSnapshot[]): number {
  const stamps = snapshots.map((snapshot) => snapshot.checkedAt).filter((value) => Number.isFinite(value) && value > 0)
  return stamps.length > 0 ? Math.max(...stamps) : Date.now()
}

function fmtProbedAt(ts: number): string {
  const date = new Date(ts)
  if (!Number.isFinite(date.getTime())) return UNKNOWN
  return date.toLocaleString()
}

/**
 * 运行时健康页；0.14 起作为设置分区嵌入（embedded 时不再渲染整页外壳）。
 *
 * 数据状态契约（Batch B）：
 * - loading / error / empty / known 四态互斥，首次探测失败绝不渲染「0 健康 / 0 关注」这种假健康；
 * - 刷新失败保留上一次成功快照并标注为陈旧，重试入口常驻；
 * - 显式展示「上次成功检测」时间，避免把陈旧快照当成刚刚探测的结果。
 */
export function RuntimeView({ embedded = false }: { embedded?: boolean }) {
  const [agents, setAgents] = useState<AgentInfo[]>([])
  // null = 还没有任何成功快照（未知）；[] = 探测成功但没有后端（空）
  const [snapshots, setSnapshots] = useState<RuntimeSnapshot[] | null>(null)
  const [agentsKnown, setAgentsKnown] = useState(false)
  const [snapshotError, setSnapshotError] = useState<string | null>(null)
  const [agentsError, setAgentsError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [probedAt, setProbedAt] = useState<number | null>(null)
  const [specs, setSpecs] = useState<RuntimeInstallSpecInfo[]>([])
  const [installing, setInstalling] = useState<Partial<Record<BackendId, boolean>>>({})
  const [installResults, setInstallResults] = useState<Partial<Record<BackendId, RuntimeInstallResult>>>({})
  const [updates, setUpdates] = useState<Partial<Record<string, RuntimeUpdateInfo>>>({})
  const [updateResults, setUpdateResults] = useState<Partial<Record<string, RuntimeUpdateResult>>>({})
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [updateError, setUpdateError] = useState<string | null>(null)
  const [updating, setUpdating] = useState<BackendId | null>(null)
  const updateCheckRef = useRef(false)
  const updateRef = useRef(false)
  const requestRef = useRef(0)

  const refresh = async (options?: { force?: boolean }) => {
    const request = ++requestRef.current
    setBusy(true)
    // 两个读取各自结算：Agent 目录失败不该抹掉已经拿到的后端快照，反之亦然
    const [agentsResult, snapshotResult] = await Promise.allSettled([bridge.agents.list(), runtimeSnapshot(options)])
    if (request !== requestRef.current) return
    if (agentsResult.status === 'fulfilled') {
      setAgents(agentsResult.value)
      setAgentsKnown(true)
      setAgentsError(null)
    } else {
      setAgentsError(message(agentsResult.reason))
    }
    if (snapshotResult.status === 'fulfilled') {
      setSnapshots(snapshotResult.value)
      setProbedAt(probedAtOf(snapshotResult.value))
      setSnapshotError(null)
    } else {
      setSnapshotError(message(snapshotResult.reason))
    }
    setBusy(false)
  }
  useEffect(() => {
    void refresh()
    void runtimeInstallSpecs().then(setSpecs).catch(() => setSpecs([]))
    return () => { requestRef.current++ }
  }, [])

  const install = async (backend: BackendId) => {
    setInstalling((current) => ({ ...current, [backend]: true }))
    setInstallResults((current) => { const next = { ...current }; delete next[backend]; return next })
    try {
      const result = await runtimeInstall(backend)
      setInstallResults((current) => ({ ...current, [backend]: result }))
      if (result.ok) { ui.toast.success('安装完成，正在重新检测'); await refresh({ force: true }) }
    } catch (error) {
      setInstallResults((current) => ({ ...current, [backend]: { ok: false, backend, mode: 'command', output: '', error: message(error) } }))
    } finally { setInstalling((current) => ({ ...current, [backend]: false })) }
  }
  const checkUpdates = async () => {
    if (updateCheckRef.current || updateRef.current) return
    updateCheckRef.current = true
    setCheckingUpdates(true)
    setUpdateError(null)
    setUpdates({})
    setUpdateResults({})
    try {
      const results = await runtimeCheckUpdates()
      setUpdates(Object.fromEntries(results.map((result) => [result.backend, result])))
    } catch (error) { setUpdateError(message(error)) }
    finally { updateCheckRef.current = false; setCheckingUpdates(false) }
  }
  const update = async (info: RuntimeUpdateInfo) => {
    if (updateRef.current || updateCheckRef.current || info.status !== 'available') return
    updateRef.current = true
    try {
      const confirmed = await ui.confirm({ title: `更新 ${info.backend}？`, body: `将通过 npm 全局更新：${info.current} → ${info.target}。请先结束该后端的运行任务。`, confirmText: '确认更新' })
      if (!confirmed) return
      setUpdating(info.backend)
      setUpdateResults((current) => { const next = { ...current }; delete next[info.backend]; return next })
      const result = await runtimeUpdate(info.backend)
      setUpdateResults((current) => ({ ...current, [info.backend]: result }))
      setUpdates((current) => ({ ...current, [info.backend]: result.ok ? { ...info, current: result.version, status: 'latest' } : { ...info, status: 'error', detail: result.error } }))
      await refresh({ force: true })
    } catch (error) {
      setUpdateResults((current) => ({ ...current, [info.backend]: { backend: info.backend, ok: false, error: message(error) } }))
      setUpdates((current) => ({ ...current, [info.backend]: { ...info, status: 'error', detail: message(error) } }))
    } finally { updateRef.current = false; setUpdating(null) }
  }
  const copyCommand = (command: string) => {
    void navigator.clipboard.writeText(command).then(() => ui.toast.success('安装命令已复制')).catch((error) => ui.toast.error(`复制失败：${message(error)}`))
  }

  const known = snapshots !== null
  const healthy = useMemo(() => (snapshots ?? []).filter((snapshot) => snapshot.health === 'online').length, [snapshots])
  const stale = known && snapshotError !== null
  const count = snapshots ? `${healthy}/${snapshots.length}` : undefined
  const checkButton = (
    <button className="btn" disabled={busy} onClick={() => void refresh({ force: true })}>
      <RefreshCw size={14} className={busy ? 'spin' : ''} /> {busy ? '检测中…' : '检测可用性'}
    </button>
  )

  const banner = stale && (
    <div className="data-state-banner data-state-stale" role="status" data-runtime-stale>
      <RefreshCw size={13} />
      <span>显示上次成功的运行时快照（{probedAt ? fmtProbedAt(probedAt) : UNKNOWN}）：{snapshotError}</span>
      <button className="btn" type="button" onClick={() => void refresh({ force: true })} disabled={busy}>
        <RefreshCw size={12} className={busy ? 'spin' : ''} /> 重试
      </button>
    </div>
  )

  const probedNote = known && (
    <p className="hint runtime-probed-at" data-runtime-probed-at>
      上次成功检测：{probedAt ? fmtProbedAt(probedAt) : UNKNOWN}
      {stale ? '（其后一次检测失败，以下为那次成功的结果）' : ''}
    </p>
  )

  let body: ReactNode
  if (snapshots === null) {
    body = busy
      ? <EmptyState icon={LoaderCircle} title="运行时检测中" description="正在探测各执行后端的可用状态。" />
      : (
        <EmptyState
          icon={Server}
          title="运行时检测失败"
          description={`${snapshotError ?? '无法探测执行后端。'}后端状态未知，不代表后端不可用。`}
          action={checkButton}
        />
      )
  } else if (snapshots.length === 0) {
    body = (
      <EmptyState
        icon={Server}
        title="没有可检测的后端"
        description="探测成功，但当前没有返回任何执行后端；配置 Agent 或后端路径后再检测一次。"
        action={checkButton}
      />
    )
  } else {
    body = (
      <div className="runtime-content">
          {banner}
          <section className="runtime-local"><div className="runtime-local-icon"><Activity size={22} /></div><div><strong>本地引擎</strong><span>运行在当前桌面会话</span><small>任务在本地执行，过程实时汇入对应 Issue 的时间线。</small></div><b className="runtime-live"><i /> 运行中</b></section>
          <div className="runtime-summary"><div><span className="runtime-kpi">{healthy}</span><small>健康后端</small></div><div><span className="runtime-kpi">{snapshots.length - healthy}</span><small>需要关注</small></div><div><span className="runtime-kpi">{agentsKnown ? agents.length : UNKNOWN}</span><small>已配置 Agent</small></div></div>
          {probedNote}
          {agentsError && <p className="hint probe-fail" role="status">Agent 目录读取失败：{agentsError}（后端健康数据不受影响）</p>}
          <section className="runtime-section"><div className="section-heading runtime-update-heading"><div><h3>后端健康</h3><span>可用性检测在本地进行；检查 CLI 更新时会访问 npm。</span></div><button type="button" className="btn" disabled={checkingUpdates || !!updating} onClick={() => void checkUpdates()}><RefreshCw size={14} className={checkingUpdates ? 'spin' : ''} />{checkingUpdates ? '检查更新中…' : '检查 CLI 更新'}</button></div>{updateError && <div className="runtime-update-error" role="alert">检查失败：{updateError} <button type="button" className="btn" onClick={() => void checkUpdates()}>重试</button></div>}<div className="runtime-grid">{snapshots.map((snapshot) => { const backendAgents = agents.filter((item) => item.backend === snapshot.backend); const online = snapshot.health === 'online'; const spec = specs.find((item) => item.backend === snapshot.backend); const result = spec && installResults[spec.backend]; const isInstalling = spec && installing[spec.backend]; return <article className="runtime-card" key={snapshot.id}><div className="runtime-card-head"><div className="avatar-stack" title={backendAgents.map((a) => `${a.name}${a.model ? ' · ' + a.model : ''}`).join('、') || '无 Agent'}>{backendAgents.length > 0 ? backendAgents.slice(0, 3).map((a) => (<span key={a.id} className="agent-avatar sm" style={{ background: a.color }}>{a.name.slice(0, 1)}</span>)) : (<span className="agent-avatar sm" style={{ background: 'var(--status-cancelled)' }}>{snapshot.label.slice(0, 1)}</span>)}{backendAgents.length > 3 && <span className="mini">+{backendAgents.length - 3}</span>}</div><div><strong>{snapshot.label}</strong><small>{snapshot.backend}{backendAgents.length > 0 ? ` · ${backendAgents.length} Agent` : ''}{snapshot.version ? ` · v${snapshot.version}` : ''}</small></div>{online ? <CheckCircle2 className="runtime-ok" size={17} /> : <XCircle className="runtime-fail" size={17} />}</div><p>{snapshot.detail || '暂无详情。'}</p>{capabilityNote(snapshot)}<div className="runtime-card-foot"><span className={`runtime-status ${online ? 'ok' : 'fail'}`}>{online ? '就绪' : snapshot.health === 'offline' ? '不可用' : snapshot.health}</span><span className="mini">{Number.isFinite(snapshot.activeTaskCount) ? `${snapshot.activeTaskCount} 个进行中任务` : '进行中任务数未知'}</span></div>{(() => { const info = updates[snapshot.backend]; const updateResult = updateResults[snapshot.backend]; return info && <div className="runtime-update" data-runtime-update={snapshot.backend} role="status">
            <div className="runtime-update-line"><small>{info.current || snapshot.version || '当前版本未知'}{info.target ? ` → ${info.target}` : ''}</small><span className={`runtime-status ${info.status === 'latest' ? 'ok' : info.status === 'error' ? 'fail' : ''}`}>{info.status === 'available' ? '可更新' : info.status === 'latest' ? '已最新' : info.status === 'error' ? '检查失败' : '手动更新'}</span></div>
            {info.detail && <small className="runtime-update-detail">{info.detail}</small>}
            {updateResult && <small className="runtime-update-detail">{updateResult.ok ? `更新成功，当前 ${updateResult.version}` : `更新失败：${updateResult.error}`}</small>}
            <div className="runtime-install-actions">{info.status === 'available' && <button type="button" className="btn primary" disabled={!!updating || checkingUpdates || snapshot.activeTaskCount > 0} onClick={() => void update(info)}>{updating === info.backend ? <LoaderCircle size={14} className="spin" /> : <Download size={14} />}{updating === info.backend ? '更新中…' : '更新'}</button>}{info.status === 'available' && snapshot.activeTaskCount > 0 && <small>运行中任务结束后可更新</small>}{info.status === 'error' && <button type="button" className="btn" disabled={checkingUpdates || !!updating} onClick={() => void checkUpdates()}>重试检查</button>}{info.status === 'manual' && <button type="button" className="btn" onClick={() => void bridge.openPath(info.docsUrl)}>前往官网</button>}</div>
          </div> })()}{snapshot.health === 'offline' && spec && <div className="runtime-install">
            <div className="runtime-install-actions">
              {spec.mode === 'command' ? <><button type="button" className="btn primary" disabled={isInstalling} onClick={() => void install(spec.backend)}>{isInstalling ? <LoaderCircle size={14} className="spin" /> : <Download size={14} />}{isInstalling ? '安装中…' : '快捷安装'}</button><button type="button" className="btn" disabled={isInstalling} onClick={() => spec.command && copyCommand(spec.command)}>复制命令</button><button type="button" className="btn ghost" disabled={isInstalling} onClick={() => void bridge.openPath(spec.docsUrl)}>官网</button></> : <button type="button" className="btn primary" onClick={() => void bridge.openPath(spec.docsUrl)}>前往官网下载</button>}
            </div>
            {spec.command && <button type="button" className="runtime-install-command" title="点击复制命令" disabled={isInstalling} onClick={() => copyCommand(spec.command!)}><code>{spec.command}</code></button>}
            <small className="runtime-install-note">{spec.note}</small>
            {result && !result.ok && <details className="runtime-install-error" open><summary>安装失败：{result.error || '未知错误'}</summary>{result.output && <pre>{result.output}</pre>}<div className="runtime-install-actions"><button type="button" className="btn" disabled={isInstalling} onClick={() => void install(spec.backend)}>重试</button>{spec.command && <button type="button" className="btn" disabled={isInstalling} onClick={() => copyCommand(spec.command!)}>复制命令</button>}</div></details>}
          </div>}</article> })}</div></section>
          <section className="runtime-section runtime-note"><Cpu size={16} /><span>后端凭据与 CLI 路径只保存在本机；探测失败不会改动任务状态。</span></section>
      </div>
    )
  }

  if (embedded) {
    return (
      <section className="settings-card runtime-embedded">
        <div className="runtime-embedded-head">
          <div className="section-heading"><h3>运行时健康</h3><span>各执行后端的可用状态与活跃任务数</span></div>
          {checkButton}
        </div>
        {body}
      </section>
    )
  }
  return <div className="settings runtime-page">
    {/* 独立运行时页才用共享页头；embedded 分支保持设置卡片里的 h3，不产生第二个 h1 */}
    <PageHeader title="运行时" icon={<Server size={16} />} count={count} actions={checkButton} />
    {body}
  </div>
}
