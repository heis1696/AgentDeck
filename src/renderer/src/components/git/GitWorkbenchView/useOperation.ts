// 单个仓库的 Git 操作可观测状态：进行中操作及其进度、命令日志。
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { GitOutputEntry, GitUiBridge } from '../../../../../shared/git-ui'
import { sharedPathKey } from '../../../../../shared/path-key'
import { showError } from '../controls'
import type { ActiveOperation } from '../GitBanners'

export function useOutput(api: GitUiBridge, repoDir: string) {
  const [entries, setEntries] = useState<GitOutputEntry[]>([])
  useEffect(() => {
    if (!repoDir) return
    let valid = true
    const append = (incoming: GitOutputEntry[]) => setEntries(previous => {
      const combined = new Map([...previous, ...incoming].map(entry => [entry.id, entry]))
      return [...combined.values()].sort((a, b) => b.ts - a.ts).slice(0, 200)
    })
    const unsubscribe = api.onOutput(entry => {
      if (sharedPathKey(entry.repoDir) === sharedPathKey(repoDir)) append([entry])
    })
    void api.outputList(repoDir).then(result => { if (valid && result.ok) append(result.data) }).catch(showError)
    return () => { valid = false; unsubscribe() }
  }, [api, repoDir])
  return entries
}

export function useOperationState() {
  const [activeOp, setActiveOp] = useState<ActiveOperation | null>(null)
  const busy = activeOp !== null
  const running = useRef(false)
  return { activeOp, setActiveOp, busy, running }
}

export function useOperationProgress(api: GitUiBridge, activeOp: ActiveOperation | null, setActiveOp: Dispatch<SetStateAction<ActiveOperation | null>>) {
  useEffect(() => {
    const opId = activeOp?.opId
    if (!opId) return
    return api.onOutput(entry => {
      if (entry.opId !== opId || !entry.progress) return
      const incoming = entry.progress
      setActiveOp(previous => {
        if (!previous || previous.opId !== opId) return previous
        const prev = previous.progress
        const changed = !prev
          || prev.phase !== incoming.phase
          || prev.label !== incoming.label
          || prev.percent !== incoming.percent
          || prev.cancellable !== incoming.cancellable
          || prev.stage !== incoming.stage
        if (!changed) return previous
        return { ...previous, progress: incoming, lastProgressAt: Date.now() }
      })
    })
  }, [api, activeOp?.opId])
}
