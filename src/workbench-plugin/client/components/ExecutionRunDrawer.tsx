import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { CloseIcon } from '../icons.tsx'
import { formatImSessionBadge, isEscalationResumeRun, resolveImGroupDisplayMeta } from '../shared/exec-format.ts'
import { formatRelativeRunTime, isRunCancelling } from '../shared/workbench-helpers.ts'
import type { DesktopBridge, MemberRunArtifactItem, MemberRunItem, TranslateFn } from '../types.ts'
import { filterTabbableElements } from './ConfirmModal.tsx'
import {
  formatQueueDiag,
  formatRunStatus,
  isActiveRunStatus,
  isSafeArtifact,
  runStatusTone,
} from './execution-tab-helpers.tsx'
import { Tooltip } from './Tooltip.tsx'

const DRAWER_FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export type ExecutionDrawerTarget =
  | { kind: 'single'; run: MemberRunItem }
  | { kind: 'im_group'; key: string; imProvider: string | null; dshSessionId: string | null; runs: readonly MemberRunItem[] }

export interface ExecutionRunDrawerProps {
  target: ExecutionDrawerTarget | null
  suspended?: boolean
  drawerError?: string | null
  bridge: DesktopBridge
  busy: boolean
  chinese: boolean
  nowMs: number
  cardErrors: Record<string, string>
  expandedRunIds: Record<string, boolean>
  t: TranslateFn
  onClose: () => void
  onSelectRun: (runId: string) => void
  onToggleTurnDetail: (runId: string, status?: string) => Promise<void>
  onRequestCancelRun: (runId: string) => void
  onDownloadArtifact: (runId: string, art: MemberRunArtifactItem) => Promise<void>
  renderRunDetailBox: (run: MemberRunItem) => React.ReactElement
}

