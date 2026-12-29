import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { AlertTriangle, Check, GitPullRequestArrow, Info, X } from 'lucide-react'
import type {
  GitBaseBranch,
  GitBaseBranchSource,
  GitRefsData,
  GitRestackData,
  GitRestackPlanData,
  GitUiBridge,
  GitWorkbenchStatus
} from '../../../../shared/git-ui'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { ui } from '../../ui/interaction-center'
import { type GitActions } from './controls'

const MAX_PREVIEW_COMMITS = 8
const MAX_CONFLICT_FILES = 5
const BASE_OVERRIDE_PREFIX = 'git-base-override:'
const AUTOSQUASH_RE = /^(?:fixup|squash)!\s+/i

const BASE_SOURCE_LABELS: Record<GitBaseBranchSource, string> = {
  'remote-head': '远端 HEAD',
  'remote-default': '远端默认分支',
  'init-default': 'init.defaultBranch',
  guess: '推测',
  none: '无'
}

const overrideListeners = new Set<() => void>()

function subscribeBaseOverride(listener: () => void): () => void {
  overrideListeners.add(listener)
  return () => { overrideListeners.delete(listener) }
}

function getBaseOverride(repoDir: string): string | null {
  if (!repoDir) return null
  try {
    const value = window.localStorage.getItem(`${BASE_OVERRIDE_PREFIX}${repoDir}`)
    return value && value.trim() ? value : null
  } catch {
    return null
  }
}

export function setBaseBranchOverride(repoDir: string, branchName: string | null): void {
  if (!repoDir) return
  try {
    const key = `${BASE_OVERRIDE_PREFIX}${repoDir}`
    if (branchName && branchName.trim()) window.localStorage.setItem(key, branchName.trim())
    else window.localStorage.removeItem(key)
  } catch {}
  for (const listener of [...overrideListeners]) listener()
}

export function describeBaseBranchSource(source: GitBaseBranchSource): string {
  return BASE_SOURCE_LABELS[source] ?? '推测'
}

export function resolveEffectiveBaseBranch(refs: GitRefsData, overrideName: string | null): {
  detectedBase?: GitBaseBranch
  effectiveBase?: GitBaseBranch
  isOverridden: boolean
} {
  const detectedBase = refs.baseBranch && refs.baseBranch.name && refs.baseBranch.source !== 'none'
    ? refs.baseBranch
    : undefined
  if (!overrideName) {
    return { detectedBase, effectiveBase: detectedBase, isOverridden: false }
  }
  const branch = refs.localBranches.find(item => item.name === overrideName)
  if (!branch) {
    if (refs.localBranches.length === 0) {
      return { detectedBase, effectiveBase: detectedBase, isOverridden: false }
    }
    return { detectedBase, effectiveBase: detectedBase, isOverridden: false }
  }
  if (detectedBase && branch.name === detectedBase.name) {
    return { detectedBase, effectiveBase: detectedBase, isOverridden: false }
  }
  const remote = branch.upstream && !branch.upstreamGone
    ? refs.remoteBranches.find(item => item.name === branch.upstream || `refs/remotes/${item.name}` === branch.upstream)
    : undefined
  return {
    detectedBase,
    isOverridden: true,
    effectiveBase: {
      name: branch.name,
      ...(branch.sha ? { sha: branch.sha } : {}),
      ...(remote ? { upstreamRef: `refs/remotes/${remote.name}`, upstreamSha: remote.sha } : {}),
      source: detectedBase?.source ?? 'guess'
    }
  }
}

export function useBaseBranch(repoDir: string, refs: GitRefsData) {
  const overrideName = useSyncExternalStore(
    subscribeBaseOverride,
    () => getBaseOverride(repoDir),
    () => null
  )
  return useMemo(() => resolveEffectiveBaseBranch(refs, overrideName), [refs, overrideName])
}

export interface OntoOption {
  key: string
  label: string
  sha: string
  kind: 'local' | 'remote'
}

export interface GitRestackDialogProps {
  status: GitWorkbenchStatus
  refs: GitRefsData
  baseBranch?: GitBaseBranch
  actions?: Pick<GitActions, 'api' | 'run'> & { busy?: boolean }
  api?: GitUiBridge
  ontoPreset?: string | { sha: string; label?: string; chooseOnto?: boolean }
  chooseOnto?: boolean
  onClose: () => void
  onDone?: (data: GitRestackData) => void
}

