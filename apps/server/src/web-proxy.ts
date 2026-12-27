/**
 * Reverse proxy, WebSocket `upgrade` Duplex tunnel, short-lived HMAC ticket
 * signing, wake-up page coordination, and instant revocation for hosted web
 * workspaces (`/app/:workspaceId/*`).
 * Implements all 8 hard rules from Section 3.3 of the unified execution design.
 * @module @dsmatrix/server/web-proxy
 */

import { createHmac } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import type { OrchestratorClient } from '@dsmatrix/orchestrator/client'
import { WEB_TICKET_HEADER } from '@dsmatrix/protocol'
import type { Auth } from './auth.ts'
import type { ServerConfig } from './config.ts'
import { cookies, redirect, sendJson } from './http.ts'
import { pageLanguage, workspaceWakePage, type PageLanguage } from './pages.ts'
import { tenantBranding, type Store, type User } from './store.ts'
import type { WebWorkspaceRow, WebWorkspaceStore } from './web-workspace-store.ts'

export const WEB_COOKIE = 'dsmatrix_web'
const LANG_COOKIE = 'dsmatrix_lang'
const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const STRIP_REQUEST_COOKIES = new Set(['dsmatrix_console', 'dsmatrix_web', 'dsmatrix_auth_flow', 'dsmatrix_auth_aud'])
const UPGRADE_TIMEOUT_MS = 15_000
const HTTP_UPSTREAM_TIMEOUT_MS = 60_000
const MAX_UPGRADE_HEAD_BYTES = 64 * 1024

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
])

export interface WorkspaceTicketPayload {
  v: 1
  tenantId: string
  userId: string
  workspaceId: string
  sessionId: string
  iat: number
  exp: number
}

export function deriveWorkspaceTicketSecret(serverSecret: string, workspaceId: string): string {
  return createHmac('sha256', serverSecret)
    .update(`dsmatrix:web-workspace-ticket:${workspaceId}`)
    .digest('hex')
}

export function signWorkspaceTicket(secret: string, payload: WorkspaceTicketPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(encoded).digest('base64url')
  return `${encoded}.${sig}`
}

export function stripWorkspaceRequestCookies(rawHeader: string | string[] | undefined): string | undefined {
  if (rawHeader === undefined) return undefined
  const raw = Array.isArray(rawHeader) ? rawHeader.join('; ') : rawHeader
  const kept: string[] = []
  for (const part of raw.split(';')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    const eq = trimmed.indexOf('=')
    const name = (eq >= 0 ? trimmed.slice(0, eq) : trimmed).trim().toLowerCase()
    if (STRIP_REQUEST_COOKIES.has(name)) continue
    kept.push(trimmed)
  }
  return kept.length > 0 ? kept.join('; ') : undefined
}

export function rewriteSetCookieForWorkspace(rawCookie: string, workspaceId: string, secure: boolean): string | null {
  const targetPath = `/app/${encodeURIComponent(workspaceId)}/`
  const parts = rawCookie.split(';').map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return null
  const nameVal = parts[0] ?? ''
  const eq = nameVal.indexOf('=')
  const cookieName = (eq >= 0 ? nameVal.slice(0, eq) : nameVal).trim().toLowerCase()
  if (cookieName.startsWith('dsmatrix_')) return null
  const out: string[] = [nameVal]
  let hasPath = false
  let hasSecure = false
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i] ?? ''
    if (/^domain=/iu.test(part)) continue
    if (/^path=/iu.test(part)) {
      out.push(`Path=${targetPath}`)
      hasPath = true
    } else if (/^secure$/iu.test(part)) {
      hasSecure = true
      out.push('Secure')
    } else {
      out.push(part)
    }
  }
  if (!hasPath) out.push(`Path=${targetPath}`)
  if (secure && !hasSecure) out.push('Secure')
  return out.join('; ')
}

function hasUnsafeStrippedPath(strippedPath: string): boolean {
  if (!strippedPath.startsWith('/') || strippedPath.startsWith('//') || strippedPath.startsWith('/\\')) return true
  if (strippedPath.includes('\\')) return true
  const lower = strippedPath.toLowerCase()
  if (lower.includes('%2e') || lower.includes('%2f') || lower.includes('%5c')) return true
  const segments = strippedPath.split('/')
  for (const seg of segments) {
    if (seg === '..') return true
  }
  return false
}

