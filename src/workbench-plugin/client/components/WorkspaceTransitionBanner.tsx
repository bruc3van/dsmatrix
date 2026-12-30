import type { TranslateFn } from '../types.ts'

export type WorkspaceTransitionPhase = 'idle' | 'transitioning' | 'reconnecting' | 'ready' | 'error'

export type WorkspaceTransitionKind = 'escalating_virtual_desktop' | 'switching_web' | 'starting' | 'waking'

export interface WorkspaceTransitionState {
  readonly phase: WorkspaceTransitionPhase
  readonly kind: WorkspaceTransitionKind
  readonly elapsedSec: number
  readonly slow: boolean
  readonly reconnectSlow: boolean
  readonly errorCode: string | null
}

export type UseWorkspaceTransitionHook = <R>(selector: (state: WorkspaceTransitionState) => R) => R

export interface WorkspaceTransitionBannerProps {
  useWorkspaceTransition: UseWorkspaceTransitionHook
  t: TranslateFn
  onRetry: () => void
  onReload: () => void
  onDismiss: () => void
}

function SpinnerGlyph() {
  return (
    <svg
      className="dsh_wb_wsSpinner"
      viewBox="0 0 20 20"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle className="dsh_wb_wsSpinnerTrack" cx="10" cy="10" r="7" />
      <path d="M10 3a7 7 0 0 1 7 7" />
    </svg>
  )
}

function ReadyGlyph() {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="10" cy="10" r="7.5" />
      <path d="M6.8 10.2l2.2 2.2 4.3-4.6" />
    </svg>
  )
}

function ErrorGlyph() {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 3.2L17.4 16a1 1 0 0 1-.86 1.5H3.46A1 1 0 0 1 2.6 16L10 3.2z" />
      <path d="M10 8.2v3.6M10 14.3h.01" />
    </svg>
  )
}

function CloseGlyph() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
      <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" />
    </svg>
  )
}

function resolveTransitionTitle(kind: WorkspaceTransitionKind, t: TranslateFn): string {
  switch (kind) {
    case 'escalating_virtual_desktop':
      return t('wb.wsTransition.escalatingTitle')
    case 'switching_web':
      return t('wb.wsTransition.switchingWebTitle')
    case 'waking':
      return t('wb.wsTransition.wakingTitle')
    case 'starting':
      return t('wb.wsTransition.startingTitle')
  }
}

function resolveTransitionDesc(kind: WorkspaceTransitionKind, t: TranslateFn): string {
  if (kind === 'escalating_virtual_desktop' || kind === 'switching_web') {
    return t('wb.wsTransition.escalatingDesc')
  }
  return t('wb.wsTransition.startingDesc')
}

function resolveErrorDesc(errorCode: string | null, t: TranslateFn): string {
  if (errorCode === 'workspace_tier_quota_exceeded') return t('wb.wsTransition.errTierQuota')
  if (errorCode === 'workspace_capacity_exceeded') return t('wb.wsTransition.errCapacity')
  return t('wb.wsTransition.errGeneric')
}

export function WorkspaceTransitionBanner({
  useWorkspaceTransition,
  t,
  onRetry,
  onReload,
  onDismiss,
}: WorkspaceTransitionBannerProps) {
  const state = useWorkspaceTransition(s => s)
  if (state.phase === 'idle') return null

  const isVd = state.kind === 'escalating_virtual_desktop'
  const tone = state.phase === 'error' ? 'err' : state.phase === 'ready' ? 'ok' : 'info'

  let heading = ''
  let desc = ''
  if (state.phase === 'transitioning') {
    heading = resolveTransitionTitle(state.kind, t)
    desc = resolveTransitionDesc(state.kind, t)
  } else if (state.phase === 'reconnecting') {
    heading = isVd ? t('wb.wsTransition.reconnectingVdTitle') : t('wb.wsTransition.reconnectingTitle')
    desc = t('wb.wsTransition.reconnectingDesc')
  } else if (state.phase === 'ready') {
    heading = isVd ? t('wb.wsTransition.readyVdTitle') : t('wb.wsTransition.readyTitle')
    desc = t('wb.wsTransition.readyDesc')
  } else {
    heading = t('wb.wsTransition.errorTitle')
    desc = resolveErrorDesc(state.errorCode, t)
  }

  const showProgress = state.phase === 'transitioning' || state.phase === 'reconnecting'
  const showReload = state.phase === 'error'
    || (state.phase === 'transitioning' && state.slow)
    || (state.phase === 'reconnecting' && state.reconnectSlow)
  const showDismiss = state.phase === 'error' || state.phase === 'ready'

  return (
    <div className="dsh_wb_wsBannerWrap" aria-live="polite">
      <div
        className={`dsh_wb_wsBanner is-${tone}`}
        role={state.phase === 'error' ? 'alert' : 'status'}
      >
        <span className="dsh_wb_toastIcon">
          {state.phase === 'error' ? <ErrorGlyph /> : state.phase === 'ready' ? <ReadyGlyph /> : <SpinnerGlyph />}
        </span>
        <div className="dsh_wb_toastBody">
          <div className="dsh_wb_wsBannerHead">
            <div className="dsh_wb_toastTitle">{heading}</div>
            {state.phase === 'transitioning' && (
              <span className="dsh_wb_wsBannerElapsed">
                {t('wb.wsTransition.elapsed', { sec: state.elapsedSec })}
              </span>
            )}
          </div>
          <div className="dsh_wb_toastDesc">{desc}</div>
          {showProgress && (
            <div className="dsh_wb_progressTrack dsh_wb_toastProgress is-indeterminate">
              <div className="dsh_wb_progressFill" />
            </div>
          )}
          {state.phase === 'transitioning' && state.slow && (
            <div className="dsh_wb_wsBannerHint">{t('wb.wsTransition.slowHint')}</div>
          )}
          {(state.phase === 'error' || showReload) && (
            <div className="dsh_wb_toastActions">
              {state.phase === 'error' && (
                <button type="button" className="dsh_wb_btn is-primary" onClick={onRetry}>
                  {t('wb.wsTransition.retryBtn')}
                </button>
              )}
              {showReload && (
                <button type="button" className="dsh_wb_btn" onClick={onReload}>
                  {t('wb.wsTransition.reloadBtn')}
                </button>
              )}
            </div>
          )}
        </div>
        {showDismiss && (
          <button
            type="button"
            className="dsh_wb_toastClose"
            aria-label={t('wb.footer.dismiss')}
            onClick={onDismiss}
          >
            <CloseGlyph />
          </button>
        )}
      </div>
    </div>
  )
}
