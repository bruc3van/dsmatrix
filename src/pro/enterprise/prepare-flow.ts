import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DesiredState, PublicKeyRecord } from '@dsmatrix/protocol'
import { cleanupPendingKnowledgeWipe } from '@dsmatrix/runtime-reconciler'
import { CredentialEncryptionError, DeviceKeyDecryptionError } from '../security/secret-codec.ts'
import type { CachedState, ControllerBaseDeps, Readiness, RetiredNotice } from './controller-types.ts'
import { isServerCacheUsableOffline } from './offline-policy.ts'
import { LOCAL_SESSION_FILE, SessionError, type ServerSession } from './server-session.ts'

export interface PrepareFlowDeps extends Pick<
  ControllerBaseDeps,
  | 'root'
  | 'options'
  | 'state'
  | 'zh'
  | 'active'
  | 'dshHome'
  | 'syncProblems'
  | 'isPersonalAllowed'
  | 'organizationName'
> {
  readonly backOnline: () => void
  readonly wentOffline: (error: unknown) => void
  readonly invalidSourceProblem: () => string
  readonly explainSyncFailure: (error: unknown) => string
  readonly readCache: () => CachedState | undefined
  readonly accept: (state: DesiredState, from: 'file' | 'server', envelope?: unknown) => 'accepted' | 'unchanged' | 'ignored'
  readonly readRetiredNotice: () => RetiredNotice | undefined
  readonly clearRetiredNotice: () => void
  readonly wipe: (reason: string, notice?: RetiredNotice) => Promise<void>
  readonly ensureSkillBundles: (state: DesiredState) => Promise<void>
  readonly syncEnterpriseTlsCa: (serverOrigin: string, keys: readonly PublicKeyRecord[]) => Promise<void>
  readonly openServerSession: () => Promise<ServerSession | undefined>
  readonly setLastCheckedAt: (at: number) => void
  readonly buildCredentialEncryptionReadiness: (
    error: CredentialEncryptionError,
    interactive: boolean,
    gateOverride?: { organization: string; server: string; personalAllowed: boolean },
  ) => Readiness
}

