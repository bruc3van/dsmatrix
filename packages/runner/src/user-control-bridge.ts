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

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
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
  PersonalScheduleSyncChunkRequest,
  PersonalScheduleSyncChunkResponse,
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
  listSkillSubmissions?: () => Promise<unknown>
  submitSkill?: (payload: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }) => Promise<unknown>
  withdrawSkillSubmission?: (id: string) => Promise<unknown>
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
  syncPersonalScheduleChunk?: (payload: PersonalScheduleSyncChunkRequest) => Promise<PersonalScheduleSyncChunkResponse>
  syncNow(): Promise<{ ok: boolean; error?: string }>
  enterpriseAction(action: string): Promise<{ ok: boolean; error?: string }>
  listComputerNodes?: () => Promise<{ nodes: ComputerNodeRecord[] }>
  listSchedules?: (options?: { cursor?: string; limit?: number; sourceDeviceId?: string }) => Promise<{
    schedules: unknown[]
    ownedServiceJobs?: unknown[]
    hasMore?: boolean
    nextCursor?: string | null
    totalCount?: number
    sourceDevices?: unknown[]
  }>
  listRuns?: (status?: string) => Promise<{ runs: unknown[]; ownedServiceRuns?: unknown[] }>
  getRunDetail?: (runId: string, options?: { eventOrder?: 'asc' | 'desc'; eventCursor?: string; eventLimit?: number; channel?: string }) => Promise<unknown>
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
  getWorkspace?: () => Promise<unknown>
  getPersonalIm?: () => Promise<unknown>
  createPersonalImBindCode?: (provider: string, accountId?: string) => Promise<unknown>
  startPersonalWeixinQr?: () => Promise<unknown>
  pollPersonalWeixinQr?: (qrId: string) => Promise<unknown>
  unbindPersonalImAccount?: (accountId: string) => Promise<unknown>
  escalateWorkspace?: (payload: Record<string, unknown>, signal?: AbortSignal) => Promise<{ status: number; data: Record<string, unknown> }>
  ackWorkspaceEscalation?: (payload: Record<string, unknown>, signal?: AbortSignal) => Promise<{ status: number; data: Record<string, unknown> }>
  reportWorkspaceGuiActivity?: (signal?: AbortSignal) => Promise<void>
  browserProxy?: (action: 'navigate' | 'interact' | 'screenshot' | 'close', payload: Record<string, unknown>, signal?: AbortSignal) => Promise<{ status: number; data: Record<string, unknown> }>
  onRunHandedOff?: (runId: string) => void
}

export interface UserControlBridgeOptions {
  socketDir: string
  backend: UserControlBridgeBackend
  webManaged?: boolean
}

export interface HostRunDispatchRequest {
  runId: string
  dshSessionId: string
  prompt: string
  permissionMode?: string
}

export interface HostRunDispatchHooks {
  onEvents?: (events: Array<{
    dshSessionId: string
    channel: 'ledger' | 'ops'
    formatVersion: number
    seq: number
    eventType: string
    severity: 'info' | 'warn' | 'error'
    payload: Record<string, unknown>
    occurredAt: number
  }>) => Promise<void> | void
  onArtifact?: (relPath: string, data: Buffer, contentType: string) => Promise<void> | void
  signal?: AbortSignal
  killGraceMs?: number
}

export interface HostRunCompletePayload {
  dshSessionId?: string
  exitCode: number | null
  cancelled: boolean
  finalReason?: string
  errorSummary?: string
  assistantReplyText?: string
}

export interface UserControlBridgeHandle {
  readonly socketEndpoint: string
  readonly token: string
  broadcastRevocation(event: { sessionId?: string; all?: boolean }): void
  hasHostSessionRunner(): boolean
  waitForHostSessionRunner(readyTimeoutMs: number, signal?: AbortSignal): Promise<boolean>
  dispatchHostRun(
    req: HostRunDispatchRequest,
    hooks?: HostRunDispatchHooks,
  ): Promise<HostRunCompletePayload>
  close(): Promise<void>
}

