import { useCallback, useEffect, useState } from 'react'
import { resolveEffectivePtcNodeApiLock } from '@dsmatrix/security-policy/catalog'
import type {
  DesktopBridge,
  LocalSecurityGuardrailsView,
  SecurityGuardEventView,
  SecurityGuardPolicyView,
  SecurityGuardStateView,
  SecuritySessionActionInput,
  TranslateFn,
} from '../types.ts'

export interface SecurityGuardrailsSectionProps {
  mode: 'enterprise' | 'personal'
  chinese: boolean
  t: TranslateFn
  bridge?: DesktopBridge
  restartRequired?: boolean
}

function formatEventTime(iso: string, chinese: boolean): string {
  try {
    return new Date(iso).toLocaleString(chinese ? 'zh-CN' : 'en-US')
  } catch {
    return iso
  }
}

function actionTone(action: SecurityGuardEventView['action']): string {
  if (action === 'security.blocked') return 'is-err'
  if (action === 'security.redacted' || action === 'security.prompted') return 'is-warn'
  return ''
}

function actionLabel(action: SecurityGuardEventView['action'], t: TranslateFn): string {
  if (action === 'security.blocked') return t('sec.events.blocked')
  if (action === 'security.redacted') return t('sec.events.redacted')
  if (action === 'security.detected') return t('sec.events.detected')
  if (action === 'security.prompted') return t('sec.events.prompted')
  return t('sec.events.dropped')
}

function dlpActionLabel(action: 'audit' | 'redact' | 'block' | undefined, t: TranslateFn): string {
  if (action === 'block') return t('sec.action.block')
  if (action === 'redact') return t('sec.action.redact')
  return t('sec.action.audit')
}

function tierLabel(tier: 'relaxed' | 'standard' | 'strict' | undefined, t: TranslateFn): string {
  if (tier === 'strict') return t('sec.tier.strict')
  if (tier === 'relaxed') return t('sec.tier.relaxed')
  return t('sec.tier.standard')
}

export function isEnterpriseFileProtectionActive(filesPolicy: SecurityGuardPolicyView['files']): boolean {
  return filesPolicy?.protectSensitiveRead !== false
    || filesPolicy?.protectEnvFiles !== false
    || (filesPolicy?.boundary?.mode !== undefined && filesPolicy.boundary.mode !== 'host')
    || (filesPolicy?.rules?.length ?? 0) > 0
}

function boundaryLabel(mode: 'workspace' | 'allowlisted-roots' | 'host' | undefined, t: TranslateFn): string {
  if (mode === 'workspace') return t('sec.boundary.workspace')
  if (mode === 'allowlisted-roots') return t('sec.boundary.allowlisted-roots')
  return t('sec.boundary.host')
}

function sessionErrorMessage(code: string | undefined, t: TranslateFn): string {
  switch (code) {
    case 'session_not_active': return t('sec.session.err.notActive')
    case 'rememberable_event_not_found': return t('sec.session.err.eventNotFound')
    case 'locked_by_enterprise': return t('sec.session.err.locked')
    case 'invalid_session_action': return t('sec.session.err.invalid')
    case 'session_state_write_failed': return t('sec.session.err.writeFailed')
    default: return t('sec.session.err.generic')
  }
}

