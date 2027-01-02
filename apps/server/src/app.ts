/**
 * The HTTP application: client API, sign-in pages, admin API and console.
 * @module @dsmatrix/server/app
 */

import { createServer, type IncomingMessage, type Server } from 'node:http'
import { createOrchestratorClient, type OrchestratorClient } from '@dsmatrix/orchestrator/client'
import type { BrowserPoolClient } from '@dsmatrix/browser-pool/client'
import { createImGatewayClient, type ImGatewayClient } from '@dsmatrix/im-gateway/client'
import { assertSafeImEndpointUrl } from '@dsmatrix/im-adapters'
import { buildEffectiveDlpRules, compileDlpEngine } from '@dsmatrix/security-policy'
import { createApprovalStore, type ApprovalActor, type ApprovalStore } from './approval-store.ts'
import { openArtifactStream } from './artifacts.ts'
import { flushAudit } from './audit.ts'
import { createAuth, type Auth } from './auth.ts'
import { createAutomationStore, type AutomationStore } from './automation-store.ts'
import { createBrowserGateway } from './browser-gateway.ts'
import { createClientReleaseStore, type ClientReleaseStore } from './client-releases.ts'
import { createComposer, type Composer } from './compose.ts'
import type { ServerConfig } from './config.ts'
import { createSealer, safeEqual, sha256 } from './crypto.ts'
import { createRevisionNotifier, leaderLockId, type Db } from './db.ts'
import { createDownloadLimiter } from './download-throttle.ts'
import { createGateway } from './gateway.ts'
import { isEmergencyDlpBypassEnabled } from './gateway-dlp.ts'
import { bearer, cookies, createRouter, HttpError, redirect, securityHeaders, sendHtml, sendJson, setCookie, type Context } from './http.ts'
import type { DirectorySync } from './identity/sync.ts'
import {
  createImDispatch, createImIdentityResolver, createImOutbound, createImStore, createWebhookSender,
  type ImDispatch, type ImOutbound, type ImStore,
} from './im/index.ts'
import { createKnowledgeStore } from './knowledge-store.ts'
import { createMarket, type Market } from './market.ts'
import { installMcpProxy } from './mcp-proxy.ts'
import { createMetering, type Metering } from './metering.ts'
import { migrate } from './migrations.ts'
import { deviceConfirmPage, messagePage, type MessageAction } from './pages.ts'
import { PasswordQueueFullError } from './password.ts'
import { createSharedGatewayBudget, installProxy } from './proxy.ts'
import { createRuntimePackStore, type RuntimePackStore } from './runtime-packs.ts'
import type { SchedulerHandle } from './scheduler.ts'
import { createSecurityStore, type SecurityStore } from './security-store.ts'
import { createStore, isFullOrSplitAdminRole, passwordLoginModeOf, tenantBranding, type Store, type User } from './store.ts'
import { createWebProxy, WEB_COOKIE, type WebProxy } from './web-proxy.ts'
import { createWebWorkspaceStore, resolveWorkspaceTierSpec, type WebWorkspaceStore } from './web-workspace-store.ts'
import { createHmac } from 'node:crypto'
import { createAppAuthGuards } from './app-auth-guards.ts'
import type { AppContext, ImProvisionOwner } from './app-context.ts'
import {
  acceptsHtml, AUTH_AUDIENCE_COOKIE, AUTH_FLOW_COOKIE, CONSOLE_COOKIE, formatImErrorSummary, requestLang,
  safeAppReturnTo, SERVER_VERSION, SIGN_IN_ERRORS_CONSOLE_EN, SIGN_IN_ERRORS_CONSOLE_ZH, SIGN_IN_ERRORS_ZH,
} from './app-helpers.ts'
import { createIdentityManager, type IdentityManager } from './identity-settings.ts'
import { createWorkspaceLifecycle } from './workspace-lifecycle.ts'
import { registerAuthRoutes } from './routes/auth.ts'
import { registerClientDeviceRoutes } from './routes/client-device.ts'
import { registerAdminUsersOrgRoutes } from './routes/admin-users-org.ts'
import { registerAdminProfilesDevicesRoutes } from './routes/admin-profiles-devices.ts'
import { registerAdminServiceAccountsRoutes } from './routes/admin-service-accounts.ts'
import { registerAdminIdentityRoutes } from './routes/admin-identity.ts'
import { registerGatewayUsageRoutes } from './routes/gateway-usage.ts'
import { registerMarketRoutes } from './routes/market.ts'
import { registerSkillsMcpsRoutes } from './routes/skills-mcps.ts'
import { registerClientUpdatesRoutes } from './routes/client-updates.ts'
import { registerSecurityRoutes } from './routes/security.ts'
import { createKnowledgeRouteHelpers } from './routes/knowledge-shared.ts'
import { registerKnowledgeClientRoutes } from './routes/knowledge-client.ts'
import { registerKnowledgeAdminRoutes } from './routes/knowledge-admin.ts'
import { registerKnowledgeTicketRoutes } from './routes/knowledge-tickets.ts'
import { registerKnowledgeUploadRoutes } from './routes/knowledge-uploads.ts'
import { registerMemberWorkspaceNodesRoutes } from './routes/member-workspace-nodes.ts'
import { registerMemberRunsRoutes } from './routes/member-runs.ts'
import { registerMemberApprovalsRoutes } from './routes/member-approvals.ts'
import { registerRunnerRoutes } from './routes/runner.ts'
import { registerAutomationAdminRoutes } from './routes/automation-admin.ts'
import { registerImRoutes } from './routes/im.ts'
import { registerRuntimeConfigRoutes } from './routes/runtime-config.ts'
import { registerConsoleStaticRoutes } from './routes/console-static.ts'

