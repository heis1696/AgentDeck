/**
 * 阶段 6 用户旁路讨论面板（视觉基准 docs/plan/relay-review-preview.html 的「旁路提问」正文）。
 *
 * 宿主按 taskId + stageTaskId + 面板类型 key 隔离挂载（同一时间仅一个面板）；header、阶段选择 /
 * 关闭入口、overview 读取与外壳由宿主完成，本组件只渲染正文，并自行引入同名样式。
 * 职责边界：
 * - 外发开关：默认关；仅用户主动切换才调 api.policy 并经 onOverview 回写；撤销（关）随 overview
 *   更新关闭旧会话并清空本地对话，主任务保持原样。
 * - 模型与接收方：在 overview.models 内选择，展示 origin 与按模型计费提示；无模型时给出配置指引。
 * - 独立提问：先 preview 向用户展示精确 messages 与接收方，手动确认后才 ask；question 上限
 *   4000 字；改问题或换模型使预览失效（迟到预览经 api.close 收尾，不写回）。
 * - 续问：同一模型同阶段以最近完成的会话 id 作 previousId 续问；换模型从空对话开始（旧会话 close）。
 * - 回合保留：逐轮保留问题与回答，纯文本渲染，不加载图片与外链。
 * - 转施工指令：仅用户点「转为施工指令」、编辑并单独确认后才 api.promote（上限 4000 字，防重发）；
 *   成功提示按 warning 或已受理，并回调 onSent。咨询回复、Enter、取消或关闭都不会成为用户修订。
 * - 清理：卸载、换模型、撤销外发、取消时 api.close 全部对应会话 id（含迟到预览），不跨任务。
 * 本面板不触碰主输入草稿、审批与主任务操作；进入主任务的唯一通道是用户确认后的 api.promote。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  RelayReviewApi,
  RelayReviewOverview,
  RelayReviewPreview,
  RelayReviewStage
} from '../../../../shared/relay-review'
import './relay-discussion.css'

export interface RelayDiscussionPanelProps {
  api: RelayReviewApi
  overview: RelayReviewOverview
  stage: RelayReviewStage
  onOverview: (next: RelayReviewOverview) => void
  onSent: () => void
}

const QUESTION_LIMIT = 4000
const INSTRUCTION_LIMIT = 4000

const MESSAGE_ROLE_LABEL = { system: '系统', user: '用户', assistant: '助手' } as const

interface DiscussionRound {
  /** 本次确认 ask 的会话 id（同模型同阶段续问的 previousId 来源） */
  id: string
  question: string
  answer: string
  recipientLabel: string
  requirementVersion?: number
  planVersion?: number
  warning?: string
  promoted: boolean
}

