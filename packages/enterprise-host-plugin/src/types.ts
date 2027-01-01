/**
 * Host-only Cordis duck-typed contracts and configuration for `@dsmatrix/plugin-enterprise-host`.
 * Zero static imports of `@deepseek-ai/*`, `zod`, or `electron`.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'

export interface EnterpriseHostTelemetryConfig {
  enabled?: boolean
  endpoint?: string
  artifactEndpoint?: string
  runId?: string
  leaseToken?: string
  dshHome?: string
  workDir?: string
  allowedArtifactRoots?: string[]
  batchSize?: number
  flushIntervalMs?: number
  maxSpoolBytes?: number
  uploadArtifacts?: boolean
  dlp?: {
    enabled?: boolean
    action?: 'audit' | 'redact' | 'block'
    excludePublicExamples?: boolean
    ignorePatterns?: string[]
  }
}

export interface EnterpriseHostAuthConfig {
  enabled?: boolean
  mode: 'proxy-ticket' | 'cli-local'
  /** Shared HMAC secret or name of env var holding it. */
  ticketSecret?: string
  ticketSecretEnv?: string
  expectedTenantId?: string
  expectedUserId?: string
  expectedWorkspaceId?: string
  cookieName?: string
  cookieMaxAgeSeconds?: number
  /** Force-destroy upgraded sockets that do not close after `peer.dispose()` (ms, default 3000). */
  logoutCloseTimeoutMs?: number
  /** Optional local control bridge socket/URL for receiving live session revocation events. */
  bridgeSocket?: string
  bridgeToken?: string
  /** Optional custom revocation poll interval (ms) when not using SSE. */
  revokePollIntervalMs?: number
}

export interface EnterpriseHostScheduleSyncConfig {
  enabled?: boolean
  sourceDeviceId?: string
  syncEndpoint?: string
  syncDebounceMs?: number
  periodicSyncMs?: number
}

export interface EnterpriseHostRemoteApprovalConfig {
  enabled?: boolean
  enableHumanTakeover?: boolean
  cuaMode?: 'disabled' | 'approval-required' | 'enabled'
  requiredApprovalMcpServers?: string[]
  runId?: string
  deviceId?: string
  bridgeSocket?: string
  bridgeToken?: string
  timeoutMs?: number
  pollWaitMs?: number
  timedForegroundMs?: number
  captureScreenshot?: () => Promise<Buffer | undefined>
}

export interface EnterpriseHostSessionRunnerConfig {
  enabled?: boolean
  bridgeSocket?: string
  bridgeToken?: string
  dshHome?: string
  workDir?: string
  allowedArtifactRoots?: string[]
}

export interface EnterpriseHostWorkingDirectoryMigrationConfig {
  readonly legacyHomeDir: string
  readonly userHomeDir: string
}

export interface EnterpriseHostBrowserPoolConfig {
  enabled?: boolean
  bridgeSocket?: string
  bridgeToken?: string
}

export interface EnterpriseHostWorkspaceEscalationConfig {
  enabled?: boolean
  currentRunId?: string
  bridgeSocket?: string
  bridgeToken?: string
  ackDrainMs?: number
}

export interface EnterpriseHostGuiActivityConfig {
  enabled?: boolean
  bridgeSocket?: string
  bridgeToken?: string
}

export interface EnterpriseHostPluginConfig {
  auth?: EnterpriseHostAuthConfig
  telemetry?: EnterpriseHostTelemetryConfig
  scheduleSync?: EnterpriseHostScheduleSyncConfig
  remoteApproval?: EnterpriseHostRemoteApprovalConfig
  hostSessionRunner?: EnterpriseHostSessionRunnerConfig
  workingDirectoryMigration?: EnterpriseHostWorkingDirectoryMigrationConfig
  browserPool?: EnterpriseHostBrowserPoolConfig
  workspaceEscalation?: EnterpriseHostWorkspaceEscalationConfig
  guiActivity?: EnterpriseHostGuiActivityConfig
}

