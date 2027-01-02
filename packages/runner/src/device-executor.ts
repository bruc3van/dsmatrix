/**
 * Unified device-targeted run executor shared by Desktop (`src/pro/extension.ts`)
 * and Web/Virtual-Desktop (`packages/runner/src/web-cli.ts`).
 *
 * - Always verifies per-run `signedDesiredState` against trusted organisation keys
 *   before creating any files or spawning any process.
 * - Always runs `createLeaseMonitor` to enforce immediate termination on terminal
 *   lease/auth errors (401/403/404/409) or server lease expiry.
 * - Routes independent runs and headless-compatible (`sessionPreset === null`)
 *   session continuations to an isolated `dsh --profile headless` process with
 *   per-run `gatewayKey`/`kbRunToken`/HMAC plugin policy and shared persistent
 *   `<deviceDshHome>/sessions` storage.
 * - Routes preset-backed interactive session continuations (`sessionPreset !== null`)
 *   to the running Host's `hostSessionRunner` over the authenticated `UserControlBridge`.
 */

import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  CONTROL_BRIDGE_SOCKET_ENV,
  CONTROL_BRIDGE_TOKEN_ENV,
  validateDesiredState,
  verifyDocument,
  type ApprovalRequestRecord,
  type CreateApprovalRequestInput,
  type DecideApprovalRequestInput,
  type DesiredState,
  type PublicKeyRecord,
  type RunnerCompleteRequest,
  type RunnerEventsBatchRequest,
  type RunnerHeartbeatRequest,
  type RunnerLeasedRun,
  type WebWorkspaceKind,
} from '@dsmatrix/protocol'
import {
  applyDesiredState,
  LOCKED_OVERLAY_FILENAME,
  LOCKED_PATCH_IDS,
  PLUGIN_MARKET_BUNDLE,
  type BuiltinPluginEntries,
  type VirtualDesktopCuaOptions,
} from '@dsmatrix/runtime-reconciler'
import { resolveFencedManagedHomeDir } from '@dsmatrix/security-policy'
import { buildEffectiveDlpRules, compileDlpEngine } from '@dsmatrix/security-policy/dlp'
import { normalizeAndValidateArtifactRelPath } from './control-bridge-http.ts'
import { cleanupRunDirectory, type SpawnSpec } from './executor.ts'
import { prepareDeviceRunInputMedia } from './input-attachments.ts'
import { ensureSkillBundlesInDir } from './skill-cache.ts'
import { rebaseDesiredStateServerOrigin } from './server-origin-rebase.ts'
import { createLeaseMonitor, isTerminalLeaseError, submitCompletionWithRetry, type LeaseMonitorHandle } from './lease-guard.ts'
import { extractAssistantTextFromPayload, redactAndCapReplyText } from './reply-extract.ts'
import type { HostRunCompletePayload, HostRunDispatchRequest } from './user-control-bridge.ts'

const RUN_ID_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const MAX_STDOUT_LINE_CHARS = 256 * 1024
const MAX_BRIDGE_EVENTS_BYTES = 4 * 1024 * 1024
const MAX_BRIDGE_ARTIFACT_BYTES = 100 * 1024 * 1024
const ERROR_REDACTION_ENGINE = compileDlpEngine(buildEffectiveDlpRules({ enabled: true, action: 'redact' }))
const ERROR_REDACTION_HMAC_KEY = randomBytes(32)
const URL_SECRET_QUERY_RE = /([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|sig|signature)=)[^&\s"'<>]+/gi

const CHILD_ENV_PASSTHROUGH = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
  'NODE_PATH', 'LANG', 'LC_ALL', 'VIRTUAL_ENV', 'DISPLAY', 'XDG_RUNTIME_DIR',
  ...(process.platform === 'win32' ? ['SystemRoot', 'COMSPEC', 'PATHEXT', 'USERPROFILE'] : []),
] as const

export interface DeviceRunCallbacks {
  heartbeat(runId: string, leaseToken: string, body: RunnerHeartbeatRequest, signal?: AbortSignal): Promise<{ ok: true; leaseExpiresAt: number; leaseTtlMs?: number; cancel: boolean }>
  postEvents(runId: string, leaseToken: string, body: RunnerEventsBatchRequest): Promise<{ accepted: number; duplicates: number }>
  complete(runId: string, leaseToken: string, body: RunnerCompleteRequest, signal?: AbortSignal): Promise<unknown>
  uploadArtifact?: (runId: string, leaseToken: string, relPath: string, data: Buffer, contentType: string) => Promise<unknown>
  downloadInputAttachment?: (runId: string, leaseToken: string, attachmentId: string, expectedSha256: string, signal?: AbortSignal) => Promise<Buffer>
  fetchSkillBundle?: (sha256: string, signal?: AbortSignal) => Promise<Record<string, string>>
  createApproval?: (input: CreateApprovalRequestInput) => Promise<ApprovalRequestRecord>
  getApproval?: (id: string, waitMs?: number, signal?: AbortSignal) => Promise<ApprovalRequestRecord>
  decideApproval?: (id: string, input: DecideApprovalRequestInput) => Promise<ApprovalRequestRecord>
  uploadApprovalScreenshot?: (png: Buffer) => Promise<{ sha256: string; sizeBytes: number }>
  captureApprovalScreenshot?: () => Promise<{ sha256: string; sizeBytes: number } | undefined>
  setVncSession?: (action: 'start' | 'stop') => Promise<{ ok: boolean; active?: boolean }>
  escalateWorkspace?: (payload: Record<string, unknown>, signal?: AbortSignal) => Promise<{ status: number; data: Record<string, unknown> }>
  ackWorkspaceEscalation?: (payload: Record<string, unknown>, signal?: AbortSignal) => Promise<{ status: number; data: Record<string, unknown> }>
  reportWorkspaceGuiActivity?: (signal?: AbortSignal) => Promise<void>
  browserProxy?: (action: 'navigate' | 'interact' | 'screenshot' | 'close', payload: Record<string, unknown>, signal?: AbortSignal) => Promise<{ status: number; data: Record<string, unknown> }>
  registerHandOffListener?: (runId: string, onHandedOff: () => void) => () => void
  hasHostSessionRunner?: () => boolean
  waitForHostSessionRunner?: (readyTimeoutMs: number, signal?: AbortSignal) => Promise<boolean>
  dispatchHostRun?: (
    req: HostRunDispatchRequest,
    hooks?: {
      onEvents?: (events: RunnerEventsBatchRequest['events']) => Promise<void> | void
      onArtifact?: (relPath: string, data: Buffer, contentType: string) => Promise<void> | void
      signal?: AbortSignal
      killGraceMs?: number
    },
  ) => Promise<HostRunCompletePayload>
}

export interface ExecuteDeviceRunOptions {
  run: RunnerLeasedRun
  deviceId: string
  serverUrl: string
  trustedKeys: readonly PublicKeyRecord[]
  deviceDshHome: string
  runRoot: string
  workDir: string
  skillCacheDir: string
  builtinPlugins?: BuiltinPluginEntries
  pluginManagerGuardPath?: string
  virtualDesktopCua?: VirtualDesktopCuaOptions
  webManaged?: boolean
  workspaceKind?: WebWorkspaceKind
  requireHostSessionForContinuations?: boolean
  hostSessionReadyTimeoutMs?: number
  workingDirectoryMigration?: {
    readonly legacyHomeDir: string
    readonly userHomeDir: string
  }
  dshBin?: string
  spawnSpec?: SpawnSpec
  allowWithoutPolicyPlugin?: boolean
  extraEnv?: NodeJS.ProcessEnv
  heartbeatIntervalMs?: number
  killGraceMs?: number
  leasedAtMono?: number
  signal?: AbortSignal
  callbacks: DeviceRunCallbacks
}

export interface ExecuteDeviceRunResult {
  runId: string
  dshSessionId?: string
  exitCode: number | null
  exitSignal: string | null
  timedOut: boolean
  cancelled: boolean
  finalReason?: string
  errorSummary?: string
  completionStatus?: 'delivered' | 'pending_confirmation' | 'lease_lost' | 'handed_off' | 'skipped'
  completionError?: string
  mode: 'headless' | 'host_session' | 'rejected'
}