function RelayDiscussionPanelInner({ api, overview, stage, onOverview, onSent }: RelayDiscussionPanelProps) {
  const models = overview.models
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null)
  const selected = useMemo(
    () => models.find((model) => model.agentId === selectedAgentId) ?? models[0] ?? null,
    [models, selectedAgentId]
  )

  const [question, setQuestion] = useState('')
  const [preview, setPreview] = useState<RelayReviewPreview | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [askBusy, setAskBusy] = useState(false)
  const [outboundBusy, setOutboundBusy] = useState(false)
  const [promoteBusy, setPromoteBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [rounds, setRounds] = useState<DiscussionRound[]>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [instructionDraft, setInstructionDraft] = useState('')

  // api 经 ref 转发：卸载清理的 effect 不得依赖 api 身份（否则宿主换 api 实例会误关会话）
  const apiRef = useRef(api)
  useEffect(() => { apiRef.current = api }, [api])

  // 迟到守卫：token 不匹配的预览 / 回答一律只 close、不写回。liveIds 汇总仍需随卸载 /
  // 换作用域 close 的会话 id；closedIds 保证任意路径（含卸载后的迟到预览）每个 id 只 close 一次
  const unmountedRef = useRef(false)
  const seqRef = useRef(0)
  const liveIdsRef = useRef(new Set<string>())
  const closedIdsRef = useRef(new Set<string>())
  /** 已展示未确认的预览 id；ask 成功后转入 chainIdRef */
  const previewIdRef = useRef<string | null>(null)
  /** 当前模型同阶段最近一次完成的会话 id（previousId 来源） */
  const chainIdRef = useRef<string | null>(null)

  const closeQuietly = useCallback((id: string) => {
    if (!id || closedIdsRef.current.has(id)) return
    closedIdsRef.current.add(id)
    liveIdsRef.current.delete(id)
    try {
      void Promise.resolve(apiRef.current.close(id)).catch(() => {})
    } catch { /* 桥不可用时静默，清理路径不得抛错 */ }
  }, [])

  /**
   * 预览失效：作废在途预览 / 确认发送，并解锁对应忙碌态（迟到结果命中 token 失配后只
   * close 不写回，忙碌态必须在失效点就地复位，否则取消 / 换模型后会永久禁用输入）。
   * 已生成的预览立即 close（迟到预览由此兜底）。
   */
  const invalidatePreview = useCallback(() => {
    seqRef.current += 1
    const shown = previewIdRef.current
    previewIdRef.current = null
    if (shown) closeQuietly(shown)
    setPreviewBusy(false)
    setAskBusy(false)
    setPreview(null)
  }, [closeQuietly])

  /** 关闭当前模型会话并清空回合（换模型 / 撤销外发 / 任务漂移）：从空对话开始 */
  const resetConversation = useCallback(() => {
    chainIdRef.current = null
    for (const id of [...liveIdsRef.current]) closeQuietly(id)
    setRounds([])
    setEditingId(null)
    setInstructionDraft('')
    setNotice('')
  }, [closeQuietly])

  // 任务 / 阶段漂移兜底：宿主本应按 key 重挂载，这里保证本地状态与会话 id 不跨任务
  const taskScopeKey = `${overview.taskId}|${stage.stageTaskId}`
  const taskScopeRef = useRef(taskScopeKey)
  useEffect(() => {
    if (taskScopeRef.current === taskScopeKey) return
    taskScopeRef.current = taskScopeKey
    seqRef.current += 1
    previewIdRef.current = null
    chainIdRef.current = null
    for (const id of [...liveIdsRef.current]) closeQuietly(id)
    setQuestion('')
    setPreview(null)
    setPreviewBusy(false)
    setAskBusy(false)
    setRounds([])
    setEditingId(null)
    setInstructionDraft('')
    setError('')
    setNotice('')
  }, [closeQuietly, taskScopeKey])

  // 接收方 / 外发变化：预览失效、旧会话关闭，从空对话开始（撤销外发的「关闭旧会话」也走这里）
  const recipientKey = `${overview.outbound ? 'on' : 'off'}|${selected?.agentId ?? ''}|${selected?.revision ?? ''}`
  const recipientScopeRef = useRef(recipientKey)
  useEffect(() => {
    if (recipientScopeRef.current === recipientKey) return
    recipientScopeRef.current = recipientKey
    invalidatePreview()
    resetConversation()
    setError('')
  }, [invalidatePreview, recipientKey, resetConversation])

  // 卸载：关闭全部仍持有的会话 id（含未确认预览与已确认会话），迟到结果不写回
  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      seqRef.current += 1
      for (const id of [...liveIdsRef.current]) closeQuietly(id)
    }
  }, [closeQuietly])

  const handleOutboundToggle = useCallback((next: boolean) => {
    if (outboundBusy || next === overview.outbound) return
    invalidatePreview()
    const token = ++seqRef.current
    setOutboundBusy(true)
    setError('')
    void Promise.resolve(apiRef.current.policy({
      taskId: overview.taskId,
      policyRevision: overview.policyRevision,
      outbound: next
    })).then((res) => {
      if (unmountedRef.current || token !== seqRef.current) return
      setOutboundBusy(false)
      if (res.ok) {
        // 宿主回写 overview；撤销外发时的旧会话清理随接收方 effect 统一触发
        onOverview(res.value)
      } else {
        setError(res.error)
      }
    }).catch((cause) => {
      if (unmountedRef.current || token !== seqRef.current) return
      setOutboundBusy(false)
      setError(cause instanceof Error ? cause.message : String(cause))
    })
  }, [invalidatePreview, onOverview, outboundBusy, overview.outbound, overview.policyRevision, overview.taskId])

  const handleModelSelect = useCallback((agentId: string) => {
    if (agentId === selected?.agentId) return
    setError('')
    setSelectedAgentId(agentId) // 预览失效与旧会话关闭由接收方 effect 统一处理
  }, [selected?.agentId])

  const handleQuestionChange = useCallback((next: string) => {
    if (outboundBusy) return
    setQuestion(next)
    invalidatePreview() // 改问题使预览失效
  }, [invalidatePreview, outboundBusy])

  const handlePreview = useCallback(() => {
    if (!overview.outbound || !selected || previewBusy || askBusy || promoteBusy) return
    if (!question.trim() || question.length > QUESTION_LIMIT) return
    invalidatePreview()
    const recipient = selected
    const token = ++seqRef.current
    setPreviewBusy(true)
    setError('')
    setNotice('')
    void Promise.resolve(apiRef.current.preview({
      taskId: overview.taskId,
      stageTaskId: stage.stageTaskId,
      agentId: recipient.agentId,
      revision: recipient.revision,
      question,
      previousId: chainIdRef.current ?? undefined
    })).then((res) => {
      if (unmountedRef.current || token !== seqRef.current) {
        // 迟到预览：直接关闭，绝不写回
        if (res.ok) closeQuietly(res.value.id)
        return
      }
      setPreviewBusy(false)
      if (res.ok) {
        liveIdsRef.current.add(res.value.id)
        previewIdRef.current = res.value.id
        setPreview(res.value)
      } else {
        setError(res.error)
      }
    }).catch((cause) => {
      if (unmountedRef.current || token !== seqRef.current) return
      setPreviewBusy(false)
      setError(cause instanceof Error ? cause.message : String(cause))
    })
  }, [askBusy, closeQuietly, invalidatePreview, overview.outbound, overview.taskId, promoteBusy, previewBusy, question, stage.stageTaskId, selected])

  const handleCancelPreview = useCallback(() => {
    invalidatePreview() // 含确认 ask 在途时：close 会话，迟到回答不写回
    setError('')
  }, [invalidatePreview])

  const handleAsk = useCallback(() => {
    const confirmed = preview
    if (!confirmed || previewBusy || askBusy || promoteBusy) return
    const askedQuestion = question
    const token = ++seqRef.current
    setAskBusy(true)
    setError('')
    setNotice('')
    void Promise.resolve(apiRef.current.ask({ id: confirmed.id, confirmed: true })).then((res) => {
      if (unmountedRef.current || token !== seqRef.current) return // 取消后迟到回答不写回
      setAskBusy(false)
      if (!res.ok) {
        invalidatePreview()
        setError(res.error)
        return
      }
      chainIdRef.current = confirmed.id
      previewIdRef.current = null
      setRounds((prev) => [...prev, {
        id: confirmed.id,
        question: askedQuestion,
        answer: res.value.answer,
        recipientLabel: confirmed.recipient.label,
        requirementVersion: confirmed.scope?.requirementVersion,
        planVersion: confirmed.scope?.planVersion,
        warning: res.warning,
        promoted: false
      }])
      setPreview(null)
      setQuestion('') // 问题已入回合历史，受理后清空输入防误重发
    }).catch((cause) => {
      if (unmountedRef.current || token !== seqRef.current) return
      setAskBusy(false)
      invalidatePreview()
      setError(cause instanceof Error ? cause.message : String(cause))
    })
  }, [askBusy, invalidatePreview, preview, previewBusy, promoteBusy, question])

  const startPromote = useCallback((round: DiscussionRound) => {
    if (round.promoted || promoteBusy) return
    setError('')
    setNotice('')
    setEditingId(round.id)
    setInstructionDraft(round.answer.slice(0, INSTRUCTION_LIMIT))
  }, [promoteBusy])

  // 取消编辑不产生任何发送
  const cancelPromote = useCallback(() => {
    setEditingId(null)
    setInstructionDraft('')
  }, [])

  const confirmPromote = useCallback((round: DiscussionRound) => {
    const instruction = instructionDraft.trim()
    if (!instruction || instruction.length > INSTRUCTION_LIMIT || promoteBusy || round.promoted) return
    const token = ++seqRef.current
    setPromoteBusy(true)
    setError('')
    void Promise.resolve(apiRef.current.promote({ id: round.id, instruction, confirmed: true })).then((res) => {
      if (unmountedRef.current || token !== seqRef.current) return
      setPromoteBusy(false)
      if (!res.ok) {
        setError(res.error)
        return
      }
      chainIdRef.current = null
      setRounds((prev) => prev.map((item) => item.id === round.id ? { ...item, promoted: true } : item))
      setEditingId(null)
      setInstructionDraft('')
      setNotice(res.warning ? `施工指令已受理 · ${res.warning}` : '施工指令已受理')
      onSent()
    }).catch((cause) => {
      if (unmountedRef.current || token !== seqRef.current) return
      setPromoteBusy(false)
      setError(cause instanceof Error ? cause.message : String(cause))
    })
  }, [instructionDraft, onSent, promoteBusy])

  const canPreview = !outboundBusy && !preview && !editingId && overview.outbound && !!selected && !previewBusy && !askBusy && !promoteBusy
    && !!question.trim() && question.length <= QUESTION_LIMIT
  const canAsk = !outboundBusy && !editingId && !!preview && !previewBusy && !askBusy && !promoteBusy

  return (
    <div className="relay-discussion" aria-label="旁路讨论">
      <p className="relay-discussion-note">
        独立只读讨论 · 关闭会清除本次对话，主会话保持原样；回答仅供讨论，不会自动进入主任务。
      </p>

      {overview.unavailable ? (
        <p className="relay-discussion-unavailable" role="note">{overview.unavailable}</p>
      ) : (
        <>
          <div className="relay-discussion-scope">
            <span className="relay-discussion-workspace" title={overview.workspace}>
              工作区 {overview.workspace}
            </span>
            <label className="relay-discussion-outbound">
              <input
                type="checkbox"
                checked={overview.outbound}
                disabled={outboundBusy || promoteBusy}
                onChange={(event) => handleOutboundToggle(event.currentTarget.checked)}
              />
              <span>允许此工作区向模型发送旁路问题</span>
            </label>
            {outboundBusy && <small className="relay-discussion-hint">正在更新外发设置…</small>}
          </div>

          {error && (
            <p className="relay-discussion-error" role="alert">
              <span>{error}</span>
              {overview.outbound && (
                <button
                  type="button"
                  className="relay-discussion-btn is-small"
                  disabled={!canPreview}
                  onClick={handlePreview}
                >
                  重试
                </button>
              )}
            </p>
          )}
          {notice && <p className="relay-discussion-notice" role="status">{notice}</p>}

          {!overview.outbound ? (
            <p className="relay-discussion-gate">
              旁路外发已关闭：开启并确认后才能向模型提问；关闭时会清除旧会话，主任务保持原样。
            </p>
          ) : models.length === 0 ? (
            <div className="relay-discussion-models-missing">
              <p>还没有可用于旁路讨论的模型。</p>
              <small>请在智能体设置中为当前队长或其咨询专员指定模型和 API 预设，并核对工作区访问范围。</small>
            </div>
          ) : (
            <>
              <div className="relay-discussion-model-row">
                <label className="relay-discussion-field">
                  <span className="relay-discussion-field-label">接收模型</span>
                  <select
                    value={selected?.agentId ?? ''}
                    disabled={outboundBusy || askBusy || promoteBusy}
                    aria-label="选择旁路模型"
                    onChange={(event) => handleModelSelect(event.currentTarget.value)}
                  >
                    {models.map((model) => (
                      <option key={`${model.agentId}|${model.revision}`} value={model.agentId}>
                        {model.label} · {model.model}
                      </option>
                    ))}
                  </select>
                </label>
                <small className="relay-discussion-billing">
                  {selected ? `${selected.origin} · 按模型计费` : ''}
                </small>
              </div>

              <div className="relay-discussion-compose">
                <textarea
                  className="relay-discussion-input"
                  aria-label="旁路问题"
                  placeholder="向所选模型提问这个阶段的问题…"
                  rows={2}
                  value={question}
                  maxLength={QUESTION_LIMIT}
                  disabled={outboundBusy || askBusy || promoteBusy}
                  onChange={(event) => handleQuestionChange(event.currentTarget.value)}
                />
                <div className="relay-discussion-compose-foot">
                  <small className="relay-discussion-count">{question.length}/{QUESTION_LIMIT}</small>
                  <small className="relay-discussion-hint">
                    {chainIdRef.current ? '将继续同一模型的上一轮对话' : '将开始新的只读对话'}
                    {rounds.length > 0 && <button type="button" className="relay-discussion-btn is-small"
                      disabled={askBusy || previewBusy || outboundBusy || promoteBusy}
                      onClick={() => { invalidatePreview(); resetConversation(); setError('') }}>新建讨论</button>}
                  </small>
                  <button
                    type="button"
                    className="relay-discussion-btn"
                    disabled={!canPreview}
                    title={canPreview ? '先生成预览，确认接收方与内容后再发送' : '开启外发并输入问题后可预览'}
                    onClick={handlePreview}
                  >
                    {previewBusy ? '正在生成预览…' : '预览发送内容'}
                  </button>
                </div>
              </div>

              {preview && (
                <article className="relay-discussion-preview">
                  <details open>
                    <summary>即将发送给 {preview.recipient.label} 的内容</summary>
                    <small className="relay-discussion-preview-recipient">
                      接收方 {preview.recipient.label}（{preview.recipient.model} · {preview.recipient.origin}）· 确认前不会发送
                    </small>
                    <div className="relay-discussion-messages">
                      {preview.messages.map((message, index) => (
                        <div className="relay-discussion-message" key={`${message.role}:${index}`}>
                          <span className={`relay-discussion-message-role is-${message.role}`}>
                            {MESSAGE_ROLE_LABEL[message.role]}
                          </span>
                          <pre className="relay-discussion-message-text">{message.content}</pre>
                        </div>
                      ))}
                    </div>
                  </details>
                  <div className="relay-discussion-actions">
                    <button
                      type="button"
                      className="relay-discussion-btn"
                      disabled={promoteBusy}
                      onClick={handleCancelPreview}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="relay-discussion-btn is-primary"
                      disabled={!canAsk}
                      onClick={handleAsk}
                    >
                      {askBusy ? '正在发送…' : `确认发送给 ${preview.recipient.label}`}
                    </button>
                  </div>
                </article>
              )}

              {rounds.length === 0 && !preview && !previewBusy && !askBusy && (
                <p className="relay-discussion-empty">
                  还没有旁路回答。写下问题、预览并确认后，回答会在这里逐轮保留，仅供讨论。
                </p>
              )}

              {rounds.map((round) => (
                <article className="relay-discussion-round" key={round.id}>
                  <div className="relay-discussion-round-head">
                    <em className="relay-discussion-round-model">{round.recipientLabel}</em>
                    <small>仅供讨论{round.requirementVersion ? ' · 需求 v' + round.requirementVersion + ' · 计划 v' + round.planVersion : ''}</small>
                    {round.warning && <small className="relay-discussion-round-warning">{round.warning}</small>}
                    {round.promoted && (
                      <span className="relay-discussion-round-promoted">已转为施工指令</span>
                    )}
                  </div>
                  <p className="relay-discussion-round-question">
                    <span className="relay-discussion-round-label">问</span>
                    {round.question}
                  </p>
                  <p className="relay-discussion-round-answer">
                    <span className="relay-discussion-round-label">答</span>
                    {round.answer}
                  </p>
                  {!round.promoted && (
                    <div className="relay-discussion-actions">
                      <button
                        type="button"
                        className="relay-discussion-btn"
                        disabled={promoteBusy || outboundBusy || previewBusy || !!preview || askBusy}
                        title="确认后才会向主任务发送你编辑的指令"
                        onClick={() => startPromote(round)}
                      >
                        转为施工指令
                      </button>
                    </div>
                  )}
                  {editingId === round.id && !round.promoted && (
                    <div className="relay-discussion-edit">
                      <textarea
                        className="relay-discussion-input"
                        aria-label="施工指令"
                        placeholder="改写成要发给当前队长的施工指令…"
                        rows={3}
                        value={instructionDraft}
                        maxLength={INSTRUCTION_LIMIT}
                        disabled={promoteBusy}
                        onChange={(event) => setInstructionDraft(event.currentTarget.value)}
                      />
                      <small className="relay-discussion-count">
                        {instructionDraft.length}/{INSTRUCTION_LIMIT} · 发给当前队长，确认前不会进入主任务
                      </small>
                      <div className="relay-discussion-actions">
                        <button
                          type="button"
                          className="relay-discussion-btn"
                          disabled={promoteBusy}
                          onClick={cancelPromote}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="relay-discussion-btn is-primary"
                          disabled={promoteBusy || !instructionDraft.trim() || instructionDraft.length > INSTRUCTION_LIMIT}
                          onClick={() => confirmPromote(round)}
                        >
                          {promoteBusy ? '正在发送…' : '确认发送施工指令'}
                        </button>
                      </div>
                    </div>
                  )}
                </article>
              ))}
            </>
          )}
        </>
      )}
    </div>
  )
}

/** 宿主按 taskId + stageTaskId + 面板类型 key 挂载；组件内另有任务漂移兜底清理 */
export const RelayDiscussionPanel = memo(function RelayDiscussionPanel(props: RelayDiscussionPanelProps) {
  return <RelayDiscussionPanelInner {...props} />
})
