import { createBrowserPoolClient, BrowserPoolClientError, type BrowserPoolClient } from '@dsmatrix/browser-pool/client'
import type { BrowserPoolInteractAction, BrowserPoolInteractiveElement } from '@dsmatrix/protocol'
import type { NetworkEgressPolicy } from '@dsmatrix/security-policy'
import type { Composer } from './compose.ts'
import type { ServerConfig } from './config.ts'
import { inspectGatewaySlots, type GatewayDlpTextSlot } from './gateway-dlp.ts'
import { HttpError } from './http.ts'
import type { SecurityStore } from './security-store.ts'
import type { Store, User } from './store.ts'

const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024
const DEFAULT_IDLE_TIMEOUT_MS = 60_000
const DEFAULT_SESSION_TTL_MS = 120_000
const MAX_NAVIGATE_TIMEOUT_MS = 55_000
const POOL_CLIENT_TIMEOUT_MS = 70_000
const PRUNE_INTERVAL_MS = 15_000
const MAX_REVOCATION_GENERATIONS = 4096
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

interface SessionOwnership {
  readonly tenantId: string
  readonly ownerKey: string
  readonly userId: string
  readonly deviceId: string | null
  readonly runnerId: string | null
  readonly runId: string | null
  readonly createdAt: number
  expiresAt: number
}

export interface BrowserGatewayDeps {
  config: ServerConfig
  store: Store
  securityStore: SecurityStore
  composer: Composer
  client?: BrowserPoolClient
}

