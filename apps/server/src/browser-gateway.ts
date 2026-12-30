import { createBrowserPoolClient, BrowserPoolClientError, type BrowserPoolClient } from '@dsmatrix/browser-pool/client'
import type { BrowserPoolInteractAction, BrowserPoolInteractiveElement } from '@dsmatrix/protocol'
import type { NetworkEgressPolicy } from '@dsmatrix/security-policy'
import type { Composer } from './compose.ts'
import type { ServerConfig } from './config.ts'
import { newId } from './crypto.ts'
import { acquireXactAdvisoryLock, leaderLockId, retryTransaction, type Db } from './db.ts'
import { inspectGatewaySlots, type GatewayDlpTextSlot } from './gateway-dlp.ts'
import { HttpError } from './http.ts'
import type { SecurityStore } from './security-store.ts'
import type { Store, User } from './store.ts'

const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024
const DEFAULT_IDLE_TIMEOUT_MS = 60_000
const DEFAULT_SESSION_TTL_MS = 120_000
const MAX_NAVIGATE_TIMEOUT_MS = 55_000
const POOL_CLIENT_TIMEOUT_MS = 70_000
const PENDING_RESERVATION_TTL_MS = POOL_CLIENT_TIMEOUT_MS + 15_000
const PRUNE_INTERVAL_MS = 15_000
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const VALID_ACTIONS = new Set<BrowserPoolInteractAction>([
  'click',
  'fill',
  'type',
  'press',
  'scroll',
  'wait_for_selector',
])