function redactErrorSummary(raw: string): string {
  const trimmed = raw.trim().slice(0, 2000).replace(URL_SECRET_QUERY_RE, '$1[REDACTED]')
  if (trimmed === '') return ''
  const res = ERROR_REDACTION_ENGINE.scanText(trimmed, { hmacKey: ERROR_REDACTION_HMAC_KEY, actionOverride: 'redact' })
  return res.redactedText.slice(0, 1000)
}

function resolveGatewayCredentialName(state: DesiredState): string {
  const providers = Object.values(state.models?.providers ?? {})
  for (const route of providers) {
    if (typeof route.credential === 'string' && route.credential === 'DSMATRIX_ORG_GATEWAY_KEY') {
      return route.credential
    }
  }
  for (const route of providers) {
    if (typeof route.credential === 'string' && route.credential.trim() !== '') {
      return route.credential.trim()
    }
  }
  return 'DSMATRIX_ORG_GATEWAY_KEY'
}

function writeSignedPluginPolicyFile(filePath: string, state: DesiredState, hmacKeyHex: string): void {
  const lockedIds = [...LOCKED_PATCH_IDS]
  if ((state.mcp?.length ?? 0) > 0 && !lockedIds.includes('mcp-manager')) {
    lockedIds.push('mcp-manager')
  }
  const required = (state.plugins?.required ?? [])
    .filter((plugin) => plugin.policy === undefined || plugin.policy === 'exact' || plugin.policy === 'min')
    .map((plugin) => plugin.name)
  if ((state.plugins?.indexes?.length ?? 0) > 0 && !required.includes(PLUGIN_MARKET_BUNDLE)) {
    required.push(PLUGIN_MARKET_BUNDLE)
  }
  const blocked = [...(state.plugins?.blocked ?? [])]
  const canonical = JSON.stringify({ available: true, blocked, required, lockedIds })
  const hmac = createHmac('sha256', Buffer.from(hmacKeyHex, 'hex')).update(canonical).digest('hex')
  writeFileSync(
    filePath,
    JSON.stringify({ available: true, blocked, required, lockedIds, hmac }, null, 2) + '\n',
    { mode: 0o600 },
  )
}

function killProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return
  const tryKill = (): void => {
    if (process.platform !== 'win32') {
      process.kill(-pid, signal)
    } else if (signal === 'SIGKILL') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).unref()
    } else {
      process.kill(pid, signal)
    }
  }
  try {
    tryKill()
  } catch (_alreadyExited) {
    // Process group already exited before signal delivery.
  }
}

function readFirstLineUtf8(filePath: string, maxBytes = 64 * 1024): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(maxBytes)
    const read = readSync(fd, buf, 0, maxBytes, 0)
    if (read <= 0) return undefined
    const text = buf.subarray(0, read).toString('utf8')
    const nl = text.indexOf('\n')
    return (nl >= 0 ? text.slice(0, nl) : text).trim()
  } catch (_readErr) {
    // Missing or unreadable session file falls back to default workDir.
    return undefined
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch (_closeErr) { /* ignore close error */ }
    }
  }
}

export function resolveRecordedSessionCwd(
  sessionsRoot: string,
  sessionId: string | undefined,
  workingDirectoryMigration?: { readonly legacyHomeDir: string; readonly userHomeDir: string },
): string | undefined {
  if (sessionId === undefined || sessionId === '' || !existsSync(sessionsRoot)) return undefined
  const stack = [sessionsRoot]
  let visited = 0
  while (stack.length > 0 && visited < 500) {
    const dir = stack.pop() as string
    visited += 1
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch (_dirErr) {
      continue
    }
    for (const name of entries) {
      const full = join(dir, name)
      let st
      try {
        st = lstatSync(full)
      } catch (_statErr) {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        if (name === sessionId || visited < 64) stack.push(full)
        continue
      }
      if (name === `${sessionId}.jsonl` || (name.endsWith('.jsonl') && full.includes(sessionId))) {
        const line = readFirstLineUtf8(full)
        if (line === undefined || line === '') continue
        let parsed: { id?: unknown; cwd?: unknown; header?: { id?: unknown; cwd?: unknown } }
        try {
          parsed = JSON.parse(line) as { id?: unknown; cwd?: unknown; header?: { id?: unknown; cwd?: unknown } }
        } catch (_parseErr) {
          // Malformed JSONL header line; continue scanning.
          continue
        }
        const recId = typeof parsed.header?.id === 'string' ? parsed.header.id : (typeof parsed.id === 'string' ? parsed.id : undefined)
        const recCwd = typeof parsed.header?.cwd === 'string' ? parsed.header.cwd : (typeof parsed.cwd === 'string' ? parsed.cwd : undefined)
        if (recId === sessionId && recCwd !== undefined && recCwd !== '') {
          let existingDir = false
          try {
            existingDir = statSync(recCwd).isDirectory()
          } catch (_missingDir) {
            existingDir = false
          }
          if (existingDir) return resolve(recCwd)
          if (workingDirectoryMigration !== undefined) {
            const migrated = resolveFencedManagedHomeDir(
              recCwd,
              workingDirectoryMigration.legacyHomeDir,
              workingDirectoryMigration.userHomeDir,
              { create: true },
            )
            if (migrated !== undefined) return migrated
          }
        }
      }
    }
  }
  return undefined
}

function constantTimeBearer(header: string | undefined, expected: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const provided = Buffer.from(header.slice(7), 'utf8')
  const want = Buffer.from(expected, 'utf8')
  if (provided.byteLength !== want.byteLength) return false
  return timingSafeEqual(provided, want)
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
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

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw Object.assign(new Error('invalid_path_param'), { status: 400 })
  }
}

