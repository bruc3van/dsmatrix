/**
 * Shared parent-process local control bridge for interactive `desktop`, `web_cli`,
 * and `web_managed` runtimes.
 *
 * - POSIX binds a `0o600` Unix domain socket (falling back to a short `/tmp/dsm-*`
 *   dir when `sun_path >= 100` bytes on macOS); Windows binds `127.0.0.1:0`.
 * - Enforces constant-time Bearer token auth (`DSH_PRO_CONTROL_BRIDGE_TOKEN`),
 *   which upstream patch 01 scrubs from `tool-bash` and third-party stdio MCP envs.
 * - Serializes all management-server traffic through the parent backend so OAuth
 *   `refresh_token` rotation never races across parent/child processes.
 * - Hard-blocks `use-personal`, `sign-out`, `sign-out-confirmed`, and
 *   `leave-organisation` when `webManaged === true`.
 * - Broadcasts instant session revocations over SSE (`GET /revocations`) to
 *   `@dsmatrix/plugin-enterprise-host` `auth`.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ApprovalRequestRecord,
  ComputerNodeRecord,
  CreateApprovalRequestInput,
  CreateMemberRunRequest,
  DecideApprovalRequestInput,
  PersonalScheduleSyncRequest,
  PersonalScheduleSyncResponse,
  SessionCatalogEntry,
  SessionCatalogSyncRequest,
  UserPreferencesPayload,
  UserPreferencesResponse,
} from '@dsmatrix/protocol'

export interface UserControlBridgeBackend {
  readonly webManaged?: boolean
  getStatus(): Promise<unknown>
  getSkills(): Promise<unknown>
  setSkillSubscription(skillId: string, installed: boolean): Promise<unknown>
  getMcps(): Promise<unknown>
  setMcpSubscription(mcpId: string, installed: boolean): Promise<unknown>
  getPlugins(): Promise<unknown>
  getQuotas(): Promise<unknown>
  getAccount(): Promise<unknown>
  revokeDevice(deviceId: string): Promise<unknown>
  changePassword(payload: { currentPassword: string; newPassword: string }): Promise<unknown>
  getPreferences(): Promise<UserPreferencesResponse>
  updatePreferences(patch: UserPreferencesPayload): Promise<UserPreferencesResponse>
  listSessions(): Promise<{ sessions: SessionCatalogEntry[] }>
  syncSessions(payload: SessionCatalogSyncRequest): Promise<{ ok: true; synced: number }>
  syncPersonalSchedules(payload: PersonalScheduleSyncRequest): Promise<PersonalScheduleSyncResponse>
  syncNow(): Promise<{ ok: boolean; error?: string }>
  enterpriseAction(action: string): Promise<{ ok: boolean; error?: string }>
  listComputerNodes?: () => Promise<{ nodes: ComputerNodeRecord[] }>
  listSchedules?: () => Promise<{ schedules: unknown[] }>
  listRuns?: (status?: string) => Promise<{ runs: unknown[] }>
  getRunDetail?: (runId: string) => Promise<unknown>
  createRun?: (payload: CreateMemberRunRequest) => Promise<unknown>
  cancelRun?: (runId: string, reason?: string) => Promise<unknown>
  listApprovals?: (status?: string) => Promise<{ approvals: ApprovalRequestRecord[] }>
  createApproval?: (input: CreateApprovalRequestInput) => Promise<ApprovalRequestRecord>
  getApproval?: (id: string, waitMs?: number, signal?: AbortSignal) => Promise<ApprovalRequestRecord>
  decideApproval?: (id: string, input: DecideApprovalRequestInput) => Promise<ApprovalRequestRecord>
  requestVncTicket?: (id: string) => Promise<{ ticket: string; url: string; expiresAt: string }>
  requestArtifactDownloadTicket?: (id: string) => Promise<{ ticket: string; url: string; expiresAt: string }>
  uploadApprovalScreenshot?: (png: Buffer) => Promise<{ sha256: string; sizeBytes: number }>
  captureApprovalScreenshot?: () => Promise<{ sha256: string; sizeBytes: number } | undefined>
  getApprovalScreenshotDataUrl?: (id: string) => Promise<string | null>
  setVncSession?: (action: 'start' | 'stop') => Promise<{ ok: boolean; active?: boolean }>
}

export interface UserControlBridgeOptions {
  socketDir: string
  backend: UserControlBridgeBackend
  webManaged?: boolean
}

export interface UserControlBridgeHandle {
  readonly socketEndpoint: string
  readonly token: string
  broadcastRevocation(event: { sessionId?: string; all?: boolean }): void
  close(): Promise<void>
}

const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_SSE_CLIENTS = 32
const WEB_MANAGED_FORBIDDEN_ACTIONS = new Set([
  'use-personal',
  'sign-out',
  'sign-out-confirmed',
  'leave-organisation',
])

function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw Object.assign(new Error('invalid_path_param'), { status: 400 })
  }
}

function constantTimeBearer(header: string | undefined, expected: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const provided = Buffer.from(header.slice(7), 'utf8')
  const want = Buffer.from(expected, 'utf8')
  if (provided.byteLength !== want.byteLength) return false
  return timingSafeEqual(provided, want)
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readRawBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let oversized = false
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > maxBytes) {
        if (!oversized) {
          oversized = true
          req.pause()
          rejectBody(Object.assign(new Error('payload_too_large'), { status: 413 }))
        }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!oversized) resolveBody(Buffer.concat(chunks))
    })
    req.on('error', rejectBody)
  })
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let tooLarge = false
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return
      total += chunk.byteLength
      if (total > MAX_BODY_BYTES) {
        tooLarge = true
        req.pause()
        rejectBody(Object.assign(new Error('payload_too_large'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) return
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') {
        resolveBody({})
        return
      }
      try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectBody(Object.assign(new Error('invalid_json'), { status: 400 }))
          return
        }
        resolveBody(parsed as Record<string, unknown>)
      } catch {
        rejectBody(Object.assign(new Error('invalid_json'), { status: 400 }))
      }
    })
    req.on('error', rejectBody)
  })
}

export async function startUserControlBridge(options: UserControlBridgeOptions): Promise<UserControlBridgeHandle> {
  const token = randomBytes(32).toString('base64url')
  const webManaged = options.webManaged ?? options.backend.webManaged ?? false
  mkdirSync(options.socketDir, { recursive: true, mode: 0o700 })

  const useUnixSocket = process.platform !== 'win32'
  let tempSocketDir: string | undefined
  let socketPath: string | undefined
  if (useUnixSocket) {
    const shortBase = process.platform === 'darwin' ? '/tmp' : tmpdir()
    tempSocketDir = mkdtempSync(join(shortBase, 'dsm-u-'))
    chmodSync(tempSocketDir, 0o700)
    socketPath = join(tempSocketDir, 'u.sock')
  }

  const sseClients = new Set<ServerResponse>()

  const server = http.createServer((req, res) => {
    void (async () => {
      if (!constantTimeBearer(req.headers.authorization, token)) {
        req.resume()
        sendJson(res, 401, { error: 'unauthorized' })
        return
      }
      const method = (req.method ?? 'GET').toUpperCase()
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname

      if (method === 'GET' && path === '/revocations') {
        if (sseClients.size >= MAX_SSE_CLIENTS) {
          sendJson(res, 503, { error: 'too_many_sse_clients' })
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        res.write(': connected\n\n')
        sseClients.add(res)
        req.once('close', () => { sseClients.delete(res) })
        res.once('close', () => { sseClients.delete(res) })
        res.once('error', () => { sseClients.delete(res) })
        return
      }

      if (method === 'GET' && path === '/status') {
        sendJson(res, 200, await options.backend.getStatus())
        return
      }
      if (method === 'GET' && path === '/skills') {
        sendJson(res, 200, await options.backend.getSkills())
        return
      }
      const skillMatch = /^\/skills\/([^/]+)\/subscription$/u.exec(path)
      if (method === 'PUT' && skillMatch !== null) {
        const body = await readJson(req)
        const installed = body['installed'] === true
        sendJson(res, 200, await options.backend.setSkillSubscription(safeDecodeParam(skillMatch[1] ?? ''), installed))
        return
      }
      if (method === 'GET' && path === '/mcps') {
        sendJson(res, 200, await options.backend.getMcps())
        return
      }
      const mcpMatch = /^\/mcps\/([^/]+)\/subscription$/u.exec(path)
      if (method === 'PUT' && mcpMatch !== null) {
        const body = await readJson(req)
        const installed = body['installed'] === true
        sendJson(res, 200, await options.backend.setMcpSubscription(safeDecodeParam(mcpMatch[1] ?? ''), installed))
        return
      }
      if (method === 'GET' && path === '/plugins') {
        sendJson(res, 200, await options.backend.getPlugins())
        return
      }
      if (method === 'GET' && path === '/quotas') {
        sendJson(res, 200, await options.backend.getQuotas())
        return
      }
      if (method === 'GET' && path === '/account') {
        sendJson(res, 200, await options.backend.getAccount())
        return
      }
      if (method === 'POST' && path === '/account/password') {
        const body = await readJson(req)
        const currentPassword = typeof body['currentPassword'] === 'string' ? body['currentPassword'] : ''
        const newPassword = typeof body['newPassword'] === 'string' ? body['newPassword'] : ''
        sendJson(res, 200, await options.backend.changePassword({ currentPassword, newPassword }))
        return
      }
      const revokeDevMatch = /^\/devices\/([^/]+)\/revoke$/u.exec(path)
      if (method === 'POST' && revokeDevMatch !== null) {
        sendJson(res, 200, await options.backend.revokeDevice(safeDecodeParam(revokeDevMatch[1] ?? '')))
        return
      }
      if (method === 'GET' && path === '/preferences') {
        sendJson(res, 200, await options.backend.getPreferences())
        return
      }
      if (method === 'PUT' && path === '/preferences') {
        const body = await readJson(req)
        sendJson(res, 200, await options.backend.updatePreferences(body as UserPreferencesPayload))
        return
      }
      if (method === 'GET' && path === '/sessions/index') {
        sendJson(res, 200, await options.backend.listSessions())
        return
      }
      if (method === 'PUT' && path === '/sessions/index') {
        const body = await readJson(req)
        const entries = Array.isArray(body['entries']) ? body['entries'] : []
        sendJson(res, 200, await options.backend.syncSessions({ entries } as SessionCatalogSyncRequest))
        return
      }
      if (method === 'PUT' && path === '/schedules/sync') {
        const body = await readJson(req)
        const sourceDeviceId = typeof body['sourceDeviceId'] === 'string' ? body['sourceDeviceId'] : ''
        const entries = Array.isArray(body['entries']) ? body['entries'] as PersonalScheduleSyncRequest['entries'] : []
        const disableResults = Array.isArray(body['disableResults'])
          ? body['disableResults'] as NonNullable<PersonalScheduleSyncRequest['disableResults']>
          : undefined
        sendJson(res, 200, await options.backend.syncPersonalSchedules({
          sourceDeviceId,
          entries,
          ...(disableResults !== undefined ? { disableResults } : {}),
        }))
        return
      }
      if (method === 'POST' && path === '/sync') {
        sendJson(res, 200, await options.backend.syncNow())
        return
      }
      if (method === 'POST' && path === '/enterprise-action') {
        const body = await readJson(req)
        const action = typeof body['action'] === 'string' ? body['action'].trim() : ''
        if (webManaged && WEB_MANAGED_FORBIDDEN_ACTIONS.has(action)) {
          sendJson(res, 403, { ok: false, error: 'web_managed_locked' })
          return
        }
        sendJson(res, 200, await options.backend.enterpriseAction(action))
        return
      }
      if (method === 'GET' && path === '/computer-nodes') {
        if (options.backend.listComputerNodes === undefined) {
          sendJson(res, 200, { nodes: [] })
          return
        }
        sendJson(res, 200, await options.backend.listComputerNodes())
        return
      }
      if (method === 'GET' && path === '/schedules') {
        if (options.backend.listSchedules === undefined) {
          sendJson(res, 200, { schedules: [] })
          return
        }
        sendJson(res, 200, await options.backend.listSchedules())
        return
      }
      if (method === 'GET' && path === '/runs') {
        if (options.backend.listRuns === undefined) {
          sendJson(res, 200, { runs: [] })
          return
        }
        sendJson(res, 200, await options.backend.listRuns(url.searchParams.get('status') ?? undefined))
        return
      }
      if (method === 'POST' && path === '/runs') {
        if (options.backend.createRun === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        const body = await readJson(req)
        sendJson(res, 201, await options.backend.createRun({
          targetDeviceId: String(body['targetDeviceId'] ?? ''),
          prompt: String(body['prompt'] ?? ''),
          ...(typeof body['dshSessionId'] === 'string' ? { dshSessionId: body['dshSessionId'] } : {}),
          ...(typeof body['permissionMode'] === 'string' ? { permissionMode: body['permissionMode'] as CreateMemberRunRequest['permissionMode'] } : {}),
          ...(typeof body['timeoutSeconds'] === 'number' && Number.isFinite(body['timeoutSeconds']) ? { timeoutSeconds: body['timeoutSeconds'] } : {}),
        }))
        return
      }
      const runCancelMatch = /^\/runs\/([^/]+)\/cancel$/u.exec(path)
      if (method === 'POST' && runCancelMatch !== null) {
        if (options.backend.cancelRun === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        const runId = safeDecodeParam(runCancelMatch[1] ?? '')
        const body = await readJson(req)
        sendJson(res, 200, await options.backend.cancelRun(runId, typeof body['reason'] === 'string' ? body['reason'] : undefined))
        return
      }
      const runDetailMatch = /^\/runs\/([^/]+)$/u.exec(path)
      if (method === 'GET' && runDetailMatch !== null) {
        if (options.backend.getRunDetail === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        sendJson(res, 200, await options.backend.getRunDetail(safeDecodeParam(runDetailMatch[1] ?? '')))
        return
      }
      if (method === 'GET' && path === '/approvals') {
        if (options.backend.listApprovals === undefined) {
          sendJson(res, 200, { approvals: [] })
          return
        }
        sendJson(res, 200, await options.backend.listApprovals(url.searchParams.get('status') ?? undefined))
        return
      }
      if (method === 'POST' && path === '/approvals/screenshot') {
        if (options.backend.uploadApprovalScreenshot === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        const buf = await readRawBody(req)
        sendJson(res, 201, await options.backend.uploadApprovalScreenshot(buf))
        return
      }
      if (method === 'POST' && path === '/approvals/capture-screenshot') {
        if (options.backend.captureApprovalScreenshot === undefined) {
          sendJson(res, 204, {})
          return
        }
        const captured = await options.backend.captureApprovalScreenshot()
        if (captured === undefined) {
          sendJson(res, 204, {})
          return
        }
        sendJson(res, 201, captured)
        return
      }
      const aprTicketMatch = /^\/approvals\/([^/]+)\/vnc-ticket$/u.exec(path)
      if (method === 'POST' && aprTicketMatch !== null) {
        if (options.backend.requestVncTicket === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        sendJson(res, 200, await options.backend.requestVncTicket(safeDecodeParam(aprTicketMatch[1] ?? '')))
        return
      }
      const artTicketMatch = /^\/artifacts\/([^/]+)\/download-ticket$/u.exec(path)
      if (method === 'POST' && artTicketMatch !== null) {
        if (options.backend.requestArtifactDownloadTicket === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        sendJson(res, 200, await options.backend.requestArtifactDownloadTicket(safeDecodeParam(artTicketMatch[1] ?? '')))
        return
      }
      if (method === 'POST' && path === '/approvals') {
        if (options.backend.createApproval === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        const body = await readJson(req)
        const createInput: CreateApprovalRequestInput = {
          runId: typeof body['runId'] === 'string' ? body['runId'] : null,
          approverUserId: typeof body['approverUserId'] === 'string' ? body['approverUserId'] : null,
          deviceId: typeof body['deviceId'] === 'string' ? body['deviceId'] : null,
          runnerId: typeof body['runnerId'] === 'string' ? body['runnerId'] : null,
          kind: String(body['kind'] ?? 'tool_approval') as CreateApprovalRequestInput['kind'],
          toolName: typeof body['toolName'] === 'string' ? body['toolName'] : null,
          reason: typeof body['reason'] === 'string' ? body['reason'] : '',
          payload: body['payload'] !== null && typeof body['payload'] === 'object' && !Array.isArray(body['payload'])
            ? body['payload'] as Record<string, unknown>
            : {},
          screenshotSha256: typeof body['screenshotSha256'] === 'string' ? body['screenshotSha256'] : null,
          ...(typeof body['timeoutSeconds'] === 'number' ? { timeoutSeconds: body['timeoutSeconds'] } : {}),
        }
        sendJson(res, 201, await options.backend.createApproval(createInput))
        return
      }
      const aprDecideMatch = /^\/approvals\/([^/]+)\/decision$/u.exec(path)
      if (method === 'POST' && aprDecideMatch !== null) {
        if (options.backend.decideApproval === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        const body = await readJson(req)
        const decideInput: DecideApprovalRequestInput = {
          action: String(body['action'] ?? '') as DecideApprovalRequestInput['action'],
          ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
          ...(Array.isArray(body['answers']) ? { answers: body['answers'] as DecideApprovalRequestInput['answers'] } : {}),
        }
        sendJson(res, 200, await options.backend.decideApproval(safeDecodeParam(aprDecideMatch[1] ?? ''), decideInput))
        return
      }
      const aprShotMatch = /^\/approvals\/([^/]+)\/screenshot$/u.exec(path)
      if (method === 'GET' && aprShotMatch !== null) {
        if (options.backend.getApprovalScreenshotDataUrl === undefined) {
          sendJson(res, 404, { ok: false, error: 'not_supported' })
          return
        }
        const dataUrl = await options.backend.getApprovalScreenshotDataUrl(safeDecodeParam(aprShotMatch[1] ?? ''))
        sendJson(res, 200, { ok: true, dataUrl })
        return
      }
      const aprGetMatch = /^\/approvals\/([^/]+)$/u.exec(path)
      if (method === 'GET' && aprGetMatch !== null) {
        if (options.backend.getApproval === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        const waitMs = Number(url.searchParams.get('waitMs') ?? '0')
        const ac = new AbortController()
        req.once('close', () => ac.abort())
        sendJson(res, 200, await options.backend.getApproval(
          safeDecodeParam(aprGetMatch[1] ?? ''),
          Number.isFinite(waitMs) ? waitMs : 0,
          ac.signal,
        ))
        return
      }
      if (method === 'POST' && path === '/vnc/session') {
        const body = await readJson(req)
        const action = body['action'] === 'start' ? 'start' : 'stop'
        if (options.backend.setVncSession === undefined) {
          sendJson(res, 200, { ok: true, active: false })
          return
        }
        sendJson(res, 200, await options.backend.setVncSession(action))
        return
      }

      req.resume()
      sendJson(res, 404, { error: 'not_found' })
    })().catch((err: unknown) => {
      const rawStatus = typeof (err as { status?: unknown })?.status === 'number'
        ? (err as { status: number }).status
        : typeof (err as { httpStatus?: unknown })?.httpStatus === 'number'
          ? (err as { httpStatus: number }).httpStatus
          : 500
      const status = Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : 500
      const message = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        if (status === 413) res.setHeader('connection', 'close')
        sendJson(res, status, { ok: false, error: message })
      } else {
        res.end()
      }
    })
  })

  const socketEndpoint = await new Promise<string>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    if (socketPath !== undefined) {
      server.listen(socketPath, () => {
        try {
          chmodSync(socketPath, 0o600)
          resolveListen(socketPath)
        } catch (err) {
          rejectListen(err)
        }
      })
    } else {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (addr === null || typeof addr === 'string') {
          rejectListen(new Error('unexpected user control bridge listen address'))
          return
        }
        resolveListen(`http://127.0.0.1:${String(addr.port)}`)
      })
    }
  })

  return {
    socketEndpoint,
    token,
    broadcastRevocation(event) {
      const frame = `data: ${JSON.stringify(event)}\n\n`
      for (const client of [...sseClients]) {
        if (client.destroyed || client.writableEnded) {
          sseClients.delete(client)
          continue
        }
        try {
          client.write(frame)
        } catch (_writeErr) {
          sseClients.delete(client)
        }
      }
    },
    async close() {
      for (const client of [...sseClients]) {
        client.end()
      }
      sseClients.clear()
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections?.()
      })
      if (socketPath !== undefined) rmSync(socketPath, { force: true })
      if (tempSocketDir !== undefined) rmSync(tempSocketDir, { recursive: true, force: true })
    },
  }
}
