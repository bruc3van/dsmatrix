import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'

export interface TooltipProps {
  label: string
  side?: 'top' | 'bottom'
  className?: string
  wrapperRole?: string
  children: React.ReactNode
}

const VIEWPORT_MARGIN = 12
const GAP = 6

interface TooltipCoords {
  top: number
  left: number
  side: 'top' | 'bottom'
}

function canHover(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia('(hover: hover)').matches
}

function isFocusVisible(target: EventTarget | null): boolean {
  const el = target as { matches?: (selector: string) => boolean } | null
  if (el === null || typeof el.matches !== 'function') return false
  try {
    return el.matches(':focus-visible')
  } catch {
    return false
  }
}

export function Tooltip({ label, side = 'top', className, wrapperRole, children }: TooltipProps) {
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<TooltipCoords | null>(null)
  const triggerRef = useRef<HTMLSpanElement | null>(null)
  const tipRef = useRef<HTMLSpanElement | null>(null)

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current
    if (trigger === null || typeof window === 'undefined') return
    const rect = trigger.getBoundingClientRect()
    const tipRect = tipRef.current?.getBoundingClientRect()
    const tipW = tipRect?.width ?? 0
    const tipH = tipRect?.height ?? 26
    const vw = window.innerWidth
    const vh = window.innerHeight

    let nextSide = side
    let top = side === 'top' ? rect.top - tipH - GAP : rect.bottom + GAP
    if (side === 'top' && top < VIEWPORT_MARGIN && rect.bottom + GAP + tipH <= vh - VIEWPORT_MARGIN) {
      nextSide = 'bottom'
      top = rect.bottom + GAP
    } else if (side === 'bottom' && top + tipH > vh - VIEWPORT_MARGIN && rect.top - GAP - tipH >= VIEWPORT_MARGIN) {
      nextSide = 'top'
      top = rect.top - tipH - GAP
    }
    top = Math.max(VIEWPORT_MARGIN, Math.min(top, vh - tipH - VIEWPORT_MARGIN))

    const centeredLeft = rect.left + rect.width / 2 - tipW / 2
    const left = Math.max(VIEWPORT_MARGIN, Math.min(centeredLeft, vw - tipW - VIEWPORT_MARGIN))
    setCoords({ top, left, side: nextSide })
  }, [side])

  useEffect(() => {
    if (!open) {
      setCoords(null)
      return
    }
    updatePosition()
    const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(updatePosition) : 0
    const onDismiss = () => setOpen(false)
    const onKeyDown = (event: { key?: string }) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('scroll', onDismiss, true)
    window.addEventListener('resize', onDismiss)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      if (frame !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      window.removeEventListener('scroll', onDismiss, true)
      window.removeEventListener('resize', onDismiss)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open, updatePosition])

  const tipStyle: CSSProperties = coords === null
    ? { '--kb-tip-top': '-9999px', '--kb-tip-left': '-9999px' } as CSSProperties
    : { '--kb-tip-top': `${coords.top}px`, '--kb-tip-left': `${coords.left}px` } as CSSProperties

  return (
    <span
      ref={triggerRef}
      role={wrapperRole}
      className={className !== undefined && className !== '' ? `dsh_kb_tooltipAnchor ${className}` : 'dsh_kb_tooltipAnchor'}
      onMouseEnter={() => {
        if (label !== '' && canHover()) setOpen(true)
      }}
      onMouseLeave={() => setOpen(false)}
      onFocus={(event) => {
        if (label !== '' && isFocusVisible(event.target)) setOpen(true)
      }}
      onBlur={() => setOpen(false)}
      onPointerDown={() => setOpen(false)}
    >
      {children}
      {open && label !== '' && typeof document !== 'undefined' && createPortal(
        <span
          ref={tipRef}
          role="tooltip"
          className={`dsh_kb_tooltip ${coords === null ? 'is-measuring' : ''}`}
          data-side={coords?.side ?? side}
          style={tipStyle}
        >
          {label}
        </span>,
        document.body,
      )}
    </span>
  )
}
