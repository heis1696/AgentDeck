// 右侧 44px 轻量垂直检视轨：把 5 个检视抽屉入口从顶栏抽离到最右侧竖排，
// 图标 + 两字短标签上下排布，roving tabindex + 上下左右/Home/End 循环导航。
// 视觉基准：docs/plan/issue-header-redesign-v2-preview.html（.wb-inspector-rail / .wb-rail-tab）。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import { FileCode2, Info, SplitSquareHorizontal, StickyNote, Zap, type LucideIcon } from 'lucide-react'
import { isComposingKey } from '../../ui/interaction-center'
import type { DrawerTab } from './RightDrawer'

export interface InspectorRailProps {
  /** 当前打开的抽屉页签；null 表示抽屉收起 */
  drawerTab: DrawerTab | null
  showRelayTab: boolean
  diffTotal: number
  dockCount: number
  relayBadgeCount: number
  relayBadgeTone: 'err' | 'warn' | 'live' | null
  familyNotesCount: number
  /** Ctrl+1..6 或紧急条直达时递增：把焦点移到当前激活页签按钮 */
  focusTabSeq?: number
  filesTriggerRef: RefObject<HTMLButtonElement>
  splitTriggerRef: RefObject<HTMLButtonElement>
  relayTriggerRef: RefObject<HTMLButtonElement>
  propsTriggerRef: RefObject<HTMLButtonElement>
  notesTriggerRef: RefObject<HTMLButtonElement>
  /** 点击页签：开抽屉/同页签再点收起（宿主 toggle 语义） */
  onToggleDrawer: (tab: DrawerTab) => void
  /** 抽屉已开时在页签间切换（不 toggle） */
  onSwitchDrawer: (tab: DrawerTab) => void
}

interface RailTabDef {
  key: DrawerTab
  icon: LucideIcon
  shortLabel: string
  title: string
  ariaLabel: string
}

/** 页签固定顺序与 RightDrawer 的 drawerTabOrder 一致：files → split → relay → props → notes */
function buildRailTabDefs(showRelayTab: boolean, diffTotal: number, dockCount: number, relayBadgeCount: number, familyNotesCount: number): RailTabDef[] {
  const defs: RailTabDef[] = [
    {
      key: 'files', icon: FileCode2, shortLabel: '文件', title: '文件与改动 (Ctrl+1)',
      ariaLabel: diffTotal > 0 ? `文件与改动（${diffTotal}）` : '文件与改动'
    },
    {
      key: 'split', icon: SplitSquareHorizontal, shortLabel: '分屏', title: '分屏对照 (Ctrl+2)',
      ariaLabel: dockCount > 0 ? `分屏对照（${dockCount}）` : '分屏对照'
    }
  ]
  if (showRelayTab) {
    defs.push({
      key: 'relay', icon: Zap, shortLabel: '施工', title: '施工控制、资源、回执与审阅 (Ctrl+6)',
      ariaLabel: relayBadgeCount > 0 ? `施工（${relayBadgeCount} 项待处理）` : '施工'
    })
  }
  defs.push(
    { key: 'props', icon: Info, shortLabel: '属性', title: '属性与动态 (Ctrl+3)', ariaLabel: '属性与动态' },
    {
      key: 'notes', icon: StickyNote, shortLabel: '备注', title: '家族临时备注 (Ctrl+5)',
      ariaLabel: familyNotesCount > 0 ? `家族临时备注（${familyNotesCount}）` : '家族临时备注'
    }
  )
  return defs
}