export function GitRestackDialog({
  status,
  refs,
  baseBranch,
  actions,
  api: apiProp,
  ontoPreset,
  chooseOnto: chooseOntoProp = false,
  onClose,
  onDone
}: GitRestackDialogProps) {
  const titleId = useId()
  const api = apiProp ?? actions?.api
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const effectiveBase = baseBranch && baseBranch.name && baseBranch.source !== 'none'
    ? baseBranch
    : refs.baseBranch && refs.baseBranch.name && refs.baseBranch.source !== 'none'
      ? refs.baseBranch
      : undefined

  const presetSha = typeof ontoPreset === 'string' ? ontoPreset : ontoPreset?.sha
  const presetLabel = typeof ontoPreset === 'object' ? ontoPreset?.label : undefined
  const chooseOnto = chooseOntoProp || (typeof ontoPreset === 'object' && Boolean(ontoPreset?.chooseOnto)) || !effectiveBase

  const localBaseName = effectiveBase?.name || ''
  const localBaseSha = effectiveBase?.sha
    || (localBaseName ? refs.localBranches.find(item => item.name === localBaseName)?.sha : undefined)
    || ''
  const upstreamRef = effectiveBase?.upstreamRef || ''
  const remoteDisplayName = upstreamRef.replace(/^refs\/remotes\//, '')
  const remoteBaseSha = effectiveBase?.upstreamSha
    || (remoteDisplayName ? refs.remoteBranches.find(item => item.name === remoteDisplayName)?.sha : undefined)
    || ''
  const hasRemoteDistinct = Boolean(upstreamRef && remoteBaseSha && localBaseSha && remoteBaseSha !== localBaseSha)

  const candidateOptions = useMemo<OntoOption[]>(() => {
    const current = !status.detached ? status.branch : ''
    const list: OntoOption[] = []
    for (const branch of refs.localBranches) {
      if (!branch.sha || branch.name === current) continue
      list.push({ key: `local:${branch.name}`, label: branch.name, sha: branch.sha, kind: 'local' })
    }
    for (const remote of refs.remoteBranches) {
      if (!remote.sha) continue
      list.push({ key: `remote:${remote.name}`, label: remote.name, sha: remote.sha, kind: 'remote' })
    }
    return list
  }, [refs.localBranches, refs.remoteBranches, status.branch, status.detached])

  const initialMode = useMemo<'local' | 'remote' | 'custom'>(() => {
    if (chooseOnto) return 'custom'
    if (presetSha) {
      if (hasRemoteDistinct && presetSha === remoteBaseSha) return 'remote'
      if (localBaseSha && presetSha === localBaseSha) return 'local'
      return 'custom'
    }
    return localBaseSha ? 'local' : hasRemoteDistinct ? 'remote' : 'custom'
  }, [chooseOnto, presetSha, hasRemoteDistinct, remoteBaseSha, localBaseSha])

  const [targetKind, setTargetKind] = useState<'local' | 'remote' | 'custom'>(initialMode)
  const [customOnto, setCustomOnto] = useState<string>(() => {
    if (presetSha) return presetSha
    if (localBaseSha && effectiveBase?.name !== status.branch) return localBaseSha
    return candidateOptions[0]?.sha || ''
  })

  const selectedOnto = targetKind === 'remote' && hasRemoteDistinct
    ? remoteBaseSha
    : targetKind === 'local' && localBaseSha
      ? localBaseSha
      : customOnto

  const selectedTargetLabel = useMemo(() => {
    if (targetKind === 'remote' && remoteDisplayName) return remoteDisplayName
    if (targetKind === 'local' && localBaseName) return localBaseName
    if (presetLabel && selectedOnto === presetSha) return presetLabel
    const matched = candidateOptions.find(item => item.sha === selectedOnto)
    return matched?.label || localBaseName || selectedOnto.slice(0, 7)
  }, [targetKind, remoteDisplayName, localBaseName, presetLabel, selectedOnto, presetSha, candidateOptions])

  const [remoteAhead, setRemoteAhead] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [unsupported, setUnsupported] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [plan, setPlan] = useState<GitRestackPlanData | null>(null)
  const [updateRefs, setUpdateRefs] = useState(true)

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open: true,
    onClose: () => { if (!submitting) onClose() },
    kind: 'modal',
    name: 'git-restack',
    trap: true
  })

  useEffect(() => {
    if (!api || !hasRemoteDistinct || !localBaseName || !upstreamRef || typeof api.compareRefs !== 'function') {
      setRemoteAhead(null)
      return
    }
    let active = true
    void api.compareRefs({ dir: status.dir, baseRef: localBaseName, targetRef: upstreamRef })
      .then(result => {
        if (!active) return
        if (result.ok && typeof result.data.aheadCount === 'number' && result.data.aheadCount > 0) {
          setRemoteAhead(result.data.aheadCount)
        } else {
          setRemoteAhead(null)
        }
      })
      .catch(() => {
        if (active) setRemoteAhead(null)
      })
    return () => { active = false }
  }, [api, status.dir, hasRemoteDistinct, localBaseName, upstreamRef])

  useEffect(() => {
    let active = true
    setLoading(true)
    setUnsupported(false)
    setLoadError('')
    setPlan(null)
    setUpdateRefs(true)

    if (!api || typeof api.restackPlan !== 'function') {
      setLoading(false)
      setUnsupported(true)
      return () => { active = false }
    }
    if (!selectedOnto) {
      setLoading(false)
      setLoadError('没有可用的目标基底分支')
      return () => { active = false }
    }

    void api.restackPlan({ dir: status.dir, onto: selectedOnto }).then(result => {
      if (!active) return
      setLoading(false)
      if (!result.ok) {
        if (result.code === 'unsupported') setUnsupported(true)
        else setLoadError(result.error || '生成 Restack 计划失败')
        return
      }
      setPlan(result.data)
    }).catch(error => {
      if (!active) return
      setLoading(false)
      setLoadError(error instanceof Error ? error.message : String(error))
    })

    return () => { active = false }
  }, [api, status.dir, selectedOnto])

  const blockedText = plan?.blocked?.trim() || ''
  const isUpToDate = Boolean(plan && !blockedText && plan.upToDate)
  const isCloseOnly = unsupported || Boolean(loadError) || Boolean(blockedText) || isUpToDate
  const isWarnHeader = Boolean(blockedText) || Boolean(loadError) || unsupported || plan?.preview === 'conflict'
  const branchName = plan?.branch || status.branch || 'HEAD'
  const canSubmit = !loading && !submitting && !actions?.busy && !isCloseOnly && Boolean(plan) && typeof api?.restack === 'function'

  const commits = plan?.commits ?? []
  const visibleCommits = commits.slice(0, MAX_PREVIEW_COMMITS)
  const hiddenCommitCount = commits.length - visibleCommits.length
  const conflictFiles = plan?.conflictFiles ?? []
  const visibleConflictFiles = conflictFiles.slice(0, MAX_CONFLICT_FILES)

  const primaryLabel = submitting
    ? '正在 Restack…'
    : plan?.preview === 'conflict'
      ? '仍然 Restack'
      : commits.length > 0
        ? `Restack ${commits.length} 个提交`
        : '执行 Restack'

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSubmit || !plan || !api || typeof api.restack !== 'function') return
    const onto = plan.onto || selectedOnto
    setSubmitting(true)
    try {
      const call = () => api.restack!({
        dir: status.dir,
        onto,
        ...(plan.updateRefsSupported ? { updateRefs } : {}),
        expectedHeadSha: status.headSha,
        expectedBranch: status.detached ? '' : status.branch
      })
      const result = actions?.run
        ? await actions.run(call, { label: '正在 Restack…', expectedStatus: status })
        : await call().then(res => (res.ok ? res.data : undefined))

      if (!mountedRef.current) return
      if (result) {
        const shortSha = (result.onto || onto).slice(0, 7)
        const skippedText = result.skipped && result.skipped > 0 ? ` · ${result.skipped} 个空提交被跳过` : ''
        ui.toast.success(`已 Restack：${result.branch || branchName} · ${result.replayed} 个提交重放到 ${shortSha} 之上${skippedText}`)
        onDone?.(result)
        onClose()
        return
      }
      onClose()
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }

  return (
    <div
      className="overlay"
      ref={layerRef}
      onClick={event => {
        if (event.target === event.currentTarget && !submitting) onClose()
      }}
    >
      <div
        className="dialog gw-dialog gw-restack-dialog"
        role={blockedText ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className={`gw-dialog-head${isWarnHeader ? ' is-warn' : ''}`}>
          <h2 id={titleId} className="gw-dialog-title">
            {blockedText
              ? <AlertTriangle size={17} strokeWidth={1.75} aria-hidden="true" />
              : <GitPullRequestArrow size={17} strokeWidth={1.75} aria-hidden="true" />}
            <span>{blockedText ? '无法 Restack' : `Restack：${branchName}`}</span>
          </h2>
          <button
            type="button"
            className="gw-btn gw-btn-ghost gw-btn-sm gw-dialog-close"
            aria-label="关闭"
            disabled={submitting}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        {!blockedText && !unsupported && !loadError && !isUpToDate && (
          <p className="gw-dialog-sub">
            把本分支的提交重放到新基底之上。提交内容不变，但 SHA 会改写；已推送的分支之后需要强推（工作台推送时会要求确认租约）。
          </p>
        )}

        <form className="gw-restack-form" onSubmit={event => void handleSubmit(event)}>
          <div className="gw-restack-body">
            {!blockedText && !unsupported && (
              <div className="gw-restack-onto">
                <span className="gw-restack-onto-label">新基底</span>
                {targetKind === 'custom' ? (
                  <select
                    className="gw-select gw-restack-select"
                    aria-label="选择新基底"
                    disabled={submitting || candidateOptions.length === 0}
                    value={customOnto}
                    onChange={event => setCustomOnto(event.target.value)}
                  >
                    {candidateOptions.some(item => item.kind === 'local') && (
                      <optgroup label="本地分支">
                        {candidateOptions.filter(item => item.kind === 'local').map(item => (
                          <option key={item.key} value={item.sha}>{item.label} · {item.sha.slice(0, 7)}</option>
                        ))}
                      </optgroup>
                    )}
                    {candidateOptions.some(item => item.kind === 'remote') && (
                      <optgroup label="远端分支">
                        {candidateOptions.filter(item => item.kind === 'remote').map(item => (
                          <option key={item.key} value={item.sha}>{item.label} · {item.sha.slice(0, 7)}</option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                ) : (
                  <>
                    <label className="gw-restack-onto-opt">
                      <input
                        type="radio"
                        name="restack-onto"
                        checked={targetKind === 'local'}
                        disabled={submitting || !localBaseSha}
                        onChange={() => setTargetKind('local')}
                      />
                      <span>本地 <code>{localBaseName}</code></span>
                      {localBaseSha && <span className="gw-mono gw-restack-sha">{localBaseSha.slice(0, 7)}</span>}
                    </label>
                    {hasRemoteDistinct ? (
                      <span
                        className={`gw-pill ${remoteAhead !== null ? 'gw-pill-ok' : 'gw-pill-muted'}`}
                        title={remoteAhead !== null
                          ? `远端 ${remoteDisplayName} 比本地 ${localBaseName} 多 ${remoteAhead} 个提交`
                          : `远端跟踪分支 ${remoteDisplayName}`}
                      >
                        {remoteAhead !== null ? `远端领先 ${remoteAhead}` : '远端'}
                      </span>
                    ) : <span />}

                    {hasRemoteDistinct && (
                      <>
                        <span />
                        <label className="gw-restack-onto-opt">
                          <input
                            type="radio"
                            name="restack-onto"
                            checked={targetKind === 'remote'}
                            disabled={submitting}
                            onChange={() => setTargetKind('remote')}
                          />
                          <span>远端 <code>{remoteDisplayName}</code></span>
                          <span className="gw-mono gw-restack-sha">{remoteBaseSha.slice(0, 7)}</span>
                        </label>
                        <span />
                      </>
                    )}
                  </>
                )}
              </div>
            )}

            {loading && (
              <div className="gw-restack-state" role="status">
                <span className="gw-log-spin" aria-hidden="true" />
                <span>正在生成 Restack 计划…</span>
              </div>
            )}

            {!loading && unsupported && (
              <div className="gw-restack-note is-warn" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>主进程尚未支持 Restack</span>
              </div>
            )}

            {!loading && !unsupported && loadError && (
              <div className="gw-restack-note is-warn" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{loadError}</span>
              </div>
            )}

            {!loading && !unsupported && !loadError && blockedText && (
              <div className="gw-restack-note is-warn" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{blockedText}</span>
              </div>
            )}

            {!loading && !unsupported && !loadError && isUpToDate && (
              <div className="gw-restack-note is-ok" role="status">
                <Check size={14} aria-hidden="true" />
                <span>已在 <code>{selectedTargetLabel}</code> 最新提交之上，无需 Restack。</span>
              </div>
            )}

            {!loading && !unsupported && !loadError && plan && !blockedText && !isUpToDate && (
              <>
                {visibleCommits.length > 0 && (
                  <div className="gw-restack-table">
                    <table aria-label="待重放提交">
                      <thead>
                        <tr>
                          <th style={{ width: '76px' }}>提交</th>
                          <th>说明</th>
                          <th style={{ width: '82px' }}>作者</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visibleCommits.map(commit => {
                          const isAutosquash = AUTOSQUASH_RE.test(commit.subject)
                          return (
                            <tr key={commit.sha}>
                              <td className="gw-mono gw-restack-sha">{commit.shortHash}</td>
                              <td>
                                <div className="gw-restack-subject-cell">
                                  <span className="gw-restack-subject" title={commit.subject}>{commit.subject}</span>
                                  {isAutosquash && <span className="gw-pill gw-pill-muted">并入上一条</span>}
                                </div>
                              </td>
                              <td className="gw-restack-author" title={commit.author}>{commit.author}</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                    {hiddenCommitCount > 0 && (
                      <div className="gw-restack-more">… 共 {commits.length} 个提交</div>
                    )}
                  </div>
                )}

                {plan.mergeCount > 0 && (
                  <div className="gw-restack-note is-warn" role="note">
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>{plan.mergeCount} 个合并提交会被展平</span>
                  </div>
                )}

                {plan.preview === 'clean' && (
                  <div className="gw-restack-note is-ok" role="note">
                    <Check size={14} aria-hidden="true" />
                    <span>冲突预检（按净变更近似）：未发现冲突</span>
                  </div>
                )}

                {plan.preview === 'conflict' && (
                  <div className="gw-restack-note is-warn" role="note">
                    <AlertTriangle size={14} aria-hidden="true" />
                    <div className="gw-restack-note-content">
                      <span>
                        预检：可能产生冲突{conflictFiles.length > 0 ? `（${conflictFiles.length} 个文件）` : ''}。冲突时变基会停在现场，可在冲突区手工解决或派 Agent 处理，也可随时中止回到原状。
                      </span>
                      {visibleConflictFiles.length > 0 && (
                        <ul className="gw-restack-files">
                          {visibleConflictFiles.map(file => <li key={file} title={file}>{file}</li>)}
                          {conflictFiles.length > MAX_CONFLICT_FILES && (
                            <li>… 共 {conflictFiles.length} 个文件</li>
                          )}
                        </ul>
                      )}
                    </div>
                  </div>
                )}

                {plan.preview === 'unknown' && (
                  <div className="gw-restack-note is-muted" role="note">
                    <Info size={14} aria-hidden="true" />
                    <span>冲突预检：{plan.previewReason || '无法可靠模拟'}</span>
                  </div>
                )}

                {plan.updateRefsSupported && (
                  <label className="gw-restack-check">
                    <input
                      type="checkbox"
                      checked={updateRefs}
                      disabled={submitting}
                      onChange={event => setUpdateRefs(event.target.checked)}
                    />
                    <span>
                      同步移动范围内指向这些提交的分支（--update-refs）
                      {plan.movableBranches.length > 0 && `：同时移动：${plan.movableBranches.join(', ')}`}
                    </span>
                  </label>
                )}
              </>
            )}
          </div>

          <div className="dialog-footer gw-dialog-foot">
            {isCloseOnly ? (
              <button type="button" className="gw-btn gw-btn-primary" disabled={submitting} onClick={onClose}>
                关闭
              </button>
            ) : (
              <>
                <button type="button" className="gw-btn" disabled={submitting} onClick={onClose}>
                  取消
                </button>
                <button type="submit" className="gw-btn gw-btn-primary" disabled={!canSubmit}>
                  {primaryLabel}
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    </div>
  )
}
