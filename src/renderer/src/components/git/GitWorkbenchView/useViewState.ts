// 当前看什么：页签、对比、追溯、任务交付与文件选中项。页签按仓库记忆。
import { useLayoutEffect, useRef, useState } from 'react'
import type { GitCompareMode, GitOpenTarget, GitUiDiffRequest } from '../../../../../shared/git-ui'
import type { DeliveryDiffMode } from '../deliveryReview'
import type { WorkingFile } from '../WorkingTreePane'
import { sharedPathKey } from '../../../../../shared/path-key'
import { defaultSearch, type HistorySearch } from '../GitHistorySearchOptions'

const repoSearch = new Map<string, HistorySearch>()
const repoModes = new Map<string, NonNullable<GitOpenTarget['mode']>>()
export function useHistorySearch(dir: string) {
  const dirKey = sharedPathKey(dir)
  const [state, setState] = useState(() => ({ dirKey, value: repoSearch.get(dirKey) ?? defaultSearch }))
  const value = state.dirKey === dirKey ? state.value : repoSearch.get(dirKey) ?? defaultSearch
  return [value, (next: HistorySearch) => {
    repoSearch.set(dirKey, next)
    setState({ dirKey, value: next })
  }] as const
}

export function useViewState({ active, location, dirKey, multiRepoOpen }: {
  active: boolean
  location: GitOpenTarget
  dirKey: string
  multiRepoOpen: boolean
}) {
  const [mode, setMode] = useState(() => location.mode ?? repoModes.get(dirKey))
  const reviewing = mode === 'integrations'
  const reviewingRef = useRef(reviewing)
  useLayoutEffect(() => {
    if (mode) repoModes.set(dirKey, mode)
  }, [dirKey, mode])
  const [pathFilter, setPathFilter] = useState<string>()
  const [focusCommitSha, setFocusCommitSha] = useState<string>()
  const [logFile, setLogFile] = useState<GitUiDiffRequest>()
  const [compareState, setCompareState] = useState<{ baseRef: string; targetRef: string; mode?: GitCompareMode } | null>(null)
  const [compareFile, setCompareFile] = useState<GitUiDiffRequest>()
  const [blameTarget, setBlameTarget] = useState<{ file: string; refSha?: string; refLabel?: string } | null>(null)
  const reviewVisible = reviewing && !compareState && !multiRepoOpen
  reviewingRef.current = active && reviewVisible
  const [selected, setSelected] = useState<WorkingFile>()
  const [reviewId, setReviewId] = useState('')
  const [reviewFile, setReviewFile] = useState(location.focusFile)
  const [deliveryDiffMode, setDeliveryDiffMode] = useState<DeliveryDiffMode>('task')
  return {
    mode, setMode, reviewing, reviewingRef, reviewVisible,
    pathFilter, setPathFilter, focusCommitSha, setFocusCommitSha, logFile, setLogFile,
    compareState, setCompareState, compareFile, setCompareFile, blameTarget, setBlameTarget,
    selected, setSelected, reviewId, setReviewId, reviewFile, setReviewFile, deliveryDiffMode, setDeliveryDiffMode
  }
}
