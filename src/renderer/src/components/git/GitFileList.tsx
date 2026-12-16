import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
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
  const { open, close, menu } = useGitMenu(busy)
  const paths = files.map(file => file.path)
  const pathsKey = JSON.stringify(paths)
  const available = new Set(paths)
  const selection = (selectedPaths ?? internalSelection).filter(path => available.has(path))
  const selected = new Set(selection)

  const tabStop = focusedPath && available.has(focusedPath) ? focusedPath : selection[0] ?? paths[0]

  useLayoutEffect(() => {
    const present = new Set(JSON.parse(pathsKey) as string[])
    setInternalSelection(previous => {
      const next = previous.filter(path => present.has(path))
      return next.length === previous.length ? previous : next
    })
    if (anchor.current && !present.has(anchor.current)) anchor.current = undefined
  }, [pathsKey])

  useLayoutEffect(() => { close() }, [pathsKey, menuRevision, close])

  function updateSelection(next: string[]) {
    if (selectedPaths === undefined) setInternalSelection(next)
    onSelectionChange?.(next)
  }

  function select(path: string, event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) {
    let next: string[]
    if (event.shiftKey) {
      const start = paths.indexOf(anchor.current ?? selection[0] ?? path)
      const end = paths.indexOf(path)
      const range = paths.slice(Math.min(start < 0 ? end : start, end), Math.max(start, end) + 1)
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
      event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]')[next]?.focus()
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
    <div className="gw-file-list" role="listbox" aria-label={label} aria-multiselectable="true" tabIndex={paths.length ? -1 : 0} onKeyDown={keyboard}>
      {!files.length && <div className="gw-empty">{emptyText}</div>}
      {files.map(file => {
        const { name, parent } = fileNameParts(file.path)
        const code = file.status?.charAt(0) || 'M'
        return <div key={file.path} className={`gw-file-row${selected.has(file.path) ? ' selected' : ''}`}
          role="option" aria-selected={selected.has(file.path)} aria-current={previewedPath === file.path || undefined}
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
    </div>
    {menu}
  </>
}
