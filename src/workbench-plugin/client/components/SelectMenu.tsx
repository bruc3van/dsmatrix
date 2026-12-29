import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon, ChevronDownIcon } from '../icons.tsx'

export interface SelectMenuOption {
  readonly value: string
  readonly label: string
  readonly disabled?: boolean
}

export interface SelectMenuProps {
  id?: string
  value: string
  options: readonly SelectMenuOption[]
  onChange: (value: string) => void
  disabled?: boolean
  compact?: boolean
  align?: 'start' | 'end'
  ariaLabel?: string
  ariaLabelledBy?: string
  placeholder?: string
}

const VIEWPORT_MARGIN = 12
const GAP = 4
const SURFACE_PAD = 8
const MAX_LIST_HEIGHT = 306
const MIN_MENU_WIDTH = 160
const MAX_MENU_WIDTH = 360

let selectSerial = 0

interface MenuCoords {
  top: number
  left: number
  minWidth: number
  maxHeight: number
}

function findNextEnabledIndex(options: readonly SelectMenuOption[], start: number, step: 1 | -1): number {
  const len = options.length
  if (len === 0) return -1
  for (let i = 0; i < len; i += 1) {
    const idx = (start + step * (i + 1) + len) % len
    if (options[idx]?.disabled !== true) return idx
  }
  return -1
}

function findBoundaryEnabledIndex(options: readonly SelectMenuOption[], fromEnd: boolean): number {
  if (fromEnd) {
    for (let i = options.length - 1; i >= 0; i -= 1) {
      if (options[i]?.disabled !== true) return i
    }
    return -1
  }
  for (let i = 0; i < options.length; i += 1) {
    if (options[i]?.disabled !== true) return i
  }
  return -1
}

function readTopOverlayClearance(): number {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return VIEWPORT_MARGIN
  }
  const raw = window.getComputedStyle(document.documentElement).getPropertyValue('--dsh-frame-overlay-top').trim()
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > VIEWPORT_MARGIN ? parsed : VIEWPORT_MARGIN
}

