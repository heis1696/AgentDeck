import { useLayoutEffect, useRef, type RefObject } from 'react'

/** maxHeight 在每次测量时求值：窗口高度等外部条件变了不必重挂 effect */
export interface TextareaAutosizeOptions {
  maxHeight: number | (() => number)
}

/**
 * textarea 高度随内容自适应。
 *
 * 只在"内容变了"时量一次是不够的：切视图回来会重挂载，草稿还在，但右抽屉 / 左树这些影响宽度的
 * 布局要等挂载之后才恢复——先按宽状态量了一次（文字只占一两行），随后变窄折成多行，高度却不再
 * 重算，看起来就是"切回来缩回默认大小"。所以挂载时量一次，并用 ResizeObserver 盯住宽度变化
 * （抽屉开合、分栏拖拽、窗口缩放）随时重量；高度自身的变化不触发，避免自激。
 * 无排版环境（jsdom）scrollHeight 恒为 0：此时不写内联高度，交回 CSS 的默认行数。
 */
export function useTextareaAutosize(ref: RefObject<HTMLTextAreaElement>, value: string, options: TextareaAutosizeOptions): void {
  const maxHeightRef = useRef(options.maxHeight)
  maxHeightRef.current = options.maxHeight
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => {
      const scrollTop = el.scrollTop
      el.style.height = 'auto'
      const content = el.scrollHeight
      const cap = maxHeightRef.current
      el.style.height = content > 0 ? `${Math.min(content, typeof cap === 'function' ? cap() : cap)}px` : ''
      el.scrollTop = scrollTop
    }
    measure()
    // 没有 ResizeObserver 的环境兜底：下一帧（挂载后才恢复的抽屉/分栏此时已定稿）再量一次
    const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(measure) : 0
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      let width = el.getBoundingClientRect().width
      observer = new ResizeObserver(() => {
        const next = el.getBoundingClientRect().width
        if (next === width) return
        width = next
        measure()
      })
      observer.observe(el)
    }
    return () => {
      if (frame) cancelAnimationFrame(frame)
      observer?.disconnect()
    }
  }, [ref, value])
}
