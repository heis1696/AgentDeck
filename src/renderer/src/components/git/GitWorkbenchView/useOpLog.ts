// 单个仓库的操作日志读取、变更防抖同步与原子撤销。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { GitOpLogEntry, GitOpUndoData, GitUiBridge, GitUiResult } from '../../../../../shared/git-ui'
import { sharedPathKey } from '../../../../../shared/path-key'

const OPLOG_CHANGED_DEBOUNCE_MS = 150

export function useOpLog(api: GitUiBridge, repoDir: string) {
  const [entries, setEntries] = useState<GitOpLogEntry[]>([])
  const [undoingId, setUndoingId] = useState<string | undefined>(undefined)
  const [error, setError] = useState('')
  const sessionRef = useRef(0)
  const undoingRef = useRef(false)
  const loadRef = useRef<(() => Promise<void>) | undefined>(undefined)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    const session = ++sessionRef.current
    undoingRef.current = false
    setUndoingId(undefined)
    setError('')
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current)
      timerRef.current = undefined
    }

    if (!repoDir || typeof api.opLog !== 'function') {
      loadRef.current = undefined
      setEntries([])
      return () => {
        sessionRef.current++
        loadRef.current = undefined
      }
    }

    let valid = true
    let requestSeq = 0
    setEntries([])

    const load = async () => {
      const seq = ++requestSeq
      try {
        const result = await api.opLog!(repoDir)
        if (!valid || seq !== requestSeq || session !== sessionRef.current) return
        if (result.ok) {
          setEntries(result.data.entries.slice(0, 200))
          setError('')
        } else {
          setEntries([])
          setError(result.code === 'unsupported' ? '' : result.error || '读取操作日志失败')
        }
      } catch (reason) {
        if (!valid || seq !== requestSeq || session !== sessionRef.current) return
        setEntries([])
        setError(reason instanceof Error ? reason.message : String(reason))
      }
    }

    loadRef.current = load
    void load()

    const targetKey = sharedPathKey(repoDir)
    const unsubscribe = api.onChanged(event => {
      if (sharedPathKey(event.repoDir) !== targetKey) return
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined
        if (valid && session === sessionRef.current) void load()
      }, OPLOG_CHANGED_DEBOUNCE_MS)
    })

    return () => {
      valid = false
      sessionRef.current++
      loadRef.current = undefined
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current)
        timerRef.current = undefined
      }
      unsubscribe()
    }
  }, [api, repoDir])

  const undo = useCallback(async (entry: GitOpLogEntry): Promise<GitUiResult<GitOpUndoData>> => {
    if (!repoDir || typeof api.opUndo !== 'function') {
      return { ok: false, code: 'unsupported', error: '操作撤销服务不可用' }
    }
    if (undoingRef.current) {
      return { ok: false, code: 'bad-request', error: '正在撤销操作，请稍候' }
    }
    const session = sessionRef.current
    undoingRef.current = true
    setUndoingId(entry.id)
    try {
      const result = await api.opUndo({ dir: repoDir, id: entry.id })
      if (session === sessionRef.current && (result.ok || result.code !== 'unsupported')) {
        if (timerRef.current !== undefined) {
          window.clearTimeout(timerRef.current)
          timerRef.current = undefined
        }
        await loadRef.current?.()
      }
      return result
    } catch (reason) {
      return { ok: false, code: 'git-failed', error: reason instanceof Error ? reason.message : String(reason) }
    } finally {
      undoingRef.current = false
      if (session === sessionRef.current) setUndoingId(undefined)
    }
  }, [api, repoDir])

  return { entries, undo, undoingId, error }
}
