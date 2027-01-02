import { AUTH_FLOW_COOKIE, CONSOLE_COOKIE, parseJsonUnknown, requestedProtocol, SERVER_VERSION } from './app-helpers.ts'
import { hasRequiredEmailIdentityHeader } from './attributes.ts'
import type { Auth } from './auth.ts'
import type { AutomationStore } from './automation-store.ts'
import type { createBrowserGateway } from './browser-gateway.ts'
import { resolveClientIp } from './client-ip.ts'
import type { Composer } from './compose.ts'
import type { DirectoryConfig, OidcConfig, ServerConfig } from './config.ts'
import { safeEqual, sha256 } from './crypto.ts'
import type { createRevisionNotifier, Db } from './db.ts'
import { bearer, type Context, cookies, HttpError, readText } from './http.ts'
import type { IdentityManager, IdentityProof } from './identity-settings.ts'
import type { ImStore } from './im/index.ts'
import type { createKnowledgeStore } from './knowledge-store.ts'
import type { Market } from './market.ts'
import { MCP_PROXY_PREFIX } from './mcp-proxy.ts'
import { localDay } from './metering.ts'
import { PROXY_PREFIX } from './proxy.ts'
import { isFullOrSplitAdminRole, type PasswordLoginMode, passwordLoginModeOf, type Role, type Store, tenantBranding, type TenantRecord, type User } from './store.ts'
import type { WebProxy } from './web-proxy.ts'
import type { WebWorkspaceStore } from './web-workspace-store.ts'
import type { ImGatewayClient } from '@dsmatrix/im-gateway/client'
import type { OrchestratorClient } from '@dsmatrix/orchestrator/client'
import { DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, DEVICE_PROOF_WINDOW_MS, type ProfileSpec, PROTOCOL_HEADER, PROTOCOL_VERSION, RUNNER_ID_HEADER, RUNNER_PROOF_HEADER, verifyDeviceProof } from '@dsmatrix/protocol'
import { createHash, createPublicKey, type KeyObject } from 'node:crypto'

export   interface AdminCapabilities {
    consoleScope: 'full' | 'kb_manager'
    threeAdminMode: boolean
    canManageSystem: boolean
    canManageSecurity: boolean
    canManageKbGlobal: boolean
    canCreateKbSpace: boolean
    canViewAudit: boolean
    managedSpaceIds: string[]
    kbCrossDeptAllowed: boolean
  }

export   interface Admin {
    id: string
    name: string
    role: Role | 'bootstrap'
    sessionId?: string
    hasPassword?: boolean
    person?: User
  }

export interface AppAuthGuardsDeps {
  readonly db: Db
  readonly config: ServerConfig
  readonly store: Store
  readonly auth: Auth
  readonly market: Market
  readonly knowledgeStore: ReturnType<typeof createKnowledgeStore>
  readonly automationStore: AutomationStore
  readonly imStore: ImStore
  readonly imGatewayClient: ImGatewayClient | undefined
  readonly webWorkspaceStore: WebWorkspaceStore
  readonly webProxy: WebProxy
  readonly orchestratorClient: OrchestratorClient | undefined
  readonly browserGateway: ReturnType<typeof createBrowserGateway>
  readonly composer: Composer
  readonly revisionNotifier: ReturnType<typeof createRevisionNotifier>
  readonly identity: IdentityManager
  readonly onCancelPendingEscalation: (workspaceId: string, reason: string, now?: number) => Promise<void>
}

