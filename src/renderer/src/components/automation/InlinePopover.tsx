import { useLayoutEffect, useRef, useState } from 'react'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'

export interface PopoverOption {
  id: string
  label: string
  hint?: string
  active?: boolean
  onSelect: () => void
}

export interface PopoverSpec {
  id: string
  anchorEl: HTMLElement
  title: string
  options: PopoverOption[]
  customInput?: {
    placeholder: string
    initialValue: string
    type?: 'text' | 'number'
    min?: number
    applyLabel?: string
    onApply: (value: string) => void
  }
}

export function InlinePopover({
  spec,
  onClose
}: {
  spec: PopoverSpec | null
  onClose: () => void
}) {
  const layerRef = useInteractionLayer<HTMLDivElement>({
    open: Boolean(spec),
    onClose,
    kind: 'popover',
    name: 'automation-inline-popover',
    closeOnOutside: true,
    autoFocus: false
  })
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: 16, top: 64 })
  const [customValue, setCustomValue] = useState('')
  const lastSpecIdRef = useRef<string | null>(null)

  if (spec && lastSpecIdRef.current !== spec.id) {
    lastSpecIdRef.current = spec.id
    setCustomValue(spec.customInput?.initialValue ?? '')
  } else if (!spec && lastSpecIdRef.current !== null) {
    lastSpecIdRef.current = null
  }

  useLayoutEffect(() => {
    if (!spec) return
    const rect = spec.anchorEl.getBoundingClientRect()
    const el = layerRef.current
    const popW = el?.offsetWidth || 260
    const popH = el?.offsetHeight || 220
    const vw = window.innerWidth || 1200
    const vh = window.innerHeight || 800
    const left = Math.min(Math.max(12, vw - popW - 14), Math.max(12, rect.left))
    const fitsBelow = rect.bottom + 6 + popH <= vh - 12
    const top = fitsBelow
      ? Math.max(12, rect.bottom + 6)
      : Math.max(12, rect.top - popH - 6)
    setCoords({ left, top })
  }, [spec, layerRef])

  if (!spec) return null

  const applyCustom = () => {
    if (!spec.customInput) return
    const next = customValue.trim()
    if (!next) return
    spec.customInput.onApply(next)
    onClose()
  }

  return (
    <div
      ref={layerRef}
      className="ad-popover open"
      role="dialog"
      aria-label={spec.title}
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="ad-pop-title">{spec.title}</div>
      <div className="ad-pop-list">
        {spec.options.map((opt) => (
          <button
            key={opt.id}
            type="button"
            className={`ad-pop-opt ${opt.active ? 'active' : ''}`}
            onClick={() => {
              opt.onSelect()
              onClose()
            }}
          >
            <span>{opt.label}</span>
            {opt.hint && <span className="ad-pop-hint">{opt.hint}</span>}
          </button>
        ))}
      </div>
      {spec.customInput && (
        <div className="ad-pop-custom">
          <input
            type={spec.customInput.type ?? 'text'}
            min={spec.customInput.min}
            value={customValue}
            placeholder={spec.customInput.placeholder}
            onChange={(event) => setCustomValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                applyCustom()
              }
            }}
          />
          <button type="button" className="btn xs primary" onClick={applyCustom}>
            {spec.customInput.applyLabel ?? '应用'}
          </button>
        </div>
      )}
    </div>
  )
}
