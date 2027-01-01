// Git 工作台的挂载时机：首次点开立即挂载；此外随 App 首帧一起在后台挂载
// （开屏动画期间），让仓库列表与当前仓库状态与任务目录并行预热，点开即可用。
import { useEffect, useState } from 'react'

export function useGitWorkbenchMounted(visiting: boolean): boolean {
  const [mounted, setMounted] = useState(false)
  useEffect(() => {
    // 首帧提交后再挂，不占用首屏渲染；点开时由 visiting 直接放行，不等这个 effect
    if (!visiting) setMounted(true)
  }, [visiting])
  return mounted || visiting
}
