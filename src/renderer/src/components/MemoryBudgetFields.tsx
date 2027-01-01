import { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { GIB, isMemoryBudget, type MemoryBudget } from '../../../shared/memory-budget'
import { isComposingKey, ui } from '../ui/interaction-center'

export type GlobalBudgetMode = 'auto' | 'custom'
export type TaskBudgetMode = 'global' | 'task'

export interface ParsedMemoryBudgetInputs {
  budget?: MemoryBudget
  error: string | null
  processInvalid: boolean
  treeInvalid: boolean
}

const describeError = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

function normalizePersistedBudget(value: unknown): MemoryBudget | null {
  return isMemoryBudget(value) ? { processGiB: value.processGiB, treeGiB: value.treeGiB } : null
}

function budgetKey(budget: MemoryBudget | null): string {
  return budget ? `${budget.processGiB}\u0000${budget.treeGiB}` : 'auto'
}

/** 校验单进程/整树 GiB 文本输入，复用 shared/memory-budget.ts 的 isMemoryBudget（允许小数且单进程 <= 整树）。 */
export function parseMemoryBudgetInputs(processRaw: string, treeRaw: string): ParsedMemoryBudgetInputs {
  const processText = processRaw.trim()
  const treeText = treeRaw.trim()
  if (!processText || !treeText) {
    return {
      error: '请填写单进程上限和整树上限（GiB）。',
      processInvalid: !processText,
      treeInvalid: !treeText
    }
  }
  const processGiB = Number(processText)
  const treeGiB = Number(treeText)
  const processTooSmall = !Number.isFinite(processGiB) || processGiB < 1 / 1024
  const treeTooSmall = !Number.isFinite(treeGiB) || treeGiB < 1 / 1024
  if (processTooSmall || treeTooSmall) {
    return {
      error: '内存额度至少为 1 MiB（0.0009765625 GiB）。',
      processInvalid: processTooSmall,
      treeInvalid: treeTooSmall
    }
  }
  if (processGiB > treeGiB) {
    return {
      error: '单进程上限不能超过整树上限（GiB）。',
      processInvalid: true,
      treeInvalid: true
    }
  }
  const candidate = { processGiB, treeGiB }
  if (!isMemoryBudget(candidate)) {
    return {
      error: `整树上限超出安全范围（不超过 ${Math.floor(Number.MAX_SAFE_INTEGER / GIB)} GiB）。`,
      processInvalid: false,
      treeInvalid: true
    }
  }
  return {
    budget: candidate,
    error: null,
    processInvalid: false,
    treeInvalid: false
  }
}

export function MemoryBudgetPairInputs({
  processValue,
  treeValue,
  onProcessChange,
  onTreeChange,
  onEnterSubmit,
  disabled,
  processInvalid,
  treeInvalid,
  error
}: {
  processValue: string
  treeValue: string
  onProcessChange: (value: string) => void
  onTreeChange: (value: string) => void
  onEnterSubmit?: () => void
  disabled?: boolean
  processInvalid?: boolean
  treeInvalid?: boolean
  error?: string | null
}) {
  const errorId = useId()
  const showError = Boolean(error)
  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!onEnterSubmit || isComposingKey(event.nativeEvent) || event.key !== 'Enter') return
    event.preventDefault()
    onEnterSubmit()
  }
  return (
    <div className="mb-pair-wrap">
      <div className="mb-pair">
        <label className="field mb-num-field">
          <span>单进程上限（GiB）</span>
          <input
            className="mb-input"
            type="number"
            step="any"
            value={processValue}
            placeholder="正数（GiB）"
            disabled={disabled}
            aria-invalid={showError && processInvalid ? 'true' : undefined}
            aria-describedby={showError ? errorId : undefined}
            onChange={(event) => onProcessChange(event.target.value)}
            onKeyDown={handleKeyDown}
          />
        </label>
        <label className="field mb-num-field">
          <span>整树上限（GiB）</span>
          <input
            className="mb-input"
            type="number"
            step="any"
            value={treeValue}
            placeholder="≥ 单进程（GiB）"
            disabled={disabled}
            aria-invalid={showError && treeInvalid ? 'true' : undefined}
            aria-describedby={showError ? errorId : undefined}
            onChange={(event) => onTreeChange(event.target.value)}
            onKeyDown={handleKeyDown}
          />
        </label>
      </div>
      {showError && <div id={errorId} className="field-error mb-error" role="alert">{error}</div>}
    </div>
  )
}