async function startDeviceRunBridge(params: {
  runDir: string
  runId: string
  leaseToken: string
  callbacks: DeviceRunCallbacks
  getCapturedSessionId?: () => string | undefined
  onAssistantReplyText?: (text: string) => void
  onHandedOff?: () => void
}): Promise<{ socketEndpoint: string; token: string; close(): Promise<void> }> {
  const readJsonObjectBody = async (req: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> => {
    const raw = (await readRawBody(req, maxBytes)).toString('utf8').trim()
    if (raw === '') return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw Object.assign(new Error('invalid_json'), { status: 400 })
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('invalid_json'), { status: 400 })
    }
    return parsed as Record<string, unknown>
  }
  const token = randomBytes(32).toString('base64url')
  const useUnixSocket = process.platform !== 'win32'
  let tempSocketDir: string | undefined
  let socketPath: string | undefined
  if (useUnixSocket) {
    const candidate = join(params.runDir, 'bridge.sock')
    if (Buffer.byteLength(candidate, 'utf8') < 100) {
      socketPath = candidate
    } else {
      const shortBase = process.platform === 'darwin' ? '/tmp' : tmpdir()
      tempSocketDir = mkdtempSync(join(shortBase, 'dsm-d-'))
      chmodSync(tempSocketDir, 0o700)
      socketPath = join(tempSocketDir, 'b.sock')
    }
    rmSync(socketPath, { force: true })
  }

  const createdApprovalIds = new Set<string>()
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

      if (method === 'POST' && path === '/events') {
        const raw = await readRawBody(req, MAX_BRIDGE_EVENTS_BYTES)
        const parsed = JSON.parse(raw.toString('utf8')) as RunnerEventsBatchRequest
        if (params.onAssistantReplyText !== undefined && Array.isArray(parsed.events)) {
          for (const ev of parsed.events) {
            if (ev?.eventType === 'assistant/message') {
              const extracted = extractAssistantTextFromPayload(ev.payload)
              if (extracted !== undefined && extracted !== '') params.onAssistantReplyText(extracted)
            }
          }
        }
        const out = await params.callbacks.postEvents(params.runId, params.leaseToken, parsed)
        sendJson(res, 200, out)
        return
      }
      if (method === 'POST' && path === '/artifacts') {
        if (params.callbacks.uploadArtifact === undefined) {
          req.resume()
          sendJson(res, 501, { error: 'artifact_upload_unavailable' })
          return
        }
        const queryRel = url.searchParams.get('relPath')
        const rawHeaderRel = typeof req.headers['x-artifact-rel-path'] === 'string'
          ? safeDecode(req.headers['x-artifact-rel-path'].trim())
          : undefined
        if (queryRel !== null && rawHeaderRel !== undefined && queryRel.trim() !== '' && rawHeaderRel.trim() !== '' && queryRel.trim() !== rawHeaderRel.trim()) {
          req.resume()
          sendJson(res, 400, { error: 'artifact_path_mismatch' })
          return
        }
        const relPath = normalizeAndValidateArtifactRelPath((queryRel ?? rawHeaderRel ?? '').trim())
        if (relPath === undefined) { req.resume(); sendJson(res, 400, { error: 'invalid_artifact_path' }); return }
        const tmpFile = join(params.runDir, `.art-${randomBytes(8).toString('hex')}.tmp`)
        const hasher = createHash('sha256')
        let totalBytes = 0
        try {
          await new Promise<void>((resolveWrite, rejectWrite) => {
            const outStream = createWriteStream(tmpFile, { mode: 0o600 })
            let settled = false
            const finishResolve = (): void => {
              if (settled) return
              settled = true
              resolveWrite()
            }
            const finishReject = (err: Error): void => {
              if (settled) return
              settled = true
              outStream.destroy()
              rejectWrite(err)
            }
            req.on('data', (chunk: Buffer) => {
              if (settled) return
              totalBytes += chunk.byteLength
              if (totalBytes > MAX_BRIDGE_ARTIFACT_BYTES) {
                req.pause()
                finishReject(Object.assign(new Error('payload_too_large'), { status: 413 }))
                return
              }
              hasher.update(chunk)
              if (!outStream.write(chunk)) {
                req.pause()
                outStream.once('drain', () => {
                  if (!settled) req.resume()
                })
              }
            })
            req.once('end', () => {
              if (!settled) outStream.end()
            })
            req.once('close', () => {
              if (!settled && !req.complete) {
                finishReject(new Error('client_closed'))
              }
            })
            req.once('error', (err) => finishReject(err))
            outStream.once('error', (err) => finishReject(err))
            outStream.once('finish', finishResolve)
          })
          const computedSha = hasher.digest('hex')
          const providedSha = typeof req.headers['x-dsmatrix-content-sha256'] === 'string'
            ? req.headers['x-dsmatrix-content-sha256'].trim().toLowerCase()
            : computedSha
          if (providedSha !== computedSha) {
            sendJson(res, 400, { error: 'sha256_mismatch' })
            return
          }
          const data = readFileSync(tmpFile)
          const contentType = typeof req.headers['content-type'] === 'string'
            ? req.headers['content-type']
            : 'application/octet-stream'
          const out = await params.callbacks.uploadArtifact(params.runId, params.leaseToken, relPath, data, contentType)
          sendJson(res, 201, out)
        } finally {
          rmSync(tmpFile, { force: true })
        }
        return
      }
      if (method === 'POST' && path === '/approvals/capture-screenshot') {
        if (params.callbacks.captureApprovalScreenshot === undefined) {
          req.resume()
          sendJson(res, 501, { error: 'not_supported' })
          return
        }
        req.resume()
        const captured = await params.callbacks.captureApprovalScreenshot()
        if (captured === undefined) {
          sendJson(res, 204, {})
          return
        }
        sendJson(res, 201, captured)
        return
      }
      if (method === 'POST' && path === '/approvals/screenshot') {
        if (params.callbacks.uploadApprovalScreenshot === undefined) {
          req.resume()
          sendJson(res, 501, { error: 'not_supported' })
          return
        }
        const raw = await readRawBody(req, 10 * 1024 * 1024)
        sendJson(res, 201, await params.callbacks.uploadApprovalScreenshot(raw))
        return
      }
      if (method === 'POST' && path === '/approvals') {
        if (params.callbacks.createApproval === undefined) {
          req.resume()
          sendJson(res, 501, { error: 'not_supported' })
          return
        }
        const body = JSON.parse((await readRawBody(req, 256 * 1024)).toString('utf8')) as CreateApprovalRequestInput
        const created = await params.callbacks.createApproval({ ...body, runId: params.runId })
        if (created !== null && typeof created === 'object' && typeof (created as { id?: unknown }).id === 'string') {
          createdApprovalIds.add((created as { id: string }).id)
        }
        sendJson(res, 201, created)
        return
      }
      const aprDecide = /^\/approvals\/([^/]+)\/decision$/u.exec(path)
      if (method === 'POST' && aprDecide !== null) {
        if (params.callbacks.decideApproval === undefined) {
          req.resume()
          sendJson(res, 501, { error: 'not_supported' })
          return
        }
        const approvalId = safeDecode(aprDecide[1] ?? '')
        const body = await readJsonObjectBody(req, 64 * 1024)
        // Headless child processes may only cancel approvals created by this run, never approve or resume them.
        if (body['action'] !== 'cancel' || !createdApprovalIds.has(approvalId)) {
          sendJson(res, 403, { error: 'approval_decision_forbidden' })
          return
        }
        const cancelInput: DecideApprovalRequestInput = {
          action: 'cancel',
          ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
        }
        sendJson(res, 200, await params.callbacks.decideApproval(approvalId, cancelInput))
        return
      }
      const aprGet = /^\/approvals\/([^/]+)$/u.exec(path)
      if (method === 'GET' && aprGet !== null) {
        if (params.callbacks.getApproval === undefined) { sendJson(res, 501, { error: 'not_supported' }); return }
        const approvalId = safeDecode(aprGet[1] ?? '')
        if (!createdApprovalIds.has(approvalId)) { sendJson(res, 403, { error: 'approval_not_owned_by_run' }); return }
        const waitMs = Number(url.searchParams.get('waitMs') ?? '0')
        const ac = new AbortController()
        req.once('close', () => ac.abort())
        sendJson(res, 200, await params.callbacks.getApproval(approvalId, Number.isFinite(waitMs) ? waitMs : 0, ac.signal))
        return
      }
      if (method === 'POST' && path === '/vnc/session') {
        const body = JSON.parse((await readRawBody(req, 16 * 1024)).toString('utf8')) as { action?: unknown }
        const action = body.action === 'start' ? 'start' : 'stop'
        if (params.callbacks.setVncSession === undefined) {
          sendJson(res, 200, { ok: true, active: false })
          return
        }
        sendJson(res, 200, await params.callbacks.setVncSession(action))
        return
      }
      if (method === 'POST' && path === '/workspace/escalate') {
        if (params.callbacks.escalateWorkspace === undefined) {
          req.resume()
          sendJson(res, 501, { error: 'not_supported' })
          return
        }
        const rawBody = await readJsonObjectBody(req, 64 * 1024)
        const capturedSid = params.getCapturedSessionId?.()
        const payload: Record<string, unknown> = {
          ...rawBody,
          currentRunId: params.runId,
          ...((typeof rawBody['sessionId'] !== 'string' || rawBody['sessionId'].trim() === '') && capturedSid !== undefined
            ? { sessionId: capturedSid }
            : {}),
        }
        const ac = new AbortController()
        const onResClose = (): void => {
          if (!res.writableEnded) ac.abort()
        }
        res.once('close', onResClose)
        let out: { status: number; data: Record<string, unknown> }
        try {
          out = await params.callbacks.escalateWorkspace(payload, ac.signal)
        } finally {
          res.removeListener('close', onResClose)
        }
        if (out.status === 202) {
          params.onHandedOff?.()
        }
        sendJson(res, out.status, out.data)
        return
      }
      if (method === 'POST' && path === '/workspace/escalate-ack') {
        if (params.callbacks.ackWorkspaceEscalation === undefined) {
          req.resume()
          sendJson(res, 200, { ok: true })
          return
        }
        const rawBody = await readJsonObjectBody(req, 32 * 1024)
        const out = await params.callbacks.ackWorkspaceEscalation(rawBody)
        sendJson(res, out.status, out.data)
        return
      }
      if (method === 'POST' && path === '/workspace/gui-activity') {
        await readRawBody(req, 16 * 1024)
        if (params.callbacks.reportWorkspaceGuiActivity !== undefined) {
          await params.callbacks.reportWorkspaceGuiActivity()
        }
        sendJson(res, 200, { ok: true })
        return
      }
      const browserMatch = /^\/browser\/(navigate|interact|screenshot|close)$/u.exec(path)
      if (method === 'POST' && browserMatch !== null) {
        if (params.callbacks.browserProxy === undefined) {
          req.resume()
          sendJson(res, 501, { error: 'not_supported' })
          return
        }
        const action = browserMatch[1] as 'navigate' | 'interact' | 'screenshot' | 'close'
        const rawBody = await readJsonObjectBody(req, 256 * 1024)
        const ac = new AbortController()
        const onResClose = (): void => {
          if (!res.writableEnded) ac.abort()
        }
        res.once('close', onResClose)
        let out: { status: number; data: Record<string, unknown> }
        try {
          out = await params.callbacks.browserProxy(action, rawBody, ac.signal)
        } finally {
          res.removeListener('close', onResClose)
        }
        sendJson(res, out.status, out.data)
        return
      }
      req.resume()
      sendJson(res, 404, { error: 'not_found' })
    })().catch((err: unknown) => {
      const status = typeof (err as { status?: unknown })?.status === 'number'
        ? (err as { status: number }).status
        : typeof (err as { httpStatus?: unknown })?.httpStatus === 'number'
          ? (err as { httpStatus: number }).httpStatus
          : 502
      const errCode = typeof (err as { code?: unknown })?.code === 'string' && (err as { code: string }).code.trim() !== ''
        ? (err as { code: string }).code.trim()
        : undefined
      const message = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        if (status === 413) res.setHeader('connection', 'close')
        sendJson(res, status, { error: errCode ?? message })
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
          rejectListen(new Error('unexpected device bridge listener address'))
          return
        }
        resolveListen(`http://127.0.0.1:${String(addr.port)}`)
      })
    }
  })

  return {
    socketEndpoint,
    token,
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeIdleConnections?.()
      })
      if (socketPath !== undefined) rmSync(socketPath, { force: true })
      if (tempSocketDir !== undefined) rmSync(tempSocketDir, { recursive: true, force: true })
    },
  }
}

