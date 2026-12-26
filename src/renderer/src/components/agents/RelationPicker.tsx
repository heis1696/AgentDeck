import { useState } from 'react'
import { Check, MessageCircle, Search, X, Zap } from 'lucide-react'
import type { AgentInfo } from '../../api'
import { isSystemAgent } from '../../../../shared/triage'

export interface RelationPickerProps {
  selfId: string
  allAgents: AgentInfo[]
  subordinates: string[]
  consultants: string[]
  onChangeSubordinates: (next: string[]) => void
  onChangeConsultants: (next: string[]) => void
}

export function RelationPicker({
  selfId,
  allAgents,
  subordinates,
  consultants,
  onChangeSubordinates,
  onChangeConsultants
}: RelationPickerProps) {
  const [subQuery, setSubQuery] = useState('')
  const [conQuery, setConQuery] = useState('')

  const candidates = allAgents.filter((a) => a.id !== selfId && !isSystemAgent(a))
  const byId = new Map(allAgents.map((a) => [a.id, a]))

  const filterList = (q: string) => {
    const needle = q.trim().toLowerCase()
    if (!needle) return candidates
    return candidates.filter((a) =>
      [a.name, a.role, a.backend, a.model, a.note]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(needle)
    )
  }

  const subCandidates = filterList(subQuery)
  const conCandidates = filterList(conQuery)

  const toggleSub = (id: string) => {
    onChangeSubordinates(
      subordinates.includes(id)
        ? subordinates.filter((x) => x !== id)
        : [...subordinates, id]
    )
  }

  const toggleCon = (id: string) => {
    onChangeConsultants(
      consultants.includes(id)
        ? consultants.filter((x) => x !== id)
        : [...consultants, id]
    )
  }

  const pickedSubAgents = subordinates.map((id) => byId.get(id)).filter((a): a is AgentInfo => Boolean(a))
  const pickedConAgents = consultants.map((id) => byId.get(id)).filter((a): a is AgentInfo => Boolean(a))

  return (
    <div className="as-rel-columns">
      {/* 左栏：可驱使的队员 */}
      <div className="as-rel-panel">
        <div className="as-rel-panel-head">
          <span className="as-rel-panel-title is-sub"><Zap size={12} aria-hidden="true" />可驱使的队员</span>
          <span className="as-rel-count">{pickedSubAgents.length}</span>
        </div>
        <p className="as-rel-panel-desc">
          对话中可派发子任务、创建隔离 worktree 实际改代码并提交审核合入（领队→子领队→队员最多 3 层）。
        </p>

        <div className="as-picked-chips">
          {pickedSubAgents.length > 0 ? (
            pickedSubAgents.map((a) => (
              <span key={a.id} className="as-picked-chip">
                <span className="tm-rel-dot" style={{ background: a.color }} />
                {a.name}
                <button
                  type="button"
                  aria-label={`移除队员 ${a.name}`}
                  onClick={() => toggleSub(a.id)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </span>
            ))
          ) : (
            <span className="tm-rel-empty">暂未勾选队员（勾选后成为领队）</span>
          )}
        </div>

        {candidates.length > 0 && (
          <label className="as-rel-search">
            <Search size={12} aria-hidden="true" />
            <input
              value={subQuery}
              onChange={(e) => setSubQuery(e.target.value)}
              placeholder="搜索候选队员…"
              aria-label="搜索可驱使队员"
            />
            {subQuery && (
              <button
                type="button"
                className="as-rel-search-clear"
                aria-label="清空队员搜索"
                onClick={() => setSubQuery('')}
              >
                <X size={11} />
              </button>
            )}
          </label>
        )}

        <div className="as-cand-list">
          {candidates.length === 0 ? (
            <span className="tm-rel-empty">（还没有其他执行 Agent）</span>
          ) : subCandidates.length === 0 ? (
            <span className="tm-rel-empty">没有匹配的候选队员</span>
          ) : (
            subCandidates.map((a) => {
              const picked = subordinates.includes(a.id)
              const alsoCon = consultants.includes(a.id)
              return (
                <button
                  key={a.id}
                  type="button"
                  className={`as-cand-item ${picked ? 'is-picked-sub' : ''}`}
                  aria-pressed={picked}
                  onClick={() => toggleSub(a.id)}
                >
                  <span className="as-check-box">{picked ? <Check size={11} /> : null}</span>
                  <span className="as-avatar-sm" style={{ background: a.color }}>
                    {a.name.slice(0, 1)}
                  </span>
                  <span className="as-cand-info">
                    <span className="as-cand-name">
                      <span className="as-cand-name-text">{a.name}</span>
                      {alsoCon && <span className="as-overlap-tag">同为专员</span>}
                      {a.disabled && <span className="as-overlap-tag">已停用</span>}
                    </span>
                    <span className="as-cand-meta">
                      {a.backend}{a.model ? ` · ${a.model}` : ''}
                    </span>
                  </span>
                </button>
              )
            })
          )}
        </div>
      </div>

      {/* 右栏：可咨询的专员（核心新增） */}
      <div className="as-rel-panel is-consult">
        <div className="as-rel-panel-head">
          <span className="as-rel-panel-title is-con"><MessageCircle size={12} aria-hidden="true" />可咨询的专员</span>
          <span className="as-rel-count is-con">{pickedConAgents.length}</span>
        </div>
        <p className="as-rel-panel-desc">
          拉对方带着真实人设与模型做 1v1 只读讨论设计细节；支持同任务续聊，不改代码。
        </p>

        <div className="as-picked-chips">
          {pickedConAgents.length > 0 ? (
            pickedConAgents.map((a) => (
              <span key={a.id} className="as-picked-chip is-con">
                <span className="tm-rel-dot" style={{ background: a.color }} />
                {a.name}
                <button
                  type="button"
                  aria-label={`移除专员 ${a.name}`}
                  onClick={() => toggleCon(a.id)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </span>
            ))
          ) : (
            <span className="tm-rel-empty">暂未分配可咨询专员</span>
          )}
        </div>

        {candidates.length > 0 && (
          <label className="as-rel-search">
            <Search size={12} aria-hidden="true" />
            <input
              value={conQuery}
              onChange={(e) => setConQuery(e.target.value)}
              placeholder="搜索候选专员…"
              aria-label="搜索可咨询专员"
            />
            {conQuery && (
              <button
                type="button"
                className="as-rel-search-clear"
                aria-label="清空专员搜索"
                onClick={() => setConQuery('')}
              >
                <X size={11} />
              </button>
            )}
          </label>
        )}

        <div className="as-cand-list">
          {candidates.length === 0 ? (
            <span className="tm-rel-empty">（还没有其他执行 Agent）</span>
          ) : conCandidates.length === 0 ? (
            <span className="tm-rel-empty">没有匹配的候选专员</span>
          ) : (
            conCandidates.map((a) => {
              const picked = consultants.includes(a.id)
              const alsoSub = subordinates.includes(a.id)
              return (
                <button
                  key={a.id}
                  type="button"
                  className={`as-cand-item ${picked ? 'is-picked-con' : ''}`}
                  aria-pressed={picked}
                  onClick={() => toggleCon(a.id)}
                >
                  <span className="as-check-box">{picked ? <Check size={11} /> : null}</span>
                  <span className="as-avatar-sm" style={{ background: a.color }}>
                    {a.name.slice(0, 1)}
                  </span>
                  <span className="as-cand-info">
                    <span className="as-cand-name">
                      <span className="as-cand-name-text">{a.name}</span>
                      {alsoSub && <span className="as-overlap-tag">同为队员</span>}
                      {a.disabled && <span className="as-overlap-tag">已停用</span>}
                      {a.sharedWorkspace && <span className="as-readonly-tag">只读</span>}
                    </span>
                    <span className="as-cand-meta">
                      {a.backend}{a.role ? ` · ${a.role}` : a.model ? ` · ${a.model}` : ''}
                    </span>
                  </span>
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
