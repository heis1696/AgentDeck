import { useEffect, useMemo, useRef, useState } from 'react'
import { workspaceListEntries } from '../api'
import { detectFileToken, filterEntries, splitToken, type FileMenuItem } from '../components/WorkspaceFileMenu'
import type { WorkspaceEntry } from '../../../shared/contracts'

type FileQuery = { source: 'button'; at: number; token: string } | { source: 'text'; token: string }

/** The toolbar browses without editing the draft. Typed @ tokens keep inline completion. */
export function useComposerFilePicker(workdir: string) {
  const [query, setQuery] = useState<FileQuery | null>(null)
  const [active, setActive] = useState(0)
  const { subdir, filter } = splitToken(query?.token ?? '')
  const cache = useRef(new Map<string, WorkspaceEntry[]>())
  const [result, setResult] = useState<{ key: string; entries: WorkspaceEntry[] | null } | null>(null)
  const key = JSON.stringify([workdir, subdir])
  const open = query !== null

  useEffect(() => {
    if (!open) return
    const entries = cache.current.get(key)
    if (entries) setResult({ key, entries })
    let current = true
    const fail = () => {
      if (!current) return
      cache.current.delete(key)
      setResult({ key, entries: null })
    }
    void workspaceListEntries(workdir.trim(), subdir).then((response) => {
      if (!current) return
      if (!response.ok) { fail(); return }
      cache.current.set(key, response.entries)
      setResult({ key, entries: response.entries })
    }, fail)
    return () => { current = false }
  }, [key, open, subdir, workdir])

  const items = useMemo(() => open && result?.key === key && result.entries
    ? filterEntries(result.entries, filter, subdir)
    : [], [filter, key, open, result, subdir])

  function openButton(at: number) {
    setActive(0)
    setQuery({ source: 'button', at, token: '' })
  }

  function updateText(value: string, caret: number) {
    const match = detectFileToken(value, caret)
    setActive(0)
    setQuery(match ? { source: 'text', token: match.token } : null)
  }

  function close() {
    setQuery(null)
    setResult(null)
  }

  function pick(item: FileMenuItem, value: string, caret: number): { value: string; caret: number } | undefined {
    if (!query) return
    if (query.source === 'button') {
      if (item.kind === 'dir') {
        setActive(0)
        setQuery({ ...query, token: `${item.path}/` })
        return
      }
      const before = value.slice(0, query.at)
      const after = value.slice(query.at)
      const prefix = before && !/\s$/.test(before) ? ' @' : '@'
      const inserted = `${prefix}${item.path}${/^\s/.test(after) ? '' : ' '}`
      close()
      return { value: before + inserted + after, caret: before.length + inserted.length }
    }
    const match = detectFileToken(value, caret)
    if (!match || match.token !== query.token) { close(); return }
    // When the caret is inside an existing @ token, replace the whole token.
    const suffix = /^[^\s@]*/.exec(value.slice(caret))?.[0] ?? ''
    const after = value.slice(caret + suffix.length)
    const inserted = item.kind === 'dir' ? `${item.path}/` : `${item.path}${/^\s/.test(after) ? '' : ' '}`
    const next = { value: value.slice(0, match.at) + inserted + after, caret: match.at + inserted.length }
    if (item.kind === 'dir') updateText(next.value, next.caret)
    else close()
    return next
  }

  return { open, items, active, setActive, openButton, updateText, close, pick,
    status: result?.key !== key ? '正在读取工作区文件…' : result.entries ? '没有匹配的文件' : '无法读取工作区文件' }
}
