import { useLayoutEffect, useRef, type RefObject } from 'react'

/** maxHeight 在每次应用上限时求值：窗口高度等外部条件变了不必重挂 effect */
export interface TextareaAutosizeOptions {
  maxHeight: number | (() => number)
}

/** Chromium 123+ 支持 field-sizing: content：高度交给排版引擎，按键路径零 JS 布局读写 */
function supportsFieldSizing(): boolean {
  if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return false
  try {
    return CSS.supports('field-sizing', 'content')
  } catch {
    return false
  }
}

/**
 * textarea 高度随内容自适应。
 *
 * 两条路径：
 * - 支持 field-sizing: content 且行高可确定时交给 CSS 自适应。JS 只维护上下限：
 *   min-height 用 `calc(Nlh + padding/border)` 表达（border-box 计入 padding+border），行高部分由
 *   浏览器按当前字号实时解析，运行中改字号不落旧值；并与样式表已有的 min-height 取 max（用 CSS
 *   max() 表达，保留样式表口径）。max-height 取 maxHeight 选项与样式表上限的较小者（超限内部滚
 *   动）——样式表上限（如 min(240px, 34vh)）随窗口变化，所以每次都临时摘掉内联值重读样式表，再
 *   写回较小者。窗口 resize 时上下限都重算（34vh、媒体查询的 min-height 变体随之更新）；字号变化
 *   不经 resize，但 calc/lh 与 max() 都由浏览器实时求值，天然跟手。宽度变化（抽屉开合、分栏拖拽）
 *   由排版引擎自行折行，程序写入草稿也是原生的。按键路径零布局读写。
 * - 不支持（或行高不可确定，如无排版环境 line-height 恒为 normal）时走量高回退：只在内容变化或
 *   宽度变化时量一次。只在"内容变了"时量一次是不够的：切视图回来会重挂载，草稿还在，但右抽屉 /
 *   左树这些影响宽度的布局要等挂载之后才恢复——先按宽状态量了一次（文字只占一两行），随后变窄
 *   折成多行，高度却不再重算，看起来就是"切回来缩回默认大小"。所以挂载时量一次，并用挂载时创建
 *   一次的 ResizeObserver 盯住宽度变化随时重量；高度自身的变化不触发（宽度没变就跳过），避免自
 *   激。样式表的 max-height 照常钳制内联高度，超限内部滚动不受影响。
 * 无排版环境（jsdom）scrollHeight 恒为 0：此时不写内联高度，交回 CSS 的默认行数。
 */
export function useTextareaAutosize(ref: RefObject<HTMLTextAreaElement>, value: string, options: TextareaAutosizeOptions): void {
  const maxHeightRef = useRef(options.maxHeight)
  maxHeightRef.current = options.maxHeight
  // 回退路径的量高函数：挂载 effect 装好，内容变化的 effect 只调用它（每次按键最多测量一次）
  const measureRef = useRef<(() => void) | null>(null)
  const mountedRef = useRef(false)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return

    /** field-sizing 接管；返回 null 表示接管不了（不支持 / 行高不可确定），调用方落到量高回退 */
    const tryFieldSizing = (): (() => void) | null => {
      if (!supportsFieldSizing()) return null
      const cs = getComputedStyle(el)
      const lineHeight = parseFloat(cs.lineHeight)
      if (!Number.isFinite(lineHeight) || lineHeight <= 0) return null
      const rows = Math.max(1, el.rows || 2)
      // 默认行数下限与 box-sizing 对齐：border-box 计入 padding+border，content-box 只算行高
      const borderBox = cs.boxSizing === 'border-box'
      const extra = borderBox
        ? Math.round((parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0)
          + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0))
        : 0
      const rowsMin = extra > 0 ? `calc(${rows}lh + ${extra}px)` : `calc(${rows}lh)`
      const applyMinHeight = () => {
        // 样式表 min-height（如 .issue-home .workspace-prompt 的 150px/128px 媒体变体）：摘掉内联值重读，
        // 用 CSS max() 叠进下限，浏览器实时取大者
        const prev = el.style.minHeight
        el.style.minHeight = ''
        const sheetMin = parseFloat(getComputedStyle(el).minHeight)
        el.style.minHeight = prev
        el.style.minHeight = Number.isFinite(sheetMin) && sheetMin > 0 ? `max(${sheetMin}px, ${rowsMin})` : rowsMin
      }
      const applyCap = () => {
        // 上限 = min(maxHeight 选项, 样式表上限)。样式表上限可能是视口相关（min(240px, 34vh)），
        // 每次摘掉内联值重读，矮窗口里不会长回选项值
        const cap = maxHeightRef.current
        const optionCap = typeof cap === 'function' ? cap() : cap
        const prev = el.style.maxHeight
        el.style.maxHeight = ''
        const sheetCap = parseFloat(getComputedStyle(el).maxHeight)
        el.style.maxHeight = prev
        el.style.maxHeight = `${Number.isFinite(sheetCap) && sheetCap > 0 ? Math.min(optionCap, sheetCap) : optionCap}px`
      }
      const applyLimits = () => {
        applyMinHeight()
        applyCap()
      }
      el.style.setProperty('field-sizing', 'content')
      applyLimits()
      window.addEventListener('resize', applyLimits)
      return () => {
        window.removeEventListener('resize', applyLimits)
        el.style.removeProperty('field-sizing')
        el.style.minHeight = ''
        el.style.maxHeight = ''
      }
    }

    const fieldSizingCleanup = tryFieldSizing()
    if (fieldSizingCleanup) return fieldSizingCleanup

    const measure = () => {
      const scrollTop = el.scrollTop
      el.style.height = 'auto'
      const content = el.scrollHeight
      const cap = maxHeightRef.current
      el.style.height = content > 0 ? `${Math.min(content, typeof cap === 'function' ? cap() : cap)}px` : ''
      el.scrollTop = scrollTop
    }
    measureRef.current = measure
    measure()
    // 没有 ResizeObserver 的环境兜底：下一帧（挂载后才恢复的抽屉/分栏此时已定稿）再量一次
    const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(measure) : 0
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      // 宽度从首个 RO 回调取（RO 初次回调必发）：不在创建时读 getBoundingClientRect 强制布局
      let width: number | null = null
      observer = new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1]
        const next = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
        if (width === null) {
          width = next
          return
        }
        if (next === width) return
        width = next
        measure()
      })
      observer.observe(el)
    }
    return () => {
      if (frame) cancelAnimationFrame(frame)
      observer?.disconnect()
      measureRef.current = null
    }
  }, [ref])

  useLayoutEffect(() => {
    // 挂载 effect 已量过一次，这里只管「内容变了」（按键、程序写入草稿）
    if (!mountedRef.current) {
      mountedRef.current = true
      return
    }
    measureRef.current?.()
  }, [ref, value])
}