function acceptsHtml(req: IncomingMessage): boolean {
  const accept = String(req.headers['accept'] ?? '')
  const secDest = String(req.headers['sec-fetch-dest'] ?? '')
  return secDest === 'document' || accept.includes('text/html')
}

function requestLang(req: IncomingMessage, url: URL): PageLanguage {
  const preferred = url.searchParams.get('lang') ?? cookies(req)[LANG_COOKIE]
  return pageLanguage(req.headers['accept-language'], preferred)
}

interface ActiveTunnel {
  readonly sessionId: string
  readonly userId: string
  readonly workspaceId: string
  readonly clientSocket: Duplex
  readonly upstreamSocket: Duplex
}

export interface WebProxyDeps {
  config: ServerConfig
  store: Store
  auth: Auth
  workspaceStore: WebWorkspaceStore
  orchestrator?: OrchestratorClient
  ensureWorkspaceDevice?: (userId: string, workspaceId: string) => Promise<string>
  issueWorkspaceBootstrapToken?: (userId: string, workspaceId: string) => Promise<string>
  onBroadcastRevocation?: (info: { sessionId?: string; userId?: string; workspaceId?: string }) => void
}

export function createWebProxy(deps: WebProxyDeps) {
  const { config, store, auth, workspaceStore, orchestrator } = deps
  const ticketTtlMs = config.webTicketTtlSeconds * 1000
  const getPublicUrl = (): URL => new URL(config.publicUrl)

  const inFlightWake = new Map<string, Promise<WebWorkspaceRow | undefined>>()
  const activeTunnels = new Set<ActiveTunnel>()

  function parseAppRoute(pathname: string):
    | { kind: 'root' }
    | { kind: 'no-slash'; workspaceId: string }
    | { kind: 'subpath'; workspaceId: string; strippedPath: string }
    | null {
    if (pathname === '/app' || pathname === '/app/') return { kind: 'root' }
    if (!pathname.startsWith('/app/')) return null
    const rest = pathname.slice('/app/'.length)
    const slash = rest.indexOf('/')
    if (slash < 0) {
      if (rest === '') return { kind: 'root' }
      try {
        const workspaceId = decodeURIComponent(rest)
        if (!WORKSPACE_ID_RE.test(workspaceId)) return null
        return { kind: 'no-slash', workspaceId }
      } catch {
        return null
      }
    }
    const rawId = rest.slice(0, slash)
    if (rawId === '') return null
    try {
      const workspaceId = decodeURIComponent(rawId)
      if (!WORKSPACE_ID_RE.test(workspaceId)) return null
      const strippedPath = rest.slice(slash) || '/'
      if (hasUnsafeStrippedPath(strippedPath)) return null
      return { kind: 'subpath', workspaceId, strippedPath }
    } catch {
      return null
    }
  }

  function isCrossOriginRequest(req: IncomingMessage, pubUrl: URL): boolean {
    const origin = req.headers['origin']
    if (typeof origin === 'string' && origin !== pubUrl.origin) return true
    const site = req.headers['sec-fetch-site']
    if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return true
    return false
  }

  function isInvalidHost(req: IncomingMessage, pubUrl: URL): boolean {
    const host = req.headers.host
    if (host === undefined) return false
    const raw = Array.isArray(host) ? host[0] : host
    if (typeof raw !== 'string') return true
    const trimmed = raw.trim().toLowerCase()
    return trimmed !== '' && trimmed !== pubUrl.host.toLowerCase()
  }

  async function ensureWorkspaceRunning(
    workspace: WebWorkspaceRow,
    options?: { forceVerify?: boolean },
  ): Promise<WebWorkspaceRow | undefined> {
    if (orchestrator === undefined) return workspace
    if (
      options?.forceVerify !== true
      && workspace.status === 'running'
      && workspace.internal_endpoint !== null
      && workspace.internal_endpoint !== ''
    ) {
      return workspace
    }
    const existingFlight = inFlightWake.get(workspace.id)
    if (existingFlight !== undefined) return existingFlight
    const task = (async (): Promise<WebWorkspaceRow | undefined> => {
      const owner = await store.user(workspace.user_id)
      if (owner === undefined || owner.status !== 'active' || owner.account_kind !== 'human') {
        throw new Error('workspace_owner_inactive')
      }
      const maxActive = config.orchestrator?.maxActivePerTenant ?? 50
      if (workspace.status !== 'running' && workspace.status !== 'starting') {
        const activeCount = await workspaceStore.countActiveWorkspaces()
        if (activeCount >= maxActive) {
          throw new Error('workspace_capacity_exceeded')
        }
      }
      const deviceId = workspace.device_id
      const bootstrapToken = deviceId === null && deps.issueWorkspaceBootstrapToken !== undefined
        ? await deps.issueWorkspaceBootstrapToken(workspace.user_id, workspace.id)
        : undefined
      await workspaceStore.updateWorkspace(workspace.id, {
        status: 'starting',
        ...(deviceId !== null ? { deviceId } : {}),
      })
      const ticketSecret = deriveWorkspaceTicketSecret(config.secret, workspace.id)
      const orchCfg = config.orchestrator
      const image = orchCfg?.webImage ?? 'dsmatrix-web:latest'
      const cpus = orchCfg?.defaultCpus ?? 2
      const pubUrl = getPublicUrl()
      const internalServerUrl = orchCfg?.internalServerUrl ?? pubUrl.origin
      try {
        const runtime = await orchestrator.ensure({
          tenantId: store.tenantId,
          userId: workspace.user_id,
          workspaceId: workspace.id,
          volumeRef: workspace.volume_ref,
          image,
          cpus,
          memoryLimitBytes: Number(workspace.memory_limit_bytes),
          diskQuotaBytes: Number(workspace.disk_quota_bytes),
          pidsLimit: 256,
          publicUrl: `${pubUrl.origin}/app/${encodeURIComponent(workspace.id)}/`,
          trustedHost: pubUrl.host.toLowerCase(),
          env: {
            DSMATRIX_SERVER_URL: internalServerUrl,
            DSMATRIX_TENANT_ID: store.tenantId,
            DSMATRIX_USER_ID: workspace.user_id,
            DSMATRIX_WORKSPACE_ID: workspace.id,
            DSMATRIX_WEB_TICKET_SECRET: ticketSecret,
            ...(deviceId !== null ? { DSMATRIX_DEVICE_ID: deviceId } : {}),
            ...(bootstrapToken !== undefined ? { DSMATRIX_WEB_BOOTSTRAP_TOKEN: bootstrapToken } : {}),
          },
        })
        const now = Date.now()
        return await workspaceStore.updateWorkspace(workspace.id, {
          status: runtime.status,
          internalEndpoint: runtime.internalEndpoint ?? null,
          startedAt: runtime.startedAt ?? now,
          lastActiveAt: now,
          expectedStatus: 'starting',
        }, now)
      } catch (err) {
        await workspaceStore.updateWorkspace(workspace.id, { status: 'error', expectedStatus: 'starting' })
        throw err
      }
    })().finally(() => {
      if (inFlightWake.get(workspace.id) === task) inFlightWake.delete(workspace.id)
    })
    inFlightWake.set(workspace.id, task)
    return task
  }

  async function sleepWorkspace(workspace: WebWorkspaceRow): Promise<WebWorkspaceRow | undefined> {
    revokeWorkspace(workspace.id)
    deps.onBroadcastRevocation?.({ workspaceId: workspace.id })
    const flight = inFlightWake.get(workspace.id)
    if (flight !== undefined) {
      await flight.catch(() => undefined)
    }
    if (orchestrator !== undefined) {
      await orchestrator.stop(workspace.id)
    }
    return workspaceStore.updateWorkspace(workspace.id, {
      status: 'sleeping',
      internalEndpoint: null,
      stoppedAt: Date.now(),
    })
  }

  async function removeWorkspace(workspace: WebWorkspaceRow, removeVolume = false): Promise<void> {
    revokeWorkspace(workspace.id)
    deps.onBroadcastRevocation?.({ workspaceId: workspace.id })
    const flight = inFlightWake.get(workspace.id)
    if (flight !== undefined) {
      await flight.catch(() => undefined)
    }
    if (orchestrator !== undefined) {
      await orchestrator.remove(workspace.id, { removeVolume, volumeRef: workspace.volume_ref })
    }
    await workspaceStore.deleteWorkspaceRow(workspace.id)
  }

  function activeTunnelCountForWorkspace(workspaceId: string): number {
    let count = 0
    for (const tunnel of activeTunnels) {
      if (tunnel.workspaceId === workspaceId) count += 1
    }
    return count
  }

  function destroyTunnel(tunnel: ActiveTunnel): void {
    activeTunnels.delete(tunnel)
    if (!tunnel.clientSocket.destroyed) tunnel.clientSocket.destroy()
    if (!tunnel.upstreamSocket.destroyed) tunnel.upstreamSocket.destroy()
  }

  function revokeSession(sessionId: string): void {
    for (const tunnel of [...activeTunnels]) {
      if (tunnel.sessionId === sessionId) destroyTunnel(tunnel)
    }
  }

  function revokeUser(userId: string): void {
    for (const tunnel of [...activeTunnels]) {
      if (tunnel.userId === userId) destroyTunnel(tunnel)
    }
  }

  function revokeWorkspace(workspaceId: string): void {
    for (const tunnel of [...activeTunnels]) {
      if (tunnel.workspaceId === workspaceId) destroyTunnel(tunnel)
    }
  }

  function closeAll(): void {
    for (const tunnel of [...activeTunnels]) destroyTunnel(tunnel)
  }

  function buildTicketFor(workspaceId: string, person: User, sessionId: string): string {
    const now = Date.now()
    const secret = deriveWorkspaceTicketSecret(config.secret, workspaceId)
    return signWorkspaceTicket(secret, {
      v: 1,
      tenantId: store.tenantId,
      userId: person.id,
      workspaceId,
      sessionId,
      iat: now,
      exp: now + ticketTtlMs,
    })
  }

  async function handleAppHttpRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const parsed = parseAppRoute(url.pathname)
    if (parsed === null) {
      sendJson(res, 400, { error: 'bad_request' })
      return true
    }

    const pubUrl = getPublicUrl()
    const isHttps = pubUrl.protocol === 'https:'
    const externalHost = pubUrl.host.toLowerCase()

    if (isInvalidHost(req, pubUrl)) {
      sendJson(res, 400, { error: 'invalid_host' })
      return true
    }

    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD' && isCrossOriginRequest(req, pubUrl)) {
      sendJson(res, 403, { error: 'cross_site_request' })
      return true
    }

    // Rule 2: `/app/:workspaceId` without trailing slash → 308 Permanent Redirect to `/app/:workspaceId/`
    if (parsed.kind === 'no-slash') {
      const target = `/app/${encodeURIComponent(parsed.workspaceId)}/${url.search}`
      res.writeHead(308, { location: target, 'cache-control': 'no-store' })
      res.end()
      return true
    }

    const webCookie = cookies(req)[WEB_COOKIE]
    const sessionCheck = await auth.authenticateWeb(webCookie, { touch: true })
    if (sessionCheck.status !== 'ok') {
      if (acceptsHtml(req)) {
        const returnTo = url.pathname + url.search
        redirect(res, `/v1/auth/web-login?returnTo=${encodeURIComponent(returnTo)}`)
      } else {
        sendJson(res, 401, { error: sessionCheck.code })
      }
      return true
    }

    const { person, sessionId } = sessionCheck
    const orchCfg = config.orchestrator
    const defaultMem = orchCfg?.defaultMemoryBytes ?? 2 * 1024 * 1024 * 1024
    const defaultDisk = orchCfg?.defaultDiskQuotaBytes ?? 2 * 1024 * 1024 * 1024

    if (parsed.kind === 'root') {
      const ws = await workspaceStore.getOrCreateWorkspace(person.id, {
        memoryLimitBytes: defaultMem,
        diskQuotaBytes: defaultDisk,
      })
      redirect(res, `/app/${encodeURIComponent(ws.id)}/`)
      return true
    }

    const workspace = await workspaceStore.getWorkspace(parsed.workspaceId)
    if (workspace === undefined) {
      sendJson(res, 404, { error: 'workspace_not_found' })
      return true
    }
    if (workspace.user_id !== person.id) {
      sendJson(res, 403, { error: 'workspace_forbidden' })
      return true
    }

    if (workspace.status !== 'running' || workspace.internal_endpoint === null || workspace.internal_endpoint === '') {
      if (orchestrator === undefined) {
        sendJson(res, 503, { error: 'orchestrator_not_configured' })
        return true
      }
      // Trigger asynchronous wake-up without blocking HTML wake page.
      void ensureWorkspaceRunning(workspace).catch((err: unknown) => {
        console.warn('[web-proxy] workspace wake failed:', workspace.id, err)
      })
      if (acceptsHtml(req)) {
        const lang = requestLang(req, url)
        const tenant = await store.tenant()
        const branding = tenantBranding(tenant)
        const html = workspaceWakePage({
          workspaceId: workspace.id,
          organization: tenant.name,
          ...(branding !== undefined ? { branding } : {}),
          lang,
          host: pubUrl.host,
        })
        const body = Buffer.from(html, 'utf8')
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(body.byteLength),
          'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
          'cache-control': 'no-store',
        })
        res.end(body)
      } else {
        res.setHeader('retry-after', '2')
        sendJson(res, 503, { error: 'workspace_starting', status: workspace.status })
      }
      return true
    }

    let endpointUrl: URL
    let upstreamTarget: URL
    try {
      endpointUrl = new URL(workspace.internal_endpoint)
      upstreamTarget = new URL(parsed.strippedPath + url.search, endpointUrl)
    } catch {
      sendJson(res, 502, { error: 'invalid_workspace_endpoint' })
      return true
    }
    if (upstreamTarget.origin !== endpointUrl.origin) {
      sendJson(res, 400, { error: 'invalid_workspace_path' })
      return true
    }

    void workspaceStore.touchWorkspaceActivity(workspace.id).catch(() => undefined)

    // Rule 1, 3, 6: strip `/app/:workspaceId`, forward Host, strip spoofed ticket & server auth cookies, inject signed ticket, rewrite Set-Cookie.
    const forwardHeaders: Record<string, string | string[]> = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (HOP_BY_HOP_HEADERS.has(lower)) continue
      if (lower === WEB_TICKET_HEADER) continue
      if (lower === 'x-forwarded-proto' || lower === 'x-forwarded-prefix' || lower === 'x-forwarded-for') continue
      if (lower === 'cookie') {
        const cleaned = stripWorkspaceRequestCookies(value)
        if (cleaned !== undefined) forwardHeaders['cookie'] = cleaned
        continue
      }
      forwardHeaders[lower] = value
    }
    forwardHeaders['host'] = externalHost
    forwardHeaders[WEB_TICKET_HEADER] = buildTicketFor(workspace.id, person, sessionId)
    forwardHeaders['x-forwarded-proto'] = isHttps ? 'https' : 'http'
    forwardHeaders['x-forwarded-prefix'] = `/app/${encodeURIComponent(workspace.id)}`

    await new Promise<void>((resolveProxy) => {
      let settled = false
      const done = (): void => {
        if (!settled) {
          settled = true
          resolveProxy()
        }
      }
      const upstreamReq = http.request({
        protocol: upstreamTarget.protocol,
        hostname: upstreamTarget.hostname,
        port: upstreamTarget.port,
        method: req.method,
        path: upstreamTarget.pathname + upstreamTarget.search,
        headers: forwardHeaders,
        timeout: HTTP_UPSTREAM_TIMEOUT_MS,
      }, (upstreamRes) => {
        const outHeaders: Record<string, string | string[]> = {}
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (v === undefined) continue
          const lower = k.toLowerCase()
          if (HOP_BY_HOP_HEADERS.has(lower)) continue
          if (lower === 'set-cookie') {
            const list = Array.isArray(v) ? v : [v]
            const rewritten = list
              .map((item) => rewriteSetCookieForWorkspace(item, workspace.id, isHttps))
              .filter((item): item is string => item !== null)
            if (rewritten.length > 0) outHeaders['set-cookie'] = rewritten
          } else {
            outHeaders[lower] = v
          }
        }
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
        upstreamRes.pipe(res)
        upstreamRes.once('end', done)
        upstreamRes.once('error', () => {
          if (!res.destroyed) res.destroy()
          done()
        })
      })

      upstreamReq.once('timeout', () => {
        upstreamReq.destroy(new Error('upstream_timeout'))
      })

      upstreamReq.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ECONNREFUSED') {
          void workspaceStore.updateWorkspace(workspace.id, {
            status: 'sleeping',
            internalEndpoint: null,
            expectedStatus: 'running',
          }).catch(() => undefined)
        }
        if (!res.headersSent) {
          sendJson(res, 502, { error: 'workspace_unreachable' })
        } else if (!res.destroyed) {
          res.destroy()
        }
        done()
      })
      req.once('aborted', () => {
        upstreamReq.destroy()
        done()
      })
      res.once('close', () => {
        if (!res.writableEnded) {
          upstreamReq.destroy()
          done()
        }
      })
      req.pipe(upstreamReq)
    })
    return true
  }

  function writeRawHttpReject(socket: Duplex, status: number, text: string): void {
    if (socket.destroyed) return
    const body = Buffer.from(text, 'utf8')
    socket.end([
      `HTTP/1.1 ${String(status)} ${text}`,
      'Connection: close',
      'Content-Type: text/plain; charset=utf-8',
      `Content-Length: ${String(body.byteLength)}`,
      '',
      text,
    ].join('\r\n'))
  }

  async function handleAppUpgrade(req: IncomingMessage, clientSocket: Duplex, head: Buffer): Promise<void> {
    clientSocket.pause()
    clientSocket.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.destroy()
    })

    const pubUrl = getPublicUrl()
    const isHttps = pubUrl.protocol === 'https:'
    const externalHost = pubUrl.host.toLowerCase()

    if (String(req.headers['upgrade'] ?? '').toLowerCase() !== 'websocket') {
      writeRawHttpReject(clientSocket, 400, 'Bad Request')
      return
    }
    if (isInvalidHost(req, pubUrl)) {
      writeRawHttpReject(clientSocket, 400, 'Bad Request')
      return
    }
    if (isCrossOriginRequest(req, pubUrl)) {
      writeRawHttpReject(clientSocket, 403, 'Forbidden')
      return
    }

    let url: URL
    try {
      const rawUrl = req.url ?? '/'
      if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.startsWith('/\\')) {
        writeRawHttpReject(clientSocket, 400, 'Bad Request')
        return
      }
      url = new URL(rawUrl, pubUrl.origin)
      if (url.origin !== pubUrl.origin) {
        writeRawHttpReject(clientSocket, 400, 'Bad Request')
        return
      }
    } catch {
      writeRawHttpReject(clientSocket, 400, 'Bad Request')
      return
    }

    const parsed = parseAppRoute(url.pathname)
    if (parsed === null || parsed.kind !== 'subpath') {
      writeRawHttpReject(clientSocket, 404, 'Not Found')
      return
    }

    const webCookie = cookies(req)[WEB_COOKIE]
    const sessionCheck = await auth.authenticateWeb(webCookie, { touch: true })
    if (clientSocket.destroyed) return
    if (sessionCheck.status !== 'ok') {
      writeRawHttpReject(clientSocket, 401, 'Unauthorized')
      return
    }
    const { person, sessionId } = sessionCheck
    const workspace = await workspaceStore.getWorkspace(parsed.workspaceId)
    if (clientSocket.destroyed) return
    if (workspace === undefined) {
      writeRawHttpReject(clientSocket, 404, 'Not Found')
      return
    }
    if (workspace.user_id !== person.id) {
      writeRawHttpReject(clientSocket, 403, 'Forbidden')
      return
    }
    if (workspace.status !== 'running' || workspace.internal_endpoint === null || workspace.internal_endpoint === '') {
      writeRawHttpReject(clientSocket, 503, 'Service Unavailable')
      return
    }

    let endpointUrl: URL
    let upstreamTarget: URL
    try {
      endpointUrl = new URL(workspace.internal_endpoint)
      upstreamTarget = new URL(parsed.strippedPath + url.search, endpointUrl)
    } catch {
      writeRawHttpReject(clientSocket, 502, 'Bad Gateway')
      return
    }
    if (upstreamTarget.origin !== endpointUrl.origin) {
      writeRawHttpReject(clientSocket, 400, 'Bad Request')
      return
    }

    const upstreamPort = Number(upstreamTarget.port) || (upstreamTarget.protocol === 'https:' ? 443 : 80)
    const ticket = buildTicketFor(workspace.id, person, sessionId)

    const headerLines: string[] = [
      `${(req.method ?? 'GET').toUpperCase()} ${upstreamTarget.pathname}${upstreamTarget.search} HTTP/1.1`,
      `Host: ${externalHost}`,
    ]
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue
      const lower = k.toLowerCase()
      if (lower === 'host' || lower === WEB_TICKET_HEADER) continue
      if (lower === 'x-forwarded-proto' || lower === 'x-forwarded-prefix' || lower === 'x-forwarded-for') continue
      if (lower === 'cookie') {
        const cleaned = stripWorkspaceRequestCookies(v)
        if (cleaned !== undefined) headerLines.push(`Cookie: ${cleaned}`)
        continue
      }
      const values = Array.isArray(v) ? v : [v]
      for (const item of values) {
        headerLines.push(`${k}: ${item}`)
      }
    }
    headerLines.push(`${WEB_TICKET_HEADER}: ${ticket}`)
    headerLines.push(`x-forwarded-proto: ${isHttps ? 'https' : 'http'}`)
    headerLines.push(`x-forwarded-prefix: /app/${encodeURIComponent(workspace.id)}`)
    headerLines.push('', '')

    const upstreamSocket = net.connect(upstreamPort, upstreamTarget.hostname)
    const tunnel: ActiveTunnel = {
      sessionId,
      userId: person.id,
      workspaceId: workspace.id,
      clientSocket,
      upstreamSocket,
    }
    activeTunnels.add(tunnel)

    let handshakeDone = false
    const timer = setTimeout(() => {
      if (!handshakeDone) cleanup()
    }, UPGRADE_TIMEOUT_MS)
    timer.unref()

    const cleanup = (): void => {
      clearTimeout(timer)
      destroyTunnel(tunnel)
    }
    clientSocket.once('close', cleanup)
    upstreamSocket.once('close', cleanup)
    upstreamSocket.once('error', cleanup)

    upstreamSocket.once('connect', () => {
      if (clientSocket.destroyed) {
        cleanup()
        return
      }
      upstreamSocket.write(headerLines.join('\r\n'))
      if (head.byteLength > 0) upstreamSocket.write(head)

      let headBuf = Buffer.alloc(0)
      const onUpstreamData = (chunk: Buffer): void => {
        headBuf = Buffer.concat([headBuf, chunk])
        const sepIdx = headBuf.indexOf('\r\n\r\n')
        if (sepIdx < 0) {
          if (headBuf.byteLength > MAX_UPGRADE_HEAD_BYTES) cleanup()
          return
        }
        if (sepIdx > MAX_UPGRADE_HEAD_BYTES) {
          cleanup()
          return
        }
        upstreamSocket.off('data', onUpstreamData)
        handshakeDone = true
        clearTimeout(timer)
        const rawHead = headBuf.subarray(0, sepIdx).toString('latin1')
        const remainder = headBuf.subarray(sepIdx + 4)
        const lines = rawHead.split('\r\n')
        const statusLine = lines[0] ?? ''
        const isSwitchingProtocols = /^HTTP\/1\.1\s+101(?:\s|$)/iu.test(statusLine)
        const rewrittenLines: string[] = [statusLine]
        for (let idx = 1; idx < lines.length; idx += 1) {
          const line = lines[idx] ?? ''
          const colon = line.indexOf(':')
          if (colon <= 0) {
            rewrittenLines.push(line)
            continue
          }
          const name = line.slice(0, colon).trim().toLowerCase()
          if (name === 'set-cookie') {
            const rewritten = rewriteSetCookieForWorkspace(line.slice(colon + 1).trim(), workspace.id, isHttps)
            if (rewritten !== null) rewrittenLines.push(`Set-Cookie: ${rewritten}`)
            continue
          }
          rewrittenLines.push(line)
        }
        if (!isSwitchingProtocols) {
          activeTunnels.delete(tunnel)
          clientSocket.write(rewrittenLines.join('\r\n') + '\r\n\r\n')
          if (remainder.byteLength > 0) clientSocket.write(remainder)
          clientSocket.end()
          upstreamSocket.destroy()
          return
        }
        clientSocket.write(rewrittenLines.join('\r\n') + '\r\n\r\n')
        if (remainder.byteLength > 0) clientSocket.write(remainder)
        const touch = (): void => {
          void workspaceStore.touchWorkspaceActivity(workspace.id).catch(() => undefined)
        }
        touch()
        upstreamSocket.on('data', touch)
        clientSocket.on('data', touch)
        upstreamSocket.pipe(clientSocket)
        clientSocket.pipe(upstreamSocket)
        clientSocket.resume()
      }
      upstreamSocket.on('data', onUpstreamData)
    })
  }

  return {
    parseAppRoute,
    ensureWorkspaceRunning,
    sleepWorkspace,
    removeWorkspace,
    activeTunnelCountForWorkspace,
    revokeSession,
    revokeUser,
    revokeWorkspace,
    closeAll,
    handleAppHttpRequest,
    handleAppUpgrade,
  }
}

export type WebProxy = ReturnType<typeof createWebProxy>
