// 家族临时备注：按 familyId 拉取、订阅与手动刷新。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FamilyNote } from '../../../../shared/family'
import { familyNotesList, onFamilyNotesDeleted, onFamilyNotesUpdated } from '../../api'

export function useFamilyNotes(familyId: string) {
  // 家族临时备注（family-notes:*）：familyId 变化拉全量 + 实时订阅增量/删除广播；
  // 快照自带 familyId，仅命中当前家族才落位，跨家族广播不串台。
  const [familyNotes, setFamilyNotes] = useState<FamilyNote[]>([])
  const [familyNotesLoading, setFamilyNotesLoading] = useState(false)
  const notesSeqRef = useRef(0)
  useEffect(() => {
    let alive = true
    const seq = ++notesSeqRef.current
    setFamilyNotesLoading(true)
    void familyNotesList(familyId).then((res) => {
      if (!alive || seq !== notesSeqRef.current) return
      setFamilyNotes(res.notes ?? [])
      setFamilyNotesLoading(false)
    }).catch(() => {
      if (!alive || seq !== notesSeqRef.current) return
      setFamilyNotes([])
      setFamilyNotesLoading(false)
    })
    const offUpdated = onFamilyNotesUpdated((snapshot) => {
      if (!alive || snapshot.familyId !== familyId) return
      setFamilyNotes(snapshot.notes ?? [])
      setFamilyNotesLoading(false)
    })
    const offDeleted = onFamilyNotesDeleted((deletedFamilyId) => {
      if (!alive || deletedFamilyId !== familyId) return
      setFamilyNotes([])
    })
    return () => {
      alive = false
      offUpdated()
      offDeleted()
    }
  }, [familyId])

  const refreshFamilyNotes = useCallback(async () => {
    const seq = ++notesSeqRef.current
    const res = await familyNotesList(familyId).catch(() => null)
    if (!res || seq !== notesSeqRef.current) return
    setFamilyNotes(res.notes ?? [])
  }, [familyId])

  return { familyNotes, familyNotesLoading, refreshFamilyNotes }
}