function stripUrlQueryAndFragment(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    return `${parsed.origin}${parsed.pathname}`.slice(0, 512)
  } catch {
    const idx = rawUrl.search(/[?#]/u)
    return (idx >= 0 ? rawUrl.slice(0, idx) : rawUrl).slice(0, 512)
  }
}

function safeDecodeUrlForDlp(rawUrl: string): string {
  let current = rawUrl
  for (let round = 0; round < 3; round += 1) {
    let next = current
    try {
      next = decodeURIComponent(current.replace(/\+/gu, ' '))
    } catch (_decodeErr) {
      // Malformed percent-encoding falls back to best-effort per-token decoding below.
      next = current.replace(/%[0-9a-fA-F]{2}/gu, (token) => {
        try {
          return decodeURIComponent(token)
        } catch {
          return token
        }
      })
    }
    if (next === current) break
    current = next
  }
  return current
}

export interface BrowserGatewayCaller {
  readonly kind: 'device' | 'runner'
  readonly person: User
  readonly deviceId: string | null
  readonly runnerId: string | null
  readonly runId: string | null
  readonly ownerKey: string
  readonly actorType: 'user' | 'device' | 'system'
  readonly actorId: string
  readonly browserPoolEnabled: boolean
  readonly networkDenied: boolean
  readonly networkEgressPolicy?: NetworkEgressPolicy
}

interface BrowserSessionRow {
  tenant_id: string
  session_id: string
  state: 'pending' | 'active'
  owner_key: string
  user_id: string
  device_id: string | null
  runner_id: string | null
  run_id: string | null
  created_at: number
  expires_at: number
}

interface SessionOwnership {
  readonly tenantId: string
  readonly sessionId: string
  readonly ownerKey: string
  readonly userId: string
  readonly deviceId: string | null
  readonly runnerId: string | null
  readonly runId: string | null
  readonly createdAt: number
  readonly expiresAt: number
}

export interface BrowserGatewayDeps {
  db: Db
  config: ServerConfig
  store: Store
  securityStore: SecurityStore
  composer: Composer
  client?: BrowserPoolClient
}

export function createBrowserGateway(deps: BrowserGatewayDeps) {
  const { db, config, store, securityStore } = deps
  const tenantId = store.tenantId
  const poolCfg = config.browserPool
  const client: BrowserPoolClient | undefined = deps.client ?? (
    poolCfg !== undefined
      ? createBrowserPoolClient({ baseUrl: poolCfg.url, token: poolCfg.token, timeoutMs: POOL_CLIENT_TIMEOUT_MS })
      : undefined
  )
  const maxSessions = poolCfg?.maxSessions ?? 10
  const maxPerUser = poolCfg?.maxPerUser ?? 2
  const idleTimeoutMs = poolCfg?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  const sessionTtlMs = poolCfg?.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS
  const quotaLockId = leaderLockId(tenantId, 'browser_sessions_quota')
  const pruneLockId = leaderLockId(tenantId, 'browser_sessions_prune')
  let shuttingDown = false
  const inFlightCreates = new Set<Promise<void>>()
  const localPendingIds = new Set<string>()

  const pruneExpiredRows = async (now = Date.now()): Promise<void> => {
    if (shuttingDown) return
    const runDelete = async (): Promise<void> => {
      await db.run(
        'DELETE FROM browser_sessions WHERE tenant_id = $1 AND expires_at <= $2',
        [tenantId, now],
      )
    }
    if (db.withLeaderLock !== undefined) {
      await db.withLeaderLock(pruneLockId, runDelete)
    } else {
      await runDelete()
    }
  }

  const pruneTimer = setInterval(() => {
    void pruneExpiredRows().catch((err: unknown) => {
      if (!shuttingDown) console.warn('[browser-gateway] pruneExpiredRows failed:', err)
    })
  }, PRUNE_INTERVAL_MS)
  pruneTimer.unref()

  const computeEffectiveExpiry = (createdAt: number, now: number, poolExpiresAt?: number, poolSessionExpiresAt?: number): number => {
    const hardCap = poolSessionExpiresAt !== undefined && Number.isFinite(poolSessionExpiresAt)
      ? Math.min(createdAt + sessionTtlMs, poolSessionExpiresAt)
      : createdAt + sessionTtlMs
    const localIdle = now + idleTimeoutMs
    const candidate = poolExpiresAt !== undefined && Number.isFinite(poolExpiresAt)
      ? Math.min(localIdle, poolExpiresAt)
      : localIdle
    return Math.min(candidate, hardCap)
  }

  const closeByColumn = async (column: 'user_id' | 'device_id' | 'run_id', value: string): Promise<number> => {
    const activeIds = await retryTransaction(db, async (tx) => {
      await acquireXactAdvisoryLock(tx, quotaLockId)
      const rows = await tx.all<{ session_id: string }>(
        `SELECT session_id FROM browser_sessions WHERE tenant_id = $1 AND ${column} = $2 AND state = 'active'`,
        [tenantId, value],
      )
      await tx.run(
        `DELETE FROM browser_sessions WHERE tenant_id = $1 AND ${column} = $2`,
        [tenantId, value],
      )
      return rows.map((r) => r.session_id)
    }, { isolation: 'read_committed' })
    if (activeIds.length === 0) return 0
    if (client !== undefined) {
      await Promise.allSettled(activeIds.map((sid) => client.closeSession(sid)))
    }
    return activeIds.length
  }

  const assertConfigured = (): BrowserPoolClient => {
    if (shuttingDown) {
      throw new HttpError(503, 'server_shutting_down', 'Managed browser gateway is shutting down')
    }
    if (client === undefined) {
      throw new HttpError(503, 'browser_pool_not_configured', 'Managed browser pool is not configured on this server')
    }
    return client
  }

  const assertCallerAllowed = (caller: BrowserGatewayCaller): void => {
    if (!caller.browserPoolEnabled || caller.networkDenied) {
      throw new HttpError(403, 'browser_pool_forbidden', 'Managed browser pool is not permitted by your effective policy')
    }
  }

  const assertSessionOwnership = async (sessionId: string, caller: BrowserGatewayCaller): Promise<SessionOwnership> => {
    const now = Date.now()
    const row = await db.get<BrowserSessionRow>(
      `SELECT tenant_id, session_id, state, owner_key, user_id, device_id, runner_id, run_id, created_at, expires_at
       FROM browser_sessions
       WHERE tenant_id = $1 AND session_id = $2 AND state = 'active' AND expires_at > $3`,
      [tenantId, sessionId, now],
    )
    if (row === undefined) {
      throw new HttpError(403, 'browser_session_forbidden', 'Browser session does not belong to this caller or has expired')
    }
    const matches = row.tenant_id === tenantId
      && row.owner_key === caller.ownerKey
      && row.user_id === caller.person.id
      && row.device_id === caller.deviceId
      && row.runner_id === caller.runnerId
      && row.run_id === caller.runId
    if (!matches) {
      throw new HttpError(403, 'browser_session_forbidden', 'Cross-user or cross-run browser session access denied')
    }
    return {
      tenantId: row.tenant_id,
      sessionId: row.session_id,
      ownerKey: row.owner_key,
      userId: row.user_id,
      deviceId: row.device_id,
      runnerId: row.runner_id,
      runId: row.run_id,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    }
  }

  const refreshSessionTtl = async (
    sessionId: string,
    createdAt: number,
    poolExpiresAt?: number,
    poolSessionExpiresAt?: number,
  ): Promise<void> => {
    const nextExpiry = computeEffectiveExpiry(createdAt, Date.now(), poolExpiresAt, poolSessionExpiresAt)
    // Pure UPDATE ensures a concurrently revoked session is never resurrected.
    await db.run(
      `UPDATE browser_sessions SET expires_at = $1 WHERE tenant_id = $2 AND session_id = $3 AND state = 'active'`,
      [nextExpiry, tenantId, sessionId],
    )
  }

  const deleteSessionRow = async (sessionId: string): Promise<void> => {
    await db.run(
      'DELETE FROM browser_sessions WHERE tenant_id = $1 AND session_id = $2',
      [tenantId, sessionId],
    )
  }

  const reserveQuotaSlot = async (caller: BrowserGatewayCaller): Promise<{
    readonly pendingId: string
    readonly release: () => Promise<void>
  }> => {
    const now = Date.now()
    const pendingId = `pending_${newId('bs')}`
    await retryTransaction(db, async (tx) => {
      await acquireXactAdvisoryLock(tx, quotaLockId)
      await tx.run(
        'DELETE FROM browser_sessions WHERE tenant_id = $1 AND expires_at <= $2',
        [tenantId, now],
      )
      const counts = await tx.get<{ total_n: number; owner_n: number }>(
        `SELECT
           COUNT(*) AS total_n,
           SUM(CASE WHEN owner_key = $2 THEN 1 ELSE 0 END) AS owner_n
         FROM browser_sessions
         WHERE tenant_id = $1 AND expires_at > $3`,
        [tenantId, caller.ownerKey, now],
      )
      const totalCount = Number(counts?.total_n ?? 0)
      const ownerCount = Number(counts?.owner_n ?? 0)
      if (totalCount >= maxSessions) {
        throw new HttpError(429, 'browser_pool_quota_exceeded', 'Global browser pool concurrency quota reached')
      }
      if (ownerCount >= maxPerUser) {
        throw new HttpError(429, 'browser_pool_quota_exceeded', 'Per-user browser pool concurrency quota reached')
      }
      await tx.run(
        `INSERT INTO browser_sessions (
           tenant_id, session_id, state, owner_key, user_id, device_id, runner_id, run_id, created_at, expires_at
         ) VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9)`,
        [
          tenantId,
          pendingId,
          caller.ownerKey,
          caller.person.id,
          caller.deviceId,
          caller.runnerId,
          caller.runId,
          now,
          now + PENDING_RESERVATION_TTL_MS,
        ],
      )
    }, { isolation: 'read_committed' })
    localPendingIds.add(pendingId)
    let released = false
    const release = async (): Promise<void> => {
      if (released) return
      released = true
      localPendingIds.delete(pendingId)
      await deleteSessionRow(pendingId).catch(() => undefined)
    }
    return { pendingId, release }
  }

  const isPendingReservationAlive = async (pendingId: string): Promise<boolean> => {
    const row = await db.get<{ session_id: string }>(
      `SELECT session_id FROM browser_sessions WHERE tenant_id = $1 AND session_id = $2 AND state = 'pending'`,
      [tenantId, pendingId],
    )
    return row !== undefined
  }

  const promotePendingToActive = async (
    pendingId: string,
    caller: BrowserGatewayCaller,
    browserSessionId: string,
    createdAt: number,
    expiresAt: number,
  ): Promise<boolean> => {
    return retryTransaction(db, async (tx) => {
      await acquireXactAdvisoryLock(tx, quotaLockId)
      const removed = await tx.run(
        `DELETE FROM browser_sessions WHERE tenant_id = $1 AND session_id = $2 AND state = 'pending'`,
        [tenantId, pendingId],
      )
      if (removed !== 1) return false
      await tx.run(
        `INSERT INTO browser_sessions (
           tenant_id, session_id, state, owner_key, user_id, device_id, runner_id, run_id, created_at, expires_at
         ) VALUES ($1, $2, 'active', $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (tenant_id, session_id) DO UPDATE SET
           state = 'active',
           owner_key = EXCLUDED.owner_key,
           user_id = EXCLUDED.user_id,
           device_id = EXCLUDED.device_id,
           runner_id = EXCLUDED.runner_id,
           run_id = EXCLUDED.run_id,
           created_at = EXCLUDED.created_at,
           expires_at = EXCLUDED.expires_at`,
        [
          tenantId,
          browserSessionId,
          caller.ownerKey,
          caller.person.id,
          caller.deviceId,
          caller.runnerId,
          caller.runId,
          createdAt,
          expiresAt,
        ],
      )
      return true
    }, { isolation: 'read_committed' })
  }

  const runHardDlp = async (
    caller: BrowserGatewayCaller,
    endpoint: string,
    slots: readonly GatewayDlpTextSlot[],
  ): Promise<void> => {
    if (slots.length === 0) return
    const dlp = await securityStore.effectiveGatewayDlp(caller.person)
    if (!dlp.enabled) return
    const outcome = await inspectGatewaySlots({
      store,
      securityStore,
      dlp,
      person: caller.person,
      deviceId: caller.deviceId,
      ...(caller.runId !== null ? { runId: caller.runId } : {}),
      endpoint,
      slots,
    })
    if (outcome.verdict === 'block' || outcome.verdict === 'error_fail_closed') {
      await store.audit({
        actorType: caller.actorType,
        actorId: caller.actorId,
        action: 'browser_pool.dlp_blocked',
        target: endpoint,
        detail: {
          ...(outcome.primaryRuleId !== undefined ? { ruleId: outcome.primaryRuleId } : {}),
          ...(outcome.eventId !== undefined ? { eventId: outcome.eventId } : {}),
          ...(caller.deviceId !== null ? { deviceId: caller.deviceId } : {}),
          ...(caller.runId !== null ? { runId: caller.runId } : {}),
        },
      }).catch(() => undefined)
      throw new HttpError(
        outcome.verdict === 'error_fail_closed' ? 503 : 403,
        outcome.errorCode ?? 'dlp_blocked',
        outcome.blockMessage || 'Blocked by enterprise DLP policy',
      )
    }
  }

  const auditBlockedEvents = async (
    caller: BrowserGatewayCaller,
    events: ReadonlyArray<{ hostname: string; port: number; ruleId: string; reason: string; resolvedIps?: readonly string[] }> | undefined,
  ): Promise<void> => {
    if (events === undefined || events.length === 0) return
    for (const ev of events.slice(0, 8)) {
      await store.audit({
        actorType: caller.actorType,
        actorId: caller.actorId,
        action: 'browser_pool.blocked',
        target: `${ev.hostname}:${String(ev.port)}`,
        detail: {
          ruleId: ev.ruleId,
          reason: ev.reason,
          ...(ev.resolvedIps !== undefined ? { resolvedIps: ev.resolvedIps } : {}),
          ...(caller.deviceId !== null ? { deviceId: caller.deviceId } : {}),
          ...(caller.runId !== null ? { runId: caller.runId } : {}),
        },
      }).catch(() => undefined)
    }
  }

  const handlePoolError = async (caller: BrowserGatewayCaller, err: unknown, sessionId?: string): Promise<never> => {
    if (err instanceof BrowserPoolClientError) {
      if (err.status === 404 && sessionId !== undefined) {
        await deleteSessionRow(sessionId).catch(() => undefined)
      }
      await auditBlockedEvents(caller, err.blockedEvents)
      throw new HttpError(err.status, err.code, err.message)
    }
    throw err
  }

  const destroyTaintedSession = async (poolClient: BrowserPoolClient, sessionId: string): Promise<void> => {
    await deleteSessionRow(sessionId).catch(() => undefined)
    await poolClient.closeSession(sessionId).catch(() => undefined)
  }

  const resolveEgressPolicy = async (caller: BrowserGatewayCaller): Promise<NetworkEgressPolicy | undefined> => {
    if (caller.networkEgressPolicy !== undefined) return caller.networkEgressPolicy
    const resolved = await securityStore.effectiveClientSecurity(caller.person)
    return resolved.security.network?.egress
  }

  return {
    isConfigured(): boolean {
      return client !== undefined
    },
    async navigate(caller: BrowserGatewayCaller, body: Record<string, unknown>) {
      const poolClient = assertConfigured()
      assertCallerAllowed(caller)
      let targetUrl = typeof body['url'] === 'string' ? body['url'].trim() : ''
      if (targetUrl === '') throw new HttpError(400, 'missing_url', 'url is required')
      const requestedSessionId = typeof body['browserSessionId'] === 'string' && body['browserSessionId'].trim() !== ''
        ? body['browserSessionId'].trim()
        : undefined
      let existingOwnership: SessionOwnership | undefined
      let reservation: { readonly pendingId: string; readonly release: () => Promise<void> } | undefined
      let trackedCreate: Promise<void> | undefined
      let settleTrackedCreate: (() => void) | undefined
      if (requestedSessionId === undefined) {
        trackedCreate = new Promise<void>((resolve) => { settleTrackedCreate = resolve })
        inFlightCreates.add(trackedCreate)
      }

      try {
        if (requestedSessionId !== undefined) {
          existingOwnership = await assertSessionOwnership(requestedSessionId, caller)
        } else {
          if (shuttingDown) {
            throw new HttpError(503, 'server_shutting_down', 'Managed browser gateway is shutting down')
          }
          reservation = await reserveQuotaSlot(caller)
        }
        // Outbound hard DLP on both raw and percent-decoded URL before touching browser-pool.
        const decodedInitial = safeDecodeUrlForDlp(targetUrl)
        let decodedTarget = decodedInitial
        const outboundSlots: GatewayDlpTextSlot[] = [{
          targetType: 'browser.navigate.url',
          isHistorical: false,
          get: () => targetUrl,
          set: (next) => { targetUrl = next },
        }]
        if (decodedInitial !== targetUrl) {
          outboundSlots.push({
            targetType: 'browser.navigate.url_decoded',
            isHistorical: false,
            get: () => decodedTarget,
            set: (next) => { decodedTarget = next },
          })
        }
        await runHardDlp(caller, '/v1/browser/navigate:request', outboundSlots)
        if (decodedInitial !== targetUrl && decodedTarget !== decodedInitial) {
          throw new HttpError(403, 'dlp_blocked', 'Encoded sensitive data in URL blocked by enterprise DLP policy')
        }

        const egressPolicy = await resolveEgressPolicy(caller)
        const waitUntilRaw = body['waitUntil']
        const waitUntil = waitUntilRaw === 'load' || waitUntilRaw === 'domcontentloaded' || waitUntilRaw === 'networkidle'
          ? waitUntilRaw
          : undefined
        const timeoutMs = typeof body['timeoutMs'] === 'number' && Number.isFinite(body['timeoutMs'])
          ? Math.max(1_000, Math.min(MAX_NAVIGATE_TIMEOUT_MS, Math.floor(body['timeoutMs'])))
          : undefined

        let result: Awaited<ReturnType<BrowserPoolClient['navigate']>>
        if (requestedSessionId === undefined && reservation !== undefined) {
          if (shuttingDown) {
            throw new HttpError(503, 'server_shutting_down', 'Managed browser gateway is shutting down')
          }
          if (!(await isPendingReservationAlive(reservation.pendingId))) {
            throw new HttpError(403, 'browser_session_revoked', 'Caller session was revoked while opening browser session')
          }
          if (shuttingDown) {
            throw new HttpError(503, 'server_shutting_down', 'Managed browser gateway is shutting down')
          }
          try {
            result = await poolClient.navigate({
              url: targetUrl,
              ...(waitUntil !== undefined ? { waitUntil } : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              ...(egressPolicy !== undefined ? { egressPolicy } : {}),
            })
          } catch (err) {
            await handlePoolError(caller, err, undefined)
            throw err
          }
          if (shuttingDown) {
            await poolClient.closeSession(result.browserSessionId).catch(() => undefined)
            throw new HttpError(503, 'server_shutting_down', 'Managed browser gateway is shutting down')
          }
          const now = Date.now()
          const expiresAt = computeEffectiveExpiry(now, now, result.expiresAt, result.sessionExpiresAt)
          const promoted = await promotePendingToActive(
            reservation.pendingId,
            caller,
            result.browserSessionId,
            now,
            expiresAt,
          )
          if (!promoted) {
            await poolClient.closeSession(result.browserSessionId).catch(() => undefined)
            throw new HttpError(403, 'browser_session_revoked', 'Caller session was revoked while opening browser session')
          }
          localPendingIds.delete(reservation.pendingId)
        } else if (requestedSessionId !== undefined && existingOwnership !== undefined) {
          try {
            result = await poolClient.navigate({
              browserSessionId: requestedSessionId,
              url: targetUrl,
              ...(waitUntil !== undefined ? { waitUntil } : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              egressPolicy: egressPolicy ?? null,
            })
          } catch (err) {
            await handlePoolError(caller, err, requestedSessionId)
            throw err
          }
          await refreshSessionTtl(result.browserSessionId, existingOwnership.createdAt, result.expiresAt, result.sessionExpiresAt)
        } else {
          throw new HttpError(500, 'invalid_browser_session_state')
        }
        await auditBlockedEvents(caller, result.blockedEvents)

        // Response hard DLP on finalUrl, title, text summary, and interactive elements (text, href, selector).
        let finalUrl = result.finalUrl
        let title = result.title
        let textSummary = result.textSummary
        const elements: BrowserPoolInteractiveElement[] = result.interactiveElements.map((el) => ({ ...el }))
        const responseSlots: GatewayDlpTextSlot[] = [
          { targetType: 'browser.navigate.finalUrl', isHistorical: false, get: () => finalUrl, set: (v) => { finalUrl = v } },
          { targetType: 'browser.navigate.title', isHistorical: false, get: () => title, set: (v) => { title = v } },
          { targetType: 'browser.navigate.textSummary', isHistorical: false, get: () => textSummary, set: (v) => { textSummary = v } },
        ]
        for (let i = 0; i < elements.length; i += 1) {
          const item = elements[i]
          if (item === undefined) continue
          if (item.text !== '') {
            responseSlots.push({
              targetType: `browser.navigate.elements[${String(i)}].text`,
              isHistorical: false,
              get: () => item.text,
              set: (v) => { item.text = v },
            })
          }
          if (item.href !== undefined && item.href !== '') {
            responseSlots.push({
              targetType: `browser.navigate.elements[${String(i)}].href`,
              isHistorical: false,
              get: () => item.href ?? '',
              set: (v) => { item.href = v },
            })
          }
          if (item.selector !== '') {
            responseSlots.push({
              targetType: `browser.navigate.elements[${String(i)}].selector`,
              isHistorical: false,
              get: () => item.selector,
              set: (v) => { item.selector = v },
            })
          }
        }
        try {
          await runHardDlp(caller, '/v1/browser/navigate:response', responseSlots)
        } catch (dlpErr) {
          await destroyTaintedSession(poolClient, result.browserSessionId)
          throw dlpErr
        }

        await store.audit({
          actorType: caller.actorType,
          actorId: caller.actorId,
          action: 'browser_pool.navigate',
          target: stripUrlQueryAndFragment(result.finalUrl),
          detail: {
            browserSessionId: result.browserSessionId,
            ...(caller.deviceId !== null ? { deviceId: caller.deviceId } : {}),
            ...(caller.runId !== null ? { runId: caller.runId } : {}),
          },
        }).catch(() => undefined)

        return {
          browserSessionId: result.browserSessionId,
          finalUrl,
          title,
          textSummary,
          interactiveElements: elements,
        }
      } finally {
        if (reservation !== undefined) {
          await reservation.release()
        }
        if (trackedCreate !== undefined) {
          inFlightCreates.delete(trackedCreate)
          settleTrackedCreate?.()
        }
      }
    },
    async interact(caller: BrowserGatewayCaller, body: Record<string, unknown>) {
      const poolClient = assertConfigured()
      assertCallerAllowed(caller)
      const sessionId = typeof body['browserSessionId'] === 'string' ? body['browserSessionId'].trim() : ''
      if (sessionId === '') throw new HttpError(400, 'missing_session_id', 'browserSessionId is required')
      const ownership = await assertSessionOwnership(sessionId, caller)

      const actionRaw = typeof body['action'] === 'string' ? body['action'].trim() : ''
      if (!VALID_ACTIONS.has(actionRaw as BrowserPoolInteractAction)) {
        throw new HttpError(400, 'invalid_action', `Unsupported action: ${actionRaw}`)
      }
      const action = actionRaw as BrowserPoolInteractAction
      let inputText = typeof body['text'] === 'string' ? body['text'] : undefined
      let inputKey = typeof body['key'] === 'string' ? body['key'] : undefined

      // Outbound hard DLP on fill/type text and press key payloads.
      const outboundSlots: GatewayDlpTextSlot[] = []
      if ((action === 'fill' || action === 'type') && inputText !== undefined && inputText !== '') {
        outboundSlots.push({
          targetType: 'browser.interact.text',
          isHistorical: false,
          get: () => inputText ?? '',
          set: (v) => { inputText = v },
        })
      }
      if (action === 'press' && inputKey !== undefined && inputKey !== '') {
        outboundSlots.push({
          targetType: 'browser.interact.key',
          isHistorical: false,
          get: () => inputKey ?? '',
          set: (v) => { inputKey = v },
        })
      }
      if (outboundSlots.length > 0) {
        await runHardDlp(caller, '/v1/browser/interact:request', outboundSlots)
      }

      const egressPolicy = await resolveEgressPolicy(caller)
      let result: Awaited<ReturnType<BrowserPoolClient['interact']>>
      try {
        result = await poolClient.interact({
          browserSessionId: sessionId,
          action,
          ...(typeof body['selector'] === 'string' ? { selector: body['selector'] } : {}),
          ...(inputText !== undefined ? { text: inputText } : {}),
          ...(inputKey !== undefined ? { key: inputKey } : {}),
          ...(typeof body['deltaY'] === 'number' ? { deltaY: body['deltaY'] } : {}),
          ...(typeof body['timeoutMs'] === 'number' ? { timeoutMs: body['timeoutMs'] } : {}),
          egressPolicy: egressPolicy ?? null,
        })
      } catch (err) {
        await handlePoolError(caller, err, sessionId)
        throw err
      }
      await refreshSessionTtl(sessionId, ownership.createdAt, result.expiresAt, result.sessionExpiresAt)
      await auditBlockedEvents(caller, result.blockedEvents)

      let finalUrl = result.finalUrl
      let title = result.title
      let textSummary = result.textSummary
      try {
        await runHardDlp(caller, '/v1/browser/interact:response', [
          { targetType: 'browser.interact.finalUrl', isHistorical: false, get: () => finalUrl, set: (v) => { finalUrl = v } },
          { targetType: 'browser.interact.title', isHistorical: false, get: () => title, set: (v) => { title = v } },
          { targetType: 'browser.interact.textSummary', isHistorical: false, get: () => textSummary, set: (v) => { textSummary = v } },
        ])
      } catch (dlpErr) {
        await destroyTaintedSession(poolClient, sessionId)
        throw dlpErr
      }

      return {
        browserSessionId: result.browserSessionId,
        finalUrl,
        title,
        textSummary,
      }
    },
    async screenshot(caller: BrowserGatewayCaller, body: Record<string, unknown>) {
      const poolClient = assertConfigured()
      assertCallerAllowed(caller)
      const sessionId = typeof body['browserSessionId'] === 'string' ? body['browserSessionId'].trim() : ''
      if (sessionId === '') throw new HttpError(400, 'missing_session_id', 'browserSessionId is required')
      const ownership = await assertSessionOwnership(sessionId, caller)

      let result: Awaited<ReturnType<BrowserPoolClient['screenshot']>>
      try {
        result = await poolClient.screenshot({
          browserSessionId: sessionId,
          fullPage: body['fullPage'] === true,
        })
      } catch (err) {
        await handlePoolError(caller, err, sessionId)
        throw err
      }
      await refreshSessionTtl(sessionId, ownership.createdAt, result.expiresAt, result.sessionExpiresAt)
      await auditBlockedEvents(caller, result.blockedEvents)

      const pngBuf = Buffer.from(result.pngBase64, 'base64')
      if (pngBuf.byteLength > MAX_SCREENSHOT_BYTES) {
        throw new HttpError(413, 'screenshot_too_large', 'Screenshot exceeds maximum allowed byte size')
      }
      if (pngBuf.byteLength < 24 || !pngBuf.subarray(0, 8).equals(PNG_MAGIC)) {
        throw new HttpError(502, 'invalid_screenshot_png', 'Browser pool returned invalid PNG bytes')
      }

      let finalUrl = result.finalUrl
      let title = result.title
      try {
        await runHardDlp(caller, '/v1/browser/screenshot:response', [
          { targetType: 'browser.screenshot.finalUrl', isHistorical: false, get: () => finalUrl, set: (v) => { finalUrl = v } },
          { targetType: 'browser.screenshot.title', isHistorical: false, get: () => title, set: (v) => { title = v } },
        ])
      } catch (dlpErr) {
        await destroyTaintedSession(poolClient, sessionId)
        throw dlpErr
      }

      return {
        browserSessionId: result.browserSessionId,
        pngBase64: result.pngBase64,
        width: result.width,
        height: result.height,
        bytes: pngBuf.byteLength,
        finalUrl,
        title,
      }
    },
    async close(caller: BrowserGatewayCaller, body: Record<string, unknown>) {
      const poolClient = assertConfigured()
      assertCallerAllowed(caller)
      const sessionId = typeof body['browserSessionId'] === 'string' ? body['browserSessionId'].trim() : ''
      if (sessionId === '') throw new HttpError(400, 'missing_session_id', 'browserSessionId is required')
      await assertSessionOwnership(sessionId, caller)
      await deleteSessionRow(sessionId)
      try {
        return await poolClient.closeSession(sessionId)
      } catch (err) {
        await handlePoolError(caller, err, sessionId)
        throw err
      }
    },
    closeByUser(userId: string): Promise<number> {
      return closeByColumn('user_id', userId)
    },
    closeByDevice(deviceId: string): Promise<number> {
      return closeByColumn('device_id', deviceId)
    },
    closeByRun(runId: string): Promise<number> {
      return closeByColumn('run_id', runId)
    },
    async shutdown(): Promise<void> {
      shuttingDown = true
      clearInterval(pruneTimer)
      // Drain only local in-flight creations and clean up local pending reservations;
      // preserve active sessions in DB so rolling restarts do not disrupt peer replicas.
      while (inFlightCreates.size > 0) {
        await Promise.allSettled([...inFlightCreates])
      }
      const leftoverPending = [...localPendingIds]
      localPendingIds.clear()
      for (const pendingId of leftoverPending) {
        await deleteSessionRow(pendingId).catch(() => undefined)
      }
    },
  }
}

export type BrowserGateway = ReturnType<typeof createBrowserGateway>
