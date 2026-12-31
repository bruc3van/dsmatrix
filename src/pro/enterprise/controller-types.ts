import type { X509Certificate } from 'node:crypto'
import { readdirSync } from 'node:fs'
import type {
  CompanyMcpServer,
  CompanyPluginItem,
  CompanySkill,
  DesiredState,
  DeviceAgentRuntimeReport,
  EnterpriseBranding,
} from '@dsmatrix/protocol'
import type { DiagnosticsSyncRecord } from '../diagnostics/types.ts'
import type { PluginCommandRunner, PluginSyncFailure, PluginSyncReport } from '@dsmatrix/runtime-reconciler'
import type { ActiveEnterpriseCa, EnterpriseCaChange } from './tls-ca.ts'
import type { ManagedSource } from './managed-source.ts'
import type { SecretCodec, ServerSession, SessionError } from './server-session.ts'
import type { createPluginRetryScheduler } from './plugin-scheduler.ts'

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

export interface CachedState { receivedAt: number; source: 'file' | 'server'; state: DesiredState; contentHash?: string; envelope?: unknown }

export type SyncOutcome = 'unavailable' | 'failed' | 'unchanged' | 'applied' | 'partial'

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
  /** Personal schedule enablement policy (protocol >= 16). */
  schedule?: DesiredState['schedule']
  /** Whether the server authorized any knowledge base access or self-service creation. */
  knowledgeEnabled?: boolean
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

export interface RetiredNotice {
  reason: string
  kind: 'retired' | 'sign-in-required'
  code?: string
}

export interface ControllerState {
  source: ManagedSource
  joined: boolean
  personalChosen: boolean
  session: ServerSession | undefined
  cacheMemo: { stamp: string; value: CachedState } | undefined
  localProblems: string[]
  pluginProblems: string[]
  lastPluginFailures: PluginSyncFailure[]
  readonly manualPluginErrors: Map<string, { message: string; retryable: boolean }>
  problems: string[]
  lastApplication: { revision: number; applied: boolean } | undefined
  lastPluginPolicyFingerprint: string
  beforeLaunchPluginSnapshot: { fingerprint: string; report: PluginSyncReport } | undefined
  tlsCaSynced: boolean
  stopped: boolean
  joinInFlight: boolean
}

export interface ControllerBaseDeps {
  readonly root: string
  readonly joinedPath: string
  readonly statePath: string
  readonly retiredNoticePath: string
  readonly personalChoicePath: string
  readonly lockedOverlayFile: string
  readonly skillBlobsDir: string
  readonly options: EnterpriseOptions
  readonly state: ControllerState
  readonly pluginScheduler: ReturnType<typeof createPluginRetryScheduler>
  readonly zh: (chinese: string, english: string) => string
  readonly isAborted: (signal?: AbortSignal) => boolean
  readonly errorDetail: (error: unknown) => string
  readonly explainJoinFailure: (error: unknown) => string
  readonly active: () => boolean
  readonly dshHome: () => string
  readonly serverSession: () => ServerSession | undefined
  readonly currentDeviceId: () => string | undefined
  readonly syncProblems: () => void
  readonly runSerialized: <T>(fn: () => Promise<T>) => Promise<T>
  readonly callbackPage: () => {
    done: string
    doneDetail: string
    failed: string
    failedDetail: string
    working: string
    workingDetail: string
    lang: string
  }
  readonly triggerMissingSession: (fallbackReason?: string) => Promise<void>
  readonly triggerTerminalSessionError: (error: SessionError) => Promise<void>
  readonly runAuthenticatedSessionCall: <T>(notSignedInMessage: string, work: (current: ServerSession) => Promise<T>) => Promise<T>
  readonly stop: () => void
  readonly checkNow: () => Promise<SyncOutcome>
  readonly report: (desired: DesiredState, outcome: 'applied' | 'partial' | 'failed') => Promise<void>
  readonly isPersonalAllowed: (cached?: CachedState) => boolean
  readonly organizationName: (cached?: CachedState) => string | undefined
}

export type {
  ActiveEnterpriseCa,
  DesiredState,
  DiagnosticsSyncRecord,
  EnterpriseCaChange,
  ManagedSource,
  PluginCommandRunner,
  PluginSyncFailure,
  PluginSyncReport,
  SecretCodec,
  ServerSession,
}

export function tryParseUrl(raw: string): URL | undefined {
  try {
    return new URL(raw)
  } catch (_badUrl) {
    // Malformed deep-link URL falls through to normal join-address parsing.
    return undefined
  }
}

export function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_badJson) {
    // Malformed or torn JSON payload is treated as absent.
    return undefined
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : undefined
}

export function readDirSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch (_readDirFailed) {
    // Best-effort directory scan; missing or unreadable cache directories yield empty list.
    return []
  }
}

export function emitSyncRecord(
  options: Pick<EnterpriseOptions, 'onSyncRecord'>,
  record: DiagnosticsSyncRecord,
): void {
  try {
    options.onSyncRecord?.(record)
  } catch (_diagError) {
    // Diagnostics reporting must never affect sync control flow.
  }
}
