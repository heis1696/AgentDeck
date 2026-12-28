// 家族内专项咨询记录：订阅同步与按条停止咨询。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ConsultRecord } from '../../../../shared/consult'
import { bridge } from '../../api'
import { ui } from '../../ui/interaction-center'

export function useConsults(familyKey: string, rootId: string) {
  const [consults, setConsults] = useState<ConsultRecord[]>([])
  // 停止咨询按咨询各自记录进行中：停第一条未返回时第二条照常可停（同步 ref 拦同一条连点）
  const [cancellingConsultIds, setCancellingConsultIds] = useState<ReadonlySet<string>>(() => new Set())
  const cancellingConsultIdsRef = useRef<ReadonlySet<string>>(new Set())

  useEffect(() => {
    let alive = true
    const api = bridge.consults
    if (!api) {
      setConsults([])
      return () => {}
    }
    const ids = familyKey ? familyKey.split(',') : [rootId]
    const idSet = new Set(ids)
    void Promise.all(ids.map((id) => api.list(id).catch(() => [] as ConsultRecord[]))).then((lists) => {
      if (!alive) return
      const seen = new Map<string, ConsultRecord>()
      for (const list of lists) {
        for (const item of list) seen.set(item.id, item)
      }
      setConsults([...seen.values()].sort((a, b) => a.createdAt - b.createdAt))
    })
    const offUpdate = api.onUpdated((next) => {
      if (!alive || !idSet.has(next.parentTaskId)) return
      setConsults((prev) => {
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
      if (alive) setConsults((prev) => prev.filter((c) => c.id !== deletedId))
    })
    return () => {
      alive = false
      offUpdate()
      offDelete()
    }
  }, [familyKey, rootId])

  const handleCancelConsult = useCallback(async (consultId: string) => {
    if (!bridge?.consults?.cancel) return
    if (cancellingConsultIdsRef.current.has(consultId)) return
    const next = new Set(cancellingConsultIdsRef.current)
    next.add(consultId)
    cancellingConsultIdsRef.current = next
    setCancellingConsultIds(next)
    try {
      const res = await bridge.consults.cancel(consultId)
      if (!res.ok) ui.toast.error(res.error ?? '停止咨询失败')
    } catch (err) {
      ui.toast.error(err instanceof Error ? err.message : '停止咨询失败')
    } finally {
      const rest = new Set(cancellingConsultIdsRef.current)
      rest.delete(consultId)
      cancellingConsultIdsRef.current = rest
      setCancellingConsultIds(rest)
    }
  }, [])

  return { consults, cancellingConsultIds, handleCancelConsult }
}
