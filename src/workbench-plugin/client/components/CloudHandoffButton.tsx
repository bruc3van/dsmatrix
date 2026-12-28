import { useCallback, useEffect, useRef, useState } from 'react'
import { CloudForwardIcon, type UseWorkbenchHook } from '../icons.tsx'
import { formatWorkbenchError } from '../shared/exec-format.ts'
import type { DesktopBridge, TranslateFn } from '../types.ts'
import { ConfirmModal } from './ConfirmModal.tsx'
import { Tooltip } from './Tooltip.tsx'

export interface ComposerInputSnapshot {
  readonly draft?: string
  readonly attachmentIds?: readonly unknown[]
  readonly phase?: string
  readonly occurrences?: readonly unknown[]
}

export interface ComposerInputActions {
  setDraft?(text: string): void
  removeAttachment?(id: unknown): void
}

export type UseInputHook = <T>(selector: (state: ComposerInputSnapshot) => T) => T

export interface CloudHandoffButtonProps {
  useWorkbench: UseWorkbenchHook
  useInput?: UseInputHook
  inputActions?: ComposerInputActions
  setDraft?: (text: string) => void
  removeAttachment?: (id: unknown) => void
  bridge: DesktopBridge
  t: TranslateFn
  onOpenRun: (runId: string) => void
}

// Match ASCII, Unicode (e.g. CJK) and quoted local path mentions such as `@文档/报告.docx` or `@"C:\My Docs\a.pdf"`.
const LOCAL_PATH_MENTION_RE = /(?:^|\s)@(?:"[^"\r\n]+"|[^\s@]+)/u
const EMPTY_ATTACHMENTS: readonly unknown[] = []
const EMPTY_INPUT_SNAPSHOT: ComposerInputSnapshot = {}

function useEmptyInputSnapshot<T>(selector: (state: ComposerInputSnapshot) => T): T {
  return selector(EMPTY_INPUT_SNAPSHOT)
}

export function hasLocalHandoffRisk(snapshot: ComposerInputSnapshot): boolean {
  const occurrences = Array.isArray(snapshot.occurrences) ? snapshot.occurrences : []
  const attachments = Array.isArray(snapshot.attachmentIds) ? snapshot.attachmentIds : []
  const draft = typeof snapshot.draft === 'string' ? snapshot.draft : ''
  return occurrences.length > 0 || attachments.length > 0 || LOCAL_PATH_MENTION_RE.test(draft)
}

export function isCloudHandoffButtonEnabled(snapshot: ComposerInputSnapshot, busy: boolean): boolean {
  if (busy) return false
  const phase = snapshot.phase ?? 'plain'
  const draft = typeof snapshot.draft === 'string' ? snapshot.draft : ''
  return phase === 'plain' && draft.trim() !== ''
}

