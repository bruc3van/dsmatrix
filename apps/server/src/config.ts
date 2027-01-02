/**
 * Server configuration from the environment. Everything has a safe default
 * except what identifies the deployment: its public URL and a server secret.
 * @module @dsmatrix/server/config
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseAndValidateCaPem } from '@dsmatrix/protocol'
import { ATTRIBUTE_KEY_RE, CLAIM_PATH_RE, parseClaimMappings } from './attributes.ts'
import { parseTrustProxy, type TrustProxyPolicy } from './client-ip.ts'
import { extractOutboundHostPort, isCloudMetadataIp, isPrivateOrIntranetHost, parseAllowedPrivateHosts, parseOutboundPolicyMode, type OutboundPolicyMode } from './outbound-guard.ts'
import type { DingTalkConfig } from './identity/dingtalk.ts'
import type { FeishuConfig } from './identity/feishu.ts'
import type { DirectorySyncConfig } from './identity/sync.ts'
import type { WeComConfig } from './identity/wecom.ts'

export const DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS = 300_000
export const DEFAULT_REQUEST_TIMEOUT_MS = 1_800_000
export const MIN_NONZERO_REQUEST_TIMEOUT_MS = 70_000
export const DEFAULT_DB_POOL_MAX = 25
const MAX_TIMER_DELAY_MS = 2_147_483_647

export interface GatewayConfig {
  /**
   * `litellm`: an external LiteLLM issues and revokes personal keys.
   * `direct`: the server itself is the gateway — personal keys it issues are
   * checked here and requests are forwarded to one OpenAI-compatible upstream
   * whose key never leaves the server.
   */
  kind: 'none' | 'litellm' | 'direct'
  url?: string
  masterKey?: string
  /** `direct`: the upstream OpenAI-compatible base URL (…/v1) and its key. */
  upstreamUrl?: string
  upstreamKey?: string
  /** Credential reference name the issued key is delivered under. */
  credential: string
  /** Lifetime of an issued key, LiteLLM duration syntax. */
  duration: string
  /** Optional per-person budget in USD. */
  maxBudget?: number
  /** `direct`: requests one person may have running at once. */
  maxConcurrent: number
  /** `direct`: total LLM/MCP POST requests the server process may hold in flight at once. */
  maxTotalConcurrent: number
  /** `direct`: total request-body buffering budget (bytes) across in-flight LLM/MCP requests. */
  maxTotalBufferBytes: number
  /** `direct`: total MCP GET SSE streams the server process may hold open at once. */
  mcpMaxSseTotal: number
  /** `direct`: maximum idle time (ms) waiting for upstream headers or the next stream chunk. */
  streamIdleTimeoutMs: number
}

export interface OidcConfig {
  issuer: string
  clientId: string
  clientSecret?: string
  scopes: string
  label: string
  /**
   * Match people by an e-mail the provider does not mark as verified. Only
   * for providers that never send `email_verified` and only let their own
   * administrators set addresses.
   */
  trustEmail: boolean
  /** Fetch `userinfo_endpoint` (when advertised) and merge claims into ID token claims. Defaults to true. */
  fetchUserInfo?: boolean
  /** Custom claim path for display name (defaults to `name`). */
  nameClaim?: string
  /** Custom claim path for e-mail address (defaults to `email`). */
  emailClaim?: string
  /** Explicit `localAttribute -> oidcClaimPath` mapping (dot paths supported). */
  claimMappings?: Record<string, string>
  /** Capture all non-reserved scalar OIDC claims into `user.attributes`. */
  captureExtraClaims?: boolean
  /** Optional `user.attributes` key (e.g. `employee_id`) used to match unlinked accounts on first OIDC login. */
  matchAttribute?: string
}

/**
 * The organisation's upstream directory (ADR-0008): one of Feishu, DingTalk or
 * WeCom. It is also a sign-in method, and the only place its people come from.
 */
export type DirectoryConfig =
  | { kind: 'feishu'; feishu: FeishuConfig }
  | { kind: 'dingtalk'; dingtalk: DingTalkConfig }
  | { kind: 'wecom'; wecom: WeComConfig }

export const DEFAULT_WEB_MAX_ACTIVE_PER_TENANT = 50
export const DEFAULT_VD_IDLE_DEMOTE_MINUTES = 15

