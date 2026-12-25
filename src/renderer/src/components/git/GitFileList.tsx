import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import type { GitCommitFileChange } from '../../../../shared/git-ui'
import { useGitMenu, type GitMenuItem } from './GitContextMenu'

export interface GitFileListEntry {
  path: string
  status?: string
  origPath?: string
  additions?: number
  deletions?: number
  binary?: boolean
}

interface Props {
  files: readonly (GitCommitFileChange | GitFileListEntry)[]
  onPreview: (path: string) => void
  menuItems?: (paths: string[], path: string) => GitMenuItem[]
  selectedPaths?: readonly string[]
  previewedPath?: string
  menuRevision?: object
  onSelectionChange?: (paths: string[]) => void
  onCopy?: (paths: string[]) => void
  onShortcut?: (event: KeyboardEvent<HTMLDivElement>, paths: string[]) => void
  rowActions?: (file: GitFileListEntry) => ReactNode
  emptyText?: string
  label?: string
  busy?: boolean
}

// 超过该数量时启用窗口化渲染。ROW_HEIGHT 与 .gw-file-row 的固定行高（30px / var(--control-sm)）一致。
const VIRTUAL_THRESHOLD = 300
const ROW_HEIGHT = 30
const OVERSCAN = 12
const FALLBACK_VIEWPORT = ROW_HEIGHT * 20

function fileNameParts(path: string): { name: string; parent: string } {
  const trimmed = path.replace(/\/+$/, '')
  const separator = trimmed.lastIndexOf('/')
  const name = trimmed.slice(separator + 1) || path
  return { name: path.endsWith('/') && trimmed ? `${name}/` : name, parent: separator < 0 ? '' : trimmed.slice(0, separator) }
}