export function createBrowserGateway(deps: BrowserGatewayDeps) {
  const { config, store, securityStore } = deps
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
  const bindings = new Map<string, SessionOwnership>()
  let pendingGlobal = 0
  const pendingByOwner = new Map<string, number>()
  let shuttingDown = false
  const inFlightCreates = new Set<Promise<void>>()
  let revocationEpoch = 0
  const revocationGenerations = new Map<string, number>()

  const bumpRevocation = (key: string): void => {
    revocationEpoch += 1
    revocationGenerations.delete(key)
    revocationGenerations.set(key, revocationEpoch)
    if (revocationGenerations.size > MAX_REVOCATION_GENERATIONS) {
      const oldestKey = revocationGenerations.keys().next().value
      if (oldestKey !== undefined) revocationGenerations.delete(oldestKey)
    }
  }

  const pruneExpired = (now = Date.now()): void => {
    for (const [sid, entry] of bindings.entries()) {
      if (entry.expiresAt <= now) bindings.delete(sid)
    }
  }

  const pruneTimer = setInterval(() => {
    pruneExpired()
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

  const closeMatchingBindings = async (predicate: (entry: SessionOwnership) => boolean): Promise<number> => {
    const matchedIds: string[] = []
    for (const [sid, entry] of bindings.entries()) {
      if (predicate(entry)) matchedIds.push(sid)
    }
    if (matchedIds.length === 0) return 0
    for (const sid of matchedIds) bindings.delete(sid)
    if (client !== undefined) {
      await Promise.allSettled(matchedIds.map((sid) => client.closeSession(sid)))
    }
    return matchedIds.length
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

  const assertSessionOwnership = (sessionId: string, caller: BrowserGatewayCaller): SessionOwnership => {
    pruneExpired()
    const entry = bindings.get(sessionId)
    if (entry === undefined) {
      throw new HttpError(403, 'browser_session_forbidden', 'Browser session does not belong to this caller or has expired')
    }
    const matches = entry.tenantId === store.tenantId
      && entry.ownerKey === caller.ownerKey
      && entry.userId === caller.person.id
      && entry.deviceId === caller.deviceId
      && entry.runnerId === caller.runnerId
      && entry.runId === caller.runId
    if (!matches) {
      throw new HttpError(403, 'browser_session_forbidden', 'Cross-user or cross-run browser session access denied')
    }
    return entry
  }

  const refreshSessionTtl = (sessionId: string, poolExpiresAt?: number, poolSessionExpiresAt?: number): void => {
    const entry = bindings.get(sessionId)
    if (entry !== undefined) {
      entry.expiresAt = computeEffectiveExpiry(entry.createdAt, Date.now(), poolExpiresAt, poolSessionExpiresAt)
    }
  }

  const reserveQuotaSlot = (caller: BrowserGatewayCaller): (() => void) => {
    pruneExpired()
    if (bindings.size + pendingGlobal >= maxSessions) {
      throw new HttpError(429, 'browser_pool_quota_exceeded', 'Global browser pool concurrency quota reached')
    }
    let userCount = pendingByOwner.get(caller.ownerKey) ?? 0
    for (const entry of bindings.values()) {
      if (entry.ownerKey === caller.ownerKey) userCount += 1
    }
    if (userCount >= maxPerUser) {
      throw new HttpError(429, 'browser_pool_quota_exceeded', 'Per-user browser pool concurrency quota reached')
    }
    pendingGlobal += 1
    pendingByOwner.set(caller.ownerKey, (pendingByOwner.get(caller.ownerKey) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      pendingGlobal = Math.max(0, pendingGlobal - 1)
      const prev = pendingByOwner.get(caller.ownerKey) ?? 0
      if (prev <= 1) pendingByOwner.delete(caller.ownerKey)
      else pendingByOwner.set(caller.ownerKey, prev - 1)
    }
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
        bindings.delete(sessionId)
      }
      await auditBlockedEvents(caller, err.blockedEvents)
      throw new HttpError(err.status, err.code, err.message)
    }
    throw err
  }

  const destroyTaintedSession = async (poolClient: BrowserPoolClient, sessionId: string): Promise<void> => {
    bindings.delete(sessionId)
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
      let releaseReservation: (() => void) | undefined
      let revocationSnapshot: ReadonlyArray<readonly [string, number]> | undefined
      if (requestedSessionId !== undefined) {
        assertSessionOwnership(requestedSessionId, caller)
      } else {
        releaseReservation = reserveQuotaSlot(caller)
        const revKeys: string[] = [`user:${caller.person.id}`]
        if (caller.deviceId !== null) revKeys.push(`device:${caller.deviceId}`)
        if (caller.runId !== null) revKeys.push(`run:${caller.runId}`)
        revocationSnapshot = revKeys.map((k) => [k, revocationGenerations.get(k) ?? 0] as const)
      }
      const isCreateRevokedOrShuttingDown = (): boolean => {
        if (shuttingDown) return true
        if (revocationSnapshot === undefined) return false
        return revocationSnapshot.some(([k, prevGen]) => (revocationGenerations.get(k) ?? 0) !== prevGen)
      }

      try {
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
        if (requestedSessionId === undefined) {
          if (isCreateRevokedOrShuttingDown()) {
            throw new HttpError(
              shuttingDown ? 503 : 403,
              shuttingDown ? 'server_shutting_down' : 'browser_session_revoked',
              shuttingDown ? 'Managed browser gateway is shutting down' : 'Caller session was revoked while opening browser session',
            )
          }
          let settleTracked!: () => void
          const tracked = new Promise<void>((resolve) => { settleTracked = resolve })
          inFlightCreates.add(tracked)
          try {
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
            if (isCreateRevokedOrShuttingDown()) {
              await poolClient.closeSession(result.browserSessionId).catch(() => undefined)
              throw new HttpError(
                shuttingDown ? 503 : 403,
                shuttingDown ? 'server_shutting_down' : 'browser_session_revoked',
                shuttingDown ? 'Managed browser gateway is shutting down' : 'Caller session was revoked while opening browser session',
              )
            }
            const now = Date.now()
            bindings.set(result.browserSessionId, {
              tenantId: store.tenantId,
              ownerKey: caller.ownerKey,
              userId: caller.person.id,
              deviceId: caller.deviceId,
              runnerId: caller.runnerId,
              runId: caller.runId,
              createdAt: now,
              expiresAt: computeEffectiveExpiry(now, now, result.expiresAt, result.sessionExpiresAt),
            })
          } finally {
            inFlightCreates.delete(tracked)
            settleTracked()
          }
        } else {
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
          refreshSessionTtl(result.browserSessionId, result.expiresAt, result.sessionExpiresAt)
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
        releaseReservation?.()
      }
    },
    async interact(caller: BrowserGatewayCaller, body: Record<string, unknown>) {
      const poolClient = assertConfigured()
      assertCallerAllowed(caller)
      const sessionId = typeof body['browserSessionId'] === 'string' ? body['browserSessionId'].trim() : ''
      if (sessionId === '') throw new HttpError(400, 'missing_session_id', 'browserSessionId is required')
      assertSessionOwnership(sessionId, caller)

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
      refreshSessionTtl(sessionId, result.expiresAt, result.sessionExpiresAt)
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
      assertSessionOwnership(sessionId, caller)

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
      refreshSessionTtl(sessionId, result.expiresAt, result.sessionExpiresAt)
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
      assertSessionOwnership(sessionId, caller)
      bindings.delete(sessionId)
      try {
        return await poolClient.closeSession(sessionId)
      } catch (err) {
        await handlePoolError(caller, err, sessionId)
        throw err
      }
    },
    closeByUser(userId: string): Promise<number> {
      bumpRevocation(`user:${userId}`)
      return closeMatchingBindings((entry) => entry.userId === userId)
    },
    closeByDevice(deviceId: string): Promise<number> {
      bumpRevocation(`device:${deviceId}`)
      return closeMatchingBindings((entry) => entry.deviceId === deviceId)
    },
    closeByRun(runId: string): Promise<number> {
      bumpRevocation(`run:${runId}`)
      return closeMatchingBindings((entry) => entry.runId === runId)
    },
    async shutdown(): Promise<void> {
      shuttingDown = true
      clearInterval(pruneTimer)
      await closeMatchingBindings(() => true)
      while (inFlightCreates.size > 0) {
        await Promise.allSettled([...inFlightCreates])
      }
      await closeMatchingBindings(() => true)
      bindings.clear()
    },
  }
}

export type BrowserGateway = ReturnType<typeof createBrowserGateway>