export { SERVER_VERSION }

export interface AppOptions {
  config: ServerConfig
  db: Db
  fetchImpl?: typeof fetch
  orchestratorClient?: OrchestratorClient
  browserPoolClient?: BrowserPoolClient
}

export interface StartupSignInSummary {
  methods: Array<{ id: string; source: 'env' | 'database' | 'bootstrap'; detail?: string }>
  devLogin: boolean
  hasFormal: boolean
  bootstrapOpen: boolean
}

export interface App {
  server: Server
  store: Store
  metering: Metering
  market: Market
  runtimePacks: RuntimePackStore
  clientReleases: ClientReleaseStore
  auth: Auth
  composer: Composer
  securityStore: SecurityStore
  automationStore: AutomationStore
  approvalStore: ApprovalStore
  imStore: ImStore
  imOutbound: ImOutbound
  imDispatch: ImDispatch
  webWorkspaceStore: WebWorkspaceStore
  webProxy: WebProxy
  scheduler: SchedulerHandle
  revisionNotifier: ReturnType<typeof createRevisionNotifier>
  directory: DirectorySync | undefined
  reconcileWorkspacesNow(now?: number, opts?: { graceMs?: number; staleStartingMs?: number }): Promise<{
    stoppedOrphans: number
    syncedToSleeping: number
    recoveredStarting: number
    cleanedTerminal: number
  }>
  runWorkspaceRetentionNow(now?: number, opts?: { orphanVolumeGraceMs?: number }): Promise<{
    purgedOffboarded: number
    purgedOrphanVolumes: number
  }>
  signInSummary: () => Promise<StartupSignInSummary>
  listen: () => Promise<string>
  close: () => Promise<void>
}