export function createAppAuthGuards(deps: AppAuthGuardsDeps) {
  const {
    db, config, store, auth, market, knowledgeStore, automationStore, imStore, imGatewayClient,
    webWorkspaceStore, webProxy, orchestratorClient, browserGateway, composer, revisionNotifier,
    identity, onCancelPendingEscalation,
  } = deps

  const activeDirectoryConfig = () => identity.activeDirectoryConfig()
  const activeOidcConfig = () => identity.activeOidcConfig()
  const identityProofs = (dir: DirectoryConfig | undefined, oidc: OidcConfig | undefined) => identity.identityProofs(dir, oidc)
  const verifiedSsoAdminCount = (proofs: readonly IdentityProof[], excludingAdminId?: string) => identity.verifiedSsoAdminCount(proofs, excludingAdminId)
  const cancelPendingEscalationForWorkspace = onCancelPendingEscalation

  const authLoginIpHits = new Map<string, { count: number; resetAt: number }>()
  const authLoginRateLimitPerMin = (() => {
    const raw = Number.parseInt(process.env['DSMATRIX_AUTH_RATE_LIMIT_PER_MIN'] ?? '', 10)
    return Number.isSafeInteger(raw) && raw > 0 ? raw : 120
  })()
  function checkAuthLoginRateLimit(req: { socket?: { remoteAddress?: string }; headers?: Record<string, string | string[] | undefined> }): void {
    const ip = resolveClientIp(req, config.trustProxy)
    const now = Date.now()
    const windowMs = 60_000
    const entry = authLoginIpHits.get(ip)
    if (entry === undefined || entry.resetAt <= now) {
      if (authLoginIpHits.size > 10_000) {
        for (const [k, v] of authLoginIpHits) {
          if (v.resetAt <= now) authLoginIpHits.delete(k)
        }
        if (authLoginIpHits.size > 10_000) {
          const oldest = authLoginIpHits.keys().next().value
          if (oldest !== undefined) authLoginIpHits.delete(oldest)
        }
      }
      authLoginIpHits.set(ip, { count: 1, resetAt: now + windowMs })
      return
    }
    entry.count += 1
    if (entry.count > authLoginRateLimitPerMin) {
      throw new HttpError(429, 'rate_limited', 'Too many authentication attempts from this IP.')
    }
  }
  const authTokenIpHits = new Map<string, { count: number; resetAt: number }>()
  const authTokenRateLimitPerMin = (() => {
    const raw = Number.parseInt(process.env['DSMATRIX_AUTH_TOKEN_RATE_LIMIT_PER_MIN'] ?? '', 10)
    return Number.isSafeInteger(raw) && raw > 0 ? raw : 600
  })()
  function checkAuthTokenRateLimit(req: { socket?: { remoteAddress?: string }; headers?: Record<string, string | string[] | undefined> }): void {
    const ip = resolveClientIp(req, config.trustProxy)
    const now = Date.now()
    const windowMs = 60_000
    const entry = authTokenIpHits.get(ip)
    if (entry === undefined || entry.resetAt <= now) {
      if (authTokenIpHits.size > 10_000) {
        for (const [k, v] of authTokenIpHits) {
          if (v.resetAt <= now) authTokenIpHits.delete(k)
        }
        if (authTokenIpHits.size > 10_000) {
          const oldest = authTokenIpHits.keys().next().value
          if (oldest !== undefined) authTokenIpHits.delete(oldest)
        }
      }
      authTokenIpHits.set(ip, { count: 1, resetAt: now + windowMs })
      return
    }
    entry.count += 1
    if (entry.count > authTokenRateLimitPerMin) {
      throw new HttpError(429, 'rate_limited', 'Too many authentication token or login flow requests from this IP.')
    }
  }
  const AUTH_POST_PATHS = new Set(['/v1/auth/password', '/v1/auth/password/change', '/v1/auth/dev', '/v1/auth/device', '/v1/auth/device/decision', '/v1/auth/web-logout'])
  const deviceCodeIpHits = new Map<string, { count: number; resetAt: number }>()
  function checkDeviceCodeRateLimit(req: { socket?: { remoteAddress?: string }; headers?: Record<string, string | string[] | undefined> }): void {
    const ip = resolveClientIp(req, config.trustProxy)
    const now = Date.now()
    const windowMs = 60_000
    const entry = deviceCodeIpHits.get(ip)
    if (entry === undefined || entry.resetAt <= now) {
      if (deviceCodeIpHits.size > 10_000) {
        for (const [k, v] of deviceCodeIpHits) {
          if (v.resetAt <= now) deviceCodeIpHits.delete(k)
        }
        if (deviceCodeIpHits.size > 10_000) {
          const oldest = deviceCodeIpHits.keys().next().value
          if (oldest !== undefined) deviceCodeIpHits.delete(oldest)
        }
      }
      deviceCodeIpHits.set(ip, { count: 1, resetAt: now + windowMs })
      return
    }
    entry.count += 1
    if (entry.count > 30) {
      throw new HttpError(429, 'rate_limited', 'Too many device authorization requests from this IP.')
    }
  }
  const APPROVAL_DECISION_PATH_RE = /^\/v1\/approvals\/[^/]+\/decision$/u
  function isDeviceSignedRequest(headers: Record<string, string | string[] | undefined>): boolean {
    const authHeader = headers['authorization']
    return typeof authHeader === 'string' && authHeader.startsWith('Bearer ') && typeof headers[DEVICE_ID_HEADER] === 'string'
  }
  function isJsonContentType(headers: Record<string, string | string[] | undefined>): boolean {
    const raw = headers['content-type']
    const value = (Array.isArray(raw) ? raw[0] : raw) ?? ''
    const mediaType = value.split(';', 1)[0]?.trim().toLowerCase() ?? ''
    return mediaType === 'application/json'
  }
  function crossSiteWrite(req: { method?: string; headers: Record<string, string | string[] | undefined> }, pathname: string): boolean {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'GET' || method === 'HEAD') return false
    const isApprovalDecision = APPROVAL_DECISION_PATH_RE.test(pathname)
    if (!pathname.startsWith('/admin/api/') && !AUTH_POST_PATHS.has(pathname) && !isApprovalDecision) return false
    if (isApprovalDecision && isDeviceSignedRequest(req.headers)) return false
    const origin = req.headers['origin']
    const site = req.headers['sec-fetch-site']
    // Read each time: tests (and the demo) learn their port only after start.
    if (typeof origin === 'string' && origin !== new URL(config.publicUrl).origin) return true
    return typeof site === 'string' && site !== 'same-origin' && site !== 'none'
  }

  function assertFlowCookie(ctx: Context, flowId: string): void {
    const cookie = cookies(ctx.req)[AUTH_FLOW_COOKIE] ?? ''
    if (flowId === '' || cookie === '' || !safeEqual(cookie, sha256(flowId))) {
      throw new HttpError(403, 'cross_site_request', 'Sign-in session check failed.')
    }
  }

  /**
   * Cookie-authenticated file downloads: SameSite=Lax lets a cross-site top-level
   * navigation carry the cookie. Refuse Sec-Fetch-Site: cross-site. Missing header
   * stays allowed so scripts and checks still work; same-origin <a href> is same-origin.
   */
  function crossSiteDownload(req: { method?: string; headers: Record<string, string | string[] | undefined> }, pathname: string): boolean {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') return false
    const isKbDownload = /^\/admin\/api\/kb\/(?:documents\/[^/]+\/(?:download|preview)|submissions\/[^/]+\/(?:download|preview))$/.test(pathname)
    const isAdminClientDownload = /^\/admin\/api\/client-updates\/releases\/[^/]+\/assets\/[^/]+\/download$/.test(pathname)
    const isArtifactOrShot = /^\/v1\/artifacts\/[^/]+$/u.test(pathname)
      || /^\/admin\/api\/approvals\/[^/]+\/screenshot$/u.test(pathname)
    if (!isKbDownload && !isAdminClientDownload && !isArtifactOrShot && pathname !== '/admin/api/usage/export' && pathname !== '/admin/api/usage/mcp/export' && pathname !== '/admin/api/enrollment' && pathname !== '/admin/api/audit/export') return false
    const site = req.headers['sec-fetch-site']
    return typeof site === 'string' && site !== 'same-origin' && site !== 'none'
  }

  async function signedIn(ctx: Context): Promise<{ person: User; sessionId: string; deviceId: string | null; lastActiveAt: number | null }> {
    const found = await auth.authenticate(bearer(ctx.req))
    if (found.status === 'invalid') {
      if (found.code === 'device_revoked' || found.code === 'user_disabled') throw new HttpError(403, found.code)
      throw new HttpError(401, found.code)
    }
    if (found.person.status !== 'active') throw new HttpError(403, 'user_disabled')
    return { person: found.person, sessionId: found.sessionId, deviceId: found.deviceId, lastActiveAt: found.lastActiveAt }
  }

  /** Proofs already accepted, until they expire: each one is good for a single request. */
  const usedProofs = new Map<string, number>()
  const MAX_USED_PROOFS = 200_000
  const USED_PROOFS_PRUNE_MS = 10_000
  let lastProofPruneAt = 0
  function pruneUsedProofs(now: number, force = false): void {
    if (!force && now - lastProofPruneAt < USED_PROOFS_PRUNE_MS && usedProofs.size < MAX_USED_PROOFS) return
    lastProofPruneAt = now
    for (const [seen, until] of usedProofs) {
      if (until <= now) usedProofs.delete(seen)
    }
  }
  const usedProofsTimer = setInterval(() => pruneUsedProofs(Date.now(), true), USED_PROOFS_PRUNE_MS)
  usedProofsTimer.unref()
  let lastProofOverflowLogAt = 0

  const devicePublicKeys = new Map<string, { raw: string; key: KeyObject }>()
  const MAX_DEVICE_KEY_CACHE = 10_000
  const deviceLastSeen = new Map<string, { at: number; protocol: number }>()
  const MAX_DEVICE_LAST_SEEN = 50_000
  // `kick_oldest` device eviction orders by `last_seen_at`, so active devices share this 30s refresh granularity.
  const DEVICE_LAST_SEEN_THROTTLE_MS = 30_000

  function getDevicePublicKey(deviceId: string, rawKey: string): KeyObject {
    const cached = devicePublicKeys.get(deviceId)
    if (cached !== undefined && cached.raw === rawKey) return cached.key
    const key = createPublicKey({ key: Buffer.from(rawKey, 'base64'), format: 'der', type: 'spki' })
    if (devicePublicKeys.size >= MAX_DEVICE_KEY_CACHE && !devicePublicKeys.has(deviceId)) {
      const oldest = devicePublicKeys.keys().next().value
      if (oldest !== undefined) devicePublicKeys.delete(oldest)
    }
    devicePublicKeys.set(deviceId, { raw: rawKey, key })
    return key
  }

  /**
   * Bearer token plus a proof from the device key the server enrolled. The
   * proof signs the body too, so the body is read here and handed back parsed.
   */
  async function device(ctx: Context, options: { touchActivity?: boolean; maxBodyBytes?: number } = {}): Promise<{ person: User; deviceId: string; sessionId: string; body: unknown; protocol: number }> {
    const { person, sessionId, deviceId: sessionDeviceId, lastActiveAt } = await signedIn(ctx)
    const raw = ctx.method === 'GET' || ctx.method === 'HEAD' ? '' : await readText(ctx.req, options.maxBodyBytes ?? 1_000_000)
    const deviceId = String(ctx.req.headers[DEVICE_ID_HEADER] ?? '')
    const protocol = requestedProtocol(ctx.req.headers[PROTOCOL_HEADER])
    const row = await db.get<{ user_id: string; public_key: string; status: string }>(
      'SELECT user_id, public_key, status FROM devices WHERE tenant_id = $1 AND id = $2', [store.tenantId, deviceId])
    if (row === undefined || row.user_id !== person.id) throw new HttpError(401, 'unknown_device')
    if (row.status === 'evicted') throw new HttpError(401, 'device_evicted', 'This device was signed out because the account signed in on another device.')
    if (row.status !== 'active') throw new HttpError(403, 'device_revoked')
    if (sessionDeviceId !== null && sessionDeviceId !== deviceId) throw new HttpError(401, 'session_device_mismatch')
    const key = getDevicePublicKey(deviceId, row.public_key)
    const proof = String(ctx.req.headers[DEVICE_PROOF_HEADER] ?? '')
    const now = Date.now()
    const verified = verifyDeviceProof(key, proof, ctx.method, ctx.url.pathname, now, raw)
    if (!verified.ok) {
      if (verified.reason === 'clock_skew') {
        throw new HttpError(401, 'clock_skew', 'Device clock differs from server time by more than 5 minutes.', { serverTime: now })
      }
      throw new HttpError(401, 'invalid_device_proof')
    }
    const proofParts = proof.split('.')
    const canonicalProof = proofParts.length === 3
      ? (proofParts[0] ?? '') + '.' + (proofParts[1] ?? '') + '.' + Buffer.from(proofParts[2] ?? '', 'base64').toString('base64')
      : proof
    const proofHash = createHash('sha256').update(canonicalProof).digest('base64url')
    pruneUsedProofs(now)
    if ((usedProofs.get(proofHash) ?? 0) > now) throw new HttpError(401, 'replayed_device_proof')
    if (usedProofs.size >= MAX_USED_PROOFS) {
      pruneUsedProofs(now, true)
      if (usedProofs.size >= MAX_USED_PROOFS) {
        if (now - lastProofOverflowLogAt >= 30_000) {
          lastProofOverflowLogAt = now
          console.warn('[server] usedProofs capacity reached (' + String(MAX_USED_PROOFS) + '); rejecting new device requests to preserve replay protection')
        }
        throw new HttpError(429, 'too_many_requests', 'Server replay-protection buffer is full; retry shortly.')
      }
    }
    const proofTs = Number(proof.split('.')[0])
    const validUntil = (Number.isFinite(proofTs) ? proofTs : now) + DEVICE_PROOF_WINDOW_MS + 5_000
    const insertedProof = await db.run(
      'INSERT INTO used_device_proofs (tenant_id, proof_hash, expires_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, proof_hash) DO NOTHING',
      [store.tenantId, proofHash, validUntil],
    )
    usedProofs.set(proofHash, validUntil)
    if (insertedProof === 0) throw new HttpError(401, 'replayed_device_proof')
    const seen = deviceLastSeen.get(deviceId)
    if (seen === undefined || seen.protocol !== protocol || now - seen.at >= DEVICE_LAST_SEEN_THROTTLE_MS) {
      await db.run('UPDATE devices SET last_seen_at = $1, protocol = $2 WHERE tenant_id = $3 AND id = $4', [now, protocol, store.tenantId, deviceId])
      if (deviceLastSeen.size >= MAX_DEVICE_LAST_SEEN && !deviceLastSeen.has(deviceId)) {
        const oldest = deviceLastSeen.keys().next().value
        if (oldest !== undefined) deviceLastSeen.delete(oldest)
      }
      deviceLastSeen.set(deviceId, { at: now, protocol })
    }
    if (sessionDeviceId === null) await auth.ensureSessionDevice(sessionId, deviceId)
    if (options.touchActivity === true) await auth.touchSession(sessionId, lastActiveAt, now)
    let body: unknown = {}
    if (raw !== '') {
      try { body = parseJsonUnknown(raw) } catch { throw new HttpError(400, 'invalid_json') }
    }
    return { person, deviceId, sessionId, body, protocol }
  }

  /**
   * Same bearer + Ed25519 device proof verification as `device()`, but signs a caller-supplied
   * digest (e.g. `x-dsmatrix-content-sha256`) so binary upload streams can be piped without buffering.
   */
  async function deviceStream(
    ctx: Context,
    signedPayload: string,
    options: { touchActivity?: boolean } = {},
  ): Promise<{ person: User; deviceId: string; sessionId: string; protocol: number }> {
    const { person, sessionId, deviceId: sessionDeviceId, lastActiveAt } = await signedIn(ctx)
    const deviceId = String(ctx.req.headers[DEVICE_ID_HEADER] ?? '')
    const protocol = requestedProtocol(ctx.req.headers[PROTOCOL_HEADER])
    const row = await db.get<{ user_id: string; public_key: string; status: string }>(
      'SELECT user_id, public_key, status FROM devices WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, deviceId],
    )
    if (row === undefined || row.user_id !== person.id) throw new HttpError(401, 'unknown_device')
    if (row.status === 'evicted') throw new HttpError(401, 'device_evicted', 'This device was signed out because the account signed in on another device.')
    if (row.status !== 'active') throw new HttpError(403, 'device_revoked')
    if (sessionDeviceId !== null && sessionDeviceId !== deviceId) throw new HttpError(401, 'session_device_mismatch')
    const key = getDevicePublicKey(deviceId, row.public_key)
    const proof = String(ctx.req.headers[DEVICE_PROOF_HEADER] ?? '')
    const now = Date.now()
    const signedPath = ctx.url.pathname + ctx.url.search
    const verified = verifyDeviceProof(key, proof, ctx.method, signedPath, now, signedPayload)
    if (!verified.ok) {
      if (verified.reason === 'clock_skew') {
        throw new HttpError(401, 'clock_skew', 'Device clock differs from server time by more than 5 minutes.', { serverTime: now })
      }
      throw new HttpError(401, 'invalid_device_proof')
    }
    const proofParts = proof.split('.')
    const canonicalProof = proofParts.length === 3
      ? (proofParts[0] ?? '') + '.' + (proofParts[1] ?? '') + '.' + Buffer.from(proofParts[2] ?? '', 'base64').toString('base64')
      : proof
    const proofHash = createHash('sha256').update(canonicalProof).digest('base64url')
    pruneUsedProofs(now)
    if ((usedProofs.get(proofHash) ?? 0) > now) throw new HttpError(401, 'replayed_device_proof')
    if (usedProofs.size >= MAX_USED_PROOFS) {
      pruneUsedProofs(now, true)
      if (usedProofs.size >= MAX_USED_PROOFS) {
        if (now - lastProofOverflowLogAt >= 30_000) {
          lastProofOverflowLogAt = now
          console.warn('[server] usedProofs capacity reached (' + String(MAX_USED_PROOFS) + '); rejecting new device requests to preserve replay protection')
        }
        throw new HttpError(429, 'too_many_requests', 'Server replay-protection buffer is full; retry shortly.')
      }
    }
    const proofTs = Number(proof.split('.')[0])
    const validUntil = (Number.isFinite(proofTs) ? proofTs : now) + DEVICE_PROOF_WINDOW_MS + 5_000
    const insertedProof = await db.run(
      'INSERT INTO used_device_proofs (tenant_id, proof_hash, expires_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, proof_hash) DO NOTHING',
      [store.tenantId, proofHash, validUntil],
    )
    usedProofs.set(proofHash, validUntil)
    if (insertedProof === 0) throw new HttpError(401, 'replayed_device_proof')
    if (sessionDeviceId === null) await auth.ensureSessionDevice(sessionId, deviceId)
    if (options.touchActivity === true) await auth.touchSession(sessionId, lastActiveAt, now)
    return { person, deviceId, sessionId, protocol }
  }

  async function hasActiveAdmin(): Promise<boolean> {
    const row = await db.get<{ found: number }>(
      "SELECT 1 AS found FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active' LIMIT 1",
      [store.tenantId])
    return row !== undefined
  }

  async function activeAdminCount(): Promise<number> {
    const row = await db.get<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active'",
      [store.tenantId])
    return Number(row?.n ?? 0)
  }

  async function activeRoleCount(role: Role): Promise<number> {
    const row = await db.get<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role = $2 AND status = 'active'",
      [store.tenantId, role])
    return Number(row?.n ?? 0)
  }

  async function assertAdminChangeAllowed(actorId: string, target: User, nextRole: Role, nextStatus: 'active' | 'disabled'): Promise<void> {
    const tenant = await store.tenant({ fresh: true })
    const three = tenant.three_admin_mode !== 0
    if (three && nextRole === 'admin' && target.role !== 'admin') {
      throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
    }
    if (target.id === actorId) {
      if (nextStatus === 'disabled') throw new HttpError(409, 'cannot_disable_self', 'You cannot disable your own account.')
      if (isFullOrSplitAdminRole(target.role) && nextRole !== target.role) {
        throw new HttpError(409, 'cannot_demote_self', 'You cannot remove your own administrator role.')
      }
    }
    if (three && target.status === 'active' && (nextRole !== target.role || nextStatus !== 'active')) {
      if (target.role === 'sysadmin' && await activeRoleCount('sysadmin') <= 1) {
        throw new HttpError(409, 'last_sysadmin', 'At least one active system administrator must remain.')
      }
      if (target.role === 'secadmin' && await activeRoleCount('secadmin') <= 1) {
        throw new HttpError(409, 'last_secadmin', 'At least one active security administrator must remain.')
      }
      if (target.role === 'auditor' && await activeRoleCount('auditor') <= 1) {
        throw new HttpError(409, 'last_auditor', 'At least one active auditor must remain.')
      }
    }
    if (isFullOrSplitAdminRole(target.role) && target.status === 'active' && (!isFullOrSplitAdminRole(nextRole) || nextStatus !== 'active')) {
      if (await activeAdminCount() <= 1) throw new HttpError(409, 'last_admin', 'At least one active administrator must remain.')
      await assertFormalLoginRemains({
        directory: activeDirectoryConfig(),
        oidc: activeOidcConfig(),
        passwordLoginMode: passwordLoginModeOf(tenant),
        excludingPasswordAdminId: target.id,
        excludingVerifiedAdminId: target.id,
      })
    }
  }

  function computeCapabilities(me: Admin, tenant: TenantRecord, managedIds: readonly string[]): AdminCapabilities {
    const three = tenant.three_admin_mode !== 0
    const crossDept = tenant.kb_space_manager_cross_dept !== 0
    if (me.role === 'bootstrap') {
      return {
        consoleScope: 'full',
        threeAdminMode: three,
        canManageSystem: true,
        canManageSecurity: true,
        canManageKbGlobal: true,
        canCreateKbSpace: true,
        canViewAudit: true,
        managedSpaceIds: [...managedIds],
        kbCrossDeptAllowed: true,
      }
    }
    if (me.role === 'admin') {
      const allowed = !three
      return {
        consoleScope: 'full',
        threeAdminMode: three,
        canManageSystem: allowed,
        canManageSecurity: allowed,
        canManageKbGlobal: allowed,
        canCreateKbSpace: allowed,
        canViewAudit: allowed,
        managedSpaceIds: [...managedIds],
        kbCrossDeptAllowed: true,
      }
    }
    if (me.role === 'sysadmin') {
      return {
        consoleScope: 'full',
        threeAdminMode: three,
        canManageSystem: true,
        canManageSecurity: false,
        canManageKbGlobal: true,
        canCreateKbSpace: true,
        canViewAudit: !three,
        managedSpaceIds: [...managedIds],
        kbCrossDeptAllowed: true,
      }
    }
    if (me.role === 'secadmin') {
      return {
        consoleScope: 'full',
        threeAdminMode: three,
        canManageSystem: false,
        canManageSecurity: true,
        canManageKbGlobal: false,
        canCreateKbSpace: false,
        canViewAudit: !three,
        managedSpaceIds: [],
        kbCrossDeptAllowed: true,
      }
    }
    if (me.role === 'auditor') {
      return {
        consoleScope: 'full',
        threeAdminMode: three,
        canManageSystem: false,
        canManageSecurity: false,
        canManageKbGlobal: false,
        canCreateKbSpace: false,
        canViewAudit: true,
        managedSpaceIds: [...managedIds],
        kbCrossDeptAllowed: false,
      }
    }
    return {
      consoleScope: 'kb_manager',
      threeAdminMode: three,
      canManageSystem: false,
      canManageSecurity: false,
      canManageKbGlobal: false,
      canCreateKbSpace: me.person?.can_create_kb_space === true,
      canViewAudit: false,
      managedSpaceIds: [...managedIds],
      kbCrossDeptAllowed: crossDept,
    }
  }

  async function adminWithCaps(ctx: Context): Promise<{ me: Admin; caps: AdminCapabilities; tenant: TenantRecord }> {
    const { admin: current, errorCode } = await optionalAdmin(ctx, true)
    if (current === undefined) throw new HttpError(401, errorCode ?? 'unauthorized')
    const [tenant, managedSet] = await Promise.all([
      store.tenant({ fresh: true }),
      current.person !== undefined ? knowledgeStore.managedSpaceIds(current.person) : Promise.resolve(new Set<string>()),
    ])
    return { me: current, caps: computeCapabilities(current, tenant, [...managedSet]), tenant }
  }

  async function optionalAdmin(ctx: Context, touch = true): Promise<{ admin?: Admin; errorCode?: 'unauthorized' | 'session_idle_expired' }> {
    const cookie = cookies(ctx.req)[CONSOLE_COOKIE] ?? bearer(ctx.req) ?? ''
    if (cookie === '') return { errorCode: 'unauthorized' }
    if (cookie.startsWith('bootstrap:')) {
      const boot = await auth.authenticateBootstrap(cookie.slice(10), { touch })
      if (boot.status === 'invalid') return { errorCode: boot.code }
      return { admin: { id: 'bootstrap', name: 'Bootstrap administrator', role: 'bootstrap', hasPassword: false } }
    }
    const found = await auth.authenticateConsole(cookie, { touch })
    if (found.status === 'invalid') return { errorCode: found.code }
    return { admin: { id: found.person.id, name: found.person.name, role: found.person.role, sessionId: found.sessionId, hasPassword: found.person.has_password, person: found.person } }
  }

  async function requireConsoleSession(ctx: Context): Promise<{ me: Admin; caps: AdminCapabilities; tenant: TenantRecord }> {
    return adminWithCaps(ctx)
  }

  async function requireFullRead(ctx: Context): Promise<Admin> {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    return me
  }

  async function requireSystemWrite(ctx: Context): Promise<Admin> {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageSystem) throw new HttpError(403, 'system_role_required', 'System administrator permission is required.')
    return me
  }

  async function requireSecurityWrite(ctx: Context): Promise<Admin> {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageSecurity) throw new HttpError(403, 'security_role_required', 'Security administrator permission is required.')
    return me
  }

  async function requireAuditRead(ctx: Context): Promise<Admin> {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (!caps.canViewAudit) throw new HttpError(403, 'audit_role_required', 'Auditor permission is required to view audit logs in three-admin mode.')
    return me
  }

  async function admin(ctx: Context, write = true): Promise<Admin> {
    return write ? requireSystemWrite(ctx) : requireFullRead(ctx)
  }

  async function discardLoginFlow(flowId: string): Promise<void> {
    await db.run('DELETE FROM login_flows WHERE tenant_id = $1 AND id = $2', [store.tenantId, flowId]).catch(() => undefined)
  }

  async function authHealthSummary() {
    const proofs = identityProofs(activeDirectoryConfig(), activeOidcConfig())
    const [tenant, bootstrapOpen, activeAdminRow, passwordAdminRow, verifiedSsoAdmins] = await Promise.all([
      store.tenant(),
      auth.bootstrapOpen(),
      db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active'", [store.tenantId]),
      db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active' AND password_hash IS NOT NULL AND password_hash <> ''", [store.tenantId]),
      verifiedSsoAdminCount(proofs),
    ])
    const passwordLoginMode = passwordLoginModeOf(tenant)
    return {
      devLoginEnabled: config.devLogin,
      bootstrapOpen,
      passwordLoginMode,
      formalSsoCount: proofs.length,
      activeAdminCount: Number(activeAdminRow?.n ?? 0),
      passwordAdminCount: Number(passwordAdminRow?.n ?? 0),
      verifiedSsoAdminCount: verifiedSsoAdmins,
    }
  }

  async function passwordAdminCount(excludingAdminId?: string): Promise<number> {
    const row = excludingAdminId !== undefined
      ? await db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active' AND password_hash IS NOT NULL AND password_hash <> '' AND id <> $2",
          [store.tenantId, excludingAdminId],
        )
      : await db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active' AND password_hash IS NOT NULL AND password_hash <> ''",
          [store.tenantId],
        )
    return Number(row?.n ?? 0)
  }

  async function assertFormalLoginRemains(next: {
    directory?: DirectoryConfig
    oidc?: OidcConfig
    passwordLoginMode: PasswordLoginMode
    excludingPasswordAdminId?: string
    excludingVerifiedAdminId?: string
  }): Promise<void> {
    if (await auth.bootstrapOpen()) return
    const proofs = identityProofs(next.directory, next.oidc)
    const hasSso = proofs.length > 0
    const hasPassword = next.passwordLoginMode !== 'off'
    const passwordAdmins = hasPassword ? await passwordAdminCount(next.excludingPasswordAdminId) : 0
    if (!hasSso) {
      if (!hasPassword) {
        throw new HttpError(409, 'last_sign_in_method', 'Cannot disable the last remaining formal sign-in method.')
      }
      if (passwordAdmins === 0) {
        throw new HttpError(409, 'last_password_admin', 'Cannot remove the last active administrator who can still sign in with a password while no SSO provider is configured.')
      }
      return
    }
    // With no password fallback left, the organisation relies entirely on SSO.
    // A saved SSO configuration is not proof that anyone can sign in with it:
    // require an active administrator who completed that exact configuration's
    // sign-in flow at least once.
    if (!hasPassword || passwordAdmins === 0) {
      const verifiedAdmins = await verifiedSsoAdminCount(proofs, next.excludingVerifiedAdminId)
      if (verifiedAdmins === 0) {
        throw new HttpError(409, 'sign_in_method_unverified', 'Cannot remove the last verified formal sign-in path. Keep a password fallback or another active administrator who has signed in with the current SSO configuration.')
      }
    }
  }

  /**
   * Editing SSO is safe while a password fallback exists. Without one, do not
   * let a save invalidate the last configuration somebody is proven to sign in
   * with; re-enable the administrators-only password fallback before rotating it.
   */
  async function assertVerifiedSsoContinuity(next: {
    directory?: DirectoryConfig
    oidc?: OidcConfig
    passwordLoginMode: PasswordLoginMode
  }): Promise<void> {
    if (await auth.bootstrapOpen()) return
    const passwordAdmins = next.passwordLoginMode === 'off' ? 0 : await passwordAdminCount()
    if (next.passwordLoginMode !== 'off' && passwordAdmins > 0) return
    const currentVerified = await verifiedSsoAdminCount(identityProofs(activeDirectoryConfig(), activeOidcConfig()))
    if (currentVerified === 0) return
    const nextVerified = await verifiedSsoAdminCount(identityProofs(next.directory, next.oidc))
    if (nextVerified === 0) {
      throw new HttpError(409, 'sso_reverification_required', 'Cannot replace the last verified SSO configuration while password fallback is unavailable. Re-enable administrators-only password sign-in before changing it.')
    }
  }

  async function adminMe(me: Admin, suppliedCaps?: AdminCapabilities, suppliedTenant?: TenantRecord) {
    const [tenant, authHealth, managedSet] = await Promise.all([
      suppliedTenant !== undefined ? Promise.resolve(suppliedTenant) : store.tenant({ fresh: true }),
      authHealthSummary(),
      suppliedCaps !== undefined
        ? Promise.resolve(new Set(suppliedCaps.managedSpaceIds))
        : (me.person !== undefined ? knowledgeStore.managedSpaceIds(me.person) : Promise.resolve(new Set<string>())),
    ])
    const capabilities = suppliedCaps ?? computeCapabilities(me, tenant, [...managedSet])
    const branding = tenantBranding(tenant)
    const passwordLoginMode = passwordLoginModeOf(tenant)
    return {
      id: me.id,
      name: me.name,
      role: me.role,
      hasPassword: me.hasPassword === true,
      serverVersion: SERVER_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      capabilities,
      organization: {
        id: tenant.id,
        name: tenant.name,
        revision: tenant.config_revision,
        allowPersonal: tenant.allow_personal !== 0,
        maxDevicesPerUser: tenant.max_devices_per_user,
        deviceLimitPolicy: tenant.device_limit_policy,
        idleTimeoutEnabled: tenant.idle_timeout_enabled !== 0,
        idleTimeoutMinutes: tenant.idle_timeout_minutes,
        passwordLoginEnabled: passwordLoginMode === 'all',
        passwordLoginMode,
        threeAdminMode: tenant.three_admin_mode !== 0,
        kbSpaceManagerCrossDept: tenant.kb_space_manager_cross_dept !== 0,
        kbMaxSpacesPerCreator: tenant.kb_max_spaces_per_creator,
        ...branding !== undefined && { branding },
      },
      authHealth,
      gateway: config.gateway.kind,
      gatewayCredential: config.gateway.credential,
      publicUrl: config.publicUrl,
      features: {
        orchestrator: orchestratorClient !== undefined,
        virtualDesktop: config.orchestrator?.virtualDesktopImage !== undefined,
        browserPool: browserGateway.isConfigured(),
        imGateway: imGatewayClient !== undefined,
      },
      ...config.gateway.kind === 'direct' && {
        gatewayUrl: config.publicUrl + PROXY_PREFIX,
        mcpGatewayUrl: config.publicUrl + MCP_PROXY_PREFIX,
        ...config.gateway.upstreamUrl !== undefined && { upstream: new URL(config.gateway.upstreamUrl).host },
      },
      timeZone: config.timeZone,
      today: localDay(Date.now(), config.timeZone),
    }
  }

  async function offboard(userId: string): Promise<void> {
    await auth.revokeUserSessions(userId, 'user_disabled')
    webProxy.revokeUser(userId)
    void revisionNotifier.notify(`ws_rev_u:${userId}`)
    await browserGateway.closeByUser(userId).catch(() => undefined)
    const ws = await webWorkspaceStore.getWorkspaceByUser(userId)
    if (ws !== undefined) {
      await cancelPendingEscalationForWorkspace(ws.id, 'user_disabled')
      if (ws.status !== 'sleeping') {
        await webProxy.sleepWorkspace(ws).catch(() => undefined)
      }
      const offboardedAt = Date.now()
      await webWorkspaceStore.updateWorkspace(ws.id, {
        deviceId: null,
        pendingWorkspaceKind: null,
        stoppedAt: offboardedAt,
      }, offboardedAt).catch(() => undefined)
    }
    await composer.revokeGatewayKey(userId)
    await knowledgeStore.revokeUserTokens(userId)
    await market.revokeUserSkillTokens(userId)
    const revokedAccountIds = await imStore.revokeUserAccounts(userId)
    if (revokedAccountIds.length > 0) {
      void imGatewayClient?.wake()
      await store.audit({
        actorType: 'system',
        actorId: userId,
        action: 'im_account.revoked_on_offboard',
        target: userId,
        detail: { accountIds: revokedAccountIds.join(',') },
      }).catch(() => undefined)
    }
    await imStore.deleteSessionsForUser(userId)
    await imStore.deleteUserLinksForUser(userId)
    await imStore.invalidateBindCodesForUser(userId)
    await imStore.disableBindingsForUser(userId)
    await automationStore.pauseAndRevokeForOffboard(userId)
    await db.run('DELETE FROM kb_subscriptions WHERE tenant_id = $1 AND user_id = $2', [store.tenantId, userId])
    await db.run("UPDATE devices SET status = 'revoked' WHERE tenant_id = $1 AND user_id = $2 AND status = 'active'", [store.tenantId, userId])
    revisionNotifier.notify('user_disabled')
  }

  async function mcpIdsWithRequiredEmailHeader(mcpIds: readonly string[]): Promise<string[]> {
    if (mcpIds.length === 0) return []
    const allMcps = await market.mcps()
    const idSet = new Set(mcpIds)
    return allMcps
      .filter(m => idSet.has(m.id) && m.proxy && hasRequiredEmailIdentityHeader(m.identityHeaders))
      .map(m => m.id)
  }

  async function profileHasRequiredEmailMcp(spec: ProfileSpec | undefined): Promise<boolean> {
    if (spec === undefined) return false
    const ids = new Set<string>(spec.mcpLibrary ?? [])
    for (const entry of spec.mcp ?? []) ids.add(entry.name)
    return (await mcpIdsWithRequiredEmailHeader([...ids])).length > 0
  }

  async function assertProfileSpecCompatibleWithServiceAccounts(profileId: string, spec: ProfileSpec | undefined): Promise<void> {
    if (!(await profileHasRequiredEmailMcp(spec))) return
    const [serviceAccounts, bindings] = await Promise.all([store.listServiceAccounts(), store.bindings()])
    const profileBindings = bindings.filter(b => b.profile_id === profileId)
    for (const svc of serviceAccounts) {
      if (svc.status !== 'active') continue
      for (const b of profileBindings) {
        if (
          b.target_type === 'tenant'
          || (b.target_type === 'user' && b.target_id === svc.id)
          || (b.target_type === 'department' && await automationStore.isUserInDepartmentSubtree(svc.department_id, b.target_id))
        ) {
          throw new HttpError(400, 'service_account_email_header_incompatible', 'This profile applies to service account "' + svc.name + '" and cannot include a proxied MCP requiring user.email.')
        }
      }
    }
  }

  async function assertBindingsCompatibleWithServiceAccounts(
    profileIds: readonly string[],
    targets: ReadonlyArray<{ type: 'tenant' | 'department' | 'user'; id: string }>,
  ): Promise<void> {
    if (profileIds.length === 0 || targets.length === 0) return
    const specs = await Promise.all(profileIds.map(pid => currentProfileSpec(pid)))
    let anyNeedsEmail = false
    for (const spec of specs) {
      if (await profileHasRequiredEmailMcp(spec)) {
        anyNeedsEmail = true
        break
      }
    }
    if (!anyNeedsEmail) return
    const serviceAccounts = await store.listServiceAccounts()
    for (const target of targets) {
      for (const svc of serviceAccounts) {
        if (svc.status !== 'active') continue
        if (target.type === 'user' && target.id === svc.id) {
          throw new HttpError(400, 'service_account_email_header_incompatible', 'Cannot bind a profile with a proxied MCP requiring user.email to service account "' + svc.name + '".')
        }
        if (target.type === 'tenant') {
          throw new HttpError(400, 'service_account_email_header_incompatible', 'Tenant scope includes service account "' + svc.name + '", which lacks email for a proxied MCP in this profile.')
        }
        if (target.type === 'department' && await automationStore.isUserInDepartmentSubtree(svc.department_id, target.id)) {
          throw new HttpError(400, 'service_account_email_header_incompatible', 'Department scope includes service account "' + svc.name + '", which lacks email for a proxied MCP in this profile.')
        }
      }
    }
  }

  async function assertServiceAccountEmailHeadersCompatible(owner: Pick<User, 'id' | 'department_id' | 'account_kind'>, allowedMcpIds?: readonly string[]): Promise<void> {
    if (owner.account_kind !== 'service') return
    if (allowedMcpIds !== undefined) {
      const bad = await mcpIdsWithRequiredEmailHeader(allowedMcpIds)
      if (bad.length > 0) {
        throw new HttpError(400, 'service_account_email_header_incompatible', 'Service accounts do not have email; adjust identityHeaders for MCP(s): ' + bad.join(', '))
      }
      return
    }
    const profiles = await store.profilesFor(owner)
    for (const prof of profiles) {
      if (await profileHasRequiredEmailMcp(prof.spec)) {
        throw new HttpError(400, 'service_account_email_header_incompatible', 'Bound profile "' + prof.id + '" includes a proxied MCP requiring user.email, which service accounts do not have.')
      }
    }
  }

  async function currentProfileSpec(profileId: string): Promise<ProfileSpec | undefined> {
    const row = await db.get<{ spec: string }>(
      'SELECT v.spec FROM profiles p JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version WHERE p.tenant_id = $1 AND p.id = $2',
      [store.tenantId, profileId],
    )
    return row === undefined ? undefined : JSON.parse(row.spec) as ProfileSpec
  }

  function assertRunnerProofHeadersPresent(ctx: Context): void {
    const runnerId = ctx.req.headers[RUNNER_ID_HEADER]
    const proof = ctx.req.headers[RUNNER_PROOF_HEADER]
    if (typeof runnerId !== 'string' || runnerId.trim() === '' || typeof proof !== 'string' || proof.trim() === '') {
      ctx.req.resume()
      throw new HttpError(401, 'unauthorized', 'runner identity and proof headers required')
    }
  }

  async function authenticateRunnerRequest(ctx: Context, bodyText = '', options?: { allowDisabled?: boolean }) {
    const runnerId = ctx.req.headers[RUNNER_ID_HEADER]
    const proof = ctx.req.headers[RUNNER_PROOF_HEADER]
    const pathWithQuery = ctx.url.pathname + ctx.url.search
    return automationStore.authenticateRunnerProof(
      typeof runnerId === 'string' ? runnerId : undefined,
      typeof proof === 'string' ? proof : undefined,
      ctx.method,
      pathWithQuery,
      bodyText,
      Date.now(),
      options,
    )
  }

  function dispose(): void {
    clearInterval(usedProofsTimer)
  }

  return {
    checkAuthLoginRateLimit,
    checkAuthTokenRateLimit,
    checkDeviceCodeRateLimit,
    isJsonContentType,
    crossSiteWrite,
    assertFlowCookie,
    crossSiteDownload,
    signedIn,
    device,
    deviceStream,
    hasActiveAdmin,
    assertAdminChangeAllowed,
    computeCapabilities,
    adminWithCaps,
    optionalAdmin,
    requireConsoleSession,
    requireFullRead,
    requireSystemWrite,
    requireSecurityWrite,
    requireAuditRead,
    admin,
    discardLoginFlow,
    authHealthSummary,
    assertFormalLoginRemains,
    assertVerifiedSsoContinuity,
    adminMe,
    offboard,
    assertProfileSpecCompatibleWithServiceAccounts,
    assertBindingsCompatibleWithServiceAccounts,
    assertServiceAccountEmailHeadersCompatible,
    currentProfileSpec,
    assertRunnerProofHeadersPresent,
    authenticateRunnerRequest,
    dispose,
  }
}

export type AppAuthGuards = ReturnType<typeof createAppAuthGuards>
