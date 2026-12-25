import type { KeyboardEvent } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { UpdateChannel, UpdateStateSnapshot } from '../../../shared/contracts'

const CHANNELS: readonly UpdateChannel[] = ['renderer', 'payload', 'shell']
const TARGET_PRIORITY: readonly UpdateChannel[] = ['renderer', 'payload', 'shell']

const CHANNEL_LABEL: Record<UpdateChannel, string> = {
  renderer: 'L2 渲染层',
  payload: 'L1 载荷',
  shell: 'L0 壳'
}

export interface AvailableUpdateInfo {
  /** 通道与版本指纹（用于跨快照去重） */
  key: string
  /** 含暂存态与阻塞原因的状态签名（用于避免无意义重渲染） */
  signature: string
  targetVersion: string
  channels: Partial<Record<UpdateChannel, string>>
  channelList: UpdateChannel[]
  staged: boolean
  stagedChannel?: 'payload' | 'shell'
  busyReasons: string[]
}

export interface DismissedUpdateRecord {
  channels: Partial<Record<UpdateChannel, string>>
}

/**
 * 与主进程 src/main/hot/verifier.ts 对齐的 3 段 semver 比较（含 `<基座>-hot.<n> > <基座>` 语义）。
 * 渲染层不可直接 import src/main，因此在此保持同源实现。
 */
