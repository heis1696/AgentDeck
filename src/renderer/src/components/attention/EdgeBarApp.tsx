import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import type { AttentionRequest, AttentionSnapshot } from '../../../../shared/attention'
import type { UserQuestionSubmitInput } from '../../../../shared/user-question'
import {
  isValidPublishedPermission,
  matchesPermissionDecision,
  permissionKey,
  sanitizePermissionDecision,
  type PermissionDecision
} from '../../../../shared/permission'
import { bridge } from '../../api'
import { taskService } from '../../task-service'
import { PermissionPrompt } from '../task/PermissionPrompt'
import { UserQuestionCard } from '../task/UserQuestionCard'
import { useAttentionSnapshot, useEdgeQuota, useEdgeTheme } from './useEdgeBarData'
import '../../polish/edge-bar.css'

type QueueItem = AttentionRequest | (AttentionSnapshot['failures'][number] & { kind: 'failure' })
type Result = { ok: boolean; error?: string }
type Operation = { pending: boolean; done?: boolean; error?: string }

const labels: Record<QueueItem['kind'], string> = {
  permission: '权限',
  plan: '计划',
  'provider-question': '提问',
  question: '提问',
  failure: '失败'
}

function queue(snapshot: AttentionSnapshot | null): QueueItem[] {
  if (!snapshot) return []
  const pending = snapshot.pending.filter((item) => item.kind === 'question'
    ? item.question.status === 'pending'
    : isValidPublishedPermission(item.request) && !item.request.resolution)
  return [...pending, ...snapshot.failures.map((item) => ({ ...item, kind: 'failure' as const }))]
}

function identity(item: QueueItem) {
  const credential = item.kind === 'failure' ? null
    : item.kind === 'question' ? item.question.questionId : permissionKey(item.request)
  return JSON.stringify([item.key, item.kind, item.taskId, credential])
}

const describe = (error: unknown) => error instanceof Error ? error.message : String(error)