export function createPrepareFlow(deps: PrepareFlowDeps) {
  const {
    root,
    options,
    state: ctrl,
    zh,
    active,
    dshHome,
    syncProblems,
    isPersonalAllowed,
    organizationName,
    backOnline,
    wentOffline,
    invalidSourceProblem,
    explainSyncFailure,
    readCache,
    accept,
    readRetiredNotice,
    clearRetiredNotice,
    wipe,
    ensureSkillBundles,
    syncEnterpriseTlsCa,
    openServerSession,
    setLastCheckedAt,
    buildCredentialEncryptionReadiness,
  } = deps

  async function prepare(interactive: boolean, signal?: AbortSignal, prepareOptions?: { retryOnly?: boolean }): Promise<Readiness> {
    cleanupPendingKnowledgeWipe(dshHome())
    ctrl.localProblems = []
    ctrl.pluginProblems = []
    ctrl.lastPluginFailures = []
    ctrl.manualPluginErrors.clear()
    syncProblems()
    backOnline()
    if (ctrl.source.kind === 'personal' || !active()) return { kind: 'ready' }
    if (ctrl.source.kind === 'invalid') {
      return {
        kind: 'blocked',
        title: zh('企业配置无效', 'The organisation configuration is invalid'),
        reason: invalidSourceProblem(),
      }
    }
    if (ctrl.source.kind === 'file') {
      if (ctrl.source.state.wipe === true) {
        await wipe('the managed file asks for removal')
        return { kind: 'blocked', title: zh('此设备已停用', 'This device was retired'), reason: zh('IT 管理员已移除这台设备的企业配置。', 'Your IT administrator removed the organisation configuration from this device.') }
      }
      accept(ctrl.source.state, 'file')
      return { kind: 'ready' }
    }
    const organization = organizationName() ?? ctrl.source.enrollment.organization.name
    const personalAllowed = isPersonalAllowed()
    const gate = { organization, server: ctrl.source.enrollment.server, personalAllowed }
    const notice = readRetiredNotice()
    let signInReason = notice?.reason
    let signInReasonKind = notice?.kind
    let signInReasonCode = notice?.code
    if (!interactive && !existsSync(join(root, LOCAL_SESSION_FILE))) {
      return {
        kind: 'sign-in',
        ...gate,
        ...signInReason !== undefined && { reason: signInReason, reasonKind: signInReasonKind },
        ...signInReasonCode !== undefined && { reasonCode: signInReasonCode },
      }
    }
    const credentialEncryptionReadiness = (error: CredentialEncryptionError): Readiness =>
      buildCredentialEncryptionReadiness(error, interactive, gate)
    let current: ServerSession | undefined
    try {
      current = await openServerSession()
    } catch (error) {
      if (error instanceof CredentialEncryptionError) {
        return credentialEncryptionReadiness(error)
      }
      throw error
    }
    if (current === undefined) return { kind: 'ready' }
    let signedInThisCall = false
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!current.isSignedIn()) {
        if (!interactive || prepareOptions?.retryOnly === true) {
          return {
            kind: 'sign-in',
            ...gate,
            ...signInReason !== undefined && { reason: signInReason, reasonKind: signInReasonKind },
            ...signInReasonCode !== undefined && { reasonCode: signInReasonCode },
          }
        }
        try {
          await current.signIn(signal)
          signedInThisCall = true
          options.focusApp?.()
        } catch (error) {
          const reasonCode = error instanceof SessionError
            ? (error.kind === 'cancelled' ? 'cancelled' : error.code)
            : undefined
          return {
            kind: 'sign-in',
            ...gate,
            reason: error instanceof Error ? error.message : String(error),
            ...reasonCode !== undefined && { reasonCode },
          }
        }
      }
      try {
        const { state, envelope } = await current.fetchSignedDesiredState(signal)
        setLastCheckedAt(Date.now())
        if (state.wipe === true) {
          const reason = zh('你的账号或这台设备已被管理员停用，请联系 IT。', 'Your account or this device has been disabled by your administrator. Please contact IT.')
          await wipe('the server retired this device', { reason, kind: 'retired' })
          return { kind: 'blocked', title: zh('此设备已停用', 'This device was retired'), reason }
        }
        accept(state, 'server', envelope)
        await ensureSkillBundles(state)
        clearRetiredNotice()
        await syncEnterpriseTlsCa(ctrl.source.enrollment.server, ctrl.source.enrollment.keys)
        return { kind: 'ready' }
      } catch (error) {
        if (error instanceof DeviceKeyDecryptionError && interactive) {
          current.resetLocalCredentials()
          const next = buildCredentialEncryptionReadiness(error, true, gate)
          if (prepareOptions?.retryOnly === true || signedInThisCall) {
            return next
          }
          signInReason = next.kind === 'sign-in' ? next.reason : error.message
          continue
        }
        if (error instanceof CredentialEncryptionError) return credentialEncryptionReadiness(error)
        if (!(error instanceof SessionError)) throw error
        if (error.kind === 'cancelled') {
          return {
            kind: 'sign-in',
            ...gate,
            reason: error.message,
            reasonCode: 'cancelled',
          }
        }
        if (error.code === 'clock_skew') {
          if (!interactive) {
            const cached = readCache()
            const effectiveNow = error.serverTime !== undefined ? Math.max(Date.now(), error.serverTime) : Date.now()
            if (isServerCacheUsableOffline(cached, effectiveNow)) {
              wentOffline(error)
              return { kind: 'ready' }
            }
          }
          return {
            kind: 'sign-in',
            ...gate,
            reason: error.message,
            reasonKind: 'sign-in-required',
            reasonCode: 'clock_skew',
          }
        }
        if (error.kind === 'sign-in-required') {
          signInReason = error.message
          signInReasonKind = 'sign-in-required'
          signInReasonCode = error.code
          if (signedInThisCall || prepareOptions?.retryOnly === true) {
            return {
              kind: 'sign-in',
              ...gate,
              reason: signInReason,
              reasonKind: signInReasonKind,
              ...signInReasonCode !== undefined && { reasonCode: signInReasonCode },
            }
          }
          continue
        }
        if (error.kind === 'device-revoked') {
          await wipe('the server revoked this device', { reason: error.message, kind: 'retired', ...error.code !== undefined && { code: error.code } })
          return { kind: 'blocked', title: zh('此设备已停用', 'This device was retired'), reason: error.message }
        }
        const cached = readCache()
        if (isServerCacheUsableOffline(cached, Date.now())) {
          wentOffline(error)
          return { kind: 'ready' }
        }
        return {
          kind: 'blocked',
          title: zh('无法连接企业服务', 'Cannot reach the organisation server'),
          reason: explainSyncFailure(error),
          personalAllowed: isPersonalAllowed(),
        }
      }
    }
    return {
      kind: 'sign-in',
      ...gate,
      ...signInReason !== undefined && { reason: signInReason, reasonKind: signInReasonKind },
      ...signInReasonCode !== undefined && { reasonCode: signInReasonCode },
    }
  }

  return { prepare }
}