export function InspectorRail({
  drawerTab,
  showRelayTab,
  diffTotal,
  dockCount,
  relayBadgeCount,
  relayBadgeTone,
  familyNotesCount,
  focusTabSeq = 0,
  filesTriggerRef,
  splitTriggerRef,
  relayTriggerRef,
  propsTriggerRef,
  notesTriggerRef,
  onToggleDrawer,
  onSwitchDrawer
}: InspectorRailProps) {
  const railTabDefs = useMemo(
    () => buildRailTabDefs(showRelayTab, diffTotal, dockCount, relayBadgeCount, familyNotesCount),
    [showRelayTab, diffTotal, dockCount, relayBadgeCount, familyNotesCount]
  )
  const triggerRefs = useMemo<Record<DrawerTab, RefObject<HTMLButtonElement>>>(
    () => ({ files: filesTriggerRef, split: splitTriggerRef, relay: relayTriggerRef, props: propsTriggerRef, notes: notesTriggerRef }),
    [filesTriggerRef, splitTriggerRef, relayTriggerRef, propsTriggerRef, notesTriggerRef]
  )
  const lastFocusSeqRef = useRef(0)
  // 关闭态独立的键盘停靠项（P2 #1）：抽屉关闭时方向键移动焦点同步推进 roving tabIndex
  const [idleRovingTab, setIdleRovingTab] = useState<DrawerTab>('files')
  const focusedTabRef = useRef<DrawerTab | null>(null)
  const prevShowRelayRef = useRef(showRelayTab)

  // Ctrl+1..6 / 紧急条直达：宿主已把 drawerTab 切到位并递增 seq，这里把焦点送到激活页签按钮
  useEffect(() => {
    if (focusTabSeq <= 0 || focusTabSeq === lastFocusSeqRef.current) return
    lastFocusSeqRef.current = focusTabSeq
    const target = drawerTab && railTabDefs.some((def) => def.key === drawerTab) ? drawerTab : 'files'
    setIdleRovingTab(target)
    triggerRefs[target].current?.focus()
  }, [focusTabSeq, drawerTab, railTabDefs, triggerRefs])

  // 施工页签条件消失时，若焦点原本落在被卸载的「施工」按钮上，立刻转移到相邻可用页签（P1 #5）
  useLayoutEffect(() => {
    const wasShown = prevShowRelayRef.current
    prevShowRelayRef.current = showRelayTab
    if (wasShown && !showRelayTab && focusedTabRef.current === 'relay') {
      const fallback: DrawerTab = propsTriggerRef.current ? 'props' : 'split'
      focusedTabRef.current = fallback
      setIdleRovingTab(fallback)
      triggerRefs[fallback].current?.focus()
    }
  }, [showRelayTab, propsTriggerRef, triggerRefs])

  // roving tabindex：抽屉打开时激活项入 Tab 序；收起时使用关闭态停靠项（失效则回退 files）
  const fallbackIdleTab: DrawerTab = railTabDefs.some((def) => def.key === idleRovingTab) ? idleRovingTab : 'files'
  const rovingTab: DrawerTab = drawerTab && railTabDefs.some((def) => def.key === drawerTab) ? drawerTab : fallbackIdleTab

  const onRailKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (isComposingKey(event.nativeEvent)) return
    const key = event.currentTarget.dataset.drawerTrigger as DrawerTab | undefined
    if (!key) return
    const currentIndex = railTabDefs.findIndex((def) => def.key === key)
    if (currentIndex < 0) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % railTabDefs.length
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + railTabDefs.length) % railTabDefs.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = railTabDefs.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const nextTab = railTabDefs[nextIndex].key
    setIdleRovingTab(nextTab)
    triggerRefs[nextTab].current?.focus()
    if (drawerTab !== null && nextTab !== key) onSwitchDrawer(nextTab)
  }

  return (
    <aside className="wb-inspector-rail" aria-label="右侧检视轨">
      <div className="wb-drawer-triggers" role="tablist" aria-orientation="vertical" aria-label="右侧检视页签">
        {railTabDefs.map((def) => {
          const active = drawerTab === def.key
          const Icon = def.icon
          const badge = def.key === 'relay'
            ? (relayBadgeCount > 0 ? (
              <span className={`wb-pill-badge wb-rail-badge${relayBadgeTone === 'err' ? ' is-err' : relayBadgeTone === 'warn' ? ' is-warn' : ''}`}>
                {relayBadgeCount}
              </span>
            ) : relayBadgeTone ? (
              <span className={`wb-pill-dot wb-rail-dot is-${relayBadgeTone}`} aria-hidden="true" />
            ) : null)
            : def.key === 'files' && diffTotal > 0
              ? <span className="wb-pill-badge wb-rail-badge">{diffTotal}</span>
              : def.key === 'split' && dockCount > 0
                ? <span className="wb-pill-badge wb-rail-badge">{dockCount}</span>
                : def.key === 'notes' && familyNotesCount > 0
                  ? <span className="wb-pill-badge wb-rail-badge">{familyNotesCount}</span>
                  : null
          return (
            <button
              key={def.key}
              ref={triggerRefs[def.key]}
              id={`wb-drawer-tab-${def.key}`}
              type="button"
              role="tab"
              tabIndex={def.key === rovingTab ? 0 : -1}
              data-drawer-trigger={def.key}
              aria-selected={active}
              aria-expanded={active}
              aria-controls={active ? 'wb-drawer-tabpanel' : undefined}
              aria-label={def.ariaLabel}
              className={`wb-drawer-pill wb-rail-tab${active ? ' is-active' : ''}`}
              title={def.title}
              onFocus={() => { focusedTabRef.current = def.key }}
              onBlur={(event) => {
                const next = event.relatedTarget as Node | null
                if (!next || !event.currentTarget.parentElement?.contains(next)) {
                  if (focusedTabRef.current === def.key) focusedTabRef.current = null
                }
              }}
              onClick={() => {
                setIdleRovingTab(def.key)
                onToggleDrawer(def.key)
              }}
              onKeyDown={onRailKeyDown}
            >
              <span className="wb-rail-tab-icon" aria-hidden="true"><Icon size={15} /></span>
              <span className="wb-rail-tab-label">{def.shortLabel}</span>
              {badge}
            </button>
          )
        })}
      </div>
    </aside>
  )
}
