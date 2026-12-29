import { useLayoutEffect, useRef, useState } from 'react'
import type { WorkerTuneField, WorkerTuneProposal } from '../../../../shared/worker-tune'
import { bridge } from '../../api'
import { ui } from '../../ui/interaction-center'
import './worker-tune.css'

const fieldNames: Record<WorkerTuneField, string> = {
  name: '名称',
  role: '岗位',
  systemPrompt: '系统提示词',
  note: '备注',
  thinking: '思考强度'
}

interface ReviewOptions {
  canReview: boolean
  setBusy: (busy: boolean) => void
  reloadAgents: () => Promise<void>
}

type Action = 'save' | 'discard'
type Failure = { message: string; stale?: boolean }

export function useWorkerTuneProposals({ canReview, setBusy, reloadAgents }: ReviewOptions) {
  const api = bridge.agents
  const [proposals, setProposals] = useState<WorkerTuneProposal[]>([])
  const [listError, setListError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [pending, setPending] = useState<string>()
  const [failures, setFailures] = useState<Record<string, Failure>>({})
  const request = useRef(0)
  const mounted = useRef(false)
  const busy = useRef(false)
  const allowed = useRef(canReview)

  useLayoutEffect(() => {
    allowed.current = canReview
  }, [canReview])

  async function refresh() {
    if (!mounted.current || !api.listTuneProposals) return
    const version = ++request.current
    setRefreshing(true)
    try {
      const result = await api.listTuneProposals()
      if (version !== request.current) return
      if (!result.ok) throw new Error(result.error)
      setProposals(result.proposals)
      setListError('')
      setFailures((previous) => {
        const next: Record<string, Failure> = {}
        for (const proposal of result.proposals) {
          const failure = previous[proposal.id]
          if (failure) next[proposal.id] = failure
        }
        return next
      })
    } catch (error) {
      if (version === request.current) setListError(String(error))
    } finally {
      if (version === request.current) setRefreshing(false)
    }
  }

  useLayoutEffect(() => {
    if (!api.listTuneProposals) return
    mounted.current = true
    const unsubscribe = api.onTuneProposalsChanged?.(refresh)
    void refresh()
    return () => {
      mounted.current = false
      request.current++
      unsubscribe?.()
    }
  }, [api])

  async function review(proposal: WorkerTuneProposal, action: Action) {
    const { id, workerName, baseVersion } = proposal
    const saving = action === 'save'
    const label = saving ? '确认保存' : '放弃提案'
    if (busy.current || !allowed.current || refreshing || listError || !mounted.current) return
    if (saving ? !api.saveTuneProposal || failures[id]?.stale : !api.discardTuneProposal) return
    busy.current = true
    setPending(id)
    const version = request.current
    try {
      const confirmed = await ui.confirm({
        title: saving ? `保存「${workerName}」的调优提案？` : `放弃「${workerName}」的调优提案？`,
        body: saving ? '保存后将更新队员配置，可从修订历史回滚。' : '放弃后将从本次会话中移除这条提案。',
        confirmText: label,
        danger: !saving
      })
      if (!confirmed || !mounted.current) return
      if (!allowed.current || version !== request.current) {
        ui.toast.warn('提案或编辑状态已变化，请重新审阅后确认')
        return
      }
      setBusy(true)
      const result = saving
        ? await api.saveTuneProposal!(id, baseVersion)
        : await api.discardTuneProposal!(id)
      if (!mounted.current) return
      if (!result.ok) {
        const stale = 'stale' in result && result.stale === true
        const message = stale ? `队员配置已变更，请放弃此提案并重新提议。 ${result.error}` : result.error
        setFailures((previous) => ({ ...previous, [id]: { message, stale: stale || previous[id]?.stale } }))
        return
      }
      setProposals((current) => current.filter((item) => item.id !== id))
      const updated = refresh()
      if (saving) await reloadAgents()
      await updated
      if (mounted.current) ui.toast.success(saving ? '调优提案已保存，可从修订历史回滚' : '已放弃调优提案')
    } catch (error) {
      if (mounted.current) {
        setFailures((previous) => ({
          ...previous,
          [id]: { message: `${label}失败，${String(error)}`, stale: previous[id]?.stale }
        }))
      }
    } finally {
      busy.current = false
      if (mounted.current) {
        setPending(undefined)
        setBusy(false)
      }
    }
  }

  return { proposals, listError, refreshing, pending, failures, refresh, review }
}

interface Props {
  tune: ReturnType<typeof useWorkerTuneProposals>
  canWriteAgents: boolean
}

export function WorkerTuneProposals({ tune, canWriteAgents }: Props) {
  const { proposals, listError, refreshing, pending, failures, refresh, review } = tune
  if (!proposals.length && !listError) return null
  const disabled = !canWriteAgents || refreshing || !!listError || pending !== undefined
  return (
    <section className="worker-tune" aria-label="队员调优提案">
      <header>
        <h2>队员调优提案 {proposals.length || ''}</h2>
        {proposals.length > 0 && <span>待确认 · 尚未生效</span>}
      </header>
      {listError && (
        <div role="alert">
          加载提案失败，{listError}
          <button type="button" className="btn sm" disabled={refreshing} onClick={refresh}>重新加载</button>
        </div>
      )}
      {proposals.map((proposal) => (
        <article key={proposal.id}>
          <div className="worker-tune-meta">
            <strong>{proposal.workerName} · {proposal.workerId}</strong>
            <small>
              由 {proposal.leaderName} 提议 · {new Date(proposal.createdAt).toLocaleString('zh-CN')}
              {proposal.taskId && <> · 任务 {proposal.taskId}</>}
            </small>
          </div>
          {proposal.reason && <p>{proposal.reason}</p>}
          <details>
            <summary>查看 {proposal.changes.length} 项差异 · {proposal.changes.map(({ field }) => fieldNames[field]).join('、')}</summary>
            {proposal.changes.map(({ field, before, after }) => (
              <div key={field} className="worker-tune-field">
                <small>{fieldNames[field]}</small>
                <p>− 修改前　{before || '（空）'}</p>
                <p>+ 修改后　{after || '（空）'}</p>
              </div>
            ))}
          </details>
          {failures[proposal.id] && <div role="alert">{failures[proposal.id].message}</div>}
          <footer>
            <small>提案仅保留在本次会话的内存中。保存后可从修订历史回滚。</small>
            <button type="button" className="btn sm" disabled={disabled || !bridge.agents.discardTuneProposal}
              onClick={() => void review(proposal, 'discard')}>放弃提案</button>
            <button type="button" className="btn primary sm"
              disabled={disabled || !bridge.agents.saveTuneProposal || failures[proposal.id]?.stale}
              onClick={() => void review(proposal, 'save')}>确认保存</button>
          </footer>
        </article>
      ))}
    </section>
  )
}
