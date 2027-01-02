import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { OrchestratorClient } from '@dsmatrix/orchestrator/client'
import type { ApprovalActor, ApprovalStore } from '../approval-store.ts'
import type { Auth } from '../auth.ts'
import type { ServerConfig } from '../config.ts'
import { cookies } from '../http.ts'
import { pageLanguage, type PageLanguage } from '../pages.ts'
import type { Store, User } from '../store.ts'
import type { WebWorkspaceStore } from '../web-workspace-store.ts'

export const WEB_COOKIE = 'dsmatrix_web'
export const VNC_SESSION_COOKIE = 'dsmatrix_vnc'
export const AUTH_REQUIRED_HEADER = 'x-dsmatrix-auth-required'
export const WORKSPACE_STATUS_HEADER = 'x-dsmatrix-workspace-status'
const LANG_COOKIE = 'dsmatrix_lang'
export const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
export const STRIP_REQUEST_COOKIES = new Set(['dsmatrix_console', 'dsmatrix_web', 'dsmatrix_vnc', 'dsmatrix_auth_flow', 'dsmatrix_auth_aud'])
export const UPGRADE_TIMEOUT_MS = 15_000
export const HTTP_UPSTREAM_TIMEOUT_MS = 60_000
export const MAX_UPGRADE_HEAD_BYTES = 64 * 1024
export const WAKE_ERROR_TTL_MS = 120_000
export const MAX_WS_FRAME_BYTES = 16 * 1024 * 1024
export const MAX_WS_QUEUE_BYTES = MAX_WS_FRAME_BYTES + 14
export const MAX_RFB_BUFFER_BYTES = 4 * 1024 * 1024
export const RFB_3_8_VERSION = Buffer.from('RFB 003.008\n', 'ascii')

export function vncSessionCookieName(approvalId: string): string {
  const safeApprovalId = approvalId.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 64)
  return safeApprovalId !== '' ? `${VNC_SESSION_COOKIE}_${safeApprovalId}` : VNC_SESSION_COOKIE
}

export const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
])

export function parseConnectionNominatedHeaders(raw: string | string[] | undefined): Set<string> {
  const out = new Set<string>()
  if (raw === undefined) return out
  const joined = Array.isArray(raw) ? raw.join(',') : raw
  for (const part of joined.split(',')) {
    const name = part.trim().toLowerCase()
    if (name !== '') out.add(name)
  }
  return out
}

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

export function hasUnsafeStrippedPath(strippedPath: string): boolean {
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

export function acceptsHtml(req: IncomingMessage): boolean {
  const accept = String(req.headers['accept'] ?? '')
  const secDest = String(req.headers['sec-fetch-dest'] ?? '')
  return secDest === 'document' || accept.includes('text/html')
}

export function requestLang(req: IncomingMessage, url: URL): PageLanguage {
  const preferred = url.searchParams.get('lang') ?? cookies(req)[LANG_COOKIE]
  return pageLanguage(req.headers['accept-language'], preferred)
}

export interface ActiveTunnel {
  readonly sessionId: string
  readonly userId: string
  readonly workspaceId: string
  readonly approvalId?: string
  readonly kind?: 'app' | 'vnc'
  readonly authKind?: 'web' | 'ticket' | 'admin'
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