export function CloudHandoffButton({
  useWorkbench,
  useInput,
  inputActions,
  setDraft,
  removeAttachment,
  bridge,
  t,
  onOpenRun,
}: CloudHandoffButtonProps) {
  const status = useWorkbench((s) => s.status)
  // Always invoke a hook unconditionally so React Hook call order never varies across renders.
  const stableUseInput = useInput ?? useEmptyInputSnapshot
  const inputSnapshot = stableUseInput((s) => s)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [errorModalOpen, setErrorModalOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const submittingRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const draft = typeof inputSnapshot.draft === 'string' ? inputSnapshot.draft : ''
  const prevDraftRef = useRef(draft)
  useEffect(() => {
    if (prevDraftRef.current !== draft) {
      prevDraftRef.current = draft
      if (errorText !== null) setErrorText(null)
    }
  }, [draft, errorText])

  const submitHandoff = useCallback(async (promptText: string, attachmentIds: readonly unknown[], viaConfirm: boolean): Promise<void> => {
    if (submittingRef.current) return
    if (typeof bridge.connection.createEnterpriseRun !== 'function') return
    submittingRef.current = true
    setBusy(true)
    setErrorText(null)
    try {
      const res = await bridge.connection.createEnterpriseRun({
        targetCloudWorkspace: true,
        prompt: promptText,
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        const msg = t('wb.handoff.failed', { error: formatWorkbenchError(res.error, t, 'wb.err.failed') })
        setErrorText(msg)
        if (!viaConfirm) setErrorModalOpen(true)
        return
      }
      // Run succeeded on server; isolate local draft/attachment cleanup so a UI helper error never
      // masks the created run or blocks navigation.
      if (typeof inputActions?.setDraft === 'function' || typeof setDraft === 'function') {
        try {
          if (typeof inputActions?.setDraft === 'function') inputActions.setDraft('')
          else setDraft?.('')
        } catch (_clearDraftErr) {
          // Draft clear failure is non-fatal once cloud run has been created.
        }
      }
      if (typeof inputActions?.removeAttachment === 'function' || typeof removeAttachment === 'function') {
        for (const id of attachmentIds) {
          try {
            if (typeof inputActions?.removeAttachment === 'function') inputActions.removeAttachment(id)
            else removeAttachment?.(id)
          } catch (_removeAttErr) {
            // Continue removing remaining draft attachments independently.
          }
        }
      }
      setConfirmOpen(false)
      setErrorModalOpen(false)
      setErrorText(null)
      if (typeof res.run?.id === 'string' && res.run.id !== '') {
        onOpenRun(res.run.id)
      }
    } catch (err) {
      if (!mountedRef.current) return
      const raw = err instanceof Error ? err.message : String(err)
      const msg = t('wb.handoff.failed', { error: formatWorkbenchError(raw, t, 'wb.err.failed') })
      setErrorText(msg)
      if (!viaConfirm) setErrorModalOpen(true)
    } finally {
      submittingRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }, [bridge.connection, inputActions, onOpenRun, removeAttachment, setDraft, t])

  const isDesktop = status?.runtimeEnvironment !== 'web_cli' && status?.runtimeEnvironment !== 'web_managed'
  const isEnterpriseServer = status?.enterprise?.mode === 'server'
  const cloudEnabled = status?.enterprise?.workspace?.cloudExecutionEnabled === true

  const attachments = Array.isArray(inputSnapshot.attachmentIds) ? inputSnapshot.attachmentIds : EMPTY_ATTACHMENTS
  const enabled = isCloudHandoffButtonEnabled(inputSnapshot, busy)

  const handleConfirm = useCallback(() => {
    void submitHandoff(draft.trim(), attachments, true)
  }, [attachments, draft, submitHandoff])

  const handleCancel = useCallback(() => {
    if (!busy) {
      setConfirmOpen(false)
      setErrorText(null)
    }
  }, [busy])

  const handleCloseError = useCallback(() => {
    setErrorModalOpen(false)
    setErrorText(null)
  }, [])

  const handleClick = useCallback(() => {
    if (!enabled || submittingRef.current) return
    setErrorText(null)
    if (hasLocalHandoffRisk(inputSnapshot)) {
      setConfirmOpen(true)
      return
    }
    void submitHandoff(draft.trim(), attachments, false)
  }, [attachments, draft, enabled, inputSnapshot, submitHandoff])

  if (!isDesktop || !isEnterpriseServer || !cloudEnabled) return null

  return (
    <>
      <Tooltip label={t('wb.handoff.tooltip')} side="top">
        <button
          type="button"
          className="dsh_wb_iconBtn"
          aria-label={t('wb.handoff.ariaLabel')}
          disabled={!enabled}
          onClick={handleClick}
        >
          <CloudForwardIcon size={15} />
        </button>
      </Tooltip>
      <ConfirmModal
        open={confirmOpen}
        title={t('wb.handoff.confirmTitle')}
        detail={t('wb.handoff.confirmDetail')}
        tone="warning"
        confirmLabel={t('wb.handoff.confirmProceed')}
        cancelLabel={t('wb.handoff.confirmCancel')}
        busy={busy}
        onConfirm={handleConfirm}
        onCancel={handleCancel}
      >
        {errorText !== null && (
          <p className="dsh_wb_caption is-err" role="alert">{errorText}</p>
        )}
      </ConfirmModal>
      <ConfirmModal
        open={errorModalOpen && !confirmOpen}
        title={t('wb.handoff.errorTitle')}
        detail={errorText ?? ''}
        tone="danger"
        confirmLabel={t('wb.handoff.close')}
        cancelLabel={t('wb.handoff.confirmCancel')}
        busy={false}
        onConfirm={handleCloseError}
        onCancel={handleCloseError}
      />
    </>
  )
}
