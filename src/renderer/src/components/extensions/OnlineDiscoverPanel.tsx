/**
 * OnlineDiscoverPanel：Capability Hub 顶部搜索条下方的双源即时发现区。
 * 来源一：skills.sh 公共技能目录（bridge.skills.searchOnline / installOnline / openExternal）
 * 来源二：我的已登记扩展源（bridge.sources.listSkills / importSkill）
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, Check, CloudDownload, ExternalLink, Globe, RefreshCw, Sparkles, X } from 'lucide-react'
import { bridge, useSettings } from '../../api'
import { EmptyState } from '../../ui/EmptyState'
import { ui } from '../../ui/interaction-center'
import { StaleBanner } from '../SkillsView'
import { formatInstallCount } from './shared/capability-model'
import { errText, fmtAgo } from './shared/ui'
import type { DiscoveredAsset, SkillDiscoveryGroup, SkillsShEntry } from '../../../../shared/extensions'

type DiscoverSourceTab = 'all' | 'skillssh' | 'sources'

export interface OnlineDiscoverPanelProps {
  query: string
  installedSkillNames: ReadonlySet<string>
  writesBlocked: boolean
  onImported: () => Promise<void> | void
  onOpenSources: () => void
  onOpenUrlInstall: () => void
  onClose: () => void
}

export function OnlineDiscoverPanel({
  query,
  installedSkillNames,
  writesBlocked,
  onImported,
  onOpenSources,
  onOpenUrlInstall,
  onClose
}: OnlineDiscoverPanelProps) {
  const { settings } = useSettings()
  const [tab, setTab] = useState<DiscoverSourceTab>('all')

  // 来源一：skills.sh 在线目录
  const [onlineEntries, setOnlineEntries] = useState<SkillsShEntry[]>([])
  const [onlineTotal, setOnlineTotal] = useState(0)
  const [onlineLoaded, setOnlineLoaded] = useState(false)
  const [onlineLoading, setOnlineLoading] = useState(false)
  const [onlineError, setOnlineError] = useState<string | null>(null)
  const [justInstalledOnline, setJustInstalledOnline] = useState<Set<string>>(() => new Set())
  const onlineSeqRef = useRef(0)
  const mountedOnlineRef = useRef(false)

  // 来源二：我的已登记扩展源
  const [groups, setGroups] = useState<SkillDiscoveryGroup[] | null>(null)
  const [syncAts, setSyncAts] = useState<Record<string, number | null>>({})
  const [sourcesLoading, setSourcesLoading] = useState(false)
  const [sourcesError, setSourcesError] = useState<string | null>(null)
  const sourcesSeqRef = useRef(0)

  const [busyKey, setBusyKey] = useState<string | null>(null)

  const searchSkillsSh = useCallback(async (keyword: string) => {
    const fn = bridge?.skills?.searchOnline
    if (typeof fn !== 'function') {
      setOnlineError('当前运行环境暂不支持 skills.sh 在线搜索')
      setOnlineLoaded(true)
      return
    }
    const seq = ++onlineSeqRef.current
    setOnlineLoading(true)
    try {
      const res = await fn(keyword.trim(), 18, 0)
      if (seq !== onlineSeqRef.current) return
      setOnlineEntries(res.entries)
      setOnlineTotal(res.total)
      setOnlineLoaded(true)
      setOnlineError(null)
    } catch (e) {
      if (seq === onlineSeqRef.current) setOnlineError(errText(e))
    } finally {
      if (seq === onlineSeqRef.current) setOnlineLoading(false)
    }
  }, [])

  const loadSourceSkills = useCallback(async () => {
    const seq = ++sourcesSeqRef.current
    setSourcesLoading(true)
    try {
      const [listSkills, list] = await Promise.all([bridge.sources.listSkills(), bridge.sources.list()])
      if (seq !== sourcesSeqRef.current) return
      setGroups(listSkills.groups)
      setSyncAts(Object.fromEntries(list.sources.map((s) => [s.id, s.lastSyncedAt])))
      setSourcesError(null)
    } catch (e) {
      if (seq === sourcesSeqRef.current) setSourcesError(errText(e))
    } finally {
      if (seq === sourcesSeqRef.current) setSourcesLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!mountedOnlineRef.current) {
      mountedOnlineRef.current = true
      void searchSkillsSh(query)
      return
    }
    const timer = window.setTimeout(() => { void searchSkillsSh(query) }, 180)
    return () => window.clearTimeout(timer)
  }, [query, searchSkillsSh])

  useEffect(() => { void loadSourceSkills() }, [settings?.sharedDir, loadSourceSkills])
  useEffect(() => () => {
    onlineSeqRef.current++
    sourcesSeqRef.current++
  }, [])

  const visibleGroups = useMemo(() => {
    if (!groups) return []
    const q = query.trim().toLowerCase()
    return groups
      .map((group) => ({
        ...group,
        skills: group.skills.filter((skill) => !q || `${skill.name} ${skill.description} ${group.source.name}`.toLowerCase().includes(q))
      }))
      .filter((group) => group.skills.length > 0)
  }, [groups, query])

  const sourceTotalSkills = useMemo(() => groups?.reduce((sum, g) => sum + g.skills.length, 0) ?? 0, [groups])

  const handleOpenExternal = async (entry: SkillsShEntry) => {
    const fn = bridge?.skills?.openExternal
    if (typeof fn !== 'function') {
      ui.toast.info(`仓库地址：https://github.com/${entry.owner}/${entry.repo}`)
      return
    }
    try {
      await fn(`https://github.com/${entry.owner}/${entry.repo}`)
    } catch (e) {
      ui.toast.error('打开外链失败: ' + errText(e))
    }
  }

  const handleInstallOnline = async (entry: SkillsShEntry) => {
    if (busyKey || writesBlocked) return
    const fn = bridge?.skills?.installOnline
    if (typeof fn !== 'function') {
      ui.toast.error('当前运行环境暂不支持 skills.sh 在线安装')
      return
    }
    const key = `online:${entry.owner}/${entry.repo}/${entry.skillId}`
    setBusyKey(key)
    try {
      const res = await fn({ skillId: entry.skillId, owner: entry.owner, repo: entry.repo })
      setJustInstalledOnline((prev) => new Set(prev).add(entry.skillId))
      await onImported()
      ui.toast.success(`已导入「${res.name}」到能力装配矩阵`)
    } catch (e) {
      ui.toast.error('安装失败: ' + errText(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleImportFromSource = async (sourceId: string, asset: DiscoveredAsset) => {
    if (busyKey || writesBlocked) return
    const key = `src:${sourceId}:${asset.path}`
    setBusyKey(key)
    try {
      const res = await bridge.sources.importSkill(sourceId, asset.path)
      await Promise.all([loadSourceSkills(), Promise.resolve(onImported())])
      ui.toast.success(`已导入技能「${res.name}」`)
    } catch (e) {
      ui.toast.error('导入失败: ' + errText(e))
    } finally {
      setBusyKey(null)
    }
  }

  const handleImportAllGroup = async (group: SkillDiscoveryGroup) => {
    if (busyKey || writesBlocked) return
    setBusyKey(`src:${group.source.id}:*`)
    let imported = 0
    let skipped = 0
    const failures: string[] = []
    try {
      for (const asset of group.skills) {
        if (asset.importedAs) { skipped++; continue }
        try {
          await bridge.sources.importSkill(group.source.id, asset.path)
          imported++
        } catch (e) {
          failures.push(`${asset.name}：${errText(e)}`)
        }
      }
      await Promise.all([loadSourceSkills(), Promise.resolve(onImported())])
      const summary = `导入 ${imported} / 跳过 ${skipped}`
      if (failures.length > 0) {
        ui.toast.error(`${summary} / 失败：${failures.slice(0, 2).join('；')}`)
      } else if (imported > 0) {
        ui.toast.success(summary)
      } else {
        ui.toast.info(`${summary}（没有新技能可导入）`)
      }
    } finally {
      setBusyKey(null)
    }
  }

  const showSkillsSh = tab === 'all' || tab === 'skillssh'
  const showSources = tab === 'all' || tab === 'sources'

  return (
    <section className="ch-discover-box" data-online-discover aria-label="在线发现能力">
      <div className="ch-discover-head">
        <div className="ch-discover-title">
          <Sparkles size={14} className="ch-accent-icon" aria-hidden="true" />
          <strong>在线发现（skills.sh + 我的扩展源）</strong>
          <span className="ch-pill accent">一键入库并同步到能力矩阵</span>
        </div>
        <div className="ch-discover-actions">
          <div className="ch-seg" role="tablist" aria-label="发现来源切换">
            <button type="button" role="tab" aria-selected={tab === 'all'} className={tab === 'all' ? 'active' : ''} onClick={() => setTab('all')}>
              双源全部
            </button>
            <button type="button" role="tab" aria-selected={tab === 'skillssh'} className={tab === 'skillssh' ? 'active' : ''} onClick={() => setTab('skillssh')}>
              skills.sh {onlineLoaded && <span className="ch-seg-cnt">{onlineTotal || onlineEntries.length}</span>}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'sources'} className={tab === 'sources' ? 'active' : ''} onClick={() => setTab('sources')}>
              我的扩展源 {groups && <span className="ch-seg-cnt">{sourceTotalSkills}</span>}
            </button>
          </div>
          <button type="button" className="btn ch-btn-xs" disabled={writesBlocked} onClick={onOpenUrlInstall}>
            <Globe size={12} /> Git URL 直装
          </button>
          <button type="button" className="btn ghost ch-btn-xs" onClick={onClose} title="收起在线发现">
            收起 <X size={12} />
          </button>
        </div>
      </div>

      {showSkillsSh && (
        <div className="ch-discover-section" data-discover-skillssh>
          <div className="ch-discover-subhead">
            <span className="ch-discover-sublabel">skills.sh 在线目录</span>
            <span className="ch-discover-submeta">
              {onlineLoading ? '正在检索…' : onlineLoaded ? `命中 ${onlineTotal || onlineEntries.length} 项` : ''}
            </span>
            <button type="button" className="btn ghost ch-btn-xs" disabled={onlineLoading} onClick={() => void searchSkillsSh(query)}>
              <RefreshCw size={11} className={onlineLoading ? 'spin' : ''} /> 刷新
            </button>
          </div>

          {onlineError && !onlineLoaded ? (
            <EmptyState
              compact
              icon={Globe}
              title="skills.sh 目录暂时不可达"
              description={onlineError}
              action={<button type="button" className="btn ch-btn-xs" onClick={() => void searchSkillsSh(query)}><RefreshCw size={12} /> 重试</button>}
            />
          ) : (
            <>
              {onlineError && (
                <StaleBanner marker="online-discover" label="显示上次成功的 skills.sh 结果" error={onlineError} onRetry={() => void searchSkillsSh(query)} busy={onlineLoading} />
              )}
              {onlineLoading && !onlineLoaded ? (
                <p className="hint">正在连接 skills.sh 搜索在线技能…</p>
              ) : onlineEntries.length === 0 ? (
                <p className="hint">skills.sh 暂无匹配「{query.trim() || '当前条件'}」的在线技能。</p>
              ) : (
                <div className="ch-disc-grid">
                  {onlineEntries.map((entry) => {
                    const key = `online:${entry.owner}/${entry.repo}/${entry.skillId}`
                    const installed = installedSkillNames.has(entry.skillId) || justInstalledOnline.has(entry.skillId)
                    const installsLabel = formatInstallCount(entry.installs)
                    return (
                      <article key={key} className="ch-disc-item">
                        <div className="ch-disc-item-head">
                          <b>{entry.skillId}</b>
                          <span className="ch-disc-owner">
                            {entry.owner}/{entry.repo}
                            {installsLabel ? ` · ${installsLabel}` : ''}
                          </span>
                        </div>
                        <p>{entry.description || '来自 skills.sh 公共技能目录'}</p>
                        <div className="ch-disc-foot">
                          <button type="button" className="btn ghost ch-btn-xs" onClick={() => void handleOpenExternal(entry)}>
                            README <ExternalLink size={11} />
                          </button>
                          {installed ? (
                            <span className="ch-pill ok"><Check size={11} /> 已入库</span>
                          ) : (
                            <button
                              type="button"
                              className="btn primary ch-btn-xs"
                              disabled={Boolean(busyKey) || writesBlocked}
                              onClick={() => void handleInstallOnline(entry)}
                            >
                              <CloudDownload size={12} /> {busyKey === key ? '导入中…' : '一键入库'}
                            </button>
                          )}
                        </div>
                      </article>
                    )
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {showSources && (
        <div className="ch-discover-section" data-discover-sources>
          <div className="ch-discover-subhead">
            <span className="ch-discover-sublabel">我的扩展源</span>
            <span className="ch-discover-submeta">
              {groups ? `${groups.length} 个含技能扩展源` : ''}
            </span>
            <button type="button" className="btn ghost ch-btn-xs" onClick={onOpenSources}>
              <span>管理扩展源</span>
              <ArrowRight size={12} aria-hidden="true" />
            </button>
          </div>

          {sourcesLoading && groups === null ? (
            <p className="hint">正在扫描已登记扩展源的技能资产…</p>
          ) : sourcesError && (groups === null || groups.length === 0) ? (
            <EmptyState
              compact
              icon={Sparkles}
              title="扩展源技能读取失败"
              description={sourcesError}
              action={<button type="button" className="btn ch-btn-xs" onClick={() => void loadSourceSkills()} disabled={sourcesLoading}><RefreshCw size={12} /> 重试</button>}
            />
          ) : (
            <>
              {sourcesError && (
                <StaleBanner marker="skill-discovery" label="显示上次成功的扩展源扫描结果" error={sourcesError} onRetry={() => void loadSourceSkills()} busy={sourcesLoading} />
              )}
              {!groups || groups.length === 0 ? (
                <p className="hint">
                  还没有含技能的扩展源；可点右上角「扩展源」添加精选目录，或使用「Git URL 直装」。
                </p>
              ) : visibleGroups.length === 0 ? (
                <p className="hint">已登记扩展源中没有匹配「{query}」的技能。</p>
              ) : (
                <div className="ch-src-groups">
                  {visibleGroups.map((group) => {
                    const importableCount = group.skills.filter((s) => !s.importedAs && !installedSkillNames.has(s.name)).length
                    const allBusy = busyKey === `src:${group.source.id}:*`
                    return (
                      <div key={group.source.id} className="ch-src-group">
                        <div className="ch-src-group-head">
                          <div className="ch-src-group-meta">
                            <b>{group.source.name}</b>
                            <span className="ch-pill">{group.source.kind === 'git' ? 'git' : '本地'}</span>
                            <small>同步于 {fmtAgo(syncAts[group.source.id] ?? null)}</small>
                          </div>
                          {importableCount > 0 && (
                            <button
                              type="button"
                              className="btn ch-btn-xs"
                              disabled={Boolean(busyKey) || writesBlocked}
                              onClick={() => void handleImportAllGroup(group)}
                            >
                              <CloudDownload size={12} /> {allBusy ? '导入中…' : `全部导入 (${importableCount})`}
                            </button>
                          )}
                        </div>
                        <div className="ch-disc-grid">
                          {group.skills.map((asset, idx) => {
                            const key = `src:${group.source.id}:${asset.path}`
                            const alreadyIn = Boolean(asset.importedAs) || installedSkillNames.has(asset.name)
                            return (
                              <article key={`${asset.path}-${idx}`} className="ch-disc-item">
                                <div className="ch-disc-item-head">
                                  <b>{asset.name}</b>
                                  <span className="ch-disc-owner">{asset.path}</span>
                                </div>
                                <p>{asset.description || '来自已登记扩展源'}</p>
                                <div className="ch-disc-foot">
                                  <span className="ch-disc-source-tag">{group.source.name}</span>
                                  {alreadyIn ? (
                                    <span className="ch-pill ok"><Check size={11} /> 已入库{asset.importedAs && asset.importedAs !== asset.name ? ` (${asset.importedAs})` : ''}</span>
                                  ) : (
                                    <button
                                      type="button"
                                      className="btn primary ch-btn-xs"
                                      disabled={Boolean(busyKey) || writesBlocked}
                                      onClick={() => void handleImportFromSource(group.source.id, asset)}
                                    >
                                      <CloudDownload size={12} /> {busyKey === key ? '导入中…' : '导入'}
                                    </button>
                                  )}
                                </div>
                              </article>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  )
}
