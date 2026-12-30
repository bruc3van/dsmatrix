/**
 * Enterprise mode, as one object the main process consults.
 *
 * Personal mode is the absence of a managed source, and in that case every
 * method here is inert: the client behaves exactly as before. With a source:
 *
 * - the runtime always runs from the bundled DSH (the version IT tested) in a
 *   separate data home under the client's own directory, so organisation
 *   data never mixes with personal data and signing out can remove it;
 * - connection, runtime-source and data-environment settings are fixed;
 * - before each launch the accepted desired state is cached and the launcher
 *   applies it to the profile; after the runtime is up, plugin packages are
 *   synchronised and (server mode) the result is reported;
 * - in server mode the document is re-fetched every few minutes and applied
 *   live; a cached document keeps working offline within its grace period.
 * @module dsmatrix/enterprise/controller
 */

import { createHash, randomBytes, type X509Certificate } from 'node:crypto'
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { API, canonicalJson, ENROLLMENT_SCHEMA, isLoopbackHost, keyFingerprint, MAX_SKILL_BUNDLE_BYTES, normalizeKeyFingerprint, parseAndValidateCaPem, validateDesiredState, verifyDocument, verifyEnterpriseTlsCaBundle, type ApprovalRequestRecord, type AuditEventInput, type ClientAccountOverview, type ClientSkillSubmission, type CompanyMcpServer, type CompanyPluginItem, type CompanySkill, type ComputerNodeRecord, type CreateApprovalRequestInput, type CreateMemberRunRequest, type DecideApprovalRequestInput, type DesiredState, type DeviceAgentRuntimeReport, type EnterpriseBranding, type PersonalScheduleSyncChunkRequest, type PersonalScheduleSyncChunkResponse, type PersonalScheduleSyncRequest, type PersonalScheduleSyncResponse, type PublicKeyRecord, type QuotaListResponse, type SessionCatalogEntry, type SessionCatalogEntryInput, type StatusReport, type UserPreferencesPayload, type UserPreferencesResponse } from '@dsmatrix/protocol'
import { writeAtomicFile } from '../atomic-file.ts'
import { PLUGIN_MARKET_BUNDLE } from '../bundled-market/index.ts'
import type { ClientSettings } from '../client-settings.ts'
import type { DiagnosticsSyncRecord } from '../diagnostics/types.ts'
import { CredentialEncryptionError, DeviceKeyDecryptionError, MacKeychainAccessError } from '../security/secret-codec.ts'
import { readJsonCapped } from './bounded-fetch.ts'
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
  applyDesiredState,
  cleanupPendingKnowledgeWipe,
  DENIAL_LOG_FILE,
  DESKTOP_PROFILE,
  installSinglePlugin,
  isPluginPolicySatisfied,
  KNOWLEDGE_WIPE_PENDING_FILE,
  LOCKED_OVERLAY_FILENAME,
  planPluginSync,
  pluginRegistries,
  readLocalInstalledPlugins,
  readManagedSeededPlugins,
  redactMarketTokens,
  removeManagedConfiguration,
  removeManagedPlugins,
  removeSinglePlugin,
  syncManagedPluginsDetailed,
  type PluginCommandRunner,
  type PluginSyncFailure,
  type PluginSyncReport,
} from '@dsmatrix/runtime-reconciler'
import { createPluginRetryScheduler, pluginPolicyFingerprint } from './plugin-scheduler.ts'
import { discoverServer, LOCAL_SESSION_FILE, ServerSession, SessionError, type SecretCodec } from './server-session.ts'
import { createWatchLoopRunner } from './watch-loop.ts'
import {
  createNodeCaFetch,
  ENTERPRISE_CA_FILE,
  fetchSignedTlsCaUntrusted,
  isTlsCertificateError,
  removeUserEnterpriseCa,
  resolveActiveEnterpriseCa,
  writeUserEnterpriseCa,
  type ActiveEnterpriseCa,
  type EnterpriseCaChange,
} from './tls-ca.ts'

export { MANAGED_STATE_VARIABLE }

/** How often server mode asks for a newer document. */
export const POLL_INTERVAL_MS = 5 * 60 * 1000
/** Initial delay before retrying synchronisation after going offline. */
export const OFFLINE_RETRY_BASE_MS = 10_000
/** Maximum delay between synchronisation retries while offline (< 2 min recovery). */
export const OFFLINE_RETRY_MAX_MS = 30_000
/** Maximum automatic retries for transient plugin installation failures per policy revision. */
export const MAX_AUTO_PLUGIN_RETRIES = 3

export type Readiness =
  | { kind: 'ready' }
  | { kind: 'sign-in'; organization: string; server: string; personalAllowed: boolean; reason?: string; reasonKind?: 'retired' | 'sign-in-required'; reasonCode?: string }
  | { kind: 'blocked'; title: string; reason: string; personalAllowed?: boolean; recoverableDeviceKey?: boolean }

interface CachedState { receivedAt: number; source: 'file' | 'server'; state: DesiredState; contentHash?: string; envelope?: unknown }

type SyncOutcome = 'unavailable' | 'failed' | 'unchanged' | 'applied' | 'partial'

export interface EnterpriseOptions {
  clientHome: string
  managedDir: string
  clientVersion: string
  chinese: () => boolean
  /** Whether the unified workbench/policy plugin is present in this build. */
  policyPluginAvailable(): boolean
  /** Whether the bundled enterprise-host plugin is present in this build. */
  enterpriseHostPluginAvailable?(): boolean
  /** Desktop computer-node / remote-dispatch mode toggle from client settings. */
  desktopNodeOptions?(): { readonly allowRemoteDispatch: boolean; readonly computerNodeMode: boolean }
  secrets(): SecretCodec | Promise<SecretCodec>
  openBrowser: (url: string) => Promise<void>
  /** Bring the client back in front once the browser sign-in has finished. */
  focusApp?(): void
  /** Run `dsh <args>` with the runtime that is serving, for plugin installation. */
  runPluginCommand: PluginCommandRunner
  /** The bundled runtime version, for status reports. */
  dshVersion(): string | undefined
  /** Sanitised local Agent Python runtime summary for device status reports. */
  agentRuntimeReport?(): DeviceAgentRuntimeReport | undefined
  /** Override poll / offline-retry intervals in tests. */
  pollIntervalMs?: number
  watchMinIntervalMs?: number
  offlineRetryBaseMs?: number
  offlineRetryMaxMs?: number
  pluginRetryBaseMs?: number
  maxAutoPluginRetries?: number
  /** Query OS user-idle duration (seconds) for session idle-timeout heartbeats. */
  systemIdleSeconds?: () => number
  /** Query whether the OS session is currently locked. */
  isSystemLocked?: () => boolean
  /** Override periodic activity heartbeat interval in tests. */
  activityIntervalMs?: number
  /** Notifies the host shell when organisation status, policy, or branding changes. */
  onStatusChanged?: () => void
  /** Called before wiping managed files on sign-out, remote revocation, or file wipe. */
  beforeWipe?(): Promise<void>
  /** Override HTTP transport for organisation API calls (e.g. Electron net.fetch). */
  fetchImpl?: typeof fetch
  /** Override untrusted bootstrap fetch for /v1/tls-ca (e.g. proxy-aware Electron session request). */
  fetchTlsCaUntrusted?: (serverOrigin: string, timeoutMs?: number) => Promise<{ status: number; body?: unknown }>
  /** Notifies the host shell when the active enterprise custom CA changes. */
  onTlsCaChanged?: (state: EnterpriseCaChange | undefined) => void
  /** Temporarily trusts a verified enterprise CA during the self-service join flow. */
  withTrialTlsCa?: <T>(trial: { serverOrigin: string; pem: string; certs: X509Certificate[] }, fn: () => Promise<T>) => Promise<T>
  /** Optional callback receiving sanitized sync outcome records for diagnostics. */
  onSyncRecord?(record: DiagnosticsSyncRecord): void
  log(line: string): void
}

export interface EnterpriseStatus {
  mode: 'personal' | 'file' | 'server' | 'invalid'
  organization?: string
  user?: string
  revision?: number
  receivedAt?: number
  offline?: boolean
  signed?: boolean
  problems: string[]
  credentialProtection?: 'os' | 'file-permissions'
  /** Last time the server answered with a document (server mode). */
  lastCheckedAt?: number
  /** Where the managed configuration file sits (file mode). */
  managedFile?: string
  /** The organisation's update settings, so the UI can say who decides. */
  updates?: { feedManaged: boolean; autoCheck?: boolean; force?: boolean; minVersion?: string }
  /** Personal mode chosen on an enrolled machine: the organisation it can return to. */
  available?: string
  /** The organisation lets this person switch to personal mode. */
  personalAllowed?: boolean
  /** Nothing is managed here, so the person may join an organisation from settings. */
  joinable?: boolean
  /** The person joined this organisation themselves; leaving returns the client to personal use. */
  joined?: boolean
  /** Summary of cached company policy (models and denied tools). */
  policy?: { models: string[]; defaultModel?: string; deniedTools: string[]; agentRuntimePython?: 'bundled' | 'local-first'; agentRuntimePinnedPlatforms?: string[] }
  /** Hosted workspace tier governance & browser pool effective policy (protocol >= 18). */
  workspace?: DesiredState['workspace']
  /** Optional organisation branding (app name, workbench title, sanitized SVG logo). */
  branding?: EnterpriseBranding
}

export type JoinResult =
  | { ok: true; organization: string }
  | { ok: false; cancelled?: boolean; error?: string }

export interface CompanySkillUpdate {
  skills: CompanySkill[]
  /** True only when the document carrying this change was applied locally without problems. */
  synced: boolean
}

export interface CompanyMcpUpdate {
  mcps: CompanyMcpServer[]
  /** True only when the document carrying this change was applied locally without problems. */
  synced: boolean
}

export interface CompanyPluginView extends Omit<CompanyPluginItem, 'registry'> {
  installed: boolean
  active: boolean
  installedVersion?: string
  satisfied: boolean
  actionRequired: boolean
  canUninstall: boolean
  lastError?: string
  retryable?: boolean
}

export interface CompanyPluginInstallResult {
  plugins: CompanyPluginView[]
  installed: boolean
  error?: string
}

export interface CompanyPluginRemoveResult {
  plugins: CompanyPluginView[]
  removed: boolean
  error?: string
}

export interface CompanyPluginBatchInstallResult {
  plugins: CompanyPluginView[]
  attempted: number
  succeeded: number
  failed: number
  errors: string[]
}

/** A join address, as the console shows it: `<server>/#key=<check code>`. */
export interface JoinAddress {
  /** The server's origin. */
  server: string
  /** The check code of the organisation's keys, when the address carries one. */
  fingerprint?: string
}

export type JoinAddressProblem = 'empty' | 'invalid' | 'bad-code' | 'needs-code'

