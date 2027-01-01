import { useEffect } from 'react'
import { rootTabsOf, ui } from '../ui/interaction-center'
import { useInteractionSelector } from './useInteraction'

const storageKey = 'agentdeck:pinned-issue-tabs'

/** 目录完整后再读取，避免启动时的空快照清掉已保存的页签。 */
export function usePinnedTabs(ready: boolean) {
  const pinnedTabs = useInteractionSelector(state => state.pinnedTabs)
  useEffect(() => {
    if (!ready) return
    const tasks = ui.tasks()
    const groups = new Map(tasks.map(task => [task.id, task.tabGroupKey]))
    const open = new Map<string, string>()
    for (const id of ui.getState().tabs) {
      const group = groups.get(id)
      if (group) open.set(group, id)
    }
    let saved: unknown
    try {
      saved = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    } catch { saved = [] }
    const ids = new Set(ui.getState().pinnedTabs)
    if (Array.isArray(saved)) {
      for (const id of rootTabsOf(tasks, saved.filter(id => groups.has(id)))) {
        const group = groups.get(id)
        if (group && !open.has(group)) open.set(group, id)
        ids.add((group && open.get(group)) || id)
      }
    }
    ui.restorePinnedTabs([...ids])
    let previous: readonly string[] | undefined
    const persist = () => {
      const pins = ui.getState().pinnedTabs
      if (pins === previous) return
      previous = pins
      try {
        if (pins.length) localStorage.setItem(storageKey, JSON.stringify(pins))
        else localStorage.removeItem(storageKey)
      } catch { /* 存储不可用时仍支持会话内置顶 */ }
    }
    persist()
    return ui.subscribe(persist)
  }, [ready])
  return { pinnedTabs, onTogglePin: ui.toggleTabPin, onMove: ui.moveTab }
}
