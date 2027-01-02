import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import type { Duplex } from 'node:stream'
import { WEB_TICKET_HEADER } from '@dsmatrix/protocol'
import type { ApprovalActor } from '../approval-store.ts'
import { cookies } from '../http.ts'
import { createReadOnlyRfbClientFilter } from './rfb-filter.ts'
import {
  deriveWorkspaceTicketSecret,
  HOP_BY_HOP_HEADERS,
  MAX_UPGRADE_HEAD_BYTES,
  parseConnectionNominatedHeaders,
  rewriteSetCookieForWorkspace,
  signUpstreamVncTicket,
  stripWorkspaceRequestCookies,
  UPGRADE_TIMEOUT_MS,
  verifyVncLaunchTicket,
  VNC_SESSION_COOKIE,
  VNC_TICKET_HEADER,
  vncSessionCookieName,
  WEB_COOKIE,
  type ActiveTunnel,
  type VncLaunchTicketPayload,
  type WebProxyDeps,
} from './tickets.ts'
import type { WebProxyWorkspaceOps } from './workspace-ops.ts'

export function sanitizeVncUpgradeResponseHead(rawHead: string): string {
  const lines = rawHead.split('\r\n')
  if (lines.length <= 1) return rawHead
  const kept: string[] = [lines[0] ?? '']
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const colon = line.indexOf(':')
    if (colon <= 0) {
      kept.push(line)
      continue
    }
    const name = line.slice(0, colon).trim().toLowerCase()
    if (name === 'set-cookie' || name === 'set-cookie2' || name.startsWith('x-dsmatrix-')) {
      continue
    }
    kept.push(line)
  }
  return kept.join('\r\n')
}

