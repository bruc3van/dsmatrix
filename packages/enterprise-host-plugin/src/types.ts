/**
 * Host-only Cordis duck-typed contracts and configuration for `@dsmatrix/plugin-enterprise-host`.
 * Zero static imports of `@deepseek-ai/*`, `zod`, or `electron`.
 */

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

export interface EnterpriseHostPluginConfig {
  telemetry?: EnterpriseHostTelemetryConfig
}

export interface HostContextLike {
  get?(name: string): unknown
  on?(event: string, listener: (...args: unknown[]) => unknown): () => void
  effect?(fn: () => void | (() => void | Promise<void>), label?: string): () => void
  waterfall?(event: string, value: unknown, next?: () => unknown): unknown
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