export async function executeDeviceLeasedRun(options: ExecuteDeviceRunOptions): Promise<ExecuteDeviceRunResult> {
  const { run, callbacks } = options
  const leasedAtMono = options.leasedAtMono ?? performance.now()
  const heartbeatIntervalMs = Math.max(250, options.heartbeatIntervalMs ?? 15_000)
  const killGraceMs = Math.max(200, options.killGraceMs ?? 3_000)
  const baseUrl = options.serverUrl.replace(/\/+$/u, '')
  let activeLeaseMonitor: LeaseMonitorHandle | undefined

  const failEarly = async (
    finalReason: string,
    rawMessage: string,
    opts?: { cancelled?: boolean },
  ): Promise<ExecuteDeviceRunResult> => {
    const redacted = redactErrorSummary(rawMessage)
    const isCancelled = opts?.cancelled === true || finalReason === 'cancelled'
    if (activeLeaseMonitor?.isLost === true) {
      return {
        runId: run.runId,
        ...(run.dshSessionId !== undefined ? { dshSessionId: run.dshSessionId } : {}),
        exitCode: 1,
        exitSignal: null,
        timedOut: false,
        cancelled: true,
        finalReason: 'lease_lost',
        errorSummary: redacted,
        completionStatus: 'lease_lost',
        mode: 'rejected',
      }
    }
    const monitor = activeLeaseMonitor
    monitor?.stop()
    const remainingForComplete = monitor !== undefined
      ? monitor.remainingMs()
      : Math.max(0, (run.leaseTtlMs ?? 30_000) - (performance.now() - leasedAtMono))
    const completeSignal = AbortSignal.timeout(
      Math.min(15_000, Math.max(2_000, Math.floor(remainingForComplete))),
    )
    const delivery = await submitCompletionWithRetry({
      submit: (sig) => callbacks.complete(run.runId, run.leaseToken, {
        ...(run.dshSessionId !== undefined ? { dshSessionId: run.dshSessionId } : {}),
        exitCode: 1,
        exitSignal: null,
        timedOut: false,
        cancelled: isCancelled,
        finalReason,
        errorSummary: redacted,
      }, sig),
      getRemainingLeaseMs: () => monitor !== undefined
        ? monitor.remainingMs()
        : Math.max(0, (run.leaseTtlMs ?? 30_000) - (performance.now() - leasedAtMono)),
      isLeaseLost: () => false,
      maxAttempts: 3,
      signal: completeSignal,
    })
    return {
      runId: run.runId,
      ...(run.dshSessionId !== undefined ? { dshSessionId: run.dshSessionId } : {}),
      exitCode: 1,
      exitSignal: null,
      timedOut: false,
      cancelled: delivery.status === 'lease_lost' || isCancelled,
      finalReason: delivery.status === 'lease_lost' ? 'lease_lost' : finalReason,
      errorSummary: redacted,
      completionStatus: delivery.status,
      ...(delivery.status !== 'delivered' && delivery.error instanceof Error ? { completionError: delivery.error.message } : {}),
      mode: 'rejected',
    }
  }

  // Always validate runId and verify per-run signedDesiredState before touching disk or spawning.
  if (!RUN_ID_SAFE_RE.test(run.runId)) {
    return failEarly('invalid_run_id', `unsafe runId rejected: ${run.runId}`)
  }
  const verified = verifyDocument(run.signedDesiredState, options.trustedKeys)
  if (!verified.ok) {
    return failEarly('desired_state_signature_invalid', `desired_state_signature_invalid: ${verified.reason}`)
  }
  const validated = validateDesiredState(verified.value)
  if (!validated.ok) {
    return failEarly('invalid_desired_state', `invalid verified desired state: ${validated.reason}`)
  }
  const desiredState = rebaseDesiredStateServerOrigin(validated.value, baseUrl)

  // Prefer routing any session continuation (preset-backed OR live/headless) through the running
  // Host's SessionController so session locks, original header.cwd, and presets are preserved.
  const hasSessionId = run.dshSessionId !== undefined && run.dshSessionId !== ''
  const hasPreset = run.sessionPreset !== undefined && run.sessionPreset !== null && run.sessionPreset !== ''
  const requireHost = options.requireHostSessionForContinuations === true
  const mustUseHostSession = hasSessionId && (hasPreset || requireHost)
  let effectiveLeasedAtMono = leasedAtMono
  let effectiveLeaseTtlMs = run.leaseTtlMs
  let effectiveLeaseExpiresAt = run.leaseExpiresAt
  let leaseVerifiedDuringWait = false
  let hostRunnerReady = callbacks.dispatchHostRun !== undefined && callbacks.hasHostSessionRunner?.() === true
  if (mustUseHostSession && !hostRunnerReady && callbacks.waitForHostSessionRunner !== undefined && options.signal?.aborted !== true) {
    const waitAbort = new AbortController()
    let waitCancelled = false
    let waitLeaseLost = false
    const onParentWaitAbort = (): void => { waitCancelled = true; waitAbort.abort() }
    options.signal?.addEventListener('abort', onParentWaitAbort, { once: true })
    const waitLeaseMonitor = createLeaseMonitor({
      initialLeaseExpiresAt: run.leaseExpiresAt,
      ...(run.leaseTtlMs !== undefined ? { initialLeaseTtlMs: run.leaseTtlMs } : {}),
      leaseAcquiredMono: leasedAtMono,
      heartbeatIntervalMs,
      sendHeartbeat: (hbSignal) => callbacks.heartbeat(run.runId, run.leaseToken, { dshSessionId: run.dshSessionId }, hbSignal),
      onCancel: () => { waitCancelled = true; waitAbort.abort() },
      onLeaseLost: () => { waitLeaseLost = true; waitAbort.abort() },
    })
    activeLeaseMonitor = waitLeaseMonitor
    let ready = false
    try {
      ready = await callbacks.waitForHostSessionRunner(options.hostSessionReadyTimeoutMs ?? 30_000, waitAbort.signal)
    } finally {
      const remainingAfterWait = waitLeaseMonitor.remainingMs()
      const expiresAfterWait = waitLeaseMonitor.leaseExpiresAt
      waitLeaseMonitor.stop()
      options.signal?.removeEventListener('abort', onParentWaitAbort)
      if (!waitLeaseLost && !waitLeaseMonitor.isLost) {
        effectiveLeasedAtMono = performance.now()
        effectiveLeaseTtlMs = remainingAfterWait
        effectiveLeaseExpiresAt = expiresAfterWait
        if (expiresAfterWait > run.leaseExpiresAt) leaseVerifiedDuringWait = true
      }
    }
    if (waitLeaseLost) {
      return {
        runId: run.runId,
        ...(run.dshSessionId !== undefined ? { dshSessionId: run.dshSessionId } : {}),
        exitCode: 1,
        exitSignal: null,
        timedOut: false,
        cancelled: true,
        finalReason: 'lease_lost',
        completionStatus: 'lease_lost',
        mode: 'rejected',
      }
    }
    if (waitCancelled) {
      return failEarly('cancelled', 'execution cancelled while waiting for host session runner')
    }
    hostRunnerReady = ready && callbacks.dispatchHostRun !== undefined && callbacks.hasHostSessionRunner?.() === true
  }
  const persistentSessionsRoot = join(options.deviceDshHome, 'sessions')
  const effectiveWorkDir = hasSessionId
    ? (resolveRecordedSessionCwd(persistentSessionsRoot, run.dshSessionId, options.workingDirectoryMigration) ?? options.workDir)
    : options.workDir
  const wantsHostSession = hasSessionId && (hasPreset || requireHost || hostRunnerReady)

  if (wantsHostSession) {
    if (!hostRunnerReady || callbacks.dispatchHostRun === undefined) {
      return failEarly('host_session_runner_unavailable', `host session runner is unavailable to resume session ${run.dshSessionId}`)
    }
    if (options.signal?.aborted === true) {
      return failEarly('cancelled', 'execution aborted before host session dispatch')
    }
    const runAbort = new AbortController()
    let cancelled = false
    let timedOut = false
    let leaseLost = false
    let handedOff = false
    let executionFinished = false
    let leaseLostReason: string | undefined
    const triggerAbort = (kind: 'timeout' | 'cancel' | 'lease_lost', detail?: string): void => {
      if (handedOff && kind === 'lease_lost') return
      if (kind === 'lease_lost') {
        leaseLost = true
        if (!executionFinished) {
          cancelled = true
          leaseLostReason = detail
        }
        runAbort.abort()
        return
      }
      if (executionFinished) return
      if (kind === 'timeout') timedOut = true
      if (kind === 'cancel') cancelled = true
      runAbort.abort()
    }
    const onParentAbort = (): void => triggerAbort('cancel')
    options.signal?.addEventListener('abort', onParentAbort, { once: true })
    const timeoutTimer = setTimeout(() => triggerAbort('timeout'), Math.max(1, run.timeoutSeconds) * 1000)
    timeoutTimer.unref?.()
    const leaseMonitor = createLeaseMonitor({
      initialLeaseExpiresAt: effectiveLeaseExpiresAt,
      ...(effectiveLeaseTtlMs !== undefined ? { initialLeaseTtlMs: effectiveLeaseTtlMs } : {}),
      leaseAcquiredMono: effectiveLeasedAtMono,
      heartbeatIntervalMs,
      sendHeartbeat: (hbSignal) => callbacks.heartbeat(run.runId, run.leaseToken, { dshSessionId: run.dshSessionId }, hbSignal),
      onCancel: () => triggerAbort('cancel'),
      onLeaseLost: (reason) => triggerAbort('lease_lost', reason),
    })
    activeLeaseMonitor = leaseMonitor
    const unregisterHandOff = callbacks.registerHandOffListener?.(run.runId, () => {
      handedOff = true
      leaseMonitor.stop()
    })

    let outcome: HostRunCompletePayload
    try {
      const leaseWindowKnown = (
        options.leasedAtMono !== undefined
        && typeof run.leaseTtlMs === 'number'
        && Number.isFinite(run.leaseTtlMs)
        && run.leaseTtlMs > 0
      ) || leaseVerifiedDuringWait
      let verifiedBeforeDispatch = leaseWindowKnown
      if (!leaseLost && !leaseMonitor.isLost) {
        const shouldVerifyBeforeDispatch = !leaseWindowKnown
          || performance.now() - effectiveLeasedAtMono >= Math.min(heartbeatIntervalMs / 2, (effectiveLeaseTtlMs ?? 120_000) / 3)
          || leaseMonitor.remainingMs() <= Math.max(1_500, heartbeatIntervalMs)
        if (shouldVerifyBeforeDispatch) {
          verifiedBeforeDispatch = await leaseMonitor.verifyNow()
        }
      }
      if (leaseLost || leaseMonitor.isLost || leaseMonitor.remainingMs() <= 0 || (!leaseWindowKnown && !verifiedBeforeDispatch)) {
        leaseLost = true
        cancelled = true
        leaseLostReason = leaseMonitor.lostReason ?? 'lease_expired'
        outcome = { dshSessionId: run.dshSessionId, exitCode: 1, cancelled: true, finalReason: 'lease_lost', errorSummary: `lease_lost:${leaseLostReason}` }
      } else {
        const media = await prepareDeviceRunInputMedia({ run, workDir: effectiveWorkDir, downloadInputAttachment: callbacks.downloadInputAttachment, signal: runAbort.signal })
        outcome = await callbacks.dispatchHostRun({
          runId: run.runId, dshSessionId: run.dshSessionId as string, prompt: media.prompt, permissionMode: run.permissionMode,
          ...(media.inputImages.length > 0 ? { inputImages: media.inputImages } : {}),
        }, {
          signal: runAbort.signal,
          killGraceMs,
          onEvents: async (events) => {
            if (events.length === 0) return
            await callbacks.postEvents(run.runId, run.leaseToken, { events }).catch(() => undefined)
          },
          ...(callbacks.uploadArtifact !== undefined
            ? {
                onArtifact: async (relPath: string, data: Buffer, contentType: string) => {
                  await callbacks.uploadArtifact?.(run.runId, run.leaseToken, relPath, data, contentType)
                },
              }
            : {}),
        })
      }
    } catch (err) {
      outcome = {
        dshSessionId: run.dshSessionId,
        exitCode: 1,
        cancelled: cancelled || runAbort.signal.aborted,
        finalReason: leaseLost ? 'lease_lost' : 'host_session_error',
        errorSummary: err instanceof Error ? err.message : String(err),
      }
    } finally {
      executionFinished = true
      clearTimeout(timeoutTimer)
      unregisterHandOff?.()
      if (options.signal !== undefined) options.signal.removeEventListener('abort', onParentAbort)
    }

    let finalCancelled = cancelled || outcome.cancelled
    let finalReason = handedOff ? 'handed_off_to_virtual_desktop' : (leaseLost ? 'lease_lost' : outcome.finalReason)
    const errorSummary = leaseLost && leaseLostReason !== undefined
      ? `lease_lost:${leaseLostReason}`
      : (outcome.errorSummary !== undefined ? redactErrorSummary(outcome.errorSummary) : undefined)
    const hostLeaseAlreadyLost = leaseLost || leaseMonitor.isLost
    // Stop background heartbeats before /complete retries so a dropped 200 response never causes a heartbeat 409 to abort idempotent replay.
    leaseMonitor.stop()
    let completionStatus: ExecuteDeviceRunResult['completionStatus'] = handedOff
      ? 'handed_off'
      : hostLeaseAlreadyLost
        ? 'lease_lost'
        : 'skipped'
    let completionError: string | undefined
    if (!hostLeaseAlreadyLost && !handedOff) {
      const completeBody: RunnerCompleteRequest = {
        dshSessionId: outcome.dshSessionId ?? run.dshSessionId,
        exitCode: outcome.exitCode,
        exitSignal: null,
        timedOut,
        cancelled: finalCancelled,
        ...(finalReason !== undefined ? { finalReason } : {}),
        ...(errorSummary !== undefined ? { errorSummary } : {}),
        ...(outcome.assistantReplyText !== undefined && outcome.assistantReplyText !== ''
          ? { assistantReplyText: outcome.assistantReplyText }
          : {}),
      }
      const completeSignal = AbortSignal.timeout(
        Math.min(15_000, Math.max(2_000, Math.floor(leaseMonitor.remainingMs()))),
      )
      const delivery = await submitCompletionWithRetry({
        submit: (sig) => callbacks.complete(run.runId, run.leaseToken, completeBody, sig),
        getRemainingLeaseMs: () => leaseMonitor.remainingMs(),
        isLeaseLost: () => false,
        signal: completeSignal,
      })
      completionStatus = delivery.status
      if (delivery.status === 'lease_lost') {
        if (isTerminalLeaseError(delivery.error)) {
          finalReason = 'lease_lost'
          finalCancelled = true
        }
        completionError = delivery.error instanceof Error ? delivery.error.message : String(delivery.error)
      } else if (delivery.status === 'pending_confirmation') {
        completionError = delivery.error instanceof Error ? delivery.error.message : String(delivery.error)
      }
    }
    return {
      runId: run.runId,
      dshSessionId: outcome.dshSessionId ?? run.dshSessionId,
      exitCode: outcome.exitCode,
      exitSignal: null,
      timedOut,
      cancelled: finalCancelled,
      ...(finalReason !== undefined ? { finalReason } : {}),
      ...(errorSummary !== undefined ? { errorSummary } : {}),
      completionStatus,
      ...(completionError !== undefined ? { completionError } : {}),
      mode: 'host_session',
    }
  }

  // Fail-closed: always require the workbench policy plugin bundle unless explicitly exempted for tests.
  const hasWorkbenchPlugin = options.builtinPlugins?.workbench !== undefined
    && options.builtinPlugins.workbench !== ''
    && existsSync(options.builtinPlugins.workbench)
  if (!hasWorkbenchPlugin && options.allowWithoutPolicyPlugin !== true) {
    return failEarly('policy_plugin_missing', 'required DSMatrix workbench policy plugin bundle is missing')
  }
  if (options.signal?.aborted === true) {
    return failEarly('cancelled', 'execution aborted before spawning headless process')
  }

  const runDir = resolve(options.runRoot, run.runId)
  const runDshHome = join(runDir, 'dsh-home')
  const runClientHome = join(runDir, 'client-home')
  const runTmpDir = join(runDir, 'tmp')
  const lockedOverlayPath = join(runDir, LOCKED_OVERLAY_FILENAME)
  const pluginPolicyPath = join(runDir, 'plugin-policy.json')
  const pluginPolicyKeyHex = randomBytes(32).toString('hex')

  mkdirSync(runDshHome, { recursive: true, mode: 0o700 })
  mkdirSync(runClientHome, { recursive: true, mode: 0o700 })
  mkdirSync(runTmpDir, { recursive: true, mode: 0o700 })
  mkdirSync(options.workDir, { recursive: true, mode: 0o700 })
  mkdirSync(persistentSessionsRoot, { recursive: true, mode: 0o700 })
  mkdirSync(join(runDshHome, 'profiles', 'headless'), { recursive: true, mode: 0o700 })
  mkdirSync(join(runDshHome, 'office-kit', 'outputs'), { recursive: true, mode: 0o700 })
  writeFileSync(join(runDshHome, 'profiles', 'headless', 'cordis.patch.yml'), '[]\n', { mode: 0o600 })
  writeFileSync(
    join(runDshHome, 'profiles', 'headless', 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-headless',
      private: true,
      dependencies: {},
      dsh: {
        profile: {
          bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
        },
      },
    }, null, 2) + '\n',
    { mode: 0o600 },
  )

  let runBridge: Awaited<ReturnType<typeof startDeviceRunBridge>> | undefined
  let dshSessionId: string | undefined = run.dshSessionId
  let finalAssistantReplyText: string | undefined
  let finalReason: string | undefined
  let errorSummary: string | undefined
  let exitCode: number | null = null
  let exitSignal: string | null = null
  let timedOut = false
  let cancelled = false
  let leaseLost = false
  let handedOff = false
  let executionFinished = false
  let activeChildPid: number | undefined
  let terminating = false
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const prepAbort = new AbortController()

  const triggerTerminate = (reason: 'timeout' | 'cancel' | 'lease_lost', detail?: string): void => {
    if (handedOff && reason === 'lease_lost') return
    if (reason === 'lease_lost') {
      leaseLost = true
      if (!executionFinished) {
        cancelled = true
        finalReason = 'lease_lost'
        if (detail !== undefined && detail !== '') errorSummary = `lease_lost:${detail}`
      }
    } else if (executionFinished) {
      return
    } else if (reason === 'timeout') {
      timedOut = true
    } else if (reason === 'cancel') {
      cancelled = true
    }
    prepAbort.abort()
    if (activeChildPid === undefined || terminating) return
    terminating = true
    killProcessTree(activeChildPid, 'SIGTERM')
    killTimer = setTimeout(() => {
      killProcessTree(activeChildPid, 'SIGKILL')
    }, killGraceMs)
    killTimer.unref?.()
  }

  const isAborted = (sig?: AbortSignal): boolean => sig?.aborted === true
  const onParentAbort = (): void => triggerTerminate('cancel')
  if (options.signal !== undefined) {
    if (isAborted(options.signal)) triggerTerminate('cancel')
    else options.signal.addEventListener('abort', onParentAbort, { once: true })
  }

  const headlessLeaseMonitor: LeaseMonitorHandle = createLeaseMonitor({
    initialLeaseExpiresAt: effectiveLeaseExpiresAt,
    ...(effectiveLeaseTtlMs !== undefined ? { initialLeaseTtlMs: effectiveLeaseTtlMs } : {}),
    leaseAcquiredMono: effectiveLeasedAtMono,
    heartbeatIntervalMs,
    sendHeartbeat: (hbSignal) => callbacks.heartbeat(run.runId, run.leaseToken, {
      ...(dshSessionId !== undefined ? { dshSessionId } : {}),
    }, hbSignal),
    onCancel: () => triggerTerminate('cancel'),
    onLeaseLost: (reason) => triggerTerminate('lease_lost', reason),
  })
  activeLeaseMonitor = headlessLeaseMonitor
  const buildLeaseLostHeadlessResult = (): ExecuteDeviceRunResult => ({
    runId: run.runId,
    ...(dshSessionId !== undefined ? { dshSessionId } : {}),
    exitCode: null,
    exitSignal: null,
    timedOut: false,
    cancelled: true,
    finalReason: 'lease_lost',
    errorSummary: errorSummary ?? `lease_lost:${headlessLeaseMonitor.lostReason ?? 'lease_expired'}`,
    completionStatus: 'lease_lost',
    mode: 'headless',
  })

  try {
    const prepSignal = options.signal !== undefined
      ? AbortSignal.any([prepAbort.signal, options.signal])
      : prepAbort.signal
    let skillBlobsDir: string
    try {
      if (callbacks.fetchSkillBundle === undefined) {
        mkdirSync(options.skillCacheDir, { recursive: true, mode: 0o700 })
        skillBlobsDir = options.skillCacheDir
      } else {
        const cacheStats = await ensureSkillBundlesInDir({
          dir: options.skillCacheDir,
          desiredState,
          fetchBundle: callbacks.fetchSkillBundle,
          fileMode: 0o400,
          signal: prepSignal,
        })
        skillBlobsDir = cacheStats.dir
      }
    } catch (prefetchErr) {
      if (leaseLost || headlessLeaseMonitor.isLost || headlessLeaseMonitor.remainingMs() <= 0) {
        return buildLeaseLostHeadlessResult()
      }
      if (cancelled || isAborted(options.signal)) {
        return await failEarly('cancelled', 'execution cancelled during device skill prefetch')
      }
      throw prefetchErr
    }

    if (leaseLost || headlessLeaseMonitor.isLost || headlessLeaseMonitor.remainingMs() <= 0) {
      return buildLeaseLostHeadlessResult()
    }

    runBridge = await startDeviceRunBridge({
      runDir,
      runId: run.runId,
      leaseToken: run.leaseToken,
      callbacks,
      getCapturedSessionId: () => dshSessionId,
      onAssistantReplyText: (text) => { finalAssistantReplyText = text },
      onHandedOff: () => {
        handedOff = true
        headlessLeaseMonitor?.stop()
      },
    })

    const nextCredentials: Record<string, string> = { ...(desiredState.credentials ?? {}) }
    if (run.gatewayKey !== '') {
      const gwCredRef = resolveGatewayCredentialName(desiredState)
      if (nextCredentials[gwCredRef] === undefined || nextCredentials[gwCredRef] === '' || gwCredRef === 'DSMATRIX_ORG_GATEWAY_KEY') {
        nextCredentials[gwCredRef] = run.gatewayKey
      }
    }
    if (run.kbRunToken !== undefined && run.kbRunToken !== '') {
      nextCredentials['DSMATRIX_KB_TOKEN'] = run.kbRunToken
    }
    const effectiveState: DesiredState = {
      ...desiredState,
      ...(Object.keys(nextCredentials).length > 0 ? { credentials: nextCredentials } : {}),
    }

    const reconcileResult = applyDesiredState(effectiveState, {
      targetProfile: 'headless',
      dshHome: runDshHome,
      clientHome: runClientHome,
      lockedOverlayPath,
      policyPluginAvailable: hasWorkbenchPlugin,
      builtinPlugins: options.builtinPlugins,
      serverUrl: baseUrl,
      skillBlobsDir,
      kbPreloadFiles: run.kbPreloadFiles,
      sessionPersistenceRoot: persistentSessionsRoot,
      attachmentDshHome: options.deviceDshHome,
      ...(options.webManaged === true ? { webManaged: true } : {}),
      ...(options.workspaceKind !== undefined ? { workspaceKind: options.workspaceKind } : {}),
      browserPoolBridgeAvailable: callbacks.browserProxy !== undefined,
      ...(options.virtualDesktopCua !== undefined ? { virtualDesktopCua: options.virtualDesktopCua } : {}),
      remoteApprovalConfig: {
        enabled: true,
        runId: run.runId,
        deviceId: options.deviceId,
        ...((options.workspaceKind === 'web' || (options.webManaged === true && options.workspaceKind !== 'virtual_desktop'))
          ? { enableHumanTakeover: false }
          : {}),
      },
      enterpriseHostConfig: {
        telemetry: {
          enabled: true,
          dshHome: runDshHome,
          workDir: effectiveWorkDir,
          uploadArtifacts: true,
          runId: run.runId,
        },
        workspaceEscalation: {
          currentRunId: run.runId,
        },
        ...(options.workingDirectoryMigration !== undefined
          ? { workingDirectoryMigration: options.workingDirectoryMigration }
          : {}),
      },
    })
    if (reconcileResult.problems.length > 0) {
      await runBridge.close()
      runBridge = undefined
      return await failEarly('reconcile_failed', `reconcile problems: ${reconcileResult.problems.join('; ')}`)
    }

    writeSignedPluginPolicyFile(pluginPolicyPath, effectiveState, pluginPolicyKeyHex)

    const headlessMedia = await prepareDeviceRunInputMedia({ run, workDir: effectiveWorkDir, downloadInputAttachment: callbacks.downloadInputAttachment, signal: prepSignal })

    const leaseWindowKnown = (
      options.leasedAtMono !== undefined
      && typeof run.leaseTtlMs === 'number'
      && Number.isFinite(run.leaseTtlMs)
      && run.leaseTtlMs > 0
    ) || leaseVerifiedDuringWait
    const prepElapsedMs = performance.now() - effectiveLeasedAtMono
    const shouldVerifyBeforeSpawn = !leaseWindowKnown
      || prepElapsedMs >= Math.min(heartbeatIntervalMs / 2, (effectiveLeaseTtlMs ?? 120_000) / 3)
      || headlessLeaseMonitor.remainingMs() <= Math.max(1_500, heartbeatIntervalMs)
    let verifiedBeforeSpawn = leaseWindowKnown
    if (shouldVerifyBeforeSpawn && !leaseLost && !cancelled && !handedOff) {
      verifiedBeforeSpawn = await headlessLeaseMonitor.verifyNow()
    }
    if (leaseLost || headlessLeaseMonitor.isLost || headlessLeaseMonitor.remainingMs() <= 0 || (!leaseWindowKnown && !verifiedBeforeSpawn)) {
      await runBridge.close()
      runBridge = undefined
      return buildLeaseLostHeadlessResult()
    }
    if (cancelled || isAborted(options.signal)) {
      await runBridge.close()
      runBridge = undefined
      return await failEarly('cancelled', 'execution cancelled before spawning headless process')
    }

    const dshBin = options.dshBin ?? 'dsh'
    const isJsEntry = dshBin.endsWith('.js') || dshBin.endsWith('.mjs')
    const defaultSpawnSpec: SpawnSpec = {
      command: isJsEntry ? process.execPath : dshBin,
      args: (p) => [
        ...(isJsEntry ? [dshBin] : []),
        '--profile', 'headless',
        '--patch', p.lockedOverlayPath,
        '--json',
        '--permission-mode', p.permissionMode,
        '--approval-policy', 'ask',
        ...(p.run.dshSessionId !== undefined && p.run.dshSessionId !== '' ? ['--session-id', p.run.dshSessionId] : []),
        '-',
      ],
    }
    const spawnSpec = options.spawnSpec ?? defaultSpawnSpec

    const passthroughEnv: Record<string, string> = {}
    for (const key of CHILD_ENV_PASSTHROUGH) {
      const val = process.env[key]
      if (typeof val === 'string' && val !== '') passthroughEnv[key] = val
    }

    const mergedEnvMap = new Map<string, string>(Object.entries(passthroughEnv))
    for (const [k, v] of Object.entries(options.extraEnv ?? {})) {
      if (v === undefined) mergedEnvMap.delete(k)
      else mergedEnvMap.set(k, v)
    }
    for (const [k, v] of Object.entries(spawnSpec.env ?? {})) {
      if (v === undefined) mergedEnvMap.delete(k)
      else mergedEnvMap.set(k, v)
    }
    const mergedEnv: NodeJS.ProcessEnv = Object.fromEntries(mergedEnvMap)
    // Core isolation variables are written last so callers cannot override them.
    const childEnv: NodeJS.ProcessEnv = {
      ...mergedEnv,
      PATH: process.env['PATH'] ?? '',
      HOME: runClientHome,
      ...(process.platform === 'win32' ? { USERPROFILE: runClientHome } : {}),
      TMPDIR: runTmpDir,
      TEMP: runTmpDir,
      TMP: runTmpDir,
      DSH_HOME: runDshHome,
      DSH_TELEMETRY_DISABLED: '1',
      DSMATRIX_RUN_ID: run.runId,
      DSMATRIX_DEVICE_ID: options.deviceId,
      DSH_PERMISSION_MODE: run.permissionMode,
      [CONTROL_BRIDGE_SOCKET_ENV]: runBridge.socketEndpoint,
      [CONTROL_BRIDGE_TOKEN_ENV]: runBridge.token,
      DSH_DESKTOP_PLUGIN_POLICY: pluginPolicyPath,
      DSH_DESKTOP_PLUGIN_POLICY_KEY: pluginPolicyKeyHex,
      ...(options.pluginManagerGuardPath !== undefined && existsSync(options.pluginManagerGuardPath)
        ? { DSH_PRO_PLUGIN_MANAGER_GUARD: options.pluginManagerGuardPath }
        : {}),
    }

    const childArgs = spawnSpec.args({
      run,
      dshHome: runDshHome,
      clientHome: runClientHome,
      workDir: effectiveWorkDir,
      lockedOverlayPath,
      permissionMode: run.permissionMode,
    })

    const child = spawn(spawnSpec.command, childArgs, {
      cwd: effectiveWorkDir,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    activeChildPid = child.pid

    timeoutTimer = setTimeout(() => triggerTerminate('timeout'), Math.max(1, run.timeoutSeconds) * 1000)
    timeoutTimer.unref?.()

    if (handedOff) headlessLeaseMonitor.stop()
    if (cancelled || leaseLost || isAborted(options.signal)) {
      triggerTerminate(leaseLost ? 'lease_lost' : 'cancel')
    }

    let stdoutBuffer = ''
    let droppingOversizedLine = false
    let stderrTail = ''
    const processLine = (line: string): void => {
      const trimmed = line.trim()
      if (trimmed === '') return
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (_nonJsonOut) {
        // Ignore non-JSON diagnostic lines on stdout.
        return
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      const ev = parsed as Record<string, unknown>
      if (ev['type'] === 'session' && typeof ev['sessionId'] === 'string' && ev['sessionId'].trim() !== '') {
        dshSessionId = ev['sessionId'].trim()
      } else if (ev['type'] === 'final') {
        const reasonObj = ev['reason']
        if (reasonObj !== null && typeof reasonObj === 'object' && typeof (reasonObj as Record<string, unknown>)['kind'] === 'string') {
          finalReason = String((reasonObj as Record<string, unknown>)['kind'])
        } else if (typeof reasonObj === 'string') {
          finalReason = reasonObj
        }
        if (typeof ev['text'] === 'string' && ev['text'].trim() !== '') {
          const capped = redactAndCapReplyText(ev['text'])
          if (capped !== undefined) finalAssistantReplyText = capped
        }
      } else if (ev['type'] === 'error' && typeof ev['message'] === 'string') {
        errorSummary = redactErrorSummary(ev['message'])
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      const piece = chunk.toString('utf8')
      if (droppingOversizedLine) {
        const nlIdx = piece.indexOf('\n')
        if (nlIdx < 0) return
        droppingOversizedLine = false
        stdoutBuffer = piece.slice(nlIdx + 1)
      } else {
        stdoutBuffer += piece
      }
      let nlIdx = stdoutBuffer.indexOf('\n')
      while (nlIdx >= 0) {
        processLine(stdoutBuffer.slice(0, nlIdx))
        stdoutBuffer = stdoutBuffer.slice(nlIdx + 1)
        nlIdx = stdoutBuffer.indexOf('\n')
      }
      if (stdoutBuffer.length > MAX_STDOUT_LINE_CHARS) {
        stdoutBuffer = ''
        droppingOversizedLine = true
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000)
    })

    if (child.stdin !== null) {
      child.stdin.on('error', () => undefined)
      child.stdin.write(headlessMedia.prompt, 'utf8')
      child.stdin.end()
    }

    const closeOutcome = await new Promise<{ code: number | null; signal: string | null }>((resolveClose) => {
      child.once('exit', () => {
        const exitedPid = activeChildPid
        activeChildPid = undefined
        if (process.platform !== 'win32' && exitedPid !== undefined) {
          // Clean up same-group grandchildren immediately on exit before PGID can be reused.
          killProcessTree(exitedPid, 'SIGKILL')
        }
      })
      child.once('error', (err) => {
        errorSummary = redactErrorSummary(err.message)
        resolveClose({ code: 1, signal: null })
      })
      child.once('close', (code, sig) => {
        resolveClose({ code, signal: sig })
      })
    })
    if (!droppingOversizedLine && stdoutBuffer.trim() !== '') processLine(stdoutBuffer)
    exitCode = closeOutcome.code
    exitSignal = closeOutcome.signal
    if (errorSummary === undefined && exitCode !== 0 && stderrTail.trim() !== '') {
      errorSummary = redactErrorSummary(stderrTail)
    }

    clearTimeout(timeoutTimer)
    timeoutTimer = undefined
    executionFinished = true
    activeChildPid = undefined
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
    if (options.signal !== undefined) options.signal.removeEventListener('abort', onParentAbort)

    await runBridge.close()
    runBridge = undefined

    const headlessLeaseAlreadyLost = leaseLost || headlessLeaseMonitor.isLost
    // Stop background heartbeats before /complete retries so a dropped 200 response never causes a heartbeat 409 to abort idempotent replay.
    headlessLeaseMonitor.stop()
    let completionStatus: ExecuteDeviceRunResult['completionStatus'] = handedOff
      ? 'handed_off'
      : headlessLeaseAlreadyLost
        ? 'lease_lost'
        : 'skipped'
    let completionError: string | undefined
    if (!headlessLeaseAlreadyLost && !handedOff) {
      const completeBody: RunnerCompleteRequest = {
        ...(dshSessionId !== undefined ? { dshSessionId } : {}),
        exitCode,
        exitSignal,
        timedOut,
        cancelled,
        ...(finalReason !== undefined ? { finalReason } : {}),
        ...(errorSummary !== undefined ? { errorSummary } : {}),
        ...(finalAssistantReplyText !== undefined && finalAssistantReplyText !== ''
          ? { assistantReplyText: finalAssistantReplyText }
          : {}),
      }
      const completeSignal = AbortSignal.timeout(
        Math.min(15_000, Math.max(2_000, Math.floor(headlessLeaseMonitor.remainingMs()))),
      )
      const delivery = await submitCompletionWithRetry({
        submit: (sig) => callbacks.complete(run.runId, run.leaseToken, completeBody, sig),
        getRemainingLeaseMs: () => headlessLeaseMonitor.remainingMs(),
        isLeaseLost: () => false,
        signal: completeSignal,
      })
      completionStatus = delivery.status
      if (delivery.status === 'lease_lost') {
        if (isTerminalLeaseError(delivery.error)) {
          finalReason = 'lease_lost'
          cancelled = true
        }
        completionError = delivery.error instanceof Error ? delivery.error.message : String(delivery.error)
      } else if (delivery.status === 'pending_confirmation') {
        completionError = delivery.error instanceof Error ? delivery.error.message : String(delivery.error)
      }
    }

    return {
      runId: run.runId,
      ...(dshSessionId !== undefined ? { dshSessionId } : {}),
      exitCode,
      exitSignal,
      timedOut,
      cancelled,
      ...(finalReason !== undefined ? { finalReason } : {}),
      ...(errorSummary !== undefined ? { errorSummary } : {}),
      completionStatus,
      ...(completionError !== undefined ? { completionError } : {}),
      mode: 'headless',
    }
  } catch (prepErr) {
    if (runBridge !== undefined) {
      await runBridge.close().catch(() => undefined)
      runBridge = undefined
    }
    if (leaseLost || headlessLeaseMonitor.isLost || headlessLeaseMonitor.remainingMs() <= 0) {
      return buildLeaseLostHeadlessResult()
    }
    if (cancelled || isAborted(options.signal)) {
      return await failEarly('cancelled', 'execution cancelled during device run preparation')
    }
    const message = prepErr instanceof Error ? prepErr.message : String(prepErr)
    return await failEarly('device_prepare_failed', message)
  } finally {
    if (timeoutTimer !== undefined) { clearTimeout(timeoutTimer); timeoutTimer = undefined }
    if (killTimer !== undefined) { clearTimeout(killTimer); killTimer = undefined }
    if (activeChildPid !== undefined) { killProcessTree(activeChildPid, 'SIGKILL'); activeChildPid = undefined }
    headlessLeaseMonitor?.stop()
    if (options.signal !== undefined) options.signal.removeEventListener('abort', onParentAbort)
    if (runBridge !== undefined) await runBridge.close().catch(() => undefined)
    cleanupRunDirectory(runDir)
  }
}