export function ExecutionRunDrawer({
  target,
  suspended = false,
  drawerError = null,
  bridge,
  busy,
  chinese,
  nowMs,
  cardErrors,
  expandedRunIds,
  t,
  onClose,
  onSelectRun,
  onToggleTurnDetail,
  onRequestCancelRun,
  onDownloadArtifact,
  renderRunDetailBox,
}: ExecutionRunDrawerProps) {
  const drawerRef = useRef<HTMLDivElement | null>(null)
  const backdropDownRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const suspendedRef = useRef(suspended)
  suspendedRef.current = suspended

  const isOpen = target !== null
  const drawerKey = target === null
    ? ''
    : target.kind === 'single'
      ? `single:${target.run.id}`
      : `group:${target.key}`

  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    drawerRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (suspendedRef.current) return
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current?.()
        return
      }
      if (event.key !== 'Tab') return
      const container = drawerRef.current
      if (container === null) return
      const focusables = filterTabbableElements(Array.from(container.querySelectorAll(DRAWER_FOCUSABLE_SELECTOR)))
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
  }, [drawerKey, isOpen])

  if (target === null) return null

  const canCancelBridge = typeof bridge.connection.cancelEnterpriseRun === 'function'
  const renderArtifactsButtons = (runId: string, safeArtifacts: readonly MemberRunArtifactItem[]) => (
    safeArtifacts.map((art) => (
      typeof bridge.connection.downloadEnterpriseRunArtifact === 'function' ? (
        <button
          key={art.id}
          type="button"
          className="dsh_wb_btn"
          disabled={busy}
          onClick={() => { void onDownloadArtifact(runId, art) }}
        >
          {t('wb.exec.runArtifactItem', { name: art.relPath })}
        </button>
      ) : (
        <a
          key={art.id}
          className="dsh_wb_execLink"
          href={art.downloadUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('wb.exec.runArtifactItem', { name: art.relPath })}
        </a>
      )
    ))
  )

  const renderSingleHeader = (run: MemberRunItem) => {
    const title = typeof run.jobName === 'string' && run.jobName.trim() !== '' ? run.jobName : run.prompt
    const cancelling = isRunCancelling(run)
    const canCancel = isActiveRunStatus(run.status) && !cancelling && canCancelBridge
    const runTarget = run.deviceName ?? run.targetDeviceId ?? run.target_device_id ?? run.deviceId ?? run.device_id ?? ''
    const ts = formatRelativeRunTime(run.createdAt ?? run.queued_at ?? run.startedAt ?? run.started_at, nowMs, chinese)
    const diagLabel = run.status === 'queued' ? formatQueueDiag(run.queueDiagnostic, t) : null
    return (
      <div className="dsh_wb_drawerHeadRow">
        <div className="dsh_wb_drawerHeadMeta">
          <div className="dsh_wb_flatRow">
            {run.serviceAccountName !== undefined && (
              <span className="dsh_wb_tag">
                {t('wb.exec.serviceAccountBadge', { name: run.serviceAccountName })}
              </span>
            )}
            <span className={`dsh_wb_tag ${cancelling ? 'is-warn' : runStatusTone(run.status)}`}>
              {cancelling ? t('wb.exec.status.cancelling') : formatRunStatus(run.status, t)}
            </span>
            {diagLabel !== null && <span className="dsh_wb_tag is-warn">{diagLabel}</span>}
            {ts !== '' && <span className="dsh_wb_execRunTime">{ts}</span>}
          </div>
          <h2 id="dsh-wb-run-drawer-title" className="dsh_wb_drawerTitle">{title}</h2>
          {runTarget !== '' && (
            <div className="dsh_wb_execMetaRow">
              <span>{runTarget}</span>
            </div>
          )}
        </div>
        <div className="dsh_wb_groupControl">
          {canCancel && (
            <button
              type="button"
              className="dsh_wb_btn is-danger"
              disabled={busy}
              onClick={() => { onRequestCancelRun(run.id) }}
            >
              {t('wb.exec.runCancel')}
            </button>
          )}
          <Tooltip label={t('wb.exec.drawerClose')}>
            <button
              type="button"
              className="dsh_wb_iconBtn"
              aria-label={t('wb.exec.drawerClose')}
              onClick={onClose}
            >
              <CloseIcon size={15} />
            </button>
          </Tooltip>
        </div>
      </div>
    )
  }

  const renderSingleBody = (run: MemberRunItem) => {
    const parentRunId = run.parentRunId ?? run.parent_run_id ?? null
    const handedOffToRunId = run.handedOffToRunId ?? run.handed_off_to_run_id ?? null
    const safeArtifacts = (run.artifacts ?? []).filter(isSafeArtifact)
    const runCardError = cardErrors[run.id]
    return (
      <div className="dsh_wb_drawerBodyScroll">
        {drawerError !== null && drawerError !== '' && (
          <div className="dsh_wb_notice is-err" role="alert">{drawerError}</div>
        )}
        {(parentRunId !== null && parentRunId !== '') || (handedOffToRunId !== null && handedOffToRunId !== '') ? (
          <div className="dsh_wb_execMetaRow">
            {parentRunId !== null && parentRunId !== '' && (
              <>
                <span>{t('wb.exec.parentRunLabel', { id: parentRunId })}</span>
                <button type="button" className="dsh_wb_btn is-ghost" onClick={() => { onSelectRun(parentRunId) }}>
                  {t('wb.exec.viewRun')}
                </button>
              </>
            )}
            {handedOffToRunId !== null && handedOffToRunId !== '' && (
              <>
                <span>{t('wb.exec.handedOffToLabel', { id: handedOffToRunId })}</span>
                <button type="button" className="dsh_wb_btn is-ghost" onClick={() => { onSelectRun(handedOffToRunId) }}>
                  {t('wb.exec.viewRun')}
                </button>
              </>
            )}
          </div>
        ) : null}
        {runCardError !== undefined && (
          <p className="dsh_wb_caption dsh_wb_captionFlat is-err" role="alert">{runCardError}</p>
        )}
        {safeArtifacts.length > 0 && (
          <div className="dsh_wb_actionRow">
            {renderArtifactsButtons(run.id, safeArtifacts)}
          </div>
        )}
        {renderRunDetailBox(run)}
      </div>
    )
  }

  const renderImGroup = (group: Extract<ExecutionDrawerTarget, { kind: 'im_group' }>) => {
    const meta = resolveImGroupDisplayMeta(group.runs)
    const headline = meta.headlineRun.prompt
    let naturalTurnRemaining = meta.naturalTurnCount
    return (
      <>
        <div className="dsh_wb_drawerHeadRow">
          <div className="dsh_wb_drawerHeadMeta">
            <div className="dsh_wb_flatRow">
              <span className="dsh_wb_tag">{formatImSessionBadge(group.imProvider, t)}</span>
              {meta.naturalTurnCount > 1 && (
                <span className="dsh_wb_tag">{t('wb.exec.imTurnCount', { count: meta.naturalTurnCount })}</span>
              )}
              {meta.naturalTurnCount === 1 && meta.hasEscalationResume && (
                <span className="dsh_wb_tag">{t('wb.exec.imEscalatedBadge')}</span>
              )}
            </div>
            <h2 id="dsh-wb-run-drawer-title" className="dsh_wb_drawerTitle">{headline}</h2>
            {group.dshSessionId !== null && (
              <div className="dsh_wb_execMetaRow">
                <span className="dsh_wb_mono">{t('wb.exec.sessionIdLabel', { id: group.dshSessionId.slice(0, 12) })}</span>
              </div>
            )}
          </div>
          <Tooltip label={t('wb.exec.drawerClose')}>
            <button
              type="button"
              className="dsh_wb_iconBtn"
              aria-label={t('wb.exec.drawerClose')}
              onClick={onClose}
            >
              <CloseIcon size={15} />
            </button>
          </Tooltip>
        </div>

        <div className="dsh_wb_drawerBodyScroll">
          {drawerError !== null && drawerError !== '' && (
            <div className="dsh_wb_notice is-err" role="alert">{drawerError}</div>
          )}
          <h3 className="dsh_wb_drawerSectionTitle">
            {meta.naturalTurnCount === 1 && meta.hasEscalationResume
              ? t('wb.exec.imEscalatedBadge')
              : t('wb.exec.imDrawerTurnsTitle', { count: meta.naturalTurnCount })}
          </h3>
          {group.runs.map((turnRun) => {
            const cancelling = isRunCancelling(turnRun)
            const turnCanCancel = isActiveRunStatus(turnRun.status) && !cancelling && canCancelBridge
            const turnArtifacts = (turnRun.artifacts ?? []).filter(isSafeArtifact)
            const turnCardError = cardErrors[turnRun.id]
            const turnIsEscalation = isEscalationResumeRun(turnRun)
            const turnBadge = turnIsEscalation
              ? null
              : naturalTurnRemaining--
            const turnDiagLabel = turnRun.status === 'queued' ? formatQueueDiag(turnRun.queueDiagnostic, t) : null
            const turnTs = formatRelativeRunTime(turnRun.createdAt ?? turnRun.queued_at ?? turnRun.startedAt ?? turnRun.started_at, nowMs, chinese)
            const isExpanded = expandedRunIds[turnRun.id] === true
            return (
              <div key={turnRun.id} className="dsh_wb_imTurnCard">
                <div className="dsh_wb_imTurnHead">
                  <div className="dsh_wb_flatRow">
                    {turnBadge !== null && (
                      <span className="dsh_wb_badge">{t('wb.exec.imTurnIndex', { n: Math.max(1, turnBadge) })}</span>
                    )}
                    {turnIsEscalation && (
                      <span className="dsh_wb_tag">{t('wb.exec.escalationResumeTag')}</span>
                    )}
                    <span className={`dsh_wb_tag ${cancelling ? 'is-warn' : runStatusTone(turnRun.status)}`}>
                      {cancelling ? t('wb.exec.status.cancelling') : formatRunStatus(turnRun.status, t)}
                    </span>
                    {turnDiagLabel !== null && <span className="dsh_wb_tag is-warn">{turnDiagLabel}</span>}
                  </div>
                  {turnTs !== '' && <span className="dsh_wb_execRunTime">{turnTs}</span>}
                </div>
                <div className="dsh_wb_execTurnPrompt">{turnRun.prompt}</div>
                {turnCardError !== undefined && (
                  <p className="dsh_wb_caption dsh_wb_captionFlat is-err" role="alert">{turnCardError}</p>
                )}
                <div className="dsh_wb_actionRow">
                  {typeof bridge.connection.enterpriseRunDetail === 'function' && (
                    <button
                      type="button"
                      className="dsh_wb_btn"
                      disabled={busy}
                      onClick={() => { void onToggleTurnDetail(turnRun.id, turnRun.status) }}
                    >
                      {isExpanded ? t('wb.exec.runDetailHide') : t('wb.exec.runDetailShow')}
                    </button>
                  )}
                  {turnCanCancel && (
                    <button
                      type="button"
                      className="dsh_wb_btn is-danger"
                      disabled={busy}
                      onClick={() => { onRequestCancelRun(turnRun.id) }}
                    >
                      {t('wb.exec.runCancel')}
                    </button>
                  )}
                  {renderArtifactsButtons(turnRun.id, turnArtifacts)}
                </div>
                {isExpanded && renderRunDetailBox(turnRun)}
              </div>
            )
          })}
        </div>
      </>
    )
  }

  const content = (
    <div
      className="dsh_wb_modalBackdrop is-drawer"
      onPointerDown={(e) => { backdropDownRef.current = e.target === e.currentTarget }}
      onClick={(e) => {
        if (backdropDownRef.current && e.target === e.currentTarget && !suspended) {
          onClose()
        }
        backdropDownRef.current = false
      }}
    >
      <div
        ref={drawerRef}
        className="dsh_wb_modalCard dsh_wb_drawerCard dsh_wb_execDrawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dsh-wb-run-drawer-title"
        tabIndex={-1}
      >
        {target.kind === 'single' ? (
          <>
            {renderSingleHeader(target.run)}
            {renderSingleBody(target.run)}
          </>
        ) : (
          renderImGroup(target)
        )}
      </div>
    </div>
  )

  if (typeof document !== 'undefined' && document.body !== null && document.body !== undefined) {
    return <>{createPortal(content, document.body)}</>
  }
  return content
}
