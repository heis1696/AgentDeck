import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { AlertTriangle, GitBranch, X } from 'lucide-react'
import type {
  GitLogCommit,
  GitRebasePlanCommit,
  GitRebasePlanData,
  GitRebaseStep,
  GitRebaseStepAction,
  GitWorkbenchStatus
} from '../../../../shared/git-ui'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { ui } from '../../ui/interaction-center'
import { type GitActions, type GitFailure } from './controls'

export interface RebasePlanDialogProps {
  status: GitWorkbenchStatus
  ontoCommit: Pick<GitLogCommit, 'hash' | 'shortHash' | 'subject'> & { refs?: GitLogCommit['refs'] }
  actions: GitActions
  onClose: () => void
}

interface PlanRow extends GitRebasePlanCommit {
  action: GitRebaseStepAction
  message: string
}

const ACTIONS: readonly GitRebaseStepAction[] = ['pick', 'squash', 'fixup', 'reword', 'drop']

function initialActionFor(commit: GitRebasePlanCommit): GitRebaseStepAction {
  if (!commit.fixupTarget) return 'pick'
  return commit.subject.startsWith('squash! ') ? 'squash' : 'fixup'
}

function splitAutosquashPrefix(subject: string): { prefix?: string; rest: string } {
  const match = /^(fixup!\s+|squash!\s+)([\s\S]*)$/.exec(subject)
  if (!match) return { rest: subject }
  return { prefix: match[1], rest: match[2] }
}

function countRewrittenCommits(rowsNewestFirst: readonly PlanRow[]): number {
  let count = 0
  let hasBase = false
  for (let i = rowsNewestFirst.length - 1; i >= 0; i--) {
    const row = rowsNewestFirst[i]
    if (row.action === 'drop') continue
    if (row.action === 'pick' || row.action === 'reword') {
      count++
      hasBase = true
    } else if (row.action === 'squash' && !hasBase) {
      // 最底部若直接选为 squash 且前面没有保留提交，在计数上视作独立一组，避免统计归零
      count++
      hasBase = true
    }
  }
  return count
}

