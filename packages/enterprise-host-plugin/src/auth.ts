/**
 * `auth` sub-module for `@dsmatrix/plugin-enterprise-host`.
 *
 * Aligns with upstream `@deepseek-ai/dsh-host-authentication-token`,
 * `@deepseek-ai/dsh-client-connection`, `@deepseek-ai/dsh-host-webserver`, and
 * `@deepseek-ai/dsh-device-hub`:
 * - `proxy-ticket` mode: validates reverse-proxy-injected `X-DSMatrix-Ticket`
 *   on `'webserver/request'`, issues an `HttpOnly; SameSite=Lax` session cookie
 *   and calls `await next()` so first-hop `/` returns 200 without extra redirects.
 * - `cli-local` mode: exchanges one-shot `/?ticket=...` on `'webserver/request'`,
 *   issues the session cookie and redirects `303 See Other` to `./`.
 * - Synchronous `connection.authentication.register({ authenticate })` checks
 *   the session cookie and falls back to first-hop `x-dsmatrix-ticket` in pure
 *   memory, reuses one `{ principal: { kind: 'owner' } }` `PeerScope` per
 *   `sessionId`, and calls `deviceHub.bindLogin` once per Peer with a stable ID.
 * - Tracks upgraded `Duplex` sockets via `'webserver/upgrade'` and performs
 *   instant `peer.dispose()` + forced socket destroy on revocation.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'
import type {
  ConnectionAuthRegistryLike,
  ConnectionServiceLike,
  ConnectionTrustRequestLike,
  DeviceHubLike,
  EnterpriseHostAuthConfig,
  HostContextLike,
  PeerScopeLike,
  WebServerLike,
} from './types.ts'

const DEFAULT_COOKIE_NAME = 'dsh_enterprise_session'
const DEFAULT_COOKIE_MAX_AGE_S = 86_400
const DEFAULT_CLOSE_TIMEOUT_MS = 3_000
const TICKET_HEADER = 'x-dsmatrix-ticket'

export interface VerifiedTicketClaims {
  v: 1
  tenantId: string
  userId: string
  workspaceId: string
  sessionId: string
  iat: number
  exp: number
}

interface SessionCookieClaims {
  v: 1
  sessionId: string
  userId: string
  workspaceId: string
  iat: number
  exp: number
}

interface ActiveSessionPeer {
  readonly sessionId: string
  readonly loginId: string
  readonly peer: PeerScopeLike
  readonly sockets: Set<Duplex>
  boundHub: DeviceHubLike | undefined
  expMs: number | undefined
  expTimer: ReturnType<typeof setTimeout> | undefined
  closing: boolean
}

export interface EnterpriseAuthHandle {
  revokeSession(sessionId: string): Promise<void>
  cleanup(): Promise<void>
}

function constantTimeStrEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.byteLength !== bufB.byteLength) return false
  return timingSafeEqual(bufA, bufB)
}

function stableUuidFromSession(sessionId: string): string {
  const hex = createHash('sha256').update(`dsmatrix:peer-login:${sessionId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function verifyWorkspaceTicket(
  rawTicket: string | undefined,
  secret: string,
  expected: { tenantId?: string; userId?: string; workspaceId?: string },
  now = Date.now(),
): VerifiedTicketClaims | undefined {
  if (typeof rawTicket !== 'string' || secret === '') return undefined
  const dot = rawTicket.indexOf('.')
  if (dot <= 0 || dot === rawTicket.length - 1) return undefined
  const encoded = rawTicket.slice(0, dot)
  const sig = rawTicket.slice(dot + 1)
  const expectedSig = createHmac('sha256', secret).update(encoded).digest('base64url')
  if (!constantTimeStrEqual(sig, expectedSig)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch (_badTicketJson) {
    // Reject malformed ticket payload.
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  if (
    rec['v'] !== 1
    || typeof rec['tenantId'] !== 'string' || rec['tenantId'] === ''
    || typeof rec['userId'] !== 'string' || rec['userId'] === ''
    || typeof rec['workspaceId'] !== 'string'
    || typeof rec['sessionId'] !== 'string' || rec['sessionId'] === ''
    || typeof rec['iat'] !== 'number'
    || typeof rec['exp'] !== 'number'
  ) {
    return undefined
  }
  if (rec['exp'] <= now) return undefined
  if (expected.tenantId !== undefined && rec['tenantId'] !== expected.tenantId) return undefined
  if (expected.userId !== undefined && rec['userId'] !== expected.userId) return undefined
  if (expected.workspaceId !== undefined && rec['workspaceId'] !== expected.workspaceId) return undefined
  return {
    v: 1,
    tenantId: rec['tenantId'],
    userId: rec['userId'],
    workspaceId: rec['workspaceId'],
    sessionId: rec['sessionId'],
    iat: rec['iat'],
    exp: rec['exp'],
  }
}

export function signEnterpriseSessionCookie(secret: string, claims: SessionCookieClaims): string {
  const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(`cookie:${encoded}`).digest('base64url')
  return `${encoded}.${sig}`
}

export function verifyEnterpriseSessionCookie(
  rawValue: string | undefined,
  secret: string,
  expected: { userId?: string; workspaceId?: string },
  now = Date.now(),
): SessionCookieClaims | undefined {
  if (typeof rawValue !== 'string' || secret === '') return undefined
  const dot = rawValue.indexOf('.')
  if (dot <= 0 || dot === rawValue.length - 1) return undefined
  const encoded = rawValue.slice(0, dot)
  const sig = rawValue.slice(dot + 1)
  const expectedSig = createHmac('sha256', secret).update(`cookie:${encoded}`).digest('base64url')
  if (!constantTimeStrEqual(sig, expectedSig)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch (_badCookieJson) {
    // Reject malformed session cookie.
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  if (
    rec['v'] !== 1
    || typeof rec['sessionId'] !== 'string' || rec['sessionId'] === ''
    || typeof rec['userId'] !== 'string' || rec['userId'] === ''
    || typeof rec['workspaceId'] !== 'string'
    || typeof rec['exp'] !== 'number'
  ) {
    return undefined
  }
  if (rec['exp'] <= now) return undefined
  if (expected.userId !== undefined && rec['userId'] !== expected.userId) return undefined
  if (expected.workspaceId !== undefined && rec['workspaceId'] !== expected.workspaceId) return undefined
  const iat = typeof rec['iat'] === 'number' && Number.isFinite(rec['iat']) ? rec['iat'] : 0
  return {
    v: 1,
    sessionId: rec['sessionId'],
    userId: rec['userId'],
    workspaceId: rec['workspaceId'],
    iat,
    exp: rec['exp'],
  }
}

function readHeader(
  headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
  name: string,
): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined
  }
  const lower = name.toLowerCase()
  const val = headers[lower] ?? headers[name]
  if (Array.isArray(val)) return val[0]
  return typeof val === 'string' ? val : undefined
}

function parseCookieValue(cookieHeader: string | undefined, cookieName: string): string | undefined {
  if (cookieHeader === undefined || cookieHeader === '') return undefined
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    if (part.slice(0, eq).trim() === cookieName) {
      return part.slice(eq + 1).trim()
    }
  }
  return undefined
}

function appendSetCookie(res: ServerResponse, cookieLine: string): void {
  const prev = res.getHeader('set-cookie')
  if (prev === undefined) {
    res.setHeader('Set-Cookie', cookieLine)
  } else if (Array.isArray(prev)) {
    res.setHeader('Set-Cookie', [...prev, cookieLine])
  } else {
    res.setHeader('Set-Cookie', [String(prev), cookieLine])
  }
}

function safeGet<T>(ctx: HostContextLike, key: string): T | undefined {
  if (typeof ctx.get === 'function') return ctx.get(key) as T | undefined
  return (ctx as Record<string, unknown>)[key] as T | undefined
}

function disposeResource(resource: unknown): Promise<void> | void {
  if (typeof resource === 'function') {
    const out = (resource as () => unknown)()
    return out instanceof Promise ? out.then(() => undefined) : undefined
  }
  if (resource !== null && typeof resource === 'object' && 'dispose' in resource) {
    const fn = (resource as { dispose?: unknown }).dispose
    if (typeof fn === 'function') {
      const out = fn.call(resource)
      return out instanceof Promise ? out.then(() => undefined) : undefined
    }
  }
  return undefined
}

export function attachAuthModule(ctx: HostContextLike, config: EnterpriseHostAuthConfig): EnterpriseAuthHandle {
  if (config.enabled === false) {
    return {
      revokeSession: async () => undefined,
      cleanup: async () => undefined,
    }
  }

  const secret = config.ticketSecret?.trim()
    || (config.ticketSecretEnv !== undefined ? process.env[config.ticketSecretEnv]?.trim() : undefined)
    || process.env['DSMATRIX_WEB_TICKET_SECRET']?.trim()
    || ''
  const baseCookieName = config.cookieName ?? DEFAULT_COOKIE_NAME
  const cookieNameForHost = (hostHeader: string | undefined): string => {
    if (config.mode !== 'cli-local' || config.cookieName !== undefined) return baseCookieName
    const clean = (hostHeader ?? '').trim().toLowerCase()
    if (clean === '') return baseCookieName
    const tag = createHash('sha256').update(clean).digest('hex').slice(0, 8)
    return `${baseCookieName}_${tag}`
  }
  const cookieMaxAgeSeconds = config.cookieMaxAgeSeconds ?? DEFAULT_COOKIE_MAX_AGE_S
  const closeTimeoutMs = config.logoutCloseTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS
  const expected = {
    ...(config.expectedTenantId !== undefined ? { tenantId: config.expectedTenantId } : {}),
    ...(config.expectedUserId !== undefined ? { userId: config.expectedUserId } : {}),
    ...(config.expectedWorkspaceId !== undefined ? { workspaceId: config.expectedWorkspaceId } : {}),
  }

  const sessions = new Map<string, ActiveSessionPeer>()
  const peerToSession = new WeakMap<PeerScopeLike, ActiveSessionPeer>()
  const revokedSessions = new Map<string, number>()
  const usedOneShotTickets = new Map<string, number>()
  const disposers: Array<() => Promise<void> | void> = []
  let revokedAllBefore = 0
  let disposed = false
  let bridgeReq: http.ClientRequest | undefined
  let bridgeReconnectTimer: ReturnType<typeof setTimeout> | undefined
  let loaderReadyTimer: ReturnType<typeof setTimeout> | undefined
  let loaderSettled = true

  // In proxy-ticket mode, hold HTTP readiness at 503 until Cordis finishes booting all
  // initial services (workspace-controller, session, api-gateway, workbench-plugin) so
  // orchestrator probes do not route browsers onto a half-initialized workspace host.
  if (config.mode === 'proxy-ticket') {
    const loader = safeGet<{ await?: () => Promise<void> }>(ctx, 'loader')
    if (typeof loader?.await === 'function') {
      loaderSettled = false
      const markLoaderSettled = (): void => {
        loaderSettled = true
        if (loaderReadyTimer !== undefined) {
          clearTimeout(loaderReadyTimer)
          loaderReadyTimer = undefined
        }
      }
      loaderReadyTimer = setTimeout(markLoaderSettled, 15_000)
      loaderReadyTimer.unref()
      void Promise.resolve(loader.await()).then(markLoaderSettled, markLoaderSettled)
    }
  }

  const pruneMaps = (now: number): void => {
    for (const [sid, until] of revokedSessions) {
      if (until <= now) revokedSessions.delete(sid)
    }
    for (const [hash, until] of usedOneShotTickets) {
      if (until <= now) usedOneShotTickets.delete(hash)
    }
  }

  const isRevoked = (sessionId: string, now = Date.now(), iat?: number): boolean => {
    if (revokedAllBefore > 0 && iat !== undefined && iat <= revokedAllBefore) return true
    const until = revokedSessions.get(sessionId)
    if (until === undefined) return false
    if (until <= now) {
      revokedSessions.delete(sessionId)
      return false
    }
    return true
  }

  const buildSetCookieHeader = (name: string, claims: SessionCookieClaims, secure: boolean): string => {
    const val = signEnterpriseSessionCookie(secret, claims)
    const sameSite = config.mode === 'cli-local' ? 'Strict' : 'Lax'
    return `${name}=${val}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${String(cookieMaxAgeSeconds)}${secure ? '; Secure' : ''}`
  }

  const isSecureRequest = (req: IncomingMessage, webServer?: WebServerLike): boolean => {
    if (webServer?.protocol === 'https:') return true
    if (config.mode === 'cli-local') return false
    const proto = readHeader(req.headers, 'x-forwarded-proto')
    return proto === 'https'
  }

  const bindPeerToHubOnce = (entry: ActiveSessionPeer, secure: boolean): void => {
    if (entry.closing || entry.peer.signal.aborted) return
    const hub = safeGet<DeviceHubLike>(ctx, 'deviceHub')
    if (hub === undefined || typeof hub.bindLogin !== 'function') return
    if (entry.boundHub === hub) return
    entry.boundHub = hub
    try {
      hub.bindLogin(entry.peer, {
        id: entry.loginId,
        kind: 'browser',
        secure,
        loginAt: Date.now(),
      })
    } catch (_hubBindErr) {
      entry.boundHub = undefined
    }
  }

  const disposeSessionPeer = async (sessionId: string, expectedEntry?: ActiveSessionPeer): Promise<void> => {
    const entry = sessions.get(sessionId)
    if (entry === undefined || entry.closing) return
    if (expectedEntry !== undefined && entry !== expectedEntry) return
    entry.closing = true
    if (entry.expTimer !== undefined) {
      clearTimeout(entry.expTimer)
      entry.expTimer = undefined
    }
    sessions.delete(sessionId)
    let forceTimer: ReturnType<typeof setTimeout> | undefined
    if (entry.sockets.size > 0) {
      forceTimer = setTimeout(() => {
        for (const sock of [...entry.sockets]) {
          if (!sock.destroyed) sock.destroy()
        }
        entry.sockets.clear()
      }, closeTimeoutMs)
      forceTimer.unref()
    }
    try {
      await entry.peer.dispose()
    } catch (_disposeErr) {
      // Ensure half-open sockets still close even if peer.dispose rejects.
    }
    if (entry.sockets.size === 0 && forceTimer !== undefined) {
      clearTimeout(forceTimer)
    }
  }

  const scheduleExpiry = (entry: ActiveSessionPeer, expMs: number): void => {
    if (!Number.isFinite(expMs)) return
    if (entry.expMs !== undefined && expMs <= entry.expMs) return
    if (entry.expTimer !== undefined) clearTimeout(entry.expTimer)
    entry.expMs = expMs
    const arm = (): void => {
      if (entry.closing || entry.peer.signal.aborted || entry.expMs === undefined) return
      const remaining = entry.expMs - Date.now()
      if (remaining <= 0) {
        // Natural expiry disposes the Peer without blacklisting sessionId so renewed credentials can re-admit.
        void disposeSessionPeer(entry.sessionId, entry)
        return
      }
      entry.expTimer = setTimeout(arm, Math.min(remaining, 2_147_483_647))
      entry.expTimer.unref()
    }
    arm()
  }

  const admitSessionSync = (
    conn: ConnectionServiceLike,
    sessionId: string,
    secure: boolean,
    expMs?: number,
    iatMs?: number,
  ): PeerScopeLike | undefined => {
    const now = Date.now()
    if (disposed || isRevoked(sessionId, now, iatMs)) return undefined
    if (expMs !== undefined && Number.isFinite(expMs) && expMs <= now) return undefined
    const existing = sessions.get(sessionId)
    if (existing !== undefined && !existing.closing && !existing.peer.signal.aborted) {
      if (expMs !== undefined) scheduleExpiry(existing, expMs)
      bindPeerToHubOnce(existing, secure)
      return existing.peer
    }
    const peer = conn.createPeer({ principal: { kind: 'owner' } })
    const entry: ActiveSessionPeer = {
      sessionId,
      loginId: stableUuidFromSession(sessionId),
      peer,
      sockets: new Set(),
      boundHub: undefined,
      expMs: undefined,
      expTimer: undefined,
      closing: false,
    }
    sessions.set(sessionId, entry)
    peerToSession.set(peer, entry)
    if (expMs !== undefined) scheduleExpiry(entry, expMs)
    peer.signal.addEventListener('abort', () => {
      if (entry.expTimer !== undefined) {
        clearTimeout(entry.expTimer)
        entry.expTimer = undefined
      }
      if (sessions.get(sessionId) === entry) sessions.delete(sessionId)
    }, { once: true })
    bindPeerToHubOnce(entry, secure)
    return peer
  }

  const revokeSession = async (sessionId: string): Promise<void> => {
    const now = Date.now()
    pruneMaps(now)
    revokedSessions.set(sessionId, now + Math.max(cookieMaxAgeSeconds * 1000, 3_600_000))
    await disposeSessionPeer(sessionId)
  }

  const mountConnectionAuth = (targetCtx: HostContextLike): (() => Promise<void> | void) => {
    const conn = safeGet<ConnectionServiceLike>(targetCtx, 'connection')
    const authReg = safeGet<ConnectionAuthRegistryLike>(targetCtx, 'connection:authentication')
      ?? safeGet<ConnectionAuthRegistryLike>(targetCtx, 'connection.authentication')
    if (conn === undefined || authReg === undefined || typeof authReg.register !== 'function') {
      return () => undefined
    }
    return authReg.register({
      authenticate(request: ConnectionTrustRequestLike): PeerScopeLike | undefined {
        if (disposed || request.signal?.aborted || request.socket?.destroyed || secret === '') return undefined
        const now = Date.now()
        const isHttpsServer = safeGet<WebServerLike>(targetCtx, 'webServer')?.protocol === 'https:'
        const secure = isHttpsServer || (config.mode !== 'cli-local' && readHeader(request.headers, 'x-forwarded-proto') === 'https')
        const hostHeader = readHeader(request.headers, 'host')
        const cookieVal = parseCookieValue(readHeader(request.headers, 'cookie'), cookieNameForHost(hostHeader))
        const cookieClaims = verifyEnterpriseSessionCookie(cookieVal, secret, expected, now)
        if (cookieClaims !== undefined && !isRevoked(cookieClaims.sessionId, now, cookieClaims.iat)) {
          return admitSessionSync(conn, cookieClaims.sessionId, secure, cookieClaims.exp, cookieClaims.iat)
        }
        // First-hop proxy request carries X-DSMatrix-Ticket before browser sends back Set-Cookie.
        if (config.mode === 'proxy-ticket') {
          const ticketHeader = readHeader(request.headers, TICKET_HEADER)
          const ticketClaims = verifyWorkspaceTicket(ticketHeader, secret, expected, now)
          if (ticketClaims !== undefined && !isRevoked(ticketClaims.sessionId, now, ticketClaims.iat)) {
            // The ticket TTL only bounds the reverse-proxy hop; align Peer lifetime with the minted session cookie.
            return admitSessionSync(conn, ticketClaims.sessionId, secure, now + cookieMaxAgeSeconds * 1000, ticketClaims.iat)
          }
        }
        return undefined
      },
    })
  }

  const mountWebHooks = (webCtx: HostContextLike): (() => void) => {
    const webDisposers: Array<() => void> = []
    const webServer = safeGet<WebServerLike>(webCtx, 'webServer')
    if (typeof webCtx.on === 'function') {
      const unsubReq = webCtx.on('webserver/request', async (...args: unknown[]) => {
        const req = args[0] as IncomingMessage
        const res = args[1] as ServerResponse
        const next = args[2] as () => Promise<void>
        if (disposed || req.socket?.destroyed || res.destroyed || secret === '') {
          await next()
          return
        }
        const now = Date.now()
        pruneMaps(now)
        const secure = isSecureRequest(req, webServer)
        const hostHeader = readHeader(req.headers, 'host')
        const activeCookieName = cookieNameForHost(hostHeader)
        const url = new URL(req.url ?? '/', 'http://dsh.invalid')

        if (config.mode === 'proxy-ticket' && !loaderSettled) {
          res.writeHead(503, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'Retry-After': '1',
            Connection: 'close',
          })
          res.end('workspace starting')
          return
        }

        if (config.mode === 'proxy-ticket') {
          const ticketRaw = readHeader(req.headers, TICKET_HEADER)
          const claims = verifyWorkspaceTicket(ticketRaw, secret, expected, now)
          if (claims !== undefined && !isRevoked(claims.sessionId, now, claims.iat)) {
            const existingCookie = verifyEnterpriseSessionCookie(
              parseCookieValue(readHeader(req.headers, 'cookie'), activeCookieName),
              secret,
              expected,
              now,
            )
            if (existingCookie === undefined || existingCookie.sessionId !== claims.sessionId) {
              const cookieLine = buildSetCookieHeader(activeCookieName, {
                v: 1,
                sessionId: claims.sessionId,
                userId: claims.userId,
                workspaceId: claims.workspaceId,
                iat: now,
                exp: now + cookieMaxAgeSeconds * 1000,
              }, secure)
              const origWriteHead = res.writeHead.bind(res)
              let cookieApplied = false
              const wrappedWriteHead = (
                statusCode: number,
                statusMessageOrHeaders?: string | http.OutgoingHttpHeaders | http.OutgoingHttpHeader[],
                maybeHeaders?: http.OutgoingHttpHeaders | http.OutgoingHttpHeader[],
              ): ServerResponse => {
                if (!cookieApplied && statusCode < 400) {
                  cookieApplied = true
                  const statusMessage = typeof statusMessageOrHeaders === 'string' ? statusMessageOrHeaders : undefined
                  const explicitHeaders = typeof statusMessageOrHeaders === 'object' && statusMessageOrHeaders !== null
                    ? statusMessageOrHeaders
                    : maybeHeaders
                  if (explicitHeaders !== undefined && !Array.isArray(explicitHeaders)) {
                    const existingKey = Object.keys(explicitHeaders).find((k) => k.toLowerCase() === 'set-cookie')
                    const merged: http.OutgoingHttpHeaders = { ...explicitHeaders }
                    if (existingKey !== undefined) {
                      const prevVal = merged[existingKey]
                      merged[existingKey] = Array.isArray(prevVal)
                        ? [...prevVal.map(String), cookieLine]
                        : prevVal !== undefined
                          ? [String(prevVal), cookieLine]
                          : cookieLine
                    } else {
                      merged['Set-Cookie'] = cookieLine
                    }
                    return statusMessage !== undefined
                      ? origWriteHead(statusCode, statusMessage, merged)
                      : origWriteHead(statusCode, merged)
                  }
                  appendSetCookie(res, cookieLine)
                }
                if (typeof statusMessageOrHeaders === 'string') {
                  return maybeHeaders !== undefined
                    ? origWriteHead(statusCode, statusMessageOrHeaders, maybeHeaders)
                    : origWriteHead(statusCode, statusMessageOrHeaders)
                }
                if (statusMessageOrHeaders !== undefined) {
                  return origWriteHead(statusCode, statusMessageOrHeaders)
                }
                return origWriteHead(statusCode)
              }
              res.writeHead = wrappedWriteHead as typeof res.writeHead
            }
          }
          await next()
          return
        }

        // cli-local mode: strict GET-only single one-shot URL ?ticket= exchange with 303 redirect to `./`.
        if (url.pathname === '/' && url.searchParams.has('ticket')) {
          if ((req.method ?? 'GET').toUpperCase() !== 'GET' || url.searchParams.getAll('ticket').length !== 1) {
            res.writeHead(400, { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
            res.end('bad_request')
            return
          }
          const originHeader = readHeader(req.headers, 'origin')
          if (originHeader !== undefined && hostHeader !== undefined) {
            try {
              if (new URL(originHeader).host.toLowerCase() !== hostHeader.trim().toLowerCase()) {
                res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
                res.end('访问来源校验未通过，请重新运行 dsmatrix web 获取最新入口链接。\nRequest origin check failed. Re-run `dsmatrix web` to get a fresh entry URL.')
                return
              }
            } catch {
              res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
              res.end('访问来源校验未通过，请重新运行 dsmatrix web 获取最新入口链接。\nRequest origin check failed. Re-run `dsmatrix web` to get a fresh entry URL.')
              return
            }
          }
          const rawTicket = url.searchParams.get('ticket') ?? ''
          const ticketHash = createHash('sha256').update(rawTicket).digest('hex')
          const claims = !usedOneShotTickets.has(ticketHash)
            ? verifyWorkspaceTicket(rawTicket, secret, expected, now)
            : undefined
          if (claims !== undefined && !isRevoked(claims.sessionId, now, claims.iat)) {
            usedOneShotTickets.set(ticketHash, claims.exp)
            appendSetCookie(res, buildSetCookieHeader(activeCookieName, {
              v: 1,
              sessionId: claims.sessionId,
              userId: claims.userId,
              workspaceId: claims.workspaceId,
              iat: now,
              exp: now + cookieMaxAgeSeconds * 1000,
            }, secure))
            res.writeHead(303, { Location: './', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
            res.end()
            return
          }
          res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
          res.end('登录链接无效或已过期，请重新运行 dsmatrix web 获取新的入口链接或重新登录。\nThis sign-in link is invalid or has expired. Re-run `dsmatrix web` or sign in again.')
          return
        }

        await next()
      })
      if (typeof unsubReq === 'function') webDisposers.push(unsubReq)

      const unsubUpgrade = webCtx.on('webserver/upgrade', async (...args: unknown[]) => {
        const socket = args[1] as Duplex
        const peer = args[3] as PeerScopeLike | undefined
        const next = args[4] as () => Promise<void>
        const entry = peer !== undefined ? peerToSession.get(peer) : undefined
        if (entry === undefined) {
          await next()
          return
        }
        if (entry.closing || entry.peer.signal.aborted || isRevoked(entry.sessionId)) {
          if (!socket.destroyed) socket.destroy()
          return
        }
        const onPeerAbort = (): void => {
          if (!socket.destroyed) socket.destroy()
        }
        entry.peer.signal.addEventListener('abort', onPeerAbort, { once: true })
        entry.sockets.add(socket)
        socket.once('close', () => {
          entry.peer.signal.removeEventListener('abort', onPeerAbort)
          entry.sockets.delete(socket)
        })
        await next()
      })
      if (typeof unsubUpgrade === 'function') webDisposers.push(unsubUpgrade)
    }
    return () => {
      for (const fn of webDisposers.reverse()) fn()
    }
  }

  if (typeof ctx.inject === 'function') {
    const connFork = ctx.inject(['connection', 'connection:authentication'], (c) => mountConnectionAuth(c))
    disposers.push(() => disposeResource(connFork))
    const webFork = ctx.inject(['webServer'], (w) => mountWebHooks(w))
    disposers.push(() => disposeResource(webFork))
    const hubFork = ctx.inject(['deviceHub'], () => {
      for (const entry of sessions.values()) {
        bindPeerToHubOnce(entry, safeGet<WebServerLike>(ctx, 'webServer')?.protocol === 'https:')
      }
      return undefined
    })
    disposers.push(() => disposeResource(hubFork))
  } else {
    disposers.push(mountConnectionAuth(ctx))
    disposers.push(mountWebHooks(ctx))
  }

  // Subscribe to parent local control bridge SSE stream for instant session revocations.
  const bridgeSocket = config.bridgeSocket?.trim() || process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET']?.trim()
  const bridgeToken = config.bridgeToken?.trim() || process.env['DSH_PRO_CONTROL_BRIDGE_TOKEN']?.trim()
  if (bridgeSocket !== undefined && bridgeSocket !== '' && bridgeToken !== undefined && bridgeToken !== '') {
    const connectRevocationStream = (): void => {
      if (disposed) return
      const isHttpUrl = bridgeSocket.startsWith('http://') || bridgeSocket.startsWith('https://')
      const isHttpsUrl = bridgeSocket.startsWith('https://')
      const reqOpts: http.RequestOptions = isHttpUrl
        ? (() => {
            const target = new URL('/revocations', bridgeSocket)
            return {
              protocol: target.protocol,
              hostname: target.hostname,
              port: target.port,
              path: target.pathname + target.search,
              method: 'GET',
              headers: { authorization: `Bearer ${bridgeToken}`, accept: 'text/event-stream' },
            }
          })()
        : {
            socketPath: bridgeSocket,
            path: '/revocations',
            method: 'GET',
            headers: { authorization: `Bearer ${bridgeToken}`, accept: 'text/event-stream' },
          }
      const requester = isHttpsUrl ? https.request : http.request
      const req = requester(reqOpts, (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          scheduleReconnect()
          return
        }
        let buffer = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          buffer += chunk
          let idx = buffer.indexOf('\n\n')
          while (idx >= 0) {
            const block = buffer.slice(0, idx)
            buffer = buffer.slice(idx + 2)
            for (const line of block.split('\n')) {
              if (!line.startsWith('data:')) continue
              const raw = line.slice(5).trim()
              if (raw === '') continue
              let parsed: { sessionId?: unknown; all?: unknown } | undefined
              try {
                parsed = JSON.parse(raw) as { sessionId?: unknown; all?: unknown }
              } catch (_badSseJson) {
                // Ignore malformed SSE event payload.
              }
              if (parsed === undefined) continue
              if (parsed.all === true) {
                revokedAllBefore = Date.now()
                for (const sid of [...sessions.keys()]) void revokeSession(sid)
              } else if (typeof parsed.sessionId === 'string' && parsed.sessionId !== '') {
                void revokeSession(parsed.sessionId)
              }
            }
            idx = buffer.indexOf('\n\n')
          }
        })
        res.once('end', scheduleReconnect)
        res.once('error', scheduleReconnect)
      })
      req.once('error', scheduleReconnect)
      req.end()
      bridgeReq = req
    }

    const scheduleReconnect = (): void => {
      if (disposed || bridgeReconnectTimer !== undefined) return
      bridgeReconnectTimer = setTimeout(() => {
        bridgeReconnectTimer = undefined
        connectRevocationStream()
      }, config.revokePollIntervalMs ?? 2_000)
      bridgeReconnectTimer.unref()
    }

    connectRevocationStream()
  }

  return {
    revokeSession,
    async cleanup() {
      disposed = true
      if (loaderReadyTimer !== undefined) {
        clearTimeout(loaderReadyTimer)
        loaderReadyTimer = undefined
      }
      if (bridgeReconnectTimer !== undefined) {
        clearTimeout(bridgeReconnectTimer)
        bridgeReconnectTimer = undefined
      }
      if (bridgeReq !== undefined) {
        bridgeReq.destroy()
        bridgeReq = undefined
      }
      for (const sid of [...sessions.keys()]) {
        await disposeSessionPeer(sid)
      }
      for (const fn of disposers.reverse()) {
        await fn()
      }
    },
  }
}
