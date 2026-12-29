import { useLayoutEffect, useRef, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { GitLogSearchMode } from '../../../../shared/git-ui'

export const defaultOptions = { regex: false, caseSensitive: false, since: '', until: '', committer: '' }
type Options = typeof defaultOptions
export type HistorySearch = Options & { searchMode: GitLogSearchMode }
export const defaultSearch: HistorySearch = { ...defaultOptions, searchMode: 'message' }

interface Props {
  value: Options
  mode: GitLogSearchMode
  trigger: RefObject<HTMLButtonElement | null>
  onChange: (value: Options) => void
  onApply: () => void
  onReset: () => void
  onClose: () => void
}

export function GitHistorySearchOptions({ value, mode, trigger, onChange, onApply, onReset, onClose }: Props) {
  const panel = useRef<HTMLFormElement>(null)
  const content = mode === 'content'
  const caseHint = content ? '改动内容模式按字面量匹配，不支持忽略大小写' : undefined

  useLayoutEffect(() => {
    const element = panel.current
    const button = trigger.current
    if (!element || !button) return
    const position = () => {
      const anchor = button.getBoundingClientRect()
      const { width, height } = element.getBoundingClientRect()
      element.style.left = `${Math.max(0, Math.min(anchor.left, window.innerWidth - width))}px`
      element.style.top = `${Math.max(0, Math.min(anchor.bottom, window.innerHeight - height))}px`
    }
    position()
    element.focus()
    window.addEventListener('resize', position)
    return () => window.removeEventListener('resize', position)
  }, [trigger])

  useLayoutEffect(() => {
    function outside(event: MouseEvent) {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) onClose()
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      onClose()
      trigger.current?.focus()
    }
    document.addEventListener('mousedown', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('mousedown', outside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [onClose, trigger])

  return createPortal(
    <form className="gw-search-panel" ref={panel} role="dialog" aria-label="搜索选项" tabIndex={-1}
      onSubmit={event => { event.preventDefault(); onApply() }}>
      <div className="gw-search-heading"><strong>搜索选项</strong><span className="gw-search-hint">下沉到 git 执行</span></div>
      <div className="gw-search-checks">
        <label><input type="checkbox" checked={value.regex}
          onChange={event => onChange({ ...value, regex: event.target.checked })} />正则表达式</label>
        <label title={caseHint}><input type="checkbox" checked={!content && value.caseSensitive} disabled={content} title={caseHint}
          onChange={event => onChange({ ...value, caseSensitive: event.target.checked })} />区分大小写</label>
      </div>
      <div className="gw-search-fields">
        <label>起始日期<input className="gw-input" type="date" value={value.since}
          onChange={event => onChange({ ...value, since: event.target.value })} /></label>
        <label>结束日期<input className="gw-input" type="date" value={value.until}
          onChange={event => onChange({ ...value, until: event.target.value })} /></label>
        <label>提交者<input className="gw-input" type="text" value={value.committer} placeholder="名称或邮箱"
          onChange={event => onChange({ ...value, committer: event.target.value })} /></label>
      </div>
      {content && <span className="gw-search-hint">改动内容模式按字面量匹配（-S），勾选「正则」后按扩展正则解释。</span>}
      <div className="gw-search-actions">
        <button type="button" className="gw-btn gw-btn-sm" onClick={onReset}>重置</button>
        <button type="submit" className="gw-btn gw-btn-sm gw-btn-primary">应用</button>
      </div>
    </form>,
    document.body
  )
}
