import { useCallback, useRef, useState } from 'react'
import { AlertTriangle, Bot, Check, CircleX } from 'lucide-react'
import type { GitConflictMarker, GitConflictVersionsData, GitUiDiffData, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { revealGitFile } from './gitFileActions'
import { AgentSelect, expectedRevision, type GitActions, type GitFailure } from './controls'
import { ConflictMarkerDialog, ConflictResolver } from './ConflictResolver'

interface Props {
  status: GitWorkbenchStatus
  actions: GitActions
  onPreview: (file?: string) => void
  autoResolveConflict?: boolean
  onToggleAutoResolve?: (enabled: boolean) => void
}

const CONFLICT_LABELS = { merge: '合并', rebase: '变基', 'cherry-pick': '拣选', revert: '撤销' } as const

function splitCommitLabel(label: string): { sha?: string; subject: string } {
  const trimmed = label.trim()
  if (!trimmed) return { subject: '' }
  const match = /^([0-9a-f]{6,16})(?:\s+([\s\S]*))?$/i.exec(trimmed)
  if (match) return { sha: match[1], subject: match[2] ?? '' }
  return { subject: trimmed }
}

interface MarkerRequest {
  files: GitConflictMarker[]
  proceedLabel: string
  retry: () => void
}

export function ConflictBanner({ status, actions, onPreview, autoResolveConflict = false, onToggleAutoResolve }: Props) {
  const { conflictKind: kind, conflictFiles: files, markerFiles, dir } = status
  const { api, choice, run, confirm, dispatch } = actions
  const [markerRequest, setMarkerRequest] = useState<MarkerRequest>()
  const rebaseProgress = kind === 'rebase' && status.conflictProgress && status.conflictProgress.total > 0
    ? status.conflictProgress
    : undefined
  const progressKey = rebaseProgress ? `${dir}\0${status.headSha}\0${rebaseProgress.step}\0${rebaseProgress.total}` : ''
  const progressKeyRef = useRef(progressKey)
  progressKeyRef.current = progressKey
  const [replayLabel, setReplayLabel] = useState<{ key: string; text: string }>()
  // api.conflictVersions 必须是稳定引用（useCallback），否则 Resolver 的预取 effect 每次渲染都会重新拉取。
  const fetchVersions = useCallback((file: string): Promise<GitConflictVersionsData | undefined> => {
    if (typeof api.conflictVersions !== 'function') return Promise.resolve(undefined)
    return api.conflictVersions({ dir, file }).then(result => {
      if (!result.ok) return undefined
      const key = progressKeyRef.current
      if (key && result.data.theirsLabel) {
        setReplayLabel(prev => (prev?.key === key && prev.text === result.data.theirsLabel ? prev : { key, text: result.data.theirsLabel }))
      }
      return result.data
    }).catch(() => undefined)
  }, [api, dir])
  const fetchWorkingDiff = useCallback((file: string): Promise<GitUiDiffData | undefined> => {
    return api.diff({ dir, file, scope: 'unstaged' }).then(result => result.ok ? result.data : undefined)
      .catch(() => undefined)
  }, [api, dir])
  if (!kind && !files.length && !markerFiles?.length) return null
  const disabled = actions.busy || status.ownership !== 'writable-main'
  const kindLabel = kind ? CONFLICT_LABELS[kind] : ''
  const merging = !!status.pendingMerge
  const versionsAvailable = typeof api.conflictVersions === 'function'
  const sideName = (side: 'ours' | 'theirs') => side === 'ours' ? '己方' : '对方'

  async function runFlow(abort: boolean, extra: { allowConflictMarkers?: boolean; skipEmpty?: boolean } = {}) {
    if (!kind) return
    let failure: GitFailure | undefined
    const result = await run(() => abort
      ? api.conflictAbort({ dir, kind, ...extra })
      : api.conflictContinue({ dir, kind, ...extra }), {
      label: abort ? `正在中止${kindLabel}并恢复…` : `正在继续完成${kindLabel}…`,
      onFailure: failed => { failure = failed }
    })
    if (result) { ui.toast.info(result.message); return }
    const failed = failure
    if (!failed) return
    if (failed.markerFiles?.length) {
      setMarkerRequest({ files: failed.markerFiles, proceedLabel: abort ? '仍要中止' : '仍要继续',
        retry: () => { void runFlow(abort, { ...extra, allowConflictMarkers: true }) } })
      return
    }
    if (!abort && failed.emptyStep) {
      if (await ui.confirm({ title: '跳过这个提交？',
        body: `${failed.emptyStep.subject}（${failed.emptyStep.sha.slice(0, 7)}）已经没有改动，可以跳过它继续。`, confirmText: '跳过' })) {
        await runFlow(abort, { ...extra, skipEmpty: true })
      }
    }
  }

  async function finish(abort: boolean) {
    if (!kind) return
    if (abort && !await ui.confirm({ title: `中止${kindLabel}并恢复？`, danger: true, confirmText: '中止恢复',
      body: '本次冲突处理过程中尚未提交的修改可能丢失。' })) return
    await runFlow(abort)
  }

  const adopt = (file: string, side: 'ours' | 'theirs') => {
    void (async () => {
      const result = await run(() => api.conflictResolveSide({ dir, file, side, markResolved: true }), {
        label: `正在采用${sideName(side)}版本…`
      })
      if (result) ui.toast.success(`已采用${sideName(side)}版本并标记已解决`)
    })()
  }
  // 新解决器的「用这一版」选边前确认会替换整个文件；旧版降级路径保持原有直调行为
  const adoptConfirmed = (file: string, side: 'ours' | 'theirs') => {
    void (async () => {
      if (!await confirm(`采用${sideName(side)}版本？`, `将用${sideName(side)}的版本替换整个文件，并标记为已解决：\n${file}`, '用这一版')) return
      adopt(file, side)
    })()
  }

  const markResolved = (file: string) => {
    void (async () => {
      let failure: GitFailure | undefined
      await run(() => api.stage({ dir, files: [file], resolving: true, ...expectedRevision(status) }), {
        label: `正在将 ${file} 标记为已解决…`,
        onFailure: failed => { failure = failed }
      })
      if (failure?.markerFiles?.length) {
        setMarkerRequest({ files: failure.markerFiles, proceedLabel: '仍要标记已解决',
          retry: () => { void run(() => api.stage({ dir, files: [file], resolving: true, allowConflictMarkers: true }), { label: `正在将 ${file} 标记为已解决…` }) } })
      }
    })()
  }

  const headline = merging && !files.length ? '合并待提交'
    : files.length ? (kind ? `正在${kindLabel}，遇到 ${files.length} 个文件冲突` : `有 ${files.length} 个未合并文件`)
    : kind ? `${kindLabel}冲突已全部解决，可继续` : ''
  const stepGuide = merging
    ? files.length ? '可以选择一方的版本，或在编辑器中修改后点「标记已解决」。全部解决后，在工作区检查并提交合并。' : '请在工作区核对暂存内容和提交说明，点击「提交合并」完成合并。'
    : files.length
      ? kind ? '选一方的版本，或在编辑器里改好后点「标记已解决」。全部解决后点「完成' + kindLabel + '」，随时可以「放弃' + kindLabel + '」退回。'
        : '这可能是恢复贮藏留下的冲突。选一方的版本，或改好后点「标记已解决」，然后直接在工作区提交。'
      : `所有冲突已处理完毕，点击「完成${kindLabel}」继续。`

  const activeReplayLabel = replayLabel && replayLabel.key === progressKey ? replayLabel.text : ''
  const parsedReplay = activeReplayLabel ? splitCommitLabel(activeReplayLabel) : undefined
  const clampedStep = rebaseProgress ? Math.min(rebaseProgress.total, Math.max(1, rebaseProgress.step)) : 0
  const progressPct = rebaseProgress ? Math.round((clampedStep / rebaseProgress.total) * 100) : 0

  return <section className="gw-conflict" aria-label="冲突处理">
    {(kind || !!files.length) && <><div className="gw-row gw-wrap">
      <strong className="gw-conflict-title">
        <AlertTriangle size={15} aria-hidden="true" />
        {rebaseProgress ? (
          <span>
            变基停在第 {rebaseProgress.step} / {rebaseProgress.total} 个提交
            {parsedReplay && (parsedReplay.sha || parsedReplay.subject) && (
              <>
                ：
                {parsedReplay.sha && <span className="gw-mono">{parsedReplay.sha}</span>}
                {parsedReplay.sha && parsedReplay.subject ? ' ' : ''}
                {parsedReplay.subject}
              </>
            )}
          </span>
        ) : headline}
      </strong>
      {!!files.length && <>
        <AgentSelect choice={choice} disabled={disabled} />
        <button className="gw-btn gw-btn-sm gw-btn-ai" disabled={disabled} title="派发 Agent 结合上下文解决所有冲突文件"
          onClick={() => void dispatch({ action: 'resolve-conflict', files, conflictKind: kind })}><Bot size={13} aria-hidden="true" />派 Agent 解决</button>
        {onToggleAutoResolve && <label className="gw-auto-resolve-opt" title="开启后，拉取或推送合并遇到冲突时将自动派发 Agent 解决">
          <input type="checkbox" checked={autoResolveConflict} onChange={event => onToggleAutoResolve(event.target.checked)} />
          <span>遇冲突自动派 Agent</span>
        </label>}
      </>}
      {merging && <button className="gw-btn gw-btn-sm" onClick={() => onPreview()}>查看合并结果</button>}
      {kind && !merging && <button className="gw-btn gw-btn-sm gw-btn-primary" disabled={disabled || !!files.length}
        title="所有冲突文件标记已解决后，继续完成当前流程" onClick={() => void finish(false)}><Check size={13} aria-hidden="true" />完成{kindLabel}</button>}
      {kind && <button className="gw-btn gw-btn-sm gw-btn-danger" disabled={disabled} title="中止并恢复到冲突前的状态" onClick={() => void finish(true)}><CircleX size={13} aria-hidden="true" />放弃{kindLabel}</button>}
    </div>
    {rebaseProgress && <>
      <div
        className="gw-rebase-prog"
        role="progressbar"
        aria-valuemin={1}
        aria-valuemax={rebaseProgress.total}
        aria-valuenow={clampedStep}
        aria-label={`变基进度第 ${rebaseProgress.step} / ${rebaseProgress.total} 个提交`}
      >
        <div className="gw-rebase-bar"><span style={{ width: `${progressPct}%` }} /></div>
        <span className="gw-dim gw-mono">{rebaseProgress.step} / {rebaseProgress.total}</span>
      </div>
      {rebaseProgress.total > 1 && rebaseProgress.total <= 12 && (
        <div className="gw-rebase-steps" aria-hidden="true">
          {Array.from({ length: rebaseProgress.total }, (_, idx) => {
            const stepNum = idx + 1
            const stateClass = stepNum < rebaseProgress.step ? 'is-done' : stepNum === rebaseProgress.step ? 'is-now' : undefined
            const text = stepNum === rebaseProgress.step && activeReplayLabel ? activeReplayLabel : `第 ${stepNum} 步`
            return <b key={stepNum} className={stateClass} title={text}>{text}</b>
          })}
        </div>
      )}
    </>}
    <div className="gw-conflict-steps">{stepGuide}</div></>}
    {markerFiles?.length ? <div className="gw-marker-note" role="status">
      <span>{markerFiles.length} 个文件仍残留冲突标记：</span>
      {markerFiles.slice(0, 6).map(file => <button key={file} type="button" className="gw-path" title={file} onClick={() => onPreview(file)}>{file}</button>)}
      {markerFiles.length > 6 && <span className="gw-dim">等 {markerFiles.length} 个</span>}
      <button type="button" className="gw-btn gw-btn-sm" title="用系统默认编辑器打开第一个文件"
        onClick={() => void revealGitFile(api, dir, markerFiles[0], true)}>打开编辑器</button>
      <button type="button" className="gw-btn gw-btn-sm gw-btn-ai" disabled={disabled} title="派发 Agent 清理残留的冲突标记"
        onClick={() => void dispatch({ action: 'resolve-conflict', files: markerFiles, conflictKind: kind })}>派 Agent 处理</button>
    </div> : null}
    {kind === 'rebase' && <div className="gw-dim">提示：变基中「己方」指目标分支内容，「对方」指正在重放的提交内容。</div>}
    {!!files.length && (versionsAvailable
      ? <ConflictResolver status={status} files={files} disabled={disabled}
        oursHint={kind === 'rebase' ? '（目标分支）' : '（当前分支）'} theirsHint={kind === 'rebase' ? '（正在重放）' : kind ? '（要合入的）' : ''}
        onPreview={onPreview} onAdopt={adoptConfirmed} onMarkResolved={markResolved}
        onOpenFile={file => { void revealGitFile(api, dir, file, true) }} fetchVersions={fetchVersions} fetchWorkingDiff={fetchWorkingDiff} />
      : <div className="gw-conflict-list">
        {files.map(file => <div key={file} className="gw-row gw-file">
          <button className="gw-path" title={file} onClick={() => onPreview(file)}><b data-code="U">U</b><span className="gw-clip">{file}</span></button>
          <button className="gw-btn gw-btn-sm" disabled={disabled} title="保留当前分支的内容并标记已解决" onClick={() => void adopt(file, 'ours')}>采用己方（本地）</button>
          <button className="gw-btn gw-btn-sm" disabled={disabled} title="采用传入分支的内容并标记已解决" onClick={() => void adopt(file, 'theirs')}>采用对方</button>
          <button className="gw-btn gw-btn-sm" disabled={disabled} title="如果你已在编辑器中手动解决此文件冲突，点此加入暂存区并标记已解决" onClick={() => void markResolved(file)}><Check size={13} aria-hidden="true" />标记已解决</button>
        </div>)}
      </div>)}
    {markerRequest && <ConflictMarkerDialog request={{ files: markerRequest.files, proceedLabel: markerRequest.proceedLabel }}
      onClose={() => setMarkerRequest(undefined)}
      onGo={file => { setMarkerRequest(undefined); onPreview(file) }}
      onProceed={() => { const retry = markerRequest.retry; setMarkerRequest(undefined); retry() }} />}
  </section>
}
