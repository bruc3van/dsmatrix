/**
 * Sign-in for the desktop client and the console.
 *
 * The server is an OAuth 2.0 authorization server for one public client
 * (`dsmatrix`, PKCE required, loopback redirect only) and federates the
 * actual authentication to identity sources (ADR-0008): an OpenID Connect
 * provider, the organisation's Feishu, DingTalk or WeCom, or a development
 * login for evaluation. People are matched by the provider's subject first.
 * For a directory source that is the only match: its people come from its
 * directory. For OIDC a verified e-mail can find a member who is not already
 * linked at this provider, and unknown people are refused unless automatic
 * provisioning is on.
 *
 * Tokens are opaque random strings stored only as SHA-256 hashes. Refresh
 * tokens rotate on every use, and presenting one that was already rotated
 * away ends the session: one of the two holders is not the device. Codes and
 * refresh tokens are spent by a conditional write, so two requests racing with
 * the same one cannot both succeed.
 *
 * An e-mail address only identifies someone when the identity provider says
 * it verified it (or the deployment states that it does), so an account at the
 * provider cannot claim a member by setting their address.
 * @module @dsmatrix/server/auth
 */

import { DEVICE_CODE_GRANT_TYPE, OAUTH_CLIENT_ID, pkceChallenge, type DeviceCodeStartResponse } from '@dsmatrix/protocol'
import { randomBytes } from 'node:crypto'
import type { ServerConfig } from './config.ts'
import { newId, randomToken, safeEqual, sha256 } from './crypto.ts'
import { retryTransaction } from './db.ts'
import { HttpError } from './http.ts'
import { IdentityError, type SignedInIdentity, type SignInConnector } from './identity/types.ts'
import { hashPassword, validatePasswordStrength, verifyPassword } from './password.ts'
import { isFullOrSplitAdminRole, passwordLoginModeOf, type PasswordLoginMode, type Store, type User } from './store.ts'

const FLOW_TTL_MS = 10 * 60 * 1000
const CODE_TTL_MS = 2 * 60 * 1000
const DEVICE_CODE_TTL_MS = 10 * 60 * 1000
const DEVICE_CODE_INTERVAL_SECONDS = 5
const USER_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const BOOTSTRAP_TTL_MS = 8 * 60 * 60 * 1000
const IDLE_TOUCH_THROTTLE_MS = 30_000

export type FlowKind = 'client' | 'console' | 'device' | 'web_app'

export interface Flow {
  id: string
  kind: FlowKind
  client_redirect: string | null
  client_state: string | null
  code_challenge: string | null
  /** The identity source this sign-in went to, and what its callback must match. */
  idp: string | null
  idp_nonce: string | null
  idp_verifier: string | null
  pending_user_id: string | null
}

export type AuthFailureCode =
  | 'unauthorized'
  | 'user_disabled'
  | 'session_idle_expired'
  | 'device_evicted'
  | 'device_revoked'
  | 'session_expired'
  | 'password_reset'
  | 'password_changed'
  | 'email_changed'
  | 'refresh_reused'
  | 'session_revoked'

export type AuthResult =
  | { status: 'ok'; person: User; sessionId: string; deviceId: string | null; lastActiveAt: number | null }
  | { status: 'invalid'; code: AuthFailureCode }

export type ConsoleAuthResult =
  | { status: 'ok'; person: User; sessionId: string }
  | { status: 'invalid'; code: 'unauthorized' | 'session_idle_expired' }

export type PasswordLoginResult =
  | { kind: 'ok'; flow: Flow; person: User }
  | { kind: 'must_change_password'; flow: Flow; person: User }
  | { kind: 'retry'; flow: Flow; errorCode: 'invalid_credentials' | 'account_locked'; email: string; lockedMinutes?: number }
  | { kind: 'refused'; flow: Flow; errorCode: string }

export type PasswordChangeFlowResult =
  | { kind: 'ok'; flow: Flow; person: User }
  | { kind: 'retry'; flow: Flow; person: User; errorCode: 'password_mismatch' | 'password_too_weak' | 'password_unchanged' }

export function isLoopbackRedirect(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/callback' && url.username === '' && url.hash === ''
  } catch {
    return false
  }
}

export interface AuthHooks {
  /** A person completed an external provider flow using this exact provider configuration. */
  identityVerified?(provider: string, userId: string, configFingerprint: string): Promise<void>
  /** Determines whether a user (including delegated KB managers) may open the console. */
  canOpenConsole?(person: User): Promise<boolean>
  /** Called when a rotated refresh token is replayed so device keys and tokens can be revoked immediately. */
  onRefreshReused?(info: { userId: string; deviceId: string | null; sessionId: string }): Promise<void>
  /** Called immediately when a session or user is revoked/expired so active web tunnels and peers can disconnect. */
  onSessionRevoked?(info: { sessionId?: string; userId?: string; reason?: string }): void
}

