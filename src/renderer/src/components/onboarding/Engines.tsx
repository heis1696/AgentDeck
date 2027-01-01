/**
 * 引导幕 04 · 执行引擎（视觉基准 docs/plan/onboarding-flow-prototype.html · buildStageEngines）。
 *
 * 职责边界（YOU-1468）：
 * - 展示真实运行时快照（在线优先排序）与按 Agent 粒度的领队选择（支持同后端多位 Agent）、
 *   实际队员预览（领队 + 在线协同队员）、离线 / 空 / 报错 / 探测中状态与重新探测。
 * - 领队候选（candidates，宿主已过滤为在线）与当前推荐领队（leader）由宿主传入，
 *   本组件只负责展示与选择，不自行推断「推荐」。
 * - 安装与 API 预设不在引导内直接执行：经 onConfigure('runtime') 跳转既有设置；
 *   Agent 编制调整经 onConfigure('agents') 跳转 Agent 管理。不新建密钥表单、不伪造在线。
 * - 支持续聊（可任领队）的判定走 shared/backend-capabilities 的 resumable 能力位，
 *   dsh 按当前能力已支持续会。
 */
import { useMemo } from 'react'
import { Check, RefreshCw, Settings2, ShieldCheck, Users } from 'lucide-react'
import { backendHas } from '../../../../shared/backend-capabilities'
import { resolveActiveSubordinates } from '../../../../shared/team-evolution'
import type { RuntimeSnapshot } from '../../../../shared/types'
import type { AgentInfo } from '../../api'
import type { EnginesProps } from './steps'
import './setup.css'

/** 双字母引擎徽标（消除首字母撞车，如 Claude / Codex），对齐原型 CL/CX/AG/ZC/OC/PI/WB/DS。 */
const BACKEND_BADGE_CODES: Record<string, string> = {
  claude: 'CL',
  codex: 'CX',
  agy: 'AG',
  zcode: 'ZC',
  opencode: 'OC',
  pi: 'PI',
  workbuddy: 'WB',
  dsh: 'DS'
}

function badgeCode(backend: string, label: string): string {
  return BACKEND_BADGE_CODES[backend] ?? label.slice(0, 2).toUpperCase()
}

function statusText(snapshot: RuntimeSnapshot): string {
  if (snapshot.health === 'online') return snapshot.version ? `已就绪 · v${snapshot.version}` : '已就绪'
  if (snapshot.health === 'degraded') return snapshot.detail ? `受限 · ${snapshot.detail}` : '部分功能受限'
  if (snapshot.health === 'unknown') return '尚未探测'
  return snapshot.detail || '未检测到本地 CLI'
}

/** 健康分值：在线 < 受限 < 其余；同分保持宿主传入的稳定顺序（sort 在现代引擎中稳定）。 */
function healthRank(snapshot: RuntimeSnapshot): number {
  if (snapshot.health === 'online') return 0
  if (snapshot.health === 'degraded') return 1
  return 2
}

