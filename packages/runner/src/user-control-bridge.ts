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
