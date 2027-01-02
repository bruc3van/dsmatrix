/**
 * Read-only, strictly redacted runtime configuration & L2 Runtime Grounding snapshot.
 *
 * Designed to power:
 * - `GET /admin/api/runtime-config` (Admin Console read-only inspection panel)
 * - Future AI-Native Control Plane L2 Runtime Grounding without duplicating introspection
 *
 * Security invariant: secrets, tokens, API keys, and database credentials are NEVER
 * emitted in plaintext; sensitive entries only report `'configured'` or `'unset'`.
 *
 * @module @dsmatrix/server/runtime-config
 */

import { PROTOCOL_VERSION } from '@dsmatrix/protocol'
import { SERVER_VERSION } from './app-helpers.ts'
import { DEFAULT_REQUEST_TIMEOUT_MS, type ServerConfig } from './config.ts'
import { parseDbStatementTimeoutMs } from './db.ts'
import { ENV_CATALOG_BY_SERVER_KEY, type EnvCategory } from './env-catalog.ts'
import { isEmergencyDlpBypassEnabled } from './gateway-dlp.ts'
import { resolveOutboundPolicyMode, type OutboundPolicyMode } from './outbound-guard.ts'
import { passwordLoginModeOf, type TenantRecord } from './store.ts'

export type RuntimeConfigSource = 'env' | 'default' | 'database' | 'derived'

export interface RuntimeConfigItem {
  readonly key: string
  readonly category: EnvCategory
  readonly labelZh: string
  readonly labelEn: string
  readonly effectiveValue: string
  readonly defaultValue: string
  readonly rangeOrFormat?: string
  readonly isModified: boolean
  readonly sensitive: boolean
  readonly configured?: boolean
  readonly status?: 'ok' | 'warn' | 'bad'
  readonly source: RuntimeConfigSource
}

export interface RuntimeConfigWarning {
  readonly code: string
  readonly severity: 'warn' | 'bad'
  readonly envKey: string
  readonly messageZh: string
  readonly messageEn: string
}

export interface RuntimeConfigSnapshot {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly summary: {
    readonly serverVersion: string
    readonly protocolVersion: number
    readonly nodeVersion: string
    readonly databaseEngine: 'postgres' | 'sqlite'
    readonly publicUrl: string
    readonly tenantId: string
    readonly timeZone: string
    readonly gatewayKind: 'none' | 'direct' | 'litellm'
    readonly outboundPolicy: OutboundPolicyMode
    readonly allowedPrivateHosts: readonly string[]
    readonly tlsCaConfigured: boolean
    readonly threeAdminMode: boolean
    readonly passwordLoginMode: string
    readonly devLogin: boolean
    readonly bootstrapOpen: boolean
    readonly dlpEmergencyBypass: boolean
    readonly activeIdentityProviders: readonly string[]
    readonly executionPlanes: {
      readonly orchestrator: boolean
      readonly browserPool: boolean
      readonly imGateway: boolean
    }
  }
  readonly warnings: readonly RuntimeConfigWarning[]
  readonly items: readonly RuntimeConfigItem[]
}

export interface BuildRuntimeConfigInput {
  readonly config: ServerConfig
  readonly databaseEngine: 'postgres' | 'sqlite'
  readonly tenant: TenantRecord
  readonly bootstrapOpen: boolean
  readonly activeDirectoryKind?: string
  readonly activeDirectorySource?: 'database' | 'env'
  readonly activeOidcIssuer?: string
  readonly activeOidcSource?: 'database' | 'env'
  readonly env?: NodeJS.ProcessEnv
}

function mbOf(bytes: number): string {
  return String(Math.round(bytes / (1024 * 1024)))
}

function gbOf(bytes: number): string {
  return String(Math.round(bytes / (1024 * 1024 * 1024)))
}

function boolStr(value: boolean): string {
  return value ? '1' : '0'
}

function isLoopbackPublicUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/gu, '')
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host.startsWith('127.')
  } catch (_badUrl) {
    return false
  }
}

export function buildRuntimeConfigSnapshot(input: BuildRuntimeConfigInput): RuntimeConfigSnapshot {
  const { config, databaseEngine, tenant, bootstrapOpen, activeDirectoryKind, activeDirectorySource, activeOidcIssuer, activeOidcSource } = input
  const env = input.env ?? process.env
  const outboundMode = resolveOutboundPolicyMode(config)
  const dlpBypass = isEmergencyDlpBypassEnabled()
  const passwordLoginMode = passwordLoginModeOf(tenant)
  const threeAdminMode = tenant.three_admin_mode !== 0
  const tlsCaConfigured = typeof config.tlsCaPem === 'string' && config.tlsCaPem.trim() !== ''

  const activeIdentityProviders: string[] = []
  if (activeDirectoryKind !== undefined && activeDirectoryKind !== '') {
    activeIdentityProviders.push(activeDirectoryKind)
  }
  if (activeOidcIssuer !== undefined && activeOidcIssuer !== '') {
    activeIdentityProviders.push('oidc')
  }
  if (passwordLoginMode !== 'off') {
    activeIdentityProviders.push(`password:${passwordLoginMode}`)
  }

  const authRateLimit = (() => {
    const raw = Number.parseInt(env['DSMATRIX_AUTH_RATE_LIMIT_PER_MIN'] ?? '', 10)
    return Number.isSafeInteger(raw) && raw > 0 ? raw : 120
  })()
  const authTokenRateLimit = (() => {
    const raw = Number.parseInt(env['DSMATRIX_AUTH_TOKEN_RATE_LIMIT_PER_MIN'] ?? '', 10)
    return Number.isSafeInteger(raw) && raw > 0 ? raw : 600
  })()
  const dbStatementTimeoutMs = parseDbStatementTimeoutMs(env['DSMATRIX_DB_STATEMENT_TIMEOUT_MS']) ?? 0

  const items: RuntimeConfigItem[] = []

  const addItem = (
    key: string,
    effectiveValue: string,
    opts: {
      isModified?: boolean
      configured?: boolean
      status?: 'ok' | 'warn' | 'bad'
      source?: RuntimeConfigSource
    } = {},
  ): void => {
    const spec = ENV_CATALOG_BY_SERVER_KEY.get(key)
    if (spec === undefined) return
    const sensitive = spec.sensitive === true
    const defaultValue = spec.defaultValue
    const rawEnvSet = env[key] !== undefined && env[key] !== ''
    const isModified = opts.isModified ?? (
      sensitive
        ? opts.configured === true
        : (effectiveValue !== defaultValue && !(defaultValue === '空' && effectiveValue === ''))
    )
    const source: RuntimeConfigSource = opts.source ?? (rawEnvSet ? 'env' : (isModified ? 'derived' : 'default'))
    items.push({
      key,
      category: spec.category,
      labelZh: spec.summaryZh,
      labelEn: spec.summaryEn,
      effectiveValue: sensitive ? (opts.configured === true ? 'configured' : 'unset') : effectiveValue,
      defaultValue,
      ...(spec.rangeOrFormat !== undefined ? { rangeOrFormat: spec.rangeOrFormat } : {}),
      isModified,
      sensitive,
      ...(sensitive ? { configured: opts.configured === true } : {}),
      ...(opts.status !== undefined ? { status: opts.status } : {}),
      source,
    })
  }

  // Core & Database
  addItem('DSMATRIX_PUBLIC_URL', config.publicUrl, { isModified: true, source: 'env' })
  addItem('DSMATRIX_SERVER_SECRET', '', { configured: config.secret.length > 0, isModified: false, status: 'ok', source: 'env' })
  addItem('DATABASE_URL', '', { configured: true, isModified: databaseEngine === 'postgres', status: 'ok', source: databaseEngine === 'postgres' ? 'env' : 'default' })
  addItem('PORT', String(config.port))
  addItem('HOST', config.host)
  addItem('DSMATRIX_TENANT_ID', config.tenant.id)
  addItem('DSMATRIX_TENANT_NAME', tenant.name, { isModified: tenant.name !== 'My Organisation', source: 'database' })
  addItem('DSMATRIX_TIMEZONE', config.timeZone)
  addItem('DSMATRIX_DB_POOL_MAX', String(config.dbPoolMax))
  addItem('DSMATRIX_DB_STATEMENT_TIMEOUT_MS', String(dbStatementTimeoutMs))

  // Network, Outbound SSRF & Private CA
  addItem('DSMATRIX_OUTBOUND_POLICY', outboundMode, {
    isModified: outboundMode !== 'public',
    status: outboundMode === 'allow-all' ? 'warn' : 'ok',
  })
  addItem('DSMATRIX_ALLOWED_PRIVATE_HOSTS', (config.allowedPrivateHosts ?? []).join(', '), {
    isModified: (config.allowedPrivateHosts?.length ?? 0) > 0,
  })
  addItem('DSMATRIX_ALLOW_PRIVATE_ENDPOINTS', boolStr(config.allowPrivateEndpoints === true), {
    isModified: config.allowPrivateEndpoints === true,
    status: config.allowPrivateEndpoints === true ? 'warn' : undefined,
  })
  addItem('DSMATRIX_TLS_CA_FILE', tlsCaConfigured ? 'configured' : '', {
    isModified: tlsCaConfigured,
    status: tlsCaConfigured ? 'ok' : undefined,
  })
  addItem('DSMATRIX_TRUST_PROXY', config.trustProxy.raw, {
    isModified: config.trustProxy.mode !== 'off',
    status: config.trustProxy.allowPrivate ? 'warn' : 'ok',
  })
  addItem('DSMATRIX_REQUEST_TIMEOUT_MS', String(config.requestTimeoutMs), {
    isModified: config.requestTimeoutMs !== DEFAULT_REQUEST_TIMEOUT_MS,
    status: 'ok',
  })

  // Auth, Identity & Rate Limits
  addItem('DSMATRIX_BOOTSTRAP_TOKEN', '', {
    configured: config.bootstrapToken !== undefined && config.bootstrapToken !== '',
    isModified: bootstrapOpen,
    status: bootstrapOpen ? 'warn' : 'ok',
  })
  addItem('DSMATRIX_DEV_LOGIN', boolStr(config.devLogin), {
    status: config.devLogin ? 'bad' : 'ok',
  })
  addItem('DSMATRIX_PASSWORD_LOGIN', boolStr(config.passwordLogin))
  addItem('DSMATRIX_AUTO_PROVISION', boolStr(config.autoProvision))
  addItem('DSMATRIX_ACCESS_TOKEN_SECONDS', String(config.accessTokenSeconds))
  addItem('DSMATRIX_REFRESH_TOKEN_DAYS', String(config.refreshTokenDays))
  addItem('DSMATRIX_AUTH_RATE_LIMIT_PER_MIN', String(authRateLimit))
  addItem('DSMATRIX_AUTH_TOKEN_RATE_LIMIT_PER_MIN', String(authTokenRateLimit))
  addItem('DSMATRIX_DIRECTORY', activeDirectoryKind ?? config.directory?.kind ?? '', {
    isModified: (activeDirectoryKind ?? config.directory?.kind ?? '') !== '',
    source: activeDirectorySource ?? (config.directory !== undefined ? 'env' : 'default'),
  })
  addItem('DSMATRIX_DIRECTORY_SYNC_MINUTES', String(config.directorySync.intervalMinutes))
  addItem('DSMATRIX_DIRECTORY_MAX_DISABLE_PERCENT', String(config.directorySync.maxDisablePercent))
  addItem('OIDC_ISSUER', activeOidcIssuer ?? config.oidc?.issuer ?? '', {
    isModified: (activeOidcIssuer ?? config.oidc?.issuer ?? '') !== '',
    source: activeOidcSource ?? (config.oidc !== undefined ? 'env' : 'default'),
  })

  // Model & MCP Gateway
  addItem('DSMATRIX_GATEWAY', config.gateway.kind)
  addItem('DSMATRIX_UPSTREAM_URL', config.gateway.upstreamUrl ?? '')
  addItem('DSMATRIX_UPSTREAM_KEY', '', { configured: config.gateway.upstreamKey !== undefined && config.gateway.upstreamKey !== '' })
  addItem('LITELLM_URL', config.gateway.url ?? '')
  addItem('LITELLM_MASTER_KEY', '', { configured: config.gateway.masterKey !== undefined && config.gateway.masterKey !== '' })
  addItem('DSMATRIX_GATEWAY_CREDENTIAL', config.gateway.credential)
  addItem('DSMATRIX_GATEWAY_KEY_DURATION', config.gateway.duration)
  addItem('DSMATRIX_GATEWAY_MAX_CONCURRENT', String(config.gateway.maxConcurrent))
  addItem('DSMATRIX_GATEWAY_MAX_TOTAL_CONCURRENT', String(config.gateway.maxTotalConcurrent), {
    isModified: config.gateway.maxTotalConcurrent !== Math.max(64, config.gateway.maxConcurrent * 16),
  })
  addItem('DSMATRIX_GATEWAY_MAX_TOTAL_BUFFER_MB', mbOf(config.gateway.maxTotalBufferBytes))
  addItem('DSMATRIX_MCP_MAX_SSE_TOTAL', String(config.gateway.mcpMaxSseTotal))
  addItem('DSMATRIX_GATEWAY_STREAM_IDLE_TIMEOUT_MS', String(config.gateway.streamIdleTimeoutMs))
  addItem('DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS', boolStr(dlpBypass), {
    status: dlpBypass ? 'bad' : 'ok',
  })

  // Storage, Knowledge Base & Distribution
  addItem('DSMATRIX_KNOWLEDGE_MAX_FILE_MB', mbOf(config.knowledgeMaxFileBytes))
  addItem('DSMATRIX_KNOWLEDGE_AUTO_SYNC_MAX_FILE_MB', mbOf(config.knowledgeAutoSyncMaxFileBytes))
  addItem('DSMATRIX_KNOWLEDGE_CLIENT_MAX_LOCAL_GB', gbOf(config.knowledgeClientMaxLocalBytes))
  addItem('DSMATRIX_KNOWLEDGE_DEFAULT_QUOTA_GB', gbOf(config.knowledgeDefaultQuotaBytes))
  addItem('DSMATRIX_KNOWLEDGE_TRASH_RETENTION_DAYS', String(config.knowledgeTrashRetentionDays))
  addItem('DSMATRIX_KNOWLEDGE_MAX_VERSIONS', String(config.knowledgeMaxVersions))
  addItem('DSMATRIX_MARKET_PACKAGE_MAX_MB', mbOf(config.marketPackageMaxBytes))
  addItem('DSMATRIX_RUNTIME_PACK_MAX_MB', mbOf(config.runtimePackMaxBytes))
  addItem('DSMATRIX_CLIENT_RELEASE_MAX_MB', mbOf(config.clientReleaseMaxBytes))
  addItem('DSMATRIX_CLIENT_DOWNLOAD_MAX_CONCURRENT', String(config.clientDownloadMaxConcurrent))
  addItem('DSMATRIX_CLIENT_DOWNLOAD_RATE_LIMIT_MBPS', String(config.clientDownloadRateLimitMbPerSec))
  addItem('DSMATRIX_CLIENT_DOWNLOAD_TOTAL_RATE_LIMIT_MBPS', String(config.clientDownloadTotalRateLimitMbPerSec))

  // Retention & Watch Limits
  addItem('DSMATRIX_REQUEST_RETENTION_DAYS', String(config.retention.requestDays))
  addItem('DSMATRIX_AUDIT_RETENTION_DAYS', String(config.retention.auditDays))
  addItem('DSMATRIX_RUN_RETENTION_DAYS', String(config.retention.runDays))
  addItem('DSMATRIX_OFFBOARDED_WORKSPACE_RETENTION_DAYS', String(config.retention.offboardedWorkspaceDays))
  addItem('DSMATRIX_RUN_QUEUE_TIMEOUT_MINUTES', String(config.retention.runQueueTimeoutMinutes))
  addItem('DSMATRIX_WATCH_MAX_CONCURRENT', String(config.watchMaxConcurrent))
  addItem('DSMATRIX_WATCH_POLL_INTERVAL_MS', String(config.watchPollIntervalMs))

  // Cloud Workspaces, Browser Pool & IM Gateway
  addItem('DSMATRIX_ORCHESTRATOR_URL', config.orchestrator?.url ?? '')
  addItem('DSMATRIX_ORCHESTRATOR_TOKEN', '', { configured: config.orchestrator !== undefined })
  if (config.orchestrator !== undefined) {
    addItem('DSMATRIX_WEB_IMAGE', config.orchestrator.webImage)
    addItem('DSMATRIX_VIRTUAL_DESKTOP_IMAGE', config.orchestrator.virtualDesktopImage ?? '')
    addItem('DSMATRIX_WEB_CPUS', String(config.orchestrator.defaultCpus))
    addItem('DSMATRIX_WEB_MEMORY_MB', mbOf(config.orchestrator.defaultMemoryBytes))
    addItem('DSMATRIX_WEB_DISK_QUOTA_MB', mbOf(config.orchestrator.defaultDiskQuotaBytes))
    addItem('DSMATRIX_WEB_IDLE_MINUTES', String(config.orchestrator.idleTimeoutMinutes))
    addItem('DSMATRIX_WEB_MAX_ACTIVE', String(config.orchestrator.maxActivePerTenant))
    addItem('DSMATRIX_VIRTUAL_DESKTOP_MAX_ACTIVE', String(config.orchestrator.virtualDesktopMaxActive))
    addItem('DSMATRIX_VD_IDLE_DEMOTE_MINUTES', String(config.orchestrator.vdIdleDemoteMinutes))
    addItem('DSMATRIX_VNC_TAKEOVER_TIMEOUT_SECONDS', String(config.orchestrator.vncTakeoverTimeoutSeconds))
  }
  addItem('DSMATRIX_WEB_TICKET_TTL_SECONDS', String(config.webTicketTtlSeconds))
  addItem('DSMATRIX_BROWSER_POOL_URL', config.browserPool?.url ?? '')
  addItem('DSMATRIX_BROWSER_POOL_TOKEN', '', { configured: config.browserPool !== undefined })
  if (config.browserPool !== undefined) {
    addItem('DSMATRIX_BROWSER_POOL_MAX_SESSIONS', String(config.browserPool.maxSessions))
    addItem('DSMATRIX_BROWSER_POOL_MAX_PER_USER', String(config.browserPool.maxPerUser))
    addItem('DSMATRIX_BROWSER_POOL_IDLE_TIMEOUT_MS', String(config.browserPool.idleTimeoutMs))
    addItem('DSMATRIX_BROWSER_POOL_SESSION_TTL_MS', String(config.browserPool.sessionTtlMs))
  }
  addItem('DSMATRIX_IM_GATEWAY_URL', config.imGateway?.url ?? '')
  addItem('DSMATRIX_IM_GATEWAY_TOKEN', '', { configured: config.imGateway !== undefined })
  if (config.imGateway !== undefined) {
    addItem('DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS', String(config.imGateway.maxPersonalAccounts))
  }

  const warnings: RuntimeConfigWarning[] = []
  if (dlpBypass) {
    warnings.push({
      code: 'dlp_emergency_bypass',
      severity: 'bad',
      envKey: 'DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS',
      messageZh: '当前已开启网关硬 DLP 紧急旁路（DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS=1），阻断类规则已降级为仅审计，应急结束后请立即关闭并重启服务端。',
      messageEn: 'Gateway DLP emergency bypass is active (DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS=1); blocking rules are downgraded to audit-only.',
    })
  }
  if (config.devLogin) {
    warnings.push({
      code: 'dev_login_enabled',
      severity: 'bad',
      envKey: 'DSMATRIX_DEV_LOGIN',
      messageZh: '当前已开启开发免密登录（DSMATRIX_DEV_LOGIN=1），仅限本机评估使用，禁止在企业生产环境开启。',
      messageEn: 'Development passwordless login is enabled (DSMATRIX_DEV_LOGIN=1); disable before production use.',
    })
  }
  if (outboundMode === 'allow-all') {
    warnings.push({
      code: 'outbound_allow_all',
      severity: 'warn',
      envKey: 'DSMATRIX_OUTBOUND_POLICY',
      messageZh: '当前出站 SSRF 策略为 allow-all（允许全部私网与回环地址）；生产内网建议改为 DSMATRIX_OUTBOUND_POLICY=intranet 或精确配置 DSMATRIX_ALLOWED_PRIVATE_HOSTS。',
      messageEn: 'Outbound SSRF policy is allow-all (all private and loopback targets permitted); prefer intranet or explicit DSMATRIX_ALLOWED_PRIVATE_HOSTS in production.',
    })
  }
  if (config.trustProxy.allowPrivate) {
    warnings.push({
      code: 'trust_proxy_broad_private',
      severity: 'warn',
      envKey: 'DSMATRIX_TRUST_PROXY',
      messageZh: '当前 DSMATRIX_TRUST_PROXY 包含宽泛的 private 规则；若员工终端同样位于 RFC1918 内网，建议收敛为精确反代 IP/CIDR（如 loopback,172.16.0.0/12）并在最外层反代使用 $remote_addr 覆盖 X-Forwarded-For。',
      messageEn: 'DSMATRIX_TRUST_PROXY includes broad private trust; if client devices also use RFC1918 intranet IPs, narrow to exact proxy IP/CIDR and overwrite X-Forwarded-For with $remote_addr at the edge proxy.',
    })
  }
  if (config.publicUrl.startsWith('http://') && !isLoopbackPublicUrl(config.publicUrl)) {
    warnings.push({
      code: 'public_url_http',
      severity: 'warn',
      envKey: 'DSMATRIX_PUBLIC_URL',
      messageZh: '当前 DSMATRIX_PUBLIC_URL 使用明文 HTTP（Secure Cookie 与 HSTS 未启用）；建议在具备条件时前置 HTTPS 反向代理并配合 DSMATRIX_TLS_CA_FILE。',
      messageEn: 'DSMATRIX_PUBLIC_URL uses plaintext HTTP (Secure cookies and HSTS are disabled); terminate HTTPS in front when available.',
    })
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    summary: {
      serverVersion: SERVER_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      nodeVersion: process.version,
      databaseEngine,
      publicUrl: config.publicUrl,
      tenantId: config.tenant.id,
      timeZone: config.timeZone,
      gatewayKind: config.gateway.kind,
      outboundPolicy: outboundMode,
      allowedPrivateHosts: [...(config.allowedPrivateHosts ?? [])],
      tlsCaConfigured,
      threeAdminMode,
      passwordLoginMode,
      devLogin: config.devLogin,
      bootstrapOpen,
      dlpEmergencyBypass: dlpBypass,
      activeIdentityProviders,
      executionPlanes: {
        orchestrator: config.orchestrator !== undefined,
        browserPool: config.browserPool !== undefined,
        imGateway: config.imGateway !== undefined,
      },
    },
    warnings,
    items,
  }
}