export async function createApp(options: AppOptions): Promise<App> {
  const { config, db } = options
  const fetchImpl = options.fetchImpl ?? fetch
  await migrate(db)
  const sealer = createSealer(config.secret)

  const tenantOrgKeyRows = await db.all<{ private_key_sealed: string }>(
    'SELECT private_key_sealed FROM org_keys WHERE tenant_id = $1 ORDER BY active DESC',
    [config.tenant.id],
  )
  if (tenantOrgKeyRows.length > 0) {
    for (const row of tenantOrgKeyRows) {
      try {
        sealer.open(row.private_key_sealed)
      } catch {
        throw new Error(
          'Existing organisation signing key could not be decrypted with the current DSMATRIX_SERVER_SECRET. '
          + 'If upgrading from a legacy database, run: docker compose run --rm server node src/migrate-legacy.ts',
        )
      }
    }
  } else {
    const otherOrgKey = await db.get<{ tenant_id: string; private_key_sealed: string }>(
      'SELECT tenant_id, private_key_sealed FROM org_keys LIMIT 1',
    )
    if (otherOrgKey !== undefined) {
      try {
        sealer.open(otherOrgKey.private_key_sealed)
      } catch {
        throw new Error(
          `Database already contains an undecryptable organisation signing key for tenant "${otherOrgKey.tenant_id}" `
          + `(configured DSMATRIX_TENANT_ID is "${config.tenant.id}"). `
          + 'Verify DSMATRIX_TENANT_ID and DSMATRIX_SERVER_SECRET, or if upgrading from a legacy database run: '
          + 'docker compose run --rm server node src/migrate-legacy.ts',
        )
      }
    }
  }

  const revisionNotifier = createRevisionNotifier(db, config.databaseUrl, config.tenant.id)
  const store = createStore(
    db,
    config.tenant.id,
    sealer,
    (reason, options) => { void revisionNotifier.notify(reason, options) },
    reason => revisionNotifier.formatPayload(reason),
  )
  await store.ensureTenant(config.tenant.name, { passwordLoginEnabled: config.passwordLogin })

  const router = createRouter()
  const host = (): string => { try { return new URL(config.publicUrl).host } catch { return '' } }
  const secureCookies = config.publicUrl.startsWith('https:')
  let shuttingDown = false
  const activeWatchWakers = new Set<() => void>()
  const activeWatchByDevice = new Map<string, () => void>()
  let activeWatchCount = 0
  const maxWatchConcurrent = config.watchMaxConcurrent ?? 2000
  const watchPollIntervalMs = config.watchPollIntervalMs ?? 10_000

  const identityRef: { current?: IdentityManager } = {}
  const guardsRef: { current?: ReturnType<typeof createAppAuthGuards> } = {}
  const webProxyRef: { current?: WebProxy } = {}
  const imOutboundRef: { current?: ImOutbound } = {}
  const imDispatchRef: { current?: ImDispatch } = {}

  const auth = createAuth(store, config, [], {
    identityVerified: (provider, userId, configHash) => {
      if (identityRef.current === undefined) throw new Error('identity manager not initialized')
      return identityRef.current.recordIdentityVerification(provider, userId, configHash)
    },
    canOpenConsole: async (person) => {
      if (person.role !== 'member') return true
      if (person.can_create_kb_space) return true
      return (await knowledgeStore.managedSpaceIds(person)).size > 0
    },
    onRefreshReused: async ({ deviceId }) => {
      if (deviceId !== null && deviceId !== '') {
        await composer.revokeDeviceKey(deviceId)
        await knowledgeStore.revokeDeviceToken(deviceId)
        await market.revokeSkillDeviceToken(deviceId)
      }
      revisionNotifier.notify('refresh_reused')
    },
    onSessionRevoked: ({ sessionId, userId }) => {
      if (sessionId !== undefined) {
        webProxyRef.current?.revokeSession(sessionId)
        void revisionNotifier.notify(`ws_rev_s:${sessionId}`)
      } else if (userId !== undefined) {
        webProxyRef.current?.revokeUser(userId)
        void revisionNotifier.notify(`ws_rev_u:${userId}`)
      }
    },
  })
  const market = createMarket(db, store.tenantId, config, fetchImpl, sealer, { storeCacheVersion: () => store.cacheVersion() })
  const runtimePacks = createRuntimePackStore(db, store.tenantId, config)
  const clientReleases = createClientReleaseStore(db, store.tenantId, config, () => {
    store.invalidateCache()
    void revisionNotifier.notify('client_release')
  })
  const downloadLimiter = createDownloadLimiter()
  const downloadPortalDefaults = {
    maxConcurrent: config.clientDownloadMaxConcurrent,
    rateLimitMbPerSec: config.clientDownloadRateLimitMbPerSec,
    totalRateLimitMbPerSec: config.clientDownloadTotalRateLimitMbPerSec,
  }
  function sendDownloadPortalHtml(res: import('node:http').ServerResponse, status: number, html: string): void {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'self'; img-src 'self' data:; script-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
      'accept-ch': 'Sec-CH-UA-Platform, Sec-CH-UA-Arch',
    })
    res.end(html)
  }
  const knowledgeStore = createKnowledgeStore(store, config, sealer)
  const securityStore = createSecurityStore(store, sealer)

  const identity = await createIdentityManager({
    db, store, config, sealer, fetchImpl, auth, revisionNotifier, knowledgeStore,
    onOffboard: (userId) => {
      if (guardsRef.current === undefined) throw new Error('auth guards not initialized')
      return guardsRef.current.offboard(userId)
    },
    isShuttingDown: () => shuttingDown,
  })
  identityRef.current = identity
  auth.setConnectors(identity.initialSignIn)

  const initialTenant = await store.tenant()
  const initialPasswordMode = passwordLoginModeOf(initialTenant)
  const initialBootstrapOpen = await auth.bootstrapOpen()
  if (
    identity.activeDirectoryConfig() === undefined
    && identity.activeOidcConfig() === undefined
    && initialPasswordMode === 'off'
    && !config.devLogin
    && !initialBootstrapOpen
  ) {
    throw new Error('configure a sign-in: DSMATRIX_DIRECTORY (feishu, dingtalk, wecom), OIDC_ISSUER, DSMATRIX_PASSWORD_LOGIN=1, DSMATRIX_BOOTSTRAP_TOKEN for first-time console setup, or DSMATRIX_DEV_LOGIN=1 for evaluation')
  }

  if (isEmergencyDlpBypassEnabled()) {
    await store.audit({
      actorType: 'system',
      action: 'gateway.dlp.emergency_bypass',
      target: store.tenantId,
      detail: { reason: 'env_DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS_enabled_at_startup' },
    })
  }
  await market.sealMcpConfigsAtRest()
  const metering = createMetering(db, store.tenantId, sealer, config, () => store.departments(), () => store.cacheVersion())
  const gatewayAdapter = createGateway(config.gateway, fetchImpl, db, store.tenantId)
  const webWorkspaceStore = createWebWorkspaceStore(db, store.tenantId, config.publicUrl, config)
  const orchestratorClient: OrchestratorClient | undefined = options.orchestratorClient
    ?? (config.orchestrator !== undefined
      ? createOrchestratorClient({ baseUrl: config.orchestrator.url, token: config.orchestrator.token, fetchImpl })
      : undefined)
  const composer = createComposer(
    store,
    config,
    sealer,
    gatewayAdapter,
    market,
    config.gateway.kind === 'direct'
      ? async () => ({ models: await metering.models(), upstreams: await metering.upstreams() })
      : undefined,
    () => clientReleases.publishedVersion(),
    knowledgeStore,
    securityStore,
    webWorkspaceStore,
  )
  const browserGateway = createBrowserGateway({
    db,
    config,
    store,
    securityStore,
    composer,
    ...(options.browserPoolClient !== undefined ? { client: options.browserPoolClient } : {}),
  })
  const resolvePersonApprovalActor = async (person: User): Promise<ApprovalActor> => {
    const [tenant, ownedSvcRows] = await Promise.all([
      store.tenant({ fresh: true }),
      person.account_kind === 'human' && person.status === 'active' && person.role !== 'secadmin' && person.role !== 'auditor'
        ? db.all<{ id: string }>(
            "SELECT id FROM users WHERE tenant_id = $1 AND account_kind = 'service' AND owner_user_id = $2",
            [store.tenantId, person.id],
          )
        : Promise.resolve([] as Array<{ id: string }>),
    ])
    if (guardsRef.current === undefined) throw new Error('auth guards not initialized')
    const caps = guardsRef.current.computeCapabilities({ id: person.id, name: person.name, role: person.role, hasPassword: person.has_password, person }, tenant, [])
    return {
      userId: person.id,
      isAdmin: caps.consoleScope === 'full',
      isAuditor: person.role === 'auditor',
      canManageSystem: caps.canManageSystem,
      canManageSecurity: caps.canManageSecurity,
      ownedServiceAccountIds: ownedSvcRows.map((r) => r.id),
    }
  }
  const approvalStore: ApprovalStore = createApprovalStore(db, store.tenantId, {
    ...(config.orchestrator?.vncTakeoverTimeoutSeconds !== undefined
      ? { defaultTakeoverTimeoutSeconds: config.orchestrator.vncTakeoverTimeoutSeconds }
      : {}),
    dlpHmacSecret: config.secret,
    getTenantDlpEngine: async () => {
      const policy = await securityStore.getPolicy()
      const rules = buildEffectiveDlpRules(policy.gatewayDlp)
      return rules.length > 0 ? compileDlpEngine(rules) : undefined
    },
    onDecision: (row) => {
      webProxyRef.current?.closeTakeoverVnc(row.id)
    },
    onExpired: (row) => {
      webProxyRef.current?.closeTakeoverVnc(row.id)
    },
    onBroadcastWake: (approvalId) => {
      void revisionNotifier.notify(`apr_wake:${approvalId}`)
    },
  })
  const imStore: ImStore = createImStore(db, store.tenantId, sealer)
  const imIdentityResolver = createImIdentityResolver(store, imStore)
  const imWebhookSender = createWebhookSender(config, fetchImpl)
  const imGatewayClient: ImGatewayClient | undefined = config.imGateway !== undefined
    ? createImGatewayClient({ url: config.imGateway.url, token: config.imGateway.token, fetchImpl })
    : undefined
  const MAX_IM_PROVISION_SESSIONS = 1024
  const imProvisionSessions = new Map<string, ImProvisionOwner>()
  const imProvisionPolling = new Map<string, Promise<object>>()
  const pruneImProvisionSessions = (now = Date.now()): void => {
    for (const [sid, meta] of imProvisionSessions.entries()) {
      if (meta.expiresAt <= now) imProvisionSessions.delete(sid)
    }
    while (imProvisionSessions.size >= MAX_IM_PROVISION_SESSIONS) {
      const oldest = imProvisionSessions.keys().next().value
      if (oldest === undefined) break
      imProvisionSessions.delete(oldest)
    }
  }
  const parseAndValidateImEndpoints = (raw: unknown): Record<string, string> | undefined => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const endpoints: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v !== 'string' || v.trim() === '') continue
      const trimmed = v.trim()
      const allowedProtocols = k.toLowerCase().includes('ws') ? ['wss:'] : ['https:']
      try {
        assertSafeImEndpointUrl(trimmed, { allowedProtocols })
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : 'invalid_im_endpoint_url', 'IM endpoint URL rejected by SSRF guard')
      }
      endpoints[k] = trimmed
    }
    return Object.keys(endpoints).length > 0 ? endpoints : undefined
  }
  const automationStore = createAutomationStore({
    db,
    tenantId: store.tenantId,
    serverUrl: config.publicUrl,
    artifactsDir: config.artifactsDir,
    store,
    composer,
    metering,
    knowledgeStore,
    gateway: gatewayAdapter,
    sealer,
    approvalStore,
    queueTimeoutMs: config.retention.runQueueTimeoutMinutes * 60_000,
    onCloseRunBrowser: async (runId) => {
      await browserGateway.closeByRun(runId).catch(() => undefined)
    },
    onNotifyRunTerminal: async (run) => {
      if (run.status === 'handed_off') return
      await imOutboundRef.current?.notifyRunTerminal(run)
    },
    onAdvanceImSession: async (run) => {
      if (run.status === 'handed_off') return
      await imDispatchRef.current?.onSessionRunTerminal(run)
    },
    onRunEvents: async (run, events) => {
      await imOutboundRef.current?.notifyRunProgress(run, events).catch(() => undefined)
    },
  })
  const openImArtifactBuffer = async (sha256: string, maxBytes: number): Promise<Buffer | undefined> => {
    const opened = await openArtifactStream(db, store.tenantId, config.artifactsDir, sha256)
    if (opened === undefined) return undefined
    if (Number(opened.sizeBytes) > maxBytes) {
      opened.stream.destroy()
      return undefined
    }
    const chunks: Buffer[] = []
    let total = 0
    try {
      for await (const raw of opened.stream) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8')
        total += chunk.byteLength
        if (total > maxBytes) {
          opened.stream.destroy()
          return undefined
        }
        chunks.push(chunk)
      }
    } catch (_streamErr) {
      // Unreadable artifact blob returns undefined so outbox marks it dead cleanly.
      return undefined
    }
    return Buffer.concat(chunks)
  }
  const imOutbound: ImOutbound = createImOutbound({
    config,
    store,
    imStore,
    automationStore,
    webhookSender: imWebhookSender,
    getGatewayClient: () => imGatewayClient,
    redactText: (text: string) => approvalStore.redactText(text),
    redactTextFull: (text: string, scanOpts) => approvalStore.redactTextFull(text, scanOpts),
    resolveImPolicy: (person) => composer.effectiveImPolicy(person),
    isAdminRole: isFullOrSplitAdminRole,
    formatErrorSummary: formatImErrorSummary,
    openArtifactBuffer: openImArtifactBuffer,
    getArtifactById: (artifactId: string) => automationStore.getRunArtifactById(artifactId),
    onPollTick: async () => {
      await imDispatchRef.current?.drainIdleSessionQueues().catch(() => undefined)
    },
  })
  imOutboundRef.current = imOutbound
  const resolveAdminSessionActor = async (req: IncomingMessage): Promise<{ actor: ApprovalActor; sessionId: string } | undefined> => {
    const cookie = cookies(req)[CONSOLE_COOKIE] ?? bearer(req) ?? ''
    if (cookie === '') return undefined
    if (cookie.startsWith('bootstrap:')) {
      const token = cookie.slice(10)
      const boot = await auth.authenticateBootstrap(token, { touch: false })
      if (boot.status === 'invalid') return undefined
      return {
        actor: { userId: 'bootstrap', isAdmin: true, isAuditor: false, canManageSystem: true, canManageSecurity: true },
        sessionId: `console:${sha256(token).slice(0, 24)}`,
      }
    }
    const found = await auth.authenticateConsole(cookie, { touch: false })
    if (found.status === 'invalid') return undefined
    const actor = await resolvePersonApprovalActor(found.person)
    return {
      actor,
      sessionId: `console:${sha256(cookie).slice(0, 24)}`,
    }
  }
  const runWithWorkspaceQuotaLock = async <T>(work: () => Promise<T>): Promise<T> => {
    if (db.withBlockingLock !== undefined) {
      let out!: T
      await db.withBlockingLock(leaderLockId(store.tenantId, 'workspace-tier-quota'), async () => {
        out = await work()
      })
      return out
    }
    return work()
  }
  const webProxy = createWebProxy({
    config,
    store,
    auth,
    workspaceStore: webWorkspaceStore,
    approvalStore,
    ...(orchestratorClient !== undefined ? { orchestrator: orchestratorClient } : {}),
    issueWorkspaceBootstrapToken: (userId: string, workspaceId: string) => auth.issueWorkspaceBootstrapToken(userId, workspaceId),
    onBroadcastRevocation: (info) => {
      if (info.sessionId !== undefined) void revisionNotifier.notify(`ws_rev_s:${info.sessionId}`)
      else if (info.userId !== undefined) void revisionNotifier.notify(`ws_rev_u:${info.userId}`)
      else if (info.workspaceId !== undefined) void revisionNotifier.notify(`ws_rev_w:${info.workspaceId}`)
    },
    resolveAdminActor: resolveAdminSessionActor,
    resolvePersonActor: resolvePersonApprovalActor,
    resolveWorkspacePolicy: (person) => composer.effectiveWorkspacePolicy(person),
    runWithWorkspaceQuotaLock,
    getRunTriggeredBy: async (runId: string): Promise<string | null> => {
      const run = await automationStore.getRun(runId)
      return run?.triggered_by ?? null
    },
  })
  webProxyRef.current = webProxy
  const imDispatch: ImDispatch = createImDispatch({
    db,
    tenantId: store.tenantId,
    config,
    store,
    imStore,
    identityResolver: imIdentityResolver,
    imOutbound,
    approvalStore,
    automationStore,
    webWorkspaceStore,
    resolvePersonApprovalActor,
    resolveWorkspacePolicy: (person) => composer.effectiveWorkspacePolicy(person),
    resolveImPolicy: (person) => composer.effectiveImPolicy(person),
    resolveWorkspaceTierSpec: (kind) => resolveWorkspaceTierSpec(config, kind),
    hasOrchestrator: () => orchestratorClient !== undefined,
    ensureWorkspaceRunning: (ws, opts) => webProxy.ensureWorkspaceRunning(ws, opts),
    isAdminRole: isFullOrSplitAdminRole,
  })
  imDispatchRef.current = imDispatch

  const workspace = createWorkspaceLifecycle({
    db, config, store, auth, market, knowledgeStore, automationStore,
    imStore, webWorkspaceStore, webProxy, orchestratorClient,
    browserGateway, composer, clientReleases, runtimePacks,
    revisionNotifier,
  })

  const guards = createAppAuthGuards({
    db, config, store, auth, market, knowledgeStore, automationStore, imStore, imGatewayClient,
    webWorkspaceStore, webProxy, orchestratorClient, browserGateway, composer, revisionNotifier,
    identity,
    onCancelPendingEscalation: workspace.cancelPendingEscalationForWorkspace,
  })
  guardsRef.current = guards

  imOutbound.startWorker()
  identity.startDirectory()

  const unsubscribeCacheInvalidation = db.engine === 'postgres'
    ? revisionNotifier.subscribe((reason, meta) => {
      if (!meta.remote) return
      if (reason.startsWith('ws_rev_s:')) { webProxyRef.current?.revokeSession(reason.slice('ws_rev_s:'.length)); return }
      if (reason.startsWith('ws_rev_u:')) { webProxyRef.current?.revokeUser(reason.slice('ws_rev_u:'.length)); return }
      if (reason.startsWith('ws_rev_w:')) { webProxyRef.current?.revokeWorkspace(reason.slice('ws_rev_w:'.length)); return }
      if (reason.startsWith('apr_wake:')) {
        const aprId = reason.slice('apr_wake:'.length)
        approvalStore.notifyLocalWake(aprId)
        webProxyRef.current?.closeTakeoverVnc(aprId)
        return
      }
      store.invalidateCache()
      if (reason === 'identity' || reason === 'reconnect' || reason === 'connect') {
        void identity.mutateIdentity(async () => {
          if (shuttingDown) return
          const fresh = await identity.loadStoredIdentity()
          await identity.reloadIdentity(fresh, true)
        }).catch((error: unknown) => {
          console.error('[identity] failed to hot-reload identity settings after notification:', error)
        })
      }
    })
    : undefined

  function signArtifactDownloadTicket(artifactId: string, userId: string, ttlMs = 120_000): { ticket: string; expiresAt: number } {
    const exp = Date.now() + ttlMs
    const secret = createHmac('sha256', config.secret).update('dsmatrix:artifact-download-ticket').digest('hex')
    const encoded = Buffer.from(JSON.stringify({ v: 1, kind: 'artifact', tenantId: store.tenantId, userId, artifactId, exp }), 'utf8').toString('base64url')
    const sig = createHmac('sha256', secret).update(encoded).digest('base64url')
    return { ticket: `${encoded}.${sig}`, expiresAt: exp }
  }

  function verifyArtifactDownloadTicket(token: string, expectedArtifactId: string, now = Date.now()): { userId: string } | undefined {
    const dot = token.indexOf('.')
    if (dot <= 0 || dot >= token.length - 1) return undefined
    const encoded = token.slice(0, dot)
    const sig = token.slice(dot + 1)
    const secret = createHmac('sha256', config.secret).update('dsmatrix:artifact-download-ticket').digest('hex')
    const expected = createHmac('sha256', secret).update(encoded).digest('base64url')
    if (!safeEqual(sig, expected)) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    } catch {
      return undefined
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const rec = parsed as Record<string, unknown>
    if (
      rec['v'] !== 1
      || rec['kind'] !== 'artifact'
      || rec['tenantId'] !== store.tenantId
      || rec['artifactId'] !== expectedArtifactId
      || typeof rec['userId'] !== 'string'
      || typeof rec['exp'] !== 'number'
      || rec['exp'] <= now
    ) {
      return undefined
    }
    return { userId: rec['userId'] }
  }

  async function finishLogin(ctx: Context, done: Awaited<ReturnType<Auth['callback']>>, options?: { closeBootstrap?: boolean }): Promise<void> {
    setCookie(ctx.res, AUTH_AUDIENCE_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    setCookie(ctx.res, AUTH_FLOW_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    if ('errorCode' in done) {
      redirect(ctx.res, await auth.clientErrorRedirect(done.flow, done.errorCode))
      return
    }
    if (done.flow.kind === 'console') {
      const cookie = await auth.consoleSession(done.person, done.flow.id, options)
      setCookie(ctx.res, CONSOLE_COOKIE, cookie, { secure: secureCookies, maxAge: config.refreshTokenDays * 86_400 })
      redirect(ctx.res, '/console/')
      return
    }
    if (done.flow.kind === 'device') {
      const userCode = done.flow.client_state ?? ''
      const consumed = await db.run(
        'DELETE FROM login_flows WHERE tenant_id = $1 AND id = $2',
        [store.tenantId, done.flow.id],
      )
      if (consumed !== 1) {
        throw new HttpError(400, 'login_expired', 'This sign-in link expired. Please try signing in again.')
      }
      const confirmFlow = await auth.startFlow('device', { redirect: done.person.id, state: userCode, challenge: 'confirm' })
      setCookie(ctx.res, AUTH_FLOW_COOKIE, sha256(confirmFlow.id), { secure: secureCookies, maxAge: 600 })
      const tenant = await store.tenant()
      const branding = tenantBranding(tenant)
      const lang = requestLang(ctx.req, ctx.url)
      sendHtml(ctx.res, 200, deviceConfirmPage({
        organization: tenant.name,
        ...(branding !== undefined ? { branding } : {}),
        userCode,
        userLabel: done.person.email ?? done.person.name,
        flowId: confirmFlow.id,
        lang,
        host: host(),
      }))
      return
    }
    if (done.flow.kind === 'web_app') {
      const { cookie } = await auth.webSession(done.person, done.flow.id)
      setCookie(ctx.res, WEB_COOKIE, cookie, { secure: secureCookies, maxAge: config.refreshTokenDays * 86_400, path: '/' })
      redirect(ctx.res, safeAppReturnTo(done.flow.client_redirect))
      return
    }
    redirect(ctx.res, await auth.issueCode(done.flow, done.person))
  }

  const appCtx: AppContext = {
    config, db, fetchImpl, sealer, revisionNotifier, store, auth, market, runtimePacks,
    clientReleases, downloadLimiter, downloadPortalDefaults, sendDownloadPortalHtml,
    knowledgeStore, securityStore, metering, webWorkspaceStore,
    orchestratorClient, composer, browserGateway, approvalStore, imStore, imIdentityResolver,
    imGatewayClient, imProvisionSessions, imProvisionPolling,
    pruneImProvisionSessions, parseAndValidateImEndpoints, automationStore,
    imOutbound, imDispatch, webProxy, resolvePersonApprovalActor,
    resolveAdminSessionActor, runWithWorkspaceQuotaLock, identity, workspace, guards,
    host, secureCookies,
    isShuttingDown: () => shuttingDown,
    activeWatchWakers, activeWatchByDevice,
    getActiveWatchCount: () => activeWatchCount,
    incActiveWatchCount: () => { activeWatchCount += 1 },
    decActiveWatchCount: () => { activeWatchCount = Math.max(0, activeWatchCount - 1) },
    maxWatchConcurrent, watchPollIntervalMs,
    signArtifactDownloadTicket, verifyArtifactDownloadTicket, finishLogin,
  }

  const sharedGatewayBudget = createSharedGatewayBudget(config.gateway)
  installProxy(router, store, config, fetchImpl, metering, auth, sharedGatewayBudget, securityStore)
  installMcpProxy(router, store, config, fetchImpl, metering, market, auth, sharedGatewayBudget, securityStore)

  registerAuthRoutes(router, appCtx)
  registerClientDeviceRoutes(router, appCtx)
  registerAdminUsersOrgRoutes(router, appCtx)
  registerAdminProfilesDevicesRoutes(router, appCtx)
  registerAdminServiceAccountsRoutes(router, appCtx)
  registerAdminIdentityRoutes(router, appCtx)
  registerGatewayUsageRoutes(router, appCtx)
  registerMarketRoutes(router, appCtx)
  registerSkillsMcpsRoutes(router, appCtx)
  registerClientUpdatesRoutes(router, appCtx)
  registerSecurityRoutes(router, appCtx)
  const kbHelpers = createKnowledgeRouteHelpers(appCtx)
  registerKnowledgeClientRoutes(router, appCtx, kbHelpers)
  registerKnowledgeAdminRoutes(router, appCtx, kbHelpers)
  registerKnowledgeTicketRoutes(router, appCtx, kbHelpers)
  registerKnowledgeUploadRoutes(router, appCtx, kbHelpers)
  registerMemberWorkspaceNodesRoutes(router, appCtx)
  registerMemberRunsRoutes(router, appCtx)
  registerMemberApprovalsRoutes(router, appCtx)
  registerRunnerRoutes(router, appCtx)
  registerAutomationAdminRoutes(router, appCtx)
  registerImRoutes(router, appCtx)
  registerRuntimeConfigRoutes(router, appCtx)
  registerConsoleStaticRoutes(router, appCtx)

  let cachedOriginUrl = ''
  let cachedOrigin = ''
  const getExpectedOrigin = (): string => {
    if (cachedOriginUrl !== config.publicUrl) {
      cachedOriginUrl = config.publicUrl
      cachedOrigin = new URL(config.publicUrl).origin
    }
    return cachedOrigin
  }
  const server = createServer((req, res) => {
    securityHeaders(res, { isHttps: secureCookies })
    let url: URL
    try {
      const rawUrl = req.url ?? '/'
      if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.startsWith('/\\')) {
        sendJson(res, 400, { error: 'bad_request' })
        return
      }
      url = new URL(rawUrl, config.publicUrl)
      if (url.origin !== getExpectedOrigin()) {
        sendJson(res, 400, { error: 'bad_request' })
        return
      }
    } catch {
      sendJson(res, 400, { error: 'bad_request' })
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    if (url.pathname === '/app' || url.pathname.startsWith('/app/')) {
      void webProxy.handleAppHttpRequest(req, res, url).catch((error: unknown) => {
        console.error('[web-proxy]', error)
        if (!res.headersSent) {
          if (acceptsHtml(req)) {
            const lang = requestLang(req, url)
            const zh = lang === 'zh'
            sendHtml(res, 502, messagePage(
              lang,
              zh ? '云端工作区连接异常' : 'Cloud workspace connection error',
              zh ? '连接云端工作区时发生异常，请稍候刷新重试；如持续出现请联系管理员。' : 'An error occurred while connecting to your cloud workspace. Refresh shortly or contact your administrator.',
              host(),
            ))
          } else {
            sendJson(res, 502, { error: 'workspace_proxy_error' })
          }
        }
        else if (!res.writableEnded && !res.destroyed) res.destroy()
      })
      return
    }
    const found = router.match(method, url.pathname)
    if (found === 'bad_request') { sendJson(res, 400, { error: 'bad_request' }); return }
    if (found === undefined) { sendJson(res, 404, { error: 'not_found' }); return }
    if (found === 'method') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
    if (guards.crossSiteWrite(req, url.pathname) || guards.crossSiteDownload(req, url.pathname)) { sendJson(res, 403, { error: 'cross_site_request' }); return }
    Promise.resolve(found.handler({ req, res, url, params: found.params, method })).catch(async (error: unknown) => {
      if (res.headersSent) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (!res.destroyed && !res.closed && code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          console.error('[server]', error instanceof Error ? `${error.name}: ${error.message}` : String(error))
        }
        if (!res.writableEnded && !res.destroyed) res.destroy()
        return
      }
      if (error instanceof HttpError) {
        // Browser-facing sign-in steps answer with a page; APIs answer with JSON.
        const browserStep = (method === 'GET' && (url.pathname.startsWith('/v1/auth/') || url.pathname === '/admin/login'))
          || (method === 'POST' && (url.pathname === '/v1/auth/dev' || url.pathname === '/v1/auth/password' || url.pathname === '/v1/auth/password/change' || url.pathname === '/v1/auth/device' || url.pathname === '/v1/auth/device/decision'))
        if (browserStep) {
          const lang = requestLang(req, url)
          const zh = lang === 'zh'
          const isConsole = url.pathname === '/admin/login' || error.code === 'not_an_administrator' || cookies(req)[AUTH_AUDIENCE_COOKIE] === 'console'
          let reason = zh ? SIGN_IN_ERRORS_ZH[error.code] ?? error.message : error.message
          const actions: MessageAction[] = []
          if (isConsole) {
            const consoleCopy = zh ? SIGN_IN_ERRORS_CONSOLE_ZH[error.code] : SIGN_IN_ERRORS_CONSOLE_EN[error.code]
            if (consoleCopy !== undefined) reason = consoleCopy
            const needsInit = (error.code === 'not_a_member' || error.code === 'not_an_administrator')
              && await auth.bootstrapOpen() && !(await guards.hasActiveAdmin())
            if (needsInit) {
              reason = zh
                ? '尚未创建管理员账号。首次部署请返回控制台，使用初始管理员令牌登录并创建首位管理员。'
                : 'No administrator account exists yet. Return to the console and sign in with the bootstrap token to create the first administrator.'
              actions.push(
                { label: zh ? '使用初始管理员令牌登录' : 'Sign in with bootstrap token', href: '/console/', primary: true },
                { label: zh ? '重新登录' : 'Try again', href: '/admin/login' },
              )
            } else {
              const retryLabel = error.code === 'not_an_administrator' || error.code === 'not_a_member' || error.code === 'email_unverified'
                ? (zh ? '换其他账号登录' : 'Sign in with another account')
                : (zh ? '重新登录' : 'Try again')
              actions.push(
                { label: retryLabel, href: '/admin/login', primary: true },
                { label: zh ? '返回控制台' : 'Back to console', href: '/console/' },
              )
            }
          }
          sendHtml(res, error.status, messagePage(lang, zh ? '登录没有完成' : 'Sign-in did not complete', reason, host(), actions))
        }
        else {
          if (error.status === 413 && !req.complete) {
            // Drain bounded in-flight bytes before answering 413 so Node's HTTP server
            // does not tear down an unread socket with TCP RST (notably on Windows loopback).
            const drained = req.destroyed
              ? false
              : await new Promise<boolean>((resolve) => {
                  let discarded = 0
                  const maxDrainBytes = 2 * 1024 * 1024
                  let settled = false
                  const finish = (ok: boolean): void => {
                    if (settled) return
                    settled = true
                    clearTimeout(timer)
                    req.off('data', onData)
                    req.off('end', onEnd)
                    req.off('close', onClose)
                    req.off('error', onClose)
                    if (!ok && !req.destroyed) req.pause()
                    resolve(ok)
                  }
                  const onEnd = (): void => { finish(true) }
                  const onClose = (): void => { finish(false) }
                  const onData = (chunk: Buffer): void => {
                    discarded += chunk.length
                    if (discarded > maxDrainBytes) finish(false)
                  }
                  const timer = setTimeout(() => { finish(false) }, 500)
                  timer.unref()
                  req.on('data', onData)
                  req.once('end', onEnd)
                  req.once('close', onClose)
                  req.once('error', onClose)
                  req.resume()
                })
            if (!drained) {
              res.setHeader('connection', 'close')
              res.once('finish', () => { if (!req.destroyed) req.destroy() })
            }
          }
          if (!res.headersSent && !res.destroyed) {
            if (error.status === 429 && error.code === 'rate_limited') {
              res.setHeader('retry-after', '60')
            }
            sendJson(res, error.status, { error: error.code, message: error.message, ...error.detail })
          }
        }
        return
      }
      if (error instanceof PasswordQueueFullError) {
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, 503, { error: 'password_auth_overloaded', message: 'Too many concurrent password operations. Please try again shortly.' })
        }
        return
      }
      console.error('[server]', error)
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal' })
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy()
      }
    }).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'internal' })
      else if (!res.writableEnded && !res.destroyed) res.destroy()
    })
  })
  server.on('upgrade', (req, socket, head) => {
    const rawUrl = req.url ?? '/'
    const isVnc = rawUrl.startsWith('/v1/computer-nodes/') && rawUrl.includes('/vnc')
    const handler = isVnc
      ? webProxy.handleVncUpgrade(req, socket, head)
      : webProxy.handleAppUpgrade(req, socket, head)
    void handler.catch((error: unknown) => {
      console.error(isVnc ? '[web-proxy:vnc-upgrade]' : '[web-proxy:upgrade]', error)
      if (!socket.destroyed) socket.destroy()
    })
  })
  // Keep idle HTTP/1.1 sockets open longer than client/proxy reuse windows
  // (e.g. Docker Desktop port forwarding), avoiding 5s FIN races.
  server.keepAliveTimeout = 65_000
  server.headersTimeout = 70_000
  server.requestTimeout = config.requestTimeoutMs
  server.maxHeadersCount = 100


  return {
    server, store, metering, market, runtimePacks, clientReleases, auth, composer,
    securityStore, automationStore, approvalStore, imStore, imOutbound, imDispatch,
    webWorkspaceStore, webProxy, scheduler: workspace.scheduler, revisionNotifier,
    reconcileWorkspacesNow: workspace.reconcileWorkspaceRuntimes,
    runWorkspaceRetentionNow: workspace.runWorkspaceRetention,
    get directory() { return identity.directory },
    signInSummary: async () => {
      const [tenant, bootstrapOpen] = await Promise.all([store.tenant(), auth.bootstrapOpen()])
      const methods: StartupSignInSummary['methods'] = []
      const dir = identity.activeDirectoryConfig()
      if (dir !== undefined) methods.push({ id: dir.kind, source: identity.storedIdentity.directory !== undefined ? 'database' : 'env' })
      if (identity.activeOidcConfig() !== undefined) methods.push({ id: 'oidc', source: identity.storedIdentity.oidc !== undefined ? 'database' : 'env' })
      const mode = passwordLoginModeOf(tenant)
      if (mode !== 'off') methods.push({ id: 'password', source: 'database', detail: mode })
      if (config.devLogin) methods.push({ id: 'dev', source: 'env' })
      if (bootstrapOpen) methods.push({ id: 'bootstrap', source: 'bootstrap' })
      return {
        methods,
        devLogin: config.devLogin,
        hasFormal: dir !== undefined || identity.activeOidcConfig() !== undefined || mode !== 'off',
        bootstrapOpen,
      }
    },
    listen: () => new Promise((resolve) => {
      server.listen(config.port, config.host, () => {
        const address = server.address()
        resolve('http://' + (config.host === '0.0.0.0' ? '127.0.0.1' : config.host) + ':' + String(typeof address === 'object' && address !== null ? address.port : config.port))
      })
    }),
    close: async () => {
      shuttingDown = true
      workspace.clearEscalationTimers()
      webProxy.closeAll()
      for (const wake of [...activeWatchWakers]) wake()
      guards.dispose()
      unsubscribeCacheInvalidation?.()
      await revisionNotifier.close()
      const closing = new Promise<void>(resolve => { server.close(() => { resolve() }) })
      server.closeIdleConnections()
      await closing
      await workspace.scheduler.stop()
      await imOutbound.stopWorker()
      imProvisionSessions.clear()
      await workspace.stopRetention()
      await identity.stop()
      await workspace.drainInFlight()
      await browserGateway.shutdown()
      await metering.flush()
      await flushAudit(db, store.tenantId)
      await db.close()
    },
  }
}
