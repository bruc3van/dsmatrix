/**
 * Reverse proxy, WebSocket `upgrade` Duplex tunnel, short-lived HMAC ticket
 * signing, wake-up page coordination, and instant revocation for hosted web
 * workspaces (`/app/:workspaceId/*`).
 * Implements all 8 hard rules from Section 3.3 of the unified execution design.
 * @module @dsmatrix/server/web-proxy
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import type { OrchestratorClient } from '@dsmatrix/orchestrator/client'
import { WEB_TICKET_HEADER } from '@dsmatrix/protocol'
import type { ApprovalActor, ApprovalStore } from './approval-store.ts'
import type { Auth } from './auth.ts'
import type { ServerConfig } from './config.ts'
import { cookies, redirect, sendHtml, sendJson } from './http.ts'
import { messagePage, pageLanguage, workspaceForbiddenPage, workspaceWakePage, type PageLanguage } from './pages.ts'
import { tenantBranding, type Store, type User } from './store.ts'
import { resolveWorkspaceTierSpec, type WebWorkspaceRow, type WebWorkspaceStore } from './web-workspace-store.ts'

export const WEB_COOKIE = 'dsmatrix_web'
export const VNC_SESSION_COOKIE = 'dsmatrix_vnc'
const AUTH_REQUIRED_HEADER = 'x-dsmatrix-auth-required'
const WORKSPACE_STATUS_HEADER = 'x-dsmatrix-workspace-status'
const LANG_COOKIE = 'dsmatrix_lang'
const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const STRIP_REQUEST_COOKIES = new Set(['dsmatrix_console', 'dsmatrix_web', 'dsmatrix_vnc', 'dsmatrix_auth_flow', 'dsmatrix_auth_aud'])
const UPGRADE_TIMEOUT_MS = 15_000
const HTTP_UPSTREAM_TIMEOUT_MS = 60_000
const MAX_UPGRADE_HEAD_BYTES = 64 * 1024
const WAKE_ERROR_TTL_MS = 120_000
const MAX_WS_FRAME_BYTES = 16 * 1024 * 1024
const MAX_WS_QUEUE_BYTES = MAX_WS_FRAME_BYTES + 14
const MAX_RFB_BUFFER_BYTES = 4 * 1024 * 1024
const RFB_3_8_VERSION = Buffer.from('RFB 003.008\n', 'ascii')

export function vncSessionCookieName(approvalId: string): string {
  const safeApprovalId = approvalId.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 64)
  return safeApprovalId !== '' ? `${VNC_SESSION_COOKIE}_${safeApprovalId}` : VNC_SESSION_COOKIE
}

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

export const VNC_TICKET_HEADER = 'x-dsmatrix-vnc-ticket'

export interface VncLaunchTicketPayload {
  v: 1
  tenantId: string
  userId: string
  deviceId: string
  approvalId: string
  iat: number
  exp: number
}

export interface UpstreamVncTicketPayload {
  v: 1
  purpose: 'vnc'
  jti: string
  tenantId: string
  workspaceId: string
  approvalId: string
  iat: number
  exp: number
}

export function deriveVncLaunchTicketSecret(serverSecret: string): string {
  return createHmac('sha256', serverSecret)
    .update('dsmatrix:vnc-launch-ticket')
    .digest('hex')
}

export function signVncLaunchTicket(serverSecret: string, payload: VncLaunchTicketPayload): string {
  const secret = deriveVncLaunchTicketSecret(serverSecret)
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(encoded).digest('base64url')
  return `${encoded}.${sig}`
}

export function verifyVncLaunchTicket(
  serverSecret: string,
  token: string,
  now = Date.now(),
): VncLaunchTicketPayload | undefined {
  const dot = token.indexOf('.')
  if (dot <= 0 || dot >= token.length - 1) return undefined
  const encoded = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  const secret = deriveVncLaunchTicketSecret(serverSecret)
  const expected = createHmac('sha256', secret).update(encoded).digest('base64url')
  const a = Buffer.from(sig, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.byteLength !== b.byteLength || !timingSafeEqual(a, b)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  if (rec['v'] !== 1) return undefined
  if (
    typeof rec['tenantId'] !== 'string'
    || typeof rec['userId'] !== 'string'
    || typeof rec['deviceId'] !== 'string'
    || typeof rec['approvalId'] !== 'string'
    || typeof rec['iat'] !== 'number'
    || typeof rec['exp'] !== 'number'
  ) {
    return undefined
  }
  if (rec['exp'] <= now) return undefined
  return {
    v: 1,
    tenantId: rec['tenantId'],
    userId: rec['userId'],
    deviceId: rec['deviceId'],
    approvalId: rec['approvalId'],
    iat: rec['iat'],
    exp: rec['exp'],
  }
}

export function signUpstreamVncTicket(secret: string, payload: UpstreamVncTicketPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(`vnc:${encoded}`).digest('base64url')
  return `${encoded}.${sig}`
}

export function deriveWorkspaceStateKey(serverSecret: string, workspaceId: string): string {
  return createHmac('sha256', serverSecret)
    .update(`dsmatrix:web-workspace-state-key:${workspaceId}`)
    .digest('hex')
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
    if (STRIP_REQUEST_COOKIES.has(name) || name.startsWith(`${VNC_SESSION_COOKIE}_`)) continue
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
  readonly approvalId?: string
  readonly kind?: 'app' | 'vnc'
  readonly clientSocket: Duplex
  upstreamSocket: Duplex | null
  lastSessionTouchAt?: number
  readonly onDestroyed?: () => void
}

export interface WebProxyDeps {
  config: ServerConfig
  store: Store
  auth: Auth
  workspaceStore: WebWorkspaceStore
  approvalStore?: ApprovalStore
  orchestrator?: OrchestratorClient
  resolveWorkspacePolicy?: (person: User) => Promise<import('@dsmatrix/protocol').DesiredWorkspacePolicy>
  runWithWorkspaceQuotaLock?: <T>(work: () => Promise<T>) => Promise<T>
  issueWorkspaceBootstrapToken?: (userId: string, workspaceId: string) => Promise<string>
  onBroadcastRevocation?: (info: { sessionId?: string; userId?: string; workspaceId?: string; approvalId?: string }) => void
  resolveAdminActor?: (req: IncomingMessage) => Promise<{ actor: ApprovalActor; sessionId: string } | undefined>
  resolvePersonActor?: (person: User) => Promise<ApprovalActor>
  getRunTriggeredBy?: (runId: string) => Promise<string | null>
  sessionSweepIntervalMs?: number
}

function writeMaskedWsBinaryFrame(socket: Duplex, payload: Buffer): boolean {
  if (socket.destroyed || payload.byteLength === 0) return true
  const len = payload.byteLength
  let headerLen = 2
  if (len >= 65_536) headerLen = 10
  else if (len >= 126) headerLen = 4
  const mask = randomBytes(4)
  const frame = Buffer.allocUnsafe(headerLen + 4 + len)
  frame[0] = 0x82
  if (len < 126) {
    frame[1] = 0x80 | len
  } else if (len < 65_536) {
    frame[1] = 0x80 | 126
    frame.writeUInt16BE(len, 2)
  } else {
    frame[1] = 0x80 | 127
    frame.writeBigUInt64BE(BigInt(len), 2)
  }
  mask.copy(frame, headerLen)
  const payloadOffset = headerLen + 4
  for (let i = 0; i < len; i += 1) {
    frame[payloadOffset + i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0)
  }
  return socket.write(frame)
}

const MAX_READONLY_VNC_BACKLOG_BYTES = 4 * 1024 * 1024

function createReadOnlyRfbClientFilter(
  upstreamSocket: Duplex,
  onProtocolError: () => void,
  onForwardedFrame?: () => void,
  clientSocket?: Duplex,
): (chunk: Buffer) => void {
  let drainAttached = false
  const handleBackpressure = (ok: boolean): void => {
    if (upstreamSocket.writableLength > MAX_READONLY_VNC_BACKLOG_BYTES) {
      fail()
      return
    }
    if (!ok && clientSocket !== undefined && !clientSocket.destroyed && !drainAttached) {
      drainAttached = true
      clientSocket.pause()
      upstreamSocket.once('drain', () => {
        drainAttached = false
        if (!failed && !clientSocket.destroyed) clientSocket.resume()
      })
    }
  }
  let wsQueue: Buffer[] = []
  let wsQueueBytes = 0
  let rfbBuf: Buffer = Buffer.alloc(0)
  let stage: 'version' | 'security' | 'client-init' | 'normal' = 'version'
  let failed = false

  const fail = (): void => {
    if (failed) return
    failed = true
    wsQueue = []
    wsQueueBytes = 0
    rfbBuf = Buffer.alloc(0)
    onProtocolError()
  }

  const peekWsBytes = (length: number): Buffer => {
    const first = wsQueue[0]
    if (first !== undefined && first.byteLength >= length) {
      return first.subarray(0, length)
    }
    const out = Buffer.allocUnsafe(length)
    let copied = 0
    for (const part of wsQueue) {
      const need = length - copied
      if (need <= 0) break
      const take = Math.min(part.byteLength, need)
      part.copy(out, copied, 0, take)
      copied += take
    }
    return out
  }

  const takeWsBytes = (length: number): Buffer => {
    const first = wsQueue[0]
    if (first !== undefined && first.byteLength >= length) {
      wsQueueBytes -= length
      if (first.byteLength === length) {
        wsQueue.shift()
        return first
      }
      const out = first.subarray(0, length)
      wsQueue[0] = first.subarray(length)
      return out
    }
    const out = Buffer.allocUnsafe(length)
    let copied = 0
    while (copied < length && wsQueue.length > 0) {
      const head = wsQueue[0] as Buffer
      const need = length - copied
      if (head.byteLength <= need) {
        head.copy(out, copied, 0, head.byteLength)
        copied += head.byteLength
        wsQueue.shift()
      } else {
        head.copy(out, copied, 0, need)
        wsQueue[0] = head.subarray(need)
        copied += need
      }
    }
    wsQueueBytes -= copied
    return out
  }

  const forwardRfb = (msg: Buffer): void => {
    handleBackpressure(writeMaskedWsBinaryFrame(upstreamSocket, msg))
    onForwardedFrame?.()
  }

  const processRfb = (): void => {
    while (!failed) {
      if (stage === 'version') {
        if (rfbBuf.byteLength < 12) return
        const msg = rfbBuf.subarray(0, 12)
        if (!msg.equals(RFB_3_8_VERSION)) {
          fail()
          return
        }
        rfbBuf = rfbBuf.subarray(12)
        forwardRfb(msg)
        stage = 'security'
        continue
      }
      if (stage === 'security') {
        if (rfbBuf.byteLength < 1) return
        const secType = rfbBuf[0]
        if (secType !== 1) {
          fail()
          return
        }
        const msg = rfbBuf.subarray(0, 1)
        rfbBuf = rfbBuf.subarray(1)
        forwardRfb(msg)
        stage = 'client-init'
        continue
      }
      if (stage === 'client-init') {
        if (rfbBuf.byteLength < 1) return
        const sharedFlag = rfbBuf[0]
        if (sharedFlag !== 0x00 && sharedFlag !== 0x01) {
          fail()
          return
        }
        const msg = rfbBuf.subarray(0, 1)
        rfbBuf = rfbBuf.subarray(1)
        forwardRfb(msg)
        stage = 'normal'
        continue
      }
      if (rfbBuf.byteLength < 1) return
      const msgType = rfbBuf[0]
      if (msgType === 0) {
        // SetPixelFormat (20 bytes)
        if (rfbBuf.byteLength < 20) return
        const msg = rfbBuf.subarray(0, 20)
        rfbBuf = rfbBuf.subarray(20)
        forwardRfb(msg)
      } else if (msgType === 2) {
        // SetEncodings (4 + 4 * count bytes)
        if (rfbBuf.byteLength < 4) return
        const count = rfbBuf.readUInt16BE(2)
        if (count > 1024) {
          fail()
          return
        }
        const total = 4 + count * 4
        if (rfbBuf.byteLength < total) return
        const msg = rfbBuf.subarray(0, total)
        rfbBuf = rfbBuf.subarray(total)
        forwardRfb(msg)
      } else if (msgType === 3) {
        // FramebufferUpdateRequest (10 bytes)
        if (rfbBuf.byteLength < 10) return
        const msg = rfbBuf.subarray(0, 10)
        rfbBuf = rfbBuf.subarray(10)
        forwardRfb(msg)
      } else if (msgType === 4) {
        // KeyEvent (8 bytes) — dropped in read-only mode
        if (rfbBuf.byteLength < 8) return
        rfbBuf = rfbBuf.subarray(8)
      } else if (msgType === 5) {
        // PointerEvent (6 bytes) — dropped in read-only mode
        if (rfbBuf.byteLength < 6) return
        rfbBuf = rfbBuf.subarray(6)
      } else if (msgType === 6) {
        // ClientCutText (8 + len bytes) — dropped in read-only mode
        if (rfbBuf.byteLength < 8) return
        const len = rfbBuf.readUInt32BE(4)
        if (len > MAX_RFB_BUFFER_BYTES) {
          fail()
          return
        }
        const total = 8 + len
        if (rfbBuf.byteLength < total) return
        rfbBuf = rfbBuf.subarray(total)
      } else {
        fail()
        return
      }
    }
  }

  return (chunk: Buffer): void => {
    if (failed || chunk.byteLength === 0) return
    if (wsQueueBytes + chunk.byteLength > MAX_WS_QUEUE_BYTES) {
      fail()
      return
    }
    wsQueue.push(chunk)
    wsQueueBytes += chunk.byteLength
    while (!failed && wsQueueBytes >= 2) {
      const hdr2 = peekWsBytes(2)
      const b0 = hdr2[0] ?? 0
      const b1 = hdr2[1] ?? 0
      if ((b0 & 0x70) !== 0) {
        fail()
        return
      }
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      if (!masked) {
        fail()
        return
      }
      let offset = 2
      let payloadLen = b1 & 0x7f
      if (payloadLen === 126) {
        if (wsQueueBytes < 4) return
        payloadLen = peekWsBytes(4).readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (wsQueueBytes < 10) return
        const bigLen = peekWsBytes(10).readBigUInt64BE(2)
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          fail()
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }
      if (payloadLen > MAX_WS_FRAME_BYTES) {
        fail()
        return
      }
      if (opcode >= 8) {
        if ((opcode !== 8 && opcode !== 9 && opcode !== 10) || !fin || payloadLen > 125) {
          fail()
          return
        }
      } else if (opcode !== 0 && opcode !== 2) {
        fail()
        return
      }
      const frameLen = offset + 4 + payloadLen
      if (wsQueueBytes < frameLen) return
      const frame = takeWsBytes(frameLen)

      if (opcode >= 8) {
        if (!upstreamSocket.destroyed) handleBackpressure(upstreamSocket.write(frame))
        continue
      }
      const mask0 = frame[offset] ?? 0
      const mask1 = frame[offset + 1] ?? 0
      const mask2 = frame[offset + 2] ?? 0
      const mask3 = frame[offset + 3] ?? 0
      const masks = [mask0, mask1, mask2, mask3]
      const payloadStart = offset + 4
      const unmasked = Buffer.allocUnsafe(payloadLen)
      for (let i = 0; i < payloadLen; i += 1) {
        unmasked[i] = (frame[payloadStart + i] ?? 0) ^ (masks[i & 3] ?? 0)
      }
      if (rfbBuf.byteLength + unmasked.byteLength > MAX_RFB_BUFFER_BYTES) {
        fail()
        return
      }
      rfbBuf = rfbBuf.byteLength === 0 ? unmasked : Buffer.concat([rfbBuf, unmasked])
      processRfb()
      if (rfbBuf.byteLength === 0) rfbBuf = Buffer.alloc(0)
    }
  }
}

export function createWebProxy(deps: WebProxyDeps) {
  const { config, store, auth, workspaceStore, orchestrator } = deps
  const ticketTtlMs = config.webTicketTtlSeconds * 1000
  const getPublicUrl = (): URL => new URL(config.publicUrl)

  const inFlightWake = new Map<string, Promise<WebWorkspaceRow | undefined>>()
  const lastWakeErrors = new Map<string, { code: string; at: number }>()
  const workspaceOpChain = new Map<string, Promise<unknown>>()
  const activeOpCountByWorkspace = new Map<string, number>()
  const activeTunnels = new Set<ActiveTunnel>()
  const appBusinessActivity = new Map<string, number>()
  const WS_SESSION_TOUCH_THROTTLE_MS = 30_000
  const sessionSweepMs = Math.max(200, deps.sessionSweepIntervalMs ?? 30_000)
  let sessionSweepRunning = false

  function getLastWakeError(workspaceId: string): string | undefined {
    const entry = lastWakeErrors.get(workspaceId)
    if (entry === undefined) return undefined
    if (Date.now() - entry.at > WAKE_ERROR_TTL_MS) {
      lastWakeErrors.delete(workspaceId)
      return undefined
    }
    return entry.code
  }

  async function sweepExpiredAppSessions(): Promise<void> {
    if (sessionSweepRunning) return
    const sessionIds = new Set<string>()
    for (const tunnel of activeTunnels) {
      if (tunnel.kind !== 'vnc' && tunnel.sessionId !== '') sessionIds.add(tunnel.sessionId)
    }
    if (sessionIds.size === 0) return
    sessionSweepRunning = true
    try {
      for (const sid of sessionIds) {
        const status = await auth.checkWebSessionActive(sid).catch(() => 'ok' as const)
        if (status !== 'ok') {
          revokeSession(sid)
          deps.onBroadcastRevocation?.({ sessionId: sid })
        }
      }
    } finally {
      sessionSweepRunning = false
    }
  }

  const sessionSweepTimer = setInterval(() => {
    void sweepExpiredAppSessions()
  }, sessionSweepMs)
  sessionSweepTimer.unref?.()

  function runSerializedForWorkspace<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    const prev = workspaceOpChain.get(workspaceId) ?? Promise.resolve()
    activeOpCountByWorkspace.set(workspaceId, (activeOpCountByWorkspace.get(workspaceId) ?? 0) + 1)
    const slot: { tail?: Promise<unknown> } = {}
    const result = prev
      .catch(() => undefined)
      .then(() => work())
      .finally(() => {
        const remaining = (activeOpCountByWorkspace.get(workspaceId) ?? 1) - 1
        if (remaining <= 0) activeOpCountByWorkspace.delete(workspaceId)
        else activeOpCountByWorkspace.set(workspaceId, remaining)
        if (slot.tail !== undefined && workspaceOpChain.get(workspaceId) === slot.tail) {
          workspaceOpChain.delete(workspaceId)
        }
      })
    slot.tail = result.catch(() => undefined)
    workspaceOpChain.set(workspaceId, slot.tail)
    return result
  }

  function hasInFlightOp(workspaceId: string): boolean {
    return (activeOpCountByWorkspace.get(workspaceId) ?? 0) > 0 || inFlightWake.has(workspaceId)
  }

  async function drainInFlightOps(timeoutMs = 10_000): Promise<void> {
    const pending: Promise<unknown>[] = [
      ...inFlightWake.values(),
      ...workspaceOpChain.values(),
    ]
    if (pending.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref()
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    })
  }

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
      && workspace.device_id !== null
      && workspace.status === 'running'
      && workspace.internal_endpoint !== null
      && workspace.internal_endpoint !== ''
    ) {
      return workspace
    }
    const existingFlight = inFlightWake.get(workspace.id)
    if (existingFlight !== undefined) return existingFlight
    const task = runSerializedForWorkspace(workspace.id, async (): Promise<WebWorkspaceRow | undefined> => {
      lastWakeErrors.delete(workspace.id)
      try {
        const initialWorkspace = await workspaceStore.getWorkspace(workspace.id)
        if (initialWorkspace === undefined) throw new Error('workspace_not_found')
        if (
          options?.forceVerify !== true
          && initialWorkspace.device_id !== null
          && initialWorkspace.status === 'running'
          && initialWorkspace.internal_endpoint !== null
          && initialWorkspace.internal_endpoint !== ''
        ) {
          return initialWorkspace
        }
        let current: WebWorkspaceRow = initialWorkspace
        const owner = await store.user(current.user_id)
        if (owner === undefined || owner.status !== 'active' || owner.account_kind !== 'human') {
          throw new Error('workspace_owner_inactive')
        }
        let kind: 'web' | 'virtual_desktop' = current.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
        const maxActive = config.orchestrator?.maxActivePerTenant ?? 50
        const vdMaxActive = config.orchestrator?.virtualDesktopMaxActive ?? 5
        const runQuotaCritical = deps.runWithWorkspaceQuotaLock ?? (async <T>(work: () => Promise<T>) => work())
        await runQuotaCritical(async () => {
          const latest = await workspaceStore.getWorkspace(workspace.id)
          if (latest === undefined) throw new Error('workspace_not_found')
          current = latest
          kind = latest.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
          if (latest.status !== 'running' && latest.status !== 'starting') {
            const counts = await workspaceStore.countActiveWorkspacesByKind()
            if (counts.totalActive >= maxActive) {
              throw new Error('workspace_capacity_exceeded')
            }
            if (kind === 'virtual_desktop' && counts.virtualDesktopActive >= vdMaxActive) {
              throw new Error('workspace_tier_quota_exceeded')
            }
          }
          await workspaceStore.updateWorkspace(latest.id, {
            status: 'starting',
          })
        })
        const deviceId = current.device_id
        const bootstrapToken = deviceId === null && deps.issueWorkspaceBootstrapToken !== undefined
          ? await deps.issueWorkspaceBootstrapToken(current.user_id, current.id)
          : undefined
        const ticketSecret = deriveWorkspaceTicketSecret(config.secret, current.id)
        const orchCfg = config.orchestrator
        const tierSpec = resolveWorkspaceTierSpec(config, kind)
        const isVirtualDesktop = tierSpec.enableVnc
        const pubUrl = getPublicUrl()
        const internalServerUrl = orchCfg?.internalServerUrl ?? pubUrl.origin
        try {
          const runtime = await orchestrator.ensure({
            tenantId: store.tenantId,
            userId: current.user_id,
            workspaceId: current.id,
            volumeRef: current.volume_ref,
            image: tierSpec.image,
            cpus: tierSpec.cpus,
            memoryLimitBytes: tierSpec.memoryLimitBytes,
            diskQuotaBytes: Number(current.disk_quota_bytes),
            pidsLimit: tierSpec.pidsLimit,
            ...(isVirtualDesktop ? { enableVnc: true, vncPort: tierSpec.vncPort ?? 6080, shmSizeBytes: tierSpec.shmSizeBytes ?? 512 * 1024 * 1024 } : {}),
            ...(tierSpec.runtimeClass !== undefined ? { runtimeClass: tierSpec.runtimeClass } : {}),
            publicUrl: `${pubUrl.origin}/app/${encodeURIComponent(current.id)}/`,
            trustedHost: pubUrl.host.toLowerCase(),
            env: {
              DSMATRIX_SERVER_URL: internalServerUrl,
              DSMATRIX_TENANT_ID: store.tenantId,
              DSMATRIX_USER_ID: current.user_id,
              DSMATRIX_WORKSPACE_ID: current.id,
              DSMATRIX_WEB_TICKET_SECRET: ticketSecret,
              DSMATRIX_WEB_STATE_KEY: deriveWorkspaceStateKey(config.secret, current.id),
              ...(isVirtualDesktop ? { DSMATRIX_VIRTUAL_DESKTOP: '1', DSMATRIX_VNC_PORT: String(tierSpec.vncPort ?? 6080) } : {}),
              ...(deviceId !== null ? { DSMATRIX_DEVICE_ID: deviceId } : {}),
              ...(bootstrapToken !== undefined ? { DSMATRIX_WEB_BOOTSTRAP_TOKEN: bootstrapToken } : {}),
            },
          })
          const now = Date.now()
          const updated = await workspaceStore.updateWorkspace(current.id, {
            status: runtime.status,
            memoryLimitBytes: tierSpec.memoryLimitBytes,
            internalEndpoint: runtime.internalEndpoint ?? null,
            vncInternalEndpoint: isVirtualDesktop ? (runtime.vncInternalEndpoint ?? null) : null,
            startedAt: runtime.startedAt ?? now,
            lastActiveAt: now,
            ...(isVirtualDesktop ? { lastGuiActiveAt: now } : {}),
            expectedStatus: 'starting',
          }, now)
          if (updated === undefined) {
            // Another lifecycle transition (sleep/remove/offboard) superseded 'starting'; stop container to prevent orphan leak.
            await orchestrator.stop(current.id).catch(() => undefined)
            return undefined
          }
          lastWakeErrors.delete(workspace.id)
          return updated
        } catch (err) {
          await workspaceStore.updateWorkspace(current.id, { status: 'error', internalEndpoint: null, vncInternalEndpoint: null, expectedStatus: 'starting' }).catch(() => undefined)
          throw err
        }
      } catch (wakeErr) {
        const code = wakeErr instanceof Error && wakeErr.message !== '' ? wakeErr.message : 'workspace_start_failed'
        lastWakeErrors.set(workspace.id, { code, at: Date.now() })
        throw wakeErr
      }
    }).finally(() => {
      if (inFlightWake.get(workspace.id) === task) inFlightWake.delete(workspace.id)
    })
    inFlightWake.set(workspace.id, task)
    return task
  }

  async function escalateWorkspaceInPlace(
    workspaceId: string,
    targetKind: 'web' | 'virtual_desktop',
  ): Promise<WebWorkspaceRow | undefined> {
    if (orchestrator === undefined) {
      await workspaceStore.updateWorkspace(workspaceId, { pendingWorkspaceKind: null })
      throw new Error('orchestrator_not_configured')
    }
    const task = runSerializedForWorkspace(workspaceId, async (): Promise<WebWorkspaceRow | undefined> => {
      const workspace = await workspaceStore.getWorkspace(workspaceId)
      if (workspace === undefined) throw new Error('workspace_not_found')
      if (Number(workspace.kind_locked_by_admin ?? 0) === 1 || workspace.pending_workspace_kind !== targetKind) {
        return workspace
      }
      const owner = await store.user(workspace.user_id)
      if (owner === undefined || owner.status !== 'active' || owner.account_kind !== 'human') {
        await workspaceStore.updateWorkspace(workspaceId, { pendingWorkspaceKind: null })
        throw new Error('workspace_owner_inactive')
      }
      const previousKind: 'web' | 'virtual_desktop' = workspace.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
      const previousTierSpec = resolveWorkspaceTierSpec(config, previousKind)
      const tierSpec = resolveWorkspaceTierSpec(config, targetKind)
      const isVirtualDesktop = tierSpec.enableVnc
      const nowStart = Date.now()
      await workspaceStore.updateWorkspace(workspace.id, {
        status: 'starting',
        internalEndpoint: null,
        vncInternalEndpoint: null,
      }, nowStart)
      revokeWorkspace(workspace.id)
      deps.onBroadcastRevocation?.({ workspaceId: workspace.id })

      const deviceId = workspace.device_id
      const bootstrapToken = deviceId === null && deps.issueWorkspaceBootstrapToken !== undefined
        ? await deps.issueWorkspaceBootstrapToken(workspace.user_id, workspace.id)
        : undefined
      const ticketSecret = deriveWorkspaceTicketSecret(config.secret, workspace.id)
      const pubUrl = getPublicUrl()
      const internalServerUrl = config.orchestrator?.internalServerUrl ?? pubUrl.origin
      try {
        const runtime = await orchestrator.ensure({
          tenantId: store.tenantId,
          userId: workspace.user_id,
          workspaceId: workspace.id,
          volumeRef: workspace.volume_ref,
          image: tierSpec.image,
          cpus: tierSpec.cpus,
          memoryLimitBytes: tierSpec.memoryLimitBytes,
          diskQuotaBytes: Number(workspace.disk_quota_bytes),
          pidsLimit: tierSpec.pidsLimit,
          ...(isVirtualDesktop ? { enableVnc: true, vncPort: tierSpec.vncPort ?? 6080, shmSizeBytes: tierSpec.shmSizeBytes ?? 512 * 1024 * 1024 } : {}),
          ...(tierSpec.runtimeClass !== undefined ? { runtimeClass: tierSpec.runtimeClass } : {}),
          publicUrl: `${pubUrl.origin}/app/${encodeURIComponent(workspace.id)}/`,
          trustedHost: pubUrl.host.toLowerCase(),
          env: {
            DSMATRIX_SERVER_URL: internalServerUrl,
            DSMATRIX_TENANT_ID: store.tenantId,
            DSMATRIX_USER_ID: workspace.user_id,
            DSMATRIX_WORKSPACE_ID: workspace.id,
            DSMATRIX_WEB_TICKET_SECRET: ticketSecret,
            DSMATRIX_WEB_STATE_KEY: deriveWorkspaceStateKey(config.secret, workspace.id),
            ...(isVirtualDesktop ? { DSMATRIX_VIRTUAL_DESKTOP: '1', DSMATRIX_VNC_PORT: String(tierSpec.vncPort ?? 6080) } : {}),
            ...(deviceId !== null ? { DSMATRIX_DEVICE_ID: deviceId } : {}),
            ...(bootstrapToken !== undefined ? { DSMATRIX_WEB_BOOTSTRAP_TOKEN: bootstrapToken } : {}),
          },
        })
        const nowDone = Date.now()
        const updated = await workspaceStore.updateWorkspace(workspace.id, {
          status: runtime.status,
          workspaceKind: targetKind,
          pendingWorkspaceKind: null,
          memoryLimitBytes: tierSpec.memoryLimitBytes,
          internalEndpoint: runtime.internalEndpoint ?? null,
          vncInternalEndpoint: isVirtualDesktop ? (runtime.vncInternalEndpoint ?? null) : null,
          startedAt: runtime.startedAt ?? nowDone,
          lastActiveAt: nowDone,
          ...(isVirtualDesktop ? { lastGuiActiveAt: nowDone } : { lastGuiActiveAt: null }),
          expectedStatus: 'starting',
          requireUnlocked: true,
        }, nowDone)
        if (updated === undefined) {
          await orchestrator.stop(workspace.id).catch(() => undefined)
          return undefined
        }
        return updated
      } catch (err) {
        await workspaceStore.updateWorkspace(workspace.id, {
          status: 'error',
          workspaceKind: previousKind,
          memoryLimitBytes: previousTierSpec.memoryLimitBytes,
          pendingWorkspaceKind: null,
          lastGuiActiveAt: null,
          internalEndpoint: null,
          vncInternalEndpoint: null,
          expectedStatus: 'starting',
        }).catch(() => undefined)
        throw err
      }
    }).finally(() => {
      if (inFlightWake.get(workspaceId) === task) inFlightWake.delete(workspaceId)
    })
    inFlightWake.set(workspaceId, task)
    return task
  }

  async function sleepWorkspaceWithinLock(
    workspace: WebWorkspaceRow,
    opts?: { demoteToWeb?: { memoryLimitBytes: number } },
  ): Promise<WebWorkspaceRow | undefined> {
    if (opts?.demoteToWeb !== undefined) {
      const current = await workspaceStore.getWorkspace(workspace.id)
      if (
        current === undefined
        || Number(current.kind_locked_by_admin ?? 0) === 1
        || current.pending_workspace_kind !== null
        || current.workspace_kind !== 'virtual_desktop'
        || current.status !== 'running'
      ) {
        return undefined
      }
    }
    revokeWorkspace(workspace.id)
    appBusinessActivity.delete(workspace.id)
    deps.onBroadcastRevocation?.({ workspaceId: workspace.id })
    if (orchestrator !== undefined) {
      await orchestrator.stop(workspace.id)
    }
    const now = Date.now()
    if (opts?.demoteToWeb !== undefined) {
      const demoted = await workspaceStore.updateWorkspace(workspace.id, {
        status: 'sleeping',
        pendingWorkspaceKind: null,
        internalEndpoint: null,
        vncInternalEndpoint: null,
        stoppedAt: now,
        workspaceKind: 'web',
        memoryLimitBytes: opts.demoteToWeb.memoryLimitBytes,
        lastGuiActiveAt: null,
        requireUnlocked: true,
        requireNoPendingEscalation: true,
      }, now)
      if (demoted !== undefined) return demoted
      // Workspace was concurrently locked or escalated while stopping; only record sleeping state without overwriting tier.
      await workspaceStore.updateWorkspace(workspace.id, {
        status: 'sleeping',
        internalEndpoint: null,
        vncInternalEndpoint: null,
        stoppedAt: now,
      }, now)
      return undefined
    }
    return workspaceStore.updateWorkspace(workspace.id, {
      status: 'sleeping',
      pendingWorkspaceKind: null,
      internalEndpoint: null,
      vncInternalEndpoint: null,
      stoppedAt: now,
    }, now)
  }

  async function sleepWorkspace(
    workspace: WebWorkspaceRow,
    opts?: { demoteToWeb?: { memoryLimitBytes: number } },
  ): Promise<WebWorkspaceRow | undefined> {
    if (opts?.demoteToWeb === undefined) {
      revokeWorkspace(workspace.id)
      appBusinessActivity.delete(workspace.id)
      deps.onBroadcastRevocation?.({ workspaceId: workspace.id })
    }
    return runSerializedForWorkspace(workspace.id, () => sleepWorkspaceWithinLock(workspace, opts))
  }

  async function removeWorkspace(workspace: WebWorkspaceRow, removeVolume = true): Promise<void> {
    revokeWorkspace(workspace.id)
    appBusinessActivity.delete(workspace.id)
    deps.onBroadcastRevocation?.({ workspaceId: workspace.id })
    await runSerializedForWorkspace(workspace.id, async () => {
      revokeWorkspace(workspace.id)
      appBusinessActivity.delete(workspace.id)
      if (orchestrator !== undefined) {
        await orchestrator.remove(workspace.id, { removeVolume, volumeRef: workspace.volume_ref })
      }
      await workspaceStore.deleteWorkspaceRow(workspace.id)
    })
  }

  function activeTunnelCountForWorkspace(workspaceId: string): number {
    let count = 0
    for (const tunnel of activeTunnels) {
      if (tunnel.workspaceId === workspaceId) count += 1
    }
    return count
  }

  function destroyTunnel(tunnel: ActiveTunnel): void {
    const existed = activeTunnels.delete(tunnel)
    if (!tunnel.clientSocket.destroyed) tunnel.clientSocket.destroy()
    if (tunnel.upstreamSocket !== null && !tunnel.upstreamSocket.destroyed) tunnel.upstreamSocket.destroy()
    if (existed && tunnel.onDestroyed !== undefined) {
      tunnel.onDestroyed()
    }
  }

  function closeTakeoverVnc(approvalId: string): number {
    let closed = 0
    for (const tunnel of [...activeTunnels]) {
      if (tunnel.kind === 'vnc' && tunnel.approvalId === approvalId) {
        destroyTunnel(tunnel)
        closed += 1
      }
    }
    return closed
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
    clearInterval(sessionSweepTimer)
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

  function sendProxyError(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    pubUrl: URL,
    status: number,
    code: string,
    copy: {
      zhTitle: string
      enTitle: string
      zhMessage: string
      enMessage: string
      actions?: ReadonlyArray<{ zhLabel: string; enLabel: string; href: string; primary?: boolean }>
    },
  ): void {
    if (acceptsHtml(req)) {
      const lang = requestLang(req, url)
      const zh = lang === 'zh'
      const actions = (copy.actions ?? []).map((act) => ({
        label: zh ? act.zhLabel : act.enLabel,
        href: act.href,
        ...(act.primary !== undefined ? { primary: act.primary } : {}),
      }))
      sendHtml(res, status, messagePage(
        lang,
        zh ? copy.zhTitle : copy.enTitle,
        zh ? copy.zhMessage : copy.enMessage,
        pubUrl.host,
        actions,
      ))
      return
    }
    sendJson(res, status, { error: code })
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
        res.setHeader(AUTH_REQUIRED_HEADER, '1')
        sendJson(res, 401, { error: sessionCheck.code })
      }
      return true
    }

    const { person, sessionId } = sessionCheck
    const wsPolicy = deps.resolveWorkspacePolicy !== undefined
      ? await deps.resolveWorkspacePolicy(person)
      : undefined
    if (wsPolicy !== undefined && !wsPolicy.cloudExecutionEnabled) {
      if (acceptsHtml(req)) {
        const lang = requestLang(req, url)
        const tenant = await store.tenant()
        const branding = tenantBranding(tenant)
        const html = workspaceForbiddenPage({
          organization: tenant.name,
          ...(branding !== undefined ? { branding } : {}),
          lang,
          host: pubUrl.host,
        })
        const body = Buffer.from(html, 'utf8')
        res.writeHead(403, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(body.byteLength),
          'content-security-policy': "default-src 'none'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
          'cache-control': 'no-store',
        })
        res.end(body)
      } else {
        sendJson(res, 403, { error: 'cloud_execution_disabled' })
      }
      return true
    }
    const defaultKind = wsPolicy?.defaultKind ?? 'web'
    const defaultTierSpec = resolveWorkspaceTierSpec(config, defaultKind)

    if (parsed.kind === 'root') {
      const ws = await workspaceStore.getOrCreateWorkspace(person.id, {
        memoryLimitBytes: defaultTierSpec.memoryLimitBytes,
        diskQuotaBytes: defaultTierSpec.diskQuotaBytes,
        workspaceKind: defaultKind,
      })
      redirect(res, `/app/${encodeURIComponent(ws.id)}/`)
      return true
    }

    const workspace = await workspaceStore.getWorkspace(parsed.workspaceId)
    if (workspace === undefined) {
      sendProxyError(req, res, url, pubUrl, 404, 'workspace_not_found', {
        zhTitle: '未找到云端工作区',
        enTitle: 'Cloud workspace not found',
        zhMessage: '该云端工作区不存在或已被删除，请重新打开云端工作区入口或联系管理员。',
        enMessage: 'This cloud workspace does not exist or has been removed. Reopen the cloud workspace portal or contact your administrator.',
        actions: [{ zhLabel: '返回我的云端工作区', enLabel: 'Open my cloud workspace', href: '/app/', primary: true }],
      })
      return true
    }
    if (workspace.user_id !== person.id) {
      sendProxyError(req, res, url, pubUrl, 403, 'workspace_forbidden', {
        zhTitle: '无权访问该云端工作区',
        enTitle: 'Access to cloud workspace denied',
        zhMessage: '该云端工作区属于其他成员。请返回个人云端工作区入口。',
        enMessage: 'This cloud workspace belongs to another member. Return to your own cloud workspace portal.',
        actions: [{ zhLabel: '返回我的云端工作区', enLabel: 'Open my cloud workspace', href: '/app/', primary: true }],
      })
      return true
    }

    if (workspace.pending_workspace_kind !== null && workspace.pending_workspace_kind !== undefined) {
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
          escalatingTo: workspace.pending_workspace_kind,
        })
        const body = Buffer.from(html, 'utf8')
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(body.byteLength),
          'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
          'cache-control': 'no-store',
        })
        res.end(body)
        return true
      }
      const containerStillDraining = workspace.status === 'running'
        && workspace.internal_endpoint !== null
        && workspace.internal_endpoint !== ''
      if (!containerStillDraining) {
        res.setHeader('retry-after', '2')
        res.setHeader(WORKSPACE_STATUS_HEADER, 'escalating')
        sendJson(res, 503, { error: 'workspace_escalating', pendingWorkspaceKind: workspace.pending_workspace_kind })
        return true
      }
    }

    if (workspace.status !== 'running' || workspace.internal_endpoint === null || workspace.internal_endpoint === '') {
      if (orchestrator === undefined) {
        sendProxyError(req, res, url, pubUrl, 503, 'orchestrator_not_configured', {
          zhTitle: '云端工作区服务暂不可用',
          enTitle: 'Cloud workspace service unavailable',
          zhMessage: '服务端尚未启用云端工作区编排服务，请联系管理员检查配置。',
          enMessage: 'Cloud workspace orchestration is not configured on this server. Contact your administrator.',
          actions: [
            { zhLabel: '重试', enLabel: 'Retry', href: url.pathname + url.search, primary: true },
            { zhLabel: '前往客户端下载', enLabel: 'Download desktop client', href: '/download' },
          ],
        })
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
        res.setHeader(WORKSPACE_STATUS_HEADER, 'starting')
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
      sendProxyError(req, res, url, pubUrl, 502, 'invalid_workspace_endpoint', {
        zhTitle: '云端工作区连接异常',
        enTitle: 'Cloud workspace connection error',
        zhMessage: '云端工作区地址配置异常，请稍后重试或联系管理员。',
        enMessage: 'The cloud workspace endpoint is invalid. Try again later or contact your administrator.',
        actions: [
          { zhLabel: '重试', enLabel: 'Retry', href: url.pathname + url.search, primary: true },
          { zhLabel: '前往客户端下载', enLabel: 'Download desktop client', href: '/download' },
        ],
      })
      return true
    }
    if (upstreamTarget.origin !== endpointUrl.origin) {
      sendProxyError(req, res, url, pubUrl, 400, 'invalid_workspace_path', {
        zhTitle: '请求路径无效',
        enTitle: 'Invalid request path',
        zhMessage: '当前访问路径无效，请返回云端工作区首页重试。',
        enMessage: 'The requested path is invalid. Return to your cloud workspace home page and try again.',
        actions: [{ zhLabel: '返回云端工作区首页', enLabel: 'Return to workspace home', href: '/app/', primary: true }],
      })
      return true
    }

    appBusinessActivity.set(workspace.id, Date.now())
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
      let handledUpstream401 = false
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
        const upstreamStatus = upstreamRes.statusCode ?? 502
        if (upstreamStatus === 401 && acceptsHtml(req)) {
          handledUpstream401 = true
          req.unpipe(upstreamReq)
          upstreamReq.destroy()
          upstreamRes.once('error', () => undefined)
          upstreamRes.destroy()
          void auth.authenticateWeb(webCookie, { touch: false }).then((recheck) => {
            if (res.headersSent || res.destroyed) {
              done()
              return
            }
            if (recheck.status !== 'ok') {
              const returnTo = url.pathname + url.search
              redirect(res, `/v1/auth/web-login?returnTo=${encodeURIComponent(returnTo)}`)
            } else {
              sendProxyError(req, res, url, pubUrl, 401, 'workspace_unauthorized', {
                zhTitle: '云端工作区身份校验未通过',
                enTitle: 'Cloud workspace authentication failed',
                zhMessage: '当前云端工作区会话凭证未通过校验，请刷新页面或重新登录后重试；如持续出现请联系管理员。',
                enMessage: 'Your cloud workspace session credentials could not be verified. Refresh or sign in again, or contact your administrator if this persists.',
                actions: [
                  { zhLabel: '重新登录', enLabel: 'Sign in again', href: `/v1/auth/web-login?returnTo=${encodeURIComponent(url.pathname + url.search)}`, primary: true },
                ],
              })
            }
            done()
          }, () => {
            if (!res.headersSent && !res.destroyed) {
              sendProxyError(req, res, url, pubUrl, 401, 'workspace_unauthorized', {
                zhTitle: '云端工作区身份校验未通过',
                enTitle: 'Cloud workspace authentication failed',
                zhMessage: '当前云端工作区会话凭证未通过校验，请刷新页面或重新登录后重试；如持续出现请联系管理员。',
                enMessage: 'Your cloud workspace session credentials could not be verified. Refresh or sign in again, or contact your administrator if this persists.',
                actions: [
                  { zhLabel: '重新登录', enLabel: 'Sign in again', href: `/v1/auth/web-login?returnTo=${encodeURIComponent(url.pathname + url.search)}`, primary: true },
                ],
              })
            }
            done()
          })
          return
        }
        const outHeaders: Record<string, string | string[]> = {}
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (v === undefined) continue
          const lower = k.toLowerCase()
          if (HOP_BY_HOP_HEADERS.has(lower) || lower === AUTH_REQUIRED_HEADER || lower === WORKSPACE_STATUS_HEADER) continue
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
        res.writeHead(upstreamStatus, outHeaders)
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
        if (handledUpstream401) return
        if (err.code === 'ECONNREFUSED') {
          void workspaceStore.updateWorkspace(workspace.id, {
            status: 'sleeping',
            internalEndpoint: null,
            vncInternalEndpoint: null,
            expectedStatus: 'running',
            requireNoPendingEscalation: true,
          }).catch(() => undefined)
        }
        if (!res.headersSent) {
          sendProxyError(req, res, url, pubUrl, 502, 'workspace_unreachable', {
            zhTitle: '暂时无法连接云端工作区',
            enTitle: 'Cloud workspace unreachable',
            zhMessage: '云端工作区正在重启或暂时不可达，请稍候刷新重试；如持续出现请联系管理员。',
            enMessage: 'Your cloud workspace is restarting or temporarily unreachable. Refresh shortly or contact your administrator if the issue persists.',
            actions: [
              { zhLabel: '重试', enLabel: 'Retry', href: url.pathname + url.search, primary: true },
              { zhLabel: '前往客户端下载', enLabel: 'Download desktop client', href: '/download' },
            ],
          })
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
    const upgradeHeader = String(req.headers['upgrade'] ?? '').trim().toLowerCase()
    if (upgradeHeader !== 'websocket') {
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
    if (!rawReqUrl.startsWith('/') || rawReqUrl.startsWith('//')) {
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
    if (rechecked === undefined || clientSocket.destroyed || !activeTunnels.has(tunnel)) {
      activeTunnels.delete(tunnel)
      rejectUpgrade(403, 'Forbidden')
      return
    }

    const upstreamSocket = net.connect(vncPort, vncUrl.hostname)
    tunnel.upstreamSocket = upstreamSocket

    const remainingMs = Math.max(100, Number(approval.expires_at) - Date.now())
    const expireTimer = setTimeout(() => {
      recordDisconnect('expired')
      destroyTunnel(tunnel)
    }, remainingMs)
    expireTimer.unref()

    let handshakeDone = false
    const handshakeTimer = setTimeout(() => {
      if (!handshakeDone) {
        clearTimeout(expireTimer)
        destroyTunnel(tunnel)
      }
    }, UPGRADE_TIMEOUT_MS)
    handshakeTimer.unref()

    const cleanup = (): void => {
      clearTimeout(handshakeTimer)
      clearTimeout(expireTimer)
      destroyTunnel(tunnel)
    }
    clientSocket.once('close', cleanup)
    upstreamSocket.once('close', cleanup)
    upstreamSocket.once('error', cleanup)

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
      `GET / HTTP/1.1`,
      `Host: ${vncUrl.host}`,
      `${VNC_TICKET_HEADER}: ${upstreamVncTicket}`,
    ]
    for (const key of ['upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol']) {
      const val = req.headers[key]
      if (typeof val === 'string' && val !== '') headerLines.push(`${key}: ${val}`)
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
        const remainder = headBuf.subarray(sepIdx + 4)
        const statusLine = rawHead.split('\r\n')[0] ?? ''
        if (!/^HTTP\/1\.1\s+101(?:\s|$)/iu.test(statusLine)) {
          activeTunnels.delete(tunnel)
          clearTimeout(expireTimer)
          clientSocket.write(rawHead + '\r\n\r\n')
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
          clientSocket.write(rawHead + '\r\n\r\n')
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

  return {
    parseAppRoute,
    runSerializedForWorkspace,
    hasInFlightOp,
    drainInFlightOps,
    ensureWorkspaceRunning,
    getLastWakeError,
    escalateWorkspaceInPlace,
    sleepWorkspace,
    sleepWorkspaceWithinLock,
    removeWorkspace,
    activeTunnelCountForWorkspace,
    hasActiveVncTunnel(workspaceId: string): boolean {
      for (const tunnel of activeTunnels) {
        if (tunnel.workspaceId === workspaceId && tunnel.kind === 'vnc') return true
      }
      return false
    },
    hasActiveAppTunnel(workspaceId: string): boolean {
      for (const tunnel of activeTunnels) {
        if (tunnel.workspaceId === workspaceId && tunnel.kind !== 'vnc') return true
      }
      return false
    },
    lastAppBusinessActivityAt(workspaceId: string): number | undefined {
      return appBusinessActivity.get(workspaceId)
    },
    revokeSession,
    revokeUser,
    revokeWorkspace,
    closeTakeoverVnc,
    sweepExpiredAppSessions,
    closeAll,
    handleAppHttpRequest,
    handleAppUpgrade,
    handleVncUpgrade,
  }
}

export type WebProxy = ReturnType<typeof createWebProxy>
