import { useCallback, useEffect, useRef, useState } from 'react'
import {
  describeAgentRuntime,
  formatAgentRuntimeError,
  type AgentRuntimeDiagnosticsView,
  type AgentRuntimeTone,
} from '../shared/agent-runtime-copy.ts'
import type { DesktopBridge, TranslateFn } from '../types.ts'
import { ConfirmModal } from './ConfirmModal.tsx'

export interface AgentRuntimeSectionProps {
  agentRuntime: AgentRuntimeDiagnosticsView | undefined
  connectionMode?: 'local' | 'enterprise'
  legacyRuntimePresent?: boolean
  legacyRuntimeDir?: string
  chinese: boolean
  t: TranslateFn
  bridge: DesktopBridge
  onRefreshStatus: () => Promise<void>
}

function toneClass(tone: AgentRuntimeTone): string {
  if (tone === 'ok') return 'is-ok'
  if (tone === 'warn') return 'is-warn'
  if (tone === 'bad') return 'is-err'
  return ''
}

export function AgentRuntimeSection({
  agentRuntime,
  connectionMode,
  legacyRuntimePresent,
  legacyRuntimeDir,
  chinese,
  t,
  bridge,
  onRefreshStatus,
}: AgentRuntimeSectionProps) {
  const [busy, setBusy] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [restartConfirmOpen, setRestartConfirmOpen] = useState(false)
  const [restartReason, setRestartReason] = useState<'saved' | 'rechecked' | null>(null)
  const [actionStatus, setActionStatus] = useState<{
    text: string
    isError: boolean
    clearMode?: 'on-progress-done' | 'auto-dismiss'
  } | null>(null)

  const handleCancelRestart = useCallback(() => {
    setRestartConfirmOpen(false)
  }, [])
  const handleConfirmRestart = useCallback(() => {
    setRestartConfirmOpen(false)
    void bridge.connection.restart()
  }, [bridge])

  const model = agentRuntime !== undefined ? describeAgentRuntime(agentRuntime, chinese) : null
  const shouldPoll = model !== null && (model.progressActive || agentRuntime?.integrity === 'checking' || busy)
  const showRemove = model?.showRemove === true
  const progressActive = model?.progressActive === true
  const checking = agentRuntime?.integrity === 'checking'
  const hasLegacyCleanup = legacyRuntimePresent === true && typeof bridge.agentRuntime?.cleanupLegacy === 'function'
  const autoOpenAdvanced = model?.attention === true || hasLegacyCleanup || confirmRemove
  const [advancedOpen, setAdvancedOpen] = useState(autoOpenAdvanced)
  const prevAutoOpenRef = useRef(autoOpenAdvanced)

  useEffect(() => {
    if (autoOpenAdvanced && !prevAutoOpenRef.current) {
      setAdvancedOpen(true)
    }
    prevAutoOpenRef.current = autoOpenAdvanced
  }, [autoOpenAdvanced])

  useEffect(() => {
    if (!shouldPoll) return
    let active = true
    let timer: number | undefined
    const schedule = (): void => {
      if (!active) return
      timer = window.setTimeout(() => {
        if (!active) return
        if (document.hidden) {
          schedule()
          return
        }
        void onRefreshStatus().finally(() => {
          schedule()
        })
      }, 700)
    }
    schedule()
    return () => {
      active = false
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [shouldPoll, onRefreshStatus])

  useEffect(() => {
    if (!showRemove && confirmRemove) setConfirmRemove(false)
  }, [showRemove, confirmRemove])

  useEffect(() => {
    if (actionStatus === null || busy) return
    if (actionStatus.clearMode === 'on-progress-done' && !progressActive && !checking) {
      setActionStatus(null)
      return
    }
    if (actionStatus.clearMode === 'auto-dismiss') {
      const timer = window.setTimeout(() => { setActionStatus(null) }, 5000)
      return () => { window.clearTimeout(timer) }
    }
  }, [actionStatus, busy, progressActive, checking])

  if (agentRuntime === undefined || model === null) {
    return null
  }

  const runtimeBridge = bridge.agentRuntime
  const busyActions = model.progressActive || busy
  const sourceDisabled = model.sourceLocked || busy || runtimeBridge === undefined

  const fail = (err: unknown): void => {
    const raw = err instanceof Error ? err.message : String(err)
    setActionStatus({ text: formatAgentRuntimeError(raw, chinese), isError: true })
  }

  const handleSetSource = async (source: 'auto' | 'bundled'): Promise<void> => {
    if (busy) return
    if (runtimeBridge === undefined) {
      setActionStatus({ text: t('set.runtime.unavailable'), isError: true })
      return
    }
    setConfirmRemove(false)
    setBusy(true)
    setActionStatus({ text: t('set.runtime.saving'), isError: false })
    try {
      const res = await runtimeBridge.setSource(source, { confirmInPage: true })
      if (!res.saved) throw new Error(res.error ?? 'Failed')
      if (res.activeTasks === true) {
        setRestartConfirmOpen(true)
      }
      if (res.restartRequired === true) {
        setRestartReason('saved')
        setActionStatus({ text: t('set.runtime.savedRestart'), isError: false })
      } else {
        setRestartReason(null)
        setActionStatus({
          text: res.needsInstall === true ? t('set.runtime.savedInstalling') : t('set.runtime.saved'),
          isError: false,
          clearMode: res.needsInstall === true ? 'on-progress-done' : 'auto-dismiss',
        })
      }
      await onRefreshStatus()
    } catch (err) {
      fail(err)
      await onRefreshStatus()
    } finally {
      setBusy(false)
    }
  }

  const handleInstallBuiltin = async (): Promise<void> => {
    if (busy) return
    if (runtimeBridge === undefined) {
      setActionStatus({ text: t('set.runtime.unavailable'), isError: true })
      return
    }
    setConfirmRemove(false)
    setBusy(true)
    setActionStatus({ text: t('set.runtime.installing'), isError: false })
    try {
      if (typeof runtimeBridge.installBuiltin === 'function') {
        const res = await runtimeBridge.installBuiltin()
        if (!res.ok) throw new Error(res.error ?? 'Failed')
        setActionStatus({ text: t('set.runtime.installed', { ver: res.version ?? '' }), isError: false })
      } else {
        const res = await runtimeBridge.setSource('bundled')
        if (!res.saved) throw new Error(res.error ?? 'Failed')
        setActionStatus({ text: t('set.runtime.savedInstalling'), isError: false, clearMode: 'on-progress-done' })
      }
      await onRefreshStatus()
    } catch (err) {
      fail(err)
      await onRefreshStatus()
    } finally {
      setBusy(false)
    }
  }

  const handleRecheck = async (): Promise<void> => {
    if (busy) return
    if (runtimeBridge === undefined) {
      setActionStatus({ text: t('set.runtime.unavailable'), isError: true })
      return
    }
    setBusy(true)
    setActionStatus({ text: t('set.runtime.rechecking'), isError: false })
    try {
      let needsRestart = false
      if (typeof runtimeBridge.recheck === 'function') {
        const res = await runtimeBridge.recheck()
        if (!res.ok) throw new Error(res.error ?? 'Failed')
        needsRestart = res.restartRequired === true
      }
      await onRefreshStatus()
      if (needsRestart) {
        setRestartReason('rechecked')
        setActionStatus({ text: t('set.runtime.recheckedRestart'), isError: false })
      } else {
        setRestartReason(null)
        setActionStatus({ text: t('set.runtime.rechecked'), isError: false })
      }
    } catch (err) {
      fail(err)
    } finally {
      setBusy(false)
    }
  }

  const handleImport = async (): Promise<void> => {
    if (busy) return
    if (runtimeBridge === undefined) {
      setActionStatus({ text: t('set.runtime.unavailable'), isError: true })
      return
    }
    setConfirmRemove(false)
    setBusy(true)
    setActionStatus({ text: t('set.runtime.importing'), isError: false })
    try {
      const res = await runtimeBridge.importZip()
      if (res.cancelled === true) {
        setActionStatus(null)
        return
      }
      if (!res.ok) throw new Error(res.error ?? 'Failed')
      setActionStatus({ text: t('set.runtime.imported', { ver: res.version ?? '' }), isError: false })
      await onRefreshStatus()
    } catch (err) {
      fail(err)
      await onRefreshStatus()
    } finally {
      setBusy(false)
    }
  }

  const handleRepair = async (): Promise<void> => {
    if (busy) return
    if (runtimeBridge === undefined) {
      setActionStatus({ text: t('set.runtime.unavailable'), isError: true })
      return
    }
    setConfirmRemove(false)
    setBusy(true)
    setActionStatus({ text: t('set.runtime.repairing'), isError: false })
    try {
      const res = await runtimeBridge.repair()
      if (!res.ok) throw new Error(res.error ?? 'Failed')
      setActionStatus({ text: t('set.runtime.repaired'), isError: false })
      await onRefreshStatus()
    } catch (err) {
      fail(err)
      await onRefreshStatus()
    } finally {
      setBusy(false)
    }
  }

  const handleRemove = async (): Promise<void> => {
    if (busy) return
    if (runtimeBridge === undefined) {
      setActionStatus({ text: t('set.runtime.unavailable'), isError: true })
      return
    }
    setConfirmRemove(false)
    setBusy(true)
    setActionStatus({ text: t('set.runtime.removing'), isError: false })
    try {
      const res = await runtimeBridge.remove()
      if (!res.ok) throw new Error(res.error ?? 'Failed')
      setActionStatus({ text: t('set.runtime.removed'), isError: false })
      await onRefreshStatus()
    } catch (err) {
      fail(err)
      await onRefreshStatus()
    } finally {
      setBusy(false)
    }
  }

  const handleCleanupLegacy = async (): Promise<void> => {
    if (busy || runtimeBridge?.cleanupLegacy === undefined) return
    setBusy(true)
    setActionStatus({ text: t('set.runtime.legacyCleanupBusy'), isError: false })
    try {
      const res = await runtimeBridge.cleanupLegacy()
      if (!res.ok) throw new Error(res.error ?? 'Failed')
      setActionStatus({ text: t('set.runtime.legacyCleanupDone'), isError: false, clearMode: 'auto-dismiss' })
      await onRefreshStatus()
    } catch (err) {
      fail(err)
      await onRefreshStatus()
    } finally {
      setBusy(false)
    }
  }

  const handlePrimaryCta = (): void => {
    if (model.primaryCta === 'enable-builtin') {
      void handleSetSource('bundled')
    } else if (model.primaryCta === 'install-builtin') {
      void handleInstallBuiltin()
    } else if (model.primaryCta === 'repair') {
      void handleRepair()
    }
  }

  const feedback = actionStatus ?? (
    model.friendlyLastError !== ''
      ? { text: model.friendlyLastError, isError: true }
      : null
  )
  const policyRestartNotice = restartReason === null && agentRuntime.restartRequired === true
  const hasAdvancedActions = model.showInstallBuiltin || model.showRepair || model.canImport || hasLegacyCleanup || model.showRemove

  void connectionMode
  return (
    <>
      {(restartReason !== null || policyRestartNotice) && (
        <div className="dsh_wb_notice is-warn dsh_wb_restartNotice" role="status">
          <span>
            {t(
              policyRestartNotice
                ? 'set.runtime.policyRestart'
                : restartReason === 'rechecked'
                  ? 'set.runtime.recheckedRestart'
                  : 'set.runtime.savedRestart',
            )}
          </span>
          <button
            type="button"
            className="dsh_wb_btn is-primary"
            onClick={() => { void bridge.connection.restart() }}
          >
            {t('set.market.restartShort')}
          </button>
        </div>
      )}

      <div className="dsh_wb_group">
        <div className="dsh_wb_groupTitleRow">
          <h2 className="dsh_wb_groupTitle">
            {t('set.runtime.title')}
            {model.badgeText !== '' && <span className="dsh_wb_tag">{model.badgeText}</span>}
          </h2>
          <button
            type="button"
            className="dsh_wb_btn"
            disabled={busyActions || runtimeBridge === undefined}
            onClick={() => { void handleRecheck() }}
          >
            {t('set.runtime.recheckBtn')}
          </button>
        </div>

        <div className={`dsh_wb_heroCard ${toneClass(model.heroTone)}`}>
          <div className="dsh_wb_heroHead">
            <div className="dsh_wb_heroText">
              <div className="dsh_wb_heroTitle">{model.heroTitle}</div>
              <p className="dsh_wb_cardDesc">{model.heroSummary}</p>
            </div>
            {model.primaryCta !== 'none' && (
              <button
                type="button"
                className="dsh_wb_btn is-primary"
                disabled={busyActions || runtimeBridge === undefined}
                onClick={handlePrimaryCta}
              >
                {model.primaryCtaLabel}
              </button>
            )}
          </div>

          {model.progressActive && (
            <div>
              <div className="dsh_wb_groupHint dsh_wb_progressLabel">{model.progressText}</div>
              <div className={`dsh_wb_progressTrack ${model.progressPercent <= 0 ? 'is-indeterminate' : ''}`}>
                <div
                  className="dsh_wb_progressFill"
                  style={{ width: `${Math.max(4, Math.min(100, model.progressPercent))}%` }}
                />
              </div>
            </div>
          )}

          <div className="dsh_wb_capPills" aria-label={t('set.runtime.office')}>
            {model.capabilityItems.map(cap => (
              <span
                key={cap.key}
                className={`dsh_wb_capPill ${cap.ready ? 'is-ok' : ''}`}
              >
                <span aria-hidden="true">{cap.ready ? '✓' : '·'}</span>
                <span>{cap.label}</span>
              </span>
            ))}
          </div>

          <div className="dsh_wb_runtimeMetaGrid">
            <div className="dsh_wb_runtimeMetaItem">
              <span className="dsh_wb_runtimeMetaLabel">{t('set.runtime.python')}</span>
              <span className={`dsh_wb_pill ${toneClass(model.pythonTone)}`}>
                <span className="dsh_wb_pillDot" aria-hidden="true" />
                {model.pythonLabel}
              </span>
            </div>
            <div className="dsh_wb_runtimeMetaItem">
              <span className="dsh_wb_runtimeMetaLabel">{t('set.runtime.office')}</span>
              <span className={`dsh_wb_pill ${toneClass(model.officeTone)}`}>
                <span className="dsh_wb_pillDot" aria-hidden="true" />
                {model.officeLabel}
              </span>
            </div>
            <div className="dsh_wb_runtimeMetaItem">
              <span className="dsh_wb_runtimeMetaLabel">{t('set.runtime.versionTrust')}</span>
              <span className="dsh_wb_runtimeMetaValue">
                {model.versionDetail}
                {model.trustLabel !== '' && <span className="dsh_wb_badge">{model.trustLabel}</span>}
              </span>
            </div>
            {model.pythonDetail !== '' && (
              <div className="dsh_wb_runtimeMetaPath">
                <span className="dsh_wb_mono">{model.pythonDetail}</span>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="dsh_wb_group">
        <h3 className="dsh_wb_groupTitle">{t('set.runtime.sourceTitle')}</h3>
        <div className="dsh_wb_groupCard">
          <div className="dsh_wb_cardSection">
            <div className="dsh_wb_seg" role="radiogroup" aria-label={t('set.runtime.sourceTitle')}>
              <button
                type="button"
                role="radio"
                aria-checked={model.effectiveSource === 'auto' ? 'true' : 'false'}
                className={`dsh_wb_segBtn ${model.effectiveSource === 'auto' ? 'is-selected' : ''}`}
                disabled={sourceDisabled}
                onClick={() => { void handleSetSource('auto') }}
              >
                {t('set.runtime.sourceAuto')}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={model.effectiveSource === 'bundled' ? 'true' : 'false'}
                className={`dsh_wb_segBtn ${model.effectiveSource === 'bundled' ? 'is-selected' : ''}`}
                disabled={sourceDisabled}
                onClick={() => { void handleSetSource('bundled') }}
              >
                {t('set.runtime.sourceBundled')}
              </button>
            </div>
            <p className="dsh_wb_caption">{model.sourceNote}</p>
          </div>
        </div>
      </div>

      {hasAdvancedActions && (
        <details
          className="dsh_wb_groupCard dsh_wb_collapsibleCard"
          open={advancedOpen}
          onToggle={(event) => { setAdvancedOpen(event.currentTarget.open) }}
        >
          <summary className="dsh_wb_collapsibleSummary">
            <span>{t('set.runtime.advancedTitle')}</span>
          </summary>
          <div className="dsh_wb_collapsibleBody">
            {model.showInstallBuiltin && (
              <div className="dsh_wb_groupRow">
                <div className="dsh_wb_groupMain">
                  <div className="dsh_wb_groupLabel">{t('set.runtime.installTitle')}</div>
                  <div className="dsh_wb_groupHint">{t('set.runtime.installHint')}</div>
                </div>
                <div className="dsh_wb_groupControl">
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    disabled={busyActions || runtimeBridge === undefined}
                    onClick={() => { void handleInstallBuiltin() }}
                  >
                    {t('set.runtime.installBtn')}
                  </button>
                </div>
              </div>
            )}

            {model.showRepair && (
              <div className="dsh_wb_groupRow">
                <div className="dsh_wb_groupMain">
                  <div className="dsh_wb_groupLabel">{t('set.runtime.repairTitle')}</div>
                  <div className="dsh_wb_groupHint">{t('set.runtime.repairHint')}</div>
                </div>
                <div className="dsh_wb_groupControl">
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    disabled={busyActions || runtimeBridge === undefined}
                    onClick={() => { void handleRepair() }}
                  >
                    {t('set.runtime.repairBtn')}
                  </button>
                </div>
              </div>
            )}

            {model.canImport && (
              <div className="dsh_wb_groupRow">
                <div className="dsh_wb_groupMain">
                  <div className="dsh_wb_groupLabel">{t('set.runtime.importTitle')}</div>
                  <div className="dsh_wb_groupHint">{t('set.runtime.importHint')}</div>
                </div>
                <div className="dsh_wb_groupControl">
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    disabled={busyActions || runtimeBridge === undefined}
                    onClick={() => { void handleImport() }}
                  >
                    {t('set.runtime.importBtn')}
                  </button>
                </div>
              </div>
            )}

            {hasLegacyCleanup && (
              <div className="dsh_wb_groupRow">
                <div className="dsh_wb_groupMain">
                  <div className="dsh_wb_groupLabel">{t('set.runtime.legacyCleanupTitle')}</div>
                  <div className="dsh_wb_groupHint">
                    {legacyRuntimeDir ? `${t('set.runtime.legacyCleanupHint')} (${legacyRuntimeDir})` : t('set.runtime.legacyCleanupHint')}
                  </div>
                </div>
                <div className="dsh_wb_groupControl">
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    disabled={busyActions}
                    onClick={() => { void handleCleanupLegacy() }}
                  >
                    {t('set.runtime.legacyCleanupBtn')}
                  </button>
                </div>
              </div>
            )}

            {model.showRemove && (
              <>
                <div className="dsh_wb_groupRow">
                  <div className="dsh_wb_groupMain">
                    <div className="dsh_wb_groupLabel">{t('set.runtime.removeTitle')}</div>
                    <div className="dsh_wb_groupHint">{t('set.runtime.removeHint')}</div>
                  </div>
                  <div className="dsh_wb_groupControl">
                    <button
                      type="button"
                      className="dsh_wb_btn is-danger"
                      disabled={busyActions || runtimeBridge === undefined}
                      onClick={() => { setConfirmRemove(true) }}
                    >
                      {t('set.runtime.removeBtn')}
                    </button>
                  </div>
                </div>
                {confirmRemove && (
                  <div className="dsh_wb_confirmRow" role="alert">
                    <span>{t('set.runtime.removeConfirm')}</span>
                    <div className="dsh_wb_groupControl">
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        disabled={busyActions}
                        onClick={() => { setConfirmRemove(false) }}
                      >
                        {t('set.runtime.cancelBtn')}
                      </button>
                      <button
                        type="button"
                        className="dsh_wb_btn is-danger"
                        disabled={busyActions}
                        onClick={() => { void handleRemove() }}
                      >
                        {t('set.runtime.removeConfirmBtn')}
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </details>
      )}

      {feedback !== null && (
        <div
          className={`dsh_wb_notice ${feedback.isError ? 'is-err' : ''}`}
          role={feedback.isError ? 'alert' : 'status'}
          aria-live="polite"
        >
          {feedback.text}
        </div>
      )}

      <ConfirmModal
        open={restartConfirmOpen}
        tone="warning"
        eyebrow={t('modal.runtimeRestart.eyebrow')}
        title={t('modal.runtimeRestart.title')}
        detail={t('modal.runtimeRestart.detail')}
        confirmLabel={t('modal.runtimeRestart.now')}
        cancelLabel={t('modal.runtimeRestart.later')}
        onCancel={handleCancelRestart}
        onConfirm={handleConfirmRestart}
      />
    </>
  )
}
