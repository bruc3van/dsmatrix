import { timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { BrowserPoolInteractAction } from '@dsmatrix/protocol'
import type { NetworkEgressPolicy } from '@dsmatrix/security-policy'
import { BrowserPoolServiceError, type BrowserPoolManager } from './pool.ts'

const MAX_JSON_BODY_BYTES = 256 * 1024
const SESSION_ID_RE = /^bp_[0-9a-f]{24}$/u
const VALID_INTERACT_ACTIONS = new Set<BrowserPoolInteractAction>([
  'click',
  'fill',
  'type',
  'press',
  'scroll',
  'wait_for_selector',
])

export interface BrowserPoolServerConfig {
  host: string
  port: number
  token: string
}

export interface BrowserPoolServerHandle {
  readonly server: http.Server
  listen(): Promise<string>
  close(): Promise<void>
}

function sendJson(res: ServerResponse, status: number, payload: unknown, closeConnection = false): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
    ...(closeConnection ? { connection: 'close' } : {}),
  })
  res.end(body)
}

function constantTimeBearer(header: string | undefined, expected: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const provided = Buffer.from(header.slice(7), 'utf8')
  const expectedBuf = Buffer.from(expected, 'utf8')
  if (provided.byteLength !== expectedBuf.byteLength) return false
  return timingSafeEqual(provided, expectedBuf)
}

function parseOptionalStringArray(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 512) {
    throw new BrowserPoolServiceError(400, 'invalid_egress_policy', `${field} must be an array of strings`)
  }
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.length > 512) {
      throw new BrowserPoolServiceError(400, 'invalid_egress_policy', `${field} entries must be strings`)
    }
    out.push(item)
  }
  return out
}

function parseEgressPolicyInput(raw: unknown): NetworkEgressPolicy | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BrowserPoolServiceError(400, 'invalid_egress_policy', 'egressPolicy must be an object')
  }
  const obj = raw as Record<string, unknown>
  const out: NetworkEgressPolicy = {}
  const allowDomains = parseOptionalStringArray(obj['allowDomains'], 'egressPolicy.allowDomains')
  if (allowDomains !== undefined) out.allowDomains = allowDomains
  const denyDomains = parseOptionalStringArray(obj['denyDomains'], 'egressPolicy.denyDomains')
  if (denyDomains !== undefined) out.denyDomains = denyDomains
  const hostnameAllowlist = parseOptionalStringArray(obj['hostnameAllowlist'], 'egressPolicy.hostnameAllowlist')
  if (hostnameAllowlist !== undefined) out.hostnameAllowlist = hostnameAllowlist
  const intranetSuffixes = parseOptionalStringArray(obj['intranetSuffixes'], 'egressPolicy.intranetSuffixes')
  if (intranetSuffixes !== undefined) out.intranetSuffixes = intranetSuffixes
  const allowedCidrs = parseOptionalStringArray(obj['allowedCidrs'], 'egressPolicy.allowedCidrs')
  if (allowedCidrs !== undefined) out.allowedCidrs = allowedCidrs
  if (obj['remoteHttpEffect'] !== undefined) {
    if (obj['remoteHttpEffect'] !== 'allow' && obj['remoteHttpEffect'] !== 'prompt' && obj['remoteHttpEffect'] !== 'deny') {
      throw new BrowserPoolServiceError(400, 'invalid_egress_policy', 'egressPolicy.remoteHttpEffect must be allow, prompt, or deny')
    }
    out.remoteHttpEffect = obj['remoteHttpEffect']
  }
  if (obj['allowIntranetHttp'] !== undefined) {
    if (typeof obj['allowIntranetHttp'] !== 'boolean') {
      throw new BrowserPoolServiceError(400, 'invalid_egress_policy', 'egressPolicy.allowIntranetHttp must be boolean')
    }
    out.allowIntranetHttp = obj['allowIntranetHttp']
  }
  return out
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      rejectBody(err)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      total += chunk.byteLength
      if (total > MAX_JSON_BODY_BYTES) {
        req.pause()
        finishReject(new BrowserPoolServiceError(413, 'payload_too_large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') {
        resolveBody({})
        return
      }
      try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectBody(new BrowserPoolServiceError(400, 'invalid_json'))
          return
        }
        resolveBody(parsed as Record<string, unknown>)
      } catch {
        rejectBody(new BrowserPoolServiceError(400, 'invalid_json'))
      }
    })
    req.once('close', () => {
      if (!settled && !req.complete) {
        finishReject(new BrowserPoolServiceError(400, 'client_closed'))
      }
    })
    req.on('error', (err) => finishReject(err))
  })
}

function decodeSessionId(raw: string): string {
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    throw new BrowserPoolServiceError(400, 'invalid_session_id')
  }
  if (!SESSION_ID_RE.test(decoded)) {
    throw new BrowserPoolServiceError(400, 'invalid_session_id')
  }
  return decoded
}