const TRAILING_JOIN_PUNCTUATION = /[。，、；：！？）】」』》"'`,.;:!?)>}]+$/u
const LEADING_JOIN_PUNCTUATION = /^[（【「『《"'`<({]+/u

function cleanJoinCandidate(raw: string): string {
  let value = raw.trim()
  let previous = ''
  while (value !== previous) {
    previous = value
    value = value.replace(LEADING_JOIN_PUNCTUATION, '').replace(TRAILING_JOIN_PUNCTUATION, '').trim()
  }
  return value
}

/**
 * Unwrap a `dsmatrix://join?...` deep-link or extract a join URL from a pasted
 * IM notification message while preserving the `#key=` fingerprint check code.
 */
export function extractJoinAddressInput(input: string): string {
  const trimmed = input.trim()
  if (trimmed === '') return ''
  // Custom protocol: dsmatrix://join?url=https%3A%2F%2F... or dsmatrix://join?server=...&key=...
  const deepLinkMatch = /dsmatrix:\/\/join(?:[/?#][^\s]*)?/i.exec(trimmed)
  if (deepLinkMatch !== null) {
    try {
      const link = new URL(cleanJoinCandidate(deepLinkMatch[0]))
      if (link.hostname.toLowerCase() === 'join') {
        const embedded = link.searchParams.get('url') ?? link.searchParams.get('address')
        if (embedded !== null && embedded.trim() !== '') {
          const cleanedEmbedded = cleanJoinCandidate(embedded)
          if (!cleanedEmbedded.includes('#') && link.hash !== '') {
            return cleanedEmbedded + link.hash
          }
          return cleanedEmbedded
        }
        const server = link.searchParams.get('server')
        if (server !== null && server.trim() !== '') {
          const key = link.searchParams.get('key')?.trim()
          const cleanedServer = cleanJoinCandidate(server)
          return key !== undefined && key !== '' ? cleanedServer.replace(/\/+$/, '') + '/#key=' + encodeURIComponent(key) : cleanedServer
        }
      }
    } catch { /* fall through to normal parsing */ }
  }
  if (/^dsmatrix:\/\//i.test(trimmed)) {
    return trimmed
  }
  // Multi-line or IM message containing an embedded http(s) URL (possibly with #key=...)
  const httpMatch = /https?:\/\/[^\s<>"']+?(?=\s|$|[。，、；！？）】」』》])/iu.exec(trimmed)
  if (httpMatch !== null) {
    return cleanJoinCandidate(httpMatch[0])
  }
  return cleanJoinCandidate(trimmed)
}

/**
 * Read the address a person pasted. HTTPS needs nothing more. Plain HTTP —
 * common on internal networks — is accepted only with the check code from
 * the console, because the organisation's keys then cross the network in the
 * clear and the code is the only way to tell them from a stranger's. This
 * machine (127.0.0.1, localhost) is exempt, for trying the server out.
 */
export function parseJoinAddress(input: string): JoinAddress | { problem: JoinAddressProblem } {
  const text = extractJoinAddressInput(input)
  if (text === '') return { problem: 'empty' }
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : 'https://' + text)
  } catch {
    return { problem: 'invalid' }
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') return { problem: 'invalid' }
  const code = new URLSearchParams(url.hash.replace(/^#/, '')).get('key')
  const fingerprint = code === null ? undefined : normalizeKeyFingerprint(code)
  if (code !== null && fingerprint === undefined) return { problem: 'bad-code' }
  const loopback = isLoopbackHost(url.hostname)
  if (url.protocol === 'http:' && fingerprint === undefined && !loopback) return { problem: 'needs-code' }
  return { server: url.origin, ...fingerprint !== undefined && { fingerprint } }
}

/** What the confirmation can tell the person about the address they gave. */
export interface JoinCheck {
  /** The organisation's keys will be checked against the code in the address. */
  checked: boolean
  /** The server is reached over plain HTTP. */
  plainHttp: boolean
  /** True when the server uses an enterprise custom root CA verified via `#key=`. */
  customCa?: boolean
}

export type JoinPreviewResult =
  | { ok: true; organization: { id: string; name: string }; server: string; check: JoinCheck }
  | { ok: false; error: string }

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
  let personalChosen = isPersonalAllowed() && existsSync(personalChoicePath)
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
  const pruneStalePluginRetries = (plan: ReturnType<typeof planPluginSync>, includeGlobal = false): void => {
    pluginScheduler.pruneStale(plan, includeGlobal)
  }
  const isRetryBlocked = (operation: 'install' | 'remove', name: string, spec: string, now: number): boolean =>
    pluginScheduler.isBlocked(operation, name, spec, now)
  const hasDuePluginRetry = (now: number): boolean => pluginScheduler.hasDue(now)
  const recordPluginSyncOutcome = (
    attempted: { install: Array<{ name: string; spec: string }>; remove: string[] },
    failures: readonly PluginSyncFailure[],
    now: number,
  ): PluginSyncFailure[] => pluginScheduler.recordOutcome(attempted, failures, now)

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
  const ACTIVITY_CHECK_INTERVAL_MS = 60_000
  const ACTIVITY_REPORT_INTERVAL_MS = 5 * 60_000
  const SYSTEM_IDLE_ACTIVE_THRESHOLD_S = 120
  let pollTimer: NodeJS.Timeout | undefined
  let activityTimer: NodeJS.Timeout | undefined
  let pollTick: ((forceReconcile?: boolean) => Promise<SyncOutcome>) | undefined
  let activeTickPromise: Promise<SyncOutcome> | undefined
  let watchLoopPromise: Promise<void> | undefined
  let denialUploadInFlight: Promise<void> | undefined
  let denialUploadPending = false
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
      if (denialUploadInFlight !== undefined) pending.push(denialUploadInFlight)
      if (retirementState.kind === 'retiring') pending.push(retirementState.promise)
      await Promise.allSettled(pending)
      if (
        watchLoopPromise === undefined
        && activeTickPromise === undefined
        && denialUploadInFlight === undefined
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

  function stateFileStamp(): string | undefined {
    try {
      const info = statSync(statePath, { bigint: true })
      return `${String(info.ino)}:${String(info.mtimeNs)}:${String(info.size)}`
    } catch {
      return undefined
    }
  }

  function stateContentHash(state: DesiredState): string {
    return createHash('sha256').update(canonicalJson({ ...state, issuedAt: '' })).digest('hex')
  }

  function readCache(): CachedState | undefined {
    const stamp = stateFileStamp()
    if (stamp === undefined) {
      cacheMemo = undefined
      return undefined
    }
    if (cacheMemo !== undefined && cacheMemo.stamp === stamp) {
      return cacheMemo.value
    }
    try {
      const cached = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<CachedState>
      if (typeof cached.receivedAt !== 'number' || (cached.source !== 'file' && cached.source !== 'server')) {
        cacheMemo = undefined
        return undefined
      }
      if (source.kind === 'server' && cached.source !== 'server') {
        cacheMemo = undefined
        return undefined
      }
      let rawState: unknown = cached.state
      let verifiedEnvelope: unknown
      if (source.kind === 'server') {
        const verified = verifyDocument(cached.envelope, source.enrollment.keys)
        if (!verified.ok) {
          cacheMemo = undefined
          return undefined
        }
        verifiedEnvelope = cached.envelope
        rawState = verified.value
      }
      const state = validateDesiredState(rawState)
      if (!state.ok) {
        cacheMemo = undefined
        return undefined
      }
      if (source.kind === 'server' && state.value.organization.id !== source.enrollment.organization.id) {
        cacheMemo = undefined
        return undefined
      }
      const value: CachedState = {
        receivedAt: cached.receivedAt,
        source: cached.source,
        state: state.value,
        ...(typeof cached.contentHash === 'string' ? { contentHash: cached.contentHash } : {}),
        ...(verifiedEnvelope !== undefined ? { envelope: verifiedEnvelope } : {}),
      }
      cacheMemo = { stamp, value }
      return value
    } catch {
      cacheMemo = undefined
      return undefined
    }
  }

  function writeCache(state: DesiredState, from: 'file' | 'server', contentHash: string, envelope?: unknown): void {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const temporary = statePath + '.' + String(process.pid) + '.tmp'
    const receivedAt = Date.now()
    const payload: CachedState = {
      receivedAt,
      source: from,
      state,
      contentHash,
      ...(from === 'server' && envelope !== undefined ? { envelope } : {}),
    }
    // The document can carry credentials; the cache is private to this user.
    writeFileSync(temporary, JSON.stringify(payload) + '\n', { mode: 0o600 })
    renameSync(temporary, statePath)
    const stamp = stateFileStamp()
    cacheMemo = stamp !== undefined ? { stamp, value: payload } : undefined
  }

  /**
   * Cache a fetched document unless it is older than what this source already
   * holds. `ignored` means the cache was left alone — callers must not apply
   * the rejected document to disk.
   */
  function accept(state: DesiredState, from: 'file' | 'server', envelope?: unknown): 'accepted' | 'unchanged' | 'ignored' {
    const cached = readCache()
    if (cached !== undefined && cached.source === from && cached.state.organization.id === state.organization.id
      && state.revision < cached.state.revision) {
      options.log('[enterprise] ignored revision ' + String(state.revision) + ' older than ' + String(cached.state.revision))
      return 'ignored'
    }
    const incomingHash = stateContentHash(state)
    const cachedHash = cached === undefined
      ? undefined
      : (cached.contentHash ?? stateContentHash(cached.state))
    if (cached !== undefined && cached.contentHash === undefined) {
      cached.contentHash = cachedHash
    }
    const changed = cached === undefined || cachedHash !== incomingHash
    const now = Date.now()
    if (changed || cached === undefined || cached.source !== from || now - cached.receivedAt >= 5 * 60_000 || (from === 'server' && envelope !== undefined && cached.envelope === undefined)) {
      writeCache(state, from, incomingHash, envelope)
    }
    if (state.allowPersonal === false) rmSync(personalChoicePath, { force: true })
    return changed ? 'accepted' : 'unchanged'
  }

  interface RetiredNotice { reason: string; kind: 'retired' | 'sign-in-required'; code?: string }

  function readRetiredNotice(): RetiredNotice | undefined {
    try {
      const parsed = JSON.parse(readFileSync(retiredNoticePath, 'utf8')) as Partial<RetiredNotice> | null
      if (typeof parsed?.reason !== 'string' || parsed.reason === '') return undefined
      if (parsed.kind !== 'retired' && parsed.kind !== 'sign-in-required') return undefined
      return { reason: parsed.reason, kind: parsed.kind, ...(typeof parsed.code === 'string' && parsed.code !== '' ? { code: parsed.code } : {}) }
    } catch {
      return undefined
    }
  }

  function writeRetiredNotice(reason: string, kind: 'retired' | 'sign-in-required', code?: string): void {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const temporary = retiredNoticePath + '.' + String(process.pid) + '.tmp'
    const payload: RetiredNotice = { reason, kind, ...(code !== undefined && code !== '' ? { code } : {}) }
    writeFileSync(temporary, JSON.stringify(payload) + '\n', { mode: 0o600 })
    renameSync(temporary, retiredNoticePath)
  }

  function clearRetiredNotice(): void {
    rmSync(retiredNoticePath, { force: true })
  }

  /** Remove everything this organisation put on the machine. */
  async function wipe(reason: string, notice?: RetiredNotice): Promise<void> {
    stop()
    await runSerialized(async () => {
      options.log('[enterprise] removing managed configuration: ' + reason)
      if (options.beforeWipe !== undefined) {
        await options.beforeWipe().catch((error: unknown) => {
          options.log('[enterprise] beforeWipe hook failed (Host may still hold knowledge file locks): ' + errorDetail(error))
        })
      }
      const cached = readCache()
      const pluginProblems = await removeManagedPlugins(dshHome(), options.runPluginCommand, {
        targetProfile: DESKTOP_PROFILE,
        chinese: options.chinese,
        registries: cached === undefined ? [] : pluginRegistries(cached.state),
      }).catch((error: unknown) => [errorDetail(error)])
      for (const problem of pluginProblems) options.log('[enterprise] ' + problem)
      removeManagedConfiguration({ dshHome: dshHome(), targetProfile: DESKTOP_PROFILE, lockedOverlayPath: lockedOverlayFile })
      rmSync(join(dshHome(), DENIAL_LOG_FILE), { force: true })
      rmSync(join(dshHome(), DENIAL_LOG_FILE + '.sending'), { force: true })
      for (const spoolDir of [dshHome(), options.clientHome]) {
        rmSync(join(spoolDir, 'session-catalog-pending.json'), { force: true })
        if (existsSync(spoolDir)) {
          try {
            for (const entry of readdirSync(spoolDir)) {
              if (entry.startsWith('.session-catalog-pending.') && entry.endsWith('.tmp')) {
                rmSync(join(spoolDir, entry), { force: true })
              }
            }
          } catch (_cleanupSpoolErr) {
            // Best-effort cleanup of leftover session catalog temp spool files.
          }
        }
      }
      rmSync(statePath, { force: true })
      rmSync(skillBlobsDir, { recursive: true, force: true })
      cacheMemo = undefined
      rmSync(join(options.clientHome, 'runtimes', 'custom-agent'), { recursive: true, force: true })
      if (notice !== undefined) writeRetiredNotice(notice.reason, notice.kind, notice.code)
      else clearRetiredNotice()
      lastPluginFailures = []
      manualPluginErrors.clear()
      const current = serverSession()
      if (current !== undefined) {
        await current.signOut()
        current.forgetDevice()
      } else {
        rmSync(join(root, LOCAL_SESSION_FILE), { force: true })
        rmSync(join(root, 'device.json'), { force: true })
      }
    })
  }

  function activeEnterpriseCa(): ActiveEnterpriseCa | undefined {
    if (!active() || source.kind !== 'server') return undefined
    const resolved = resolveActiveEnterpriseCa(options.managedDir, root)
    if (resolved === undefined || 'invalid' in resolved) return undefined
    return {
      serverOrigin: new URL(source.enrollment.server).origin,
      ...resolved,
    }
  }

  function managedUpdateTrust(): { serverOrigin: string; organizationId: string; keys: readonly PublicKeyRecord[]; minRevision?: number } | undefined {
    if (!active() || source.kind !== 'server') return undefined
    const cached = readCache()
    return {
      serverOrigin: new URL(source.enrollment.server).origin,
      organizationId: source.enrollment.organization.id,
      keys: source.enrollment.keys,
      ...(cached !== undefined ? { minRevision: cached.state.revision } : {}),
    }
  }

  let tlsCaSynced = false

  async function syncEnterpriseTlsCa(serverOrigin: string, keys: readonly PublicKeyRecord[]): Promise<void> {
    if (activeEnterpriseCa()?.source === 'managed') {
      tlsCaSynced = true
      return
    }
    const ca = options.fetchImpl === undefined ? activeEnterpriseCa() : undefined
    const fetcher = options.fetchImpl ?? (ca !== undefined ? createNodeCaFetch(ca.pem) : fetch)
    try {
      const response = await fetcher(new URL(API.tlsCa, serverOrigin), {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      })
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined)
        const userCaPath = join(root, ENTERPRISE_CA_FILE)
        if (existsSync(userCaPath)) {
          removeUserEnterpriseCa(root)
          options.onTlsCaChanged?.(activeEnterpriseCa())
        }
        tlsCaSynced = true
        return
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        return
      }
      const body = await readJsonCapped(response, 512 * 1024, '/v1/tls-ca').catch(() => undefined)
      const verified = verifyEnterpriseTlsCaBundle(body, {
        expectedServerOrigin: serverOrigin,
        pinnedKeys: keys,
      })
      if (!verified.ok) {
        options.log(`[enterprise] ignored invalid /v1/tls-ca response: ${verified.path} ${verified.reason}`)
        return
      }
      const userCaPath = join(root, ENTERPRISE_CA_FILE)
      const existing = existsSync(userCaPath) ? readFileSync(userCaPath, 'utf8') : undefined
      if (existing !== verified.value.caPem) {
        writeUserEnterpriseCa(root, verified.value.caPem)
        options.onTlsCaChanged?.(activeEnterpriseCa())
      }
      tlsCaSynced = true
    } catch (err) {
      options.log('[enterprise] /v1/tls-ca sync skipped: ' + (err instanceof Error ? err.message : String(err)))
    }
  }

  /** Decide whether the runtime may start, signing in first when asked to. */
  async function prepare(interactive: boolean, signal?: AbortSignal, prepareOptions?: { retryOnly?: boolean }): Promise<Readiness> {
    cleanupPendingKnowledgeWipe(dshHome())
    localProblems = []
    pluginProblems = []
    lastPluginFailures = []
    manualPluginErrors.clear()
    syncProblems()
    backOnline()
    if (source.kind === 'personal' || !active()) return { kind: 'ready' }
    if (source.kind === 'invalid') {
      return {
        kind: 'blocked',
        title: zh('企业配置无效', 'The organisation configuration is invalid'),
        reason: invalidSourceProblem(),
      }
    }
    if (source.kind === 'file') {
      if (source.state.wipe === true) {
        await wipe('the managed file asks for removal')
        return { kind: 'blocked', title: zh('此设备已停用', 'This device was retired'), reason: zh('IT 管理员已移除这台设备的企业配置。', 'Your IT administrator removed the organisation configuration from this device.') }
      }
      accept(source.state, 'file')
      return { kind: 'ready' }
    }
    const organization = organizationName() ?? source.enrollment.organization.name
    const personalAllowed = isPersonalAllowed()
    const gate = { organization, server: source.enrollment.server, personalAllowed }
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
        lastCheckedAt = Date.now()
        if (state.wipe === true) {
          const reason = zh('你的账号或这台设备已被管理员停用，请联系 IT。', 'Your account or this device has been disabled by your administrator. Please contact IT.')
          await wipe('the server retired this device', { reason, kind: 'retired' })
          return { kind: 'blocked', title: zh('此设备已停用', 'This device was retired'), reason }
        }
        accept(state, 'server', envelope)
        await ensureSkillBundles(state)
        clearRetiredNotice()
        await syncEnterpriseTlsCa(source.enrollment.server, source.enrollment.keys)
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
          // Never open the browser automatically when sign-in just completed or the user only asked to retry connectivity.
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
    void report(cached.state, problems.length === 0 ? 'applied' : 'partial').finally(() => {
      reportingAgentRuntime = false
      if (pendingAgentRuntimeReport) {
        pendingAgentRuntimeReport = false
        reportAgentRuntimeChange()
      }
    })
  }

  const skillBlobsDir = join(root, 'skill-blobs')

  function applyLocalFiles(state: DesiredState) {
    const nodeOpts = options.desktopNodeOptions?.()
    const allowRemoteDispatch = nodeOpts?.allowRemoteDispatch === true
    const computerNodeMode = nodeOpts?.computerNodeMode === true
    const isEverydayRemoteDesktop = allowRemoteDispatch && !computerNodeMode
    const devId = currentDeviceId()
    const enableRemoteApproval = allowRemoteDispatch || computerNodeMode || state.cua?.mode === 'approval-required'
    return applyDesiredState(state, {
      dshHome: dshHome(),
      targetProfile: DESKTOP_PROFILE,
      clientHome: options.clientHome,
      lockedOverlayPath: lockedOverlayFile,
      skillBlobsDir,
      policyPluginAvailable: options.policyPluginAvailable(),
      enterpriseHostAvailable: options.enterpriseHostPluginAvailable?.() ?? false,
      ...(isEverydayRemoteDesktop ? { forceCuaApprovalRequired: true, enableCuaAnimations: true } : {}),
      ...(enableRemoteApproval ? { remoteApprovalConfig: { enabled: true, ...(devId !== undefined ? { deviceId: devId } : {}) } } : {}),
      enterpriseHostConfig: {
        scheduleSync: {
          enabled: state.schedule?.personalEnabled !== false,
          ...(devId !== undefined ? { sourceDeviceId: devId } : {}),
        },
        hostSessionRunner: {
          enabled: true,
        },
      },
      ...source.kind === 'server' && {
        serverUrl: source.enrollment.server,
        organizationId: source.enrollment.organization.id,
      },
      chinese: options.chinese,
    })
  }

  function reapplyLocalFiles(): { changed: boolean } {
    const cached = readCache()
    if (cached === undefined) return { changed: false }
    const res = applyLocalFiles(cached.state)
    return { changed: res.changed }
  }

  const inFlightSkillBundles = new Map<string, Promise<void>>()
  const verifiedSkillBlobs = new Map<string, { ino: bigint; size: bigint; mtimeNs: bigint }>()
  const MAX_SKILL_BLOB_FILE_BYTES = BigInt(MAX_SKILL_BUNDLE_BYTES + 2 * 1024 * 1024)

  async function ensureSkillBundles(state: DesiredState): Promise<void> {
    const needed = [...new Set(
      (state.skills ?? [])
        .map(skill => skill.bundle?.sha256)
        .filter((sha): sha is string => typeof sha === 'string' && /^[0-9a-f]{64}$/.test(sha)),
    )]
    const neededSet = new Set(needed)
    const pruneUnusedBlobs = (): void => {
      for (const sha of verifiedSkillBlobs.keys()) {
        if (!neededSet.has(sha)) verifiedSkillBlobs.delete(sha)
      }
      if (!existsSync(skillBlobsDir)) return
      try {
        const keep = new Set(needed.map(sha => sha + '.json'))
        for (const entry of readdirSync(skillBlobsDir)) {
          if (entry.endsWith('.json') && !keep.has(entry)) {
            rmSync(join(skillBlobsDir, entry), { force: true })
          }
        }
      } catch { /* best-effort prune */ }
    }
    if (needed.length === 0) {
      pruneUnusedBlobs()
      return
    }
    const current = serverSession()
    if (current === undefined || !current.isSignedIn()) return
    mkdirSync(skillBlobsDir, { recursive: true, mode: 0o700 })
    const missing: string[] = []
    for (const sha of needed) {
      const target = join(skillBlobsDir, sha + '.json')
      let info: { isSymbolicLink(): boolean; isFile(): boolean; ino: bigint; size: bigint; mtimeNs: bigint }
      try {
        info = lstatSync(target, { bigint: true })
      } catch {
        verifiedSkillBlobs.delete(sha)
        missing.push(sha)
        continue
      }
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_SKILL_BLOB_FILE_BYTES) {
        verifiedSkillBlobs.delete(sha)
        missing.push(sha)
        continue
      }
      const cached = verifiedSkillBlobs.get(sha)
      if (cached !== undefined && cached.ino === info.ino && cached.size === info.size && cached.mtimeNs === info.mtimeNs) {
        continue
      }
      try {
        const parsed: unknown = JSON.parse(readFileSync(target, 'utf8'))
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
          || createHash('sha256').update(canonicalJson(parsed)).digest('hex') !== sha) {
          verifiedSkillBlobs.delete(sha)
          missing.push(sha)
        } else {
          verifiedSkillBlobs.set(sha, { ino: info.ino, size: info.size, mtimeNs: info.mtimeNs })
        }
      } catch {
        verifiedSkillBlobs.delete(sha)
        missing.push(sha)
      }
    }
    const fetchOneBundle = (sha: string): Promise<void> => {
      const existing = inFlightSkillBundles.get(sha)
      if (existing !== undefined) return existing
      const task = (async () => {
        const files = await current.fetchSkillBundle(sha)
        const target = join(skillBlobsDir, sha + '.json')
        const tmp = `${target}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
        try {
          writeFileSync(tmp, JSON.stringify(files), { mode: 0o600 })
          renameSync(tmp, target)
          try {
            const info = lstatSync(target, { bigint: true })
            if (!info.isSymbolicLink() && info.isFile()) {
              verifiedSkillBlobs.set(sha, { ino: info.ino, size: info.size, mtimeNs: info.mtimeNs })
            }
          } catch {
            verifiedSkillBlobs.delete(sha)
          }
        } catch (err) {
          rmSync(tmp, { force: true })
          throw err
        }
      })().finally(() => {
        inFlightSkillBundles.delete(sha)
      })
      inFlightSkillBundles.set(sha, task)
      return task
    }
    const CONCURRENCY = Math.min(3, missing.length)
    let cursor = 0
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (cursor < missing.length) {
        const sha = missing[cursor++]
        if (sha === undefined) break
        try {
          await fetchOneBundle(sha)
        } catch (error) {
          if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
            void triggerTerminalSessionError(error)
            break
          }
          options.log('[enterprise] failed to fetch skill bundle ' + sha.slice(0, 12) + ': ' + (error instanceof Error ? error.message : String(error)))
        }
      }
    }))
    pruneUnusedBlobs()
  }

  async function resolveHostedPluginRegistries(state: DesiredState): Promise<ReadonlyMap<string, string>> {
    if (!active() || state.plugins?.registry?.includes('/v1/market/') !== true) return new Map()
    const current = serverSession()
    if (current === undefined || !current.isSignedIn()) return new Map()
    const items = await current.listPlugins().catch(() => undefined)
    if (!items) return new Map()
    const out = new Map<string, string>()
    for (const item of items) {
      if (item.sourceType === 'hosted' && typeof item.registry === 'string' && item.registry !== '') {
        out.set(item.name, item.registry)
      }
    }
    return out
  }

  /** Apply a document to the serving runtime's files, then its plugin packages (caller must hold `runSerialized`). */
  async function applyLiveUnlocked(state: DesiredState): Promise<'applied' | 'partial' | 'unavailable'> {
    if (stopped) return 'unavailable'
    const result = applyLocalFiles(state)
    const currentFingerprint = pluginPolicyFingerprint(state)
    if (currentFingerprint !== lastPluginPolicyFingerprint) {
      resetPluginRetryBudget()
      lastPluginPolicyFingerprint = currentFingerprint
    }
    const consumedLaunchSnapshot = beforeLaunchPluginSnapshot?.fingerprint === currentFingerprint
      ? beforeLaunchPluginSnapshot.report
      : undefined
    beforeLaunchPluginSnapshot = undefined
    const now = Date.now()
    const plan = planPluginSync(state, dshHome(), DESKTOP_PROFILE)
    let combinedFailures: PluginSyncFailure[]
    if (consumedLaunchSnapshot !== undefined) {
      combinedFailures = recordPluginSyncOutcome(plan, consumedLaunchSnapshot.failures, now)
    } else {
      pruneStalePluginRetries(plan, true)
      const skipInstallNames = new Set(
        plan.install.filter(item => isRetryBlocked('install', item.name, item.spec, now)).map(item => item.name),
      )
      const skipRemoveNames = new Set(
        plan.remove.filter(name => isRetryBlocked('remove', name, name, now)).map(name => name),
      )
      const hostedMap = plan.install.some(item => !skipInstallNames.has(item.name))
        ? await resolveHostedPluginRegistries(state)
        : new Map<string, string>()
      const reportResult = await syncManagedPluginsDetailed(state, dshHome(), options.runPluginCommand, {
        targetProfile: DESKTOP_PROFILE,
        chinese: options.chinese,
        registries: pluginRegistries(state),
        ...(hostedMap.size > 0
          ? {
            registriesForPlugin: (name: string) => {
              const url = hostedMap.get(name)
              return url !== undefined ? [url] : undefined
            },
          }
          : {}),
        skipInstallNames,
        skipRemoveNames,
      })
      if (stopped) return 'unavailable'
      const attempted = {
        install: plan.install.filter(item => !skipInstallNames.has(item.name)),
        remove: plan.remove.filter(name => !skipRemoveNames.has(name)),
      }
      combinedFailures = recordPluginSyncOutcome(attempted, reportResult.failures, Date.now())
    }
    if (stopped) return 'unavailable'
    const failedNames = new Set(combinedFailures.map(f => f.name).filter(Boolean))
    const installedAfterSync = readLocalInstalledPlugins(dshHome(), DESKTOP_PROFILE)
    const requiredPolicies = new Map((state.plugins?.required ?? []).map(p => [p.name, p]))
    for (const errName of [...manualPluginErrors.keys()]) {
      if (failedNames.has(errName)) {
        manualPluginErrors.delete(errName)
        continue
      }
      const req = requiredPolicies.get(errName)
      const local = installedAfterSync.get(errName)
      const isSatisfied = req !== undefined
        ? isPluginPolicySatisfied(req, local)
        : (local?.version !== undefined && local.active)
      if (isSatisfied) manualPluginErrors.delete(errName)
    }
    localProblems = [...result.problems]
    lastPluginFailures = [...combinedFailures]
    pluginProblems = combinedFailures.map(f => f.message)
    syncProblems()
    lastApplication = { revision: state.revision, applied: problems.length === 0 }
    for (const problem of problems) options.log('[enterprise] ' + problem)
    await report(state, problems.length === 0 ? 'applied' : 'partial')
    await uploadDenials()
    options.onStatusChanged?.()
    return problems.length === 0 ? 'applied' : 'partial'
  }

  /** Apply a document to the serving runtime's files, then its plugin packages. */
  async function applyLive(state: DesiredState): Promise<'applied' | 'partial' | 'unavailable'> {
    return runSerialized(() => applyLiveUnlocked(state))
  }

  /** Heal local patch/bundle/credential/skill/plugin drift even when revision did not change. */
  async function repairLocalDrift(state: DesiredState, forcePluginSync: boolean): Promise<'applied' | 'partial' | 'unchanged' | 'unavailable'> {
    return runSerialized(async () => {
      if (stopped) return 'unavailable'
      if (forcePluginSync) resetPluginRetryBudget()
      const now = Date.now()
      const hasManifest = existsSync(join(dshHome(), 'profiles', DESKTOP_PROFILE, 'package.json'))
      if (hasManifest) {
        const plan = planPluginSync(state, dshHome(), DESKTOP_PROFILE)
        pruneStalePluginRetries(plan, forcePluginSync)
        const hasRunnablePluginWork = plan.install.some(item => !isRetryBlocked('install', item.name, item.spec, now))
          || plan.remove.some(name => !isRetryBlocked('remove', name, name, now))
        if (hasRunnablePluginWork) {
          return await applyLiveUnlocked(state)
        }
        if (plan.install.length === 0 && plan.remove.length === 0) {
          resetPluginRetryBudget()
        }
      } else if (forcePluginSync) {
        resetPluginRetryBudget()
      }
      const result = applyLocalFiles(state)
      const localChanged = JSON.stringify(localProblems) !== JSON.stringify(result.problems)
      const nextFailures = pluginScheduler.allFailures()
      const nextPluginProblems = nextFailures.map(f => f.message)
      const pluginChanged = JSON.stringify(pluginProblems) !== JSON.stringify(nextPluginProblems)
      lastPluginFailures = nextFailures
      pluginProblems = nextPluginProblems
      if (!result.changed && !localChanged && !pluginChanged) {
        return 'unchanged'
      }
      localProblems = [...result.problems]
      syncProblems()
      lastApplication = { revision: state.revision, applied: problems.length === 0 }
      for (const problem of problems) options.log('[enterprise] ' + problem)
      await report(state, problems.length === 0 ? 'applied' : 'partial')
      await uploadDenials()
      options.onStatusChanged?.()
      return problems.length === 0 ? 'applied' : 'partial'
    })
  }

  /**
   * Hand the policy plugin's refused calls to the organisation's audit log.
   * The file is moved aside first, so calls refused during the upload are kept
   * for the next one; a failed upload puts the batch back. File mode has no
   * server: only the newest records are kept, for the diagnostics bundle.
   */
  function readTailUtf8(filePath: string, maxBytes = 512 * 1024): string {
    let fd: number | undefined
    try {
      fd = openSync(filePath, 'r')
      const size = fstatSync(fd).size
      if (size <= 0) return ''
      const length = Math.min(size, maxBytes)
      const offset = size - length
      const buf = Buffer.allocUnsafe(length)
      const read = readSync(fd, buf, 0, length, offset)
      const slice = buf.subarray(0, read)
      if (offset > 0) {
        const nl = slice.indexOf(0x0a)
        if (nl >= 0 && nl + 1 < slice.length) return slice.subarray(nl + 1).toString('utf8')
        return ''
      }
      return slice.toString('utf8')
    } catch {
      return ''
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
    }
  }

  function listDenialSendingFiles(file: string): string[] {
    const dir = dirname(file)
    const base = basename(file)
    const legacyName = `${base}.sending`
    const prefix = `${base}.`
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch (_readDirErr) {
      // Missing or unreadable directory yields no orphan sending batches.
      return []
    }
    const found: Array<{ path: string; mtimeMs: number; name: string }> = []
    for (const name of names) {
      if (name !== legacyName && !(name.startsWith(prefix) && name.endsWith('.sending'))) continue
      const fullPath = join(dir, name)
      let info: ReturnType<typeof statSync> | undefined
      try {
        info = statSync(fullPath)
      } catch (_statErr) {
        // Skip entries removed concurrently before stat completed.
      }
      if (info?.isFile()) found.push({ path: fullPath, mtimeMs: Number(info.mtimeMs), name })
    }
    found.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
    return found.map(item => item.path)
  }

  async function uploadDenialsOnce(): Promise<boolean> {
    const file = join(dshHome(), DENIAL_LOG_FILE)
    const existingSendingFiles = listDenialSendingFiles(file)
    const hasFile = existsSync(file)
    if (!hasFile && existingSendingFiles.length === 0) return false
    const current = serverSession()
    if (current === undefined) {
      if (!hasFile) return false
      try {
        const lines = readTailUtf8(file).split('\n').filter(Boolean)
        if (lines.length > 500) {
          writeAtomicFile(file, lines.slice(-200).join('\n') + '\n')
        }
      } catch (trimError) {
        options.log('[enterprise] failed to trim denial log: ' + errorDetail(trimError))
      }
      return false
    }
    if (!current.isSignedIn()) return false
    const sendingFiles: string[] = [...existingSendingFiles]
    const orphanLines: string[] = []
    for (const sendingFile of existingSendingFiles) {
      try {
        orphanLines.push(...readTailUtf8(sendingFile).split('\n').filter(Boolean))
      } catch (_readSendingErr) {
        // Skip orphan batch file that vanished or could not be read.
      }
    }
    let batchLines: string[] = []
    if (hasFile) {
      const candidate = `${file}.${String(process.pid)}.${randomBytes(6).toString('hex')}.sending`
      const lockPath = `${file}.lock`
      let lockAcquired = false
      const lockDeadline = Date.now() + 2_000
      while (Date.now() < lockDeadline) {
        try {
          writeFileSync(lockPath, String(process.pid), { flag: 'wx', mode: 0o600 })
          lockAcquired = true
          break
        } catch (lockErr) {
          if ((lockErr as NodeJS.ErrnoException).code !== 'EEXIST') break
          try {
            if (Date.now() - statSync(lockPath).mtimeMs > 10_000) rmSync(lockPath, { force: true })
          } catch (_staleLockErr) {
            // Lock vanished between EEXIST and stat; retry immediately.
          }
          await new Promise((resolveWait) => setTimeout(resolveWait, 15))
        }
      }
      let renamed = false
      try {
        if (lockAcquired) {
          try {
            renameSync(file, candidate)
            renamed = true
          } catch (renameErr) {
            if ((renameErr as NodeJS.ErrnoException).code !== 'ENOENT') {
              options.log('[enterprise] denial batch rename skipped: ' + errorDetail(renameErr))
            }
          }
        }
      } finally {
        if (lockAcquired) rmSync(lockPath, { force: true })
      }
      if (renamed) {
        sendingFiles.push(candidate)
        batchLines = readTailUtf8(candidate).split('\n').filter(Boolean)
      }
    }
    const removeSendingFiles = (): void => {
      for (const sendingFile of sendingFiles) {
        rmSync(sendingFile, { force: true })
      }
    }
    const lines = [...orphanLines, ...batchLines]
    if (lines.length === 0) {
      removeSendingFiles()
      return false
    }
    const events: AuditEventInput[] = []
    const allowedSecurityActions = new Set(['security.blocked', 'security.redacted', 'security.detected', 'security.prompted', 'security.queue_dropped'])
    for (const line of lines.slice(-500)) {
      try {
        const record = JSON.parse(line) as {
          at?: unknown
          tool?: unknown
          action?: unknown
          target?: unknown
          detail?: unknown
        }
        const at = typeof record.at === 'string' ? record.at : new Date().toISOString()
        if (typeof record.action === 'string' && allowedSecurityActions.has(record.action)) {
          const cleanDetail: Record<string, string | number | boolean> = {}
          if (record.detail !== null && typeof record.detail === 'object' && !Array.isArray(record.detail)) {
            let count = 0
            for (const [k, v] of Object.entries(record.detail as Record<string, unknown>)) {
              if (count >= 16) break
              if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
                cleanDetail[k] = typeof v === 'string' ? v.slice(0, 200) : v
                count += 1
              }
            }
          }
          events.push({
            at,
            action: record.action,
            target: typeof record.target === 'string' && record.target !== '' ? record.target.slice(0, 120) : 'security-guardrail',
            ...(Object.keys(cleanDetail).length > 0 ? { detail: cleanDetail } : {}),
          })
        } else if (typeof record.tool === 'string') {
          events.push({ at, action: 'tool.denied', target: record.tool.slice(0, 120), detail: { tool: record.tool.slice(0, 120) } })
        }
      } catch { /* a torn line */ }
    }
    try {
      for (let index = 0; index < events.length; index += 100) await current.sendAudit(events.slice(index, index + 100))
      removeSendingFiles()
      return true
    } catch (error) {
      if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
        void triggerTerminalSessionError(error)
      }
      options.log('[enterprise] denial upload failed: ' + (error instanceof Error ? error.message : String(error)))
      try {
        const freshLines = existsSync(file) ? readTailUtf8(file).split('\n').filter(Boolean) : []
        const combined = [...lines, ...freshLines]
        let merged = combined
        if (combined.length > 500) {
          const droppedCount = combined.length - 499
          const dropped = combined.slice(0, droppedCount)
          let firstAt = new Date().toISOString()
          let lastAt = firstAt
          try {
            const firstObj = JSON.parse(dropped[0] ?? '{}') as { at?: unknown }
            if (typeof firstObj.at === 'string') firstAt = firstObj.at
          } catch { /* ignore */ }
          try {
            const lastObj = JSON.parse(dropped[dropped.length - 1] ?? '{}') as { at?: unknown }
            if (typeof lastObj.at === 'string') lastAt = lastObj.at
          } catch { /* ignore */ }
          const summary = JSON.stringify({
            at: new Date().toISOString(),
            action: 'security.queue_dropped',
            target: 'client-security-queue',
            detail: { droppedCount, firstDroppedAt: firstAt, lastDroppedAt: lastAt },
          })
          merged = [summary, ...combined.slice(-499)]
        }
        writeAtomicFile(file, merged.length > 0 ? merged.join('\n') + '\n' : '')
        removeSendingFiles()
      } catch (restoreError) {
        options.log('[enterprise] failed to restore pending denial log batch: ' + errorDetail(restoreError))
      }
      return false
    }
  }

  async function uploadDenials(): Promise<void> {
    if (denialUploadInFlight !== undefined) {
      denialUploadPending = true
      await denialUploadInFlight
      return
    }
    const run = async (): Promise<void> => {
      let uploaded = false
      do {
        denialUploadPending = false
        uploaded = await uploadDenialsOnce()
      } while (denialUploadPending && uploaded && !stopped)
    }
    denialUploadInFlight = run().finally(() => {
      denialUploadInFlight = undefined
    })
    await denialUploadInFlight
  }

  /**
   * Before the runtime starts: install required plugins (and remove blocked
   * ones) with the bundled CLI, so they are there when the window opens. Only
   * when the profile already exists — on the very first start the runtime
   * creates it, and the same sync then runs once it is serving.
   */
  async function beforeLaunch(onProgress: (message: string) => void): Promise<void> {
    if (!active()) return
    const cached = readCache()
    if (cached === undefined || !existsSync(join(dshHome(), 'profiles', DESKTOP_PROFILE, 'package.json'))) return
    const plan = planPluginSync(cached.state, dshHome(), DESKTOP_PROFILE)
    if (plan.install.length === 0 && plan.remove.length === 0) return
    onProgress(plan.install.length > 0
      ? zh('正在安装组织要求的插件…', 'Installing plugins your organisation requires…')
      : zh('正在同步组织插件…', 'Syncing plugins for your organisation…'))
    const hostedMap = plan.install.length > 0
      ? await resolveHostedPluginRegistries(cached.state)
      : new Map<string, string>()
    const reportResult = await syncManagedPluginsDetailed(cached.state, dshHome(), options.runPluginCommand, {
      targetProfile: DESKTOP_PROFILE,
      chinese: options.chinese,
      registries: pluginRegistries(cached.state),
      ...(hostedMap.size > 0
        ? {
          registriesForPlugin: (name: string) => {
            const url = hostedMap.get(name)
            return url !== undefined ? [url] : undefined
          },
        }
        : {}),
    })
    beforeLaunchPluginSnapshot = {
      fingerprint: pluginPolicyFingerprint(cached.state),
      report: reportResult,
    }
    for (const problem of reportResult.problems) options.log('[enterprise] ' + problem)
  }

  /** The runtime is serving: finish what the launcher cannot do, and report. */
  async function afterRuntimeReady(): Promise<void> {
    if (!active()) return
    const cached = readCache()
    if (cached === undefined) return
    await applyLive(cached.state)
  }

  /** Server mode: look for a newer document now and then. */
  function startPolling(onRetired: (readiness: Readiness) => void): void {
    if (stopped || source.kind !== 'server' || !active() || pollTimer !== undefined) return
    onRetiredCallback = onRetired
    retirementState = { kind: 'active' }
    let activeTick: Promise<SyncOutcome> | undefined
    let queuedForcedTick: Promise<SyncOutcome> | undefined
    let activeTickForced = false
    let reportingActivity = false

    const handleTerminalSessionError = (error: SessionError): Promise<void> => triggerTerminalSessionError(error)

    const runTick = async (forceReconcile = false): Promise<SyncOutcome> => {
      const current = serverSession()
      if (stopped || isRetiredOrRetiring() || current === undefined) {
        await awaitRetiringIfAny()
        return 'unavailable'
      }
      if (!current.isSignedIn()) {
        await triggerMissingSession()
        return 'unavailable'
      }
      const tickStartedAt = Date.now()
      const trigger: DiagnosticsSyncRecord['trigger'] = forceReconcile ? 'manual' : 'auto'
      const emitSync = (
        outcome: SyncOutcome,
        extra?: { revision?: number; httpStatus?: number; errorCode?: string },
      ): void => {
        try {
          options.onSyncRecord?.({
            at: new Date().toISOString(),
            trigger,
            outcome,
            durationMs: Math.max(0, Date.now() - tickStartedAt),
            problemCount: knownProblems().length,
            ...(extra?.revision !== undefined ? { revision: extra.revision } : {}),
            ...(extra?.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
            ...(extra?.errorCode !== undefined ? { errorCode: extra.errorCode } : {}),
          })
        } catch {
          // Diagnostics reporting must never affect sync control flow.
        }
      }
      if (forceReconcile) {
        beforeLaunchPluginSnapshot = undefined
        resetPluginRetryBudget()
      }
      try {
        const { state, envelope } = await current.fetchSignedDesiredState()
        if (stopped || isRetiredOrRetiring()) {
          await awaitRetiringIfAny()
          return 'unavailable'
        }
        backOnline()
        lastCheckedAt = Date.now()
        if (state.wipe === true) {
          const callback = onRetiredCallback
          await retireOnce(async () => {
            const reason = zh('你的账号或这台设备已被管理员停用，请联系 IT。', 'Your account or this device has been disabled by your administrator. Please contact IT.')
            await wipe('the server retired this device', { reason, kind: 'retired' })
            callback?.({ kind: 'blocked', title: zh('此设备已停用', 'This device was retired'), reason })
          })
          emitSync('applied', { revision: state.revision })
          return 'applied'
        }
        const outcome = accept(state, 'server', envelope)
        if (!tlsCaSynced || outcome === 'accepted') {
          await syncEnterpriseTlsCa(source.kind === 'server' ? source.enrollment.server : '', source.kind === 'server' ? source.enrollment.keys : [])
        }
        if (outcome === 'ignored') {
          emitSync('unchanged', { revision: state.revision })
          return 'unchanged'
        }
        await ensureSkillBundles(state)
        const changed = outcome === 'accepted'
        if (changed || (lastApplication !== undefined && lastApplication.revision < state.revision)) {
          resetPluginRetryBudget()
        }
        // A partial application is retried even when the revision is unchanged:
        // otherwise one unavailable registry or locked file would wait for the next organisational edit.
        // An older revision is a replay or a rollback and is not applied; `changed`
        // still covers a same-revision rewrite.
        let result: SyncOutcome
        if (changed || lastApplication === undefined || lastApplication.revision < state.revision || (!lastApplication.applied && (localProblems.length > 0 || hasDuePluginRetry(Date.now())))) {
          result = await applyLive(state)
        } else if (forceReconcile) {
          result = await applyLive(state)
        } else {
          result = await repairLocalDrift(state, false)
        }
        emitSync(result, { revision: state.revision })
        return result
      } catch (error) {
        if (stopped || isRetiredOrRetiring()) {
          await awaitRetiringIfAny()
          return 'unavailable'
        }
        const clockSkewNow = error instanceof SessionError && error.code === 'clock_skew' && error.serverTime !== undefined
          ? Math.max(Date.now(), error.serverTime)
          : Date.now()
        if (error instanceof DeviceKeyDecryptionError) {
          await triggerDeviceKeyDecryptionError(error)
        } else if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required' || (error.code === 'clock_skew' && !hasUsableServerCache(clockSkewNow)))) {
          await handleTerminalSessionError(error)
        } else if (
          error instanceof SessionError
          && error.kind === 'network'
          && error.code !== 'clock_skew'
          && offlineBackoff.isOffline()
          && !hasUsableServerCache(Date.now())
        ) {
          await handleTerminalSessionError(new SessionError(
            'sign-in-required',
            zh('离线宽限期已过期，请重新连接组织服务器。', 'Offline grace period expired; reconnect to the organisation server.'),
            { code: 'offline_expired' },
          ))
        } else {
          wentOffline(error)
          options.log('[enterprise] refresh failed: ' + (error instanceof Error ? error.message : String(error)))
          if (forceReconcile) {
            const cached = readCache()
            if (isServerCacheUsableOffline(cached, Date.now())) {
              await runSerialized(async () => {
                if (stopped) return
                const repaired = applyLocalFiles(cached.state)
                const localChanged = JSON.stringify(localProblems) !== JSON.stringify(repaired.problems)
                localProblems = [...repaired.problems]
                syncProblems()
                if (repaired.changed || localChanged) {
                  options.onStatusChanged?.()
                }
              })
            }
          }
        }
        emitSync('failed', {
          httpStatus: error instanceof SessionError ? error.httpStatus : undefined,
          errorCode: error instanceof SessionError ? (error.code ?? error.kind) : (error instanceof Error ? error.name : 'error'),
        })
        return 'failed'
      }
    }
    const tick = (forceReconcile = false): Promise<SyncOutcome> => {
      if (activeTick !== undefined) {
        if (!forceReconcile || activeTickForced) return activeTick
        queuedForcedTick ??= activeTick.then(() => {
          queuedForcedTick = undefined
          return tick(true)
        })
        return queuedForcedTick
      }
      activeTickForced = forceReconcile
      const runningTick = runTick(forceReconcile).finally(() => {
        activeTick = undefined
        if (activeTickPromise === runningTick) activeTickPromise = undefined
        activeTickForced = false
      })
      activeTick = runningTick
      activeTickPromise = runningTick
      return runningTick
    }
    pollTick = tick
    pollTimer = setInterval(() => { void tick() }, options.pollIntervalMs ?? POLL_INTERVAL_MS)
    pollTimer.unref()
    const activityInterval = options.activityIntervalMs ?? ACTIVITY_REPORT_INTERVAL_MS
    const checkPeriod = Math.min(ACTIVITY_CHECK_INTERVAL_MS, activityInterval)
    activityTimer = setInterval(() => {
      void (async () => {
        if (stopped || isRetiredOrRetiring() || screenLocked || suspended || reportingActivity) return
        const current = serverSession()
        if (current === undefined) return
        if (!current.isSignedIn()) {
          await triggerMissingSession()
          return
        }
        const now = Date.now()
        if (now - lastActivityReportedAt < activityInterval) return
        reportingActivity = true
        try {
          if (options.isSystemLocked?.() === true) return
          const idleSeconds = options.systemIdleSeconds?.()
          const systemActive = idleSeconds !== undefined && idleSeconds < SYSTEM_IDLE_ACTIVE_THRESHOLD_S
          const interactedRecently = lastInteractionAt > lastActivityReportedAt
          if (!systemActive && !interactedRecently) return
          await current.reportActivity()
          lastActivityReportedAt = Date.now()
        } catch (error) {
          if (error instanceof DeviceKeyDecryptionError) {
            await triggerDeviceKeyDecryptionError(error)
          } else if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
            await handleTerminalSessionError(error)
          }
        } finally {
          reportingActivity = false
        }
      })()
    }, checkPeriod)
    activityTimer.unref()
    const runningWatch = watchLoop(tick, handleTerminalSessionError).finally(() => {
      if (watchLoopPromise === runningWatch) watchLoopPromise = undefined
    })
    watchLoopPromise = runningWatch
  }

  /**
   * Server push, as a long poll: the server answers as soon as the
   * organisation's configuration changes (or this device or person is
   * retired), and the client fetches at once. The five-minute timer above
   * stays as the fallback when the long poll cannot get through.
   */
  const watchLoop = (
    tick: () => Promise<SyncOutcome>,
    onTerminalError: (error: SessionError) => Promise<void>,
  ): Promise<void> => watchRunner.run(tick, onTerminalError)

  /** Resume from sleep (and tests): run the poll now rather than within 5 minutes. */
  async function checkNow(): Promise<SyncOutcome> {
    if (isRetiredOrRetiring()) {
      await awaitRetiringIfAny()
      return 'unavailable'
    }
    if (stopped) return 'unavailable'
    if (source.kind === 'file' && active()) {
      const startedAt = Date.now()
      beforeLaunchPluginSnapshot = undefined
      resetPluginRetryBudget()
      const refreshed = loadManagedSource(options.managedDir, root)
      source = refreshed
      if (refreshed.kind === 'invalid') {
        localProblems = [invalidSourceProblem()]
        pluginProblems = []
        syncProblems()
        options.onStatusChanged?.()
        try {
          options.onSyncRecord?.({ at: new Date().toISOString(), trigger: 'manual', outcome: 'failed', durationMs: Math.max(0, Date.now() - startedAt), errorCode: 'invalid_managed_source', problemCount: knownProblems().length })
        } catch { /* ignore */ }
        return 'failed'
      }
      if (refreshed.kind === 'file') {
        if (refreshed.state.wipe === true) {
          await wipe('the managed file asks for removal', {
            reason: zh('IT 管理员已移除这台设备的企业配置。', 'Your IT administrator removed the organisation configuration from this device.'),
            kind: 'retired',
          })
          options.onStatusChanged?.()
          try {
            options.onSyncRecord?.({ at: new Date().toISOString(), trigger: 'manual', outcome: 'unavailable', durationMs: Math.max(0, Date.now() - startedAt), revision: refreshed.state.revision, problemCount: knownProblems().length })
          } catch { /* ignore */ }
          return 'unavailable'
        }
        const outcome = accept(refreshed.state, 'file')
        if (outcome === 'ignored') {
          try {
            options.onSyncRecord?.({ at: new Date().toISOString(), trigger: 'manual', outcome: 'unchanged', durationMs: Math.max(0, Date.now() - startedAt), revision: refreshed.state.revision, problemCount: knownProblems().length })
          } catch { /* ignore */ }
          return 'unchanged'
        }
        const applied = await applyLive(refreshed.state)
        try {
          options.onSyncRecord?.({ at: new Date().toISOString(), trigger: 'manual', outcome: applied, durationMs: Math.max(0, Date.now() - startedAt), revision: refreshed.state.revision, problemCount: knownProblems().length })
        } catch { /* ignore */ }
        return applied
      }
      return 'unavailable'
    }
    if (source.kind === 'server' && active() && serverSession()?.isSignedIn() !== true) {
      await triggerMissingSession()
      return 'unavailable'
    }
    if (pollTick === undefined) {
      beforeLaunchPluginSnapshot = undefined
      resetPluginRetryBudget()
      return 'unavailable'
    }
    return pollTick(true)
  }

  /** Enterprise mode fixes how the runtime is chosen and where its data lives. */
  function overlaySettings(settings: ClientSettings): ClientSettings {
    return settings
  }

  function summarizePolicy(state: DesiredState | undefined): EnterpriseStatus['policy'] {
    if (state === undefined) return undefined
    const models: string[] = []
    let defaultModel: string | undefined
    if (state.models !== undefined) {
      for (const [providerKey, route] of Object.entries(state.models.providers)) {
        for (const model of route.models) {
          const label = typeof model.name === 'string' && model.name !== '' ? model.name : model.id
          if (!models.includes(label)) models.push(label)
          if (state.models.default !== undefined && state.models.default.provider === providerKey && state.models.default.model === model.id) {
            defaultModel = label
          }
        }
      }
      if (state.models.default !== undefined && defaultModel === undefined) defaultModel = state.models.default.model
    }
    const pinnedPlatforms = Object.keys(state.agentRuntime?.packages ?? {})
    return {
      models,
      ...defaultModel !== undefined && { defaultModel },
      deniedTools: [...(state.tools?.deny ?? [])],
      ...state.agentRuntime?.python !== undefined && { agentRuntimePython: state.agentRuntime.python },
      ...pinnedPlatforms.length > 0 && { agentRuntimePinnedPlatforms: pinnedPlatforms },
    }
  }

  function organizationName(cached: CachedState | undefined = readCache()): string | undefined {
    if (source.kind === 'server') {
      return cached !== undefined && cached.state.organization.id === source.enrollment.organization.id
        ? cached.state.organization.name
        : source.enrollment.organization.name
    }
    return source.kind === 'file' ? source.state.organization.name : undefined
  }

  function status(): EnterpriseStatus {
    if (personalChosen) return { mode: 'personal', problems: [], ...personalOption() !== undefined && { available: personalOption() }, ...joined && { joined: true } }
    if (source.kind === 'personal') return { mode: 'personal', problems: [], joinable: true }
    const cached = readCache()
    const organization = organizationName(cached)
    const policy = summarizePolicy(cached?.state)
    const userName = session?.user()?.name
    return {
      mode: source.kind,
      ...organization !== undefined && { organization },
      ...source.kind === 'file' && { signed: source.signed },
      ...userName !== undefined && { user: userName },
      ...cached !== undefined && { revision: cached.state.revision, receivedAt: cached.receivedAt },
      offline: offlineBackoff.isOffline(),
      problems: source.kind === 'invalid' ? [invalidSourceProblem()] : knownProblems(),
      ...session !== undefined && { credentialProtection: session.credentialProtection() },
      ...lastCheckedAt !== undefined && { lastCheckedAt },
      ...source.kind === 'file' && { managedFile: join(source.dir, 'managed.json') },
      ...isPersonalAllowed(cached) && { personalAllowed: true },
      ...joined && { joined: true },
      ...policy !== undefined && { policy },
      ...cached?.state.workspace !== undefined && { workspace: cached.state.workspace },
      ...cached?.state.branding !== undefined && { branding: cached.state.branding },
      ...cached?.state.updates !== undefined && { updates: {
        feedManaged: cached.state.updates.feedUrl !== undefined,
        ...cached.state.updates.autoCheck !== undefined && { autoCheck: cached.state.updates.autoCheck },
        ...cached.state.updates.force !== undefined && { force: cached.state.updates.force },
        ...cached.state.updates.minVersion !== undefined && { minVersion: cached.state.updates.minVersion },
      } },
    }
  }

  /** Summary safe to hand to IT: names of things, never their values. */
  function diagnostics(): Record<string, unknown> {
    const cached = readCache()
    const state = cached?.state
    const currentStatus = status()
    return {
      ...currentStatus,
      problems: currentStatus.problems.map(redactMarketTokens),
      managedDir: options.managedDir,
      dshHome: active() ? dshHome() : undefined,
      server: source.kind === 'server' ? source.enrollment.server : undefined,
      deviceId: session?.deviceId(),
      tlsCa: (() => {
        const ca = activeEnterpriseCa()
        return ca === undefined ? { configured: false } : { configured: true, source: ca.source }
      })(),
      knowledge: {
        enabled: state?.knowledge !== undefined,
        spaceCount: state?.knowledge?.spaces.length ?? 0,
        wipePending: existsSync(join(dshHome(), KNOWLEDGE_WIPE_PENDING_FILE)),
      },
      document: state === undefined ? undefined : {
        revision: state.revision,
        issuedAt: state.issuedAt,
        source: state.source,
        modelRoutes: Object.keys(state.models?.providers ?? {}),
        credentialNames: Object.keys(state.credentials ?? {}),
        pluginIndexes: state.plugins?.indexes?.map(redactMarketTokens),
        pluginRegistry: state.plugins?.registry === undefined ? undefined : redactMarketTokens(state.plugins.registry),
        pluginFallbackRegistries: state.plugins?.fallbackRegistries?.map(redactMarketTokens),
        requiredPlugins: state.plugins?.required?.map(plugin => plugin.spec),
        blockedPlugins: state.plugins?.blocked,
        skills: state.skills?.map(skill => skill.name),
        mcps: state.mcp?.map(server => server.name),
        deniedTools: state.tools?.deny,
        agentRuntime: state.agentRuntime === undefined ? undefined : {
          python: state.agentRuntime.python ?? 'bundled',
          packages: Object.fromEntries(
            Object.entries(state.agentRuntime.packages ?? {}).map(([plat, spec]) => [
              plat,
              {
                sha256: spec?.sha256,
                ...spec?.url !== undefined && { urlHost: (() => { try { return new URL(spec.url).host } catch { return 'invalid' } })() },
              },
            ]),
          ),
        },
      },
    }
  }

  /** The organisation's skill library as this person sees it (server mode, or read-only list in file mode). */
  async function companySkills(): Promise<CompanySkill[]> {
    const currentSource = source
    if (currentSource.kind === 'file' && active()) {
      const updatedAt = currentSource.state.issuedAt
      return (currentSource.state.skills ?? []).map(skill => ({
        id: skill.name,
        title: skill.name,
        distribution: 'everyone' as const,
        version: currentSource.state.revision,
        updatedAt,
        installed: true,
      }))
    }
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看公司 Skill', 'Sign in to your organisation to see company skills'),
      current => current.listSkills(),
    )
  }

  /** Install or remove one optional skill, then apply the new document right away. */
  async function setCompanySkill(id: string, installed: boolean): Promise<CompanySkillUpdate> {
    const skills = await runAuthenticatedSessionCall(
      zh('登录企业账号后才能安装公司 Skill', 'Sign in to your organisation to install company skills'),
      current => current.setSkill(id, installed),
    )
    const outcome = await checkNow()
    // The server write succeeds before the local sync. The settings UI must not
    // call that "ready": only a clean application of the revision carrying the
    // subscription makes the skill available in a new conversation.
    const cached = readCache()
    const reflected = cached !== undefined && ((cached.state.skills ?? []).some(skill => skill.name === id) === installed)
    // 'unchanged' is only returned when the current revision already applied
    // cleanly, so both outcomes mean the subscription is in effect locally.
    const syncedNow = outcome === 'applied' || outcome === 'unchanged'
    return { skills, synced: reflected && syncedNow }
  }

  /** The organisation's MCP library as this person sees it (server mode, or read-only list in file mode). */
  async function companyMcps(): Promise<CompanyMcpServer[]> {
    const currentSource = source
    if (currentSource.kind === 'file' && active()) {
      const updatedAt = currentSource.state.issuedAt
      return (currentSource.state.mcp ?? []).map(server => ({
        id: server.name,
        title: server.name,
        transport: server.transport,
        distribution: 'everyone' as const,
        version: currentSource.state.revision,
        updatedAt,
        installed: true,
      }))
    }
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看公司 MCP', 'Sign in to your organisation to see company MCP servers'),
      current => current.listMcps(),
    )
  }

  /** Enable or disable one optional MCP server, then apply the new document right away. */
  async function setCompanyMcp(id: string, installed: boolean): Promise<CompanyMcpUpdate> {
    const mcps = await runAuthenticatedSessionCall(
      zh('登录企业账号后才能安装公司 MCP', 'Sign in to your organisation to install company MCP servers'),
      current => current.setMcp(id, installed),
    )
    const outcome = await checkNow()
    // As with skills, the server write is not enough: the signed revision must
    // reach the managed profile before a new conversation can use the server.
    const cached = readCache()
    const reflected = cached !== undefined && ((cached.state.mcp ?? []).some(server => server.name === id) === installed)
    const syncedNow = outcome === 'applied' || outcome === 'unchanged'
    return { mcps, synced: reflected && syncedNow }
  }

  function fallbackPluginItems(state: DesiredState | undefined): CompanyPluginItem[] {
    if (state === undefined) return []
    const blocked = new Set(state.plugins?.blocked ?? [])
    return (state.plugins?.required ?? [])
      .filter(entry => !blocked.has(entry.name))
      .map((entry) => {
        const exactVersion = entry.spec.startsWith(entry.name + '@') ? entry.spec.slice(entry.name.length + 1) : undefined
        const isGit = /^git\+/i.test(entry.spec)
        const version = exactVersion ?? (isGit ? (entry.spec.split('#')[1]?.split('&')[0]?.slice(0, 7) ?? '') : '')
        return {
          name: entry.name,
          title: entry.name,
          version,
          spec: entry.spec,
          distribution: entry.policy ?? 'exact',
          sourceType: isGit ? 'git' : 'npm',
        }
      })
  }

  function isEnforcedPluginItem(item: CompanyPluginItem, seededSet: ReadonlySet<string>): boolean {
    if (item.distribution === 'exact' || item.distribution === 'min') return true
    if (item.distribution === 'seed') return !seededSet.has(item.name)
    return false
  }

  function decorateCompanyPlugins(items: readonly CompanyPluginItem[]): CompanyPluginView[] {
    const installedMap = readLocalInstalledPlugins(dshHome(), DESKTOP_PROFILE)
    const seededSet = new Set(readManagedSeededPlugins(dshHome(), DESKTOP_PROFILE))
    const state = readCache()?.state
    const failureByName = new Map(lastPluginFailures.filter(f => f.name !== '').map(f => [f.name, f]))
    return items.map((item) => {
      const local = installedMap.get(item.name)
      const installed = local?.version !== undefined
      const failure = failureByName.get(item.name) ?? manualPluginErrors.get(item.name)
      const satisfied = item.distribution === 'optional'
        ? (local?.version !== undefined && local.active)
        : isPluginPolicySatisfied({ name: item.name, spec: item.spec, policy: item.distribution }, local)
      const actionRequired = isEnforcedPluginItem(item, seededSet) && !satisfied
      const canUninstall = isProtectedFromRemoval(item.name, item, state) === undefined
      const { registry: _omittedRegistry, ...publicItem } = item
      return {
        ...publicItem,
        installed,
        active: local?.active === true,
        ...local?.version !== undefined && { installedVersion: local.version },
        satisfied,
        actionRequired,
        canUninstall,
        ...failure !== undefined && { lastError: failure.message, retryable: failure.retryable },
      }
    })
  }

  async function resolveCompanyPluginItems(): Promise<CompanyPluginItem[]> {
    const currentSource = source
    if (currentSource.kind === 'file' && active()) {
      return fallbackPluginItems(readCache()?.state ?? currentSource.state)
    }
    const notSignedInMsg = zh('登录企业账号后才能查看公司插件', 'Sign in to your organisation to see company plugins')
    const current = serverSession()
    if (!active() || current === undefined) throw new Error(notSignedInMsg)
    if (!current.isSignedIn()) {
      void triggerMissingSession()
      throw new Error(notSignedInMsg)
    }
    try {
      const remote = await current.listPlugins()
      if (remote !== undefined) return remote
      const cached = readCache()
      return cached !== undefined && isServerCacheUsableOffline(cached, Date.now())
        ? fallbackPluginItems(cached.state)
        : []
    } catch (error) {
      if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
        void triggerTerminalSessionError(error)
        throw error
      }
      const cached = readCache()
      if (cached !== undefined && isServerCacheUsableOffline(cached, Date.now())) {
        return fallbackPluginItems(cached.state)
      }
      throw error
    }
  }

  async function companyPlugins(): Promise<CompanyPluginView[]> {
    return decorateCompanyPlugins(await resolveCompanyPluginItems())
  }

  function allowedRegistriesForItem(item: CompanyPluginItem, state: DesiredState | undefined): string[] {
    if (item.sourceType === 'hosted' && typeof item.registry === 'string' && item.registry !== '') {
      // Self-hosted packages must never fall back to public registries to prevent dependency confusion and misleading 404s.
      return [item.registry]
    }
    const out: string[] = []
    if (typeof item.registry === 'string' && item.registry !== '') out.push(item.registry)
    if (state !== undefined) {
      for (const url of pluginRegistries(state)) {
        if (!out.includes(url)) out.push(url)
      }
    }
    return out
  }

  async function syncGlobalPluginProblems(state: DesiredState | undefined): Promise<void> {
    pluginProblems = lastPluginFailures.map(f => f.message)
    syncProblems()
    if (state !== undefined) {
      lastApplication = { revision: state.revision, applied: problems.length === 0 }
      await report(state, problems.length === 0 ? 'applied' : 'partial')
    }
    options.onStatusChanged?.()
  }

  async function installSingleCompanyPluginUnlocked(item: CompanyPluginItem, state: DesiredState | undefined): Promise<{ ok: boolean; error?: string }> {
    if (stopped || !active()) {
      return { ok: false, error: zh('企业配置已停用，无法安装插件', 'Organisation configuration is no longer active') }
    }
    const blocked = new Set(state?.plugins?.blocked ?? [])
    if (blocked.has(item.name)) {
      return { ok: false, error: zh('该插件已被企业禁用，无法安装', 'This plugin is blocked by your organisation') }
    }
    const signedReq = item.distribution === 'optional'
      ? undefined
      : state?.plugins?.required?.find(req => req.name === item.name)
    const effectiveSpec = signedReq?.spec ?? item.spec
    const enforced = isEnforcedPluginItem(item, new Set(readManagedSeededPlugins(dshHome(), DESKTOP_PROFILE)))
    const res = await installSinglePlugin(
      {
        name: item.name,
        spec: effectiveSpec,
        markSeeded: item.distribution === 'seed',
        trackRequired: item.distribution === 'exact' || item.distribution === 'min',
      },
      dshHome(),
      options.runPluginCommand,
      {
        targetProfile: DESKTOP_PROFILE,
        chinese: options.chinese,
        registries: allowedRegistriesForItem(item, state),
      },
    )
    if (res.ok) {
      manualPluginErrors.delete(item.name)
      pluginScheduler.clearEntry('install', item.name)
      const hadGlobalFailure = lastPluginFailures.some(f => f.name === item.name)
      if (hadGlobalFailure) {
        lastPluginFailures = lastPluginFailures.filter(f => f.name !== item.name)
        await syncGlobalPluginProblems(state)
      }
    } else if (res.failure !== undefined) {
      const hadGlobalFailure = lastPluginFailures.some(f => f.name === item.name)
      if (enforced || hadGlobalFailure) {
        lastPluginFailures = pluginScheduler.recordOutcome(
          { install: [{ name: item.name, spec: effectiveSpec }], remove: [] },
          [res.failure],
          Date.now(),
        )
        manualPluginErrors.delete(item.name)
        await syncGlobalPluginProblems(state)
      } else {
        manualPluginErrors.set(item.name, { message: res.failure.message, retryable: res.failure.retryable })
      }
    }
    return res.ok ? { ok: true } : { ok: false, error: res.failure?.message }
  }

  async function installCompanyPlugin(name: string): Promise<CompanyPluginInstallResult> {
    const items = await resolveCompanyPluginItems()
    const target = items.find(item => item.name === name)
    if (target === undefined) {
      return {
        plugins: decorateCompanyPlugins(items),
        installed: false,
        error: zh('未在当前企业配置或插件市场中找到该插件', 'Plugin is not listed in your organisation policy or market'),
      }
    }
    const outcome = await runSerialized(() => installSingleCompanyPluginUnlocked(target, readCache()?.state))
    return {
      plugins: decorateCompanyPlugins(items),
      installed: outcome.ok,
      ...outcome.error !== undefined && { error: outcome.error },
    }
  }

  function isProtectedFromRemoval(name: string, target: CompanyPluginItem | undefined, state: DesiredState | undefined): string | undefined {
    const cachedReq = state?.plugins?.required?.find(item => item.name === name)
    const cachedEnforced = cachedReq !== undefined && (cachedReq.policy === undefined || cachedReq.policy === 'exact' || cachedReq.policy === 'min')
    if (cachedEnforced || target?.distribution === 'exact' || target?.distribution === 'min') {
      return zh('该插件为企业必装插件，无法卸载', 'This plugin is required by your organisation and cannot be removed')
    }
    if ((state?.plugins?.indexes?.length ?? 0) > 0 && name === PLUGIN_MARKET_BUNDLE) {
      return zh('该组件由企业插件市场策略锁定，无法卸载', 'This bundle is protected by your organisation plugin index policy')
    }
    return undefined
  }

  async function removeCompanyPlugin(name: string): Promise<CompanyPluginRemoveResult> {
    const items = await resolveCompanyPluginItems()
    const target = items.find(item => item.name === name)
    const preCheckError = isProtectedFromRemoval(name, target, readCache()?.state)
    if (preCheckError !== undefined) {
      return {
        plugins: decorateCompanyPlugins(items),
        removed: false,
        error: preCheckError,
      }
    }
    if (target === undefined) {
      return {
        plugins: decorateCompanyPlugins(items),
        removed: false,
        error: zh('未在当前企业配置或插件市场中找到该插件', 'Plugin is not listed in your organisation policy or market'),
      }
    }
    const outcome = await runSerialized(async () => {
      if (stopped || !active()) {
        return { ok: false, error: zh('企业配置已停用，无法卸载插件', 'Organisation configuration is no longer active') }
      }
      const state = readCache()?.state
      const lockedError = isProtectedFromRemoval(name, target, state)
      if (lockedError !== undefined) {
        return { ok: false, error: lockedError }
      }
      const res = await removeSinglePlugin(name, dshHome(), options.runPluginCommand, {
        targetProfile: DESKTOP_PROFILE,
        chinese: options.chinese,
        registries: state === undefined ? [] : pluginRegistries(state),
      })
      if (res.ok) {
        manualPluginErrors.delete(name)
        pluginScheduler.clearEntry('remove', name)
        if (lastPluginFailures.some(f => f.name === name)) {
          lastPluginFailures = lastPluginFailures.filter(f => f.name !== name)
          await syncGlobalPluginProblems(state)
        }
        return { ok: true }
      }
      if (res.failure !== undefined) {
        manualPluginErrors.set(name, { message: res.failure.message, retryable: res.failure.retryable })
      }
      return { ok: false, error: res.failure?.message }
    })
    return {
      plugins: decorateCompanyPlugins(items),
      removed: outcome.ok,
      ...outcome.error !== undefined && { error: outcome.error },
    }
  }

  async function installAllPendingPlugins(): Promise<CompanyPluginBatchInstallResult> {
    const items = await resolveCompanyPluginItems()
    const pendingNames = new Set(decorateCompanyPlugins(items).filter(item => item.actionRequired).map(item => item.name))
    const pending = items.filter(item => pendingNames.has(item.name))
    let succeeded = 0
    const errors: string[] = []
    if (pending.length > 0) {
      await runSerialized(async () => {
        const state = readCache()?.state
        for (const item of pending) {
          if (stopped || !active()) {
            errors.push(zh('企业配置已停用，已中止批量安装', 'Organisation configuration is no longer active'))
            break
          }
          const outcome = await installSingleCompanyPluginUnlocked(item, state)
          if (outcome.ok) succeeded += 1
          else if (outcome.error !== undefined) errors.push(outcome.error)
        }
      })
    }
    return {
      plugins: decorateCompanyPlugins(items),
      attempted: pending.length,
      succeeded,
      failed: pending.length - succeeded,
      errors,
    }
  }

  /**
   * Sign out. For an organisation the person joined themselves this is also
   * leaving: the enrollment goes, and the next start is personal use again.
   * The organisation's sessions stay in its data home.
   */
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

  async function prepareJoinTarget(input: string): Promise<
    | {
      ok: true
      organization: { id: string; name: string }
      server: string
      fingerprint?: string
      check: JoinCheck
      trialCa?: { serverOrigin: string; pem: string; certs: X509Certificate[] }
      checkCodeMismatch: () => string
    }
    | { ok: false; error: string }
  > {
    if (source.kind !== 'personal') return { ok: false, error: zh('这台电脑已经由组织管理', 'This computer is already managed by an organisation') }
    const address = parseJoinAddress(input)
    if ('problem' in address) {
      const messages: Record<JoinAddressProblem, string> = {
        'empty': zh('请先填写加入地址', 'Enter the join address first'),
        'invalid': zh('加入地址格式不正确。请粘贴组织管理员提供的完整加入地址。', 'Invalid join address. Paste the full join address from your administrator.'),
        'bad-code': zh('加入地址末尾的校验码不完整。请向管理员/IT 索取完整的加入地址。', 'The check code at the end of the address is incomplete. Ask your administrator/IT for the complete join address.'),
        'needs-code': zh('这是 HTTP 地址：请向管理员/IT 索取完整的加入地址（末尾带 #key= 校验码）。', 'This is an HTTP address: ask your administrator/IT for the complete join address (it ends with #key= and a check code).'),
      }
      return { ok: false, error: messages[address.problem] }
    }
    const { server, fingerprint } = address
    const checkCodeMismatch = (): string => zh(
      '组织公钥和加入地址里的校验码对不上。可能是地址抄错了、组织换过公钥，也可能有人冒充这个服务端；请向管理员/IT 索取新的完整加入地址。',
      'The organisation\'s keys do not match the check code in the join address. The address may be mistyped or out of date after a key change, or someone may be posing as this server; ask your administrator/IT for a new complete join address.')
    let organization: { id: string; name: string }
    let discoveredFingerprint: string | undefined
    let trialCa: { serverOrigin: string; pem: string; certs: X509Certificate[] } | undefined
    try {
      const discovered = await discoverServer(server, options.fetchImpl ?? fetch, options.chinese)
      organization = discovered.organization
      discoveredFingerprint = discovered.keyFingerprint
    } catch (error) {
      if (server.startsWith('https:') && isTlsCertificateError(error)) {
        if (fingerprint === undefined) {
          return {
            ok: false,
            error: zh(
              '该 HTTPS 服务端使用了未被系统信任的自签证书。请使用管理员提供的含 #key= 校验码的完整加入地址，或先将企业根证书导入系统信任库。',
              'This HTTPS server uses an untrusted self-signed certificate. Use the full join address with #key= from your administrator, or install the enterprise root CA in the OS trust store.',
            ),
          }
        }
        let caResponse: { status: number; body?: unknown }
        try {
          caResponse = await (options.fetchTlsCaUntrusted ?? fetchSignedTlsCaUntrusted)(server)
        } catch (bootstrapError) {
          return {
            ok: false,
            error: zh(
              '无法从该自签 HTTPS 服务端拉取企业 CA 证书。',
              'Could not fetch the enterprise CA bundle from this self-signed HTTPS server.',
            ) + ' (' + errorDetail(bootstrapError) + ')',
          }
        }
        if (caResponse.status === 404) {
          return {
            ok: false,
            error: zh(
              '该服务端使用自签 HTTPS 证书，且未配置 DSMATRIX_TLS_CA_FILE 下发根证书。请联系管理员配置企业 CA 或将根证书导入系统信任库。',
              'This server uses a self-signed HTTPS certificate and has not configured DSMATRIX_TLS_CA_FILE. Ask your administrator to configure it or trust the root CA on this device.',
            ),
          }
        }
        if (caResponse.status !== 200) {
          return {
            ok: false,
            error: zh(
              '拉取企业 CA 证书失败（HTTP ' + String(caResponse.status) + '）。',
              'Failed to fetch the enterprise CA bundle (HTTP ' + String(caResponse.status) + ').',
            ),
          }
        }
        const verifiedCa = verifyEnterpriseTlsCaBundle(caResponse.body, {
          expectedServerOrigin: server,
          expectedFingerprint: fingerprint,
        })
        if (!verifiedCa.ok) {
          return { ok: false, error: checkCodeMismatch() }
        }
        let parsedCa: ReturnType<typeof parseAndValidateCaPem>
        try {
          parsedCa = parseAndValidateCaPem(verifiedCa.value.caPem)
        } catch {
          return { ok: false, error: checkCodeMismatch() }
        }
        trialCa = { serverOrigin: server, pem: parsedCa.pem, certs: parsedCa.certs }
        try {
          const discoverWithCa = async () => options.withTrialTlsCa !== undefined
            ? await discoverServer(server, options.fetchImpl ?? fetch, options.chinese)
            : await discoverServer(server, createNodeCaFetch(parsedCa.pem), options.chinese)
          const discovered = options.withTrialTlsCa !== undefined
            ? await options.withTrialTlsCa(trialCa, discoverWithCa)
            : await discoverWithCa()
          organization = discovered.organization
          discoveredFingerprint = discovered.keyFingerprint
        } catch (retryError) {
          return {
            ok: false,
            error: retryError instanceof SessionError ? retryError.message : zh(
              '已校验企业 CA，但连接该 HTTPS 服务端时证书校验仍未通过（请确认服务端证书 SAN 包含当前域名或 IP）。',
              'The enterprise CA was verified, but TLS validation still failed (ensure the server certificate SAN matches this hostname or IP).',
            ) + ' (' + errorDetail(retryError) + ')',
          }
        }
      } else {
        return {
          ok: false,
          error: error instanceof SessionError ? error.message : zh(
            '无法连接这个企业服务器。请检查网络或公司 VPN 后重试；如果仍然失败，请联系管理员/IT。',
            'This organisation server cannot be reached. Check your network or company VPN and try again; if it still fails, contact your administrator/IT.') + ' (' + errorDetail(error) + ')',
        }
      }
    }
    if (fingerprint !== undefined && discoveredFingerprint !== undefined && discoveredFingerprint !== fingerprint) {
      return { ok: false, error: checkCodeMismatch() }
    }
    return {
      ok: true,
      organization,
      server,
      ...(fingerprint !== undefined && { fingerprint }),
      check: {
        checked: fingerprint !== undefined,
        plainHttp: server.startsWith('http:'),
        ...(trialCa !== undefined && { customCa: true }),
      },
      ...(trialCa !== undefined && { trialCa }),
      checkCodeMismatch,
    }
  }

  /** Discover and validate an organisation join target without opening the browser or writing files. */
  async function previewJoinOrganisation(input: string): Promise<JoinPreviewResult> {
    const target = await prepareJoinTarget(input)
    if (!target.ok) return target
    return {
      ok: true,
      organization: target.organization,
      server: target.server,
      check: target.check,
    }
  }

  /**
   * Join an organisation from the client's settings, on a machine IT does not
   * manage. The person signs in first, in their own browser; only then does
   * the server hand over the organisation's keys, and only then is anything
   * written. `confirm` is asked between finding the server and opening the
   * browser, with the organisation's name. The caller restarts on success.
   */
  async function joinOrganisation(input: string, confirm: (organization: string, server: string, check: JoinCheck, organizationId?: string) => Promise<boolean>, signal?: AbortSignal): Promise<JoinResult> {
    if (joinInFlight) {
      return {
        ok: false,
        error: zh('已有加入组织流程正在进行中，请稍候。', 'An organisation join is already in progress. Please wait.'),
      }
    }
    joinInFlight = true
    try {
      return await runJoinOrganisation(input, confirm, signal)
    } finally {
      joinInFlight = false
    }
  }

  async function runJoinOrganisation(input: string, confirm: (organization: string, server: string, check: JoinCheck, organizationId?: string) => Promise<boolean>, signal?: AbortSignal): Promise<JoinResult> {
    if (isAborted(signal)) {
      return { ok: false, cancelled: true, error: zh('登录没有完成。请重新登录。', 'Sign-in did not complete. Sign in again.') }
    }
    const target = await prepareJoinTarget(input)
    if (isAborted(signal)) {
      return { ok: false, cancelled: true, error: zh('登录没有完成。请重新登录。', 'Sign-in did not complete. Sign in again.') }
    }
    if (!target.ok) return { ok: false, error: target.error }
    const { organization, server, fingerprint, check, trialCa, checkCodeMismatch } = target
    if (!await confirm(organization.name, server, check, organization.id)) return { ok: false, cancelled: true }
    if (isAborted(signal)) {
      return { ok: false, cancelled: true, error: zh('登录没有完成。请重新登录。', 'Sign-in did not complete. Sign in again.') }
    }
    let secrets: SecretCodec
    try {
      secrets = await options.secrets()
    } catch (error) {
      return { ok: false, error: zh('企业登录已暂停。', 'Organisation sign-in is paused. ') + errorDetail(error) }
    }
    const trialFetch = trialCa !== undefined && options.withTrialTlsCa === undefined
      ? createNodeCaFetch(trialCa.pem)
      : options.fetchImpl
    const trial = new ServerSession({
      // Keys are not known yet; nothing signed is verified before fetchEnrollment.
      enrollment: { schema: ENROLLMENT_SCHEMA, version: 1, server, organization, keys: [] },
      home: root,
      secrets,
      openBrowser: options.openBrowser,
      clientVersion: options.clientVersion,
      chinese: options.chinese,
      fetchImpl: trialFetch,
      callbackPage: callbackPage(),
    })
    const executeJoin = async (): Promise<JoinResult> => {
      const temporary = `${joinedPath}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
      const userCaPath = join(root, ENTERPRISE_CA_FILE)
      const previousEnrollment = existsSync(joinedPath) ? readFileSync(joinedPath) : undefined
      const previousUserCa = existsSync(userCaPath) ? readFileSync(userCaPath, 'utf8') : undefined
      const previousPersonalChoice = existsSync(personalChoicePath) ? readFileSync(personalChoicePath) : undefined
      let wroteUserCa = false
      let wroteEnrollment = false
      let removedPersonalChoice = false
      try {
        await trial.signIn(signal)
        options.focusApp?.()
        const enrollment = await trial.fetchEnrollment(signal)
        if (fingerprint !== undefined && keyFingerprint(enrollment.keys) !== fingerprint) {
          throw new SessionError('invalid-response', checkCodeMismatch())
        }
        mkdirSync(root, { recursive: true, mode: 0o700 })
        if (trialCa !== undefined) {
          const caPath = writeUserEnterpriseCa(root, trialCa.pem)
          wroteUserCa = true
          options.onTlsCaChanged?.({
            serverOrigin: server,
            path: caPath,
            pem: trialCa.pem,
            certs: trialCa.certs,
            source: 'user',
          })
        }
        writeFileSync(temporary, JSON.stringify(enrollment, undefined, 2) + '\n', { flag: 'wx', mode: 0o600 })
        renameSync(temporary, joinedPath)
        wroteEnrollment = true
        rmSync(personalChoicePath, { force: true })
        removedPersonalChoice = true
        clearRetiredNotice()
        options.log('[enterprise] joined ' + enrollment.organization.id + ' at ' + server)
        return { ok: true, organization: enrollment.organization.name }
      } catch (error) {
        try {
          rmSync(temporary, { force: true })
        } catch (rollbackError) {
          options.log('[enterprise] join rollback temp cleanup warning: ' + errorDetail(rollbackError))
        }
        if (wroteEnrollment) {
          try {
            if (previousEnrollment !== undefined) {
              writeAtomicFile(joinedPath, previousEnrollment)
            } else {
              rmSync(joinedPath, { force: true })
            }
          } catch (rollbackError) {
            options.log('[enterprise] join rollback enrollment warning: ' + errorDetail(rollbackError))
          }
        }
        if (removedPersonalChoice && previousPersonalChoice !== undefined) {
          try {
            writeFileSync(personalChoicePath, previousPersonalChoice, { mode: 0o600 })
          } catch (rollbackError) {
            options.log('[enterprise] join rollback personal-mode warning: ' + errorDetail(rollbackError))
          }
        }
        if (wroteUserCa) {
          try {
            if (previousUserCa !== undefined) {
              try {
                writeUserEnterpriseCa(root, previousUserCa)
              } catch {
                removeUserEnterpriseCa(root)
              }
            } else {
              removeUserEnterpriseCa(root)
            }
            options.onTlsCaChanged?.(activeEnterpriseCa())
          } catch (rollbackError) {
            options.log('[enterprise] join rollback CA warning: ' + errorDetail(rollbackError))
          }
        }
        // Leave nothing half-joined: mark any newly registered server device as left, then clear local credentials.
        await trial.leave().catch(() => undefined)
        await trial.signOut().catch(() => undefined)
        try {
          trial.forgetDevice()
        } catch {
          // Best-effort cleanup of local device key file.
        }
        if (error instanceof SessionError && error.kind === 'cancelled') return { ok: false, cancelled: true, error: zh('登录没有完成。请重新登录。', 'Sign-in did not complete. Sign in again.') }
        return { ok: false, error: explainJoinFailure(error) }
      }
    }
    if (trialCa !== undefined && options.withTrialTlsCa !== undefined) {
      return await options.withTrialTlsCa(trialCa, executeJoin)
    }
    return await executeJoin()
  }

  function managedUpdates(): DesiredState['updates'] | undefined {
    if (!active()) return undefined
    const cached = readCache()
    if (cached !== undefined) return cached.state.updates
    // File-mode documents are already on disk; the first session has no cache yet.
    return source.kind === 'file' ? source.state.updates : undefined
  }

  function agentRuntimePolicy(): DesiredState['agentRuntime'] | undefined {
    if (!active()) return undefined
    const cached = readCache()
    if (cached !== undefined) return cached.state.agentRuntime
    return source.kind === 'file' ? source.state.agentRuntime : undefined
  }

  /** Both enterprise and personal modes default to auto (local-first). */
  function pythonMode(): 'bundled' | 'local-first' {
    if (!active()) return 'local-first'
    return agentRuntimePolicy()?.python ?? 'local-first'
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
  async function companyQuotas(): Promise<QuotaListResponse> {
    const current = serverSession()
    if (!active() || current === undefined) return { timeZone: 'UTC', quotas: [] }
    if (!current.isSignedIn()) {
      void triggerMissingSession()
      return { timeZone: 'UTC', quotas: [] }
    }
    try {
      return await current.listQuotas()
    } catch (error) {
      if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
        void triggerTerminalSessionError(error)
      }
      throw error
    }
  }

  /** Account overview: effective profiles, active devices, password status. */
  async function companyAccount(): Promise<ClientAccountOverview> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看账号与设备信息', 'Sign in to your organisation to view account and device information'),
      current => current.getAccount(),
    )
  }

  /** Self-revoke one of the current user's other devices. */
  async function revokeOwnDevice(id: string): Promise<ClientAccountOverview> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能管理设备', 'Sign in to your organisation to manage devices'),
      async (current) => {
        await current.revokeDevice(id)
        return current.getAccount()
      },
    )
  }

  /** Change the current user's local password (also signs out other devices). */
  async function changeOwnPassword(currentPassword: string, newPassword: string): Promise<void> {
    await runAuthenticatedSessionCall(
      zh('登录企业账号后才能修改密码', 'Sign in to your organisation to change your password'),
      current => current.changePassword(currentPassword, newPassword),
    )
  }

  /** List skill submissions sent by the current employee. */
  async function companySkillSubmissions(): Promise<ClientSkillSubmission[]> {
    const current = serverSession()
    if (!active() || current === undefined) return []
    if (!current.isSignedIn()) {
      void triggerMissingSession()
      return []
    }
    try {
      return await current.listSkillSubmissions()
    } catch (error) {
      if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
        void triggerTerminalSessionError(error)
      }
      throw error
    }
  }

  /** Submit a skill proposal to the organisation for administrator review. */
  async function submitCompanySkill(input: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }): Promise<ClientSkillSubmission[]> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能提交 Skill 审核', 'Sign in to your organisation to submit skills'),
      async (current) => {
        await current.submitSkill(input)
        return current.listSkillSubmissions()
      },
    )
  }

  /** Withdraw a pending skill submission created by the current employee. */
  async function withdrawCompanySkillSubmission(id: string): Promise<ClientSkillSubmission[]> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能撤回 Skill 投稿', 'Sign in to your organisation to withdraw skill submissions'),
      async (current) => {
        await current.withdrawSkillSubmission(id)
        return current.listSkillSubmissions()
      },
    )
  }

  async function getPreferences(): Promise<UserPreferencesResponse> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能读取偏好设置', 'Sign in to your organisation to read preferences'),
      current => current.getPreferences(),
    )
  }

  async function updatePreferences(patch: UserPreferencesPayload): Promise<UserPreferencesResponse> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能更新偏好设置', 'Sign in to your organisation to update preferences'),
      current => current.updatePreferences(patch),
    )
  }

  async function listSessionCatalog(): Promise<{ sessions: SessionCatalogEntry[] }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能读取跨端会话目录', 'Sign in to your organisation to view cross-device sessions'),
      current => current.listSessionCatalog(),
    )
  }

  async function syncSessionCatalog(entries: SessionCatalogEntryInput[]): Promise<{ ok: true; synced: number }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能同步会话目录', 'Sign in to your organisation to sync session catalog'),
      current => current.syncSessionCatalog(entries),
    )
  }

  async function syncPersonalSchedules(payload: PersonalScheduleSyncRequest): Promise<PersonalScheduleSyncResponse> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能同步个人定时任务', 'Sign in to your organisation to sync personal schedules'),
      current => current.syncPersonalSchedules(payload),
    )
  }

  async function syncPersonalScheduleChunk(payload: PersonalScheduleSyncChunkRequest): Promise<PersonalScheduleSyncChunkResponse> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能同步个人定时任务', 'Sign in to your organisation to sync personal schedules'),
      current => current.syncPersonalScheduleChunk(payload),
    )
  }

  async function listComputerNodes(): Promise<{ nodes: ComputerNodeRecord[] }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看可用电脑节点', 'Sign in to your organisation to view computer nodes'),
      current => current.listComputerNodes(),
    )
  }

  async function listSchedules(options?: { cursor?: string; limit?: number; sourceDeviceId?: string }): Promise<{
    schedules: unknown[]
    ownedServiceJobs: unknown[]
    hasMore?: boolean
    nextCursor?: string | null
    totalCount?: number
    sourceDevices?: unknown[]
  }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看个人定时任务', 'Sign in to your organisation to view personal schedules'),
      current => current.listSchedules(options),
    )
  }

  async function updateComputerNode(deviceId: string, patch: { remoteDispatchEnabled?: boolean; deviceKind?: 'desktop' | 'computer_node' }): Promise<{ ok: boolean }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能修改电脑节点设置', 'Sign in to your organisation to update computer node settings'),
      current => current.updateComputerNode(deviceId, patch),
    )
  }

  async function getWorkspace(): Promise<Record<string, unknown>> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看云端工作区状态', 'Sign in to your organisation to view cloud workspace status'),
      current => current.getWorkspace(),
    )
  }

  async function getPersonalIm(): Promise<Record<string, unknown>> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看 IM 渠道状态', 'Sign in to your organisation to view IM channel status'),
      current => current.getPersonalIm(),
    )
  }

  async function createPersonalImBindCode(provider: string, accountId?: string): Promise<Record<string, unknown>> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能生成 IM 绑定码', 'Sign in to your organisation to generate an IM bind code'),
      current => current.createPersonalImBindCode(provider, accountId),
    )
  }

  async function startPersonalWeixinQr(): Promise<Record<string, unknown>> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能扫码绑定个人微信', 'Sign in to your organisation to bind personal Weixin'),
      current => current.startPersonalWeixinQr(),
    )
  }

  async function pollPersonalWeixinQr(qrId: string): Promise<Record<string, unknown>> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查询微信扫码状态', 'Sign in to your organisation to poll Weixin QR status'),
      current => current.pollPersonalWeixinQr(qrId),
    )
  }

  async function unbindPersonalImAccount(accountId: string): Promise<{ ok: boolean }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能解除个人 IM 绑定', 'Sign in to your organisation to unbind a personal IM account'),
      current => current.unbindPersonalImAccount(accountId),
    )
  }

  async function listRuns(status?: string): Promise<{ runs: unknown[]; ownedServiceRuns: unknown[] }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看任务记录', 'Sign in to your organisation to view task runs'),
      current => current.listRuns(status),
    )
  }

  async function getRunDetail(
    runId: string,
    options?: { eventOrder?: 'asc' | 'desc'; eventCursor?: string; eventLimit?: number; channel?: string },
  ): Promise<unknown> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看任务详情', 'Sign in to your organisation to view run details'),
      current => current.getRunDetail(runId, options),
    )
  }

  async function createRun(input: CreateMemberRunRequest): Promise<unknown> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能派发远程任务', 'Sign in to your organisation to dispatch remote tasks'),
      current => current.createRun(input),
    )
  }

  async function cancelRun(runId: string, reason?: string): Promise<unknown> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能取消任务', 'Sign in to your organisation to cancel tasks'),
      current => current.cancelRun(runId, reason),
    )
  }

  async function emergencyStopDeviceRuns(reason = 'emergency_stop'): Promise<{
    ok: boolean
    cancelled: number
    remainingActive: number
    failedRunIds: string[]
    error?: string
  }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能执行紧急停止', 'Sign in to your organisation to trigger emergency stop'),
      current => current.emergencyStopDeviceRuns(reason),
    )
  }

  async function pollDeviceRun(signal?: AbortSignal): Promise<import('@dsmatrix/protocol').DeviceRunPollResponse> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能接收远程任务', 'Sign in to your organisation to receive remote tasks'),
      current => current.pollDeviceRun(signal),
    )
  }

  async function heartbeatDeviceRun(runId: string, leaseToken: string, body: import('@dsmatrix/protocol').RunnerHeartbeatRequest, signal?: AbortSignal): Promise<{ ok: true; leaseExpiresAt: number; leaseTtlMs?: number; cancel: boolean }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能更新任务心跳', 'Sign in to your organisation to update task heartbeats'),
      current => current.heartbeatDeviceRun(runId, leaseToken, body, signal),
    )
  }

  async function postDeviceRunEvents(runId: string, leaseToken: string, body: import('@dsmatrix/protocol').RunnerEventsBatchRequest): Promise<{ accepted: number; duplicates: number }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能上报任务日志', 'Sign in to your organisation to upload task events'),
      current => current.postDeviceRunEvents(runId, leaseToken, body),
    )
  }

  async function completeDeviceRun(runId: string, leaseToken: string, body: import('@dsmatrix/protocol').RunnerCompleteRequest): Promise<unknown> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能提交任务结果', 'Sign in to your organisation to submit task results'),
      current => current.completeDeviceRun(runId, leaseToken, body),
    )
  }

  async function uploadDeviceRunArtifact(
    runId: string,
    leaseToken: string,
    relPath: string,
    data: Buffer,
    contentType = 'application/octet-stream',
  ): Promise<unknown> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能上传输出文件', 'Sign in to your organisation to upload output files'),
      current => current.uploadDeviceRunArtifact(runId, leaseToken, relPath, data, contentType),
    )
  }

  async function fetchSkillBundle(sha256Hex: string): Promise<Record<string, string>> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能拉取 Skill 资源', 'Sign in to your organisation to fetch skill bundles'),
      current => current.fetchSkillBundle(sha256Hex),
    )
  }

  async function requestVncTicket(approvalId: string): Promise<{ ticket: string; url: string; expiresAt: string }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能打开限时远程接管', 'Sign in to your organisation to open timed remote takeover'),
      current => current.requestVncTicket(approvalId),
    )
  }

  async function downloadRunArtifact(artifactId: string, destPath: string, signal?: AbortSignal): Promise<{ sizeBytes: number }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能下载输出文件', 'Sign in to your organisation to download output files'),
      current => current.downloadRunArtifact(artifactId, destPath, signal),
    )
  }

  async function listApprovals(status?: string): Promise<{ approvals: ApprovalRequestRecord[] }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看审批列表', 'Sign in to your organisation to view approvals'),
      current => current.listApprovals(status),
    )
  }

  async function createApproval(input: CreateApprovalRequestInput): Promise<ApprovalRequestRecord> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能发起审批请求', 'Sign in to your organisation to create approval requests'),
      current => current.createApproval(input),
    )
  }

  async function getApproval(id: string, waitMs = 0, signal?: AbortSignal): Promise<ApprovalRequestRecord> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查询审批状态', 'Sign in to your organisation to query approval status'),
      current => current.getApproval(id, waitMs, signal),
    )
  }

  async function decideApproval(id: string, input: DecideApprovalRequestInput): Promise<ApprovalRequestRecord> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能处理审批', 'Sign in to your organisation to decide approvals'),
      current => current.decideApproval(id, input),
    )
  }

  async function uploadApprovalScreenshot(png: Buffer, signal?: AbortSignal): Promise<{ sha256: string; sizeBytes: number }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能上传审批截图', 'Sign in to your organisation to upload approval screenshots'),
      current => current.uploadApprovalScreenshot(png, signal),
    )
  }

  async function fetchApprovalScreenshotDataUrl(id: string, signal?: AbortSignal): Promise<string | null> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看审批截图', 'Sign in to your organisation to view approval screenshots'),
      current => current.fetchApprovalScreenshotDataUrl(id, signal),
    )
  }

  function currentDeviceId(): string | undefined {
    return serverSession()?.deviceId()
  }

  function trustedKeys(): Array<{ keyId: string; publicKey: string }> {
    return source.kind === 'server' ? source.enrollment.keys : []
  }

  function serverUrl(): string | undefined {
    return source.kind === 'server' ? source.enrollment.server : undefined
  }

  function buildCredentialEncryptionReadiness(
    error: CredentialEncryptionError,
    interactive: boolean,
    gateOverride?: { organization: string; server: string; personalAllowed: boolean },
  ): Readiness {
    const personalAllowed = gateOverride?.personalAllowed ?? isPersonalAllowed()
    const gate = gateOverride ?? {
      organization: organizationName() ?? (source.kind === 'server' ? source.enrollment.organization.name : ''),
      server: source.kind === 'server' ? source.enrollment.server : '',
      personalAllowed,
    }
    if (error instanceof DeviceKeyDecryptionError) {
      if (interactive) {
        return {
          kind: 'sign-in',
          ...gate,
          reason: zh(
            '由于系统环境发生变化，本机原有的登录凭据已失效，请重新登录以验证当前设备。',
            'Your saved device credentials are no longer valid after a system environment change. Sign in again to re-enrol this device.',
          ),
        }
      }
      return {
        kind: 'blocked',
        title: zh('本地设备凭据已失效', 'Device credentials need to be reset'),
        reason: zh(
          '由于系统环境发生变化（常见于云桌面重建、系统迁移或重置），本机原有的登录凭据已失效。点击「重置设备凭据并重新登录」可重新验证当前设备，本地会话与工作区文件不受影响。',
          'Your saved device credentials are no longer valid after a system environment change (for example, after a cloud desktop rebuild or system reset). Click "Reset device credentials and sign in" to re-enrol this device. Your local conversations and files will not be removed.',
        ),
        personalAllowed,
        recoverableDeviceKey: true,
      }
    }
    const genericReason = error instanceof MacKeychainAccessError
      ? zh(
          '无法访问 macOS 系统钥匙串，请允许 DSMatrix 访问钥匙串后重试。',
          error.message,
        )
      : zh(
          '系统凭据加密服务当前不可用，请检查系统账户锁屏或凭据存储服务状态后重试。',
          error.message,
        )
    if (interactive) {
      return { kind: 'sign-in', ...gate, reason: genericReason }
    }
    return {
      kind: 'blocked',
      title: error instanceof MacKeychainAccessError
        ? zh('需要钥匙串访问权限', 'Keychain access required')
        : zh('凭据加密服务不可用', 'Credential encryption unavailable'),
      reason: genericReason,
      personalAllowed,
    }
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
    pollDeviceRun, heartbeatDeviceRun, postDeviceRunEvents, completeDeviceRun, uploadDeviceRunArtifact, fetchSkillBundle, requestVncTicket, downloadRunArtifact, reapplyLocalFiles,
    listApprovals, createApproval, getApproval, decideApproval, uploadApprovalScreenshot, fetchApprovalScreenshotDataUrl, currentDeviceId, trustedKeys, serverUrl,
    managedUpdates, managedUpdateTrust, activeEnterpriseCa, agentRuntimePolicy, pythonMode, reportAgentRuntimeChange, personalOption, choosePersonal, beforeLaunch,
    currentDesiredState: () => readCache()?.state,
    branding: () => (personalChosen || source.kind === 'personal' ? undefined : readCache()?.state.branding),
    stop,
    waitIdle,
  }
}

export type EnterpriseController = ReturnType<typeof createEnterpriseController>