export interface ServerConfig {
  port: number
  host: string
  /** Origin clients and browsers use, e.g. https://dsmatrix.example.com */
  publicUrl: string
  /** Optional custom root CA PEM served via /v1/tls-ca and /admin/api/tls-ca.pem. */
  tlsCaPem?: string
  /** Trusted reverse-proxy policy governing forwarded client IP extraction for auth rate limits. */
  trustProxy: TrustProxyPolicy
  /** Total HTTP server request timeout (ms) accommodating large binary uploads; 0 disables. */
  requestTimeoutMs: number
  /** 32+ random bytes; encrypts stored secrets and derives cookie keys. */
  secret: string
  databaseUrl: string
  dbPoolMax: number
  tenant: { id: string; name: string }
  /** Console access before any administrator exists; rotate after first use. */
  bootstrapToken?: string
  devLogin: boolean
  passwordLogin: boolean
  oidc?: OidcConfig
  /** Create a member on first sign-in instead of requiring an import. */
  autoProvision: boolean
  gateway: GatewayConfig
  accessTokenSeconds: number
  refreshTokenDays: number
  consoleDir?: string
  /** IANA time zone that days, weeks and months of usage and limits follow. */
  timeZone: string
  /** Maximum concurrent `/v1/desired-state/watch` long-poll connections per server process. */
  watchMaxConcurrent: number
  /** Fallback polling interval (ms) for `/v1/desired-state/watch` when no push notification arrives. */
  watchPollIntervalMs: number
  /** How long records are kept; see retention.ts. */
  retention: {
    requestDays: number
    auditDays: number
    runDays: number
    offboardedWorkspaceDays: number
    runQueueTimeoutMinutes: number
  }
  directory?: DirectoryConfig
  directorySync: DirectorySyncConfig
  /** Maximum uploaded `.tgz` plugin package size in bytes. */
  marketPackageMaxBytes: number
  /** Directory holding tenant-hosted offline Agent runtime zip packs. */
  runtimePacksDir: string
  /** Maximum uploaded Agent runtime zip size in bytes. */
  runtimePackMaxBytes: number
  /** Directory holding tenant-hosted desktop client installers. */
  clientReleasesDir: string
  /** Maximum uploaded desktop client installer size in bytes. */
  clientReleaseMaxBytes: number
  /** Default maximum concurrent installer downloads across portal and auto-update (0 = unlimited). */
  clientDownloadMaxConcurrent: number
  /** Default per-connection installer download rate limit in MB/s (0 = unlimited). */
  clientDownloadRateLimitMbPerSec: number
  /** Default aggregate installer download rate limit in MB/s (0 = unlimited). */
  clientDownloadTotalRateLimitMbPerSec: number
  /** Directory holding content-addressed enterprise knowledge base blobs. */
  knowledgeDir: string
  /** Maximum single knowledge base file size in bytes. */
  knowledgeMaxFileBytes: number
  /** Maximum single file size auto-synced eagerly to clients before falling back to on-demand fetch. */
  knowledgeAutoSyncMaxFileBytes: number
  /** Maximum local knowledge base cache size per client device in bytes. */
  knowledgeClientMaxLocalBytes: number
  /** Default tenant knowledge base physical storage quota in bytes. */
  knowledgeDefaultQuotaBytes: number
  /** Retention days for soft-deleted knowledge base documents. */
  knowledgeTrashRetentionDays: number
  /** Maximum retained version history entries per document. */
  knowledgeMaxVersions: number
  /** Directory storing content-addressed task run artifacts (`artifact_blobs`). */
  artifactsDir: string
  /** Optional isolated container orchestrator proxy for hosted web workspaces. */
  orchestrator?: {
    url: string
    token: string
    internalServerUrl?: string
    webImage: string
    virtualDesktopImage?: string
    virtualDesktopCpus: number
    virtualDesktopMemoryBytes: number
    vncTakeoverTimeoutSeconds: number
    defaultMemoryBytes: number
    defaultDiskQuotaBytes: number
    defaultCpus: number
    idleTimeoutMinutes: number
    maxActivePerTenant: number
    virtualDesktopMaxActive: number
    vdIdleDemoteMinutes: number
    webRuntimeClass?: string
    virtualDesktopRuntimeClass?: string
  }
  /** Optional stateless isolated browser pool service configuration. */
  browserPool?: {
    url: string
    token: string
    maxSessions: number
    maxPerUser: number
    idleTimeoutMs: number
    sessionTtlMs: number
  }
  /** Optional isolated long-connection IM gateway sidecar configuration. */
  imGateway?: {
    url: string
    token: string
    maxPersonalAccounts: number
  }
  /** Optional enterprise IM webhook verification & outbound notification configuration (Phase 3). */
  imWebhook?: {
    feishu?: {
      verificationToken?: string
      encryptKey?: string
      appId?: string
      appSecret?: string
      apiBase: string
    }
    dingtalk?: {
      signSecret?: string
      clientId?: string
      clientSecret?: string
      apiBase: string
    }
    wecom?: {
      callbackToken?: string
      callbackAesKey?: string
      corpId?: string
      agentId?: string
      secret?: string
      apiBase: string
    }
  }
  /** Lifetime (seconds) of short-lived HMAC `X-DSMatrix-Ticket` headers injected by `/app/:workspaceId/*`. */
  webTicketTtlSeconds: number
  /** Allow outbound market/OIDC/upstream-probe requests to loopback/private IPs (disabled by default in production). */
  allowPrivateEndpoints?: boolean
  outboundPolicy?: OutboundPolicyMode
  allowedPrivateHosts?: readonly string[]
}

function directoryFrom(env: NodeJS.ProcessEnv): DirectoryConfig | undefined {
  const kind = env['DSMATRIX_DIRECTORY']?.trim() ?? ''
  if (kind === '' || kind === 'none') return undefined
  // Base URLs are settable for Lark (international Feishu) and for tests.
  const base = (name: string, fallback: string): string => new URL(env[name]?.trim() || fallback).origin
  if (kind === 'feishu') {
    return { kind, feishu: {
      appId: required(env, 'FEISHU_APP_ID'), appSecret: required(env, 'FEISHU_APP_SECRET'),
      apiUrl: base('FEISHU_API_URL', 'https://open.feishu.cn'), accountsUrl: base('FEISHU_ACCOUNTS_URL', 'https://accounts.feishu.cn'),
    } }
  }
  if (kind === 'dingtalk') {
    return { kind, dingtalk: {
      clientId: required(env, 'DINGTALK_CLIENT_ID'), clientSecret: required(env, 'DINGTALK_CLIENT_SECRET'), corpId: required(env, 'DINGTALK_CORP_ID'),
      apiUrl: base('DINGTALK_API_URL', 'https://api.dingtalk.com'), oapiUrl: base('DINGTALK_OAPI_URL', 'https://oapi.dingtalk.com'), loginUrl: base('DINGTALK_LOGIN_URL', 'https://login.dingtalk.com'),
    } }
  }
  if (kind === 'wecom') {
    return { kind, wecom: {
      corpId: required(env, 'WECOM_CORP_ID'), agentId: required(env, 'WECOM_AGENT_ID'), secret: required(env, 'WECOM_SECRET'),
      apiUrl: base('WECOM_API_URL', 'https://qyapi.weixin.qq.com'), loginUrl: base('WECOM_LOGIN_URL', 'https://login.work.weixin.qq.com'),
    } }
  }
  throw new Error('DSMATRIX_DIRECTORY must be feishu, dingtalk, wecom or empty')
}

