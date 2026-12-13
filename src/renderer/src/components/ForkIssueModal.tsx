import { useEffect, useMemo, useState } from 'react'
import { GitFork, Pin, Sparkles, StickyNote, X } from 'lucide-react'
import { bridge, familyNotesList, issueFork, type AgentInfo, type IssueForkResult } from '../api'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import { ui, isComposingKey } from '../ui/interaction-center'
import { buildTaskLookup, resolveFamilyId } from '../../../shared/family'
import { isSystemAgent } from '../../../shared/triage'
import {
  BACKEND_IDS,
  THINKING_LEVELS,
  backendSupportsNativeFork,
  type Issue,
  type Task,
  type ThinkingLevel
} from '../../../shared/types'

const THINKING_LABEL: Record<ThinkingLevel, string> = {
  off: '关（off）',
  low: '低（low）',
  medium: '中（medium）',
  high: '高（high）',
  xhigh: '超高（xhigh）',
  max: '极致（max）'
}

export interface ForkIssueModalProps {
  open: boolean
  sourceTask: Task | null
  sourceIssue?: Issue | null
  onClose: () => void
  onCreated: (result: IssueForkResult) => void
}

/**
 * 横向分叉独立新 Issue 弹窗（与纵向「阶段接力」互补）：
 * - 默认沿用原任务 Agent / 后端（支持 Claude / Codex / ZCode / OpenCode 原生会话 Fork）；
 * - 切到其他后端或无 sessionId 时自动显示为「上下文快照派生」；
 * - 支持一键「同时置顶/挂起原 Issue」并填一句话等待备注。
 */