export function createBrowserPoolServer(
  config: BrowserPoolServerConfig,
  manager: BrowserPoolManager,
): BrowserPoolServerHandle {
  if (Buffer.byteLength(config.token, 'utf8') < 32) {
    throw new Error('DSMATRIX_BROWSER_POOL_TOKEN must be at least 32 bytes')
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase()
      const url = new URL(req.url ?? '/', 'http://localhost')

      if (method === 'GET' && url.pathname === '/healthz') {
        sendJson(res, 200, {
          ok: true,
          activeSessions: manager.activeSessionCount(),
          maxSessions: manager.maxSessions,
          sessionTtlMs: manager.sessionTtlMs,
          idleTimeoutMs: manager.idleTimeoutMs,
        })
        return
      }

      if (!constantTimeBearer(req.headers.authorization, config.token)) {
        req.resume()
        sendJson(res, 401, { error: 'unauthorized' })
        return
      }

      if (method === 'POST' && url.pathname === '/v1/sessions/navigate') {
        const body = await readJsonBody(req)
        const targetUrl = typeof body['url'] === 'string' ? body['url'].trim() : ''
        if (targetUrl === '') {
          throw new BrowserPoolServiceError(400, 'missing_url', 'url is required')
        }
        const sessionId = typeof body['sessionId'] === 'string' && body['sessionId'].trim() !== ''
          ? decodeSessionId(body['sessionId'].trim())
          : undefined
        const waitUntilRaw = body['waitUntil']
        const waitUntil = waitUntilRaw === 'load' || waitUntilRaw === 'domcontentloaded' || waitUntilRaw === 'networkidle'
          ? waitUntilRaw
          : undefined
        const timeoutMs = typeof body['timeoutMs'] === 'number' && Number.isFinite(body['timeoutMs'])
          ? body['timeoutMs']
          : undefined
        const egressPolicy = parseEgressPolicyInput(body['egressPolicy'])
        const abortController = new AbortController()
        const onClose = (): void => {
          if (!res.writableEnded) abortController.abort()
        }
        res.once('close', onClose)
        try {
          const result = await manager.navigate({
            ...(sessionId !== undefined ? { sessionId } : {}),
            url: targetUrl,
            ...(waitUntil !== undefined ? { waitUntil } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(egressPolicy !== undefined ? { egressPolicy } : {}),
            signal: abortController.signal,
          })
          if (!res.destroyed && !res.writableEnded) sendJson(res, 200, result)
        } finally {
          res.off('close', onClose)
        }
        return
      }

      const interactMatch = /^\/v1\/sessions\/([^/]+)\/interact$/u.exec(url.pathname)
      if (method === 'POST' && interactMatch !== null) {
        const sessionId = decodeSessionId(interactMatch[1] ?? '')
        const body = await readJsonBody(req)
        const actionRaw = typeof body['action'] === 'string' ? body['action'].trim() : ''
        if (!VALID_INTERACT_ACTIONS.has(actionRaw as BrowserPoolInteractAction)) {
          throw new BrowserPoolServiceError(400, 'invalid_action', `Unsupported action: ${actionRaw}`)
        }
        const egressPolicy = parseEgressPolicyInput(body['egressPolicy'])
        const abortController = new AbortController()
        const onClose = (): void => {
          if (!res.writableEnded) abortController.abort()
        }
        res.once('close', onClose)
        try {
          const result = await manager.interact({
            sessionId,
            action: actionRaw as BrowserPoolInteractAction,
            ...(typeof body['selector'] === 'string' ? { selector: body['selector'] } : {}),
            ...(typeof body['text'] === 'string' ? { text: body['text'] } : {}),
            ...(typeof body['key'] === 'string' ? { key: body['key'] } : {}),
            ...(typeof body['deltaY'] === 'number' ? { deltaY: body['deltaY'] } : {}),
            ...(typeof body['timeoutMs'] === 'number' ? { timeoutMs: body['timeoutMs'] } : {}),
            ...(egressPolicy !== undefined ? { egressPolicy } : {}),
            signal: abortController.signal,
          })
          if (!res.destroyed && !res.writableEnded) sendJson(res, 200, result)
        } finally {
          res.off('close', onClose)
        }
        return
      }

      const screenshotMatch = /^\/v1\/sessions\/([^/]+)\/screenshot$/u.exec(url.pathname)
      if (method === 'POST' && screenshotMatch !== null) {
        const sessionId = decodeSessionId(screenshotMatch[1] ?? '')
        const body = await readJsonBody(req)
        const abortController = new AbortController()
        const onClose = (): void => {
          if (!res.writableEnded) abortController.abort()
        }
        res.once('close', onClose)
        try {
          const result = await manager.screenshot({
            sessionId,
            fullPage: body['fullPage'] === true,
            signal: abortController.signal,
          })
          if (!res.destroyed && !res.writableEnded) sendJson(res, 200, result)
        } finally {
          res.off('close', onClose)
        }
        return
      }

      const closeMatch = /^\/v1\/sessions\/([^/]+)$/u.exec(url.pathname)
      if (method === 'DELETE' && closeMatch !== null) {
        const sessionId = decodeSessionId(closeMatch[1] ?? '')
        const closed = await manager.closeSession(sessionId)
        sendJson(res, 200, { closed, browserSessionId: sessionId })
        return
      }

      req.resume()
      sendJson(res, 404, { error: 'not_found' })
    })().catch((err: unknown) => {
      if (res.destroyed || res.writableEnded) return
      if (err instanceof BrowserPoolServiceError) {
        if (!res.headersSent) {
          sendJson(res, err.status, {
            error: err.code,
            message: err.message,
            ...(err.blockedEvents !== undefined ? { blockedEvents: err.blockedEvents } : {}),
          }, err.status === 413)
        }
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'browser_pool_error', message })
      } else {
        res.end()
      }
    })
  })

  return {
    server,
    listen: () => new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(config.port, config.host, () => {
        const addr = server.address()
        if (addr === null || typeof addr === 'string') {
          rejectListen(new Error('unexpected browser-pool listen address'))
          return
        }
        const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host
        resolveListen(`http://${host}:${String(addr.port)}`)
      })
    }),
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeIdleConnections?.()
      })
      await manager.close()
    },
  }
}