export function createAuth(store: Store, config: ServerConfig, initialConnectors: readonly SignInConnector[], hooks: AuthHooks = {}) {
  const passwordAuthLocks = new Map<string, Promise<unknown>>()
  async function serializePasswordAuth<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prev = passwordAuthLocks.get(key) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(work)
    const settled = next.then(() => undefined, () => undefined)
    passwordAuthLocks.set(key, settled)
    try {
      return await next
    } finally {
      if (passwordAuthLocks.get(key) === settled) passwordAuthLocks.delete(key)
    }
  }
  let connectors: readonly SignInConnector[] = [...initialConnectors]
  let byId = new Map(connectors.map(connector => [connector.id, connector]))

  async function allowedInConsole(person: User): Promise<boolean> {
    if (hooks.canOpenConsole !== undefined) return hooks.canOpenConsole(person)
    return person.role !== 'member'
  }

  function setConnectors(next: readonly SignInConnector[]): void {
    for (const prev of connectors) prev.clearCache?.()
    connectors = [...next]
    byId = new Map(connectors.map(connector => [connector.id, connector]))
  }

  /** Where an identity source sends people back; register it with the provider. */
  function callbackUrl(idp: string): string {
    return config.publicUrl + '/v1/auth/' + idp + '/callback'
  }

  function signInMethods(
    passwordLoginMode: PasswordLoginMode = 'off',
    audience: 'client' | 'console' = 'client',
  ): Array<{ id: string; label: string; labels: { zh: string; en: string }; scope?: 'admins_only' | 'all' }> {
    const includePassword = audience === 'console'
      ? passwordLoginMode === 'all' || passwordLoginMode === 'admins_only'
      : passwordLoginMode === 'all'
    return [
      ...connectors.map(connector => ({ id: connector.id, label: connector.label.en, labels: connector.label })),
      ...includePassword ? [{
        id: 'password',
        label: 'Email & password',
        labels: { zh: '账号密码', en: 'Email & password' },
        ...audience === 'console' && (passwordLoginMode === 'admins_only' || passwordLoginMode === 'all') && { scope: passwordLoginMode },
      }] : [],
      ...config.devLogin ? [{ id: 'dev', label: 'Development login', labels: { zh: '开发登录', en: 'Development login' } }] : [],
    ]
  }

  async function readIdlePolicy(): Promise<{ enabled: boolean; timeoutMs: number }> {
    const tenant = await store.tenant()
    return {
      enabled: tenant.idle_timeout_enabled !== 0,
      timeoutMs: tenant.idle_timeout_minutes * 60_000,
    }
  }

  function isSessionIdleExpired(lastActiveAt: number | null, createdAt: number, now: number, policy: { enabled: boolean; timeoutMs: number }): boolean {
    if (!policy.enabled) return false
    const baseline = lastActiveAt === null || lastActiveAt === undefined ? Number(createdAt) : Number(lastActiveAt)
    return now - baseline > policy.timeoutMs
  }

  async function expireIdleSession(sessionId: string, userId: string, kind: string): Promise<void> {
    const changed = await store.db.run(
      "UPDATE sessions SET revoked = 1, revoked_reason = 'idle_timeout' WHERE tenant_id = $1 AND id = $2 AND revoked = 0",
      [store.tenantId, sessionId],
    )
    await store.db.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND session_id = $2', [store.tenantId, sessionId])
    if (changed === 1) {
      hooks.onSessionRevoked?.({ sessionId, userId, reason: 'idle_timeout' })
      await store.audit({ actorType: 'system', actorId: userId, action: 'session.idle_expired', target: sessionId, detail: { kind } })
    }
  }

  async function touchSession(sessionId: string, lastActiveAt: number | null, now = Date.now()): Promise<void> {
    if (lastActiveAt !== null && lastActiveAt !== undefined && now - Number(lastActiveAt) < IDLE_TOUCH_THROTTLE_MS) return
    await store.db.run('UPDATE sessions SET last_active_at = $1 WHERE tenant_id = $2 AND id = $3 AND revoked = 0', [now, store.tenantId, sessionId])
  }

  async function touchDeviceSession(deviceId: string, userId?: string, now = Date.now()): Promise<'ok' | 'idle_expired' | 'no_session'> {
    const policy = await readIdlePolicy()
    if (!policy.enabled) return 'ok'
    const row = await store.db.get<{ id: string; user_id: string; created_at: number; last_active_at: number | null; expires_at: number }>(
      "SELECT id, user_id, created_at, last_active_at, expires_at FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND kind = 'client' AND revoked = 0 ORDER BY created_at DESC LIMIT 1",
      [store.tenantId, deviceId],
    )
    if (row !== undefined) {
      if (Number(row.expires_at) < now) return 'no_session'
      if (isSessionIdleExpired(row.last_active_at, row.created_at, now, policy)) {
        await expireIdleSession(row.id, row.user_id, 'client')
        return 'idle_expired'
      }
      await touchSession(row.id, row.last_active_at, now)
      return 'ok'
    }
    if (userId === undefined) return 'no_session'
    const legacy = await store.db.all<{ id: string; user_id: string; created_at: number; last_active_at: number | null; expires_at: number }>(
      "SELECT id, user_id, created_at, last_active_at, expires_at FROM sessions WHERE tenant_id = $1 AND user_id = $2 AND kind = 'client' AND revoked = 0 AND device_id IS NULL AND expires_at >= $3 ORDER BY created_at DESC LIMIT 2",
      [store.tenantId, userId, now],
    )
    const candidate = legacy[0]
    if (candidate === undefined) return 'no_session'
    if (isSessionIdleExpired(candidate.last_active_at, candidate.created_at, now, policy)) {
      await expireIdleSession(candidate.id, candidate.user_id, 'client')
      return 'idle_expired'
    }
    await touchSession(candidate.id, candidate.last_active_at, now)
    if (legacy.length === 1) await ensureSessionDevice(candidate.id, deviceId)
    return 'ok'
  }

  async function checkClientSessionIdle(sessionId: string, now = Date.now()): Promise<boolean> {
    const row = await store.db.get<{ user_id: string; created_at: number; last_active_at: number | null; expires_at: number; revoked: number }>(
      'SELECT user_id, created_at, last_active_at, expires_at, revoked FROM sessions WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, sessionId],
    )
    if (row === undefined || Number(row.revoked) !== 0 || Number(row.expires_at) < now) return true
    const policy = await readIdlePolicy()
    if (isSessionIdleExpired(row.last_active_at, row.created_at, now, policy)) {
      await expireIdleSession(sessionId, row.user_id, 'client')
      return true
    }
    return false
  }

  /** Verify active client session unconditionally; apply idle expiry and touch only when idle policy is enabled. */
  async function verifyAndTouchDeviceSession(deviceId: string, userId: string, now = Date.now()): Promise<'ok' | 'idle_expired' | 'no_session'> {
    const row = await store.db.get<{ id: string; user_id: string; created_at: number; last_active_at: number | null; expires_at: number; revoked: number; revoked_reason: string | null }>(
      "SELECT id, user_id, created_at, last_active_at, expires_at, revoked, revoked_reason FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND user_id = $3 AND kind = 'client' ORDER BY created_at DESC LIMIT 1",
      [store.tenantId, deviceId, userId],
    )
    const policy = await readIdlePolicy()
    if (row !== undefined) {
      if (Number(row.revoked) !== 0) return row.revoked_reason === 'idle_timeout' ? 'idle_expired' : 'no_session'
      if (Number(row.expires_at) < now) return 'no_session'
      if (policy.enabled && isSessionIdleExpired(row.last_active_at, row.created_at, now, policy)) {
        await expireIdleSession(row.id, row.user_id, 'client')
        return 'idle_expired'
      }
      if (policy.enabled) await touchSession(row.id, row.last_active_at, now)
      return 'ok'
    }
    const legacy = await store.db.all<{ id: string; user_id: string; created_at: number; last_active_at: number | null; expires_at: number }>(
      "SELECT id, user_id, created_at, last_active_at, expires_at FROM sessions WHERE tenant_id = $1 AND user_id = $2 AND kind = 'client' AND revoked = 0 AND device_id IS NULL AND expires_at >= $3 ORDER BY created_at DESC LIMIT 2",
      [store.tenantId, userId, now],
    )
    const candidate = legacy[0]
    if (candidate === undefined) return 'no_session'
    if (policy.enabled && isSessionIdleExpired(candidate.last_active_at, candidate.created_at, now, policy)) {
      await expireIdleSession(candidate.id, candidate.user_id, 'client')
      return 'idle_expired'
    }
    if (policy.enabled) await touchSession(candidate.id, candidate.last_active_at, now)
    if (legacy.length === 1) await ensureSessionDevice(candidate.id, deviceId)
    return 'ok'
  }

  /** Read-only check used by background sync endpoints; never refreshes last_active_at. */
  async function isDeviceSessionActive(deviceId: string, userId: string, now = Date.now()): Promise<boolean> {
    const row = await store.db.get<{ created_at: number; last_active_at: number | null; expires_at: number; revoked: number }>(
      "SELECT created_at, last_active_at, expires_at, revoked FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND user_id = $3 AND kind = 'client' ORDER BY created_at DESC LIMIT 1",
      [store.tenantId, deviceId, userId],
    )
    if (row !== undefined) {
      if (Number(row.revoked) !== 0 || Number(row.expires_at) < now) return false
      const policy = await readIdlePolicy()
      return !isSessionIdleExpired(row.last_active_at, row.created_at, now, policy)
    }
    const session = await store.db.get<{ created_at: number; last_active_at: number | null; expires_at: number }>(
      "SELECT created_at, last_active_at, expires_at FROM sessions WHERE tenant_id = $1 AND user_id = $2 AND kind = 'client' AND revoked = 0 AND device_id IS NULL ORDER BY created_at DESC LIMIT 1",
      [store.tenantId, userId],
    )
    if (session === undefined || Number(session.expires_at) < now) return false
    const policy = await readIdlePolicy()
    return !isSessionIdleExpired(session.last_active_at, session.created_at, now, policy)
  }

  async function startFlow(kind: FlowKind, client?: { redirect: string; state: string; challenge: string }): Promise<Flow> {
    const flow: Flow = {
      id: randomToken(24), kind,
      client_redirect: client?.redirect ?? null, client_state: client?.state ?? null, code_challenge: client?.challenge ?? null,
      idp: null, idp_nonce: null, idp_verifier: null, pending_user_id: null,
    }
    await store.db.run('DELETE FROM login_flows WHERE tenant_id = $1 AND expires_at < $2', [store.tenantId, Date.now()])
    await store.db.run('INSERT INTO login_flows (id, tenant_id, kind, client_redirect, client_state, code_challenge, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [flow.id, store.tenantId, kind, flow.client_redirect, flow.client_state, flow.code_challenge, Date.now() + FLOW_TTL_MS])
    return flow
  }

  async function flow(id: string): Promise<Flow> {
    const row = await store.db.get<Flow & { expires_at: number }>(
      'SELECT id, kind, client_redirect, client_state, code_challenge, idp, idp_nonce, idp_verifier, pending_user_id, expires_at FROM login_flows WHERE tenant_id = $1 AND id = $2', [store.tenantId, id])
    if (row === undefined || Number(row.expires_at) < Date.now()) throw new HttpError(400, 'login_expired', 'This sign-in link expired. Start again from DSMatrix.')
    return row
  }

  function connector(idp: string): SignInConnector {
    const found = byId.get(idp)
    if (found === undefined) throw new HttpError(404, 'idp_disabled', 'This sign-in method is not set up on this server.')
    return found
  }

  /** The provider leg: send the person to the identity source, remembering PKCE and nonce for the callback. */
  async function redirectTo(idp: string, current: Flow): Promise<string> {
    const source = connector(idp)
    const verifier = randomToken(32)
    const nonce = randomToken(16)
    await store.db.run('UPDATE login_flows SET idp = $1, idp_nonce = $2, idp_verifier = $3, pending_user_id = NULL WHERE tenant_id = $4 AND id = $5', [idp, nonce, verifier, store.tenantId, current.id])
    return source.authorizeUrl({ state: current.id, nonce, challenge: pkceChallenge(verifier), redirectUri: callbackUrl(idp) })
  }

  /** The provider came back: let its connector establish who it is, then find the member. */
  async function callback(idp: string, params: URLSearchParams): Promise<{ flow: Flow; person: User } | { flow: Flow; errorCode: string }> {
    const source = connector(idp)
    const current = await flow(params.get('state') ?? '')
    if (current.idp !== idp || current.idp_verifier === null || current.idp_nonce === null) throw new HttpError(400, 'login_state')
    let identity: SignedInIdentity
    try {
      identity = await source.complete(params, { nonce: current.idp_nonce, verifier: current.idp_verifier, redirectUri: callbackUrl(idp) })
      return { flow: current, person: await resolvePerson(identity, source.configFingerprint) }
    } catch (error) {
      if (error instanceof IdentityError) {
        if (error.code === 'wrong_organization') await store.audit({ actorType: 'system', action: 'login.refused', detail: { provider: idp, reason: 'wrong_organization' } })
        if (current.kind === 'client' && current.client_redirect !== null) return { flow: current, errorCode: error.code }
        throw new HttpError(error.status, error.code, error.message)
      }
      if (error instanceof HttpError && current.kind === 'client' && current.client_redirect !== null && error.status === 403) {
        return { flow: current, errorCode: error.code }
      }
      throw error
    }
  }

  async function resolvePerson(identity: SignedInIdentity, configFingerprint?: string): Promise<User> {
    const { provider, subject, name } = identity
    let person = await store.userByIdentity(provider, subject)
    if (person !== undefined && person.account_kind !== 'human') {
      await store.audit({ actorType: 'system', action: 'login.refused', target: person.id, detail: { provider, reason: 'service_account_forbidden' } })
      throw new HttpError(403, 'service_account_operation_forbidden', 'Service accounts cannot sign in interactively.')
    }
    if (person === undefined && identity.directoryBound) {
      // People of a directory source come only from its directory.
      await store.audit({ actorType: 'system', action: 'login.refused', detail: { provider, reason: 'not_in_directory' } })
      throw new HttpError(403, 'not_in_directory', 'Your account is not in the organisation directory this server syncs. Ask your IT administrator.')
    }
    const hasUnverifiedEmail = identity.email !== undefined && !identity.emailVerified
    const email = identity.email !== undefined && identity.emailVerified ? identity.email : undefined
    let alreadyLinked = person !== undefined
    if (person === undefined) {
      let candidate: User | undefined
      let claimDetail: Record<string, string> = { reason: 'email_already_linked' }
      if (email !== undefined) {
        const byEmail = await store.userByEmail(email)
        if (byEmail !== undefined) {
          candidate = byEmail
          claimDetail = { reason: 'email_already_linked' }
        }
      }
      if (candidate === undefined && identity.matchAttribute !== undefined) {
        const matchValue = identity.attributes?.[identity.matchAttribute]
        if (matchValue !== undefined && matchValue !== '') {
          const matched = await store.userByAttribute(identity.matchAttribute, matchValue)
          if (matched.ambiguous) {
            await store.audit({ actorType: 'system', action: 'login.refused', detail: { provider, reason: 'ambiguous_attribute', attribute: identity.matchAttribute } })
            throw new HttpError(403, 'ambiguous_identity', 'Multiple organisation members match this sign-in attribute. Ask your IT administrator.')
          }
          if (matched.match !== undefined) {
            candidate = matched.match
            claimDetail = { reason: 'attribute_already_linked', attribute: identity.matchAttribute }
          }
        }
      }
      if (candidate !== undefined) {
        const candidateAllowedInConsole = await allowedInConsole(candidate)
        const outcome = await retryTransaction(store.db, async (tx) => {
          const existingSub = await tx.get<{ user_id: string }>(
            'SELECT user_id FROM external_identities WHERE tenant_id = $1 AND provider = $2 AND subject = $3',
            [store.tenantId, provider, subject],
          )
          if (existingSub !== undefined) {
            return { kind: 'linked' as const, userId: existingSub.user_id }
          }
          const sameProvider = await tx.get(
            'SELECT 1 AS ok FROM external_identities WHERE tenant_id = $1 AND user_id = $2 AND provider = $3 LIMIT 1',
            [store.tenantId, candidate.id, provider],
          )
          if (sameProvider !== undefined) {
            return { kind: 'conflict' as const, reason: 'same_provider' as const }
          }
          const freshUser = await tx.get<{ status: string; role: string; can_create_kb_space: number }>(
            'SELECT status, role, can_create_kb_space FROM users WHERE tenant_id = $1 AND id = $2',
            [store.tenantId, candidate.id],
          )
          if (freshUser === undefined || freshUser.status !== 'active') {
            return { kind: 'disabled' as const }
          }
          const isPrivileged = freshUser.role !== 'member'
            || Number(freshUser.can_create_kb_space ?? 0) !== 0
            || candidateAllowedInConsole
          if (isPrivileged) {
            const anyId = await tx.get(
              'SELECT 1 AS ok FROM external_identities WHERE tenant_id = $1 AND user_id = $2 LIMIT 1',
              [store.tenantId, candidate.id],
            )
            if (anyId !== undefined) {
              return { kind: 'conflict' as const, reason: 'privileged_cross_provider' as const }
            }
          }
          await tx.run(
            'INSERT INTO external_identities (tenant_id, provider, subject, user_id, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tenant_id, provider, subject) DO NOTHING',
            [store.tenantId, provider, subject, candidate.id, Date.now()],
          )
          const verified = await tx.get<{ user_id: string }>(
            'SELECT user_id FROM external_identities WHERE tenant_id = $1 AND provider = $2 AND subject = $3',
            [store.tenantId, provider, subject],
          )
          return { kind: 'linked' as const, userId: verified?.user_id ?? candidate.id }
        })
        if (outcome.kind === 'conflict') {
          if (outcome.reason === 'privileged_cross_provider') {
            await store.audit({ actorType: 'system', action: 'login.refused', target: candidate.id, detail: { provider, reason: 'privileged_cross_provider_claim' } })
            throw new HttpError(403, 'identity_conflict', 'This privileged member is already linked to another identity provider. Ask your security administrator.')
          }
          await store.audit({ actorType: 'system', action: 'login.refused', detail: { provider, ...claimDetail } })
          throw new HttpError(403, 'identity_conflict', 'This member is already linked to another sign-in account. Ask your IT administrator.')
        }
        if (outcome.kind === 'disabled') {
          throw new HttpError(403, 'user_disabled', 'Your DSMatrix access is disabled.')
        }
        const resolvedUser = await store.user(outcome.userId)
        if (resolvedUser === undefined) {
          await store.audit({ actorType: 'system', action: 'login.refused', detail: { provider, reason: 'user_not_found' } })
          throw new HttpError(403, 'not_a_member', 'Your account is not set up for DSMatrix yet. Ask your IT administrator to add you.')
        }
        person = resolvedUser
        alreadyLinked = true
      }
    }
    if (person === undefined && config.autoProvision) {
      person = await store.createUser({ name, email: email ?? null, ...identity.attributes !== undefined && { attributes: identity.attributes } })
      await store.audit({ actorType: 'system', action: 'user.provisioned', target: person.id, detail: { provider } })
    }
    if (person === undefined) {
      if (hasUnverifiedEmail) {
        await store.audit({ actorType: 'system', action: 'login.email_unverified', detail: { provider, email: identity.email } })
        await store.audit({ actorType: 'system', action: 'login.refused', detail: { provider, reason: 'email_unverified', email: identity.email } })
        throw new HttpError(403, 'email_unverified', 'Your identity provider did not return a verified email address. Verify your email or ask your IT administrator.')
      }
      await store.audit({ actorType: 'system', action: 'login.refused', detail: { provider, reason: 'unknown', email: email ?? '' } })
      throw new HttpError(403, 'not_a_member', 'Your account is not set up for DSMatrix yet. Ask your IT administrator to add you.')
    }
    if (person.status !== 'active') throw new HttpError(403, 'user_disabled', 'Your DSMatrix access is disabled.')
    if (!alreadyLinked) await store.linkIdentity(person.id, provider, subject)
    if (identity.attributes !== undefined || (identity.managedAttributeKeys?.length ?? 0) > 0) {
      const changedKeys = await store.syncUserAttributes(person.id, identity.attributes ?? {}, identity.managedAttributeKeys)
      if (changedKeys.length > 0) {
        await store.audit({ actorType: 'system', action: 'user.attributes_synced', target: person.id, detail: { provider, keys: changedKeys } })
        person = (await store.user(person.id)) ?? person
      }
    }
    if (configFingerprint !== undefined) await hooks.identityVerified?.(provider, person.id, configFingerprint)
    return person
  }

  /** Development login: an e-mail form. Never enable it on a reachable deployment. */
  async function devLogin(flowId: string, email: string): Promise<{ flow: Flow; person: User } | { flow: Flow; errorCode: string }> {
    if (!config.devLogin) throw new HttpError(404, 'not_found')
    const current = await flow(flowId)
    const normalised = email.toLowerCase()
    try {
      return { flow: current, person: await resolvePerson({ provider: 'dev', subject: normalised, name: normalised.split('@')[0] ?? normalised, email: normalised, emailVerified: true, directoryBound: false }) }
    } catch (error) {
      if (error instanceof HttpError && current.kind === 'client' && current.client_redirect !== null && error.status === 403) {
        return { flow: current, errorCode: error.code }
      }
      throw error
    }
  }

  async function passwordLogin(flowId: string, rawEmail: string, password: string, signal?: AbortSignal): Promise<PasswordLoginResult> {
    const tenant = await store.tenant()
    const mode = passwordLoginModeOf(tenant)
    if (mode === 'off') throw new HttpError(403, 'password_login_disabled', 'Password sign-in is disabled for this organisation.')
    const current = await flow(flowId)
    if (current.kind !== 'console' && mode !== 'all') throw new HttpError(403, 'password_login_disabled', 'Password sign-in is disabled for this organisation.')
    await store.db.run(
      'UPDATE login_flows SET idp = NULL, idp_nonce = NULL, idp_verifier = NULL, pending_user_id = NULL WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, current.id],
    )
    const email = rawEmail.trim().toLowerCase()
    if (email === '' || password === '') {
      return { kind: 'retry', flow: current, errorCode: 'invalid_credentials', email }
    }
    const preLookup = await store.userAuthRecordByEmail(email)
    const lockKey = preLookup !== undefined ? store.tenantId + ':user:' + preLookup.user.id : store.tenantId + ':email:' + email
    return serializePasswordAuth(lockKey, async () => {
      const now = Date.now()
      const record = await store.userAuthRecordByEmail(email)
      if (record !== undefined && record.locked_until !== null && record.locked_until > now) {
        const lockedMinutes = Math.max(1, Math.ceil((record.locked_until - now) / 60_000))
        await store.audit({ actorType: 'system', action: 'login.refused', target: record.user.id, detail: { provider: 'password', reason: 'account_locked' } })
        return { kind: 'retry', flow: current, errorCode: 'account_locked', email, lockedMinutes }
      }
      const matched = await verifyPassword(password, record?.password_hash ?? null, signal)
      if (!matched || record === undefined) {
        if (record !== undefined && record.password_hash !== null) {
          const failure = await store.recordPasswordFailure(record.user.id, now)
          if (failure.lockedUntil !== null) {
            const lockedMinutes = Math.max(1, Math.ceil((failure.lockedUntil - now) / 60_000))
            if (failure.newlyLocked) {
              await store.audit({ actorType: 'system', action: 'login.locked', target: record.user.id, detail: { provider: 'password', attempts: failure.attempts } })
            } else {
              await store.audit({ actorType: 'system', action: 'login.refused', target: record.user.id, detail: { provider: 'password', reason: 'account_locked' } })
            }
            return { kind: 'retry', flow: current, errorCode: 'account_locked', email, lockedMinutes }
          }
        }
        await store.audit({ actorType: 'system', action: 'login.refused', ...record !== undefined && { target: record.user.id }, detail: { provider: 'password', reason: 'invalid_credentials', email } })
        return { kind: 'retry', flow: current, errorCode: 'invalid_credentials', email }
      }
      const cleared = await store.clearPasswordFailuresIfUnlocked(record.user.id, Date.now())
      if (!cleared.ok && cleared.lockedUntil !== null) {
        const lockedMinutes = Math.max(1, Math.ceil((cleared.lockedUntil - Date.now()) / 60_000))
        await store.audit({ actorType: 'system', action: 'login.refused', target: record.user.id, detail: { provider: 'password', reason: 'account_locked' } })
        return { kind: 'retry', flow: current, errorCode: 'account_locked', email, lockedMinutes }
      }
      if (record.user.account_kind !== 'human') {
        await store.audit({ actorType: 'system', action: 'login.refused', target: record.user.id, detail: { provider: 'password', reason: 'service_account_forbidden' } })
        throw new HttpError(403, 'service_account_operation_forbidden', 'Service accounts cannot sign in interactively.')
      }
      if (record.user.status !== 'active') {
        await store.audit({ actorType: 'system', action: 'login.refused', target: record.user.id, detail: { provider: 'password', reason: 'user_disabled' } })
        if (current.kind === 'client' && current.client_redirect !== null) return { kind: 'refused', flow: current, errorCode: 'user_disabled' }
        throw new HttpError(403, 'user_disabled', 'Your DSMatrix access is disabled.')
      }
      if (current.kind === 'console' && !(await allowedInConsole(record.user))) {
        throw new HttpError(403, 'not_an_administrator', 'Only administrators, auditors, and delegated knowledge base managers can open the console.')
      }
      if (mode === 'admins_only' && !isFullOrSplitAdminRole(record.user.role)) {
        await store.audit({ actorType: 'system', action: 'login.refused', target: record.user.id, detail: { provider: 'password', reason: 'password_login_admins_only' } })
        throw new HttpError(403, 'password_login_disabled', 'Password sign-in is restricted to administrators.')
      }
      if (record.must_change_password !== 0) {
        await store.db.run('UPDATE login_flows SET pending_user_id = $1, expires_at = $2 WHERE tenant_id = $3 AND id = $4', [record.user.id, now + FLOW_TTL_MS, store.tenantId, current.id])
        return { kind: 'must_change_password', flow: { ...current, pending_user_id: record.user.id }, person: record.user }
      }
      return { kind: 'ok', flow: current, person: record.user }
    })
  }

  async function completePasswordChange(flowId: string, newPassword: string, confirmPassword: string, expectedKind?: FlowKind): Promise<PasswordChangeFlowResult> {
    const tenant = await store.tenant()
    const mode = passwordLoginModeOf(tenant)
    if (mode === 'off') throw new HttpError(403, 'password_login_disabled', 'Password sign-in is disabled for this organisation.')
    const current = await flow(flowId)
    if (expectedKind !== undefined && current.kind !== expectedKind) throw new HttpError(400, 'login_state')
    if (current.kind !== 'console' && mode !== 'all') throw new HttpError(403, 'password_login_disabled', 'Password sign-in is disabled for this organisation.')
    if (current.pending_user_id === null) throw new HttpError(400, 'login_state')
    const record = await store.userAuthRecord(current.pending_user_id)
    if (record === undefined) throw new HttpError(400, 'login_state')
    if (record.user.account_kind !== 'human') throw new HttpError(403, 'service_account_operation_forbidden', 'Service accounts cannot sign in interactively.')
    if (record.password_hash === null || record.must_change_password === 0) throw new HttpError(400, 'login_state')
    if (record.user.status !== 'active') throw new HttpError(403, 'user_disabled', 'Your DSMatrix access is disabled.')
    if (current.kind === 'console' && !(await allowedInConsole(record.user))) {
      throw new HttpError(403, 'not_an_administrator', 'Only administrators, auditors, and delegated knowledge base managers can open the console.')
    }
    if (mode === 'admins_only' && !isFullOrSplitAdminRole(record.user.role)) {
      await store.audit({ actorType: 'system', action: 'login.refused', target: record.user.id, detail: { provider: 'password', reason: 'password_login_admins_only' } })
      throw new HttpError(403, 'password_login_disabled', 'Password sign-in is restricted to administrators.')
    }
    if (newPassword !== confirmPassword) {
      return { kind: 'retry', flow: current, person: record.user, errorCode: 'password_mismatch' }
    }
    const strength = validatePasswordStrength(newPassword)
    if (!strength.ok) {
      return { kind: 'retry', flow: current, person: record.user, errorCode: 'password_too_weak' }
    }
    if (await verifyPassword(strength.value, record.password_hash)) {
      return { kind: 'retry', flow: current, person: record.user, errorCode: 'password_unchanged' }
    }
    const nextHash = await hashPassword(strength.value)
    const now = Date.now()
    await retryTransaction(store.db, async (tx) => {
      const consumed = await tx.run(
        'UPDATE login_flows SET pending_user_id = NULL WHERE tenant_id = $1 AND id = $2 AND pending_user_id = $3',
        [store.tenantId, current.id, record.user.id],
      )
      if (consumed !== 1) throw new HttpError(400, 'login_state')
      const updated = await tx.run(
        'UPDATE users SET password_hash = $1, password_updated_at = $2, must_change_password = 0, failed_login_attempts = 0, locked_until = NULL, updated_at = $2 WHERE tenant_id = $3 AND id = $4',
        [nextHash, now, store.tenantId, record.user.id],
      )
      if (updated !== 1) throw new HttpError(404, 'user_not_found')
    })
    await store.audit({ actorType: 'user', actorId: record.user.id, action: 'user.password_changed', target: record.user.id, detail: { reason: 'initial_change' } })
    return { kind: 'ok', flow: { ...current, pending_user_id: null }, person: record.user }
  }

  async function changeOwnPassword(userId: string, currentPassword: string, newPassword: string, keepSessionId: string): Promise<string[]> {
    return serializePasswordAuth(store.tenantId + ':user:' + userId, async () => {
      const now = Date.now()
      const record = await store.userAuthRecord(userId)
      if (record === undefined) throw new HttpError(404, 'user_not_found')
      if (record.user.account_kind !== 'human') throw new HttpError(400, 'service_account_operation_forbidden', 'Service accounts do not support passwords.')
      if (record.password_hash === null) throw new HttpError(400, 'password_not_set', 'No local password is set for this account.')
      if (record.locked_until !== null && record.locked_until > now) {
        throw new HttpError(429, 'account_locked', 'Too many failed password attempts; account is temporarily locked.')
      }
      if (!await verifyPassword(currentPassword, record.password_hash)) {
        const failure = await store.recordPasswordFailure(userId, now)
        await store.audit({ actorType: 'user', actorId: userId, action: 'user.password_change_failed', target: userId, detail: { attempts: failure.attempts } })
        if (failure.lockedUntil !== null) {
          if (failure.newlyLocked) {
            await store.audit({ actorType: 'system', action: 'login.locked', target: userId, detail: { provider: 'password_change', attempts: failure.attempts } })
          }
          throw new HttpError(429, 'account_locked', 'Too many failed password attempts; account is temporarily locked.')
        }
        throw new HttpError(400, 'invalid_current_password', 'Current password is incorrect.')
      }
      const cleared = await store.clearPasswordFailuresIfUnlocked(userId, Date.now())
      if (!cleared.ok) {
        throw new HttpError(429, 'account_locked', 'Too many failed password attempts; account is temporarily locked.')
      }
      const strength = validatePasswordStrength(newPassword)
      if (!strength.ok) {
        throw new HttpError(400, 'password_too_weak', 'Password must be 8–128 characters and include both letters and numbers.')
      }
      if (await verifyPassword(strength.value, record.password_hash)) {
        throw new HttpError(400, 'password_unchanged', 'New password must differ from current password.')
      }
      await store.setUserPassword(userId, await hashPassword(strength.value), false)
      const revokedDeviceIds = await revokeOtherUserSessions(userId, keepSessionId)
      await store.audit({ actorType: 'user', actorId: userId, action: 'user.password_changed', target: userId, detail: { reason: 'self_service' } })
      return revokedDeviceIds
    })
  }

  /** Finish a refused client flow by redirecting the error code back to the client's loopback callback. */
  async function clientErrorRedirect(current: Flow, errorCode: string): Promise<string> {
    if (current.client_redirect === null) throw new HttpError(400, 'login_state')
    await store.db.run('DELETE FROM login_flows WHERE tenant_id = $1 AND id = $2', [store.tenantId, current.id])
    const target = new URL(current.client_redirect)
    target.searchParams.set('error', 'access_denied')
    target.searchParams.set('error_description', errorCode)
    target.searchParams.set('state', current.client_state ?? '')
    return target.href
  }

  /** Finish a client flow: a one-time code for the loopback redirect. */
  async function issueCode(current: Flow, person: User): Promise<string> {
    if (current.client_redirect === null || current.code_challenge === null) throw new HttpError(400, 'login_state')
    const consumed = await store.db.run('DELETE FROM login_flows WHERE tenant_id = $1 AND id = $2', [store.tenantId, current.id])
    if (consumed !== 1) throw new HttpError(400, 'login_expired', 'This sign-in link expired. Start again from DSMatrix.')
    const code = randomToken(32)
    await store.db.run('INSERT INTO auth_codes (code_hash, tenant_id, user_id, client_redirect, code_challenge, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [sha256(code), store.tenantId, person.id, current.client_redirect, current.code_challenge, Date.now() + CODE_TTL_MS])
    const redirect = new URL(current.client_redirect)
    redirect.searchParams.set('code', code)
    redirect.searchParams.set('state', current.client_state ?? '')
    await store.audit({ actorType: 'user', actorId: person.id, action: 'login.succeeded', detail: { client: OAUTH_CLIENT_ID } })
    return redirect.href
  }

  async function createSession(person: User, kind: 'client' | 'console' | 'web'): Promise<{ sessionId: string; refreshToken: string; accessToken: string; expiresIn: number }> {
    const sessionId = newId('ses')
    const refreshToken = randomToken(32)
    const now = Date.now()
    await store.db.run('INSERT INTO sessions (id, tenant_id, user_id, kind, refresh_hash, created_at, last_active_at, expires_at, revoked) VALUES ($1, $2, $3, $4, $5, $6, $6, $7, 0)',
      [sessionId, store.tenantId, person.id, kind, sha256(refreshToken), now, now + config.refreshTokenDays * 86_400_000])
    const accessToken = await issueAccess(sessionId, person.id)
    return { sessionId, refreshToken, accessToken, expiresIn: config.accessTokenSeconds }
  }

  async function issueAccess(sessionId: string, userId: string): Promise<string> {
    const token = randomToken(32)
    await store.db.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND expires_at < $2', [store.tenantId, Date.now()])
    await store.db.run('INSERT INTO access_tokens (token_hash, tenant_id, session_id, user_id, expires_at) VALUES ($1, $2, $3, $4, $5)',
      [sha256(token), store.tenantId, sessionId, userId, Date.now() + config.accessTokenSeconds * 1000])
    return token
  }

  async function handleRefreshReused(reused: { id: string; user_id: string; device_id: string | null }): Promise<void> {
    await revokeSession(reused.id, 'refresh_reused')
    if (hooks.onRefreshReused !== undefined) {
      await hooks.onRefreshReused({ userId: reused.user_id, deviceId: reused.device_id, sessionId: reused.id })
    } else if (reused.device_id !== null && reused.device_id !== '') {
      await store.db.run('DELETE FROM kb_device_tokens WHERE tenant_id = $1 AND device_id = $2', [store.tenantId, reused.device_id])
      await store.db.run('DELETE FROM skill_device_tokens WHERE tenant_id = $1 AND device_id = $2', [store.tenantId, reused.device_id])
    }
    await store.audit({ actorType: 'system', action: 'session.refresh_reused', actorId: reused.user_id, target: reused.id })
  }

  /** POST /v1/auth/token for both grants. */
  async function token(form: URLSearchParams): Promise<{ access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; user: { id: string; name: string; email?: string } }> {
    if (form.get('client_id') !== OAUTH_CLIENT_ID) throw new HttpError(400, 'invalid_client')
    const grant = form.get('grant_type')
    let person: User | undefined
    let issued: { refreshToken: string; accessToken: string; expiresIn: number }
    if (grant === 'authorization_code') {
      const code = form.get('code') ?? ''
      const row = await store.db.get<{ user_id: string; client_redirect: string; code_challenge: string; expires_at: number }>(
        'SELECT user_id, client_redirect, code_challenge, expires_at FROM auth_codes WHERE code_hash = $1 AND tenant_id = $2', [sha256(code), store.tenantId])
      // Single use, whatever happens next: only the request that deletes the row may spend it.
      const spent = await store.db.run('DELETE FROM auth_codes WHERE code_hash = $1 AND tenant_id = $2', [sha256(code), store.tenantId])
      if (row === undefined || spent !== 1 || Number(row.expires_at) < Date.now()) throw new HttpError(400, 'invalid_grant')
      if (row.client_redirect !== form.get('redirect_uri')) throw new HttpError(400, 'invalid_grant')
      if (!safeEqual(pkceChallenge(form.get('code_verifier') ?? ''), row.code_challenge)) throw new HttpError(400, 'invalid_grant')
      person = await store.user(row.user_id)
      if (person?.status !== 'active' || person.account_kind !== 'human') throw new HttpError(400, 'invalid_grant')
      issued = await createSession(person, 'client')
    } else if (grant === 'refresh_token') {
      const presented = sha256(form.get('refresh_token') ?? '')
      const session = await store.db.get<{ id: string; user_id: string; expires_at: number; revoked: number; revoked_reason: string | null; created_at: number; last_active_at: number | null }>(
        "SELECT id, user_id, expires_at, revoked, revoked_reason, created_at, last_active_at FROM sessions WHERE refresh_hash = $1 AND tenant_id = $2 AND kind = 'client'", [presented, store.tenantId])
      if (session === undefined) {
        // A token rotated away is back: it was copied. End the session for both holders.
        const reused = await store.db.get<{ id: string; user_id: string; device_id: string | null }>(
          "SELECT id, user_id, device_id FROM sessions WHERE prev_refresh_hash = $1 AND tenant_id = $2 AND kind = 'client' AND revoked = 0", [presented, store.tenantId])
        if (reused !== undefined) {
          await handleRefreshReused(reused)
        }
        throw new HttpError(400, 'invalid_grant')
      }
      person = await store.user(session.user_id)
      // Off-boarded: say so explicitly (before "revoked", which off-boarding
      // also sets), so the device removes the organisation's configuration.
      if (person?.status !== 'active' || person.account_kind !== 'human') throw new HttpError(403, 'user_disabled')
      if (Number(session.revoked) !== 0) {
        if (session.revoked_reason === 'device_evicted') throw new HttpError(401, 'device_evicted', 'This device was signed out because the account signed in on another device.')
        if (session.revoked_reason === 'idle_timeout') throw new HttpError(401, 'session_idle_expired', 'Your session expired due to inactivity.')
        if (session.revoked_reason === 'device_revoked') throw new HttpError(403, 'device_revoked', 'This device was revoked.')
        if (session.revoked_reason === 'password_reset') throw new HttpError(401, 'password_reset', 'Your password was reset by an administrator.')
        if (session.revoked_reason === 'password_changed') throw new HttpError(401, 'password_changed', 'Your password was changed on another device.')
        if (session.revoked_reason === 'email_changed') throw new HttpError(401, 'email_changed', 'Your account email was changed by an administrator.')
        if (session.revoked_reason === 'refresh_reused') throw new HttpError(401, 'refresh_reused', 'Your session was terminated because a rotated refresh token was reused.')
        throw new HttpError(401, 'session_revoked', 'Your session was revoked. Sign in again.')
      }
      const now = Date.now()
      if (Number(session.expires_at) < now) throw new HttpError(401, 'session_expired', 'Your session expired. Sign in again.')
      if (isSessionIdleExpired(session.last_active_at, session.created_at, now, await readIdlePolicy())) {
        await expireIdleSession(session.id, session.user_id, 'client')
        throw new HttpError(401, 'session_idle_expired', 'Your session expired due to inactivity.')
      }
      // Rotate: the presented refresh token stops working now. The condition
      // makes the swap the single point where a racing duplicate loses.
      const refreshToken = randomToken(32)
      const rotated = await store.db.run(
        'UPDATE sessions SET refresh_hash = $1, prev_refresh_hash = $2 WHERE id = $3 AND tenant_id = $4 AND refresh_hash = $2 AND revoked = 0',
        [sha256(refreshToken), presented, session.id, store.tenantId],
      )
      if (rotated !== 1) {
        const concurrentReused = await store.db.get<{ id: string; user_id: string; device_id: string | null }>(
          'SELECT id, user_id, device_id FROM sessions WHERE id = $1 AND tenant_id = $2 AND prev_refresh_hash = $3 AND revoked = 0',
          [session.id, store.tenantId, presented],
        )
        if (concurrentReused !== undefined) {
          await handleRefreshReused(concurrentReused)
        }
        throw new HttpError(400, 'invalid_grant')
      }
      issued = { refreshToken, accessToken: await issueAccess(session.id, session.user_id), expiresIn: config.accessTokenSeconds }
    } else if (grant === DEVICE_CODE_GRANT_TYPE) {
      const deviceCode = form.get('device_code') ?? ''
      if (deviceCode === '') throw new HttpError(400, 'invalid_grant')
      const hash = sha256(deviceCode)
      const now = Date.now()
      const row = await store.db.get<{
        status: string
        user_id: string | null
        interval_seconds: number
        last_polled_at: number | null
        expires_at: number
      }>(
        'SELECT status, user_id, interval_seconds, last_polled_at, expires_at FROM device_auth_codes WHERE tenant_id = $1 AND device_code_hash = $2',
        [store.tenantId, hash],
      )
      if (row === undefined || Number(row.expires_at) < now) {
        if (row !== undefined) {
          await store.db.run('DELETE FROM device_auth_codes WHERE tenant_id = $1 AND device_code_hash = $2', [store.tenantId, hash])
        }
        throw new HttpError(400, 'expired_token')
      }
      if (row.status === 'consumed') throw new HttpError(400, 'invalid_grant')
      if (row.status === 'denied') throw new HttpError(400, 'access_denied')
      if (row.status === 'pending') {
        const minGapMs = Math.max(1, Number(row.interval_seconds)) * 1000
        if (row.last_polled_at !== null && now - Number(row.last_polled_at) < minGapMs) {
          const nextInterval = Math.min(30, Number(row.interval_seconds) + 5)
          await store.db.run(
            'UPDATE device_auth_codes SET last_polled_at = $1, interval_seconds = $2 WHERE tenant_id = $3 AND device_code_hash = $4',
            [now, nextInterval, store.tenantId, hash],
          )
          throw new HttpError(400, 'slow_down')
        }
        await store.db.run(
          'UPDATE device_auth_codes SET last_polled_at = $1 WHERE tenant_id = $2 AND device_code_hash = $3',
          [now, store.tenantId, hash],
        )
        throw new HttpError(400, 'authorization_pending')
      }
      if (row.status !== 'approved' || row.user_id === null) {
        throw new HttpError(400, 'invalid_grant')
      }
      const consumed = await store.db.run(
        "UPDATE device_auth_codes SET status = 'consumed' WHERE tenant_id = $1 AND device_code_hash = $2 AND status = 'approved' AND expires_at >= $3",
        [store.tenantId, hash, now],
      )
      if (consumed !== 1) throw new HttpError(400, 'invalid_grant')
      person = await store.user(row.user_id)
      if (person?.status !== 'active' || person.account_kind !== 'human') {
        throw new HttpError(403, 'user_disabled')
      }
      issued = await createSession(person, 'client')
      await store.audit({ actorType: 'user', actorId: person.id, action: 'login.succeeded', detail: { client: OAUTH_CLIENT_ID, grant: 'device_code' } })
    } else {
      throw new HttpError(400, 'unsupported_grant_type')
    }
    return {
      access_token: issued.accessToken, token_type: 'Bearer', expires_in: issued.expiresIn, refresh_token: issued.refreshToken,
      user: { id: person.id, name: person.name, ...person.email !== null && { email: person.email } },
    }
  }

  async function logout(refreshToken: string): Promise<{ userId: string; deviceId: string | null } | undefined> {
    const session = await store.db.get<{ id: string; user_id: string; device_id: string | null }>(
      'SELECT id, user_id, device_id FROM sessions WHERE refresh_hash = $1 AND tenant_id = $2',
      [sha256(refreshToken), store.tenantId],
    )
    if (session === undefined) return undefined
    await revokeSession(session.id)
    await store.audit({ actorType: 'user', actorId: session.user_id, action: 'logout' })
    return { userId: session.user_id, deviceId: session.device_id }
  }

  async function revokeSession(sessionId: string, reason?: string): Promise<void> {
    if (reason !== undefined) {
      await store.db.run('UPDATE sessions SET revoked = 1, revoked_reason = $1 WHERE tenant_id = $2 AND id = $3 AND revoked = 0', [reason, store.tenantId, sessionId])
    } else {
      await store.db.run('UPDATE sessions SET revoked = 1 WHERE tenant_id = $1 AND id = $2 AND revoked = 0', [store.tenantId, sessionId])
    }
    await store.db.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND session_id = $2', [store.tenantId, sessionId])
    hooks.onSessionRevoked?.({ sessionId, ...(reason !== undefined ? { reason } : {}) })
  }

  async function ensureSessionDevice(sessionId: string, deviceId: string): Promise<void> {
    await store.db.run('UPDATE sessions SET device_id = $1 WHERE tenant_id = $2 AND id = $3 AND device_id IS NULL', [deviceId, store.tenantId, sessionId])
  }

  async function revokeDeviceSessions(deviceId: string, reason: 'device_evicted' | 'device_revoked'): Promise<void> {
    const rows = await store.db.all<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND revoked = 0',
      [store.tenantId, deviceId],
    )
    await store.db.run(
      'UPDATE sessions SET revoked = 1, revoked_reason = $1 WHERE tenant_id = $2 AND device_id = $3 AND revoked = 0',
      [reason, store.tenantId, deviceId],
    )
    for (const row of rows) {
      await store.db.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND session_id = $2', [store.tenantId, row.id])
      hooks.onSessionRevoked?.({ sessionId: row.id, userId: row.user_id, reason })
    }
  }

  async function revokeOtherUserSessions(userId: string, keepSessionId: string, reason = 'password_changed'): Promise<string[]> {
    const rows = await store.db.all<{ id: string; device_id: string | null }>(
      'SELECT id, device_id FROM sessions WHERE tenant_id = $1 AND user_id = $2 AND id <> $3 AND revoked = 0',
      [store.tenantId, userId, keepSessionId],
    )
    await store.db.run(
      'UPDATE sessions SET revoked = 1, revoked_reason = $4 WHERE tenant_id = $1 AND user_id = $2 AND id <> $3 AND revoked = 0',
      [store.tenantId, userId, keepSessionId, reason],
    )
    const deviceIds = new Set<string>()
    for (const row of rows) {
      await store.db.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND session_id = $2', [store.tenantId, row.id])
      hooks.onSessionRevoked?.({ sessionId: row.id, userId, reason })
      if (row.device_id !== null && row.device_id !== '') deviceIds.add(row.device_id)
    }
    return [...deviceIds]
  }

  async function revokeUserSessions(userId: string, reason?: string): Promise<void> {
    if (reason !== undefined) {
      await store.db.run('UPDATE sessions SET revoked = 1, revoked_reason = $3 WHERE tenant_id = $1 AND user_id = $2 AND revoked = 0', [store.tenantId, userId, reason])
    } else {
      await store.db.run('UPDATE sessions SET revoked = 1 WHERE tenant_id = $1 AND user_id = $2 AND revoked = 0', [store.tenantId, userId])
    }
    await store.db.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND user_id = $2', [store.tenantId, userId])
    hooks.onSessionRevoked?.({ userId, ...(reason !== undefined ? { reason } : {}) })
  }

  /** The person behind a bearer access token, or a specific invalid reason. */
  async function authenticate(accessToken: string | undefined): Promise<AuthResult> {
    if (accessToken === undefined || accessToken === '') return { status: 'invalid', code: 'unauthorized' }
    const now = Date.now()
    const row = await store.db.get<{ user_id: string; session_id: string; expires_at: number }>(
      'SELECT user_id, session_id, expires_at FROM access_tokens WHERE token_hash = $1 AND tenant_id = $2', [sha256(accessToken), store.tenantId])
    if (row === undefined || Number(row.expires_at) < now) return { status: 'invalid', code: 'unauthorized' }
    const session = await store.db.get<{ expires_at: number; revoked: number; revoked_reason: string | null; device_id: string | null; created_at: number; last_active_at: number | null }>(
      'SELECT expires_at, revoked, revoked_reason, device_id, created_at, last_active_at FROM sessions WHERE tenant_id = $1 AND id = $2', [store.tenantId, row.session_id])
    if (session === undefined) return { status: 'invalid', code: 'unauthorized' }
    if (Number(session.revoked) !== 0) {
      if (session.revoked_reason === 'user_disabled') return { status: 'invalid', code: 'user_disabled' }
      if (session.revoked_reason === 'idle_timeout') return { status: 'invalid', code: 'session_idle_expired' }
      if (session.revoked_reason === 'device_evicted') return { status: 'invalid', code: 'device_evicted' }
      if (session.revoked_reason === 'device_revoked') return { status: 'invalid', code: 'device_revoked' }
      if (session.revoked_reason === 'password_reset') return { status: 'invalid', code: 'password_reset' }
      if (session.revoked_reason === 'password_changed') return { status: 'invalid', code: 'password_changed' }
      if (session.revoked_reason === 'email_changed') return { status: 'invalid', code: 'email_changed' }
      if (session.revoked_reason === 'refresh_reused') return { status: 'invalid', code: 'refresh_reused' }
      return { status: 'invalid', code: 'session_revoked' }
    }
    if (Number(session.expires_at) < now) return { status: 'invalid', code: 'session_expired' }
    if (isSessionIdleExpired(session.last_active_at, session.created_at, now, await readIdlePolicy())) {
      await expireIdleSession(row.session_id, row.user_id, 'client')
      return { status: 'invalid', code: 'session_idle_expired' }
    }
    const person = await store.user(row.user_id)
    if (person === undefined || person.account_kind !== 'human') return { status: 'invalid', code: 'unauthorized' }
    return { status: 'ok', person, sessionId: row.session_id, deviceId: session.device_id ?? null, lastActiveAt: session.last_active_at ?? null }
  }

  /** Console sign-in finished: a browser session cookie value. */
  async function consoleSession(person: User, flowId?: string, options?: { closeBootstrap?: boolean }): Promise<string> {
    if (person.account_kind !== 'human') {
      throw new HttpError(403, 'service_account_operation_forbidden', 'Service accounts cannot open the console.')
    }
    if (!(await allowedInConsole(person))) {
      throw new HttpError(403, 'not_an_administrator', 'Only administrators, auditors, and delegated knowledge base managers can open the console.')
    }
    if (flowId !== undefined) {
      const consumed = await store.db.run('DELETE FROM login_flows WHERE tenant_id = $1 AND id = $2', [store.tenantId, flowId])
      if (consumed !== 1) throw new HttpError(400, 'login_expired', 'This sign-in link expired. Please try signing in again.')
    }
    const { refreshToken } = await createSession(person, 'console')
    await store.audit({ actorType: 'admin', actorId: person.id, action: 'console.login' })
    // An administrator can sign in for real: the bootstrap token is done.
    if ((person.role === 'admin' || person.role === 'sysadmin' || person.role === 'secadmin') && options?.closeBootstrap !== false) {
      const closed = await store.db.run('UPDATE tenants SET bootstrap_closed_at = $1 WHERE id = $2 AND bootstrap_closed_at IS NULL', [Date.now(), store.tenantId])
      if (closed === 1) {
        store.invalidateCache()
        await store.audit({ actorType: 'system', action: 'bootstrap.closed', detail: { by: person.id } })
      }
    }
    return refreshToken
  }

  async function bootstrapOpen(): Promise<boolean> {
    if (config.bootstrapToken === undefined) return false
    const row = await store.db.get<{ bootstrap_closed_at: number | null }>('SELECT bootstrap_closed_at FROM tenants WHERE id = $1', [store.tenantId])
    return row !== undefined && row.bootstrap_closed_at === null
  }

  /**
   * The bootstrap token opens one short console session, held as a hashed
   * random value like any other; the token itself never goes into a cookie.
   * It stops working for good once an administrator signs in through the
   * identity provider.
   */
  async function bootstrapSession(token: string): Promise<string> {
    if (config.bootstrapToken === undefined || !safeEqual(token, config.bootstrapToken)) throw new HttpError(401, 'invalid_token')
    if (!await bootstrapOpen()) throw new HttpError(403, 'bootstrap_closed', 'An administrator has signed in; use your organisation account.')
    const value = randomToken(32)
    const now = Date.now()
    await store.db.run("INSERT INTO sessions (id, tenant_id, user_id, kind, refresh_hash, created_at, last_active_at, expires_at, revoked) VALUES ($1, $2, 'bootstrap', 'bootstrap', $3, $4, $4, $5, 0)",
      [newId('ses'), store.tenantId, sha256(value), now, now + BOOTSTRAP_TTL_MS])
    return value
  }

  async function authenticateBootstrap(value: string, options: { touch?: boolean } = {}): Promise<{ status: 'ok' } | { status: 'invalid'; code: 'unauthorized' | 'session_idle_expired' }> {
    if (value === '' || !await bootstrapOpen()) return { status: 'invalid', code: 'unauthorized' }
    const now = Date.now()
    const session = await store.db.get<{ id: string; expires_at: number; revoked: number; revoked_reason: string | null; created_at: number; last_active_at: number | null }>(
      "SELECT id, expires_at, revoked, revoked_reason, created_at, last_active_at FROM sessions WHERE refresh_hash = $1 AND tenant_id = $2 AND kind = 'bootstrap'",
      [sha256(value), store.tenantId],
    )
    if (session === undefined) return { status: 'invalid', code: 'unauthorized' }
    if (Number(session.revoked) !== 0) {
      return { status: 'invalid', code: session.revoked_reason === 'idle_timeout' ? 'session_idle_expired' : 'unauthorized' }
    }
    if (Number(session.expires_at) < now) return { status: 'invalid', code: 'unauthorized' }
    if (isSessionIdleExpired(session.last_active_at, session.created_at, now, await readIdlePolicy())) {
      await expireIdleSession(session.id, 'bootstrap', 'bootstrap')
      return { status: 'invalid', code: 'session_idle_expired' }
    }
    if (options.touch !== false) await touchSession(session.id, session.last_active_at, now)
    return { status: 'ok' }
  }

  async function bootstrapValid(value: string): Promise<boolean> {
    const result = await authenticateBootstrap(value, { touch: false })
    return result.status === 'ok'
  }

  async function authenticateConsole(cookie: string | undefined, options: { touch?: boolean } = {}): Promise<ConsoleAuthResult> {
    if (cookie === undefined || cookie === '') return { status: 'invalid', code: 'unauthorized' }
    const now = Date.now()
    const session = await store.db.get<{ id: string; user_id: string; expires_at: number; revoked: number; revoked_reason: string | null; created_at: number; last_active_at: number | null }>(
      "SELECT id, user_id, expires_at, revoked, revoked_reason, created_at, last_active_at FROM sessions WHERE refresh_hash = $1 AND tenant_id = $2 AND kind = 'console'", [sha256(cookie), store.tenantId])
    if (session === undefined) return { status: 'invalid', code: 'unauthorized' }
    if (Number(session.revoked) !== 0) {
      return { status: 'invalid', code: session.revoked_reason === 'idle_timeout' ? 'session_idle_expired' : 'unauthorized' }
    }
    if (Number(session.expires_at) < now) return { status: 'invalid', code: 'unauthorized' }
    if (isSessionIdleExpired(session.last_active_at, session.created_at, now, await readIdlePolicy())) {
      await expireIdleSession(session.id, session.user_id, 'console')
      return { status: 'invalid', code: 'session_idle_expired' }
    }
    const person = await store.user(session.user_id)
    if (person?.status !== 'active' || person.account_kind !== 'human' || !(await allowedInConsole(person))) return { status: 'invalid', code: 'unauthorized' }
    if (options.touch !== false) await touchSession(session.id, session.last_active_at, now)
    return { status: 'ok', person, sessionId: session.id }
  }

  async function consolePerson(cookie: string | undefined): Promise<User | undefined> {
    const result = await authenticateConsole(cookie, { touch: false })
    return result.status === 'ok' ? result.person : undefined
  }

  async function consoleLogout(cookie: string): Promise<void> {
    await store.db.run("UPDATE sessions SET revoked = 1 WHERE refresh_hash = $1 AND tenant_id = $2 AND kind IN ('console', 'bootstrap')", [sha256(cookie), store.tenantId])
  }

  function normalizeUserCode(raw: string): string {
    const clean = raw.toUpperCase().replace(/[^A-Z0-9]/gu, '')
    if (clean.length !== 8) return ''
    return clean.slice(0, 4) + '-' + clean.slice(4)
  }

  function generateUserCode(): string {
    const bytes = randomBytes(8)
    let chars = ''
    for (let i = 0; i < 8; i += 1) {
      chars += USER_CODE_ALPHABET[(bytes[i] ?? 0) % USER_CODE_ALPHABET.length]
    }
    return chars.slice(0, 4) + '-' + chars.slice(4)
  }

  async function startDeviceCode(clientId: string): Promise<DeviceCodeStartResponse> {
    if (clientId !== OAUTH_CLIENT_ID) throw new HttpError(400, 'invalid_client')
    const now = Date.now()
    await store.db.run('DELETE FROM device_auth_codes WHERE tenant_id = $1 AND expires_at < $2', [store.tenantId, now])
    const pendingCount = await store.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM device_auth_codes WHERE tenant_id = $1 AND status = 'pending' AND expires_at >= $2",
      [store.tenantId, now],
    )
    if (Number(pendingCount?.n ?? 0) >= 200) {
      throw new HttpError(429, 'too_many_pending_device_codes', 'Too many pending device authorization requests.')
    }
    const deviceCode = randomToken(32)
    const hash = sha256(deviceCode)
    let userCode = generateUserCode()
    let inserted = 0
    for (let attempt = 0; attempt < 5; attempt += 1) {
      inserted = await store.db.run(
        `INSERT INTO device_auth_codes (device_code_hash, tenant_id, user_code, client_id, status, user_id, interval_seconds, last_polled_at, created_at, expires_at)
         VALUES ($1, $2, $3, $4, 'pending', NULL, $5, NULL, $6, $7)
         ON CONFLICT (tenant_id, user_code) DO NOTHING`,
        [hash, store.tenantId, userCode, clientId, DEVICE_CODE_INTERVAL_SECONDS, now, now + DEVICE_CODE_TTL_MS],
      )
      if (inserted === 1) break
      userCode = generateUserCode()
    }
    if (inserted !== 1) {
      throw new HttpError(503, 'device_code_unavailable', 'Unable to allocate a unique verification code; retry shortly.')
    }
    const verificationUri = config.publicUrl.replace(/\/+$/u, '') + '/v1/auth/device'
    return {
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: verificationUri,
      verification_uri_complete: `${verificationUri}?user_code=${encodeURIComponent(userCode)}`,
      expires_in: Math.floor(DEVICE_CODE_TTL_MS / 1000),
      interval: DEVICE_CODE_INTERVAL_SECONDS,
    }
  }

  async function lookupPendingDeviceCode(rawUserCode: string): Promise<{ userCode: string; expiresAt: number } | undefined> {
    const code = normalizeUserCode(rawUserCode)
    if (code === '') return undefined
    const now = Date.now()
    const row = await store.db.get<{ user_code: string; status: string; expires_at: number }>(
      'SELECT user_code, status, expires_at FROM device_auth_codes WHERE tenant_id = $1 AND user_code = $2',
      [store.tenantId, code],
    )
    if (row === undefined || row.status !== 'pending' || Number(row.expires_at) < now) return undefined
    return { userCode: row.user_code, expiresAt: Number(row.expires_at) }
  }

  async function completeDeviceCode(rawUserCode: string, person: User, approve: boolean, flowId?: string): Promise<void> {
    if (person.account_kind !== 'human') {
      throw new HttpError(403, 'service_account_operation_forbidden', 'Service accounts cannot authorize devices.')
    }
    if (person.status !== 'active') {
      throw new HttpError(403, 'user_disabled', 'Your DSMatrix access is disabled.')
    }
    const code = normalizeUserCode(rawUserCode)
    if (code === '') throw new HttpError(400, 'invalid_user_code')
    if (flowId !== undefined) {
      const consumed = await store.db.run('DELETE FROM login_flows WHERE tenant_id = $1 AND id = $2', [store.tenantId, flowId])
      if (consumed !== 1) throw new HttpError(400, 'login_expired')
    }
    const now = Date.now()
    const nextStatus = approve ? 'approved' : 'denied'
    const updated = await store.db.run(
      "UPDATE device_auth_codes SET status = $1, user_id = $2 WHERE tenant_id = $3 AND user_code = $4 AND status = 'pending' AND expires_at >= $5",
      [nextStatus, person.id, store.tenantId, code, now],
    )
    if (updated !== 1) throw new HttpError(400, 'expired_token', 'This verification code has expired or was already used.')
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: approve ? 'device_code.approved' : 'device_code.denied',
      target: code,
    })
  }

  async function webSession(person: User, flowId?: string): Promise<{ cookie: string; sessionId: string }> {
    if (person.account_kind !== 'human') {
      throw new HttpError(403, 'service_account_operation_forbidden', 'Service accounts cannot sign in to the web workbench.')
    }
    if (person.status !== 'active') {
      throw new HttpError(403, 'user_disabled', 'Your DSMatrix access is disabled.')
    }
    if (flowId !== undefined) {
      const consumed = await store.db.run('DELETE FROM login_flows WHERE tenant_id = $1 AND id = $2', [store.tenantId, flowId])
      if (consumed !== 1) throw new HttpError(400, 'login_expired', 'This sign-in link expired. Please try signing in again.')
    }
    const created = await createSession(person, 'web')
    await store.audit({ actorType: 'user', actorId: person.id, action: 'web.login', target: created.sessionId })
    return { cookie: created.refreshToken, sessionId: created.sessionId }
  }

  async function authenticateWeb(cookie: string | undefined, options: { touch?: boolean } = {}): Promise<ConsoleAuthResult> {
    if (cookie === undefined || cookie === '') return { status: 'invalid', code: 'unauthorized' }
    const now = Date.now()
    const session = await store.db.get<{ id: string; user_id: string; expires_at: number; revoked: number; revoked_reason: string | null; created_at: number; last_active_at: number | null }>(
      "SELECT id, user_id, expires_at, revoked, revoked_reason, created_at, last_active_at FROM sessions WHERE refresh_hash = $1 AND tenant_id = $2 AND kind = 'web'",
      [sha256(cookie), store.tenantId],
    )
    if (session === undefined) return { status: 'invalid', code: 'unauthorized' }
    if (Number(session.revoked) !== 0) {
      return { status: 'invalid', code: session.revoked_reason === 'idle_timeout' ? 'session_idle_expired' : 'unauthorized' }
    }
    if (Number(session.expires_at) < now) return { status: 'invalid', code: 'unauthorized' }
    if (isSessionIdleExpired(session.last_active_at, session.created_at, now, await readIdlePolicy())) {
      await expireIdleSession(session.id, session.user_id, 'web')
      return { status: 'invalid', code: 'session_idle_expired' }
    }
    const person = await store.user(session.user_id)
    if (person === undefined || person.status !== 'active' || person.account_kind !== 'human') {
      return { status: 'invalid', code: 'unauthorized' }
    }
    if (options.touch !== false) await touchSession(session.id, session.last_active_at, now)
    return { status: 'ok', person, sessionId: session.id }
  }

  async function webLogout(cookie: string): Promise<{ sessionId: string; userId: string } | undefined> {
    const row = await store.db.get<{ id: string; user_id: string }>(
      "SELECT id, user_id FROM sessions WHERE refresh_hash = $1 AND tenant_id = $2 AND kind = 'web' AND revoked = 0",
      [sha256(cookie), store.tenantId],
    )
    if (row === undefined) return undefined
    await revokeSession(row.id, 'web_logout')
    await store.audit({ actorType: 'user', actorId: row.user_id, action: 'web.logout', target: row.id })
    return { sessionId: row.id, userId: row.user_id }
  }

  async function touchWebSessionActivity(sessionId: string, now = Date.now()): Promise<'ok' | 'expired'> {
    const session = await store.db.get<{ id: string; user_id: string; expires_at: number; revoked: number; created_at: number; last_active_at: number | null }>(
      "SELECT id, user_id, expires_at, revoked, created_at, last_active_at FROM sessions WHERE tenant_id = $1 AND id = $2 AND kind = 'web'",
      [store.tenantId, sessionId],
    )
    if (session === undefined || Number(session.revoked) !== 0 || Number(session.expires_at) < now) {
      return 'expired'
    }
    if (isSessionIdleExpired(session.last_active_at, session.created_at, now, await readIdlePolicy())) {
      await expireIdleSession(session.id, session.user_id, 'web')
      return 'expired'
    }
    const person = await store.user(session.user_id)
    if (person === undefined || person.status !== 'active' || person.account_kind !== 'human') {
      return 'expired'
    }
    await touchSession(session.id, session.last_active_at, now)
    return 'ok'
  }

  async function checkWebSessionActive(sessionId: string, now = Date.now()): Promise<'ok' | 'idle_expired' | 'expired'> {
    const session = await store.db.get<{ id: string; user_id: string; expires_at: number; revoked: number; revoked_reason: string | null; created_at: number; last_active_at: number | null }>(
      "SELECT id, user_id, expires_at, revoked, revoked_reason, created_at, last_active_at FROM sessions WHERE tenant_id = $1 AND id = $2 AND kind = 'web'",
      [store.tenantId, sessionId],
    )
    if (session === undefined) return 'expired'
    if (Number(session.revoked) !== 0) {
      return session.revoked_reason === 'idle_timeout' ? 'idle_expired' : 'expired'
    }
    if (Number(session.expires_at) < now) return 'expired'
    if (isSessionIdleExpired(session.last_active_at, session.created_at, now, await readIdlePolicy())) {
      await expireIdleSession(session.id, session.user_id, 'web')
      return 'idle_expired'
    }
    const person = await store.user(session.user_id)
    if (person === undefined || person.status !== 'active' || person.account_kind !== 'human') {
      return 'expired'
    }
    return 'ok'
  }

  async function issueWorkspaceBootstrapToken(userId: string, workspaceId: string, ttlMs = 5 * 60 * 1000): Promise<string> {
    const token = randomToken(32)
    const now = Date.now()
    const redirectKey = `web-bootstrap:${workspaceId}`
    await store.db.run(
      'DELETE FROM auth_codes WHERE tenant_id = $1 AND client_redirect = $2 AND code_challenge = $3',
      [store.tenantId, redirectKey, 'web-bootstrap'],
    )
    await store.db.run(
      'INSERT INTO auth_codes (code_hash, tenant_id, user_id, client_redirect, code_challenge, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [sha256(token), store.tenantId, userId, redirectKey, 'web-bootstrap', now + ttlMs],
    )
    return token
  }

  async function consumeWorkspaceBootstrapToken(token: string, workspaceId: string): Promise<{
    person: User
    sessionId: string
    accessToken: string
    refreshToken: string
    expiresIn: number
  }> {
    if (token === '' || workspaceId === '') throw new HttpError(401, 'invalid_bootstrap_token')
    const hash = sha256(token)
    const expectedRedirect = `web-bootstrap:${workspaceId}`
    const now = Date.now()
    const row = await store.db.get<{ user_id: string; client_redirect: string; code_challenge: string; expires_at: number }>(
      'SELECT user_id, client_redirect, code_challenge, expires_at FROM auth_codes WHERE code_hash = $1 AND tenant_id = $2',
      [hash, store.tenantId],
    )
    const spent = await store.db.run(
      'DELETE FROM auth_codes WHERE code_hash = $1 AND tenant_id = $2 AND client_redirect = $3 AND code_challenge = $4 AND expires_at >= $5',
      [hash, store.tenantId, expectedRedirect, 'web-bootstrap', now],
    )
    if (row === undefined || spent !== 1 || row.client_redirect !== expectedRedirect || row.code_challenge !== 'web-bootstrap' || Number(row.expires_at) < now) {
      throw new HttpError(401, 'invalid_bootstrap_token')
    }
    const person = await store.user(row.user_id)
    if (person === undefined || person.status !== 'active' || person.account_kind !== 'human') {
      throw new HttpError(403, 'user_disabled')
    }
    const created = await createSession(person, 'client')
    return {
      person,
      sessionId: created.sessionId,
      accessToken: created.accessToken,
      refreshToken: created.refreshToken,
      expiresIn: created.expiresIn,
    }
  }

  return {
    setConnectors, signInMethods, callbackUrl, startFlow, flow, redirectTo, callback, devLogin,
    passwordLogin, completePasswordChange, changeOwnPassword,
    startDeviceCode, lookupPendingDeviceCode, completeDeviceCode,
    issueWorkspaceBootstrapToken, consumeWorkspaceBootstrapToken,
    webSession, authenticateWeb, webLogout, touchWebSessionActivity, checkWebSessionActive,
    issueCode, clientErrorRedirect, token, logout, revokeSession, ensureSessionDevice, revokeDeviceSessions, revokeUserSessions,
    touchSession, touchDeviceSession, verifyAndTouchDeviceSession, checkClientSessionIdle, isDeviceSessionActive,
    authenticate, authenticateConsole, authenticateBootstrap, consoleSession, consolePerson, consoleLogout, bootstrapSession, bootstrapValid, bootstrapOpen,
  }
}

export type Auth = ReturnType<typeof createAuth>
