import { useCallback, useEffect, useRef, useState } from 'react'
import { formatShortcutForDisplay, formatWorkbenchError } from '../shared/exec-format.ts'
import type { ConnectionStatus, DesktopBridge, TranslateFn } from '../types.ts'
import { ConfirmModal } from './ConfirmModal.tsx'

export type LocalExecutionMode = 'local' | 'remote' | 'dedicated'

export const DEFAULT_EMERGENCY_STOP_SHORTCUT = 'CommandOrControl+Alt+Shift+Escape'

export function resolveLocalExecutionMode(status: ConnectionStatus): LocalExecutionMode {
  if (status.computerNodeMode === true) return 'dedicated'
  if (status.allowRemoteDispatch === true) return 'remote'
  return 'local'
}

export interface LocalExecutionModeSectionProps {
  status: ConnectionStatus
  t: TranslateFn
  bridge: DesktopBridge
  onRefreshStatus: () => Promise<void>
  onAfterModeChange?: () => Promise<void>
  embedded?: boolean
}

export function LocalExecutionModeSection({
  status,
  t,
  bridge,
  onRefreshStatus,
  onAfterModeChange,
  embedded = false,
}: LocalExecutionModeSectionProps) {
  const isDesktop = status.runtimeEnvironment !== 'web_cli' && status.runtimeEnvironment !== 'web_managed'
  const [busy, setBusy] = useState(false)
  const [restartRequired, setRestartRequired] = useState(false)
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null)
  const [confirmEmergency, setConfirmEmergency] = useState(false)
  const [editingShortcut, setEditingShortcut] = useState(false)
  const currentShortcut = status.emergencyStopShortcut ?? DEFAULT_EMERGENCY_STOP_SHORTCUT
  const [shortcutDraft, setShortcutDraft] = useState(currentShortcut)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (!editingShortcut) setShortcutDraft(currentShortcut)
  }, [currentShortcut, editingShortcut])

  const applyNodePatch = useCallback(async (patch: {
    allowRemoteDispatch?: boolean
    computerNodeMode?: boolean
    emergencyStopShortcut?: string
  }, successKey?: string) => {
    if (typeof bridge.connection.setEnterpriseNodeMode !== 'function') return
    setBusy(true)
    setNotice(null)
    try {
      const res = await bridge.connection.setEnterpriseNodeMode(patch)
      if (!mountedRef.current) return
      if (res.restartRequired === true) setRestartRequired(true)
      if (!res.ok) {
        setNotice({ text: formatWorkbenchError(res.error, t, 'wb.exec.opFail'), isError: true })
        await onRefreshStatus()
        return
      }
      if (successKey !== undefined) {
        setNotice({ text: t(successKey), isError: false })
      }
      if (patch.emergencyStopShortcut !== undefined) {
        setShortcutDraft(patch.emergencyStopShortcut)
        setEditingShortcut(false)
      }
      await onRefreshStatus()
      await onAfterModeChange?.()
    } catch (error) {
      if (mountedRef.current) {
        setNotice({ text: formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'), isError: true })
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [bridge.connection, onAfterModeChange, onRefreshStatus, t])

  const handleSelectMode = useCallback((mode: LocalExecutionMode) => {
    const patch = mode === 'dedicated'
      ? { allowRemoteDispatch: true, computerNodeMode: true }
      : mode === 'remote'
        ? { allowRemoteDispatch: true, computerNodeMode: false }
        : { allowRemoteDispatch: false, computerNodeMode: false }
    void applyNodePatch(patch)
  }, [applyNodePatch])

  const handleRestartNow = useCallback(async () => {
    setBusy(true)
    try {
      const res = await bridge.connection.restart()
      if (!mountedRef.current) return
      if (!res.started && res.error) {
        setNotice({ text: formatWorkbenchError(res.error, t, 'wb.exec.opFail'), isError: true })
      }
    } catch (error) {
      if (mountedRef.current) {
        setNotice({ text: formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'), isError: true })
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [bridge.connection, t])

  const handleEmergencyStop = useCallback(async () => {
    if (typeof bridge.connection.triggerEnterpriseEmergencyStop !== 'function') return
    setBusy(true)
    setNotice(null)
    try {
      const res = await bridge.connection.triggerEnterpriseEmergencyStop()
      if (!mountedRef.current) return
      if (!res.ok) {
        setNotice({ text: formatWorkbenchError(res.error, t, 'wb.exec.opFail'), isError: true })
        await onRefreshStatus()
      } else {
        setNotice({ text: t('wb.exec.emergencyStopDone', { count: res.cancelled }), isError: false })
        await onRefreshStatus()
        await onAfterModeChange?.()
      }
    } catch (error) {
      if (mountedRef.current) {
        setNotice({ text: formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'), isError: true })
        await onRefreshStatus().catch(() => undefined)
      }
    } finally {
      if (mountedRef.current) {
        setConfirmEmergency(false)
        setBusy(false)
      }
    }
  }, [bridge.connection, onAfterModeChange, onRefreshStatus, t])

  const handleConfirmEmergency = useCallback(() => {
    void handleEmergencyStop()
  }, [handleEmergencyStop])

  const handleCancelEmergency = useCallback(() => {
    if (!busy) setConfirmEmergency(false)
  }, [busy])

  if (!isDesktop || typeof bridge.connection.setEnterpriseNodeMode !== 'function') {
    return null
  }

  const activeMode = resolveLocalExecutionMode(status)
  const showRestartRequired = status.nodeModeRestartRequired === true || restartRequired
  const shortcutRegistrationFailed = (status.allowRemoteDispatch === true || status.computerNodeMode === true)
    && status.emergencyStopShortcutRegistered === false

  const modeOptions: ReadonlyArray<{ id: LocalExecutionMode; labelKey: string }> = [
    { id: 'local', labelKey: 'wb.exec.mode.local' },
    { id: 'remote', labelKey: 'wb.exec.mode.remote' },
    { id: 'dedicated', labelKey: 'wb.exec.mode.dedicated' },
  ]

  const content = (
    <div className="dsh_wb_localModeWrap">
      {notice !== null && (
        <div className={`dsh_wb_notice ${notice.isError ? 'is-err' : 'is-ok'}`} role={notice.isError ? 'alert' : 'status'}>
          {notice.text}
        </div>
      )}

      {showRestartRequired && (
        <div className="dsh_wb_notice is-warn dsh_wb_restartNotice" role="status">
          <span>{t('wb.exec.restartRequired')}</span>
          <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleRestartNow() }}>
            {t('set.restartNow')}
          </button>
        </div>
      )}

      {shortcutRegistrationFailed && (
        <div className="dsh_wb_notice is-warn" role="status">
          {t('wb.exec.shortcutRegisterWarn', { shortcut: formatShortcutForDisplay(currentShortcut) })}
        </div>
      )}

      {status.emergencyStopLatched === true && (
        <div className="dsh_wb_notice is-err dsh_wb_restartNotice" role="alert">
          <span>
            {t('wb.exec.emergencyStopLatchedWarn')}
            {status.emergencyStopLastError ? ` (${status.emergencyStopLastError})` : ''}
          </span>
          <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleEmergencyStop() }}>
            {t('wb.exec.emergencyStopRetryBtn')}
          </button>
        </div>
      )}

      <div className="dsh_wb_localModeBlock">
        <div className="dsh_wb_groupLabel">{t('wb.exec.localModeLabel')}</div>
        <div className="dsh_wb_seg" role="radiogroup" aria-label={t('wb.exec.localModeLabel')}>
          {modeOptions.map((opt, idx, list) => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              tabIndex={activeMode === opt.id ? 0 : -1}
              aria-checked={activeMode === opt.id ? 'true' : 'false'}
              className={`dsh_wb_segBtn${activeMode === opt.id ? ' is-selected' : ''}`}
              disabled={busy}
              onClick={() => { if (activeMode !== opt.id) handleSelectMode(opt.id) }}
              onKeyDown={(e) => {
                if (busy) return
                let nextIdx = -1
                if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIdx = (idx + 1) % list.length
                else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') nextIdx = (idx - 1 + list.length) % list.length
                else if (e.key === 'Home') nextIdx = 0
                else if (e.key === 'End') nextIdx = list.length - 1
                if (nextIdx < 0) return
                e.preventDefault()
                const nextOpt = list[nextIdx]
                if (nextOpt !== undefined && nextOpt.id !== activeMode) {
                  handleSelectMode(nextOpt.id)
                }
                const radios = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
                radios?.[nextIdx]?.focus()
              }}
            >
              {t(opt.labelKey)}
            </button>
          ))}
        </div>
        <div className="dsh_wb_groupHint">{t(`wb.exec.modeDesc.${activeMode}`)}</div>
      </div>

      <div className="dsh_wb_actionRow">
        {typeof bridge.connection.triggerEnterpriseEmergencyStop === 'function' && (
          <button
            type="button"
            className="dsh_wb_btn is-danger"
            disabled={busy}
            onClick={() => { setConfirmEmergency(true) }}
          >
            {t('wb.exec.emergencyStopBtn')}
          </button>
        )}
        <span className="dsh_wb_caption dsh_wb_captionFlat">
          {t('wb.exec.emergencyStopHint', { shortcut: formatShortcutForDisplay(currentShortcut) })}
        </span>
        {!editingShortcut && (
          <button
            type="button"
            className="dsh_wb_btn is-ghost"
            disabled={busy}
            onClick={() => {
              setShortcutDraft(currentShortcut)
              setEditingShortcut(true)
            }}
          >
            {t('wb.exec.shortcutEditBtn')}
          </button>
        )}
      </div>

      {editingShortcut && (
        <div className="dsh_wb_fieldRow">
          <input
            type="text"
            className="dsh_wb_input dsh_wb_mono"
            aria-label={t('wb.exec.shortcutInputLabel')}
            placeholder={DEFAULT_EMERGENCY_STOP_SHORTCUT}
            value={shortcutDraft}
            disabled={busy}
            onChange={(e) => { setShortcutDraft(e.target.value) }}
          />
          <button
            type="button"
            className="dsh_wb_btn is-primary"
            disabled={busy || shortcutDraft.trim() === ''}
            onClick={() => { void applyNodePatch({ emergencyStopShortcut: shortcutDraft.trim() }, 'wb.exec.shortcutSaved') }}
          >
            {t('wb.kb.save')}
          </button>
          <button
            type="button"
            className="dsh_wb_btn"
            disabled={busy}
            onClick={() => {
              void applyNodePatch({ emergencyStopShortcut: DEFAULT_EMERGENCY_STOP_SHORTCUT }, 'wb.exec.shortcutSaved')
            }}
          >
            {t('wb.exec.shortcutResetBtn')}
          </button>
          <button
            type="button"
            className="dsh_wb_btn is-ghost"
            disabled={busy}
            onClick={() => { setEditingShortcut(false) }}
          >
            {t('wb.kb.cancel')}
          </button>
        </div>
      )}

      <ConfirmModal
        open={confirmEmergency}
        title={t('wb.exec.confirmEmergencyTitle')}
        detail={t('wb.exec.confirmEmergencyDetail')}
        tone="danger"
        confirmLabel={t('wb.exec.confirmProceed')}
        cancelLabel={t('wb.exec.confirmBack')}
        busy={busy}
        onConfirm={handleConfirmEmergency}
        onCancel={handleCancelEmergency}
      />
    </div>
  )

  if (embedded) {
    return (
      <>
        <div className="dsh_wb_sectionDivider" />
        <h3 className="dsh_wb_subhead">{t('wb.exec.desktopToggleTitle')}</h3>
        {content}
      </>
    )
  }

  return (
    <div className="dsh_wb_group">
      <h2 className="dsh_wb_groupTitle">{t('wb.exec.desktopToggleTitle')}</h2>
      <div className="dsh_wb_groupCard">
        <div className="dsh_wb_cardSection">{content}</div>
      </div>
    </div>
  )
}