export function GitFileList({ files, onPreview, menuItems, selectedPaths, previewedPath, menuRevision, onSelectionChange, onCopy, onShortcut, rowActions, emptyText = '没有文件', label = '改动文件', busy = false }: Props) {
  const [internalSelection, setInternalSelection] = useState<string[]>([])
  const anchor = useRef<string>()
  const [focusedPath, setFocusedPath] = useState<string>()
  const listRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const { open, close, menu } = useGitMenu(busy)
  const paths = files.map(file => file.path)
  const pathsKey = JSON.stringify(paths)
  const available = new Set(paths)
  const selection = (selectedPaths ?? internalSelection).filter(path => available.has(path))
  const selected = new Set(selection)
  const virtual = files.length > VIRTUAL_THRESHOLD
  const start = virtual ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN) : 0
  const end = virtual ? Math.min(files.length, Math.ceil((scrollTop + (viewportHeight || FALLBACK_VIEWPORT)) / ROW_HEIGHT) + OVERSCAN) : files.length
  const renderedPaths = virtual ? new Set(paths.slice(start, end)) : undefined

  const tabStop = focusedPath && (!renderedPaths || renderedPaths.has(focusedPath)) && available.has(focusedPath)
    ? focusedPath : selection[0] ?? paths[0]

  useLayoutEffect(() => {
    const present = new Set(JSON.parse(pathsKey) as string[])
    setInternalSelection(previous => {
      const next = previous.filter(path => present.has(path))
      return next.length === previous.length ? previous : next
    })
    if (anchor.current && !present.has(anchor.current)) anchor.current = undefined
  }, [pathsKey])

  useLayoutEffect(() => { close() }, [pathsKey, menuRevision, close])

  useEffect(() => {
    if (!virtual) return
    const element = listRef.current
    if (!element) return
    const measure = () => setViewportHeight(element.clientHeight)
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(element)
    window.addEventListener('resize', measure)
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure) }
  }, [virtual])

  // 列表收缩后滚动位置可能越界，收敛回有效范围，避免渲染窗口停在列表之外
  useLayoutEffect(() => {
    if (!virtual) { setScrollTop(0); return }
    const maxScroll = Math.max(0, files.length * ROW_HEIGHT - (viewportHeight || FALLBACK_VIEWPORT))
    setScrollTop(previous => Math.min(previous, maxScroll))
  }, [virtual, files.length, viewportHeight])

  function updateSelection(next: string[]) {
    if (selectedPaths === undefined) setInternalSelection(next)
    onSelectionChange?.(next)
  }

  function focusRow(index: number) {
    const container = listRef.current
    const target = paths[index]
    if (!container || target === undefined) return
    for (const row of container.querySelectorAll<HTMLElement>('[role="option"]')) {
      if (row.getAttribute('data-path') === target) { row.focus(); return }
    }
    // 窗口化下目标行可能未渲染：先滚到目标附近（同步窗口状态，等滚动事件不可靠），等重渲染后再补焦点
    if (virtual) {
      const nextScroll = Math.max(0, index * ROW_HEIGHT - container.clientHeight / 2)
      container.scrollTop = nextScroll
      setScrollTop(nextScroll)
      window.requestAnimationFrame(() => {
        for (const row of container.querySelectorAll<HTMLElement>('[role="option"]')) {
          if (row.getAttribute('data-path') === target) { row.focus(); return }
        }
      })
    }
  }

  function select(path: string, event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) {
    let next: string[]
    if (event.shiftKey) {
      const fromIndex = paths.indexOf(anchor.current ?? selection[0] ?? path)
      const toIndex = paths.indexOf(path)
      const range = paths.slice(Math.min(fromIndex < 0 ? toIndex : fromIndex, toIndex), Math.max(fromIndex, toIndex) + 1)
      const combined = new Set(event.ctrlKey || event.metaKey ? [...selection, ...range] : range)
      next = paths.filter(item => combined.has(item))
    } else if (event.ctrlKey || event.metaKey) {
      const combined = new Set(selection)
      if (combined.has(path)) combined.delete(path)
      else combined.add(path)
      next = paths.filter(item => combined.has(item))
      anchor.current = path
    } else {
      next = [path]
      anchor.current = path
    }
    updateSelection(next)
    onPreview(path)
  }

  function contextMenu(event: MouseEvent<HTMLDivElement>, path: string) {
    if (!menuItems) return
    event.preventDefault()
    const next = selected.has(path) ? selection : [path]
    if (!selected.has(path)) {
      anchor.current = path
      updateSelection(next)
    }
    onPreview(path)
    open(event, menuItems(next, path))
  }

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey) return
    const target = event.target as HTMLElement
    if (target.closest('button')) return
    const focused = target.getAttribute('data-path') ?? tabStop
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && paths.length) {
      event.preventDefault()
      const current = focused ? paths.indexOf(focused) : -1
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? paths.length - 1
        : current < 0 ? 0 : Math.max(0, Math.min(paths.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)))
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey) select(paths[next], event)
      focusRow(next)
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      updateSelection(paths)
      if (!anchor.current) anchor.current = paths[0]
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c' && onCopy && selection.length) {
      event.preventDefault()
      onCopy(selection)
    } else {
      onShortcut?.(event, selection)
    }
  }

  return <>
    <div ref={listRef} className={`gw-file-list${virtual ? ' is-virtual' : ''}`} role="listbox" aria-label={label} aria-multiselectable="true"
      tabIndex={paths.length ? -1 : 0} onKeyDown={keyboard}
      onScroll={virtual ? event => setScrollTop(event.currentTarget.scrollTop) : undefined}>
      {!files.length && <div className="gw-empty">{emptyText}</div>}
      {virtual && start > 0 && <div aria-hidden="true" style={{ height: start * ROW_HEIGHT }} />}
      {files.slice(start, end).map((file, offset) => {
        const { name, parent } = fileNameParts(file.path)
        const code = file.status?.charAt(0) || 'M'
        return <div key={file.path} className={`gw-file-row${selected.has(file.path) ? ' selected' : ''}`}
          role="option" aria-selected={selected.has(file.path)} aria-current={previewedPath === file.path || undefined}
          aria-posinset={virtual ? start + offset + 1 : undefined} aria-setsize={virtual ? files.length : undefined}
          data-path={file.path} tabIndex={file.path === tabStop ? 0 : -1} onFocus={() => setFocusedPath(file.path)} title={file.origPath ? `${file.origPath} → ${file.path}` : file.path}
          onClick={event => { event.currentTarget.focus(); select(file.path, event) }}
          onContextMenu={event => { event.currentTarget.focus(); contextMenu(event, file.path) }}
          onKeyDown={event => {
            if (event.target !== event.currentTarget || event.nativeEvent.isComposing) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              select(file.path, event)
            } else if (menuItems && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
              event.preventDefault()
              const rect = event.currentTarget.getBoundingClientRect()
              event.currentTarget.dispatchEvent(new window.MouseEvent('contextmenu', {
                bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom
              }))
            }
          }}>
          <span className={`gw-status-code st-${code === '?' ? 'Q' : code}`}>{code}</span>
          <div className="gw-file-name"><b>{name}</b>{parent && <span>{parent}</span>}</div>
          <span className="gw-stat-mini">{file.binary ? '二进制' : <>
            {file.additions !== undefined && <span className="add">+{file.additions}</span>}
            {file.deletions !== undefined && <span className="del">-{file.deletions}</span>}
          </>}</span>
          {rowActions && <span className="gw-row-hover-acts" onClick={event => event.stopPropagation()}>{rowActions(file)}</span>}
        </div>
      })}
      {virtual && end < files.length && <div aria-hidden="true" style={{ height: (files.length - end) * ROW_HEIGHT }} />}
    </div>
    {menu}
  </>
}
