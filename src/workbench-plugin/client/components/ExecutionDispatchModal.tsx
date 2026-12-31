import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { CloseIcon } from '../icons.tsx'
import type { ComputerNodeItem, CrossDeviceSessionItem, TranslateFn } from '../types.ts'
import { filterTabbableElements } from './ConfirmModal.tsx'
import { SelectMenu, type SelectMenuOption } from './SelectMenu.tsx'
import { Tooltip } from './Tooltip.tsx'

const MODAL_FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export interface ExecutionDispatchModalProps {
  open: boolean
  busy: boolean
  isDesktop?: boolean
  error?: string | null
  currentDeviceId?: string
  dispatchableNodes: readonly ComputerNodeItem[]
  nodeOptions: readonly SelectMenuOption[]
  selectedNodeId: string
  selectedIsOnDemand: boolean
  sessionsForSelectedNode: readonly CrossDeviceSessionItem[]
  sessionOptions: readonly SelectMenuOption[]
  effectiveSessionId: string
  sessionLinkOpen: boolean
  promptText: string
  t: TranslateFn
  onSelectNode: (nodeId: string) => void
  onSelectSession: (sessionId: string) => void
  onToggleSessionLink: (open: boolean) => void
  onChangePrompt: (value: string) => void
  onSubmit: () => Promise<void>
  onClose: () => void
  onOpenDeviceSettings?: () => void
}

