// 家族内脑内会议记录：拉取全量并订阅更新/删除。
import { useEffect, useState } from 'react'
import type { InnerCouncilRecord } from '../../../../shared/inner-council'
import { bridge } from '../../api'

export function useInnerCouncils(familyKey: string, rootId: string) {
  const [councils, setCouncils] = useState<InnerCouncilRecord[]>([])

  useEffect(() => {
    let alive = true
    const api = bridge.councils
    if (!api) {
      setCouncils([])
      return () => {}
    }
    const ids = familyKey ? familyKey.split(',') : [rootId]
    const idSet = new Set(ids)
    void Promise.all(ids.map((id) => api.list(id).catch(() => [] as InnerCouncilRecord[]))).then((lists) => {
      if (!alive) return
      const seen = new Map<string, InnerCouncilRecord>()
      for (const list of lists) {
        for (const item of list) seen.set(item.id, item)
      }
      setCouncils([...seen.values()].sort((a, b) => a.createdAt - b.createdAt))
    })
    const offUpdate = api.onUpdated((next) => {
      if (!alive || !idSet.has(next.parentTaskId)) return
      setCouncils((prev) => {
        const idx = prev.findIndex((c) => c.id === next.id)
        if (idx >= 0) {
          const copy = prev.slice()
          copy[idx] = next
          return copy
        }
        return [...prev, next].sort((a, b) => a.createdAt - b.createdAt)
      })
    })
    const offDelete = api.onDeleted((deletedId) => {
      if (alive) setCouncils((prev) => prev.filter((c) => c.id !== deletedId))
    })
    return () => {
      alive = false
      offUpdate()
      offDelete()
    }
  }, [familyKey, rootId])

  return councils
}
