import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { encodeQrMatrix, qrMatrixToSvgPath } from '@dsmatrix/protocol/qr-matrix'
import { ConfirmModal } from './ConfirmModal.tsx'
import type {
  DesktopBridge,
  PersonalImAccountView,
  PersonalImBindCodeView,
  PersonalImStatusView,
  PersonalWeixinQrSessionView,
  TranslateFn,
} from '../types.ts'

export interface PersonalImSectionProps {
  bridge: DesktopBridge
  t: TranslateFn
}

function formatCountdown(expiresAtMs: number, nowMs: number): string {
  const remaining = Math.max(0, Math.floor((expiresAtMs - nowMs) / 1000))
  const min = Math.floor(remaining / 60)
  const sec = remaining % 60
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

function formatImError(error: string | undefined, t: TranslateFn, fallbackKey: string): string {
  if (!error) return t(fallbackKey)
  const key = `wb.im.err.${error}`
  const translated = t(key)
  return translated === key ? error : translated
}

function formatProvider(provider: string, t: TranslateFn): string {
  const key = `wb.im.provider.${provider}`
  const translated = t(key)
  return translated === key ? provider : translated
}

function formatWeixinStatus(status: string, t: TranslateFn): string {
  const key = `wb.im.weixinStatus.${status}`
  const translated = t(key)
  return translated === key ? status : translated
}

function weixinStatusTone(status: string): string {
  if (status === 'connected') return 'is-ok'
  if (status === 'error' || status === 'disconnected') return 'is-err'
  if (status === 'connecting' || status === 'pending') return 'is-warn'
  return ''
}

export function PersonalImSection({ bridge, t }: PersonalImSectionProps) {
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)
  const [data, setData] = useState<PersonalImStatusView | null>(null)
  const [busy, setBusy] = useState<boolean>(false)
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null)
  const [bindCode, setBindCode] = useState<{ provider: string; info: PersonalImBindCodeView } | null>(null)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const [qrSession, setQrSession] = useState<PersonalWeixinQrSessionView | null>(null)
  const [qrStatus, setQrStatus] = useState<'pending' | 'scanned' | 'confirmed' | 'expired' | 'denied' | 'error'>('pending')
  const [qrError, setQrError] = useState<string | null>(null)
  const [unbindTarget, setUnbindTarget] = useState<PersonalImAccountView | null>(null)
  const mountedRef = useRef<boolean>(true)
  const qrSessionRef = useRef<PersonalWeixinQrSessionView | null>(qrSession)
  qrSessionRef.current = qrSession

  const qrRendered = useMemo<{ path: string; size: number }>(() => {
    const content = qrSession?.qrContent.trim() ?? ''
    if (content === '') return { path: '', size: 0 }
    try {
      const matrix = encodeQrMatrix(content)
      const rendered = qrMatrixToSvgPath(matrix, 4)
      return { path: rendered.pathData, size: rendered.size }
    } catch (_qrEncodeFailed) {
      // Fall back to error state if payload exceeds supported QR version capacity.
      return { path: '', size: 0 }
    }
  }, [qrSession?.qrContent])
  const qrRenderFailed = qrSession !== null && (qrRendered.path === '' || qrRendered.size <= 0)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const supported = typeof bridge.connection.enterprisePersonalIm === 'function'

  const loadStatus = useCallback(async () => {
    if (typeof bridge.connection.enterprisePersonalIm !== 'function') {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await bridge.connection.enterprisePersonalIm()
      if (!mountedRef.current) return
      if (!res.ok || res.im === undefined) {
        setError(formatImError(res.error, t, 'wb.im.loadFail'))
      } else {
        setData(res.im)
      }
    } catch (err) {
      if (!mountedRef.current) return
      setError(formatImError(err instanceof Error ? err.message : String(err), t, 'wb.im.loadFail'))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [bridge.connection, t])

  useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  const bindCodeExpiresMs = bindCode ? Date.parse(bindCode.info.expiresAt) : 0
  useEffect(() => {
    if (bindCode === null || !Number.isFinite(bindCodeExpiresMs)) return
    if (Date.now() >= bindCodeExpiresMs) {
      setNowMs(Date.now())
      return
    }
    const timer = setInterval(() => {
      const now = Date.now()
      setNowMs(now)
      if (now >= bindCodeExpiresMs) {
        clearInterval(timer)
      }
    }, 1000)
    return () => { clearInterval(timer) }
  }, [bindCode, bindCodeExpiresMs])

  useEffect(() => {
    if (
      qrSession === null
      || qrRenderFailed
      || qrStatus === 'confirmed'
      || qrStatus === 'expired'
      || qrStatus === 'denied'
      || qrStatus === 'error'
    ) return
    if (typeof bridge.connection.pollEnterpriseWeixinQr !== 'function') return
    let active = true
    let polling = false
    const timer = setInterval(() => {
      if (polling || !active) return
      polling = true
      void bridge.connection.pollEnterpriseWeixinQr?.(qrSession.sessionId).then((res) => {
        if (!active || !mountedRef.current) return
        if (!res.ok || res.result === undefined) {
          setQrStatus('error')
          setQrError(formatImError(res.error, t, 'wb.im.opFail'))
          return
        }
        const nextStatus = res.result.status
        setQrStatus(nextStatus)
        if (nextStatus === 'error') {
          setQrError(formatImError(res.result.error, t, 'wb.im.opFail'))
        } else if (nextStatus === 'denied') {
          setQrError(formatImError(res.result.reason, t, 'wb.im.weixinQrDenied'))
        } else if (nextStatus === 'confirmed') {
          setNotice({ text: t('wb.im.weixinQrConfirmed'), isError: false })
          setQrSession(null)
          void loadStatus()
        }
      }).catch((err: unknown) => {
        if (!active || !mountedRef.current) return
        setQrStatus('error')
        setQrError(formatImError(err instanceof Error ? err.message : String(err), t, 'wb.im.opFail'))
      }).finally(() => {
        polling = false
      })
    }, 2000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [bridge.connection, loadStatus, qrRenderFailed, qrSession, qrStatus, t])

  const handleStartWeixinQr = useCallback(async () => {
    if (typeof bridge.connection.startEnterpriseWeixinQr !== 'function') return
    setBusy(true)
    setNotice(null)
    setQrError(null)
    try {
      const res = await bridge.connection.startEnterpriseWeixinQr()
      if (!mountedRef.current) return
      if (!res.ok || res.session === undefined) {
        const msg = formatImError(res.error, t, 'wb.im.opFail')
        if (qrSessionRef.current !== null) {
          setQrStatus('error')
          setQrError(msg)
        } else {
          setNotice({ text: msg, isError: true })
        }
      } else {
        setQrSession(res.session)
        setQrStatus('pending')
      }
    } catch (err) {
      if (mountedRef.current) {
        const msg = formatImError(err instanceof Error ? err.message : String(err), t, 'wb.im.opFail')
        if (qrSessionRef.current !== null) {
          setQrStatus('error')
          setQrError(msg)
        } else {
          setNotice({ text: msg, isError: true })
        }
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [bridge.connection, t])

  const handleConfirmUnbind = useCallback(async () => {
    if (unbindTarget === null || typeof bridge.connection.unbindEnterpriseImAccount !== 'function') return
    setBusy(true)
    setNotice(null)
    try {
      const res = await bridge.connection.unbindEnterpriseImAccount(unbindTarget.id)
      if (!mountedRef.current) return
      if (!res.ok) {
        setNotice({ text: formatImError(res.error, t, 'wb.im.opFail'), isError: true })
      } else {
        setNotice({ text: t('wb.im.weixinUnbound'), isError: false })
        setUnbindTarget(null)
        await loadStatus()
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({ text: formatImError(err instanceof Error ? err.message : String(err), t, 'wb.im.opFail'), isError: true })
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [bridge.connection, loadStatus, t, unbindTarget])

  const handleQrConfirm = useCallback(() => {
    void handleStartWeixinQr()
  }, [handleStartWeixinQr])

  const handleQrCancel = useCallback(() => {
    if (busy) return
    setQrSession(null)
    setQrError(null)
  }, [busy])

  const handleUnbindConfirm = useCallback(() => {
    void handleConfirmUnbind()
  }, [handleConfirmUnbind])

  const handleUnbindCancel = useCallback(() => {
    if (!busy) setUnbindTarget(null)
  }, [busy])

  if (!supported) return null

  const handleGenerateBindCode = async (provider: string, accountId?: string) => {
    if (typeof bridge.connection.createEnterpriseImBindCode !== 'function') return
    setBusy(true)
    setNotice(null)
    try {
      const res = await bridge.connection.createEnterpriseImBindCode(provider, accountId)
      if (!mountedRef.current) return
      if (!res.ok || res.bindCode === undefined) {
        setNotice({ text: formatImError(res.error, t, 'wb.im.opFail'), isError: true })
      } else {
        setBindCode({ provider, info: res.bindCode })
        setNowMs(Date.now())
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({ text: formatImError(err instanceof Error ? err.message : String(err), t, 'wb.im.opFail'), isError: true })
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleCopyCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command)
      if (mountedRef.current) setNotice({ text: t('wb.im.copied'), isError: false })
    } catch (_clipboardDenied) {
      // Clipboard write may be unavailable in restricted contexts; command stays selectable.
      if (mountedRef.current) setNotice({ text: command, isError: false })
    }
  }

  const qrSvgPath = qrRendered.path
  const qrSvgSize = qrRendered.size

  const weixinAccounts = (data?.personalAccounts ?? []).filter((a) => a.provider === 'weixin')
  const anyEnabled = data !== null && (data.personalDmEnabled || data.personalWeixinEnabled || weixinAccounts.length > 0)

  return (
    <section className="dsh_wb_card">
      <div className="dsh_wb_flatRow">
        <div className="dsh_wb_imRowMain">
          <h2 className="dsh_wb_subhead">{t('wb.im.title')}</h2>
          <p className="dsh_wb_caption dsh_wb_captionFlat">{t('wb.im.subtitle')}</p>
        </div>
        <button type="button" className="dsh_wb_btn" disabled={busy || loading} onClick={() => { void loadStatus() }}>
          {t('wb.refresh')}
        </button>
      </div>

      {notice !== null && (
        <div className={`dsh_wb_notice ${notice.isError ? 'is-err' : 'is-ok'}`} role={notice.isError ? 'alert' : 'status'}>
          {notice.text}
        </div>
      )}

      {loading ? (
        <div className="dsh_wb_execSkeletonList" aria-busy="true">
          <div className="dsh_wb_execSkeletonLine" />
          <div className="dsh_wb_execSkeletonLine is-short" />
        </div>
      ) : error !== null ? (
        <div className="dsh_wb_execErrorRow">
          <span className="dsh_wb_caption is-err" role="alert">{error}</span>
          <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void loadStatus() }}>
            {t('wb.exec.retryBtn')}
          </button>
        </div>
      ) : !anyEnabled ? (
        <p className="dsh_wb_caption dsh_wb_captionFlat">{t('wb.im.disabledHint')}</p>
      ) : (
        <div className="dsh_wb_imGroup">
          <div className="dsh_wb_imRowMeta">
            {t(`wb.im.replyMode.${data.replyBodyMode}`)}
          </div>

          {data.personalDmEnabled && (
            <div className="dsh_wb_imGroup">
              <h3 className="dsh_wb_subhead">{t('wb.im.tenantBotsTitle')}</h3>
              {data.tenantBots.length === 0 ? (
                <p className="dsh_wb_caption dsh_wb_captionFlat">{t('wb.im.tenantBotsEmpty')}</p>
              ) : (
                <div className="dsh_wb_imList">
                  {data.tenantBots.map((bot) => (
                    <div key={bot.id} className="dsh_wb_imRow">
                      <div className="dsh_wb_imRowMain">
                        <div className="dsh_wb_imRowTitle">
                          <span>{bot.label}</span>
                          <span className="dsh_wb_tag">{formatProvider(bot.provider, t)}</span>
                          <span className={`dsh_wb_tag ${bot.identityMatched ? 'is-ok' : ''}`}>
                            {bot.identityMatched ? t('wb.im.matched') : t('wb.im.unmatched')}
                          </span>
                        </div>
                        {bot.identityMatched && (
                          <div className="dsh_wb_imRowMeta">{t('wb.im.matchedReadyHint')}</div>
                        )}
                      </div>
                      <div className="dsh_wb_imRowActions">
                        <button
                          type="button"
                          className={`dsh_wb_btn${bot.identityMatched ? ' is-ghost' : ''}`}
                          disabled={busy}
                          onClick={() => { void handleGenerateBindCode(bot.provider, bot.id) }}
                        >
                          {bot.identityMatched ? t('wb.im.regenerateBindCode') : t('wb.im.generateBindCode')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {bindCode !== null && (
                <div className="dsh_wb_imBindBox">
                  <div className="dsh_wb_imRowMeta">{t('wb.im.bindCodeHint')}</div>
                  <div className="dsh_wb_imBindCodeRow">
                    <span className="dsh_wb_imBindCodeText">{`/bind ${bindCode.info.code}`}</span>
                    <button
                      type="button"
                      className="dsh_wb_btn"
                      onClick={() => { void handleCopyCommand(`/bind ${bindCode.info.code}`) }}
                    >
                      {t('wb.im.copyCommand')}
                    </button>
                  </div>
                  <div className="dsh_wb_imRowMeta">
                    {Number.isFinite(bindCodeExpiresMs) && bindCodeExpiresMs > nowMs
                      ? t('wb.im.bindCodeCountdown', { time: formatCountdown(bindCodeExpiresMs, nowMs) })
                      : t('wb.im.bindCodeExpired')}
                  </div>
                </div>
              )}
            </div>
          )}

          {(data.personalWeixinEnabled || weixinAccounts.length > 0) && (
            <div className="dsh_wb_imGroup">
              <div className="dsh_wb_flatRow">
                <h3 className="dsh_wb_subhead">{t('wb.im.weixinTitle')}</h3>
                {data.personalWeixinEnabled && (
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    disabled={busy}
                    onClick={() => { void handleStartWeixinQr() }}
                  >
                    {weixinAccounts.length > 0 ? t('wb.im.weixinRebind') : t('wb.im.weixinStart')}
                  </button>
                )}
              </div>
              {weixinAccounts.length === 0 ? (
                <p className="dsh_wb_caption dsh_wb_captionFlat">{t('wb.im.weixinEmpty')}</p>
              ) : (
                <div className="dsh_wb_imList">
                  {weixinAccounts.map((acc) => (
                    <div key={acc.id} className="dsh_wb_imRow">
                      <div className="dsh_wb_imRowMain">
                        <div className="dsh_wb_imRowTitle">
                          <span>{acc.label}</span>
                          <span className={`dsh_wb_tag ${weixinStatusTone(acc.status)}`}>
                            {formatWeixinStatus(acc.status, t)}
                          </span>
                        </div>
                        {acc.lastError !== null && acc.lastError !== '' && (
                          <div className="dsh_wb_imRowMeta">{acc.lastError}</div>
                        )}
                      </div>
                      <div className="dsh_wb_imRowActions">
                        <button
                          type="button"
                          className="dsh_wb_btn is-danger"
                          disabled={busy}
                          onClick={() => { setUnbindTarget(acc) }}
                        >
                          {t('wb.im.weixinUnbind')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {qrSession !== null && (
        <ConfirmModal
          open={true}
          title={t('wb.im.weixinQrTitle')}
          detail={t('wb.im.weixinQrDesc')}
          confirmLabel={t('wb.im.weixinQrRefresh')}
          cancelLabel={t('wb.im.weixinQrClose')}
          hideConfirm={!qrRenderFailed && (qrStatus === 'pending' || qrStatus === 'scanned')}
          busy={busy}
          onConfirm={handleQrConfirm}
          onCancel={handleQrCancel}
        >
          <div className="dsh_wb_imQrWrap">
            {!qrRenderFailed ? (
              <div className="dsh_wb_imQrCanvas">
                <svg
                  className="dsh_wb_imQrSvg"
                  viewBox={`0 0 ${String(qrSvgSize)} ${String(qrSvgSize)}`}
                  role="img"
                  aria-label={t('wb.im.weixinQrTitle')}
                >
                  <path d={qrSvgPath} fill="currentColor" />
                </svg>
              </div>
            ) : (
              <div className="dsh_wb_caption is-err" role="alert">{t('wb.im.weixinQrRenderFail')}</div>
            )}
            {(!qrRenderFailed || qrError !== null) && (
              <div className="dsh_wb_imRowMeta" role="status">
                {qrStatus === 'scanned'
                  ? t('wb.im.weixinQrScanned')
                  : qrStatus === 'expired'
                    ? t('wb.im.weixinQrExpired')
                    : qrStatus === 'denied'
                      ? (qrError ?? t('wb.im.weixinQrDenied'))
                      : qrStatus === 'error'
                        ? (qrError ?? t('wb.im.opFail'))
                        : t('wb.im.weixinQrPending')}
              </div>
            )}
          </div>
        </ConfirmModal>
      )}

      <ConfirmModal
        open={unbindTarget !== null}
        title={t('wb.im.unbindConfirmTitle')}
        detail={t('wb.im.unbindConfirmDetail')}
        tone="danger"
        confirmLabel={t('wb.im.unbindConfirmAction')}
        cancelLabel={t('wb.exec.confirmBack')}
        busy={busy}
        onConfirm={handleUnbindConfirm}
        onCancel={handleUnbindCancel}
      />
    </section>
  )
}
