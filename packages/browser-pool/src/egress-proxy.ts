import { timingSafeEqual } from 'node:crypto'
import { promises as dns } from 'node:dns'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import net, { isIP, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import {
  DEFAULT_BROWSER_POOL_PORTS,
  evaluateBrowserPoolEgressHostname,
  isPublicBrowserTargetIp,
  type NetworkEgressPolicy,
} from '@dsmatrix/security-policy'

export interface ResolvedAddress {
  address: string
  family: 4 | 6
}

export type BrowserEgressDnsLookup = (hostname: string) => Promise<readonly ResolvedAddress[]>

export type BrowserEgressTcpConnector = (target: {
  hostname: string
  port: number
  resolvedIp: string
  family: 4 | 6
}) => Socket

export interface EgressBlockedEvent {
  readonly sessionId: string
  readonly method: string
  readonly hostname: string
  readonly port: number
  readonly protocol: string
  readonly ruleId: string
  readonly reason: string
  readonly resolvedIps?: readonly string[]
  readonly at: number
}

export interface EgressProxyOptions {
  dnsLookup?: BrowserEgressDnsLookup
  connectTcp?: BrowserEgressTcpConnector
  allowedPorts?: ReadonlySet<number>
  connectTimeoutMs?: number
  tunnelIdleTimeoutMs?: number
  onBlocked?: (event: EgressBlockedEvent) => void
}

interface RegisteredSession {
  readonly secret: string
  readonly policy: NetworkEgressPolicy | undefined
  readonly blockedEvents: EgressBlockedEvent[]
}

export interface EgressProxyHandle {
  readonly port: number
  readonly proxyUrl: string
  registerSession(sessionId: string, secret: string, policy?: NetworkEgressPolicy): void
  updateSessionPolicy(sessionId: string, policy?: NetworkEgressPolicy): void
  unregisterSession(sessionId: string): void
  takeBlockedEvents(sessionId: string): EgressBlockedEvent[]
  peekBlockedEvents(sessionId: string): readonly EgressBlockedEvent[]
  close(): Promise<void>
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const MAX_BLOCKED_EVENTS_PER_SESSION = 32
const RETRYABLE_DIAL_CODES = new Set(['ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'])

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.byteLength !== bufB.byteLength) return false
  return timingSafeEqual(bufA, bufB)
}

function parseBasicProxyAuth(header: string | string[] | undefined): { username: string; password: string } | null {
  const raw = Array.isArray(header) ? header[0] : header
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!/^Basic\s+/iu.test(trimmed)) return null
  const encoded = trimmed.replace(/^Basic\s+/iu, '').trim()
  if (encoded === '') return null
  let decoded: string
  try {
    decoded = Buffer.from(encoded, 'base64').toString('utf8')
  } catch {
    return null
  }
  const colon = decoded.indexOf(':')
  if (colon <= 0) return null
  return {
    username: decoded.slice(0, colon),
    password: decoded.slice(colon + 1),
  }
}

function parseAuthority(authority: string, defaultPort: number): { hostname: string; port: number } | null {
  const trimmed = authority.trim()
  if (trimmed === '') return null
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']')
    if (close < 0) return null
    const hostname = trimmed.slice(1, close).trim()
    const rest = trimmed.slice(close + 1)
    if (rest === '') return { hostname, port: defaultPort }
    if (!rest.startsWith(':')) return null
    const port = Number(rest.slice(1))
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { hostname, port }
  }
  const colon = trimmed.lastIndexOf(':')
  if (colon < 0) return { hostname: trimmed, port: defaultPort }
  const hostname = trimmed.slice(0, colon).trim()
  const port = Number(trimmed.slice(colon + 1))
  if (hostname === '' || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { hostname, port }
}

function writeRawResponseAndDrain(socket: Duplex, status: number, statusText: string, extraHeaders: string[] = []): void {
  if (socket.destroyed) return
  const lines = [
    `HTTP/1.1 ${String(status)} ${statusText}`,
    ...extraHeaders,
    'Connection: close',
    'Content-Length: 0',
    '',
    '',
  ]
  socket.end(lines.join('\r\n'))
  const timer = setTimeout(() => {
    if (!socket.destroyed) socket.destroy()
  }, 500)
  timer.unref()
  socket.once('close', () => clearTimeout(timer))
}

async function defaultDnsLookup(hostname: string): Promise<readonly ResolvedAddress[]> {
  const records = await dns.lookup(hostname, { all: true })
  const ipv4: ResolvedAddress[] = []
  const ipv6: ResolvedAddress[] = []
  for (const rec of records) {
    if (rec.family === 4) ipv4.push({ address: rec.address, family: 4 })
    else if (rec.family === 6) ipv6.push({ address: rec.address, family: 6 })
  }
  return [...ipv4, ...ipv6]
}