export function EdgeBarApp() {
  const { attention, latest, snapshot, failed, retry } = useAttentionSnapshot()
  const quota = useEdgeQuota()
  useEdgeTheme()
  const [selection, setSelection] = useState<string | null>(null)
  const [expanding, setExpanding] = useState(false)
  const [expandError, setExpandError] = useState('')
  const expandFlight = useRef(false)
  const operations = useRef(new Map<string, Operation>())
  const [, updateOperations] = useState(0)
  const expanded = snapshot?.expanded ?? false
  const items = queue(snapshot)
  const selected = selection === null
    ? items.find((item) => item.key === snapshot?.featuredKey) ?? items[0]
    : items.find((item) => identity(item) === selection)
  const selectedId = selected ? identity(selected) : null
  const orderedItems = selected ? [selected, ...items.filter((item) => item !== selected)] : items

  useEffect(() => {
    if (!expanded) setSelection(null)
  }, [expanded])

  useEffect(() => {
    const active = new Set(queue(snapshot).map(identity))
    for (const key of operations.current.keys()) {
      if (!active.has(key)) operations.current.delete(key)
    }
  }, [snapshot])

  const currentItem = (id: string) => latest.current?.expanded
    ? queue(latest.current).find((item) => identity(item) === id)
    : undefined

  const run = async (id: string, action: () => Promise<Result>, errorMessage: string): Promise<Result> => {
    const active = operations.current.get(id)
    if (!currentItem(id) || active?.pending || active?.done) return { ok: false, error: '请求已失效或正在处理' }
    const pending = { pending: true }
    operations.current.set(id, pending)
    updateOperations((n) => n + 1)
    let result: Result
    try {
      result = await action()
    } catch (error) {
      result = { ok: false, error: describe(error) }
    }
    if (operations.current.get(id) === pending) {
      operations.current.set(id, { pending: false, done: result.ok, error: result.ok ? undefined : result.error || errorMessage })
      updateOperations((n) => n + 1)
    }
    return result
  }

  const toggle = async () => {
    if (!attention || expandFlight.current) return
    expandFlight.current = true
    setExpanding(true)
    setExpandError('')
    try {
      await attention.setExpanded(!latest.current?.expanded)
    } catch (error) {
      setExpandError(`切换失败：${describe(error)}`)
    } finally {
      expandFlight.current = false
      setExpanding(false)
    }
  }

  const answerPermission = (id: string, decision: PermissionDecision) => {
    const item = currentItem(id)
    if (!item || item.kind === 'failure' || item.kind === 'question') return
    const { request } = item
    if (!Number.isFinite(request.expiresAt) || request.expiresAt <= Date.now()) return
    const clean = sanitizePermissionDecision(decision)
    if (!matchesPermissionDecision(request.options, clean)) return
    void run(id, () => bridge.tasks.respondPermission({
      brokerId: request.brokerId, requestToken: request.requestToken, decision: clean
    }), '权限回复失败，请重试')
  }

  const answerQuestion = (id: string, taskId: string, input: UserQuestionSubmitInput) => {
    const item = currentItem(id)
    if (item?.kind !== 'question' || item.disabled || item.taskId !== taskId || item.question.questionId !== input.questionId) {
      return Promise.resolve({ ok: false, error: '提问已失效或不可操作' })
    }
    return run(id, () => taskService.answerQuestion(taskId, input), '提交失败，请重试')
  }

  const toggleLabel = expanded ? '收起待处理队列' : '展开待处理队列'
  const toggleHint = expandError || (!attention ? '当前环境未挂载待处理队列'
    : failed ? '读取待处理队列失败，可重试' : toggleLabel)

  return <main className="edge-root">
    <header className="edge-header">
      <span className="edge-quota" title={quota ? `${quota.label} 剩余 ${quota.remaining}%` : '暂无有效配额'}>
        {quota ? <><span>{quota.label}</span> <b className={quota.tone ?? undefined}>{quota.remaining}%</b></> : '配额 —'}
      </span>
      <span className="edge-running">运行 {snapshot?.running ?? '—'}</span>
      <button className="edge-toggle" type="button" title={toggleHint} aria-label={toggleHint}
        aria-expanded={expanded} disabled={!attention || expanding} onClick={failed && retry ? retry : () => void toggle()}>
        {failed && retry ? '重试队列' : `待处理 ${snapshot ? items.length - snapshot.failures.length : '—'}`}
        {!!snapshot?.failures.length && <span className="edge-dot" role="img" aria-label="有未读失败" />}
        {expanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
      </button>
    </header>
    {expanded && <div className="edge-scroll">
      {expandError && <p className="edge-message" role="alert">{expandError}</p>}
      {!selected && selection !== null && <div className="edge-message" role="status">
        此请求已处理或失效。
        {!!items.length && <button className="btn ghost" type="button" onClick={() => setSelection(null)}>返回推荐项</button>}
      </div>}
      {orderedItems.map((item) => {
        const id = identity(item)
        const active = selectedId === id
        const operation = operations.current.get(id)
        return <div key={id} className="edge-item">
          <button className="edge-row" type="button" aria-expanded={active} onClick={(event) => {
            setSelection(id)
            // The selected row is moved to the top. Keep its actions in view in a long queue.
            const scroll = event.currentTarget.closest('.edge-scroll')
            if (scroll) scroll.scrollTop = 0
          }}>
            <span className={item.kind === 'failure' ? 'edge-failure' : undefined}>{labels[item.kind]}</span>
            <strong>{item.title}</strong>
          </button>
          {active && attention && <QueueCard
            item={item}
            attention={attention}
            lock={() => setSelection(id)}
            operation={operation}
            onPermission={(decision) => { setSelection(id); answerPermission(id, decision) }}
            onQuestion={(taskId, input) => { setSelection(id); return answerQuestion(id, taskId, input) }}
            onSeen={() => {
              setSelection(id)
              void run(id, async () => { await attention.markSeen(item.key); return { ok: true } }, '标记已读失败')
            }}
          />}
        </div>
      })}
      {!items.length && <p className="edge-message" role="status">暂无待处理请求或未读失败</p>}
    </div>}
  </main>
}

function QueueCard({ item, attention, lock, operation, onPermission, onQuestion, onSeen }: {
  item: QueueItem
  attention: NonNullable<typeof bridge.attention>
  lock: () => void
  operation?: Operation
  onPermission: (decision: PermissionDecision) => void
  onQuestion: typeof taskService.answerQuestion
  onSeen: () => void
}) {
  const [openError, setOpenError] = useState('')
  const busy = !!(operation?.pending || operation?.done)
  const open = () => {
    lock()
    setOpenError('')
    void attention.openTask(item.taskId).catch((error) => setOpenError(`打开任务失败：${describe(error)}`))
  }
  return <section className="edge-card" aria-label={item.title} onPointerEnter={lock} onFocusCapture={lock}>
    <div className="edge-card-links">
      <button type="button" className="btn ghost" onClick={open}>在主窗打开 ↗</button>
      {item.kind === 'failure' && <button type="button" className="btn" disabled={busy} onClick={onSeen}>标为已读</button>}
    </div>
    {item.kind === 'question'
      ? <UserQuestionCard taskId={item.taskId} question={item.question} disabled={item.disabled || busy}
          onOpenTask={open} onRespond={onQuestion} />
      : item.kind !== 'failure' && <PermissionPrompt permission={item.request}
          busy={busy || !Number.isFinite(item.request.expiresAt)} onOpenTask={open} onAnswer={onPermission} />}
    {operation?.done && <p role="status">已提交，正在同步队列…</p>}
    {openError && <p role="alert">{openError}</p>}
    {item.kind !== 'question' && operation?.error && <p role="alert">{operation.error}</p>}
  </section>
}