export function ForkIssueModal({ open, sourceTask, sourceIssue, onClose, onCreated }: ForkIssueModalProps) {
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [prompt, setPrompt] = useState('')
  const [title, setTitle] = useState('')
  const [agentId, setAgentId] = useState('')
  const [thinking, setThinking] = useState<ThinkingLevel | ''>('')
  const [pinSource, setPinSource] = useState(false)
  const [pinNote, setPinNote] = useState('')
  const [sourceNoteCount, setSourceNoteCount] = useState(0)
  const [copyFamilyNotes, setCopyFamilyNotes] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open,
    onClose: () => { if (!submitting) onClose() },
    kind: 'modal',
    name: 'fork-issue-modal',
    trap: true
  })

  useEffect(() => {
    if (!open || !sourceTask) return
    let alive = true
    setPrompt('')
    setTitle('')
    setAgentId(sourceTask.agentId ?? '')
    setThinking('')
    setPinSource(false)
    setPinNote(sourceIssue?.pinNote ?? '')
    setSubmitting(false)
    // 原家族 ID：优先已落盘 familyId（零额外开销）；两者皆缺的旧数据（v0.32 前委派子单/
    // 接力棒未落盘 familyId）拉全量任务表按 parentTaskId/continuesFrom 链路回溯根家族——
    // 用空 Map 回溯会在深层子单上解析出错误家族，导致备注条数误算为 0、隐藏拷贝勾选框。
    // 回溯兜底 Issue（fork 目标家族与主进程 copyFamilyNotes 的 resolveFamilyId 兜底一致），
    // 最老记录退回 iss_<taskId>
    const directFamilyId = sourceTask.familyId?.trim() || sourceIssue?.familyId?.trim()
    const fallbackFamilyId = sourceIssue?.id || resolveFamilyId(sourceTask, new Map<string, Task>())
    const fetchSourceNoteCount = (familyId: string) => {
      void familyNotesList(familyId)
        .then((result) => { if (alive && result.ok) setSourceNoteCount(result.notes.length) })
        .catch(() => { if (alive) setSourceNoteCount(0) })
    }
    setSourceNoteCount(0)
    setCopyFamilyNotes(false)
    if (directFamilyId) {
      fetchSourceNoteCount(directFamilyId)
    } else {
      void bridge.tasks.list()
        .then((allTasks) => {
          if (!alive) return
          fetchSourceNoteCount(resolveFamilyId(sourceTask, buildTaskLookup(allTasks)) || fallbackFamilyId)
        })
        .catch(() => { if (alive) fetchSourceNoteCount(fallbackFamilyId) })
    }
    void bridge.agents.list()
      .then((list) => { if (alive) setAgents(list.filter((item) => !isSystemAgent(item))) })
      .catch(() => { if (alive) setAgents([]) })
    return () => { alive = false }
  }, [open, sourceTask?.id, sourceIssue?.id])

  const selectedAgent = useMemo(
    () => (agentId ? agents.find((item) => item.id === agentId) : undefined),
    [agents, agentId]
  )
  const targetBackend = selectedAgent?.backend ?? sourceTask?.backend ?? 'claude'
  const isNative = !!sourceTask?.sessionId?.trim()
    && sourceTask.backend === targetBackend
    && backendSupportsNativeFork(targetBackend)

  if (!open || !sourceTask) return null

  const submit = async (startNow: boolean) => {
    const cleanPrompt = prompt.trim()
    if (!cleanPrompt || submitting) return
    setSubmitting(true)
    try {
      const res = await issueFork({
        sourceTaskId: sourceTask.id,
        prompt: cleanPrompt,
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(agentId ? { agentId } : {}),
        backend: targetBackend,
        ...(thinking ? { thinking, thinkingSource: 'user' as const } : {}),
        startNow,
        ...(sourceIssue && pinSource ? { pinSource: true, ...(pinNote.trim() ? { pinNote: pinNote.trim() } : {}) } : {}),
        ...(copyFamilyNotes && sourceNoteCount > 0 ? { copyFamilyNotes: true } : {})
      })
      if (!res.ok) {
        ui.toast.error(res.error ?? 'Fork 新 Issue 失败')
        return
      }
      const modeLabel = res.forkMode === 'native' ? '原生会话 Fork' : '上下文快照派生'
      const pinMsg = res.sourceIssue?.pinned ? `，已挂起 ${res.sourceIssue.identifier}` : ''
      const notesMsg = copyFamilyNotes && sourceNoteCount > 0 ? `，已拷贝 ${sourceNoteCount} 条临时备注` : ''
      ui.toast.success(`已创建分叉 Issue（${modeLabel}${pinMsg}${notesMsg}）`)
      onCreated(res)
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : 'Fork 新 Issue 失败')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="overlay"
      ref={layerRef}
      onClick={(event) => { if (!submitting && event.target === event.currentTarget) onClose() }}
    >
      <div className="dialog fork-dialog" role="dialog" aria-modal="true" aria-label="基于此对话 Fork 新 Issue">
        <header className="fork-dialog-head">
          <div className="fork-dialog-title">
            <GitFork size={16} aria-hidden="true" />
            <div>
              <h2>Fork 为独立新 Issue</h2>
              <p className="fork-dialog-sub">
                来源：{sourceIssue?.identifier ? `${sourceIssue.identifier} · ` : ''}{sourceIssue?.title ?? sourceTask.title}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            disabled={submitting}
            onClick={onClose}
            aria-label="关闭 Fork 弹窗"
            title="关闭"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </header>

        <div className={`fork-mode-banner ${isNative ? 'is-native' : 'is-snapshot'}`}>
          <Sparkles size={13} aria-hidden="true" />
          {isNative ? (
            <span><strong>原生会话 Fork（{targetBackend}）</strong> · 无损分叉当前对话记忆，对原会话 0 污染</span>
          ) : (
            <span><strong>上下文快照派生（{targetBackend}）</strong> · 自动提取原结论与改动文件，对原会话 0 污染</span>
          )}
        </div>

        <label className="field">
          <span>新需求指令 *（将作为新 Issue 的首轮目标）</span>
          <textarea
            rows={4}
            autoFocus
            value={prompt}
            placeholder="写清要在分叉出来的新 Issue 里做什么（例如：基于刚才对认证层的排查，先把 Token 刷新边界的单测补全）…"
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (isComposingKey(event.nativeEvent)) return
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                event.preventDefault()
                void submit(true)
              }
            }}
          />
        </label>

        <label className="field">
          <span>新 Issue 标题（可选）</span>
          <input
            value={title}
            maxLength={120}
            placeholder="留空则自动从新需求首行提取"
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>

        <div className="fork-form-grid">
          <label className="field">
            <span>执行 Agent</span>
            <select value={agentId} onChange={(event) => setAgentId(event.target.value)}>
              <option value="">
                沿用原后端（{sourceTask.backend}{!sourceTask.agentId ? ' · 默认' : ''}）
              </option>
              {BACKEND_IDS.filter((b) => agents.some((a) => a.backend === b)).map((b) => (
                <optgroup key={b} label={b}>
                  {agents.filter((a) => a.backend === b).map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}{a.model ? `（${a.model}）` : ''}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>

          <label className="field">
            <span>思考强度</span>
            <select value={thinking} onChange={(event) => setThinking(event.target.value as ThinkingLevel | '')}>
              <option value="">跟随 Agent / 平台默认</option>
              {THINKING_LEVELS.map((level) => (
                <option key={level} value={level}>{THINKING_LABEL[level]}</option>
              ))}
            </select>
          </label>
        </div>

        {sourceIssue && (
          <div className="fork-pin-box">
            <label className="fork-pin-toggle">
              <input
                type="checkbox"
                checked={pinSource}
                onChange={(event) => setPinSource(event.target.checked)}
              />
              <Pin size={13} aria-hidden="true" />
              <span>同时置顶 / 挂起原 Issue（{sourceIssue.identifier} · 跨日期常驻看板顶部）</span>
            </label>
            {pinSource && (
              <input
                className="fork-pin-note-input"
                value={pinNote}
                maxLength={120}
                placeholder="挂起等待备注（可选，例如：等后端给回调验签字段）"
                onChange={(event) => setPinNote(event.target.value)}
              />
            )}
          </div>
        )}

        {sourceNoteCount > 0 && (
          <div className="fork-notes-box">
            <label className="fork-notes-toggle">
              <input
                type="checkbox"
                checked={copyFamilyNotes}
                onChange={(event) => setCopyFamilyNotes(event.target.checked)}
              />
              <StickyNote size={13} aria-hidden="true" />
              <span>附带原家族的 <strong>{sourceNoteCount} 条临时备注</strong>（按快照拷贝到新 Issue）</span>
            </label>
            <p className="fork-notes-sub">拷贝后归属新 Issue 家族独立维护，与原家族互不干扰；默认不勾选。</p>
          </div>
        )}

        <div className="dialog-footer">
          <button type="button" className="btn" disabled={submitting} onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn" disabled={!prompt.trim() || submitting} onClick={() => void submit(false)}>
            暂存待办
          </button>
          <button type="button" className="btn primary" disabled={!prompt.trim() || submitting} onClick={() => void submit(true)}>
            {submitting ? '正在 Fork…' : 'Fork 并启动'}
          </button>
        </div>
      </div>
    </div>
  )
}
