/**
 * Enterprise mode, as one object the main process consults.
 * @module dsmatrix/enterprise/controller
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type DesiredState, type StatusReport } from '@dsmatrix/protocol'
import type { ClientSettings } from '../client-settings.ts'
import { CredentialEncryptionError, DeviceKeyDecryptionError } from '../security/secret-codec.ts'
import { MANAGED_STATE_VARIABLE, type ManagedBootRequest } from './managed-boot.ts'
import { ENROLLMENT_FILE, loadManagedSource, type ManagedSource } from './managed-source.ts'
import {
  createOfflineBackoffController,
  explainEnterpriseJoinFailure,
  explainEnterpriseSyncFailure,
  formatErrorDetail,
  isServerCacheUsableOffline,
} from './offline-policy.ts'
import {
  LOCKED_OVERLAY_FILENAME,
  type PluginSyncFailure,
  type PluginSyncReport,
} from '@dsmatrix/runtime-reconciler'
import { createPluginRetryScheduler } from './plugin-scheduler.ts'
import { LOCAL_SESSION_FILE, ServerSession, SessionError } from './server-session.ts'
import { createWatchLoopRunner } from './watch-loop.ts'
import { createNodeCaFetch, removeUserEnterpriseCa } from './tls-ca.ts'
import { createControllerDiagnostics } from './controller-diagnostics.ts'
import {
  MAX_AUTO_PLUGIN_RETRIES,
  OFFLINE_RETRY_BASE_MS,
  OFFLINE_RETRY_MAX_MS,
  POLL_INTERVAL_MS,
  type CachedState,
  type CompanyMcpUpdate,
  type CompanyPluginBatchInstallResult,
  type CompanyPluginInstallResult,
  type CompanyPluginRemoveResult,
  type CompanyPluginView,
  type CompanySkillUpdate,
  type ControllerState,
  type EnterpriseOptions,
  type EnterpriseStatus,
  type JoinResult,
  type Readiness,
  type SyncOutcome,
} from './controller-types.ts'
import { createDenialUploader } from './denial-uploader.ts'
import {
  createJoinFlow,
  extractJoinAddressInput,
  parseJoinAddress,
  type JoinAddress,
  type JoinAddressProblem,
  type JoinCheck,
  type JoinPreviewResult,
} from './join-flow.ts'
import { createLocalApply } from './local-apply.ts'
import { createPluginCatalogOps } from './plugin-catalog-ops.ts'
import { createPrepareFlow } from './prepare-flow.ts'
import { createEnterpriseSessionRpc } from './session-rpc-proxy.ts'
import { createEnterpriseSyncPoller } from './sync-poller.ts'

export {
  extractJoinAddressInput,
  MANAGED_STATE_VARIABLE,
  MAX_AUTO_PLUGIN_RETRIES,
  OFFLINE_RETRY_BASE_MS,
  OFFLINE_RETRY_MAX_MS,
  parseJoinAddress,
  POLL_INTERVAL_MS,
  type CompanyMcpUpdate,
  type CompanyPluginBatchInstallResult,
  type CompanyPluginInstallResult,
  type CompanyPluginRemoveResult,
  type CompanyPluginView,
  type CompanySkillUpdate,
  type EnterpriseOptions,
  type EnterpriseStatus,
  type JoinAddress,
  type JoinAddressProblem,
  type JoinCheck,
  type JoinPreviewResult,
  type JoinResult,
  type Readiness,
}

export function createEnterpriseController(options: EnterpriseOptions) {
  const root = join(options.clientHome, 'enterprise')
  let source: ManagedSource = loadManagedSource(options.managedDir, root)
  /** Present when the person joined from settings; removing it is leaving. */
  const joinedPath = join(root, ENROLLMENT_FILE)
  let joined = source.kind === 'server' && source.joined === true
  const statePath = join(root, 'state.json')
  let cacheMemo: { stamp: string; value: CachedState } | undefined
  const retiredNoticePath = join(root, 'retired-notice.json')
  /** Present when the person chose personal mode on an enrolled machine that allows it. */
  const personalChoicePath = join(root, 'personal-mode.json')
  /** Dedicated read-only `--patch-file` overlay for enterprise locked settings. */
  const lockedOverlayFile = join(root, LOCKED_OVERLAY_FILENAME)
  // Server mode: synced DesiredState overrides enrollment default so IT can tighten or relax centrally.
  function isPersonalAllowed(cached?: CachedState): boolean {
    if (source.kind === 'file') return source.state.allowPersonal === true
    if (source.kind === 'server') {
      const state = cached !== undefined ? cached : readCache()
      if (state !== undefined && state.source === 'server' && state.state.allowPersonal !== undefined) {
        return state.state.allowPersonal === true
      }
      return joined || source.enrollment.allowPersonal === true
    }
    return false
  }
  // Switching either way restarts the client; refresh only before freeze / prepare.
  // Initialized right after `localApply` is wired so `readCache` is ready (no TDZ).
  let personalChosen = false
  /** Re-read enrollment after client-home migration or pre-boot onboarding join. Call only before freeze / prepare. */
  function reloadManagedSource(): void {
    source = loadManagedSource(options.managedDir, root)
    joined = source.kind === 'server' && source.joined === true
    cacheMemo = undefined
    personalChosen = isPersonalAllowed() && existsSync(personalChoicePath)
    session = undefined
    tlsCaSynced = false
  }
  let session: ServerSession | undefined
  let localProblems: string[] = []
  let pluginProblems: string[] = []
  let lastPluginFailures: PluginSyncFailure[] = []
  const manualPluginErrors = new Map<string, { message: string; retryable: boolean }>()
  let problems: string[] = []
  const syncProblems = (): void => {
    problems = [...localProblems, ...pluginProblems]
  }
  /** The newest revision whose local application finished, and whether it finished cleanly. */
  let lastApplication: { revision: number; applied: boolean } | undefined
  const pluginScheduler = createPluginRetryScheduler({
    maxAutoPluginRetries: options.maxAutoPluginRetries ?? MAX_AUTO_PLUGIN_RETRIES,
    pluginRetryBaseMs: options.pluginRetryBaseMs,
  })
  let lastPluginPolicyFingerprint = ''
  let beforeLaunchPluginSnapshot: { fingerprint: string; report: PluginSyncReport } | undefined
  const zh = (chinese: string, english: string): string => (options.chinese() ? chinese : english)

  const resetPluginRetryBudget = (): void => { pluginScheduler.reset() }
  const hasDuePluginRetry = (now: number): boolean => pluginScheduler.hasDue(now)

  function isAborted(signal?: AbortSignal): boolean {
    return signal?.aborted === true
  }

  const errorDetail = (error: unknown): string => formatErrorDetail(error)
  const hasUsableServerCache = (now = Date.now()): boolean => isServerCacheUsableOffline(readCache(), now)
  const explainSyncFailure = (error: unknown): string => explainEnterpriseSyncFailure(error, zh)
  const explainJoinFailure = (error: unknown): string => explainEnterpriseJoinFailure(error, zh)

  function invalidSourceProblem(): string {
    const detail = source.kind === 'invalid' ? source.file + ' ' + source.reason : ''
    return zh(
      '企业配置文件无效，客户端不会应用它。请联系管理员/IT 修复或重新下发配置。',
      'The organisation configuration file is invalid and will not be applied. Contact your administrator/IT to fix or redistribute it.')
      + (detail === '' ? '' : ' (' + detail + ')')
  }

  let lastCheckedAt: number | undefined
  let pollTimer: NodeJS.Timeout | undefined
  let activityTimer: NodeJS.Timeout | undefined
  let pollTick: ((forceReconcile?: boolean) => Promise<SyncOutcome>) | undefined
  let activeTickPromise: Promise<SyncOutcome> | undefined
  let watchLoopPromise: Promise<void> | undefined
  let activeActivityReportPromise: Promise<void> | undefined
  let activeAgentRuntimeReportPromise: Promise<void> | undefined
  // denialUploadInFlight/Pending live inside denialUploader
  let joinInFlight = false
  let applyQueue: Promise<unknown> = Promise.resolve()
  let screenLocked = false
  let suspended = false
  let lastInteractionAt = 0
  let lastActivityReportedAt = 0

  const offlineBackoff = createOfflineBackoffController({
    zh,
    isStopped: () => stopped,
    triggerPoll: () => { void pollTick?.() },
    hasPollTick: () => pollTick !== undefined,
    onBackOnline: () => { resetPluginRetryBudget() },
    onStatusChanged: options.onStatusChanged,
    offlineRetryBaseMs: options.offlineRetryBaseMs ?? OFFLINE_RETRY_BASE_MS,
    offlineRetryMaxMs: options.offlineRetryMaxMs ?? OFFLINE_RETRY_MAX_MS,
  })
  const watchRunner = createWatchLoopRunner({
    isStopped: () => stopped,
    isRetired: () => isRetiredOrRetiring(),
    getServerSession: () => serverSession(),
    getCachedRevision: () => readCache()?.state.revision,
    isOffline: () => offlineBackoff.isOffline(),
    hasUsableServerCache: (now) => hasUsableServerCache(now),
    zh,
    triggerMissingSession: () => triggerMissingSession(),
    onDeviceKeyDecryptionError: (error) => triggerDeviceKeyDecryptionError(error),
    onBackOnline: () => { backOnline() },
    onWentOffline: (error) => { wentOffline(error) },
    onChecked: (at) => { lastCheckedAt = at },
    uploadDenials: () => uploadDenials(),
    watchMinIntervalMs: options.watchMinIntervalMs,
    offlineRetryBaseMs: options.offlineRetryBaseMs ?? OFFLINE_RETRY_BASE_MS,
    offlineRetryMaxMs: options.offlineRetryMaxMs ?? OFFLINE_RETRY_MAX_MS,
  })

  function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = applyQueue.then(fn, fn)
    applyQueue = next.then(() => undefined, () => undefined)
    return next
  }

  function clearPollingTimers(): void {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
    if (activityTimer !== undefined) {
      clearInterval(activityTimer)
      activityTimer = undefined
    }
    offlineBackoff.clearTimer()
  }

  function stop(): void {
    stopped = true
    clearPollingTimers()
    watchRunner.abort()
  }

  async function waitIdle(): Promise<void> {
    for (let round = 0; round < 10; round += 1) {
      const pending: Array<Promise<unknown>> = [applyQueue]
      if (watchLoopPromise !== undefined) pending.push(watchLoopPromise)
      if (activeTickPromise !== undefined) pending.push(activeTickPromise)
      if (activeActivityReportPromise !== undefined) pending.push(activeActivityReportPromise)
      if (activeAgentRuntimeReportPromise !== undefined) pending.push(activeAgentRuntimeReportPromise)
      const activeDenialUpload = denialUploader.getInFlight()
      if (activeDenialUpload !== undefined) pending.push(activeDenialUpload)
      if (retirementState.kind === 'retiring') pending.push(retirementState.promise)
      await Promise.allSettled(pending)
      if (
        watchLoopPromise === undefined
        && activeTickPromise === undefined
        && activeActivityReportPromise === undefined
        && activeAgentRuntimeReportPromise === undefined
        && denialUploader.getInFlight() === undefined
        && retirementState.kind !== 'retiring'
      ) {
        return
      }
    }
  }

  function noteUserActivity(): void {
    lastInteractionAt = Date.now()
  }

  function setScreenLocked(locked: boolean): void {
    screenLocked = locked
    if (!locked) lastInteractionAt = Date.now()
  }

  function setSuspended(value: boolean): void {
    suspended = value
  }
  let stopped = false
  let tlsCaSynced = false
  const skillBlobsDir = join(root, 'skill-blobs')
  const ctrlState: ControllerState = {
    get source() { return source },
    set source(value) { source = value },
    get joined() { return joined },
    set joined(value) { joined = value },
    get personalChosen() { return personalChosen },
    set personalChosen(value) { personalChosen = value },
    get session() { return session },
    set session(value) { session = value },
    get cacheMemo() { return cacheMemo },
    set cacheMemo(value) { cacheMemo = value },
    get localProblems() { return localProblems },
    set localProblems(value) { localProblems = value },
    get pluginProblems() { return pluginProblems },
    set pluginProblems(value) { pluginProblems = value },
    get lastPluginFailures() { return lastPluginFailures },
    set lastPluginFailures(value) { lastPluginFailures = value },
    manualPluginErrors,
    get problems() { return problems },
    set problems(value) { problems = value },
    get lastApplication() { return lastApplication },
    set lastApplication(value) { lastApplication = value },
    get lastPluginPolicyFingerprint() { return lastPluginPolicyFingerprint },
    set lastPluginPolicyFingerprint(value) { lastPluginPolicyFingerprint = value },
    get beforeLaunchPluginSnapshot() { return beforeLaunchPluginSnapshot },
    set beforeLaunchPluginSnapshot(value) { beforeLaunchPluginSnapshot = value },
    get tlsCaSynced() { return tlsCaSynced },
    set tlsCaSynced(value) { tlsCaSynced = value },
    get stopped() { return stopped },
    set stopped(value) { stopped = value },
    get joinInFlight() { return joinInFlight },
    set joinInFlight(value) { joinInFlight = value },
  }
  let onRetiredCallback: ((readiness: Readiness) => void) | undefined
  type RetirementMachineState =
    | { readonly kind: 'active' }
    | { readonly kind: 'retiring'; readonly token: symbol; readonly promise: Promise<void> }
    | { readonly kind: 'retired' }
  let retirementState: RetirementMachineState = { kind: 'active' }
  const isRetiredOrRetiring = (): boolean => retirementState.kind !== 'active'
  const awaitRetiringIfAny = async (): Promise<void> => {
    if (retirementState.kind === 'retiring') await retirementState.promise
  }
  const finishRetiring = (token: symbol, failed: boolean): void => {
    if (retirementState.kind === 'retiring' && retirementState.token === token) {
      retirementState = failed ? { kind: 'active' } : { kind: 'retired' }
    }
  }
  let lastReportedAgentRuntimeJson = ''
  let reportingAgentRuntime = false
  let pendingAgentRuntimeReport = false

  const retireOnce = async (run: () => Promise<void>): Promise<void> => {
    if (retirementState.kind === 'retired') return
    if (retirementState.kind === 'retiring') {
      await retirementState.promise
      return
    }
    if (stopped) return
    const token = Symbol('retire')
    let failed = false
    clearPollingTimers()
    watchRunner.abort()
    const promise = Promise.resolve().then(async () => {
      try {
        await run()
      } catch (error) {
        failed = true
        options.log('[enterprise] retirement handler failed: ' + errorDetail(error))
      } finally {
        finishRetiring(token, failed)
      }
    })
    retirementState = { kind: 'retiring', token, promise }
    await promise
  }

  const triggerTerminalSessionError = (error: SessionError): Promise<void> => {
    const callback = onRetiredCallback
    if (callback === undefined || source.kind !== 'server' || !active()) return Promise.resolve()
    const enrollment = source.enrollment
    return retireOnce(async () => {
      watchRunner.abort()
      if (error.kind === 'device-revoked') {
        await wipe('the server revoked this device', { reason: error.message, kind: 'retired', ...error.code !== undefined && { code: error.code } })
        callback({ kind: 'blocked', title: zh('此设备已停用', 'This device was retired'), reason: error.message })
      } else {
        writeRetiredNotice(error.message, 'sign-in-required', error.code)
        callback({
          kind: 'sign-in',
          organization: organizationName() ?? enrollment.organization.name,
          server: enrollment.server,
          personalAllowed: isPersonalAllowed(),
          reason: error.message,
          reasonKind: 'sign-in-required',
          ...error.code !== undefined && { reasonCode: error.code },
        })
      }
    })
  }

  const triggerMissingSession = (fallbackReason?: string): Promise<void> => {
    const callback = onRetiredCallback
    if (callback === undefined || source.kind !== 'server' || !active() || stopped) return Promise.resolve()
    const enrollment = source.enrollment
    const notice = readRetiredNotice()
    const reason = notice?.reason ?? fallbackReason ?? zh('登录状态已失效，请重新登录。', 'Your sign-in is no longer valid. Sign in again.')
    const reasonCode = notice?.code
    return retireOnce(async () => {
      watchRunner.abort()
      if (notice?.kind === 'retired') {
        callback({ kind: 'blocked', title: zh('此设备已停用', 'This device was retired'), reason })
        return
      }
      callback({
        kind: 'sign-in',
        organization: organizationName() ?? enrollment.organization.name,
        server: enrollment.server,
        personalAllowed: isPersonalAllowed(),
        reason,
        reasonKind: 'sign-in-required',
        ...reasonCode !== undefined && { reasonCode },
      })
    })
  }

  const triggerDeviceKeyDecryptionError = (error: DeviceKeyDecryptionError): Promise<void> => {
    const callback = onRetiredCallback
    if (callback === undefined || source.kind !== 'server' || !active() || stopped) return Promise.resolve()
    return retireOnce(async () => {
      watchRunner.abort()
      callback(buildCredentialEncryptionReadiness(error, false))
    })
  }

  async function runAuthenticatedSessionCall<T>(notSignedInMessage: string, work: (current: ServerSession) => Promise<T>): Promise<T> {
    const current = serverSession()
    if (!active() || current === undefined) {
      throw new SessionError('sign-in-required', notSignedInMessage, { httpStatus: 401, code: 'unauthorized' })
    }
    if (!current.isSignedIn()) {
      void triggerMissingSession()
      throw new SessionError('sign-in-required', notSignedInMessage, { httpStatus: 401, code: 'unauthorized' })
    }
    try {
      return await work(current)
    } catch (error) {
      if (error instanceof DeviceKeyDecryptionError) {
        void triggerDeviceKeyDecryptionError(error)
      } else if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
        void triggerTerminalSessionError(error)
      }
      throw error
    }
  }

  const wentOffline = (error: unknown): void => { offlineBackoff.wentOffline(error) }
  const backOnline = (): void => { offlineBackoff.backOnline() }
  /** The problems to show and report, led by the outage when there is one. */
  function knownProblems(): string[] {
    const reason = offlineBackoff.reason()
    return reason === undefined ? problems : [reason, ...problems]
  }

  function active(): boolean { return source.kind !== 'personal' && !personalChosen }
  function dshHome(): string { return join(root, 'dsh') }

  function serverSession(): ServerSession | undefined {
    return source.kind === 'server' ? session : undefined
  }

  async function openServerSession(): Promise<ServerSession | undefined> {
    if (session !== undefined || source.kind !== 'server') return serverSession()
    const { enrollment } = source
    const secrets = await options.secrets()
    const ca = options.fetchImpl === undefined ? activeEnterpriseCa() : undefined
    session ??= new ServerSession({
      enrollment,
      home: root,
      secrets,
      openBrowser: options.openBrowser,
      clientVersion: options.clientVersion,
      chinese: options.chinese,
      deviceKind: () => (options.desktopNodeOptions?.().computerNodeMode === true ? 'computer_node' : 'desktop'),
      fetchImpl: options.fetchImpl ?? (ca !== undefined ? createNodeCaFetch(ca.pem) : undefined),
      callbackPage: callbackPage(),
    })
    return session
  }

  function callbackPage() {
    return {
      done: zh('登录成功', 'Signed in'),
      doneDetail: zh('DSMatrix 已回到前台，可以关闭这个页面了。', 'DSMatrix is back in front. You can close this tab.'),
      failed: zh('登录没有完成', 'Sign-in did not complete'),
      failedDetail: zh('请回到 DSMatrix 重新登录。', 'Return to DSMatrix and sign in again.'),
      working: zh('正在完成登录…', 'Finishing sign-in…'),
      workingDetail: zh('正在确认账号并登记这台设备，请稍候。', 'Confirming your account and enrolling this device…'),
      lang: zh('zh-CN', 'en'),
    }
  }


  const localApply = createLocalApply({
    root,
    statePath,
    retiredNoticePath,
    personalChoicePath,
    lockedOverlayFile,
    skillBlobsDir,
    options,
    state: ctrlState,
    pluginScheduler,
    zh,
    errorDetail,
    active,
    dshHome,
    serverSession,
    currentDeviceId,
    syncProblems,
    runSerialized,
    stop,
    report,
    triggerTerminalSessionError,
    uploadDenials: () => uploadDenials(),
    getDenialUploadInFlight: () => denialUploader.getInFlight(),
  })
  const {
    readCache,
    accept,
    readRetiredNotice,
    writeRetiredNotice,
    clearRetiredNotice,
    wipe,
    activeEnterpriseCa,
    managedUpdateTrust,
    syncEnterpriseTlsCa,
    applyLocalFiles,
    reapplyLocalFiles,
    ensureSkillBundles,
    resolveHostedPluginRegistries,
    applyLive,
    repairLocalDrift,
  } = localApply
  personalChosen = isPersonalAllowed() && existsSync(personalChoicePath)

  const denialUploader = createDenialUploader({
    options,
    state: ctrlState,
    errorDetail,
    dshHome,
    serverSession,
    triggerTerminalSessionError,
  })
  const { uploadDenials } = denialUploader

  const pluginCatalog = createPluginCatalogOps({
    options,
    state: ctrlState,
    pluginScheduler,
    zh,
    active,
    dshHome,
    serverSession,
    syncProblems,
    runSerialized,
    checkNow: () => syncPoller.checkNow(),
    report,
    runAuthenticatedSessionCall,
    triggerMissingSession,
    triggerTerminalSessionError,
    readCache,
  })
  const {
    companySkills,
    setCompanySkill,
    companyMcps,
    setCompanyMcp,
    companyPlugins,
    installCompanyPlugin,
    removeCompanyPlugin,
    installAllPendingPlugins,
  } = pluginCatalog

  const joinFlow = createJoinFlow({
    root,
    joinedPath,
    personalChoicePath,
    options,
    state: ctrlState,
    zh,
    isAborted,
    errorDetail,
    explainJoinFailure,
    callbackPage,
    isPersonalAllowed,
    organizationName,
    clearRetiredNotice,
    activeEnterpriseCa,
  })
  const {
    previewJoinOrganisation,
    joinOrganisation,
    buildCredentialEncryptionReadiness,
  } = joinFlow

  const sessionRpc = createEnterpriseSessionRpc({
    zh,
    active,
    serverSession,
    triggerMissingSession,
    triggerTerminalSessionError,
    runAuthenticatedSessionCall,
  })
  const {
    companyQuotas,
    companyAccount,
    revokeOwnDevice,
    changeOwnPassword,
    companySkillSubmissions,
    submitCompanySkill,
    withdrawCompanySkillSubmission,
    getPreferences,
    updatePreferences,
    listSessionCatalog,
    syncSessionCatalog,
    syncPersonalSchedules,
    syncPersonalScheduleChunk,
    listComputerNodes,
    listSchedules,
    updateComputerNode,
    getWorkspace,
    getPersonalIm,
    createPersonalImBindCode,
    startPersonalWeixinQr,
    pollPersonalWeixinQr,
    unbindPersonalImAccount,
    listRuns,
    getRunDetail,
    createRun,
    cancelRun,
    emergencyStopDeviceRuns,
    pollDeviceRun,
    heartbeatDeviceRun,
    postDeviceRunEvents,
    completeDeviceRun,
    uploadDeviceRunArtifact,
    downloadDeviceRunInputAttachment,
    fetchSkillBundle,
    requestVncTicket,
    downloadRunArtifact,
    listApprovals,
    createApproval,
    getApproval,
    decideApproval,
    uploadApprovalScreenshot,
    fetchApprovalScreenshotDataUrl,
  } = sessionRpc

  const { prepare } = createPrepareFlow({
    root,
    options,
    state: ctrlState,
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
    setLastCheckedAt: (at) => { lastCheckedAt = at },
    buildCredentialEncryptionReadiness,
  })

  /** The launcher request for a managed spawn, or undefined in personal mode. */
  function launchRequest(): string | undefined {
    if (!active() || (source.kind !== 'file' && source.kind !== 'server')) return undefined
    if (readCache() === undefined) return undefined
    const policyPluginAvailable = options.policyPluginAvailable()
    const request: ManagedBootRequest = {
      home: dshHome(),
      clientHome: options.clientHome,
      statePath,
      lockedOverlayPath: lockedOverlayFile,
      ...source.kind === 'server' && {
        serverUrl: source.enrollment.server,
        enrollmentKeys: source.enrollment.keys,
        organizationId: source.enrollment.organization.id,
      },
      ...policyPluginAvailable && { policyPluginAvailable: true },
    }
    return JSON.stringify(request)
  }

  async function report(state: DesiredState, result: 'applied' | 'partial' | 'failed'): Promise<void> {
    const current = serverSession()
    if (current === undefined) return
    const agentRuntime = options.agentRuntimeReport?.()
    const agentRuntimeJson = agentRuntime !== undefined ? JSON.stringify(agentRuntime) : ''
    const statusReport: StatusReport = {
      revision: state.revision,
      result,
      problems: knownProblems().slice(0, 20),
      clientVersion: options.clientVersion,
      appliedAt: new Date().toISOString(),
      ...options.dshVersion() !== undefined && { dshVersion: options.dshVersion() },
      ...agentRuntime !== undefined && { agentRuntime },
    }
    try {
      await current.reportStatus(statusReport)
      if (agentRuntimeJson !== '') lastReportedAgentRuntimeJson = agentRuntimeJson
    } catch (error) {
      if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
        void triggerTerminalSessionError(error)
      }
      options.log('[enterprise] status report failed: ' + (error instanceof Error ? error.message : String(error)))
    }
  }

  function reportAgentRuntimeChange(): void {
    if (stopped || source.kind !== 'server' || !active()) return
    const cached = readCache()
    if (cached === undefined) return
    const agentRuntime = options.agentRuntimeReport?.()
    if (agentRuntime === undefined) return
    if (agentRuntime.pythonKind === 'installing' || agentRuntime.integrity === 'checking') return
    const json = JSON.stringify(agentRuntime)
    if (json === lastReportedAgentRuntimeJson) return
    if (reportingAgentRuntime) {
      pendingAgentRuntimeReport = true
      return
    }
    reportingAgentRuntime = true
    const currentReport = report(cached.state, problems.length === 0 ? 'applied' : 'partial').finally(() => {
      if (activeAgentRuntimeReportPromise === currentReport) {
        activeAgentRuntimeReportPromise = undefined
      }
      reportingAgentRuntime = false
      if (pendingAgentRuntimeReport) {
        pendingAgentRuntimeReport = false
        reportAgentRuntimeChange()
      }
    })
    activeAgentRuntimeReportPromise = currentReport
  }

  const syncPoller = createEnterpriseSyncPoller({
    root,
    options,
    state: ctrlState,
    zh,
    active,
    dshHome,
    serverSession,
    knownProblems,
    invalidSourceProblem,
    syncProblems,
    runSerialized,
    isRetiredOrRetiring: () => isRetiredOrRetiring(),
    awaitRetiringIfAny,
    retireOnce,
    setRetirementActive: () => { retirementState = { kind: 'active' } },
    setOnRetiredCallback: (cb) => { onRetiredCallback = cb },
    getOnRetiredCallback: () => onRetiredCallback,
    getLastCheckedAt: () => lastCheckedAt,
    setLastCheckedAt: (at) => { lastCheckedAt = at },
    getScreenLocked: () => screenLocked,
    getSuspended: () => suspended,
    getLastInteractionAt: () => lastInteractionAt,
    getLastActivityReportedAt: () => lastActivityReportedAt,
    setLastActivityReportedAt: (at) => { lastActivityReportedAt = at },
    getPollTimer: () => pollTimer,
    setPollTimer: (t) => { pollTimer = t },
    setActivityTimer: (t) => { activityTimer = t },
    getPollTick: () => pollTick,
    setPollTick: (fn) => { pollTick = fn },
    getActiveTickPromise: () => activeTickPromise,
    setActiveTickPromise: (p) => { activeTickPromise = p },
    getWatchLoopPromise: () => watchLoopPromise,
    setWatchLoopPromise: (p) => { watchLoopPromise = p },
    getActiveActivityReportPromise: () => activeActivityReportPromise,
    setActiveActivityReportPromise: (p) => { activeActivityReportPromise = p },
    resetPluginRetryBudget,
    hasDuePluginRetry,
    hasUsableServerCache,
    isOffline: () => offlineBackoff.isOffline(),
    wentOffline,
    backOnline,
    triggerMissingSession,
    triggerTerminalSessionError,
    triggerDeviceKeyDecryptionError,
    readCache,
    accept,
    wipe,
    syncEnterpriseTlsCa,
    ensureSkillBundles,
    resolveHostedPluginRegistries,
    applyLocalFiles,
    applyLive,
    repairLocalDrift,
    watchLoop: (tick, onTerminalError) => watchRunner.run(tick, onTerminalError),
  })
  const { beforeLaunch, afterRuntimeReady, startPolling, checkNow } = syncPoller

  /** Enterprise mode fixes how the runtime is chosen and where its data lives. */
  function overlaySettings(settings: ClientSettings): ClientSettings {
    return settings
  }

  function organizationName(cached: CachedState | undefined = readCache()): string | undefined {
    if (source.kind === 'server') {
      return cached !== undefined && cached.state.organization.id === source.enrollment.organization.id
        ? cached.state.organization.name
        : source.enrollment.organization.name
    }
    return source.kind === 'file' ? source.state.organization.name : undefined
  }

  const { status, diagnostics } = createControllerDiagnostics({
    options,
    state: ctrlState,
    active,
    dshHome,
    isPersonalAllowed,
    organizationName,
    readCache,
    knownProblems,
    invalidSourceProblem,
    isOffline: () => offlineBackoff.isOffline(),
    getLastCheckedAt: () => lastCheckedAt,
    personalOption,
    activeEnterpriseCa,
  })

  /** The organisation's skill library as this person sees it (server mode, or read-only list in file mode). */

  async function signOut(): Promise<void> {
    stop()
    if (source.kind !== 'server') return
    let current: ServerSession | undefined
    if (existsSync(join(root, LOCAL_SESSION_FILE))) {
      try {
        current = await openServerSession()
      } catch (error) {
        if (!(error instanceof CredentialEncryptionError)) throw error
        current = undefined
      }
    } else {
      current = serverSession()
    }
    if (current !== undefined) await current.leave().catch(() => undefined)
    await wipe(joined ? 'the person left the organisation' : 'the person signed out')
    session = undefined
    if (joined) {
      rmSync(joinedPath, { force: true })
      rmSync(personalChoicePath, { force: true })
      removeUserEnterpriseCa(root)
      options.onTlsCaChanged?.(undefined)
    }
  }

  function managedUpdates(): DesiredState['updates'] | undefined {
    if (!active()) return undefined
    const cached = readCache()
    if (cached !== undefined) return cached.state.updates
    // File-mode documents are already on disk; the first session has no cache yet.
    return source.kind === 'file' ? source.state.updates : undefined
  }

  function managedPlugins(): DesiredState['plugins'] | undefined {
    if (!active()) return undefined
    const cached = readCache()
    if (cached !== undefined) return cached.state.plugins
    return source.kind === 'file' ? source.state.plugins : undefined
  }

  function agentRuntimePolicy(): DesiredState['agentRuntime'] | undefined {
    if (!active()) return undefined
    const cached = readCache()
    if (cached !== undefined) return cached.state.agentRuntime
    return source.kind === 'file' ? source.state.agentRuntime : undefined
  }

  /** Enterprise mode defaults to bundled for consistent Python and office libraries; personal mode defaults to local-first. */
  function pythonMode(): 'bundled' | 'local-first' {
    if (!active()) return 'local-first'
    return agentRuntimePolicy()?.python ?? 'bundled'
  }

  /** The organisation's name when this machine lets the person opt out to personal mode. */
  function personalOption(): string | undefined {
    if (!isPersonalAllowed()) return undefined
    return organizationName()
  }

  /**
   * Switch modes on an enrolled machine that allows it. The caller restarts:
   * which runtime, data home and policy apply is decided once at start-up.
   * The organisation's data home is left as it is, so coming back is quick.
   */
  async function choosePersonal(personal: boolean): Promise<boolean> {
    if (!isPersonalAllowed()) return false
    if (personal) {
      // Tell the console, so the device does not just look abandoned. Best effort.
      const current = serverSession()
      if (current?.isSignedIn() === true) {
        await Promise.race([
          current.sendAudit([{ at: new Date().toISOString(), action: 'mode.personal' }]).catch(() => undefined),
          new Promise(resolve => setTimeout(resolve, 5_000)),
        ])
      }
      mkdirSync(root, { recursive: true, mode: 0o700 })
      writeFileSync(personalChoicePath, JSON.stringify({ chosenAt: new Date().toISOString() }) + '\n', { mode: 0o600 })
    } else {
      rmSync(personalChoicePath, { force: true })
    }
    return true
  }

  /** The usage limits applying to this person (server mode, signed in). */

  function currentDeviceId(): string | undefined {
    return serverSession()?.deviceId()
  }

  function trustedKeys(): Array<{ keyId: string; publicKey: string }> {
    return source.kind === 'server' ? source.enrollment.keys : []
  }

  function serverUrl(): string | undefined {
    return source.kind === 'server' ? source.enrollment.server : undefined
  }

  function resetLocalCredentials(): void {
    session?.resetLocalCredentials()
    session = undefined
    rmSync(join(root, LOCAL_SESSION_FILE), { force: true })
    rmSync(join(root, 'device.json'), { force: true })
    clearRetiredNotice()
    localProblems = []
    syncProblems()
    options.onStatusChanged?.()
  }

  function needsStartupSecrets(): boolean {
    return active() && source.kind === 'server' && existsSync(join(root, LOCAL_SESSION_FILE))
  }

  return {
    get source() { return source },
    reloadManagedSource, active, dshHome, needsStartupSecrets, resetLocalCredentials, lockedOverlayPath: () => lockedOverlayFile, skillBlobsDir: () => skillBlobsDir, prepare, launchRequest, afterRuntimeReady, startPolling, checkNow,
    noteUserActivity, setScreenLocked, setSuspended,
    overlaySettings, status, diagnostics, signOut, previewJoinOrganisation, joinOrganisation, companySkills, setCompanySkill, companyMcps, setCompanyMcp, companyPlugins, installCompanyPlugin, removeCompanyPlugin, installAllPendingPlugins, companyQuotas,
    companyAccount, revokeOwnDevice, changeOwnPassword, companySkillSubmissions, submitCompanySkill, withdrawCompanySkillSubmission,
    getPreferences, updatePreferences, listSessionCatalog, syncSessionCatalog, syncPersonalSchedules, syncPersonalScheduleChunk,
    listComputerNodes, listSchedules, updateComputerNode, getWorkspace,
    getPersonalIm, createPersonalImBindCode, startPersonalWeixinQr, pollPersonalWeixinQr, unbindPersonalImAccount,
    listRuns, getRunDetail, createRun, cancelRun, emergencyStopDeviceRuns,
    pollDeviceRun, heartbeatDeviceRun, postDeviceRunEvents, completeDeviceRun, uploadDeviceRunArtifact, downloadDeviceRunInputAttachment, fetchSkillBundle, requestVncTicket, downloadRunArtifact, reapplyLocalFiles,
    listApprovals, createApproval, getApproval, decideApproval, uploadApprovalScreenshot, fetchApprovalScreenshotDataUrl, currentDeviceId, trustedKeys, serverUrl,
    managedUpdates, managedPlugins, managedUpdateTrust, activeEnterpriseCa, agentRuntimePolicy, pythonMode, reportAgentRuntimeChange, personalOption, choosePersonal, beforeLaunch,
    currentDesiredState: () => readCache()?.state,
    branding: () => (personalChosen || source.kind === 'personal' ? undefined : readCache()?.state.branding),
    stop,
    waitIdle,
  }
}

export type EnterpriseController = ReturnType<typeof createEnterpriseController>