export function Engines({ snapshots, agents, candidates, leader, loading, error, onSelect, onRefresh, onConfigure }: EnginesProps) {
  const healthByBackend = useMemo(() => new Map(snapshots.map((snapshot) => [snapshot.backend, snapshot.health])), [snapshots])
  const sortedSnapshots = useMemo(() => [...snapshots].sort((a, b) => healthRank(a) - healthRank(b)), [snapshots])

  /** 领队候选按后端分组：同一后端可能登记多位 Agent，选择粒度是 Agent。 */
  const candidatesByBackend = useMemo(() => {
    const map = new Map<string, AgentInfo[]>()
    for (const agent of candidates) {
      const list = map.get(agent.backend)
      if (list) list.push(agent)
      else map.set(agent.backend, [agent])
    }
    return map
  }, [candidates])

  /** 实际队员预览：领队 + 除领队外、所在后端在线的真实在编队员（排除停用与系统席位）。 */
  const onlineCrew = useMemo(
    () =>
      resolveActiveSubordinates(leader, agents, undefined, { excludeSystemAgents: true })
        .filter((agent) => agent.id !== leader?.id && healthByBackend.get(agent.backend) === 'online'),
    [agents, leader, healthByBackend]
  )

  /** 徽标着色优先取该后端首位在编队员的主题色；无队员时保持中性令牌表面。 */
  const colorByBackend = useMemo(() => {
    const map = new Map<string, string>()
    for (const agent of agents) {
      if (agent.disabled) continue
      if (!map.has(agent.backend)) map.set(agent.backend, agent.color)
    }
    return map
  }, [agents])

  const onlineCount = useMemo(() => snapshots.filter((snapshot) => snapshot.health === 'online').length, [snapshots])
  const leaderOnline = Boolean(leader && healthByBackend.get(leader.backend) === 'online')

  let diagTone = ''
  let diagTitle = ''
  let diagDesc = ''
  let diagAction: { label: string; onAct: () => void } | null = null
  if (loading) {
    diagTitle = '正在探测本机引擎…'
    diagDesc = '正在后台并发探测本机 CLI 安装与版本信息，稍候片刻即可开始选择默认领队。'
  } else if (error) {
    diagTone = 'is-error'
    diagTitle = '引擎探测失败'
    diagDesc = error
    diagAction = { label: '重试探测', onAct: onRefresh }
  } else if (onlineCount === 0) {
    diagTone = 'is-empty'
    diagTitle = '尚未检测到已就绪的本地 CLI'
    diagDesc = '可先到设置完成安装或配置连接预设，也可稍后跳过再来；选好领队前不会发出首单。'
    diagAction = { label: '打开设置安装 / 配置', onAct: () => onConfigure('runtime') }
  } else if (!leader) {
    diagTitle = `${onlineCount} 个引擎已就绪`
    diagDesc = '暂无可用领队，请为在线引擎添加或启用 Agent。'
  } else if (!leaderOnline) {
    diagTone = 'is-warn'
    diagTitle = `领队引擎离线 · 当前为「${leader.name}」`
    diagDesc = '该领队所在引擎暂不可用，建议在右侧改选在线引擎，避免首单冷启动报错。'
  } else {
    diagTitle = `${onlineCount} 个引擎已就绪`
    diagDesc = `当前默认领队为「${leader.name}」，可随时在右侧更换。`
  }

  return (
    <>
      <div className="ob-pane-left">
        <div className="step-eyebrow">
          <span className="step-eyebrow-line" />
          <span>STEP 04 · LOCAL RUNTIMES &amp; LEADER</span>
        </div>
        <h2 className="step-heading">连接本机引擎与默认领队</h2>
        <p className="step-lead">
          选择能续聊的在线 Agent 负责首单。检测到 CLI 后，仍可能需要登录或配置密钥。
        </p>

        <div className={`ob-readiness ${diagTone}`} role={error ? 'alert' : 'status'}>
          <div className="ob-readiness-head">
            <strong className="ob-readiness-title">
              <ShieldCheck size={14} />
              <span>{diagTitle}</span>
            </strong>
            {!loading && !error && snapshots.length > 0 && (
              <span className="ob-readiness-count">{onlineCount}/{snapshots.length} ONLINE</span>
            )}
          </div>
          <div className="ob-readiness-desc">{diagDesc}</div>
          {diagAction && (
            <div className="ob-readiness-actions">
              <button type="button" className="btn" onClick={diagAction.onAct}>{diagAction.label}</button>
            </div>
          )}
        </div>

        <div className="ob-group">
          <div className="ob-group-head">
            <span>
              <strong>当前领队与在线队员</strong>
            </span>
            <span className="ob-group-count">{loading ? '探测中…' : leader || onlineCrew.length > 0 ? `已就绪 ${onlineCrew.length + (leaderOnline ? 1 : 0)} 席` : '待连接'}</span>
          </div>
          <div className="ob-group-chips">
            <span className={`ob-group-chip ${leader && leaderOnline ? 'is-leader' : ''}`}>
              <span className="ob-group-dot" aria-hidden="true" />
              <span>
                默认领队：<strong>{leader && leaderOnline ? leader.name : '未选定'}</strong>
              </span>
            </span>
            {onlineCrew.map((agent) => (
              <span key={agent.id} className="ob-group-chip">
                <span className="ob-group-dot" aria-hidden="true" />
                <span>
                  协同队员：<strong>{agent.name}</strong>
                </span>
              </span>
            ))}
            {!loading && onlineCrew.length === 0 && (
              <span className="ob-group-none">暂无在线队员，可在 Agent 管理中配置</span>
            )}
          </div>
        </div>

        <div className="ob-goto">
          <div className="ob-goto-row">
            <span className="ob-goto-icon">
              <Settings2 size={15} />
            </span>
            <div className="ob-goto-text">
              <strong>安装与检测 CLI</strong>
              <small>在设置中安装、升级或指定路径。</small>
            </div>
            <button type="button" className="btn" onClick={() => onConfigure('runtime')}>打开设置</button>
          </div>
          <div className="ob-goto-row">
            <span className="ob-goto-icon">
              <Users size={15} />
            </span>
            <div className="ob-goto-text">
              <strong>Agent 编制管理</strong>
              <small>配置 API 预设、添加 Agent 或调整团队编制。</small>
            </div>
            <button type="button" className="btn" onClick={() => onConfigure('agents')}>管理 Agent</button>
          </div>
        </div>
      </div>

      <div className="ob-pane-right">
        <div className="ob-eng-head">
          <div className="ob-eng-head-title">
            <strong>可插拔执行后端</strong>
            <span>在线优先排序 · 支持续聊的引擎可任领队</span>
          </div>
          <button type="button" className="btn" onClick={onRefresh} disabled={loading}>
            <RefreshCw size={12} />
            <span>{loading ? '探测中…' : '重新探测'}</span>
          </button>
        </div>

        {sortedSnapshots.length === 0 ? (
          <div className="ob-eng-empty">{loading ? '正在获取引擎快照…' : '尚未获取到引擎快照，点击「重新探测」再试。'}</div>
        ) : (
          <div className="ob-eng-grid">
            {sortedSnapshots.map((snapshot) => {
              const online = snapshot.health === 'online'
              const resumable = backendHas(snapshot.backend, 'resumable')
              const backendCandidates = candidatesByBackend.get(snapshot.backend) ?? []
              const isLeaderBackend = Boolean(leader && leader.backend === snapshot.backend)
              const avatarColor = colorByBackend.get(snapshot.backend)
              return (
                <article
                  key={snapshot.id}
                  className={`ob-eng-tile ${online ? 'is-online' : 'is-offline'} ${isLeaderBackend && leaderOnline ? 'is-leader' : ''}`}
                >
                  <div className="ob-eng-main">
                    <span className="ob-eng-avatar" style={avatarColor ? { background: avatarColor } : undefined}>
                      {badgeCode(snapshot.backend, snapshot.label)}
                    </span>
                    <div className="ob-eng-info">
                      <div className="ob-eng-name">
                        <strong title={snapshot.label}>{snapshot.label}</strong>
                        <span className="ob-eng-role">{resumable ? '可任领队' : '队员专属'}</span>
                      </div>
                      <div className={`ob-eng-status ${online ? 'is-online' : ''}`}>
                        <span className="ob-eng-dot" aria-hidden="true" />
                        <span title={snapshot.detail || undefined}>{statusText(snapshot)}</span>
                      </div>
                    </div>
                    <div className="ob-eng-aside">
                      {online && resumable && backendCandidates.length === 1 && (
                        <LeaderPickButton agent={backendCandidates[0]} active={leader?.id === backendCandidates[0].id} onSelect={onSelect} />
                      )}
                      {online && resumable && backendCandidates.length > 1 && (
                        <span className="ob-eng-none">多位 Agent 可任领队</span>
                      )}
                      {online && resumable && backendCandidates.length === 0 && (
                        <span className="ob-eng-none">该引擎暂无可用 Agent</span>
                      )}
                      {online && !resumable && <span className="ob-eng-none">队员专属 · 单轮协作</span>}
                      {!online && (
                        <button type="button" className="btn" onClick={() => onConfigure('runtime')} title={`到设置中安装或配置 ${snapshot.label}`}>
                          去安装 / 配置
                        </button>
                      )}
                    </div>
                  </div>
                  {online && resumable && backendCandidates.length > 1 && (
                    <div className="ob-eng-cands" role="group" aria-label={`${snapshot.label} 的领队候选`}>
                      {backendCandidates.map((agent) => (
                        <LeaderPickButton key={agent.id} agent={agent} active={leader?.id === agent.id} onSelect={onSelect} />
                      ))}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        )}
      </div>
    </>
  )
}

function LeaderPickButton({
  agent,
  active,
  onSelect
}: {
  agent: AgentInfo
  active: boolean
  onSelect: (id: string) => void
}) {
  return (
    <button
      type="button"
      className={`btn ${active ? 'primary' : ''}`}
      onClick={() => onSelect(agent.id)}
      aria-pressed={active}
      title={active ? `${agent.name} 已是默认领队` : `将 ${agent.name} 设为默认领队`}
    >
      {active && <Check size={12} />}
      <span>{active ? '默认领队' : `设为领队 · ${agent.name}`}</span>
    </button>
  )
}
