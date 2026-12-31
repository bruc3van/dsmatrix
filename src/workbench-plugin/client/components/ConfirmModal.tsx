import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'

let nextConfirmModalId = 0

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
  hideCancel?: boolean
  hideConfirm?: boolean
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}

interface EventTargetWindow {
  addEventListener?: (type: string, listener: (event: KeyboardEventLike) => void, capture?: boolean) => void
  removeEventListener?: (type: string, listener: (event: KeyboardEventLike) => void, capture?: boolean) => void
}

interface KeyboardEventLike {
  key?: string
  shiftKey?: boolean
  preventDefault?: () => void
  stopPropagation?: () => void
  stopImmediatePropagation?: () => void
}

interface FocusableElementLike {
  focus?: () => void
  isConnected?: boolean
  tagName?: string
  type?: string
  name?: string
  checked?: boolean
}

interface ModalContainerLike {
  focus?: () => void
  contains?: (other: Node | null) => boolean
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
  hideCancel = false,
  hideConfirm = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const idPrefixRef = useRef<string>('')
  if (idPrefixRef.current === null || idPrefixRef.current === '') {
    nextConfirmModalId += 1
    idPrefixRef.current = `dsh-wb-modal-${String(nextConfirmModalId)}`
  }
  const titleId = `${idPrefixRef.current}-title`
  const detailId = `${idPrefixRef.current}-detail`
  const modalRef = useRef<HTMLDivElement | null>(null)
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null)
  const confirmButtonRef = useRef<HTMLButtonElement | null>(null)
  const backdropPointerDownRef = useRef(false)
  const busyRef = useRef(busy)
  busyRef.current = busy
  const hideCancelRef = useRef(hideCancel)
  hideCancelRef.current = hideCancel

  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const previousFocus = document.activeElement as unknown as FocusableElementLike | null
    const cancelBtn: FocusableElementLike | null = cancelButtonRef.current
    const confirmBtn: FocusableElementLike | null = confirmButtonRef.current
    const container = modalRef.current as unknown as ModalContainerLike | null
    const primaryFocus = !hideCancelRef.current ? cancelBtn : confirmBtn
    if (!busyRef.current && primaryFocus !== null && typeof primaryFocus.focus === 'function') {
      primaryFocus.focus()
    } else if (container !== null && typeof container.focus === 'function') {
      container.focus()
    }
    return () => {
      if (previousFocus !== null && previousFocus.isConnected !== false && typeof previousFocus.focus === 'function') {
        previousFocus.focus()
      }
    }
  }, [open])

  useEffect(() => {
    if (!open || busy || typeof document === 'undefined') return
    const container = modalRef.current
    if (container === null) return
    const active = document.activeElement
    if (typeof container.contains === 'function' && active !== null && container.contains(active)) return
    const primaryFocus = !hideCancel ? cancelButtonRef.current : confirmButtonRef.current
    if (primaryFocus !== null && typeof primaryFocus.focus === 'function') {
      primaryFocus.focus()
    } else if (typeof container.focus === 'function') {
      container.focus()
    }
  }, [open, busy, hideCancel])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const target = window as unknown as EventTargetWindow
    if (typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function') return
    const handleKeyDown = (event: KeyboardEventLike): void => {
      if (event.key === 'Escape') {
        event.preventDefault?.()
        event.stopPropagation?.()
        event.stopImmediatePropagation?.()
        if (!busy) onCancel()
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
    target.addEventListener('keydown', handleKeyDown, true)
    return () => {
      target.removeEventListener?.('keydown', handleKeyDown, true)
    }
  }, [open, busy, onCancel])

  if (!open) return null

  const confirmClass = tone === 'danger' ? 'dsh_wb_btn is-dangerSolid' : 'dsh_wb_btn is-primary'

  const modalNode = (
    <div
      className="dsh_wb_modalBackdrop is-confirm"
      role="presentation"
      onPointerDown={(event) => {
        backdropPointerDownRef.current = event !== undefined && event.target === event.currentTarget
      }}
      onClick={(event) => {
        const shouldCancel = backdropPointerDownRef.current && event !== undefined && event.target === event.currentTarget && !busy
        backdropPointerDownRef.current = false
        if (shouldCancel) {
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
        aria-labelledby={titleId}
        aria-describedby={detail !== '' ? detailId : undefined}
        onClick={(event) => { event.stopPropagation() }}
      >
        <div className="dsh_wb_modalHeader">
          {eyebrow !== undefined && eyebrow !== '' && (
            <div className="dsh_wb_modalEyebrow">{eyebrow}</div>
          )}
          <h2 id={titleId} className="dsh_wb_modalTitle">
            {(tone === 'warning' || tone === 'danger') && (
              <svg
                className={`dsh_wb_modalTitleIcon is-${tone}`}
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                <path d="M12 9v4" />
                <path d="M12 17h.01" />
              </svg>
            )}
            <span>{title}</span>
          </h2>
        </div>
        <div className="dsh_wb_modalBody">
          {badge !== undefined && badge !== '' && (
            <div className="dsh_wb_modalBadge">{badge}</div>
          )}
          <p id={detailId} className="dsh_wb_modalDetail">{detail}</p>
          {children}
        </div>
        <div className="dsh_wb_modalActions">
          {!hideCancel && (
            <button
              ref={cancelButtonRef}
              type="button"
              className="dsh_wb_btn"
              data-modal-autofocus=""
              disabled={busy}
              onClick={onCancel}
            >
              {cancelLabel}
            </button>
          )}
          {!hideConfirm && (
            <button
              ref={confirmButtonRef}
              type="button"
              className={confirmClass}
              {...(hideCancel ? { 'data-modal-autofocus': '' } : {})}
              disabled={busy}
              onClick={onConfirm}
            >
              {confirmLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  )

  if (typeof document !== 'undefined' && document.body !== null && document.body !== undefined) {
    return <>{createPortal(modalNode, document.body)}</>
  }
  return modalNode
}
