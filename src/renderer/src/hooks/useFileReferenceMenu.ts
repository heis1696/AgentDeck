import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { workspaceListEntries } from '../api'
import { detectFileToken, splitToken, filterEntries, type FileMenuItem } from '../components/WorkspaceFileMenu'
import type { WorkspaceEntry } from '../../../shared/contracts'
import { useInteractionLayer } from './useInteractionLayer'

/**
 * @ 文件引用补全（吸收 ZCode 输入壳 mention 面板）：派单框与追问框共用的状态机。
 * 宿主职责：onChange 后调 onTextChange；onKeyDown 里先问 handleKeyDown（true = 已消费）；
 * 渲染 WorkspaceFileMenu（items/activeIndex/onHover/onPick）。
 * 键盘契约与 SkillMenu 同款：IME 组合中一律让路（宿主需先用 isComposingKey 短路）。
 */
export function useFileReferenceMenu(options: {
  workdir: string
  textareaRef: RefObject<HTMLTextAreaElement | null>
  containerRef?: RefObject<HTMLElement | null>
}) {
  const { workdir, textareaRef, containerRef } = options
  const [items, setItems] = useState<FileMenuItem[]>([])
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const cacheRef = useRef(new Map<string, WorkspaceEntry[]>())
  const seqRef = useRef(0)
  useEffect(() => {
    seqRef.current++
    cacheRef.current.clear()
    setOpen(false)
    setItems([])
    setActive(0)
  }, [workdir])

  const run = useCallback((token: string) => {
    const base = workdir.trim()
    if (!base) { setOpen(false); return }
    const { subdir, filter } = splitToken(token)
    const seq = ++seqRef.current
    const cached = cacheRef.current.get(subdir)
    // 先用缓存即时响应，再向磁盘刷新：agent 随时在增删文件，只读缓存会列出已删除的条目
    setItems(cached ? filterEntries(cached, filter, subdir) : [])
    setActive(0)
    setOpen(true)
    void workspaceListEntries(base, subdir).then((result) => {
      if (seq !== seqRef.current) return
      if (!result.ok) { cacheRef.current.delete(subdir); setOpen(false); return }
      cacheRef.current.set(subdir, result.entries)
      const next = filterEntries(result.entries, filter, subdir)
      setItems(next)
      setActive((index) => Math.min(index, Math.max(0, next.length - 1)))
    }).catch(() => { if (seq === seqRef.current) setOpen(false) })
  }, [workdir])

  /** 宿主 onChange 后调用：检测光标处 @ 片段并驱动菜单 */
  const onTextChange = useCallback((value: string, selectionStart: number) => {
    const token = detectFileToken(value, selectionStart)
    if (token) run(token.token)
    else setOpen(false)
  }, [run])

  const clear = useCallback(() => { setOpen(false); setItems([]) }, [])

  useInteractionLayer<HTMLElement>({
    open: open && items.length > 0,
    onClose: clear,
    kind: 'popover',
    name: 'workspace-file-menu',
    closeOnOutside: Boolean(containerRef),
    autoFocus: false,
    restoreFocus: false,
    layerRef: containerRef as RefObject<HTMLElement> | undefined
  })

  /** 选中条目：替换光标处 @ 片段；目录带 / 继续下钻，文件落完整相对路径后收起。
   *  返回新的输入值（受控组件由宿主落 state）。 */
  const pick = useCallback((item: FileMenuItem, value: string): { value: string; caret: number } | null => {
    const el = textareaRef.current
    const caret = el?.selectionStart ?? value.length
    const token = detectFileToken(value, caret)
    const start = token ? token.at : caret
    // 光标停在 @ 片段中间时，后半截也属于被替换的片段：整段吃掉，不残留在插入文本之后
    const suffix = token ? /^[^\s@]*/.exec(value.slice(caret))?.[0] ?? '' : ''
    const after = value.slice(caret + suffix.length)
    const insert = item.kind === 'dir' ? `${item.path}/` : `${item.path}${/^\s/.test(after) ? '' : ' '}`
    const next = value.slice(0, start) + insert + after
    if (item.kind === 'dir') run(`${item.path}/`)
    else { setOpen(false); setItems([]) }
    return { value: next, caret: start + insert.length }
  }, [run, textareaRef])

  /** 键盘导航：菜单有候选时消费 ↑↓/Enter/Tab/Esc；返回 true 表示已消费（宿主不再处理） */
  const handleKeyDown = useCallback((event: KeyboardEvent, value: string, onPicked: (next: { value: string; caret: number }) => void): boolean => {
    if (!workdir.trim() || !open) return false
    if (event.key === 'ArrowDown' && items.length) { event.preventDefault(); setActive((i) => Math.min(items.length - 1, i + 1)); return true }
    if (event.key === 'ArrowUp' && items.length) { event.preventDefault(); setActive((i) => Math.max(0, i - 1)); return true }
    if ((event.key === 'Enter' || event.key === 'Tab') && items.length) {
      event.preventDefault()
      const result = pick(items[Math.min(active, items.length - 1)], value)
      if (result) onPicked(result)
      return true
    }
    if (event.key === 'Escape' && items.length) { event.preventDefault(); clear(); return true }
    return false
  }, [workdir, open, items, active, pick, clear])

  return { open, items, active, setActive, onTextChange, handleKeyDown, pick, clear }
}
