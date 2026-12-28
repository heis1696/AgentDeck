// 贮藏差异预览：内容与请求代次，任何切换视图的操作都让在途预览作废。
import { useRef, useState } from 'react'
import type { GitUiDiffData } from '../../../../../shared/git-ui'

export function useStashPreview() {
  const [stashDiff, setStashDiff] = useState<GitUiDiffData>()
  const stashPreviewSeq = useRef(0)
  function invalidateStash() {
    setStashDiff(undefined)
    return ++stashPreviewSeq.current
  }
  return { stashDiff, setStashDiff, stashPreviewSeq, invalidateStash }
}