const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_HOST_ARTIFACT_BYTES = 20 * 1024 * 1024
const MAX_HOST_ARTIFACT_CONCURRENCY = 4
const MAX_HOST_ARTIFACTS_PER_RUN = 100
const MAX_HOST_ARTIFACT_TOTAL_BYTES = 100 * 1024 * 1024
const MAX_ARTIFACT_REL_PATH_LENGTH = 240
const MAX_SSE_CLIENTS = 32
const WEB_MANAGED_FORBIDDEN_ACTIONS = new Set([
  'use-personal',
  'sign-out',
  'sign-out-confirmed',
  'leave-organisation',
])

function normalizeAndValidateArtifactRelPath(raw: string): string | undefined {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return undefined
  }
  const normalized = raw.trim().replaceAll('\\', '/')
  if (normalized === '' || normalized.length > MAX_ARTIFACT_REL_PATH_LENGTH) return undefined
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) return undefined
  const segments = normalized.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') return undefined
  }
  return segments.join('/')
}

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
    let settled = false
    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      chunks.length = 0
      rejectBody(err)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      total += chunk.byteLength
      if (total > maxBytes) {
        req.pause()
        finishReject(Object.assign(new Error('payload_too_large'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolveBody(Buffer.concat(chunks))
    })
    req.once('close', () => {
      if (!settled && !req.complete) {
        finishReject(new Error('client_closed'))
      }
    })
    req.on('error', (err) => finishReject(err))
  })
}