export function createUpgradeHandlers(deps: WebProxyDeps, ops: WebProxyWorkspaceOps) {
  const { config, store, auth, workspaceStore } = deps
  const {
    getPublicUrl,
    ticketTtlMs,
    activeTunnels,
    appBusinessActivity,
    WS_SESSION_TOUCH_THROTTLE_MS,
    parseAppRoute,
    isCrossOriginRequest,
    isInvalidHost,
    buildTicketFor,
    destroyTunnel,
    revokeSession,
    writeRawHttpReject,
  } = ops

  async function handleAppUpgrade(req: IncomingMessage, clientSocket: Duplex, head: Buffer): Promise<void> {
    clientSocket.pause()
    clientSocket.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.destroy()
    })

    const pubUrl = getPublicUrl()
    const isHttps = pubUrl.protocol === 'https:'
    const externalHost = pubUrl.host.toLowerCase()

    if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
      writeRawHttpReject(clientSocket, 405, 'Method Not Allowed')
      return
    }
    if (String(req.headers['upgrade'] ?? '').trim().toLowerCase() !== 'websocket') {
      writeRawHttpReject(clientSocket, 400, 'Bad Request')
      return
    }
    const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : ''
    if (wsKey === '') {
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
    if (deps.resolveWorkspacePolicy !== undefined) {
      const wsPolicy = await deps.resolveWorkspacePolicy(person)
      if (clientSocket.destroyed) return
      if (!wsPolicy.cloudExecutionEnabled) {
        writeRawHttpReject(clientSocket, 403, 'Forbidden')
        return
      }
    }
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
      `GET ${upstreamTarget.pathname}${upstreamTarget.search} HTTP/1.1`,
      `Host: ${externalHost}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
    ]
    const PROTECTED_WS_HEADERS = new Set([
      'sec-websocket-key',
      'sec-websocket-version',
      'sec-websocket-protocol',
      'sec-websocket-extensions',
    ])
    const UPGRADE_STRIP_HEADERS = new Set([
      ...HOP_BY_HOP_HEADERS,
      'host',
      'content-length',
      'expect',
      WEB_TICKET_HEADER,
      VNC_TICKET_HEADER,
      'x-forwarded-proto',
      'x-forwarded-prefix',
      'x-forwarded-for',
    ])
    for (const nominated of parseConnectionNominatedHeaders(req.headers['connection'])) {
      if (!PROTECTED_WS_HEADERS.has(nominated)) UPGRADE_STRIP_HEADERS.add(nominated)
    }
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue
      const lower = k.toLowerCase()
      if (UPGRADE_STRIP_HEADERS.has(lower)) continue
      if (/[\r\n]/u.test(k)) continue
      if (lower === 'cookie') {
        const cleaned = stripWorkspaceRequestCookies(v)
        if (cleaned !== undefined && !/[\r\n]/u.test(cleaned)) headerLines.push(`Cookie: ${cleaned}`)
        continue
      }
      const values = Array.isArray(v) ? v : [v]
      for (const item of values) {
        if (!/[\r\n]/u.test(item)) headerLines.push(`${k}: ${item}`)
      }
    }
    headerLines.push(`${WEB_TICKET_HEADER}: ${ticket}`)
    headerLines.push(`x-forwarded-proto: ${isHttps ? 'https' : 'http'}`)
    headerLines.push(`x-forwarded-prefix: /app/${encodeURIComponent(workspace.id)}`)
    headerLines.push('', '')

    const rawHost = upstreamTarget.hostname.replace(/^\[|\]$/gu, '')
    const upstreamSocket = upstreamTarget.protocol === 'https:'
      ? tls.connect({
          host: rawHost,
          port: upstreamPort,
          ...(net.isIP(rawHost) === 0 ? { servername: rawHost } : {}),
          ...(deps.config.tlsCaPem !== undefined ? { ca: deps.config.tlsCaPem } : {}),
        })
      : net.connect(upstreamPort, rawHost)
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
        const touchWebSession = (): void => {
          const nowTs = Date.now()
          if (tunnel.lastSessionTouchAt !== undefined && nowTs - tunnel.lastSessionTouchAt < WS_SESSION_TOUCH_THROTTLE_MS) {
            return
          }
          tunnel.lastSessionTouchAt = nowTs
          void auth.touchWebSessionActivity(sessionId, nowTs).then((status) => {
            if (status !== 'ok') {
              revokeSession(sessionId)
              deps.onBroadcastRevocation?.({ sessionId })
            }
          }).catch(() => undefined)
        }
        const isLikelyWsHeartbeatPayload = (chunk: Buffer): boolean => {
          if (chunk.byteLength <= 6) return true
          const opcode = (chunk[0] ?? 0) & 0x0f
          if (opcode === 0x9 || opcode === 0xa) return true
          if (opcode !== 0x1 || chunk.byteLength > 128) return false
          const masked = ((chunk[1] ?? 0) & 0x80) !== 0
          const payloadLen = (chunk[1] ?? 0) & 0x7f
          if (payloadLen >= 126) return false
          const offset = masked ? 6 : 2
          if (chunk.byteLength < offset + payloadLen) return false
          const decoded = Buffer.allocUnsafe(payloadLen)
          if (masked) {
            const mask0 = chunk[2] ?? 0
            const mask1 = chunk[3] ?? 0
            const mask2 = chunk[4] ?? 0
            const mask3 = chunk[5] ?? 0
            const masks = [mask0, mask1, mask2, mask3]
            for (let i = 0; i < payloadLen; i += 1) {
              decoded[i] = (chunk[offset + i] ?? 0) ^ (masks[i & 3] ?? 0)
            }
          } else {
            chunk.copy(decoded, 0, offset, offset + payloadLen)
          }
          const text = decoded.toString('utf8').trim()
          return /^(?:ping|pong|\{\s*"(?:type|event|method|op)"\s*:\s*"(?:ping|pong|heartbeat|keepalive)"\s*(?:,\s*"(?:ts|t|time|id)"\s*:\s*[^}]+)?\s*\})$/iu.test(text)
        }
        const touchClientFrame = (chunk: Buffer): void => {
          const opcode = (chunk[0] ?? 0) & 0x0f
          if ((opcode === 0x1 || opcode === 0x2 || opcode === 0x0) && !isLikelyWsHeartbeatPayload(chunk)) {
            appBusinessActivity.set(workspace.id, Date.now())
            touch()
            touchWebSession()
          }
        }
        const touchUpstreamFrame = (chunk: Buffer): void => {
          const opcode = (chunk[0] ?? 0) & 0x0f
          if ((opcode === 0x1 || opcode === 0x2 || opcode === 0x0) && chunk.byteLength > 64 && !isLikelyWsHeartbeatPayload(chunk)) {
            appBusinessActivity.set(workspace.id, Date.now())
            touch()
          }
        }
        touch()
        upstreamSocket.on('data', touchUpstreamFrame)
        clientSocket.on('data', touchClientFrame)
        upstreamSocket.pipe(clientSocket)
        clientSocket.pipe(upstreamSocket)
        clientSocket.resume()
      }
      upstreamSocket.on('data', onUpstreamData)
    })
  }

  async function handleVncUpgrade(req: IncomingMessage, clientSocket: Duplex, head: Buffer): Promise<void> {
    clientSocket.pause()
    clientSocket.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.destroy()
    })
    const rejectUpgrade = (status: number, reason: string): void => {
      if (!clientSocket.destroyed) {
        clientSocket.write(`HTTP/1.1 ${String(status)} ${reason}\r\nConnection: close\r\n\r\n`)
        clientSocket.destroy()
      }
    }
    if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
      rejectUpgrade(405, 'Method Not Allowed')
      return
    }
    const upgradeHeader = String(req.headers['upgrade'] ?? '').trim().toLowerCase()
    if (upgradeHeader !== 'websocket') {
      rejectUpgrade(400, 'Bad Request')
      return
    }
    const vncWsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : ''
    if (vncWsKey === '') {
      rejectUpgrade(400, 'Bad Request')
      return
    }
    const pubUrl = getPublicUrl()
    if (isInvalidHost(req, pubUrl)) {
      rejectUpgrade(400, 'Bad Request')
      return
    }
    if (isCrossOriginRequest(req, pubUrl)) {
      rejectUpgrade(403, 'Forbidden')
      return
    }
    const rawReqUrl = req.url ?? '/'
    if (!rawReqUrl.startsWith('/') || rawReqUrl.startsWith('//') || rawReqUrl.startsWith('/\\')) {
      rejectUpgrade(400, 'Bad Request')
      return
    }
    let url: URL
    try {
      url = new URL(rawReqUrl, pubUrl.origin)
    } catch {
      rejectUpgrade(400, 'Bad Request')
      return
    }
    if (url.origin !== pubUrl.origin) {
      rejectUpgrade(400, 'Bad Request')
      return
    }
    const match = /^\/v1\/computer-nodes\/([^/]+)\/vnc$/u.exec(url.pathname)
    if (match === null || match[1] === undefined) {
      rejectUpgrade(404, 'Not Found')
      return
    }
    let nodeId: string
    try {
      nodeId = decodeURIComponent(match[1])
    } catch {
      rejectUpgrade(400, 'Bad Request')
      return
    }
    const approvalStore = deps.approvalStore
    if (approvalStore === undefined) {
      rejectUpgrade(503, 'Service Unavailable')
      return
    }
    // Authenticate via short-lived HMAC launch ticket, VNC session cookie, web session, or admin console session.
    let actor: ApprovalActor | undefined
    let sessionId = ''
    let authKind: ActiveTunnel['authKind']
    let verifiedTicket: VncLaunchTicketPayload | undefined
    const requestedApprovalId = url.searchParams.get('approvalId') ?? undefined
    const reqCookies = cookies(req)
    const scopedVncCookie = requestedApprovalId !== undefined && requestedApprovalId !== ''
      ? (reqCookies[vncSessionCookieName(requestedApprovalId)] ?? '')
      : ''
    const ticketCandidates = [
      url.searchParams.get('ticket') ?? '',
      scopedVncCookie,
      reqCookies[VNC_SESSION_COOKIE] ?? '',
    ]
    for (const candidate of ticketCandidates) {
      if (candidate === '' || actor !== undefined) continue
      const parsedTicket = verifyVncLaunchTicket(config.secret, candidate)
      if (
        parsedTicket !== undefined
        && parsedTicket.tenantId === store.tenantId
        && (requestedApprovalId === undefined || parsedTicket.approvalId === requestedApprovalId)
      ) {
        const ticketPerson = await store.user(parsedTicket.userId)
        if (ticketPerson !== undefined && ticketPerson.status === 'active') {
          actor = deps.resolvePersonActor !== undefined
            ? await deps.resolvePersonActor(ticketPerson)
            : { userId: ticketPerson.id, isAuditor: ticketPerson.role === 'auditor' }
          sessionId = `vnc-ticket:${parsedTicket.approvalId}:${ticketPerson.id}`
          authKind = 'ticket'
          verifiedTicket = parsedTicket
        }
      }
    }
    if (actor === undefined) {
      const webToken = reqCookies[WEB_COOKIE]
      if (webToken !== undefined && webToken !== '') {
        const sessionCheck = await auth.authenticateWeb(webToken, { touch: true })
        if (sessionCheck.status === 'ok') {
          const { person } = sessionCheck
          sessionId = sessionCheck.sessionId
          authKind = 'web'
          actor = deps.resolvePersonActor !== undefined
            ? await deps.resolvePersonActor(person)
            : { userId: person.id, isAuditor: person.role === 'auditor' }
        }
      }
    }
    if (actor === undefined && deps.resolveAdminActor !== undefined) {
      const resolvedAdmin = await deps.resolveAdminActor(req)
      if (resolvedAdmin !== undefined) {
        actor = resolvedAdmin.actor
        sessionId = resolvedAdmin.sessionId
        authKind = 'admin'
      }
    }
    if (clientSocket.destroyed) return
    if (actor === undefined) {
      rejectUpgrade(401, 'Unauthorized')
      return
    }
    if (actor.isAuditor === true) {
      rejectUpgrade(403, 'Forbidden')
      return
    }
    const workspace = await workspaceStore.getWorkspaceByDevice(nodeId) ?? await workspaceStore.getWorkspace(nodeId)
    if (clientSocket.destroyed) return
    if (
      workspace === undefined
      || workspace.workspace_kind !== 'virtual_desktop'
      || workspace.status !== 'running'
      || workspace.device_id === null
      || workspace.vnc_internal_endpoint === null
      || workspace.vnc_internal_endpoint === undefined
      || workspace.vnc_internal_endpoint === ''
    ) {
      rejectUpgrade(403, 'Forbidden')
      return
    }
    const targetDeviceId = workspace.device_id
    if (verifiedTicket !== undefined && verifiedTicket.deviceId !== targetDeviceId) {
      rejectUpgrade(403, 'Forbidden')
      return
    }
    const effectiveApprovalId = requestedApprovalId ?? verifiedTicket?.approvalId
    const approval = await approvalStore.findActiveTakeoverForDevice(targetDeviceId, effectiveApprovalId)
    if (clientSocket.destroyed) return
    if (
      approval === undefined
      || approval.user_id !== workspace.user_id
      || approval.device_id !== workspace.device_id
    ) {
      rejectUpgrade(403, 'Forbidden')
      return
    }
    const runTriggeredBy = approval.run_id !== null && deps.getRunTriggeredBy !== undefined
      ? await deps.getRunTriggeredBy(approval.run_id)
      : null
    const subjectAccountKind = await approvalStore.getSubjectAccountKind(approval.user_id)
    if (clientSocket.destroyed) return
    if (!approvalStore.canAccessTakeoverVnc(approval, subjectAccountKind, runTriggeredBy, actor)) {
      rejectUpgrade(403, 'Forbidden')
      return
    }
    const canDecide = approvalStore.canDecideApproval(approval, subjectAccountKind, actor, 'resume')
    let vncUrl: URL
    try {
      vncUrl = new URL(workspace.vnc_internal_endpoint)
    } catch {
      rejectUpgrade(502, 'Bad Gateway')
      return
    }
    const vncPort = Number(vncUrl.port || (vncUrl.protocol === 'https:' ? 443 : 80))
    let auditDisconnected = false
    let connected = false
    const recordDisconnect = (reason: string): void => {
      if (!connected || auditDisconnected) return
      auditDisconnected = true
      void store.audit({
        actorType: actor.isAdmin ? 'admin' : 'user',
        actorId: actor.userId,
        action: 'takeover.vnc_disconnected',
        target: approval.id,
        detail: { workspaceId: workspace.id, deviceId: targetDeviceId, runId: approval.run_id ?? '', reason },
      }).catch(() => undefined)
    }
    const tunnel: ActiveTunnel = {
      sessionId,
      userId: actor.userId,
      workspaceId: workspace.id,
      approvalId: approval.id,
      kind: 'vnc',
      ...(authKind !== undefined ? { authKind } : {}),
      clientSocket,
      upstreamSocket: null,
      onDestroyed: () => {
        void workspaceStore.touchGuiActivity(workspace.id, Date.now(), true).catch(() => undefined)
        recordDisconnect('closed_or_revoked')
      },
    }
    activeTunnels.add(tunnel)

    // Re-check approval state after registering the tunnel to close the TOCTOU window,
    // before opening the upstream TCP socket so 'connect'/'error' listeners attach synchronously.
    const rechecked = await approvalStore.findActiveTakeoverForDevice(targetDeviceId, approval.id)
    const rawRemainingMs = rechecked !== undefined ? Number(rechecked.expires_at) - Date.now() : 0
    if (rechecked === undefined || rawRemainingMs <= 0 || clientSocket.destroyed || !activeTunnels.has(tunnel)) {
      activeTunnels.delete(tunnel)
      rejectUpgrade(403, 'Forbidden')
      return
    }

    const vncHost = vncUrl.hostname.replace(/^\[|\]$/gu, '')
    const upstreamSocket = net.connect(vncPort, vncHost)
    tunnel.upstreamSocket = upstreamSocket

    let handshakeDone = false
    const handshakeTimer = setTimeout(() => {
      if (!handshakeDone) {
        clearTimeout(expireTimer)
        destroyTunnel(tunnel)
      }
    }, UPGRADE_TIMEOUT_MS)
    handshakeTimer.unref()

    const expireTimer = setTimeout(() => {
      clearTimeout(handshakeTimer)
      recordDisconnect('expired')
      destroyTunnel(tunnel)
    }, rawRemainingMs)
    expireTimer.unref()

    const cleanup = (): void => {
      clearTimeout(handshakeTimer)
      clearTimeout(expireTimer)
      destroyTunnel(tunnel)
    }
    clientSocket.once('close', cleanup)
    upstreamSocket.once('close', cleanup)
    upstreamSocket.once('error', (err: NodeJS.ErrnoException) => {
      if (!handshakeDone) {
        console.warn('[web-proxy:vnc-upgrade] upstream connect failed', {
          workspaceId: workspace.id,
          host: vncHost,
          port: vncPort,
          code: err?.code ?? 'UNKNOWN',
        })
        clearTimeout(handshakeTimer)
        clearTimeout(expireTimer)
        activeTunnels.delete(tunnel)
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
        writeRawHttpReject(clientSocket, 502, 'Bad Gateway')
        return
      }
      cleanup()
    })

    const nowMs = Date.now()
    const upstreamVncTicket = signUpstreamVncTicket(
      deriveWorkspaceTicketSecret(config.secret, workspace.id),
      {
        v: 1,
        purpose: 'vnc',
        jti: randomBytes(16).toString('base64url'),
        tenantId: store.tenantId,
        workspaceId: workspace.id,
        approvalId: approval.id,
        iat: nowMs,
        exp: Math.min(Number(approval.expires_at), nowMs + Math.max(ticketTtlMs, 60_000)),
      },
    )
    const headerLines = [
      'GET / HTTP/1.1',
      `Host: ${vncUrl.host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `${VNC_TICKET_HEADER}: ${upstreamVncTicket}`,
    ]
    for (const key of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol']) {
      const val = req.headers[key]
      if (typeof val === 'string') {
        const trimmed = val.trim()
        if (trimmed !== '' && !/[\r\n]/u.test(trimmed)) headerLines.push(`${key}: ${trimmed}`)
      }
    }
    headerLines.push('', '')

    upstreamSocket.once('connect', () => {
      if (clientSocket.destroyed) {
        cleanup()
        return
      }
      upstreamSocket.write(headerLines.join('\r\n'))
      if (canDecide && head.byteLength > 0) upstreamSocket.write(head)

      let headBuf = Buffer.alloc(0)
      const onData = (chunk: Buffer): void => {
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
        upstreamSocket.off('data', onData)
        upstreamSocket.pause()
        handshakeDone = true
        clearTimeout(handshakeTimer)
        const rawHead = headBuf.subarray(0, sepIdx).toString('latin1')
        const safeHead = sanitizeVncUpgradeResponseHead(rawHead)
        const remainder = headBuf.subarray(sepIdx + 4)
        const statusLine = rawHead.split('\r\n')[0] ?? ''
        if (!/^HTTP\/1\.1\s+101(?:\s|$)/iu.test(statusLine)) {
          activeTunnels.delete(tunnel)
          clearTimeout(expireTimer)
          clientSocket.write(safeHead + '\r\n\r\n')
          if (remainder.byteLength > 0) clientSocket.write(remainder)
          clientSocket.end()
          upstreamSocket.destroy()
          return
        }
        void approvalStore.findActiveTakeoverForDevice(targetDeviceId, approval.id).then((stillActive) => {
          if (stillActive === undefined || clientSocket.destroyed || !activeTunnels.has(tunnel)) {
            cleanup()
            return
          }
          connected = true
          void store.audit({
            actorType: actor.isAdmin ? 'admin' : 'user',
            actorId: actor.userId,
            action: 'takeover.vnc_connected',
            target: approval.id,
            detail: { workspaceId: workspace.id, deviceId: targetDeviceId, runId: approval.run_id ?? '', readOnly: !canDecide },
          }).catch(() => undefined)
          clientSocket.write(safeHead + '\r\n\r\n')
          if (remainder.byteLength > 0) clientSocket.write(remainder)
          const touchGui = (): void => {
            void workspaceStore.touchGuiActivity(workspace.id).catch(() => undefined)
          }
          void workspaceStore.touchGuiActivity(workspace.id, Date.now(), true).catch(() => undefined)
          upstreamSocket.on('data', touchGui)
          upstreamSocket.pipe(clientSocket)
          if (canDecide) {
            clientSocket.on('data', touchGui)
            clientSocket.pipe(upstreamSocket)
            upstreamSocket.resume()
            clientSocket.resume()
          } else {
            const filterClientChunk = createReadOnlyRfbClientFilter(upstreamSocket, cleanup, touchGui, clientSocket)
            clientSocket.on('data', filterClientChunk)
            upstreamSocket.resume()
            clientSocket.resume()
            if (head.byteLength > 0) filterClientChunk(head)
          }
        }, () => {
          cleanup()
        })
      }
      upstreamSocket.on('data', onData)
    })
  }

  return { handleAppUpgrade, handleVncUpgrade }
}