export function SecurityGuardrailsSection({
  mode,
  chinese,
  t,
  bridge,
  restartRequired = false,
}: SecurityGuardrailsSectionProps) {
  const securityBridge = bridge?.security
  const [state, setState] = useState<SecurityGuardStateView | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [showAllEvents, setShowAllEvents] = useState(false)
  const [switchNotice, setSwitchNotice] = useState<{ text: string; isError: boolean } | null>(null)
  const [sessionNotice, setSessionNotice] = useState<{ text: string; isError: boolean } | null>(null)
  const [trustedNotice, setTrustedNotice] = useState<{ text: string; isError: boolean } | null>(null)
  const [eventsNotice, setEventsNotice] = useState<{ text: string; isError: boolean } | null>(null)
  const [tracker] = useState(() => ({ stateSeq: 0, activeLoads: 0, mounted: true }))

  useEffect(() => {
    tracker.mounted = true
    return () => { tracker.mounted = false }
  }, [tracker])

  const nextStateSeq = (): number => {
    tracker.stateSeq += 1
    return tracker.stateSeq
  }

  const refresh = async (): Promise<void> => {
    if (securityBridge === undefined) return
    const seq = nextStateSeq()
    tracker.activeLoads += 1
    setLoading(true)
    setLoadError(null)
    try {
      const next = await securityBridge.getState()
      if (!tracker.mounted || seq !== tracker.stateSeq) return
      setState(next)
    } catch (error) {
      if (!tracker.mounted || seq !== tracker.stateSeq) return
      const message = error instanceof Error ? error.message : String(error)
      setLoadError(message)
    } finally {
      tracker.activeLoads = Math.max(0, tracker.activeLoads - 1)
      if (tracker.mounted && tracker.activeLoads === 0) setLoading(false)
    }
  }

  useEffect(() => {
    if (securityBridge === undefined) return
    tracker.stateSeq += 1
    const seq = tracker.stateSeq
    tracker.activeLoads += 1
    setLoading(true)
    setLoadError(null)
    void securityBridge.getState().then((next) => {
      if (tracker.mounted && seq === tracker.stateSeq) setState(next)
    }).catch((error: unknown) => {
      if (tracker.mounted && seq === tracker.stateSeq) {
        const message = error instanceof Error ? error.message : String(error)
        setLoadError(message)
      }
    }).finally(() => {
      tracker.activeLoads = Math.max(0, tracker.activeLoads - 1)
      if (tracker.mounted && tracker.activeLoads === 0) setLoading(false)
    })
  }, [securityBridge, tracker])

  const handleRestartNow = useCallback(async (): Promise<void> => {
    const connection = bridge?.connection
    if (connection === undefined || typeof connection.restart !== 'function' || busyKey !== null) return
    setBusyKey('restart')
    setSwitchNotice(null)
    try {
      const res = await connection.restart()
      if (!tracker.mounted) return
      if (!res.started) {
        setSwitchNotice({ text: res.error ?? t('sec.restartFailed'), isError: true })
      }
    } catch (error) {
      if (tracker.mounted) {
        setSwitchNotice({ text: error instanceof Error ? error.message : String(error), isError: true })
      }
    } finally {
      if (tracker.mounted) setBusyKey(null)
    }
  }, [bridge, busyKey, t, tracker])

  const onRestartClick = useCallback(() => {
    void handleRestartNow()
  }, [handleRestartNow])

  if (securityBridge === undefined) return null

  const handleToggle = async (key: keyof LocalSecurityGuardrailsView): Promise<void> => {
    if (busyKey !== null || state === null || state.locked) return
    const seq = nextStateSeq()
    const nextVal = !state.localGuardrails[key]
    setBusyKey(key)
    setSwitchNotice(null)
    try {
      const res = await securityBridge.updateLocal({ [key]: nextVal })
      if (!tracker.mounted) return
      if (!res.ok) throw new Error(res.error ?? 'Failed to update security guardrail')
      if (seq === tracker.stateSeq) {
        setState({
          enterprise: res.enterprise,
          locked: res.locked,
          localGuardrails: res.localGuardrails,
          effectivePolicy: res.effectivePolicy,
          ...(res.ptcNodeApiLock !== undefined ? { ptcNodeApiLock: res.ptcNodeApiLock } : {}),
          gatewayDlpSummary: res.gatewayDlpSummary,
          recentEvents: res.recentEvents,
          ...(res.sessionAllowances !== undefined ? { sessionAllowances: res.sessionAllowances } : {}),
          ...(res.trustedAllowances !== undefined ? { trustedAllowances: res.trustedAllowances } : {}),
          ...(res.restartRequired !== undefined ? { restartRequired: res.restartRequired } : {}),
        })
      }
      const affectsSandboxIsolation = key === 'protectSensitiveRead' || key === 'protectEnvFiles' || key === 'promptRemotePlaintextHttp'
      if (res.restartRequired === true && affectsSandboxIsolation) {
        setSwitchNotice(null)
      } else {
        setSwitchNotice({ text: t('sec.saved'), isError: false })
      }
    } catch (error) {
      if (tracker.mounted) {
        setSwitchNotice({ text: error instanceof Error ? error.message : String(error), isError: true })
      }
    } finally {
      if (tracker.mounted) setBusyKey(null)
    }
  }

  const handleSessionAction = async (
    actionKey: string,
    sessionAction: SecuritySessionActionInput,
    successText: string,
    noticeTarget: 'session' | 'trusted' | 'events',
  ): Promise<void> => {
    if (busyKey !== null || state === null || state.enterprise || state.locked) return
    const seq = nextStateSeq()
    const setNotice = noticeTarget === 'session'
      ? setSessionNotice
      : noticeTarget === 'trusted'
        ? setTrustedNotice
        : setEventsNotice
    setBusyKey(actionKey)
    setNotice(null)
    try {
      const res = await securityBridge.updateLocal({ sessionAction })
      if (!tracker.mounted) return
      if (!res.ok) {
        setNotice({ text: sessionErrorMessage(res.error, t), isError: true })
        return
      }
      if (seq === tracker.stateSeq) {
        setState({
          enterprise: res.enterprise,
          locked: res.locked,
          localGuardrails: res.localGuardrails,
          effectivePolicy: res.effectivePolicy,
          ...(res.ptcNodeApiLock !== undefined ? { ptcNodeApiLock: res.ptcNodeApiLock } : {}),
          gatewayDlpSummary: res.gatewayDlpSummary,
          recentEvents: res.recentEvents,
          ...(res.sessionAllowances !== undefined ? { sessionAllowances: res.sessionAllowances } : {}),
          ...(res.trustedAllowances !== undefined ? { trustedAllowances: res.trustedAllowances } : {}),
          ...(res.restartRequired !== undefined ? { restartRequired: res.restartRequired } : {}),
        })
      }
      setNotice({ text: successText, isError: false })
    } catch (_ipcErr) {
      if (tracker.mounted) {
        setNotice({ text: t('sec.session.err.generic'), isError: true })
      }
    } finally {
      if (tracker.mounted) setBusyKey(null)
    }
  }

  const canClearAudit = typeof securityBridge.clearLocalAudit === 'function'

  const handleClearAudit = async (): Promise<void> => {
    if (busyKey !== null || typeof securityBridge.clearLocalAudit !== 'function') return
    setBusyKey('clear-audit')
    setEventsNotice(null)
    try {
      const res = await securityBridge.clearLocalAudit()
      if (!res.ok) throw new Error(res.error ?? 'Failed to clear local logs')
      setEventsNotice({ text: t('sec.clearedLocalAudit', { n: res.removed ?? 0 }), isError: false })
      await refresh()
    } catch (error) {
      setEventsNotice({ text: error instanceof Error ? error.message : String(error), isError: true })
    } finally {
      setBusyKey(null)
    }
  }

  const handleCopyEventId = async (eventId: string): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(eventId)
      setEventsNotice({ text: t('sec.events.copied', { id: eventId }), isError: false })
    } catch {
      setEventsNotice({ text: eventId, isError: false })
    }
  }

  const allEvents = state?.recentEvents ?? []
  const maxEvents = showAllEvents ? 15 : 5
  const events = allEvents.slice(0, maxEvents)
  const hasMoreEvents = allEvents.length > 5
  const sessionAllowances = mode === 'personal' ? state?.sessionAllowances : undefined
  const trustedAllowances = mode === 'personal' ? state?.trustedAllowances : undefined
  const rememberedPaths = sessionAllowances?.allowedPaths ?? []
  const rememberedHosts = sessionAllowances?.allowedHosts ?? []
  const trustedPaths = trustedAllowances?.trustedPaths ?? []
  const trustedWorkspaceEnvs = trustedAllowances?.trustedWorkspaceEnvs ?? []
  const trustedHosts = trustedAllowances?.trustedHosts ?? []
  const rememberedPathSet = new Set(rememberedPaths.map((item) => item.target))
  const rememberedHostSet = new Set(rememberedHosts.map((item) => item.target))
  const trustedPathSet = new Set(trustedPaths.map((item) => item.target))
  const trustedWorkspaceSet = new Set(
    trustedWorkspaceEnvs.flatMap((item) => [item.target, item.displayTarget]),
  )
  const trustedHostSet = new Set(trustedHosts.map((item) => item.target))
  const rememberableByEventId = sessionAllowances?.rememberableByEventId ?? {}

  const loadErrorBanner = loadError !== null ? (
    <div className="dsh_wb_notice is-err is-compact dsh_wb_restartNotice" role="alert">
      <span>{loadError}</span>
      <button
        type="button"
        className="dsh_wb_btn"
        disabled={loading}
        onClick={() => { void refresh() }}
      >
        {t('wb.kb.retry')}
      </button>
    </div>
  ) : null

  const eventsBlock = (
    <div className="dsh_wb_group">
      <div className="dsh_wb_groupTitleRow">
        <h3 className="dsh_wb_groupTitle">{t('sec.events.title')}</h3>
        <div className="dsh_wb_groupControl">
          <button
            type="button"
            className="dsh_wb_btn"
            disabled={loading || busyKey !== null}
            onClick={() => { void refresh() }}
          >
            {t('wb.refresh')}
          </button>
          {canClearAudit && (
            <button
              type="button"
              className="dsh_wb_btn"
              disabled={busyKey !== null}
              onClick={() => { void handleClearAudit() }}
            >
              {busyKey === 'clear-audit' ? t('sec.clearingLocalAudit') : t('sec.clearLocalAudit')}
            </button>
          )}
        </div>
      </div>
      <div className="dsh_wb_groupCard">
        <div className="dsh_wb_groupRow is-col">
          {mode === 'enterprise' && canClearAudit && (
            <p className="dsh_wb_caption dsh_wb_captionFlat">{t('sec.clearLocalAuditEnterpriseNote')}</p>
          )}
          {eventsNotice !== null && (
            <div className={`dsh_wb_notice is-compact ${eventsNotice.isError ? 'is-err' : 'is-ok'}`} role={eventsNotice.isError ? 'alert' : 'status'}>
              {eventsNotice.text}
            </div>
          )}
          {events.length === 0 ? (
            <div className="dsh_wb_groupHint">{t('sec.events.empty')}</div>
          ) : (
            <div className="dsh_wb_subList">
              {events.map((ev) => {
                const rememberable = mode === 'personal' && ev.action === 'security.prompted'
                  ? rememberableByEventId[ev.eventId]
                  : undefined
                const alreadyRemembered = rememberable !== undefined && (
                  rememberable.kind === 'path'
                    ? rememberedPathSet.has(rememberable.target)
                    : rememberedHostSet.has(rememberable.target)
                )
                const alreadyTrusted = rememberable !== undefined && (
                  rememberable.kind === 'path'
                    ? trustedPathSet.has(rememberable.target)
                    : trustedHostSet.has(rememberable.target)
                )
                const alreadyTrustedWorkspace = rememberable !== undefined
                  && rememberable.isEnvRule === true
                  && (
                    (rememberable.normalizedWorkspaceDir !== undefined && trustedWorkspaceSet.has(rememberable.normalizedWorkspaceDir))
                    || (rememberable.workspaceDir !== undefined && trustedWorkspaceSet.has(rememberable.workspaceDir))
                  )
                return (
                  <div key={ev.eventId} className="dsh_wb_subRow">
                    <div className="dsh_wb_subRowMain">
                      <div className="dsh_wb_subRowTitle">
                        <span className={`dsh_wb_badge ${actionTone(ev.action)}`}>{actionLabel(ev.action, t)}</span>
                        <span className="dsh_wb_mono">{ev.ruleId}</span>
                        {ev.tool !== undefined && <span className="dsh_wb_chip">{ev.tool}</span>}
                        {(alreadyTrusted || alreadyTrustedWorkspace) ? (
                          <span className="dsh_wb_badge is-ok">{t('sec.trusted.trustedBadge')}</span>
                        ) : alreadyRemembered ? (
                          <span className="dsh_wb_badge is-ok">{t('sec.session.rememberedBadge')}</span>
                        ) : null}
                      </div>
                      <div className="dsh_wb_groupHint">
                        {formatEventTime(ev.at, chinese)}
                        {ev.targetType !== undefined ? ` · ${ev.targetType}` : ''}
                        {` · ${ev.eventId}`}
                      </div>
                      {rememberable !== undefined && (
                        <div className="dsh_wb_groupHint">
                          {t('sec.session.targetPrefix')}
                          <span className="dsh_wb_mono">{rememberable.displayTarget}</span>
                        </div>
                      )}
                    </div>
                    <div className="dsh_wb_groupControl">
                      {rememberable !== undefined && !alreadyRemembered && !alreadyTrusted && !alreadyTrustedWorkspace && (
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          disabled={busyKey !== null}
                          onClick={() => {
                            void handleSessionAction(
                              `remember:${ev.eventId}`,
                              { kind: 'remember', eventId: ev.eventId },
                              t('sec.session.rememberedOk', { target: rememberable.displayTarget }),
                              'events',
                            )
                          }}
                        >
                          {rememberable.kind === 'path' ? t('sec.session.rememberPath') : t('sec.session.rememberHost')}
                        </button>
                      )}
                      {rememberable !== undefined && !alreadyTrusted && !alreadyTrustedWorkspace && (
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          disabled={busyKey !== null}
                          onClick={() => {
                            void handleSessionAction(
                              `trust:${ev.eventId}`,
                              { kind: 'trust', eventId: ev.eventId, scope: 'exact' },
                              t('sec.trusted.trustedOk', { target: rememberable.displayTarget }),
                              'events',
                            )
                          }}
                        >
                          {rememberable.kind === 'path' ? t('sec.trusted.trustPath') : t('sec.trusted.trustHost')}
                        </button>
                      )}
                      {rememberable !== undefined && rememberable.isEnvRule === true && rememberable.workspaceDir !== undefined && !alreadyTrustedWorkspace && (
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          disabled={busyKey !== null}
                          onClick={() => {
                            void handleSessionAction(
                              `trust-ws:${ev.eventId}`,
                              { kind: 'trust', eventId: ev.eventId, scope: 'workspace-env' },
                              t('sec.trusted.trustedOk', { target: rememberable.workspaceDir ?? rememberable.displayTarget }),
                              'events',
                            )
                          }}
                        >
                          {t('sec.trusted.trustWorkspaceEnv')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        onClick={() => { void handleCopyEventId(ev.eventId) }}
                      >
                        {t('sec.events.copyId')}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          {hasMoreEvents && (
            <div>
              <button
                type="button"
                className="dsh_wb_btn"
                onClick={() => { setShowAllEvents(prev => !prev) }}
              >
                {showAllEvents
                  ? t('sec.events.collapse')
                  : t('sec.events.expandAll', { n: Math.min(allEvents.length, 15) })}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )

  if (mode === 'enterprise') {
    const policy = state?.effectivePolicy
    const gw = state?.gatewayDlpSummary
    const categories = policy?.commands?.categories ?? {}
    let blockedCats = 0
    let promptedCats = 0
    for (const item of Object.values(categories)) {
      if (item?.effect === 'deny') blockedCats += 1
      else if (item?.effect === 'prompt') promptedCats += 1
    }
    const lockouts: string[] = []
    const ptcEnforced = state?.ptcNodeApiLock?.enforced
      ?? resolveEffectivePtcNodeApiLock({ security: policy }).enforced
    if (ptcEnforced) lockouts.push(t('sec.lockout.ptc'))
    if (policy?.disallowDangerFullAccess === true) lockouts.push(t('sec.lockout.dangerFull'))

    return (
      <>
        <div className="dsh_wb_group">
          <div className="dsh_wb_groupTitleRow">
            <h2 className="dsh_wb_groupTitle">{t('sec.title')}</h2>
            {state?.locked === true && (
              <span className="dsh_wb_badge is-warn">{t('sec.lockedBadge')}</span>
            )}
          </div>
          <div className="dsh_wb_groupCard">
            <div className="dsh_wb_groupRow is-col">
              <p className="dsh_wb_cardDesc">{t('sec.enterpriseDesc')}</p>
              {loadErrorBanner}
              {state !== null && (
                <dl className="dsh_wb_facts">
                  <dt>{t('sec.fact.gatewayDlp')}</dt>
                  <dd>
                    {gw?.enabled === true
                      ? t('sec.gatewayEnabled', { action: dlpActionLabel(gw.action, t) })
                      : t('sec.gatewayDisabled')}
                  </dd>
                  <dt>{t('sec.fact.clientProfile')}</dt>
                  <dd>{tierLabel(policy?.profile, t)}</dd>
                  <dt>{t('sec.fact.fileProtect')}</dt>
                  <dd>
                    {isEnterpriseFileProtectionActive(policy?.files)
                      ? t('sec.file.detail', { boundary: boundaryLabel(policy?.files?.boundary?.mode, t) })
                      : t('sec.state.off')}
                  </dd>
                  <dt>{t('sec.fact.commandProtect')}</dt>
                  <dd>
                    {policy?.commands?.enabled !== false
                      ? t('sec.cmd.detail', { blocked: blockedCats, prompted: promptedCats })
                      : t('sec.state.off')}
                  </dd>
                  <dt>{t('sec.fact.clientDlp')}</dt>
                  <dd>
                    {policy?.dlp?.enabled !== false
                      ? `${t('sec.state.on')} · ${dlpActionLabel(policy?.dlp?.action, t)}`
                      : t('sec.state.off')}
                  </dd>
                  <dt>{t('sec.fact.runtimeLockouts')}</dt>
                  <dd>
                    {lockouts.length > 0 ? (
                      <div className="dsh_wb_chips">
                        {lockouts.map(item => <span key={item} className="dsh_wb_chip">{item}</span>)}
                      </div>
                    ) : t('wb.overview.none')}
                  </dd>
                </dl>
              )}
            </div>
          </div>
        </div>
        {eventsBlock}
      </>
    )
  }

  const switches: Array<{
    key: keyof LocalSecurityGuardrailsView
    labelKey: string
    hintKey: string
  }> = [
    {
      key: 'protectSensitiveRead',
      labelKey: 'sec.sw.protectSensitiveRead',
      hintKey: 'sec.sw.protectSensitiveReadHint',
    },
    {
      key: 'protectEnvFiles',
      labelKey: 'sec.sw.protectEnvFiles',
      hintKey: 'sec.sw.protectEnvFilesHint',
    },
    {
      key: 'blockDangerousCommands',
      labelKey: 'sec.sw.blockDangerousCommands',
      hintKey: 'sec.sw.blockDangerousCommandsHint',
    },
    {
      key: 'preventSecretLeakage',
      labelKey: 'sec.sw.preventSecretLeakage',
      hintKey: 'sec.sw.preventSecretLeakageHint',
    },
    {
      key: 'promptRemotePlaintextHttp',
      labelKey: 'sec.sw.promptRemotePlaintextHttp',
      hintKey: 'sec.sw.promptRemotePlaintextHttpHint',
    },
  ]

  const needsRestart = mode === 'personal' && (state?.restartRequired ?? restartRequired)

  return (
    <>
      <div className="dsh_wb_group">
        <h2 className="dsh_wb_groupTitle">{t('sec.title')}</h2>
        <div className="dsh_wb_groupCard">
          <div className="dsh_wb_groupRow is-col">
            <div className="dsh_wb_groupHint">{t('sec.personalDesc')}</div>
            {loadErrorBanner}
            {switches.map(({ key, labelKey, hintKey }) => {
              const checked = state?.localGuardrails[key] === true
              const labelId = `dsh_wb_sec_${key}`
              return (
                <div key={key} className="dsh_wb_flatRow">
                  <div className="dsh_wb_groupMain">
                    <div id={labelId} className="dsh_wb_groupLabel">{t(labelKey)}</div>
                    <div className="dsh_wb_groupHint">{t(hintKey)}</div>
                  </div>
                  <div className="dsh_wb_groupControl">
                    <button
                      type="button"
                      role="switch"
                      aria-labelledby={labelId}
                      aria-checked={checked ? 'true' : 'false'}
                      className="dsh_wb_toggle"
                      disabled={state === null || busyKey !== null || state.locked}
                      onClick={() => { void handleToggle(key) }}
                    />
                  </div>
                </div>
              )
            })}
            {switchNotice !== null && (
              <div className={`dsh_wb_notice is-compact ${switchNotice.isError ? 'is-err' : 'is-ok'}`} role={switchNotice.isError ? 'alert' : 'status'}>
                {switchNotice.text}
              </div>
            )}
            {needsRestart && (
              <div className="dsh_wb_notice is-warn is-compact dsh_wb_restartNotice" role="status">
                <span>{t('sec.restartRequired')}</span>
                {typeof bridge?.connection?.restart === 'function' && (
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    disabled={busyKey !== null}
                    onClick={onRestartClick}
                  >
                    {t('set.restartNow')}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      {mode === 'personal' && (rememberedPaths.length > 0 || rememberedHosts.length > 0 || sessionNotice !== null) && (
        <div className="dsh_wb_group">
          <div className="dsh_wb_groupTitleRow">
            <h3 className="dsh_wb_groupTitle">{t('sec.session.title')}</h3>
            {(rememberedPaths.length > 0 || rememberedHosts.length > 0) && (
              <div className="dsh_wb_groupControl">
                <button
                  type="button"
                  className="dsh_wb_btn"
                  disabled={busyKey !== null}
                  onClick={() => {
                    void handleSessionAction('session:clear', { kind: 'clear' }, t('sec.session.cleared'), 'session')
                  }}
                >
                  {t('sec.session.clearAll')}
                </button>
              </div>
            )}
          </div>
          <div className="dsh_wb_groupCard">
            <div className="dsh_wb_groupRow is-col">
              <p className="dsh_wb_caption dsh_wb_captionFlat">{t('sec.session.hint')}</p>
              {sessionNotice !== null && (
                <div className={`dsh_wb_notice is-compact ${sessionNotice.isError ? 'is-err' : 'is-ok'}`} role={sessionNotice.isError ? 'alert' : 'status'}>
                  {sessionNotice.text}
                </div>
              )}
              {(rememberedPaths.length > 0 || rememberedHosts.length > 0) && (
                <div className="dsh_wb_subList">
                  {rememberedPaths.map((entry) => (
                    <div key={`path:${entry.target}`} className="dsh_wb_subRow">
                      <div className="dsh_wb_subRowMain">
                        <div className="dsh_wb_subRowTitle">
                          <span className="dsh_wb_chip">{t('sec.session.pathLabel')}</span>
                          <span className="dsh_wb_mono">{entry.displayTarget}</span>
                        </div>
                      </div>
                      <div className="dsh_wb_groupControl">
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          disabled={busyKey !== null}
                          onClick={() => {
                            void handleSessionAction(
                              `forget:path:${entry.target}`,
                              { kind: 'forget', targetKind: 'path', target: entry.target },
                              t('sec.session.removedOk', { target: entry.displayTarget }),
                              'session',
                            )
                          }}
                        >
                          {t('sec.session.remove')}
                        </button>
                      </div>
                    </div>
                  ))}
                  {rememberedHosts.map((entry) => (
                    <div key={`host:${entry.target}`} className="dsh_wb_subRow">
                      <div className="dsh_wb_subRowMain">
                        <div className="dsh_wb_subRowTitle">
                          <span className="dsh_wb_chip">{t('sec.session.hostLabel')}</span>
                          <span className="dsh_wb_mono">{entry.displayTarget}</span>
                        </div>
                      </div>
                      <div className="dsh_wb_groupControl">
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          disabled={busyKey !== null}
                          onClick={() => {
                            void handleSessionAction(
                              `forget:host:${entry.target}`,
                              { kind: 'forget', targetKind: 'host', target: entry.target },
                              t('sec.session.removedOk', { target: entry.displayTarget }),
                              'session',
                            )
                          }}
                        >
                          {t('sec.session.remove')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      {mode === 'personal' && (trustedPaths.length > 0 || trustedWorkspaceEnvs.length > 0 || trustedHosts.length > 0 || trustedNotice !== null) && (
        <div className="dsh_wb_group">
          <div className="dsh_wb_groupTitleRow">
            <h3 className="dsh_wb_groupTitle">{t('sec.trusted.title')}</h3>
            {(trustedPaths.length > 0 || trustedWorkspaceEnvs.length > 0 || trustedHosts.length > 0) && (
              <div className="dsh_wb_groupControl">
                <button
                  type="button"
                  className="dsh_wb_btn"
                  disabled={busyKey !== null}
                  onClick={() => {
                    void handleSessionAction('trusted:clear', { kind: 'clear-trusted' }, t('sec.trusted.cleared'), 'trusted')
                  }}
                >
                  {t('sec.session.clearAll')}
                </button>
              </div>
            )}
          </div>
          <div className="dsh_wb_groupCard">
            <div className="dsh_wb_groupRow is-col">
              <p className="dsh_wb_caption dsh_wb_captionFlat">{t('sec.trusted.hint')}</p>
              {trustedNotice !== null && (
                <div className={`dsh_wb_notice is-compact ${trustedNotice.isError ? 'is-err' : 'is-ok'}`} role={trustedNotice.isError ? 'alert' : 'status'}>
                  {trustedNotice.text}
                </div>
              )}
              {(trustedPaths.length > 0 || trustedWorkspaceEnvs.length > 0 || trustedHosts.length > 0) && (
                <div className="dsh_wb_subList">
                  {trustedWorkspaceEnvs.map((entry) => (
                    <div key={`trusted-ws:${entry.target}`} className="dsh_wb_subRow">
                      <div className="dsh_wb_subRowMain">
                        <div className="dsh_wb_subRowTitle">
                          <span className="dsh_wb_chip">{t('sec.trusted.workspaceEnvLabel')}</span>
                          <span className="dsh_wb_mono">{entry.displayTarget}</span>
                        </div>
                      </div>
                      <div className="dsh_wb_groupControl">
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          disabled={busyKey !== null}
                          onClick={() => {
                            void handleSessionAction(
                              `untrust:ws:${entry.target}`,
                              { kind: 'untrust', targetKind: 'workspace-env', target: entry.target },
                              t('sec.trusted.removedOk', { target: entry.displayTarget }),
                              'trusted',
                            )
                          }}
                        >
                          {t('sec.session.remove')}
                        </button>
                      </div>
                    </div>
                  ))}
                  {trustedPaths.map((entry) => (
                    <div key={`trusted-path:${entry.target}`} className="dsh_wb_subRow">
                      <div className="dsh_wb_subRowMain">
                        <div className="dsh_wb_subRowTitle">
                          <span className="dsh_wb_chip">{t('sec.session.pathLabel')}</span>
                          <span className="dsh_wb_mono">{entry.displayTarget}</span>
                        </div>
                      </div>
                      <div className="dsh_wb_groupControl">
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          disabled={busyKey !== null}
                          onClick={() => {
                            void handleSessionAction(
                              `untrust:path:${entry.target}`,
                              { kind: 'untrust', targetKind: 'path', target: entry.target },
                              t('sec.trusted.removedOk', { target: entry.displayTarget }),
                              'trusted',
                            )
                          }}
                        >
                          {t('sec.session.remove')}
                        </button>
                      </div>
                    </div>
                  ))}
                  {trustedHosts.map((entry) => (
                    <div key={`trusted-host:${entry.target}`} className="dsh_wb_subRow">
                      <div className="dsh_wb_subRowMain">
                        <div className="dsh_wb_subRowTitle">
                          <span className="dsh_wb_chip">{t('sec.session.hostLabel')}</span>
                          <span className="dsh_wb_mono">{entry.displayTarget}</span>
                        </div>
                      </div>
                      <div className="dsh_wb_groupControl">
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          disabled={busyKey !== null}
                          onClick={() => {
                            void handleSessionAction(
                              `untrust:host:${entry.target}`,
                              { kind: 'untrust', targetKind: 'host', target: entry.target },
                              t('sec.trusted.removedOk', { target: entry.displayTarget }),
                              'trusted',
                            )
                          }}
                        >
                          {t('sec.session.remove')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      {eventsBlock}
    </>
  )
}