export async function startEgressProxy(options: EgressProxyOptions = {}): Promise<EgressProxyHandle> {
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup
  const allowedPorts = options.allowedPorts ?? DEFAULT_BROWSER_POOL_PORTS
  const connectTimeoutMs = options.connectTimeoutMs ?? 15_000
  const tunnelIdleTimeoutMs = options.tunnelIdleTimeoutMs ?? 120_000
  const sessions = new Map<string, RegisteredSession>()
  const activeSockets = new Set<Socket | Duplex>()
  const sessionSockets = new Map<string, Set<Socket | Duplex>>()
  const socketToSession = new Map<Socket | Duplex, string>()

  const trackSocket = (socket: Socket | Duplex, sessionId?: string): void => {
    const isNew = !activeSockets.has(socket)
    activeSockets.add(socket)
    if (sessionId !== undefined) {
      const prevSession = socketToSession.get(socket)
      if (prevSession !== undefined && prevSession !== sessionId) {
        const prevSet = sessionSockets.get(prevSession)
        prevSet?.delete(socket)
        if (prevSet !== undefined && prevSet.size === 0) sessionSockets.delete(prevSession)
      }
      socketToSession.set(socket, sessionId)
      let set = sessionSockets.get(sessionId)
      if (set === undefined) {
        set = new Set<Socket | Duplex>()
        sessionSockets.set(sessionId, set)
      }
      set.add(socket)
    }
    if (isNew) {
      socket.once('close', () => {
        activeSockets.delete(socket)
        const mappedSession = socketToSession.get(socket)
        if (mappedSession !== undefined) {
          socketToSession.delete(socket)
          const set = sessionSockets.get(mappedSession)
          set?.delete(socket)
          if (set !== undefined && set.size === 0) {
            sessionSockets.delete(mappedSession)
          }
        }
      })
    }
  }

  const recordBlocked = (session: RegisteredSession, event: EgressBlockedEvent): void => {
    if (session.blockedEvents.length >= MAX_BLOCKED_EVENTS_PER_SESSION) {
      session.blockedEvents.shift()
    }
    session.blockedEvents.push(event)
    options.onBlocked?.(event)
  }

  const authenticate = (req: IncomingMessage): { ok: true; sessionId: string; session: RegisteredSession } | { ok: false; status: 407 | 403 } => {
    const rawHeader = req.headers['proxy-authorization']
    if (rawHeader === undefined) return { ok: false, status: 407 }
    const creds = parseBasicProxyAuth(rawHeader)
    if (creds === null) return { ok: false, status: 403 }
    const session = sessions.get(creds.username)
    if (session === undefined || !constantTimeEqual(creds.password, session.secret)) {
      return { ok: false, status: 403 }
    }
    return { ok: true, sessionId: creds.username, session }
  }

  const resolveAndValidateTarget = async (
    sessionId: string,
    session: RegisteredSession,
    method: string,
    hostname: string,
    protocol: string,
    port: number,
  ): Promise<{ ok: true; resolvedList: readonly ResolvedAddress[] } | { ok: false; status: 403 | 502; ruleId: string; reason: string }> => {
    const decision = evaluateBrowserPoolEgressHostname(hostname, protocol, port, session.policy, allowedPorts)
    if (decision.effect !== 'allow') {
      recordBlocked(session, {
        sessionId,
        method,
        hostname,
        port,
        protocol,
        ruleId: decision.ruleId,
        reason: decision.ruleNameEn,
        at: Date.now(),
      })
      return { ok: false, status: 403, ruleId: decision.ruleId, reason: decision.ruleNameEn }
    }

    const cleanedHost = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
    const literalFamily = isIP(cleanedHost)
    let resolvedList: readonly ResolvedAddress[]
    if (literalFamily === 4 || literalFamily === 6) {
      resolvedList = [{ address: cleanedHost, family: literalFamily }]
    } else {
      try {
        resolvedList = await dnsLookup(cleanedHost)
      } catch (err) {
        const message = err instanceof Error ? err.message : 'dns_lookup_failed'
        recordBlocked(session, {
          sessionId,
          method,
          hostname: cleanedHost,
          port,
          protocol,
          ruleId: 'network.dns-lookup-failed',
          reason: message,
          at: Date.now(),
        })
        return { ok: false, status: 502, ruleId: 'network.dns-lookup-failed', reason: message }
      }
    }

    if (resolvedList.length === 0) {
      recordBlocked(session, {
        sessionId,
        method,
        hostname: cleanedHost,
        port,
        protocol,
        ruleId: 'network.dns-empty',
        reason: 'DNS returned no addresses',
        at: Date.now(),
      })
      return { ok: false, status: 502, ruleId: 'network.dns-empty', reason: 'DNS returned no addresses' }
    }

    const allIps = resolvedList.map((entry) => entry.address)
    for (const entry of resolvedList) {
      if (!isPublicBrowserTargetIp(entry.address)) {
        recordBlocked(session, {
          sessionId,
          method,
          hostname: cleanedHost,
          port,
          protocol,
          ruleId: 'network.dns-non-public-ip',
          reason: 'Target host resolves to a restricted internal network address',
          resolvedIps: allIps,
          at: Date.now(),
        })
        return {
          ok: false,
          status: 403,
          ruleId: 'network.dns-non-public-ip',
          reason: 'Target host resolves to a restricted internal network address',
        }
      }
    }

    return { ok: true, resolvedList }
  }

  const dialSingleAddress = (hostname: string, port: number, resolved: ResolvedAddress): Socket => {
    if (options.connectTcp !== undefined) {
      return options.connectTcp({ hostname, port, resolvedIp: resolved.address, family: resolved.family })
    }
    return net.connect({ host: resolved.address, port, family: resolved.family })
  }

  // Dial verified IP list sequentially without performing any second DNS lookup.
  const connectVerifiedList = (
    hostname: string,
    port: number,
    resolvedList: readonly ResolvedAddress[],
    sessionId: string,
    isCancelled?: () => boolean,
    abortSignal?: AbortSignal,
  ): Promise<Socket> => new Promise((resolveSocket, rejectSocket) => {
    let idx = 0
    const tryNext = (lastErr?: Error): void => {
      if (!sessions.has(sessionId) || isCancelled?.() === true || abortSignal?.aborted === true) {
        rejectSocket(new Error('client_aborted'))
        return
      }
      const target = resolvedList[idx]
      if (target === undefined) {
        rejectSocket(lastErr ?? new Error('upstream_connect_failed'))
        return
      }
      idx += 1
      const sock = dialSingleAddress(hostname, port, target)
      // Track the socket before TCP connect finishes so unregisterSession immediately aborts slow dials.
      trackSocket(sock, sessionId)
      let settled = false
      const cleanupListeners = (): void => {
        clearTimeout(timer)
        sock.removeListener('connect', onConnect)
        sock.removeListener('error', onError)
        sock.removeListener('close', onClose)
        abortSignal?.removeEventListener('abort', onAbort)
      }
      const safeDestroySock = (): void => {
        if (!sock.destroyed) {
          sock.once('error', () => undefined)
          sock.destroy()
        }
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanupListeners()
        safeDestroySock()
        rejectSocket(new Error('upstream_connect_timeout'))
      }, connectTimeoutMs)
      timer.unref()

      const onConnect = (): void => {
        if (settled) return
        settled = true
        cleanupListeners()
        if (!sessions.has(sessionId) || isCancelled?.() === true || abortSignal?.aborted === true) {
          safeDestroySock()
          rejectSocket(new Error('client_aborted'))
          return
        }
        resolveSocket(sock)
      }
      const onError = (err: NodeJS.ErrnoException): void => {
        if (settled) return
        settled = true
        cleanupListeners()
        safeDestroySock()
        const code = typeof err.code === 'string' ? err.code : ''
        if (idx < resolvedList.length && RETRYABLE_DIAL_CODES.has(code)) {
          tryNext(err)
          return
        }
        rejectSocket(err)
      }
      const onClose = (): void => {
        if (settled) return
        settled = true
        cleanupListeners()
        rejectSocket(new Error('client_aborted'))
      }
      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanupListeners()
        safeDestroySock()
        rejectSocket(new Error('client_aborted'))
      }
      sock.once('connect', onConnect)
      sock.once('error', onError)
      sock.once('close', onClose)
      abortSignal?.addEventListener('abort', onAbort, { once: true })
    }
    tryNext()
  })

  const handleHttp = (req: IncomingMessage, res: ServerResponse): void => {
    req.pause()
    let cancelled = false
    const dialAbort = new AbortController()
    let activeUpstreamReq: http.ClientRequest | undefined
    const cancelHttpRequest = (): void => {
      cancelled = true
      dialAbort.abort()
      activeUpstreamReq?.destroy()
    }
    req.once('aborted', cancelHttpRequest)
    res.once('close', () => {
      if (!res.writableEnded) {
        cancelHttpRequest()
      }
    })
    void (async () => {
      const auth = authenticate(req)
      if (!auth.ok) {
        req.resume()
        if (auth.status === 407) {
          res.writeHead(407, {
            'proxy-authenticate': 'Basic realm="dsmatrix-browser-pool"',
            connection: 'close',
          })
          res.end()
          return
        }
        res.writeHead(403, { connection: 'close' })
        res.end('Forbidden')
        return
      }
      trackSocket(req.socket, auth.sessionId)

      const rawUrl = req.url ?? ''
      let parsedUrl: URL
      try {
        parsedUrl = new URL(rawUrl)
      } catch {
        req.resume()
        res.writeHead(400, { connection: 'close' })
        res.end('Bad Request')
        return
      }
      const protocol = parsedUrl.protocol.toLowerCase()
      if (protocol !== 'http:') {
        req.resume()
        res.writeHead(403, {
          'content-type': 'text/plain; charset=utf-8',
          'x-dsmatrix-egress-rule': 'network.non-http-proxy-request',
          connection: 'close',
        })
        res.end('Only http:// URLs are permitted over non-CONNECT proxy requests')
        return
      }
      const port = parsedUrl.port !== '' ? Number(parsedUrl.port) : 80
      const check = await resolveAndValidateTarget(
        auth.sessionId,
        auth.session,
        (req.method ?? 'GET').toUpperCase(),
        parsedUrl.hostname,
        protocol,
        port,
      )
      if (!check.ok) {
        req.resume()
        res.writeHead(check.status, {
          'content-type': 'text/plain; charset=utf-8',
          'x-dsmatrix-egress-rule': check.ruleId,
          connection: 'close',
        })
        res.end(check.reason)
        return
      }
      if (cancelled || res.destroyed || sessions.get(auth.sessionId) !== auth.session) {
        req.resume()
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(403, { connection: 'close' })
          res.end('Forbidden')
        }
        return
      }

      const forwardHeaders: Record<string, string | string[]> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue
        if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue
        forwardHeaders[k] = v
      }
      forwardHeaders['host'] = parsedUrl.host
      forwardHeaders['connection'] = 'close'

      let upstreamSocket: Socket
      try {
        upstreamSocket = await connectVerifiedList(
          parsedUrl.hostname,
          port,
          check.resolvedList,
          auth.sessionId,
          () => cancelled || res.destroyed || sessions.get(auth.sessionId) !== auth.session,
          dialAbort.signal,
        )
      } catch {
        req.resume()
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(502, { connection: 'close' })
          res.end('Bad Gateway')
        }
        return
      }
      if (cancelled || res.destroyed || sessions.get(auth.sessionId) !== auth.session) {
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
        req.resume()
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(403, { connection: 'close' })
          res.end('Forbidden')
        }
        return
      }

      // Omit `agent` (do not pass `agent: false`): in Node.js http.request, `agent: false` spawns a fresh
      // default Agent that ignores `createConnection` and triggers a second DNS lookup; omitting `agent`
      // while supplying `createConnection` leaves `req.agent === undefined`, bypassing `http.globalAgent`.
      const upstreamReq = http.request({
        hostname: parsedUrl.hostname,
        port,
        method: req.method ?? 'GET',
        path: parsedUrl.pathname + parsedUrl.search,
        headers: forwardHeaders,
        timeout: connectTimeoutMs,
        createConnection: () => upstreamSocket,
      }, (upstreamRes) => {
        const outHeaders: Record<string, string | string[]> = {}
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (v === undefined) continue
          if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue
          outHeaders[k] = v
        }
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
        upstreamRes.pipe(res)
        upstreamRes.once('error', () => {
          if (!res.destroyed) res.destroy()
        })
      })
      activeUpstreamReq = upstreamReq

      upstreamReq.once('timeout', () => {
        upstreamReq.destroy(new Error('upstream_timeout'))
      })
      upstreamReq.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { connection: 'close' })
          res.end('Bad Gateway')
        } else if (!res.destroyed) {
          res.destroy()
        }
      })
      if (req.readableEnded) {
        upstreamReq.end()
      } else {
        req.pipe(upstreamReq)
        req.resume()
      }
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { connection: 'close' })
        res.end('Internal Proxy Error')
      }
    })
  }

  const handleConnect = (req: IncomingMessage, clientSocket: Duplex, head: Buffer): void => {
    trackSocket(clientSocket)
    clientSocket.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.destroy()
    })

    void (async () => {
      const auth = authenticate(req)
      if (!auth.ok) {
        if (auth.status === 407) {
          writeRawResponseAndDrain(clientSocket, 407, 'Proxy Authentication Required', [
            'Proxy-Authenticate: Basic realm="dsmatrix-browser-pool"',
          ])
          return
        }
        writeRawResponseAndDrain(clientSocket, 403, 'Forbidden')
        return
      }
      trackSocket(clientSocket, auth.sessionId)

      const authority = parseAuthority(req.url ?? '', 443)
      if (authority === null) {
        writeRawResponseAndDrain(clientSocket, 400, 'Bad Request')
        return
      }
      const connectProtocol = authority.port === 443 ? 'https:' : 'http:'
      const check = await resolveAndValidateTarget(
        auth.sessionId,
        auth.session,
        'CONNECT',
        authority.hostname,
        connectProtocol,
        authority.port,
      )
      if (!check.ok) {
        writeRawResponseAndDrain(clientSocket, check.status, check.status === 403 ? 'Forbidden' : 'Bad Gateway', [
          `X-DSMatrix-Egress-Rule: ${check.ruleId}`,
        ])
        return
      }
      if (clientSocket.destroyed) return

      let upstream: Socket
      const dialAbort = new AbortController()
      const onClientCloseDuringDial = (): void => {
        dialAbort.abort()
      }
      clientSocket.once('close', onClientCloseDuringDial)
      try {
        upstream = await connectVerifiedList(
          authority.hostname,
          authority.port,
          check.resolvedList,
          auth.sessionId,
          () => clientSocket.destroyed || !sessions.has(auth.sessionId),
          dialAbort.signal,
        )
      } catch {
        clientSocket.removeListener('close', onClientCloseDuringDial)
        if (!clientSocket.destroyed) {
          writeRawResponseAndDrain(clientSocket, 502, 'Bad Gateway')
        }
        return
      }
      clientSocket.removeListener('close', onClientCloseDuringDial)

      if (clientSocket.destroyed) {
        upstream.destroy()
        return
      }

      const cleanup = (): void => {
        if (!upstream.destroyed) upstream.destroy()
        if (!clientSocket.destroyed) clientSocket.destroy()
      }
      upstream.setTimeout(tunnelIdleTimeoutMs, cleanup)
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.byteLength > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
      upstream.once('error', cleanup)
      upstream.once('close', cleanup)
      clientSocket.once('close', cleanup)
    })().catch(() => {
      if (!clientSocket.destroyed) {
        writeRawResponseAndDrain(clientSocket, 500, 'Internal Proxy Error')
      }
    })
  }

  const server = http.createServer(handleHttp)
  server.on('connect', handleConnect)

  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        rejectPort(new Error('egress proxy failed to bind ephemeral port'))
        return
      }
      resolvePort(addr.port)
    })
  })

  return {
    port,
    proxyUrl: `http://127.0.0.1:${String(port)}`,
    registerSession(sessionId, secret, policy) {
      sessions.set(sessionId, { secret, policy, blockedEvents: [] })
    },
    updateSessionPolicy(sessionId, policy) {
      const existing = sessions.get(sessionId)
      if (existing !== undefined) {
        const prevSerialized = JSON.stringify(existing.policy ?? null)
        const nextSerialized = JSON.stringify(policy ?? null)
        sessions.set(sessionId, { secret: existing.secret, policy, blockedEvents: existing.blockedEvents })
        if (prevSerialized !== nextSerialized) {
          // Tear down existing keep-alive/CONNECT tunnels so subsequent navigations & interactions enforce the updated egress policy.
          const socks = sessionSockets.get(sessionId)
          if (socks !== undefined) {
            for (const sock of [...socks]) {
              if (!sock.destroyed) sock.destroy()
            }
            sessionSockets.delete(sessionId)
          }
        }
      }
    },
    unregisterSession(sessionId) {
      sessions.delete(sessionId)
      const socks = sessionSockets.get(sessionId)
      if (socks !== undefined) {
        for (const sock of [...socks]) {
          if (!sock.destroyed) sock.destroy()
        }
        sessionSockets.delete(sessionId)
      }
    },
    takeBlockedEvents(sessionId) {
      const existing = sessions.get(sessionId)
      if (existing === undefined) return []
      return existing.blockedEvents.splice(0, existing.blockedEvents.length)
    },
    peekBlockedEvents(sessionId) {
      return sessions.get(sessionId)?.blockedEvents ?? []
    },
    async close() {
      for (const sock of [...activeSockets]) {
        if (!sock.destroyed) sock.destroy()
      }
      activeSockets.clear()
      sessionSockets.clear()
      socketToSession.clear()
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections?.()
      })
    },
  }
}
