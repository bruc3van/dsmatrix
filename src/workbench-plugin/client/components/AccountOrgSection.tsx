import { useCallback, useState } from 'react'
import { partitionAccountDevices } from '../shared/workbench-helpers.ts'
import type { ConnectionStatus, DesktopBridge, EnterpriseAccountOverview, TranslateFn } from '../types.ts'
import { ConfirmModal } from './ConfirmModal.tsx'
import { LocalExecutionModeSection } from './LocalExecutionModeSection.tsx'

export interface PersonalOrgSectionProps {
  status: ConnectionStatus
  t: TranslateFn
  bridge: DesktopBridge
}

export function PersonalOrgSection({ status, t, bridge }: PersonalOrgSectionProps) {
  const [joinUrl, setJoinUrl] = useState('')
  const [joinBusy, setJoinBusy] = useState(false)
  const [joinNote, setJoinNote] = useState<{ text: string; isError: boolean } | null>(null)
  const [joinPreview, setJoinPreview] = useState<{
    input: string
    organization: string
    server: string
    check: { checked: boolean; plainHttp: boolean }
    confirmationToken?: string
  } | null>(null)
  const [leaveOrgModalOpen, setLeaveOrgModalOpen] = useState(false)
  const [leaveBusy, setLeaveBusy] = useState(false)
  const [returnBusy, setReturnBusy] = useState(false)

  const ent = status.enterprise
  const offerOrg = ent !== undefined && ent.mode === 'personal' && ent.available !== undefined

  const completeJoin = useCallback(async (targetInput: string, confirmed: boolean, confirmationToken?: string): Promise<void> => {
    setJoinBusy(true)
    setJoinNote({ text: t('set.org.joining'), isError: false })
    try {
      const res = await bridge.connection.joinOrganisation(
        targetInput,
        confirmed
          ? { confirmed: true, ...(confirmationToken !== undefined ? { confirmationToken } : {}) }
          : undefined,
      )
      if (!res.saved) {
        if (res.cancelled === true) {
          setJoinNote(null)
          return
        }
        throw new Error(res.error ?? 'Failed to join')
      }
      setJoinNote(null)
    } catch (err) {
      setJoinNote({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      setJoinBusy(false)
    }
  }, [bridge, t])

  const handleJoin = async (): Promise<void> => {
    if (typeof bridge.connection.previewJoinOrganisation !== 'function') {
      await completeJoin(joinUrl, false)
      return
    }
    const submittedUrl = joinUrl
    setJoinBusy(true)
    setJoinNote(null)
    try {
      const preview = await bridge.connection.previewJoinOrganisation(submittedUrl)
      if (!preview.ok || preview.organization === undefined || preview.server === undefined || preview.check === undefined) {
        throw new Error(preview.error ?? 'Failed to join')
      }
      setJoinPreview({
        input: submittedUrl,
        organization: preview.organization.name,
        server: preview.server,
        check: preview.check,
        ...(preview.confirmationToken !== undefined ? { confirmationToken: preview.confirmationToken } : {}),
      })
      setJoinBusy(false)
    } catch (err) {
      setJoinNote({ text: err instanceof Error ? err.message : String(err), isError: true })
      setJoinBusy(false)
    }
  }

  const handleCancelJoin = useCallback(() => {
    setJoinPreview(null)
  }, [])

  const handleConfirmJoin = useCallback(() => {
    if (joinPreview === null) return
    const targetInput = joinPreview.input
    const token = joinPreview.confirmationToken
    setJoinPreview(null)
    void completeJoin(targetInput, true, token)
  }, [completeJoin, joinPreview])

  const handleCancelLeaveOrg = useCallback(() => {
    setLeaveOrgModalOpen(false)
  }, [])

  const handleReturnToOrganisation = useCallback(async (): Promise<void> => {
    if (returnBusy || leaveBusy) return
    setReturnBusy(true)
    setJoinNote(null)
    try {
      const res = await bridge.connection.enterpriseAction('use-organisation')
      if (!res.ok) {
        setJoinNote({ text: res.error ?? 'Operation failed', isError: true })
      }
    } catch (err) {
      setJoinNote({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      setReturnBusy(false)
    }
  }, [bridge, leaveBusy, returnBusy])

  const handleConfirmLeaveOrg = useCallback(() => {
    setLeaveBusy(true)
    void bridge.connection.enterpriseAction('sign-out-confirmed').then(
      (res) => {
        if (!res.ok) {
          setJoinNote({ text: res.error ?? 'Operation failed', isError: true })
        }
      },
      (err: unknown) => {
        setJoinNote({ text: err instanceof Error ? err.message : String(err), isError: true })
      },
    ).finally(() => {
      setLeaveBusy(false)
      setLeaveOrgModalOpen(false)
    })
  }, [bridge])

  return (
    <>
      <div className="dsh_wb_group">
        <h2 className="dsh_wb_groupTitle">{t('set.org.title')}</h2>
        <div className="dsh_wb_groupCard">
          {offerOrg ? (
            <div className="dsh_wb_groupRow is-col">
              <div className="dsh_wb_groupRowInner">
                <div className="dsh_wb_groupMain">
                  <div className="dsh_wb_groupLabel">{t('set.org.returnTitle', { org: ent.available ?? '' })}</div>
                  <div className="dsh_wb_groupHint">{t('set.org.joinDesc')}</div>
                </div>
                <div className="dsh_wb_groupControl">
                  <button
                    type="button"
                    className="dsh_wb_btn is-primary"
                    disabled={leaveBusy || returnBusy}
                    onClick={() => { void handleReturnToOrganisation() }}
                  >
                    {t('set.org.returnBtn')}
                  </button>
                  {ent.joined === true && (
                    <button
                      type="button"
                      className="dsh_wb_btn is-danger"
                      disabled={leaveBusy || returnBusy}
                      onClick={() => { setLeaveOrgModalOpen(true) }}
                    >
                      {t('set.org.leaveBtn')}
                    </button>
                  )}
                </div>
              </div>
              {joinNote !== null && (
                <div className={`dsh_wb_notice ${joinNote.isError ? 'is-err' : ''}`} role={joinNote.isError ? 'alert' : 'status'}>
                  {joinNote.text}
                </div>
              )}
            </div>
          ) : (
            <div className="dsh_wb_groupRow is-col">
              <div className="dsh_wb_groupMain">
                <div className="dsh_wb_groupLabel">{t('set.org.joinHeading')}</div>
                <div className="dsh_wb_groupHint">{t('set.org.joinDesc')}</div>
              </div>
              <div className="dsh_wb_fieldRow dsh_wb_fieldRowFull">
                <input
                  type="text"
                  spellCheck={false}
                  className="dsh_wb_input"
                  value={joinUrl}
                  disabled={joinBusy || joinPreview !== null}
                  placeholder={t('set.org.joinPlaceholder')}
                  onChange={(event) => { setJoinUrl(event.target.value) }}
                />
                <button
                  type="button"
                  className="dsh_wb_btn is-primary"
                  disabled={joinBusy}
                  onClick={() => { void handleJoin() }}
                >
                  {joinBusy ? t('set.org.joining') : t('set.org.joinBtnFull')}
                </button>
              </div>
              {joinNote !== null && (
                <div className={`dsh_wb_notice ${joinNote.isError ? 'is-err' : ''}`} role={joinNote.isError ? 'alert' : 'status'}>
                  {joinNote.text}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <ConfirmModal
        open={joinPreview !== null}
        eyebrow={t('modal.join.eyebrow')}
        title={t('modal.join.title', { org: joinPreview?.organization ?? '' })}
        badge={joinPreview?.server}
        detail={joinPreview === null
          ? ''
          : t('modal.join.detail', {
            server: joinPreview.server,
            security: !joinPreview.check.checked
              ? t('modal.join.secUnchecked')
              : joinPreview.check.plainHttp
                ? t('modal.join.secPlainHttp')
                : t('modal.join.secHttps'),
          })}
        confirmLabel={t('modal.join.confirm')}
        cancelLabel={t('modal.cancel')}
        busy={joinBusy}
        onCancel={handleCancelJoin}
        onConfirm={handleConfirmJoin}
      />

      <ConfirmModal
        open={leaveOrgModalOpen}
        tone="danger"
        eyebrow={t('modal.leave.eyebrow')}
        title={t('modal.leave.title', { org: ent?.available ?? '' })}
        detail={t('modal.leave.detail')}
        confirmLabel={t('modal.leave.confirm')}
        cancelLabel={t('modal.cancel')}
        busy={leaveBusy}
        onCancel={handleCancelLeaveOrg}
        onConfirm={handleConfirmLeaveOrg}
      />
    </>
  )
}

export interface EnterpriseAccountOrgSectionProps {
  status: ConnectionStatus
  account: EnterpriseAccountOverview | null
  accountLoading: boolean
  accountError: string | null
  chinese: boolean
  t: TranslateFn
  actionBusy: boolean
  bridge?: DesktopBridge
  onRefreshStatus?: () => Promise<void>
  onAction: (action: 'use-personal' | 'sign-out' | 'sign-out-confirmed') => Promise<void>
  onRevokeDevice?: (id: string) => Promise<{ ok: boolean; error?: string }>
  onChangePassword?: (payload: { currentPassword: string; newPassword: string }) => Promise<{ ok: boolean; error?: string }>
}

function formatTime(value: number | string | undefined, chinese: boolean): string {
  if (value === undefined) return '—'
  try {
    return new Date(value).toLocaleString(chinese ? 'zh-CN' : 'en-US')
  } catch {
    return String(value)
  }
}

function formatPlatform(platform: string, arch: string): string {
  const os = platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : platform === 'linux' ? 'Linux' : platform
  return arch !== '' ? `${os} (${arch})` : os
}

export function EnterpriseAccountOrgSection({
  status,
  account,
  accountLoading,
  accountError,
  chinese,
  t,
  actionBusy,
  bridge,
  onRefreshStatus,
  onAction,
  onRevokeDevice,
  onChangePassword,
}: EnterpriseAccountOrgSectionProps) {
  const [signOutModalOpen, setSignOutModalOpen] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [deviceNote, setDeviceNote] = useState<{ text: string; isError: boolean } | null>(null)

  const [pwdOpen, setPwdOpen] = useState(false)
  const [currentPwd, setCurrentPwd] = useState('')
  const [nextPwd, setNextPwd] = useState('')
  const [confirmPwd, setConfirmPwd] = useState('')
  const [pwdBusy, setPwdBusy] = useState(false)
  const [pwdNote, setPwdNote] = useState<{ text: string; isError: boolean } | null>(null)

  const ent = status.enterprise
  const handleCancelSignOut = useCallback(() => {
    setSignOutModalOpen(false)
  }, [])
  const handleConfirmSignOut = useCallback(() => {
    setSignOutModalOpen(false)
    void onAction('sign-out-confirmed')
  }, [onAction])

  if (ent === undefined || ent.mode === 'personal') return null

  const isWebManaged = ent.webManaged === true || status.runtimeEnvironment === 'web_managed'
  const isWebRuntime = isWebManaged || status.runtimeEnvironment === 'web_cli'
  const isDesktop = !isWebRuntime
  const hasAccount = account !== null && account !== undefined
  const canChangePassword = ent.mode === 'server' && hasAccount && account.user?.hasPassword === true && onChangePassword !== undefined
  const partitionedDevices = hasAccount && Array.isArray(account.devices) ? partitionAccountDevices(account.devices) : null

  const handleRevoke = async (id: string): Promise<void> => {
    if (onRevokeDevice === undefined || revokingId !== null) return
    setRevokingId(id)
    setDeviceNote(null)
    try {
      const res = await onRevokeDevice(id)
      if (!res.ok) throw new Error(res.error ?? 'Failed to remove device')
      setDeviceNote({ text: t('wb.overview.deviceRevoked'), isError: false })
    } catch (error) {
      setDeviceNote({ text: error instanceof Error ? error.message : String(error), isError: true })
    } finally {
      setRevokingId(null)
    }
  }

  const handlePasswordSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (onChangePassword === undefined || pwdBusy) return
    if (nextPwd !== confirmPwd) {
      setPwdNote({ text: t('wb.password.mismatch'), isError: true })
      return
    }
    if (nextPwd.length < 8 || nextPwd.length > 128 || !/[A-Za-z]/.test(nextPwd) || !/\d/.test(nextPwd)) {
      setPwdNote({ text: t('wb.password.tooShort'), isError: true })
      return
    }
    setPwdBusy(true)
    setPwdNote(null)
    try {
      const res = await onChangePassword({ currentPassword: currentPwd, newPassword: nextPwd })
      if (!res.ok) throw new Error(res.error ?? 'Password change failed')
      setCurrentPwd('')
      setNextPwd('')
      setConfirmPwd('')
      setPwdOpen(false)
      setPwdNote({ text: t('wb.password.changedOk'), isError: false })
    } catch (error) {
      setPwdNote({ text: error instanceof Error ? error.message : String(error), isError: true })
    } finally {
      setPwdBusy(false)
    }
  }

  return (
    <>
      <div className="dsh_wb_group">
        <h2 className="dsh_wb_groupTitle">{t('wb.overview.actionsCard')}</h2>
        <div className="dsh_wb_groupCard">
          <div className="dsh_wb_cardSection">
            <dl className="dsh_wb_facts">
              <dt>{t('wb.overview.orgName')}</dt>
              <dd>{ent.organization ?? t('wb.defaultOrg')}</dd>
              {ent.user !== undefined && (
                <>
                  <dt>{t('wb.overview.user')}</dt>
                  <dd>{ent.user}</dd>
                </>
              )}
              {ent.mode === 'server' && (
                <>
                  <dt>{t('wb.overview.profiles')}</dt>
                  <dd>
                    {hasAccount && Array.isArray(account.profiles) && account.profiles.length > 0 ? (
                      <div className="dsh_wb_chips">
                        {account.profiles.map(p => (
                          <span key={p.id} className="dsh_wb_chip">{p.name}</span>
                        ))}
                      </div>
                    ) : accountLoading
                      ? t('wb.kpi.loading')
                      : accountError !== null
                        ? '—'
                        : t('wb.overview.noProfiles')}
                  </dd>
                </>
              )}
            </dl>
          </div>
          {!isWebManaged && ent.personalAllowed === true && (
            <div className="dsh_wb_groupRow dsh_wb_rowTopBorder">
              <div className="dsh_wb_groupMain">
                <div className="dsh_wb_groupLabel">{t('wb.account.personalTitle')}</div>
                <div className="dsh_wb_groupHint">{t('wb.account.personalHint')}</div>
              </div>
              <div className="dsh_wb_groupControl">
                <button
                  type="button"
                  className="dsh_wb_btn"
                  disabled={actionBusy}
                  onClick={() => { void onAction('use-personal') }}
                >
                  {t('wb.overview.usePersonal')}
                </button>
              </div>
            </div>
          )}
          {isWebManaged && (
            <div className="dsh_wb_groupRow dsh_wb_rowTopBorder">
              <div className="dsh_wb_groupMain">
                <div className="dsh_wb_groupHint">{t('wb.account.webManagedNote')}</div>
              </div>
            </div>
          )}
        </div>
      </div>

      {ent.mode === 'server' && isDesktop && ent.user !== undefined && bridge !== undefined && onRefreshStatus !== undefined && (
        <LocalExecutionModeSection
          status={status}
          t={t}
          bridge={bridge}
          onRefreshStatus={onRefreshStatus}
        />
      )}

      {ent.mode === 'server' && !hasAccount && !accountLoading && accountError !== null && (
        <div className="dsh_wb_notice is-err" role="alert">
          {t('wb.overview.accountLoadFailed', { error: accountError })}
        </div>
      )}

      {ent.mode === 'server' && hasAccount && partitionedDevices !== null && (
        <>
          <div className="dsh_wb_group">
            <div className="dsh_wb_groupTitleRow">
              <h2 className="dsh_wb_groupTitle">{t('wb.overview.devicesCard')}</h2>
              <span className="dsh_wb_badge">
                {account.deviceLimit.max > 0
                  ? t('wb.overview.devicesLimit', {
                      count: partitionedDevices.quotaDeviceCount,
                      max: account.deviceLimit.max,
                    })
                  : t('wb.overview.devicesUnlimited', { count: partitionedDevices.localDevices.length })}
              </span>
            </div>
            <div className="dsh_wb_groupCard">
              <div className="dsh_wb_cardSection">
                {account.deviceLimit.max > 0 && (
                  <div className="dsh_wb_groupHint dsh_wb_noticeBottom">{t('wb.overview.devicesQuotaNote')}</div>
                )}
                {deviceNote !== null && (
                  <div className={`dsh_wb_notice is-compact dsh_wb_noticeBottom ${deviceNote.isError ? 'is-err' : 'is-ok'}`}>
                    {deviceNote.text}
                  </div>
                )}
                {partitionedDevices.localDevices.length === 0 ? (
                  <div className="dsh_wb_groupHint">{t('wb.overview.devicesEmpty')}</div>
                ) : (
                  <div className="dsh_wb_subList dsh_wb_fullWidth">
                    {partitionedDevices.localDevices.map((dev) => {
                      const kind = dev.deviceKind ?? 'desktop'
                      return (
                        <div key={dev.id} className="dsh_wb_subRow">
                          <div className="dsh_wb_subRowMain">
                            <div className="dsh_wb_subRowTitle">
                              <span>{dev.hostname || dev.id}</span>
                              <span className="dsh_wb_badge">{t(`wb.overview.deviceKind.${kind}`)}</span>
                              {dev.current && <span className="dsh_wb_badge is-ok">{t('wb.overview.deviceCurrent')}</span>}
                            </div>
                            <div className="dsh_wb_groupHint">
                              {formatPlatform(dev.platform, dev.arch)}
                              {dev.clientVersion !== '' ? ` · v${dev.clientVersion}` : ''}
                              {' · '}
                              {t('wb.overview.deviceLastSeen', { time: formatTime(dev.lastSeenAt, chinese) })}
                            </div>
                          </div>
                          {!dev.current && onRevokeDevice !== undefined && (
                            <button
                              type="button"
                              className="dsh_wb_btn is-danger"
                              disabled={revokingId !== null}
                              onClick={() => { void handleRevoke(dev.id) }}
                            >
                              {revokingId === dev.id ? t('wb.overview.deviceRevoking') : t('wb.overview.deviceRevoke')}
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>

          {partitionedDevices.cloudWorkspaces.length > 0 && (
            <div className="dsh_wb_group">
              <div className="dsh_wb_groupTitleRow">
                <h2 className="dsh_wb_groupTitle">{t('wb.overview.cloudWorkspacesCard')}</h2>
                <span className="dsh_wb_badge">{partitionedDevices.cloudWorkspaces.length}</span>
              </div>
              <div className="dsh_wb_groupCard">
                <div className="dsh_wb_cardSection">
                  <div className="dsh_wb_subList dsh_wb_fullWidth">
                    {partitionedDevices.cloudWorkspaces.map((ws) => (
                      <div key={ws.id} className="dsh_wb_subRow">
                        <div className="dsh_wb_subRowMain">
                          <div className="dsh_wb_subRowTitle">
                            <span>{ws.hostname || ws.id}</span>
                            <span className="dsh_wb_badge">{t('wb.overview.deviceKind.web_managed')}</span>
                            {ws.current && <span className="dsh_wb_badge is-ok">{t('wb.overview.deviceCurrent')}</span>}
                          </div>
                          <div className="dsh_wb_groupHint">
                            {formatPlatform(ws.platform, ws.arch)}
                            {ws.clientVersion !== '' ? ` · v${ws.clientVersion}` : ''}
                            {' · '}
                            {t('wb.overview.deviceLastSeen', { time: formatTime(ws.lastSeenAt, chinese) })}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          <div className="dsh_wb_group">
            <h2 className="dsh_wb_groupTitle">{t('wb.password.cardTitle')}</h2>
            <div className="dsh_wb_groupCard">
              <div className="dsh_wb_groupRow is-col">
                {pwdNote !== null && (
                  <div className={`dsh_wb_notice is-compact ${pwdNote.isError ? 'is-err' : 'is-ok'}`}>
                    {pwdNote.text}
                  </div>
                )}
                {!canChangePassword ? (
                  <div className="dsh_wb_groupHint">{t('wb.password.ssoOnlyNote')}</div>
                ) : !pwdOpen ? (
                  <div className="dsh_wb_groupRowInner">
                    <div className="dsh_wb_groupMain">
                      <div className="dsh_wb_groupLabel">{t('wb.password.changeBtn')}</div>
                      <div className="dsh_wb_groupHint">{t('wb.password.hint')}</div>
                    </div>
                    <div className="dsh_wb_groupControl">
                      <button type="button" className="dsh_wb_btn" onClick={() => { setPwdOpen(true); setPwdNote(null) }}>
                        {t('wb.password.changeBtn')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <form onSubmit={(event) => { void handlePasswordSubmit(event) }} className="dsh_wb_formStack">
                    <input
                      type="password"
                      className="dsh_wb_input"
                      autoComplete="current-password"
                      placeholder={t('wb.password.current')}
                      value={currentPwd}
                      onChange={(event) => { setCurrentPwd(event.target.value) }}
                      required
                    />
                    <input
                      type="password"
                      className="dsh_wb_input"
                      autoComplete="new-password"
                      placeholder={t('wb.password.next')}
                      value={nextPwd}
                      onChange={(event) => { setNextPwd(event.target.value) }}
                      required
                    />
                    <input
                      type="password"
                      className="dsh_wb_input"
                      autoComplete="new-password"
                      placeholder={t('wb.password.confirm')}
                      value={confirmPwd}
                      onChange={(event) => { setConfirmPwd(event.target.value) }}
                      required
                    />
                    <div className="dsh_wb_groupHint">{t('wb.password.hint')}</div>
                    <div className="dsh_wb_actionRow">
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        disabled={pwdBusy}
                        onClick={() => {
                          setCurrentPwd('')
                          setNextPwd('')
                          setConfirmPwd('')
                          setPwdOpen(false)
                          setPwdNote(null)
                        }}
                      >
                        {t('wb.password.cancelBtn')}
                      </button>
                      <button type="submit" className="dsh_wb_btn is-primary" disabled={pwdBusy}>
                        {pwdBusy ? t('wb.password.saving') : t('wb.password.submitBtn')}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </div>
          </div>
        </>
      )}

      {!isWebRuntime && ent.mode === 'server' && (
        <div className="dsh_wb_group">
          <h2 className="dsh_wb_groupTitle">{t('wb.overview.dangerCard')}</h2>
          <div className="dsh_wb_groupCard">
            <div className="dsh_wb_groupRow">
              <div className="dsh_wb_groupMain">
                <div className="dsh_wb_groupLabel">
                  {ent.joined === true ? t('wb.account.leaveTitle') : t('wb.account.signOutTitle')}
                </div>
                <div className="dsh_wb_groupHint">
                  {ent.joined === true ? t('wb.account.leaveHint') : t('wb.account.signOutHint')}
                </div>
              </div>
              <div className="dsh_wb_groupControl">
                <button
                  type="button"
                  className="dsh_wb_btn is-danger"
                  disabled={actionBusy}
                  onClick={() => { setSignOutModalOpen(true) }}
                >
                  {ent.joined === true ? t('wb.overview.leaveOrg') : t('wb.overview.signOut')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {!isWebRuntime && ent.mode === 'server' && (
        <ConfirmModal
          open={signOutModalOpen}
          tone="danger"
          eyebrow={ent.joined === true ? t('modal.leave.eyebrow') : t('modal.signOut.eyebrow')}
          title={ent.joined === true
            ? t('modal.leave.title', { org: ent.organization ?? ent.available ?? '' })
            : t('modal.signOut.title', { org: ent.organization ?? ent.available ?? '' })}
          detail={ent.joined === true ? t('modal.leave.detail') : t('modal.signOut.detail')}
          confirmLabel={ent.joined === true ? t('modal.leave.confirm') : t('modal.signOut.confirm')}
          cancelLabel={t('modal.cancel')}
          busy={actionBusy}
          onCancel={handleCancelSignOut}
          onConfirm={handleConfirmSignOut}
        />
      )}
    </>
  )
}