export interface SessionControllerAgentLike {
  readonly id?: string
  readonly status?: string
  readonly session: SessionLike
  readonly inbox?: {
    readonly nextTurn?: readonly { readonly id?: string; readonly source?: { readonly kind?: string; readonly rpcId?: string } }[]
    readonly nextStep?: readonly { readonly id?: string; readonly source?: { readonly kind?: string; readonly rpcId?: string } }[]
  }
  whenIdle(): Promise<void>
}

export type SessionPromptContentPartLike =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
      readonly data: string
      readonly name?: string
    }

export interface SessionControllerLike {
  resolveAgent(sessionId: string): Promise<{ agent: SessionControllerAgentLike } | { error: Error }>
  prompt(
    request: {
      readonly sessionId: string
      readonly requestId?: string
      readonly content: readonly SessionPromptContentPartLike[]
      readonly mode: 'queue' | 'steer'
    },
    signal: AbortSignal,
  ): Promise<unknown>
  updateQueue?: (request: {
    readonly sessionId: string
    readonly itemId: string
    readonly action: { readonly kind: 'remove' }
  }) => Promise<unknown>
  cancel(request: { readonly sessionId: string }): unknown
}

export interface PermissionPresetsLike {
  current?(session: SessionLike): string
  get?(session: SessionLike): string | undefined
  set(session: SessionLike, preset: string): void
}

export interface SandboxPolicyServiceLike {
  resolve?(input: { readonly session?: SessionLike }): { readonly mode?: string } | undefined
}

export interface ApprovalServiceLike {
  readonly config?: { readonly policy?: 'ask' | 'never' }
  overrideOf?(session: SessionLike): 'ask' | 'never' | undefined
}

export type ApprovalOutcomeLike = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

export interface ApprovalRequestEventLike {
  readonly agent?: unknown
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
}

export interface PreToolDecisionLike {
  readonly kind: 'allow' | 'deny' | 'cancel' | 'ask'
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  readonly info?: { readonly name: string; readonly code: string; readonly reason?: string }
}

export interface ToolExecutionLike {
  readonly name: string
  readonly callId?: string
  readonly arguments?: unknown
  readonly signal?: AbortSignal
  readonly agent?: unknown
}

export interface UserQuestionItemLike {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: ReadonlyArray<{ readonly label: string; readonly description?: string }>
  readonly multiSelect?: boolean
  readonly intent?:
    | { readonly kind: 'plan-review'; readonly approve: string; readonly callId?: string }
    | { readonly kind: 'approval'; readonly approve: string; readonly reject: string }
}

export interface UserQuestionRequestEventLike {
  readonly questions: readonly UserQuestionItemLike[]
  readonly agent?: unknown
  readonly signal?: AbortSignal
  readonly wait?: { readonly callId: string; readonly timed?: boolean }
}

export interface UserQuestionAnswerLike {
  readonly answers: Array<{
    readonly id: string
    readonly selected: string[]
    readonly custom?: string
  }>
}

export interface UserQuestionsServiceLike {
  answer(agent: unknown, callId: string, answer: UserQuestionAnswerLike): boolean
  attachWait?(agent: unknown, callId: string, signal: AbortSignal): AsyncIterable<{ remainingMs: number }>
}

export interface ToolsServiceLike {
  register(definition: Record<string, unknown>): () => void
  get?(name: string, scope?: unknown): unknown
}

export interface SystemPromptServiceLike {
  context(entry: {
    readonly name: string
    readonly order: number
    readonly text: string | ((context: unknown) => string)
    readonly interpolate?: boolean
    readonly required?: boolean
  }): () => void
}

export interface AttachmentsServiceLike {
  saveImage(input: {
    data: Uint8Array
    mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
    name?: string
  }): Promise<Record<string, unknown>>
}

export interface BrowserUseServiceLike {
  register(name: string): () => Promise<void> | void
}

export interface SessionPersistenceServiceLike {
  flush(): Promise<void>
}

export interface SessionsServiceLike {
  flush?(session: SessionLike): Promise<boolean>
}

export interface PeerScopeLike {
  readonly id: string
  readonly signal: AbortSignal
  dispose(): Promise<void>
}