export function compareUpdateSemver(a: string, b: string): number | null {
  const parse = (v: string): { core: [number, number, number]; pre: string[] | null } | null => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim())
    if (!m) return null
    const pre = m[4] ? m[4].split('.') : null
    return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre }
  }
  const left = parse(a)
  const right = parse(b)
  if (!left || !right) return null
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1
  }
  if (!left.pre && !right.pre) return 0
  if (!left.pre) return -1
  if (!right.pre) return 1
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i]
    const y = right.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) {
      const delta = Number(x) - Number(y)
      if (delta !== 0) return delta < 0 ? -1 : 1
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

export function formatUpdateVersion(version: string): string {
  const trimmed = version.trim()
  if (!trimmed) return ''
  return /^v/i.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`
}

function isNewerVersion(candidate: string, baseline: string): boolean {
  const cleanCandidate = candidate.trim()
  if (!cleanCandidate) return false
  const cleanBaseline = baseline.trim()
  if (!cleanBaseline) return true
  const cmp = compareUpdateSemver(cleanCandidate, cleanBaseline)
  if (cmp !== null) return cmp === 1
  return cleanCandidate !== cleanBaseline
}

function maxVersion(a: string, b: string): string {
  const cmp = compareUpdateSemver(a, b)
  if (cmp === null) return a
  return cmp >= 0 ? a : b
}

function pickTargetVersion(channels: Partial<Record<UpdateChannel, string>>, stagedVersion?: string): string {
  let best = ''
  for (const ch of TARGET_PRIORITY) {
    const ver = channels[ch]
    if (!ver) continue
    if (!best) {
      best = ver
      continue
    }
    const cmp = compareUpdateSemver(ver, best)
    if (cmp !== null && cmp > 0) best = ver
  }
  if (stagedVersion) {
    if (!best) best = stagedVersion
    else {
      const cmp = compareUpdateSemver(stagedVersion, best)
      if (cmp !== null && cmp > 0) best = stagedVersion
    }
  }
  return best
}

function baselineForChannel(snapshot: UpdateStateSnapshot, channel: UpdateChannel): string {
  const shell = typeof snapshot.shellVersion === 'string' ? snapshot.shellVersion.trim() : ''
  const current = typeof snapshot.currentVersion === 'string' ? snapshot.currentVersion.trim() : ''
  const activeRenderer = typeof snapshot.activeRendererVersion === 'string' ? snapshot.activeRendererVersion.trim() : ''
  if (channel === 'shell') return shell || current
  if (channel === 'payload') return current || shell
  return activeRenderer || current || shell
}

/**
 * 与 HotUpdater / UpdatePanel 保持一致的真实可用判定：
 * - phase=failed 或携带 error 视为失败状态（不作可用提示）；
 * - downloading / verifying / applying 进行中阶段不弹窗打扰；
 * - postUpdateStatus='checking'（重启刚进入复核期）先等待复核定论；
 * - 逐通道核对严格高于当前生效基线（L0 对比 shellVersion、L1 对比 currentVersion、
 *   L2 对比 activeRendererVersion ?? currentVersion）；
 * - 兼容因空闲门控暂存就绪（phase='staged', channel='payload'|'shell'）的待应用状态。
 */
export function resolveAvailableUpdate(snapshot: UpdateStateSnapshot | null | undefined): AvailableUpdateInfo | null {
  if (!snapshot || typeof snapshot !== 'object') return null
  const errorText = typeof snapshot.error === 'string' ? snapshot.error.trim() : ''
  if (snapshot.phase === 'failed' || errorText.length > 0) return null
  if (snapshot.phase === 'downloading' || snapshot.phase === 'verifying' || snapshot.phase === 'applying') return null
  if (snapshot.justAppliedVersion && snapshot.postUpdateStatus === 'checking') return null

  const channels: Partial<Record<UpdateChannel, string>> = {}
  if (snapshot.available && typeof snapshot.available === 'object') {
    for (const ch of CHANNELS) {
      const raw = snapshot.available[ch]
      if (typeof raw !== 'string') continue
      const candidate = raw.trim()
      if (!candidate) continue
      if (isNewerVersion(candidate, baselineForChannel(snapshot, ch))) {
        channels[ch] = candidate
      }
    }
  }

  let staged = false
  let stagedChannel: 'payload' | 'shell' | undefined
  let stagedVer: string | undefined
  if (
    snapshot.phase === 'staged'
    && (snapshot.channel === 'payload' || snapshot.channel === 'shell')
    && typeof snapshot.stagedVersion === 'string'
  ) {
    const candidate = snapshot.stagedVersion.trim()
    const baseline = baselineForChannel(snapshot, snapshot.channel)
    if (candidate && isNewerVersion(candidate, baseline)) {
      staged = true
      stagedChannel = snapshot.channel
      stagedVer = candidate
      if (!channels[snapshot.channel]) {
        channels[snapshot.channel] = candidate
      }
    }
  }

  const channelList = CHANNELS.filter((ch) => Boolean(channels[ch]))
  if (channelList.length === 0) return null

  const targetVersion = pickTargetVersion(channels, stagedVer)
  if (!targetVersion) return null

  const busyReasons = Array.isArray(snapshot.busyReasons)
    ? snapshot.busyReasons.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : []
  const key = channelList.map((ch) => `${ch}:${channels[ch]}`).join('|')
  const signature = `${key}|${staged ? `staged:${stagedChannel ?? ''}:${stagedVer ?? ''}` : 'avail'}|${busyReasons.join(',')}`

  return {
    key,
    signature,
    targetVersion,
    channels,
    channelList,
    staged,
    stagedChannel,
    busyReasons
  }
}

/** 合并已忽略的版本记录（各通道只进不退） */
export function mergeDismissedUpdate(
  prev: DismissedUpdateRecord | null,
  info: AvailableUpdateInfo
): DismissedUpdateRecord {
  const channels: Partial<Record<UpdateChannel, string>> = { ...(prev?.channels ?? {}) }
  for (const ch of info.channelList) {
    const nextVer = info.channels[ch]
    if (!nextVer) continue
    const existing = channels[ch]
    channels[ch] = existing ? maxVersion(existing, nextVer) : nextVer
  }
  return { channels }
}

/**
 * 同一版本/通道不重复提醒；
 * 任一通道出现更高版本，或出现了此前未忽略的新通道，即重新激活通知。
 */
export function isUpdateSuppressed(
  current: AvailableUpdateInfo,
  dismissed: DismissedUpdateRecord | null
): boolean {
  if (!dismissed) return false
  for (const ch of current.channelList) {
    const currentVer = current.channels[ch]
    const dismissedVer = dismissed.channels[ch]
    if (!currentVer || !dismissedVer) return false
    const cmp = compareUpdateSemver(currentVer, dismissedVer)
    if (cmp === null) {
      if (currentVer !== dismissedVer) return false
    } else if (cmp > 0) {
      return false
    }
  }
  return true
}

export interface AppUpdateNoticeProps {
  update: AvailableUpdateInfo
  onLater: () => void
  onViewUpdates: () => void
}

/**
 * 全局轻量可关闭应用更新通知（挂入 App 根部悬浮层，不改变主页面流式布局，也不自动触发下载/安装/重启）。
 * 密度、层次与语义色对齐 docs/preview/board-agent-workbench.html 的更新通知卡，全量走 tokens.css 令牌。
 */
export function AppUpdateNotice({ update, onLater, onViewUpdates }: AppUpdateNoticeProps) {
  const versionText = formatUpdateVersion(update.targetVersion)
  const channelDetails = update.channelList
    .map((ch) => `${CHANNEL_LABEL[ch]} ${formatUpdateVersion(update.channels[ch]!)}`)
    .join(' · ')
  const tooltip = update.staged
    ? `已就绪待应用：${channelDetails}`
    : `可更新：${channelDetails}`

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      onLater()
    }
  }

  return (
    <section
      className={`app-update-notice${update.staged ? ' is-staged' : ''}`}
      role="status"
      aria-live="polite"
      aria-label="AgentDeck 更新通知"
      data-update-notice={update.targetVersion}
      data-update-channels={update.channelList.join(',')}
      onKeyDown={handleKeyDown}
    >
      <div className="app-update-notice-row">
        <div className="app-update-notice-info">
          <span className="app-update-notice-dot" aria-hidden="true" />
          <strong className="app-update-notice-title">
            {update.staged ? 'AgentDeck 新版本已就绪' : 'AgentDeck 有新版本'}
          </strong>
          <span className="app-update-notice-version mono" title={tooltip}>
            {versionText}
          </span>
        </div>
        <div className="app-update-notice-actions">
          <button type="button" className="app-update-notice-btn" onClick={onLater}>
            稍后
          </button>
          <button type="button" className="app-update-notice-btn is-primary" onClick={onViewUpdates}>
            <span>查看更新</span>
            <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
      {update.staged && (
        <p className="app-update-notice-meta" title={update.busyReasons.join('；') || undefined}>
          {update.busyReasons.length > 0
            ? `已暂存待应用（${update.busyReasons.slice(0, 2).join('；')}${update.busyReasons.length > 2 ? ' 等' : ''}）`
            : '已下载校验就绪，可前往更新面板完成应用'}
        </p>
      )}
    </section>
  )
}