export function RebasePlanDialog({ status, ontoCommit, actions, onClose }: RebasePlanDialogProps) {
  const titleId = useId()
  const { api } = actions
  const [submitting, setSubmitting] = useState(false)
  const [loading, setLoading] = useState(true)
  const [unsupported, setUnsupported] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [submitError, setSubmitError] = useState('')
  const [plan, setPlan] = useState<GitRebasePlanData | null>(null)
  const [rows, setRows] = useState<PlanRow[]>([])
  const [updateRefs, setUpdateRefs] = useState(true)

  const openStatusRef = useRef(status)
  const ontoSha = ontoCommit.hash
  const ontoShort = ontoCommit.shortHash || ontoSha.slice(0, 7)

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open: true,
    onClose: () => { if (!submitting) onClose() },
    kind: 'modal',
    name: 'git-rebase-plan',
    trap: true
  })

  useEffect(() => {
    let active = true
    setLoading(true)
    setUnsupported(false)
    setLoadError('')
    setSubmitError('')
    setPlan(null)
    setRows([])
    setUpdateRefs(true)

    if (typeof api.rebasePlan !== 'function') {
      setLoading(false)
      setUnsupported(true)
      return () => { active = false }
    }

    void api.rebasePlan({ dir: status.dir, onto: ontoSha }).then(result => {
      if (!active) return
      setLoading(false)
      if (!result.ok) {
        if (result.code === 'unsupported') setUnsupported(true)
        else setLoadError(result.error || '生成变基计划失败')
        return
      }
      setPlan(result.data)
      if (!result.data.blocked) {
        setRows([...result.data.commits].reverse().map(commit => ({
          ...commit,
          action: initialActionFor(commit),
          message: commit.subject
        })))
      }
    }).catch(error => {
      if (!active) return
      setLoading(false)
      setLoadError(error instanceof Error ? error.message : String(error))
    })

    return () => { active = false }
  }, [api, status.dir, ontoSha])

  const rewrittenCount = useMemo(() => countRewrittenCommits(rows), [rows])
  const hasInvalidReword = useMemo(
    () => rows.some(row => row.action === 'reword' && !row.message.trim()),
    [rows]
  )

  const blockedReason = plan?.blocked?.trim() || ''
  const emptyPlan = !!plan && !blockedReason && rows.length === 0
  const showCloseLabel = unsupported || !!loadError || !!blockedReason || emptyPlan
  const canStart = !loading && !submitting && !actions.busy && !unsupported && !loadError
    && !blockedReason && rows.length > 0 && !hasInvalidReword

  function updateAction(index: number, nextAction: GitRebaseStepAction) {
    setSubmitError('')
    setRows(previous => previous.map((row, i) => {
      if (i !== index) return row
      return {
        ...row,
        action: nextAction,
        message: nextAction === 'reword' ? (row.message || row.subject) : row.message
      }
    }))
  }

  function updateMessage(index: number, value: string) {
    setSubmitError('')
    setRows(previous => previous.map((row, i) => (i === index ? { ...row, message: value } : row)))
  }

  function moveRow(index: number, delta: -1 | 1) {
    const target = index + delta
    if (target < 0 || target >= rows.length) return
    setSubmitError('')
    setRows(previous => {
      const next = [...previous]
      const [moved] = next.splice(index, 1)
      next.splice(target, 0, moved)
      return next
    })
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canStart || !plan) return

    const initial = openStatusRef.current
    if (status.headSha !== initial.headSha || status.branch !== initial.branch || status.detached !== initial.detached) {
      setSubmitError('仓库当前分支或提交已变化，请关闭并重新打开变基计划。')
      ui.toast.info('分支或提交已变化，请重新打开变基计划')
      return
    }

    const steps: GitRebaseStep[] = [...rows].reverse().map(row => (
      row.action === 'reword'
        ? { sha: row.sha, action: 'reword', message: row.message.trim() }
        : { sha: row.sha, action: row.action }
    ))

    setSubmitting(true)
    setSubmitError('')
    let failure: GitFailure | undefined
    try {
      const result = await actions.run(() => api.commitOp({
        dir: status.dir,
        op: 'rebase-interactive',
        onto: plan.onto || ontoSha,
        steps,
        ...(plan.updateRefsSupported ? { updateRefs } : {}),
        expectedHeadSha: initial.headSha,
        expectedBranch: initial.detached ? '' : initial.branch
      }), {
        label: '正在执行交互式变基…',
        expectedStatus: initial,
        onFailure: failed => { failure = failed }
      })

      if (result) {
        ui.toast.success(result.summary)
        onClose()
        return
      }
      if (failure?.code === 'conflict') {
        onClose()
        return
      }
      if (failure?.code === 'stale-ref') {
        setSubmitError('分支头已变化，请关闭并重新打开以获取最新变基计划。')
        ui.toast.info('分支状态已变化，请重新打开变基计划')
        return
      }
      if (failure?.code === 'unsupported') {
        setSubmitError('主进程尚未支持')
        return
      }
      if (failure) {
        setSubmitError(failure.error || '交互式变基失败')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const branchName = plan?.branch || status.branch || 'HEAD'
  const ontoRefs = ontoCommit.refs?.filter(ref => ref.name && ref.name !== 'HEAD').map(ref => ref.name) ?? []

  return (
    <div
      className="overlay"
      ref={layerRef}
      onClick={event => {
        if (event.target === event.currentTarget && !submitting) onClose()
      }}
    >
      <div className="dialog gw-dialog gw-rebase-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="gw-dialog-head">
          <h2 id={titleId} className="gw-dialog-title">
            <GitBranch size={17} strokeWidth={1.75} aria-hidden="true" />
            交互式变基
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

        <p className="gw-dialog-sub">
          {plan && !blockedReason && rows.length > 0
            ? <>把 <b className="gw-mono">{branchName}</b> 上「<span className="gw-rebase-sha gw-mono">{ontoShort}</span> 之后」的 {rows.length} 个提交重放到下面的提交上。历史会被改写。</>
            : <>准备对 <b className="gw-mono">{branchName}</b> 上「<span className="gw-rebase-sha gw-mono">{ontoShort}</span> 之后」的提交进行交互式变基。</>}
        </p>

        <div className="gw-rebase-onto">
          <span className="gw-rebase-onto-label">重放到</span>
          <div className="gw-rebase-onto-box">
            <span className="gw-rebase-sha is-onto gw-mono">{ontoShort}</span>
            <span className="gw-rebase-onto-subject" title={ontoCommit.subject}>{ontoCommit.subject}</span>
            {ontoRefs.length > 0 && <span className="gw-faint gw-clip">· {ontoRefs.join('、')}</span>}
          </div>
        </div>

        <form className="gw-rebase-form" onSubmit={event => void handleSubmit(event)}>
          <div className="gw-rebase-body">
            {loading && (
              <div className="gw-rebase-state" role="status">
                <span className="gw-log-spin" aria-hidden="true" />
                <span>正在生成变基计划…</span>
              </div>
            )}

            {!loading && unsupported && (
              <div className="gw-rebase-blocked" role="alert">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>主进程尚未支持</span>
              </div>
            )}

            {!loading && !unsupported && loadError && (
              <div className="gw-rebase-blocked" role="alert">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>{loadError}</span>
              </div>
            )}

            {!loading && !unsupported && !loadError && blockedReason && (
              <div className="gw-rebase-blocked" role="alert">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>{blockedReason}</span>
              </div>
            )}

            {!loading && !unsupported && !loadError && emptyPlan && (
              <div className="gw-rebase-state" role="status">
                <span>
                  {plan.mergeCount > 0
                    ? `此提交之后仅有 ${plan.mergeCount} 个合并提交，没有可单独重排的普通提交。`
                    : '此提交之后没有可重排的提交。'}
                </span>
              </div>
            )}

            {!loading && !unsupported && !loadError && !blockedReason && rows.length > 0 && (
              <>
                <div className="gw-rebase-plan">
                  <table aria-label="待重排的提交">
                    <thead>
                      <tr>
                        <th style={{ width: '96px' }}>动作</th>
                        <th>提交（从新到旧）</th>
                        <th style={{ width: '60px' }}>顺序</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row, index) => {
                        const { prefix, rest } = splitAutosquashPrefix(row.subject)
                        const isFixupRow = Boolean(row.fixupTarget) || row.action === 'fixup'
                        return (
                          <tr
                            key={row.sha}
                            data-action={row.action}
                            className={isFixupRow ? 'fixup-target' : undefined}
                          >
                            <td>
                              <select
                                className="gw-rebase-act"
                                data-value={row.action}
                                aria-label={`提交 ${row.shortHash} 的动作`}
                                disabled={submitting}
                                value={row.action}
                                onChange={event => updateAction(index, event.target.value as GitRebaseStepAction)}
                              >
                                {ACTIONS.map(action => (
                                  <option key={action} value={action}>{action}</option>
                                ))}
                              </select>
                            </td>
                            <td>
                              <div className="gw-rebase-commit-cell">
                                <span className="gw-rebase-sha gw-mono">{row.shortHash}</span>
                                <span className="gw-rebase-subject" title={row.subject}>
                                  {prefix ? <><span className="gw-rebase-msg-prefix">{prefix}</span>{rest}</> : row.subject}
                                </span>
                              </div>
                              {row.action === 'reword' && (
                                <textarea
                                  className="gw-rebase-reword gw-mono"
                                  aria-label={`提交 ${row.shortHash} 的新说明`}
                                  disabled={submitting}
                                  placeholder="请输入新的提交说明…"
                                  value={row.message}
                                  onChange={event => updateMessage(index, event.target.value)}
                                />
                              )}
                            </td>
                            <td>
                              <span className="gw-rebase-updown">
                                <button
                                  type="button"
                                  aria-label="上移"
                                  title="上移（延后重放）"
                                  disabled={index === 0 || submitting}
                                  onClick={() => moveRow(index, -1)}
                                >
                                  ▲
                                </button>
                                <button
                                  type="button"
                                  aria-label="下移"
                                  title="下移（提前重放）"
                                  disabled={index === rows.length - 1 || submitting}
                                  onClick={() => moveRow(index, 1)}
                                >
                                  ▼
                                </button>
                              </span>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>

                {plan?.updateRefsSupported && (
                  <label className="gw-rebase-check">
                    <input
                      type="checkbox"
                      checked={updateRefs}
                      disabled={submitting}
                      onChange={event => setUpdateRefs(event.target.checked)}
                    />
                    <span>
                      同步移动下游分支
                      <small>
                        变基后把指向这些提交的本地分支一起移过去（--update-refs）：
                        {plan.movableBranches.length > 0
                          ? plan.movableBranches.join('、')
                          : '范围内没有其他本地分支'}
                      </small>
                    </span>
                  </label>
                )}

                <div className="gw-rebase-warn" role="note">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>
                    {plan && plan.mergeCount > 0 && `${plan.mergeCount} 个合并提交会被展平为普通提交。`}
                    历史改写后，普通推送会被拒绝，需要用「同步 → 强制推送（带保护）」。
                  </span>
                </div>

                {hasInvalidReword && (
                  <div className="gw-inline-err gw-rebase-err" role="alert">
                    请填写所有 reword 提交的新说明后再开始变基。
                  </div>
                )}
              </>
            )}

            {submitError && (
              <div className="gw-inline-err gw-rebase-err" role="alert">
                {submitError}
              </div>
            )}
          </div>

          <div className="dialog-footer gw-dialog-foot">
            {!loading && !unsupported && !loadError && !blockedReason && rows.length > 0 && (
              <span className="gw-rebase-stats">共 {rows.length} 个提交，重写后 {rewrittenCount} 个</span>
            )}
            <button type="button" className="gw-btn" disabled={submitting} onClick={onClose}>
              {showCloseLabel ? '关闭' : '取消'}
            </button>
            <button type="submit" className="gw-btn gw-btn-primary" disabled={!canStart}>
              {submitting ? '正在变基…' : '开始变基'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
