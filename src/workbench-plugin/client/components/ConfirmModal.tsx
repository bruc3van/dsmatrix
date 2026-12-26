import { useEffect, useRef } from 'react'

export interface ConfirmModalProps {
  open: boolean
  eyebrow?: string
  title: string
  badge?: string
  detail: string
  children?: React.ReactNode
  tone?: 'default' | 'warning' | 'danger'
  confirmLabel: string
  cancelLabel: string
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}

interface EventTargetWindow {
  addEventListener?: (type: string, listener: (event: KeyboardEventLike) => void) => void
  removeEventListener?: (type: string, listener: (event: KeyboardEventLike) => void) => void
}

interface KeyboardEventLike {
  key?: string
  shiftKey?: boolean
  preventDefault?: () => void
}

interface FocusableElementLike {
  focus?: () => void
  tagName?: string
  type?: string
  name?: string
  checked?: boolean
}

interface ModalContainerLike {
  focus?: () => void
  querySelectorAll?: (selector: string) => ArrayLike<FocusableElementLike>
}

const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function isNamedRadio(el: FocusableElementLike): boolean {
  return el.tagName?.toUpperCase() === 'INPUT'
    && el.type?.toLowerCase() === 'radio'
    && typeof el.name === 'string'
    && el.name !== ''
}

export function filterTabbableElements(elements: readonly FocusableElementLike[]): FocusableElementLike[] {
  const checkedByGroup = new Map<string, FocusableElementLike>()
  const firstByGroup = new Map<string, FocusableElementLike>()
  for (const el of elements) {
    if (!isNamedRadio(el)) continue
    const group = el.name as string
    if (!firstByGroup.has(group)) firstByGroup.set(group, el)
    if (el.checked === true) checkedByGroup.set(group, el)
  }
  return elements.filter((el) => {
    if (!isNamedRadio(el)) return true
    const group = el.name as string
    const target = checkedByGroup.get(group) ?? firstByGroup.get(group)
    return el === target
  })
}

export function ConfirmModal({
  open,
  eyebrow,
  title,
  badge,
  detail,
  children,
  tone = 'default',
  confirmLabel,
  cancelLabel,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null)
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null)
  const busyRef = useRef(busy)
  busyRef.current = busy

  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const previousFocus = document.activeElement as unknown as FocusableElementLike | null
    const cancelBtn = cancelButtonRef.current as unknown as FocusableElementLike | null
    const container = modalRef.current as unknown as ModalContainerLike | null
    if (!busyRef.current && cancelBtn !== null && typeof cancelBtn.focus === 'function') {
      cancelBtn.focus()
    } else if (container !== null && typeof container.focus === 'function') {
      container.focus()
    }
    return () => {
      if (previousFocus !== null && typeof previousFocus.focus === 'function') {
        previousFocus.focus()
      }
    }
  }, [open])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const target = window as unknown as EventTargetWindow
    if (typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function') return
    const handleKeyDown = (event: KeyboardEventLike): void => {
      if (event.key === 'Escape' && !busy) {
        onCancel()
        return
      }
      if (event.key !== 'Tab' || typeof document === 'undefined') return
      const container = modalRef.current as unknown as ModalContainerLike | null
      if (container === null || typeof container.querySelectorAll !== 'function') return
      const focusables = filterTabbableElements(Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)))
      if (focusables.length === 0) {
        event.preventDefault?.()
        container.focus?.()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement as unknown as FocusableElementLike | null
      if (event.shiftKey === true) {
        if (active === first || !focusables.includes(active as FocusableElementLike)) {
          event.preventDefault?.()
          last?.focus?.()
        }
        return
      }
      if (active === last || !focusables.includes(active as FocusableElementLike)) {
        event.preventDefault?.()
        first?.focus?.()
      }
    }
    target.addEventListener('keydown', handleKeyDown)
    return () => {
      target.removeEventListener?.('keydown', handleKeyDown)
    }
  }, [open, busy, onCancel])

  if (!open) return null

  const confirmClass = tone === 'danger' ? 'dsh_wb_btn is-dangerSolid' : 'dsh_wb_btn is-primary'

  return (
    <div
      className="dsh_wb_modalBackdrop"
      role="presentation"
      onClick={() => {
        if (!busy) {
          onCancel()
        }
      }}
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        className={`dsh_wb_modalCard ${tone !== 'default' ? `is-${tone}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="dsh-wb-modal-title"
        onClick={(event) => { event.stopPropagation() }}
      >
        <div className="dsh_wb_modalHeader">
          {eyebrow !== undefined && eyebrow !== '' && (
            <div className="dsh_wb_modalEyebrow">{eyebrow}</div>
          )}
          <h2 id="dsh-wb-modal-title" className="dsh_wb_modalTitle">{title}</h2>
        </div>
        <div className="dsh_wb_modalBody">
          {badge !== undefined && badge !== '' && (
            <div className="dsh_wb_modalBadge">{badge}</div>
          )}
          <p className="dsh_wb_modalDetail">{detail}</p>
          {children}
        </div>
        <div className="dsh_wb_modalActions">
          <button
            ref={cancelButtonRef}
            type="button"
            className="dsh_wb_btn"
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className={confirmClass}
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
