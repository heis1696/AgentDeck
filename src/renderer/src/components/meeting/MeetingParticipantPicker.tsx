import { Plus } from 'lucide-react'
import { MEETING_FOCUS_MAX_CHARS, MEETING_MAX_PARTICIPANTS, MEETING_MIN_PARTICIPANTS } from '../../../../shared/meeting'
import type { AgentInfo } from '../../../../shared/contracts'
import '../../polish/meeting-create.css'
import { type MeetingSeat, type MeetingSeatsValidation } from './meetingParticipants'

/**
 * 会议 v2 参会成员选择器（WorkspaceView 新建表单与 MeetingPanel 浮窗共用）：
 * 2～5 行席位，每行 = 选人 + 关注点 + 设为主持 + 移除；
 * 重复成员在选项上禁用并靠校验兜底，主持人唯一，移除主持人时首位接任。
 */
export function MeetingParticipantPicker({ agents, seats, onChange, validation, compact = false, disabled = false, loading = false, loadError = null, onRetryLoad }: {
  agents: AgentInfo[]
  seats: MeetingSeat[]
  onChange: (seats: MeetingSeat[]) => void
  validation: MeetingSeatsValidation
  /** 浮窗窄栏模式：席位行折叠为三列，关注点独占第二行 */
  compact?: boolean
  disabled?: boolean
  loading?: boolean
  loadError?: string | null
  onRetryLoad?: () => void
}) {
  const hasSpare = agents.some((agent) => !seats.some((seat) => seat.agentId === agent.id))
  const canAdd = !disabled && seats.length < MEETING_MAX_PARTICIPANTS && hasSpare
  const agentName = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id

  const changeAgent = (index: number, agentId: string) => {
    onChange(seats.map((seat, seatIndex) => (seatIndex === index ? { ...seat, agentId } : seat)))
  }
  const changeFocus = (index: number, focus: string) => {
    onChange(seats.map((seat, seatIndex) => (seatIndex === index ? { ...seat, focus } : seat)))
  }
  const setHost = (index: number) => {
    onChange(seats.map((seat, seatIndex) => ({ ...seat, host: seatIndex === index })))
  }
  // 移除当前主持人时剩余第一位自动接任
  const remove = (index: number) => {
    if (seats.length <= MEETING_MIN_PARTICIPANTS) return
    const removedHost = seats[index]?.host ?? false
    const rest = seats.filter((_, seatIndex) => seatIndex !== index)
    onChange(removedHost ? rest.map((seat, seatIndex) => ({ ...seat, host: seatIndex === 0 })) : rest)
  }
  const add = () => {
    const spare = agents.find((agent) => !seats.some((seat) => seat.agentId === agent.id))
    if (!spare || seats.length >= MEETING_MAX_PARTICIPANTS) return
    onChange([...seats, { agentId: spare.id, focus: '', host: false }])
  }

  return (
    <div className={`meeting-picker${compact ? ' compact' : ''}`} data-meeting-picker={compact ? 'compact' : 'full'}>
      <div className="mt-label">参会成员（{MEETING_MIN_PARTICIPANTS}～{MEETING_MAX_PARTICIPANTS} 位）</div>
      {loading && <div className="mt-hint" aria-live="polite">正在加载成员…</div>}
      {loadError && (
        <div className="mt-error" role="alert">
          成员读取失败：{loadError}
          {onRetryLoad && <button type="button" className="btn" onClick={onRetryLoad}>重试</button>}
        </div>
      )}
      {seats.map((seat, index) => {
        const name = agentName(seat.agentId)
        const takenByOthers = new Set(seats.filter((_, otherIndex) => otherIndex !== index).map((other) => other.agentId))
        return (
          <div className="mt-seat" key={index}>
            <select
              value={seat.agentId}
              aria-label={`成员 ${index + 1}`}
              disabled={disabled}
              aria-invalid={validation.agentInvalid.includes(index) ? 'true' : undefined}
              onChange={(event) => changeAgent(index, event.target.value)}
            >
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id} disabled={takenByOthers.has(agent.id)}>
                  {agent.name}
                </option>
              ))}
            </select>
            <input
              className="mt-focus"
              value={seat.focus}
              placeholder="关注点，可不填"
              maxLength={MEETING_FOCUS_MAX_CHARS}
              aria-label={`${name} 的关注点`}
              disabled={disabled}
              aria-invalid={validation.focusInvalid.includes(index) ? 'true' : undefined}
              onChange={(event) => changeFocus(index, event.target.value)}
            />
            <button type="button" className="btn" aria-pressed={seat.host} disabled={disabled} onClick={() => setHost(index)}>
              {seat.host ? '主持' : '设为主持'}
            </button>
            <button
              type="button"
              className="btn quiet"
              aria-label={`移除 ${name}`}
              disabled={disabled || seats.length <= MEETING_MIN_PARTICIPANTS}
              onClick={() => remove(index)}
            >
              移除
            </button>
          </div>
        )
      })}
      {!loading && !loadError && (
        <button type="button" className="btn quiet mt-add" disabled={!canAdd} onClick={add}>
          <Plus size={13} aria-hidden="true" /> 添加成员
        </button>
      )}
      {seats.length > 0 && (
        <div className="mt-hint">最多 {2 * seats.length + 2} 次发言。主持人只负责归纳，分歧由你决定。</div>
      )}
      {validation.error && <div className="mt-error" role="alert">{validation.error}</div>}
    </div>
  )
}