export function ExecutionDispatchModal({
  open,
  busy,
  isDesktop = true,
  error = null,
  currentDeviceId,
  dispatchableNodes,
  nodeOptions,
  selectedNodeId,
  selectedIsOnDemand,
  sessionsForSelectedNode,
  sessionOptions,
  effectiveSessionId,
  sessionLinkOpen,
  promptText,
  t,
  onSelectNode,
  onSelectSession,
  onToggleSessionLink,
  onChangePrompt,
  onSubmit,
  onClose,
  onOpenDeviceSettings,
}: ExecutionDispatchModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null)
  const promptRef = useRef<HTMLTextAreaElement | null>(null)
  const backdropDownRef = useRef(false)
  const busyRef = useRef(busy)
  busyRef.current = busy
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (promptRef.current !== null && !busyRef.current) {
      promptRef.current.focus()
    } else {
      modalRef.current?.focus()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!busyRef.current) {
          event.preventDefault()
          onCloseRef.current?.()
        }
        return
      }
      if (event.key !== 'Tab') return
      const container = modalRef.current
      if (container === null) return
      const focusables = filterTabbableElements(Array.from(container.querySelectorAll(MODAL_FOCUSABLE_SELECTOR)))
      if (focusables.length === 0) {
        event.preventDefault()
        container.focus()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || !focusables.includes(active as HTMLElement)) {
          event.preventDefault()
          last?.focus?.()
        }
        return
      }
      if (active === last || !focusables.includes(active as HTMLElement)) {
        event.preventDefault()
        first?.focus?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      if (prevFocus !== null && prevFocus.isConnected) prevFocus.focus()
    }
  }, [open])

  if (!open) return null

  const hasSelectedNode = dispatchableNodes.some((n) => n.deviceId === selectedNodeId)
  const isLocalSelected = currentDeviceId !== undefined && currentDeviceId !== '' && selectedNodeId === currentDeviceId
  const canSubmit = !busy && hasSelectedNode && promptText.trim() !== ''

  const content = (
    <div
      className="dsh_wb_modalBackdrop"
      onPointerDown={(e) => { backdropDownRef.current = e.target === e.currentTarget }}
      onClick={(e) => {
        if (backdropDownRef.current && e.target === e.currentTarget && !busy) {
          onClose()
        }
        backdropDownRef.current = false
      }}
    >
      <div
        ref={modalRef}
        className="dsh_wb_modalCard dsh_wb_execDispatchModal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dsh-wb-dispatch-modal-title"
        tabIndex={-1}
      >
        <div className="dsh_wb_drawerHeadRow">
          <div className="dsh_wb_drawerHeadMeta">
            <h2 id="dsh-wb-dispatch-modal-title" className="dsh_wb_drawerTitle">
              {t('wb.exec.dispatchModalTitle')}
            </h2>
          </div>
          <Tooltip label={t('wb.kb.close')}>
            <button
              type="button"
              className="dsh_wb_iconBtn"
              aria-label={t('wb.kb.close')}
              disabled={busy}
              onClick={onClose}
            >
              <CloseIcon size={15} />
            </button>
          </Tooltip>
        </div>

        <div className="dsh_wb_drawerBodyScroll">
          {error !== null && error !== '' && (
            <div className="dsh_wb_notice is-err" role="alert">
              {error}
            </div>
          )}

          {dispatchableNodes.length === 0 ? (
            <div className="dsh_wb_execEmptyRow">
              <p className="dsh_wb_caption dsh_wb_captionFlat">
                {isDesktop ? t('wb.exec.dispatchNoNodeHint') : t('wb.exec.dispatchNoNodeWebHint')}
              </p>
              {isDesktop && onOpenDeviceSettings !== undefined && (
                <button
                  type="button"
                  className="dsh_wb_btn"
                  onClick={() => {
                    onClose()
                    onOpenDeviceSettings()
                  }}
                >
                  {t('wb.exec.goToSettingsNodesBtn')}
                </button>
              )}
            </div>
          ) : (
            <div className="dsh_wb_fieldCol">
              <label id="dsh-wb-dispatch-node-label" htmlFor="dsh-wb-dispatch-node">
                {t('wb.exec.dispatchNodeLabel')}
              </label>
              <SelectMenu
                id="dsh-wb-dispatch-node"
                ariaLabelledBy="dsh-wb-dispatch-node-label"
                value={selectedNodeId}
                disabled={busy}
                options={nodeOptions}
                onChange={onSelectNode}
              />
              {isLocalSelected && (
                <p className="dsh_wb_caption dsh_wb_captionFlat">{t('wb.exec.dispatchTargetLocalHint')}</p>
              )}
            </div>
          )}

          <div className="dsh_wb_fieldCol">
            <label htmlFor="dsh-wb-dispatch-prompt">{t('wb.exec.dispatchPromptLabel')}</label>
            <textarea
              ref={promptRef}
              id="dsh-wb-dispatch-prompt"
              data-modal-autofocus=""
              className="dsh_wb_execTextarea"
              placeholder={t('wb.exec.dispatchPromptPlaceholder')}
              value={promptText}
              disabled={busy}
              onChange={(e) => { onChangePrompt(e.target.value) }}
            />
          </div>

          {!selectedIsOnDemand && sessionsForSelectedNode.length > 0 && (
            <details
              className="dsh_wb_details"
              open={sessionLinkOpen}
              onToggle={(e) => { onToggleSessionLink((e.currentTarget as HTMLDetailsElement).open) }}
            >
              <summary className="dsh_wb_detailsSummary">
                {effectiveSessionId !== ''
                  ? t('wb.exec.dispatchSessionLinkedSummary', { id: effectiveSessionId.slice(0, 10) })
                  : t('wb.exec.dispatchSessionFoldSummary')}
              </summary>
              <div className="dsh_wb_fieldCol">
                <label id="dsh-wb-dispatch-session-label" htmlFor="dsh-wb-dispatch-session">
                  {t('wb.exec.dispatchSessionLabel')}
                </label>
                <SelectMenu
                  id="dsh-wb-dispatch-session"
                  ariaLabelledBy="dsh-wb-dispatch-session-label"
                  value={effectiveSessionId}
                  disabled={busy}
                  options={sessionOptions}
                  onChange={onSelectSession}
                />
              </div>
            </details>
          )}
        </div>

        <div className="dsh_wb_execModalFooter">
          <button
            type="button"
            className="dsh_wb_btn"
            disabled={busy}
            onClick={onClose}
          >
            {t('modal.cancel')}
          </button>
          <button
            type="button"
            className="dsh_wb_btn is-primary"
            disabled={!canSubmit}
            onClick={() => { void onSubmit() }}
          >
            {busy ? t('wb.exec.dispatchSending') : t('wb.exec.dispatchSubmit')}
          </button>
        </div>
      </div>
    </div>
  )

  if (typeof document !== 'undefined' && document.body !== null && document.body !== undefined) {
    return <>{createPortal(content, document.body)}</>
  }
  return content
}
