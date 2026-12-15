import { useEffect, useRef, useState, type HTMLAttributes, type MouseEvent } from 'react'

type SplitKey = 'sidebar' | 'upper' | 'commit' | 'log' | 'output' | 'staged'

const splits = {
  sidebar: { initial: 248, min: 180, max: 420, axis: 'x', invert: false, label: '调整侧栏宽度' },
  upper: { initial: 48, min: 20, max: 80, axis: 'y', invert: false, label: '调整主区和 Diff 高度' },
  staged: { initial: 55, min: 20, max: 80, axis: 'y', invert: false, label: '调整未暂存与已暂存高度' },
  commit: { initial: 340, min: 260, max: 480, axis: 'x', invert: true, label: '调整提交区宽度' },
  log: { initial: 340, min: 240, max: 520, axis: 'x', invert: true, label: '调整提交详情宽度' },
  output: { initial: 160, min: 80, max: 600, axis: 'y', invert: true, label: '调整 Output 高度' }
} as const

function isPercentSplit(key: SplitKey): boolean {
  return key === 'upper' || key === 'staged'
}

function clampSize(key: SplitKey, value: number): number {
  const { min, max } = splits[key]
  const clamped = Math.min(max, Math.max(min, value))
  return isPercentSplit(key) ? Math.round(clamped * 10) / 10 : Math.round(clamped)
}

function readSize(key: SplitKey): number {
  try {
    const saved = window.localStorage.getItem(`agentdeck:git-workbench:split:${key}`)
    if (saved !== null && saved.trim() !== '') {
      const value = Number(saved)
      if (Number.isFinite(value)) return clampSize(key, value)
    }
  } catch {}
  return splits[key].initial
}

function saveSize(key: SplitKey, value: number): void {
  try { window.localStorage.setItem(`agentdeck:git-workbench:split:${key}`, String(value)) } catch {}
}

export function useSplitSize(key: SplitKey): { size: number; splitter: HTMLAttributes<HTMLDivElement> } {
  const [stored, setStored] = useState(() => ({ key, size: readSize(key) }))
  const [dragging, setDragging] = useState(false)
  const cleanupRef = useRef<(() => void) | null>(null)
  const size = stored.key === key ? stored.size : readSize(key)
  const config = splits[key]

  useEffect(() => {
    setDragging(false)
    return () => { cleanupRef.current?.(); cleanupRef.current = null }
  }, [key])

  const update = (value: number) => {
    const next = clampSize(key, value)
    setStored({ key, size: next })
    saveSize(key, next)
  }

  const onMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    cleanupRef.current?.()
    const start = config.axis === 'x' ? event.clientX : event.clientY
    const parent = event.currentTarget.parentElement
    const parentHeight = parent?.getBoundingClientRect().height || parent?.clientHeight || window.innerHeight
    const onMove = (move: globalThis.MouseEvent) => {
      const position = config.axis === 'x' ? move.clientX : move.clientY
      const delta = (position - start) * (config.invert ? -1 : 1)
      if (isPercentSplit(key) && parentHeight <= 0) return
      update(size + (isPercentSplit(key) ? delta * 100 / parentHeight : delta))
    }
    const stop = () => {
      cleanupRef.current?.()
      cleanupRef.current = null
      setDragging(false)
    }
    cleanupRef.current = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', stop)
      window.removeEventListener('blur', stop)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', stop)
    window.addEventListener('blur', stop)
    setDragging(true)
  }

  return {
    size,
    splitter: {
      className: `gw-splitter-${config.axis === 'x' ? 'v' : 'h'}${dragging ? ' dragging' : ''}`,
      role: 'separator',
      tabIndex: 0,
      title: `${config.label}（双击复位）`,
      'aria-label': config.label,
      'aria-orientation': config.axis === 'x' ? 'vertical' : 'horizontal',
      'aria-valuemin': config.min,
      'aria-valuemax': config.max,
      'aria-valuenow': size,
      onMouseDown,
      onDoubleClick: () => {
        cleanupRef.current?.()
        cleanupRef.current = null
        setDragging(false)
        update(config.initial)
      },
      onKeyDown: (event) => {
        const previous = config.axis === 'x' ? 'ArrowLeft' : 'ArrowUp'
        const next = config.axis === 'x' ? 'ArrowRight' : 'ArrowDown'
        if (event.key !== previous && event.key !== next) return
        event.preventDefault()
        const direction = (event.key === next ? 1 : -1) * (config.invert ? -1 : 1)
        update(size + direction * (isPercentSplit(key) ? 2 : 10))
      }
    }
  }
}
