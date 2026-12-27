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

export interface EnterpriseHostPluginConfig {
  auth?: EnterpriseHostAuthConfig
  telemetry?: EnterpriseHostTelemetryConfig
  scheduleSync?: EnterpriseHostScheduleSyncConfig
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
  on?(event: string, listener: (...args: unknown[]) => unknown): () => void
  effect?(fn: () => void | (() => void | Promise<void>), label?: string): () => void
  inject?(services: readonly string[], callback: (child: HostContextLike) => void | (() => void | Promise<void>)): unknown
  waterfall?(event: string, value: unknown, next?: () => unknown): unknown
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
  header?: {
    version?: number
    cwd?: string
  }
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