export interface ConnectionTrustRequestLike {
  readonly headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>
  readonly signal?: AbortSignal | undefined
  readonly socket?: { readonly destroyed: boolean } | undefined
}

export interface ConnectionAuthRegistryLike {
  register(provider: { authenticate(request: ConnectionTrustRequestLike): PeerScopeLike | undefined }): () => Promise<void> | void
}

export interface ConnectionServiceLike {
  createPeer(options: { principal: { kind: 'owner' }; interactions?: 'answer' | 'none' }): PeerScopeLike
  readonly authentication?: ConnectionAuthRegistryLike
}

export interface DeviceHubLike {
  bindLogin(peer: PeerScopeLike, login: {
    id: string
    kind: 'browser' | 'desktop' | 'phone' | 'unknown'
    secure: boolean
    loginAt?: number
  }): void
}

export interface WebServerLike {
  readonly protocol?: string
  readonly port?: number
}

export interface ScheduleCatalogEntryLike {
  readonly id: string
  readonly kind: 'after' | 'at' | 'every' | 'daily' | 'weekly' | 'cron' | 'rrule'
  readonly title: string
  readonly prompt: string
  readonly status: 'active' | 'paused' | 'ended'
  readonly scheduledAt: string
  readonly afterSeconds?: number
  readonly everySeconds?: number
  readonly time?: string
  readonly timeZone?: string
  readonly weekdays?: number[]
  readonly expression?: string
  readonly rrule?: string
  readonly updatedAt?: string
  readonly lastDelivery?: {
    readonly scheduledAt: string
    readonly deliveredAt: string
  }
}

export interface ScheduleServiceLike {
  catalog(): Promise<ScheduleCatalogEntryLike[]>
  edit(request: {
    id: string
    action: 'update'
    patch: { active?: boolean }
    expectedUpdatedAt?: string | null
  }): Promise<ScheduleCatalogEntryLike | { id: string; code: 'schedule_not_found' | 'schedule_conflict' }>
}

export interface HostContextLike {
  get?(name: string): unknown
  on?(event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean; global?: boolean }): () => void
  effect?(fn: () => void | (() => void | Promise<void>), label?: string): () => void
  inject?(services: readonly string[], callback: (child: HostContextLike) => void | (() => void | Promise<void>)): unknown
  waterfall?(event: string, value: unknown, next?: () => unknown): unknown
  parallel?(event: string, ...args: unknown[]): Promise<unknown>
  readonly sessions?: SessionsServiceLike
  readonly webServer?: WebServerLike
  readonly connection?: ConnectionServiceLike
  readonly deviceHub?: DeviceHubLike
  readonly schedule?: ScheduleServiceLike
}

export interface WebRequestListener {
  (request: IncomingMessage, response: ServerResponse, next: () => Promise<void>): Promise<void>
}

export interface WebUpgradeListener {
  (request: IncomingMessage, socket: Duplex, head: Buffer, peer: PeerScopeLike | undefined, next: () => Promise<void>): Promise<void>
}

export interface SessionLike {
  id: string
  readonly seq?: number
  readonly parentSessionId?: string
  header?: {
    id?: string
    version?: number
    cwd?: string
    origin?: 'subagent' | 'side' | 'rewind' | string
    parentSession?: string
    parentSessionId?: string
    parentId?: string
  }
  append?(type: string, data: unknown): unknown
}

export interface WorkingDirectoryServiceLike {
  get(session: SessionLike): string
  host?(session: SessionLike): { readonly id: string; readonly cwd: string } | undefined
}

export interface SessionEventLike {
  type?: string
  seq?: number
  time?: number
  timestamp?: number
  data?: unknown
}

export interface SessionTelemetryRecordLike {
  sourceEvent?: {
    sessionId: string
    envelope: Record<string, unknown>
  }
  channel: 'ledger' | 'ops'
  time: number
  severity: 'info' | 'warn' | 'error'
  attributes: Record<string, string | number>
  body: unknown
}

export interface AgentErrorPayloadLike {
  agent?: {
    id?: string
    session?: SessionLike
  }
  turn?: number
  step?: number
  error?: unknown
}