function days(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error('retention days must be 0 (keep) or a positive number: ' + value)
  return Math.floor(parsed)
}

function boundedInt(value: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(name + ' must be an integer between ' + String(min) + ' and ' + String(max) + ': ' + value)
  }
  return parsed
}

function positiveMs(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_TIMER_DELAY_MS) {
    throw new Error(name + ' must be a positive integer no greater than ' + String(MAX_TIMER_DELAY_MS) + ': ' + value)
  }
  return parsed
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim()
  if (value === undefined || value === '') throw new Error(name + ' is required')
  return value
}

function flag(value: string | undefined): boolean {
  return value === '1' || value === 'true' || value === 'yes'
}

const TENANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export const LEGACY_ENV_MAP: Readonly<Record<string, string>> = {
  DSH_PUBLIC_URL: 'DSMATRIX_PUBLIC_URL',
  DSH_SERVER_SECRET: 'DSMATRIX_SERVER_SECRET',
  DSH_TENANT_ID: 'DSMATRIX_TENANT_ID',
  DSH_TENANT_NAME: 'DSMATRIX_TENANT_NAME',
  DSH_BOOTSTRAP_TOKEN: 'DSMATRIX_BOOTSTRAP_TOKEN',
  DSH_DEV_LOGIN: 'DSMATRIX_DEV_LOGIN',
  DSH_PASSWORD_LOGIN: 'DSMATRIX_PASSWORD_LOGIN',
  DSH_AUTO_PROVISION: 'DSMATRIX_AUTO_PROVISION',
  DSH_DIRECTORY: 'DSMATRIX_DIRECTORY',
  DSH_DIRECTORY_SYNC_MINUTES: 'DSMATRIX_DIRECTORY_SYNC_MINUTES',
  DSH_DIRECTORY_MAX_DISABLE_PERCENT: 'DSMATRIX_DIRECTORY_MAX_DISABLE_PERCENT',
  DSH_GATEWAY: 'DSMATRIX_GATEWAY',
  DSH_GATEWAY_CREDENTIAL: 'DSMATRIX_GATEWAY_CREDENTIAL',
  DSH_GATEWAY_KEY_DURATION: 'DSMATRIX_GATEWAY_KEY_DURATION',
  DSH_GATEWAY_MAX_CONCURRENT: 'DSMATRIX_GATEWAY_MAX_CONCURRENT',
  DSH_GATEWAY_STREAM_IDLE_TIMEOUT_MS: 'DSMATRIX_GATEWAY_STREAM_IDLE_TIMEOUT_MS',
  DSH_GATEWAY_MAX_BUDGET: 'DSMATRIX_GATEWAY_MAX_BUDGET',
  DSH_UPSTREAM_URL: 'DSMATRIX_UPSTREAM_URL',
  DSH_UPSTREAM_KEY: 'DSMATRIX_UPSTREAM_KEY',
  DSH_TIMEZONE: 'DSMATRIX_TIMEZONE',
  DSH_ACCESS_TOKEN_SECONDS: 'DSMATRIX_ACCESS_TOKEN_SECONDS',
  DSH_REFRESH_TOKEN_DAYS: 'DSMATRIX_REFRESH_TOKEN_DAYS',
  DSH_REQUEST_RETENTION_DAYS: 'DSMATRIX_REQUEST_RETENTION_DAYS',
  DSH_AUDIT_RETENTION_DAYS: 'DSMATRIX_AUDIT_RETENTION_DAYS',
  DSH_MARKET_PACKAGE_MAX_MB: 'DSMATRIX_MARKET_PACKAGE_MAX_MB',
  DSH_RUNTIME_PACKS_DIR: 'DSMATRIX_RUNTIME_PACKS_DIR',
  DSH_RUNTIME_PACK_MAX_MB: 'DSMATRIX_RUNTIME_PACK_MAX_MB',
  DSH_CLIENT_RELEASES_DIR: 'DSMATRIX_CLIENT_RELEASES_DIR',
  DSH_CLIENT_RELEASE_MAX_MB: 'DSMATRIX_CLIENT_RELEASE_MAX_MB',
  DSH_CONSOLE_DIR: 'DSMATRIX_CONSOLE_DIR',
}