function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      chunks.length = 0
      rejectBody(err)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      total += chunk.byteLength
      if (total > maxBytes) {
        req.pause()
        finishReject(Object.assign(new Error('payload_too_large'), { status: 413 }))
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
          rejectBody(Object.assign(new Error('invalid_json'), { status: 400 }))
          return
        }
        resolveBody(parsed as Record<string, unknown>)
      } catch {
        rejectBody(Object.assign(new Error('invalid_json'), { status: 400 }))
      }
    })
    req.once('close', () => {
      if (!settled && !req.complete) {
        finishReject(new Error('client_closed'))
      }
    })
    req.on('error', (err) => finishReject(err))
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
  const hostRunnerClients = new Set<ServerResponse>()
  const hostRunnerWaiters = new Set<(ready: boolean) => void>()
  const pendingHostRuns = new Map<string, {
    client: ServerResponse
    resolve: (result: HostRunCompletePayload) => void
    onEvents?: HostRunDispatchHooks['onEvents']
    onArtifact?: HostRunDispatchHooks['onArtifact']
    inFlightArtifacts: Set<Promise<void>>
    completing: boolean
    artifactCount: number
    artifactBytes: number
  }>()

  const notifyHostRunnerWaiters = (ready: boolean): void => {
    for (const waiter of [...hostRunnerWaiters]) {
      hostRunnerWaiters.delete(waiter)
      waiter(ready)
    }
  }

  const settleHostRunsForClient = (client: ServerResponse): void => {
    hostRunnerClients.delete(client)
    for (const [runId, pending] of [...pendingHostRuns]) {
      if (pending.client !== client) continue
      pendingHostRuns.delete(runId)
      pending.resolve({
        exitCode: 1,
        cancelled: false,
        finalReason: 'host_runner_disconnected',
        errorSummary: 'host session runner disconnected',
      })
    }
  }

  const hostKeepAliveTimer = setInterval(() => {
    for (const client of [...hostRunnerClients]) {
      if (client.destroyed || client.writableEnded) {
        settleHostRunsForClient(client)
        continue
      }
      try {
        client.write(': keepalive\n\n')
      } catch (_keepAliveErr) {
        settleHostRunsForClient(client)
      }
    }
  }, 15_000)
  hostKeepAliveTimer.unref?.()

  const selectLatestHostRunner = (): ServerResponse | undefined => {
    const all = [...hostRunnerClients]
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const client = all[i]
      if (client === undefined || client.destroyed || client.writableEnded) {
        if (client !== undefined) settleHostRunsForClient(client)
        continue
      }
      return client
    }
    return undefined
  }

  const writeToHostRunner = (client: ServerResponse, payload: unknown): boolean => {
    if (client.destroyed || client.writableEnded) {
      settleHostRunsForClient(client)
      return false
    }
    const frame = `data: ${JSON.stringify(payload)}\n\n`
    try {
      client.write(frame)
      return true
    } catch (_writeErr) {
      settleHostRunsForClient(client)
      return false
    }
  }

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

      if (method === 'GET' && path === '/host-runs/stream') {
        if (hostRunnerClients.size >= MAX_SSE_CLIENTS) {
          sendJson(res, 503, { error: 'too_many_sse_clients' })
          return
        }
        // Replace older SSE connections so execute commands are never delivered twice during reconnects.
        for (const existing of [...hostRunnerClients]) {
          try { existing.end() } catch (_endErr) { /* already closed */ }
          settleHostRunsForClient(existing)
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        res.write(': connected\n\n')
        hostRunnerClients.add(res)
        notifyHostRunnerWaiters(true)
        req.once('close', () => { settleHostRunsForClient(res) })
        res.once('close', () => { settleHostRunsForClient(res) })
        res.once('error', () => { settleHostRunsForClient(res) })
        return
      }

      const hostRunEventsMatch = /^\/host-runs\/([^/]+)\/events$/u.exec(path)
      if (method === 'POST' && hostRunEventsMatch !== null) {
        const runId = safeDecodeParam(hostRunEventsMatch[1] ?? '')
        const body = await readJson(req)
        const pending = pendingHostRuns.get(runId)
        if (pending?.onEvents !== undefined && Array.isArray(body['events'])) {
          await pending.onEvents(body['events'] as Parameters<NonNullable<typeof pending.onEvents>>[0])
        }
        sendJson(res, 200, { ok: true })
        return
      }

      const hostRunArtifactMatch = /^\/host-runs\/([^/]+)\/artifacts$/u.exec(path)
      if (method === 'POST' && hostRunArtifactMatch !== null) {
        const runId = safeDecodeParam(hostRunArtifactMatch[1] ?? '')
        const pending = pendingHostRuns.get(runId)
        if (pending === undefined) {
          req.resume()
          sendJson(res, 404, { error: 'host_run_not_found' })
          return
        }
        if (pending.completing) {
          req.resume()
          sendJson(res, 409, { error: 'host_run_completing' })
          return
        }
        if (pending.onArtifact === undefined) {
          req.resume()
          sendJson(res, 501, { error: 'artifact_upload_unavailable' })
          return
        }
        if (pending.inFlightArtifacts.size >= MAX_HOST_ARTIFACT_CONCURRENCY) {
          req.resume()
          sendJson(res, 429, { error: 'too_many_concurrent_artifacts' })
          return
        }
        if (pending.artifactCount + pending.inFlightArtifacts.size >= MAX_HOST_ARTIFACTS_PER_RUN) {
          req.resume()
          sendJson(res, 429, { error: 'artifact_count_limit_exceeded' })
          return
        }
        if (pending.artifactBytes >= MAX_HOST_ARTIFACT_TOTAL_BYTES) {
          req.resume()
          sendJson(res, 413, { error: 'artifact_total_bytes_exceeded' })
          return
        }
        const queryRel = url.searchParams.get('relPath')
        const rawQueryRel = queryRel !== null && queryRel.trim() !== '' ? queryRel : undefined
        const rawHeaderRel = typeof req.headers['x-artifact-rel-path'] === 'string'
          ? safeDecodeParam(req.headers['x-artifact-rel-path'].trim())
          : undefined
        const nonEmptyHeaderRel = rawHeaderRel !== undefined && rawHeaderRel.trim() !== '' ? rawHeaderRel : undefined
        if (
          rawQueryRel !== undefined
          && nonEmptyHeaderRel !== undefined
          && rawQueryRel.trim() !== nonEmptyHeaderRel.trim()
        ) {
          req.resume()
          sendJson(res, 400, { error: 'artifact_path_mismatch' })
          return
        }
        const relPath = normalizeAndValidateArtifactRelPath(rawQueryRel ?? nonEmptyHeaderRel ?? '')
        if (relPath === undefined) {
          req.resume()
          sendJson(res, 400, { error: 'invalid_artifact_path' })
          return
        }
        const onArtifact = pending.onArtifact
        let artifactOutcome: { sha256: string; sizeBytes: number } | undefined
        const uploadTask = (async () => {
          const remainingBudget = MAX_HOST_ARTIFACT_TOTAL_BYTES - pending.artifactBytes
          if (remainingBudget <= 0) {
            throw Object.assign(new Error('artifact_total_bytes_exceeded'), { status: 413 })
          }
          const data = await readRawBody(req, Math.min(MAX_HOST_ARTIFACT_BYTES, remainingBudget))
          if (pending.artifactBytes + data.byteLength > MAX_HOST_ARTIFACT_TOTAL_BYTES) {
            throw Object.assign(new Error('artifact_total_bytes_exceeded'), { status: 413 })
          }
          const computedSha = createHash('sha256').update(data).digest('hex')
          const providedSha = typeof req.headers['x-dsmatrix-content-sha256'] === 'string'
            ? req.headers['x-dsmatrix-content-sha256'].trim().toLowerCase()
            : computedSha
          if (providedSha !== computedSha) {
            throw Object.assign(new Error('sha256_mismatch'), { status: 400 })
          }
          const contentType = typeof req.headers['content-type'] === 'string' && req.headers['content-type'].trim() !== ''
            ? req.headers['content-type'].trim()
            : 'application/octet-stream'
          pending.artifactCount += 1
          pending.artifactBytes += data.byteLength
          try {
            await onArtifact(relPath, data, contentType)
          } catch (uploadErr) {
            pending.artifactCount = Math.max(0, pending.artifactCount - 1)
            pending.artifactBytes = Math.max(0, pending.artifactBytes - data.byteLength)
            throw uploadErr
          }
          artifactOutcome = { sha256: computedSha, sizeBytes: data.byteLength }
        })()
        const tracked = uploadTask.then(() => undefined, () => undefined)
        pending.inFlightArtifacts.add(tracked)
        try {
          await uploadTask
        } finally {
          pending.inFlightArtifacts.delete(tracked)
        }
        sendJson(res, 201, {
          ok: true,
          relPath,
          sha256: artifactOutcome?.sha256 ?? '',
          sizeBytes: artifactOutcome?.sizeBytes ?? 0,
        })
        return
      }

      const hostRunCompleteMatch = /^\/host-runs\/([^/]+)\/complete$/u.exec(path)
      if (method === 'POST' && hostRunCompleteMatch !== null) {
        const runId = safeDecodeParam(hostRunCompleteMatch[1] ?? '')
        const body = await readJson(req)
        const pending = pendingHostRuns.get(runId)
        if (pending !== undefined) {
          pending.completing = true
          if (pending.inFlightArtifacts.size > 0) {
            let drainTimer: ReturnType<typeof setTimeout> | undefined
            await Promise.race([
              Promise.allSettled([...pending.inFlightArtifacts]),
              new Promise<void>((resolveDrain) => {
                drainTimer = setTimeout(resolveDrain, 10_000)
                drainTimer.unref?.()
              }),
            ])
            if (drainTimer !== undefined) clearTimeout(drainTimer)
          }
          pendingHostRuns.delete(runId)
          pending.resolve({
            ...(typeof body['dshSessionId'] === 'string' ? { dshSessionId: body['dshSessionId'] } : {}),
            exitCode: typeof body['exitCode'] === 'number' ? body['exitCode'] : null,
            cancelled: body['cancelled'] === true,
            ...(typeof body['finalReason'] === 'string' ? { finalReason: body['finalReason'] } : {}),
            ...(typeof body['errorSummary'] === 'string' ? { errorSummary: body['errorSummary'] } : {}),
            ...(typeof body['assistantReplyText'] === 'string' && body['assistantReplyText'] !== '' ? { assistantReplyText: body['assistantReplyText'] } : {}),
          })
        }
        sendJson(res, 200, { ok: true })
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
      if (method === 'GET' && path === '/skills/submissions') {
        if (options.backend.listSkillSubmissions === undefined) {
          sendJson(res, 200, { submissions: [] })
          return
        }
        sendJson(res, 200, await options.backend.listSkillSubmissions())
        return
      }
      if (method === 'POST' && path === '/skills/submissions') {
        if (options.backend.submitSkill === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        const body = await readJson(req, 3_000_000)
        const rawFiles = body['files']
        const files: Record<string, string> = {}
        if (rawFiles !== null && typeof rawFiles === 'object' && !Array.isArray(rawFiles)) {
          for (const [k, v] of Object.entries(rawFiles as Record<string, unknown>)) {
            if (typeof v === 'string') files[k] = v
          }
        }
        sendJson(res, 201, await options.backend.submitSkill({
          skillId: String(body['skillId'] ?? ''),
          title: String(body['title'] ?? ''),
          ...(typeof body['description'] === 'string' ? { description: body['description'] } : {}),
          files,
          ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
        }))
        return
      }
      const skillSubDeleteMatch = /^\/skills\/submissions\/([^/]+)$/u.exec(path)
      if (method === 'DELETE' && skillSubDeleteMatch !== null) {
        if (options.backend.withdrawSkillSubmission === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        sendJson(res, 200, await options.backend.withdrawSkillSubmission(safeDecodeParam(skillSubDeleteMatch[1] ?? '')))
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
      if (method === 'PUT' && path === '/schedules/sync/chunks') {
        if (options.backend.syncPersonalScheduleChunk === undefined) {
          sendJson(res, 404, { ok: false, error: 'not_supported' })
          return
        }
        const body = await readJson(req)
        const sourceDeviceId = typeof body['sourceDeviceId'] === 'string' ? body['sourceDeviceId'] : ''
        const syncId = typeof body['syncId'] === 'string' ? body['syncId'] : ''
        const chunkIndex = typeof body['chunkIndex'] === 'number' ? body['chunkIndex'] : -1
        const totalChunks = typeof body['totalChunks'] === 'number' ? body['totalChunks'] : 0
        const entries = Array.isArray(body['entries']) ? body['entries'] as PersonalScheduleSyncChunkRequest['entries'] : []
        const disableResults = Array.isArray(body['disableResults'])
          ? body['disableResults'] as NonNullable<PersonalScheduleSyncChunkRequest['disableResults']>
          : undefined
        sendJson(res, 200, await options.backend.syncPersonalScheduleChunk({
          sourceDeviceId,
          syncId,
          chunkIndex,
          totalChunks,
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
          sendJson(res, 200, { schedules: [], ownedServiceJobs: [] })
          return
        }
        const cursor = url.searchParams.get('cursor')?.trim() || undefined
        const sourceDeviceId = url.searchParams.get('sourceDeviceId')?.trim() || undefined
        const rawLimit = url.searchParams.get('limit')?.trim() ?? ''
        const parsedLimit = rawLimit !== '' ? Number(rawLimit) : Number.NaN
        const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.floor(parsedLimit) : undefined
        const hasOpts = cursor !== undefined || sourceDeviceId !== undefined || limit !== undefined
        sendJson(res, 200, await options.backend.listSchedules(hasOpts ? {
          ...(cursor !== undefined ? { cursor } : {}),
          ...(sourceDeviceId !== undefined ? { sourceDeviceId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        } : undefined))
        return
      }
      if (method === 'GET' && path === '/runs') {
        if (options.backend.listRuns === undefined) {
          sendJson(res, 200, { runs: [], ownedServiceRuns: [] })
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
          ...(typeof body['targetDeviceId'] === 'string' && body['targetDeviceId'].trim() !== '' ? { targetDeviceId: body['targetDeviceId'].trim() } : {}),
          ...(body['targetCloudWorkspace'] === true ? { targetCloudWorkspace: true } : {}),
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
        const rawOrder = url.searchParams.get('eventOrder')
        const eventOrder = rawOrder === 'desc' || rawOrder === 'asc' ? rawOrder : undefined
        const eventCursor = url.searchParams.get('eventCursor')?.trim() || undefined
        const rawEventLimit = url.searchParams.get('eventLimit')?.trim() ?? ''
        const parsedEventLimit = rawEventLimit !== '' ? Number(rawEventLimit) : Number.NaN
        const eventLimit = Number.isFinite(parsedEventLimit) && parsedEventLimit > 0 ? Math.floor(parsedEventLimit) : undefined
        const channel = url.searchParams.get('channel')?.trim() || undefined
        const hasOpts = eventOrder !== undefined || eventCursor !== undefined || eventLimit !== undefined || channel !== undefined
        sendJson(res, 200, await options.backend.getRunDetail(
          safeDecodeParam(runDetailMatch[1] ?? ''),
          hasOpts ? {
            ...(eventOrder !== undefined ? { eventOrder } : {}),
            ...(eventCursor !== undefined ? { eventCursor } : {}),
            ...(eventLimit !== undefined ? { eventLimit } : {}),
            ...(channel !== undefined ? { channel } : {}),
          } : undefined,
        ))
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
      if (method === 'GET' && path === '/workspace') {
        if (options.backend.getWorkspace === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        sendJson(res, 200, await options.backend.getWorkspace())
        return
      }
      if (method === 'POST' && path === '/workspace/escalate') {
        if (options.backend.escalateWorkspace === undefined) {
          req.resume()
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        const body = await readJson(req)
        const ac = new AbortController()
        const onResClose = (): void => {
          if (!res.writableEnded) ac.abort()
        }
        res.once('close', onResClose)
        let out: { status: number; data: Record<string, unknown> }
        try {
          out = await options.backend.escalateWorkspace(body, ac.signal)
        } finally {
          res.removeListener('close', onResClose)
        }
        if (out.status === 202 && typeof body['currentRunId'] === 'string' && body['currentRunId'].trim() !== '') {
          options.backend.onRunHandedOff?.(body['currentRunId'].trim())
        }
        sendJson(res, out.status, out.data)
        return
      }
      if (method === 'GET' && path === '/im/personal') {
        if (options.backend.getPersonalIm === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        sendJson(res, 200, await options.backend.getPersonalIm())
        return
      }
      if (method === 'POST' && path === '/im/personal/bind-code') {
        if (options.backend.createPersonalImBindCode === undefined) {
          req.resume()
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        const body = await readJson(req)
        const provider = typeof body['provider'] === 'string' ? body['provider'] : 'wecom'
        const accountId = typeof body['accountId'] === 'string' ? body['accountId'] : undefined
        sendJson(res, 201, await options.backend.createPersonalImBindCode(provider, accountId))
        return
      }
      if (method === 'POST' && path === '/im/personal/weixin/qr/start') {
        await readJson(req)
        if (options.backend.startPersonalWeixinQr === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        sendJson(res, 201, await options.backend.startPersonalWeixinQr())
        return
      }
      const wxPollMatch = /^\/im\/personal\/weixin\/qr\/poll\/([^/]+)$/u.exec(path)
      if (method === 'GET' && wxPollMatch !== null) {
        if (options.backend.pollPersonalWeixinQr === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        sendJson(res, 200, await options.backend.pollPersonalWeixinQr(safeDecodeParam(wxPollMatch[1] ?? '')))
        return
      }
      const imUnbindMatch = /^\/im\/personal\/accounts\/([^/]+)$/u.exec(path)
      if (method === 'DELETE' && imUnbindMatch !== null) {
        if (options.backend.unbindPersonalImAccount === undefined) {
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        sendJson(res, 200, await options.backend.unbindPersonalImAccount(safeDecodeParam(imUnbindMatch[1] ?? '')))
        return
      }
      if (method === 'POST' && path === '/workspace/escalate-ack') {
        if (options.backend.ackWorkspaceEscalation === undefined) {
          req.resume()
          sendJson(res, 200, { ok: true })
          return
        }
        const body = await readJson(req)
        const out = await options.backend.ackWorkspaceEscalation(body)
        sendJson(res, out.status, out.data)
        return
      }
      if (method === 'POST' && path === '/workspace/gui-activity') {
        await readJson(req)
        if (options.backend.reportWorkspaceGuiActivity !== undefined) {
          await options.backend.reportWorkspaceGuiActivity()
        }
        sendJson(res, 200, { ok: true })
        return
      }
      const browserMatch = /^\/browser\/(navigate|interact|screenshot|close)$/u.exec(path)
      if (method === 'POST' && browserMatch !== null) {
        if (options.backend.browserProxy === undefined) {
          req.resume()
          sendJson(res, 501, { ok: false, error: 'not_supported' })
          return
        }
        const action = browserMatch[1] as 'navigate' | 'interact' | 'screenshot' | 'close'
        const body = await readJson(req)
        const ac = new AbortController()
        const onResClose = (): void => {
          if (!res.writableEnded) ac.abort()
        }
        res.once('close', onResClose)
        let out: { status: number; data: Record<string, unknown> }
        try {
          out = await options.backend.browserProxy(action, body, ac.signal)
        } finally {
          res.removeListener('close', onResClose)
        }
        sendJson(res, out.status, out.data)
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
      const rawCode = (err as { code?: unknown })?.code
      const message = typeof rawCode === 'string' && rawCode.trim() !== ''
        ? rawCode.trim()
        : err instanceof Error ? err.message : String(err)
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
    hasHostSessionRunner() {
      return selectLatestHostRunner() !== undefined
    },
    waitForHostSessionRunner(readyTimeoutMs, signal) {
      if (selectLatestHostRunner() !== undefined) return Promise.resolve(true)
      if (signal?.aborted === true) return Promise.resolve(false)
      const timeoutMs = Math.max(0, readyTimeoutMs)
      if (timeoutMs === 0) return Promise.resolve(false)
      return new Promise<boolean>((resolveWait) => {
        let settled = false
        const finish = (ready: boolean): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          hostRunnerWaiters.delete(onReady)
          resolveWait(ready)
        }
        const onReady = (ready: boolean): void => finish(ready)
        const onAbort = (): void => finish(false)
        const timer = setTimeout(() => finish(false), timeoutMs)
        timer.unref?.()
        hostRunnerWaiters.add(onReady)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
    dispatchHostRun(req, hooks) {
      return new Promise<HostRunCompletePayload>((resolveRun, rejectRun) => {
        if (hooks?.signal?.aborted === true) {
          resolveRun({
            dshSessionId: req.dshSessionId,
            exitCode: 1,
            cancelled: true,
            finalReason: 'cancelled',
          })
          return
        }
        const targetClient = selectLatestHostRunner()
        if (targetClient === undefined) {
          rejectRun(new Error('host_session_runner_unavailable'))
          return
        }
        let settled = false
        let abortGraceTimer: ReturnType<typeof setTimeout> | undefined
        const cleanup = (): void => {
          if (abortGraceTimer !== undefined) {
            clearTimeout(abortGraceTimer)
            abortGraceTimer = undefined
          }
          hooks?.signal?.removeEventListener('abort', onAbort)
          pendingHostRuns.delete(req.runId)
        }
        const settle = (result: HostRunCompletePayload): void => {
          if (settled) return
          settled = true
          cleanup()
          resolveRun(result)
        }
        const onAbort = (): void => {
          const sentCancel = writeToHostRunner(targetClient, { type: 'cancel', runId: req.runId })
          if (!sentCancel) {
            settle({ dshSessionId: req.dshSessionId, exitCode: 1, cancelled: true, finalReason: 'cancelled' })
            return
          }
          if (abortGraceTimer === undefined) {
            const graceMs = Math.max(200, hooks?.killGraceMs ?? 5_000)
            abortGraceTimer = setTimeout(() => {
              settle({ dshSessionId: req.dshSessionId, exitCode: 1, cancelled: true, finalReason: 'cancelled' })
            }, graceMs)
            abortGraceTimer.unref?.()
          }
        }
        pendingHostRuns.set(req.runId, {
          client: targetClient,
          ...(hooks?.onEvents !== undefined ? { onEvents: hooks.onEvents } : {}),
          ...(hooks?.onArtifact !== undefined ? { onArtifact: hooks.onArtifact } : {}),
          inFlightArtifacts: new Set(),
          completing: false,
          artifactCount: 0,
          artifactBytes: 0,
          resolve: settle,
        })
        hooks?.signal?.addEventListener('abort', onAbort, { once: true })
        const delivered = writeToHostRunner(targetClient, {
          type: 'execute',
          runId: req.runId,
          dshSessionId: req.dshSessionId,
          prompt: req.prompt,
          ...(req.permissionMode !== undefined ? { permissionMode: req.permissionMode } : {}),
        })
        if (!delivered) {
          cleanup()
          rejectRun(new Error('host_session_runner_unavailable'))
        }
      })
    },
    async close() {
      clearInterval(hostKeepAliveTimer)
      notifyHostRunnerWaiters(false)
      for (const client of [...sseClients]) {
        client.end()
      }
      sseClients.clear()
      for (const client of [...hostRunnerClients]) {
        client.end()
      }
      hostRunnerClients.clear()
      for (const [runId, pending] of [...pendingHostRuns]) {
        pendingHostRuns.delete(runId)
        pending.resolve({ exitCode: 1, cancelled: true, finalReason: 'bridge_closed', errorSummary: `bridge closed during host run ${runId}` })
      }
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections?.()
      })
      if (socketPath !== undefined) rmSync(socketPath, { force: true })
      if (tempSocketDir !== undefined) rmSync(tempSocketDir, { recursive: true, force: true })
    },
  }
}