/** 设置 → 常规 → 执行：Windows 进程树全局默认内存保护。 */
export function SettingsMemoryProtectionField({
  persisted,
  onSave
}: {
  persisted: MemoryBudget | null | undefined
  onSave: (memoryBudget: MemoryBudget | null) => Promise<void>
}) {
  const savedBudget = normalizePersistedBudget(persisted)
  const savedKey = budgetKey(savedBudget)
  const [mode, setMode] = useState<GlobalBudgetMode>(() => (savedBudget ? 'custom' : 'auto'))
  const [processDraft, setProcessDraft] = useState(() => (savedBudget ? String(savedBudget.processGiB) : ''))
  const [treeDraft, setTreeDraft] = useState(() => (savedBudget ? String(savedBudget.treeGiB) : ''))
  const [touched, setTouched] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const savingRef = useRef(false)
  const prevSavedRef = useRef<MemoryBudget | null>(savedBudget)
  const draftStateRef = useRef({ mode, processDraft, treeDraft })
  draftStateRef.current = { mode, processDraft, treeDraft }

  useEffect(() => {
    const prev = prevSavedRef.current
    prevSavedRef.current = savedBudget
    if (budgetKey(prev) === savedKey) return
    const cur = draftStateRef.current
    const prevMode: GlobalBudgetMode = prev ? 'custom' : 'auto'
    const clean = cur.mode === prevMode && (
      prev === null
        ? cur.processDraft === '' && cur.treeDraft === ''
        : cur.processDraft === String(prev.processGiB) && cur.treeDraft === String(prev.treeGiB)
    )
    if (!clean) return
    setMode(savedBudget ? 'custom' : 'auto')
    setProcessDraft(savedBudget ? String(savedBudget.processGiB) : '')
    setTreeDraft(savedBudget ? String(savedBudget.treeGiB) : '')
    setTouched(false)
    setSaveError(null)
  }, [savedKey, savedBudget])

  const parsed = parseMemoryBudgetInputs(processDraft, treeDraft)
  const validationError = mode === 'custom' && touched ? parsed.error : null
  const canReset = !saving && (mode === 'custom' || savedBudget !== null)
  const canSave = !saving && (mode === 'custom' || savedBudget !== null)

  const handleModeChange = (nextMode: GlobalBudgetMode) => {
    setMode(nextMode)
    setTouched(false)
    setSaveError(null)
    setFeedback(null)
    if (nextMode === 'custom' && savedBudget && !processDraft && !treeDraft) {
      setProcessDraft(String(savedBudget.processGiB))
      setTreeDraft(String(savedBudget.treeGiB))
    }
  }

  const commit = async (nextBudget: MemoryBudget | null, successText: string) => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setSaveError(null)
    setFeedback(null)
    try {
      await onSave(nextBudget)
      if (nextBudget === null) {
        setMode('auto')
        setProcessDraft('')
        setTreeDraft('')
      } else {
        setMode('custom')
        setProcessDraft(String(nextBudget.processGiB))
        setTreeDraft(String(nextBudget.treeGiB))
      }
      setTouched(false)
      setFeedback(successText)
      ui.toast.success(successText)
    } catch (cause) {
      const detail = describeError(cause)
      setSaveError(`保存失败：${detail}`)
      ui.toast.error(`内存保护设置保存失败：${detail}`)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const handleSave = () => {
    if (mode === 'auto') {
      if (savedBudget !== null) void commit(null, '已恢复自动内存保护额度')
      return
    }
    setTouched(true)
    setSaveError(null)
    setFeedback(null)
    if (!parsed.budget) return
    void commit(parsed.budget, '已保存内存保护额度')
  }

  const handleReset = () => {
    if (!canReset) return
    setTouched(false)
    setSaveError(null)
    setFeedback(null)
    void commit(null, '已恢复自动内存保护额度')
  }

  return (
    <div className="field mb-settings" data-memory-protection>
      <div className="mb-head">
        <span className="field-label">内存保护</span>
        <select
          aria-label="默认额度"
          className="mb-select"
          value={mode}
          disabled={saving}
          onChange={(event) => handleModeChange(event.target.value as GlobalBudgetMode)}
        >
          <option value="auto">自动</option>
          <option value="custom">自定义</option>
        </select>
      </div>
      <p className="hint mb-desc">Windows 按提交量限制每棵进程树。自动按物理内存的 50% 和 75% 计算，最低分别为 6 和 10 GiB。</p>
      {mode === 'custom' && (
        <MemoryBudgetPairInputs
          processValue={processDraft}
          treeValue={treeDraft}
          onProcessChange={(value) => { setProcessDraft(value); setTouched(true); setSaveError(null); setFeedback(null) }}
          onTreeChange={(value) => { setTreeDraft(value); setTouched(true); setSaveError(null); setFeedback(null) }}
          onEnterSubmit={handleSave}
          disabled={saving}
          processInvalid={parsed.processInvalid}
          treeInvalid={parsed.treeInvalid}
          error={validationError}
        />
      )}
      <p className="hint mb-desc">仅影响新启动的进程树。提高上限可能耗尽系统可用内存，告急时仍会暂停派单。</p>
      <div className="mb-footer">
        <span className="mb-status">
          {saveError ? <span className="probe-fail" role="alert">{saveError}</span>
            : mode === 'auto' && savedBudget !== null ? <span className="hint">已切回自动，点「保存额度」或「恢复自动」生效。</span>
              : feedback ? <span className="probe-ok">{feedback}</span> : null}
        </span>
        <div className="mb-footer-actions">
          <button type="button" className="btn" disabled={!canReset} onClick={handleReset}>恢复自动</button>
          <button type="button" className="btn primary" disabled={!canSave} onClick={handleSave}>{saving ? '保存中…' : '保存额度'}</button>
        </div>
      </div>
    </div>
  )
}

/** 创建任务更多选项：折叠式单次任务内存额度覆盖（仅普通任务路径使用）。 */
export function TaskMemoryBudgetFold({
  open,
  onToggleOpen,
  mode,
  onModeChange,
  processValue,
  treeValue,
  onProcessChange,
  onTreeChange,
  parsed,
  disabled
}: {
  open: boolean
  onToggleOpen: (open: boolean) => void
  mode: TaskBudgetMode
  onModeChange: (mode: TaskBudgetMode) => void
  processValue: string
  treeValue: string
  onProcessChange: (value: string) => void
  onTreeChange: (value: string) => void
  parsed: ParsedMemoryBudgetInputs
  disabled?: boolean
}) {
  const summaryText = mode === 'global'
    ? '跟随全局'
    : parsed.budget
      ? `仅本任务 · ${parsed.budget.processGiB} / ${parsed.budget.treeGiB} GiB`
      : (!processValue.trim() && !treeValue.trim()) ? '仅本任务 · 待填写' : '仅本任务 · 额度无效'

  return (
    <details
      className="mb-fold"
      open={open}
      onToggle={(event) => onToggleOpen(event.currentTarget.open)}
    >
      <summary
        className="mb-fold-summary-row"
        onClick={(event) => {
          event.preventDefault()
          onToggleOpen(!open)
        }}
      >
        {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        <span className="mb-fold-title">内存额度</span>
        <small className={`mb-fold-badge${mode === 'task' && !parsed.budget ? ' is-invalid' : ''}`}>{summaryText}</small>
      </summary>
      <div className="mb-fold-body">
        <div className="mb-head">
          <span className="mb-head-title">Windows 进程树</span>
          <select
            aria-label="本次额度"
            className="mb-select"
            value={mode}
            disabled={disabled}
            onChange={(event) => onModeChange(event.target.value as TaskBudgetMode)}
          >
            <option value="global">跟随全局</option>
            <option value="task">仅本任务</option>
          </select>
        </div>
        {mode === 'task' && (
          <MemoryBudgetPairInputs
            processValue={processValue}
            treeValue={treeValue}
            onProcessChange={onProcessChange}
            onTreeChange={onTreeChange}
            disabled={disabled}
            processInvalid={parsed.processInvalid}
            treeInvalid={parsed.treeInvalid}
            error={parsed.error}
          />
        )}
        <p className="hint mb-desc">整树包含该进程和所有后代。子单和共享服务仍使用全局设置。</p>
      </div>
    </details>
  )
}