export function assertNoLegacyEnvVars(env: NodeJS.ProcessEnv): void {
  const found = Object.entries(LEGACY_ENV_MAP)
    .filter(([oldName]) => env[oldName] !== undefined && env[oldName] !== '')
  if (found.length === 0) return
  const details = found.map(([oldName, newName]) => `  ${oldName} -> ${newName}`).join('\n')
  throw new Error(`Legacy environment variable(s) detected; rename them before starting:\n${details}`)
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  assertNoLegacyEnvVars(env)
  const publicUrl = new URL(required(env, 'DSMATRIX_PUBLIC_URL')).origin
  const secret = required(env, 'DSMATRIX_SERVER_SECRET')
  if (Buffer.byteLength(secret) < 32) throw new Error('DSMATRIX_SERVER_SECRET must be at least 32 characters')
  const gatewayKind = env['DSMATRIX_GATEWAY'] ?? 'direct'
  if (gatewayKind !== 'none' && gatewayKind !== 'litellm' && gatewayKind !== 'direct') throw new Error('DSMATRIX_GATEWAY must be none, direct or litellm')
  const maxConcurrent = Math.max(1, Math.floor(Number(env['DSMATRIX_GATEWAY_MAX_CONCURRENT'] ?? 16)) || 16)
  const gateway: GatewayConfig = {
    kind: gatewayKind,
    credential: env['DSMATRIX_GATEWAY_CREDENTIAL'] ?? 'DSMATRIX_ORG_GATEWAY_KEY',
    duration: env['DSMATRIX_GATEWAY_KEY_DURATION'] ?? '30d',
    maxConcurrent,
    maxTotalConcurrent: boundedInt(env['DSMATRIX_GATEWAY_MAX_TOTAL_CONCURRENT'], Math.max(64, maxConcurrent * 16), 1, 10_000, 'DSMATRIX_GATEWAY_MAX_TOTAL_CONCURRENT'),
    maxTotalBufferBytes: boundedInt(env['DSMATRIX_GATEWAY_MAX_TOTAL_BUFFER_MB'], 256, 16, 4096, 'DSMATRIX_GATEWAY_MAX_TOTAL_BUFFER_MB') * 1024 * 1024,
    mcpMaxSseTotal: boundedInt(env['DSMATRIX_MCP_MAX_SSE_TOTAL'], 1000, 16, 50_000, 'DSMATRIX_MCP_MAX_SSE_TOTAL'),
    streamIdleTimeoutMs: positiveMs(env['DSMATRIX_GATEWAY_STREAM_IDLE_TIMEOUT_MS'], DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS, 'DSMATRIX_GATEWAY_STREAM_IDLE_TIMEOUT_MS'),
  }
  if (gatewayKind === 'litellm') {
    gateway.url = new URL(required(env, 'LITELLM_URL')).href.replace(/\/$/, '')
    gateway.masterKey = required(env, 'LITELLM_MASTER_KEY')
    if (env['DSMATRIX_GATEWAY_MAX_BUDGET'] !== undefined) gateway.maxBudget = Number(env['DSMATRIX_GATEWAY_MAX_BUDGET'])
  }
  if (gatewayKind === 'direct') {
    // Optional: upstreams can also be added in the console's model catalog.
    const upstream = env['DSMATRIX_UPSTREAM_URL']?.trim()
    if (upstream !== undefined && upstream !== '') {
      gateway.upstreamUrl = new URL(upstream).href.replace(/\/$/, '')
      gateway.upstreamKey = required(env, 'DSMATRIX_UPSTREAM_KEY')
    }
  }
  const timeZone = env['DSMATRIX_TIMEZONE']?.trim() || 'Asia/Shanghai'
  try { new Intl.DateTimeFormat('en-US', { timeZone }) } catch { throw new Error('DSMATRIX_TIMEZONE is not a valid IANA time zone: ' + timeZone) }
  const databaseUrl = env['DATABASE_URL'] ?? 'sqlite:./data/dsmatrix-server.sqlite'
  const defaultRuntimePacksDir = (() => {
    if (databaseUrl.startsWith('sqlite:')) {
      const dbPath = databaseUrl.slice('sqlite:'.length)
      if (dbPath !== '' && dbPath !== ':memory:') return join(dirname(dbPath), 'runtime-packs')
    }
    return './data/runtime-packs'
  })()
  const defaultClientReleasesDir = (() => {
    if (databaseUrl.startsWith('sqlite:')) {
      const dbPath = databaseUrl.slice('sqlite:'.length)
      if (dbPath !== '' && dbPath !== ':memory:') return join(dirname(dbPath), 'client-releases')
    }
    return './data/client-releases'
  })()
  const defaultKnowledgeDir = (() => {
    if (databaseUrl.startsWith('sqlite:')) {
      const dbPath = databaseUrl.slice('sqlite:'.length)
      if (dbPath !== '' && dbPath !== ':memory:') return join(dirname(dbPath), 'knowledge-blobs')
    }
    return './data/knowledge-blobs'
  })()
  const defaultArtifactsDir = (() => {
    if (databaseUrl.startsWith('sqlite:')) {
      const dbPath = databaseUrl.slice('sqlite:'.length)
      if (dbPath !== '' && dbPath !== ':memory:') return join(dirname(dbPath), 'artifact-blobs')
    }
    return './data/artifact-blobs'
  })()
  const tenantId = env['DSMATRIX_TENANT_ID']?.trim() || 'default'
  if (tenantId === '.' || tenantId === '..' || !TENANT_ID_RE.test(tenantId)) {
    throw new Error('DSMATRIX_TENANT_ID must start with an alphanumeric character and only contain A-Za-z0-9._- (max 128 chars)')
  }
  const requestTimeoutRaw = env['DSMATRIX_REQUEST_TIMEOUT_MS']?.trim()
  const requestTimeoutMs = (() => {
    if (requestTimeoutRaw === undefined || requestTimeoutRaw === '') return DEFAULT_REQUEST_TIMEOUT_MS
    const parsed = Number(requestTimeoutRaw)
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_TIMER_DELAY_MS) {
      throw new Error('DSMATRIX_REQUEST_TIMEOUT_MS must be 0 or an integer between 70000 and ' + String(MAX_TIMER_DELAY_MS) + ': ' + requestTimeoutRaw)
    }
    if (parsed > 0 && parsed < MIN_NONZERO_REQUEST_TIMEOUT_MS) {
      throw new Error('DSMATRIX_REQUEST_TIMEOUT_MS must be 0 or >= ' + String(MIN_NONZERO_REQUEST_TIMEOUT_MS) + ' (headersTimeout): ' + requestTimeoutRaw)
    }
    return parsed
  })()
  const config: ServerConfig = {
    port: Number(env['PORT'] ?? 8080),
    host: env['HOST'] ?? '0.0.0.0',
    publicUrl,
    trustProxy: parseTrustProxy(env['DSMATRIX_TRUST_PROXY']),
    requestTimeoutMs,
    secret,
    databaseUrl,
    dbPoolMax: boundedInt(env['DSMATRIX_DB_POOL_MAX'], DEFAULT_DB_POOL_MAX, 1, 200, 'DSMATRIX_DB_POOL_MAX'),
    tenant: { id: tenantId, name: env['DSMATRIX_TENANT_NAME'] ?? 'My Organisation' },
    devLogin: flag(env['DSMATRIX_DEV_LOGIN']),
    passwordLogin: flag(env['DSMATRIX_PASSWORD_LOGIN']),
    autoProvision: flag(env['DSMATRIX_AUTO_PROVISION']),
    gateway,
    accessTokenSeconds: Number(env['DSMATRIX_ACCESS_TOKEN_SECONDS'] ?? 3600),
    refreshTokenDays: Number(env['DSMATRIX_REFRESH_TOKEN_DAYS'] ?? 30),
    timeZone,
    watchMaxConcurrent: boundedInt(env['DSMATRIX_WATCH_MAX_CONCURRENT'], 2000, 10, 100_000, 'DSMATRIX_WATCH_MAX_CONCURRENT'),
    watchPollIntervalMs: boundedInt(env['DSMATRIX_WATCH_POLL_INTERVAL_MS'], 10_000, 100, 60_000, 'DSMATRIX_WATCH_POLL_INTERVAL_MS'),
    retention: {
      requestDays: days(env['DSMATRIX_REQUEST_RETENTION_DAYS'], 400),
      auditDays: days(env['DSMATRIX_AUDIT_RETENTION_DAYS'], 0),
      runDays: days(env['DSMATRIX_RUN_RETENTION_DAYS'], 90),
      offboardedWorkspaceDays: days(env['DSMATRIX_OFFBOARDED_WORKSPACE_RETENTION_DAYS'], 30),
      runQueueTimeoutMinutes: boundedInt(env['DSMATRIX_RUN_QUEUE_TIMEOUT_MINUTES'], 1440, 1, 43_200, 'DSMATRIX_RUN_QUEUE_TIMEOUT_MINUTES'),
    },
    directorySync: {
      intervalMinutes: Math.max(1, days(env['DSMATRIX_DIRECTORY_SYNC_MINUTES'], 15)),
      maxDisablePercent: Math.min(100, days(env['DSMATRIX_DIRECTORY_MAX_DISABLE_PERCENT'], 20)),
    },
    marketPackageMaxBytes: Math.min(100, Math.max(1, days(env['DSMATRIX_MARKET_PACKAGE_MAX_MB'], 32) || 32)) * 1024 * 1024,
    runtimePacksDir: env['DSMATRIX_RUNTIME_PACKS_DIR']?.trim() || defaultRuntimePacksDir,
    runtimePackMaxBytes: Math.min(1024, Math.max(10, days(env['DSMATRIX_RUNTIME_PACK_MAX_MB'], 512) || 512)) * 1024 * 1024,
    clientReleasesDir: env['DSMATRIX_CLIENT_RELEASES_DIR']?.trim() || defaultClientReleasesDir,
    clientReleaseMaxBytes: Math.min(2048, Math.max(10, days(env['DSMATRIX_CLIENT_RELEASE_MAX_MB'], 512) || 512)) * 1024 * 1024,
    clientDownloadMaxConcurrent: boundedInt(env['DSMATRIX_CLIENT_DOWNLOAD_MAX_CONCURRENT'], 32, 0, 1000, 'DSMATRIX_CLIENT_DOWNLOAD_MAX_CONCURRENT'),
    clientDownloadRateLimitMbPerSec: boundedInt(env['DSMATRIX_CLIENT_DOWNLOAD_RATE_LIMIT_MBPS'], 0, 0, 10_000, 'DSMATRIX_CLIENT_DOWNLOAD_RATE_LIMIT_MBPS'),
    clientDownloadTotalRateLimitMbPerSec: boundedInt(env['DSMATRIX_CLIENT_DOWNLOAD_TOTAL_RATE_LIMIT_MBPS'], 0, 0, 10_000, 'DSMATRIX_CLIENT_DOWNLOAD_TOTAL_RATE_LIMIT_MBPS'),
    knowledgeDir: env['DSMATRIX_KNOWLEDGE_DIR']?.trim() || defaultKnowledgeDir,
    knowledgeMaxFileBytes: boundedInt(env['DSMATRIX_KNOWLEDGE_MAX_FILE_MB'], 50, 1, 500, 'DSMATRIX_KNOWLEDGE_MAX_FILE_MB') * 1024 * 1024,
    knowledgeAutoSyncMaxFileBytes: boundedInt(env['DSMATRIX_KNOWLEDGE_AUTO_SYNC_MAX_FILE_MB'], 50, 1, 500, 'DSMATRIX_KNOWLEDGE_AUTO_SYNC_MAX_FILE_MB') * 1024 * 1024,
    knowledgeClientMaxLocalBytes: boundedInt(env['DSMATRIX_KNOWLEDGE_CLIENT_MAX_LOCAL_GB'], 10, 1, 100, 'DSMATRIX_KNOWLEDGE_CLIENT_MAX_LOCAL_GB') * 1024 * 1024 * 1024,
    knowledgeDefaultQuotaBytes: boundedInt(env['DSMATRIX_KNOWLEDGE_DEFAULT_QUOTA_GB'], 10, 1, 10_000, 'DSMATRIX_KNOWLEDGE_DEFAULT_QUOTA_GB') * 1024 * 1024 * 1024,
    knowledgeTrashRetentionDays: days(env['DSMATRIX_KNOWLEDGE_TRASH_RETENTION_DAYS'], 30),
    knowledgeMaxVersions: boundedInt(env['DSMATRIX_KNOWLEDGE_MAX_VERSIONS'], 50, 1, 500, 'DSMATRIX_KNOWLEDGE_MAX_VERSIONS'),
    artifactsDir: env['DSMATRIX_ARTIFACTS_DIR']?.trim() || defaultArtifactsDir,
    webTicketTtlSeconds: boundedInt(env['DSMATRIX_WEB_TICKET_TTL_SECONDS'], 60, 10, 300, 'DSMATRIX_WEB_TICKET_TTL_SECONDS'),
  }
  const orchestratorUrl = env['DSMATRIX_ORCHESTRATOR_URL']?.trim()
  if (orchestratorUrl !== undefined && orchestratorUrl !== '') {
    const orchestratorToken = required(env, 'DSMATRIX_ORCHESTRATOR_TOKEN')
    if (Buffer.byteLength(orchestratorToken, 'utf8') < 32) {
      throw new Error('DSMATRIX_ORCHESTRATOR_TOKEN must be at least 32 bytes')
    }
    const internalServerUrlRaw = env['DSMATRIX_INTERNAL_SERVER_URL']?.trim()
    const internalServerUrl = internalServerUrlRaw !== undefined && internalServerUrlRaw !== ''
      ? new URL(internalServerUrlRaw).origin
      : undefined
    const virtualDesktopImage = env['DSMATRIX_VIRTUAL_DESKTOP_IMAGE']?.trim() || undefined
    config.orchestrator = {
      url: new URL(orchestratorUrl).href.replace(/\/+$/u, ''),
      token: orchestratorToken,
      ...(internalServerUrl !== undefined ? { internalServerUrl } : {}),
      webImage: env['DSMATRIX_WEB_IMAGE']?.trim() || 'dsmatrix-web:latest',
      ...(virtualDesktopImage !== undefined ? { virtualDesktopImage } : {}),
      virtualDesktopCpus: boundedInt(env['DSMATRIX_VIRTUAL_DESKTOP_CPUS'], 2, 1, 32, 'DSMATRIX_VIRTUAL_DESKTOP_CPUS'),
      virtualDesktopMemoryBytes: boundedInt(env['DSMATRIX_VIRTUAL_DESKTOP_MEMORY_MB'], 4096, 512, 65536, 'DSMATRIX_VIRTUAL_DESKTOP_MEMORY_MB') * 1024 * 1024,
      vncTakeoverTimeoutSeconds: boundedInt(env['DSMATRIX_VNC_TAKEOVER_TIMEOUT_SECONDS'], 600, 30, 3600, 'DSMATRIX_VNC_TAKEOVER_TIMEOUT_SECONDS'),
      defaultMemoryBytes: boundedInt(env['DSMATRIX_WEB_MEMORY_MB'], 2048, 256, 65536, 'DSMATRIX_WEB_MEMORY_MB') * 1024 * 1024,
      defaultDiskQuotaBytes: boundedInt(env['DSMATRIX_WEB_DISK_QUOTA_MB'], 5120, 256, 512000, 'DSMATRIX_WEB_DISK_QUOTA_MB') * 1024 * 1024,
      defaultCpus: boundedInt(env['DSMATRIX_WEB_CPUS'], 2, 1, 32, 'DSMATRIX_WEB_CPUS'),
      idleTimeoutMinutes: boundedInt(env['DSMATRIX_WEB_IDLE_MINUTES'], 30, 1, 1440, 'DSMATRIX_WEB_IDLE_MINUTES'),
      maxActivePerTenant: boundedInt(env['DSMATRIX_WEB_MAX_ACTIVE'], 50, 1, 1000, 'DSMATRIX_WEB_MAX_ACTIVE'),
      virtualDesktopMaxActive: Math.min(
        boundedInt(env['DSMATRIX_WEB_MAX_ACTIVE'], 50, 1, 1000, 'DSMATRIX_WEB_MAX_ACTIVE'),
        boundedInt(env['DSMATRIX_VIRTUAL_DESKTOP_MAX_ACTIVE'], 5, 1, 1000, 'DSMATRIX_VIRTUAL_DESKTOP_MAX_ACTIVE'),
      ),
      vdIdleDemoteMinutes: boundedInt(env['DSMATRIX_VD_IDLE_DEMOTE_MINUTES'], 15, 5, 1440, 'DSMATRIX_VD_IDLE_DEMOTE_MINUTES'),
      ...(env['DSMATRIX_WEB_RUNTIME_CLASS']?.trim() ? { webRuntimeClass: env['DSMATRIX_WEB_RUNTIME_CLASS'].trim() } : {}),
      ...(env['DSMATRIX_VIRTUAL_DESKTOP_RUNTIME_CLASS']?.trim() ? { virtualDesktopRuntimeClass: env['DSMATRIX_VIRTUAL_DESKTOP_RUNTIME_CLASS'].trim() } : {}),
    }
  }
  const browserPoolUrl = env['DSMATRIX_BROWSER_POOL_URL']?.trim()
  if (browserPoolUrl !== undefined && browserPoolUrl !== '') {
    const browserPoolToken = required(env, 'DSMATRIX_BROWSER_POOL_TOKEN')
    if (Buffer.byteLength(browserPoolToken, 'utf8') < 32) {
      throw new Error('DSMATRIX_BROWSER_POOL_TOKEN must be at least 32 bytes')
    }
    config.browserPool = {
      url: new URL(browserPoolUrl).href.replace(/\/+$/u, ''),
      token: browserPoolToken,
      maxSessions: boundedInt(env['DSMATRIX_BROWSER_POOL_MAX_SESSIONS'], 10, 1, 500, 'DSMATRIX_BROWSER_POOL_MAX_SESSIONS'),
      maxPerUser: boundedInt(env['DSMATRIX_BROWSER_POOL_MAX_PER_USER'], 2, 1, 50, 'DSMATRIX_BROWSER_POOL_MAX_PER_USER'),
      idleTimeoutMs: boundedInt(env['DSMATRIX_BROWSER_POOL_IDLE_TIMEOUT_MS'], 180_000, 5_000, 600_000, 'DSMATRIX_BROWSER_POOL_IDLE_TIMEOUT_MS'),
      sessionTtlMs: boundedInt(env['DSMATRIX_BROWSER_POOL_SESSION_TTL_MS'], 600_000, 10_000, 1_800_000, 'DSMATRIX_BROWSER_POOL_SESSION_TTL_MS'),
    }
  }
  const imGatewayUrl = env['DSMATRIX_IM_GATEWAY_URL']?.trim()
  if (imGatewayUrl !== undefined && imGatewayUrl !== '') {
    const imGatewayToken = required(env, 'DSMATRIX_IM_GATEWAY_TOKEN')
    if (Buffer.byteLength(imGatewayToken, 'utf8') < 32) {
      throw new Error('DSMATRIX_IM_GATEWAY_TOKEN must be at least 32 bytes')
    }
    config.imGateway = {
      url: new URL(imGatewayUrl).href.replace(/\/+$/u, ''),
      token: imGatewayToken,
      maxPersonalAccounts: boundedInt(env['DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS'], 100, 1, 10_000, 'DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS'),
    }
  }
  const imWebhook: NonNullable<ServerConfig['imWebhook']> = {}
  const feishuVerify = env['FEISHU_VERIFICATION_TOKEN']?.trim() || undefined
  const feishuEncrypt = env['FEISHU_ENCRYPT_KEY']?.trim() || undefined
  const feishuAppId = env['FEISHU_BOT_APP_ID']?.trim() || env['FEISHU_APP_ID']?.trim() || undefined
  const feishuAppSecret = env['FEISHU_BOT_APP_SECRET']?.trim() || env['FEISHU_APP_SECRET']?.trim() || undefined
  const feishuApiBase = (env['FEISHU_API_BASE']?.trim() || env['FEISHU_API_URL']?.trim() || 'https://open.feishu.cn').replace(/\/+$/u, '')
  if (feishuVerify !== undefined || feishuEncrypt !== undefined) {
    imWebhook.feishu = {
      ...(feishuVerify !== undefined ? { verificationToken: feishuVerify } : {}),
      ...(feishuEncrypt !== undefined ? { encryptKey: feishuEncrypt } : {}),
      ...(feishuAppId !== undefined ? { appId: feishuAppId } : {}),
      ...(feishuAppSecret !== undefined ? { appSecret: feishuAppSecret } : {}),
      apiBase: new URL(feishuApiBase).origin,
    }
  }
  const dingSignSecret = env['DINGTALK_WEBHOOK_SIGN_SECRET']?.trim() || undefined
  const dingClientId = env['DINGTALK_CLIENT_ID']?.trim() || undefined
  const dingClientSecret = env['DINGTALK_CLIENT_SECRET']?.trim() || undefined
  const dingApiBase = (env['DINGTALK_API_BASE']?.trim() || env['DINGTALK_API_URL']?.trim() || 'https://api.dingtalk.com').replace(/\/+$/u, '')
  if (dingSignSecret !== undefined) {
    imWebhook.dingtalk = {
      signSecret: dingSignSecret,
      ...(dingClientId !== undefined ? { clientId: dingClientId } : {}),
      ...(dingClientSecret !== undefined ? { clientSecret: dingClientSecret } : {}),
      apiBase: new URL(dingApiBase).origin,
    }
  }
  const wecomToken = env['WECOM_CALLBACK_TOKEN']?.trim() || undefined
  const wecomAesKey = env['WECOM_CALLBACK_AES_KEY']?.trim() || undefined
  const wecomCorpId = env['WECOM_CORP_ID']?.trim() || undefined
  const wecomAgentId = env['WECOM_AGENT_ID']?.trim() || undefined
  const wecomSecret = env['WECOM_SECRET']?.trim() || undefined
  const wecomApiBase = (env['WECOM_API_BASE']?.trim() || env['WECOM_API_URL']?.trim() || 'https://qyapi.weixin.qq.com').replace(/\/+$/u, '')
  if (wecomToken !== undefined && wecomAesKey !== undefined) {
    imWebhook.wecom = {
      callbackToken: wecomToken,
      callbackAesKey: wecomAesKey,
      ...(wecomCorpId !== undefined ? { corpId: wecomCorpId } : {}),
      ...(wecomAgentId !== undefined ? { agentId: wecomAgentId } : {}),
      ...(wecomSecret !== undefined ? { secret: wecomSecret } : {}),
      apiBase: new URL(wecomApiBase).origin,
    }
  }
  if (Object.keys(imWebhook).length > 0) {
    config.imWebhook = imWebhook
  }
  const directory = directoryFrom(env)
  if (directory !== undefined) config.directory = directory
  if (env['DSMATRIX_BOOTSTRAP_TOKEN'] !== undefined && env['DSMATRIX_BOOTSTRAP_TOKEN'] !== '') config.bootstrapToken = env['DSMATRIX_BOOTSTRAP_TOKEN']
  if (env['OIDC_ISSUER'] !== undefined && env['OIDC_ISSUER'] !== '') {
    const rawScopes = env['OIDC_SCOPES']?.trim() || 'openid profile email'
    const scopeTokens = rawScopes.split(/\s+/).filter(Boolean)
    if (!scopeTokens.includes('openid')) scopeTokens.unshift('openid')
    const fetchUserInfoRaw = env['OIDC_FETCH_USERINFO']?.trim().toLowerCase()
    const fetchUserInfo = fetchUserInfoRaw !== '0' && fetchUserInfoRaw !== 'false' && fetchUserInfoRaw !== 'no'
    const nameClaim = env['OIDC_NAME_CLAIM']?.trim() || undefined
    if (nameClaim !== undefined && !CLAIM_PATH_RE.test(nameClaim)) throw new Error('OIDC_NAME_CLAIM is invalid')
    const emailClaim = env['OIDC_EMAIL_CLAIM']?.trim() || undefined
    if (emailClaim !== undefined && !CLAIM_PATH_RE.test(emailClaim)) throw new Error('OIDC_EMAIL_CLAIM is invalid')
    const rawMappings = env['OIDC_CLAIM_MAPPINGS']?.trim()
    const claimMappings = rawMappings !== undefined && rawMappings !== '' ? parseClaimMappings(rawMappings) : undefined
    const matchAttribute = env['OIDC_MATCH_ATTRIBUTE']?.trim() || undefined
    if (matchAttribute !== undefined && !ATTRIBUTE_KEY_RE.test(matchAttribute)) throw new Error('OIDC_MATCH_ATTRIBUTE is invalid')
    config.oidc = {
      issuer: env['OIDC_ISSUER'],
      clientId: required(env, 'OIDC_CLIENT_ID'),
      scopes: [...new Set(scopeTokens)].join(' '),
      label: env['OIDC_LABEL'] ?? 'SSO',
      trustEmail: flag(env['OIDC_TRUST_EMAIL']),
      fetchUserInfo,
      ...nameClaim !== undefined && { nameClaim },
      ...emailClaim !== undefined && { emailClaim },
      ...claimMappings !== undefined && Object.keys(claimMappings).length > 0 && { claimMappings },
      ...flag(env['OIDC_CAPTURE_EXTRA_CLAIMS']) && { captureExtraClaims: true },
      ...matchAttribute !== undefined && { matchAttribute },
      ...env['OIDC_CLIENT_SECRET'] !== undefined && { clientSecret: env['OIDC_CLIENT_SECRET'] },
    }
  }
  if (env['DSMATRIX_CONSOLE_DIR'] !== undefined) config.consoleDir = env['DSMATRIX_CONSOLE_DIR']
  const tlsCaFile = env['DSMATRIX_TLS_CA_FILE']?.trim()
  if (tlsCaFile !== undefined && tlsCaFile !== '') {
    let rawCa: string
    try {
      rawCa = readFileSync(tlsCaFile, 'utf8')
    } catch (err) {
      throw new Error(`DSMATRIX_TLS_CA_FILE could not be read (${tlsCaFile}): ${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      config.tlsCaPem = parseAndValidateCaPem(rawCa, { checkValidity: true }).pem
    } catch (err) {
      throw new Error(`DSMATRIX_TLS_CA_FILE is invalid (${tlsCaFile}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const outboundPolicy = parseOutboundPolicyMode(env['DSMATRIX_OUTBOUND_POLICY'])
  if (outboundPolicy !== undefined) {
    config.outboundPolicy = outboundPolicy
  }
  if (flag(env['DSMATRIX_ALLOW_PRIVATE_ENDPOINTS']) || outboundPolicy === 'allow-all') {
    config.allowPrivateEndpoints = true
  }
  const explicitAllowedHosts = parseAllowedPrivateHosts(env['DSMATRIX_ALLOWED_PRIVATE_HOSTS'])
  const mergedAllowedHosts = new Set<string>(explicitAllowedHosts)
  // Deployment-owned private env endpoints (DSMATRIX_UPSTREAM_URL / LITELLM_URL / OIDC_ISSUER)
  // are operator-configured outside the Web console; implicitly trust their host:port ONLY when
  // the host is actually private/intranet/loopback (never pollute allowedPrivateHosts with public domains).
  for (const envEndpoint of [config.gateway.upstreamUrl, config.gateway.url, config.oidc?.issuer]) {
    if (envEndpoint === undefined || envEndpoint === '') continue
    const authority = extractOutboundHostPort(envEndpoint)
    if (authority === undefined) continue
    try {
      const hostOnly = new URL(envEndpoint).hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '')
      if (!isPrivateOrIntranetHost(hostOnly) || isCloudMetadataIp(hostOnly)) continue
    } catch (_ignore) {
      continue
    }
    mergedAllowedHosts.add(authority)
  }
  if (mergedAllowedHosts.size > 0) {
    config.allowedPrivateHosts = [...mergedAllowedHosts]
  }
  return config
}