export function SelectMenu({
  id,
  value,
  options,
  onChange,
  disabled = false,
  compact = false,
  align = 'start',
  ariaLabel,
  ariaLabelledBy,
  placeholder = '',
}: SelectMenuProps) {
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<MenuCoords | null>(null)
  const [activeIndex, setActiveIndex] = useState(-1)
  const activeIndexRef = useRef(-1)
  const scrollSourceRef = useRef<'open' | 'keyboard' | 'pointer'>('open')
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const idRef = useRef<string | null>(null)
  if (idRef.current === null) {
    idRef.current = `dsh-wb-sel-${String(++selectSerial)}`
  }
  const listboxId = id !== undefined && id !== '' ? `${id}-listbox` : `${idRef.current}-listbox`

  const updateActiveIndex = useCallback((next: number) => {
    activeIndexRef.current = next
    setActiveIndex(next)
  }, [])

  const selectedIndex = options.findIndex((opt) => opt.value === value)
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined
  const displayLabel = selectedOption?.label ?? options[0]?.label ?? placeholder

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current
    if (trigger === null || typeof window === 'undefined') return
    const rect = trigger.getBoundingClientRect()
    const menuRect = menuRef.current?.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const topMargin = readTopOverlayClearance()
    const maxAllowedW = Math.max(MIN_MENU_WIDTH, Math.min(MAX_MENU_WIDTH, vw - VIEWPORT_MARGIN * 2))
    const minWidth = Math.min(Math.max(rect.width, MIN_MENU_WIDTH), maxAllowedW)
    const menuW = Math.min(Math.max(menuRect?.width ?? minWidth, minWidth), maxAllowedW)
    const menuH = menuRect?.height ?? Math.min(MAX_LIST_HEIGHT + SURFACE_PAD, options.length * 34 + SURFACE_PAD)

    const availBelow = Math.max(0, vh - VIEWPORT_MARGIN - (rect.bottom + GAP))
    const availAbove = Math.max(0, rect.top - GAP - topMargin)
    const openBelow = availBelow >= menuH || availBelow >= availAbove
    const maxHeight = Math.max(88, Math.min(MAX_LIST_HEIGHT, (openBelow ? availBelow : availAbove) - SURFACE_PAD))
    const renderedH = Math.min(menuH, maxHeight + SURFACE_PAD)
    const rawTop = openBelow
      ? rect.bottom + GAP
      : rect.top - GAP - renderedH
    const top = Math.max(topMargin, Math.min(rawTop, vh - VIEWPORT_MARGIN - renderedH))

    const rawLeft = align === 'end' ? rect.right - menuW : rect.left
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rawLeft, vw - VIEWPORT_MARGIN - menuW))
    setCoords({ top, left, minWidth, maxHeight })
  }, [align, options.length])

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setOpen(false)
    setCoords(null)
    updateActiveIndex(-1)
    if (restoreFocus) {
      triggerRef.current?.focus()
    }
  }, [updateActiveIndex])

  const openMenu = useCallback((initialIndex?: number) => {
    if (disabled || options.length === 0) return
    let nextIdx = initialIndex ?? selectedIndex
    if (nextIdx < 0 || nextIdx >= options.length || options[nextIdx]?.disabled === true) {
      nextIdx = findBoundaryEnabledIndex(options, false)
    }
    scrollSourceRef.current = 'open'
    updateActiveIndex(nextIdx)
    setOpen(true)
  }, [disabled, options, selectedIndex, updateActiveIndex])

  const commitIndex = useCallback((index: number) => {
    const chosen = options[index]
    if (chosen === undefined || chosen.disabled === true) return
    closeMenu(true)
    if (chosen.value !== value) {
      onChange(chosen.value)
    }
  }, [closeMenu, onChange, options, value])

  useEffect(() => {
    if (disabled && open) {
      closeMenu(false)
    }
  }, [closeMenu, disabled, open])

  useEffect(() => {
    if (!open) return
    if (options.length === 0) {
      closeMenu(false)
      return
    }
    const cur = activeIndexRef.current ?? -1
    if (cur >= 0 && cur < options.length && options[cur]?.disabled !== true) return
    let fallback = selectedIndex
    if (fallback < 0 || fallback >= options.length || options[fallback]?.disabled === true) {
      fallback = findBoundaryEnabledIndex(options, false)
    }
    scrollSourceRef.current = 'open'
    updateActiveIndex(fallback)
  }, [closeMenu, open, options, selectedIndex, updateActiveIndex])

  useEffect(() => {
    if (!open) return undefined
    updatePosition()
    const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(updatePosition) : 0
    const onPointerDown = (event: Event) => {
      const target = event.target instanceof Node ? event.target : null
      if (target !== null && (menuRef.current?.contains(target) === true || triggerRef.current?.contains(target) === true)) {
        return
      }
      closeMenu(false)
    }
    const onScroll = (event: Event) => {
      const target = event.target instanceof Node ? event.target : null
      if (target !== null && menuRef.current?.contains(target) === true) return
      closeMenu(false)
    }
    const onResize = () => {
      updatePosition()
    }
    // Capture-phase keydown keeps Escape scoped to this dropdown so parent modals stay open.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        closeMenu(true)
        return
      }
      if (event.key === 'Tab') {
        closeMenu(false)
        return
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        const prev = activeIndexRef.current ?? -1
        scrollSourceRef.current = 'keyboard'
        updateActiveIndex(findNextEnabledIndex(options, prev < 0 ? -1 : prev, 1))
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        const prev = activeIndexRef.current ?? -1
        scrollSourceRef.current = 'keyboard'
        updateActiveIndex(findNextEnabledIndex(options, prev < 0 ? 0 : prev, -1))
        return
      }
      if (event.key === 'Home') {
        event.preventDefault()
        scrollSourceRef.current = 'keyboard'
        updateActiveIndex(findBoundaryEnabledIndex(options, false))
        return
      }
      if (event.key === 'End') {
        event.preventDefault()
        scrollSourceRef.current = 'keyboard'
        updateActiveIndex(findBoundaryEnabledIndex(options, true))
        return
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        event.stopImmediatePropagation()
        const cur = activeIndexRef.current ?? -1
        if (cur >= 0) commitIndex(cur)
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      if (frame !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [closeMenu, commitIndex, open, options, updateActiveIndex, updatePosition])

  useEffect(() => {
    if (!open || activeIndex < 0 || scrollSourceRef.current === 'pointer') return
    const viewport = viewportRef.current
    if (viewport === null || typeof viewport.querySelectorAll !== 'function') return
    const items = viewport.querySelectorAll('[role="option"]')
    const activeEl = items[activeIndex]
    if (activeEl !== undefined && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [activeIndex, open])

  const triggerClass = compact ? 'dsh_wb_selectTrigger is-compact' : 'dsh_wb_selectTrigger'
  const activeOptionId = open && activeIndex >= 0 ? `${listboxId}-opt-${String(activeIndex)}` : undefined
  const surfaceStyle: Record<string, string> = coords === null
    ? { '--wb-sel-top': '-9999px', '--wb-sel-left': '-9999px', '--wb-sel-min-w': `${MIN_MENU_WIDTH}px`, '--wb-sel-max-h': `${MAX_LIST_HEIGHT}px` }
    : {
        '--wb-sel-top': `${Math.round(coords.top)}px`,
        '--wb-sel-left': `${Math.round(coords.left)}px`,
        '--wb-sel-min-w': `${Math.round(coords.minWidth)}px`,
        '--wb-sel-max-h': `${Math.round(coords.maxHeight)}px`,
      }

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeOptionId}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        disabled={disabled}
        className={triggerClass}
        onClick={() => {
          if (open) closeMenu(false)
          else openMenu()
        }}
        onKeyDown={(event) => {
          if (open) return
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            openMenu()
          }
        }}
      >
        <span className="dsh_wb_selectValue">{displayLabel}</span>
        <ChevronDownIcon size={14} className="dsh_wb_selectChevron" />
      </button>
      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          className={`dsh_wb_selectSurface ${coords === null ? 'is-measuring' : ''}`}
          style={surfaceStyle}
          onClick={(event) => { event.stopPropagation() }}
        >
          <div ref={viewportRef} className="dsh_wb_selectViewport">
            {options.map((opt, index) => {
              const isSelected = opt.value === value
              const isActive = index === activeIndex
              const optClass = [
                'dsh_wb_selectOption',
                isSelected ? 'is-selected' : '',
                isActive ? 'is-active' : '',
              ].filter(Boolean).join(' ')
              return (
                <button
                  key={opt.value}
                  id={`${listboxId}-opt-${String(index)}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected ? 'true' : 'false'}
                  disabled={opt.disabled === true}
                  className={optClass}
                  onMouseEnter={() => {
                    if (opt.disabled !== true) {
                      scrollSourceRef.current = 'pointer'
                      updateActiveIndex(index)
                    }
                  }}
                  onClick={() => { commitIndex(index) }}
                >
                  <span className="dsh_wb_selectOptionLabel">{opt.label}</span>
                  {isSelected && <CheckIcon size={14} className="dsh_wb_selectCheck" />}
                </button>
              )
            })}
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}
